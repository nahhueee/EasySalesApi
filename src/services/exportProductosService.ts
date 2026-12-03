import path from "path";
import PdfPrinter from 'pdfmake';
import * as XLSX from 'xlsx';
import db from '../db';
import logger from '../logger/loggerGeneral';
import { ProductosRepo } from "../data/productosRepository";
import { ParametrosRepo } from "../data/parametrosRepository";
import { ListasRepo } from "../data/listasRepository";
import { EventosRepo } from "../data/eventosRepository";
import { ObtenerCargoBackend } from "../utils/permisos";
import { Auditoria } from "../models/Evento";
import { Producto } from "../models/Producto";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const bwipjs = require('bwip-js');

// ─────────────────────────────────────────────────────────────────────────────
// Export de productos (PR C1, handoff_faltantes_pedido_proveedor.md).
//
// El contrato (POST /productos/exportar) es genérico desde el día uno aunque hoy
// solo exista una plantilla válida ('pedido_proveedor') y un formato ('pdf'). Cuando
// entren "Lista de precios" y "Listado completo" (handoff_filtros_export_productos.md)
// se agregan valores a los arrays de abajo, no se cambia la firma de exportar().
//
// Mecánica de generación de PDF copiada de etiquetaService.ts (PdfPrinter/pdfmake,
// createPdfKitDocument + acumulación de chunks -> Buffer). A diferencia de esa,
// acá es A4 vertical de hoja normal — no hay tamaño de página térmico que calcular.
// ─────────────────────────────────────────────────────────────────────────────

const fonts = {
  Roboto: {
    normal:      path.join(__dirname, '../fonts/Roboto-Regular.ttf'),
    bold:        path.join(__dirname, '../fonts/Roboto-Medium.ttf'),
    italics:     path.join(__dirname, '../fonts/Roboto-Italic.ttf'),
    bolditalics: path.join(__dirname, '../fonts/Roboto-MediumItalic.ttf'),
  },
};

const printer = new PdfPrinter(fonts);

// La API es un proceso Node único que también atiende la caja (§3.5): pdfmake
// generando miles de filas bloquea el event loop y durante ese tiempo no se puede
// cobrar. Tope duro, no configurable desde el front.
export const TOPE_FILAS_EXPORT = 5000;
// xlsx no bloquea el event loop como pdfmake (handoff_filtros_export_productos_v2.md §4.3).
export const TOPE_FILAS_XLSX = 50000;

export class ExportLimiteExcedidoError extends Error {
  constructor(public totalFilas: number, public tope: number = TOPE_FILAS_EXPORT) {
    super(`La lista supera los ${tope} productos. Acotá con filtros antes de exportar.`);
  }
}

// Plantilla o formato desconocidos, o una combinación que no existe (ej. listado_completo en pdf) → 400.
export class ExportInvalidoError extends Error {}

// Combinaciones válidas y su tope (§4.3). Lo que no está acá es 400, sin archivo ni evento.
const COMBINACIONES: Record<string, Record<string, number>> = {
  pedido_proveedor: { pdf: TOPE_FILAS_EXPORT },
  lista_precios:    { pdf: TOPE_FILAS_EXPORT, xlsx: TOPE_FILAS_XLSX },
  listado_completo: { xlsx: TOPE_FILAS_XLSX },
};

const ROLES_CON_COSTOS = ['ADMINISTRADOR', 'ENCARGADO'];
const SIN_ASIGNAR = 'Sin asignar';

const CONTENT_TYPE: Record<string, string> = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export interface OpcionesExport {
  incluirSinStock?: boolean;      // lista de precios, default true
  incluirCodigoBarras?: boolean;  // lista de precios en PDF, default false
  incluirCostos?: boolean;        // listado completo: solo puede APAGAR los costos, nunca habilitarlos (D9)
}

export interface ResultadoExport {
  buffer: Buffer;
  filas: number;
  duracionMs: number;
  contentType: string;
  nombreArchivo: string;
}

export interface GrupoListaPrecios {
  categoria: string;
  filas: { codigo: string; nombre: string; unidad: string; precio: number }[];
}

