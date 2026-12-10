// Migration 3.5-B: limpieza de datos antes de poner las FKs (handoff_fase3_5_abc_integridad.md §3 y §9).
//
// Deja la base en un estado donde la Parte C (20261209100200) puede crear las FKs. Pasos, en este orden:
//   1. productos.cantidad (§9.3): los NULL pasan a la suma de sus movimientos (o 0) y la columna queda
//      NOT NULL DEFAULT 0. Con NULL, `cantidad + delta` da NULL y el stock del producto nunca se mueve.
//   2. productos.idCategoria (§3.1 paso 1 y §9.2): la columna admite NULL con DEFAULT NULL; los valores
//      0 y los de una categoría que no existe pasan a NULL ("sin categoría"). NO se recrean categorías.
//   3. registros_detalle sin cabecera: se BORRAN (decisión de Nahu), con los ids en el log.
//   4. Padres faltantes de productos, clientes y usuarios: se RECREAN con el mismo id, dados de baja
//      ("Producto/Cliente/Usuario eliminado #<id>"), más un evento DATOS_PADRE_RECREADO por fila.
//      Las ventas y cajas cerradas no se tocan.
//   5. Sentinelas = 0 y huérfanos que esta migration NO maneja: no se tocan, se AVISAN (la Parte C
//      saltea esa FK con su motivo).
//
// Reglas (handoff §1): introspectiva e idempotente (cada paso mira el estado real y hace solo lo que
// falta; si se corta a la mitad, la próxima corrida retoma); saltea y avisa; sin CHARSET/COLLATE;
// `down` no-op. Los avisos y acciones van al log del updater con tabla, columna, ids y cantidad: sin
// datos personales. Nada exclusivo de MySQL 8.0 (§9.4).
//
// Valores neutros de los padres recreados (se completan desde information_schema; lo no listado acá y
// NOT NULL sin default se llena según el tipo de la columna):
//   productos: codigo 'ELIM-<id>', nombre 'Producto eliminado #<id>', cantidad 0, soloPrecio 0,
//              fechaBaja NOW(), idCategoria NULL, idProveedor NULL. Sin productos_movimientos ni
//              historial de precios: es un registro técnico.
//   clientes:  nombre 'Cliente eliminado #<id>', fechaBaja NOW(), sin documento.
//   usuarios:  nombre 'Usuario eliminado #<id>', email NULL, fechaBaja NOW(), cargo EMPLEADO (buscado
//              por NOMBRE, nunca ADMINISTRADOR) y una clave bcrypt de un valor aleatorio que no se guarda.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { forzarInnoDB } = require('../helpers/sesionInnoDB');
const {
  crearLog, cortePrueba, filas, contar, tablaExiste, obtenerColumna, columnasDe, columnasEnIndiceUnico,
  ddlSeguro,
} = require('../helpers/migracion');
const catalogo = require('../catalogo/relaciones');

const MODULO = 'limpieza_huerfanos_fase3_5';
const MAX_IDS_EN_LOG = 50;
const PADRES_RECREABLES = ['productos', 'clientes', 'usuarios'];
const MOTIVO_EVENTO = 'huérfano previo a la Fase 3.5';

