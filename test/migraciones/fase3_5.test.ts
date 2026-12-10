// Fase 3.5 A·B·C — motor InnoDB, limpieza de huérfanos y FKs (handoff_fase3_5_abc_integridad.md §6 y §9).
//
// Las migrations se prueban llamando a su `up(knex)` sobre la base de test (easysales_test), a la que
// cada escenario le arma el estado "viejo" (tablas MyISAM, FKs quitadas, huérfanos) y que al final se
// deja como estaba (se vuelven a correr A, B y C, que son idempotentes, y se borra lo que se insertó).
//
// La base es compartida con el resto de la suite: todo lo que se inserta acá usa una caja CERRADA
// propia y ids propios, y se borra en afterAll.
import knexLib, { Knex } from 'knex';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { api } from '../helpers/api';
import { q, q1, insertar, num, cerrarDb } from '../helpers/db';
import { IDS, PASS_TEST } from '../helpers/ids';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const config = require('../../config.test.json');
const DIR_MIGRATIONS = path.resolve(__dirname, '..', '..', 'src', 'db', 'tasks');
const cargar = (nombre: string) => require(path.join(DIR_MIGRATIONS, nombre));
const A = cargar('20261209100000_motor_innodb.js');
const B = cargar('20261209100100_limpieza_huerfanos.js');
const C = cargar('20261209100200_fks_faltantes.js');
const D = cargar('20261209100300_indices_eventos.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { forzarInnoDB, afterCreateInnoDB } = require('../../src/db/helpers/sesionInnoDB');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const catalogo = require('../../src/db/catalogo/relaciones');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const catalogoDiagnostico = require('../../scripts/diagnostico/relaciones');

let knex: Knex;
const LOG = path.join(os.tmpdir(), 'easysales_abc_test.log');

// ---------- helpers de escenario ----------
const ID_PRODUCTO_HUERFANO = 880001;
const ID_CLIENTE_HUERFANO = 880002;
const ID_USUARIO_HUERFANO = 880003;     // mayor que MAX(usuarios.id): caso C del lote 1 (§9.5)
const ID_CATEGORIA_INEXISTENTE = 880004;
const ID_REGISTRO_INEXISTENTE = 880005;
const ID_VENTA_INEXISTENTE = 880006;

async function fksDe(tabla: string, columna: string): Promise<string[]> {
  const r = await q(
    `SELECT CONSTRAINT_NAME AS n FROM information_schema.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
    [tabla, columna]);
  return r.map((x: any) => x.n);
}
async function quitarFk(tabla: string, columna: string) {
  for (const n of await fksDe(tabla, columna)) await q(`ALTER TABLE \`${tabla}\` DROP FOREIGN KEY \`${n}\``);
}
const RELACIONES_LEGACY = catalogo.legacy as { hija: string; columna: string; padre: string }[];
async function quitarFksLegacy() {
  for (const r of RELACIONES_LEGACY) await quitarFk(r.hija, r.columna);
}
async function tablasNoInnoDB(): Promise<string[]> {
  const r = await q(
    `SELECT TABLE_NAME AS t FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND ENGINE <> 'InnoDB' ORDER BY TABLE_NAME`);
  return r.map((x: any) => x.t);
}
async function motor(tabla: string): Promise<string> {
  return (await q1(`SELECT ENGINE AS e FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [tabla])).e;
}
const textoLog = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '');

beforeAll(async () => {
  process.env.EASYSALES_AVISOS_LOG = LOG;      // que las migrations no escriban en updater/actualizaciones.log
  fs.rmSync(LOG, { force: true });
  knex = knexLib({ client: 'mysql2', connection: config.db, pool: { min: 1, max: 1 } });
});

afterAll(async () => {
  // Deja la base como estaba: lo insertado afuera, y A→B→C vuelven a dejar motor, datos y FKs al día.
  await q('DELETE FROM ventas_detalle WHERE idVenta IN (SELECT id FROM ventas WHERE idCaja IN (SELECT id FROM cajas WHERE hora = ?))', ['03:50']);
  await q('DELETE FROM ventas WHERE idCaja IN (SELECT id FROM cajas WHERE hora = ?)', ['03:50']);
  await q('DELETE FROM cajas WHERE hora = ?', ['03:50']);
  await q('DELETE FROM ventas_pago WHERE idVenta = ?', [ID_VENTA_INEXISTENTE]);
  await q('DELETE FROM registros_detalle WHERE idRegistro = ?', [ID_REGISTRO_INEXISTENTE]);
  await q("DELETE FROM eventos WHERE accion = 'DATOS_PADRE_RECREADO' AND entidadId IN (?, ?, ?)", [ID_PRODUCTO_HUERFANO, ID_CLIENTE_HUERFANO, ID_USUARIO_HUERFANO]);
  await q('DELETE FROM productos WHERE id IN (?, ?)', [ID_PRODUCTO_HUERFANO, 880010]);
  await q('DELETE FROM clientes WHERE id = ?', [ID_CLIENTE_HUERFANO]);
  await q('DELETE FROM usuarios WHERE id = ?', [ID_USUARIO_HUERFANO]);
  // Los productos de prueba creados por la API (alta) dejan precios, proveedor y movimientos asociados.
  for (const t of ['producto_precio_historial', 'productos_proveedores', 'productos_precios', 'productos_movimientos']) {
    await q(`DELETE FROM \`${t}\` WHERE idProducto IN (SELECT id FROM (SELECT id FROM productos WHERE codigo LIKE 'ABC-%') x)`);
  }
  await q("DELETE FROM productos WHERE codigo LIKE 'ABC-%'");
  await q("DELETE FROM categorias WHERE nombre LIKE 'ABC TEST%'");
  await q('DROP TABLE IF EXISTS zz_abc_1, zz_abc_2, zz_abc_3, zz_abc_ref');
  await A.up(knex); await B.up(knex); await C.up(knex); await D.up(knex);
  await knex.destroy();
  await cerrarDb();
});

