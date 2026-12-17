// A qué impresora y con qué papel sale cada impresión. Ver documentos/handoff_impresora_a4_facturas.md §4.2.
// Funciones puras (solo leen `parametros`): único lugar con la regla de ruteo.
import { AppError } from '../../logger/AppError';
import { CodigoError } from '../../logger/CodigosError';

export type DestinoPedido = 'TICKET' | 'A4';
export interface DestinoImpresion { impresora: string; papel: string; }

const MODULO = 'destinoImpresion';
const MSG_SIN_A4 = 'No hay una impresora A4 configurada. Cargala en Preferencias > Impresión.';

const limpio = (v: any): string => String(v ?? '').trim();

/** §2.6: impresoraA4 cargada; si no, la principal solo si su papel es A4; si no, null. */
export function impresoraA4Efectiva(p: any): string | null {
  const a4 = limpio(p?.impresoraA4);
  if (a4) return a4;
  if (limpio(p?.papel).toUpperCase() === 'A4') return limpio(p?.impresora) || null;
  return null;
}

/** Destino de siempre: impresora y papel principales. */
export function destinoPrincipal(p: any): DestinoImpresion {
  return { impresora: p?.impresora, papel: p?.papel };
}

function destinoA4(p: any): DestinoImpresion {
  const impresora = impresoraA4Efectiva(p);
  if (!impresora) throw new AppError(CodigoError.VALIDACION, MSG_SIN_A4, 400, { modulo: MODULO });
  return { impresora, papel: 'A4' };
}

/**
 * Facturas y NC. `pedido` viene del body:
 *  - undefined/null  -> según p.destinoFactura ('A4' -> A4; 'TICKET' o 'PREGUNTAR' -> principal, §2.7)
 *  - 'TICKET' | 'A4' -> ese, pisa la config
 *  - otro valor      -> 400 VALIDACION
 */
export function resolverDestinoComprobante(p: any, pedido?: unknown): DestinoImpresion {
  let destino: DestinoPedido;
  if (pedido === undefined || pedido === null || pedido === '') {
    destino = limpio(p?.destinoFactura).toUpperCase() === 'A4' ? 'A4' : 'TICKET';
  } else if (pedido === 'TICKET' || pedido === 'A4') {
    destino = pedido;
  } else {
    throw new AppError(CodigoError.VALIDACION, 'Destino de impresión no válido. Usá TICKET o A4.', 400, { modulo: MODULO, destino: pedido });
  }
  return destino === 'A4' ? destinoA4(p) : destinoPrincipal(p);
}

/**
 * Resumen de caja (§2.5): papel 'A4' con papel principal distinto de A4 -> impresora A4 efectiva (o el mismo 400);
 * cualquier otro papel -> impresora principal con ese papel (comportamiento actual).
 */
export function resolverDestinoPorPapel(p: any, papel: string): DestinoImpresion {
  if (papel === 'A4' && limpio(p?.papel).toUpperCase() !== 'A4') return destinoA4(p);
  return { impresora: p?.impresora, papel };
}
