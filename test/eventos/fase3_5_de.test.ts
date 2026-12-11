// Fase 3.5 D·E: eventos que faltan y limpieza (handoff_fase3_5_de_eventos_limpieza.md §8, CA-01 a CA-14).
// Un test por CA, con el id del CA en el nombre. La base es compartida: los eventos se buscan por entidadId / ids
// creados acá (o por "id mayor al último antes del request"), nunca por totales.
import path from 'path';
import fs from 'fs';
import knexLib from 'knex';
import { api } from '../helpers/api';
import { q, q1, insertar, num, cerrarDb } from '../helpers/db';
import { IDS } from '../helpers/ids';
import { EventosRepo } from '../../src/data/eventosRepository';
import { logger } from '../../src/logger/logger';

const config = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'config.test.json'), 'utf8'));
const json = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);
const textoEvento = (e: any) => JSON.stringify([e.datosAntes, e.datosDespues, e.descripcion]);

async function eventos(accion: string, entidadId: number | null) {
  const filas = entidadId === null
    ? await q('SELECT * FROM eventos WHERE accion = ? AND entidadId IS NULL ORDER BY id', [accion])
    : await q('SELECT * FROM eventos WHERE accion = ? AND entidadId = ? ORDER BY id', [accion, entidadId]);
  return filas.map((e: any) => ({ ...e, datosAntes: json(e.datosAntes), datosDespues: json(e.datosDespues) }));
}
const ultimoEventoId = async () => num((await q1('SELECT COALESCE(MAX(id), 0) AS m FROM eventos')).m);
async function eventosDesde(idEvento: number, accion: string) {
  const filas = await q('SELECT * FROM eventos WHERE id > ? AND accion = ? ORDER BY id', [idEvento, accion]);
  return filas.map((e: any) => ({ ...e, datosAntes: json(e.datosAntes), datosDespues: json(e.datosDespues) }));
}

const producto = (codigo: string, extra: any = {}) => ({
  codigo, nombre: `PRODUCTO ${codigo}`, tipoPrecio: '$', sumarIva: false, costo: 10, precio: 20, redondeo: 0, porcentaje: null,
  faltante: 0, unidad: 'UNI', imagen: null, soloPrecio: false, cantidad: 0, ...extra,
});
const idProducto = async (codigo: string) => num((await q1('SELECT id FROM productos WHERE codigo = ?', [codigo])).id);
const productoSql = (codigo: string) => insertar(
  `INSERT INTO productos (codigo, nombre, cantidad, tipoPrecio, sumarIva, costo, precio, redondeo, porcentaje,
     vencimiento, faltante, unidad, imagen, soloPrecio, idCategoria, fechaBaja, idProveedor)
   VALUES (?, ?, 0, '$', 0, 10, 20, 0, NULL, NULL, 0, 'UNI', NULL, 0, NULL, NULL, NULL)`, [codigo, `PRODUCTO ${codigo}`]);

// Para restaurar lo que los tests tocan de la configuración compartida.
const original: { parametros: Record<string, string | null>; facturacion: any } = { parametros: {}, facturacion: null };
const CLAVES_TOCADAS = ['repuestos', 'dni', 'borrarVentas', 'configComercioRevisada'];

beforeAll(async () => {
  for (const c of CLAVES_TOCADAS) original.parametros[c] = (await q1('SELECT valor FROM parametros WHERE clave = ?', [c]))?.valor ?? null;
  original.facturacion = await q1('SELECT * FROM parametros_facturacion LIMIT 1');
});

afterAll(async () => {
  for (const c of CLAVES_TOCADAS) {
    if (original.parametros[c] !== null) await q('UPDATE parametros SET valor = ? WHERE clave = ?', [original.parametros[c], c]);
  }
  if (original.facturacion) {
    const f = original.facturacion;
    await q('UPDATE parametros_facturacion SET condicion = ?, puntoVta = ?, cuil = ?, razon = ?, direccion = ?',
      [f.condicion, f.puntoVta, f.cuil, f.razon, f.direccion]);
  }
  const ids = `SELECT id FROM (SELECT id FROM productos WHERE codigo LIKE 'DE-%') x`;
  for (const t of ['producto_precio_historial', 'productos_movimientos', 'productos_precios', 'productos_proveedores']) {
    await q(`DELETE FROM \`${t}\` WHERE idProducto IN (${ids})`);
  }
  await q("DELETE FROM productos WHERE codigo LIKE 'DE-%'");
  await q("DELETE FROM presupuestos WHERE idCliente IN (SELECT id FROM (SELECT id FROM clientes WHERE nombre LIKE 'DE CLIENTE%') x)");
  await q("DELETE FROM clientes WHERE nombre LIKE 'DE CLIENTE%'");
  await q("DELETE FROM proveedores WHERE nombre LIKE 'DE PROV%'");
  await q("DELETE FROM usuarios WHERE nombre LIKE 'DE USER%'");
  await cerrarDb();   // si no, el pool del helper deja a Jest sin cerrar
});

