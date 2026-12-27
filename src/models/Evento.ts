// Fase 3.2-B (ver documentos/handoff_fase3_2b_eventos.md): modelo de la tabla `eventos`.

export type AccionEvento =
    | 'VENTA_CREAR' | 'VENTA_ANULAR' | 'VENTA_FACTURAR' | 'VENTA_REASIGNAR_CLIENTE' | 'VENTA_CAMBIAR_VENDEDOR'
    | 'NC_EMITIR'
    | 'CAJA_ABRIR' | 'CAJA_MODIFICAR' | 'CAJA_CERRAR' | 'CAJA_REABRIR' | 'CAJA_ELIMINAR'
    | 'CAJA_MOVIMIENTO_CREAR' | 'CAJA_MOVIMIENTO_ANULAR' | 'CAJA_MOVIMIENTO_ELIMINAR'
    | 'CC_COBRO' | 'CC_COBRO_REVERTIR'
    | 'CC_VENTA_PAGADA' | 'CC_VENTA_PAGO_REVERTIR'
    | 'CC_AJUSTE'
    | 'PROVEEDOR_PAGO' | 'PROVEEDOR_PAGO_ANULAR'
    | 'PROVEEDOR_FACTURA' | 'PROVEEDOR_FACTURA_ANULAR'
    | 'PROVEEDOR_AJUSTE'
    | 'PROVEEDOR_BAJA' // handoff_proveedores_baja_bloqueo_auditoria.md
    | 'USUARIO_BAJA' | 'USUARIO_ELIMINAR'
    | 'STOCK_AJUSTE' | 'STOCK_INGRESO'
    | 'PARAMETROS_COMERCIO_ACTUALIZAR' | 'PARAMETROS_COMERCIO_IMPORTAR'
    | 'PEDIDO_CREAR' | 'PEDIDO_EDITAR' | 'PEDIDO_ESTADO' | 'PEDIDO_CANCELAR' | 'PEDIDO_ENTREGAR'|'PEDIDO_PAGO'|'PEDIDO_PAGO_ANULAR'
    | 'PRODUCTOS_EXPORTAR' // handoff_filtros_export_productos_v2.md §4.3
    | 'PRODUCTO_CREAR' | 'PRODUCTO_BAJA' | 'PRODUCTO_ELIMINAR' | 'PRODUCTOS_IMPORTAR' | 'PRECIOS_ACTUALIZAR_MASIVO' // handoff_fase3_5_de_eventos_limpieza.md §3.1-3.2
    | 'CLIENTE_CREAR' | 'CLIENTE_MODIFICAR' | 'CLIENTE_BAJA' | 'CLIENTE_ELIMINAR'
    | 'PROVEEDOR_CREAR' | 'PROVEEDOR_MODIFICAR'
    | 'USUARIO_CREAR' | 'USUARIO_MODIFICAR'
    | 'PARAMETRO_ACTUALIZAR' | 'FACTURACION_CONFIG_ACTUALIZAR'
    | 'DATOS_PADRE_RECREADO'; // Fase 3.5-B: padre huérfano recreado dado de baja (lo escribe la migration, no la app)

export type EntidadEvento =
    | 'ventas' | 'notas_credito' | 'cajas' | 'cajas_movimientos'
    | 'cuenta_corriente' | 'proveedores' | 'usuarios' | 'productos' | 'parametros' | 'pedidos'
    | 'clientes'; // Fase 3.5-B

/** Quién y desde dónde. null = "no se sabe" (nunca se completa con session.json). */
export interface Auditoria {
    usuarioId: number | null;
    puestoId: string | null;
}

export interface Evento {
    accion: AccionEvento;
    entidad: EntidadEvento;
    entidadId?: number | null;
    datosAntes?: object | null;
    datosDespues?: object | null;
    descripcion?: string | null;
    auditoria: Auditoria;
}
