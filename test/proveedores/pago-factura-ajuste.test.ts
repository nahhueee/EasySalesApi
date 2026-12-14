// Pago a proveedor: elegir factura pendiente y aplicar recargo/descuento.
// Handoff: documentos/handoff_proveedores_pago_factura_ajuste.md (CA-01 a CA-11).
// Convención del ledger de proveedores: debe = lo que le debo; haber = lo que pagué/me descontaron.
// Cada criterio usa su propio proveedor (la base es compartida entre tests).
import { api } from '../helpers/api';
import { insertar, q, q1, num } from '../helpers/db';
import { IDS, TP } from '../helpers/ids';

const PAGAR = '/proveedores/pagar';
const mensaje = (res: any) => (typeof res.body === 'string' ? res.body : res.text);

const crearProveedor = (nombre: string) => insertar('INSERT INTO proveedores (nombre) VALUES (?)', [nombre]);

/** Carga una factura por la API (como lo hace la pantalla) y devuelve el id del movimiento. */
async function crearFactura(idProveedor: number, monto: number, comprobante: string): Promise<number> {
  const res = await api.post('/proveedores/factura', { idProveedor, monto, comprobante });
  expect(res.status).toBe(200);
  expect(mensaje(res)).toBe('OK');
  const f = await q1("SELECT id FROM proveedor_cuenta_movimientos WHERE idProveedor = ? AND tipo = 'factura' AND comprobante = ?", [idProveedor, comprobante]);
  return f.id;
}

const pagar = (body: any) => api.post(PAGAR, body);

async function saldo(idProveedor: number): Promise<number> {
  const r = await q1('SELECT saldo FROM proveedor_cuenta_movimientos WHERE idProveedor = ? ORDER BY id DESC LIMIT 1', [idProveedor]);
  return r ? num(r.saldo) : 0;
}
const cantMovs = async (idProveedor: number) =>
  num((await q1('SELECT COUNT(*) AS n FROM proveedor_cuenta_movimientos WHERE idProveedor = ?', [idProveedor])).n);
const salidasCaja = async () =>
  q1("SELECT COUNT(*) AS n, COALESCE(SUM(monto), 0) AS suma FROM cajas_movimientos WHERE idCaja = ? AND tipoMovimiento = 'SALIDA'", [IDS.cajaAbierta])
    .then((r: any) => ({ n: num(r.n), suma: num(r.suma) }));
const entradasCaja = async () =>
  q1("SELECT COUNT(*) AS n, COALESCE(SUM(monto), 0) AS suma FROM cajas_movimientos WHERE idCaja = ? AND tipoMovimiento = 'ENTRADA'", [IDS.cajaAbierta])
    .then((r: any) => ({ n: num(r.n), suma: num(r.suma) }));
const movsCajaTotal = async () => num((await q1('SELECT COUNT(*) AS n FROM cajas_movimientos WHERE idCaja = ?', [IDS.cajaAbierta])).n);

/** Pendiente de una factura calculado desde el ledger (fórmula de §3 del handoff). */
async function pendiente(idFactura: number): Promise<number> {
  const r = await q1(
    `SELECT f.debe
          + COALESCE((SELECT SUM(r.debe)  FROM proveedor_cuenta_movimientos r JOIN proveedor_cuenta_movimientos p ON p.id = r.idReferencia WHERE r.tipo='recargo'   AND r.anulado=0 AND p.idReferencia = f.id), 0)
          - COALESCE((SELECT SUM(p.haber) FROM proveedor_cuenta_movimientos p WHERE p.tipo='pago' AND p.anulado=0 AND p.idReferencia = f.id), 0)
          - COALESCE((SELECT SUM(d.haber) FROM proveedor_cuenta_movimientos d JOIN proveedor_cuenta_movimientos p ON p.id = d.idReferencia WHERE d.tipo='descuento' AND d.anulado=0 AND p.idReferencia = f.id), 0) AS pendiente
     FROM proveedor_cuenta_movimientos f WHERE f.id = ?`, [idFactura]);
  return num(r.pendiente);
}

const pendientesApi = async (idProveedor: number) => {
  const res = await api.get(`/proveedores/facturas-pendientes/${idProveedor}`);
  expect(res.status).toBe(200);
  return res.body as any[];
};

