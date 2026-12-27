import moment from 'moment';
import bcrypt from 'bcryptjs';
import db from '../db';
import { AppError } from '../logger/AppError';
import { CodigoError } from '../logger/CodigosError';
import { EventosRepo } from './eventosRepository';
import { Auditoria } from '../models/Evento';
import { SIN_AUDITORIA } from '../utils/auditoria';
import { diffCampos } from '../utils/diffEvento';

const BCRYPT_COST = 10;

class UsuariosRepository{

    //#region OBTENER
    async Obtener(filtros:any){
        const connection = await db.getConnection();
        
        try {
            //Obtengo la query segun los filtros
            let { query: queryRegistros, params: paramsRegistros } = await ObtenerQuery(filtros,false,true);
            let { query: queryTotal, params: paramsTotal } = await ObtenerQuery(filtros,true,true);

            //Obtengo la lista de registros y el total
            const rows = await connection.query(queryRegistros, paramsRegistros);
            const resultado = await connection.query(queryTotal, paramsTotal);

            return {total:resultado[0][0].total, registros:rows[0]};

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ObtenerUsuario(filtros:any){
        const connection = await db.getConnection();

        try {
            // Sin filtro de baja: se usa para mostrar datos de usuarios históricos.
            let { query: consulta, params } = await ObtenerQuery(filtros,false,false);
            const rows = await connection.query(consulta, params);

            return rows[0][0];

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    // Login (Lote 2, Fase 2): reemplaza la comparación en el navegador que hacía
    // login.component.ts contra la password en texto plano que el backend entregaba.
    // La comparación pasa a ser server-side con bcrypt.compare; el hash nunca sale de acá.
    async Login(idUsuario:string, pass:string){
        const connection = await db.getConnection();

        try {
            const [rows] = await connection.query(
                " SELECT u.id, u.nombre, u.email, u.pass, u.idCargo, c.nombre cargo " +
                " FROM usuarios u " +
                " LEFT JOIN cargos c on c.id = u.idCargo " +
                " WHERE u.id = ? AND u.fechaBaja IS NULL ",
                [idUsuario]
            );
            const usuario = (rows as any[])[0];

            // Mismo mensaje genérico exista o no el usuario — no confirmar a un atacante
            // si un id de usuario es válido. Un usuario dado de baja entra por el mismo camino:
            // no se revela que existe pero está de baja (Fase 3.2-C).
            const credencialesInvalidas = () => new AppError(
                CodigoError.LOGIN_INVALIDO,
                'Usuario o contraseña incorrecta.',
                401,
                { modulo: 'usuariosRepository.Login' }
            );

            if (!usuario || !usuario.pass) throw credencialesInvalidas();

            const valido = await bcrypt.compare(pass, usuario.pass);
            if (!valido) throw credencialesInvalidas();

            delete usuario.pass;
            return usuario;

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    // Fase 3.2-C: por defecto solo usuarios activos. Con incluirBajas devuelve también los dados
    // de baja (campo deBaja) para filtrar pantallas históricas, ej. cajas viejas por responsable.
    async UsuariosSelector(incluirBajas:boolean = false){
        const connection = await db.getConnection();

        try {
            // Se agrega idCargo/cargo (mismo JOIN que Login) para que el login pueda
            // distinguir admin/empleado sin una segunda llamada a ObtenerUsuario.
            const consulta =
                " SELECT u.id, u.nombre, u.idCargo, c.nombre cargo" +
                (incluirBajas ? ", (u.fechaBaja IS NOT NULL) AS deBaja" : "") +
                " FROM usuarios u " +
                " LEFT JOIN cargos c on c.id = u.idCargo " +
                (incluirBajas ? " ORDER BY (u.fechaBaja IS NOT NULL), u.id " : " WHERE u.fechaBaja IS NULL ");

            const [rows] = await connection.query(consulta);

            return incluirBajas
                ? (rows as any[]).map(r => ({ ...r, deBaja: !!r.deBaja }))
                : [rows][0];

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async CargosSelector(){
        const connection = await db.getConnection();
        
        try {
            const [rows] = await connection.query('SELECT id, nombre FROM cargos');
            return [rows][0];

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }
    //#endregion

    //#region ABM
    async Agregar(data:any, auditoria: Auditoria = SIN_AUDITORIA): Promise<string>{
        const connection = await db.getConnection();
        
        try {
            let existe = await ValidarExistencia(connection, data, false);
            if(existe)//Verificamos si ya existe un usuario con el mismo nombre o correo
                return "Ya existe un usuario con el mismo nombre o correo.";

            //Los EMPLEADO no llevan contraseña (decisión de producto, ver handoff Lote 2) —
            //solo hasheamos si vino algo. bcrypt.hash("") es válido pero no queremos
            //consagrar una password vacía hasheada.
            const passGuardar = data.pass ? await bcrypt.hash(data.pass, BCRYPT_COST) : data.pass;

            const consulta = "INSERT INTO usuarios(nombre, email, pass, idCargo) VALUES (?, ?, ?, ?)";
            const parametros = [data.nombre.toUpperCase(), data.email, passGuardar, data.cargo.id];

            await connection.beginTransaction();
            const [resultado] = await connection.query<any>(consulta, parametros);
            const [cargoRows] = await connection.query<any[]>('SELECT nombre FROM cargos WHERE id = ?', [data.cargo.id]);

            // Nunca el hash ni la clave: solo usuario, nombre y cargo (handoff 3.5-DE §3.5).
            await EventosRepo.Registrar(connection, {
                accion: 'USUARIO_CREAR',
                entidad: 'usuarios',
                entidadId: resultado.insertId,
                datosDespues: { nombre: parametros[0], email: data.email ?? null, cargo: cargoRows[0]?.nombre ?? null },
                descripcion: `Alta del usuario ${parametros[0]} (${cargoRows[0]?.nombre ?? 'sin cargo'})`,
                auditoria,
            });
            await connection.commit();

            return "OK";

        } catch (error:any) {
            await connection.rollback();
            throw error;
        } finally{
            connection.release();
        }
    }

    async Modificar(data:any, auditoria: Auditoria = SIN_AUDITORIA): Promise<string>{
        const connection = await db.getConnection();
        try {
            //Un usuario dado de baja no se edita (tampoco se reactiva, ver 3.2-C)
            const [activo] = await connection.query<any[]>("SELECT 1 FROM usuarios WHERE id = ? AND fechaBaja IS NULL", [data.id]);
            if(activo.length === 0)
                return "El usuario no existe o fue dado de baja.";

            let existe = await ValidarExistencia(connection, data, true);

            if(existe)//Verificamos si ya existe un usuario con el mismo nombre o correo
                return "Ya existe un usuario con el mismo nombre o correo.";

            //Si data.pass viene vacío, el admin no quiere cambiar la contraseña (el front ya
            //no la precarga porque el backend no la devuelve más) — no tocar la columna, o
            //un UPDATE con pass='' pisaría el hash existente y nadie vuelve a entrar.
            const cambiarPass = !!data.pass;
            const setPass = cambiarPass ? ", pass = ? " : "";

            const consulta = `UPDATE usuarios
                              SET nombre = ?,
                              email = ?
                              ${setPass},
                              idCargo = ?
                              WHERE id = ? `;

            const parametros = cambiarPass
                ? [data.nombre.toUpperCase(), data.email, await bcrypt.hash(data.pass, BCRYPT_COST), data.cargo.id, data.id]
                : [data.nombre.toUpperCase(), data.email, data.cargo.id, data.id];

            await connection.beginTransaction();
            const [antesRows] = await connection.query<any[]>(
                `SELECT u.nombre, u.email, c.nombre AS cargo FROM usuarios u
                 LEFT JOIN cargos c ON c.id = u.idCargo WHERE u.id = ? FOR UPDATE`, [data.id]);
            const [cargoRows] = await connection.query<any[]>('SELECT nombre FROM cargos WHERE id = ?', [data.cargo.id]);

            await connection.query(consulta, parametros);

            const diff = diffCampos(antesRows[0] ?? {},
                { nombre: parametros[0], email: data.email ?? null, cargo: cargoRows[0]?.nombre ?? null },
                ['nombre', 'email', 'cargo']);
            if (diff || cambiarPass) {
                const antesEv = diff?.antes ?? {};
                const despuesEv: Record<string, any> = { ...(diff?.despues ?? {}) };
                if (cambiarPass) despuesEv.claveCambiada = true;   // el hash y la clave nunca se registran
                await EventosRepo.Registrar(connection, {
                    accion: 'USUARIO_MODIFICAR',
                    entidad: 'usuarios',
                    entidadId: Number(data.id),
                    datosAntes: antesEv,
                    datosDespues: despuesEv,
                    descripcion: `Modificación del usuario ${antesRows[0]?.nombre ?? data.id}: ${Object.keys(despuesEv).join(', ')}`,
                    auditoria,
                });
            }
            await connection.commit();

            return "OK";

        } catch (error:any) {
            await connection.rollback();
            throw error;
        } finally{
            connection.release();
        }
    }

    // Fase 3.2-C. Borrado físico solo si el usuario no aparece en ninguna tabla; si aparece en
    // alguna, baja lógica (fechaBaja). La auditoría (eventos) NUNCA se borra.
    // Devuelve 'OK' (borrado) o 'BAJA' (baja lógica). Lanza AppError NOT_FOUND / ULTIMO_ADMINISTRADOR.
    async Eliminar(id:string, auditoria:Auditoria = SIN_AUDITORIA): Promise<string>{
        const connection = await db.getConnection();

        try {
            await connection.beginTransaction();

            // El id del cargo se resuelve por nombre, no se hardcodea.
            const [cargoRows] = await connection.query<any[]>("SELECT id FROM cargos WHERE nombre = 'ADMINISTRADOR' LIMIT 1");
            const idCargoAdmin = cargoRows.length > 0 ? Number(cargoRows[0].id) : null;

            // Se bloquean TODAS las filas de administradores activos (no solo la del usuario):
            // el front elimina varios usuarios en paralelo (forkJoin), y con un lock solo sobre la
            // fila propia dos transacciones eliminando a los dos únicos admins pasarían el guard a
            // la vez. Con este lock la segunda espera y ve el estado ya actualizado.
            const [admins] = idCargoAdmin !== null
                ? await connection.query<any[]>(
                    "SELECT id FROM usuarios WHERE idCargo = ? AND fechaBaja IS NULL FOR UPDATE", [idCargoAdmin])
                : [[] as any[]];

            const [usuarioRows] = await connection.query<any[]>(
                "SELECT id, nombre, idCargo FROM usuarios WHERE id = ? AND fechaBaja IS NULL FOR UPDATE", [id]);
            const usuario = usuarioRows[0];

            if (!usuario) {
                throw new AppError(CodigoError.NOT_FOUND, 'El usuario no existe o ya fue dado de baja.', 404,
                    { modulo: 'usuariosRepository.Eliminar', id });
            }

            // Guard del último administrador activo
            const esAdmin = idCargoAdmin !== null && Number(usuario.idCargo) === idCargoAdmin;
            if (esAdmin && !admins.some(a => Number(a.id) !== Number(usuario.id))) {
                throw new AppError(CodigoError.ULTIMO_ADMINISTRADOR, 'No se puede eliminar al último administrador.', 409,
                    { modulo: 'usuariosRepository.Eliminar', id });
            }

            // Referencias: cualquier tabla donde figure el usuario => baja lógica.
            const [refs] = await connection.query<any[]>(
                `SELECT EXISTS(
                    SELECT 1 FROM eventos WHERE idUsuario = ?
                    UNION ALL
                    SELECT 1 FROM cajas WHERE idResponsable = ?
                    UNION ALL
                    SELECT 1 FROM presupuestos WHERE idUsuario = ?
                    UNION ALL
                    SELECT 1 FROM presupuestos WHERE idUsuarioModifico = ?
                    UNION ALL
                    SELECT 1 FROM producto_precio_historial WHERE idUsuario = ?
                    UNION ALL
                    SELECT 1 FROM importaciones_costos WHERE idUsuario = ?
                    UNION ALL
                    SELECT 1 FROM ventas WHERE idVendedor = ?
                ) AS tieneReferencias`,
                [id, id, id, id, id, id, id]
            );
            const conBaja = !!refs[0].tieneReferencias;

            if (conBaja) {
                await connection.query("UPDATE usuarios SET fechaBaja = NOW() WHERE id = ?", [id]);
            } else {
                await connection.query("DELETE FROM usuarios WHERE id = ?", [id]);
            }

            const descripcion = (conBaja ? "Dar de baja usuario " : "Eliminar usuario ") + usuario.nombre + " (nro " + usuario.id + ")";


            await EventosRepo.Registrar(connection, {
                accion: conBaja ? 'USUARIO_BAJA' : 'USUARIO_ELIMINAR',
                entidad: 'usuarios',
                entidadId: Number(usuario.id),
                datosAntes: { nombre: usuario.nombre, idCargo: usuario.idCargo },
                descripcion: descripcion,
                auditoria,
            });

            await connection.commit();
            return conBaja ? 'BAJA' : 'OK';

        } catch (error:any) {
            await connection.rollback();
            throw error;
        } finally{
            connection.release();
        }
    }
    //#endregion
}

async function ObtenerQuery(filtros:any,esTotal:boolean,soloActivos:boolean):Promise<{query:string, params:any[]}>{
    try {
        //#region VARIABLES
        let query:string;
        let filtro:string = "";
        let paginado:string = "";

        let count:string = "";
        let endCount:string = "";
        let params:any[] = [];
        //#endregion

        // #region FILTROS
        // Fase 3.2-C: el ABM lista solo activos; ObtenerUsuario(id) no filtra (datos históricos).
        if (soloActivos) filtro += " AND u.fechaBaja IS NULL ";

        if (filtros.busqueda != null && filtros.busqueda != ""){
            filtro += " AND u.nombre LIKE ? ";
            params.push("%" + filtros.busqueda + "%");
        }

        if(filtros.usuario != null && filtros.usuario != 0){
            filtro += " AND u.id = ?";
            params.push(filtros.usuario);
        }
        // #endregion

        if (esTotal)
        {//Si esTotal agregamos para obtener un total de la consulta
            count = "SELECT COUNT(*) AS total FROM ( ";
            endCount = " ) as subquery";
        }
        else
        {//De lo contrario paginamos
            if (filtros.tamanioPagina != null){
                paginado = " LIMIT ? OFFSET ? ";
                params.push(Number(filtros.tamanioPagina), (Number(filtros.pagina) - 1) * Number(filtros.tamanioPagina));
            }
        }

        //Arma la Query con el paginado y los filtros correspondientes
        //Columnas explícitas (no u.*): pass nunca sale en ninguna respuesta del backend
        //(Lote 2, Fase 2 — ver documentos/handoff_fase2_correcciones.md).
        query = count +
            " SELECT u.id, u.nombre, u.email, u.idCargo, c.nombre cargo " +
            " FROM usuarios u " +
            " LEFT JOIN cargos c on c.id = u.idCargo " +
            " WHERE 1 = 1 " +
            filtro +
            " ORDER BY u.id DESC" +
            paginado +
            endCount;

        return {query, params};

    } catch (error) {
        throw error;
    }
}

async function ValidarExistencia(connection, data:any, modificando:boolean):Promise<boolean>{
    try {
        // Solo contra activos: se puede crear un "JUAN" nuevo aunque haya uno viejo de baja (3.2-C)
        let consulta = " SELECT * FROM usuarios WHERE nombre = ? AND fechaBaja IS NULL ";
        if(modificando) consulta += " AND id <> ? ";

        const parametros = [data.nombre.toUpperCase(), data.id];

        const rows = await connection.query(consulta,parametros);
        if(rows[0].length > 0) return true;

        return false;
    } catch (error) {
        throw error; 
    }
}

export const UsuariosRepo = new UsuariosRepository();