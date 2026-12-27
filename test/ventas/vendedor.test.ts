// Ventas por vendedor y por puesto (documentos/handoff_ventas_por_vendedor.md, PR A: CA-01 a CA-12; PR B: CA-13 y CA-14).
// Cada test de totales crea su propia caja: la base se comparte con el resto de la suite.
import knexLib, { Knex } from 'knex';
import path from 'path';
import { api, ventaPayload } from '../helpers/api';
import { q, q1, insertar, num, crearCaja, cerrarCaja } from '../helpers/db';
import { IDS, TP } from '../helpers/ids';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const config = require('../../config.test.json');
const DIR_MIGRATIONS = path.resolve(__dirname, '..', '..', 'src', 'db', 'tasks');
const cargar = (nombre: string) => require(path.join(DIR_MIGRATIONS, nombre));

const ADMIN = IDS.usuarioAdmin;       // 2
const EMPLEADO = IDS.usuarioEmpleado; // 3
const PUESTO_A = '11111111-1111-4111-8111-111111111111';
const PUESTO_B = '22222222-2222-4222-8222-222222222222';

const json = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);
const configurar = async (valores: Record<string, boolean>) => {
  const res = await api.put('/parametros/comercio', { valores });
  expect(res.status).toBe(200);
};
const activar = () => configurar({ vendedorVenta: true });
const apagar = () => configurar({ vendedorVenta: false, vendedorObligatorio: false });

type Opciones = { idCaja: number; idVendedor?: any; usuario?: number; puesto?: string; idCliente?: number; pagos?: { idTipoPago: number; monto: number }[] };

/** Request de una venta de `monto` pesos (producto simple de $100). */
function postVenta(monto: number, o: Opciones) {
  const body: any = ventaPayload({
    idCaja: o.idCaja,
    idCliente: o.idCliente ?? 1,
    items: [{ idProducto: IDS.productoSimple, cantidad: monto / 100, precio: 100 }],
    pagos: o.pagos ?? [{ idTipoPago: TP.EFECTIVO, monto }],
  });
  if (o.idVendedor !== undefined) body.idVendedor = o.idVendedor;
  const req = api.post('/ventas/agregar', body, o.usuario ?? ADMIN);
  return o.puesto ? req.set('x-puesto-id', o.puesto) : req;
}
async function vender(monto: number, o: Opciones): Promise<number> {
  const res = await postVenta(monto, o);
  expect(res.status).toBe(200);
  return Number(res.body);
}
const ventaDb = (id: number) => q1('SELECT idVendedor, idPuesto FROM ventas WHERE id = ?', [id]);
const vendedorDe = async (id: number) => (await ventaDb(id)).idVendedor;
const eventos = (accion: string, idVenta: number) => q(
  'SELECT idUsuario, datosAntes, datosDespues FROM eventos WHERE accion = ? AND entidad = \'ventas\' AND entidadId = ?',
  [accion, idVenta]);
const reporte = async (idCaja: number) => {
  const res = await api.get(`/cajas/${idCaja}/ventas-por-vendedor`);
  expect(res.status).toBe(200);
  return res.body;
};
const notaCredito = (idVenta: number, total: number, esParcial: 0 | 1) => insertar(
  `INSERT INTO notas_credito (idVenta, tipo, cae, caeVto, ticket, ptoVenta, neto, iva, total, esParcial, fecha)
   VALUES (?, 13, 1, CURDATE(), 1, 1, ?, 0, ?, ?, NOW())`, [idVenta, total, total, esParcial]);
const usuarioNuevo = (nombre: string, deBaja = false) => insertar(
  `INSERT INTO usuarios (nombre, idCargo, fechaBaja)
   SELECT ?, idCargo, ${deBaja ? 'NOW()' : 'NULL'} FROM usuarios WHERE id = ?`, [nombre, EMPLEADO]);

// Solo SQL: a esta altura el afterAll global ya cerró el pool de la app (los `apagar` por API van en cada describe).
afterAll(async () => {
  await q("UPDATE parametros SET valor = 'false' WHERE clave IN ('vendedorVenta', 'vendedorObligatorio')");
});