// ─── Armado de filas: funciones puras, separadas de la generación del buffer (§4.3) ─────────

// El modelo Producto hace parseFloat() de los numéricos: un NULL de la base llega como NaN.
// SheetJS escribe NaN/Infinity tal cual (<v>NaN</v>) y Excel rechaza el archivo, así que todo
// número que va a una celda pasa por acá (CA-29).
const finito = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * Lista de precios: agrupada por categoría (alfabético, "Sin asignar" al final). Cada fila lleva
 * solo código, producto, unidad y el precio que trae el registro (el proyectado a la lista pedida).
 * Nunca costo ni stock.
 */
export function armarListaPrecios(productos: any[]): GrupoListaPrecios[] {
  const grupos = new Map<string, GrupoListaPrecios['filas']>();
  for (const p of productos) {
    const categoria = (p.categoriaNombre ?? '').toString().trim() || SIN_ASIGNAR;
    if (!grupos.has(categoria)) grupos.set(categoria, []);
    grupos.get(categoria)!.push({
      codigo: (p.codigo ?? '').toString(),
      nombre: (p.nombre ?? '').toString(),
      unidad: (p.unidad ?? '').toString(),
      precio: finito(p.precio) ?? 0,
    });
  }

  const nombres = [...grupos.keys()].filter(c => c !== SIN_ASIGNAR).sort((a, b) => a.localeCompare(b, 'es'));
  if (grupos.has(SIN_ASIGNAR)) nombres.push(SIN_ASIGNAR);

  return nombres.map(categoria => ({
    categoria,
    filas: grupos.get(categoria)!.sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')),
  }));
}

export interface ContextoListadoCompleto {
  incluyeCostos: boolean;
  usaProveedores: boolean;
  usaRepuestos: boolean;
  /** precio de la lista default por id de producto (D8: la columna `precio` es siempre la default) */
  preciosDefault: Map<number, number>;
  /** otras listas activas, en orden: nombre + precio por producto (el que cobra la caja) */
  otrasListas: { nombre: string; precios: Map<number, number> }[];
}

/**
 * Listado completo: hoja plana con los encabezados exactamente como los lee procesarExcel
 * (excelService.ts), para poder editarla y volver a subirla por Importar Excel.
 */
export function armarListadoCompleto(productos: any[], ctx: ContextoListadoCompleto): { encabezados: string[]; filas: any[][] } {
  const encabezados = ['codigo', 'nombre', 'cantidad', 'unidad'];
  if (ctx.incluyeCostos) encabezados.push('costo');
  encabezados.push('precio');
  if (ctx.incluyeCostos) encabezados.push('porcentaje');
  encabezados.push('redondeo', 'categoria');
  if (ctx.usaProveedores) encabezados.push('proveedor');
  if (ctx.usaRepuestos) encabezados.push('marca', 'vehiculo', 'aplicacion');
  for (const l of ctx.otrasListas) encabezados.push(`precio [${l.nombre}]`);

  // Celda vacía si no hay un número válido (NULL de la base o NaN del modelo).
  const numero = (v: any) => finito(v) ?? '';

  const filas = productos.map(p => {
    const id = Number(p.id);
    const precioDefault = finito(ctx.preciosDefault.get(id)) ?? finito(p.precio) ?? 0;
    const fila: any[] = [p.codigo ?? '', p.nombre ?? '', numero(p.cantidad), p.unidad ?? ''];
    if (ctx.incluyeCostos) fila.push(numero(p.costo));
    fila.push(precioDefault);
    if (ctx.incluyeCostos) fila.push(numero(p.porcentaje));
    fila.push(numero(p.redondeo) === '' ? 0 : numero(p.redondeo), (p.categoriaNombre ?? '').toString());
    if (ctx.usaProveedores) fila.push((p.proveedorNombre ?? '').toString());
    if (ctx.usaRepuestos) fila.push(p.marca ?? '', p.vehiculo ?? '', p.aplicacion ?? '');
    for (const l of ctx.otrasListas) fila.push(finito(l.precios.get(id)) ?? precioDefault);
    return fila;
  });

  return { encabezados, filas };
}

