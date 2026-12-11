import {MovimientosRepo} from '../data/movimientosRepository';
import {Router, Request, Response} from 'express';
import logger from '../logger/loggerGeneral';
import { auditoriaDesdeRequest } from '../utils/auditoria';
const router : Router  = Router();

//#region OBTENER
router.post('/obtener', async (req:Request, res:Response) => {
    try{ 
        res.json(await MovimientosRepo.Obtener(req.body));

    } catch(error:any){
        let msg = "Error al obtener el listado de movimientos.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});
//#endregion

//#region ABM
router.post('/agregar', async (req:Request, res:Response) => {
    try{ 
        res.json(await MovimientosRepo.Agregar(req.body, undefined, auditoriaDesdeRequest(req)));

    } catch(error:any){
        let msg = "Error al intentar agregar el movimiento.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});

// Único camino para deshacer un movimiento desde el front (main-movimientos.component.ts): no borra, compensa con
// el inverso. Ver MovimientosRepo.Anular. (PUT /eliminar se borró en la 3.5-E: handoff_fase3_5_de §4 #1.)
router.put('/anular', async (req:Request, res:Response) => {
    try{ 
        res.json(await MovimientosRepo.Anular(req.body, undefined, auditoriaDesdeRequest(req)));

    } catch(error:any){
        let msg = "Error al intentar anular el movimiento.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});
//#endregion

// Export the router
export default router; 
