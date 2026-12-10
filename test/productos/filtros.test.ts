// Productos — filtros avanzados (handoff_filtros_export_productos_v2.md, PR A, CA-01 a CA-14).
// Fixture F (§7): se crea en beforeAll con datos propios; no modifica el seed.
// La base es compartida entre archivos de test: las aserciones miran inclusión/exclusión de ids
// propios o del seed, no listas cerradas (salvo donde el filtro las acota a los ids del fixture).
import { api } from '../helpers/api';
import { insertar, q, q1, num } from '../helpers/db';
import { IDS } from '../helpers/ids';

const F = { catBebidas: 0, pBebida: 0, pSoloPrecio: 0, pBajo: 0 };
const BASE = { pagina: 1, tamanioPagina: 1000, busqueda: '', tipoBusqueda: 'ambos' };

const obtener = async (filtro: any) => {
  const res = await api.post('/productos/obtener', { ...BASE, ...filtro });
  expect(res.status).toBe(200);
  return res.body as { total: number; registros: any[] };
};
const ids = (r: { registros: any[] }) => r.registros.map(p => p.id);
const reg = (r: { registros: any[] }, id: number) => r.registros.find(p => p.id === id);

const producto = (o: any) => insertar(
  `INSERT INTO productos (codigo, nombre, cantidad, tipoPrecio, sumarIva, costo, precio, redondeo, porcentaje,
     vencimiento, faltante, unidad, imagen, soloPrecio, idCategoria, fechaBaja, idProveedor)
   VALUES (?, ?, ?, '$', 0, 10, ?, 0, NULL, NULL, ?, 'UNI', ?, ?, ?, NULL, NULL)`,
  [o.codigo, o.nombre, o.cantidad, o.precio, o.faltante ?? 0, o.imagen ?? null, o.soloPrecio ?? 0, o.idCategoria]);

