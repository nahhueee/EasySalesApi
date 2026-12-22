// Alta de producto con proveedores desde la pestaña "Proveedores" (pedido de Nahu, 2026-12-22).
import { api } from '../helpers/api';
import { insertar, q, q1, num } from '../helpers/db';

const P = { a: 0, b: 0 };

const alta = (codigo: string, extra: any) => api.post('/productos/agregar', {
  codigo, nombre: `ALTA PROVEEDORES ${codigo}`, unidad: 'UNI', tipoPrecio: '$', costo: 10, precio: 20,
  cantidad: 0, faltante: 1, soloPrecio: false, idUsuario: 2, ...extra,
});

const producto = (codigo: string) => q1('SELECT id, idProveedor FROM productos WHERE codigo = ?', [codigo]);
const filas = (idProducto: number) => q(
  'SELECT idProveedor, codigoProveedor, costo, esPrincipal FROM productos_proveedores WHERE idProducto = ? ORDER BY id',
  [idProducto]);

beforeAll(async () => {
  P.a = await insertar(`INSERT INTO proveedores (nombre) VALUES ('PROVEEDOR ALTA A')`);
  P.b = await insertar(`INSERT INTO proveedores (nombre) VALUES ('PROVEEDOR ALTA B')`);
});

test('guarda todos los proveedores y el principal queda en productos.idProveedor', async () => {
  const res = await alta('T-PROV1', { proveedores: [
    { idProveedor: P.a, codigoProveedor: 'A-1', costo: 8, esPrincipal: false },
    { idProveedor: P.b, codigoProveedor: null, costo: null, esPrincipal: true },
  ] });
  expect(res.body).toBe('OK');

  const p = await producto('T-PROV1');
  expect(p.idProveedor).toBe(P.b);

  const r = await filas(p.id);
  expect(r.map((x: any) => [x.idProveedor, x.codigoProveedor, num(x.esPrincipal)]))
    .toEqual([[P.a, 'A-1', 0], [P.b, null, 1]]);
  expect(num(r[0].costo)).toBe(8);
  expect(r[1].costo).toBeNull();
});

test('proveedor repetido: no se guarda ni el producto', async () => {
  const res = await alta('T-PROV2', { proveedores: [
    { idProveedor: P.a, esPrincipal: true },
    { idProveedor: P.a, esPrincipal: false },
  ] });
  expect(res.status).toBe(500);
  expect(await q('SELECT id FROM productos WHERE codigo = ?', ['T-PROV2'])).toHaveLength(0);
});

test('sin lista, idProveedor sigue funcionando como antes', async () => {
  const res = await alta('T-PROV3', { idProveedor: P.a });
  expect(res.body).toBe('OK');

  const p = await producto('T-PROV3');
  expect(p.idProveedor).toBe(P.a);
  const r = await filas(p.id);
  expect(r).toHaveLength(1);
  expect(num(r[0].esPrincipal)).toBe(1);
  expect(num(r[0].costo)).toBe(10);
});
