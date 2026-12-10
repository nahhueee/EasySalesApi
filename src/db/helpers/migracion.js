// Helpers compartidos por las migrations de la Fase 3.5 (A: motor, B: datos, C: FKs, D: índices).
//
// Por qué un archivo aparte y no `require('./20261007143500_reconciliar_schema_fase3')`: esa migration
// ya está aplicada en toda la flota y no se toca; sus helpers están pensados para ella.
//
// Reglas que cumple todo lo que sale de acá (architecture.md §12 y §13, handoff 3.5 §1):
//   - Introspectivo e idempotente: mira information_schema y hace solo lo que falta.
//   - Ante datos raros SALTEA Y AVISA; no falla.
//   - Introspección con ALIAS explícitos: MySQL 8.0 devuelve las claves de information_schema en
//     MAYÚSCULAS y 5.7 como se escriben; un alias elimina la diferencia (el comercio E corre 5.7.44).
//   - Nada exclusivo de 8.0 (CTE, funciones de ventana, ADD COLUMN IF NOT EXISTS, CHECK).
//   - Sin CHARSET/COLLATE.
//
// ⚠ Los `console.*` NO alcanzan: el updater corre `knex migrate:latest` con stdio:'pipe' y
// `execSync` (maxBuffer de 1 MiB: si la salida lo supera falla con ENOBUFS aunque la migration haya
// salido bien). Por eso cada aviso va al log del updater (updater/actualizaciones.log, mismo formato)
// y a la consola solo salen los primeros MAX_CONSOLA y el resumen.

const fs = require('fs');
const path = require('path');

const MAX_CONSOLA = 20;

// ---------------------------------------------------------------------------
// Log (consola + log del updater)
// ---------------------------------------------------------------------------

function rutaLog() {
  return process.env.EASYSALES_AVISOS_LOG ||
    path.resolve(__dirname, '..', '..', '..', 'updater', 'actualizaciones.log');
}

function marcaDeTiempo() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getDate())}-${p(d.getMonth() + 1)}-${String(d.getFullYear()).slice(2)} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// Devuelve { informar, avisar, avisos() }. Escribir el log nunca hace fallar la migration.
function crearLog(modulo) {
  let cantidadAvisos = 0;
  let enConsola = 0;
  const escribir = (nivel, mensaje) => {
    try {
      fs.appendFileSync(rutaLog(), `${marcaDeTiempo()} [${nivel}] | fase=migracion | modulo=${modulo} | ${mensaje}\n`);
    } catch (_) { /* best-effort */ }
  };
  const aConsola = (fn, mensaje) => {
    if (enConsola < MAX_CONSOLA) fn(`[${modulo}] ${mensaje}`);
    else if (enConsola === MAX_CONSOLA) fn(`[${modulo}] ... (más mensajes en updater/actualizaciones.log)`);
    enConsola++;
  };
  return {
    informar(mensaje) { aConsola(console.log, mensaje); escribir('INFO', mensaje); },
    avisar(mensaje) { cantidadAvisos++; aConsola(console.warn, mensaje); escribir('WARN', mensaje); },
    avisos() { return cantidadAvisos; },
  };
}

// Hook SOLO para pruebas (migrar.js --cortar-despues-del-paso): simula un corte a la mitad de
// una migration de esta fase. Sin la variable de entorno no hace nada.
function cortePrueba(modulo, paso) {
  const v = process.env.EASYSALES_TEST_CORTE_ABC;
  if (v && v === `${modulo}:${paso}`) {
    throw new Error(`[${modulo}] corte de prueba provocado después del paso ${paso} (EASYSALES_TEST_CORTE_ABC)`);
  }
}

// ---------------------------------------------------------------------------
// Introspección (alias explícitos: ver cabecera)
// ---------------------------------------------------------------------------

async function filas(knex, sql, bindings = []) {
  const [rows] = await knex.raw(sql, bindings);
  return rows;
}

async function contar(knex, sql, bindings = []) {
  const rows = await filas(knex, sql, bindings);
  return Number(rows[0].n);
}

async function tablaExiste(knex, tabla) {
  const r = await filas(knex,
    `SELECT TABLE_NAME AS tabla FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'`, [tabla]);
  return r.length > 0;
}

async function motorDeTabla(knex, tabla) {
  const r = await filas(knex,
    `SELECT ENGINE AS motor FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'`, [tabla]);
  return r.length ? String(r[0].motor || '') : null;
}

async function obtenerColumna(knex, tabla, columna) {
  const r = await filas(knex,
    `SELECT COLUMN_TYPE AS tipo, DATA_TYPE AS tipoBase, IS_NULLABLE AS esNullable,
            COLUMN_DEFAULT AS valorDefault, EXTRA AS extra, COLUMN_COMMENT AS comentario,
            CHARACTER_MAXIMUM_LENGTH AS largo
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [tabla, columna]);
  return r[0] || null;
}

async function columnasDe(knex, tabla) {
  return filas(knex,
    `SELECT COLUMN_NAME AS nombre, COLUMN_TYPE AS tipo, DATA_TYPE AS tipoBase, IS_NULLABLE AS esNullable,
            COLUMN_DEFAULT AS valorDefault, EXTRA AS extra, CHARACTER_MAXIMUM_LENGTH AS largo
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [tabla]);
}

