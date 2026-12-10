// Fase 3.5-C: con FKs reales, MySQL rechaza dos cosas que antes pasaban en silencio.
//   1451 ER_ROW_IS_REFERENCED_2   borrar un padre del que otros registros dependen        -> 409 REGISTRO_EN_USO
//   1452 ER_NO_REFERENCED_ROW_2   guardar un hijo que apunta a un padre que no existe     -> 409 REFERENCIA_INEXISTENTE
// Los repos ya verifican referencias antes de borrar (y dan de baja lógica); la FK es la red de seguridad.
// Punto central: errorMiddleware traduce estos errores, y las rutas que arman su propia respuesta
// (res.status(500).send(...)) usan responderErrorFk.
import { Response } from 'express';
import { AppError } from '../logger/AppError';
import { CodigoError } from '../logger/CodigosError';

export const MENSAJE_REGISTRO_EN_USO =
    'No se puede eliminar: el registro está en uso (tiene ventas, movimientos u otros datos asociados). Probá darlo de baja.';
export const MENSAJE_REFERENCIA_INEXISTENTE =
    'La operación hace referencia a un registro que no existe (puede haber sido eliminado desde otro puesto). Actualizá la pantalla e intentá de nuevo.';

function errnoDe(error: any): number | null {
    if (!error) return null;
    if (error.errno === 1451 || error.code === 'ER_ROW_IS_REFERENCED_2' || error.code === 'ER_ROW_IS_REFERENCED') return 1451;
    if (error.errno === 1452 || error.code === 'ER_NO_REFERENCED_ROW_2' || error.code === 'ER_NO_REFERENCED_ROW') return 1452;
    return null;
}

/** Busca el error de FK en el error o en su `cause` (las rutas envuelven el error original). */
function buscar(error: any): any | null {
    for (let e = error, i = 0; e && i < 4; e = e.cause, i++) {
        if (errnoDe(e)) return e;
    }
    return null;
}

export function esErrorFk(error: any): boolean {
    return buscar(error) !== null;
}

/** AppError 409 con mensaje claro. Conserva el error original como `cause`. */
export function traducirErrorFk(error: any): AppError {
    const original = buscar(error) ?? error;
    if (errnoDe(original) === 1452) {
        return new AppError(CodigoError.REFERENCIA_INEXISTENTE, MENSAJE_REFERENCIA_INEXISTENTE, 409, error?.context, original);
    }
    return new AppError(CodigoError.REGISTRO_EN_USO, MENSAJE_REGISTRO_EN_USO, 409, error?.context, original);
}

/**
 * Para las rutas que responden ellas mismas. Devuelve true si era un error de FK y ya respondió 409
 * (con el mismo cuerpo { code, message } que errorMiddleware).
 */
export function responderErrorFk(error: any, res: Response): boolean {
    if (!esErrorFk(error)) return false;
    const e = traducirErrorFk(error);
    res.status(409).json({ code: e.code, message: e.message });
    return true;
}
