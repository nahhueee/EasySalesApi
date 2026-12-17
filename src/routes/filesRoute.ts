import {Router, Request, Response} from 'express';
import { upload, fullPath, uploadPath } from '../conf/upload_config'; // Importar configuración de Multer y las variables
import logger from '../logger/loggerGeneral';
import { v4 as uuid } from 'uuid';
const router : Router  = Router();
const path = require('path');
const fsSync = require('fs');

import { procesarExcel } from '../services/excelService';
import { LeerPrimerasFilas, ProcesarListaPrecios } from '../services/importacionListaPreciosService';
import { ParametrosRepo, normalizarParametrosImpresion } from '../data/parametrosRepository';
import { ProductosRepo } from '../data/productosRepository';
import { ComprobanteService } from '../services/comprobanteService';
import { CierreCajaServ } from '../services/cierreCajaService';
import { ImpresionTermicaServ } from '../services/impresionTermicaService';
import { AppError } from '../logger/AppError';
import { CodigoError } from '../logger/CodigosError';
import { datosAuditoria } from '../utils/auditoria';
import { destinoPrincipal, resolverDestinoComprobante, resolverDestinoPorPapel } from '../services/impresion/destinoImpresion';
const ComprobanteServ = new ComprobanteService();

//#region IMPRESION DE PDFS
const fs = require('fs');


// handoff_impresora_a4_facturas.md §4.4: el destino se resuelve ANTES de generar el PDF (un 400 no gasta render).
// Errores como {code, message}: un AppError sale tal cual; cualquier otro se envuelve con el mismo mensaje de siempre.
router.post('/imprimir-pdf', async (req: Request, res: Response, next) => {
  try {
    const venta = req.body.venta;
    const tipoComprobante = req.body.tipoComprobante;
    const parametrosImpresion = await ParametrosRepo.ObtenerParametrosImpresion();

    // Solo la factura sigue la config de A4; el ticket interno va siempre por la principal y ignora `destino`.
    const destino = tipoComprobante === 'factura'
      ? resolverDestinoComprobante(parametrosImpresion, req.body.destino)
      : destinoPrincipal(parametrosImpresion);
    const pdfBuffer = await ComprobanteServ.generarComprobantePDF(venta, { ...parametrosImpresion, papel: destino.papel }, tipoComprobante)

    //Enviar a la impresora (driver o ESC/POS según los parámetros; el servicio maneja el temporal)
    await ImpresionTermicaServ.imprimirPDF(pdfBuffer, parametrosImpresion, destino);

    res.status(200).json('OK');

  } catch (error: any) {
    const msg = "Error al imprimir el documento.";
    logger.error(msg + " " + error.message);
    if (error instanceof AppError) return next(error);
    next(new AppError(CodigoError.INTERNAL_ERROR, msg, 500, { modulo: 'filesRoute.imprimir-pdf' }, error));
  }
});

router.post('/imprimir-pdf-nota-credito', async (req: Request, res: Response, next) => {
  try {
    const nc = req.body.nc;
    const parametrosImpresion = await ParametrosRepo.ObtenerParametrosImpresion();
    const destino = resolverDestinoComprobante(parametrosImpresion, req.body.destino);
    const pdfBuffer = await ComprobanteServ.generarNotaCreditoPDF(nc, { ...parametrosImpresion, papel: destino.papel });

    //Enviar a la impresora (driver o ESC/POS según los parámetros; el servicio maneja el temporal)
    await ImpresionTermicaServ.imprimirPDF(pdfBuffer, parametrosImpresion, destino);

    res.status(200).json('OK');

  } catch (error: any) {
    const msg = "Error al imprimir la nota de crédito.";
    logger.error(msg + " " + error.message);
    if (error instanceof AppError) return next(error);
    next(new AppError(CodigoError.INTERNAL_ERROR, msg, 500, { modulo: 'filesRoute.imprimir-pdf-nota-credito' }, error));
  }
});

// Vista previa de Preferencias > Impresión: renderiza datos de ejemplo con la configuración
// que el usuario está editando (borrador sin guardar), superpuesta a la guardada. No imprime
// ni consulta a ARCA — ver ComprobanteService.generarVistaPrevia().
const TIPOS_VISTA_PREVIA = ['interno', 'factura', 'presupuesto'];

router.post('/vista-previa-comprobante', async (req: Request, res: Response) => {
  try {
    const { tipo, parametros } = req.body ?? {};

    if (!TIPOS_VISTA_PREVIA.includes(tipo)) {
      res.status(400).send('Tipo de vista previa inválido.');
      return;
    }

    const guardados = await ParametrosRepo.ObtenerParametrosImpresion();
    const borrador  = { ...guardados, ...normalizarParametrosImpresion(parametros) };

    const pdfBuffer = await ComprobanteServ.generarVistaPrevia(tipo, borrador);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename=vista-previa.pdf');
    res.send(pdfBuffer);

  } catch (error: any) {
    let msg = "Error al generar la vista previa.";
    logger.error(msg + " " + error.message);
    res.status(500).send(msg);
  }
});

