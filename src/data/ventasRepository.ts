import db from '../db';
import { ResultSetHeader } from 'mysql2';
import { Venta } from '../models/Venta';
import { Cliente } from '../models/Cliente';
import { pagoVenta } from '../models/PagoVenta';
import { DetalleVenta } from '../models/DetalleVenta';
import { Producto } from '../models/Producto';
import { FacturaVenta } from '../models/FacturaVenta';
import { ObjQR } from '../models/ObjQR';
import { ObjTicketFactura } from '../models/ObjTicketFactura';
import { ParametrosRepo } from './parametrosRepository';
import { EventosRepo } from './eventosRepository';
import { StockRepo } from './stockRepository';
import { PedidosRepo } from './pedidosRepository';
import { Auditoria } from '../models/Evento';
import { auditoriaDesde } from '../utils/auditoria';
import { CuentaCorrienteRepo } from './cuentaCorrienteRepository';
import { DetallePago } from '../models/DetallePago';
import { TipoPago } from '../models/TipoPago';
import { CajasRepo } from './cajasRepository';
import { AppError } from '../logger/AppError';
import { CodigoError } from '../logger/CodigosError';
import { logger } from '../logger/logger';
import { ParametrosComercio } from '../services/parametrosComercioService';
const moment = require('moment');

class VentasRepository{

