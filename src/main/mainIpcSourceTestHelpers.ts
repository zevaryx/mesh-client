/**
 * Test-only: the text of `index.ts` as upstream writes it.
 *
 * This fork moved many `index.ts` sections into modules the headless server registers too
 * (docs/development/headless-webui.md#porting-a-handler-module). Upstream's source-contract tests
 * read `index.ts` as text, so they get `index.ts` plus those modules, with the code inside each
 * `register*` function brought back to the top level and re-formatted. The assertions then match
 * wherever a handler lives, and upstream's test files merge without conflicts.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { format } from 'prettier';

/** Modules moved out of `index.ts`, in the order their sections had there. */
const MOVED_MODULES = [
  'httpHostValidation.ts',
  'ipc/db-ipc-validation.ts',
  'tak/tak-server-host.ts',
  'ipc/gatt-handlers.ts',
  'ipc/mqtt-handlers.ts',
  'ipc/secure-secrets-handlers.ts',
  'ipc/app-settings-handlers.ts',
  'ipc/db-meshtastic-handlers.ts',
  'ipc/db-meshcore-handlers.ts',
  'ipc/file-dialog-handlers.ts',
  'ipc/log-handlers.ts',
  'ipc/chat-content-handlers.ts',
  'ipc/chat-outbox-handlers.ts',
  'ipc/http-bridge.ts',
] as const;

/** Unwraps `export function registerX(deps…) { … }` bodies and drops `deps.` / `export`. */
export function unwrapRegisterFunctions(source: string): string {
  const out: string[] = [];
  // Prettier-formatted source: a top-level function starts and ends at column 0.
  let state: 'outside' | 'signature' | 'body' = 'outside';
  for (const line of source.split('\n')) {
    if (state === 'outside' && line.startsWith('export function register')) state = 'signature';
    if (state === 'signature') {
      if (line === '}') state = 'outside';
      // `): Type {`, not the `({` that opens destructured dependencies.
      else if (!line.startsWith(' ') && line.includes(')') && line.endsWith(' {')) state = 'body';
      continue;
    }
    if (state === 'body' && line === '}') {
      state = 'outside';
      continue;
    }
    // A handle the register function returns to its caller is not top-level code.
    if (state === 'body' && /^ {2}return\b/.test(line)) state = 'signature';
    if (state === 'signature') continue;
    out.push(line);
  }
  return (
    out
      .join('\n')
      .replace(/^export (?=async function|function|const|interface|type|class)/gm, '')
      .replaceAll('deps.', '')
      // Import paths as seen from `index.ts`.
      .replaceAll("from '../../shared/", "from '../shared/")
      .replace(/from '\.\.\/(?!shared\/)/g, "from './")
  );
}

export async function readMainIpcSource(): Promise<string> {
  const index = readFileSync(path.join(__dirname, 'index.ts'), 'utf-8');
  const moved = await Promise.all(
    MOVED_MODULES.map((file) =>
      format(unwrapRegisterFunctions(readFileSync(path.join(__dirname, file), 'utf-8')), {
        parser: 'typescript',
        singleQuote: true,
        trailingComma: 'all',
        printWidth: 100,
      }),
    ),
  );
  return [index, ...moved].join('\n');
}
