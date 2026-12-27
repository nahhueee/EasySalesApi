# Changelog

## 2.8.16 — 2026-09-04

**Mejoras**
- Pruebas de mensajes

## 2.8.17 — 2026-09-15

_(sin entradas registradas para esta versión)_

## 2.8.18 — 2026-09-16

_(sin entradas registradas para esta versión)_

## 2.8.19 — 2026-09-16

_(sin entradas registradas para esta versión)_

## 2.8.20 — 2026-09-23

_(sin entradas registradas para esta versión)_

## 2.8.21 — 2026-09-25

_(sin entradas registradas para esta versión)_

## 2.8.22 — 2026-09-30

_(sin entradas registradas para esta versión)_

## 2.8.23 — 2026-10-07

**Mejoras**
- Eliminar cliente ahora se bloquea (CON_SALDO) si tiene saldo distinto de 0 en cuenta corriente, deuda o saldo a favor; antes se daba de baja igual y quedaba oculto con el saldo sin seguimiento.
- Nuevo POST /cuentas/ajuste: ajuste manual del saldo de cuenta corriente de un cliente (solo ADMINISTRADOR, validado en backend). Modo 'monto' (debe/haber) o modo 'cero' que calcula en la transacción el movimiento que deja el saldo en 0. Solo escribe el ledger (tipo 'ajuste', descripcion 'Ajuste manual - <obs>'); no modifica ventas_pago.

**Correcciones**
- Eliminar() de clientes/productos solo miraba algunas tablas de referencia (cuenta_corriente_movimientos en clientes; producto_precio_historial + ventas_detalle en productos). Ahora revisa TODAS las tablas que referencian (clientes: ventas, ventas_entrega, cuenta_corriente_movimientos, presupuestos — productos: ventas_detalle, producto_precio_historial, presupuestos_detalle, notas_credito_detalle, importaciones_costos_detalle) antes de decidir borrado físico vs baja lógica. Se protegen Consumidor Final (id 1) y el producto Varios (codigo '*'). El borrado físico de producto ahora corre en una sola transacción (antes, si el DELETE de productos fallaba por una FK no prevista, el DELETE de productos_precios ya aplicado no se revertía).
- La entrega de dinero a cuenta corriente ahora rechaza montos menores o iguales a 0 (antes el backend no validaba el monto).

## 2.8.24 — 2026-10-13

_(sin entradas registradas para esta versión)_

## 2.8.25 — 2026-10-20

_(sin entradas registradas para esta versión)_

## 2.8.26 — 2026-10-26

**Mejoras**
- registro local de puestos (tabla puestos, POST /registrar, middleware puestoVisto) y terminalesLanActivas del heartbeat con el conteo real de puestos activos (24 h)
- tabla eventos: auditoría estructurada (quién, desde qué puesto, antes/después) de ventas, facturación, notas de crédito, cajas, movimientos de caja, cobros de cuenta corriente y cuentas de proveedores, dentro de la misma transacción de cada operación
- usuarios con baja lógica (fechaBaja): eliminar un usuario con historial lo da de baja y conserva toda su auditoría; sin historial se borra
- no se puede eliminar al último administrador activo (409 ULTIMO_ADMINISTRADOR, con lock sobre los admins para eliminaciones en paralelo)
- visor de eventos: rutas /easysales/eventos (listado paginado con filtros, historia de una venta o caja incluyendo sus notas de crédito y movimientos, y opciones de filtro)
- se deja de escribir el log legacy usuarios_movimientos (40 puntos de llamada) y se retiran SesionServ.RegistrarMovimiento, UsuariosRepo.ObtenerMovimientos y POST /usuarios/obtener-movimientos; la tabla queda sin uso hasta su migración de baja
- se deja de escribir el log legacy usuarios_movimientos (40 puntos de llamada) y se retiran SesionServ.RegistrarMovimiento, UsuariosRepo.ObtenerMovimientos y POST /usuarios/obtener-movimientos; la tabla queda sin uso hasta su migración de baja

**Correcciones**
- al anular una venta, la caja y el stock se ajustan con los datos guardados de la venta (no los del front); se impide anular dos veces la misma venta (VENTA_YA_ANULADA)
- la hora del registro de movimientos de usuarios sale de MySQL y no de la PC; un identificador de puesto inválido ya no rompe la operación; cobro de fiado libera la conexión si falla la lectura de ventas impagas
- Usuarios.Eliminar ya no borra usuarios_movimientos ni deja huérfanos en cajas/presupuestos/eventos