describe('productos', () => {
  test('CA-01 alta con stock inicial: PRODUCTO_CREAR + movimiento ALTA, misma transacción', async () => {
    const res = await api.post('/productos/agregar', producto('DE-ALTA-1', { cantidad: 5, precio: 77 }));
    expect(res.status).toBe(200);
    expect(res.body).toBe('OK');
    const id = await idProducto('DE-ALTA-1');
    const ev = await eventos('PRODUCTO_CREAR', id);
    expect(ev).toHaveLength(1);
    expect(ev[0].entidad).toBe('productos');
    expect(ev[0].idUsuario).toBe(IDS.usuarioAdmin);
    expect(ev[0].datosDespues).toMatchObject({ codigo: 'DE-ALTA-1', precio: 77, cantidad: 5 });
    expect(num((await q1("SELECT COUNT(*) AS n FROM productos_movimientos WHERE idProducto = ? AND motivo = 'ALTA'", [id])).n)).toBe(1);

    // Si el evento falla, no queda ni el producto ni el movimiento.
    const original = EventosRepo.Registrar.bind(EventosRepo);
    const espia = jest.spyOn(EventosRepo, 'Registrar').mockImplementation(async (c: any, e: any) => {
      if (e.accion === 'PRODUCTO_CREAR') throw new Error('falla simulada del evento');
      return original(c, e);
    });
    try {
      const falla = await api.post('/productos/agregar', producto('DE-ALTA-2', { cantidad: 3 }));
      expect(falla.status).not.toBe(200);
    } finally { espia.mockRestore(); }
    expect((await q('SELECT id FROM productos WHERE codigo = ?', ['DE-ALTA-2']))).toHaveLength(0);
  });

  test('CA-02 importación: 3 altas = 3 PRODUCTO_CREAR; más de 50 = un solo PRODUCTOS_IMPORTAR', async () => {
    const antes = await ultimoEventoId();
    const chicos = ['DE-IMP-A', 'DE-IMP-B', 'DE-IMP-C'].map(c => producto(c, { cantidad: 1 }));
    const r1 = await api.post('/productos/actualizar-varios', { productos: chicos, accion: 'ACTUALIZAR' });
    expect(r1.status).toBe(200);
    expect(r1.body.insertados).toBe(3);
    const ids = [await idProducto('DE-IMP-A'), await idProducto('DE-IMP-B'), await idProducto('DE-IMP-C')];
    const creados = (await eventosDesde(antes, 'PRODUCTO_CREAR')).map((e: any) => num(e.entidadId));
    expect(creados.sort()).toEqual([...ids].sort());
    expect(await eventosDesde(antes, 'PRODUCTOS_IMPORTAR')).toHaveLength(0);

    const antes2 = await ultimoEventoId();
    const muchos = Array.from({ length: 51 }, (_, i) => producto(`DE-MAS-${String(i).padStart(3, '0')}`, { cantidad: 1 }));
    const r2 = await api.post('/productos/actualizar-varios', { productos: muchos, accion: 'ACTUALIZAR' });
    expect(r2.status).toBe(200);
    expect(r2.body.insertados).toBe(51);
    const idsMuchos = (await q("SELECT id FROM productos WHERE codigo LIKE 'DE-MAS-%'")).map((r: any) => num(r.id));
    const resumen = await eventosDesde(antes2, 'PRODUCTOS_IMPORTAR');
    expect(resumen).toHaveLength(1);
    expect(resumen[0].datosDespues).toMatchObject({ insertados: 51, actualizados: 0 });
    expect(resumen[0].datosDespues.rangoIds).toEqual({ desde: Math.min(...idsMuchos), hasta: Math.max(...idsMuchos) });
    expect(await eventosDesde(antes2, 'PRODUCTO_CREAR')).toHaveLength(0);
  });

  test('CA-03 baja y borrado físico de producto; VARIOS protegido sin evento', async () => {
    // Sin referencias: borrado físico.
    const idFisico = await productoSql('DE-DEL-FISICO');
    const r1 = await api.delete(`/productos/eliminar/${idFisico}`);
    expect(r1.status).toBe(200);
    expect(r1.body).toBe('OK');
    const e1 = await eventos('PRODUCTO_ELIMINAR', idFisico);
    expect(e1).toHaveLength(1);
    expect(e1[0].datosAntes).toMatchObject({ codigo: 'DE-DEL-FISICO' });

    // Con historial de precios (lo crea el alta): baja lógica.
    await api.post('/productos/agregar', producto('DE-DEL-BAJA'));
    const idBaja = await idProducto('DE-DEL-BAJA');
    const r2 = await api.delete(`/productos/eliminar/${idBaja}`);
    expect(r2.body).toBe('BAJA');
    expect((await q1('SELECT fechaBaja IS NOT NULL AS b FROM productos WHERE id = ?', [idBaja])).b).toBe(1);
    const e2 = await eventos('PRODUCTO_BAJA', idBaja);
    expect(e2).toHaveLength(1);
    expect(e2[0].datosAntes).toMatchObject({ codigo: 'DE-DEL-BAJA' });

    // VARIOS ('*'): protegido, sin evento.
    const varios = await q1("SELECT id FROM productos WHERE codigo = '*'");
    const antes = await ultimoEventoId();
    const r3 = await api.delete(`/productos/eliminar/${varios.id}`);
    expect(r3.body).toBe('PROTEGIDO');
    expect(await eventosDesde(antes, 'PRODUCTO_ELIMINAR')).toHaveLength(0);
    expect(await eventosDesde(antes, 'PRODUCTO_BAJA')).toHaveLength(0);
  });
});