describe('proveedores: facturas pendientes', () => {
  // CA-01
  test('lista solo las facturas con pendiente', async () => {
    const p = await crearProveedor('PROV CA-01');
    const a = await crearFactura(p, 1000, 'A-1');
    const b = await crearFactura(p, 500, 'B-1');
    const c = await crearFactura(p, 300, 'C-1');
    expect(mensaje(await pagar({ idProveedor: p, monto: 500, idTipoPago: TP.TRANSFERENCIA, idFactura: b }))).toBe('OK');
    expect(mensaje(await api.put('/proveedores/anular-factura', { idMovimiento: c }))).toBe('OK');

    const antes = await cantMovs(p);
    const lista = await pendientesApi(p);
    expect(await cantMovs(p)).toBe(antes);

    expect(lista).toHaveLength(1);
    expect(lista[0]).toMatchObject({ id: a, comprobante: 'A-1', monto: 1000, pagado: 0, pendiente: 1000 });
  });
});

describe('proveedores: pago a factura', () => {
  // CA-02
  test('pago parcial deja el pendiente restante', async () => {
    const p = await crearProveedor('PROV CA-02');
    const f = await crearFactura(p, 1000, 'A-2');
    const saldoAntes = await saldo(p);

    const res = await pagar({ idProveedor: p, monto: 400, idTipoPago: TP.TRANSFERENCIA, idFactura: f });
    expect(res.status).toBe(200);
    expect(mensaje(res)).toBe('OK');

    const pago = await q1("SELECT haber, idReferencia FROM proveedor_cuenta_movimientos WHERE idProveedor = ? AND tipo = 'pago'", [p]);
    expect(num(pago.haber)).toBe(400);
    expect(pago.idReferencia).toBe(f);
    expect(await pendiente(f)).toBe(600);
    expect(await saldo(p)).toBe(saldoAntes - 400);

    const lista = await pendientesApi(p);
    expect(lista[0]).toMatchObject({ id: f, pagado: 400, pendiente: 600 });
  });

  // CA-07
  test('rechaza pagar más que el pendiente', async () => {
    const p = await crearProveedor('PROV CA-07');
    const f = await crearFactura(p, 1000, 'A-7');
    expect(mensaje(await pagar({ idProveedor: p, monto: 400, idTipoPago: TP.TRANSFERENCIA, idFactura: f }))).toBe('OK');
    const antes = await cantMovs(p);

    const res = await pagar({ idProveedor: p, monto: 700, idTipoPago: TP.TRANSFERENCIA, idFactura: f });
    expect(res.status).toBe(200);
    expect(mensaje(res)).toBe('El pago supera lo que falta pagar de la factura ($600).');
    expect(await cantMovs(p)).toBe(antes);
    expect(await pendiente(f)).toBe(600);
  });

  // CA-08
  test('rechaza factura ajena, anulada, saldada o inexistente', async () => {
    const p = await crearProveedor('PROV CA-08');
    const otro = await crearProveedor('PROV CA-08 OTRO');
    const ajena = await crearFactura(otro, 100, 'AJ-8');
    const anulada = await crearFactura(p, 100, 'AN-8');
    expect(mensaje(await api.put('/proveedores/anular-factura', { idMovimiento: anulada }))).toBe('OK');
    const saldada = await crearFactura(p, 100, 'SA-8');
    expect(mensaje(await pagar({ idProveedor: p, monto: 100, idTipoPago: TP.TRANSFERENCIA, idFactura: saldada }))).toBe('OK');

    const antesP = await cantMovs(p);
    const antesOtro = await cantMovs(otro);
    for (const idFactura of [ajena, anulada, saldada, 999999]) {
      const res = await pagar({ idProveedor: p, monto: 10, idTipoPago: TP.TRANSFERENCIA, idFactura });
      expect(res.status).toBe(200);
      expect(mensaje(res)).toBe('La factura no existe, no es de este proveedor o ya está saldada.');
    }
    expect(await cantMovs(p)).toBe(antesP);
    expect(await cantMovs(otro)).toBe(antesOtro);
  });

  // CA-09
  test('rechaza idFactura junto con comprobante', async () => {
    const p = await crearProveedor('PROV CA-09');
    const f = await crearFactura(p, 1000, 'A-9');
    const antes = await cantMovs(p);

    const res = await pagar({ idProveedor: p, monto: 100, idTipoPago: TP.TRANSFERENCIA, idFactura: f, comprobante: 'X-9' });
    expect(res.status).toBe(200);
    expect(mensaje(res)).toBe('No se puede indicar una factura y un nro de comprobante a la vez.');
    expect(await cantMovs(p)).toBe(antes);
    expect(await q("SELECT id FROM proveedor_cuenta_movimientos WHERE comprobante = 'X-9'")).toHaveLength(0);
  });
});

