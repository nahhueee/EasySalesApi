import moment from 'moment';
import { ResultSetHeader } from 'mysql2';
import db from '../db';
import { CajasRepo } from './cajasRepository';
import { esDeadlock, MENSAJE_CONCURRENCIA } from '../utils/concurrencia';
import { MovimientosRepo } from './movimientosRepository';
import { EventosRepo } from './eventosRepository';
import { auditoriaDesde } from '../utils/auditoria';
import { ID_TIPO_PAGO_EFECTIVO } from './cuentasCorsRepository';

// 'descuento' (haber) y 'recargo' (debe): ajuste que se aplica al pagar una factura completa.
// Su idReferencia apunta al PAGO que lo originó (documentos/handoff_proveedores_pago_factura_ajuste.md §3).
export type TipoMovimientoProveedor = 'apertura' | 'factura' | 'pago' | 'nota_credito' | 'ajuste' | 'descuento' | 'recargo';

const redondear2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// Pendiente de una factura (handoff §3): monto + recargos − pagos − descuentos, todos no anulados.
// Los DECIMAL llegan como string desde mysql2: se convierte con Number antes de operar.
const SQL_PENDIENTE_FACTURA = `
    SELECT f.debe
         + COALESCE((SELECT SUM(r.debe)  FROM proveedor_cuenta_movimientos r JOIN proveedor_cuenta_movimientos p ON p.id = r.idReferencia
                     WHERE r.tipo = 'recargo' AND r.anulado = 0 AND p.idReferencia = f.id), 0)
         - COALESCE((SELECT SUM(p.haber) FROM proveedor_cuenta_movimientos p
                     WHERE p.tipo = 'pago' AND p.anulado = 0 AND p.idReferencia = f.id), 0)
         - COALESCE((SELECT SUM(d.haber) FROM proveedor_cuenta_movimientos d JOIN proveedor_cuenta_movimientos p ON p.id = d.idReferencia
                     WHERE d.tipo = 'descuento' AND d.anulado = 0 AND p.idReferencia = f.id), 0) AS pendiente`;

export interface MovimientoProveedor {
    idProveedor: number;
    tipo: TipoMovimientoProveedor;
    descripcion: string;
    debe?: number;
    haber?: number;
    comprobante?: string | null;
    fechaVencimiento?: string | null;
    idTipoPago?: number | null;
    idCaja?: number | null;
    idReferencia?: number | null;
}

// Espejo de cuentaCorrienteRepository.ts, con la CONVENCIÓN DE SIGNO INVERTIDA a propósito:
//
//   clientes:    debe = lo que EL CLIENTE me debe
//   proveedores: debe = lo que YO le debo al PROVEEDOR
//
//   saldo > 0 ⇒ le debo plata al proveedor
//   saldo < 0 ⇒ le pagué de más / tengo saldo a cuenta
//   saldo = 0 ⇒ estamos al día
//
// Este es el bug más probable de todo el módulo: cualquiera que venga de leer el ledger de
// clientes va a asumir la convención al revés. Repetirlo en cada lugar que toque este archivo.
class ProveedorCuentaRepository {

