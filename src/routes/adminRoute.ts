import {AdminServ} from '../services/adminService';
import {Router, Request, Response} from 'express';
import { TerminalServ } from '../services/terminalService';
import { AppError } from '../logger/AppError';
import { CodigoError } from '../logger/CodigosError';
const router : Router  = Router();

//Obtiene la version en linea del sistema 
router.get('/obtener-version', async (req:Request, res:Response, next) => {
    try{ 
        const respuesta = await AdminServ.ObtenerVersionWeb();
        return res.json(respuesta);

    } catch(error:any){
       next(error);
    }
});

//Valida la identidad del cliente
router.get('/validar/:dni', async (req:Request, res:Response, next) => {
    try{ 
        res.json(await AdminServ.ValidarIdentidad(req.params.dni));

    } catch(error:any){
       next(error);
    }
});

//Asigna esta PC a una sucursal existente o crea una nueva
router.post('/elegir-terminal', async (req:Request, res:Response, next) => {
    try{ 
        res.json(await AdminServ.ElegirTerminal(req.body));

    } catch(error:any){
       // El front necesita saber desde cuándo está en uso: el middleware solo devuelve code y message.
       if (error instanceof AppError && error.code === CodigoError.TERMINAL_EN_USO) {
           return res.status(409).json({
               code: error.code, message: error.message,
               ultimoHeartbeat: error.context?.ultimoHeartbeat ?? null
           });
       }
       next(error);
    }
});

//Verifica si el cliente esta habilitado para acceder a ciertas funciones
router.get('/obtener-habilitacion', async (req:Request, res:Response, next) => {
    try{ 
        await TerminalServ.VerificarTerminalHabilitada();
        return res.json({habilitado: true});
    } catch(error:any){
       next(error);
    }
});


// Export the router
export default router; 