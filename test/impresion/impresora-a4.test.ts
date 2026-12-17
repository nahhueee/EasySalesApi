// handoff_impresora_a4_facturas.md CA-01 a CA-15: segunda impresora A4 para facturas, NC y resumen de caja.
// La impresión real NUNCA corre: pdf-to-printer y child_process.execFile están mockeados; el armado del PDF de
// facturas y NC se aísla con spyOn sobre ComprobanteService.
import fs from 'fs';
import path from 'path';
import knexLib from 'knex';
import { api, crearPedido } from '../helpers/api';
import { q, q1, cerrarDb } from '../helpers/db';
import { IDS } from '../helpers/ids';
import { ComprobanteService } from '../../src/services/comprobanteService';

const mockPrint = jest.fn();
jest.mock('pdf-to-printer', () => ({ print: (...a: any[]) => mockPrint(...a) }));

const mockRasterizar = jest.fn();
jest.mock('../../src/services/impresionTermica/rasterizador', () => ({
  rasterizarPDF: (...a: any[]) => mockRasterizar(...a),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const cp = require('child_process');

const config = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'config.test.json'), 'utf8'));

const PRINCIPAL = 'TEST-PRINTER';
const A4 = 'TEST-A4';
const OPCIONES_DRIVER = (printer: string) => ({ printer, orientation: 'portrait', scale: 'noscale' });

const configurar = (body: any = {}) =>
  api.post('/parametros/actualizar-impresion',
    { impresora: PRINCIPAL, papel: '80mm', modoImpresion: 'DRIVER', impresoraA4: A4, destinoFactura: 'TICKET', ...body });
const imprimirFactura = (extra: any = {}) =>
  api.post('/files/imprimir-pdf', { venta: { id: 1 }, tipoComprobante: 'factura', ...extra });
const imprimirNC = (extra: any = {}) =>
  api.post('/files/imprimir-pdf-nota-credito', { nc: { id: 1 }, ...extra });
const imprimirResumen = () => api.post('/files/imprimir-resumen-caja', { idCaja: IDS.cajaAbierta, papel: 'A4' });

let genFactura: jest.SpyInstance;
let genNC: jest.SpyInstance;
let espiaExecFile: jest.SpyInstance;

/** "Driver a X con papel Y": print 1 vez con X, generador con papel Y, execFile sin llamar. */
function esperarDriver(generador: jest.SpyInstance, printer: string, papel: string) {
  expect(mockPrint).toHaveBeenCalledTimes(1);
  expect(mockPrint.mock.calls[0][1]).toEqual(OPCIONES_DRIVER(printer));
  expect(generador).toHaveBeenCalledTimes(1);
  expect(generador.mock.calls[0][1].papel).toBe(papel);
  expect(espiaExecFile).not.toHaveBeenCalled();
}
function esperarNadaImpreso(generador?: jest.SpyInstance) {
  expect(mockPrint).not.toHaveBeenCalled();
  expect(espiaExecFile).not.toHaveBeenCalled();
  if (generador) expect(generador).not.toHaveBeenCalled();
}

let original: any;
beforeAll(async () => {
  original = await q1<any>('SELECT impresora, papel, modoImpresion, impresoraA4, destinoFactura FROM parametros_impresion');
});
afterAll(async () => {
  await q('UPDATE parametros_impresion SET impresora = ?, papel = ?, modoImpresion = ?, impresoraA4 = ?, destinoFactura = ?',
    [original.impresora, original.papel, original.modoImpresion, original.impresoraA4, original.destinoFactura]);
  // El afterAll global ya cerró el pool; q() lo reabre, así que hay que volver a cerrarlo.
  await cerrarDb();
});
beforeEach(() => {
  mockPrint.mockReset().mockResolvedValue(undefined);
  mockRasterizar.mockReset();
  const gris = new Uint8Array(576 * 400).fill(255);
  mockRasterizar.mockResolvedValue({ ancho: 576, alto: 400, gris });
  genFactura = jest.spyOn(ComprobanteService.prototype, 'generarComprobantePDF').mockResolvedValue(Buffer.from('%PDF-test'));
  genNC = jest.spyOn(ComprobanteService.prototype, 'generarNotaCreditoPDF').mockResolvedValue(Buffer.from('%PDF-test'));
  espiaExecFile = jest.spyOn(cp, 'execFile').mockImplementation((...a: any[]) => {
    const cb = a.find(x => typeof x === 'function');
    cb(null, 'OK', '');
    return {} as any;
  });
});
afterEach(() => { jest.restoreAllMocks(); });

