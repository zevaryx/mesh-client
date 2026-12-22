/**
 * The `identity_id` history bucket the renderer reads for Meshtastic / MeshCore chat right now:
 * the active mesh profile's, or Home's. Same rule as the renderer's
 * `getActiveMeshProfileHistoryIdentityId`, from the saved profile setting, so what the background
 * ingest stores while no window or tab is open shows up in the history the user opens.
 */
import { HOBBYIST_SETTING_KEYS } from '../shared/hobbyistGapsContracts';
import {
  MESH_PROFILE_DEFAULT_ID,
  meshProfileMtMcIdentityIds,
} from '../shared/meshProfileIdentityIds';
import type { NodeSqliteDB } from './db-compat';

export function activeHistoryIdentityId(
  db: NodeSqliteDB,
  protocol: 'meshtastic' | 'meshcore',
): string {
  const row = db
    .prepareOnce('SELECT value FROM app_settings WHERE key = ?')
    .get<{ value: string }>(HOBBYIST_SETTING_KEYS.activeMeshProfileId);
  const profileId = row?.value.trim() || MESH_PROFILE_DEFAULT_ID;
  return meshProfileMtMcIdentityIds(profileId)[protocol];
}
