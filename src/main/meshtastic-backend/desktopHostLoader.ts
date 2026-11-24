/**
 * Loads the opt-in desktop background-ingest host bundle (`meshtastic-backend-host.js`, next to
 * `index.js`). Returns `null` unless `MESH_CLIENT_MESHTASTIC_BACKEND=on`, and with a warning when
 * the bundle is missing (e.g. `pnpm run dev` before `pnpm run build:main`); the app then runs
 * without the background ingest.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { isDesktopMeshtasticBackendEnabled } from './desktopBackendFlag';
import type * as DesktopHost from './desktopHostEntry';

export const MESHTASTIC_BACKEND_HOST_FILE = 'meshtastic-backend-host.js';

export function loadDesktopMeshtasticHost(
  env: Record<string, string | undefined> = process.env,
  dir: string = __dirname,
): typeof DesktopHost | null {
  if (!isDesktopMeshtasticBackendEnabled(env)) return null;
  const file = path.join(dir, MESHTASTIC_BACKEND_HOST_FILE);
  if (!fs.existsSync(file)) {
    console.warn(
      `mcL1543 [meshtastic-backend] ${MESHTASTIC_BACKEND_HOST_FILE} not built; disabled`,
    );
    return null;
  }
  return createRequire(__filename)(file) as typeof DesktopHost;
}