describe('proveedores: recargo/descuento en el pago', () => {
  // CA-03
  test('descuento porcentual salda la factura y saca de caja solo lo pagado', async () => {
    const p = await crearProveedor('PROV CA-03');
    const f = await crearFactura(p, 1000, 'A-3');
    const saldoAntes = await saldo(p);
    const cajaAntes = await salidasCaja();

    const res = await pagar({
      idProveedor: p, monto: 950, idTipoPago: TP.EFECTIVO, idCaja: IDS.cajaAbierta, idFactura: f,
      ajuste: { tipo: 'descuento', modo: 'porcentaje', numero: 5 },
    });
    expect(res.status).toBe(200);
    expect(mensaje(res)).toBe('OK');

    const pago = await q1("SELECT id, haber, idReferencia FROM proveedor_cuenta_movimientos WHERE idProveedor = ? AND tipo = 'pago'", [p]);
    expect(num(pago.haber)).toBe(950);
    expect(pago.idReferencia).toBe(f);
    const desc = await q1("SELECT haber, debe, idReferencia FROM proveedor_cuenta_movimientos WHERE idProveedor = ? AND tipo = 'descuento'", [p]);
    expect(num(desc.haber)).toBe(50);
    expect(num(desc.debe)).toBe(0);
    expect(desc.idReferencia).toBe(pago.id);

    expect(await pendiente(f)).toBe(0);
    expect(await saldo(p)).toBe(saldoAntes - 1000);
    const cajaDespues = await salidasCaja();
    expect(cajaDespues.n).toBe(cajaAntes.n + 1);
    expect(cajaDespues.suma).toBe(cajaAntes.suma + 950);
    const salida = await q1('SELECT monto FROM cajas_movimientos WHERE idProveedorMovimiento = ?', [pago.id]);
    expect(num(salida.monto)).toBe(950);
    expect(await pendientesApi(p)).toHaveLength(0);
  });

  // CA-04
  test('recargo de monto fijo salda la factura', async () => {
    const p = await crearProveedor('PROV CA-04');
    const f = await crearFactura(p, 1000, 'A-4');
    const saldoAntes = await saldo(p);
    const cajaAntes = await movsCajaTotal();

    const res = await pagar({
      idProveedor: p, monto: 1120, idTipoPago: TP.TRANSFERENCIA, idFactura: f,
      ajuste: { tipo: 'recargo', modo: 'monto', numero: 120 },
    });
    expect(res.status).toBe(200);
    expect(mensaje(res)).toBe('OK');

    const pago = await q1("SELECT id, haber FROM proveedor_cuenta_movimientos WHERE idProveedor = ? AND tipo = 'pago'", [p]);
    expect(num(pago.haber)).toBe(1120);
    const rec = await q1("SELECT debe, haber, idReferencia FROM proveedor_cuenta_movimientos WHERE idProveedor = ? AND tipo = 'recargo'", [p]);
    expect(num(rec.debe)).toBe(120);
    expect(num(rec.haber)).toBe(0);
    expect(rec.idReferencia).toBe(pago.id);

    expect(await pendiente(f)).toBe(0);
    expect(await saldo(p)).toBe(saldoAntes - 1000);
    expect(await movsCajaTotal()).toBe(cajaAntes); // transferencia: no toca la caja
  });

  // CA-05
  test('rechaza si el monto no es el total ajustado (pago parcial con ajuste)', async () => {
    const p = await crearProveedor('PROV CA-05');
    const f = await crearFactura(p, 1000, 'A-5');
    const antes = await cantMovs(p);
    const saldoAntes = await saldo(p);

    const res = await pagar({
      idProveedor: p, monto: 900, idTipoPago: TP.TRANSFERENCIA, idFactura: f,
      ajuste: { tipo: 'descuento', modo: 'porcentaje', numero: 5 },
    });
    expect(res.status).toBe(200);
    expect(mensaje(res)).toBe('El monto no coincide con la factura más el recargo/descuento.');
    expect(await cantMovs(p)).toBe(antes);
    expect(await saldo(p)).toBe(saldoAntes);
  });

  // CA-06
  test('rechaza ajuste sin factura', async () => {
    const p = await crearProveedor('PROV CA-06');
    const antes = await cantMovs(p);

    const res = await pagar({
      idProveedor: p, monto: 100, idTipoPago: TP.TRANSFERENCIA,
      ajuste: { tipo: 'descuento', modo: 'monto', numero: 10 },
    });
    expect(res.status).toBe(200);
    expect(mensaje(res)).toBe('El recargo/descuento solo se puede aplicar sobre una factura.');
    expect(await cantMovs(p)).toBe(antes);
  });
});