describe('precios (lote)', () => {
  const lote = (ids: number[], extra: any = {}) => ({
    tipoPrecio: '%', idLista: 1, valor: 10, filtro: { descripcion: 'Categoría de prueba' },
    productos: ids.map(id => ({ id, tipoPrecio: '%', costo: 100, precio: 110, redondeo: 0, porcentaje: 10, sumarIva: false })),
    ...extra,
  });
  const precio = async (id: number) => (await q1('SELECT precio FROM productos_precios WHERE idProducto = ? AND idLista = 1', [id]))?.precio;
  const historial = async (ids: number[]) =>
    num((await q1(`SELECT COUNT(*) AS n FROM producto_precio_historial WHERE idProducto IN (${ids.join(',')}) AND origen = 'CAMBIO_MASIVO'`)).n);

  test('CA-04 lote: precios, historial y un solo PRECIOS_ACTUALIZAR_MASIVO', async () => {
    const ids = [await productoSql('DE-LOTE-1'), await productoSql('DE-LOTE-2'), await productoSql('DE-LOTE-3')];
    const antes = await ultimoEventoId();
    const res = await api.put('/productos/actualizar-precios-lote', lote(ids));
    expect(res.status).toBe(200);
    expect(res.body).toBe('OK');
    for (const id of ids) expect(num(await precio(id))).toBe(110);
    expect(await historial(ids)).toBe(3);
    const ev = await eventosDesde(antes, 'PRECIOS_ACTUALIZAR_MASIVO');
    expect(ev).toHaveLength(1);
    expect(ev[0].entidad).toBe('productos');
    expect(ev[0].entidadId).toBeNull();
    expect(ev[0].idUsuario).toBe(IDS.usuarioAdmin);
    expect(ev[0].datosDespues).toMatchObject({ tipoPrecio: '%', idLista: 1, cantidadProductos: 3, filtro: { descripcion: 'Categoría de prueba' } });
  });

  test('CA-05 lote con un fallo a mitad: no cambia ningún precio, sin historial ni evento', async () => {
    const ids = [await productoSql('DE-LOTEF-1'), await productoSql('DE-LOTEF-2')];
    const antes = await ultimoEventoId();
    const res = await api.put('/productos/actualizar-precios-lote', lote([ids[0], 987654321, ids[1]]));
    expect([400, 409]).toContain(res.status);
    for (const id of ids) expect(await precio(id)).toBeUndefined();
    expect(await historial(ids)).toBe(0);
    expect((await q1('SELECT precio FROM productos WHERE id = ?', [ids[0]])).precio).toBe('20.00');
    expect(await eventosDesde(antes, 'PRECIOS_ACTUALIZAR_MASIVO')).toHaveLength(0);
  });
});

