import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function realPathSafe(p) {
  try {
    return typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(p)
      : fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function normalizePathKey(p) {
  const real = realPathSafe(p);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function writeFileAtomic(targetPath, content) {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export async function buildAll() {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  const appVersion = String(pkg.version || '1.4.0');
  const uiDir = path.join(__dirname, 'ui');
  const distDir = path.join(__dirname, 'dist');
  fs.mkdirSync(distDir, { recursive: true });

  // 1. Build single-file self-contained MCP App HTML
  const uiBundle = await esbuild.build({
    entryPoints: [path.join(uiDir, 'app.mjs')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    minify: true,
    write: false,
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
    },
    logLevel: 'info',
  });

  if (!uiBundle.outputFiles || uiBundle.outputFiles.length === 0) {
    throw new Error('esbuild produced no UI output');
  }

  // Escape </script...>, <!--, and </style...> per HTML5 script/style data state rules
  const jsCode = uiBundle.outputFiles[0].text
    .replace(/<\/script(?=[\s/>])/gi, '<\\/script')
    .replace(/<!--/g, '<\\!--');
  // Verify escaped inline JS still parses cleanly with zero syntax errors
  new vm.Script(jsCode, { filename: 'dist/app.inline.js' });
  const cssCode = fs
    .readFileSync(path.join(uiDir, 'styles.css'), 'utf8')
    .replace(/<\/style(?=[\s/>])/gi, '<\\/style');
  const template = fs.readFileSync(path.join(uiDir, 'template.html'), 'utf8');

  if (!template.includes('/*__INLINE_CSS__*/') || !template.includes('/*__INLINE_JS__*/')) {
    throw new Error('template.html is missing /*__INLINE_CSS__*/ or /*__INLINE_JS__*/ placeholders');
  }

  const html = template
    .replace('/*__INLINE_CSS__*/', () => cssCode)
    .replace('/*__INLINE_JS__*/', () => jsCode);

  const htmlOutPath = path.join(distDir, 'app.html');
  const htmlBytes = Buffer.byteLength(html, 'utf8');
  if (htmlBytes === 0 || htmlBytes >= 10 * 1024 * 1024) {
    throw new Error(`Output HTML size out of MCP App bounds: ${htmlBytes} bytes`);
  }
  writeFileAtomic(htmlOutPath, html);
  console.log(`Built ${htmlOutPath} (${(htmlBytes / 1024).toFixed(1)} KiB)`);

  // 2. Build zero-dependency single-file cross-platform Node MCP server bundle
  const serverBundle = await esbuild.build({
    entryPoints: [path.join(__dirname, 'index.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node18'],
    minify: false,
    write: false,
    banner: {
      js: "import { createRequire as __tpCreateRequire } from 'node:module';\nconst require = __tpCreateRequire(import.meta.url);",
    },
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
    },
    logLevel: 'info',
  });

  if (!serverBundle.outputFiles || serverBundle.outputFiles.length === 0) {
    throw new Error('esbuild produced no server output');
  }

  const serverOutPath = path.join(distDir, 'server.mjs');
  const serverText = serverBundle.outputFiles[0].text;
  writeFileAtomic(serverOutPath, serverText);
  const serverBytes = Buffer.byteLength(serverText, 'utf8');
  console.log(`Built ${serverOutPath} (${(serverBytes / 1024).toFixed(1)} KiB)`);

  return { htmlOutPath, htmlBytes, serverOutPath, serverBytes, appVersion };
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  normalizePathKey(process.argv[1]) === normalizePathKey(__filename);

if (isEntrypoint) {
  buildAll().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
