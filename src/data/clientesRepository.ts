import db from '../db';
import { Cliente } from '../models/Cliente';
import { ValidarConsistenciaFiscal } from '../utils/datosFiscales';
import { Auditoria } from '../models/Evento';
import { SIN_AUDITORIA } from '../utils/auditoria';
import { EventosRepo } from './eventosRepository';
import { diffCampos } from '../utils/diffEvento';

// Campos del cliente que entran a la auditoría (handoff 3.5-DE §3.3). Teléfono y dirección no.
const CAMPOS_AUDITADOS = ['nombre', 'tipoDocumento', 'nroDocumento', 'condicionIva', 'razonSocial', 'idLista'];
const SELECT_AUDITADOS = 'SELECT id, nombre, tipoDocumento, nroDocumento, condicionIva, razonSocial, idLista FROM clientes WHERE id = ?';

class ClientesRepository{

    //#region OBTENER
    async Obtener(filtros:any){
        const connection = await db.getConnection();
        
        try {
             //Obtengo la query segun los filtros
            let { query: queryRegistros, params: paramsRegistros } = await ObtenerQuery(filtros,false);
            let { query: queryTotal, params: paramsTotal } = await ObtenerQuery(filtros,true);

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

    async ObtenerCliente(filtros:any){
        const connection = await db.getConnection();
        
        try {
            let { query: consulta, params } = await ObtenerQuery(filtros,false);
            const rows = await connection.query(consulta, params);
           
            return new Cliente(rows[0][0]);;

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ClientesSelector(){
        const connection = await db.getConnection();

        try {
            const [rows] = await connection.query('SELECT id, nombre, razonSocial, tipoDocumento, nroDocumento, condicionIva, direccion, telefono, idLista FROM clientes WHERE fechaBaja IS NULL');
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
            let errorFiscal = ValidarConsistenciaFiscal(data);
            if(errorFiscal) return errorFiscal;

            let existeNombre = await ValidarExistenciaNombre(connection, data, false);
            if(existeNombre)//Verificamos si ya existe un cliente con el mismo nombre
                return "Ya existe un cliente con el mismo nombre.";

            if(data.nroDocumento){//Solo validamos unicidad si vino un documento (consumidor final puede no tenerlo)
                let existeDocumento = await ValidarExistenciaDocumento(connection, data, false);
                if(existeDocumento)
                    return "Ya existe un cliente con el mismo documento.";
            }

            const consulta = "INSERT INTO clientes(nombre, tipoDocumento, nroDocumento, condicionIva, razonSocial, direccion, telefono, idLista) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
            const parametros = [
                data.nombre.toUpperCase(),
                data.tipoDocumento ?? null,
                data.nroDocumento ?? null,
                data.condicionIva ?? null,
                data.razonSocial ? data.razonSocial.toUpperCase() : null,
                data.direccion ? data.direccion.toUpperCase() : null,
                data.telefono ?? null,
                data.idLista ?? null
            ];

            await connection.beginTransaction();
            const [resultado] = await connection.query<any>(consulta, parametros);

            const nuevo = { nombre: parametros[0], tipoDocumento: parametros[1], nroDocumento: parametros[2],
                            condicionIva: parametros[3], razonSocial: parametros[4], idLista: parametros[7] };
            await EventosRepo.Registrar(connection, {
                accion: 'CLIENTE_CREAR',
                entidad: 'clientes',
                entidadId: resultado.insertId,
                datosDespues: nuevo,
                descripcion: `Alta del cliente ${parametros[0]}`,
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
            let errorFiscal = ValidarConsistenciaFiscal(data);
            if(errorFiscal) return errorFiscal;

            let existeNombre = await ValidarExistenciaNombre(connection, data, true);
            if(existeNombre)//Verificamos si ya existe un cliente con el mismo nombre
                return "Ya existe un cliente con el mismo nombre.";

            if(data.nroDocumento){//Solo validamos unicidad si vino un documento (consumidor final puede no tenerlo)
                let existeDocumento = await ValidarExistenciaDocumento(connection, data, true);
                if(existeDocumento)
                    return "Ya existe un cliente con el mismo documento.";
            }

                const consulta = `UPDATE clientes
                SET nombre = ?, tipoDocumento = ?, nroDocumento = ?, condicionIva = ?, razonSocial = ?, direccion = ?, telefono = ?, idLista = ?
                WHERE id = ? `;

            const parametros = [
                data.nombre.toUpperCase(),
                data.tipoDocumento ?? null,
                data.nroDocumento ?? null,
                data.condicionIva ?? null,
                data.razonSocial ? data.razonSocial.toUpperCase() : null,
                data.direccion ? data.direccion.toUpperCase() : null,
                data.telefono ?? null,
                data.idLista ?? null,
                data.id
            ];
            await connection.beginTransaction();
            // FOR UPDATE: el "antes" del evento es el que realmente se pisa.
            const [antesRows] = await connection.query<any[]>(SELECT_AUDITADOS + ' FOR UPDATE', [data.id]);
            await connection.query(consulta, parametros);

            if (antesRows[0]) {
                const despues = { nombre: parametros[0], tipoDocumento: parametros[1], nroDocumento: parametros[2],
                                  condicionIva: parametros[3], razonSocial: parametros[4], idLista: parametros[7] };
                const diff = diffCampos(antesRows[0], despues, CAMPOS_AUDITADOS);
                if (diff) {
                    await EventosRepo.Registrar(connection, {
                        accion: 'CLIENTE_MODIFICAR',
                        entidad: 'clientes',
                        entidadId: Number(data.id),
                        datosAntes: diff.antes,
                        datosDespues: diff.despues,
                        descripcion: `Modificación del cliente ${antesRows[0].nombre}: ${Object.keys(diff.despues).join(', ')}`,
                        auditoria,
                    });
                }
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

    async Eliminar(id:string, auditoria: Auditoria = SIN_AUDITORIA): Promise<string>{
        const connection = await db.getConnection();

        try {
            // CONSUMIDOR FINAL. id fijo verificado en toda la flota (diagnóstico 3.0, C6).
            // Deuda §12.7: reemplazar por flag cuando se toque el modelo de clientes.
            if (Number(id) === 1) {
                return "PROTEGIDO";
            }

            // Con saldo pendiente (deuda o saldo a favor) no se elimina ni se da de baja: la baja
            // lo oculta de los listados y ese saldo quedaria sin seguimiento. Mismo criterio de
            // "saldo actual" que el listado de clientes: saldo del ultimo movimiento del ledger.
            const [saldoRows] = await connection.query<any[]>(
                "SELECT saldo FROM cuenta_corriente_movimientos WHERE idCliente = ? ORDER BY id DESC LIMIT 1", [id]
            );
            if (saldoRows.length > 0 && Math.round(Number(saldoRows[0].saldo) * 100) !== 0) {
                return "CON_SALDO";
            }

            // Borrado físico solo si el cliente no aparece en ninguna tabla que lo
            // referencia. Si aparece en al menos una → baja lógica (preserva auditoría/trazabilidad).
            const [refs] = await connection.query<any[]>(
                `SELECT EXISTS(
                    SELECT 1 FROM ventas WHERE idCliente = ?
                    UNION ALL
                    SELECT 1 FROM ventas_entrega WHERE idCliente = ?
                    UNION ALL
                    SELECT 1 FROM cuenta_corriente_movimientos WHERE idCliente = ?
                    UNION ALL
                    SELECT 1 FROM presupuestos WHERE idCliente = ?
                    UNION ALL
                    SELECT 1 FROM pedidos WHERE idCliente = ?
                ) AS tieneReferencias`,
                [id, id, id, id, id]
            );

            const [antesRows] = await connection.query<any[]>(SELECT_AUDITADOS, [id]);
            const antes = antesRows[0] ?? null;

            await connection.beginTransaction();
            if (refs[0].tieneReferencias) {
                await connection.query("UPDATE clientes SET fechaBaja = NOW() WHERE id = ?", [id]);
                if (antes) await EventosRepo.Registrar(connection, {
                    accion: 'CLIENTE_BAJA', entidad: 'clientes', entidadId: Number(id), datosAntes: antes,
                    descripcion: `Baja del cliente ${antes.nombre}`, auditoria,
                });
                await connection.commit();
                return "BAJA";
            }

            await connection.query("DELETE FROM clientes WHERE id = ?", [id]);
            if (antes) await EventosRepo.Registrar(connection, {
                accion: 'CLIENTE_ELIMINAR', entidad: 'clientes', entidadId: Number(id), datosAntes: antes,
                descripcion: `Se eliminó el cliente ${antes.nombre}`, auditoria,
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
    //#endregion
}

async function ObtenerQuery(filtros:any,esTotal:boolean):Promise<{query:string, params:any[]}>{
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
        filtro += " WHERE c.fechaBaja IS NULL ";
        if (filtros.busqueda != null && filtros.busqueda != ""){
            filtro += " AND c.nombre LIKE ? ";
            params.push("%" + filtros.busqueda + "%");
        }
        if (filtros.idCliente != null && filtros.idCliente != 0){
            filtro += " AND c.id = ? ";
            params.push(filtros.idCliente);
        }
        // Estado de cuenta (handoff_migracion_pantallas_estandar.md D2): saldo actual = el del último movimiento,
        // mismo criterio que el SELECT del listado. El consumidor final (id 1) solo aparece en "todos".
        // Ausente, 'todos' o un valor desconocido: sin filtro.
        const saldoActual = "ROUND((SELECT saldo FROM cuenta_corriente_movimientos WHERE idCliente = c.id ORDER BY id DESC LIMIT 1), 2)";
        switch (filtros.estadoCuenta) {
            case 'deuda':   filtro += ` AND c.id <> 1 AND ${saldoActual} > 0 `; break;
            case 'a_favor': filtro += ` AND c.id <> 1 AND ${saldoActual} < 0 `; break;
            case 'al_dia':  filtro += ` AND c.id <> 1 AND COALESCE(${saldoActual}, 0) = 0 `; break;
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
                params.push(filtros.tamanioPagina, (filtros.pagina - 1) * filtros.tamanioPagina);
            }
        }

        const saldoSelect = !esTotal
            ? `, (SELECT saldo FROM cuenta_corriente_movimientos WHERE idCliente = c.id ORDER BY id DESC LIMIT 1) AS saldo`
            : '';

        //Arma la Query con el paginado y los filtros correspondientes
        query = count +
            " SELECT c.* " + saldoSelect +
            " FROM clientes c" +
            filtro +
            " ORDER BY c.id DESC" +
            paginado +
            endCount;

        return {query, params};

    } catch (error) {
        throw error;
    }
}

async function ValidarExistenciaNombre(connection, data:any, modificando:boolean):Promise<boolean>{
    try {
        let consulta = " SELECT id FROM clientes WHERE nombre = ? ";
        if(modificando) consulta += " AND id <> ? ";

        const parametros = [data.nombre.toUpperCase(), data.id];

        const rows = await connection.query(consulta,parametros);
        if(rows[0].length > 0) return true;

        return false;
    } catch (error) {
        throw error;
    }
}

async function ValidarExistenciaDocumento(connection, data:any, modificando:boolean):Promise<boolean>{
    try {
        let consulta = " SELECT id FROM clientes WHERE nroDocumento = ? AND fechaBaja IS NULL ";
        if(modificando) consulta += " AND id <> ? ";

        const parametros = [data.nroDocumento, data.id];

        const rows = await connection.query(consulta,parametros);
        if(rows[0].length > 0) return true;

        return false;
    } catch (error) {
        throw error;
    }
}

export const ClientesRepo = new ClientesRepository();