## 2.9.0 — 2026-11-02

**Mejoras**
- fase 3.3: historial de stock (productos_movimientos) con StockRepo.Mover como único punto de cambio de cantidad; GET /productos/:id/movimientos-stock; NC con reingreso opcional de mercadería

**Correcciones**
- fix lost update del stock: el modal de producto y "agregar cantidad" ya no pisan la cantidad con un valor viejo (Modificar no escribe cantidad si no se tocó; aniadir recibe delta)

## 2.9.1 — 2026-11-05

**Mejoras**
- caja: el cierre guarda un resumen completo (efectivo esperado del cajón, fondo de proveedores separado, otros medios, NC y anulaciones) y admite arqueo opcional con diferencia
- caja cerrada inmutable: ventas, anulaciones, movimientos, cobros y pagos a proveedor se rechazan sobre una caja cerrada; reabrir pide ADMINISTRADOR/ENCARGADO y motivo
- el cobro de un fiado ya no se cuenta en la caja de la venta original ni en las estadísticas del día (pagos de venta vs cobros marcados con origen)
- hora de la venta y de los movimientos de cuenta corriente tomada del servidor MySQL, no del reloj de la PC
- La configuración de Preferencias (permisos y módulos) ahora es la misma en todas las computadoras del comercio. El tema y el modo oscuro siguen siendo por computadora.
- impresión del resumen de caja (ticket 58/80mm y A4), reimpresión por cierre y GET /cajas/:id/cierres (3.4-C)

**Correcciones**
- posible deadlock entre una venta a cuenta corriente y un cobro simultáneo del mismo cliente (orden de locks caja → cliente → productos)
- dos cobros simultáneos al mismo cliente podían imputarse dos veces a la misma venta
- se eliminan las rutas sin uso de pago manual y reversión de pago de una venta (borraban el efectivo original de ventas mixtas)
- al cobrar una venta que ya tenía entrega parcial, el detalle guardaba el total de la venta y no lo realmente aplicado; revertir ese cobro dejaba la venta sin su entrega previa

## 2.9.2 — 2026-11-06

**Correcciones**
- fix editar producto / añadir stock fallaba en bases latin1: la descripcion del evento de stock llevaba el caracter flecha (no entra en latin1), ahora texto ASCII

## 2.9.3 — 2026-11-25

_(sin entradas registradas para esta versión)_

## 2.9.4 — 2026-11-27

**Mejoras**
- impresion termica directa ESC/POS para tickets 80mm (modoImpresion, umbral, avance, ancho en parametros_impresion; mupdf 1.28.6; el release requiere npm install)

## 2.9.5 — 2026-12-11

**Mejoras**
- mejoras internas de integridad de datos: todas las tablas InnoDB, FKs sobre las relaciones legacy, productos sin categoria valida pasan a "Sin categoria" (NULL)
- baja de proveedor: se bloquea si tiene saldo o productos activos y queda auditada (PROVEEDOR_BAJA)
- auditoría de altas, modificaciones y bajas de productos, clientes, proveedores y usuarios; cambio masivo de precios en una sola transacción con un evento; cambios de configuración auditados
- limpieza: se eliminó PUT /movimientos/eliminar y la tabla usuarios_movimientos

## 2.9.6 — 2026-12-14

_(sin entradas registradas para esta versión)_

## 2.9.7 — 2026-12-22

**Mejoras**
- impresora A4 para facturas y NC: columnas impresoraA4/destinoFactura, ruteo Ticket/A4/Preguntar en imprimir-pdf, imprimir-pdf-nota-credito e imprimir-resumen-caja (A4 va a la impresora A4; sin ella 400)

## 2.9.8 — 2026-12-27

**Mejoras**
- heartbeat manda a adminserver la lista de puestos (nombre, so, version de front, ultimo visto) para soporte
- ventas por vendedor y por puesto: preferencia para registrar el vendedor en cada venta (F11), corrección posterior y pestaña Vendedores en el resumen de caja
- estadísticas: ventas por vendedor y por puesto de un período
- resumen de caja: filtrar las ventas por tipo de pago

