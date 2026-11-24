#!/usr/bin/env node
/**
 * Build the headless web UI server (see docs/development/headless-webui.md).
 *
 * Emits into dist-headless/:
 *   server.js      Self-contained Node entry (`src/main/headless/index.ts`), `electron` → headless shim
 *   web-bridge.js  Browser IIFE of `src/preload/index.ts`, `electron` → WebSocket shim
 *   translation-worker.js + translation-licenses/  Offline translation worker (as in the
 *                  Electron main build), spawned by `translation:*` next to server.js
 *
 * The Electron main build's other sibling bundles (identity-hydration.js, node-upsert.js, …)
 * are inlined into server.js instead ({@link headlessSiblingInlinePlugin}).
 *
 * The renderer itself is the normal Vite build (`pnpm run build:renderer` → dist/renderer).
 * A main-process module that imports an Electron API the shim does not provide fails this
 * build with "No matching export" — port it deliberately instead of stubbing it silently.
 *
 * Usage: node scripts/build-headless.mjs [--minify] [--outdir=dist-headless]
 */
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { MAIN_ESBUILD_EXTERNALS } from './esbuild-main-externals.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

/**
 * Externals for the server bundle. Unlike the Electron main bundle (which keeps
 * {@link MAIN_ESBUILD_EXTERNALS} out for size), the headless server is self-contained so the
 * Docker runtime image needs Node and the built files only — no node_modules.
 *
 * The one exception is `x11`: an optional dependency `dbus-next` requires only to find a
 * *session* bus through X11. BlueZ pairing uses the system bus, so that path never runs; the
 * `require` stays unresolved in the bundle and would throw only if it did.
 */
export const HEADLESS_SERVER_EXTERNALS = ['x11'];

/** Packages that must never reach the headless bundle (no Electron at runtime). */
export const HEADLESS_FORBIDDEN_PACKAGES = MAIN_ESBUILD_EXTERNALS.filter((pkg) =>
  pkg.startsWith('electron'),
);

/**
 * What `process.platform` compiles to in the browser bridge: a global set by
 * `electronRendererShim.ts` from the server-injected meta, so `electronAPI.getPlatform()` reports
 * the OS the headless server runs on (linux, darwin or win32), matching the Electron app.
 */
export const HEADLESS_BRIDGE_PLATFORM_EXPR = 'globalThis.__MESH_CLIENT_HOST_PLATFORM__';

/**
 * The Electron main build splits modules out of the measured `index.js` into sibling bundles
 * (`scripts/esbuild-main-build.mjs`) that the shared main-process modules load at runtime with
 * `require` / `import()` of `path.join(__dirname, '<name>.js')`. The headless server has no size
 * budget and must stay one self-contained file whose modules share state (the `electron` shim's
 * IPC registry, the open database), so {@link headlessSiblingInlinePlugin} rewrites each of those
 * loads into a static import of the sibling's TypeScript entry, bundled into server.js.
 *
 * The map is read from the main build script itself, so a new sibling there is picked up here.
 * Outputs that are real files beside server.js (the translation worker) are not inlined.
 *
 * @param {string} mainBuildSource text of scripts/esbuild-main-build.mjs
 * @returns {Map<string, string>} sibling file name → entry path (relative to the repo root)
 */
export function mainBuildSiblingEntries(mainBuildSource) {
  const entries = new Map();
  const re =
    /entryPoints:\s*\[\s*'([^']+)'\s*\](?:(?!entryPoints:)[\s\S])*?outfile:\s*path\.join\(path\.dirname\(outfile\),\s*'([^']+\.js)'\)/g;
  for (const m of mainBuildSource.matchAll(re)) {
    if (!entries.has(m[2])) entries.set(m[2], m[1]);
  }
  return entries;
}

/** Siblings emitted as real files next to server.js instead of inlined. */
export const HEADLESS_SIBLING_FILES = new Set(['translation-worker.js']);

/**
 * Rewrite runtime sibling loads in one module's source. Returns the new text, or `null` when the
 * module loads no sibling. Throws on a sibling the map does not know (fail the build, not boot).
 *
 * @param {string} source
 * @param {Map<string, string>} entries sibling → absolute entry path
 * @param {string} file module path, for the error
 */
export function inlineHeadlessSiblings(source, entries, file) {
  if (!source.includes('__dirname')) return null;
  const target = (name) => {
    const entry = entries.get(name);
    if (!entry) {
      throw new Error(
        `build-headless: ${file} loads sibling '${name}' that scripts/esbuild-main-build.mjs does not build`,
      );
    }
    return JSON.stringify(entry);
  };
  let out = source;
  // `const sibling = path.join(__dirname, 'x.js');` then `import(pathToFileURL(sibling).href)`.
  const vars = new Map();
  out = out.replace(
    /const\s+(\w+)\s*=\s*path\.join\(\s*__dirname,\s*'([^']+\.js)'\s*\);/g,
    (whole, name, sibling) => {
      if (HEADLESS_SIBLING_FILES.has(sibling)) return whole;
      vars.set(name, target(sibling));
      return '';
    },
  );
  if (vars.size > 0) {
    const viaVar = (whole, name, wrap) => {
      const spec = vars.get(name);
      return spec === undefined ? whole : wrap(spec);
    };
    out = out
      .replace(/import\(\s*pathToFileURL\(\s*(\w+)\s*\)\.href\s*\)/g, (whole, name) =>
        viaVar(whole, name, (spec) => `import(${spec})`),
      )
      .replace(/requireFromHere\(\s*(\w+)\s*\)/g, (whole, name) =>
        viaVar(whole, name, (spec) => `require(${spec})`),
      );
  }
  out = out
    .replace(
      /import\(\s*pathToFileURL\(\s*path\.join\(\s*__dirname,\s*'([^']+\.js)'\s*\)\s*\)\.href\s*,?\s*\)/g,
      (whole, sibling) =>
        HEADLESS_SIBLING_FILES.has(sibling) ? whole : `import(${target(sibling)})`,
    )
    .replace(
      /requireFromHere\(\s*path\.join\(\s*__dirname,\s*'([^']+\.js)'\s*\)\s*\)/g,
      (whole, sibling) =>
        HEADLESS_SIBLING_FILES.has(sibling) ? whole : `require(${target(sibling)})`,
    );
  // Anything left is a load shape this rewrite does not know: fail instead of shipping a server
  // that throws when the feature is first used.
  for (const m of out.matchAll(/__dirname,\s*'([^']+\.js)'/g)) {
    if (!HEADLESS_SIBLING_FILES.has(m[1])) {
      throw new Error(`build-headless: ${file} loads sibling '${m[1]}' in a form not inlined`);
    }
  }
  return out === source ? null : out;
}

