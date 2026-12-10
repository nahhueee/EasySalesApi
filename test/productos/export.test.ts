// Productos — exportación (handoff_filtros_export_productos_v2.md, PR C, CA-20 a CA-28).
// Fixture propia en beforeAll (no modifica el seed). La base es compartida entre archivos de test:
// las aserciones comparan contra lo que devuelve /obtener en el mismo momento, no contra listas cerradas.
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as XLSX from 'xlsx';
import request from 'supertest';
import app from '../../src/index';
import { api } from '../helpers/api';
import { insertar, q, q1, num } from '../helpers/db';
import { IDS } from '../helpers/ids';
import { armarListaPrecios } from '../../src/services/exportProductosService';

const F = { catExport: 0, pExport: 0 };

// supertest no junta el body de application/pdf ni de xlsx: se acumula a mano.
const binario = (res: any, cb: (err: any, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

const exportar = (body: any, usuario: number | null = IDS.usuarioAdmin) => {
  const r = request(app).post('/easysales/productos/exportar');
  if (usuario != null) r.set('x-usuario-id', String(usuario));
  return r.send(body).buffer(true).parse(binario);
};

const hoja = (buffer: Buffer, nombre?: string) => {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  return { wb, filas: XLSX.utils.sheet_to_json<any>(wb.Sheets[nombre ?? wb.SheetNames[0]], { defval: '' }),
           encabezados: (XLSX.utils.sheet_to_json<any[]>(wb.Sheets[nombre ?? wb.SheetNames[0]], { header: 1 })[0] ?? []) as string[] };
};

const totalObtener = async (filtro: any) => {
  const res = await api.post('/productos/obtener', { pagina: 1, tamanioPagina: 1, busqueda: '', tipoBusqueda: 'ambos', ...filtro });
  expect(res.status).toBe(200);
  return res.body.total as number;
};

const ultimoEvento = () => q1(
  `SELECT accion, entidad, idUsuario, JSON_UNQUOTE(JSON_EXTRACT(datosDespues,'$.plantilla')) p,
          JSON_EXTRACT(datosDespues,'$.incluyeCostos') c
   FROM eventos ORDER BY id DESC LIMIT 1`);
const cantidadEventosExport = async () => num((await q1(`SELECT COUNT(*) n FROM eventos WHERE accion = 'PRODUCTOS_EXPORTAR'`)).n);

beforeAll(async () => {
  // Categoría que alfabéticamente va DESPUÉS de "Sin asignar": prueba que "Sin asignar" queda al final
  // por regla y no por orden alfabético.
  F.catExport = await insertar(`INSERT INTO categorias (nombre, color) VALUES ('TEST EXPORT CAT', NULL)`);
  F.pExport = await insertar(
    `INSERT INTO productos (codigo, nombre, cantidad, tipoPrecio, sumarIva, costo, precio, redondeo, porcentaje,
       vencimiento, faltante, unidad, imagen, soloPrecio, idCategoria, fechaBaja, idProveedor)
     VALUES ('T-EXP', 'EXPORT TEST', 4, '$', 0, 30, 70, 0, NULL, NULL, 0, 'UNI', NULL, 0, ?, NULL, NULL)`,
    [F.catExport]);
});

describe('lista de precios', () => {
  test('CA-20: pdf', async () => {
    const res = await exportar({ plantilla: 'lista_precios', formato: 'pdf', filtro: { idLista: 2 } });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.body.subarray(0, 4).toString()).toBe('%PDF');
    expect(res.headers['content-disposition']).toContain('lista_precios_mayorista_');
  });

  test('CA-21: agrupa y no expone costo', async () => {
    const obtener = await api.post('/productos/obtener', { pagina: 1, tamanioPagina: 1000, busqueda: '', tipoBusqueda: 'ambos', idLista: 2 });
    expect(obtener.status).toBe(200);

    const grupos = armarListaPrecios(obtener.body.registros);
    const nombres = grupos.map(g => g.categoria);
    expect(nombres[nombres.length - 1]).toBe('Sin asignar');
    expect(nombres).toContain('TEST EXPORT CAT');
    // El resto, alfabético
    const conCategoria = nombres.slice(0, -1);
    expect(conCategoria).toEqual([...conCategoria].sort((a, b) => a.localeCompare(b, 'es')));

    const filas = grupos.flatMap(g => g.filas);
    expect(num(filas.find(f => f.codigo === 'T-MULTI')!.precio)).toBe(150);
    for (const f of filas) {
      expect(f).not.toHaveProperty('costo');
      expect(f).not.toHaveProperty('cantidad');
    }
  });
});

describe('listado completo', () => {
  test('CA-22: admin', async () => {
    const res = await exportar({ plantilla: 'listado_completo', formato: 'xlsx', filtro: {} });
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/productos_\d{4}-\d{2}-\d{2}\.xlsx/);

    const { wb, filas, encabezados } = hoja(res.body);
    expect(encabezados).toEqual(['codigo', 'nombre', 'cantidad', 'unidad', 'costo', 'precio', 'porcentaje', 'redondeo', 'categoria', 'precio [Mayorista]']);
    expect(filas.length).toBe(await totalObtener({}));

    const multi = filas.find(f => f.codigo === 'T-MULTI');
    expect(num(multi.precio)).toBe(200);              // D8: siempre la lista default
    expect(num(multi['precio [Mayorista]'])).toBe(150);
    expect(wb.SheetNames).toContain('Leeme');
  });

  test('CA-23: empleado y anónimo sin costos', async () => {
    const body = { plantilla: 'listado_completo', formato: 'xlsx', filtro: {}, opciones: { incluirCostos: true } };
    for (const res of [await exportar(body, IDS.usuarioEmpleado), await exportar(body, null)]) {
      expect(res.status).toBe(200);
      const { encabezados } = hoja(res.body);
      expect(encabezados).not.toContain('costo');
      expect(encabezados).not.toContain('porcentaje');
      expect(encabezados).not.toContain('tipoPrecio');
      expect(encabezados).toContain('precio');
    }
  });

  // CA-29: el modelo Producto hace parseFloat() de porcentaje/redondeo/precio, que con NULL da NaN.
  // SheetJS escribe <v>NaN</v> y Excel abre el archivo con "Hemos encontrado un problema con contenido".
  // CAMBIO DE REGLA (handoff_fase3_5_abc_integridad.md §9.3, 2026-12-09): productos.cantidad pasó a NOT NULL DEFAULT 0
  // (un NULL ahí rompía el stock del producto). El fixture ya no puede traer cantidad NULL; el caso que este test
  // protege (costo/precio/redondeo/porcentaje NULL -> NaN en parseFloat) sigue intacto.
  test('CA-29: ninguna celda numérica es NaN ni Infinity (Excel lo rechaza)', async () => {
    await insertar(
      `INSERT INTO productos (codigo, nombre, cantidad, tipoPrecio, sumarIva, costo, precio, redondeo, porcentaje,
         vencimiento, faltante, unidad, imagen, soloPrecio, idCategoria, fechaBaja, idProveedor)
       VALUES ('T-NULOS', 'EXPORT NULOS', 0, '$', 0, NULL, NULL, NULL, NULL, NULL, 0, 'UNI', NULL, 0, 1, NULL, NULL)`);

    const casos = [
      { plantilla: 'listado_completo', formato: 'xlsx', filtro: {} },
      { plantilla: 'lista_precios', formato: 'xlsx', filtro: { idLista: 2 } },
    ];
    for (const body of casos) {
      const res = await exportar(body);
      expect(res.status).toBe(200);
      const wb = XLSX.read(res.body, { type: 'buffer' });
      for (const nombre of wb.SheetNames) {
        const ws = wb.Sheets[nombre];
        const invalidas = Object.keys(ws)
          .filter(k => !k.startsWith('!') && ws[k].t === 'n' && !Number.isFinite(ws[k].v))
          .map(k => `${body.plantilla}/${nombre}!${k}`);
        expect(invalidas).toEqual([]);
      }
    }
  });

  test('CA-24: reimporta sin errores', async () => {
    const res = await exportar({ plantilla: 'listado_completo', formato: 'xlsx', filtro: {} });
    expect(res.status).toBe(200);
    const archivo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'export-')), 'productos.xlsx');
    fs.writeFileSync(archivo, res.body);
    const codigos = hoja(res.body).filas.map(f => String(f.codigo));

    const imp = await request(app).post('/easysales/files/importar-excel')
      .set('x-usuario-id', String(IDS.usuarioAdmin))
      .field('tipoPrecio', '$')
      .attach('excel', archivo);
    expect(imp.status).toBe(200);
    expect(imp.body.errores).toEqual([]);
    expect(imp.body.advertencias.length).toBe(codigos.length);
    for (const a of imp.body.advertencias) expect(a.mensaje).toContain('ya existe');
  });
});