describe('clientes y proveedores', () => {
  const cliente = (nombre: string, extra: any = {}) => ({
    nombre, tipoDocumento: 96, nroDocumento: '41000001', condicionIva: 5, razonSocial: null, direccion: null, telefono: null, idLista: null, ...extra,
  });
  const idCliente = async (nombre: string) => num((await q1('SELECT id FROM clientes WHERE nombre = ?', [nombre])).id);

  test('CA-06 clientes: alta, modificación, sin cambios, baja y borrado físico', async () => {
    expect((await api.post('/clientes/agregar', cliente('DE CLIENTE A'))).body).toBe('OK');
    const id = await idCliente('DE CLIENTE A');
    const alta = await eventos('CLIENTE_CREAR', id);
    expect(alta).toHaveLength(1);
    expect(alta[0].entidad).toBe('clientes');
    expect(alta[0].datosDespues).toMatchObject({ nombre: 'DE CLIENTE A', nroDocumento: '41000001', condicionIva: 5 });
    expect(JSON.stringify(alta[0].datosDespues)).not.toMatch(/telefono|direccion/);

    // Modificar un campo: solo ese campo, antes y después.
    const mod = await api.put('/clientes/modificar', { id, ...cliente('DE CLIENTE B') });
    expect(mod.body).toBe('OK');
    const m = await eventos('CLIENTE_MODIFICAR', id);
    expect(m).toHaveLength(1);
    expect(m[0].datosAntes).toEqual({ nombre: 'DE CLIENTE A' });
    expect(m[0].datosDespues).toEqual({ nombre: 'DE CLIENTE B' });

    // Sin cambios, o solo teléfono (no se audita): sin evento nuevo.
    await api.put('/clientes/modificar', { id, ...cliente('DE CLIENTE B') });
    await api.put('/clientes/modificar', { id, ...cliente('DE CLIENTE B', { telefono: '1155550000' }) });
    expect(await eventos('CLIENTE_MODIFICAR', id)).toHaveLength(1);

    // Con movimientos (un presupuesto): baja lógica.
    await insertar(`INSERT INTO presupuestos (idCliente, idUsuario, fecha, validezHasta, total) VALUES (?, 2, CURDATE(), CURDATE(), 0)`, [id]);
    expect((await api.delete(`/clientes/eliminar/${id}`)).body).toBe('BAJA');
    const baja = await eventos('CLIENTE_BAJA', id);
    expect(baja).toHaveLength(1);
    expect(baja[0].datosAntes).toMatchObject({ nombre: 'DE CLIENTE B' });

    // Sin movimientos: borrado físico.
    expect((await api.post('/clientes/agregar', cliente('DE CLIENTE C', { nroDocumento: '41000002' }))).body).toBe('OK');
    const idC = await idCliente('DE CLIENTE C');
    expect((await api.delete(`/clientes/eliminar/${idC}`)).body).toBe('OK');
    const fisico = await eventos('CLIENTE_ELIMINAR', idC);
    expect(fisico).toHaveLength(1);
    expect(fisico[0].datosAntes).toMatchObject({ nombre: 'DE CLIENTE C' });

    // Consumidor final: protegido, sin evento.
    const antes = await ultimoEventoId();
    expect((await api.delete('/clientes/eliminar/1')).body).toBe('PROTEGIDO');
    expect(await eventosDesde(antes, 'CLIENTE_BAJA')).toHaveLength(0);
    expect(await eventosDesde(antes, 'CLIENTE_ELIMINAR')).toHaveLength(0);
  });

  test('CA-07 proveedores: alta y modificación (la baja tiene su propio handoff)', async () => {
    expect((await api.post('/proveedores/agregar', { nombre: 'DE PROV A', cuit: '30700000001' })).body).toBe('OK');
    const id = num((await q1("SELECT id FROM proveedores WHERE nombre = 'DE PROV A'")).id);
    const alta = await eventos('PROVEEDOR_CREAR', id);
    expect(alta).toHaveLength(1);
    expect(alta[0].entidad).toBe('proveedores');
    expect(alta[0].datosDespues).toMatchObject({ nombre: 'DE PROV A', cuit: '30700000001' });

    const base = { id, nombre: 'DE PROV A', razonSocial: null, cuit: '30700000001', telefono: null, email: null, direccion: null };
    expect((await api.put('/proveedores/modificar', { ...base, nombre: 'DE PROV B' })).body).toBe('OK');
    const m = await eventos('PROVEEDOR_MODIFICAR', id);
    expect(m).toHaveLength(1);
    expect(m[0].datosAntes).toEqual({ nombre: 'DE PROV A' });
    expect(m[0].datosDespues).toEqual({ nombre: 'DE PROV B' });

    await api.put('/proveedores/modificar', { ...base, nombre: 'DE PROV B' });
    await api.put('/proveedores/modificar', { ...base, nombre: 'DE PROV B', telefono: '1144440000' });
    expect(await eventos('PROVEEDOR_MODIFICAR', id)).toHaveLength(1);
  });
});

