import {VentasRepo} from '../data/ventasRepository';
import {FacturacionServ} from '../services/facturacionService';
import {NotaCreditoServ} from '../services/notaCreditoService';
import {Router, Request, Response} from 'express';
//import logger from '../log/loggerGeneral';
import {logger} from '../logger/logger'
import { TerminalServ } from '../services/terminalService';
import { AppError } from '../logger/AppError';
import { CodigoError } from '../logger/CodigosError';
import { datosAuditoria, auditoriaDesdeRequest } from '../utils/auditoria';
import { TienePermisoBackend } from '../utils/permisos';
const router : Router  = Router();

//#region OBTENER
router.post('/obtener', async (req:Request, res:Response, next) => {
    try{
        res.json(await VentasRepo.Obtener(req.body));

    } catch(error:any){
        next(new AppError(CodigoError.INTERNAL_ERROR, 'Error al obtener el listado de ventas.', 500, { modulo: 'ventasRoute.obtener' }, error));
    }
});

router.get('/selector-tpagos', async (req:Request, res:Response, next) => {
    try{
        res.json(await VentasRepo.TiposPagoSelector());

    } catch(error:any){
        next(new AppError(CodigoError.INTERNAL_ERROR, 'Error al obtener el selector de tipos de pago.', 500, { modulo: 'ventasRoute.selector-tpagos' }, error));
    }
});

router.get('/totales-tipo-pago/:id', async (req:Request, res:Response, next) => {
    try{
        res.json(await VentasRepo.TotalesXTipoPago(req.params.id));

    } catch(error:any){
        next(new AppError(CodigoError.INTERNAL_ERROR, 'Error al obtener los totales por tipo de pago.', 500, { modulo: 'ventasRoute.totales-tipo-pago' }, error));
    }
});

router.get('/totales-pagas-impagas/:id', async (req:Request, res:Response, next) => {
    try{
        res.json(await VentasRepo.TotalesPagasImpagas(req.params.id));

    } catch(error:any){
        next(new AppError(CodigoError.INTERNAL_ERROR, 'Error al obtener los totales de ventas pagas/impagas.', 500, { modulo: 'ventasRoute.totales-pagas-impagas' }, error));
    }
});
//#endregion

//#region ABM
router.post('/agregar', async (req:Request, res:Response, next) => {
    try{
        const { usuarioId, puestoId } = datosAuditoria(req);
        res.json(await VentasRepo.Agregar(req.body, usuarioId, puestoId));

    } catch(error:any){
        // Si el repo ya armo un AppError especifico (ej. VALIDACION de
        // InsertPagoVenta), lo dejamos pasar tal cual -- envolverlo en el
        // generico de abajo le esconde el mensaje al usuario (mismo criterio
        // que ventasRoute.eliminar).
        if (error instanceof AppError) return next(error);

        next(new AppError(
            CodigoError.INTERNAL_ERROR,
            'Error al intentar agregar la venta.',
            500,
            { modulo: 'ventasRoute.agregar' },
            error
        ));
    }
});

router.post('/guardar-factura', async (req:Request, res:Response, next) => {
    try{
        res.json(await VentasRepo.GuardarFactura(req.body, auditoriaDesdeRequest(req)));

    } catch(error:any){
        next(new AppError(CodigoError.INTERNAL_ERROR, 'Error al guardar los datos de facturación para la venta.', 500, { modulo: 'ventasRoute.guardar-factura' }, error));
    }
});

router.post('/reasignar-cliente', async (req:Request, res:Response, next) => {
    try{
        res.json(await VentasRepo.ReasignarCliente(req.body, auditoriaDesdeRequest(req)));

    } catch(error:any){
        // Los rechazos de regla (venta anulada, con NC, etc.) ya vienen como AppError con su mensaje.
        if (error instanceof AppError) return next(error);

        next(new AppError(CodigoError.INTERNAL_ERROR, 'Error al reasignar el cliente de la venta.', 500, { modulo: 'ventasRoute.reasignar-cliente' }, error));
    }
});