describe('proveedores: regresión del pago sin factura', () => {
  // CA-10
  test('pago a cuenta y compra contado se comportan como antes', async () => {
    const p = await crearProveedor('PROV CA-10');

    // (1) pago a cuenta
    expect(mensaje(await pagar({ idProveedor: p, monto: 200, idTipoPago: TP.TRANSFERENCIA }))).toBe('OK');
    const aCuenta = await q1("SELECT haber, idReferencia FROM proveedor_cuenta_movimientos WHERE idProveedor = ? AND tipo = 'pago'", [p]);
    expect(num(aCuenta.haber)).toBe(200);
    expect(aCuenta.idReferencia).toBeNull();
    expect(await saldo(p)).toBe(-200);

    // (2) compra contado con comprobante
    expect(mensaje(await pagar({ idProveedor: p, monto: 300, idTipoPago: TP.TRANSFERENCIA, comprobante: 'C-1' }))).toBe('OK');
    const factura = await q1("SELECT id, debe FROM proveedor_cuenta_movimientos WHERE idProveedor = ? AND tipo = 'factura' AND comprobante = 'C-1'", [p]);
    expect(num(factura.debe)).toBe(300);
    const pagoContado = await q1("SELECT haber, idReferencia FROM proveedor_cuenta_movimientos WHERE idProveedor = ? AND tipo = 'pago' AND haber = 300", [p]);
    expect(pagoContado.idReferencia).toBe(factura.id);
    expect(await saldo(p)).toBe(-200);

    expect(await q("SELECT id FROM proveedor_cuenta_movimientos WHERE idProveedor = ? AND tipo IN ('descuento','recargo')", [p])).toHaveLength(0);
  });
});

describe('proveedores: anulación de un pago con ajuste', () => {
  // CA-11
  test('anular el pago anula el descuento y reabre la factura', async () => {
    const p = await crearProveedor('PROV CA-11');
    const f = await crearFactura(p, 1000, 'A-11');
    const saldoAntes = await saldo(p);
    expect(mensaje(await pagar({
      idProveedor: p, monto: 950, idTipoPago: TP.EFECTIVO, idCaja: IDS.cajaAbierta, idFactura: f,
      ajuste: { tipo: 'descuento', modo: 'porcentaje', numero: 5 },
    }))).toBe('OK');
    const pago = await q1("SELECT id FROM proveedor_cuenta_movimientos WHERE idProveedor = ? AND tipo = 'pago'", [p]);
    const desc = await q1("SELECT id FROM proveedor_cuenta_movimientos WHERE idProveedor = ? AND tipo = 'descuento'", [p]);
    const entradasAntes = await entradasCaja();

    const res = await api.put('/proveedores/anular-pago', { idMovimiento: pago.id });
    expect(res.status).toBe(200);
    expect(mensaje(res)).toBe('OK');

    const pagoDb = await q1('SELECT anulado FROM proveedor_cuenta_movimientos WHERE id = ?', [pago.id]);
    const descDb = await q1('SELECT anulado FROM proveedor_cuenta_movimientos WHERE id = ?', [desc.id]);
    expect(num(pagoDb.anulado)).toBe(1);
    expect(num(descDb.anulado)).toBe(1);

    const ajustes = await q("SELECT debe, haber FROM proveedor_cuenta_movimientos WHERE idProveedor = ? AND tipo = 'ajuste' ORDER BY id", [p]);
    expect(ajustes.map(a => num(a.debe)).sort((x, y) => x - y)).toEqual([50, 950]);

    expect(await saldo(p)).toBe(saldoAntes);
    expect(await pendiente(f)).toBe(1000);
    expect((await pendientesApi(p)).map(x => x.id)).toContain(f);

    const entradasDespues = await entradasCaja();
    expect(entradasDespues.n).toBe(entradasAntes.n + 1);
    expect(entradasDespues.suma).toBe(entradasAntes.suma + 950);
  });
});