    // Inserta un movimiento en el ledger y devuelve {id, saldo}. A diferencia de
    // CuentaCorrienteRepo.RegistrarMovimiento (que solo devuelve el saldo), acá hace falta
    // el insertId para que cajas_movimientos.idProveedorMovimiento pueda apuntar a esta fila
    // (PR 6 — registro de pago).
    //
    // IMPORTANTE: debe llamarse con una connection que ya tiene una transacción abierta por
    // el caller (alta con deuda inicial, registro de pago, etc.) — esta función no abre ni
    // cierra transacción ni libera la connection.
    async RegistrarMovimiento(connection, mov: MovimientoProveedor): Promise<{id:number, saldo:number}> {
        try {
            // Lockeamos la fila del proveedor (no el último movimiento) para serializar los
            // movimientos concurrentes de ese proveedor. Lockear "el último movimiento" falla
            // si el proveedor todavía no tiene ninguno (no hay fila que lockear), dejando una
            // ventana de carrera en el primer movimiento.
            await connection.query('SELECT id FROM proveedores WHERE id = ? FOR UPDATE', [mov.idProveedor]);

            const [ultimo] = await connection.query(
                'SELECT saldo FROM proveedor_cuenta_movimientos WHERE idProveedor = ? ORDER BY id DESC LIMIT 1',
                [mov.idProveedor]
            );

            const saldoAnterior = ultimo.length > 0 ? parseFloat(ultimo[0].saldo) : 0;
            // Number(...) y no solo "?? 0": mysql2 devuelve columnas DECIMAL como string, y
            // un caller podría pasar ese valor sin parsear. saldoAnterior + "150.00" concatena
            // en vez de sumar (ya pasó una vez en cuentaCorrienteRepository).
            const debe = Number(mov.debe ?? 0);
            const haber = Number(mov.haber ?? 0);
            const saldoNuevo = saldoAnterior + debe - haber;

            const ahora = moment();

            const [resultado] = await connection.query(
                `INSERT INTO proveedor_cuenta_movimientos
                    (idProveedor, fecha, hora, tipo, descripcion, comprobante, fechaVencimiento, debe, haber, saldo, idTipoPago, idCaja, idReferencia)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    mov.idProveedor,
                    ahora.format('YYYY-MM-DD'),
                    ahora.format('HH:mm'),
                    mov.tipo,
                    mov.descripcion,
                    mov.comprobante ?? null,
                    mov.fechaVencimiento ?? null,
                    debe,
                    haber,
                    saldoNuevo,
                    mov.idTipoPago ?? null,
                    mov.idCaja ?? null,
                    mov.idReferencia ?? null
                ]
            ) as [ResultSetHeader, any];

            return { id: resultado.insertId, saldo: saldoNuevo };

        } catch (error) {
            throw error;
        }
    }

    async ObtenerSaldo(idProveedor:number): Promise<number> {
        const connection = await db.getConnection();

        try {
            const [rows] = await connection.query(
                'SELECT saldo FROM proveedor_cuenta_movimientos WHERE idProveedor = ? ORDER BY id DESC LIMIT 1',
                [idProveedor]
            ) as [any[], any];

            return rows.length > 0 ? parseFloat(rows[0].saldo) : 0;

        } catch (error) {
            throw error;
        } finally {
            connection.release();
        }
    }

    // Disponible del fondo de proveedores de UNA caja puntual: fondoProveedores (declarado al
    // abrir/editar la caja, PR5) menos lo ya pagado con cargo a esa caja (pagos no anulados).
    // Es el tope real para un EMPLEADO (decisión 2026-08-10, corrige un primer intento con
    // parámetro global): el fondo se define por caja, no una vez para todo el comercio.
    //
    // Devuelve null si la caja no tiene fondo asignado (NULL, no 0 — "no usa el fondo" es un
    // estado distinto de "lo dejó en cero", ver migración de PR5).
    async ObtenerDisponibleFondo(idCaja: number): Promise<number | null> {
        const connection = await db.getConnection();

        try {
            const [cajaRows] = await connection.query(
                'SELECT fondoProveedores FROM cajas WHERE id = ?', [idCaja]
            ) as [any[], any];

            const fondo = cajaRows[0]?.fondoProveedores;
            if (fondo === null || fondo === undefined) return null;

            const [pagadoRows] = await connection.query(
                `SELECT COALESCE(SUM(haber), 0) AS pagado FROM proveedor_cuenta_movimientos
                 WHERE idCaja = ? AND tipo = 'pago' AND anulado = 0`,
                [idCaja]
            ) as [any[], any];

            const pagado = parseFloat(pagadoRows[0]?.pagado ?? 0);
            return parseFloat(fondo) - pagado;

        } catch (error) {
            throw error;
        } finally {
            connection.release();
        }
    }

    async ObtenerMovimientos(filtros:any){
        const connection = await db.getConnection();

        try {
            let { query: queryRegistros, params: paramsRegistros } = ObtenerQueryMovimientos(filtros,false);
            let { query: queryTotal, params: paramsTotal } = ObtenerQueryMovimientos(filtros,true);

            const rows = await connection.query(queryRegistros, paramsRegistros);
            const resultado = await connection.query(queryTotal, paramsTotal);

            return {total:resultado[0][0].total, registros:rows[0]};

        } catch (error) {
            throw error;
        } finally {
            connection.release();
        }
    }

    // Registra un pago a proveedor. Es el único método de todo el módulo que mueve plata real
    // y toca el arqueo (documentos/handoff_proveedores_fase2.md, PR6) — toda la secuencia va
    // en una sola transacción: si algo falla, no puede quedar un pago en el ledger sin su
    // SALIDA de caja, ni al revés.
    //
    // "comprobante": si viene, primero se registra una 'factura' (debe=monto) y después el
    // 'pago' (haber=monto) — el saldo vuelve al valor que tenía. Es el caso de "contado en el
    // acto" (el proveedor trae la mercadería y le pagan ahí mismo): un solo trámite en vez de
    // dos, y la libreta queda armada sola.
    async RegistrarPago(data:any, usuarioId?:number|string|null, puestoId?:string|null): Promise<string> {
        const connection = await db.getConnection();
        const auditoria = auditoriaDesde(usuarioId, puestoId);

        try {
            await connection.beginTransaction();

            const monto = Number(data.monto);
            if (!(monto > 0)) {
                await connection.rollback();
                return "El monto debe ser mayor a 0.";
            }

            const [provRows] = await connection.query(
                'SELECT id, nombre, fechaBaja FROM proveedores WHERE id = ?', [data.idProveedor]
            ) as [any[], any];
            const proveedor = provRows[0];

            if (!proveedor || proveedor.fechaBaja) {
                await connection.rollback();
                return "El proveedor no existe o está dado de baja.";
            }

            // Guard de efectivo en el backend (defensa en profundidad, no confiar solo en la
            // UI): idCaja solo se acepta si el medio de pago es EFECTIVO.
            const idCajaImputada = (Number(data.idTipoPago) === ID_TIPO_PAGO_EFECTIVO && data.idCaja)
                ? Number(data.idCaja)
                : null;

            if (idCajaImputada) {
                // Con lock y ANTES del lock del proveedor (orden global caja -> proveedor, §11.2; Fase 3.4-A).
                const cajaCerrada = await CajasRepo.IntentarAsegurarAbierta(connection, idCajaImputada,
                    `No se puede registrar el pago: la caja #${idCajaImputada} está cerrada. Reabrila para hacer cambios.`);
                if (cajaCerrada) {
                    await connection.rollback();
                    return cajaCerrada;
                }
            }

            const [tipoPagoRows] = await connection.query(
                'SELECT nombre FROM tipos_pago WHERE id = ?', [data.idTipoPago]
            ) as [any[], any];
            const nombreMedioPago = tipoPagoRows[0]?.nombre ?? 'medio de pago desconocido';

            // Pago vinculado a una factura pendiente, con recargo/descuento opcional (handoff §4.2).
            // Todo se valida ANTES de insertar nada: un rechazo no deja movimientos ni SALIDA de caja.
            const idFacturaElegida: number | null = data.idFactura ? Number(data.idFactura) : null;
            const ajusteIn = data.ajuste ?? null;
            let ajusteMonto = 0;
            let comprobanteFactura: string | null = null;

            if (idFacturaElegida && data.comprobante) {
                await connection.rollback();
                return "No se puede indicar una factura y un nro de comprobante a la vez.";
            }
            if (ajusteIn && !idFacturaElegida) {
                await connection.rollback();
                return "El recargo/descuento solo se puede aplicar sobre una factura.";
            }

            if (idFacturaElegida) {
                // Lock del proveedor (después del de la caja: orden global caja -> proveedor) para que
                // dos pagos simultáneos a la misma factura no pasen los dos el control de pendiente.
                await connection.query('SELECT id FROM proveedores WHERE id = ? FOR UPDATE', [data.idProveedor]);

                const [facRows] = await connection.query(
                    `${SQL_PENDIENTE_FACTURA}, f.comprobante
                     FROM proveedor_cuenta_movimientos f
                     WHERE f.id = ? AND f.tipo = 'factura' AND f.idProveedor = ? AND f.anulado = 0`,
                    [idFacturaElegida, data.idProveedor]
                ) as [any[], any];
                const pendienteFactura = facRows[0] ? redondear2(Number(facRows[0].pendiente)) : 0;

                if (!facRows[0] || !(pendienteFactura > 0)) {
                    await connection.rollback();
                    return "La factura no existe, no es de este proveedor o ya está saldada.";
                }
                comprobanteFactura = facRows[0].comprobante ?? null;

                if (!ajusteIn) {
                    if (redondear2(monto) > pendienteFactura) {
                        await connection.rollback();
                        return `El pago supera lo que falta pagar de la factura ($${pendienteFactura}).`;
                    }
                } else {
                    const numero = Number(ajusteIn.numero);
                    const esDescuento = ajusteIn.tipo === 'descuento';
                    if ((ajusteIn.tipo !== 'descuento' && ajusteIn.tipo !== 'recargo')
                        || (ajusteIn.modo !== 'porcentaje' && ajusteIn.modo !== 'monto')
                        || !(numero > 0)) {
                        await connection.rollback();
                        return "El recargo/descuento no es válido.";
                    }
                    ajusteMonto = redondear2(ajusteIn.modo === 'porcentaje' ? pendienteFactura * numero / 100 : numero);
                    if (!(ajusteMonto > 0) || (esDescuento && ajusteMonto >= pendienteFactura)) {
                        await connection.rollback();
                        return "El recargo/descuento no es válido.";
                    }
                    const totalAjustado = esDescuento ? pendienteFactura - ajusteMonto : pendienteFactura + ajusteMonto;
                    if (redondear2(monto) !== redondear2(totalAjustado)) {
                        await connection.rollback();
                        return "El monto no coincide con la factura más el recargo/descuento.";
                    }
                }
            }

            // Solo la factura creada en el acto (compra contado); la elegida ya existía.
            let idFactura: number | null = null;
            if (data.comprobante) {
                const factura = await this.RegistrarMovimiento(connection, {
                    idProveedor: data.idProveedor,
                    tipo: 'factura',
                    descripcion: 'Compra contado',
                    comprobante: data.comprobante,
                    debe: monto
                });
                idFactura = factura.id;
            }

            let descripcionPago = `Pago a proveedor ${proveedor.nombre} - ${nombreMedioPago}`;
            if (data.comprobante) descripcionPago += ` - comp. ${data.comprobante}`;
            if (idFacturaElegida) descripcionPago += ` - fact. ${comprobanteFactura ?? '#' + idFacturaElegida}`;
            if (data.observacion) descripcionPago += ` - ${data.observacion}`;

            const pago = await this.RegistrarMovimiento(connection, {
                idProveedor: data.idProveedor,
                tipo: 'pago',
                descripcion: descripcionPago,
                haber: monto,
                idTipoPago: Number(data.idTipoPago),
                idCaja: idCajaImputada,
                idReferencia: idFacturaElegida ?? idFactura
            });

            // Recargo/descuento: movimiento propio, vinculado al PAGO (no a la factura, para no
            // mezclarse con los 'ajuste' de anulación). No toca la caja: solo sale lo pagado.
            if (ajusteIn) {
                const esDescuento = ajusteIn.tipo === 'descuento';
                const detalle = ajusteIn.modo === 'porcentaje' ? `${Number(ajusteIn.numero)}%` : `$${Number(ajusteIn.numero)}`;
                await this.RegistrarMovimiento(connection, {
                    idProveedor: data.idProveedor,
                    tipo: esDescuento ? 'descuento' : 'recargo',
                    descripcion: `${esDescuento ? 'Descuento' : 'Recargo'} ${detalle} sobre factura ${comprobanteFactura ?? '#' + idFacturaElegida} - pago #${pago.id}`,
                    debe: esDescuento ? undefined : ajusteMonto,
                    haber: esDescuento ? ajusteMonto : undefined,
                    idReferencia: pago.id
                });
            }

            // Si se imputó a una caja (efectivo), registramos la SALIDA en la misma
            // transacción: atomicidad no negociable.
            if (idCajaImputada) {
                await MovimientosRepo.Agregar({
                    idCaja: idCajaImputada,
                    tipoMovimiento: 'SALIDA',
                    monto,
                    descripcion: `Pago a proveedor ${proveedor.nombre} - mov. #${pago.id}`,
                    idProveedorMovimiento: pago.id,
                    origenMov: 'proveedor'
                }, connection, auditoria);
            }

            // Auditoría (Fase 3.2-B). Con comprobante, el pago también generó una factura de
            // "compra contado" en el ledger: se registra como PROVEEDOR_FACTURA.
            if (idFactura !== null) {
                await EventosRepo.Registrar(connection, {
                    accion: 'PROVEEDOR_FACTURA',
                    entidad: 'proveedores',
                    entidadId: idFactura,
                    datosDespues: { idProveedor: Number(data.idProveedor), monto, comprobante: data.comprobante, origen: 'compra_contado' },
                    descripcion: `Compra contado a proveedor ${proveedor.nombre} por $${monto} - comp. ${data.comprobante}`,
                    auditoria,
                });
            }
            await EventosRepo.Registrar(connection, {
                accion: 'PROVEEDOR_PAGO',
                entidad: 'proveedores',
                entidadId: pago.id,
                datosDespues: {
                    idProveedor: Number(data.idProveedor),
                    monto,
                    idCaja: idCajaImputada,
                    idTipoPago: Number(data.idTipoPago),
                    ...(idFacturaElegida ? { idFactura: idFacturaElegida } : {}),
                    ...(ajusteIn ? { ajuste: { tipo: ajusteIn.tipo, modo: ajusteIn.modo, numero: Number(ajusteIn.numero), monto: ajusteMonto } } : {}),
                },
                descripcion: `Pago a proveedor ${proveedor.nombre} por $${monto} - ${nombreMedioPago}`,
                auditoria,
            });

            await connection.commit();


            return "OK";

        } catch (error:any) {
            await connection.rollback();
            if (esDeadlock(error)) return MENSAJE_CONCURRENCIA;
            throw error;
        } finally {
            connection.release();
        }
    }