router.post('/ver-comprobante/:tipoComprobante', async (req: Request, res: Response) => {
  try {
    const parametrosImpresion = await ParametrosRepo.ObtenerParametrosImpresion();
    const tipo = req.params.tipoComprobante;

    const pdfBuffer = await ComprobanteServ.generarComprobantePDF(req.body, parametrosImpresion, tipo);

    // Devolver el PDF
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename=comprobante.pdf');
    res.send(pdfBuffer);

  } catch (error: any) {
    let msg = "Error al generar el comprobante.";
    logger.error(msg + " " + error.message);
    res.status(500).send(msg);
  }
});

// Vista previa de una Nota de Crédito (sin imprimir) — mismo patrón que /ver-comprobante,
// usando el mismo generador que /imprimir-pdf-nota-credito. Hoy el flujo de NC solo soporta
// impresión silenciosa; esto habilita "Ver" desde el historial de NCs de una venta.
router.post('/ver-comprobante-nota-credito', async (req: Request, res: Response) => {
  try {
    const nc = req.body.nc;
    const parametrosImpresion = await ParametrosRepo.ObtenerParametrosImpresion();
    const pdfBuffer = await ComprobanteServ.generarNotaCreditoPDF(nc, parametrosImpresion);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename=nota-credito.pdf');
    res.send(pdfBuffer);

  } catch (error: any) {
    let msg = "Error al generar la nota de crédito.";
    logger.error(msg + " " + error.message);
    res.status(500).send(msg);
  }
});

// Resumen de caja (Fase 3.4-C). Body: { idCaja, idCierre?, papel? }. Lo que se imprime lo decide
// CierreCajaServ.ArmarImpresion (foto del cierre / parcial / arqueo ciego); acá solo se valida y se entrega.
// Errores con AppError ({code, message}), como cajasRoute (no el res.status(500).send de las rutas viejas).
const PAPELES_RESUMEN = ['58mm', '80mm', 'A4'];

function leerPedidoResumenCaja(req: Request): { idCaja: number; idCierre: number | null; papel: string | undefined } {
  const { idCaja, idCierre, papel } = req.body ?? {};
  const modulo = 'filesRoute.resumen-caja';

  const caja = Number(idCaja);
  if (!Number.isInteger(caja) || caja <= 0) {
    throw new AppError(CodigoError.VALIDACION, 'El número de caja no es válido.', 400, { modulo, idCaja });
  }
  let cierre: number | null = null;
  if (idCierre !== undefined && idCierre !== null && idCierre !== '') {
    cierre = Number(idCierre);
    if (!Number.isInteger(cierre) || cierre <= 0) {
      throw new AppError(CodigoError.VALIDACION, 'El número de cierre no es válido.', 400, { modulo, idCierre });
    }
  }
  if (papel !== undefined && papel !== null && !PAPELES_RESUMEN.includes(papel)) {
    throw new AppError(CodigoError.VALIDACION, `Papel no válido. Usá ${PAPELES_RESUMEN.join(', ')}.`, 400, { modulo, papel });
  }
  return { idCaja: caja, idCierre: cierre, papel: papel ?? undefined };
}

// Papel: el pedido, si no el de los parámetros, si no 80mm.
async function generarResumenCajaPDF(req: Request): Promise<{ pdf: Buffer; parametros: any; papel: string }> {
  const { idCaja, idCierre, papel } = leerPedidoResumenCaja(req);
  const { usuarioId } = datosAuditoria(req);

  const parametros = await ParametrosRepo.ObtenerParametrosImpresion();
  if (!parametros) {
    throw new AppError(CodigoError.VALIDACION, 'Todavía no hay parámetros de impresión configurados.', 400,
      { modulo: 'filesRoute.resumen-caja' });
  }
  const datos = await CierreCajaServ.ArmarImpresion(idCaja, idCierre, usuarioId);
  const papelEfectivo = papel ?? parametros.papel ?? '80mm';
  const pdf = await ComprobanteServ.generarResumenCajaPDF(datos, parametros, papelEfectivo);
  return { pdf, parametros, papel: papelEfectivo };
}

router.post('/imprimir-resumen-caja', async (req: Request, res: Response, next) => {
  try {
    const { pdf, parametros, papel: papelEfectivo } = await generarResumenCajaPDF(req);
    const destino = resolverDestinoPorPapel(parametros, papelEfectivo);   // §2.5: A4 -> impresora A4 (o 400)

    try {
      await ImpresionTermicaServ.imprimirPDF(pdf, parametros, destino);
    } catch (errorImpresion: any) {
      if (errorImpresion instanceof AppError) throw errorImpresion;   // ya trae el mensaje claro (ESC/POS)
      logger.error(`Resumen de caja: falló la impresión en "${destino.impresora}". ${errorImpresion?.message ?? errorImpresion}`);
      throw new AppError(CodigoError.INTERNAL_ERROR,
        `No se pudo imprimir en la impresora configurada (${destino.impresora ?? 'sin nombre'}). Revisá que esté encendida y conectada.`,
        500, { modulo: 'filesRoute.imprimir-resumen-caja' }, errorImpresion);
    }

    res.status(200).json('OK');

  } catch (error: any) {
    if (error instanceof AppError) return next(error);
    next(new AppError(CodigoError.INTERNAL_ERROR, 'Error al generar el resumen de caja.', 500, { modulo: 'filesRoute.imprimir-resumen-caja' }, error));
  }
});

