// Migration 3.5-A: motor InnoDB en todas las tablas (handoff_fase3_5_abc_integridad.md §2 y §9.6).
//
// El comercio B (MySQL 8.3.0) tiene MyISAM como motor por defecto y 37 de sus 46 tablas son MyISAM:
// MyISAM no tiene transacciones ni FKs (un `FOREIGN KEY` sobre MyISAM se acepta y se IGNORA en
// silencio). Esta migration convierte a InnoDB toda tabla que no lo sea. En los otros 5 comercios no
// hace nada y termina en milisegundos.
//
// Reglas (handoff §1): introspectiva e idempotente; ante una tabla que no se puede convertir AVISA y
// SIGUE con la próxima (una tabla en MyISAM no es motivo para revertir el código de la release); sin
// CHARSET/COLLATE; `down` no-op.
//
// Decisiones:
//   - Se EXCLUYEN `knex_migrations` y `knex_migrations_lock`: convertir la tabla de lock mientras knex la
//     está usando es un riesgo que no vale la pena. Que queden MyISAM no afecta nada.
//   - Fechas cero ('0000-00-00'): NO se implementa un sql_mode relajado (§9.6). El diagnóstico del
//     lote 2 midió 0 fechas cero en las 6 bases, incluidas las 37 tablas MyISAM de B. Si algún
//     `ALTER ... ENGINE=InnoDB` fallara por cualquier motivo, ya está cubierto por "avisa y sigue".

const { forzarInnoDB } = require('../helpers/sesionInnoDB');
const { crearLog, filas, ddlSeguro } = require('../helpers/migracion');

const MODULO = 'motor_innodb_fase3_5';
const EXCLUIDAS = ['knex_migrations', 'knex_migrations_lock'];

async function listarNoInnoDB(knex) {
  const r = await filas(knex,
    `SELECT TABLE_NAME AS tabla FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND ENGINE <> 'InnoDB'
     ORDER BY TABLE_NAME`);
  return r.map(x => x.tabla).filter(t => !EXCLUIDAS.includes(t));
}

async function convertirTabla(knex, tabla) {
  // El nombre sale de information_schema, nunca de input; se escapa igual por el backtick.
  await knex.raw(`ALTER TABLE \`${String(tabla).replace(/`/g, '``')}\` ENGINE=InnoDB`);
}

// `deps` solo existe para probar el camino de error sin una tabla realmente imposible de convertir.
async function ejecutar(knex, deps = {}) {
  const log = crearLog(MODULO);
  const listar = deps.listar || listarNoInnoDB;
  const convertir = deps.convertirTabla || convertirTabla;

  await forzarInnoDB(knex);
  const tablas = await listar(knex);
  log.informar(`inicio — ${tablas.length} tabla(s) no InnoDB`);

  let convertidas = 0;
  let conAviso = 0;
  for (const tabla of tablas) {
    const ok = await ddlSeguro(log, `ENGINE=InnoDB en ${tabla}`, () => convertir(knex, tabla));
    if (ok) convertidas++; else conAviso++;
  }

  log.informar(`fin — ${convertidas} convertida(s) a InnoDB, ${conAviso} con aviso (las tablas de knex quedan como están)`);
  return { convertidas, conAviso };
}

exports.up = async function (knex) {
  await ejecutar(knex);
};

// No-op a propósito: volver a MyISAM le sacaría las transacciones y la integridad referencial a la base,
// y no hay ningún escenario donde sea lo que se quiere.
exports.down = async function () {};

exports.ejecutar = ejecutar;
exports.EXCLUIDAS = EXCLUIDAS;
