/**
 * Migration: vendedor y puesto de cada venta. Ver documentos/handoff_ventas_por_vendedor.md §3.
 *
 * - `ventas.idVendedor`: FK a usuarios.id (INT UNSIGNED). InnoDB crea el índice de la FK.
 * - `ventas.idPuesto`: CHAR(36) sin FK a puestos, igual que `eventos` (architecture.md §12.3.1).
 * - Preferencias `vendedorVenta` y `vendedorObligatorio` en 'false' (NO con '__sin_migrar__', mismo motivo
 *   que en 20261123120000_pedidos.js).
 *
 * Solo estructura: el backfill va en 20261223100100 (§13.3). Idempotente.
 */
const { forzarInnoDB } = require('../helpers/sesionInnoDB');
const { fksComoHija } = require('../helpers/migracion');

const CLAVES = ['vendedorVenta', 'vendedorObligatorio'];

exports.up = async function (knex) {
  await forzarInnoDB(knex);

  if (!(await knex.schema.hasColumn('ventas', 'idVendedor'))) {
    await knex.schema.alterTable('ventas', (table) => {
      table.integer('idVendedor').unsigned().nullable();
    });
  }
  if (!(await knex.schema.hasColumn('ventas', 'idPuesto'))) {
    await knex.schema.alterTable('ventas', (table) => {
      table.specificType('idPuesto', 'CHAR(36)').nullable();
    });
  }
  if ((await fksComoHija(knex, 'ventas', 'idVendedor')).length === 0) {
    await knex.schema.alterTable('ventas', (table) => {
      table.foreign('idVendedor', 'fk_ventas_idVendedor').references('usuarios.id');
    });
  }

  for (const clave of CLAVES) {
    if (!(await knex('parametros').where({ clave }).first())) {
      await knex('parametros').insert({ clave, valor: 'false' });
    }
  }
};

exports.down = async function (knex) {
  for (const fk of await fksComoHija(knex, 'ventas', 'idVendedor')) {
    await knex.schema.alterTable('ventas', (table) => { table.dropForeign('idVendedor', fk.nombre); });
  }
  for (const columna of ['idPuesto', 'idVendedor']) {
    if (await knex.schema.hasColumn('ventas', columna)) {
      await knex.schema.alterTable('ventas', (table) => { table.dropColumn(columna); });
    }
  }
  await knex('parametros').whereIn('clave', CLAVES).del();
};
