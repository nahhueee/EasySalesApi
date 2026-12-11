import {ClientesRepo} from '../data/clientesRepository';
import { responderErrorFk } from '../utils/errorFk';
import {PadronServ} from '../services/padronService';
import {Router, Request, Response} from 'express';
import logger from '../logger/loggerGeneral';
import { auditoriaDesdeRequest } from '../utils/auditoria';
const router : Router  = Router();

//#region OBTENER
router.post('/obtener', async (req:Request, res:Response) => {
    try{ 
        res.json(await ClientesRepo.Obtener(req.body));

    } catch(error:any){
        let msg = "Error al obtener el listado de clientes.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});

router.get('/obtener-cliente/:id', async (req:Request, res:Response) => {
    try{ 
        res.json(await ClientesRepo.ObtenerCliente({idCliente: req.params.id }));

    } catch(error:any){
        let msg = "Error al obtener el cliente nro " + req.params.id + ".";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});

router.get('/selector', async (req:Request, res:Response) => {
    try{ 
        res.json(await ClientesRepo.ClientesSelector());

    } catch(error:any){
        let msg = "Error al obtener el selector de clientes.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});
//#endregion

//#region ABM
router.post('/agregar', async (req:Request, res:Response) => {
    try{ 
        res.json(await ClientesRepo.Agregar(req.body, auditoriaDesdeRequest(req)));

    } catch(error:any){
        let msg = "Error al intentar agregar el cliente.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});

router.put('/modificar', async (req:Request, res:Response) => {
    try{ 
        res.json(await ClientesRepo.Modificar(req.body, auditoriaDesdeRequest(req)));

    } catch(error:any){
        let msg = "Error al intentar modificar el cliente.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});

router.delete('/eliminar/:id', async (req:Request, res:Response) => {
    try{ 
        res.json(await ClientesRepo.Eliminar(req.params.id, auditoriaDesdeRequest(req)));

    } catch(error:any){
        // Fase 3.5-C: borrar algo que está en uso (FK, error 1451) es un 409 con mensaje claro, no un 500.
        if (responderErrorFk(error, res)) return;
        let msg = "Error al intentar eliminar el cliente.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});
//#endregion

//#region PADRON AFIP
router.get('/consulta-padron/:cuit', async (req:Request, res:Response, next) => {
    try{
        res.json(await PadronServ.ConsultarContribuyente(req.params.cuit));

    } catch(error){
        next(error);
    }
});
//#endregion

// Export the router
export default router;