describe('auditoría', () => {
  test('CA-25: registra el export', async () => {
    let res = await exportar({ plantilla: 'listado_completo', formato: 'xlsx', filtro: {} });
    expect(res.status).toBe(200);
    let ev = await ultimoEvento();
    expect([ev.accion, ev.entidad, num(ev.idUsuario), ev.p]).toEqual(['PRODUCTOS_EXPORTAR', 'productos', IDS.usuarioAdmin, 'listado_completo']);
    expect(String(ev.c)).toBe('true');

    res = await exportar({ plantilla: 'listado_completo', formato: 'xlsx', filtro: {} }, IDS.usuarioEmpleado);
    expect(res.status).toBe(200);
    ev = await ultimoEvento();
    expect(num(ev.idUsuario)).toBe(IDS.usuarioEmpleado);
    expect(String(ev.c)).toBe('false');
  });
});

describe('validación', () => {
  test('CA-26: combinación inválida', async () => {
    const antes = await cantidadEventosExport();
    const res = await exportar({ plantilla: 'listado_completo', formato: 'pdf', filtro: {} });
    expect(res.status).toBe(400);
    expect(await cantidadEventosExport()).toBe(antes);
  });
});

describe('topes', () => {
  test('CA-27: pdf 5000', async () => {
    // 5.001 productos propios (secuencia por producto cartesiano de dígitos); se borran al terminar
    // para no ensuciar los demás archivos de la suite.
    await q(
      `INSERT INTO productos (codigo, nombre, cantidad, tipoPrecio, sumarIva, costo, precio, redondeo, porcentaje,
         vencimiento, faltante, unidad, imagen, soloPrecio, idCategoria, fechaBaja, idProveedor)
       SELECT CONCAT('T-TOPE-', n), CONCAT('TOPE ', n), 1, '$', 0, 1, 2, 0, NULL, NULL, 0, 'UNI', NULL, 0, 1, NULL, NULL
       FROM (SELECT a.d + b.d * 10 + c.d * 100 + e.d * 1000 AS n
             FROM (SELECT 0 d UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) a,
                  (SELECT 0 d UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) b,
                  (SELECT 0 d UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) c,
                  (SELECT 0 d UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) e) s
       WHERE n < 5001`);
    try {
      const pdf = await exportar({ plantilla: 'lista_precios', formato: 'pdf', filtro: {} });
      expect(pdf.status).toBe(400);
      expect(pdf.body.toString()).toContain('5000');

      const xlsx = await exportar({ plantilla: 'lista_precios', formato: 'xlsx', filtro: {} });
      expect(xlsx.status).toBe(200);
    } finally {
      await q(`DELETE FROM productos WHERE codigo LIKE 'T-TOPE-%'`);
    }
  }, 60000);
});

describe('regresión', () => {
  test('CA-28: pedido a proveedor', async () => {
    const res = await exportar({ plantilla: 'pedido_proveedor', formato: 'pdf', filtro: { faltantes: true } });
    expect(res.status).toBe(200);
    expect(res.body.subarray(0, 4).toString()).toBe('%PDF');
    expect(res.headers['content-disposition']).toMatch(/pedido_\d{4}-\d{2}-\d{2}\.pdf/);
    const ev = await ultimoEvento();
    expect(ev.accion).toBe('PRODUCTOS_EXPORTAR');
    expect(ev.p).toBe('pedido_proveedor');
  });
});