// ---------------------------------------------------------------------------
describe('migration', () => {
  let knex: Knex;
  beforeAll(() => { knex = knexLib({ client: 'mysql2', connection: config.db, pool: { min: 1, max: 1 } }); });
  afterAll(async () => { await knex.destroy(); });

  test('CA-01 estructura, preferencias e idempotencia', async () => {
    await cargar('20261223100000_ventas_vendedor_puesto.js').up(knex);   // segunda corrida: no falla

    const cols = await q(
      `SELECT COLUMN_NAME AS n, COLUMN_TYPE AS t, IS_NULLABLE AS nul FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ventas' AND COLUMN_NAME IN ('idVendedor', 'idPuesto')`);
    const col = (n: string) => cols.find((c: any) => c.n === n);
    expect(col('idVendedor')?.t.replace(/\(\d+\)/, '')).toBe('int unsigned');
    expect(col('idVendedor')?.nul).toBe('YES');
    expect(col('idPuesto')?.t).toBe('char(36)');
    expect(col('idPuesto')?.nul).toBe('YES');

    const fks = await q(
      `SELECT REFERENCED_TABLE_NAME AS padre FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ventas' AND COLUMN_NAME = 'idVendedor'
         AND REFERENCED_TABLE_NAME IS NOT NULL`);
    expect(fks.map((f: any) => f.padre)).toEqual(['usuarios']);

    const params = await q("SELECT clave, valor FROM parametros WHERE clave IN ('vendedorVenta', 'vendedorObligatorio') ORDER BY clave");
    expect(params).toEqual([{ clave: 'vendedorObligatorio', valor: 'false' }, { clave: 'vendedorVenta', valor: 'false' }]);
  });

  test('CA-02 backfill desde eventos', async () => {
    const idCaja = await crearCaja();
    const venta = (idVendedor: number | null = null) => insertar(
      'INSERT INTO ventas (idCaja, idCliente, fecha, hora, total, idVendedor) VALUES (?, 1, CURDATE(), \'10:00:00\', 100, ?)',
      [idCaja, idVendedor]);
    const evento = (idVenta: number, idUsuario: number) => insertar(
      "INSERT INTO eventos (accion, entidad, entidadId, idUsuario, idPuesto) VALUES ('VENTA_CREAR', 'ventas', ?, ?, ?)",
      [idVenta, idUsuario, PUESTO_A]);

    const a = await venta();        await evento(a, EMPLEADO);
    const b = await venta();        await evento(b, 9999);
    const c = await venta();
    const d = await venta(ADMIN);   await evento(d, EMPLEADO);

    const backfill = cargar('20261223100100_ventas_vendedor_backfill.js');
    await backfill.up(knex);
    await backfill.up(knex);

    expect(await ventaDb(a)).toEqual({ idVendedor: EMPLEADO, idPuesto: PUESTO_A });
    expect(await ventaDb(b)).toEqual({ idVendedor: null, idPuesto: PUESTO_A });
    expect(await ventaDb(c)).toEqual({ idVendedor: null, idPuesto: null });
    expect(await vendedorDe(d)).toBe(ADMIN);
  });
});

// ---------------------------------------------------------------------------
describe('guardar', () => {
  afterAll(apagar);

  test('CA-03 opción apagada: se guarda el usuario logueado', async () => {
    await apagar();
    const idVenta = await vender(100, { idCaja: await crearCaja(), idVendedor: EMPLEADO, puesto: PUESTO_A });
    expect(await ventaDb(idVenta)).toEqual({ idVendedor: ADMIN, idPuesto: PUESTO_A });
  });

  test('CA-04 opción activa: se guarda el elegido y la auditoría conserva al logueado', async () => {
    await activar();
    const idCaja = await crearCaja();
    const idVenta = await vender(100, { idCaja, idVendedor: EMPLEADO });
    expect(await vendedorDe(idVenta)).toBe(EMPLEADO);

    const [ev] = await eventos('VENTA_CREAR', idVenta);
    expect(ev.idUsuario).toBe(ADMIN);
    expect(json(ev.datosDespues).idVendedor).toBe(EMPLEADO);

    const vieja = await vender(100, { idCaja });   // App vieja: sin idVendedor
    expect(await vendedorDe(vieja)).toBe(ADMIN);
  });

  test('CA-05 una venta nunca falla por el vendedor', async () => {
    await activar();
    const idCaja = await crearCaja();
    const deBaja = await usuarioNuevo('VENDEDOR BAJA CA05', true);

    const inexistente = await vender(100, { idCaja, idVendedor: 9999 });
    const basura = await vender(100, { idCaja, idVendedor: 'abc' });
    const sinNadie = await vender(100, { idCaja, idVendedor: 9999, usuario: 9999 });
    const baja = await vender(100, { idCaja, idVendedor: deBaja });

    expect(await vendedorDe(inexistente)).toBe(ADMIN);
    expect(await vendedorDe(basura)).toBe(ADMIN);
    expect(await vendedorDe(sinNadie)).toBeNull();
    expect(await vendedorDe(baja)).toBe(deBaja);
  });
});

