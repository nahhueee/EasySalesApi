// src/db/catalogo/relaciones.js
//
// Lista declarativa de relaciones legacy/actuales de EasySales. La usan diagnosticar.js (Fase 3.0, vía
// scripts/diagnostico/relaciones.js, que la re-exporta) y las migrations 3.5-B (limpieza de huérfanos)
// y 3.5-C (FKs). Vive en src/ porque `scripts/diagnostico/` no se instala en los comercios.
//
// Las relaciones de las categorías "conFk" se verificaron una por una contra
// las migrations reales en src/db/tasks (no contra la prosa del handoff),
// para no arrastrar nombres de tabla/columna inventados a un chequeo que
// depende de acertarlos.
//
// No es exhaustiva por construcción: diagnosticar.js también detecta, vía
// information_schema.KEY_COLUMN_USAGE, las FKs que ya existen en la base
// analizada, y por separado lista cualquier columna id[A-Z]* que no
// aparezca en ninguna de las categorías de abajo ("relación no clasificada").
//
// Categorías:
//   - legacy: sin FK hoy, es el foco del diagnóstico (§5 handoff).
//   - conFk: la migration correspondiente ya declara la FK; el diagnóstico
//     verifica que además exista de verdad en cada base real (puede no
//     estarlo por deriva, o por haber quedado con el tipo incorrecto).
//   - auditoria: sin FK por diseño (architecture.md §12.3.1). Solo se
//     cuentan huérfanos, nunca se propone FK.
//   - polimorfica: sin FK posible (la columna apunta a distintas tablas
//     según otro campo). Solo se listan, no se corren checks de integridad.

const legacy = [
  { hija: 'ventas', columna: 'idCaja', padre: 'cajas', columnaPadre: 'id', nota: null },
  { hija: 'ventas', columna: 'idCliente', padre: 'clientes', columnaPadre: 'id', nota: 'consumidor final = cliente id 1 (existe como fila real; verificado en los 6 comercios, 3.5 §9.1)' },
  { hija: 'ventas_detalle', columna: 'idVenta', padre: 'ventas', columnaPadre: 'id', nota: 'PK compuesta (id, idVenta)' },
  { hija: 'ventas_detalle', columna: 'idProducto', padre: 'productos', columnaPadre: 'id', nota: 'VARIOS = id 1' },
  { hija: 'ventas_factura', columna: 'idVenta', padre: 'ventas', columnaPadre: 'id', nota: null },
  { hija: 'ventas_pago', columna: 'idVenta', padre: 'ventas', columnaPadre: 'id', nota: null },
  { hija: 'ventas_entrega', columna: 'idCliente', padre: 'clientes', columnaPadre: 'id', nota: null },
  { hija: 'ventas_entrega_detalle', columna: 'idEntrega', padre: 'ventas_entrega', columnaPadre: 'id', nota: null },
  { hija: 'ventas_entrega_detalle', columna: 'idVenta', padre: 'ventas', columnaPadre: 'id', nota: null },
  { hija: 'ventas_pagos_detalle', columna: 'idTPago', padre: 'tipos_pago', columnaPadre: 'id', nota: null },
  { hija: 'cajas', columna: 'idResponsable', padre: 'usuarios', columnaPadre: 'id', nota: null },
  { hija: 'cajas_movimientos', columna: 'idCaja', padre: 'cajas', columnaPadre: 'id', nota: null },
  { hija: 'productos', columna: 'idCategoria', padre: 'categorias', columnaPadre: 'id', nota: 'sin categoría = NULL desde 3.5 (antes: 0)' },
  { hija: 'usuarios', columna: 'idCargo', padre: 'cargos', columnaPadre: 'id', nota: null },
  { hija: 'registros_detalle', columna: 'idRegistro', padre: 'registros', columnaPadre: 'id', nota: null },
  { hija: 'proveedor_cuenta_movimientos', columna: 'idTipoPago', padre: 'tipos_pago', columnaPadre: 'id', nota: null },
  { hija: 'proveedor_cuenta_movimientos', columna: 'idCaja', padre: 'cajas', columnaPadre: 'id', nota: null },
];

