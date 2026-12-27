import {EstadisticasRepo} from '../data/estadisticasRepository';
import {Router, Request, Response} from 'express';
import logger from '../logger/loggerGeneral';
import moment from 'moment';
import { AppError } from '../logger/AppError';
import { CodigoError } from '../logger/CodigosError';
import { ResumenCajaServ } from '../services/resumenCajaService';
import { datosAuditoria } from '../utils/auditoria';
import { TienePermisoBackend } from '../utils/permisos';
const router : Router  = Router();

// Ventas por vendedor y por puesto de un período (handoff_ventas_por_vendedor §4.2): solo ADMINISTRADOR y ENCARGADO.
router.get('/ventas-por-vendedor', async (req:Request, res:Response, next) => {
    const contexto = { modulo: 'estadisticasRoute.ventas-por-vendedor' };
    try{
        const { usuarioId } = datosAuditoria(req);
        if (!(await TienePermisoBackend(usuarioId, ['ADMINISTRADOR', 'ENCARGADO']))) {
            throw new AppError(CodigoError.VALIDACION, 'No tenés permiso para ver las ventas por vendedor.', 403, contexto);
        }

        const desde = String(req.query.desde ?? '');
        const hasta = String(req.query.hasta ?? '');
        const esFecha = (valor: string) => moment(valor, 'YYYY-MM-DD', true).isValid();
        if (!esFecha(desde) || !esFecha(hasta) || desde > hasta) {
            throw new AppError(CodigoError.VALIDACION, 'El período no es válido.', 400, contexto);
        }

        res.json(await ResumenCajaServ.VentasPorVendedor({ desde, hasta }));

    } catch(error:any){
        if (error instanceof AppError) return next(error);
        next(new AppError(CodigoError.INTERNAL_ERROR, 'Error al obtener las ventas por vendedor.', 500, contexto, error));
    }
});

router.post('/get-generales', async (req:Request, res:Response) => {
    try{ 
        res.json(await EstadisticasRepo.TotalesCantGenerales(req.body));

    } catch(error:any){
        let msg = "Error al obtener datos de estadistica generales.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});


router.post('/get-tipoPago', async (req:Request, res:Response) => {
    try{ 
        res.json(await EstadisticasRepo.TotalesXTipoPago(req.body));

    } catch(error:any){
        let msg = "Error al obtener datos totales por tipo de pago.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});

router.post('/get-cajas', async (req:Request, res:Response) => {
    try{ 
        res.json(await EstadisticasRepo.TotalesXCajas(req.body));

    } catch(error:any){
        let msg = "Error al obtener datos totales por cajas.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});

router.get('/datos-ventas/:id', async (req:Request, res:Response) => {
    try{ 
        res.json(await EstadisticasRepo.ObtenerDatoVentasCaja(req.params.id));

    } catch(error:any){
        let msg = "Error al obtener los datos de venta de la caja.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});

router.post('/ventas-acumuladas', async (req:Request, res:Response) => {
    try{ 
        res.json(await EstadisticasRepo.ObtenerTotalesAcumulado(req.body));

    } catch(error:any){
        let msg = "Error al obtener los datos de venta acumulados.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});

router.post('/get-productos', async (req:Request, res:Response) => {
    try{ 
        res.json(await EstadisticasRepo.ObtenerGraficoProductos(req.body));

    } catch(error:any){
        let msg = "Error al obtener los datos para el gráfico de productos.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});

router.post('/get-ventas-categoria', async (req:Request, res:Response) => {
    try{
        res.json(await EstadisticasRepo.ObtenerGraficoVentasPorCategoria(req.body));

    } catch(error:any){
        let msg = "Error al obtener los datos para el gráfico de ventas por categoría.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});

router.get('/grafico-ganancias/:id', async (req:Request, res:Response) => {
    try{ 
        res.json(await EstadisticasRepo.ObtenerGraficoGanancias(req.params.id));

    } catch(error:any){
        let msg = "Error al obtener los datos para el gráfico de ganancias.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});


router.post('/get-ganancias', async (req:Request, res:Response) => {
    try{ 
        res.json(await EstadisticasRepo.GananciasComparativas(req.body));

    } catch(error:any){
        let msg = "Error al obtener datos ganancias comparativas.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});
// Export the router
export default router; 