/**
 * @param {string} absWorkingDir
 * @returns {import('esbuild').Plugin}
 */
export function headlessSiblingInlinePlugin(absWorkingDir) {
  const mainBuild = fs.readFileSync(
    path.join(absWorkingDir, 'scripts', 'esbuild-main-build.mjs'),
    'utf8',
  );
  const entries = new Map(
    [...mainBuildSiblingEntries(mainBuild)].map(([name, entry]) => [
      name,
      path.join(absWorkingDir, entry),
    ]),
  );
  return {
    name: 'headless-sibling-inline',
    setup(build) {
      build.onLoad({ filter: /[\\/]src[\\/]main[\\/].*\.ts$/ }, async (args) => {
        const source = await fs.promises.readFile(args.path, 'utf8');
        const contents = inlineHeadlessSiblings(
          source,
          entries,
          path.relative(absWorkingDir, args.path),
        );
        return contents === null ? undefined : { contents, loader: 'ts' };
      });
    },
  };
}

/**
 * @param {string[]} argv
 * @returns {{ minify: boolean, outdir: string }}
 */
export function parseBuildHeadlessArgs(argv) {
  let minify = false;
  let outdir = 'dist-headless';
  for (const arg of argv) {
    if (arg === '--minify') {
      minify = true;
      continue;
    }
    if (arg.startsWith('--outdir=')) {
      outdir = arg.slice('--outdir='.length);
      continue;
    }
    throw new Error(`Unknown build-headless argument: ${arg}`);
  }
  return { minify, outdir };
}

/**
 * @param {{ minify?: boolean, outdir?: string, absWorkingDir?: string, logLevel?: import('esbuild').LogLevel }} [opts]
 */
export async function buildHeadless(opts = {}) {
  const absWorkingDir = opts.absWorkingDir ?? projectRoot;
  const outdir = path.resolve(absWorkingDir, opts.outdir ?? 'dist-headless');
  const minify = opts.minify === true;
  const logLevel = opts.logLevel ?? 'info';
  const pkg = JSON.parse(fs.readFileSync(path.join(absWorkingDir, 'package.json'), 'utf8'));

  fs.mkdirSync(outdir, { recursive: true });

  await esbuild.build({
    absWorkingDir,
    entryPoints: ['src/main/headless/index.ts'],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outfile: path.join(outdir, 'server.js'),
    external: HEADLESS_SERVER_EXTERNALS,
    plugins: [headlessSiblingInlinePlugin(absWorkingDir)],
    alias: {
      electron: './src/main/headless/electronShim.ts',
      'electron-updater': './src/main/headless/electronUpdaterUnavailable.ts',
    },
    define: {
      __MESH_CLIENT_APP_VERSION__: JSON.stringify(String(pkg.version ?? '0.0.0')),
      __MESH_CLIENT_BUILD_INFO__: JSON.stringify(process.env.MESH_CLIENT_BUILD_INFO ?? ''),
      // Renderer modules bundled into the server (perfTrace via MeshCore ingest) read Vite's
      // `import.meta.env.DEV`; a CJS bundle has no `import.meta`, so it would throw at load.
      'import.meta.env.DEV': 'false',
    },
    minify,
    sourcemap: true,
    logLevel,
  });

  await esbuild.build({
    absWorkingDir,
    entryPoints: ['src/preload/index.ts'],
    bundle: true,
    platform: 'browser',
    target: 'es2023',
    format: 'iife',
    outfile: path.join(outdir, 'web-bridge.js'),
    alias: { electron: './src/preload/web/electronRendererShim.ts' },
    define: {
      'process.platform': HEADLESS_BRIDGE_PLATFORM_EXPR,
    },
    minify,
    sourcemap: true,
    logLevel,
  });

  // Offline translation worker: `bergamotWorker.ts` spawns `translation-worker.js` from the
  // directory of the running bundle, as in the Electron main build.
  await esbuild.build({
    absWorkingDir,
    entryPoints: ['src/main/translation/bergamotWorkerEntry.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: path.join(outdir, 'translation-worker.js'),
    minify,
    logLevel,
  });
  const noticeDirectory = path.join(outdir, 'translation-licenses');
  fs.mkdirSync(noticeDirectory, { recursive: true });
  for (const notice of ['LICENSE-MPL-2.0.txt', 'LICENSE-fastText.txt', 'README.md']) {
    fs.copyFileSync(
      path.resolve(absWorkingDir, 'src/main/translation/vendor', notice),
      path.join(noticeDirectory, notice),
    );
  }

  return { outdir };
}

async function main() {
  const { minify, outdir } = parseBuildHeadlessArgs(process.argv.slice(2));
  await buildHeadless({ minify, outdir });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
