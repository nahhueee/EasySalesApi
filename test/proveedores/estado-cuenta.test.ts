// Proveedores — filtro de estado de cuenta (mismo criterio que test/clientes/estado-cuenta.test.ts).
// Saldo actual = el del último movimiento del ledger (proveedor_cuenta_movimientos).
// Convención del ledger de proveedores: saldo > 0 = le debemos (deuda); saldo < 0 = a favor nuestro.
// Fixture propio creado en beforeAll; el conjunto esperado se calcula desde el ledger porque la base es compartida.
import { api } from '../helpers/api';
import { insertar, q, num } from '../helpers/db';

const F = { pDeuda: 0, pFavor: 0, pSaldado: 0, pSinMov: 0 };
const BASE = { pagina: 1, tamanioPagina: 100, busqueda: '' };

type Resultado = { total: number; registros: any[] };
const obtener = async (filtro: any): Promise<Resultado> => {
  const res = await api.post('/proveedores/obtener', { ...BASE, ...filtro });
  expect(res.status).toBe(200);
  return res.body;
};
const ids = (r: Resultado) => r.registros.map(p => p.id);

const proveedor = (nombre: string) => insertar('INSERT INTO proveedores (nombre) VALUES (?)', [nombre]);
const movimiento = (idProveedor: number, debe: number, haber: number, saldo: number) => insertar(
  `INSERT INTO proveedor_cuenta_movimientos (idProveedor, fecha, hora, tipo, descripcion, debe, haber, saldo)
   VALUES (?, CURDATE(), '10:00', 'apertura', 'Fixture estado-cuenta', ?, ?, ?)`,
  [idProveedor, debe, haber, saldo]);

async function esperados() {
  const provs = await q<{ id: number }>('SELECT id FROM proveedores WHERE fechaBaja IS NULL');
  const r = { deuda: [] as number[], a_favor: [] as number[], al_dia: [] as number[] };
  for (const p of provs) {
    const m = await q('SELECT saldo FROM proveedor_cuenta_movimientos WHERE idProveedor = ? ORDER BY id DESC LIMIT 1', [p.id]);
    const saldo = m.length ? Math.round(num(m[0].saldo) * 100) / 100 : 0;
    if (saldo > 0) r.deuda.push(p.id);
    else if (saldo < 0) r.a_favor.push(p.id);
    else r.al_dia.push(p.id);
  }
  return r;
}

beforeAll(async () => {
  F.pDeuda = await proveedor('PROVEEDOR TEST CON DEUDA');
  await movimiento(F.pDeuda, 700, 0, 700);
  F.pFavor = await proveedor('PROVEEDOR TEST A FAVOR');
  await movimiento(F.pFavor, 0, 300, -300);
  F.pSaldado = await proveedor('PROVEEDOR TEST SALDADO');
  await movimiento(F.pSaldado, 500, 0, 500);
  await movimiento(F.pSaldado, 0, 500, 0);
  F.pSinMov = await proveedor('PROVEEDOR TEST SIN MOVIMIENTOS');
});

describe('proveedores: estado de cuenta', () => {
  test('sin estado (o "todos" / valor desconocido): sin filtro, como hoy', async () => {
    const todos = await obtener({});
    for (const id of [F.pDeuda, F.pFavor, F.pSaldado, F.pSinMov]) expect(ids(todos)).toContain(id);
    for (const estadoCuenta of ['todos', 'basura']) {
      expect((await obtener({ estadoCuenta })).total).toBe(todos.total);
    }
  });

  test('deuda: solo saldo > 0', async () => {
    const e = await esperados();
    const r = await obtener({ estadoCuenta: 'deuda' });
    expect(ids(r).sort((a, b) => a - b)).toEqual([...e.deuda].sort((a, b) => a - b));
    expect(ids(r)).toContain(F.pDeuda);
    expect(r.total).toBe(e.deuda.length);
  });

  test('a_favor: solo saldo < 0', async () => {
    const e = await esperados();
    const r = await obtener({ estadoCuenta: 'a_favor' });
    expect(ids(r).sort((a, b) => a - b)).toEqual([...e.a_favor].sort((a, b) => a - b));
    expect(ids(r)).toContain(F.pFavor);
    expect(r.total).toBe(e.a_favor.length);
  });

  test('al_dia: saldo 0 y también sin movimientos', async () => {
    const e = await esperados();
    const r = await obtener({ estadoCuenta: 'al_dia' });
    expect(ids(r).sort((a, b) => a - b)).toEqual([...e.al_dia].sort((a, b) => a - b));
    expect(ids(r)).toEqual(expect.arrayContaining([F.pSaldado, F.pSinMov]));
    expect(r.total).toBe(e.al_dia.length);
  });

  test('se combina con la búsqueda y el total respeta el filtro', async () => {
    const r = await obtener({ pagina: 1, tamanioPagina: 1, busqueda: 'PROVEEDOR TEST', estadoCuenta: 'deuda' });
    expect(r.registros).toHaveLength(1);
    expect(r.registros[0].id).toBe(F.pDeuda);
    expect(r.total).toBe(1);
  });
});