// Corregir el vendedor de una venta ya registrada: solo ADMINISTRADOR y ENCARGADO.
router.put('/:id/vendedor', async (req:Request, res:Response, next) => {
    try{
        const { usuarioId } = datosAuditoria(req);
        if (!(await TienePermisoBackend(usuarioId, ['ADMINISTRADOR', 'ENCARGADO']))) {
            throw new AppError(CodigoError.VALIDACION, 'No tenés permiso para cambiar el vendedor de una venta.', 403,
                { modulo: 'ventasRoute.vendedor', idVenta: Number(req.params.id) });
        }

        res.json(await VentasRepo.CambiarVendedor(Number(req.params.id), req.body?.idVendedor, auditoriaDesdeRequest(req)));

    } catch(error:any){
        if (error instanceof AppError) return next(error);
        next(new AppError(CodigoError.INTERNAL_ERROR, 'Error al cambiar el vendedor de la venta.', 500, { modulo: 'ventasRoute.vendedor' }, error));
    }
});

router.put('/eliminar', async (req:Request, res:Response, next) => {
    try{
        const { usuarioId, puestoId } = datosAuditoria(req);
        res.json(await VentasRepo.Eliminar(req.body.venta, req.body.observacion, usuarioId, puestoId));

    } catch(error:any){
        // Guard fiscal (Lote 5): si el repo ya armó un AppError específico
        // (ej. VENTA_FACTURADA_REQUIERE_NC), lo dejamos pasar tal cual —
        // envolverlo en el genérico de abajo le esconde el mensaje al usuario.
        if (error instanceof AppError) return next(error);

        next(new AppError(
            CodigoError.INTERNAL_ERROR,
            'Error al intentar eliminar la venta.',
            500,
            { modulo: 'ventasRoute.eliminar' },
            error
        ));
    }
});
//#endregion

//#region FACTURA
router.get('/obtenerQR/:id', async (req:Request, res:Response, next) => {
    try{
        res.json(await FacturacionServ.ObtenerQRFactura(req.params.id));
    } catch(error:any){
        next(new AppError(CodigoError.QR_ERROR, 'Error al obtener el QR de la factura.', 500, { modulo: 'ventasRoute.obtenerQR' }, error));
    }
});

router.post('/facturar', async (req:Request, res:Response, next) => {
    try{
        //Validamos permisos
        await TerminalServ.VerificarTerminalHabilitada();

        res.json(await FacturacionServ.Facturar(req.body));
    } catch(error){
        next(error);
    }
});
//#endregion

//#region NOTA DE CREDITO
router.post('/notas-credito', async (req:Request, res:Response, next) => {
    try{
        // La NC también emite contra AFIP (vía FacturacionServ.Facturar internamente) —
        // misma validación de terminal habilitada que /facturar.
        await TerminalServ.VerificarTerminalHabilitada();

        res.json(await NotaCreditoServ.EmitirNotaCredito(req.body, auditoriaDesdeRequest(req)));
    } catch(error){
        next(error);
    }
});

// Resumen de NCs emitidas para una caja (cantidad + total) — pestaña "Notas de Crédito"
// del resumen de caja. Informativo: cuánto quedó como saldo a favor de clientes.
router.get('/notas-credito/caja/:idCaja', async (req:Request, res:Response, next) => {
    try{
        res.json(await NotaCreditoServ.ObtenerResumenPorCaja(Number(req.params.idCaja)));
    } catch(error:any){
        next(new AppError(CodigoError.INTERNAL_ERROR, 'Error al obtener el resumen de NCs de la caja.', 500, { modulo: 'ventasRoute.notas-credito.caja' }, error));
    }
});

// Lista de NCs emitidas para una venta — alimenta el submenú Ver/Imprimir Comprobante
// (NC 1, NC 2, ...) en el frontend.
router.get('/notas-credito/venta/:idVenta', async (req:Request, res:Response, next) => {
    try{
        res.json(await NotaCreditoServ.ObtenerPorVenta(Number(req.params.idVenta)));
    } catch(error:any){
        next(new AppError(CodigoError.INTERNAL_ERROR, 'Error al obtener las Notas de Crédito de la venta.', 500, { modulo: 'ventasRoute.notas-credito.venta' }, error));
    }
});

// Payload completo de impresión de una NC ya emitida — para ver/reimprimir desde el
// historial de la venta, sin volver a pasar por AFIP (ver NotaCreditoService.ObtenerImpresion).
router.get('/notas-credito/:idNotaCredito/impresion', async (req:Request, res:Response, next) => {
    try{
        res.json(await NotaCreditoServ.ObtenerImpresion(Number(req.params.idNotaCredito)));
    } catch(error){
        next(error);
    }
});
//#endregion

// Export the router
export default router; 