const qid = n => '`' + String(n).replace(/`/g, '``') + '`';
const listaIds = ids => {
  const s = ids.slice(0, MAX_IDS_EN_LOG).join(',');
  return ids.length > MAX_IDS_EN_LOG ? `${s},... (+${ids.length - MAX_IDS_EN_LOG} más)` : s;
};

// Elige el cargo de un usuario recreado: EMPLEADO por NOMBRE; si no hay, el primero que no sea
// ADMINISTRADOR; si solo hay ADMINISTRADOR, null (no se recrea el usuario). NUNCA ADMINISTRADOR (§9.5).
function elegirCargo(cargos) {
  const lista = (cargos || []).filter(c => c && c.nombre != null);
  const esAdmin = c => String(c.nombre).trim().toUpperCase() === 'ADMINISTRADOR';
  const empleado = lista.find(c => String(c.nombre).trim().toUpperCase() === 'EMPLEADO');
  if (empleado) return empleado.id;
  const otro = lista.find(c => !esAdmin(c));
  return otro ? otro.id : null;
}

// ---------------------------------------------------------------------------
// Paso 1 — productos.cantidad
// ---------------------------------------------------------------------------
async function repararCantidadNull(knex, log) {
  const col = await obtenerColumna(knex, 'productos', 'cantidad');
  if (!col) return 'omitido';

  if (col.esNullable === 'YES') {
    const conMovs = await tablaExiste(knex, 'productos_movimientos');
    const nulos = await filas(knex, 'SELECT id FROM productos WHERE cantidad IS NULL ORDER BY id');
    if (nulos.length > 0) {
      const detalle = [];
      for (const { id } of nulos) {
        let valor = 0;
        if (conMovs) {
          const r = await filas(knex, 'SELECT COALESCE(SUM(cantidadDelta), 0) AS s FROM productos_movimientos WHERE idProducto = ?', [id]);
          valor = Number(r[0].s);
        }
        await knex.raw('UPDATE productos SET cantidad = ? WHERE id = ? AND cantidad IS NULL', [valor, id]);
        detalle.push(`${id}=${valor}`);
      }
      log.informar(`productos.cantidad: ${nulos.length} producto(s) con cantidad NULL pasan a la suma de sus movimientos (id=valor): ${listaIds(detalle)}`);
    }
  }

  // NOT NULL DEFAULT 0 con el MISMO tipo (se lee de la base, no se escribe fijo).
  const actual = await obtenerColumna(knex, 'productos', 'cantidad');
  const defaultActual = actual.valorDefault === null || actual.valorDefault === undefined ? null : Number(actual.valorDefault);
  if (actual.esNullable === 'NO' && defaultActual === 0) return 'ok';
  if (/generated/i.test(String(actual.extra || '')) || !/^(decimal|int|bigint|smallint|mediumint|tinyint|double|float)/i.test(actual.tipo)) {
    log.avisar(`productos.cantidad: tipo ${actual.tipo} no soportado para el MODIFY seguro. Se saltea.`);
    return 'saltado';
  }
  const ok = await ddlSeguro(log, 'productos.cantidad NOT NULL DEFAULT 0', () =>
    knex.raw(`ALTER TABLE productos MODIFY cantidad ${actual.tipo} NOT NULL DEFAULT 0`));
  return ok ? 'aplicado' : 'saltado';
}

// ---------------------------------------------------------------------------
// Paso 2 — productos.idCategoria
// ---------------------------------------------------------------------------
async function limpiarIdCategoria(knex, log) {
  const col = await obtenerColumna(knex, 'productos', 'idCategoria');
  if (!col) return 'omitido';

  const yaOk = col.esNullable === 'YES' && (col.valorDefault === null || col.valorDefault === undefined);
  if (!yaOk) {
    if (/generated/i.test(String(col.extra || '')) || !/^(int|bigint|smallint|mediumint)/i.test(col.tipo)) {
      log.avisar(`productos.idCategoria: tipo ${col.tipo} no soportado para el MODIFY seguro. Se saltea.`);
      return 'saltado';
    }
    // Mismo tipo que tenga en esta base (p. ej. "int unsigned"): se lee, no se escribe fijo.
    await ddlSeguro(log, 'productos.idCategoria NULL DEFAULT NULL', () =>
      knex.raw(`ALTER TABLE productos MODIFY idCategoria ${col.tipo} NULL DEFAULT NULL`));
  }

  if (!(await tablaExiste(knex, 'categorias'))) return 'omitido';
  const [ceros, inexistentes] = [
    await contar(knex, 'SELECT COUNT(*) AS n FROM productos WHERE idCategoria = 0'),
    await contar(knex, `SELECT COUNT(*) AS n FROM productos p WHERE p.idCategoria IS NOT NULL AND p.idCategoria <> 0
                        AND NOT EXISTS (SELECT 1 FROM categorias c WHERE c.id = p.idCategoria)`),
  ];
  if (ceros + inexistentes > 0) {
    await knex.raw(
      `UPDATE productos SET idCategoria = NULL
       WHERE idCategoria = 0 OR (idCategoria IS NOT NULL AND NOT EXISTS (SELECT 1 FROM categorias c WHERE c.id = productos.idCategoria))`);
    log.informar(`productos.idCategoria: ${ceros} con valor 0 y ${inexistentes} con categoría inexistente pasan a NULL (sin categoría)`);
  }
  return 'aplicado';
}

// ---------------------------------------------------------------------------
// Paso 3 — registros_detalle sin cabecera
// ---------------------------------------------------------------------------
async function borrarRegistrosHuerfanos(knex, log) {
  if (!(await tablaExiste(knex, 'registros_detalle')) || !(await tablaExiste(knex, 'registros'))) return 'omitido';
  const huerfanos = await filas(knex,
    `SELECT d.id AS id FROM registros_detalle d
     WHERE d.idRegistro IS NOT NULL AND NOT EXISTS (SELECT 1 FROM registros r WHERE r.id = d.idRegistro) ORDER BY d.id`);
  if (huerfanos.length === 0) return 'ok';
  const ids = huerfanos.map(x => x.id);
  await knex.raw(
    `DELETE FROM registros_detalle
     WHERE idRegistro IS NOT NULL AND NOT EXISTS (SELECT 1 FROM registros r WHERE r.id = registros_detalle.idRegistro)`);
  log.informar(`registros_detalle.idRegistro: ${ids.length} fila(s) sin cabecera BORRADAS (ids de registros_detalle: ${listaIds(ids)})`);
  return 'aplicado';
}

// ---------------------------------------------------------------------------
// Paso 4 — padres faltantes
// ---------------------------------------------------------------------------

// Ids referenciados por alguna relación del catálogo cuyo padre es `padre` y que no existen en él.
// El 0 no es un id (ver paso 5): no se recrea.
async function idsHuerfanos(knex, padre) {
  const ids = new Set();
  for (const rel of catalogo.paraFk.filter(r => r.padre === padre)) {
    if (!(await tablaExiste(knex, rel.hija)) || !(await obtenerColumna(knex, rel.hija, rel.columna))) continue;
    const r = await filas(knex,
      `SELECT DISTINCT h.${qid(rel.columna)} AS id FROM ${qid(rel.hija)} h
       WHERE h.${qid(rel.columna)} IS NOT NULL AND h.${qid(rel.columna)} <> 0
         AND NOT EXISTS (SELECT 1 FROM ${qid(padre)} p WHERE p.id = h.${qid(rel.columna)})`);
    for (const x of r) ids.add(Number(x.id));
  }
  return [...ids].sort((a, b) => a - b);
}

// Valor neutro para una columna NOT NULL sin default que la migration no conoce.
function valorNeutro(col, id, enUnico) {
  const t = String(col.tipoBase).toLowerCase();
  if (/int|decimal|numeric|float|double|bit|year/.test(t)) return 0;
  if (/char|text/.test(t)) {
    if (!enUnico) return '';
    const s = `ELIM-${id}`;
    return col.largo ? s.slice(0, Number(col.largo)) : s;
  }
  if (/datetime|timestamp/.test(t)) return { raw: 'NOW()' };
  if (t === 'date') return { raw: 'CURDATE()' };
  if (t === 'time') return '00:00:00';
  if (t === 'enum') { const m = /enum\('([^']*)'/i.exec(col.tipo); return m ? m[1] : ''; }
  return null;
}

async function armarFila(knex, padre, id, extras) {
  const cols = await columnasDe(knex, padre);
  const unicos = await columnasEnIndiceUnico(knex, padre);
  const nombres = new Set(cols.map(c => c.nombre));
  const fila = { id };
  const poner = (k, v) => { if (nombres.has(k)) fila[k] = v; };
  for (const [k, v] of Object.entries(extras)) poner(k, v);
  for (const c of cols) {
    if (c.nombre in fila) continue;
    const autoInc = /auto_increment/i.test(String(c.extra || ''));
    const generada = /generated/i.test(String(c.extra || '')) && !/default_generated/i.test(String(c.extra || ''));
    const obligatoria = c.esNullable === 'NO' && (c.valorDefault === null || c.valorDefault === undefined);
    if (autoInc || generada || !obligatoria) continue;
    const v = valorNeutro(c, id, unicos.has(c.nombre));
    if (v === null) return { error: `columna ${padre}.${c.nombre} (${c.tipo}) NOT NULL sin default: no hay valor neutro conocido` };
    fila[c.nombre] = v;
  }
  return { fila };
}

async function insertarFila(knex, padre, fila) {
  const claves = Object.keys(fila);
  const marcas = [];
  const valores = [];
  for (const k of claves) {
    const v = fila[k];
    if (v && typeof v === 'object' && v.raw) marcas.push(v.raw);
    else { marcas.push('?'); valores.push(v); }
  }
  await knex.raw(`INSERT INTO ${qid(padre)} (${claves.map(qid).join(', ')}) VALUES (${marcas.join(', ')})`, valores);
}

async function registrarEvento(knex, entidad, id, descripcion) {
  await knex.raw(
    `INSERT INTO eventos (accion, entidad, entidadId, idUsuario, idPuesto, descripcion)
     VALUES ('DATOS_PADRE_RECREADO', ?, ?, NULL, NULL, ?)`, [entidad, id, descripcion]);
}

async function verificarAutoIncrement(knex, log, padre, mayorId) {
  // MySQL 8 cachea las estadísticas de information_schema: ANALYZE las refresca (existe en 5.7 y 8.x).
  try { await knex.raw(`ANALYZE TABLE ${qid(padre)}`); } catch (_) { /* informativo */ }
  const r = await filas(knex,
    `SELECT AUTO_INCREMENT AS ai FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [padre]);
  const ai = r.length ? Number(r[0].ai) : NaN;
  if (Number.isFinite(ai) && ai > mayorId) {
    log.informar(`${padre}: AUTO_INCREMENT = ${ai} (> ${mayorId}, mayor id recreado): el próximo alta normal no choca`);
    return;
  }
  // InnoDB lo ajusta solo con ids explícitos; si por algo no lo hizo, se corrige.
  await knex.raw(`ALTER TABLE ${qid(padre)} AUTO_INCREMENT = ${Number(mayorId) + 1}`);
  log.avisar(`${padre}: AUTO_INCREMENT estaba en ${ai} (<= ${mayorId}); se fijó en ${Number(mayorId) + 1}`);
}

async function recrearPadres(knex, log) {
  const resumen = { productos: 0, clientes: 0, usuarios: 0, saltados: 0 };
  const hayEventos = await tablaExiste(knex, 'eventos');
  if (!hayEventos) log.avisar('eventos: la tabla no existe; los padres se recrean igual pero sin el evento DATOS_PADRE_RECREADO.');

  for (const padre of PADRES_RECREABLES) {
    if (!(await tablaExiste(knex, padre))) continue;
    const ids = await idsHuerfanos(knex, padre);
    if (ids.length === 0) continue;

    let extras;
    let nombreCreado;
    if (padre === 'productos') {
      nombreCreado = id => `Producto eliminado #${id}`;
      extras = id => ({ codigo: `ELIM-${id}`, nombre: nombreCreado(id), cantidad: 0, soloPrecio: 0, fechaBaja: { raw: 'NOW()' }, idCategoria: null, idProveedor: null });
    } else if (padre === 'clientes') {
      nombreCreado = id => `Cliente eliminado #${id}`;
      extras = id => ({ nombre: nombreCreado(id), fechaBaja: { raw: 'NOW()' } });
    } else {
      let idCargo = null;
      if (await tablaExiste(knex, 'cargos')) {
        idCargo = elegirCargo(await filas(knex, 'SELECT id AS id, nombre AS nombre FROM cargos ORDER BY id'));
      }
      if (idCargo === null) {
        log.avisar(`usuarios: ${ids.length} id(s) huérfano(s) (${listaIds(ids)}) y no hay un cargo que no sea ADMINISTRADOR: NO se recrean; la FK que los referencia se saltea en la Parte C.`);
        resumen.saltados += ids.length;
        continue;
      }
      nombreCreado = id => `Usuario eliminado #${id}`;
      // Clave que no sirve para entrar: bcrypt de un valor aleatorio que no se guarda en ningún lado
      // (y el login igual rechaza a los usuarios con fechaBaja).
      const clave = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10);
      extras = id => ({ nombre: nombreCreado(id), email: null, pass: clave, idCargo, fechaBaja: { raw: 'NOW()' } });
    }

    const creados = [];
    for (const id of ids) {
      const { fila, error } = await armarFila(knex, padre, id, extras(id));
      if (error) {
        log.avisar(`${padre}: no se recrea el id ${id}: ${error}. Se saltea.`);
        resumen.saltados++;
        continue;
      }
      await insertarFila(knex, padre, fila);
      if (hayEventos) await registrarEvento(knex, padre, id, MOTIVO_EVENTO);
      creados.push(id);
      resumen[padre]++;
    }
    if (creados.length > 0) {
      log.informar(`${padre}: ${creados.length} padre(s) recreado(s) dado(s) de baja, con el mismo id (ids: ${listaIds(creados)})`);
      await verificarAutoIncrement(knex, log, padre, Math.max(...creados));
    }
  }
  return resumen;
}

