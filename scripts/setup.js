const fs = require("fs-extra");
const path = require("path");
require("dotenv").config();

// Raíz del proyecto (donde está package.json)
const ROOT = path.resolve(__dirname, "..");

// Carpeta final del build
const DIST_DIR = path.join(ROOT, "dist");


async function setup() {
  await fs.ensureDir(DIST_DIR);

  try {
    console.log("📦 Preparando build de servidor...");

    // Carpetas necesarias en runtime
    const directories = [
      "src/certs",
      "src/certs/test",
      "src/db/seeds",
      "src/db/tasks",
      "src/db/helpers",
      "src/db/catalogo",
      "src/fonts",
      "src/temp",
      "src/tokens",
      "src/upload",
      "scripts"
    ];

    for (const dir of directories) {
      await fs.ensureDir(path.join(DIST_DIR, dir));
    }

    console.log("✅ Carpetas creadas.");

    // Archivos base que el server necesita para correr
    const filesToCopy = [
      { from: "package.json", to: "package.json" },
      // package-lock.json: no lo necesita el server en runtime, pero sí "npm ci"
      // cuando build:server-installer instala node_modules directo en dist/.
      { from: "package-lock.json", to: "package-lock.json" },
      { from: "scripts/knexfile.js", to: "scripts/knexfile.js" },
      { from: ".env", to: ".env"},

      { from: "src/fonts/Roboto-Italic.ttf", to: "src/fonts/Roboto-Italic.ttf" },
      { from: "src/fonts/Roboto-Medium.ttf", to: "src/fonts/Roboto-Medium.ttf" },
      { from: "src/fonts/Roboto-Regular.ttf", to: "src/fonts/Roboto-Regular.ttf" },
      { from: "src/fonts/Roboto-MediumItalic.ttf", to: "src/fonts/Roboto-MediumItalic.ttf" },
    ];

    // Config según entorno
    const env = process.env.NODE_ENV || "pc";
    const configFile = `config.${env}.json`;
    filesToCopy.push({ from: configFile, to: configFile });

    for (const file of filesToCopy) {
      const src = path.join(ROOT, file.from);
      const dest = path.join(DIST_DIR, file.to);

      if (await fs.pathExists(src)) {
        await fs.ensureDir(path.dirname(dest));
        await fs.copy(src, dest);
      }
    }

    // Copiar tasks solo si existe
    const tasksSrc = path.join(ROOT, "src/db/tasks");
    const tasksDest = path.join(DIST_DIR, "src/db/tasks");

    if (await fs.pathExists(tasksSrc)) {
      await fs.copy(tasksSrc, tasksDest);
    }

    // Fase 3.5: las migrations (JS, no las compila tsc) requieren estos dos directorios. Si no viajan, TODA la
    // cadena de migrations falla con "Cannot find module" y el updater revierte la release.
    for (const dir of ["src/db/helpers", "src/db/catalogo"]) {
      const origen = path.join(ROOT, dir);
      if (await fs.pathExists(origen)) {
        await fs.copy(origen, path.join(DIST_DIR, dir));
      }
    }

    // node_modules NO se copia acá a propósito: este setup.js corre como parte de
    // "npm run build", que también usa "npm run release" (updater incremental de
    // terminales existentes, ver scripts/release.js + build-update.js). Meter
    // node_modules en TODOS los builds sería tiempo perdido en cada release normal
    // sin necesidad. Para el instalador de servidor (que sí lo necesita), ver el
    // script "build:server-installer" en package.json — corre npm ci directo
    // sobre dist/ como paso aparte, después de este build.

    // Ajustar config para producción
    const configPath = path.join(DIST_DIR, configFile);
    const rawConfig = await fs.readFile(configPath, "utf-8");
    const config = JSON.parse(rawConfig);

    config.produccion = true;
    config.db.password = process.env.DB_PASSWORD || "1235";

    await fs.writeFile(configPath, JSON.stringify(config, null, 2));

    console.log("🚀 Build preparado correctamente.");
  } catch (error) {
    console.error("❌ Error en setup:", error);
    process.exit(1);
  }
}

setup();
