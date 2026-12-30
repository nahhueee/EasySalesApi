import config from '../conf/app.config';
import FormData from 'form-data';
import path from 'path';
import fs from 'fs';
import axios from 'axios';
import { AppError } from '../logger/AppError';
import { CodigoError } from '../logger/CodigosError';
import { LeerTerminalLocal, RutaTerminalJson } from './terminalService';

// Sucursal (terminal) de un comercio, como la informa AdminServer.
export interface TerminalComercio {
    terminal: string;
    nombre: string | null;
    habilitado: number | boolean;
    ultimoHeartbeat?: string | null;
    vivaEnOtraPc: boolean;
}

export interface EleccionTerminal {
    dni?: string;
    terminal?: string;
    confirmaReemplazo?: boolean;
    nueva?: boolean;
    nombre?: string;
}

class AdminService{
    async ObtenerVersionWeb() {
        try {

            const terminal = ObtenerTerminalLocal();
            const response = await axios.get(
                `${config.adminUrl}actualizaciones/ultima-version-backend/${config.idApp}/${terminal}`
            );

            const data = response.data ?? ObtenerVersionVacia();

            data.serverStatus = config.produccion
                ? 'production'
                : 'test';

            return data;

        } catch (error:any) {

            // Si no hay versión publicada
            if (error.response?.status === 404) {
                return {
                    ...ObtenerVersionVacia(),
                    serverStatus: config.produccion ? 'production' : 'test'
                };
            }

            throw mapAxiosError(error,'AdminService','ObtenerVersionWeb');
        }
    }
    

    async ValidarIdentidad(dni:string){
        const cliente = await this.VerificarExistenciaCliente(dni);
        if(!cliente){
            return { existe:false };
        }

        const terminalLocal = LeerTerminalLocal();

        // PC sin terminal.json de un comercio que ya tiene terminales: elige el usuario.
        // No se escribe nada hasta que elija (handoff multisucursal §4).
        if (!terminalLocal) {
            const terminales = await this.ObtenerTerminales(dni);
            if (terminales.length > 0) {
                return {
                    existe: true,
                    cliente: cliente.nombre,
                    requiereEleccion: true,
                    terminales: terminales.map(t => ({
                        terminal: t.terminal,
                        nombre: t.nombre,
                        habilitado: !!t.habilitado,
                        vivaEnOtraPc: t.vivaEnOtraPc
                    }))
                };
            }
        }

        const appCliente = await this.ObtenerAppCliente(dni);

       if (!EsTerminalValida(appCliente?.terminal)) {
            throw new AppError(
                CodigoError.TERMINAL_NO_ENCONTRADA,
                'Cliente sin terminal válida',
                400,
                { modulo: 'AdminService', metodo: 'ValidarIdentidad' }
            );
        }

        // Aseguramos consistencia local
        if (!terminalLocal) {
            GuardarTerminalLocal(appCliente.terminal);
        }

        // Con varias sucursales, el estado que vale es el de la de ESTA PC, no el de la primera.
        const propia = terminalLocal ? await this.BuscarTerminalPropia(dni, terminalLocal) : undefined;

        return {
            existe: true,
            cliente: appCliente.cliente,
            habilitado: propia ? propia.habilitado : appCliente.habilitado,
            terminal: propia ? propia.terminal : appCliente.terminal
        };
    }

    // Asigna esta PC a una sucursal existente, o crea una nueva.
    async ElegirTerminal(datos: EleccionTerminal) {
        const contexto = { modulo: 'AdminService', metodo: 'ElegirTerminal' };
        const dni = String(datos.dni ?? '').trim();
        if (!/^\d+$/.test(dni)) {
            throw new AppError(CodigoError.VALIDACION, 'El DNI no es válido', 400, contexto);
        }
        if (LeerTerminalLocal()) {
            throw new AppError(CodigoError.TERMINAL_YA_ASIGNADA,
                'Esta PC ya tiene una sucursal asignada. Para cambiarla hay que reinstalar.', 409, contexto);
        }

        if (datos.nueva) {
            const creada = await this.GenerarSucursal(dni, datos.nombre ?? '');
            GuardarTerminalLocal(creada.terminal);
            return { terminal: creada.terminal, nombre: creada.nombre, habilitado: !!creada.habilitado };
        }

        const elegida = (await this.ObtenerTerminales(dni)).find(t => t.terminal === datos.terminal);
        if (!elegida) {
            throw new AppError(CodigoError.TERMINAL_AJENA, 'Esa sucursal no es de este cliente', 400, contexto);
        }
        if (elegida.vivaEnOtraPc && datos.confirmaReemplazo !== true) {
            throw new AppError(CodigoError.TERMINAL_EN_USO, 'Esta sucursal está funcionando en otra PC', 409,
                { ...contexto, ultimoHeartbeat: elegida.ultimoHeartbeat });
        }

        GuardarTerminalLocal(elegida.terminal);
        return { terminal: elegida.terminal, nombre: elegida.nombre, habilitado: !!elegida.habilitado };
    }

    async ObtenerTerminales(dni:string): Promise<TerminalComercio[]> {
        try {
            const response = await axios.get(`${config.adminUrl}appscliente/terminales/${dni}/${config.idApp}`);
            return response.data ?? [];
        } catch (error) {
            return mapAxiosError(error,'AdminService','ObtenerTerminales');
        }
    }

