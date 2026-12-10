const path = require('path');
const fs = require('fs');

const env = process.env.NODE_ENV || 'pc';
const configPath = path.resolve(__dirname, `../config.${env}.json`);

const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

// Fase 3.5-A: que ninguna tabla nueva nazca MyISAM (el MySQL de algún comercio la tiene por defecto).
// OJO: este archivo NO viaja en las actualizaciones (build-update.js solo lleva src/ y package.json), así que en
// los comercios ya instalados no se ejecuta; por eso cada migration de la 3.5 llama además a forzarInnoDB().
// Acá sirve para instalaciones nuevas y para desarrollo. Una sola función compartida: src/db/helpers/sesionInnoDB.js.
const { afterCreateInnoDB } = require('../src/db/helpers/sesionInnoDB');
module.exports = {
  development: {
      client: 'mysql2', 
      connection: {
        host: config.db.host,
        user: config.db.user,
        password: config.db.password,
        database: config.db.database
      },
      pool: { afterCreate: afterCreateInnoDB },
      migrations: {
        directory: path.resolve(__dirname, '../src/db/tasks')
      },
      seeds: {
        directory: path.resolve(__dirname, '../src/db/seeds')
      }
    }
};
  