const hoyMenos = (dias: number) => {
  const d = new Date(); d.setDate(d.getDate() - dias);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

beforeAll(async () => {
  F.catBebidas = await insertar(`INSERT INTO categorias (nombre, color) VALUES ('BEBIDAS TEST', NULL)`);
  F.pBebida = await producto({ codigo: 'T-BEB', nombre: 'BEBIDA TEST', cantidad: 0, faltante: 5, precio: 300, imagen: 'x.png', idCategoria: F.catBebidas });
  F.pSoloPrecio = await producto({ codigo: 'T-SP', nombre: 'SOLO PRECIO TEST', cantidad: 0, precio: 80, soloPrecio: 1, idCategoria: null });
  F.pBajo = await producto({ codigo: 'T-BAJO', nombre: 'BAJO MINIMO TEST', cantidad: 3, faltante: 5, precio: 50, idCategoria: 1 });
  await insertar(
    `INSERT INTO producto_precio_historial (idProducto, idLista, tipoPrecio, porcentaje, costo, sumarIva, precio, redondeo, fecha, idUsuario, origen)
     VALUES (?, ?, '$', NULL, 90, 0, 150, 0, NOW(), 2, 'test')`,
    [IDS.productoMultiprecio, IDS.listaMayorista]);
});

describe('regresión', () => {
  test('CA-01: filtro vacío', async () => {
    const r = await obtener({ tamanioPagina: 15 });
    const { n } = await q1('SELECT COUNT(*) AS n FROM productos WHERE id <> 1 AND fechaBaja IS NULL');
    expect(r.total).toBe(num(n));

    const lista = ids(r);
    expect(lista).toEqual([...lista].sort((a, b) => b - a)); // id DESC

    const precios = await q('SELECT id, precio FROM productos WHERE id IN (?)', [lista]);
    for (const p of r.registros) {
      expect(num(p.fallbackPrecio)).toBe(0);
      expect(num(p.precio)).toBe(num(precios.find((x: any) => x.id === p.id).precio));
    }
  });

  test('CA-02: código exacto y comilla', async () => {
    const exacto = await obtener({ busqueda: 'T-MULTI', tipoBusqueda: 'codigo', tamanioPagina: 15 });
    expect(ids(exacto)).toEqual([IDS.productoMultiprecio]);

    const parcial = await obtener({ busqueda: 'T-MUL', tipoBusqueda: 'codigo', tamanioPagina: 15 });
    expect(parcial.total).toBe(0);

    const comilla = await obtener({ busqueda: "o'hara", tipoBusqueda: 'ambos', tamanioPagina: 15 });
    expect(comilla.total).toBe(0);
  });
});

describe('categorías', () => {
  test('CA-03: una categoría', async () => {
    const r = await obtener({ idCategorias: [F.catBebidas] });
    expect(ids(r)).toEqual([F.pBebida]);
  });

  test('CA-04: sin asignar incluye null', async () => {
    const r = ids(await obtener({ idCategorias: [1] }));
    expect(r).toEqual(expect.arrayContaining([IDS.productoSimple, IDS.productoMultiprecio, F.pBajo, F.pSoloPrecio]));
    expect(r).not.toContain(F.pBebida);
  });

  // CA-04b (D34, bug encontrado por Nahu 2026-12-02): el alta y la modificación guardan
  // idCategoria = 0 cuando no hay categoría (productosRepository: `data.idCategoria || 0`), y la
  // pantalla muestra "Sin asignar" para toda categoría que no existe. El filtro tiene que coincidir.
  //
  // CAMBIO DE REGLA (handoff_fase3_5_abc_integridad.md §3.1, §3.2 y §4.1, 2026-12-09): "sin categoría" es NULL y
  // productos.idCategoria tiene FK a categorias, así que ya no puede existir un 0 ni una categoría inexistente (el
  // INSERT falla con 1452). Los dos casos del test se reproducen ahora por el camino real: "sin categoría" = NULL, y
  // "categoría borrada" = borrar la categoría por la API (los productos quedan en NULL).
  test('CA-04b: sin asignar incluye idCategoria NULL y los productos de una categoría borrada', async () => {
    const pCero = await insertar(
      `INSERT INTO productos (codigo, nombre, cantidad, tipoPrecio, sumarIva, costo, precio, redondeo, porcentaje,
         vencimiento, faltante, unidad, imagen, soloPrecio, idCategoria, fechaBaja, idProveedor)
       VALUES ('T-CAT0', 'CATEGORIA NULL', 1, '$', 0, 10, 20, 0, NULL, NULL, 0, 'UNI', NULL, 0, NULL, NULL, NULL)`);
    const catBorrada = await insertar(`INSERT INTO categorias (nombre, color) VALUES ('BORRADA TEST', NULL)`);
    const pHuerfano = await insertar(
      `INSERT INTO productos (codigo, nombre, cantidad, tipoPrecio, sumarIva, costo, precio, redondeo, porcentaje,
         vencimiento, faltante, unidad, imagen, soloPrecio, idCategoria, fechaBaja, idProveedor)
       VALUES ('T-CATX', 'CATEGORIA BORRADA', 1, '$', 0, 10, 20, 0, NULL, NULL, 0, 'UNI', NULL, 0, ?, NULL, NULL)`, [catBorrada]);
    expect((await api.delete(`/rubros/eliminar/${catBorrada}`)).status).toBe(200);

    const sinAsignar = ids(await obtener({ idCategorias: [1] }));
    expect(sinAsignar).toEqual(expect.arrayContaining([pCero, pHuerfano]));
    expect(sinAsignar).not.toContain(F.pBebida);

    const bebidas = ids(await obtener({ idCategorias: [F.catBebidas] }));
    expect(bebidas).not.toContain(pCero);
    expect(bebidas).not.toContain(pHuerfano);
  });
});

// El stock de los productos del seed (10, 11) lo cambian otros archivos de la suite (ventas sobre la
// base compartida: el 10 termina en negativo). Por eso las aserciones exactas van sobre los productos
// propios del fixture, y para 10/11 se espera lo que dicta su stock actual en la base (si no, el test
// es frágil al orden de ejecución; lo detectó el verificador 2026-12-01).
const stockActual = async (id: number) => num((await q1('SELECT cantidad FROM productos WHERE id = ?', [id])).cantidad);

describe('stock', () => {
  test('CA-05: excluye solo precio', async () => {
    const sin = ids(await obtener({ estadoStock: 'sin' }));
    expect(sin).toContain(F.pBebida);
    expect(sin).not.toContain(F.pSoloPrecio);
    expect(sin).not.toContain(F.pBajo);

    const con = ids(await obtener({ estadoStock: 'con' }));
    expect(con).toContain(F.pBajo);
    expect(con).not.toContain(F.pSoloPrecio);
    expect(con).not.toContain(F.pBebida);

    for (const id of [IDS.productoSimple, IDS.productoMultiprecio]) {
      const conStock = (await stockActual(id)) > 0;
      expect(con.includes(id)).toBe(conStock);
      expect(sin.includes(id)).toBe(!conStock);
    }
  });

  test('CA-06: faltantes igual que antes', async () => {
    const fixture = [F.pBebida, F.pSoloPrecio, F.pBajo];
    const sin = ids(await obtener({ faltantes: true, estadoStock: 'sin' })).filter(id => fixture.includes(id));
    expect(sin).toEqual([F.pBebida]);
    const con = ids(await obtener({ faltantes: true, estadoStock: 'con' })).filter(id => fixture.includes(id));
    expect(con).toEqual([F.pBajo]);
  });
});

describe('calidad', () => {
  test('CA-07: solo precio y sin imagen', async () => {
    const fixture = [F.pBebida, F.pSoloPrecio, F.pBajo, IDS.productoSimple, IDS.productoMultiprecio];
    const si = ids(await obtener({ soloPrecio: 'si' })).filter(id => fixture.includes(id));
    expect(si).toEqual([F.pSoloPrecio]);

    const no = ids(await obtener({ soloPrecio: 'no' }));
    expect(no).not.toContain(F.pSoloPrecio);
    expect(no).toContain(F.pBebida);

    const sinImagen = ids(await obtener({ sinImagen: true }));
    expect(sinImagen).not.toContain(F.pBebida);
    expect(sinImagen).toContain(F.pBajo);
  });
});

describe('lista', () => {
  test('CA-08: coincide con resolver-precios-lista', async () => {
    const r = await obtener({ idLista: 2, idCategorias: [1] });
    expect(num(reg(r, IDS.productoMultiprecio).precio)).toBe(150);
    expect(num(reg(r, IDS.productoMultiprecio).fallbackPrecio)).toBe(0);
    expect(num(reg(r, IDS.productoSimple).precio)).toBe(100);
    expect(num(reg(r, IDS.productoSimple).fallbackPrecio)).toBe(1);

    const caja = await api.post('/productos/resolver-precios-lista', { ids: [10, 11], idLista: 2 });
    expect(caja.status).toBe(200);
    for (const c of caja.body) expect(num(reg(r, c.id).precio)).toBe(num(c.precio));
  });

  test('CA-09: default igual a sin lista', async () => {
    const conDefault = await obtener({ idLista: 1, tamanioPagina: 15 });
    const sinLista = await obtener({ tamanioPagina: 15 });
    expect(num(reg(conDefault, IDS.productoMultiprecio).precio)).toBe(200);
    expect(num(reg(conDefault, IDS.productoMultiprecio).fallbackPrecio)).toBe(0);
    expect(conDefault.total).toBe(sinLista.total);
    expect(ids(conDefault)).toEqual(ids(sinLista));
    expect(conDefault.registros.map(p => num(p.precio))).toEqual(sinLista.registros.map(p => num(p.precio)));
  });

  test('CA-10: sin precio en lista', async () => {
    const l2 = ids(await obtener({ idLista: 2, sinPrecioEnLista: true }));
    expect(l2).not.toContain(IDS.productoMultiprecio);
    expect(l2).toContain(IDS.productoSimple);

    const l1 = await obtener({ idLista: 1, sinPrecioEnLista: true, tamanioPagina: 15 });
    const vacio = await obtener({ tamanioPagina: 15 });
    expect(l1.total).toBe(vacio.total);
    expect(ids(l1)).toEqual(ids(vacio));
  });

  test('CA-11: rango de precio', async () => {
    const desde = ids(await obtener({ idLista: 2, precioDesde: 120, idCategorias: [1] }));
    expect(desde).toContain(IDS.productoMultiprecio);
    expect(desde).not.toContain(IDS.productoSimple);

    const hasta = ids(await obtener({ precioHasta: 150, idCategorias: [1] }));
    expect(hasta).toContain(IDS.productoSimple);
    expect(hasta).not.toContain(IDS.productoMultiprecio);
  });
});

describe('precio sin cambios', () => {
  test('CA-12: por lista', async () => {
    const desde = hoyMenos(30);
    const l2 = ids(await obtener({ sinCambioDesde: desde, idLista: 2, idCategorias: [1] }));
    expect(l2).toContain(IDS.productoSimple);
    expect(l2).not.toContain(IDS.productoMultiprecio);

    const sinLista = ids(await obtener({ sinCambioDesde: desde, idCategorias: [1] }));
    expect(sinLista).toEqual(expect.arrayContaining([IDS.productoSimple, IDS.productoMultiprecio]));

    const basura = await obtener({ sinCambioDesde: 'basura', tamanioPagina: 15 });
    const vacio = await obtener({ tamanioPagina: 15 });
    expect(basura.total).toBe(vacio.total);
    expect(ids(basura)).toEqual(ids(vacio));
  });

  test('CA-13: ultimoCambioPrecio', async () => {
    const r = await obtener({ idLista: 2, idCategorias: [1] });
    const { f } = await q1('SELECT MAX(fecha) AS f FROM producto_precio_historial WHERE idProducto = ? AND idLista = ?',
      [IDS.productoMultiprecio, IDS.listaMayorista]);
    expect(reg(r, IDS.productoMultiprecio).ultimoCambioPrecio).not.toBeNull();
    expect(new Date(reg(r, IDS.productoMultiprecio).ultimoCambioPrecio).getTime()).toBe(new Date(f).getTime());
    expect(reg(r, IDS.productoSimple).ultimoCambioPrecio).toBeNull();
  });
});

describe('orden', () => {
  test('CA-14: precio proyectado y allowlist', async () => {
    const r = await obtener({ idLista: 2, idCategorias: [1], orden: 'precio', direccion: 'desc' });
    const precios = r.registros.map(p => num(p.precio));
    expect(precios).toEqual([...precios].sort((a, b) => b - a));
    const lista = ids(r);
    expect(lista.indexOf(IDS.productoMultiprecio)).toBeLessThan(lista.indexOf(IDS.productoSimple));

    const basura = await obtener({ orden: 'nada; DROP', tamanioPagina: 15 });
    const b = ids(basura);
    expect(b).toEqual([...b].sort((x, y) => x - y).reverse());
  });
});
