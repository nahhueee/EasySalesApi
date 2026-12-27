/**
 * Migration de datos: completa ventas.idVendedor / idPuesto desde `eventos` (VENTA_CREAR).
 * Ver documentos/handoff_ventas_por_vendedor.md §3. Solo toca ventas sin ninguno de los dos datos.
 * El LEFT JOIN usuarios evita que un usuario borrado rompa la FK.
 */
const { forzarInnoDB } = require('../helpers/sesionInnoDB');

exports.up = async function (knex) {
  await forzarInnoDB(knex);

  await knex.raw(`
    UPDATE ventas v
    INNER JOIN (SELECT entidadId, MIN(id) AS idEvento FROM eventos
                WHERE accion = 'VENTA_CREAR' AND entidad = 'ventas' AND entidadId IS NOT NULL
                GROUP BY entidadId) x ON x.entidadId = v.id
    INNER JOIN eventos e ON e.id = x.idEvento
    LEFT JOIN usuarios u ON u.id = e.idUsuario
    SET v.idVendedor = u.id, v.idPuesto = e.idPuesto
    WHERE v.idVendedor IS NULL AND v.idPuesto IS NULL
  `);
};

// No se puede distinguir lo completado acá de lo que guardó la app: no se deshace.
exports.down = async function () {};
