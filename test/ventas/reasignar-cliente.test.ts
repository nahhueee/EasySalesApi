// Ventas — reasignar al facturar (documentos/handoff_reasignar_cliente_venta.md, CA-01 a CA-13).
// Cada test crea sus propias ventas; los saldos y la caja se verifican como DELTA porque el seed se comparte.
import { api, entregar } from '../helpers/api';
import { caja, insertar, q, q1, saldoCC, num } from '../helpers/db';
import { IDS, TP, CONSUMIDOR_FINAL } from '../helpers/ids';

const URL = '/ventas/reasignar-cliente';
const DESTINO = IDS.clienteSinSaldo; // 3

/** Venta de contado a Consumidor Final (por defecto $1000 en efectivo). */
async function ventaCF(pagos = [{ idTipoPago: TP.EFECTIVO, monto: 1000 }]): Promise<number> {
  const res = await entregar({ idCliente: CONSUMIDOR_FINAL, pagos });
  expect(res.status).toBe(200);
  return Number(res.body);
}
const reasignar = (idVenta: number, idClienteNuevo: number) => api.post(URL, { idVenta, idClienteNuevo });
const movs = (idCliente: number, idVenta: number) => q(
  'SELECT tipo, debe, haber FROM cuenta_corriente_movimientos WHERE idCliente = ? AND idReferencia = ? ORDER BY id', [idCliente, idVenta]);
const clienteDe = async (idVenta: number) => num((await q1('SELECT idCliente FROM ventas WHERE id = ?', [idVenta])).idCliente);
const eventos = (idVenta: number) => q(
  `SELECT accion, entidad, entidadId, datosAntes, datosDespues, idUsuario FROM eventos
   WHERE accion = 'VENTA_REASIGNAR_CLIENTE' AND entidadId = ?`, [idVenta]);
const json = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);

describe('ReasignarCliente', () => {
  test('reasigna una venta de contado y arma la libreta', async () => {
    const idVenta = await ventaCF();
    const saldoAntes = await saldoCC(DESTINO);

    const res = await reasignar(idVenta, DESTINO);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, idVenta, idCliente: DESTINO });

    expect(await clienteDe(idVenta)).toBe(DESTINO);
    const m = await movs(DESTINO, idVenta);
    expect(m.map(x => [x.tipo, num(x.debe), num(x.haber)])).toEqual([['venta', 1000, 0], ['entrega', 0, 1000]]);
    expect(await saldoCC(DESTINO)).toBe(saldoAntes);
    expect(await movs(CONSUMIDOR_FINAL, idVenta)).toHaveLength(0);
  });

  test('pago mixto genera un haber por pago', async () => {
    const idVenta = await ventaCF([{ idTipoPago: TP.EFECTIVO, monto: 600 }, { idTipoPago: TP.TRANSFERENCIA, monto: 400 }]);
    const saldoAntes = await saldoCC(DESTINO);

    expect((await reasignar(idVenta, DESTINO)).status).toBe(200);

    const m = await movs(DESTINO, idVenta);
    expect(m.map(x => [x.tipo, num(x.debe), num(x.haber)])).toEqual([['venta', 1000, 0], ['entrega', 0, 600], ['entrega', 0, 400]]);
    expect(await saldoCC(DESTINO)).toBe(saldoAntes);
  });

  test('registra el evento y no mueve la caja', async () => {
    const idVenta = await ventaCF();
    const cajaAntes = await caja(IDS.cajaAbierta);

    expect((await reasignar(idVenta, DESTINO)).status).toBe(200);

    const ev = await eventos(idVenta);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ entidad: 'ventas', idUsuario: IDS.usuarioAdmin });
    expect(json(ev[0].datosAntes).idCliente).toBe(CONSUMIDOR_FINAL);
    expect(json(ev[0].datosDespues).idCliente).toBe(DESTINO);
    expect(await caja(IDS.cajaAbierta)).toEqual(cajaAntes);
  });

  test('venta facturada: el comprobante no cambia', async () => {
    const idVenta = await ventaCF();
    await insertar(
      `INSERT INTO ventas_factura (idVenta, cae, caeVto, ticket, tipoFactura, neto, iva, dni, tipoDni, ptoVenta, condReceptor, receptorNombre)
       VALUES (?, '123', CURDATE(), 1, 6, 826.45, 173.55, 0, 99, 1, 5, 'JUAN PEREZ')`, [idVenta]);

    expect((await reasignar(idVenta, DESTINO)).status).toBe(200);

    const f = await q1('SELECT receptorNombre, cae FROM ventas_factura WHERE idVenta = ?', [idVenta]);
    // cae es columna numérica: mysql2 la devuelve como number (el test era frágil al esperar string).
    expect(f).toMatchObject({ receptorNombre: 'JUAN PEREZ' });
    expect(Number(f.cae)).toBe(123);
  });

  test('anular la venta reasignada mantiene la libreta en cero', async () => {
    const idVenta = await ventaCF();
    const saldoAntes = await saldoCC(DESTINO);
    expect((await reasignar(idVenta, DESTINO)).status).toBe(200);

    const baja = await api.put('/ventas/eliminar', { venta: { id: idVenta }, observacion: 'test' });
    expect(baja.status).toBe(200);

    expect(await saldoCC(DESTINO)).toBe(saldoAntes);
    const neto = await q1('SELECT COALESCE(SUM(debe) - SUM(haber), 0) AS neto FROM cuenta_corriente_movimientos WHERE idCliente = ? AND idReferencia = ?', [DESTINO, idVenta]);
    expect(num(neto.neto)).toBe(0);
  });
});

