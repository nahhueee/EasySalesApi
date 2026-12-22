import moment from 'moment';
import db from '../db';
import { Producto } from '../models/Producto';
import { ProductoPrecio } from '../models/ProductoPrecio';
import { Auditoria } from '../models/Evento';
import { SIN_AUDITORIA } from '../utils/auditoria';
import { StockRepo } from './stockRepository';
import { EventosRepo } from './eventosRepository';
import { AppError } from '../logger/AppError';
import { CodigoError } from '../logger/CodigosError';

// Fase 3.3: stock en 3 decimales (pesables). Todo cambio de productos.cantidad va por StockRepo.Mover.
const redondear3 = (n: number): number => Math.round((n + Number.EPSILON) * 1000) / 1000;

// Rubro repuestos (handoff_repuestos_fases1_2_3.md, Fase 2 PR 2.2): campos permitidos para
// GET /valores-distintos/:campo. Whitelist explicita, nunca interpolar el parametro de ruta
// directo en el SQL (columna dinamica = riesgo de inyeccion via nombre de columna).
const CAMPOS_VALORES_DISTINTOS: Record<string, string> = {
    marca: 'marca',
    vehiculo: 'vehiculo',
};

// Arma la condicion LIKE para un termino de busqueda sobre una expresion SQL ya envuelta en
// LOWER(). Terminos de 1 caracter (ej. "f" en "agv f150") exigen solo limite de INICIO de
// palabra (espacio antes), no de cierre: un LIKE libre matchearia contra cualquier palabra que
// lo contenga (ej. "exterior" con "x"), pero exigir tambien el espacio de cierre deja sin
// resultados mientras el usuario todavia esta tipeando esa palabra (reporte de cliente
// 2026-09-16, "agv f" sin resultados hasta terminar de escribir la palabra completa). Se
// comparte entre el filtro y el ranking de relevancia de BuscarProductos para que ambos usen
// siempre el mismo criterio.
function ArmarCondicionTermino(campoLower: string, termino: string): { sql: string, param: string } {
    const t = termino.toLowerCase();
    if (t.length === 1) {
        return { sql: `CONCAT(' ', ${campoLower}) LIKE ?`, param: `% ${t}%` };
    }
    return { sql: `${campoLower} LIKE ?`, param: `%${t}%` };
}

// PR 2.3 (handoff_repuestos_fases1_2_3.md): busqueda libre multi-termino sobre
// nombre/codigo/marca/vehiculo/aplicacion. Los campos de repuestos entran siempre al
// CONCAT_WS -- si estan en NULL no aportan nada, asi que no hace falta gatearlos por el
// flag `repuestos` (agregar ese if seria complejidad sin beneficio real).
// NO usar para la rama de codigo exacto (lector de codigo de barras): ese camino tiene
// que seguir siendo `p.codigo = ?`, sin LIKE.
function ArmarFiltroMultiTermino(valor: string): { sql: string, params: string[], terminos: string[] } {
    const terminos = valor.toString().trim().split(/\s+/).filter(t => t.length > 0).slice(0, 6);

    if (terminos.length === 0) {
        return { sql: '', params: [], terminos: [] };
    }

    const campo = "LOWER(CONCAT_WS(' ', p.nombre, p.codigo, p.marca, p.vehiculo, p.aplicacion))";
    const condiciones = terminos.map(t => ArmarCondicionTermino(campo, t));

    return {
        sql: ` AND (${condiciones.map(c => c.sql).join(' AND ')})`,
        params: condiciones.map(c => c.param),
        terminos
    };
}

// Busqueda avanzada (dialogo F4 de new-venta): filtro por UN campo. `multiTermino` = AND de
// terminos con el mismo criterio que la busqueda libre (ArmarCondicionTermino); si no, "contiene"
// sobre todo el texto. Siempre bindeado. `campoLower` es una expresion SQL ya envuelta en LOWER()
// y fija en el codigo (nunca viene del cliente).
function ArmarFiltroCampo(valor: any, campoLower: string, multiTermino: boolean): { sql: string, params: string[] } {
    const texto = (valor ?? '').toString().trim();
    if (texto === '') return { sql: '', params: [] };

    if (!multiTermino) {
        return { sql: ` AND ${campoLower} LIKE ?`, params: [`%${texto.toLowerCase()}%`] };
    }

    const terminos = texto.split(/\s+/).filter(t => t.length > 0).slice(0, 6);
    const condiciones = terminos.map(t => ArmarCondicionTermino(campoLower, t));
    return {
        sql: ` AND (${condiciones.map(c => c.sql).join(' AND ')})`,
        params: condiciones.map(c => c.param)
    };
}

class ProductosRepository{