    //#region OBTENER
    async Obtener(filtros:any){
        const connection = await db.getConnection();

        try {
             //Obtengo la query segun los filtros
            let { query: queryRegistros, params: paramsRegistros } = await ObtenerQuery(filtros,false);
            let { query: queryTotal, params: paramsTotal } = await ObtenerQuery(filtros,true);

            //Obtengo la lista de registros y el total
            const [rows] = await connection.query(queryRegistros, paramsRegistros);
            const resultado = await connection.query(queryTotal, paramsTotal);

            const ventas:Venta[] = [];
           
            if (Array.isArray(rows)) {
                for (let i = 0; i < rows.length; i++) { 
                    const row = rows[i];

                    let venta:Venta = new Venta();
                    venta.id = row['id'];
                    venta.idCaja = row['idCaja'];
                    venta.fecha = row['fecha'];
                    venta.hora = row['hora'];
                    venta.fechaBaja = row['fechaBaja'];
                    venta.obsBaja = row['obsBaja'];
                    venta.idLista = row['idLista'];
                    venta.nombreLista = row['nombreLista'];
                    venta.idVendedor = row['idVendedor'];
                    venta.vendedor = row['vendedor'];
                    venta.puesto = row['puesto'];

                    //Obtiene la lista de detalles de la venta
                    venta.detalles = await ObtenerDetalleVenta(connection, row['id']); 

                    venta.cliente = new Cliente({id: row['idCliente'], nombre: row['cliente'], razonSocial: row['clienteRazonSocial'], direccion: row['clienteDireccion'], telefono: row['clienteTelefono']});
                    venta.pago = new pagoVenta({
                        recargo: parseFloat(row['recargo']), 
                        descuento: parseFloat(row['descuento']), 
                        entrega: parseFloat(row['entrega']), //Dinero entregado a la venta
                        monto: parseFloat(row['monto']), //Monto de la venta
                        tipoModificador: row['tipoModificador'],
                        realizado: row['realizado'],
                    });

                    //Obtenemos detalle de pagos
                    venta.detallePago = await ObtenerDetallePagos(connection, row['id']);

                    //Obtenemos la suma total de las ventas
                    venta.total = venta.pago.monto ?? 0;
                    if(venta.total == 0){
                        //Obtenemos la suma total de las ventas
                        venta.total = venta.detalles.reduce((accum, detalle) => {
                            return accum + detalle.total!;
                        }, 0);
                    }
                    
                    venta.factura = new FacturaVenta({
                        cae: row['cae'], 
                        caeVto: row['caeVto'], 
                        ticket: row['ticket'], 
                        tipoComprobante: row['tipoFactura'], 
                        neto: parseFloat(row['neto']), 
                        iva: parseFloat(row['iva']), 
                        dni: row['dni'],
                        tipoDni: row['tipoDni'],
                        ptoVenta: row['ptoVenta'],
                        condReceptor: row['condReceptor'],
                        // Receptor congelado al emitir el comprobante. NULL en facturas previas
                        // a la migracion 20260728100000 — el PDF cae al fallback venta.cliente.
                        receptorNombre: row['receptorNombre'],
                        receptorDireccion: row['receptorDireccion'],
                        // mysql2 devuelve el SUM() de un DECIMAL como string, hay que normalizarlo igual que el resto de los montos.
                        acreditado: row['acreditado'] !== undefined ? Number(row['acreditado'] ?? 0) : undefined,
                    });

                    let ajuste = 0;
                    if (venta.pago.descuento > 0) {
                        ajuste = venta.pago.tipoModificador === 'porcentaje'
                            ? venta.total * (venta.pago.descuento / 100)
                            : venta.pago.descuento;

                        venta.total -= ajuste;
                    }

                    if (venta.pago.recargo > 0) {
                        ajuste = venta.pago.tipoModificador === 'porcentaje'
                            ? venta.total * (venta.pago.recargo / 100)
                            : venta.pago.recargo;

                        venta.total += ajuste;
                    }

                    venta.pago.restante = venta.total - venta.pago.entrega!, //Restante a pagar

                    ventas.push(venta);
                  }
            }

            return {total:resultado[0][0].total, registros:ventas};

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async TiposPagoSelector(){
        const connection = await db.getConnection();
        
        try {
            const [rows] = await connection.query('SELECT * FROM tipos_pago ORDER BY orden ASC');
            return [rows][0];

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async TotalesXTipoPago(idCaja){
        const connection = await db.getConnection();
        
        try {
            const consultaEfectivo = " SELECT COALESCE(SUM(efectivo), 0) AS efectivo FROM ventas_pago vpag " +
                                     " INNER JOIN ventas v ON v.id = vpag.idVenta " +
                                     " WHERE v.idCaja = ? AND vpag.realizado = 1 ";

            const [resultEfectivo] = await connection.query(consultaEfectivo, [idCaja]);

            const consultaDigital =  " SELECT COALESCE(SUM(CASE WHEN vpag.idPago = 2 THEN digital ELSE 0 END), 0) AS tarjetas, " +
                                     " COALESCE(SUM(CASE WHEN vpag.idPago = 3 THEN digital ELSE 0 END), 0) AS transferencias, " +
                                     " COALESCE(SUM(CASE WHEN vpag.idPago = 4 THEN digital ELSE 0 END), 0) AS otros FROM ventas_pago vpag " +
                                     " INNER JOIN ventas v ON v.id = vpag.idVenta " +
                                     " WHERE v.idCaja = ? ";

            const [resultDigital] = await connection.query(consultaDigital, [idCaja]);

            return {
                efectivo: parseFloat(resultEfectivo[0].efectivo),
                tarjetas: parseFloat(resultDigital[0].tarjetas),
                transferencias: parseFloat(resultDigital[0].transferencias),
                otros: parseFloat(resultDigital[0].otros)
            };


        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async TotalesPagasImpagas(idCaja){
        const connection = await db.getConnection();
        
        try {
            const consulta =  " SELECT  COUNT(CASE WHEN vpag.realizado = 1 THEN 1 END) AS pagas, " +
                              " COUNT(CASE WHEN vpag.realizado = 0 THEN 1 END) AS impagas FROM ventas_pago vpag " +
                              " INNER JOIN ventas v ON v.id = vpag.idVenta " +
                              " WHERE v.idCaja = ? ";

            const [resultado] = await connection.query(consulta, [idCaja]);

            return {
                pagas: parseInt(resultado[0].pagas),
                impagas: parseInt(resultado[0].impagas)
            };


        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }
    //#endregion

    //#region ABM
    async Agregar(venta:Venta, usuarioId?:number|string|null, puestoId?:string|null): Promise<string>{
        // Antes de tomar la conexión: si el caché está vacío, ObtenerBool pide otra al pool.
        const vendedorActivo = await ParametrosComercio.ObtenerBool('vendedorVenta');
        const connection = await db.getConnection();

        try {
            // Idempotencia (ver 20260922120000_ventas_idempotency_key.js): si el front ya
            // mandó esta misma clave -- reintento tras un error/timeout de red donde la venta
            // en realidad ya se habia insertado del lado del servidor -- devolvemos el id ya
            // creado en vez de insertar de nuevo. Chequeo fuera de la transaccion nueva:
            // es una lectura simple, el UNIQUE index es lo que realmente protege la carrera
            // (ver catch mas abajo).
            if (venta.idempotencyKey) {
                const existente = await BuscarPorIdempotencyKey(connection, venta.idempotencyKey);
                if (existente) return existente.toString();
            }

            //Iniciamos una transaccion
            await connection.beginTransaction();

            // Caja inmutable + orden global de locks (architecture.md §11.2): la caja es SIEMPRE el
            // primer lock (antes del presupuesto y del cliente), después cliente, y al final los
            // productos en orden ascendente de id. Una caja cerrada no acepta ventas (Fase 3.4-A).
            if (venta.idCaja) await CajasRepo.AsegurarAbierta(connection, venta.idCaja);

            // Primero la regla de forma (no depende de la base): pedido y presupuesto son excluyentes.
            if (venta.idPedido && venta.idPresupuesto) {
                throw new AppError(CodigoError.VALIDACION, 'Una venta no puede provenir de un pedido y de un presupuesto a la vez.',
                    400, { modulo: 'VentasRepo.Agregar' });
            }

            // Si la venta proviene de un presupuesto, validar que esté vigente
            // antes de crear la venta (FOR UPDATE evita doble conversión concurrente)
            if (venta.idPresupuesto) {
                const [pRows] = await connection.query(
                    'SELECT estado FROM presupuestos WHERE id = ? FOR UPDATE',
                    [venta.idPresupuesto]
                );
                if (!pRows[0] || pRows[0].estado !== 'vigente') {
                    throw new AppError(CodigoError.VALIDACION, 'El presupuesto ya fue convertido, anulado o no existe.',
                        409, { modulo: 'VentasRepo.Agregar', idPresupuesto: venta.idPresupuesto });
                }
            }

            // Si la venta es la entrega de un pedido, bloquearlo y validar que siga activo (pendiente / en proceso /
            // listo). Orden de locks: caja -> presupuesto/pedido -> cliente -> productos. El FOR UPDATE evita la
            // doble entrega concurrente: la segunda venta espera, ve 'entregado' y falla.
            let pedidoAEntregar: any = null;
            if (venta.idPedido) {
                pedidoAEntregar = await PedidosRepo.BloquearParaEntrega(connection, venta.idPedido);
            }
            // Seña: el monto aplicado sale de la base, bajo el lock del pedido (no del front). También rechaza el
            // medio SEÑA en ventas que no vienen de un pedido.
            await PedidosRepo.ValidarSeniaEnVenta(connection, pedidoAEntregar, venta);

            //Insertamos la venta. venta.id se asigna acá (insertId de AUTO_INCREMENT) y
            //se usa de acá en adelante para detalles, factura y cuenta corriente — no mover
            //ningún uso de venta.id por encima de esta línea.
            // El vendedor y el puesto se resuelven acá: lo que venga en el body no se guarda sin validar.
            venta.idVendedor = await ResolverVendedor(connection, vendedorActivo, venta.idVendedor, auditoriaDesde(usuarioId, puestoId).usuarioId);
            venta.idPuesto = auditoriaDesde(usuarioId, puestoId).puestoId;

            venta.id = await InsertVenta(connection,venta);

            //insertamos los datos del pago de la venta
            venta.pago.idVenta = venta.id;
            await InsertPagoVenta(connection, venta.pago);
            for (const element of  venta.detallePago!) {
                element.idVenta = venta.id;
                // Guardar el detalle si tiene monto > 0 (trazabilidad).
                // "CUENTA CORRIENTE" queda con monto=0 → no se guarda en detalle (sin efectivo).
                // "SALDO A FAVOR" queda con el monto SAF real → sí se guarda (para auditoría).
                if(element.monto > 0)
                    await InsertPagoVentaDetalle(connection, element);
            }

            // Validación SAF (Bug 4 — no confiar en el front):
            // Si hay un detalle de pago "SALDO A FAVOR", verificar que el cliente
            // realmente tiene favor disponible y que el monto no lo supera.
            const detalleSAF = (venta.detallePago ?? []).find(d =>
                (d.tipoPago?.nombre ?? '').toUpperCase() === 'SALDO A FAVOR'
            );
            if(detalleSAF && detalleSAF.monto > 0){
                if(venta.cliente.id === 1)
                    throw new Error('El consumidor final no puede usar Saldo a Favor.');

                // Lockear el cliente y leer saldo actual dentro de la transacción activa
                await connection.query('SELECT id FROM clientes WHERE id = ? FOR UPDATE', [venta.cliente.id]);
                const [saldoRows] = await connection.query(
                    'SELECT saldo FROM cuenta_corriente_movimientos WHERE idCliente = ? ORDER BY id DESC LIMIT 1',
                    [venta.cliente.id]
                );
                const saldoActual = saldoRows[0] ? Number((saldoRows as any)[0].saldo) : 0;

                if(saldoActual >= 0)
                    throw new Error('El cliente no tiene saldo a favor para utilizar.');

                const disponible = Math.abs(saldoActual);
                if(Number(detalleSAF.monto) > disponible)
                    throw new Error(`El monto de "Saldo a favor" ($${detalleSAF.monto}) supera el disponible ($${disponible.toFixed(2)}).`);
            }

            // Libreta completa (PR B, 2026-07-03): para todo cliente con nombre (id != 1),
            // toda venta postea debe=total y un haber por cada pago real.
            // "CUENTA CORRIENTE" y "SALDO A FAVOR" no generan haber — el saldo corrido
            // los absorbe (ver documentos/handoff_implementacion_devoluciones_nc.md).
            if(venta.cliente.id !== 1){

                // 1. Debe = total (la deuda de la venta)
                await CuentaCorrienteRepo.RegistrarMovimiento(connection, {
                    idCliente: venta.cliente.id!,
                    tipo: 'venta',
                    descripcion: 'Venta',
                    debe: venta.total,
                    idReferencia: venta.id
                });

                // 2. Haber por cada pago real (excluir CC y SAF — no generan haber)
                const MEDIOS_SIN_HABER = ['CUENTA CORRIENTE', 'SALDO A FAVOR'];
                for(const detalle of venta.detallePago ?? []){
                    const nombreMedio = (detalle.tipoPago?.nombre ?? '').toUpperCase();
                    if(!MEDIOS_SIN_HABER.includes(nombreMedio) && detalle.monto > 0){
                        await CuentaCorrienteRepo.RegistrarMovimiento(connection, {
                            idCliente: venta.cliente.id!,
                            tipo: 'entrega',
                            descripcion: `Pago: ${detalle.tipoPago?.nombre}`,
                            haber: detalle.monto,
                            idReferencia: venta.id
                        });
                    }
                }
            }

            //insertamos los datos de la factura de la venta
            if(venta.factura){
                venta.factura.idVenta = venta.id;
                await InsertFacturaVenta(connection, venta.factura);
            }
             
            //Insertamos los detalles de la venta
            for (const element of  venta.detalles) {
                element.idVenta = venta.id;
                await InsertDetalleVenta(connection, element);
            };

            // Fase 3.3: todo cambio de stock pasa por StockRepo.Mover (historial + transacción).
            // VARIOS (por código, §12.7), soloPrecio y productos inexistentes los saltea Mover.
            // Fase 3.4-A: en orden ascendente de idProducto (copia ordenada: el orden de las líneas
            // guardadas en ventas_detalle no cambia). Dos ventas simultáneas con [A, B] y [B, A] se
            // cruzaban por los FOR UPDATE de Mover.
            const lineasPorProducto = [...venta.detalles].sort((a, b) => Number(a.producto!.id) - Number(b.producto!.id));
            for (const element of lineasPorProducto) {
                await StockRepo.Mover(connection, {
                    idProducto: element.producto!.id,
                    delta: -Number(element.cantidad),
                    motivo: 'VENTA',
                    idReferencia: venta.id,
                    auditoria: auditoriaDesde(usuarioId, puestoId),
                });
            }

            //Actualizamos el total de ventas caja
            await connection.query("UPDATE cajas SET ventas = ventas + ? WHERE id = ?", [venta.total, venta.idCaja]);

            // Si la venta proviene de un presupuesto, marcarlo como convertido
            if (venta.idPresupuesto) {
                await connection.query(
                    `UPDATE presupuestos SET estado = 'convertido', idVentaGenerada = ?
                     WHERE id = ?`,
                    [venta.id, venta.idPresupuesto]
                );
            }

            // Si la venta es la entrega de un pedido: pasa a 'entregado' en la misma transacción.
            if (pedidoAEntregar) {
                await PedidosRepo.MarcarEntregado(connection, pedidoAEntregar, venta.id, auditoriaDesde(usuarioId, puestoId));
            }

            // Auditoría (Fase 3.2-B): dentro de la transacción, con su misma conexión. Se registra
            // también la venta a consumidor final. Solo ids, montos y estados en los snapshots.
            const auditoria = auditoriaDesde(usuarioId, puestoId);
            const nombreCliente = venta.cliente.id === 1 ? 'Consumidor final' : venta.cliente.nombre;
            await EventosRepo.Registrar(connection, {
                accion: 'VENTA_CREAR',
                entidad: 'ventas',
                entidadId: venta.id,
                datosDespues: {
                    total: venta.total,
                    idCaja: venta.idCaja,
                    idCliente: venta.cliente.id,
                    idVendedor: venta.idVendedor,
                    items: venta.detalles.length,
                    medios: (venta.detallePago ?? [])
                        .filter(d => d.monto > 0)
                        .map(d => ({ tipo: d.tipoPago?.nombre, monto: d.monto })),
                },
                descripcion: `Venta #${venta.id} - ${nombreCliente} - $${venta.total}`,
                auditoria,
            });
            if(venta.factura){
                await EventosRepo.Registrar(connection, {
                    accion: 'VENTA_FACTURAR',
                    entidad: 'ventas',
                    entidadId: venta.id,
                    datosDespues: {
                        tipoFactura: venta.factura.tipoComprobante,
                        ptoVenta: venta.factura.ptoVenta,
                        ticket: venta.factura.ticket,
                        cae: venta.factura.cae,
                    },
                    descripcion: `Factura de la venta #${venta.id} (CAE ${venta.factura.cae})`,
                    auditoria,
                });
            }

            //Mandamos la transaccion
            await connection.commit();
            return venta.id.toString();

        } catch (error:any) {
            //Si ocurre un error volvemos todo para atras
            await connection.rollback();

            // Carrera de idempotencia: dos requests con la misma key llegaron casi juntas y
            // ambas pasaron el chequeo de arriba antes de que la primera hiciera commit. El
            // UNIQUE index en idempotencyKey corta la segunda insercion con ER_DUP_ENTRY --
            // no es un error real, la otra request ya dejo la venta insertada.
            if (venta.idempotencyKey && error?.code === 'ER_DUP_ENTRY') {
                const existente = await BuscarPorIdempotencyKey(connection, venta.idempotencyKey);
                if (existente) return existente.toString();
            }

            throw error;
        } finally{
            connection.release();
        }
    }

    // Reasigna una venta de Consumidor Final (id 1) a un cliente registrado y le arma la libreta
    // (documentos/handoff_reasignar_cliente_venta.md). Es un endpoint aparte de GuardarFactura a
    // propósito: GuardarFactura corre cuando ARCA ya aprobó el CAE y no se puede arriesgar su rollback.
    // IMPORTANTE: el criterio de qué movimientos postea una venta es el mismo que el de Agregar()
    // (bloque "Libreta completa"). Si cambia uno, cambia el otro.
    async ReasignarCliente(data:any, auditoria?: Auditoria){
        const rechazo = (mensaje:string, status = 409, contexto:object = {}) =>
            new AppError(CodigoError.VALIDACION, mensaje, status, { modulo: 'ventasRepository.ReasignarCliente', ...contexto });

        const idVenta = Number(data?.idVenta);
        const idClienteNuevo = Number(data?.idClienteNuevo);
        if (!Number.isInteger(idVenta) || idVenta <= 0) throw rechazo('Falta la venta a reasignar.', 400);
        if (!Number.isInteger(idClienteNuevo) || idClienteNuevo <= 0) throw rechazo('Falta el cliente destino.', 400);

        const connection = await db.getConnection();

        try {
            await connection.beginTransaction();

            const [ventaRows] = await connection.query(
                "SELECT id, idCliente, total, fechaBaja FROM ventas WHERE id = ? FOR UPDATE", [idVenta]);
            const venta = (ventaRows as any[])[0];
            if (!venta) {
                throw new AppError(CodigoError.NOT_FOUND, 'La venta no existe.', 404,
                    { modulo: 'ventasRepository.ReasignarCliente', idVenta });
            }
            if (venta.fechaBaja !== null) throw rechazo('La venta está anulada.', 409, { idVenta });
            if (Number(venta.idCliente) !== 1) throw rechazo('Solo se pueden reasignar ventas de Consumidor Final.', 409, { idVenta });

            const [clienteRows] = await connection.query(
                "SELECT id FROM clientes WHERE id = ? AND fechaBaja IS NULL", [idClienteNuevo]);
            if (idClienteNuevo === 1 || (clienteRows as any[]).length === 0) {
                throw rechazo('El cliente destino no es válido.', 400, { idVenta, idClienteNuevo });
            }

            const [ncRows] = await connection.query("SELECT id FROM notas_credito WHERE idVenta = ? LIMIT 1", [idVenta]);
            if ((ncRows as any[]).length > 0) throw rechazo('La venta tiene notas de crédito.', 409, { idVenta });

            const [pedidoRows] = await connection.query("SELECT id FROM pedidos WHERE idVentaGenerada = ? LIMIT 1", [idVenta]);
            if ((pedidoRows as any[]).length > 0) throw rechazo('La venta viene de un pedido.', 409, { idVenta });

            const [pagoRows] = await connection.query("SELECT realizado FROM ventas_pago WHERE idVenta = ?", [idVenta]);
            const pago = (pagoRows as any[])[0];
            if (!pago || !pago.realizado) throw rechazo('La venta no está paga por completo.', 409, { idVenta });

            const [detalleRows] = await connection.query(
                " SELECT vd.monto, vd.origen, tp.nombre FROM ventas_pagos_detalle vd " +
                " INNER JOIN tipos_pago tp ON tp.id = vd.idTPago " +
                " WHERE vd.idVenta = ? ORDER BY vd.id", [idVenta]);
            const detalles = detalleRows as any[];
            const MEDIOS_NO_MOVIBLES = ['CUENTA CORRIENTE', 'SALDO A FAVOR', 'SEÑA'];
            if (detalles.some(d => MEDIOS_NO_MOVIBLES.includes(String(d.nombre).toUpperCase()))) {
                throw rechazo('La venta tiene pagos que no se pueden mover.', 409, { idVenta });
            }

            await connection.query("UPDATE ventas SET idCliente = ? WHERE id = ?", [idClienteNuevo, idVenta]);

            await CuentaCorrienteRepo.RegistrarMovimiento(connection, {
                idCliente: idClienteNuevo,
                tipo: 'venta',
                descripcion: `Venta #${idVenta} (reasignada desde Consumidor Final)`,
                debe: Number(venta.total),
                idReferencia: idVenta
            });

            for (const d of detalles) {
                if (d.origen === 'venta' && Number(d.monto) > 0) {
                    await CuentaCorrienteRepo.RegistrarMovimiento(connection, {
                        idCliente: idClienteNuevo,
                        tipo: 'entrega',
                        descripcion: `Pago: ${d.nombre}`,
                        haber: Number(d.monto),
                        idReferencia: idVenta
                    });
                }
            }

            await EventosRepo.Registrar(connection, {
                accion: 'VENTA_REASIGNAR_CLIENTE',
                entidad: 'ventas',
                entidadId: idVenta,
                datosAntes: { idCliente: 1 },
                datosDespues: { idCliente: idClienteNuevo },
                descripcion: `Venta #${idVenta} reasignada de Consumidor Final al cliente #${idClienteNuevo}`,
                auditoria: auditoria ?? { usuarioId: null, puestoId: null },
            });

            await connection.commit();
            return { ok: true, idVenta, idCliente: idClienteNuevo };

        } catch (error:any) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    // Corrige el vendedor de una venta ya registrada (handoff_ventas_por_vendedor §2.7). No mueve plata,
    // por eso se permite con la caja cerrada. El permiso lo valida la ruta.
    async CambiarVendedor(idVenta:number, idVendedor:any, auditoria: Auditoria){
        const rechazo = (mensaje:string, status:number) =>
            new AppError(CodigoError.VALIDACION, mensaje, status, { modulo: 'ventasRepository.CambiarVendedor', idVenta });
        const noExiste = () => new AppError(CodigoError.NOT_FOUND, 'La venta no existe.', 404,
            { modulo: 'ventasRepository.CambiarVendedor', idVenta });

        if (!Number.isInteger(idVenta) || idVenta <= 0) throw noExiste();
        const nuevo = Number(idVendedor);

        const connection = await db.getConnection();

        try {
            await connection.beginTransaction();

            const [ventaRows] = await connection.query(
                "SELECT idVendedor, fechaBaja FROM ventas WHERE id = ? FOR UPDATE", [idVenta]);
            const venta = (ventaRows as any[])[0];
            if (!venta) throw noExiste();
            if (venta.fechaBaja !== null) throw rechazo('La venta está anulada.', 409);

            const [usuarioRows] = Number.isInteger(nuevo) && nuevo > 0
                ? await connection.query("SELECT nombre FROM usuarios WHERE id = ? AND fechaBaja IS NULL", [nuevo])
                : [[]];
            const usuario = (usuarioRows as any[])[0];
            if (!usuario) throw rechazo('El vendedor no es válido.', 400);

            if (venta.idVendedor !== nuevo) {
                await connection.query("UPDATE ventas SET idVendedor = ? WHERE id = ?", [nuevo, idVenta]);
                await EventosRepo.Registrar(connection, {
                    accion: 'VENTA_CAMBIAR_VENDEDOR',
                    entidad: 'ventas',
                    entidadId: idVenta,
                    datosAntes: { idVendedor: venta.idVendedor },
                    datosDespues: { idVendedor: nuevo },
                    descripcion: `Venta #${idVenta}: vendedor cambiado a ${usuario.nombre}`,
                    auditoria,
                });
            }

            await connection.commit();
            return { ok: true, idVenta, idVendedor: nuevo, vendedor: usuario.nombre };

        } catch (error:any) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    async GuardarFactura(data:any, auditoria?: Auditoria){
        const connection = await db.getConnection();
        
        try {
            // Transacción (Fase 3.2-B): la factura y su evento de auditoría se persisten juntos.
            await connection.beginTransaction();

            data.factura.idVenta = data.idVenta;
            await InsertFacturaVenta(connection, data.factura);

            await EventosRepo.Registrar(connection, {
                accion: 'VENTA_FACTURAR',
                entidad: 'ventas',
                entidadId: Number(data.idVenta),
                datosDespues: {
                    tipoFactura: data.factura.tipoComprobante,
                    ptoVenta: data.factura.ptoVenta,
                    ticket: data.factura.ticket,
                    cae: data.factura.cae,
                },
                descripcion: `Factura de la venta #${data.idVenta} (CAE ${data.factura.cae})`,
                auditoria: auditoria ?? { usuarioId: null, puestoId: null },
            });

            await connection.commit();
            return("OK");

        } catch (error:any) {
            await connection.rollback();
            throw error;
        } finally{
            connection.release();
        }
    }

    async Eliminar(venta:any, obs:string, usuarioId?:number|string|null, puestoId?:string|null): Promise<string>{
        const connection = await db.getConnection();

        try {
            //Iniciamos una transaccion
            await connection.beginTransaction();

            // Caja primero (orden global de locks, §11.2). El idCaja sale de la BASE, nunca del body.
            // Lectura sin lock: si la venta ya está anulada se deja pasar para que el chequeo de abajo
            // devuelva VENTA_YA_ANULADA en vez de un error de caja cerrada.
            const [preRows] = await connection.query("SELECT idCaja, fechaBaja FROM ventas WHERE id = ?", [venta.id]);
            const pre = (preRows as any[])[0];
            if (pre && pre.fechaBaja === null && pre.idCaja) {
                await CajasRepo.AsegurarAbierta(connection, pre.idCaja,
                    `La venta #${venta.id} pertenece a la caja #${pre.idCaja}, que está cerrada. Reabrila para anular la venta.`);
            }

            //Lock + verificación (Fase 3.2-0): del body solo usamos venta.id y obs. Total, caja y
            //detalles se leen de la base. El FOR UPDATE serializa dos anulaciones simultáneas:
            //la segunda espera y, al entrar, ve fechaBaja ya seteada.
            const [ventaRows] = await connection.query(
                "SELECT id, idCaja, idCliente, total, fechaBaja FROM ventas WHERE id = ? FOR UPDATE",
                [venta.id]
            );
            const ventaDb = (ventaRows as any[])[0];
            if (!ventaDb) {
                throw new AppError(
                    CodigoError.NOT_FOUND,
                    'La venta no existe.',
                    404,
                    { modulo: 'ventasRepository.Eliminar', idVenta: venta.id }
                );
            }
            if (ventaDb.fechaBaja !== null) {
                throw new AppError(
                    CodigoError.VENTA_YA_ANULADA,
                    'Esta venta ya fue anulada.',
                    409,
                    { modulo: 'ventasRepository.Eliminar', idVenta: venta.id }
                );
            }

            // Guard fiscal (Lote 5, Fase 2): una venta con CAE no se elimina, se acredita
            // con una Nota de Crédito. La UI ya no ofrece el botón (ver ventas.component.ts
            // mostrarEliminar/mostrarNC), esto es la validación equivalente en el backend
            // para no depender solo del front. Va después del lock para que no haya ventana
            // entre el chequeo y la baja.
            const [facturaRows] = await connection.query(
                "SELECT cae FROM ventas_factura WHERE idVenta = ? AND cae IS NOT NULL",
                [venta.id]
            );
            if ((facturaRows as any[]).length > 0) {
                throw new AppError(
                    CodigoError.VENTA_FACTURADA_REQUIERE_NC,
                    'Esta venta está facturada (tiene CAE). No se puede eliminar: emití una Nota de Crédito en su lugar.',
                    400,
                    { modulo: 'ventasRepository.Eliminar', idVenta: venta.id }
                );
            }

            //Leemos el estado de pago real de la venta (no confiamos en lo que
            //venga del front) para revertir exactamente lo que se posteó en el ledger.
            //Incluimos v.total porque es el monto real que se posteó como "debe" en Agregar
            //(puede diferir de ventas_pago.monto si había recargo/descuento).
            const [pagoRows] = await connection.query(
                "SELECT v.idCliente, p.monto, p.entrega, p.realizado, v.total AS totalVenta FROM ventas_pago p INNER JOIN ventas v ON v.id = p.idVenta WHERE p.idVenta = ?",
                [venta.id]
            );
            const pagoInfo = (pagoRows as any)[0];

            //Damos de baja la venta
            await connection.query("UPDATE ventas SET fechaBaja = NOW(), obsBaja = ? WHERE id = ?", [obs, venta.id]);

            // Si esta venta era la entrega de un pedido, el pedido vuelve a 'listo' (orden de locks: caja -> pedido -> cliente).
            // La nota de crédito NO pasa por acá: no toca el pedido.
            await PedidosRepo.RevertirEntregaPorVenta(connection, Number(venta.id), auditoriaDesde(usuarioId, puestoId));

            //Actualizamos el total de ventas caja con los valores persistidos (no los del body)
            await connection.query("UPDATE cajas SET ventas = ventas - ? WHERE id = ?", [ventaDb.total, ventaDb.idCaja]);

            // Libreta completa (PR B, 2026-07-03): revertir exactamente lo que Agregar posteó.
            // Agregar posteó: debe=total + haber por cada pago real (no CC/SAF).
            // El reversal espejo es: haber=total + debe por cada pago real.
            if (pagoInfo && pagoInfo.idCliente !== 1) {
                const totalVenta = Number(pagoInfo.totalVenta ?? 0);
                const detallePagoVenta = await ObtenerDetallePagos(connection, venta.id);
                const MEDIOS_SIN_HABER = ['CUENTA CORRIENTE', 'SALDO A FAVOR'];

                // Reverso del debe (la venta en sí)
                await CuentaCorrienteRepo.RegistrarMovimiento(connection, {
                    idCliente: pagoInfo.idCliente,
                    tipo: 'ajuste',
                    descripcion: 'Anulación de venta',
                    haber: totalVenta,
                    idReferencia: venta.id
                });

                // Reverso de cada haber (pago real que se había registrado)
                for(const detalle of detallePagoVenta){
                    const nombreMedio = (detalle.tipoPago?.nombre ?? '').toUpperCase();
                    if(!MEDIOS_SIN_HABER.includes(nombreMedio) && detalle.monto > 0){
                        await CuentaCorrienteRepo.RegistrarMovimiento(connection, {
                            idCliente: pagoInfo.idCliente,
                            tipo: 'ajuste',
                            descripcion: `Reverso pago: ${detalle.tipoPago?.nombre}`,
                            debe: detalle.monto,
                            idReferencia: venta.id
                        });
                    }
                }
            }


            // Va DESPUÉS del ledger del cliente y en orden ascendente de idProducto (orden global de locks, §11.2;
            // antes estaba antes del ledger y se cruzaba con Agregar, que va cliente -> productos).
            //Reponemos el inventario desde ventas_detalle (no desde el body). Fase 3.3: vía StockRepo.Mover,
            //que no toca VARIOS (por código, §12.7), soloPrecio ni productos inexistentes.
            const [detalleRows] = await connection.query(
                "SELECT idProducto, cantidad FROM ventas_detalle WHERE idVenta = ? ORDER BY idProducto ASC",
                [venta.id]
            );
            for (const d of (detalleRows as any[])) {
                await StockRepo.Mover(connection, {
                    idProducto: d.idProducto,
                    delta: Number(d.cantidad),
                    motivo: 'ANULACION_VENTA',
                    idReferencia: Number(venta.id),
                    auditoria: auditoriaDesde(usuarioId, puestoId),
                });
            }

            // Auditoría (Fase 3.2-B): valores leídos de la base (ventaDb), no del body.
            await EventosRepo.Registrar(connection, {
                accion: 'VENTA_ANULAR',
                entidad: 'ventas',
                entidadId: Number(venta.id),
                datosAntes: { total: ventaDb.total, idCaja: ventaDb.idCaja, idCliente: ventaDb.idCliente },
                datosDespues: { obsBaja: obs },
                descripcion: `Anulación de la venta #${venta.id} - $${ventaDb.total}`,
                auditoria: auditoriaDesde(usuarioId, puestoId),
            });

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
    //#endregion

    //#region OTROS
    async ObtenerQRFactura(idVenta:number){
        const connection = await db.getConnection();

        try {
            const consulta = " SELECT vf.cae, vf.ticket, vf.tipoFactura, vf.neto, vf.iva, vf.dni, vf.tipodni, vf.ptoVenta, v.fecha " +
                             " FROM ventas_factura vf " +
                             " INNER JOIN ventas v on v.id = vf.idVenta " +
                             " WHERE vf.idVenta = ? "

            const [resultado] = await connection.query(consulta, idVenta);
            const row = resultado[0];

            const objQR = new ObjQR({
                ver: 1,
                fecha : moment(row['fecha']).format('YYYY-MM-DD'),
                ptoVta : row['ptoVenta'],
                tipoCmp : row['tipoFactura'],
                nroCmp : row['ticket'],
                importe : parseFloat(row['neto']) + parseFloat(row['iva']), 
                moneda : "PES",
                ctz : 1,
                tipoDocRec : row['tipodni'],
                nroDocRec : row['dni'],
                tipoCodAut : "E",
                codAut : row['cae']
            })

            return objQR;
            
        } catch (error) {
            throw error;
        }finally{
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
        let params:any[] = [];

        let count:string = "";
        let endCount:string = "";

        // Acreditado vía NC: se calcula siempre (antes solo en el drill-down por idVenta).
        // idVenta tiene índice en notas_credito (ver migración) y el volumen de NCs es bajo
        // frente al de ventas, así que el JOIN agregado es liviano incluso en el listado
        // paginado general. Alimenta tanto "Emitir NC" vs "Eliminar" en el detalle como el
        // estado de la columna "Fact." (facturada / NC parcial / NC total) en la tabla.
        const selectAcreditado = ", nc.acreditado ";
        const joinAcreditado = " LEFT JOIN (SELECT idVenta, SUM(total) AS acreditado FROM notas_credito GROUP BY idVenta) nc ON nc.idVenta = v.id ";
        //#endregion

        // #region FILTROS
        if (filtros.caja != 0){
            filtro += " AND v.idCaja = ?";
            params.push(filtros.caja);
        }

        if (filtros.cliente != 0){
            filtro += " AND v.idCliente = ?";
            params.push(filtros.cliente);
        }


        //Pagas/Impagas miran el estado de pago pero excluyen las anuladas: una venta dada de baja
        //no debe aparecer como "pagada" ni como "deuda" (su plata ya no cuenta). Las bajas solo
        //salen en "Anuladas" o en "Todas".
        if (filtros.estado == "Pagas")
            filtro += " AND vpag.realizado = 1 AND v.fechaBaja IS NULL";
        if (filtros.estado == "Impagas")
            filtro += " AND vpag.realizado = 0 AND v.fechaBaja IS NULL";
        if (filtros.estado == "Anuladas")
            filtro += " AND v.fechaBaja IS NOT NULL";

        //Por medio de pago (handoff_filtro_tipo_pago): cuenta el pago del momento de la venta, igual que los totales
        //del resumen (un cobro posterior de fiado no). EXISTS para que una venta combinada no salga dos veces.
        const idTipoPago = Number(filtros.idTipoPago);
        if (Number.isInteger(idTipoPago) && idTipoPago > 0){
            filtro += " AND EXISTS (SELECT 1 FROM ventas_pagos_detalle ftp WHERE ftp.idVenta = v.id AND ftp.idTPago = ? AND COALESCE(ftp.origen, 'venta') = 'venta')";
            params.push(idTipoPago);
        }

        //Filtro puntual por venta (drill-down desde la pantalla de cuenta corriente).
        //Parametrizado a diferencia del resto de los filtros de esta función.
        if (filtros.idVenta){
            filtro += " AND v.id = ? ";
            params.push(filtros.idVenta);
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
                " SELECT v.*, " +
                " vpag.monto, vpag.recargo, vpag.descuento, vpag.entrega, vpag.tipoModificador, vpag.realizado, " + //Pago
                " vfac.cae, vfac.caeVto, vfac.ticket, vfac.tipoFactura, vfac.neto, vfac.iva, vfac.dni, vfac.tipoDni, vfac.ptoVenta, vfac.condReceptor, " + //Factura
                " vfac.receptorNombre, vfac.receptorDireccion, " + //Receptor congelado al emitir (ver migracion 20260728100000)
                " COALESCE(cli.nombre, 'ELIMINADO') cliente, cli.razonSocial clienteRazonSocial, cli.direccion clienteDireccion, cli.telefono clienteTelefono, " +
                " lp.nombre nombreLista, " + //Lista de precios aplicada (handoff_multiprecio_venta_sonnet Fase 4); null si la venta no usó lista (flag off)
                " uv.nombre vendedor, COALESCE(pu.nombre, pu.hostname) puesto " +
                selectAcreditado +
                " FROM ventas v " +
                " INNER JOIN ventas_pago vpag ON vpag.idVenta = v.id " +
                " LEFT JOIN ventas_factura vfac ON vfac.idVenta = v.id " +
                " LEFT JOIN clientes cli ON cli.id = v.idCliente " +
                " LEFT JOIN listas_precio lp ON lp.id = v.idLista " +
                " LEFT JOIN usuarios uv ON uv.id = v.idVendedor " +
                " LEFT JOIN puestos pu ON pu.id = v.idPuesto " +
                joinAcreditado +
                " WHERE 1 = 1 " +
                filtro +
                " ORDER BY v.id DESC" +
                paginado +
                endCount;

        return {query, params};

    } catch (error) {
        throw error;
    }
}

//#region INSERT

// Vendedor de una venta nueva. NUNCA lanza por el valor recibido (handoff_ventas_por_vendedor §2.8): en
// "Finalizar y Facturar" el CAE ya está emitido cuando llega la venta. Con la opción activa se acepta cualquier
// usuario existente (activo o de baja); si no, el logueado; si tampoco existe, null.
async function ResolverVendedor(connection, activo:boolean, recibido:any, idLogueado:number | null): Promise<number | null> {
    const existe = async (id:number) => {
        if (!Number.isInteger(id) || id <= 0) return false;
        const [rows] = await connection.query('SELECT 1 FROM usuarios WHERE id = ?', [id]);
        return (rows as any[]).length > 0;
    };

    if (activo && recibido != null) {
        if (await existe(Number(recibido))) return Number(recibido);
        logger.warn({ type: 'VENTA_WARN', message: `Venta: se descartó el vendedor recibido (${String(recibido).slice(0, 20)}): no existe.`, modulo: 'ventasRepository' });
    }
    return idLogueado != null && await existe(idLogueado) ? idLogueado : null;
}

// Lectura simple usada para la idempotencia de Agregar() -- ver
// 20260922120000_ventas_idempotency_key.js. undefined si no hay venta con esa clave.
async function BuscarPorIdempotencyKey(connection, idempotencyKey:string): Promise<number | undefined> {
    const [rows] = await connection.query(
        'SELECT id FROM ventas WHERE idempotencyKey = ? LIMIT 1',
        [idempotencyKey]
    );
    return rows[0]?.id;
}

async function InsertVenta(connection, venta):Promise<number>{
    try {
        // Fase 3.4-A (§11.6): fecha y hora de la venta las pone MySQL. Antes salían del body, armadas con el
        // reloj de la PC del puesto (el informe 3.4-0 encontró 28 ventas con hora posterior a su propio pago).
        // El usuario no elige la fecha de la venta en ningún lado: siempre es "ahora". Si el front sigue
        // mandando venta.fecha / venta.hora, se ignoran.
        const consulta = " INSERT INTO ventas(idCaja, idCliente, fecha, hora, total, idLista, idempotencyKey, idVendedor, idPuesto) " +
                         " VALUES(?, ?, CURDATE(), DATE_FORMAT(NOW(), '%H:%i:%s'), ?, ?, ?, ?, ?) ";

        const parametros = [venta.idCaja, venta.cliente.id, venta.total, venta.idLista ?? null, venta.idempotencyKey ?? null,
                            venta.idVendedor, venta.idPuesto];
        const [resultado] = await connection.query(consulta, parametros) as [ResultSetHeader, any];
        return resultado.insertId;

    } catch (error) {
        throw error;
    }
}

// Tope alineado a ventas_pago.pagaCon DECIMAL(10,2) (ver migracion
// 20260710090000_ventas_pago_pagaCon.js). El front (imask) ya limita el
// tipeo a este valor; esta validacion es la red de seguridad server-side
// para no depender solo del front (ej. requests fuera de la app).
const PAGA_CON_MAX = 99999999.99;

async function InsertPagoVenta(connection, pago):Promise<void>{
    try {
        if (pago.pagaCon != null && (typeof pago.pagaCon !== 'number' || !Number.isFinite(pago.pagaCon) || Math.abs(pago.pagaCon) > PAGA_CON_MAX)) {
            throw new AppError(
                CodigoError.VALIDACION,
                `El monto ingresado en "Paga con" (${pago.pagaCon}) es invalido o supera el maximo permitido.`,
                400,
                { modulo: 'ventasRepository.InsertPagoVenta', pagaCon: pago.pagaCon }
            );
        }

        const consulta = " INSERT INTO ventas_pago(idVenta, monto, recargo, descuento, entrega, tipoModificador, realizado, pagaCon) " +
                         " VALUES(?, ?, ?, ?, ?, ?, ?, ?) ";

        const parametros = [pago.idVenta, pago.monto, pago.recargo, pago.descuento, pago.entrega, pago.tipoModificador, pago.realizado, pago.pagaCon ?? null];
        await connection.query(consulta, parametros);

    } catch (error) {
        throw error;
    }
}

async function InsertPagoVentaDetalle(connection, pago):Promise<void>{
    try {
        // origen = 'venta': pago original de la venta (los cobros posteriores de fiado van con 'cobro').
        const consulta = " INSERT INTO ventas_pagos_detalle(idVenta, idTPago, monto, origen) " +
                         " VALUES(?, ?, ?, 'venta') ";

        const parametros = [pago.idVenta, pago.tipoPago.id, pago.monto];
        await connection.query(consulta, parametros);
        
    } catch (error) {
        throw error; 
    }
}

async function InsertFacturaVenta(connection, factura):Promise<void>{
    try {
        //receptorNombre/receptorDireccion: snapshot del receptor al momento de emitir. El
        //comprobante es inmutable, asi que no se derivan de la tabla clientes al imprimir
        //(ver comprobanteService.mapearFactura y migracion 20260728100000).
        const consulta = " INSERT INTO ventas_factura(idVenta, cae, caeVto, ticket, tipoFactura, neto, iva, dni, tipoDni, ptoVenta, condReceptor, receptorNombre, receptorDireccion) " +
                         " VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ";

        const parametros = [factura.idVenta, factura.cae, moment(factura.caeVto).format('YYYY-MM-DD'), factura.ticket, factura.tipoComprobante, factura.neto, factura.iva, factura.dni, factura.tipoDni, factura.ptoVenta, factura.condReceptor, factura.receptorNombre ?? null, factura.receptorDireccion ?? null];
        await connection.query(consulta, parametros);

    } catch (error) {
        throw error; 
    }
}
//#endregion

//#region DETALLE VENTA
async function ObtenerDetalleVenta(connection, idVenta:number){
    try {
        const consulta = " SELECT dv.*, p.precio precioProducto, COALESCE(p.nombre, 'ELIMINADO') producto, p.soloPrecio FROM ventas_detalle dv " +
                         " LEFT JOIN productos p on p.id = dv.idProducto " +
                         " WHERE dv.idVenta = ?" +
                         " ORDER BY dv.id DESC ";

        const [rows] = await connection.query(consulta, [idVenta]);

        const detalles:DetalleVenta[] = [];

        if (Array.isArray(rows)) {
            for (let i = 0; i < rows.length; i++) { 
                const row = rows[i];
                
                let detalle:DetalleVenta = new DetalleVenta();
                detalle.id = row['id'];
                detalle.cantidad = row['cantidad'];
                detalle.nomProd = row['nomProd'];
                detalle.precio = parseFloat(row['precio']);
                detalle.costo = parseFloat(row['costo']);
                detalle.total = detalle.precio! * detalle.cantidad!;
                detalle.producto = new Producto({
                    id: row['idProducto'], 
                    nombre: row['producto'], 
                    soloPrecio: row['soloPrecio'] == 1 ? true : false, 
                    precio: parseFloat(row['precioProducto'])
                });


                detalles.push(detalle)
              }
        }

        return detalles;

    } catch (error) {
        throw error; 
    }
}

async function ObtenerDetallePagos(connection, idPedido:number){
    try {
        const consulta = " SELECT vd.*, tp.id idTipoPago, tp.nombre, tp.icono, tp.color FROM ventas_pagos_detalle vd " +
                         " INNER JOIN tipos_pago tp ON tp.id = vd.idTPago " +
                         " WHERE vd.idVenta = ?";

        const [rows] = await connection.query(consulta, [idPedido]);

        const detalles:DetallePago[] = [];

        if (Array.isArray(rows)) {
            for (let i = 0; i < rows.length; i++) { 
                const row = rows[i];
                
                let detalle:DetallePago = new DetallePago();
                detalle.idVenta = row['idVenta'];
                detalle.tipoPago = new TipoPago({
                    id: row['idTipoPago'],
                    nombre: row['nombre'],
                    icono: row['icono'],
                    color: row['color'],
                });
                detalle.monto = parseFloat(row['monto']);
                detalles.push(detalle)
              }
        }

        return detalles;

    } catch (error) {
        throw error; 
    }
}

async function InsertDetalleVenta(connection, detalle):Promise<void>{
    try {
        const consulta = " INSERT INTO ventas_detalle(idVenta, nomProd, idProducto, cantidad, costo, precio) " +
                         " VALUES(?, ?, ?, ?, ?, ?) ";

        
        const parametros = [detalle.idVenta, detalle.producto.nombre, detalle.producto.id, detalle.cantidad, detalle.costo, detalle.precio];
        await connection.query(consulta, parametros);
        
    } catch (error) {
        throw error; 
    }
}

//#endregion


export const VentasRepo = new VentasRepository();