// ---------------------------------------------------------------------------
describe('totales', () => {
  afterAll(apagar);

  test('CA-06 totales por vendedor', async () => {
    await activar();
    const idCaja = await crearCaja();
    const mil = await vender(1000, { idCaja, idVendedor: ADMIN });
    await vender(500, { idCaja, idVendedor: EMPLEADO });
    const anulada = await vender(300, { idCaja, idVendedor: EMPLEADO });
    expect((await api.put('/ventas/eliminar', { venta: { id: anulada }, observacion: 'test' })).status).toBe(200);
    const conNcTotal = await vender(400, { idCaja, idVendedor: EMPLEADO });
    await q('UPDATE ventas SET fechaBaja = NOW() WHERE id = ?', [conNcTotal]);
    await notaCredito(conNcTotal, 400, 0);
    await notaCredito(mil, 50, 1);
    await vender(200, { idCaja, idVendedor: ADMIN, idCliente: IDS.clienteSinSaldo, pagos: [{ idTipoPago: TP.CC, monto: 0 }] });

    const r = await reporte(idCaja);
    const de = (id: number) => r.vendedores.find((v: any) => v.idVendedor === id);
    expect(de(ADMIN)).toMatchObject({ cantidadVentas: 2, vendido: 1200, fiado: 200, notasCredito: 50, neto: 1150, deBaja: false });
    expect(de(EMPLEADO)).toMatchObject({ cantidadVentas: 2, vendido: 900, fiado: 0, notasCredito: 400, neto: 500 });
    expect(r.vendedores.map((v: any) => v.idVendedor)).toEqual([ADMIN, EMPLEADO]);   // neto descendente
    expect(r.totales).toEqual({ cantidadVentas: 4, vendido: 2100, fiado: 200, notasCredito: 450, neto: 1650 });

    const resumen = await api.get(`/cajas/${idCaja}/resumen`);
    expect(r.totales.vendido).toBe(resumen.body.info.totalVendido);
    expect(r.totales.cantidadVentas).toBe(resumen.body.info.cantidadVentas);
  });

  test('CA-07 totales por puesto y ventas sin dato', async () => {
    const idCaja = await crearCaja();
    await q('INSERT IGNORE INTO puestos (id, hostname) VALUES (?, ?), (?, ?)', [PUESTO_A, 'PC-A', PUESTO_B, 'PC-B']);
    await vender(100, { idCaja, puesto: PUESTO_A });
    await vender(200, { idCaja, puesto: PUESTO_B });
    const sinDato = await vender(300, { idCaja });
    await q('UPDATE ventas SET idVendedor = NULL, idPuesto = NULL WHERE id = ?', [sinDato]);
    expect((await api.put(`/puestos/${PUESTO_A}/nombre`, { nombre: 'MOSTRADOR CA07' })).status).toBe(200);

    const r = await reporte(idCaja);
    expect(r.puestos).toHaveLength(3);
    expect(r.puestos.find((p: any) => p.idPuesto === PUESTO_A).nombre).toBe('MOSTRADOR CA07');
    expect(r.puestos.find((p: any) => p.idPuesto === PUESTO_B).nombre).toBe('PC-B');
    expect(r.puestos[2]).toMatchObject({ idPuesto: null, vendido: 300 });
    expect(r.vendedores.find((v: any) => v.idVendedor === null)).toMatchObject({ vendido: 300 });
    const suma = (lista: any[]) => lista.reduce((s, f) => s + f.vendido, 0);
    expect(suma(r.puestos)).toBe(600);
    expect(suma(r.vendedores)).toBe(600);
  });
});

