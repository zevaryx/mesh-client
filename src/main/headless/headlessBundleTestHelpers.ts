/**
 * Test-only: build the headless server bundle in memory with the same externals and sibling
 * inlining as `scripts/build-headless.mjs`, for tests that inspect what the server bundles
 * (Electron shim coverage, IPC channel coverage).
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import * as esbuild from 'esbuild';

const ROOT = path.resolve(__dirname, '../../..');

interface BuildHeadlessModule {
  HEADLESS_SERVER_EXTERNALS: string[];
  headlessSiblingInlinePlugin: (absWorkingDir: string) => esbuild.Plugin;
}

/** Metafile of `src/main/headless/index.ts` bundled as the headless build bundles it. */
export async function headlessServerMetafile(): Promise<esbuild.Metafile> {
  const build = (await import(
    pathToFileURL(path.join(ROOT, 'scripts', 'build-headless.mjs')).href
  )) as BuildHeadlessModule;
  const result = await esbuild.build({
    absWorkingDir: ROOT,
    entryPoints: ['src/main/headless/index.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    metafile: true,
    logLevel: 'silent',
    external: build.HEADLESS_SERVER_EXTERNALS,
    plugins: [build.headlessSiblingInlinePlugin(ROOT)],
    alias: {
      electron: './src/main/headless/electronShim.ts',
      'electron-updater': './src/main/headless/electronUpdaterUnavailable.ts',
    },
    define: {
      __MESH_CLIENT_APP_VERSION__: '"0"',
      __MESH_CLIENT_BUILD_INFO__: '""',
      'import.meta.env.DEV': 'false',
    },
  });
  return result.metafile;
}