describe('Rechazos', () => {
  const sinCambios = async (idVenta: number, clienteEsperado: number, idClienteDestino = DESTINO) => {
    expect(await clienteDe(idVenta)).toBe(clienteEsperado);
    expect(await movs(idClienteDestino, idVenta)).toHaveLength(0);
    expect(await eventos(idVenta)).toHaveLength(0);
  };

  test('venta de un cliente con nombre', async () => {
    const res = await entregar({ idCliente: DESTINO, pagos: [{ idTipoPago: TP.EFECTIVO, monto: 1000 }] });
    const idVenta = Number(res.body);
    const movsAntes = (await q('SELECT id FROM cuenta_corriente_movimientos WHERE idCliente = ?', [IDS.clienteConSaldo])).length;

    const r = await reasignar(idVenta, IDS.clienteConSaldo);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('VALIDACION');
    expect(await clienteDe(idVenta)).toBe(DESTINO);
    expect((await q('SELECT id FROM cuenta_corriente_movimientos WHERE idCliente = ?', [IDS.clienteConSaldo])).length).toBe(movsAntes);
    expect(await eventos(idVenta)).toHaveLength(0);
  });

  test('cliente destino inválido', async () => {
    const idVenta = await ventaCF();
    const idBaja = await insertar(
      `INSERT INTO clientes (nombre, tipoDocumento, nroDocumento, condicionIva, telefono, fechaBaja)
       VALUES ('CLIENTE TEST BAJA REASIGNAR', 96, 30999111, 5, NULL, NOW())`);

    for (const destino of [CONSUMIDOR_FINAL, 999999, idBaja]) {
      const r = await reasignar(idVenta, destino);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('VALIDACION');
    }
    await sinCambios(idVenta, CONSUMIDOR_FINAL);
  });

  test('venta anulada', async () => {
    const idVenta = await ventaCF();
    expect((await api.put('/ventas/eliminar', { venta: { id: idVenta }, observacion: 'test' })).status).toBe(200);

    const r = await reasignar(idVenta, DESTINO);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('VALIDACION');
    await sinCambios(idVenta, CONSUMIDOR_FINAL);
  });

  test('venta con nota de crédito', async () => {
    const idVenta = await ventaCF();
    await insertar(
      `INSERT INTO notas_credito (idVenta, tipo, cae, caeVto, ticket, ptoVenta, neto, iva, total, esParcial, fecha)
       VALUES (?, 13, 1, CURDATE(), 1, 1, 826.45, 173.55, 1000, 0, NOW())`, [idVenta]);

    const r = await reasignar(idVenta, DESTINO);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('VALIDACION');
    await sinCambios(idVenta, CONSUMIDOR_FINAL);
  });

  test('venta de un pedido', async () => {
    const idVenta = await ventaCF();
    const idPedido = await insertar(
      `INSERT INTO pedidos (idCliente, idUsuario, idCaja, fecha, total, estado, idVentaGenerada)
       VALUES (?, ?, ?, NOW(), 1000, 'entregado', ?)`, [DESTINO, IDS.usuarioAdmin, IDS.cajaAbierta, idVenta]);
    expect(idPedido).toBeGreaterThan(0);

    const r = await reasignar(idVenta, DESTINO);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('VALIDACION');
    await sinCambios(idVenta, CONSUMIDOR_FINAL);
  });

  test('venta impaga o con pagos que no se mueven', async () => {
    const impaga = await ventaCF();
    await q('UPDATE ventas_pago SET realizado = 0 WHERE idVenta = ?', [impaga]);

    const conMedio = async (idTPago: number) => {
      const id = await ventaCF();
      await insertar(`INSERT INTO ventas_pagos_detalle (idVenta, idTPago, monto, origen) VALUES (?, ?, 1, 'venta')`, [id, idTPago]);
      return id;
    };
    const casos = [impaga, await conMedio(TP.CC), await conMedio(TP.SAF), await conMedio(TP.SENIA)];

    for (const idVenta of casos) {
      const r = await reasignar(idVenta, DESTINO);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('VALIDACION');
      await sinCambios(idVenta, CONSUMIDOR_FINAL);
    }
  });

  test('no se reasigna dos veces', async () => {
    const idVenta = await ventaCF();
    expect((await reasignar(idVenta, DESTINO)).status).toBe(200);

    for (const destino of [DESTINO, IDS.clienteConSaldo]) {
      const r = await reasignar(idVenta, destino);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('VALIDACION');
    }
    expect(await movs(DESTINO, idVenta)).toHaveLength(2);
    expect(await movs(IDS.clienteConSaldo, idVenta)).toHaveLength(0);
    expect(await eventos(idVenta)).toHaveLength(1);
  });
});

describe('Payload', () => {
  test('inválido o inexistente', async () => {
    for (const body of [{}, { idVenta: 0, idClienteNuevo: DESTINO }, { idVenta: 1 }]) {
      const r = await api.post(URL, body);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('VALIDACION');
    }
    const r = await reasignar(99999999, DESTINO);
    expect(r.status).toBe(404);
  });
});
