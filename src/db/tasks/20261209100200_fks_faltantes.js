// Migration 3.5-C: FKs que faltan (handoff_fase3_5_abc_integridad.md §4.2 y §9).
//
// Para cada relación del catálogo (src/db/catalogo/relaciones.js: legacy + conFk; NO auditoría ni
// polimórficas), en orden:
//   1. Si ya hay una FK sobre esa columna (se compara por columnas, no por nombre) → nada.
//   2. Si la tabla hija o la padre NO es InnoDB → aviso "FK salteada: tabla no InnoDB". (Importante:
//      MySQL acepta un ADD FOREIGN KEY sobre MyISAM y lo IGNORA en silencio; por eso se chequea antes.)
//   3. Si los tipos no son compatibles (signo, ancho) → aviso. Acá no se cambian tipos: la 3.1-A ya los alineó.
//   4. Si hay huérfanos o sentinelas 0 → aviso con la cantidad.
//   5. Si no, ALTER TABLE ... ADD CONSTRAINT fk_<hija>_<columna> FOREIGN KEY (...) REFERENCES padre(id)
//      (RESTRICT, el default: architecture.md §12.1). Nombre de máx. 64 caracteres.
//   6. Resumen al final: creadas, ya existentes, salteadas (con motivo).
//
// Saltea y avisa (handoff §1): una FK que no se pudo crear no revierte el código de la release. Aun así,
// knex marca la migration como aplicada y NO la vuelve a correr: lo salteado queda así hasta que otra
// migration lo reintente (mismo caso que la 3.1-A).
//
// Los ALTER sobre tablas grandes (ventas_detalle: ~360 mil filas en el comercio D) validan y construyen el
// índice: segundos, no minutos. Se mide en la validación (PR §5). Nada exclusivo de MySQL 8.0 (§9.4).

const { forzarInnoDB } = require('../helpers/sesionInnoDB');
const {
  crearLog, cortePrueba, contar, tablaExiste, motorDeTabla, obtenerColumna, fksComoHija, constraintExiste,
  normalizarTipo, nombreFk, ddlSeguro,
} = require('../helpers/migracion');
const catalogo = require('../catalogo/relaciones');

