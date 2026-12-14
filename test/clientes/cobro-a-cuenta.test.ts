// Cobro a cuenta de clientes: la Entrega de dinero acepta más que la deuda y el excedente queda a favor.
// Handoff: documentos/handoff_clientes_cobro_a_cuenta.md (CA-01 a CA-08).
// Convención del ledger de clientes: saldo > 0 = debe; saldo < 0 = saldo a favor.
// Cada criterio usa su propio cliente (la base es compartida entre tests).
import { api, entregar } from '../helpers/api';
import { caja, insertar, q, q1, saldoCC, num, contar } from '../helpers/db';
import { IDS, TP, CONSUMIDOR_FINAL } from '../helpers/ids';

const ENTREGA = '/cuentas/entrega';
const mensaje = (res: any) => (typeof res.body === 'string' ? res.body : res.text);

let n = 0;
const crearCliente = (nombre: string) =>
  insertar('INSERT INTO clientes (nombre, tipoDocumento, condicionIva) VALUES (?, 99, 5)', [`${nombre} ${++n}`]);

const cobrar = (idCliente: number, monto: number, idTPago: number, idCaja: number | null = null) =>
  api.put(ENTREGA, { monto, idTPago, idCliente, idCaja });

/** Venta a cuenta corriente de $300 (no paga nada) para el cliente. */
async function ventaCC300(idCliente: number): Promise<number> {
  const items = [{ idProducto: IDS.productoSimple, cantidad: 3, precio: 100 }];
  const res = await entregar({ idCliente, items, pagos: [{ idTipoPago: TP.CC, monto: 0 }] });
  expect(res.status).toBe(200);
  return Number(res.body);
}

const ledger = (idCliente: number) =>
  q('SELECT tipo, descripcion, debe, haber, saldo FROM cuenta_corriente_movimientos WHERE idCliente = ? ORDER BY id', [idCliente]);
const entregas = (idCliente: number) =>
  q('SELECT id, monto, idTPago, idCaja FROM ventas_entrega WHERE idCliente = ? ORDER BY id', [idCliente]);
const movsCaja = () => contar('cajas_movimientos', 'idCaja = ?', [IDS.cajaAbierta]);