// ---------------------------------------------------------------------------
describe('permisos', () => {
  test('CA-08 arqueo ciego', async () => {
    await configurar({ resumenCaja: false });
    expect((await api.get(`/cajas/${IDS.cajaAbierta}/ventas-por-vendedor`, EMPLEADO)).status).toBe(403);
    expect((await api.get(`/cajas/${IDS.cajaAbierta}/ventas-por-vendedor`, ADMIN)).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
describe('corregir', () => {
  const corregir = (idVenta: number, idVendedor: any, usuario = ADMIN) =>
    api.put(`/ventas/${idVenta}/vendedor`, { idVendedor }, usuario);

  test('CA-09 corregir el vendedor con la caja cerrada', async () => {
    await apagar();
    const idCaja = await crearCaja();
    const idVenta = await vender(100, { idCaja });
    await cerrarCaja(idCaja);
    await insertar(
      `INSERT INTO cajas_cierres (idCaja, idUsuario, efectivoEsperado, ventasAcumulador, ventasRecalculado, resumen)
       VALUES (?, ?, 100, 100, 100, '{}')`, [idCaja, ADMIN]);
    const antes = {
      caja: await q('SELECT * FROM cajas WHERE id = ?', [idCaja]),
      cierres: await q('SELECT * FROM cajas_cierres WHERE idCaja = ?', [idCaja]),
    };

    expect((await corregir(idVenta, EMPLEADO)).status).toBe(200);
    expect((await corregir(idVenta, EMPLEADO)).status).toBe(200);

    expect(await vendedorDe(idVenta)).toBe(EMPLEADO);
    const ev = await eventos('VENTA_CAMBIAR_VENDEDOR', idVenta);
    expect(ev).toHaveLength(1);
    expect(json(ev[0].datosAntes).idVendedor).toBe(ADMIN);
    expect(json(ev[0].datosDespues).idVendedor).toBe(EMPLEADO);
    expect(await q('SELECT * FROM cajas WHERE id = ?', [idCaja])).toEqual(antes.caja);
    expect(await q('SELECT * FROM cajas_cierres WHERE idCaja = ?', [idCaja])).toEqual(antes.cierres);
  });

  test('CA-10 rechazos', async () => {
    const idCaja = await crearCaja();
    const idVenta = await vender(100, { idCaja });
    const anulada = await vender(100, { idCaja });
    expect((await api.put('/ventas/eliminar', { venta: { id: anulada }, observacion: 'test' })).status).toBe(200);
    const deBaja = await usuarioNuevo('VENDEDOR BAJA CA10', true);

    const casos: [number, number, number, number][] = [
      // venta, idVendedor, usuario, status
      [idVenta, ADMIN, EMPLEADO, 403],
      [999999, EMPLEADO, ADMIN, 404],
      [anulada, EMPLEADO, ADMIN, 409],
      [idVenta, 9999, ADMIN, 400],
      [idVenta, deBaja, ADMIN, 400],
    ];
    for (const [venta, idVendedor, usuario, status] of casos) {
      const res = await corregir(venta, idVendedor, usuario);
      expect(res.status).toBe(status);
      expect(res.body.code).toBe(status === 404 ? 'NOT_FOUND' : 'VALIDACION');
    }
    expect(await vendedorDe(idVenta)).toBe(ADMIN);
    expect(await vendedorDe(anulada)).toBe(ADMIN);
    expect(await eventos('VENTA_CAMBIAR_VENDEDOR', idVenta)).toHaveLength(0);
    expect(await eventos('VENTA_CAMBIAR_VENDEDOR', anulada)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
describe('usuarios', () => {
  afterAll(apagar);

  test('CA-11 eliminar un usuario con ventas a su nombre', async () => {
    await activar();
    const idCaja = await crearCaja();
    const idUsuario = await usuarioNuevo('SOLO VENDEDOR CA11');
    const idVenta = await vender(100, { idCaja, idVendedor: idUsuario });

    const res = await api.delete(`/usuarios/eliminar/${idUsuario}`);
    expect(res.status).toBe(200);

    expect((await q1('SELECT fechaBaja FROM usuarios WHERE id = ?', [idUsuario])).fechaBaja).not.toBeNull();
    expect(await vendedorDe(idVenta)).toBe(idUsuario);
    const r = await reporte(idCaja);
    expect(r.vendedores).toEqual([expect.objectContaining({ idVendedor: idUsuario, deBaja: true })]);
    expect(num(r.totales.vendido)).toBe(100);
  });
});

// ---------------------------------------------------------------------------
describe('listado', () => {
  test('CA-12 el listado de ventas trae vendedor y puesto', async () => {
    const idCaja = await crearCaja();
    await q('INSERT IGNORE INTO puestos (id, hostname) VALUES (?, ?)', [PUESTO_B, 'PC-B']);
    const conDato = await vender(100, { idCaja, puesto: PUESTO_B });
    const sinDato = await vender(100, { idCaja });
    await q('UPDATE ventas SET idVendedor = NULL, idPuesto = NULL WHERE id = ?', [sinDato]);

    const res = await api.post('/ventas/obtener', { caja: idCaja, cliente: 0, estado: '', pagina: 1, tamanioPagina: 10 });
    expect(res.status).toBe(200);
    const de = (id: number) => res.body.registros.find((v: any) => v.id === id);
    const { nombre } = await q1('SELECT nombre FROM usuarios WHERE id = ?', [ADMIN]);
    expect(de(conDato)).toMatchObject({ idVendedor: ADMIN, vendedor: nombre, puesto: 'PC-B' });
    expect(de(sinDato)).toMatchObject({ idVendedor: null, vendedor: null, puesto: null });
  });
});

// ---------------------------------------------------------------------------
describe('período', () => {
  afterAll(apagar);

  const URL = '/estadisticas/ventas-por-vendedor';
  const periodo = async (desde: string, hasta: string) => {
    const res = await api.get(`${URL}?desde=${desde}&hasta=${hasta}`);
    expect(res.status).toBe(200);
    return res.body;
  };

  test('CA-13 reporte por período', async () => {
    await activar();
    const [cajaA, cajaB] = [await crearCaja(), await crearCaja()];
    const venderEl = async (fecha: string, monto: number, idCaja: number) => {
      const id = await vender(monto, { idCaja, idVendedor: EMPLEADO });
      await q('UPDATE ventas SET fecha = ? WHERE id = ?', [fecha, id]);
      return id;
    };
    await venderEl('2020-03-10', 1000, cajaA);
    await venderEl('2020-03-31', 500, cajaB);
    const febrero = await venderEl('2020-02-20', 700, cajaA);
    const nc = await notaCredito(febrero, 100, 1);
    await q("UPDATE notas_credito SET fecha = '2020-03-31 23:30:00' WHERE id = ?", [nc]);

    const marzo = await periodo('2020-03-01', '2020-03-31');
    expect(marzo.vendedores).toEqual([expect.objectContaining(
      { idVendedor: EMPLEADO, cantidadVentas: 2, vendido: 1500, notasCredito: 100, neto: 1400 })]);
    expect(marzo.totales).toMatchObject({ cantidadVentas: 2, vendido: 1500, notasCredito: 100, neto: 1400 });

    const feb = await periodo('2020-02-01', '2020-02-29');
    expect(feb.vendedores).toEqual([expect.objectContaining(
      { idVendedor: EMPLEADO, vendido: 700, notasCredito: 0, neto: 700 })]);
  });

  test('CA-14 período: permisos y validación', async () => {
    const rango = '?desde=2020-03-01&hasta=2020-03-31';
    const casos: [string, number, number][] = [
      // query, usuario, status
      [rango, EMPLEADO, 403],
      ['?hasta=2020-03-31', ADMIN, 400],
      ['?desde=2020-13-01&hasta=2020-03-31', ADMIN, 400],
      ['?desde=2020-03-31&hasta=2020-03-01', ADMIN, 400],
    ];
    for (const [query, usuario, status] of casos) {
      const res = await api.get(URL + query, usuario);
      expect(res.status).toBe(status);
      expect(res.body.code).toBe('VALIDACION');
    }
  });
});
