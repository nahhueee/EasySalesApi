// Ver documentos/handoff_adminserver_multisucursal.md (CA-10 a CA-13): más de una sucursal por comercio.
// AdminServer se simula con nock; terminal.json vive en test/tmp/ (NODE_ENV=test).
import fs from 'fs';
import nock from 'nock';
import { api } from '../helpers/api';
import config from '../../src/conf/app.config';
import { RutaTerminalJson } from '../../src/services/terminalService';
import { AdminServ } from '../../src/services/adminService';
import { NombresDeBackup } from '../../src/services/backupService';
import { BackupsRepo } from '../../src/data/backupsRepository';
import { q } from '../helpers/db';

const DNI = '30111222';
const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const AJENA = '99999999-9999-4999-8999-999999999999';

const terminal = (id: string, extra: any = {}) =>
  ({ terminal: id, nombre: null, habilitado: 1, ultimoHeartbeat: null, vivaEnOtraPc: false, ...extra });

const admin = () => nock(config.adminUrl);

function nockCliente() {
  admin().get(`/clientes/obtener/${DNI}`).reply(200, { id: 1, DNI: Number(DNI), nombre: 'COMERCIO TEST' });
  admin().get(`/appscliente/obtener/${DNI}/1`).reply(200, { terminal: T1, habilitado: 1, cliente: 'COMERCIO TEST' });
}
const nockTerminales = (lista: any[]) => admin().get(`/appscliente/terminales/${DNI}/1`).reply(200, lista);

const guardada = () => fs.existsSync(RutaTerminalJson())
  ? JSON.parse(fs.readFileSync(RutaTerminalJson(), 'utf-8')).terminal : null;
function escribirTerminal(id: string) {
  fs.mkdirSync(require('path').dirname(RutaTerminalJson()), { recursive: true });
  fs.writeFileSync(RutaTerminalJson(), JSON.stringify({ terminal: id }));
}
const borrar = () => fs.rmSync(RutaTerminalJson(), { force: true });

beforeEach(() => { borrar(); nock.cleanAll(); });
afterAll(() => { borrar(); nock.cleanAll(); });

describe('validar', () => {
  test('pide elegir sucursal', async () => {
    nockCliente();
    nockTerminales([terminal(T1), terminal(T2, { nombre: 'Sucursal Centro', habilitado: 0, vivaEnOtraPc: true })]);

    const res = await api.get(`/adminserver/validar/${DNI}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ existe: true, cliente: 'COMERCIO TEST', requiereEleccion: true });
    expect(res.body.terminales).toEqual([
      { terminal: T1, nombre: null, habilitado: true, vivaEnOtraPc: false },
      { terminal: T2, nombre: 'Sucursal Centro', habilitado: false, vivaEnOtraPc: true },
    ]);
    expect(guardada()).toBeNull();
  });

  test('usa el estado de la terminal de esta PC', async () => {
    escribirTerminal(T2);
    nockCliente();
    nockTerminales([terminal(T1), terminal(T2, { habilitado: 0 })]);

    const res = await api.get(`/adminserver/validar/${DNI}`);

    expect(res.status).toBe(200);
    expect(res.body.terminal).toBe(T2);
    expect(res.body.habilitado).toBeFalsy();
    expect(res.body.requiereEleccion).toBeUndefined();
  });
});

describe('elegir-terminal', () => {
  const elegir = (body: any) => api.post('/adminserver/elegir-terminal', { dni: DNI, ...body });

  test('reemplazo confirmado', async () => {
    nockTerminales([terminal(T1, { vivaEnOtraPc: true, ultimoHeartbeat: '2026-12-19T10:00:00.000Z' })]);
    const primero = await elegir({ terminal: T1 });

    expect(primero.status).toBe(409);
    expect(primero.body).toMatchObject({ code: 'TERMINAL_EN_USO', ultimoHeartbeat: '2026-12-19T10:00:00.000Z' });
    expect(guardada()).toBeNull();

    nockTerminales([terminal(T1, { vivaEnOtraPc: true })]);
    const segundo = await elegir({ terminal: T1, confirmaReemplazo: true });

    expect(segundo.status).toBe(200);
    expect(segundo.body).toEqual({ terminal: T1, nombre: null, habilitado: true });
    expect(guardada()).toBe(T1);
  });

  test('terminal ajena', async () => {
    nockTerminales([terminal(T1)]);

    const res = await elegir({ terminal: AJENA });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TERMINAL_AJENA');
    expect(guardada()).toBeNull();
  });

  test('sucursal nueva', async () => {
    let enviado: any;
    admin().post('/appscliente/generar', body => { enviado = body; return true; })
      .reply(200, { terminal: T2, nombre: 'Sucursal Centro', habilitado: 0 });

    const res = await elegir({ nueva: true, nombre: 'Sucursal Centro' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ terminal: T2, nombre: 'Sucursal Centro', habilitado: false });
    expect(enviado).toMatchObject({ dni: DNI, idApp: 1, nueva: true, nombre: 'Sucursal Centro' });
    expect(guardada()).toBe(T2);
  });

  test('ya asignada', async () => {
    escribirTerminal(T1);

    const res = await elegir({ terminal: T2 });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TERMINAL_YA_ASIGNADA');
    expect(guardada()).toBe(T1);
  });

  test('nombre repetido', async () => {
    admin().post('/appscliente/generar')
      .reply(400, { code: 'NOMBRE_DUPLICADO', message: 'Ya existe una sucursal con ese nombre.' });

    const res = await elegir({ nueva: true, nombre: 'Principal' });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'NOMBRE_DUPLICADO', message: 'Ya existe una sucursal con ese nombre.' });
    expect(guardada()).toBeNull();
  });
});

describe('backup', () => {
  test('el upload manda la terminal antes del archivo', async () => {
    const ruta = 'test/tmp/30111222_backup.sql';
    fs.mkdirSync('test/tmp', { recursive: true });
    fs.writeFileSync(ruta, '-- x');
    let enviado = '';
    admin().post('/backups/upload', body => { enviado = String(body); return true; }).reply(200, '"OK"');

    await AdminServ.SubirBackup(ruta, DNI, T2);
    fs.rmSync(ruta, { force: true });

    expect(enviado).toContain(`name="terminal"\r\n\r\n${T2}`);
    expect(enviado.indexOf('name="terminal"')).toBeLessThan(enviado.indexOf('name="backup"'));
  });
});

describe('backup › nombres', () => {
  afterAll(async () => { await q('DELETE FROM backups'); });

  test('el archivo lleva la terminal y el registro local sigue entrando en la tabla', async () => {
    const { archivo, registro } = NombresDeBackup(DNI, T2);

    expect(archivo).toMatch(new RegExp(`^${DNI}_${T2}_\\d{2}-\\d{2}-\\d{4}\\.sql$`));
    await expect(BackupsRepo.Agregar(registro)).resolves.toBe('OK');
  });

  test('sin terminal.json el nombre es el de siempre', () => {
    const { archivo, registro } = NombresDeBackup(DNI, null);

    expect(archivo).toMatch(new RegExp(`^${DNI}_\\d{2}-\\d{2}-\\d{4}\\.sql$`));
    expect(registro).toBe(archivo);
  });
});
