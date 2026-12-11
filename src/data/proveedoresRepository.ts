import db from '../db';
import { ResultSetHeader } from 'mysql2';
import { Proveedor } from '../models/Proveedor';
import { ProveedorCuentaRepo } from './proveedorCuentaRepository';
import { EventosRepo } from './eventosRepository';
import { AppError } from '../logger/AppError';
import { CodigoError } from '../logger/CodigosError';
import { Auditoria } from '../models/Evento';
import { SIN_AUDITORIA } from '../utils/auditoria';
import { diffCampos } from '../utils/diffEvento';

// Campos del proveedor que entran a la auditoría (handoff 3.5-DE §3.4). Teléfono, email y dirección no.
const CAMPOS_AUDITADOS = ['nombre', 'razonSocial', 'cuit'];

// Espejo de clientesRepository.ts, simplificado a propósito (documentos/plan_proveedores.md §4.1,
// handoff_proveedores_fase0_1.md PR3):
// - Sin validación de consistencia fiscal ni unicidad de nombre/CUIT: a un proveedor no se le
//   factura, y "nombre de fiambre" (ej. "El de las gaseosas") puede repetirse sin problema.
// - Baja lógica siempre (sin la rama condicional de clientesRepository.Eliminar que decide
//   entre baja y borrado físico según si hay movimientos en el ledger). Desde
//   handoff_proveedores_baja_bloqueo_auditoria.md la baja se BLOQUEA si el proveedor tiene saldo
//   distinto de 0 o productos activos asociados, y se audita (PROVEEDOR_BAJA).
class ProveedoresRepository{

