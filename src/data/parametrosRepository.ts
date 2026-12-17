import db from '../db';
import { Parametro } from '../models/Parametro';
import { esNombreLogoValido } from '../services/logoService';
import { AppError } from '../logger/AppError';
import { CodigoError } from '../logger/CodigosError';
import { Auditoria } from '../models/Evento';
import { SIN_AUDITORIA } from '../utils/auditoria';
import { EventosRepo } from './eventosRepository';
import { diffCampos } from '../utils/diffEvento';

// Claves que la App escribe por PUT /parametros/actualizar (handoff 3.5-DE §3.6 y §7). Origen en EasySalesApp:
//   dni -> identidad.component · proveedores, repuestos, configComercioRevisada -> preferencias.component
//   habilitaServidor -> servidor.component
// Cualquier otra clave se rechaza: la configuración del comercio va por /parametros/comercio y el resto no se edita desde afuera.
export const CLAVES_PARAMETROS_EDITABLES = ['dni', 'proveedores', 'repuestos', 'configComercioRevisada', 'habilitaServidor'];

// Campos de parametros_facturacion que entran al evento. No hay certificado ni clave en este endpoint, y aunque el body
// los trajera nunca se copian: el evento se arma solo con esta lista.
const CAMPOS_FACTURACION = ['condicion', 'cuil', 'puntoVta', 'razon', 'direccion'];

// ─── parametros_impresion: columnas editables y cómo normalizar cada valor ───────────────────
const texto = (max: number) => (v: any) => String(v ?? '').trim().slice(0, max);
const textoOpcional = (max: number) => (v: any) => texto(max)(v) || null;
const booleano = (v: any) => (v === false || v === 0 || v === 'false' || v === '0') ? 0 : (v ? 1 : 0);
const entero = (v: any) => Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0;

// Entero estricto: devuelve undefined si no es un número entero (a diferencia de `entero`, que cae a 0).
const enteroEstricto = (v: any): number | undefined => {
  if (v === null || v === '' || typeof v === 'boolean') return undefined;
  const n = Number(v);
  return Number.isInteger(n) ? n : undefined;
};
const enteroEnRango = (min: number, max: number) => (v: any) => {
  const n = enteroEstricto(v);
  return (n !== undefined && n >= min && n <= max) ? n : undefined;
};

const CAMPOS_IMPRESION: Record<string, (v: any) => any> = {
  impresora:            texto(100),
  papel:                texto(10),
  margenIzq:            entero,
  margenDer:            entero,
  nomLocal:             texto(100),
  desLocal:             texto(100),
  dirLocal:             texto(150),
  telefonoLocal:        textoOpcional(30),
  mensajeExtra:         textoOpcional(200),
  textoObservaciones:   (v: any) => texto(60)(v) || 'Observaciones',
  mostrarObservaciones: booleano,
  mostrarDireccion:     booleano,
  mostrarTelefono:      booleano,
  mostrarMensaje:       booleano,
  // null/'' = quitar el logo; un nombre con el formato que genera el server (ver logoService) = ese
  // logo; cualquier otra cosa devuelve undefined y se IGNORA (un valor hostil o un bug del front
  // no debe borrar el logo vigente).
  logo:                 (v: any) => (v === null || v === '') ? null : (esNombreLogoValido(v) ? v : undefined),
  mostrarLogo:          booleano,
  mostrarNombre:        booleano,
  // Impresión térmica directa (handoff_impresion_escpos.md §4). Valor inválido => undefined => se ignora.
  modoImpresion:        (v: any) => { const m = String(v ?? '').trim().toUpperCase(); return (m === 'DRIVER' || m === 'ESCPOS') ? m : undefined; },
  // Segunda impresora A4 (handoff_impresora_a4_facturas.md §4.1). Valor inválido => undefined => se ignora.
  impresoraA4:          textoOpcional(100),
  destinoFactura:       (v: any) => { const d = String(v ?? '').trim().toUpperCase(); return (d === 'TICKET' || d === 'A4' || d === 'PREGUNTAR') ? d : undefined; },
  escposUmbral:         enteroEnRango(60, 220),
  escposAvance:         enteroEnRango(0, 10),
  escposAncho:          (v: any) => { const n = enteroEstricto(v); return (n === 384 || n === 512 || n === 576) ? n : undefined; },
};

/**
 * Whitelist + normalización de un body de parametros_impresion: descarta claves desconocidas,
 * recorta strings, coerciona booleanos/enteros y omite lo que no viene (undefined). Lo usan el
 * UPDATE (ActualizarImpresion) y la vista previa (borrador sin guardar) — una sola definición
 * de qué es un valor válido.
 */
export function normalizarParametrosImpresion(data: any): Record<string, any> {
  const resultado: Record<string, any> = {};
  for (const [columna, normalizar] of Object.entries(CAMPOS_IMPRESION)) {
    if (data?.[columna] === undefined) continue;
    const valor = normalizar(data[columna]);
    if (valor === undefined) continue;   // valor inválido: se ignora, no se pisa el actual
    resultado[columna] = valor;
  }
  return resultado;
}