const MODULO = 'fks_faltantes_fase3_5';
const qid = n => '`' + String(n).replace(/`/g, '``') + '`';

// `onDelete` de las relaciones que ya lo declaran distinto del default (las crea la 3.1-A; acá solo
// se usa si hay que restaurarlas, así queda igual que su migration original).
const ON_DELETE = {
  'cajas_movimientos.idEntrega': 'SET NULL',
  'cajas_movimientos.idVentaPagoDetalle': 'SET NULL',
  'cajas_movimientos.idMovimientoCompensado': 'SET NULL',
  'cajas_movimientos.idPedidoPago': 'SET NULL',
  'productos.idProveedor': 'SET NULL',
};

async function asegurarFk(knex, log, rel, deps) {
  const etiqueta = `${rel.hija}.${rel.columna} -> ${rel.padre}.id`;
  const saltar = motivo => {
    log.avisar(`FK ${etiqueta}: ${motivo}. Se saltea.`);
    return { estado: 'saltada', relacion: etiqueta, motivo };
  };

  if (!(await tablaExiste(knex, rel.hija)) || !(await tablaExiste(knex, rel.padre))) return { estado: 'omitida', relacion: etiqueta };
  const hija = await obtenerColumna(knex, rel.hija, rel.columna);
  const padre = await obtenerColumna(knex, rel.padre, rel.columnaPadre || 'id');
  if (!hija || !padre) return { estado: 'omitida', relacion: etiqueta };

  // 1. ya existe (por columnas, no por nombre)
  if ((await fksComoHija(knex, rel.hija, rel.columna)).length > 0) return { estado: 'existente', relacion: etiqueta };

  // 2. motor
  const motorHija = await deps.motorDe(rel.hija);
  const motorPadre = await deps.motorDe(rel.padre);
  if (motorHija !== 'InnoDB' || motorPadre !== 'InnoDB') {
    return saltar(`FK salteada: tabla no InnoDB (${rel.hija}=${motorHija}, ${rel.padre}=${motorPadre})`);
  }

  // 3. tipos
  if (normalizarTipo(hija.tipo) !== normalizarTipo(padre.tipo)) {
    return saltar(`tipos distintos (${hija.tipo} vs ${padre.tipo})`);
  }

  const clave = `${rel.hija}.${rel.columna}`;
  const onDelete = ON_DELETE[clave];
  if (onDelete === 'SET NULL' && hija.esNullable !== 'YES') {
    return saltar('ON DELETE SET NULL requiere columna nullable y es NOT NULL');
  }

  // 4. huérfanos y sentinelas 0 (una FK real rechaza el 0)
  const ceros = await contar(knex, `SELECT COUNT(*) AS n FROM ${qid(rel.hija)} WHERE ${qid(rel.columna)} = 0`);
  const huerfanos = await contar(knex,
    `SELECT COUNT(*) AS n FROM ${qid(rel.hija)} h WHERE h.${qid(rel.columna)} IS NOT NULL AND h.${qid(rel.columna)} <> 0
       AND NOT EXISTS (SELECT 1 FROM ${qid(rel.padre)} p WHERE p.${qid(rel.columnaPadre || 'id')} = h.${qid(rel.columna)})`);
  if (ceros > 0 || huerfanos > 0) {
    return saltar(`${huerfanos} fila(s) huérfana(s) y ${ceros} con valor 0`);
  }

  // 5. crear
  const nombre = nombreFk(rel.hija, rel.columna);
  if (await constraintExiste(knex, nombre)) return saltar(`ya existe una constraint llamada ${nombre} en otra columna`);

  const clausula = onDelete ? ` ON DELETE ${onDelete}` : '';
  const ok = await ddlSeguro(log, `crear FK ${nombre}`, () => knex.raw(
    `ALTER TABLE ${qid(rel.hija)} ADD CONSTRAINT ${qid(nombre)} FOREIGN KEY (${qid(rel.columna)}) ` +
    `REFERENCES ${qid(rel.padre)} (${qid(rel.columnaPadre || 'id')})${clausula}`));
  return ok ? { estado: 'creada', relacion: etiqueta } : { estado: 'saltada', relacion: etiqueta, motivo: 'MySQL rechazó el ALTER (ver aviso)' };
}

// `deps.motorDe` solo existe para probar el camino "tabla no InnoDB" sin romper una tabla real.
async function ejecutar(knex, deps = {}) {
  const log = crearLog(MODULO);
  await forzarInnoDB(knex);
  const motorDe = deps.motorDe || (t => motorDeTabla(knex, t));
  log.informar(`inicio — ${catalogo.paraFk.length} relaciones del catálogo`);

  const resultados = [];
  for (const rel of catalogo.paraFk) {
    resultados.push(await asegurarFk(knex, log, rel, { motorDe }));
  }
  cortePrueba(MODULO, 1);

  const creadas = resultados.filter(r => r.estado === 'creada').length;
  const existentes = resultados.filter(r => r.estado === 'existente').length;
  const omitidas = resultados.filter(r => r.estado === 'omitida').length;
  const salteadas = resultados.filter(r => r.estado === 'saltada').map(r => ({ relacion: r.relacion, motivo: r.motivo }));

  log.informar(`fin — FKs: ${creadas} creadas, ${existentes} ya existían, ${salteadas.length} salteadas, ${omitidas} omitidas (tabla o columna inexistente)`);
  for (const s of salteadas) log.informar(`salteada: ${s.relacion} — ${s.motivo}`);
  return { creadas, existentes, omitidas, salteadas };
}

exports.up = async function (knex) {
  await ejecutar(knex);
};

// No-op a propósito: las FKs son integridad que no se quita al "volver atrás" de una release.
exports.down = async function () {};

exports.ejecutar = ejecutar;
