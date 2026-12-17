/**
 * Migration: segunda impresora A4 para facturas y notas de crédito. Ver documentos/handoff_impresora_a4_facturas.md §3.
 * Columnas nuevas en parametros_impresion (tabla de una sola fila; la fila existente toma los defaults):
 * - impresoraA4: nombre de la impresora A4 en Windows (texto libre, NULL = no hay).
 * - destinoFactura: 'TICKET' (default, comportamiento de siempre) | 'A4' | 'PREGUNTAR'. Aplica a facturas y NC.
 * Idempotente (hasColumn). Sin FKs. Sin CHARSET/COLLATE.
 */

const COLUMNAS = [
  ['impresoraA4',    (table) => table.string('impresoraA4', 100).nullable().defaultTo(null)],
  ['destinoFactura', (table) => table.string('destinoFactura', 10).notNullable().defaultTo('TICKET')],
];

exports.up = async function (knex) {
  for (const [nombre, definir] of COLUMNAS) {
    if (!(await knex.schema.hasColumn('parametros_impresion', nombre))) {
      await knex.schema.alterTable('parametros_impresion', definir);
    }
  }
};

exports.down = async function (knex) {
  for (const [nombre] of [...COLUMNAS].reverse()) {
    if (await knex.schema.hasColumn('parametros_impresion', nombre)) {
      await knex.schema.alterTable('parametros_impresion', (table) => table.dropColumn(nombre));
    }
  }
};