    //#region OBTENER
    async Obtener(filtros:any){
        const connection = await db.getConnection();

        try {
             //Obtengo la query segun los filtros
            // PR A (handoff_filtros_export_productos_v2.md §4.2): la lista default se resuelve
            // una sola vez y se pasa a las dos queries (proyección de lista y ultimoCambioPrecio).
            const idListaDefault = await GetIdListaDefault(connection);
            let { query: queryRegistros, params: paramsRegistros } = await ObtenerQuery(filtros,false,idListaDefault);
            let { query: queryTotal, params: paramsTotal } = await ObtenerQuery(filtros,true,idListaDefault);

            //Obtengo la lista de registros y el total
            const [rows] = await connection.query(queryRegistros, paramsRegistros);
            const resultado = await connection.query(queryTotal, paramsTotal);

            const productos:Producto[] = [];

            if (Array.isArray(rows)) {
                for (let i = 0; i < rows.length; i++) {
                    const row = rows[i];
                    let producto:Producto = this.CompletarObjeto(row);
                    productos.push(producto);
                  }
            }

            return {total:resultado[0][0].total, registros:productos};

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    CompletarObjeto(row){
        let producto:Producto = new Producto({
            id: row['id'],
            codigo: row['codigo'],
            nombre: row['nombre'],
            cantidad: row['cantidad'],
            costo: row['costo'],
            precio: row['precio'],
            tipoPrecio: row['tipoPrecio'],
            sumarIva: row['sumarIva'],
            redondeo: row['redondeo'],
            porcentaje: row['porcentaje'],
            vencimiento: row['vencimiento'],
            faltante: row['faltante'],
            unidad: row['unidad'],
            imagen: row['imagen'],
            idCategoria: row['idCategoria'],
            soloPrecio: row['soloPrecio'],
            idProveedor: row['idProveedor'],
            marca: row['marca'],
            vehiculo: row['vehiculo'],
            aplicacion: row['aplicacion'],
        });

        // No forman parte del modelo Producto (son de los JOIN a categorias/proveedores, ver
        // ObtenerQuery) — se agregan sueltas para no ensuciar el constructor con campos que no
        // le pertenecen.
        (producto as any).categoriaNombre = row['categoriaNombre'];
        (producto as any).categoriaColor = row['categoriaColor'];
        (producto as any).proveedorNombre = row['proveedorNombre'];
        // PR C1 (handoff_faltantes_pedido_proveedor.md): telefono del proveedor para el
        // subtitulo de grupo del PDF de pedido. Mismo criterio que las anteriores: no forma
        // parte del modelo Producto, se agrega suelta.
        (producto as any).proveedorTelefono = row['proveedorTelefono'];
        // PR A (handoff_filtros_export_productos_v2.md §4.2): proyección de lista. Solo vienen
        // de ObtenerQuery; en las demás consultas que usan CompletarObjeto quedan undefined.
        (producto as any).fallbackPrecio = row['fallbackPrecio'];
        (producto as any).ultimoCambioPrecio = row['ultimoCambioPrecio'];

        return producto;
    }

    //Busca los productos segun lo que digite el usuario
    //en la ventana de nueva venta
    //idLista opcional: si viene y no es la lista default, resuelve el precio contra
    //productos_precios con fallback automatico a productos.precio (Minorista) si el
    //producto no tiene fila en esa lista. Sin idLista (o flag listasPrecios off), el
    //comportamiento es identico al de siempre: sin JOIN, lee productos.precio directo.
    async BuscarProductos(filtro:any){
        const connection = await db.getConnection();

        try {
            const idLista = filtro.idLista ? Number(filtro.idLista) : null;
            // Solo consultamos la lista default si realmente vino un idLista a resolver:
            // sin esto, cada búsqueda (autocomplete/scanner) pagaría un SELECT extra
            // aunque el flag listasPrecios esté off o no se haya mandado idLista.
            const usarLista = idLista != null && idLista !== await GetIdListaDefault(connection);

            const selectPrecio = usarLista ? 'COALESCE(pp.precio, p.precio)' : 'p.precio';
            const join = usarLista ? ' LEFT JOIN productos_precios pp ON pp.idProducto = p.id AND pp.idLista = ? ' : '';

            let consulta = `SELECT p.id, p.codigo, p.nombre, p.costo, ${selectPrecio} AS precio, p.unidad, p.imagen
                             FROM productos p ${join}
                             WHERE p.id <> 1 AND p.soloPrecio = 0 AND p.fechaBaja IS NULL `;
            const params:any[] = usarLista ? [idLista] : [];

            if (filtro.metodo == 'codigo'){
                consulta += ' AND p.codigo = ? ';
                params.push(filtro.valor);
            }

            // Ranking de relevancia (reporte de cliente 2026-09-16): el filtro multi-termino
            // matchea contra nombre/codigo/marca/vehiculo/aplicacion por igual, pero para el
            // autocomplete de venta un match que solo se completa via codigo/marca/vehiculo/
            // aplicacion no deberia empatar con uno que aparece en el nombre del producto.
            // Se agrega un nivel de relevancia (0 = todos los terminos estan en el nombre,
            // 1 = el match depende de otro campo) antes del alfabetico, sin tocar el filtro.
            let ordenPorRelevancia = '';
            if (filtro.metodo == 'nombre'){
                const { sql, params: paramsMultiTermino, terminos } = ArmarFiltroMultiTermino(filtro.valor);
                consulta += sql;
                params.push(...paramsMultiTermino);

                if (terminos.length > 0) {
                    const condicionesNombre = terminos.map(t => ArmarCondicionTermino('LOWER(p.nombre)', t));
                    ordenPorRelevancia = `CASE WHEN (${condicionesNombre.map(c => c.sql).join(' AND ')}) THEN 0 ELSE 1 END, `;
                    params.push(...condicionesNombre.map(c => c.param));
                }
            }

            consulta += ` ORDER BY ${ordenPorRelevancia}p.nombre ASC`;
            const [rows] = await connection.query(consulta, params);

            const productos:Producto[] = [];

            if (Array.isArray(rows)) {
                for (let i = 0; i < rows.length; i++) {
                    const row = rows[i];

                    let producto:Producto = new Producto({
                        id: row['id'],
                        codigo: row['codigo'],
                        nombre: row['nombre'],
                        costo: row['costo'],
                        precio: row['precio'],
                        unidad: row['unidad'],
                        imagen: row['imagen'],
                    });

                    productos.push(producto);
                  }
            }

            return productos;

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ObtenerProductosSoloPrecio(){
        const connection = await db.getConnection();

        try {
            const [rows] = await connection.query('SELECT id, codigo, nombre FROM productos WHERE soloPrecio = 1');
            return [rows][0];

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    //Recalculo batch de precios para renglones ya cargados en una venta (new-venta), al cambiar
    //cliente o lista manualmente. Devuelve, por cada id, el precio resuelto para esa lista y si
    //se uso fallback a Minorista (no hay fila en productos_precios para ese producto+lista).
    //No confundir con ObtenerProductosIds: ese es de uso general (bulk en main-productos) y no
    //conoce listas de precio, mezclarlo hubiese acoplado dos features sin relacion.
    async ResolverPreciosLista(ids:number[], idLista:number){
        const connection = await db.getConnection();

        try {
            if (!ids || ids.length === 0) return [];

            const idListaDefault = await GetIdListaDefault(connection);

            if (idLista === idListaDefault) {
                const [rows] = await connection.query(
                    'SELECT id, precio, false AS fallback FROM productos WHERE id IN (?)', [ids]
                );
                return rows;
            }

            const [rows] = await connection.query(
                `SELECT p.id, COALESCE(pp.precio, p.precio) AS precio, (pp.id IS NULL) AS fallback
                 FROM productos p
                 LEFT JOIN productos_precios pp ON pp.idProducto = p.id AND pp.idLista = ?
                 WHERE p.id IN (?)`,
                [idLista, ids]
            );
            return rows;

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ObtenerProductosIds(ids:number[]){
        const connection = await db.getConnection();

        try {
            const [rows] = await connection.query('SELECT * FROM productos WHERE id IN(?)', [ids]);

            const productos:Producto[] = [];

            if (Array.isArray(rows)) {
                for (let i = 0; i < rows.length; i++) {
                    const row = rows[i];
                    let producto:Producto = this.CompletarObjeto(row);
                    productos.push(producto);
                  }
            }

            return productos;

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }


    async ObtenerUno(id:number){
        const connection = await db.getConnection();

        try {
            const [rows] = await connection.query('SELECT id, codigo, nombre, cantidad, costo, precio, unidad FROM productos WHERE id = ?', [id]);
            let resultado:Producto = new Producto();

            if (Array.isArray(rows)) {
                const row = rows[0];

                resultado = new Producto({
                    id: row['id'],
                    codigo: row['codigo'],
                    cantidad: row['cantidad'],
                    nombre: row['nombre'],
                    costo: row['costo'],
                    precio: row['precio'],
                    unidad: row['unidad'],
                });
            }

            return resultado;

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    // Devuelve el historial de precios de un producto (append-only, más reciente primero)
    async ObtenerHistorial(idProducto: number, idLista?: number): Promise<any[]> {
        const connection = await db.getConnection();

        try {
            let consulta = `
                SELECT pph.id, pph.idProducto, pph.idLista, lp.nombre AS nombreLista,
                       pph.tipoPrecio, pph.porcentaje, pph.costo, pph.sumarIva,
                       pph.precio, pph.redondeo, pph.fecha, pph.idUsuario, pph.origen
                FROM producto_precio_historial pph
                INNER JOIN listas_precio lp ON lp.id = pph.idLista
                WHERE pph.idProducto = ?
            `;
            const params: any[] = [idProducto];

            if (idLista) {
                consulta += ' AND pph.idLista = ?';
                params.push(idLista);
            }

            consulta += ' ORDER BY pph.fecha DESC LIMIT 200';

            const [rows] = await connection.query(consulta, params);
            return Array.isArray(rows) ? rows as any[] : [];

        } catch (error: any) {
            throw error;
        } finally {
            connection.release();
        }
    }

    // Devuelve el último código personalizado usado (excluye barcodes: numérico puro de 8+ dígitos
    // y excluye los códigos 0-9 reservados para solo-precio).
    // Útil como hint en el formulario de alta para que el usuario sepa en qué secuencia está.
    async ObtenerUltimoCodigo(): Promise<string | null> {
        const connection = await db.getConnection();
        try {
            const [rows] = await connection.query(`
                SELECT codigo FROM productos
                WHERE id <> 1
                  AND soloPrecio = 0
                  AND NOT (codigo REGEXP '^[0-9]{8,}$')
                  AND NOT (codigo REGEXP '^[0-9]$')
                ORDER BY id DESC
                LIMIT 1
            `);
            if (Array.isArray(rows) && rows.length > 0) {
                return (rows[0] as any).codigo ?? null;
            }
            return null;
        } catch (error: any) {
            throw error;
        } finally {
            connection.release();
        }
    }

    // Devuelve todas las filas de productos_precios para un producto, incluyendo datos de la lista
    async ObtenerPrecios(idProducto: number): Promise<ProductoPrecio[]> {
        const connection = await db.getConnection();

        try {
            const consulta = `
                SELECT pp.id, pp.idProducto, pp.idLista, lp.nombre AS nombreLista, lp.esDefault,
                       pp.tipoPrecio, pp.costo, pp.precio, pp.porcentaje, pp.redondeo, pp.sumarIva
                FROM productos_precios pp
                INNER JOIN listas_precio lp ON lp.id = pp.idLista AND lp.activa = 1
                WHERE pp.idProducto = ?
                ORDER BY lp.esDefault DESC, lp.id ASC
            `;

            const [rows] = await connection.query(consulta, [idProducto]);
            const precios: ProductoPrecio[] = [];

            if (Array.isArray(rows)) {
                for (const row of rows) {
                    precios.push(new ProductoPrecio(row));
                }
            }

            return precios;

        } catch (error: any) {
            throw error;
        } finally {
            connection.release();
        }
    }
    //#endregion

    // Alimenta el autocomplete de marca/vehiculo en el modal de repuestos (PR 2.2). El campo
    // ya viene whitelisteado desde la ruta, pero se revalida acá tambien por las dudas de que
    // este metodo se llame desde otro lado el dia de mañana.
    async ObtenerValoresDistintos(campo: string): Promise<string[]> {
        const columna = CAMPOS_VALORES_DISTINTOS[campo];
        if (!columna) throw new Error(`Campo no permitido: ${campo}`);

        const connection = await db.getConnection();
        try {
            const [rows] = await connection.query(
                `SELECT DISTINCT ${columna} AS valor FROM productos WHERE ${columna} IS NOT NULL AND ${columna} <> '' AND fechaBaja IS NULL ORDER BY ${columna}`
            );
            return (rows as any[]).map(r => r.valor);
        } catch (error: any) {
            throw error;
        } finally {
            connection.release();
        }
    }

    //#region ABM
    async ValidarCodigo(data:any){
        const connection = await db.getConnection();

        try {
            return await ValidarExistencia(connection, data, false, true);

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    // Chequeo previo (no bloqueante) para el preview de importacion Excel: que codigos del
    // archivo ya existen en la base, en una sola pasada por lotes en vez de un SELECT por fila
    // (handoff_repuestos_fases1_2_3.md, Fase 1 PR 1.2). Devuelve los codigos (uppercase) que
    // ya existen; el llamador decide que hacer (advertencia, no error).
    async ObtenerCodigosExistentes(codigos: string[]): Promise<string[]> {
        const normalizados = Array.from(new Set(
            codigos.map(c => (c ?? '').toString().trim().toUpperCase()).filter(c => c.length > 0)
        ));
        if (normalizados.length === 0) return [];

        const connection = await db.getConnection();
        try {
            const existentes: string[] = [];
            const tamanioLote = 500;
            for (let i = 0; i < normalizados.length; i += tamanioLote) {
                const lote = normalizados.slice(i, i + tamanioLote);
                const placeholders = lote.map(() => '?').join(',');
                const [rows] = await connection.query(
                    `SELECT codigo FROM productos WHERE codigo IN (${placeholders})`,
                    lote
                );
                for (const fila of rows as any[]) existentes.push(fila.codigo);
            }
            return existentes;

        } catch (error: any) {
            throw error;
        } finally {
            connection.release();
        }
    }

    // opciones.sinEvento: lo usa la importación masiva (>UMBRAL_IMPORTACION_RESUMEN), que registra un solo
    // PRODUCTOS_IMPORTAR al final en vez de un PRODUCTO_CREAR por alta.
    async Agregar(data:any, auditoria: Auditoria = SIN_AUDITORIA, opciones: { sinEvento?: boolean } = {}): Promise<string>{
        const connection = await db.getConnection();

        try {
            let existe = await ValidarExistencia(connection, data, false, false);
            if(existe)//Verificamos si ya existe un producto con el mismo codigo
                return "Ya existe un producto con el mismo código.";

            // Fase 3.3: alta + cantidad inicial + movimiento ALTA son una sola unidad.
            await connection.beginTransaction();

            // Determinamos los campos de precio base para el espejo en productos
            // Si vienen precios[], usamos los de la lista default; si no, usamos los campos top-level
            const precioBase = ResolverPrecioBase(data);

            // Alta con varios proveedores (pestaña "Proveedores"): el principal define el espejo
            // productos.idProveedor. Sin la lista (ej. importación Excel) sigue valiendo data.idProveedor.
            const proveedores: any[] = Array.isArray(data.proveedores) ? data.proveedores : [];
            const principal = proveedores.find(p => p.esPrincipal) ?? proveedores[0];
            const idProveedor = principal ? principal.idProveedor : (data.idProveedor || null);

            const consulta = `INSERT INTO productos(codigo,nombre,cantidad,tipoPrecio,sumarIva,costo,precio,redondeo,porcentaje,faltante,vencimiento,unidad,imagen,soloPrecio,idCategoria,idProveedor,marca,vehiculo,aplicacion)
                              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

            const parametros = [data.codigo.toUpperCase(),
                                data.nombre.toUpperCase(),
                                0, // Fase 3.3: la cantidad inicial entra por StockRepo.Mover (motivo ALTA)
                                
                                precioBase.tipoPrecio,
                                precioBase.sumarIva ? 1 : 0,
                                precioBase.costo,
                                precioBase.precio,
                                precioBase.redondeo,
                                precioBase.porcentaje,
                                data.faltante,
                                data.vencimiento ? moment(data.vencimiento).format('YYYY-MM-DD'): null,
                                data.unidad,
                                data.imagen,
                                data.soloPrecio ? 1 : 0,
                                data.idCategoria || null,
                                idProveedor,
                                // Rubro repuestos (Fase 2 PR 2.1) - texto libre, null cuando no aplica.
                                data.marca || null,
                                data.vehiculo || null,
                                data.aplicacion || null];

            const [result]: any = await connection.query(consulta, parametros);
            const idProducto = result.insertId;

            // productos_proveedores: hasta ahora el alta escribia SOLO el espejo
            // productos.idProveedor y nunca creaba la fila en la tabla nueva, asi que el tab
            // "Proveedores" salia vacio en todo producto creado despues del backfill de la
            // migracion 20260908120000 (226 productos huerfanos en la base del cliente).
            if (principal) {
                for (const p of proveedores) {
                    await connection.query(
                        `INSERT INTO productos_proveedores (idProducto, idProveedor, codigoProveedor, costo, esPrincipal, fechaActualizacion)
                         VALUES (?, ?, ?, ?, ?, NOW())`,
                        [idProducto, p.idProveedor, p.codigoProveedor || null, p.costo ?? null, p === principal ? 1 : 0]);
                }
            } else {
                await SincronizarProveedorPrincipal(connection, idProducto, idProveedor, precioBase.costo ?? null);
            }

            // Upsert en productos_precios
            await UpsertPreciosProducto(connection, idProducto, data);

            // Historial de precios (append-only, captura server-side)
            const preciosHistorial = data.precios && data.precios.length > 0
                ? data.precios
                : [{ idLista: await GetIdListaDefault(connection), tipoPrecio: data.tipoPrecio ?? '$', costo: data.costo ?? 0, precio: data.precio ?? 0, porcentaje: data.porcentaje ?? null, redondeo: data.redondeo ?? 0, sumarIva: data.sumarIva ?? false }];
            await InsertarHistorialPrecios(connection, idProducto, preciosHistorial, Number(data.idUsuario) || 0, 'ALTA');

            // Cantidad inicial: si es 0 (o el producto no maneja stock) no hay movimiento.
            const cantidadInicial = Number(data.cantidad);
            if (Number.isFinite(cantidadInicial) && redondear3(cantidadInicial) !== 0) {
                await StockRepo.Mover(connection, {
                    idProducto, delta: cantidadInicial, motivo: 'ALTA', auditoria,
                    observacion: data.observacionStock ?? null,
                });
            }

            // handoff_fase3_5_de §3.1: el alta del producto (y su stock inicial) queda en la auditoría general.
            if (!opciones.sinEvento) {
                const codigo = data.codigo.toUpperCase();
                const nombre = data.nombre.toUpperCase();
                await EventosRepo.Registrar(connection, {
                    accion: 'PRODUCTO_CREAR',
                    entidad: 'productos',
                    entidadId: idProducto,
                    datosDespues: {
                        codigo, nombre,
                        precio: precioBase.precio ?? null,
                        cantidad: Number.isFinite(cantidadInicial) ? cantidadInicial : 0,
                    },
                    descripcion: `Alta del producto ${codigo} - ${nombre}`,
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

    async Modificar(data:any, auditoria: Auditoria = SIN_AUDITORIA): Promise<string>{
        const connection = await db.getConnection();

        try {
            let existe = await ValidarExistencia(connection, data, true, false);
            if(existe)//Verificamos si ya existe un producto con el mismo codigo
                return "Ya existe un producto con el mismo código.";

            // Fase 3.3: edición + ajuste de stock + evento son una sola unidad.
            await connection.beginTransaction();

            // Determinamos los campos de precio base para el espejo en productos
            const precioBase = ResolverPrecioBase(data);

            // Reactivacion de un producto dado de baja (flujo del addmod al reusar su codigo).
            // Solo cuenta si realmente esta de baja; se limpia en el mismo UPDATE (atomico).
            let reactivar = false;
            if (data.reactivar === true) {
                const [bajaRows] = await connection.query<any[]>(
                    "SELECT fechaBaja FROM productos WHERE id = ?", [data.id]
                );
                reactivar = bajaRows[0]?.fechaBaja != null;
            }

            const consulta = `UPDATE productos SET
                                codigo = ?,
                                nombre = ?,
                                tipoPrecio = ?,
                                sumarIva = ?,
                                costo = ?,
                                precio = ?,
                                redondeo = ?,
                                porcentaje = ?,
                                faltante = ?,
                                vencimiento = ?,
                                unidad = ?,
                                imagen = ?,
                                soloPrecio = ?,
                                idCategoria = ?,
                                idProveedor = ?,
                                marca = ?,
                                vehiculo = ?,
                                aplicacion = ?,
                                fechaBaja = CASE WHEN ? = 1 THEN NULL ELSE fechaBaja END
                                WHERE id = ?`;

            const parametros = [data.codigo.toUpperCase(),
                                data.nombre.toUpperCase(),
                                precioBase.tipoPrecio,
                                precioBase.sumarIva ? 1 : 0,
                                precioBase.costo,
                                precioBase.precio,
                                precioBase.redondeo,
                                precioBase.porcentaje,
                                data.faltante,
                                data.vencimiento ? moment(data.vencimiento).format('YYYY-MM-DD'): null,
                                data.unidad,
                                data.imagen,
                                data.soloPrecio ? 1 : 0,
                                data.idCategoria || null,
                                data.idProveedor || null,
                                // Rubro repuestos (Fase 2 PR 2.1) - texto libre, null cuando no aplica.
                                data.marca || null,
                                data.vehiculo || null,
                                data.aplicacion || null,
                                reactivar ? 1 : 0,
                                data.id];

            await connection.query(consulta, parametros);

            // Fase 3.3: el UPDATE ya NO escribe `cantidad` (antes la pisaba con el valor del modal y
            // perdía las ventas hechas entre que se abrió y se guardó). El stock solo cambia si el
            // usuario lo tocó a propósito, y siempre como delta contra el valor ACTUAL de la base.
            //  - cantidadOriginal == cantidad  → no tocó el stock: nada.
            //  - cantidadOriginal != cantidad  → conteo físico: AJUSTE hasta el número tipeado.
            //  - sin cantidadOriginal (front viejo / Excel) → camino del ajuste, con observación.
            const cantidadNueva = Number(data.cantidad);
            const tieneOriginal = data.cantidadOriginal !== undefined && data.cantidadOriginal !== null;
            const sinCambioDeStock = tieneOriginal && redondear3(Number(data.cantidadOriginal)) === redondear3(cantidadNueva);
            if (data.cantidad !== undefined && data.cantidad !== null && Number.isFinite(cantidadNueva) && !sinCambioDeStock) {
                const [stockRows] = await connection.query<any[]>(
                    "SELECT cantidad FROM productos WHERE id = ? FOR UPDATE", [data.id]
                );
                const actual = Number(stockRows[0]?.cantidad ?? 0);
                const delta = redondear3(cantidadNueva - actual);
                if (delta !== 0) {
                    const mov = await StockRepo.Mover(connection, {
                        idProducto: data.id, delta, motivo: 'AJUSTE', auditoria,
                        observacion: tieneOriginal ? null
                            : (data.observacionStock ?? 'edición de producto (versión anterior del sistema)'),
                    });
                    if (mov.aplicado) {
                        await EventosRepo.Registrar(connection, {
                            accion: 'STOCK_AJUSTE',
                            entidad: 'productos',
                            entidadId: Number(data.id),
                            datosAntes: { cantidad: actual },
                            datosDespues: { cantidad: mov.cantidadResultante },
                            descripcion: `Ajuste de stock de ${data.nombre.toUpperCase()}: ${actual} a ${mov.cantidadResultante}`,
                            auditoria,
                        });
                    }
                }
            }

            // El UPDATE de arriba ya movio el espejo productos.idProveedor, asi que esPrincipal
            // tiene que seguirlo o quedan desincronizados. Camino real de esta linea hoy: la
            // reimportacion de productos por Excel (/actualizar-varios con accion ACTUALIZAR),
            // que puede traer otro proveedor -- desde la UI el select ya no existe y el tab
            // mantiene las dos cosas por su cuenta.
            await SincronizarProveedorPrincipal(connection, data.id, data.idProveedor || null, precioBase.costo ?? null);

            // Upsert en productos_precios (si vienen precios[])
            if (data.precios && Array.isArray(data.precios) && data.precios.length > 0) {
                // Leer ANTES del upsert — después la BD ya tiene los valores nuevos y la comparación da vacío
                const preciosCambiados = await FiltrarPreciosCambiados(connection, data.id, data.precios);
                await UpsertPreciosProducto(connection, data.id, data);
                if (preciosCambiados.length > 0) {
                    await InsertarHistorialPrecios(connection, data.id, preciosCambiados, Number(data.idUsuario) || 0, 'EDICION');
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
            // VARIOS. Protegido por codigo de negocio (§12.7), no por id — a diferencia de
            // Consumidor Final en clientes, acá no hay un id fijo verificado.
            const [productoRows] = await connection.query<any[]>(
                "SELECT codigo, nombre FROM productos WHERE id = ?", [id]
            );
            if (productoRows[0]?.codigo === '*') {
                return "PROTEGIDO";
            }
            const productoAntes = { codigo: productoRows[0]?.codigo ?? null, nombre: productoRows[0]?.nombre ?? null };

            // Borrado físico solo si el producto no aparece en ninguna tabla que lo
            // referencia. Si aparece en al menos una → baja lógica (preserva trazabilidad).
            // productos_precios y productos_proveedores son configuración propia del
            // producto, no historial: no cuentan como referencia, se borran junto con él.
            const [refs] = await connection.query<any[]>(
                `SELECT EXISTS(
                    SELECT 1 FROM ventas_detalle WHERE idProducto = ?
                    UNION ALL
                    SELECT 1 FROM producto_precio_historial WHERE idProducto = ?
                    UNION ALL
                    SELECT 1 FROM presupuestos_detalle WHERE idProducto = ?
                    UNION ALL
                    SELECT 1 FROM pedidos_detalle WHERE idProducto = ?
                    UNION ALL
                    SELECT 1 FROM notas_credito_detalle WHERE idProducto = ?
                    UNION ALL
                    SELECT 1 FROM importaciones_costos_detalle WHERE idProducto = ?
                    UNION ALL
                    -- Fase 3.3: solo ALTA y SALDO_INICIAL se borran con el producto; cualquier otro
                    -- movimiento (venta, anulación, NC, ajuste, ingreso) es historia que se preserva.
                    SELECT 1 FROM productos_movimientos WHERE idProducto = ? AND motivo NOT IN ('ALTA', 'SALDO_INICIAL')
                ) AS tieneReferencias`,
                [id, id, id, id, id, id, id]
            );

            if (refs[0].tieneReferencias) {
                // handoff_fase3_5_de §3.1: la baja lógica y su evento van en la misma transacción.
                await connection.beginTransaction();
                await connection.query("UPDATE productos SET fechaBaja = NOW() WHERE id = ?", [id]);
                await EventosRepo.Registrar(connection, {
                    accion: 'PRODUCTO_BAJA',
                    entidad: 'productos',
                    entidadId: Number(id),
                    datosAntes: productoAntes,
                    descripcion: `Baja del producto ${productoAntes.codigo} - ${productoAntes.nombre}`,
                    auditoria,
                });
                await connection.commit();
                return "BAJA";
            }

            //Iniciamos una transaccion: si el DELETE de productos falla por alguna FK que no
            //hayamos previsto, los DELETE de productos_precios/productos_proveedores de abajo
            //no deben quedar aplicados a mitad de camino.
            await connection.beginTransaction();

            // Eliminar precios asociados primero (FK)
            await connection.query("DELETE FROM productos_precios WHERE idProducto = ?", [id]);
            // productos_proveedores tambien tiene FK a productos sin ON DELETE (RESTRICT por
            // default). Antes casi nunca habia filas y el borrado fisico pasaba de casualidad;
            // ahora que el alta siempre crea la relacion, sin este DELETE el borrado falla.
            await connection.query("DELETE FROM productos_proveedores WHERE idProducto = ?", [id]);
            // Fase 3.3: acá solo pueden quedar ALTA / SALDO_INICIAL (el resto cuenta como referencia arriba).
            await connection.query("DELETE FROM productos_movimientos WHERE idProducto = ?", [id]);
            await connection.query("DELETE FROM productos WHERE id = ?", [id]);

            if (productoRows[0]) {
                await EventosRepo.Registrar(connection, {
                    accion: 'PRODUCTO_ELIMINAR',
                    entidad: 'productos',
                    entidadId: Number(id),
                    datosAntes: productoAntes,
                    descripcion: `Se eliminó el producto ${productoAntes.codigo} - ${productoAntes.nombre}`,
                    auditoria,
                });
            }

            //Mandamos la transaccion
            await connection.commit();


            return "OK";

        } catch (error:any) {
            //Si ocurre un error volvemos todo para atras
            await connection.rollback();
            throw error;
        } finally{
            connection.release();
        }
    }

    /**
     * Fase 3.3: acepta `{ idProducto, delta }` (cuánto se suma; contrato nuevo). Compatibilidad
     * transitoria con el contrato viejo `{ idProducto, cant }` (total absoluto calculado en el front):
     * se convierte a delta contra el valor actual de la base y se registra con observación.
     */
    async AniadirCantidad(data:any, auditoria: Auditoria = SIN_AUDITORIA): Promise<string>{
        const connection = await db.getConnection();

        try {
            await connection.beginTransaction();

            const [rows] = await connection.query<any[]>(
                "SELECT nombre, cantidad FROM productos WHERE id = ? FOR UPDATE", [data.idProducto]
            );
            if (!rows[0]) throw new Error(`El producto ${data.idProducto} no existe.`);
            const actual = Number(rows[0].cantidad ?? 0);

            let delta: number;
            let observacion: string | null = data.observacionStock ?? null;
            if (data.delta !== undefined && data.delta !== null) {
                delta = redondear3(Number(data.delta));
            } else if (data.cant !== undefined && data.cant !== null) {
                delta = redondear3(Number(data.cant) - actual);
                observacion = observacion ?? 'ingreso de stock (versión anterior del sistema)';
            } else {
                throw new Error('Falta indicar la cantidad a añadir (delta).');
            }
            if (!Number.isFinite(delta)) throw new Error('La cantidad a añadir no es un número válido.');

            if (delta !== 0) {
                const mov = await StockRepo.Mover(connection, {
                    idProducto: data.idProducto, delta, motivo: 'INGRESO', auditoria, observacion,
                });
                if (mov.aplicado) {
                    await EventosRepo.Registrar(connection, {
                        accion: 'STOCK_INGRESO',
                        entidad: 'productos',
                        entidadId: Number(data.idProducto),
                        datosAntes: { cantidad: actual },
                        datosDespues: { cantidad: mov.cantidadResultante, delta },
                        descripcion: `Ingreso de stock de ${rows[0].nombre}: ${delta > 0 ? '+' : ''}${delta} (${actual} a ${mov.cantidadResultante})`,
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

    async ActualizarFaltante(data:any): Promise<string>{
        const connection = await db.getConnection();

        try {
            const consulta = `UPDATE productos SET
                              faltante = ?
                              WHERE id = ?`;

            const parametros = [data.faltante, data.idProducto];

            await connection.query(consulta, parametros);
            return "OK";

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    //Relacionar un producto a una categoría con un solo click desde el modal de categorías —
    //update puntual, no pasa por Modificar() para no tener que mandar precios/costo/etc.
    //Fase 3.5: "sin categoría" es NULL (antes 0). idCategoria tiene FK a categorias, y 0 no existe ahí.
    async AsignarCategoria(data:any): Promise<string>{
        const connection = await db.getConnection();

        try {
            const consulta = `UPDATE productos SET
                              idCategoria = ?
                              WHERE id = ?`;

            const parametros = [data.idCategoria || null, data.idProducto];

            await connection.query(consulta, parametros);
            return "OK";

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    // Relacionar un producto a un proveedor desde el modal de proveedores (Fase 4, PR 8) —
    // espejo de AsignarCategoria. Desde la Fase 3.5 las dos columnas tienen FK real y "sin asignar" es NULL
    // en ambas (antes idCategoria usaba 0; ver migración 20260817120000_productos_id_proveedor.js).
    async AsignarProveedor(data:any): Promise<string>{
        const connection = await db.getConnection();

        try {
            const consulta = `UPDATE productos SET
                              idProveedor = ?
                              WHERE id = ?`;

            const parametros = [data.idProveedor || null, data.idProducto];

            await connection.query(consulta, parametros);
            return "OK";

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ActualizarVencimiento(data:any): Promise<string>{
        const connection = await db.getConnection();

        try {
            const consulta = `UPDATE productos SET
                              vencimiento = ?
                              WHERE id = ?`;

            const parametros = [data.vencimiento ? moment(data.vencimiento).format('YYYY-MM-DD'): null, data.idProducto];

            await connection.query(consulta, parametros);
            return "OK";

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }


    async ActualizarImagen(data:any): Promise<string>{
        const connection = await db.getConnection();
        try {
            const consulta = `UPDATE productos SET
                              imagen = ?
                              WHERE id = ?`;

            const parametros = [data.imagen, data.idProducto];

            await connection.query(consulta, parametros);
            return "OK";

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async VerificarYObtener(parametro:any){
        const connection = await db.getConnection();

        try {
            const existe = await ValidarExistencia(connection, {codigo:parametro.cod}, false, false);
            let producto: Producto = new Producto();

            let baja = false;

            if(existe){
                // SELECT * + CompletarObjeto: mismo mapeo que el listado (Obtener), para que el
                // addmod reciba categoria, proveedor y datos de repuesto completos. Antes esto
                // tenia su propia lista de columnas y quedaba desfasada (el modal pisaba esos
                // campos al guardar). Si hubiera mas de una fila con el codigo, se prefiere la
                // activa sobre la dada de baja.
                let consulta = " SELECT * FROM productos WHERE codigo = ? " +
                               " ORDER BY (fechaBaja IS NULL) DESC, id DESC LIMIT 1 ";

                const rows = await connection.query(consulta, parametro.cod);
                producto = this.CompletarObjeto(rows[0][0]);
                // El front decide el flujo: activo -> "traer para modificar"; baja -> reactivar.
                baja = rows[0][0].fechaBaja != null;
            }

            return {existe, baja, producto}

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }
    //#endregion

    //#region ACTUALIZAR PRECIOS
    // Un producto por llamada (lo usaban las terminales con el front anterior al lote). handoff_fase3_5_de §3.2:
    // ahora es atómico (precio + espejo + historial en una transacción), pero NO registra evento: el cambio masivo
    // auditado es ActualizarPreciosLote.
    async ActualizarPrecioPorcentaje(data:any): Promise<string>{
        return this.ActualizarUnPrecio('%', data);
    }

    async ActualizarPrecioFijo(data:any): Promise<string>{
        return this.ActualizarUnPrecio('$', data);
    }

    private async ActualizarUnPrecio(tipo:'%'|'$', data:any): Promise<string>{
        const connection = await db.getConnection();

        try {
            await connection.beginTransaction();
            await AplicarPrecioProducto(connection, tipo, data, data.idLista ?? await GetIdListaDefault(connection));
            await connection.commit();
            return "OK";

        } catch (error:any) {
            await connection.rollback();
            throw error;
        } finally{
            connection.release();
        }
    }

    // Cambio masivo de precios (handoff_fase3_5_de §3.2 y §7.1). El front calcula los precios nuevos y los manda
    // todos juntos: una transacción para el lote entero (si falla uno no cambia ninguno) y UN solo evento. El detalle
    // por producto queda en producto_precio_historial (origen CAMBIO_MASIVO), no se duplica en el evento.
    async ActualizarPreciosLote(data:any, auditoria: Auditoria = SIN_AUDITORIA): Promise<string>{
        const productos = data?.productos;
        if (!Array.isArray(productos) || productos.length === 0) {
            throw new AppError(CodigoError.VALIDACION, "No hay productos para actualizar.", 400, { modulo: 'productosRepository.ActualizarPreciosLote' });
        }
        const tipo = data.tipoPrecio;
        if (tipo !== '%' && tipo !== '$') {
            throw new AppError(CodigoError.VALIDACION, "El tipo de precio tiene que ser '%' o '$'.", 400, { modulo: 'productosRepository.ActualizarPreciosLote' });
        }

        const connection = await db.getConnection();
        try {
            await connection.beginTransaction();

            const idLista = data.idLista ?? await GetIdListaDefault(connection);
            const idUsuario = Number(auditoria.usuarioId) || Number(data.idUsuario) || 0;
            for (const p of productos) {
                await AplicarPrecioProducto(connection, tipo, { ...p, idUsuario }, idLista);
            }

            const filtro = data.filtro && typeof data.filtro === 'object' ? data.filtro : null;
            const detalleFiltro = filtro?.descripcion ? ` (${String(filtro.descripcion).slice(0, 80)})` : '';
            await EventosRepo.Registrar(connection, {
                accion: 'PRECIOS_ACTUALIZAR_MASIVO',
                entidad: 'productos',
                entidadId: null,
                datosDespues: { tipoPrecio: tipo, valor: data.valor ?? null, idLista, filtro, cantidadProductos: productos.length },
                descripcion: `Precios de ${productos.length} producto(s) actualizados (${tipo === '%' ? 'por porcentaje' : 'valor fijo'})${detalleFiltro}`,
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

    // Resumen de una importación grande (más de UMBRAL_IMPORTACION_RESUMEN productos en el lote): un solo evento
    // con la cantidad y el rango de ids en vez de un PRODUCTO_CREAR por alta (handoff_fase3_5_de §3.1 y §7.3).
    async RegistrarResumenImportacion(resumen: { insertados:number, actualizados:number, accion:string, codigosInsertados:string[] }, auditoria: Auditoria = SIN_AUDITORIA): Promise<void>{
        const connection = await db.getConnection();
        try {
            await connection.beginTransaction();

            let rangoIds: { desde:number, hasta:number } | null = null;
            if (resumen.codigosInsertados.length > 0) {
                const [rango] = await connection.query<any[]>(
                    "SELECT MIN(id) AS desde, MAX(id) AS hasta FROM productos WHERE codigo IN (?)", [resumen.codigosInsertados]);
                if (rango[0]?.desde != null) rangoIds = { desde: Number(rango[0].desde), hasta: Number(rango[0].hasta) };
            }

            await EventosRepo.Registrar(connection, {
                accion: 'PRODUCTOS_IMPORTAR',
                entidad: 'productos',
                entidadId: null,
                datosDespues: { insertados: resumen.insertados, actualizados: resumen.actualizados, accion: resumen.accion ?? null, rangoIds },
                descripcion: `Importación desde Excel: ${resumen.insertados} producto(s) nuevo(s), ${resumen.actualizados} actualizado(s)`,
                auditoria,
            });

            await connection.commit();
        } catch (error:any) {
            await connection.rollback();
            throw error;
        } finally{
            connection.release();
        }
    }
    //#endregion
}

// Aplica el precio nuevo de UN producto en la conexión recibida (upsert en productos_precios, espejo a productos si es
// la lista default e historial). No abre ni cierra transacción: la maneja el que llama (por producto o por lote).
async function AplicarPrecioProducto(connection:any, tipo:'%'|'$', data:any, idLista:number): Promise<void> {
    const esPorcentaje = tipo === '%';

    await UpsertUnPrecio(connection, {
        idProducto: data.id,
        idLista,
        tipoPrecio: tipo,
        costo:      data.costo,
        precio:     data.precio,
        redondeo:   esPorcentaje ? data.redondeo : 0,
        porcentaje: esPorcentaje ? data.porcentaje : null,
        sumarIva:   data.sumarIva,
    });

    if (await EsListaDefault(connection, idLista)) {
        if (esPorcentaje) {
            await connection.query(
                `UPDATE productos SET costo=?, precio=?, redondeo=?, porcentaje=?, tipoPrecio='%', sumarIva=? WHERE id=?`,
                [data.costo, data.precio, data.redondeo, data.porcentaje, data.sumarIva ? 1 : 0, data.id]
            );
        } else {
            await connection.query(
                `UPDATE productos SET costo=?, precio=?, tipoPrecio='$', sumarIva=? WHERE id=?`,
                [data.costo, data.precio, data.sumarIva ? 1 : 0, data.id]
            );
        }
    }

    // Historial de precios (append-only, captura server-side)
    await InsertarHistorialPrecios(connection, data.id, [{
        idLista,
        tipoPrecio: tipo,
        costo:      data.costo      ?? 0,
        precio:     data.precio     ?? 0,
        porcentaje: esPorcentaje ? (data.porcentaje ?? null) : null,
        redondeo:   esPorcentaje ? (data.redondeo ?? 0) : 0,
        sumarIva:   data.sumarIva   ?? false,
    }], Number(data.idUsuario) || 0, 'CAMBIO_MASIVO');
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers privados
// (Los que llevan `export` los reusa importacionCostosRepository.ts -- ver
//  documentos/handoff_importacion_precios_proveedor.md -- para no duplicar la lógica de
//  upsert de precios / historial / lista default.)
// ─────────────────────────────────────────────────────────────────────────────

// Obtiene el idLista default desde la DB
export async function GetIdListaDefault(connection): Promise<number> {
    const [rows] = await connection.query(
        'SELECT id FROM listas_precio WHERE esDefault = 1 LIMIT 1'
    );
    if (Array.isArray(rows) && rows.length > 0) return (rows[0] as any).id;
    throw new Error('No se encontró la lista de precios por defecto.');
}

// Verifica si una lista es la default
export async function EsListaDefault(connection, idLista: number): Promise<boolean> {
    const [rows] = await connection.query(
        'SELECT esDefault FROM listas_precio WHERE id = ?', [idLista]
    );
    if (Array.isArray(rows) && rows.length > 0) return !!(rows[0] as any).esDefault;
    return false;
}

// Upsert de un único precio en productos_precios
export async function UpsertUnPrecio(connection, p: {
    idProducto: number; idLista: number; tipoPrecio: string;
    costo: number; precio: number; redondeo: number;
    porcentaje: number | null; sumarIva: boolean;
}): Promise<void> {
    await connection.query(`
        INSERT INTO productos_precios (idProducto, idLista, tipoPrecio, costo, precio, redondeo, porcentaje, sumarIva)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
            tipoPrecio = VALUES(tipoPrecio),
            costo      = VALUES(costo),
            precio     = VALUES(precio),
            redondeo   = VALUES(redondeo),
            porcentaje = VALUES(porcentaje),
            sumarIva   = VALUES(sumarIva)
    `, [
        p.idProducto, p.idLista, p.tipoPrecio,
        p.costo, p.precio, p.redondeo,
        p.porcentaje ?? null,
        p.sumarIva ? 1 : 0,
    ]);
}

// Upsert masivo: procesa data.precios[] o fallback a campos top-level con lista default
// Mantiene productos_proveedores en linea con el espejo productos.idProveedor. Se llama
// DESPUES de escribir el espejo, y su unico trabajo es que esPrincipal apunte a lo mismo:
// el invariante "esPrincipal y productos.idProveedor se escriben siempre juntos" ya estaba
// establecido en productosProveedoresRepository.ts, pero este repositorio no lo cumplia
// porque directamente no conocia la tabla.
//
// idProveedor null no borra nada: significa "no vino informacion", no "sacale los
// proveedores". Quitar una relacion es responsabilidad exclusiva del tab.
//
// costo solo se usa al CREAR la relacion (es el unico costo conocido en ese momento). Si la
// relacion ya existia no se pisa: ese valor lo manejan el tab y la importacion de precios.
// codigoProveedor queda NULL: no sabemos con que codigo identifica la pieza ese proveedor.
// La importacion de precios lo completa cuando matchea por codigo propio (nivel 2).
async function SincronizarProveedorPrincipal(connection, idProducto: number, idProveedor: number | null, costo: number | null): Promise<void> {
    if (!idProveedor) return;

    const [filas] = await connection.query(
        'SELECT idProveedor FROM productos_proveedores WHERE idProducto = ?', [idProducto]
    );
    const yaExistia = (filas as any[]).some(f => Number(f.idProveedor) === Number(idProveedor));

    if (!yaExistia) {
        await connection.query(`
            INSERT INTO productos_proveedores (idProducto, idProveedor, codigoProveedor, costo, esPrincipal, fechaActualizacion)
            VALUES (?, ?, NULL, ?, 0, NOW())
        `, [idProducto, idProveedor, costo]);
    }

    await connection.query('UPDATE productos_proveedores SET esPrincipal = 0 WHERE idProducto = ?', [idProducto]);
    await connection.query(
        'UPDATE productos_proveedores SET esPrincipal = 1, fechaActualizacion = NOW() WHERE idProducto = ? AND idProveedor = ?',
        [idProducto, idProveedor]
    );
}

async function UpsertPreciosProducto(connection, idProducto: number, data: any): Promise<void> {
    if (data.precios && Array.isArray(data.precios) && data.precios.length > 0) {
        // Nuevo flujo multi-precio: el front envía cada lista explícitamente
        for (const p of data.precios) {
            await UpsertUnPrecio(connection, {
                idProducto,
                idLista:    p.idLista,
                tipoPrecio: p.tipoPrecio ?? '$',
                costo:      p.costo      ?? 0,
                precio:     p.precio     ?? 0,
                redondeo:   p.redondeo   ?? 0,
                porcentaje: p.porcentaje ?? null,
                sumarIva:   p.sumarIva   ?? false,
            });
        }
    } else {
        // Fallback (importación Excel o front viejo): usar campos top-level → lista default
        const idLista = await GetIdListaDefault(connection);
        await UpsertUnPrecio(connection, {
            idProducto,
            idLista,
            tipoPrecio: data.tipoPrecio ?? '$',
            costo:      data.costo      ?? 0,
            precio:     data.precio     ?? 0,
            redondeo:   data.redondeo   ?? 0,
            porcentaje: data.porcentaje ?? null,
            sumarIva:   data.sumarIva   ?? false,
        });
    }
}

// Resuelve los campos de precio que van al espejo en productos
// Si vienen precios[], toma el de la lista default; si no, usa campos top-level
function ResolverPrecioBase(data: any): any {
    if (data.precios && Array.isArray(data.precios) && data.precios.length > 0) {
        // Busca la lista marcada como esDefault o toma la primera
        const def = data.precios.find((p: any) => p.esDefault) ?? data.precios[0];
        return {
            tipoPrecio: def.tipoPrecio ?? '$',
            costo:      def.costo      ?? 0,
            precio:     def.precio     ?? 0,
            redondeo:   def.redondeo   ?? 0,
            porcentaje: def.porcentaje ?? null,
            sumarIva:   def.sumarIva   ?? false,
        };
    }
    // Fallback: campos top-level (comportamiento original)
    return {
        tipoPrecio: data.tipoPrecio,
        costo:      data.costo,
        precio:     data.precio,
        redondeo:   data.redondeo,
        porcentaje: data.porcentaje,
        sumarIva:   data.sumarIva,
    };
}

// Columnas habilitadas para ORDER BY. No se puede parametrizar un nombre de
// columna con "?" — se valida contra esta allowlist en vez de concatenar
// filtros.orden directo (ver Lote 3, Fase 2 de seguridad).
const COLUMNAS_ORDEN: Record<string, string> = {
    id: 'id', nombre: 'nombre', codigo: 'codigo', cantidad: 'cantidad',
    costo: 'costo', precio: 'precio', vencimiento: 'vencimiento', faltante: 'faltante',
};

// Número finito o null (campos numéricos nuevos del filtro de productos, PR A).
function NumeroONull(v:any): number | null {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

// 'YYYY-MM-DD' válida o null: un formato inválido se ignora (no 500), §4.1 del handoff.
function FechaONull(v:any): string | null {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
    return moment(v, 'YYYY-MM-DD', true).isValid() ? v : null;
}

async function ObtenerQuery(filtros:any,esTotal:boolean,idListaDefault:number):Promise<{query:string, params:any[]}>{
    try {
        //#region VARIABLES
        let query:string;
        let filtro:string = "";
        let orden:string = "";
        let paginado:string = "";

        let count:string = "";
        let endCount:string = "";
        let params:any[] = [];
        //#endregion

        // #region FILTROS
        if (filtros.busqueda != null && filtros.busqueda != "") {
            switch (filtros.tipoBusqueda) {
                case 'ambos':
                case 'descripcion': {
                    // PR 2.3: mismo criterio multi-termino en los dos casos de texto libre.
                    // 'codigo' abajo queda intacto (busqueda exacta, no LIKE).
                    const { sql, params: paramsMultiTermino } = ArmarFiltroMultiTermino(filtros.busqueda);
                    filtro += sql;
                    params.push(...paramsMultiTermino);
                    break;
                }
                case 'codigo':
                    filtro += " AND p.codigo = ?";
                    params.push(filtros.busqueda);
                    break;
            }
        }

        // Busqueda avanzada (dialogo F4 de new-venta): filtros por campo, se combinan por AND
        // entre si y con los de arriba. No tocan `busqueda`/`tipoBusqueda`, asi que el resto de
        // las pantallas se comportan igual. Los de repuestos (marca/vehiculo/aplicacion) no se
        // gatean por el flag: en un comercio sin repuestos el front nunca los manda.
        const camposAvanzados: Array<[any, string, boolean]> = [
            [filtros.codigo,     "LOWER(p.codigo)",     false],
            [filtros.nombre,     "LOWER(p.nombre)",     true],
            [filtros.marca,      "LOWER(p.marca)",      false],
            [filtros.categoria,  "LOWER(c.nombre)",     false],
            [filtros.vehiculo,   "LOWER(p.vehiculo)",   true],
            [filtros.aplicacion, "LOWER(p.aplicacion)", true],
        ];
        for (const [valor, campo, multi] of camposAvanzados) {
            const { sql, params: paramsCampo } = ArmarFiltroCampo(valor, campo, multi);
            filtro += sql;
            params.push(...paramsCampo);
        }

        if (filtros.faltantes != null && filtros.faltantes == true)
            filtro += " AND p.cantidad <= p.faltante + 1 AND p.soloPrecio = 0";

        if (filtros.vencimientos != null && filtros.vencimientos == true)
            filtro += " AND p.vencimiento IS NOT NULL";

        // Filtro por proveedor (Fase 4, PR 8): Faltantes y la pantalla de relacionar
        // productos de Proveedores. Bindeado, no concatenado.
        if (filtros.idProveedor != null && filtros.idProveedor != 0){
            filtro += " AND p.idProveedor = ?";
            params.push(filtros.idProveedor);
        }

        // estadoStock (PR A0, handoff_faltantes_pedido_proveedor.md): compone por AND
        // con `faltantes` — 'sin' = crítico (sin stock), 'con' = alerta (queda algo pero
        // está en o por debajo del punto de pedido). 'todos' o ausente no agrega nada.
        // PR A (D5, handoff_filtros_export_productos_v2.md): 'con'/'sin' excluyen los productos
        // "solo precio" (no controlan stock). Con `faltantes` no cambia nada: ya exige soloPrecio = 0.
        if (filtros.estadoStock === 'con')
            filtro += " AND p.cantidad > 0 AND p.soloPrecio = 0";
        else if (filtros.estadoStock === 'sin')
            filtro += " AND p.cantidad <= 0 AND p.soloPrecio = 0";

        // sinProveedor (PR A0): productos sin proveedor asignado.
        if (filtros.sinProveedor === true)
            filtro += " AND p.idProveedor IS NULL";

        // ── PR A (handoff_filtros_export_productos_v2.md §4.1/§4.2) ──
        // Todos opcionales: si no vienen, la query es la misma de antes (CA-01).

        // Categorías multi. "Sin asignar" (id 1) es todo producto cuya categoría no existe: la pantalla lo
        // muestra así porque el LEFT JOIN de abajo (c.id <> 1) no trae nombre. Desde la Fase 3.5 "sin categoría" es
        // NULL (el alta y la modificación ya no guardan 0). Se siguen aceptando 0 y categorías inexistentes mientras
        // la migration 3.5-B no corrió (código nuevo contra schema viejo, handoff §9.0); con las FKs ya no existen.
        if (Array.isArray(filtros.idCategorias)) {
            const idsCat = filtros.idCategorias.map(Number).filter((n:number) => Number.isFinite(n));
            if (idsCat.length > 0) {
                const marcas = idsCat.map(() => '?').join(',');
                filtro += idsCat.includes(1)
                    ? ` AND (p.idCategoria IN (${marcas}) OR p.idCategoria IS NULL
                             OR NOT EXISTS (SELECT 1 FROM categorias cs WHERE cs.id = p.idCategoria AND cs.id <> 1))`
                    : ` AND p.idCategoria IN (${marcas})`;
                params.push(...idsCat);
            }
        }

        if (filtros.soloPrecio === 'si')
            filtro += " AND p.soloPrecio = 1";
        else if (filtros.soloPrecio === 'no')
            filtro += " AND p.soloPrecio = 0";

        if (filtros.sinImagen === true)
            filtro += " AND (p.imagen IS NULL OR p.imagen = '')";

        // Proyección de lista (D1/D7): mismo criterio que ResolverPreciosLista (lo que cobra la
        // caja). Con la default no hay JOIN y el precio es productos.precio.
        const idListaEfectiva = NumeroONull(filtros.idLista) ?? idListaDefault;
        const usarLista = idListaEfectiva !== idListaDefault;
        const exprPrecio = usarLista ? "COALESCE(pp.precio, p.precio)" : "p.precio";

        // Con la default se ignora (§4.1).
        if (usarLista && filtros.sinPrecioEnLista === true)
            filtro += " AND pp.idProducto IS NULL";

        const precioDesde = NumeroONull(filtros.precioDesde);
        if (precioDesde !== null) {
            filtro += ` AND ${exprPrecio} >= ?`;
            params.push(precioDesde);
        }
        const precioHasta = NumeroONull(filtros.precioHasta);
        if (precioHasta !== null) {
            filtro += ` AND ${exprPrecio} <= ?`;
            params.push(precioHasta);
        }

        // Correlacionada por producto + lista para usar idx_historial_producto_lista_fecha
        // (no GROUP BY del historial filtrado por fecha, §3). Sin historial en la lista = aparece (D7).
        const sinCambioDesde = FechaONull(filtros.sinCambioDesde);
        if (sinCambioDesde !== null) {
            filtro += " AND NOT EXISTS (SELECT 1 FROM producto_precio_historial h WHERE h.idProducto = p.id AND h.idLista = ? AND h.fecha >= ?)";
            params.push(idListaEfectiva, sinCambioDesde);
        }

        // #endregion

        // #region ORDENAMIENTO
        const direccion = filtros.direccion != null && filtros.direccion.toString().toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
        if (filtros.orden != null && filtros.orden != "" && COLUMNAS_ORDEN[filtros.orden]){
            // 'precio' ordena por el precio proyectado (§4.2); el resto, por la columna de productos.
            const columnaOrden = filtros.orden === 'precio' ? exprPrecio : "p." + COLUMNAS_ORDEN[filtros.orden];
            orden += " ORDER BY " + columnaOrden + " " + direccion;
        }else if(filtros.vencimientos != null && filtros.vencimientos == true){
            orden += " ORDER BY p.vencimiento ASC";
        }
        else{
            orden += " ORDER BY p.id DESC";
        }
        // #endregion

        if (esTotal)
        {//Si esTotal agregamos para obtener un total de la consulta
            count = "SELECT COUNT(*) AS total FROM ( ";
            endCount = " ) as subquery";
        }
        else
        {//De lo contrario paginamos
            if (filtros.sinPaginacion === true) {
                // Sin LIMIT/OFFSET (PR A0). Hoy solo lo consume el export (PR C1), que
                // fuerza este flag server-side. No exponerlo desde la UI de la tabla:
                // un usuario pidiendo "todos" en el paginador trae miles de filas al front.
            } else if (filtros.tamanioPagina != null){
                paginado = " LIMIT ? OFFSET ? ";
                params.push(Number(filtros.tamanioPagina), (Number(filtros.pagina) - 1) * Number(filtros.tamanioPagina));
            }
        }

        // Columnas: en la query de filas, p.* va primero y los alias proyectados después, así
        // `precio`/`tipoPrecio` de la lista pisan a los de productos en la fila (mysql2 se queda
        // con la última columna de igual nombre; lo cubre CA-08). En el COUNT solo p.id: una tabla
        // derivada no admite columnas duplicadas y ultimoCambioPrecio no hace falta para contar.
        const paramsSelect:any[] = [];
        let columnas:string;
        if (esTotal) {
            columnas = " SELECT p.id ";
        } else {
            columnas = " SELECT p.*, c.nombre AS categoriaNombre, c.color AS categoriaColor, pr.nombre AS proveedorNombre, pr.telefono AS proveedorTelefono, " +
                (usarLista
                    ? " COALESCE(pp.precio, p.precio) AS precio, COALESCE(pp.tipoPrecio, p.tipoPrecio) AS tipoPrecio, (pp.idProducto IS NULL) AS fallbackPrecio, "
                    : " 0 AS fallbackPrecio, ") +
                " (SELECT MAX(h.fecha) FROM producto_precio_historial h WHERE h.idProducto = p.id AND h.idLista = ?) AS ultimoCambioPrecio ";
            paramsSelect.push(idListaEfectiva);
        }
        const joinLista = usarLista ? " LEFT JOIN productos_precios pp ON pp.idProducto = p.id AND pp.idLista = ? " : "";
        const paramsJoin = usarLista ? [idListaEfectiva] : [];

        //Arma la Query con el paginado y los filtros correspondientes
        query = count +
                columnas +
                " FROM productos p " +
                " LEFT JOIN categorias c ON c.id = p.idCategoria AND c.id <> 1 " +
                " LEFT JOIN proveedores pr ON pr.id = p.idProveedor " +
                joinLista +
                " WHERE p.id <> 1 AND p.fechaBaja IS NULL " +
                filtro +
                orden +
                paginado +
                endCount;

        // Orden de los "?" en el SQL: SELECT → JOIN de lista → WHERE/ORDER/LIMIT.
        return {query, params: [...paramsSelect, ...paramsJoin, ...params]};

    } catch (error) {
        throw error;
    }
}

async function ValidarExistencia(connection, data:any, modificando:boolean, consultaExcel:boolean):Promise<any>{
    try {
        let consulta = " SELECT id FROM productos WHERE codigo = ? ";
        if(modificando) consulta += " AND id <> ? ";
        const parametros = [data.codigo.toUpperCase(), data.id];
        const rows = await connection.query(consulta,parametros);

        if(!consultaExcel){
            if(rows[0].length > 0) return true;
            return false;
        }else{ //Si es consulta desde importacion excel necesito el ID
            if(rows[0].length > 0) return rows[0][0].id;
            return 0;
        }

    } catch (error) {
        throw error;
    }
}

// Compara los precios entrantes contra los actuales en BD.
// Devuelve solo los que cambiaron (o son nuevos — lista que antes no existía).
// Evita ruido en el historial cuando se guarda el producto sin tocar precios.
async function FiltrarPreciosCambiados(
    connection: any,
    idProducto: number,
    precios: any[]
): Promise<any[]> {
    const [rows] = await connection.query(
        'SELECT idLista, tipoPrecio, costo, precio, porcentaje, redondeo, sumarIva FROM productos_precios WHERE idProducto = ?',
        [idProducto]
    );

    const actuales = new Map<number, any>();
    if (Array.isArray(rows)) {
        for (const row of rows) actuales.set(row.idLista, row);
    }

    const eps = 0.001; // tolerancia para comparación de decimales

    return precios.filter(p => {
        const actual = actuales.get(p.idLista);
        if (!actual) return true; // lista nueva → siempre registrar

        const cambioCosto     = Math.abs((p.costo      ?? 0) - (actual.costo      ?? 0)) > eps;
        const cambioPrecio    = Math.abs((p.precio     ?? 0) - (actual.precio     ?? 0)) > eps;
        const cambioPorcentaje= Math.abs((p.porcentaje ?? 0) - (actual.porcentaje ?? 0)) > eps;
        const cambioTipo      = (p.tipoPrecio ?? '$') !== actual.tipoPrecio;
        const cambioRedondeo  = (p.redondeo   ?? 0)   !== (actual.redondeo ?? 0);
        const cambioIva       = Boolean(p.sumarIva)    !== Boolean(actual.sumarIva);

        return cambioCosto || cambioPrecio || cambioPorcentaje || cambioTipo || cambioRedondeo || cambioIva;
    });
}

// Inserta filas de historial de precios (append-only — nunca actualiza).
// Se llama server-side, dentro del mismo flujo de persistencia, para garantizar trazabilidad.
export async function InsertarHistorialPrecios(
    connection: any,
    idProducto: number,
    precios: Array<{
        idLista: number;
        tipoPrecio: string;
        costo: number;
        precio: number;
        porcentaje: number | null;
        redondeo: number;
        sumarIva: boolean;
    }>,
    idUsuario: number,
    origen: 'ALTA' | 'EDICION' | 'CAMBIO_MASIVO' | 'IMPORTACION'
): Promise<void> {
    if (!precios || precios.length === 0) return;

    for (const p of precios) {
        await connection.query(`
            INSERT INTO producto_precio_historial
                (idProducto, idLista, tipoPrecio, porcentaje, costo, sumarIva, precio, redondeo, fecha, idUsuario, origen)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, ?)
        `, [
            idProducto,
            p.idLista,
            p.tipoPrecio  ?? '$',
            p.porcentaje  ?? null,
            p.costo       ?? 0,
            p.sumarIva    ? 1 : 0,
            p.precio      ?? 0,
            p.redondeo    ?? 0,
            idUsuario     || 0,
            origen,
        ]);
    }
}

export const ProductosRepo = new ProductosRepository();
