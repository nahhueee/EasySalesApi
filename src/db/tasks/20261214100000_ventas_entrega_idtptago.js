// Migration: medio de pago del cobro en ventas_entrega (cobro a cuenta de clientes).
//
// Un cobro (ventas_entrega) puede no imputarse a ninguna venta (cliente sin deuda: todo queda
// como saldo a favor). Hoy el medio de pago vive solo en ventas_pagos_detalle, que es por venta,
// así que ese cobro no dejaba rastro de cómo se pagó. Se guarda en el header.
// Cobros anteriores: queda NULL; el resumen de caja los resuelve por ventas_pagos_detalle.
//
// Handoff: documentos/handoff_clientes_cobro_a_cuenta.md — §3.

exports.up = async function(knex) {
  const existe = await knex.schema.hasColumn('ventas_entrega', 'idTPago');
  if (!existe) {
    await knex.schema.alterTable('ventas_entrega', table => {
      table.integer('idTPago').unsigned().nullable();
      table.foreign('idTPago').references('tipos_pago.id');
    });
  }
};

exports.down = async function(knex) {
  const existe = await knex.schema.hasColumn('ventas_entrega', 'idTPago');
  if (existe) {
    await knex.schema.alterTable('ventas_entrega', table => {
      table.dropForeign('idTPago');
      table.dropColumn('idTPago');
    });
  }
};