router.post('/ver-resumen-caja', async (req: Request, res: Response, next) => {
  try {
    const { pdf } = await generarResumenCajaPDF(req);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename=resumen-caja.pdf');
    res.send(pdf);

  } catch (error: any) {
    if (error instanceof AppError) return next(error);
    next(new AppError(CodigoError.INTERNAL_ERROR, 'Error al generar el resumen de caja.', 500, { modulo: 'filesRoute.ver-resumen-caja' }, error));
  }
});

//#endregion

//#region IMPORTACION DE EXCEL
router.post('/importar-excel', upload.single('excel'), async (req, res) => {
  try {
    const tipoPrecio = req.body.tipoPrecio;
    const resultado = await procesarExcel(fullPath, tipoPrecio);

    // PR 1.2b (handoff_repuestos_fases1_2_3.md) — codigos que ya existen en la base.
    // No son errores: el usuario decide en el preview si actualiza o suma stock. Se resuelven
    // en una sola consulta por lotes (ObtenerCodigosExistentes), no una por fila.
    const codigosExistentes = await ProductosRepo.ObtenerCodigosExistentes(
      resultado.datosValidos.map((fila: any) => fila.codigo)
    );
    const setCodigosExistentes = new Set(codigosExistentes);
    const advertencias = resultado.datosValidos
      .filter((fila: any) => setCodigosExistentes.has(fila.codigo.toString().trim().toUpperCase()))
      .map((fila: any) => ({
        fila: fila.filaExcel,
        codigo: fila.codigo,
        mensaje: `El código ${fila.codigo} ya existe en la base. Se va a actualizar según la acción elegida.`
      }));

    res.json({ ...resultado, advertencias });

  } catch(error:any){
        let msg = "Error al intentar importar el excel.";
        logger.error(msg + " " + error.message);
        res.status(500).send(msg);
    }
});
//#endregion

//#region IMPORTACION DE PRECIOS DE PROVEEDOR (MVP)
// documentos/handoff_importacion_precios_proveedor.md -- flujo de 2 pasos, distinto de
// /importar-excel de arriba. Paso 1 sube el archivo y devuelve su nombre; paso 2 lo recibe
// explícito en el body y NO depende de `fullPath` (prohibición 5 del handoff: esa variable de
// módulo mutable guarda el path del último archivo subido en TODO el proceso, y acá hay dos
// requests separados).
router.post('/previsualizar-lista-precios', upload.single('excel'), async (req: Request, res: Response) => {
  try {
    if (!req.file) {
      return res.status(400).json({ mensaje: 'No se recibió ningún archivo.' });
    }

    const archivo = req.file.filename;
    const filas = LeerPrimerasFilas(req.file.path);

    res.json({ archivo, filas });

  } catch (error: any) {
    let msg = "Error al previsualizar la lista de precios.";
    logger.error(msg + " " + error.message);
    res.status(500).send(msg);
  }
});

router.post('/procesar-lista-precios', async (req: Request, res: Response) => {
  try {
    const { archivo, filaHeader, colCodigo, colPrecio, idProveedor } = req.body;

    if (!archivo || filaHeader == null || !colCodigo || !colPrecio || !idProveedor) {
      return res.status(400).json({ mensaje: 'Faltan parámetros: archivo, filaHeader, colCodigo, colPrecio o idProveedor.' });
    }

    // Nunca aceptar un path del cliente -- se sanea con basename y se reconstruye sobre
    // uploadPath, server-side (handoff, prohibición 5).
    const nombreArchivo = path.basename(archivo);
    const rutaAbsoluta = path.join(uploadPath, nombreArchivo);

    if (!fsSync.existsSync(rutaAbsoluta)) {
      return res.status(404).json({ mensaje: 'No se encontró el archivo subido. Volvé a cargarlo.' });
    }

    const resultado = await ProcesarListaPrecios({
      rutaArchivo: rutaAbsoluta,
      filaHeader: Number(filaHeader),
      colCodigo,
      colPrecio,
      idProveedor: Number(idProveedor),
    });

    res.json(resultado);

  } catch (error: any) {
    let msg = "Error al procesar la lista de precios.";
    logger.error(msg + " " + error.message);
    res.status(500).send(msg);
  }
});
//#endregion

// Export the router
export default router; 