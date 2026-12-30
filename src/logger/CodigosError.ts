// ─── Tipos de severidad ─────────────────────────────────────────────────────
export type Severidad = 'CRITICA' | 'ALTA' | 'MEDIA' | 'BAJA' | 'IGNORAR_REMOTO';

// ─── Catálogo de códigos de error ────────────────────────────────────────────
export enum CodigoError {

  // ── HTTP / dominio ────────────────────────────────────────────────────────

  /**
   * Datos de entrada inválidos (campo faltante, formato incorrecto, etc.).
   * Severidad: BAJA — error de usuario, no requiere atención del operador.
   */
  VALIDACION = 'VALIDACION',

  /**
   * Terminal solicitada no registrada en AdminServer.
   * Severidad: BAJA — puede indicar reinstalación o test.
   */
  TERMINAL_NO_ENCONTRADA = 'TERMINAL_NO_ENCONTRADA',

  // ── Sucursales (elegir / crear terminal) ──────────────────────────────────
  // Reglas de negocio esperadas, las ve el usuario en pantalla. Severidad: BAJA.

  /** La terminal elegida no es de ese DNI. */
  TERMINAL_AJENA = 'TERMINAL_AJENA',
  /** La sucursal elegida tiene actividad en otra PC y falta confirmar el reemplazo. */
  TERMINAL_EN_USO = 'TERMINAL_EN_USO',
  /** Esta PC ya tiene una sucursal asignada: para cambiarla hay que reinstalar. */
  TERMINAL_YA_ASIGNADA = 'TERMINAL_YA_ASIGNADA',
  /** Ya existe una sucursal con ese nombre. */
  NOMBRE_DUPLICADO = 'NOMBRE_DUPLICADO',
  /** Nombre de sucursal vacío o demasiado largo. */
  NOMBRE_INVALIDO = 'NOMBRE_INVALIDO',

  /**
   * La terminal está bloqueada (habilitado = false) en AdminServer.
   * Severidad: BAJA — estado intencional, el operador lo controla.
   */
  AUTH_NO_HABILITADO = 'AUTH_NO_HABILITADO',

  /**
   * Login de usuario (admin) fallido: usuario inexistente o password incorrecta.
   * Severidad: BAJA — error de usuario esperado, no requiere atención del operador.
   */
  LOGIN_INVALIDO = 'LOGIN_INVALIDO',

  /**
   * Se intentó eliminar (dar de baja) al único ADMINISTRADOR activo del comercio.
   * Severidad: BAJA — regla de negocio esperada, el usuario la ve en pantalla.
   */
  ULTIMO_ADMINISTRADOR = 'ULTIMO_ADMINISTRADOR',

  /**
   * Los certificados AFIP no están configurados o están vencidos.
   * Causa típica: instalación nueva sin WSAA, vencimiento anual.
   * Severidad: ALTA — sin certificados no se puede facturar.
   * Acción: revisar carpeta de certificados en la terminal.
   */
  CERTIFICADOS = 'CERTIFICADOS',

  /**
   * AFIP tardó más de lo esperado en responder.
   * Causa típica: red lenta, AFIP con alta carga, corte intermitente.
   * Severidad: ALTA — impide facturación electrónica.
   * Acción: verificar conectividad y estado de servicios AFIP.
   */
  AFIP_TIMEOUT = 'AFIP_TIMEOUT',

  /**
   * AFIP no está disponible (sin respuesta, error de red).
   * Severidad: ALTA — impide facturación electrónica.
   * Acción: verificar estado del servicio AFIP y conectividad.
   */
  AFIP_NO_DISPONIBLE = 'AFIP_NO_DISPONIBLE',

  /**
   * AFIP respondió con un error técnico inesperado.
   * Severidad: ALTA — requiere revisión del mensaje de error.
   */
  AFIP_ERROR = 'AFIP_ERROR',

  /**
   * AFIP rechazó el comprobante (datos inválidos, inconsistencia).
   * Causa típica: datos de CAE incorrectos, punto de venta inactivo.
   * Severidad: MEDIA — ocurre en operación normal pero vale observar recurrencia.
   * Acción: revisar el mensaje de rechazo y corregir configuración.
   */
  AFIP_RECHAZO = 'AFIP_RECHAZO',

  /**
   * Error al generar el código QR del comprobante.
   * Severidad: BAJA — no bloquea la venta, solo afecta el QR impreso.
   */
  QR_ERROR = 'QR_ERROR',

