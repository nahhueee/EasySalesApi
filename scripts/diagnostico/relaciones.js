// scripts/diagnostico/relaciones.js
//
// El catálogo de relaciones vive ahora en src/db/catalogo/relaciones.js (Fase 3.5): la migration de
// limpieza y la de FKs lo necesitan en los comercios, y `scripts/diagnostico/` no se instala. Este
// archivo solo lo re-exporta para que diagnosticar.js y compañía sigan igual.
module.exports = require('../../src/db/catalogo/relaciones');