// ---------------------------------------------------------------------------
describe('Parte A — motor InnoDB', () => {
  test('#1 tablas MyISAM → InnoDB; segunda corrida no hace nada', async () => {
    await q('DROP TABLE IF EXISTS zz_abc_1, zz_abc_2');
    await q('CREATE TABLE zz_abc_1 (id INT PRIMARY KEY, x VARCHAR(10)) ENGINE=MyISAM');
    await q('CREATE TABLE zz_abc_2 (id INT PRIMARY KEY, f DATETIME) ENGINE=MyISAM');
    await q("INSERT INTO zz_abc_1 VALUES (1, 'a')");
    expect(await tablasNoInnoDB()).toEqual(expect.arrayContaining(['zz_abc_1', 'zz_abc_2']));

    const r = await A.ejecutar(knex);
    expect(r.convertidas).toBeGreaterThanOrEqual(2);
    expect(await motor('zz_abc_1')).toBe('InnoDB');
    expect(await motor('zz_abc_2')).toBe('InnoDB');
    expect(await tablasNoInnoDB()).toEqual([]);
    expect(num((await q1('SELECT COUNT(*) AS n FROM zz_abc_1')).n)).toBe(1);   // los datos sobreviven

    const otra = await A.ejecutar(knex);
    expect(otra.convertidas).toBe(0);
    await q('DROP TABLE zz_abc_1, zz_abc_2');
  });

  test('#1b las tablas de knex quedan excluidas (documentado: convertir el lock en uso es un riesgo)', () => {
    expect(A.EXCLUIDAS).toEqual(expect.arrayContaining(['knex_migrations', 'knex_migrations_lock']));
  });

  test('#1c una tabla que falla se avisa y se sigue con la próxima (§2.2 paso 3)', async () => {
    // Una tabla MyISAM con FULLTEXT no se puede pasar a InnoDB en versiones viejas; en 8.x sí. Para forzar
    // un fallo determinístico se usa un motor que la migration no puede convertir: se simula con la función
    // inyectable `convertirTabla`.
    const llamadas: string[] = [];
    const r = await A.ejecutar(knex, {
      listar: async () => ['zz_a', 'zz_b'],
      convertirTabla: async (_k: any, t: string) => { llamadas.push(t); if (t === 'zz_a') { const e: any = new Error('boom'); e.errno = 1005; throw e; } },
    });
    expect(llamadas).toEqual(['zz_a', 'zz_b']);
    expect(r.convertidas).toBe(1);
    expect(r.conAviso).toBe(1);
  });

  test('#2 forzarInnoDB: una tabla nueva sale InnoDB aunque la sesión use MyISAM', async () => {
    await q('DROP TABLE IF EXISTS zz_abc_1, zz_abc_2');
    await knex.raw("SET SESSION default_storage_engine = 'MyISAM'");
    await knex.raw('CREATE TABLE zz_abc_1 (id INT)');
    expect(await motor('zz_abc_1')).toBe('MyISAM');           // el escenario reproduce el MySQL de B
    await forzarInnoDB(knex);
    await knex.raw('CREATE TABLE zz_abc_2 (id INT)');
    expect(await motor('zz_abc_2')).toBe('InnoDB');
    await q('DROP TABLE zz_abc_1, zz_abc_2');
  });

  test('#2b afterCreateInnoDB deja la sesión en InnoDB en cada conexión nueva del pool', async () => {
    const k = knexLib({ client: 'mysql2', connection: config.db, pool: { min: 1, max: 1, afterCreate: afterCreateInnoDB } });
    try {
      const [rows]: any = await k.raw('SELECT @@session.default_storage_engine AS m');
      expect(String(rows[0].m).toLowerCase()).toBe('innodb');
    } finally { await k.destroy(); }
  });

  test('#2c toda migration posterior a 3.5-A que crea tablas llama a forzarInnoDB', () => {
    const archivos = fs.readdirSync(DIR_MIGRATIONS).filter(f => f.endsWith('.js') && f >= '20261209100000');
    expect(archivos.length).toBeGreaterThanOrEqual(4);
    for (const f of archivos) {
      const src = fs.readFileSync(path.join(DIR_MIGRATIONS, f), 'utf8');
      if (/createTable|CREATE TABLE/i.test(src) || f.startsWith('20261209100')) {
        expect({ f, usa: /forzarInnoDB\(/.test(src) }).toEqual({ f, usa: true });
      }
    }
  });
});

// ---------------------------------------------------------------------------
describe('Catálogo', () => {
  test('el catálogo del diagnóstico es el mismo que usa la migration (una sola fuente)', () => {
    expect(catalogoDiagnostico.legacy).toEqual(catalogo.legacy);
    expect(catalogoDiagnostico.conFk).toEqual(catalogo.conFk);
    expect(catalogo.paraFk.length).toBe(catalogo.legacy.length + catalogo.conFk.length);
  });
});

// ---------------------------------------------------------------------------
describe('Parte B — limpieza de datos', () => {
  let cajaPropia = 0;

  beforeAll(async () => {
    await A.up(knex);
    await quitarFksLegacy();                                   // escenario "base vieja": sin FKs sobre las relaciones legacy
    cajaPropia = await insertar(
      `INSERT INTO cajas (idResponsable, fecha, hora, inicial, ventas, entradas, salidas, finalizada)
       VALUES (2, CURDATE(), '03:50', 0, 0, 0, 0, 1)`);
  });

  test('#3 idCategoria 0 y categoría inexistente → NULL; el resto no se toca; default NULL (§9.2)', async () => {
    await q('ALTER TABLE productos MODIFY idCategoria INT UNSIGNED NULL DEFAULT 0');   // default viejo
    const pCero = await insertar(`INSERT INTO productos (codigo, nombre, cantidad, idCategoria) VALUES ('ABC-0', 'CAT CERO', 0, 0)`);
    const pInex = await insertar(`INSERT INTO productos (codigo, nombre, cantidad, idCategoria) VALUES ('ABC-X', 'CAT INEXISTENTE', 0, ?)`, [ID_CATEGORIA_INEXISTENTE]);
    const pSin = await insertar(`INSERT INTO productos (codigo, nombre, cantidad, idCategoria) VALUES ('ABC-1', 'CAT UNO', 0, 1)`);
    const pNull = await insertar(`INSERT INTO productos (codigo, nombre, cantidad, idCategoria) VALUES ('ABC-N', 'CAT NULL', 0, NULL)`);

    await B.up(knex);

    const cat = async (id: number) => (await q1('SELECT idCategoria AS c FROM productos WHERE id = ?', [id])).c;
    expect(await cat(pCero)).toBeNull();
    expect(await cat(pInex)).toBeNull();
    expect(await cat(pSin)).toBe(1);        // "SIN CATEGORIZAR" es una categoría real: no se toca
    expect(await cat(pNull)).toBeNull();

    const col = await q1(
      `SELECT COLUMN_DEFAULT AS d, IS_NULLABLE AS n, COLUMN_TYPE AS t FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'productos' AND COLUMN_NAME = 'idCategoria'`);
    expect(col.d).toBeNull();
    expect(col.n).toBe('YES');
    expect(String(col.t).toLowerCase()).toContain('int');
    expect(String(col.t).toLowerCase()).toContain('unsigned');          // mismo tipo que tenía
  });

  test('#3b §9.2: un INSERT de producto sin idCategoria queda en NULL', async () => {
    const id = await insertar(`INSERT INTO productos (codigo, nombre, cantidad) VALUES ('ABC-S', 'SIN CATEGORIA', 0)`);
    expect((await q1('SELECT idCategoria AS c FROM productos WHERE id = ?', [id])).c).toBeNull();
  });

  test('#4 ventas/cajas con padres inexistentes: se recrea el padre dado de baja con ese id; lo demás intacto', async () => {
    const v1 = await insertar('INSERT INTO ventas (idCaja, idCliente, fecha, hora, total) VALUES (?, 1, CURDATE(), ?, 10)', [cajaPropia, '03:50:00']);
    await insertar('INSERT INTO ventas_detalle (idVenta, idProducto, nomProd, cantidad, costo, precio) VALUES (?, ?, ?, 1, 5, 10)', [v1, ID_PRODUCTO_HUERFANO, 'X']);
    const v2 = await insertar('INSERT INTO ventas (idCaja, idCliente, fecha, hora, total) VALUES (?, ?, CURDATE(), ?, 20)', [cajaPropia, ID_CLIENTE_HUERFANO, '03:50:00']);
    await q('UPDATE cajas SET idResponsable = ? WHERE id = ?', [ID_USUARIO_HUERFANO, cajaPropia]);
    const antes = await q('SELECT id, idCaja, idCliente, total FROM ventas WHERE id IN (?, ?) ORDER BY id', [v1, v2]);
    const cajaAntes = await q1('SELECT * FROM cajas WHERE id = ?', [cajaPropia]);

    await B.up(knex);

    const producto = await q1('SELECT id, nombre, cantidad, soloPrecio, fechaBaja, idCategoria FROM productos WHERE id = ?', [ID_PRODUCTO_HUERFANO]);
    expect(producto).toBeTruthy();
    expect(producto.nombre).toBe(`Producto eliminado #${ID_PRODUCTO_HUERFANO}`);
    expect(producto.fechaBaja).not.toBeNull();
    expect(num(producto.cantidad)).toBe(0);
    expect(num(producto.soloPrecio)).toBe(0);
    const cliente = await q1('SELECT nombre, fechaBaja FROM clientes WHERE id = ?', [ID_CLIENTE_HUERFANO]);
    expect(cliente.nombre).toBe(`Cliente eliminado #${ID_CLIENTE_HUERFANO}`);
    expect(cliente.fechaBaja).not.toBeNull();
    const usuario = await q1(
      `SELECT u.nombre, u.fechaBaja, c.nombre AS cargo FROM usuarios u JOIN cargos c ON c.id = u.idCargo WHERE u.id = ?`, [ID_USUARIO_HUERFANO]);
    expect(usuario.nombre).toBe(`Usuario eliminado #${ID_USUARIO_HUERFANO}`);
    expect(usuario.fechaBaja).not.toBeNull();
    expect(usuario.cargo).toBe('EMPLEADO');                 // por nombre, nunca ADMINISTRADOR (§9.5)

    // sin historial técnico: el padre recreado no genera movimientos de stock
    expect(num((await q1('SELECT COUNT(*) AS n FROM productos_movimientos WHERE idProducto = ?', [ID_PRODUCTO_HUERFANO])).n)).toBe(0);

    // un evento por fila creada, sin usuario
    const ev = await q("SELECT entidad, entidadId, idUsuario FROM eventos WHERE accion = 'DATOS_PADRE_RECREADO' AND entidadId IN (?, ?, ?) ORDER BY entidad",
      [ID_PRODUCTO_HUERFANO, ID_CLIENTE_HUERFANO, ID_USUARIO_HUERFANO]);
    expect(ev.map((e: any) => e.entidad).sort()).toEqual(['clientes', 'productos', 'usuarios']);
    expect(ev.every((e: any) => e.idUsuario === null)).toBe(true);

    // las ventas y la caja no se tocaron
    expect(await q('SELECT id, idCaja, idCliente, total FROM ventas WHERE id IN (?, ?) ORDER BY id', [v1, v2])).toEqual(antes);
    expect(await q1('SELECT * FROM cajas WHERE id = ?', [cajaPropia])).toEqual(cajaAntes);

    // segunda corrida: no crea nada más
    const filasAntes = num((await q1('SELECT COUNT(*) AS n FROM eventos WHERE accion = ?', ['DATOS_PADRE_RECREADO'])).n);
    await B.up(knex);
    expect(num((await q1('SELECT COUNT(*) AS n FROM eventos WHERE accion = ?', ['DATOS_PADRE_RECREADO'])).n)).toBe(filasAntes);
  });

  test('#5 el usuario recreado no puede loguearse', async () => {
    const res = await api.post('/usuarios/login', { idUsuario: String(ID_USUARIO_HUERFANO), pass: PASS_TEST }, IDS.usuarioAdmin);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    const hash = (await q1('SELECT pass FROM usuarios WHERE id = ?', [ID_USUARIO_HUERFANO])).pass;
    expect(String(hash)).toMatch(/^\$2[aby]\$/);              // bcrypt de un valor aleatorio que no se guarda
  });

  test('#5b §9.5: usuario huérfano con id mayor al máximo → el próximo alta normal no choca', async () => {
    expect(ID_USUARIO_HUERFANO).toBeGreaterThan(num((await q1('SELECT MAX(id) AS m FROM usuarios WHERE id <> ?', [ID_USUARIO_HUERFANO])).m));
    const ai = num((await q1(`SELECT AUTO_INCREMENT AS a FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuarios'`)).a);
    expect(ai).toBeGreaterThan(ID_USUARIO_HUERFANO);
    const nuevo = await insertar(`INSERT INTO usuarios (nombre, email, pass, idCargo) VALUES ('ABC ALTA NORMAL', NULL, 'x', 3)`);
    expect(nuevo).toBeGreaterThan(ID_USUARIO_HUERFANO);
    await q('DELETE FROM usuarios WHERE id = ?', [nuevo]);
    expect(String(textoLog())).toContain('AUTO_INCREMENT');   // se verificó y se logueó
  });

  test('#5c §9.5: el cargo se elige por nombre y nunca es ADMINISTRADOR', () => {
    const elegir = B.elegirCargo;
    expect(elegir([{ id: 7, nombre: 'ADMINISTRADOR' }, { id: 9, nombre: 'empleado' }])).toBe(9);
    expect(elegir([{ id: 1, nombre: 'ADMINISTRADOR' }, { id: 4, nombre: 'ENCARGADO' }])).toBe(4);
    expect(elegir([{ id: 1, nombre: 'ADMINISTRADOR' }])).toBeNull();
    expect(elegir([])).toBeNull();
  });

  test('#6 registros_detalle huérfano → borrado y logueado', async () => {
    await q("INSERT INTO registros_detalle (idRegistro, accion, monto, observacion, fecha) VALUES (?, 'X', 1, 'abc', CURDATE())", [ID_REGISTRO_INEXISTENTE]);
    await B.up(knex);
    expect(num((await q1('SELECT COUNT(*) AS n FROM registros_detalle WHERE idRegistro = ?', [ID_REGISTRO_INEXISTENTE])).n)).toBe(0);
    expect(textoLog()).toContain('registros_detalle');
  });

  test('#6b §9.3 productos.cantidad NULL: pasa a la suma de sus movimientos, o a 0; la columna queda NOT NULL DEFAULT 0', async () => {
    await q('ALTER TABLE productos MODIFY cantidad DECIMAL(10,3) NULL DEFAULT NULL');
    const pConMov = await insertar(`INSERT INTO productos (codigo, nombre, cantidad) VALUES ('ABC-M', 'NULL CON MOVS', NULL)`);
    const pSinMov = await insertar(`INSERT INTO productos (codigo, nombre, cantidad) VALUES ('ABC-Z', 'NULL SIN MOVS', NULL)`);
    await q(`INSERT INTO productos_movimientos (idProducto, motivo, cantidadDelta, cantidadResultante) VALUES (?, 'ALTA', 5, 5), (?, 'VENTA', -2, -2), (?, 'INGRESO', 4.5, 2.5)`, [pConMov, pConMov, pConMov]);

    await B.up(knex);

    expect(num((await q1('SELECT cantidad FROM productos WHERE id = ?', [pConMov])).cantidad)).toBe(7.5);   // 5 - 2 + 4.5
    expect(num((await q1('SELECT cantidad FROM productos WHERE id = ?', [pSinMov])).cantidad)).toBe(0);
    const col = await q1(`SELECT IS_NULLABLE AS n, COLUMN_DEFAULT AS d, COLUMN_TYPE AS t FROM information_schema.COLUMNS
                          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'productos' AND COLUMN_NAME = 'cantidad'`);
    expect(col.n).toBe('NO');
    expect(String(col.d)).toMatch(/^0(\.0+)?$/);
    expect(String(col.t)).toBe('decimal(10,3)');                       // mismo tipo

    // C14.4: stock = Σ cantidadDelta para el producto reparado
    const suma = num((await q1('SELECT SUM(cantidadDelta) AS s FROM productos_movimientos WHERE idProducto = ?', [pConMov])).s);
    expect(num((await q1('SELECT cantidad FROM productos WHERE id = ?', [pConMov])).cantidad)).toBe(suma);
    await q('DELETE FROM productos_movimientos WHERE idProducto = ?', [pConMov]);
  });

  test('#6c §9.3 defensa en código: StockRepo.Mover con cantidad NULL suma bien (schema viejo)', async () => {
    // Con el schema viejo (la migration todavía no corrió) el código nuevo tiene que andar igual.
    await q('ALTER TABLE productos MODIFY cantidad DECIMAL(10,3) NULL DEFAULT NULL');
    const id = await insertar(`INSERT INTO productos (codigo, nombre, cantidad, soloPrecio) VALUES ('ABC-D', 'DEFENSA NULL', NULL, 0)`);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { StockRepo } = require('../../src/data/stockRepository');
    const mysql = require('mysql2/promise');
    const con = await mysql.createConnection(config.db);
    try {
      await StockRepo.Mover(con, { idProducto: id, delta: -3, motivo: 'VENTA' });
      await StockRepo.Mover(con, { idProducto: id, delta: -1, motivo: 'VENTA' });
    } finally { await con.end(); }
    expect(num((await q1('SELECT cantidad FROM productos WHERE id = ?', [id])).cantidad)).toBe(-4);
    const movs = await q('SELECT cantidadResultante FROM productos_movimientos WHERE idProducto = ? ORDER BY id', [id]);
    expect(movs.map((m: any) => num(m.cantidadResultante))).toEqual([-3, -4]);
    await q('DELETE FROM productos_movimientos WHERE idProducto = ?', [id]);
    await B.up(knex);                                                 // deja NOT NULL DEFAULT 0 otra vez
  });
});

// ---------------------------------------------------------------------------
describe('Parte C — FKs', () => {
  test('#7 sobre la base limpia crea las FKs del catálogo; segunda corrida no hace nada', async () => {
    await quitarFksLegacy();
    await B.up(knex);                                   // datos limpios (lo insertado antes ya quedó resuelto)
    const r = await C.ejecutar(knex);
    expect(r.creadas).toBeGreaterThanOrEqual(RELACIONES_LEGACY.length - r.salteadas.length);
    for (const rel of catalogo.paraFk) {
      expect({ rel: `${rel.hija}.${rel.columna}`, n: (await fksDe(rel.hija, rel.columna)).length > 0 })
        .toEqual({ rel: `${rel.hija}.${rel.columna}`, n: true });
    }
    const otra = await C.ejecutar(knex);
    expect(otra.creadas).toBe(0);
    expect(otra.salteadas).toEqual([]);
  });

  test('#8 un huérfano que B no maneja saltea SOLO esa FK, con aviso; las demás se crean', async () => {
    await quitarFk('ventas_pago', 'idVenta');
    await quitarFk('cajas_movimientos', 'idCaja');
    await q('INSERT INTO ventas_pago (idVenta, descuento, recargo, entrega, monto) VALUES (?, 0, 0, 0, 1)', [ID_VENTA_INEXISTENTE]);
    const r = await C.ejecutar(knex);
    expect(r.salteadas.map((s: any) => s.relacion)).toContain('ventas_pago.idVenta -> ventas.id');
    expect((await fksDe('ventas_pago', 'idVenta')).length).toBe(0);
    expect((await fksDe('cajas_movimientos', 'idCaja')).length).toBe(1);   // la otra se creó igual
    expect(textoLog()).toMatch(/ventas_pago\.idVenta.*huérfan/i);
    await q('DELETE FROM ventas_pago WHERE idVenta = ?', [ID_VENTA_INEXISTENTE]);
    const final = await C.ejecutar(knex);
    expect(final.salteadas).toEqual([]);
    expect((await fksDe('ventas_pago', 'idVenta')).length).toBe(1);
  });

  test('#8b una tabla no InnoDB saltea la FK ("FK salteada: tabla no InnoDB"), no la crea en silencio', async () => {
    await quitarFk('ventas_pago', 'idVenta');
    const r = await C.ejecutar(knex, { motorDe: async (t: string) => (t === 'ventas_pago' ? 'MyISAM' : 'InnoDB') });
    const s = r.salteadas.find((x: any) => x.relacion.startsWith('ventas_pago.idVenta'));
    expect(s && s.motivo).toMatch(/no InnoDB/i);
    await C.ejecutar(knex);
    expect((await fksDe('ventas_pago', 'idVenta')).length).toBe(1);
  });

  test('#8c el nombre de la FK respeta el límite de 64 caracteres', () => {
    const { nombreFk } = require('../../src/db/helpers/migracion');
    const largo = nombreFk('tabla_con_un_nombre_larguisimo_para_probar', 'columna_con_un_nombre_larguisimo_tambien');
    expect(largo.length).toBeLessThanOrEqual(64);
    expect(nombreFk('ventas', 'idCliente')).toBe('fk_ventas_idCliente');
  });
});

// ---------------------------------------------------------------------------
describe('Parte D — índices de eventos', () => {
  test('crea los índices que faltan y la segunda corrida no hace nada', async () => {
    const r = await D.ejecutar(knex);
    const idx = async (cols: string[]) => {
      const r2 = await q(
        `SELECT INDEX_NAME AS i, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS c FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'eventos' GROUP BY INDEX_NAME`);
      return r2.some((x: any) => String(x.c).startsWith(cols.join(',')));
    };
    expect(await idx(['idUsuario', 'fecha'])).toBe(true);
    expect(await idx(['idPuesto', 'fecha'])).toBe(true);
    expect(await idx(['accion', 'fecha'])).toBe(true);
    expect(await idx(['entidad', 'entidadId'])).toBe(true);
    expect(r).toBeTruthy();
    expect((await D.ejecutar(knex)).creados).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe('API con las FKs puestas', () => {
  beforeAll(async () => { await C.up(knex); });

  test('#9 borrar una categoría con productos: productos en NULL, 200', async () => {
    const cat = await insertar(`INSERT INTO categorias (nombre, color) VALUES ('ABC TEST BORRAR', NULL)`);
    const p = await insertar(`INSERT INTO productos (codigo, nombre, cantidad, idCategoria) VALUES ('ABC-C', 'DE LA CATEGORIA', 0, ?)`, [cat]);
    const res = await api.delete(`/rubros/eliminar/${cat}`);
    expect(res.status).toBe(200);
    expect((await q1('SELECT idCategoria AS c FROM productos WHERE id = ?', [p])).c).toBeNull();
    expect(num((await q1('SELECT COUNT(*) AS n FROM categorias WHERE id = ?', [cat])).n)).toBe(0);
  });

  test('#10 borrado físico de un producto referenciado → 409 con mensaje (no 500)', async () => {
    // Tabla propia con FK a productos, que el chequeo previo del repo no conoce: llega al DELETE físico.
    await q('DROP TABLE IF EXISTS zz_abc_ref');
    await q('CREATE TABLE zz_abc_ref (id INT AUTO_INCREMENT PRIMARY KEY, idProducto INT UNSIGNED NOT NULL, FOREIGN KEY (idProducto) REFERENCES productos(id)) ENGINE=InnoDB');
    const p = await insertar(`INSERT INTO productos (codigo, nombre, cantidad) VALUES ('ABC-R', 'REFERENCIADO', 0)`);
    await q('INSERT INTO zz_abc_ref (idProducto) VALUES (?)', [p]);
    const res = await api.delete(`/productos/eliminar/${p}`);
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toMatch(/referenc|en uso|no se puede eliminar/i);
    expect(num((await q1('SELECT COUNT(*) AS n FROM productos WHERE id = ?', [p])).n)).toBe(1);
    await q('DROP TABLE zz_abc_ref');
  });

  test('#10b un producto con ventas sigue dando de baja lógica (camino normal)', async () => {
    const caja = await insertar(`INSERT INTO cajas (idResponsable, fecha, hora, inicial, ventas, entradas, salidas, finalizada) VALUES (2, CURDATE(), '03:50', 0, 0, 0, 0, 1)`);
    const p = await insertar(`INSERT INTO productos (codigo, nombre, cantidad) VALUES ('ABC-V', 'CON VENTAS', 0)`);
    const v = await insertar('INSERT INTO ventas (idCaja, idCliente, fecha, hora, total) VALUES (?, 1, CURDATE(), ?, 10)', [caja, '03:50:00']);
    await insertar('INSERT INTO ventas_detalle (idVenta, idProducto, nomProd, cantidad, costo, precio) VALUES (?, ?, ?, 1, 5, 10)', [v, p, 'X']);
    const res = await api.delete(`/productos/eliminar/${p}`);
    expect(res.status).toBe(200);
    expect(res.body).toBe('BAJA');
    await q('DELETE FROM ventas_detalle WHERE idVenta = ?', [v]);
    await q('DELETE FROM ventas WHERE id = ?', [v]);
    await q('DELETE FROM cajas WHERE id = ?', [caja]);
  });

  test('#11 insertar ventas_detalle con un producto inexistente → error controlado (409/400), no 500', async () => {
    const res = await api.post('/ventas/agregar', {
      idCaja: IDS.cajaAbierta, total: 100,
      cliente: { id: 1, nombre: 'CONSUMIDOR FINAL' },
      pago: { monto: 100, entrega: 100, recargo: 0, descuento: 0, tipoModificador: null, realizado: true, pagaCon: null },
      detallePago: [{ tipoPago: { id: 1, nombre: 'EFECTIVO' }, monto: 100 }],
      detalles: [{ producto: { id: 999999, nombre: 'NO EXISTE' }, cantidad: 1, precio: 100, costo: 0, total: 100 }],
    });
    expect([400, 409]).toContain(res.status);
    expect(res.body && res.body.code).toBeTruthy();
    expect(num((await q1('SELECT COUNT(*) AS n FROM ventas_detalle WHERE idProducto = 999999')).n)).toBe(0);
  });

  test('#12 alta de producto sin categoría guarda NULL y el filtro "Sin asignar" lo encuentra', async () => {
    const res = await api.post('/productos/agregar', {
      codigo: 'ABC-ALTA', nombre: 'ALTA SIN CATEGORIA', tipoPrecio: '$', sumarIva: false, costo: 10, precio: 20,
      redondeo: 0, porcentaje: null, faltante: 0, unidad: 'UNI', imagen: null, soloPrecio: false, cantidad: 0,
    });
    expect(res.status).toBe(200);
    const fila = await q1("SELECT id, idCategoria AS c FROM productos WHERE codigo = 'ABC-ALTA'");
    expect(fila.c).toBeNull();

    const lista = await api.post('/productos/obtener', { pagina: 1, tamanioPagina: 1000, busqueda: '', tipoBusqueda: 'ambos', idCategorias: [1] });
    expect(lista.status).toBe(200);
    expect(lista.body.registros.map((p: any) => p.id)).toContain(fila.id);
  });

  test('#12b modificar un producto a "sin categoría" guarda NULL (no 0)', async () => {
    const cat = await insertar(`INSERT INTO categorias (nombre, color) VALUES ('ABC TEST MOD', NULL)`);
    const id = await insertar(`INSERT INTO productos (codigo, nombre, cantidad, idCategoria) VALUES ('ABC-MOD', 'MODIF', 0, ?)`, [cat]);
    const res = await api.put('/productos/asignar-categoria', { idProducto: id, idCategoria: 0 });
    expect(res.status).toBe(200);
    expect((await q1('SELECT idCategoria AS c FROM productos WHERE id = ?', [id])).c).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe('§9.1 consumidor final = cliente 1', () => {
  test('borrar o dar de baja el cliente 1 se rechaza y no se toca', async () => {
    const antes = await q1('SELECT nombre, fechaBaja FROM clientes WHERE id = 1');
    const res = await api.delete('/clientes/eliminar/1');
    // El contrato vigente de la ruta es 200 + "PROTEGIDO" (lo lee la App); ver PR §9.1.
    expect(res.status).toBe(200);
    expect(res.body).toBe('PROTEGIDO');
    expect(await q1('SELECT nombre, fechaBaja FROM clientes WHERE id = 1')).toEqual(antes);
    expect(antes.fechaBaja).toBeNull();
  });

  test('la FK ventas.idCliente → clientes impide borrar el cliente 1 a mano (red de seguridad)', async () => {
    await expect(q('DELETE FROM clientes WHERE id = 1')).rejects.toMatchObject({ errno: 1451 });
  });
});

// ---------------------------------------------------------------------------
describe('Mapeo de errores de FK (§4.3)', () => {
  test('1451 y 1452 se traducen a 409/400 con un mensaje claro', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { esErrorFk, traducirErrorFk } = require('../../src/utils/errorFk');
    const e1451: any = Object.assign(new Error('Cannot delete or update a parent row'), { errno: 1451, code: 'ER_ROW_IS_REFERENCED_2' });
    const e1452: any = Object.assign(new Error('Cannot add or update a child row'), { errno: 1452, code: 'ER_NO_REFERENCED_ROW_2' });
    expect(esErrorFk(e1451)).toBe(true);
    expect(esErrorFk(e1452)).toBe(true);
    expect(esErrorFk(new Error('otro'))).toBe(false);
    expect(esErrorFk({ cause: e1451 })).toBe(true);                 // las rutas envuelven el error original en `cause`
    expect(traducirErrorFk(e1451).status).toBe(409);
    expect(traducirErrorFk(e1451).message).toMatch(/uso|referenc/i);
    expect([400, 409]).toContain(traducirErrorFk(e1452).status);
    expect(traducirErrorFk(e1452).message).toMatch(/no existe|inexistente|referenc/i);
  });
});
