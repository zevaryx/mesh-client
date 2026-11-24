/**
 * The headless server bundles a few renderer modules (MeshCore background ingest reaches
 * `renderer/lib/perfTrace.ts`), which read Vite's `import.meta.env.DEV`. The main tsconfig has no
 * Vite client types, so declare the one field here; `scripts/build-headless.mjs` defines it as
 * `false` (a CJS bundle has no `import.meta`). Same shape as Vite's own declaration.
 */
interface ImportMetaEnv {
  DEV: boolean;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
