// Migration 3.5-E: elimina la tabla `usuarios_movimientos` (handoff_fase3_5_de_eventos_limpieza.md §4 #3).
//
// Era la auditoría anterior a `eventos` (3.2-B). Nada la escribe ni la lee desde entonces: se verificó con grep en
// src/, scripts/ y la App (solo quedan comentarios y migrations viejas que la crearon/ampliaron). Los datos
// históricos de cada comercio se descartan: la fuente de auditoría es `eventos`.
//
// Idempotente (`dropTableIfExists`). `down` no-op: es una limpieza de datos, no se reconstruye.
exports.up = async function (knex) {
  await knex.schema.dropTableIfExists('usuarios_movimientos');
};

exports.down = async function () {};