  /**
   * Error en la comunicación con AdminServer.
   * Causa típica: AdminServer caído, timeout, respuesta inesperada.
   * Severidad: MEDIA — operativamente relevante, no bloquea el negocio.
   */
  ADMIN_SERVER_ERROR = 'ADMIN_SERVER_ERROR',

  /**
   * Falló la creación del registro de app-cliente en AdminServer.
   * Causa típica: DNI duplicado, error de BD en AdminServer.
   * Severidad: MEDIA — impide el alta de una nueva terminal.
   */
  APPCLIENTE_CREACION_ERROR = 'APPCLIENTE_CREACION_ERROR',

  /**
   * Recurso no encontrado.
   * Severidad: BAJA — error de cliente HTTP.
   */
  NOT_FOUND = 'NOT_FOUND',

  /**
   * Intento de eliminar una venta facturada (con CAE). El único camino
   * para una venta con CAE es emitir una Nota de Crédito.
   * Severidad: BAJA — regla de negocio esperada, no es un bug.
   * Ver documentos/handoff_fase2_correcciones.md, Lote 5.
   */
  VENTA_FACTURADA_REQUIERE_NC = 'VENTA_FACTURADA_REQUIERE_NC',

  /**
   * Intento de anular una venta que ya tiene fechaBaja (doble click, o dos
   * puestos anulando la misma venta). No se repite caja/stock/ledger.
   * Severidad: BAJA — error de uso, no del sistema.
   * Ver documentos/handoff_fase3_2_0_anulacion_venta.md.
   */
  VENTA_YA_ANULADA = 'VENTA_YA_ANULADA',

  /**
   * Operación sobre una caja ya cerrada (venta, anulación, movimiento, cobro, pago a proveedor,
   * modificación). Una caja cerrada es inmutable: hay que reabrirla. Fase 3.4-A.
   * Severidad: BAJA — regla de negocio esperada, el usuario la ve en pantalla.
   */
  CAJA_CERRADA = 'CAJA_CERRADA',

  /**
   * La operación chocó con otra simultánea (deadlock de InnoDB, error 1213). Reintentar a mano.
   * Severidad: BAJA — ver utils/concurrencia.ts y architecture.md §11.2.
   */
  OPERACION_CONCURRENTE = 'OPERACION_CONCURRENTE',

  /**
   * Se intentó borrar un registro del que otros datos dependen (error 1451 de MySQL, FK RESTRICT). Fase 3.5-C.
   * Severidad: BAJA — regla de integridad esperada; el usuario la ve en pantalla.
   */
  REGISTRO_EN_USO = 'REGISTRO_EN_USO',

  /**
   * No se puede dar de baja un proveedor con saldo distinto de 0 en su cuenta (deuda o a favor).
   * Severidad: BAJA — regla de negocio esperada; el usuario la ve en pantalla.
   */
  PROVEEDOR_CON_SALDO = 'PROVEEDOR_CON_SALDO',

  /**
   * No se puede dar de baja un proveedor que todavía tiene productos activos asociados.
   * Severidad: BAJA — regla de negocio esperada; el usuario la ve en pantalla.
   */
  PROVEEDOR_CON_PRODUCTOS = 'PROVEEDOR_CON_PRODUCTOS',

  /**
   * Se llamó a una ruta que está en desuso pero todavía no se borra (handoff 3.5-DE §4 #2). Sirve para saber
   * cuándo dejó de usarse: AdminServer la agrupa por huella y cuenta las ocurrencias.
   * Severidad: MEDIA — única forma de que llegue a AdminServer (el transporte solo manda MEDIA o más).
   */
  RUTA_DEPRECADA = 'RUTA_DEPRECADA',

  /**
   * Se intentó guardar algo que apunta a un registro que no existe (error 1452 de MySQL, FK). Fase 3.5-C.
   * Antes de las FKs esto pasaba en silencio y dejaba un huérfano.
   * Severidad: BAJA — normalmente es un dato desactualizado en pantalla (otro puesto lo borró).
   */
  REFERENCIA_INEXISTENTE = 'REFERENCIA_INEXISTENTE',