describe('cobro a cuenta', () => {
  // CA-01
  test('cliente sin deuda deja saldo a favor', async () => {
    const cli = await crearCliente('COBRO CA-01');
    const movsAntes = await movsCaja();

    const res = await cobrar(cli, 1000, TP.TRANSFERENCIA);
    expect(res.status).toBe(200);
    expect(mensaje(res)).toBe('OK');

    const l: any[] = await ledger(cli);
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ tipo: 'entrega', descripcion: 'Cobro a cuenta' });
    expect([num(l[0].debe), num(l[0].haber), num(l[0].saldo)]).toEqual([0, 1000, -1000]);

    const e: any[] = await entregas(cli);
    expect(e).toHaveLength(1);
    expect(num(e[0].monto)).toBe(1000);
    expect(e[0].idTPago).toBe(TP.TRANSFERENCIA);
    expect(e[0].idCaja).toBeNull();
    expect(await contar('ventas_entrega_detalle', 'idEntrega = ?', [e[0].id])).toBe(0);
    expect(await movsCaja()).toBe(movsAntes);
  });

  // CA-02
  test('efectivo con caja suma la entrada', async () => {
    const cli = await crearCliente('COBRO CA-02');
    const antes = await caja(IDS.cajaAbierta);

    expect(mensaje(await cobrar(cli, 500, TP.EFECTIVO, IDS.cajaAbierta))).toBe('OK');

    expect(await saldoCC(cli)).toBe(-500);
    const e: any = (await entregas(cli))[0];
    expect(e.idCaja).toBe(IDS.cajaAbierta);
    expect(e.idTPago).toBe(TP.EFECTIVO);
    const mov: any = await q1("SELECT tipoMovimiento, monto FROM cajas_movimientos WHERE idEntrega = ?", [e.id]);
    expect(mov.tipoMovimiento).toBe('ENTRADA');
    expect(num(mov.monto)).toBe(500);
    expect((await caja(IDS.cajaAbierta)).entradas).toBe(antes.entradas + 500);
  });

  // CA-03
  test('mayor a la deuda cancela y deja el excedente a favor', async () => {
    const cli = await crearCliente('COBRO CA-03');
    const idVenta = await ventaCC300(cli);
    expect(await saldoCC(cli)).toBe(300);

    expect(mensaje(await cobrar(cli, 1000, TP.TRANSFERENCIA))).toBe('OK');

    const vp: any = await q1('SELECT realizado, entrega FROM ventas_pago WHERE idVenta = ?', [idVenta]);
    expect([num(vp.realizado), num(vp.entrega)]).toEqual([1, 300]);
    const e: any = (await entregas(cli))[0];
    const det: any = await q1('SELECT montoAplicado FROM ventas_entrega_detalle WHERE idEntrega = ?', [e.id]);
    expect(num(det.montoAplicado)).toBe(300);
    const ultimo: any = (await ledger(cli)).pop();
    expect([num(ultimo.haber), num(ultimo.saldo)]).toEqual([1000, -700]);
    expect(ultimo.descripcion).toBe('Entrega de dinero - $700 a cuenta');
  });

  // CA-04
  test('menor a la deuda se comporta como siempre', async () => {
    const cli = await crearCliente('COBRO CA-04');
    const idVenta = await ventaCC300(cli);

    expect(mensaje(await cobrar(cli, 100, TP.TRANSFERENCIA))).toBe('OK');

    const vp: any = await q1('SELECT realizado, entrega FROM ventas_pago WHERE idVenta = ?', [idVenta]);
    expect([num(vp.realizado), num(vp.entrega)]).toEqual([0, 100]);
    const ultimo: any = (await ledger(cli)).pop();
    expect([num(ultimo.haber), num(ultimo.saldo)]).toEqual([100, 200]);
    expect(ultimo.descripcion).toBe('Entrega de dinero');
    expect(((await entregas(cli))[0] as any).idTPago).toBe(TP.TRANSFERENCIA);
  });

  // CA-05
  test('el resumen de caja trae el medio de los cobros a cuenta', async () => {
    const a = await crearCliente('COBRO CA-05 EFEC');
    const b = await crearCliente('COBRO CA-05 TRANSF');
    expect(mensaje(await cobrar(a, 500, TP.EFECTIVO, IDS.cajaAbierta))).toBe('OK');
    expect(mensaje(await cobrar(b, 1000, TP.TRANSFERENCIA))).toBe('OK');

    const res = await api.get(`/cuentas/cobros-caja/${IDS.cajaAbierta}`);
    expect(res.status).toBe(200);
    const nombre = async (id: number) => ((await q1('SELECT nombre FROM clientes WHERE id = ?', [id])) as any).nombre;
    const filas: any[] = res.body;
    const na = await nombre(a), nb = await nombre(b);
    expect(filas.find(c => c.cliente === na)).toMatchObject({ monto: 500, metodo: 'EFECTIVO', asociacion: 'esta-caja' });
    expect(filas.find(c => c.cliente === nb)).toMatchObject({ monto: 1000, metodo: 'TRANSFERENCIA', asociacion: 'sin-asociar' });
  });

  // CA-06
  test('revertir deja el saldo y la caja como antes', async () => {
    const cli = await crearCliente('COBRO CA-06');
    const antes = await caja(IDS.cajaAbierta);
    expect(mensaje(await cobrar(cli, 500, TP.EFECTIVO, IDS.cajaAbierta))).toBe('OK');
    const e: any = (await entregas(cli))[0];

    const res = await api.put('/cuentas/revertir-entrega', { idEntrega: e.id });
    expect(res.status).toBe(200);
    expect(mensaje(res)).toBe('OK');

    expect(await saldoCC(cli)).toBe(0);
    expect(await entregas(cli)).toHaveLength(0);
    const despues = await caja(IDS.cajaAbierta);
    expect(despues.entradas - antes.entradas).toBe(500);
    expect(despues.salidas - antes.salidas).toBe(500);
    const sal: any = await q1("SELECT monto FROM cajas_movimientos WHERE idCaja = ? AND tipoMovimiento = 'SALIDA' ORDER BY id DESC LIMIT 1", [IDS.cajaAbierta]);
    expect(num(sal.monto)).toBe(500);
  });

  // CA-07
  describe('validaciones', () => {
    const baja = async () => {
      const id = await crearCliente('COBRO CA-07 BAJA');
      await q('UPDATE clientes SET fechaBaja = NOW() WHERE id = ?', [id]);
      return id;
    };
    const casos: [string, () => Promise<{ idCliente: number; monto: number; idTPago: number; idCaja: number | null }>, RegExp][] = [
      ['Consumidor Final', async () => ({ idCliente: CONSUMIDOR_FINAL, monto: 100, idTPago: TP.TRANSFERENCIA, idCaja: null }), /Consumidor Final/],
      ['cliente dado de baja', async () => ({ idCliente: await baja(), monto: 100, idTPago: TP.TRANSFERENCIA, idCaja: null }), /no existe o está dado de baja/],
      ['cliente inexistente', async () => ({ idCliente: 99999999, monto: 100, idTPago: TP.TRANSFERENCIA, idCaja: null }), /no existe o está dado de baja/],
      ['monto 0', async () => ({ idCliente: await crearCliente('COBRO CA-07 M0'), monto: 0, idTPago: TP.TRANSFERENCIA, idCaja: null }), /mayor a 0/],
      ['efectivo en caja cerrada', async () => ({ idCliente: await crearCliente('COBRO CA-07 CC'), monto: 100, idTPago: TP.EFECTIVO, idCaja: IDS.cajaCerrada }), /cerrada/],
    ];
    test.each(casos)('%s: mensaje y nada cambia', async (_n, armar, esperado) => {
      const body = await armar();
      const antes = {
        entregas: await contar('ventas_entrega'), ledger: await contar('cuenta_corriente_movimientos'),
        caja: await contar('cajas_movimientos'),
      };
      const res = await api.put(ENTREGA, body);
      expect(res.status).toBe(200);
      expect(mensaje(res)).not.toBe('OK');
      expect(mensaje(res)).toMatch(esperado);
      expect({
        entregas: await contar('ventas_entrega'), ledger: await contar('cuenta_corriente_movimientos'),
        caja: await contar('cajas_movimientos'),
      }).toEqual(antes);
    });
  });

  // CA-08
  test('el saldo a favor generado se puede usar en una venta', async () => {
    const cli = await crearCliente('COBRO CA-08');
    expect(mensaje(await cobrar(cli, 1000, TP.TRANSFERENCIA))).toBe('OK');
    expect(await saldoCC(cli)).toBe(-1000);

    const items = [{ idProducto: IDS.productoSimple, cantidad: 4, precio: 100 }];
    const res = await entregar({ idCliente: cli, items, pagos: [{ idTipoPago: TP.SAF, monto: 400 }] });
    expect(res.status).toBe(200);
    expect(await saldoCC(cli)).toBe(-600);
  });
});
