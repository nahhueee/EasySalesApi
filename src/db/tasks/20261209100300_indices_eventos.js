// Migration 3.5-D: índices de `eventos` (handoff_fase3_5_abc_integridad.md §4.4).
//
// El visor de eventos (eventosRepository.Obtener) filtra por rango de fecha y, opcionalmente, por usuario,
// puesto, acción o entidad; y ordena por fecha. Por eso cada índice lleva primero la columna de igualdad y
// después `fecha`:
//   eventos(idUsuario, fecha)   eventos(idPuesto, fecha)   eventos(accion, fecha)   eventos(entidad, entidadId)
//
// Idempotente: crea un índice solo si no existe ya uno cuyas PRIMERAS columnas sean exactamente esas.
// (`idx_eventos_idUsuario(idUsuario)` de la 3.1/3.2 NO cumple: le falta `fecha`; queda como está, redundante
// pero inofensivo.) Sin CHARSET/COLLATE, sin sintaxis exclusiva de MySQL 8 (CREATE INDEX IF NOT EXISTS no existe).
// `eventos` crece ~350 filas/día en el peor comercio (D): crear los índices es instantáneo.

const { forzarInnoDB } = require('../helpers/sesionInnoDB');
const { crearLog, filas, tablaExiste, ddlSeguro } = require('../helpers/migracion');

const MODULO = 'indices_eventos_fase3_5';
const INDICES = [
  { nombre: 'idx_eventos_idUsuario_fecha', columnas: ['idUsuario', 'fecha'] },
  { nombre: 'idx_eventos_idPuesto_fecha', columnas: ['idPuesto', 'fecha'] },
  { nombre: 'idx_eventos_accion_fecha', columnas: ['accion', 'fecha'] },
  { nombre: 'idx_eventos_entidad_entidadId', columnas: ['entidad', 'entidadId'] },
];

// Columnas de cada índice de la tabla, en orden: { nombreIndice: ['a', 'b'] }.
async function indicesDe(knex, tabla) {
  const r = await filas(knex,
    `SELECT INDEX_NAME AS indice, COLUMN_NAME AS columna, SEQ_IN_INDEX AS pos FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_TYPE NOT IN ('FULLTEXT', 'SPATIAL')
     ORDER BY INDEX_NAME, SEQ_IN_INDEX`, [tabla]);
  const mapa = {};
  for (const x of r) (mapa[x.indice] = mapa[x.indice] || []).push(x.columna);
  return mapa;
}

const empiezaCon = (cols, prefijo) => prefijo.every((c, i) => cols[i] === c);

async function ejecutar(knex) {
  const log = crearLog(MODULO);
  await forzarInnoDB(knex);
  if (!(await tablaExiste(knex, 'eventos'))) {
    log.informar('eventos no existe en esta base; no hay nada que indexar');
    return { creados: 0, existentes: 0, salteados: 0 };
  }

  const existentes = await indicesDe(knex, 'eventos');
  let creados = 0, ya = 0, salteados = 0;
  for (const ind of INDICES) {
    if (Object.values(existentes).some(cols => empiezaCon(cols, ind.columnas))) { ya++; continue; }
    if (existentes[ind.nombre]) {
      log.avisar(`eventos: ya existe un índice llamado ${ind.nombre} pero con otras columnas (${existentes[ind.nombre].join(',')}). Se saltea.`);
      salteados++;
      continue;
    }
    const ok = await ddlSeguro(log, `crear índice ${ind.nombre}`, () =>
      knex.raw(`CREATE INDEX \`${ind.nombre}\` ON eventos (${ind.columnas.map(c => '`' + c + '`').join(', ')})`));
    if (ok) creados++; else salteados++;
  }
  log.informar(`fin — índices de eventos: ${creados} creados, ${ya} ya estaban, ${salteados} salteados`);
  return { creados, existentes: ya, salteados };
}

exports.up = async function (knex) {
  await ejecutar(knex);
};

// No-op a propósito (un índice de más no hace daño y quitarlo puede degradar el visor).
exports.down = async function () {};

exports.ejecutar = ejecutar;
exports.INDICES = INDICES;
