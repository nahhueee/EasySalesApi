// Clientes — filtro de estado de cuenta (handoff_migracion_pantallas_estandar.md, PR 1, CA-01 a CA-06).
// Fixture F (§7): se crea en beforeAll con datos propios; no modifica el seed.
// La base es compartida entre archivos de test (otros pueden mover cuentas corrientes): el conjunto esperado
// de cada estado se calcula acá desde el ledger (último movimiento de cada cliente), y además se afirman los
// ids del seed y del fixture que el handoff nombra.
import { api } from '../helpers/api';
import { insertar, q, q1, num, saldoCC } from '../helpers/db';
import { IDS, CONSUMIDOR_FINAL } from '../helpers/ids';

const F = { cFavor: 0, cSaldado: 0 };
const BASE = { pagina: 1, tamanioPagina: 50, busqueda: '' };

type Resultado = { total: number; registros: any[] };
const obtener = async (filtro: any): Promise<Resultado> => {
  const res = await api.post('/clientes/obtener', { ...BASE, ...filtro });
  expect(res.status).toBe(200);
  return res.body;
};
const ids = (r: Resultado) => r.registros.map(c => c.id);
const ordenados = (xs: number[]) => [...xs].sort((a, b) => a - b);

const movimiento = (idCliente: number, debe: number, haber: number, saldo: number) => insertar(
  `INSERT INTO cuenta_corriente_movimientos (idCliente, fecha, hora, tipo, descripcion, debe, haber, idReferencia, saldo)
   VALUES (?, CURDATE(), '10:00', 'apertura', 'Fixture estado-cuenta', ?, ?, NULL, ?)`,
  [idCliente, debe, haber, saldo]);

/** Estado esperado de cada cliente activo, según el saldo de su último movimiento (criterio D2). */
async function esperados() {
  const clientes = await q<{ id: number; nombre: string }>('SELECT id, nombre FROM clientes WHERE fechaBaja IS NULL');
  const r = { deuda: [] as number[], a_favor: [] as number[], al_dia: [] as { id: number; nombre: string }[] };
  for (const c of clientes) {
    if (c.id === CONSUMIDOR_FINAL) continue; // solo aparece en "Todos"
    const saldo = Math.round((await saldoCC(c.id)) * 100) / 100;
    if (saldo > 0) r.deuda.push(c.id);
    else if (saldo < 0) r.a_favor.push(c.id);
    else r.al_dia.push(c);
  }
  return r;
}

beforeAll(async () => {
  F.cFavor = await insertar(
    `INSERT INTO clientes (nombre, tipoDocumento, nroDocumento, condicionIva, telefono) VALUES ('CLIENTE TEST A FAVOR', 96, 30555666, 5, NULL)`);
  await movimiento(F.cFavor, 0, 800, -800);

  // Handoff §7 [Nahu, 2026-12-07]: debe 500 y paga 500, último saldo 0.00.
  F.cSaldado = await insertar(
    `INSERT INTO clientes (nombre, tipoDocumento, nroDocumento, condicionIva, telefono) VALUES ('CLIENTE TEST SALDADO', 96, 30777888, 5, NULL)`);
  await movimiento(F.cSaldado, 500, 0, 500);
  await movimiento(F.cSaldado, 0, 500, 0);
});

describe('regresión', () => {
  test('CA-01: sin estado', async () => {
    const r = await obtener({});
    const { n } = await q1('SELECT COUNT(*) AS n FROM clientes WHERE fechaBaja IS NULL');
    expect(r.total).toBe(num(n));

    const lista = ids(r);
    for (const id of [CONSUMIDOR_FINAL, IDS.clienteConSaldo, IDS.clienteSinSaldo, F.cFavor, F.cSaldado]) {
      expect(lista).toContain(id);
    }
    expect(lista).toEqual([...lista].sort((a, b) => b - a)); // id DESC

    // Cada fila trae el saldo del último movimiento, como hoy (null sin movimientos).
    const fila = (id: number) => r.registros.find(c => c.id === id);
    expect(num(fila(IDS.clienteConSaldo).saldo)).toBe(await saldoCC(IDS.clienteConSaldo));
    expect(num(fila(F.cFavor).saldo)).toBe(-800);
    expect(num(fila(F.cSaldado).saldo)).toBe(0);
    expect(r.registros.every(c => 'saldo' in c)).toBe(true);
  });
});

describe('filtros', () => {
  test('CA-02: deuda', async () => {
    const r = await obtener({ estadoCuenta: 'deuda' });
    const e = await esperados();
    expect(ids(r)).toContain(IDS.clienteConSaldo);
    expect(ordenados(ids(r))).toEqual(ordenados(e.deuda)); // en la base recién reseteada: solo el 2
    expect(r.total).toBe(e.deuda.length);
    expect(ids(r)).not.toContain(CONSUMIDOR_FINAL);
  });

  test('CA-03: a favor', async () => {
    const r = await obtener({ estadoCuenta: 'a_favor' });
    const e = await esperados();
    expect(ids(r)).toContain(F.cFavor);
    expect(ordenados(ids(r))).toEqual(ordenados(e.a_favor)); // en la base recién reseteada: solo :cFavor
    expect(r.total).toBe(e.a_favor.length);
  });

  test('CA-04: al día (sin movimientos o saldo 0, sin consumidor final)', async () => {
    const r = await obtener({ estadoCuenta: 'al_dia' });
    const e = await esperados();
    const lista = ids(r);
    expect(lista).toContain(F.cSaldado);
    if ((await saldoCC(IDS.clienteSinSaldo)) === 0) expect(lista).toContain(IDS.clienteSinSaldo);
    for (const id of [CONSUMIDOR_FINAL, IDS.clienteConSaldo, F.cFavor]) expect(lista).not.toContain(id);
    expect(ordenados(lista)).toEqual(ordenados(e.al_dia.map(c => c.id)));
    expect(r.total).toBe(lista.length);
  });

  test('CA-05: combina con búsqueda y paginado', async () => {
    const r = await obtener({ pagina: 1, tamanioPagina: 1, busqueda: 'TEST', estadoCuenta: 'al_dia' });
    const e = await esperados();
    const conTest = e.al_dia.filter(c => c.nombre.includes('TEST'));
    expect(conTest.length).toBeGreaterThanOrEqual(1); // :cSaldado
    expect(r.registros).toHaveLength(1);
    expect(r.total).toBe(conTest.length);
    expect(conTest.map(c => c.id)).toContain(r.registros[0].id);
  });
});

describe('validación', () => {
  test('CA-06: todos y desconocido', async () => {
    const sinEstado = await obtener({});
    for (const estadoCuenta of ['todos', 'basura']) {
      const r = await obtener({ estadoCuenta });
      expect(r.total).toBe(sinEstado.total);
      expect(ids(r)).toEqual(ids(sinEstado));
    }
  });
});