    //#region OBTENER
    async Obtener(filtros:any){
        const connection = await db.getConnection();

        try {
            let { query: queryRegistros, params: paramsRegistros } = await ObtenerQuery(filtros,false);
            let { query: queryTotal, params: paramsTotal } = await ObtenerQuery(filtros,true);

            const rows = await connection.query(queryRegistros, paramsRegistros);
            const resultado = await connection.query(queryTotal, paramsTotal);

            return {total:resultado[0][0].total, registros:rows[0]};

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ObtenerProveedor(filtros:any){
        const connection = await db.getConnection();

        try {
            let { query: consulta, params } = await ObtenerQuery(filtros,false);
            const rows = await connection.query(consulta, params);

            return new Proveedor(rows[0][0]);

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async Selector(){
        const connection = await db.getConnection();

        try {
            const [rows] = await connection.query('SELECT id, nombre, telefono FROM proveedores WHERE fechaBaja IS NULL ORDER BY nombre ASC');
            return [rows][0];

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }
    //#endregion

    //#region ABM
    // Resuelve una lista de nombres de proveedor a sus ids, creando los que no existan.
    // Uso: importacion masiva desde Excel (handoff_repuestos_fases1_2_3.md, Fase 1 PR 1.3).
    // Normaliza (trim + colapso de espacios + uppercase) antes de comparar/crear, mismo motivo
    // que RubrosRepo.ResolverPorNombre. Nota: proveedores no tiene unicidad de nombre en el
    // resto del ABM (a proposito, ver comentario de cabecera del archivo) — si ya existieran
    // dos proveedores con el mismo nombre normalizado, esta resolucion toma uno de los dos de
    // forma no determinista; no introduce el problema, pero tampoco lo corrige.
    // Transaccional en si misma: si la creacion de algun proveedor falla a mitad de lote, se
    // revierte todo el lote.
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
                `SELECT id, nombre FROM proveedores WHERE fechaBaja IS NULL AND nombre IN (${placeholders})`,
                normalizados
            );
            for (const fila of existentes as any[]) {
                resultado.set(fila.nombre, fila.id);
            }

            const faltantes = normalizados.filter(n => !resultado.has(n));
            for (const nombre of faltantes) {
                const [insertado]: any = await connection.query(
                    "INSERT INTO proveedores(nombre) VALUES (?)", [nombre]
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

    // Con deudaInicial (> 0) inserta también el movimiento de apertura del ledger, en la misma
    // transacción: si el movimiento fallara, no puede quedar un proveedor sin su ledger acorde.
    // Sin deudaInicial (o = 0) el proveedor arranca sin movimientos y con saldo 0 — no se agrega
    // fila alguna al ledger para no ensuciarlo con aperturas en cero (documentos/plan_proveedores.md §4.1).
    async Agregar(data:any, auditoria: Auditoria = SIN_AUDITORIA): Promise<string>{
        const connection = await db.getConnection();

        try {
            await connection.beginTransaction();

            const consulta = "INSERT INTO proveedores(nombre, razonSocial, cuit, telefono, email, direccion) VALUES (?, ?, ?, ?, ?, ?)";
            const parametros = [
                data.nombre.toUpperCase(),
                data.razonSocial ? data.razonSocial.toUpperCase() : null,
                data.cuit ?? null,
                data.telefono ?? null,
                data.email ?? null,
                data.direccion ? data.direccion.toUpperCase() : null
            ];

            const [resultado] = await connection.query<ResultSetHeader>(consulta, parametros);
            const idProveedor = resultado.insertId;

            await EventosRepo.Registrar(connection, {
                accion: 'PROVEEDOR_CREAR',
                entidad: 'proveedores',
                entidadId: idProveedor,
                datosDespues: { nombre: parametros[0], razonSocial: parametros[1], cuit: parametros[2] },
                descripcion: `Alta del proveedor ${parametros[0]}`,
                auditoria,
            });

            const deudaInicial = Number(data.deudaInicial ?? 0);
            if (deudaInicial > 0) {
                await ProveedorCuentaRepo.RegistrarMovimiento(connection, {
                    idProveedor,
                    tipo: 'apertura',
                    descripcion: 'Saldo inicial',
                    debe: deudaInicial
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

    async Modificar(data:any, auditoria: Auditoria = SIN_AUDITORIA): Promise<string>{
        const connection = await db.getConnection();

        try {
            await connection.beginTransaction();
            const [antesRows] = await connection.query<any[]>(
                'SELECT id, nombre, razonSocial, cuit FROM proveedores WHERE id = ? FOR UPDATE', [data.id]);

            const consulta = `UPDATE proveedores
                SET nombre = ?, razonSocial = ?, cuit = ?, telefono = ?, email = ?, direccion = ?
                WHERE id = ? `;

            const parametros = [
                data.nombre.toUpperCase(),
                data.razonSocial ? data.razonSocial.toUpperCase() : null,
                data.cuit ?? null,
                data.telefono ?? null,
                data.email ?? null,
                data.direccion ? data.direccion.toUpperCase() : null,
                data.id
            ];
            await connection.query(consulta, parametros);

            if (antesRows[0]) {
                const diff = diffCampos(antesRows[0], { nombre: parametros[0], razonSocial: parametros[1], cuit: parametros[2] }, CAMPOS_AUDITADOS);
                if (diff) {
                    await EventosRepo.Registrar(connection, {
                        accion: 'PROVEEDOR_MODIFICAR',
                        entidad: 'proveedores',
                        entidadId: Number(data.id),
                        datosAntes: diff.antes,
                        datosDespues: diff.despues,
                        descripcion: `Modificación del proveedor ${antesRows[0].nombre}: ${Object.keys(diff.despues).join(', ')}`,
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
            await connection.beginTransaction();

            const [filas] = await connection.query<any[]>("SELECT id, nombre, fechaBaja FROM proveedores WHERE id = ? FOR UPDATE", [id]);
            const proveedor = filas[0];
            if (!proveedor) {
                await connection.rollback();
                throw new AppError(CodigoError.NOT_FOUND, "El proveedor no existe.", 404,
                    { modulo: 'proveedoresRepository.Eliminar', id });
            }
            // Idempotente: ya estaba dado de baja → no cambia nada ni duplica el evento.
            if (proveedor.fechaBaja != null) {
                await connection.commit();
                return "OK";
            }

            // Saldo = el del último movimiento del ledger (misma regla que ProveedorCuentaRepo.ObtenerSaldo).
            const [movs] = await connection.query<any[]>(
                "SELECT saldo FROM proveedor_cuenta_movimientos WHERE idProveedor = ? ORDER BY id DESC LIMIT 1", [id]);
            const saldo = movs.length > 0 ? Math.round(parseFloat(movs[0].saldo) * 100) / 100 : 0;
            if (saldo !== 0) {
                await connection.rollback();
                const detalle = saldo > 0 ? `un saldo de $${saldo}` : `un saldo a favor de $${Math.abs(saldo)}`;
                throw new AppError(CodigoError.PROVEEDOR_CON_SALDO,
                    `No se puede dar de baja a ${proveedor.nombre}: tiene ${detalle} en su cuenta. Dejá la cuenta en $0 antes de darlo de baja.`, 409,
                    { modulo: 'proveedoresRepository.Eliminar', id, saldo });
            }

            // Productos activos asociados: por la tabla multi-proveedor o por el espejo productos.idProveedor.
            const [prods] = await connection.query<any[]>(
                `SELECT COUNT(*) AS n FROM productos pr
                  WHERE pr.fechaBaja IS NULL
                    AND (pr.idProveedor = ? OR EXISTS (SELECT 1 FROM productos_proveedores pp WHERE pp.idProducto = pr.id AND pp.idProveedor = ?))`,
                [id, id]);
            const nProductos = Number(prods[0].n);
            if (nProductos > 0) {
                await connection.rollback();
                throw new AppError(CodigoError.PROVEEDOR_CON_PRODUCTOS,
                    `No se puede dar de baja a ${proveedor.nombre}: tiene ${nProductos} producto(s) asociado(s). Reasignalos o dalos de baja primero.`, 409,
                    { modulo: 'proveedoresRepository.Eliminar', id, nProductos });
            }

            await connection.query("UPDATE proveedores SET fechaBaja = NOW() WHERE id = ?", [id]);

            await EventosRepo.Registrar(connection, {
                accion: 'PROVEEDOR_BAJA',
                entidad: 'proveedores',
                entidadId: Number(id),
                datosAntes: { nombre: proveedor.nombre, saldo },
                descripcion: `Dar de baja proveedor ${proveedor.nombre} (nro ${id})`,
                auditoria,
            });

            await connection.commit();
            return "OK";

        } catch (error:any) {
            // rollback idempotente: si ya se hizo arriba (AppError), este falla en silencio.
            try { await connection.rollback(); } catch { /* ya cerrada */ }
            throw error;
        } finally{
            connection.release();
        }
    }
    //#endregion
}

async function ObtenerQuery(filtros:any,esTotal:boolean):Promise<{query:string, params:any[]}>{
    try {
        let query:string;
        let filtro:string = "";
        let paginado:string = "";

        let count:string = "";
        let endCount:string = "";
        let params:any[] = [];

        filtro += " WHERE p.fechaBaja IS NULL ";
        if (filtros.busqueda != null && filtros.busqueda != ""){
            filtro += " AND p.nombre LIKE ? ";
            params.push("%" + filtros.busqueda + "%");
        }
        if (filtros.idProveedor != null && filtros.idProveedor != 0){
            filtro += " AND p.id = ? ";
            params.push(filtros.idProveedor);
        }
        // Estado de cuenta (mismo criterio que clientes): saldo actual = el del último movimiento del ledger.
        // saldo > 0 = le debemos al proveedor (deuda); < 0 = a favor nuestro; sin movimientos = al día.
        // Ausente, 'todos' o un valor desconocido: sin filtro.
        const saldoActual = "ROUND((SELECT saldo FROM proveedor_cuenta_movimientos WHERE idProveedor = p.id ORDER BY id DESC LIMIT 1), 2)";
        switch (filtros.estadoCuenta) {
            case 'deuda':   filtro += ` AND ${saldoActual} > 0 `; break;
            case 'a_favor': filtro += ` AND ${saldoActual} < 0 `; break;
            case 'al_dia':  filtro += ` AND COALESCE(${saldoActual}, 0) = 0 `; break;
        }

        if (esTotal)
        {
            count = "SELECT COUNT(*) AS total FROM ( ";
            endCount = " ) as subquery";
        }
        else
        {
            if (filtros.tamanioPagina != null){
                paginado = " LIMIT ? OFFSET ? ";
                params.push(filtros.tamanioPagina, (filtros.pagina - 1) * filtros.tamanioPagina);
            }
        }

        // Mismo patrón que clientesRepository.ObtenerQuery: subquery correlacionada por el
        // último movimiento del ledger. saldo > 0 = le debo al proveedor (convención invertida,
        // ver proveedorCuentaRepository.ts) — el front interpreta el signo, acá solo se expone.
        const saldoSelect = !esTotal
            ? `, (SELECT saldo FROM proveedor_cuenta_movimientos WHERE idProveedor = p.id ORDER BY id DESC LIMIT 1) AS saldo`
            : '';

        // Cuenta filas de productos_proveedores (Fase 3, multiproveedor), no productos.idProveedor:
        // esa columna es solo el espejo del principal, subcuenta un producto que tiene a este
        // proveedor como secundario. Se descartan productos con baja lógica (fechaBaja) para no
        // inflar el número con productos que ya no se venden.
        const cantidadProductosSelect = !esTotal
            ? `, (SELECT COUNT(*) FROM productos_proveedores pp
                 INNER JOIN productos pr ON pr.id = pp.idProducto AND pr.fechaBaja IS NULL
                 WHERE pp.idProveedor = p.id) AS cantidadProductos`
            : '';

        query = count +
            " SELECT p.* " + saldoSelect + cantidadProductosSelect +
            " FROM proveedores p" +
            filtro +
            " ORDER BY p.id DESC" +
            paginado +
            endCount;

        return {query, params};

    } catch (error) {
        throw error;
    }
}

export const ProveedoresRepo = new ProveedoresRepository();