    // Si no se puede consultar la lista, validar sigue como antes.
    private async BuscarTerminalPropia(dni:string, terminal:string): Promise<TerminalComercio | undefined> {
        try {
            return (await this.ObtenerTerminales(dni)).find(t => t.terminal === terminal);
        } catch {
            return undefined;
        }
    }

    private async GenerarSucursal(dni:string, nombre:string) {
        const contexto = { modulo: 'AdminService', metodo: 'GenerarSucursal' };
        let creada: any;
        try {
            creada = (await axios.post(`${config.adminUrl}appscliente/generar`,
                { dni, idApp: config.idApp, nueva: true, nombre })).data;
        } catch (error:any) {
            // Un 400 de AdminServer es un motivo para el usuario (nombre repetido, etc.), no una falla.
            const data = error.response?.data;
            if (error.response?.status === 400 && data?.code) {
                const codigo = (CodigoError as any)[data.code] ?? CodigoError.VALIDACION;
                throw new AppError(codigo, data.message, 400, contexto);
            }
            return mapAxiosError(error,'AdminService','GenerarSucursal');
        }

        if (!EsTerminalValida(creada?.terminal)) {
            throw new AppError(CodigoError.APPCLIENTE_CREACION_ERROR, 'No se pudo crear la sucursal', 500, contexto);
        }
        return creada;
    }

    async ObtenerAppCliente(dni:string){
        try {

            const response = await axios.get(`${config.adminUrl}appscliente/obtener/${dni}/${config.idApp}`);

            if(response.data){
                return response.data;
            }

            return await this.GenerarAppCliente(dni);

        } catch (error) {
            throw mapAxiosError(error,'AdminService','ObtenerAppCliente');
        }
    }

    async GenerarAppCliente(dni:string){
        try {
            const response = await axios.post(`${config.adminUrl}appscliente/generar`, {dni, idApp:config.idApp});

            if(!response.data){
                throw new AppError(
                    CodigoError.APPCLIENTE_CREACION_ERROR,
                    'No se pudo generar AppCliente', 500,
                    { modulo:'AdminService', metodo:'GenerarAppCliente' }
                );
            }

            GuardarTerminalLocal(response.data.terminal);

            return response.data;

        } catch (error) {
            mapAxiosError(error,'AdminService','GenerarAppCliente');
        }
    }

    async ObtenerHabilitacion(terminal:string){
        try {
            return (await axios.get(`${config.adminUrl}appscliente/habilitado/${terminal}/${config.idApp}`)).data;
        } catch (error) {
            mapAxiosError(error,'AdminService','ObtenerHabilitacion');
        }
    }

    async VerificarExistenciaCliente(DNI:string){
        try {

            const response = await axios.get(`${config.adminUrl}clientes/obtener/${DNI}`);
            return response.data || null;

        } catch (error) {
            mapAxiosError(error,'AdminService','VerificarExistenciaCliente');
        }
    }

    async SubirBackup(backupPath:string, DNI:string, terminal?:string | null){
        try {
            const formData = new FormData();
            // Los campos van antes que el archivo
            formData.append("app", config.idApp); // aplicacion
            formData.append("dni", DNI); // usuario
            if (terminal) formData.append("terminal", terminal); // sucursal
            formData.append("backup", fs.createReadStream(backupPath));

            const headers = formData.getHeaders();
            const response = await axios.post(`${config.adminUrl}backups/upload`, formData, {
                headers,
            });
            if (response.data) 
                return response.data;

            return null;
        } catch (error) {
            throw error;
        }
    }
}

function EsTerminalValida(terminal: any): boolean {
    return typeof terminal === 'string' && terminal.trim().length > 0;
}

function ObtenerVersionVacia() {
    return {
        version: '0.0.0',
        link: null,
        resumen: null,
        mejoras: null,
        correcciones: null,
        fecha_publicacion: null,
        estado: 'NO_VERSION',
        requiereNpmInstall: false,
        tamanoBytes: null
    };
}

function ObtenerTerminalLocal(): string | null {
    const TERMINAL_FILE = RutaTerminalJson();

    if (!fs.existsSync(TERMINAL_FILE)) throw new Error("No se ecuentra archivo terminal.json");

    const data = JSON.parse(fs.readFileSync(TERMINAL_FILE, 'utf-8'));
    return data.terminal ?? null;
}

function GuardarTerminalLocal(terminal: string) {
    const TERMINAL_FILE = RutaTerminalJson();

    const data = {
        terminal,
        fechaRegistro: new Date().toISOString()
    };

    fs.mkdirSync(path.dirname(TERMINAL_FILE), { recursive: true });
    fs.writeFileSync(TERMINAL_FILE, JSON.stringify(data, null, 2));
}

function mapAxiosError(error:any, modulo:string, metodo:string): never {
   throw new AppError(
      CodigoError.ADMIN_SERVER_ERROR,
      'Error al comunicarse con AdminServer',
      error.response?.status || 500,
      {
         modulo,
         metodo,
         cause: error.message
      }
   );
}

  
export const AdminServ = new AdminService();