describe('migración', () => {
  test('CA-01: columnas, defaults e idempotencia', async () => {
    const migration = require('../../src/db/tasks/20261215100000_parametros_impresion_impresora_a4.js');
    const filas = await q(
      `SELECT COLUMN_NAME, IS_NULLABLE, COLUMN_DEFAULT, CHARACTER_MAXIMUM_LENGTH FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'parametros_impresion'
         AND COLUMN_NAME IN ('impresoraA4','destinoFactura')`);
    const por = (n: string) => filas.find((f: any) => f.COLUMN_NAME === n);
    expect(por('impresoraA4')).toEqual(expect.objectContaining({ IS_NULLABLE: 'YES', COLUMN_DEFAULT: null, CHARACTER_MAXIMUM_LENGTH: 100 }));
    expect(por('destinoFactura')).toEqual(expect.objectContaining({ IS_NULLABLE: 'NO', COLUMN_DEFAULT: 'TICKET', CHARACTER_MAXIMUM_LENGTH: 10 }));

    const k = knexLib({ client: 'mysql2', connection: config.db, pool: { min: 1, max: 1 } });
    try {
      await expect(migration.up(k)).resolves.not.toThrow();
      await expect(migration.up(k)).resolves.not.toThrow();
    } finally { await k.destroy(); }
  });
});

describe('whitelist', () => {
  test('CA-02: guarda, normaliza e ignora inválidos', async () => {
    const leer = () => q1<any>('SELECT impresoraA4, destinoFactura FROM parametros_impresion');

    expect((await api.post('/parametros/actualizar-impresion', { impresoraA4: '  HP LaserJet  ', destinoFactura: 'preguntar' })).status).toBe(200);
    expect(await leer()).toEqual({ impresoraA4: 'HP LaserJet', destinoFactura: 'PREGUNTAR' });

    expect((await api.post('/parametros/actualizar-impresion', { destinoFactura: 'LASER' })).status).toBe(200);
    expect((await leer()).destinoFactura).toBe('PREGUNTAR');

    expect((await api.post('/parametros/actualizar-impresion', { impresoraA4: '' })).status).toBe(200);
    expect((await leer()).impresoraA4).toBeNull();

    const res = await api.get('/parametros/obtener-impresion');
    expect(res.body).toHaveProperty('impresoraA4');
    expect(res.body).toHaveProperty('destinoFactura');
  });
});

