// Filtro por tipo de pago en el listado de ventas (documentos/handoff_filtro_tipo_pago.md: CA-01 y CA-02).
import { api, ventaPayload } from '../helpers/api';
import { q, insertar, crearCaja } from '../helpers/db';
import { IDS, TP } from '../helpers/ids';

let idCaja: number;
let A: number, B: number, C: number, D: number;

async function vender(monto: number, pagos: { idTipoPago: number; monto: number }[], idCliente: number = 1) {
  const res = await api.post('/ventas/agregar', ventaPayload({
    idCaja, idCliente, pagos,
    items: [{ idProducto: IDS.productoSimple, cantidad: monto / 100, precio: 100 }],
  }));
  expect(res.status).toBe(200);
  return Number(res.body);
}

async function listar(extra: Record<string, any> = {}) {
  const res = await api.post('/ventas/obtener',
    { caja: idCaja, cliente: 0, estado: '', pagina: 1, tamanioPagina: 10, ...extra });
  expect(res.status).toBe(200);
  return { ids: res.body.registros.map((v: any) => v.id), total: res.body.total };
}

beforeAll(async () => {
  idCaja = await crearCaja();
  A = await vender(100, [{ idTipoPago: TP.EFECTIVO, monto: 100 }]);
  B = await vender(200, [{ idTipoPago: TP.TRANSFERENCIA, monto: 200 }]);
  C = await vender(200, [{ idTipoPago: TP.EFECTIVO, monto: 100 }, { idTipoPago: TP.TRANSFERENCIA, monto: 100 }]);
  D = await vender(100, [{ idTipoPago: TP.CC, monto: 0 }], IDS.clienteSinSaldo);
  await insertar(
    "INSERT INTO ventas_pagos_detalle (idVenta, idTPago, monto, origen) VALUES (?, ?, 100, 'cobro')",
    [D, TP.TRANSFERENCIA]);
});

test('CA-01 filtrar por tipo de pago', async () => {
  expect(await listar({ idTipoPago: TP.TRANSFERENCIA })).toEqual({ ids: [C, B], total: 2 });
  expect(await listar({ idTipoPago: TP.EFECTIVO })).toEqual({ ids: [C, A], total: 2 });
  expect(await listar({ idTipoPago: TP.TRANSFERENCIA, tamanioPagina: 1 })).toEqual({ ids: [C], total: 2 });
});

test('CA-02 combinar con estado y sin filtro', async () => {
  await q('UPDATE ventas SET fechaBaja = NOW() WHERE id IN (?, ?)', [A, B]);

  expect((await listar({ idTipoPago: TP.TRANSFERENCIA, estado: 'Anuladas' })).ids).toEqual([B]);
  for (const sinFiltro of [{}, { idTipoPago: 0 }, { idTipoPago: 'abc' }]) {
    expect((await listar(sinFiltro)).ids).toEqual([D, C, B, A]);
  }
});
