// Baja de proveedores: se bloquea si hay saldo o productos activos, y se audita (PROVEEDOR_BAJA).
// handoff_proveedores_baja_bloqueo_auditoria.md (§7, CA-01 a CA-10). Decisiones de §2 confirmadas por Nahu el 2026-12-10.
// Cada test crea sus propios proveedores por API (el seed no trae ninguno). La base es compartida: los eventos se
// comparan por entidadId del proveedor creado, no por totales.
import { api } from '../helpers/api';
import { q, q1, insertar, num } from '../helpers/db';
import { IDS } from '../helpers/ids';
import { EventosRepo } from '../../src/data/eventosRepository';

let contador = 0;
async function proveedor(o: { deudaInicial?: number } = {}): Promise<{ id: number; nombre: string }> {
  const nombre = `PROV BAJA ${++contador}`;
  const res = await api.post('/proveedores/agregar', { nombre, ...(o.deudaInicial ? { deudaInicial: o.deudaInicial } : {}) });
  expect(res.status).toBe(200);
  const fila = await q1('SELECT id FROM proveedores WHERE nombre = ?', [nombre]);
  return { id: fila.id, nombre };
}
const asociarProducto = async (idProveedor: number, idProducto = IDS.productoSimple) => {
  const res = await api.put('/productos/proveedores/guardar', { idProducto, idProveedor });
  expect(res.status).toBe(200);
};
const baja = (id: number) => api.delete(`/proveedores/eliminar/${id}`);
const estado = async (id: number) => ({
  dadoDeBaja: (await q1('SELECT fechaBaja IS NOT NULL AS b FROM proveedores WHERE id = ?', [id])).b === 1,
  eventos: num((await q1("SELECT COUNT(*) AS n FROM eventos WHERE accion = 'PROVEEDOR_BAJA' AND entidadId = ?", [id])).n),
});

afterAll(async () => {
  // La asociación al producto 10 es compartida con otros tests: se limpia (el espejo productos.idProveedor no se toca acá).
  await q("DELETE FROM productos_proveedores WHERE idProveedor IN (SELECT id FROM (SELECT id FROM proveedores WHERE nombre LIKE 'PROV BAJA %') x)");
});