  /**
   * Al cerrar una caja, cajas.ventas (acumulador) no coincide con la suma recalculada de sus ventas.
   * No bloquea el cierre. Fase 3.4-A. Se loguea con logger.error (el transporte a AdminServer solo
   * escucha nivel error) para que Nahu vea en el panel de flota qué comercios tienen desvíos.
   * Severidad: MEDIA — hay que mirarlo, pero el comercio sigue operando.
   */
  CAJA_DESVIO_VENTAS = 'CAJA_DESVIO_VENTAS',

  /**
   * Error interno no categorizado.
   * Causa típica: excepción inesperada, bug en código.
   * Severidad: ALTA — requiere investigación.
   */
  INTERNAL_ERROR = 'INTERNAL_ERROR',

  /**
   * Error capturado por el ErrorHandler global de Angular (excepción de JS/
   * framework en el front, no una respuesta HTTP — esas ya quedan logueadas
   * server-side por errorMiddleware). Reportado vía POST /logs/front.
   * Severidad: MEDIA — visible en AdminServer, pero sin la urgencia de un
   * error de backend real. Ver global-error-handler.service.ts (EasySalesApp).
   */
  FRONT_ERROR = 'FRONT_ERROR',

  // ── Operacionales / background ────────────────────────────────────────────

  /**
   * El heartbeat no pudo contactar a AdminServer.
   * Causa típica: sin conectividad, AdminServer caído.
   * Severidad: IGNORAR_REMOTO — si no hay red, el batch tampoco puede enviarse.
   * Detección: AdminServer muestra ultimo_heartbeat por terminal en el panel.
   */
  HEARTBEAT_FALLIDO = 'HEARTBEAT_FALLIDO',

  /**
   * Falló la generación del archivo de backup (compresión, lectura de BD).
   * Severidad: CRITICA — el cliente no tiene respaldo ante pérdida de datos.
   * Acción: revisar espacio en disco y permisos. Corregir antes del próximo ciclo.
   */
  BACKUP_GENERACION_ERROR = 'BACKUP_GENERACION_ERROR',

  /**
   * Backup generado correctamente pero no pudo subirse a AdminServer.
   * Severidad: ALTA — el archivo local existe, pero no hay copia remota.
   * Acción: verificar conectividad y disponibilidad del endpoint de backups.
   */
  BACKUP_UPLOAD_ERROR = 'BACKUP_UPLOAD_ERROR',

  /**
   * El ErrorBatchService no pudo enviar el lote de errores a AdminServer.
   * Severidad: IGNORAR_REMOTO — misma paradoja que HEARTBEAT_FALLIDO.
   */
  ERROR_BATCH_ENVIO_FALLIDO = 'ERROR_BATCH_ENVIO_FALLIDO',

  /**
   * Se alcanzó el cap de 500 entradas para un código en errores-pendientes.json.
   * Entradas excedentes descartadas para evitar consumo descontrolado de disco.
   * Severidad: IGNORAR_REMOTO — solo relevante en log local para diagnóstico.
   */
  ERROR_BATCH_OVERFLOW = 'ERROR_BATCH_OVERFLOW',

  /**
   * La conexión a la base de datos MySQL falló.
   * Severidad: CRITICA — sin BD el sistema no puede operar.
   * Acción: verificar estado del proceso MySQL y credenciales.
   */
  DB_CONNECTION_ERROR = 'DB_CONNECTION_ERROR',

  /**
   * Un cron job (backup, heartbeat, error batch) no pudo inicializarse.
   * Severidad: ALTA — el servicio en background no está corriendo.
   * Acción: revisar logs de arranque y reiniciar si es necesario.
   */
  CRON_INIT_ERROR = 'CRON_INIT_ERROR',

  /**
   * Falló la aplicación de una actualización automática.
   * Causa típica: error de copia de archivos, falta de espacio, permisos.
   * Severidad: CRITICA — la terminal puede quedar en estado inconsistente.
   * Acción: revisar logs del updater. Considerar rollback manual.
   */
  UPDATER_APPLY_ERROR = 'UPDATER_APPLY_ERROR',

  /**
   * Falló la ejecución de un rollback ordenado por AdminServer.
   * Severidad: CRITICA — la terminal quedó con la versión problemática.
   * Acción: intervención manual. Revisar backup disponible.
   */
  ROLLBACK_FALLIDO = 'ROLLBACK_FALLIDO',

