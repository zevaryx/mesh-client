// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildHeadless,
  HEADLESS_BRIDGE_PLATFORM_EXPR,
  HEADLESS_FORBIDDEN_PACKAGES,
  HEADLESS_SERVER_EXTERNALS,
  HEADLESS_SIBLING_FILES,
  inlineHeadlessSiblings,
  mainBuildSiblingEntries,
  parseBuildHeadlessArgs,
} from './build-headless.mjs';

const MAIN_BUILD_SOURCE = fs.readFileSync(
  path.join(import.meta.dirname, 'esbuild-main-build.mjs'),
  'utf8',
);

describe('build-headless', () => {
  let outdir = '';

  afterEach(() => {
    if (outdir) fs.rmSync(outdir, { recursive: true, force: true });
  });

  it('parses args', () => {
    expect(parseBuildHeadlessArgs([])).toEqual({ minify: false, outdir: 'dist-headless' });
    expect(parseBuildHeadlessArgs(['--minify', '--outdir=x'])).toEqual({
      minify: true,
      outdir: 'x',
    });
    expect(() => parseBuildHeadlessArgs(['--nope'])).toThrow('Unknown build-headless argument');
  });

  it('keeps the server bundle self-contained', () => {
    // Only dbus-next's optional X11 session-bus lookup (BlueZ uses the system bus).
    expect(HEADLESS_SERVER_EXTERNALS).toEqual(['x11']);
    expect(HEADLESS_FORBIDDEN_PACKAGES).toEqual(['electron', 'electron-updater']);
  });

  it('maps every sibling bundle the Electron main build emits to its entry', () => {
    const entries = mainBuildSiblingEntries(MAIN_BUILD_SOURCE);
    const emitted = [
      ...MAIN_BUILD_SOURCE.matchAll(
        /outfile:\s*path\.join\(path\.dirname\(outfile\),\s*'([^']+)'\)/g,
      ),
    ].map((m) => m[1]);
    expect(emitted.length).toBeGreaterThan(10);
    expect([...entries.keys()].sort()).toEqual([...new Set(emitted)].sort());
    expect(entries.get('identity-hydration.js')).toBe('src/main/identityHydrationSnapshot.ts');
    expect(entries.get('translation-worker.js')).toBe(
      'src/main/translation/bergamotWorkerEntry.ts',
    );
    for (const entry of entries.values()) {
      expect(fs.existsSync(path.join(import.meta.dirname, '..', entry))).toBe(true);
    }
  });

  it('rewrites runtime sibling loads into static imports', () => {
    const entries = new Map([
      ['a.js', '/repo/src/main/a.ts'],
      ['b.js', '/repo/src/main/b.ts'],
      ['c.js', '/repo/src/main/c.ts'],
    ]);
    const source = [
      "const viaImport = await import(pathToFileURL(path.join(__dirname, 'a.js')).href);",
      "const viaRequire = requireFromHere(path.join(__dirname, 'b.js'));",
      "const sibling = path.join(__dirname, 'c.js');",
      'const viaVar = await import(pathToFileURL(sibling).href);',
      "const worker = new Worker(path.join(__dirname, 'translation-worker.js'));",
    ].join('\n');
    const out = inlineHeadlessSiblings(source, entries, 'x.ts');
    expect(out).toContain('await import("/repo/src/main/a.ts")');
    expect(out).toContain('require("/repo/src/main/b.ts")');
    expect(out).toContain('await import("/repo/src/main/c.ts")');
    expect(out).not.toContain("'c.js'");
    // Real files beside server.js stay file loads.
    expect(HEADLESS_SIBLING_FILES.has('translation-worker.js')).toBe(true);
    expect(out).toContain("path.join(__dirname, 'translation-worker.js')");
    expect(inlineHeadlessSiblings('const x = 1;', entries, 'y.ts')).toBeNull();
  });

  it('fails the build on a sibling it cannot inline', () => {
    const entries = new Map([['a.js', '/repo/a.ts']]);
    expect(() =>
      inlineHeadlessSiblings("requireFromHere(path.join(__dirname, 'zzz.js'));", entries, 'x.ts'),
    ).toThrow("loads sibling 'zzz.js'");
    expect(() =>
      inlineHeadlessSiblings("fs.readFileSync(path.join(__dirname, 'a.js'));", entries, 'x.ts'),
    ).toThrow('in a form not inlined');
  });

  it('bundles the server and browser bridge with no real electron dependency', async () => {
    outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-headless-build-'));
    await buildHeadless({ outdir, logLevel: 'silent' });

    const server = fs.readFileSync(path.join(outdir, 'server.js'), 'utf8');
    for (const pkg of HEADLESS_FORBIDDEN_PACKAGES) {
      expect(server).not.toContain(`require("${pkg}")`);
    }
    // Self-contained: ws is bundled, not required from node_modules at runtime.
    expect(server).not.toMatch(/require\(["']ws["']\)/);
    expect(server).toContain('meshtastic:tcp-connect');
    // The main build's sibling bundles are inlined: no runtime load of one is left, only the
    // translation worker, which ships beside server.js.
    const siblingLoads = [...server.matchAll(/__dirname,\s*["']([^"']+\.js)["']/g)].map(
      (m) => m[1],
    );
    expect(siblingLoads.filter((name) => !HEADLESS_SIBLING_FILES.has(name))).toEqual([]);
    expect(server).toContain("'db:getMeshcoreMessagesForHydration'".replaceAll("'", '"'));
    // electron-updater is aliased to a stub that throws, so its code never ships headless.
    expect(server).toContain('electron-updater is not available in headless builds');
    expect(server).not.toContain('checkForUpdatesAndNotify');

    const bridge = fs.readFileSync(path.join(outdir, 'web-bridge.js'), 'utf8');
    expect(bridge).not.toMatch(/require\(["']electron["']\)/);
    expect(bridge).not.toContain('process.platform');
    // getPlatform() reads the server-reported platform, not a build-time constant.
    expect(bridge).toContain(HEADLESS_BRIDGE_PLATFORM_EXPR);
    expect(bridge).toContain('exposeInMainWorld');

    // The offline translation worker ships next to server.js, with its license notices.
    const worker = fs.readFileSync(path.join(outdir, 'translation-worker.js'), 'utf8');
    expect(worker).not.toMatch(/require\(["']electron["']\)/);
    expect(
      fs.readFileSync(path.join(outdir, 'translation-licenses', 'LICENSE-MPL-2.0.txt'), 'utf8'),
    ).toContain('Mozilla Public License Version 2.0');
  }, 60_000);
});