describe('bloqueo', () => {
  test('CA-01 con deuda', async () => {
    const p = await proveedor({ deudaInicial: 1000 });
    const res = await baja(p.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PROVEEDOR_CON_SALDO');
    expect(res.body.message).toContain('1000');
    expect(await estado(p.id)).toEqual({ dadoDeBaja: false, eventos: 0 });
  });

  test('CA-02 saldo a favor', async () => {
    const p = await proveedor();
    const aj = await api.post('/proveedores/ajuste', { idProveedor: p.id, monto: 500, sentido: 'haber', observacion: 'test' });
    expect(aj.status).toBe(200);
    expect(num((await q1('SELECT saldo FROM proveedor_cuenta_movimientos WHERE idProveedor = ? ORDER BY id DESC LIMIT 1', [p.id])).saldo)).toBe(-500);
    const res = await baja(p.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PROVEEDOR_CON_SALDO');
    expect(await estado(p.id)).toEqual({ dadoDeBaja: false, eventos: 0 });
  });

  test('CA-03 con productos', async () => {
    const p = await proveedor();
    await asociarProducto(p.id);
    const res = await baja(p.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PROVEEDOR_CON_PRODUCTOS');
    expect(await estado(p.id)).toEqual({ dadoDeBaja: false, eventos: 0 });
    expect(num((await q1('SELECT COUNT(*) AS n FROM productos_proveedores WHERE idProveedor = ?', [p.id])).n)).toBe(1);
  });

  test('CA-03b el producto asociado solo por productos.idProveedor (espejo) también bloquea', async () => {
    const p = await proveedor();
    const idProducto = await insertar(
      `INSERT INTO productos (codigo, nombre, cantidad, tipoPrecio, sumarIva, costo, precio, redondeo, porcentaje,
         vencimiento, faltante, unidad, imagen, soloPrecio, idCategoria, fechaBaja, idProveedor)
       VALUES (?, 'PRODUCTO PROV ESPEJO', 0, '$', 0, 1, 2, 0, NULL, NULL, 0, 'UNI', NULL, 0, NULL, NULL, ?)`, [`BAJA-ESP-${p.id}`, p.id]);
    const res = await baja(p.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PROVEEDOR_CON_PRODUCTOS');
    await q('UPDATE productos SET fechaBaja = NOW() WHERE id = ?', [idProducto]);
  });

  test('CA-04 orden de los chequeos: con deuda y productos gana el saldo', async () => {
    const p = await proveedor({ deudaInicial: 1000 });
    await asociarProducto(p.id);
    const res = await baja(p.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PROVEEDOR_CON_SALDO');
    expect(await estado(p.id)).toEqual({ dadoDeBaja: false, eventos: 0 });
  });
});

describe('baja', () => {
  test('CA-05 al día y sin productos: baja y evento', async () => {
    const p = await proveedor();
    const res = await baja(p.id);
    expect(res.status).toBe(200);
    expect(res.body).toBe('OK');
    expect(await estado(p.id)).toEqual({ dadoDeBaja: true, eventos: 1 });
    const ev = await q1(
      `SELECT accion, entidad, entidadId, idUsuario, descripcion,
              JSON_UNQUOTE(JSON_EXTRACT(datosAntes, '$.nombre')) AS nombre, JSON_EXTRACT(datosAntes, '$.saldo') AS saldo
         FROM eventos WHERE accion = 'PROVEEDOR_BAJA' AND entidadId = ?`, [p.id]);
    expect(ev.entidad).toBe('proveedores');
    expect(ev.idUsuario).toBe(IDS.usuarioAdmin);
    expect(ev.descripcion).toContain(p.nombre);
    expect(ev.nombre).toBe(p.nombre);
    expect(num(ev.saldo)).toBe(0);
  });

  test('CA-06 con la cuenta saldada se puede dar de baja', async () => {
    const p = await proveedor({ deudaInicial: 1000 });
    const aj = await api.post('/proveedores/ajuste', { idProveedor: p.id, monto: 1000, sentido: 'haber', observacion: 'saldado' });
    expect(aj.status).toBe(200);
    const res = await baja(p.id);
    expect(res.status).toBe(200);
    expect(await estado(p.id)).toEqual({ dadoDeBaja: true, eventos: 1 });
  });

  test('CA-07 un producto dado de baja no bloquea', async () => {
    const p = await proveedor();
    const idProducto = await insertar(
      `INSERT INTO productos (codigo, nombre, cantidad, tipoPrecio, sumarIva, costo, precio, redondeo, porcentaje,
         vencimiento, faltante, unidad, imagen, soloPrecio, idCategoria, fechaBaja, idProveedor)
       VALUES (?, 'PRODUCTO PROV DE BAJA', 0, '$', 0, 1, 2, 0, NULL, NULL, 0, 'UNI', NULL, 0, NULL, NOW(), ?)`, [`BAJA-PB-${p.id}`, p.id]);
    await insertar('INSERT INTO productos_proveedores (idProducto, idProveedor) VALUES (?, ?)', [idProducto, p.id]);
    const res = await baja(p.id);
    expect(res.status).toBe(200);
    expect(await estado(p.id)).toEqual({ dadoDeBaja: true, eventos: 1 });
  });

  test('CA-08 idempotente: dar de baja a uno ya dado de baja no duplica el evento', async () => {
    const p = await proveedor();
    expect((await baja(p.id)).status).toBe(200);
    const fecha = (await q1('SELECT fechaBaja FROM proveedores WHERE id = ?', [p.id])).fechaBaja;
    const res = await baja(p.id);
    expect(res.status).toBe(200);
    expect(res.body).toBe('OK');
    expect((await estado(p.id)).eventos).toBe(1);
    expect((await q1('SELECT fechaBaja FROM proveedores WHERE id = ?', [p.id])).fechaBaja).toEqual(fecha);
  });

  test('CA-09 proveedor inexistente', async () => {
    const antes = num((await q1("SELECT COUNT(*) AS n FROM eventos WHERE accion = 'PROVEEDOR_BAJA'")).n);
    const res = await baja(999999);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
    expect(num((await q1("SELECT COUNT(*) AS n FROM eventos WHERE accion = 'PROVEEDOR_BAJA'")).n)).toBe(antes);
  });

  test('CA-10 si falla el evento no hay baja (misma transacción)', async () => {
    const p = await proveedor();
    const espia = jest.spyOn(EventosRepo, 'Registrar').mockRejectedValueOnce(new Error('falla simulada del evento'));
    try {
      const res = await baja(p.id);
      expect(res.status).not.toBe(200);
    } finally { espia.mockRestore(); }
    expect(await estado(p.id)).toEqual({ dadoDeBaja: false, eventos: 0 });
  });
});