  /**
   * Falló la aplicación de una migración de base de datos.
   * Severidad: CRITICA — el esquema puede estar incompleto o corrupto.
   * Acción: no reintentar automáticamente. Intervención manual requerida.
   */
  MIGRATION_ERROR = 'MIGRATION_ERROR',
}

// ─── Mapa de severidades ─────────────────────────────────────────────────────
export const SEVERIDAD: Record<CodigoError, Severidad> = {
  // HTTP / dominio
  [CodigoError.VALIDACION]:                'BAJA',
  [CodigoError.TERMINAL_NO_ENCONTRADA]:    'BAJA',
  [CodigoError.TERMINAL_AJENA]:            'BAJA',
  [CodigoError.TERMINAL_EN_USO]:           'BAJA',
  [CodigoError.TERMINAL_YA_ASIGNADA]:      'BAJA',
  [CodigoError.NOMBRE_DUPLICADO]:          'BAJA',
  [CodigoError.NOMBRE_INVALIDO]:           'BAJA',
  [CodigoError.AUTH_NO_HABILITADO]:        'BAJA',
  [CodigoError.LOGIN_INVALIDO]:            'BAJA',
  [CodigoError.ULTIMO_ADMINISTRADOR]:      'BAJA',
  [CodigoError.CERTIFICADOS]:              'ALTA',
  [CodigoError.AFIP_TIMEOUT]:              'ALTA',
  [CodigoError.AFIP_NO_DISPONIBLE]:        'ALTA',
  [CodigoError.AFIP_ERROR]:                'ALTA',
  [CodigoError.AFIP_RECHAZO]:              'MEDIA',
  [CodigoError.QR_ERROR]:                  'BAJA',
  [CodigoError.ADMIN_SERVER_ERROR]:        'MEDIA',
  [CodigoError.APPCLIENTE_CREACION_ERROR]: 'MEDIA',
  [CodigoError.NOT_FOUND]:                 'BAJA',
  [CodigoError.VENTA_FACTURADA_REQUIERE_NC]: 'BAJA',
  [CodigoError.VENTA_YA_ANULADA]:          'BAJA',
  [CodigoError.CAJA_CERRADA]:              'BAJA',
  [CodigoError.OPERACION_CONCURRENTE]:     'BAJA',
  [CodigoError.REGISTRO_EN_USO]:           'BAJA',
  [CodigoError.PROVEEDOR_CON_SALDO]:       'BAJA',
  [CodigoError.PROVEEDOR_CON_PRODUCTOS]:   'BAJA',
  [CodigoError.RUTA_DEPRECADA]:            'MEDIA',
  [CodigoError.REFERENCIA_INEXISTENTE]:    'BAJA',
  [CodigoError.CAJA_DESVIO_VENTAS]:        'MEDIA',
  [CodigoError.INTERNAL_ERROR]:            'ALTA',
  [CodigoError.FRONT_ERROR]:               'MEDIA',
  // Operacionales
  [CodigoError.HEARTBEAT_FALLIDO]:         'IGNORAR_REMOTO',
  [CodigoError.BACKUP_GENERACION_ERROR]:   'CRITICA',
  [CodigoError.BACKUP_UPLOAD_ERROR]:       'ALTA',
  [CodigoError.ERROR_BATCH_ENVIO_FALLIDO]: 'IGNORAR_REMOTO',
  [CodigoError.ERROR_BATCH_OVERFLOW]:      'IGNORAR_REMOTO',
  [CodigoError.DB_CONNECTION_ERROR]:       'CRITICA',
  [CodigoError.CRON_INIT_ERROR]:           'ALTA',
  [CodigoError.UPDATER_APPLY_ERROR]:       'CRITICA',
  [CodigoError.ROLLBACK_FALLIDO]:          'CRITICA',
  [CodigoError.MIGRATION_ERROR]:           'CRITICA',
};

/** Niveles que se envían a AdminServer vía ErrorBatchService. */
export const UMBRAL_ENVIO: Severidad[] = ['CRITICA', 'ALTA', 'MEDIA'];

/**
 * Retorna true si el código tiene severidad suficiente para encolarse
 * en ErrorBatchService y llegar a AdminServer.
 * Default conservador: código desconocido → IGNORAR_REMOTO → false.
 */
export function debeEnviar(codigo: CodigoError | string): boolean {
  const sev = SEVERIDAD[codigo as CodigoError] ?? 'IGNORAR_REMOTO';
  return UMBRAL_ENVIO.includes(sev);
}
