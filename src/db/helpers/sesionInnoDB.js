// Fase 3.5-A — que ninguna tabla nueva nazca MyISAM.
//
// El MySQL de un comercio (el B, 8.3.0) tiene MyISAM como motor por defecto, y nuestro instalador
// no instala MySQL (setup-mysql-bootstrap.ps1 solo crea la base): no controlamos su my.ini. Un
// `createTable` sin ENGINE explícito toma el default de la SESIÓN, así que se fuerza por sesión.
//
// Una sola función, usada por todos los que abren una conexión para migrar:
//   - `afterCreateInnoDB`: para el `pool.afterCreate` de knex (scripts/knexfile.js, db-reset.js,
//     db-reset-test.js, crear-referencia.js, migrar.js).
//   - `forzarInnoDB(knex)`: la llama CADA migration al principio de su `up`.
//
// ⚠ Por qué las dos. Las actualizaciones (scripts/build-update.js) solo llevan `src/` y
// `package.json`: `scripts/knexfile.js` NO viaja, y los comercios ya instalados siguen corriendo
// `knex migrate:latest` con el knexfile viejo, sin afterCreate. Lo único que sí llega a todos es
// el código de `src/`, o sea las migrations. Por eso este archivo vive en `src/db/helpers` (setup.js
// lo copia a dist) y las migrations lo invocan ellas mismas. Un test (test/migraciones) falla si
// una migration nueva que crea tablas no lo llama.

const SQL_MOTOR = "SET SESSION default_storage_engine = 'InnoDB'";

// Firma de mysql2 para pool.afterCreate de knex: (conexión, done). Verificada en MySQL 8.0 y 5.7.
function afterCreateInnoDB(conexion, done) {
  conexion.query(SQL_MOTOR, (err) => done(err, conexion));
}

// Dentro de una migration knex usa UNA conexión (transacción), así que el SET SESSION alcanza
// para todos los `createTable` de ese `up`.
async function forzarInnoDB(knex) {
  await knex.raw(SQL_MOTOR);
}

module.exports = { afterCreateInnoDB, forzarInnoDB, SQL_MOTOR };