// Corregido en 3.1-A: ventas_pagos_detalle.idEntrega NO tiene FK declarada (20260324115247 solo agrega la
// columna) y faltaba proveedor_cuenta_movimientos.idProveedor (20260808100000). Esta lista tiene que
// coincidir con FKS_DECLARADAS de la migration de reconciliación 3.1-A.
// Verificadas contra src/db/tasks/*.js (grep de table.foreign/.references), no contra la
// prosa del handoff. Cada comentario inline dice de qué migration sale.
const conFk = [
  // 20260319122913_ventas_pagos_detalle.js — el caso sospechoso del handoff: idVenta se creó
  // INT con signo, ventas.id es INT UNSIGNED.
  { hija: 'ventas_pagos_detalle', columna: 'idVenta', padre: 'ventas', columnaPadre: 'id', nota: null },
  // 20260723120000_cobro_fiado_caja.js
  { hija: 'ventas_entrega', columna: 'idCaja', padre: 'cajas', columnaPadre: 'id', nota: null },
  // 20261214100000_ventas_entrega_idtptago.js
  { hija: 'ventas_entrega', columna: 'idTPago', padre: 'tipos_pago', columnaPadre: 'id', nota: null },
  { hija: 'ventas_pagos_detalle', columna: 'idCaja', padre: 'cajas', columnaPadre: 'id', nota: null },
  { hija: 'cajas_movimientos', columna: 'idEntrega', padre: 'ventas_entrega', columnaPadre: 'id', nota: 'ON DELETE SET NULL desde 20260724090000' },
  { hija: 'cajas_movimientos', columna: 'idVentaPagoDetalle', padre: 'ventas_pagos_detalle', columnaPadre: 'id', nota: 'ON DELETE SET NULL desde 20260724090000; tipo corregido a UNSIGNED en esa misma migration' },
  // 20260808100000_proveedor_cuenta_movimientos.js
  { hija: 'proveedor_cuenta_movimientos', columna: 'idProveedor', padre: 'proveedores', columnaPadre: 'id', nota: null },
  // 20260808130000_cajas_movimientos_id_proveedor_movimiento.js
  { hija: 'cajas_movimientos', columna: 'idProveedorMovimiento', padre: 'proveedor_cuenta_movimientos', columnaPadre: 'id', nota: null },
  // 20260903120000_cajas_movimientos_id_movimiento_compensado.js
  { hija: 'cajas_movimientos', columna: 'idMovimientoCompensado', padre: 'cajas_movimientos', columnaPadre: 'id', nota: 'auto-referencia, ON DELETE SET NULL' },
  // 20260817120000_productos_id_proveedor.js
  { hija: 'productos', columna: 'idProveedor', padre: 'proveedores', columnaPadre: 'id', nota: 'ON DELETE SET NULL' },
  // 20260622092000_cuenta_corriente_movimientos.js
  { hija: 'cuenta_corriente_movimientos', columna: 'idCliente', padre: 'clientes', columnaPadre: 'id', nota: null },
  // 20260605120000_presupuestos.js
  { hija: 'presupuestos', columna: 'idCliente', padre: 'clientes', columnaPadre: 'id', nota: null },
  { hija: 'presupuestos', columna: 'idVentaGenerada', padre: 'ventas', columnaPadre: 'id', nota: null },
  { hija: 'presupuestos_detalle', columna: 'idPresupuesto', padre: 'presupuestos', columnaPadre: 'id', nota: null },
  // 20261123120000_pedidos.js (cajas.id es INT con signo: idCaja va sin unsigned)
  { hija: 'pedidos', columna: 'idCliente', padre: 'clientes', columnaPadre: 'id', nota: null },
  { hija: 'pedidos', columna: 'idCaja', padre: 'cajas', columnaPadre: 'id', nota: null },
  { hija: 'pedidos', columna: 'idVentaGenerada', padre: 'ventas', columnaPadre: 'id', nota: null },
  { hija: 'pedidos_detalle', columna: 'idPedido', padre: 'pedidos', columnaPadre: 'id', nota: null },
  { hija: 'pedidos_detalle', columna: 'idProducto', padre: 'productos', columnaPadre: 'id', nota: null },
  { hija: 'pedidos_estados_historial', columna: 'idPedido', padre: 'pedidos', columnaPadre: 'id', nota: null },
  // 20261123120100_pedidos_senia.js
  { hija: 'pedidos_pagos', columna: 'idPedido', padre: 'pedidos', columnaPadre: 'id', nota: null },
  { hija: 'pedidos_pagos', columna: 'idTipoPago', padre: 'tipos_pago', columnaPadre: 'id', nota: null },
  { hija: 'pedidos_pagos', columna: 'idCaja', padre: 'cajas', columnaPadre: 'id', nota: null },
  { hija: 'cajas_movimientos', columna: 'idPedidoPago', padre: 'pedidos_pagos', columnaPadre: 'id', nota: 'ON DELETE SET NULL' },
  // 20260626120000_notas_credito.js
  { hija: 'notas_credito', columna: 'idVenta', padre: 'ventas', columnaPadre: 'id', nota: null },
  // 20261223100000_ventas_vendedor_puesto.js
  { hija: 'ventas', columna: 'idVendedor', padre: 'usuarios', columnaPadre: 'id', nota: null },
  { hija: 'notas_credito_detalle', columna: 'idNotaCredito', padre: 'notas_credito', columnaPadre: 'id', nota: null },
  // 20260611120000_multiprecio.js — ojo: la tabla se llama productos_precios, no
  // "listas_precio_productos".
  { hija: 'productos_precios', columna: 'idProducto', padre: 'productos', columnaPadre: 'id', nota: null },
  { hija: 'productos_precios', columna: 'idLista', padre: 'listas_precio', columnaPadre: 'id', nota: null },
  // 20260615120000_precio_historial.js
  { hija: 'producto_precio_historial', columna: 'idProducto', padre: 'productos', columnaPadre: 'id', nota: null },
  { hija: 'producto_precio_historial', columna: 'idLista', padre: 'listas_precio', columnaPadre: 'id', nota: null },
  // 20260711140000_multiprecio_venta_clientes_ventas.js
  { hija: 'clientes', columna: 'idLista', padre: 'listas_precio', columnaPadre: 'id', nota: null },
  { hija: 'ventas', columna: 'idLista', padre: 'listas_precio', columnaPadre: 'id', nota: null },
  // 20260908120000_productos_proveedores.js
  { hija: 'productos_proveedores', columna: 'idProducto', padre: 'productos', columnaPadre: 'id', nota: null },
  { hija: 'productos_proveedores', columna: 'idProveedor', padre: 'proveedores', columnaPadre: 'id', nota: null },
  // 20260915120000_importaciones_costos.js — ojo: la tabla se llama importaciones_costos
  // (con su _detalle), no "importaciones_precios".
  { hija: 'importaciones_costos', columna: 'idProveedor', padre: 'proveedores', columnaPadre: 'id', nota: null },
  { hija: 'importaciones_costos_detalle', columna: 'idImportacion', padre: 'importaciones_costos', columnaPadre: 'id', nota: null },
  { hija: 'importaciones_costos_detalle', columna: 'idProducto', padre: 'productos', columnaPadre: 'id', nota: null },
  // Fase 3.5-C: estas dos las declaran sus migrations pero el catálogo no las tenía. En el comercio B
  // (MyISAM por defecto) esas tablas nacieron MyISAM y MySQL ignoró la FK: diag_b_351 las mostró como deriva (C2).
  { hija: 'cajas_cierres', columna: 'idCaja', padre: 'cajas', columnaPadre: 'id', nota: 'FK declarada en su migration (cierres de caja, Fase 3.4-A)' },
  { hija: 'productos_movimientos', columna: 'idProducto', padre: 'productos', columnaPadre: 'id', nota: 'FK declarada en su migration (movimientos de stock, Fase 3.3)' },
];