// Nombre de lista para el archivo: minúsculas, sin acentos, solo [a-z0-9_-].
export function nombreArchivoLista(nombre: string): string {
  return (nombre ?? '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_-]/g, '') || 'lista';
}

// filtro sin datos de paginación, para la auditoría.
function filtroParaEvento(filtro: any): any {
  const { pagina, tamanioPagina, total, sinPaginacion, ...resto } = filtro ?? {};
  return resto;
}

export class ExportProductosService {

  /**
   * Punto de entrada público. Valida la combinación, resuelve los productos según el filtro
   * (sinPaginacion forzado acá, ignorando pagina/tamanioPagina del front — el endpoint es el único
   * dueño de esa decisión), genera el archivo y registra el evento de auditoría.
   */
  async exportar(plantilla: string, formato: string, filtro: any, opciones: OpcionesExport = {}, auditoria: Auditoria = { usuarioId: null, puestoId: null }): Promise<ResultadoExport> {
    const formatos = COMBINACIONES[plantilla];
    if (!formatos) {
      throw new ExportInvalidoError(`Plantilla de exportación inválida: "${plantilla}".`);
    }
    if (formatos[formato] === undefined) {
      throw new ExportInvalidoError(`Formato de exportación inválido para "${plantilla}": "${formato}".`);
    }
    const tope = formatos[formato];
    const filtroBase = { ...(filtro ?? {}) };
    opciones = opciones ?? {};

    const inicio = Date.now();
    const fecha = new Date().toISOString().slice(0, 10);

    const { total, registros } = await ProductosRepo.Obtener({ ...filtroBase, sinPaginacion: true });
    if (total > tope) {
      throw new ExportLimiteExcedidoError(total, tope);
    }

    let buffer: Buffer;
    let nombreArchivo: string;
    let filas = registros.length;
    let incluyeCostos = false;
    let idLista: number | null = null;

    if (plantilla === 'pedido_proveedor') {
      // 'proveedores' en true/false (string) — mismo parámetro que lee UsaProveedores()
      // en el front (parametros.service.ts). Sin este flag, no hay que agrupar ni mostrar
      // nada de proveedor: sería mostrar una columna/agrupación que la pantalla no tiene.
      const usaProveedores = (await ParametrosRepo.ObtenerParametros('proveedores')) === 'true';
      const parametrosImpresion = await ParametrosRepo.ObtenerParametrosImpresion();
      buffer = await this.generarPedidoProveedorPDF(registros, filtroBase, usaProveedores, parametrosImpresion);
      nombreArchivo = `pedido_${fecha}.pdf`;

    } else if (plantilla === 'lista_precios') {
      const lista = await this.resolverLista(filtroBase.idLista);
      idLista = lista.id;
      const incluirSinStock = opciones.incluirSinStock !== false;
      const productos = incluirSinStock
        ? registros
        : registros.filter((p: any) => p.soloPrecio || Number(p.cantidad) > 0);
      filas = productos.length;
      const grupos = armarListaPrecios(productos);

      if (formato === 'pdf') {
        const parametrosImpresion = await ParametrosRepo.ObtenerParametrosImpresion();
        buffer = await this.generarListaPreciosPDF(grupos, lista.nombre, parametrosImpresion, opciones.incluirCodigoBarras === true);
      } else {
        buffer = this.generarListaPreciosXLSX(grupos, lista.nombre);
      }
      nombreArchivo = `lista_precios_${nombreArchivoLista(lista.nombre)}_${fecha}.${formato}`;

    } else {
      // listado_completo — D9: el rol lo decide el backend; opciones solo puede apagar los costos.
      const cargo = await ObtenerCargoBackend(auditoria.usuarioId != null ? String(auditoria.usuarioId) : null);
      incluyeCostos = !!cargo && ROLES_CON_COSTOS.includes(cargo) && opciones.incluirCostos !== false;
      const lista = await this.resolverLista(filtroBase.idLista);
      idLista = lista.id;

      const ctx = await this.contextoListadoCompleto(registros, incluyeCostos);
      buffer = this.generarListadoCompletoXLSX(armarListadoCompleto(registros, ctx));
      nombreArchivo = `productos_${fecha}.xlsx`;
    }

    const duracionMs = Date.now() - inicio;

    await this.registrarEvento(auditoria, { plantilla, formato, filas, incluyeCostos, idLista, filtro: filtroParaEvento(filtroBase) });

    return { buffer, filas, duracionMs, contentType: CONTENT_TYPE[formato], nombreArchivo };
  }

  // Lista pedida si existe y está activa; si no, la default.
  private async resolverLista(idLista: any): Promise<{ id: number | null; nombre: string }> {
    const listas = await ListasRepo.Obtener();
    const pedida = listas.find(l => l.id === Number(idLista) && l.activa);
    const lista = pedida ?? listas.find(l => l.esDefault) ?? null;
    return { id: lista?.id ?? null, nombre: lista?.nombre ?? 'Precios' };
  }

  private async contextoListadoCompleto(registros: any[], incluyeCostos: boolean): Promise<ContextoListadoCompleto> {
    const usaProveedores = (await ParametrosRepo.ObtenerParametros('proveedores')) === 'true';
    const usaRepuestos = (await ParametrosRepo.ObtenerParametros('repuestos')) === 'true';
    const listas = await ListasRepo.Obtener();
    const otras = listas.filter(l => l.activa && !l.esDefault);

    const ids = registros.map(p => Number(p.id));
    const preciosDefault = new Map<number, number>();
    const preciosOtras = new Map<number, Map<number, number>>(otras.map(l => [l.id, new Map()]));

    const connection = await db.getConnection();
    try {
      // productos.precio es el de la lista default; el `precio` del registro puede venir proyectado
      // a otra lista (idLista en el filtro), por eso se relee (D8). En lotes para no armar un IN enorme.
      for (let i = 0; i < ids.length; i += 1000) {
        const lote = ids.slice(i, i + 1000);
        const [rows] = await connection.query('SELECT id, precio FROM productos WHERE id IN (?)', [lote]) as [any[], any];
        for (const r of rows) preciosDefault.set(Number(r.id), Number(r.precio));
      }
      if (otras.length) {
        const [rows] = await connection.query(
          'SELECT idProducto, idLista, precio FROM productos_precios WHERE idLista IN (?)',
          [otras.map(l => l.id)]) as [any[], any];
        for (const r of rows) preciosOtras.get(Number(r.idLista))?.set(Number(r.idProducto), Number(r.precio));
      }
    } finally {
      connection.release();
    }

    return {
      incluyeCostos, usaProveedores, usaRepuestos, preciosDefault,
      otrasListas: otras.map(l => ({ nombre: l.nombre ?? `Lista ${l.id}`, precios: preciosOtras.get(l.id)! })),
    };
  }

  // Auditoría con conexión propia del pool. Si falla, el export se entrega igual y se loguea.
  private async registrarEvento(auditoria: Auditoria, datosDespues: object): Promise<void> {
    let connection: any = null;
    try {
      connection = await db.getConnection();
      await EventosRepo.Registrar(connection, {
        accion: 'PRODUCTOS_EXPORTAR',
        entidad: 'productos',
        datosDespues,
        auditoria,
      });
    } catch (error: any) {
      logger.error(`No se pudo registrar el evento PRODUCTOS_EXPORTAR: ${error?.message}`);
    } finally {
      connection?.release();
    }
  }

  //#region Lista de precios
  private async generarListaPreciosPDF(grupos: GrupoListaPrecios[], nombreLista: string, parametrosImpresion: any, incluirCodigoBarras: boolean): Promise<Buffer> {
    const fecha = new Date().toLocaleDateString('es-AR');
    const nombreLocal = (parametrosImpresion?.nomLocal ?? '').toString();
    const datosLocal = [parametrosImpresion?.dirLocal, parametrosImpresion?.telefonoLocal]
      .map((v: any) => (v ?? '').toString().trim())
      .filter((v: string) => v.length > 0)
      .join(' · ');

    const content: any[] = [
      {
        columns: [
          { text: nombreLocal.toUpperCase(), bold: true, fontSize: 14 },
          { text: fecha, alignment: 'right', fontSize: 10 },
        ],
        margin: [0, 0, 0, 2],
      },
    ];
    if (datosLocal) content.push({ text: datosLocal, fontSize: 9, color: '#555555', margin: [0, 0, 0, 4] });
    content.push({ text: `Lista de precios · ${nombreLista}`, fontSize: 16, bold: true, margin: [0, 4, 0, 12] });

    for (let i = 0; i < grupos.length; i++) {
      const g = grupos[i];
      content.push({ text: g.categoria, bold: true, fontSize: 11, margin: [0, i === 0 ? 0 : 12, 0, 4] });

      const filas: any[] = [];
      for (const f of g.filas) {
        const fila: any[] = [
          { text: f.codigo, fontSize: 9 },
          { text: f.nombre, fontSize: 9 },
          { text: f.unidad, fontSize: 9, alignment: 'center' },
          { text: `$ ${this.formatearPrecio(f.precio)}`, fontSize: 9, alignment: 'right' },
        ];
        if (incluirCodigoBarras) {
          const imagen = await this.codigoBarras(f.codigo);
          fila.splice(1, 0, imagen ? { image: imagen, width: 90, height: 22 } : { text: '' });
        }
        filas.push(fila);
      }

      const encabezado: any[] = [
        { text: 'Código', bold: true, fontSize: 9 },
        { text: 'Producto', bold: true, fontSize: 9 },
        { text: 'Unidad', bold: true, fontSize: 9, alignment: 'center' },
        { text: 'Precio', bold: true, fontSize: 9, alignment: 'right' },
      ];
      const widths: any[] = ['auto', '*', 45, 70];
      if (incluirCodigoBarras) {
        encabezado.splice(1, 0, { text: '', fontSize: 9 });
        widths.splice(1, 0, 95);
      }

      content.push({
        table: { headerRows: 1, widths, body: [encabezado, ...filas] },
        layout: {
          hLineWidth: (j: number) => j === 1 ? 1 : 0.5,
          vLineWidth: () => 0,
          hLineColor: () => '#cccccc',
          paddingTop: () => 3,
          paddingBottom: () => 3,
        },
      });
    }

    if (!grupos.length) content.push({ text: 'No hay productos para exportar con los filtros elegidos.', fontSize: 10 });

    return this.generarBufferPDF({
      pageSize: 'A4',
      pageMargins: [36, 40, 36, 36],
      content,
      footer: (currentPage: number, pageCount: number) => ({
        text: `Página ${currentPage} de ${pageCount}`,
        alignment: 'center',
        fontSize: 8,
        color: '#888888',
        margin: [0, 6, 0, 0],
      }),
      defaultStyle: { fontSize: 9 },
    });
  }

  private generarListaPreciosXLSX(grupos: GrupoListaPrecios[], nombreLista: string): Buffer {
    const aoa: any[][] = [['categoria', 'codigo', 'producto', 'unidad', `precio [${nombreLista}]`]];
    for (const g of grupos) for (const f of g.filas) aoa.push([g.categoria, f.codigo, f.nombre, f.unidad, f.precio]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Lista de precios');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  private async codigoBarras(codigo: string): Promise<string | null> {
    if (!codigo) return null;
    try {
      const png: Buffer = await bwipjs.toBuffer({ bcid: 'code128', text: codigo, scale: 2, height: 8, includetext: false });
      return `data:image/png;base64,${png.toString('base64')}`;
    } catch {
      return null; // un código que CODE128 no acepta no frena la lista
    }
  }

  private formatearPrecio(valor: number): string {
    return Number(valor ?? 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  //#endregion

  //#region Listado completo
  private generarListadoCompletoXLSX(datos: { encabezados: string[]; filas: any[][] }): Buffer {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([datos.encabezados, ...datos.filas]), 'Productos');
    const leeme = [
      ['Esta hoja se puede editar y volver a subir desde Productos > Importar Excel.'],
      ['La columna "precio" es la de la lista de precios principal: es la que actualiza el import.'],
      ['Las columnas "precio [lista]" son solo informativas: el import las ignora.'],
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(leeme), 'Leeme');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }
  //#endregion

  private generarBufferPDF(documentDefinition: object): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      try {
        const chunks: Uint8Array[] = [];
        const pdfDoc = printer.createPdfKitDocument(documentDefinition);

        pdfDoc.on('data',  (chunk: Uint8Array) => chunks.push(chunk));
        pdfDoc.on('end',   ()                  => resolve(Buffer.concat(chunks)));
        pdfDoc.on('error', reject);

        pdfDoc.end();
      } catch (err) {
        reject(err);
      }
    });
  }

  private async generarPedidoProveedorPDF(productos: Producto[], filtro: any, usaProveedores: boolean, parametrosImpresion: any): Promise<Buffer> {
    const fecha = new Date().toLocaleDateString('es-AR');
    const nombreLocal = (parametrosImpresion?.nomLocal ?? '').toString();

    const content: any[] = [
      {
        columns: [
          { text: nombreLocal.toUpperCase(), bold: true, fontSize: 14 },
          { text: fecha, alignment: 'right', fontSize: 10 },
        ],
        margin: [0, 0, 0, 4],
      },
      { text: 'Pedido de reposición', fontSize: 16, bold: true, margin: [0, 0, 0, 2] },
      // Línea de filtros aplicados en texto plano (§3.3) — nadie tiene que descubrir
      // después que el PDF que mandó estaba filtrado por algo que no vio.
      { text: this.descripcionFiltros(filtro, productos), fontSize: 9, color: '#555555', margin: [0, 0, 0, 14] },
    ];

    // Esta plantilla NO incluye costo, precio ni ningún valor monetario, por eso NO
    // necesita gating de rol server-side: expone exactamente lo que la pantalla ya
    // muestra a cualquier usuario que puede abrirla. La PRÓXIMA plantilla que se
    // agregue acá (ej. un pedido valorizado o "Lista de precios") SÍ lo va a
    // necesitar — hoy el costo se oculta solo en el front (main-productos.component.ts
    // arma displayedColumns según rol) y el backend lo devuelve siempre. No asumir
    // que el patrón establecido acá es "no filtrar nada".
    if (usaProveedores) {
      content.push(...this.armarGruposPorProveedor(productos));
    } else {
      content.push(this.armarTablaProductos(productos));
    }

    return this.generarBufferPDF({
      pageSize: 'A4',
      pageMargins: [36, 40, 36, 36],
      content,
      footer: (currentPage: number, pageCount: number) => ({
        text: `Página ${currentPage} de ${pageCount}`,
        alignment: 'center',
        fontSize: 8,
        color: '#888888',
        margin: [0, 6, 0, 0],
      }),
      defaultStyle: { fontSize: 9 },
    });
  }

  private descripcionFiltros(filtro: any, productos: Producto[]): string {
    const partes: string[] = [];

    // El nombre del proveedor no viaja en FiltroProducto (solo idProveedor) — se toma
    // del primer registro resuelto (todos comparten proveedor si el filtro está activo),
    // evitando una consulta extra solo para el texto del encabezado.
    if (filtro?.idProveedor) {
      const nombreProveedor = (productos[0] as any)?.proveedorNombre;
      partes.push(`Proveedor: ${nombreProveedor ?? `#${filtro.idProveedor}`}`);
    }

    if (filtro?.estadoStock === 'sin') partes.push('Estado: Crítico');
    else if (filtro?.estadoStock === 'con') partes.push('Estado: Alerta');

    if (filtro?.sinProveedor) partes.push('Sin proveedor asignado');
    if (filtro?.busqueda) partes.push(`Búsqueda: "${filtro.busqueda}"`);

    return partes.length ? `Filtros: ${partes.join(' · ')}` : 'Todos los faltantes';
  }

  // Agrupado por proveedor, alfabético, con "Sin proveedor" al final (§3.3) — no
  // primero, para no hacer parecer que es el grupo más urgente.
  private armarGruposPorProveedor(productos: Producto[]): any[] {
    const SIN_PROVEEDOR = '__sin_proveedor__';
    const grupos = new Map<string, { telefono?: string, items: Producto[] }>();

    for (const p of productos) {
      const nombre = (p as any).proveedorNombre?.toString().trim() || null;
      const clave = nombre ?? SIN_PROVEEDOR;
      if (!grupos.has(clave)) grupos.set(clave, { telefono: (p as any).proveedorTelefono, items: [] });
      grupos.get(clave)!.items.push(p);
    }

    const nombresConProveedor = [...grupos.keys()]
      .filter(k => k !== SIN_PROVEEDOR)
      .sort((a, b) => a.localeCompare(b, 'es'));
    const claves = grupos.has(SIN_PROVEEDOR) ? [...nombresConProveedor, SIN_PROVEEDOR] : nombresConProveedor;

    const bloques: any[] = [];
    claves.forEach((clave, indice) => {
      const grupo = grupos.get(clave)!;
      const esSinProveedor = clave === SIN_PROVEEDOR;
      const titulo = esSinProveedor ? 'Sin proveedor asignado' : clave;
      const telefono = grupo.telefono ? ` · Tel: ${grupo.telefono}` : '';
      const cantidad = `${grupo.items.length} ${grupo.items.length === 1 ? 'ítem' : 'ítems'}`;

      bloques.push({
        text: `${titulo}${telefono} (${cantidad})`,
        bold: true,
        italics: esSinProveedor,
        fontSize: 11,
        color: esSinProveedor ? '#7a1f1f' : '#000000',
        margin: [0, indice === 0 ? 0 : 14, 0, 4],
      });
      bloques.push(this.armarTablaProductos(grupo.items));
    });

    return bloques;
  }

  private armarTablaProductos(productos: Producto[]): any {
    const filas = productos.map(p => ([
      { text: p.codigo ?? '', fontSize: 9 },
      { text: p.nombre ?? '', fontSize: 9 },
      { text: p.unidad ?? '', fontSize: 9, alignment: 'center' },
      { text: this.formatearCantidad(p.cantidad), fontSize: 9, alignment: 'right' },
      { text: this.formatearCantidad(p.faltante), fontSize: 9, alignment: 'right' },
      // Cantidad a pedir: vacía a propósito (handoff §0.4) — el dueño imprime, camina
      // el depósito y anota. No es una limitación temporal disfrazada: es el flujo real.
      { text: '', fontSize: 9 },
    ]));

    return {
      table: {
        headerRows: 1,
        widths: ['auto', '*', 40, 55, 60, 75],
        body: [
          [
            { text: 'Código', bold: true, fontSize: 9 },
            { text: 'Producto', bold: true, fontSize: 9 },
            { text: 'Unidad', bold: true, fontSize: 9, alignment: 'center' },
            { text: 'Stock actual', bold: true, fontSize: 9, alignment: 'right' },
            { text: 'Punto de pedido', bold: true, fontSize: 9, alignment: 'right' },
            { text: 'Cantidad a pedir', bold: true, fontSize: 9 },
          ],
          ...filas,
        ],
      },
      layout: {
        hLineWidth: (i: number) => i === 1 ? 1 : 0.5,
        // Sin verticales en toda la tabla, salvo alrededor de la última columna
        // ("Cantidad a pedir"): esa se completa a mano al imprimir y necesita un
        // recuadro visible, ancho suficiente para escribir — el resto de la tabla
        // no necesita separadores verticales.
        vLineWidth: (i: number, node: any) => (i === node.table.widths.length - 1 || i === node.table.widths.length) ? 0.75 : 0,
        hLineColor: () => '#cccccc',
        vLineColor: () => '#999999',
        paddingTop: () => 3,
        paddingBottom: () => 3,
      },
      margin: [0, 0, 0, 4],
    };
  }

  // Los pesables a 3 decimales (20260818120000) hacen que cantidad/faltante puedan
  // no ser enteros — no asumir formato entero acá.
  private formatearCantidad(valor: any): string {
    if (valor == null) return '';
    const n = Number(valor);
    if (Number.isNaN(n)) return String(valor);
    return Number.isInteger(n) ? String(n) : n.toFixed(3).replace(/\.?0+$/, '');
  }
}

export const ExportProductosServ = new ExportProductosService();