describe('factura', () => {
  test('CA-03: config TICKET va a la principal', async () => {
    await configurar({ destinoFactura: 'TICKET' });
    const res = await imprimirFactura();
    expect(res.status).toBe(200);
    esperarDriver(genFactura, PRINCIPAL, '80mm');
  });

  test('CA-04: config A4 va a la A4 y nunca por ESC/POS', async () => {
    await configurar({ destinoFactura: 'A4', modoImpresion: 'ESCPOS' });
    const res = await imprimirFactura();
    expect(res.status).toBe(200);
    esperarDriver(genFactura, A4, 'A4');
  });

  test('CA-05: PREGUNTAR sin destino cae a Ticket (App vieja)', async () => {
    await configurar({ destinoFactura: 'PREGUNTAR' });
    const res = await imprimirFactura();
    expect(res.status).toBe(200);
    esperarDriver(genFactura, PRINCIPAL, '80mm');
  });

  test('CA-06: el destino del body pisa la config', async () => {
    await configurar({ destinoFactura: 'TICKET' });
    expect((await imprimirFactura({ destino: 'A4' })).status).toBe(200);
    esperarDriver(genFactura, A4, 'A4');

    mockPrint.mockClear(); genFactura.mockClear();
    await configurar({ destinoFactura: 'A4' });
    expect((await imprimirFactura({ destino: 'TICKET' })).status).toBe(200);
    esperarDriver(genFactura, PRINCIPAL, '80mm');
  });

  test('CA-07: A4 sin impresora A4 efectiva da 400 y no imprime nada', async () => {
    await configurar({ impresoraA4: '', papel: '80mm', destinoFactura: 'A4' });
    let res = await imprimirFactura();
    expect(res.status).toBe(400);
    expect(res.body).toEqual(expect.objectContaining({ code: 'VALIDACION', message: expect.stringMatching(/impresora A4/i) }));
    esperarNadaImpreso(genFactura);

    await configurar({ impresoraA4: '', papel: '80mm', destinoFactura: 'TICKET' });
    res = await imprimirFactura({ destino: 'A4' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(expect.objectContaining({ code: 'VALIDACION', message: expect.stringMatching(/impresora A4/i) }));
    esperarNadaImpreso(genFactura);
  });

  test('CA-08: comercio con una sola impresora A4', async () => {
    await configurar({ papel: 'A4', impresora: PRINCIPAL, impresoraA4: '', destinoFactura: 'A4' });
    const res = await imprimirFactura();
    expect(res.status).toBe(200);
    esperarDriver(genFactura, PRINCIPAL, 'A4');
  });

  test('CA-09: destino inválido da 400', async () => {
    await configurar({ destinoFactura: 'TICKET' });
    const res = await imprimirFactura({ destino: 'LASER' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(expect.objectContaining({ code: 'VALIDACION', message: expect.stringMatching(/destino/i) }));
    esperarNadaImpreso(genFactura);
  });

  test('CA-10: el ticket interno ignora config y destino', async () => {
    await configurar({ destinoFactura: 'A4' });
    const res = await imprimirFactura({ tipoComprobante: 'interno', destino: 'A4' });
    expect(res.status).toBe(200);
    esperarDriver(genFactura, PRINCIPAL, '80mm');
  });

  test('CA-11: factura a Ticket sigue usando ESC/POS cuando corresponde', async () => {
    await configurar({ modoImpresion: 'ESCPOS', destinoFactura: 'PREGUNTAR' });
    const res = await imprimirFactura({ destino: 'TICKET' });
    expect(res.status).toBe(200);
    expect(espiaExecFile).toHaveBeenCalledTimes(1);
    expect(espiaExecFile.mock.calls[0][1]).toEqual(expect.arrayContaining(['-Impresora', PRINCIPAL]));
    expect(mockPrint).not.toHaveBeenCalled();
  });
});

describe('nota de crédito', () => {
  test('CA-12: misma config que la factura', async () => {
    await configurar({ destinoFactura: 'A4' });
    expect((await imprimirNC()).status).toBe(200);
    esperarDriver(genNC, A4, 'A4');

    mockPrint.mockClear(); genNC.mockClear();
    expect((await imprimirNC({ destino: 'TICKET' })).status).toBe(200);
    esperarDriver(genNC, PRINCIPAL, '80mm');

    mockPrint.mockClear(); genNC.mockClear();
    await configurar({ impresoraA4: '', destinoFactura: 'A4' });
    const res = await imprimirNC();
    expect(res.status).toBe(400);
    expect(res.body).toEqual(expect.objectContaining({ code: 'VALIDACION' }));
    esperarNadaImpreso(genNC);
  });
});

describe('resumen de caja', () => {
  test('CA-13: A4 va a la impresora A4', async () => {
    await configurar({ modoImpresion: 'ESCPOS', impresoraA4: A4 });
    const res = await imprimirResumen();
    expect(res.status).toBe(200);
    expect(mockPrint).toHaveBeenCalledTimes(1);
    expect(mockPrint.mock.calls[0][1].printer).toBe(A4);
    expect(espiaExecFile).not.toHaveBeenCalled();
  });

  test('CA-14: A4 sin impresora A4 da 400 (antes iba a la térmica)', async () => {
    await configurar({ papel: '80mm', impresoraA4: '' });
    const res = await imprimirResumen();
    expect(res.status).toBe(400);
    expect(res.body).toEqual(expect.objectContaining({ code: 'VALIDACION', message: expect.stringMatching(/impresora A4/i) }));
    esperarNadaImpreso();
  });
});

describe('regresión', () => {
  test('CA-15: presupuestos y pedidos siguen por la impresora principal', async () => {
    await configurar({ destinoFactura: 'A4', modoImpresion: 'DRIVER' });
    const idPedido = await crearPedido();
    const res = await api.post(`/pedidos/imprimir-pdf/${idPedido}`);
    expect(res.status).toBe(200);
    expect(mockPrint).toHaveBeenCalledTimes(1);
    expect(mockPrint.mock.calls[0][1].printer).toBe(PRINCIPAL);
  });
});