describe('usuarios', () => {
  test('CA-08 usuarios: alta y modificación con cambio de cargo y de clave, sin secretos en el evento', async () => {
    const alta = await api.post('/usuarios/agregar', { nombre: 'DE USER 1', email: 'de.user1@test.com', pass: 'clave-secreta-1', cargo: { id: 3 } });
    expect(alta.body).toBe('OK');
    const id = num((await q1("SELECT id FROM usuarios WHERE nombre = 'DE USER 1'")).id);
    const creado = await eventos('USUARIO_CREAR', id);
    expect(creado).toHaveLength(1);
    expect(creado[0].datosDespues).toMatchObject({ nombre: 'DE USER 1', cargo: 'EMPLEADO' });

    const mod = await api.put('/usuarios/modificar', { id, nombre: 'DE USER 1', email: 'de.user1@test.com', pass: 'nueva-clave-2', cargo: { id: 2 } });
    expect(mod.body).toBe('OK');
    const m = await eventos('USUARIO_MODIFICAR', id);
    expect(m).toHaveLength(1);
    expect(m[0].datosAntes).toEqual({ cargo: 'EMPLEADO' });
    expect(m[0].datosDespues).toEqual({ cargo: 'ENCARGADO', claveCambiada: true });

    const hash = (await q1('SELECT pass FROM usuarios WHERE id = ?', [id])).pass as string;
    for (const e of [...creado, ...m]) {
      const texto = textoEvento(e);
      expect(texto).not.toContain(hash);
      expect(texto).not.toContain('clave-secreta-1');
      expect(texto).not.toContain('nueva-clave-2');
    }

    // Modificar sin cambiar nada: sin evento nuevo.
    await api.put('/usuarios/modificar', { id, nombre: 'DE USER 1', email: 'de.user1@test.com', pass: '', cargo: { id: 2 } });
    expect(await eventos('USUARIO_MODIFICAR', id)).toHaveLength(1);
  });
});