// ---------------------------------------------------------------------------
// Paso 5 — avisos (no se toca nada)
// ---------------------------------------------------------------------------
async function avisarLoQueQueda(knex, log) {
  let n = 0;
  for (const rel of catalogo.paraFk) {
    if (!(await tablaExiste(knex, rel.hija)) || !(await tablaExiste(knex, rel.padre))) continue;
    if (!(await obtenerColumna(knex, rel.hija, rel.columna))) continue;
    const ceros = await contar(knex, `SELECT COUNT(*) AS n FROM ${qid(rel.hija)} WHERE ${qid(rel.columna)} = 0`);
    if (ceros > 0) {
      log.avisar(`${rel.hija}.${rel.columna}: ${ceros} fila(s) con valor 0 (sentinela). No se tocan; la FK ${rel.hija}.${rel.columna} -> ${rel.padre}.id se saltea.`);
      n++;
    }
    const huerfanas = await contar(knex,
      `SELECT COUNT(*) AS n FROM ${qid(rel.hija)} h WHERE h.${qid(rel.columna)} IS NOT NULL AND h.${qid(rel.columna)} <> 0
         AND NOT EXISTS (SELECT 1 FROM ${qid(rel.padre)} p WHERE p.id = h.${qid(rel.columna)})`);
    if (huerfanas > 0) {
      log.avisar(`${rel.hija}.${rel.columna}: ${huerfanas} fila(s) huérfana(s) sin resolver (padre ${rel.padre}). No se tocan; la FK se saltea.`);
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
async function ejecutar(knex) {
  const log = crearLog(MODULO);
  await forzarInnoDB(knex);
  log.informar('inicio');

  const cantidad = await repararCantidadNull(knex, log);
  cortePrueba(MODULO, 1);
  const categoria = await limpiarIdCategoria(knex, log);
  cortePrueba(MODULO, 2);
  const registros = await borrarRegistrosHuerfanos(knex, log);
  cortePrueba(MODULO, 3);
  const padres = await recrearPadres(knex, log);
  cortePrueba(MODULO, 4);
  const sinResolver = await avisarLoQueQueda(knex, log);

  log.informar(
    `fin — cantidad: ${cantidad} | idCategoria: ${categoria} | registros_detalle: ${registros} | ` +
    `padres recreados: ${padres.productos} productos, ${padres.clientes} clientes, ${padres.usuarios} usuarios ` +
    `(${padres.saltados} saltados) | sin resolver: ${sinResolver} | avisos: ${log.avisos()}`);
  return { cantidad, categoria, registros, padres, sinResolver };
}

exports.up = async function (knex) {
  await ejecutar(knex);
};

// No-op a propósito: los datos limpiados no se "des-limpian" (no hay forma ni motivo de volver a
// tener huérfanos, ceros ni cantidades NULL).
exports.down = async function () {};

exports.ejecutar = ejecutar;
exports.elegirCargo = elegirCargo;