// FKs en las que (tabla, columna) es la columna HIJA. Por columnas, no por nombre.
async function fksComoHija(knex, tabla, columna) {
  return filas(knex,
    `SELECT kcu.CONSTRAINT_NAME AS nombre, kcu.REFERENCED_TABLE_NAME AS padre, rc.DELETE_RULE AS reglaBorrado
     FROM information_schema.KEY_COLUMN_USAGE kcu
     JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
       ON rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
      AND rc.CONSTRAINT_SCHEMA = kcu.CONSTRAINT_SCHEMA
      AND rc.TABLE_NAME = kcu.TABLE_NAME
     WHERE kcu.TABLE_SCHEMA = DATABASE() AND kcu.TABLE_NAME = ? AND kcu.COLUMN_NAME = ?
       AND kcu.REFERENCED_TABLE_NAME IS NOT NULL`, [tabla, columna]);
}

async function constraintExiste(knex, nombre) {
  const r = await filas(knex,
    `SELECT CONSTRAINT_NAME AS nombre FROM information_schema.TABLE_CONSTRAINTS
     WHERE CONSTRAINT_SCHEMA = DATABASE() AND CONSTRAINT_NAME = ?`, [nombre]);
  return r.length > 0;
}

// ¿Hay una clave (no FULLTEXT/SPATIAL) con esta columna como PRIMERA? Una PK compuesta (id, idVenta)
// NO cubre idVenta.
async function columnaEsPrimeraDeUnIndice(knex, tabla, columna) {
  const r = await filas(knex,
    `SELECT INDEX_NAME AS nombre FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? AND SEQ_IN_INDEX = 1
       AND INDEX_TYPE NOT IN ('FULLTEXT', 'SPATIAL')`, [tabla, columna]);
  return r.length > 0;
}

async function indiceConNombre(knex, tabla, nombre) {
  const r = await filas(knex,
    `SELECT INDEX_NAME AS nombre FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`, [tabla, nombre]);
  return r.length > 0;
}

// Columnas de un índice único cualquiera de la tabla (distinto de la PK) → Set de nombres.
async function columnasEnIndiceUnico(knex, tabla) {
  const r = await filas(knex,
    `SELECT COLUMN_NAME AS columna FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND NON_UNIQUE = 0 AND INDEX_NAME <> 'PRIMARY'`, [tabla]);
  return new Set(r.map(x => x.columna));
}

// MySQL < 8.0.19 reporta el ancho de display de los enteros ("int(11) unsigned"); después no.
// Es el mismo tipo, no un desajuste.
function normalizarTipo(tipo) {
  return String(tipo).toLowerCase()
    .replace(/^(tinyint|smallint|mediumint|int|bigint)\(\d+\)/, '$1')
    .replace(/\s+/g, ' ').trim();
}

// Nombre de constraint con el límite de 64 caracteres de MySQL.
function nombreFk(tabla, columna) {
  const n = `fk_${tabla}_${columna}`;
  if (n.length <= 64) return n;
  // Truncado estable: conserva el prefijo y agrega un sufijo corto derivado del nombre completo.
  let h = 0;
  for (const c of n) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `${n.slice(0, 64 - 9)}_${h.toString(16).padStart(8, '0')}`;
}

// ---------------------------------------------------------------------------
// DDL tolerante
// ---------------------------------------------------------------------------

// Errores de MySQL DETERMINÍSTICOS por schema/datos: se convierten en aviso + salteo. Cualquier otro
// error (conexión caída, lock wait timeout, deadlock, sintaxis) se relanza: reintentarlo en la
// próxima actualización es lo correcto y NO debe quedar registrado como "migration aplicada".
const ERRNO_TOLERADOS = new Set([
  1005, 1061, 1068, 1071, 1215, 1217, 1264, 1265, 1292, 1451, 1452, 1821, 1822, 1824, 1825, 1826, 1830,
  1832, 1833, 3734, 3780,
]);

async function ddlSeguro(log, contexto, fn) {
  try {
    await fn();
    return true;
  } catch (err) {
    if (ERRNO_TOLERADOS.has(err.errno)) {
      log.avisar(`${contexto}: MySQL rechazó el cambio (${err.code || err.errno}: ${err.sqlMessage || err.message}). Se saltea.`);
      return false;
    }
    throw err;
  }
}

module.exports = {
  crearLog, cortePrueba,
  filas, contar, tablaExiste, motorDeTabla, obtenerColumna, columnasDe, fksComoHija, constraintExiste,
  columnaEsPrimeraDeUnIndice, indiceConNombre, columnasEnIndiceUnico, normalizarTipo, nombreFk,
  ERRNO_TOLERADOS, ddlSeguro,
};