describe('configuración', () => {
  test('CA-09 parámetros genéricos: lista blanca de claves', async () => {
    const actual = (await q1("SELECT valor FROM parametros WHERE clave = 'repuestos'")).valor;
    const nuevo = actual === 'true' ? 'false' : 'true';
    const antes = await ultimoEventoId();
    const res = await api.put('/parametros/actualizar', { clave: 'repuestos', valor: nuevo });
    expect(res.status).toBe(200);
    const ev = (await eventosDesde(antes, 'PARAMETRO_ACTUALIZAR')).filter((e: any) => e.datosDespues?.clave === 'repuestos');
    expect(ev).toHaveLength(1);
    expect(ev[0].entidad).toBe('parametros');
    expect(ev[0].datosAntes).toEqual({ clave: 'repuestos', valor: actual });
    expect(ev[0].datosDespues).toEqual({ clave: 'repuestos', valor: nuevo });

    // Mismo valor otra vez: sin evento.
    const antes2 = await ultimoEventoId();
    await api.put('/parametros/actualizar', { clave: 'repuestos', valor: nuevo });
    expect(await eventosDesde(antes2, 'PARAMETRO_ACTUALIZAR')).toHaveLength(0);

    // Clave fuera de la lista: 400 y no se toca.
    const horaAntes = (await q1("SELECT valor FROM parametros WHERE clave = 'hora'")).valor;
    const mala = await api.put('/parametros/actualizar', { clave: 'hora', valor: '03:33' });
    expect(mala.status).toBe(400);
    expect(mala.body.code).toBe('VALIDACION');
    expect((await q1("SELECT valor FROM parametros WHERE clave = 'hora'")).valor).toBe(horaAntes);
  });

  test('CA-10 facturación: solo campos cambiados y ningún certificado en el evento', async () => {
    const antes = await ultimoEventoId();
    const f = original.facturacion;
    const res = await api.post('/parametros/actualizar-facturacion', {
      condicion: f.condicion, cuil: 20123456786, puntoVta: 7, razon: f.razon, direccion: f.direccion, certificado: 'SECRETO-XYZ', clave: 'OTRO-SECRETO',
    });
    expect(res.status).toBe(200);
    const ev = await eventosDesde(antes, 'FACTURACION_CONFIG_ACTUALIZAR');
    expect(ev).toHaveLength(1);
    expect(ev[0].entidad).toBe('parametros');
    expect(ev[0].datosDespues).toEqual({ cuil: 20123456786, puntoVta: 7 });
    expect(ev[0].datosAntes).toEqual({ cuil: num(f.cuil), puntoVta: num(f.puntoVta) });
    const crudo = JSON.stringify(await q('SELECT * FROM eventos WHERE id = ?', [ev[0].id]));
    expect(crudo).not.toContain('SECRETO-XYZ');
    expect(crudo).not.toContain('OTRO-SECRETO');
  });

  test('CA-11 la importación de configuración deja el usuario del header en el evento', async () => {
    await q("UPDATE parametros SET valor = '__sin_migrar__' WHERE clave = 'borrarVentas'");
    const antes = await ultimoEventoId();
    const res = await api.post('/parametros/comercio/importar', { valores: { borrarVentas: true } });
    expect(res.status).toBe(200);
    const ev = await eventosDesde(antes, 'PARAMETROS_COMERCIO_IMPORTAR');
    expect(ev).toHaveLength(1);
    expect(ev[0].idUsuario).toBe(IDS.usuarioAdmin);
  });
});

describe('limpieza', () => {
  test('CA-12 PUT /movimientos/eliminar ya no existe; /movimientos/anular sigue', async () => {
    const eliminar = await api.put('/movimientos/eliminar', { id: 1, idCaja: IDS.cajaAbierta, monto: 1, tipoMovimiento: 'ENTRADA' });
    expect(eliminar.status).toBe(404);
    const anular = await api.put('/movimientos/anular', { id: 987654321 });
    expect(anular.status).not.toBe(404);
  });

  test('CA-13 PUT /cajas/finalizar responde igual y registra RUTA_DEPRECADA', async () => {
    const idCaja = await insertar(
      `INSERT INTO cajas (idResponsable, fecha, hora, inicial, ventas, entradas, salidas, finalizada) VALUES (?, CURDATE(), '03:51', 0, 0, 0, 0, 0)`, [IDS.usuarioAdmin]);
    const espia = jest.spyOn(logger, 'error').mockImplementation((() => logger) as any); // sin efectos: no hay que encolar nada en ErrorBatchService (abre un timer y Jest no cierra)
    try {
      const res = await api.put('/cajas/finalizar', { idCaja, finalizada: 1 });
      expect(res.status).toBe(200);
      expect(res.body).toBe('OK');
      const llamada = espia.mock.calls.map(c => c[0] as any).find(c => c?.code === 'RUTA_DEPRECADA');
      expect(llamada).toBeDefined();
      expect(String(llamada.message)).toContain('/cajas/finalizar');
    } finally { espia.mockRestore(); }
    expect((await q1('SELECT finalizada FROM cajas WHERE id = ?', [idCaja])).finalizada).toBe(1);
  });

  test('CA-14 la migration que dropea usuarios_movimientos es idempotente y el catálogo ya no la lista', async () => {
    const migration = require('../../src/db/tasks/20261210100000_drop_usuarios_movimientos.js');
    const k = knexLib({ client: 'mysql2', connection: config.db, pool: { min: 1, max: 1 } });
    try {
      await k.raw('CREATE TABLE IF NOT EXISTS usuarios_movimientos (id INT PRIMARY KEY)');
      await migration.up(k);
      expect((await k.raw("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuarios_movimientos'"))[0][0].n).toBe(0);
      await expect(migration.up(k)).resolves.not.toThrow();
    } finally { await k.destroy(); }
    const catalogo = require('../../src/db/catalogo/relaciones');
    expect(catalogo.auditoria.filter((r: any) => r.hija === 'usuarios_movimientos')).toHaveLength(0);
  });
});