    // Registra una compra a plazo (PR7 — Fase 3). A diferencia de RegistrarPago, no toca la
    // caja ni MovimientosRepo: cargar una factura es solo un `debe` en el ledger, la plata no
    // se mueve hasta que se paga. Abre su propia transacción porque no tiene un caller que
    // ya la abra (a diferencia de RegistrarMovimiento).
    async RegistrarFactura(data:any, usuarioId?:number|string|null, puestoId?:string|null): Promise<string> {
        const connection = await db.getConnection();
        const auditoria = auditoriaDesde(usuarioId, puestoId);

        try {
            await connection.beginTransaction();

            const monto = Number(data.monto);
            if (!(monto > 0)) {
                await connection.rollback();
                return "El monto debe ser mayor a 0.";
            }

            const [provRows] = await connection.query(
                'SELECT id, nombre, fechaBaja FROM proveedores WHERE id = ?', [data.idProveedor]
            ) as [any[], any];
            const proveedor = provRows[0];

            if (!proveedor || proveedor.fechaBaja) {
                await connection.rollback();
                return "El proveedor no existe o está dado de baja.";
            }

            let descripcion = `Factura de compra a proveedor ${proveedor.nombre}`;
            if (data.observacion) descripcion += ` - ${data.observacion}`;

            const factura = await this.RegistrarMovimiento(connection, {
                idProveedor: data.idProveedor,
                tipo: 'factura',
                descripcion,
                comprobante: data.comprobante ?? null,
                fechaVencimiento: data.fechaVencimiento ?? null,
                debe: monto
            });

            // Auditoría (Fase 3.2-B)
            await EventosRepo.Registrar(connection, {
                accion: 'PROVEEDOR_FACTURA',
                entidad: 'proveedores',
                entidadId: factura.id,
                datosDespues: { idProveedor: Number(data.idProveedor), monto, comprobante: data.comprobante ?? null },
                descripcion: `Factura de proveedor ${proveedor.nombre} por $${monto}`,
                auditoria,
            });

            await connection.commit();


            return "OK";

        } catch (error:any) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    // Facturas del proveedor que todavía tienen pendiente (handoff_proveedores_pago_factura_ajuste.md §4.1).
    // Más próximas a vencer primero; las sin vencimiento al final. Solo lectura.
    async ObtenerFacturasPendientes(idProveedor:number): Promise<any[]> {
        const connection = await db.getConnection();

        try {
            const [rows] = await connection.query(
                `${SQL_PENDIENTE_FACTURA}, f.id, f.comprobante, f.fecha, f.fechaVencimiento, f.debe AS monto
                 FROM proveedor_cuenta_movimientos f
                 WHERE f.idProveedor = ? AND f.tipo = 'factura' AND f.anulado = 0
                 ORDER BY (f.fechaVencimiento IS NULL), f.fechaVencimiento ASC, f.id ASC`,
                [idProveedor]
            ) as [any[], any];

            return rows
                .map(r => {
                    const monto = Number(r.monto);
                    const pendiente = redondear2(Number(r.pendiente));
                    return {
                        id: r.id,
                        comprobante: r.comprobante,
                        fecha: r.fecha,
                        fechaVencimiento: r.fechaVencimiento,
                        monto,
                        pagado: redondear2(monto - pendiente),
                        pendiente
                    };
                })
                .filter(f => f.pendiente > 0);

        } catch (error) {
            throw error;
        } finally {
            connection.release();
        }
    }

    // Cuántos pagos no anulados quedaron imputados a una factura puntual (idReferencia). Lo usa
    // el front ANTES de abrir el modal de confirmación de AnularFactura, para mostrar el aviso
    // "esta factura tiene pagos asociados" (documentos/handoff_proveedores_fase3_4.md, PR7) sin
    // tener que traer y filtrar toda la página de movimientos a mano.
    async ContarPagosImputados(idMovimientoFactura:number): Promise<number> {
        const connection = await db.getConnection();

        try {
            const [rows] = await connection.query(
                `SELECT COUNT(*) AS cantidad FROM proveedor_cuenta_movimientos
                 WHERE idReferencia = ? AND tipo = 'pago' AND anulado = 0`,
                [idMovimientoFactura]
            ) as [any[], any];

            return Number(rows[0]?.cantidad ?? 0);

        } catch (error) {
            throw error;
        } finally {
            connection.release();
        }
    }

    // Anula una factura. Mismo patrón que AnularPago: nunca DELETE, nunca se recalculan saldos
    // históricos. Compensa con un 'ajuste' (haber = monto de la factura) e idReferencia apunta
    // a la factura original, que queda marcada anulado=1 solo como flag de estado.
    //
    // No bloquea si tiene pagos imputados (idReferencia apuntando a ella): esos pagos quedan
    // como pago a cuenta, es una decisión de producto documentada en el plan, no un error. El
    // aviso previo lo maneja el front con ContarPagosImputados.
    async AnularFactura(data:any, usuarioId?:number|string|null, puestoId?:string|null): Promise<string> {
        const connection = await db.getConnection();
        const auditoria = auditoriaDesde(usuarioId, puestoId);

        try {
            await connection.beginTransaction();

            const [movRows] = await connection.query(
                'SELECT id, idProveedor, debe, anulado FROM proveedor_cuenta_movimientos WHERE id = ? AND tipo = ?',
                [data.idMovimiento, 'factura']
            ) as [any[], any];
            const movimiento = movRows[0];

            if (!movimiento) {
                await connection.rollback();
                return "La factura no existe.";
            }
            if (Number(movimiento.anulado) === 1) {
                await connection.rollback();
                return "Esta factura ya fue anulada.";
            }

            const ajusteFactura = await this.RegistrarMovimiento(connection, {
                idProveedor: movimiento.idProveedor,
                tipo: 'ajuste',
                descripcion: `Anulación de factura #${movimiento.id}`,
                haber: parseFloat(movimiento.debe),
                idReferencia: movimiento.id
            });

            await connection.query(
                'UPDATE proveedor_cuenta_movimientos SET anulado = 1 WHERE id = ?', [movimiento.id]
            );

            // Auditoría (Fase 3.2-B): entidadId es la factura original; el ajuste va en datosDespues.
            await EventosRepo.Registrar(connection, {
                accion: 'PROVEEDOR_FACTURA_ANULAR',
                entidad: 'proveedores',
                entidadId: Number(movimiento.id),
                datosAntes: { idProveedor: Number(movimiento.idProveedor), monto: Number(movimiento.debe) },
                datosDespues: { idMovimientoAjuste: ajusteFactura.id },
                descripcion: `Anulación de la factura de proveedor #${movimiento.id} por $${movimiento.debe}`,
                auditoria,
            });

            await connection.commit();


            return "OK";

        } catch (error:any) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    // Ajuste manual en cualquiera de los dos sentidos (aumenta o disminuye la deuda). Vía para
    // corregir una deuda inicial mal cargada, una diferencia de redondeo o una nota de crédito
    // informal del proveedor (documentos/plan_proveedores.md §5, PR7). Requiere ADMINISTRADOR
    // o ENCARGADO — el guard de rol lo hace el caller (proveedoresRoute), igual que anular-pago.
    async RegistrarAjuste(data:any, usuarioId?:number|string|null, puestoId?:string|null): Promise<string> {
        const connection = await db.getConnection();
        const auditoria = auditoriaDesde(usuarioId, puestoId);

        try {
            await connection.beginTransaction();

            const monto = Number(data.monto);
            if (!(monto > 0)) {
                await connection.rollback();
                return "El monto debe ser mayor a 0.";
            }
            if (data.sentido !== 'debe' && data.sentido !== 'haber') {
                await connection.rollback();
                return "El sentido del ajuste no es válido.";
            }
            if (!data.observacion) {
                await connection.rollback();
                return "El ajuste requiere una observación.";
            }

            const [provRows] = await connection.query(
                'SELECT id, nombre, fechaBaja FROM proveedores WHERE id = ?', [data.idProveedor]
            ) as [any[], any];
            const proveedor = provRows[0];

            if (!proveedor || proveedor.fechaBaja) {
                await connection.rollback();
                return "El proveedor no existe o está dado de baja.";
            }

            const ajuste = await this.RegistrarMovimiento(connection, {
                idProveedor: data.idProveedor,
                tipo: 'ajuste',
                descripcion: `Ajuste manual - ${data.observacion}`,
                debe: data.sentido === 'debe' ? monto : undefined,
                haber: data.sentido === 'haber' ? monto : undefined
            });

            // Auditoría (Fase 3.2-B)
            await EventosRepo.Registrar(connection, {
                accion: 'PROVEEDOR_AJUSTE',
                entidad: 'proveedores',
                entidadId: ajuste.id,
                datosDespues: { idProveedor: Number(data.idProveedor), monto, sentido: data.sentido },
                descripcion: `Ajuste manual del proveedor ${proveedor.nombre}: ${data.sentido === 'debe' ? '+' : '-'}$${monto}`,
                auditoria,
            });

            await connection.commit();


            return "OK";

        } catch (error:any) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    // Próxima fecha de vencimiento sin saldar, para el encabezado de la libreta. Si el saldo
    // global ya está en 0 o a favor, no tiene sentido mostrar vencimientos: el ledger no imputa
    // pago-a-factura (documentos/handoff_proveedores_fase3_4.md, §Límite conocido), así que un
    // saldo <= 0 es la única señal confiable de "está al día" sin armar imputación real.
    async ObtenerProximoVencimiento(idProveedor:number): Promise<string | null> {
        const saldo = await this.ObtenerSaldo(idProveedor);
        if (saldo <= 0) return null;

        const connection = await db.getConnection();

        try {
            const [rows] = await connection.query(
                `SELECT fechaVencimiento FROM proveedor_cuenta_movimientos
                 WHERE idProveedor = ? AND tipo = 'factura' AND anulado = 0 AND fechaVencimiento IS NOT NULL
                 ORDER BY fechaVencimiento ASC LIMIT 1`,
                [idProveedor]
            ) as [any[], any];

            return rows[0]?.fechaVencimiento ?? null;

        } catch (error) {
            throw error;
        } finally {
            connection.release();
        }
    }

    // Anula un pago. Espejo de CuentasCorsRepository.RevertirEstadoPago: nunca borra el
    // movimiento original, lo compensa con un 'ajuste' y marca el original con anulado=1 solo
    // como flag de estado (el saldo de filas históricas no se recalcula nunca — se corrige
    // hacia adelante con el movimiento compensatorio).
    async AnularPago(data:any, usuarioId?:number|string|null, puestoId?:string|null): Promise<string> {
        const connection = await db.getConnection();
        const auditoria = auditoriaDesde(usuarioId, puestoId);

        try {
            await connection.beginTransaction();

            const [movRows] = await connection.query(
                'SELECT id, idProveedor, tipo, haber, anulado FROM proveedor_cuenta_movimientos WHERE id = ?',
                [data.idMovimiento]
            ) as [any[], any];
            const movimiento = movRows[0];

            if (!movimiento) {
                await connection.rollback();
                return "El movimiento no existe.";
            }
            if (movimiento.tipo !== 'pago') {
                await connection.rollback();
                return "Solo se pueden anular movimientos de tipo pago.";
            }
            if (Number(movimiento.anulado) === 1) {
                await connection.rollback();
                return "Este pago ya fue anulado.";
            }

            // Si el pago estaba imputado a una caja, hay que revertir esa SALIDA. Bloqueamos si
            // esa caja ya fue finalizada (mismo criterio que RevertirEntregaDinero/
            // RevertirEstadoPago de clientes, decisión con Nahu 2026-07-23): no se altera el
            // arqueo de una caja ya cerrada, requiere ajuste manual.
            const [cmRows] = await connection.query(
                `SELECT cm.id, cm.idCaja, cm.monto, c.finalizada
                 FROM cajas_movimientos cm
                 INNER JOIN cajas c ON c.id = cm.idCaja
                 WHERE cm.idProveedorMovimiento = ? AND cm.tipoMovimiento = 'SALIDA'`,
                [data.idMovimiento]
            ) as [any[], any];
            const movCaja = cmRows[0];

            if (movCaja) {
                // Caja inmutable con lock, antes del lock del proveedor (§11.2; Fase 3.4-A).
                const cajaCerrada = await CajasRepo.IntentarAsegurarAbierta(connection, movCaja.idCaja,
                    `No se puede anular: la caja #${movCaja.idCaja} a la que se imputó este pago está cerrada. Reabrila para hacer cambios.`);
                if (cajaCerrada) {
                    await connection.rollback();
                    return cajaCerrada;
                }
            }

            const ajuste = await this.RegistrarMovimiento(connection, {
                idProveedor: movimiento.idProveedor,
                tipo: 'ajuste',
                descripcion: `Anulación de pago #${movimiento.id}`,
                debe: parseFloat(movimiento.haber),
                idReferencia: movimiento.id
            });

            // Único UPDATE de una fila histórica del ledger: es solo un flag de estado para que
            // la libreta pueda tacharla, el saldo de esa fila no se toca.
            await connection.query(
                'UPDATE proveedor_cuenta_movimientos SET anulado = 1 WHERE id = ?', [movimiento.id]
            );

            // Recargo/descuento que originó este pago: se compensa por separado y se marca anulado,
            // así la factura vuelve a quedar pendiente por el monto completo. No toca la caja.
            const [ajustesPago] = await connection.query(
                `SELECT id, tipo, debe, haber FROM proveedor_cuenta_movimientos
                 WHERE idReferencia = ? AND tipo IN ('descuento', 'recargo') AND anulado = 0`,
                [movimiento.id]
            ) as [any[], any];
            const idsAjustesExtra: number[] = [];
            for (const aj of ajustesPago) {
                const compensacion = await this.RegistrarMovimiento(connection, {
                    idProveedor: movimiento.idProveedor,
                    tipo: 'ajuste',
                    descripcion: `Anulación de ${aj.tipo} #${aj.id} (pago #${movimiento.id})`,
                    debe: aj.tipo === 'descuento' ? parseFloat(aj.haber) : undefined,
                    haber: aj.tipo === 'recargo' ? parseFloat(aj.debe) : undefined,
                    idReferencia: aj.id
                });
                await connection.query('UPDATE proveedor_cuenta_movimientos SET anulado = 1 WHERE id = ?', [aj.id]);
                idsAjustesExtra.push(compensacion.id);
            }

            // La ENTRADA compensatoria apunta al movimiento de AJUSTE, no al pago original, para
            // mantener la relación 1:1 entre fila de caja y fila de ledger.
            if (movCaja) {
                await MovimientosRepo.Agregar({
                    idCaja: movCaja.idCaja,
                    tipoMovimiento: 'ENTRADA',
                    monto: movCaja.monto,
                    descripcion: `Anulación de pago a proveedor - mov. #${ajuste.id}`,
                    idProveedorMovimiento: ajuste.id,
                    origenMov: 'proveedor'
                }, connection, auditoria);
            }

            // Auditoría (Fase 3.2-B): entidadId es el pago original; el ajuste va en datosDespues.
            await EventosRepo.Registrar(connection, {
                accion: 'PROVEEDOR_PAGO_ANULAR',
                entidad: 'proveedores',
                entidadId: Number(movimiento.id),
                datosAntes: {
                    idProveedor: Number(movimiento.idProveedor),
                    monto: Number(movimiento.haber),
                    idCaja: movCaja ? movCaja.idCaja : null,
                },
                datosDespues: { idMovimientoAjuste: ajuste.id, ...(idsAjustesExtra.length ? { idMovimientosAjusteExtra: idsAjustesExtra } : {}) },
                descripcion: `Anulación del pago a proveedor #${movimiento.id} por $${movimiento.haber}`,
                auditoria,
            });

            await connection.commit();


            return "OK";

        } catch (error:any) {
            await connection.rollback();
            if (esDeadlock(error)) return MENSAJE_CONCURRENCIA;
            throw error;
        } finally {
            connection.release();
        }
    }
}

// Con parámetros bindeados (como cuentasCorsRepository.ObtenerQueryMovimientos), no por
// concatenación de valores (a diferencia de movimientosRepository.ObtenerQuery).
function ObtenerQueryMovimientos(filtros:any, esTotal:boolean):{query:string, params:any[]}{
    let paginado:string = "";
    let count:string = "";
    let endCount:string = "";
    let params:any[] = [filtros.idProveedor];

    // Chips "todos" / "facturas" / "pagos" de la libreta (documentos/handoff_proveedores_fase3_4.md,
    // PR7). "todos" no filtra: siguen viéndose apertura/nota_credito/ajuste, que no tienen chip
    // propio. Bindeado, no concatenado, mismo criterio que el resto del archivo.
    let filtroTipo = "";
    if (filtros.tipo === 'facturas') {
        filtroTipo = " AND tipo = ? ";
        params.push('factura');
    } else if (filtros.tipo === 'pagos') {
        filtroTipo = " AND tipo = ? ";
        params.push('pago');
    }

    if (esTotal){
        count = "SELECT COUNT(*) AS total FROM ( ";
        endCount = " ) as subquery";
    } else {
        if (filtros.tamanioPagina != null){
            paginado = " LIMIT ? OFFSET ? ";
            params.push(filtros.tamanioPagina, (filtros.pagina - 1) * filtros.tamanioPagina);
        }
    }

    const query = count +
        " SELECT id, fecha, hora, tipo, descripcion, comprobante, fechaVencimiento, debe, haber, saldo, idTipoPago, idCaja, idReferencia, anulado " +
        " FROM proveedor_cuenta_movimientos " +
        " WHERE idProveedor = ? " +
        filtroTipo +
        " ORDER BY id DESC " +
        paginado +
        endCount;

    return {query, params};
}

export const ProveedorCuentaRepo = new ProveedorCuentaRepository();