class ParametrosRepository{

  async ObtenerParametros(clave:string){
    const connection = await db.getConnection();

    try {
        
        let consulta = `SELECT valor FROM parametros WHERE clave = ?`;
        const rows = await connection.query(consulta,[clave]);
      
        if(rows[0][0]){
          if(rows[0][0].valor!="")
            return rows[0][0].valor
        }
        return null;

    } catch (error:any) {
        throw error;
    } finally{
        connection.release();
    }
  }

  async ActualizarParametro(data:any, auditoria: Auditoria = SIN_AUDITORIA): Promise<string>{
    if (!CLAVES_PARAMETROS_EDITABLES.includes(String(data?.clave))) {
        throw new AppError(CodigoError.VALIDACION, 'El parámetro indicado no se puede modificar.', 400,
            { modulo: 'parametrosRepository.ActualizarParametro', clave: data?.clave });
    }
    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        const [antes] = await connection.query<any[]>('SELECT valor FROM parametros WHERE clave = ? FOR UPDATE', [data.clave]);

        await connection.query(`UPDATE parametros SET valor = ? WHERE clave = ?`, [data.valor, data.clave]);

        if (antes[0] && String(antes[0].valor ?? '') !== String(data.valor ?? '')) {
            await EventosRepo.Registrar(connection, {
                accion: 'PARAMETRO_ACTUALIZAR',
                entidad: 'parametros',
                datosAntes: { clave: data.clave, valor: antes[0].valor },
                datosDespues: { clave: data.clave, valor: data.valor },
                descripcion: `Parámetro ${data.clave}: "${String(antes[0].valor ?? '').slice(0, 60)}" → "${String(data.valor ?? '').slice(0, 60)}"`,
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

  async ActualizarFacturacion(data:any, auditoria: Auditoria = SIN_AUDITORIA): Promise<string>{
    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        const [antesRows] = await connection.query<any[]>('SELECT condicion, cuil, puntoVta, razon, direccion FROM parametros_facturacion LIMIT 1 FOR UPDATE');

        const consulta = `UPDATE parametros_facturacion 
                          SET 
                          condicion = ?, 
                          cuil = ?, 
                          puntoVta = ?,
                          razon = ?,
                          direccion = ?`;

        const parametros = [data.condicion, data.cuil, data.puntoVta, data.razon, data.direccion];
        
        await connection.query(consulta, parametros);

        if (antesRows[0]) {
            // cuil y puntoVta salen de la base como texto (BIGINT) y del front como número: se normalizan para comparar y registrar.
            const norm = (o: any) => ({ ...o, cuil: o.cuil == null ? null : Number(o.cuil), puntoVta: o.puntoVta == null ? null : Number(o.puntoVta) });
            const diff = diffCampos(norm(antesRows[0]), norm(data), CAMPOS_FACTURACION);
            if (diff) {
                await EventosRepo.Registrar(connection, {
                    accion: 'FACTURACION_CONFIG_ACTUALIZAR',
                    entidad: 'parametros',
                    datosAntes: diff.antes,
                    datosDespues: diff.despues,
                    descripcion: `Configuración de facturación modificada: ${Object.keys(diff.despues).join(', ')}`,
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

  /**
   * Actualiza parametros_impresion (tabla de una sola fila) armando el UPDATE desde una
   * whitelist de columnas con nombre — antes era posicional (un `?` mal ordenado guardaba un
   * campo en otro sin error). Agregar una preferencia = una línea en CAMPOS_IMPRESION.
   * Solo se actualizan las claves presentes en `data`: un caller que no conoce un campo
   * nuevo no lo pisa.
   */
  async ActualizarImpresion(data:any): Promise<string>{
    const connection = await db.getConnection();
    try {
        const campos = normalizarParametrosImpresion(data);
        const columnas = Object.keys(campos);

        if (!columnas.length) return "OK";

        const sets = columnas.map(c => `${c} = ?`).join(', ');
        await connection.query(`UPDATE parametros_impresion SET ${sets}`, Object.values(campos));
        return "OK";

    } catch (error:any) {
        throw error;
    } finally{
        connection.release();
    }
  }

  async ObtenerParametrosImpresion(){
    const connection = await db.getConnection();

    try {
        
        const rows = await connection.query(`SELECT * FROM parametros_impresion`);
      
        if(rows[0][0]){
          return rows[0][0];
        }
        return null;

    } catch (error:any) {
        throw error;
    } finally{
        connection.release();
    }
  }
  
  async ObtenerParametrosFacturacion(){
    const connection = await db.getConnection();

    try {
        
        const rows = await connection.query(`SELECT * FROM parametros_facturacion`);
      
        if(rows[0][0]){
          return rows[0][0];
        }
        return null;

    } catch (error:any) {
        throw error;
    } finally{
        connection.release();
    }
  }

}


export const ParametrosRepo = new ParametrosRepository();