// Vacía desde la 3.5-E: la única tabla de esta lista (usuarios_movimientos) se eliminó, la auditoría vive en `eventos`.
const auditoria = [];

const polimorficas = [
  { hija: 'cuenta_corriente_movimientos', columna: 'idReferencia', nota: 'apunta a distintas tablas según otro campo — solo listar, sin FK posible' },
  { hija: 'proveedor_cuenta_movimientos', columna: 'idReferencia', nota: 'apunta a distintas tablas según otro campo — solo listar, sin FK posible' },
];

// Todas las relaciones "normales" (legacy + conFk + auditoria) sobre las que
// corren los checks de compatibilidad de tipos (C4) e integridad (C5).
// Las polimórficas quedan afuera de esa lista a propósito: no tienen un
// padre único contra el cual chequear tipo o huérfanos.
const todasLasRelaciones = [...legacy, ...conFk, ...auditoria];

// Relaciones que llevan FK real (3.5-C): legacy + conFk. NO las de auditoría (sin FK por diseño,
// architecture.md §12.3.1) ni las polimórficas. Ordenadas con las tablas maestras como padre primero
// (la FK no depende del orden, pero el log y la limpieza de huérfanos se leen mejor así).
const MAESTRAS = ['cajas', 'clientes', 'productos', 'usuarios', 'categorias', 'cargos', 'tipos_pago', 'proveedores', 'listas_precio', 'registros'];
const paraFk = [...legacy, ...conFk]
  .map((r, i) => ({ r, i }))
  .sort((a, b) => (MAESTRAS.includes(a.r.padre) ? 0 : 1) - (MAESTRAS.includes(b.r.padre) ? 0 : 1) || a.i - b.i)
  .map(x => x.r);

module.exports = {
  legacy,
  conFk,
  auditoria,
  polimorficas,
  todasLasRelaciones,
  paraFk,
};
