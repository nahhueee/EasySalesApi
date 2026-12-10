import db from '../db';

class RubrosRepository{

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

    async RubrosSelector(){
        const connection = await db.getConnection();
        
        try {
            const [rows] = await connection.query('SELECT id, nombre, color FROM categorias WHERE id <> 1');
            return [rows][0];

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }
    //#endregion

    //#region ABM
    // Resuelve una lista de nombres de categoria a sus ids, creando las que no existan.
    // Uso: importacion masiva desde Excel (handoff_repuestos_fases1_2_3.md, Fase 1 PR 1.3) —
    // resuelve todo el set en una sola pasada en vez de un round-trip por fila.
    // Normaliza (trim + colapso de espacios + uppercase) antes de comparar/crear: sin esto
    // "CAZOLETA" y "CAZOLETA " (con espacio final, frecuente en planillas) se cargarian como
    // dos categorias distintas. Nunca toca ni devuelve el id 1 ("SIN CATEGORIZAR"): es la fila
    // sintetica excluida en todo el resto del ABM (WHERE c.id <> 1).
    // Transaccional en si misma: si la creacion de alguna categoria falla a mitad de lote, se
    // revierte todo el lote (no deja categorias huerfanas de una corrida abortada).
    async ResolverPorNombre(nombres: string[]): Promise<Map<string, number>> {
        const resultado = new Map<string, number>();

        const normalizados = Array.from(new Set(
            nombres
                .map(n => (n ?? '').replace(/\s+/g, ' ').trim().toUpperCase())
                .filter(n => n.length > 0)
        ));

        if (normalizados.length === 0) return resultado;

        const connection = await db.getConnection();
        try {
            await connection.beginTransaction();

            const placeholders = normalizados.map(() => '?').join(',');
            const [existentes] = await connection.query(
                `SELECT id, nombre FROM categorias WHERE id <> 1 AND nombre IN (${placeholders})`,
                normalizados
            );
            for (const fila of existentes as any[]) {
                resultado.set(fila.nombre, fila.id);
            }

            const faltantes = normalizados.filter(n => !resultado.has(n));
            for (const nombre of faltantes) {
                const [insertado]: any = await connection.query(
                    "INSERT INTO categorias(nombre) VALUES (?)", [nombre]
                );
                resultado.set(nombre, insertado.insertId);
            }

            await connection.commit();
            return resultado;

        } catch (error: any) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    // Devuelve el id insertado para que el front pueda seleccionar la categoria recien creada
    // (alta rapida desde addmod-productos). En error de validacion, resultado trae el mensaje y no hay id.
    async Agregar(data:any): Promise<{resultado:string, id?:number}>{
        const connection = await db.getConnection();
        
        try {
            let existe = await ValidarExistencia(connection, data, false);
            if(existe)//Verificamos si ya existe un rubro con el mismo nombre 
                return { resultado: "Ya existe un rubro con el mismo nombre." };
            
            const consulta = "INSERT INTO categorias(nombre, color) VALUES (?, ?)";
            const parametros = [data.nombre.toUpperCase(), data.color || null];
            
            const [insertado]: any = await connection.query(consulta, parametros);
            return { resultado: "OK", id: insertado.insertId };

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async Modificar(data:any): Promise<string>{
        const connection = await db.getConnection();
        
        try {
            let existe = await ValidarExistencia(connection, data, true);
            if(existe)//Verificamos si ya existe un rubro con el mismo nombre
                return "Ya existe un rubro con el mismo nombre.";
            
                const consulta = `UPDATE categorias
                SET nombre = ?,
                    color = ?
                WHERE id = ? `;

            const parametros = [data.nombre.toUpperCase(), data.color || null, data.id];
            await connection.query(consulta, parametros);
            return "OK";

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async Eliminar(id:string): Promise<string>{
        const connection = await db.getConnection();

        try {
            // Los productos de la categoría quedan "sin categoría" (NULL; desde la Fase 3.5, antes 0): idCategoria
            // tiene FK a categorias y el DELETE de abajo fallaría con 1451 si no se reasignan antes.
            const [result]: any = await connection.query(
                "UPDATE productos SET idCategoria = NULL WHERE idCategoria = ?", [id]);
            const productosReasignados = result.affectedRows || 0;

            await connection.query("DELETE FROM categorias WHERE id = ?", [id]);

            return productosReasignados > 0
                ? `OK - ${productosReasignados} producto(s) reasignado(s) a Sin asignar`
                : "OK";

        } catch (error:any) {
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
        if (filtros.busqueda != null && filtros.busqueda != ""){
            filtro += " AND c.nombre LIKE ? ";
            params.push("%" + filtros.busqueda + "%");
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
        query = count +
            " SELECT c.*, " +
            "   (SELECT COUNT(*) FROM productos p WHERE p.idCategoria = c.id) AS cantidadProductos " +
            " FROM categorias c " +
            " WHERE c.id <> 1 " +
            filtro +
            " ORDER BY c.id DESC " +
            paginado +
            endCount;

        return {query, params};

    } catch (error) {
        throw error;
    }
}

async function ValidarExistencia(connection, data:any, modificando:boolean):Promise<boolean>{
    try {
        let consulta = " SELECT id FROM categorias WHERE nombre = ? ";
        if(modificando) consulta += " AND id <> ? ";

        const parametros = [data.nombre.toUpperCase(), data.id];

        const rows = await connection.query(consulta,parametros);
        if(rows[0].length > 0) return true;

        return false;
    } catch (error) {
        throw error; 
    }
}

export const RubrosRepo = new RubrosRepository();