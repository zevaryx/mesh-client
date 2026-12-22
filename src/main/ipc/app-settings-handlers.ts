/**
 * Persistent app settings IPC (`appSettings:*`, SQLite `app_settings` key/value).
 *
 * Shared by the Electron main process and the headless server. Keys are allow-listed so a
 * compromised renderer (or, headless, a token holder) cannot write arbitrary rows.
 */
import { ipcMain } from 'electron';

import {
  MESHCORE_REPEATER_CREDENTIAL_SETTING_PREFIX,
  MESHCORE_ROOM_CREDENTIAL_SETTING_PREFIX,
  MESHCORE_ROOM_LAST_POST_SETTING_PREFIX,
  MESHCORE_ROOM_SYNC_SETTING_PREFIX,
  MESHTASTIC_REMOTE_ADMIN_KEY_SETTING_PREFIX,
} from '../../shared/appSettingsKeyPrefixes';
import { HOBBYIST_SETTING_KEYS } from '../../shared/hobbyistGapsContracts';
import { PREVENT_SLEEP_SETTING_KEY } from '../../shared/powerSavePolicy';
import {
  DURABLE_RENDERER_SETTING_MAX_LENGTH,
  DURABLE_RENDERER_STORAGE_MIGRATIONS,
  isRendererStorageDeletionSetting,
} from '../../shared/rendererOrigin';
import { RENDERER_STORAGE_DELETION_STATE_MAX_LENGTH } from '../../shared/rendererStorageIntent';
import type { NodeSqliteDB } from '../db-compat';
import { setVerboseLoggingEnabled, VERBOSE_LOGGING_SETTING_KEY } from '../log-service';
import { writeRendererStorageDeletionState } from '../rendererStorageIntentMigration';
import { sanitizeLogMessage } from '../sanitize-log-message';
import { validateIpcSender } from '../validate-ipc-sender';

// Allow-list keys to prevent arbitrary writes from a compromised renderer.
const APP_SETTINGS_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  ...DURABLE_RENDERER_STORAGE_MIGRATIONS.map(([, databaseKey]) => databaseKey),
  ...(['meshtastic', 'meshcore', 'meshcom', 'reticulum', 'rrc'] as const).flatMap((p) => [
    `${p}MessageRetentionEnabled`,
    `${p}MessageRetentionCount`,
  ]),
  'locale',
  'mapBasemapId',
  'meshtasticMqttClientId',
  'meshcoreMqttClientId',
  'meshcomMqttClientId',
  'meshtasticConfigureTargetNodeNum',
  'meshtasticLastRfSelfNodeId',
  'meshtasticOwnNodeNumsByPublicKey',
  'meshcoreLastSelfNodeId',
  'storeForwardAutoFetchHistory',
  'storeForwardHistoryProfile',
  'reduceMotion',
  'use24HourTime',
  'displayUnits',
  'notificationSounds',
  'alwaysShowMessageActions',
  'reticulumAutostart',
  'reticulumAutoResendOnAnnounce',
  'autoUpdateDownloadEnabled',
  'closeToTray',
  'preventSleepWhileConnected',
  'reticulumLastSelfLxmfHash',
  'reticulumRmapAnnounceIntervalMin',
  'reticulumRmapReachableOn',
  'reticulumRmapHeightMeters',
  'reticulumRmapDiscoveryLxmfAddress',
  'reticulumRmapDiscoveryStampValue',
  'reticulumRmapDiscoveryEncrypt',
  'reticulumRmapPublishIfac',
  /** Legacy blob; prefer meshtasticRemoteAdminKey:<nodeNum> per-node keys. */
  'meshtasticRemoteAdminKeyByNode',
  'scheduledBroadcastsEnabled',
  'meshcomCallsignWatchlist',
  HOBBYIST_SETTING_KEYS.localApiEnabled,
  HOBBYIST_SETTING_KEYS.localApiAuthEnabled,
  HOBBYIST_SETTING_KEYS.localApiPort,
  // Keep the string literal so index.contract.test allowlist scanning sees it.
  'verboseLogging',
]);
const APP_SETTINGS_MAX_VALUE_LENGTH = 256;
/** JSON array of up to 50 base callsigns (see MESHCOM_CALLSIGN_WATCHLIST_MAX). */
const MESHCOM_CALLSIGN_WATCHLIST_MAX_VALUE_LENGTH = 2048;

export function isAppSettingsKeyAllowed(key: string): boolean {
  return (
    APP_SETTINGS_ALLOWED_KEYS.has(key) ||
    isRendererStorageDeletionSetting(key) ||
    key.startsWith(MESHTASTIC_REMOTE_ADMIN_KEY_SETTING_PREFIX) ||
    key.startsWith(MESHCORE_ROOM_SYNC_SETTING_PREFIX) ||
    key.startsWith(MESHCORE_ROOM_LAST_POST_SETTING_PREFIX) ||
    key.startsWith(MESHCORE_ROOM_CREDENTIAL_SETTING_PREFIX) ||
    key.startsWith(MESHCORE_REPEATER_CREDENTIAL_SETTING_PREFIX)
  );
}

export function isLegacyPlaintextCredentialKey(key: string): boolean {
  return (
    key.startsWith(MESHCORE_ROOM_CREDENTIAL_SETTING_PREFIX) ||
    key.startsWith(MESHCORE_REPEATER_CREDENTIAL_SETTING_PREFIX)
  );
}

export function appSettingsMaxValueLengthForKey(key: string): number {
  if (isRendererStorageDeletionSetting(key)) return RENDERER_STORAGE_DELETION_STATE_MAX_LENGTH;
  if (DURABLE_RENDERER_STORAGE_MIGRATIONS.some(([, databaseKey]) => databaseKey === key)) {
    return DURABLE_RENDERER_SETTING_MAX_LENGTH;
  }
  if (key === 'notificationSounds') return 4096;
  if (key === 'meshtasticOwnNodeNumsByPublicKey') return 4096;
  if (key === 'meshcomCallsignWatchlist') return MESHCOM_CALLSIGN_WATCHLIST_MAX_VALUE_LENGTH;
  if (
    key.startsWith(MESHCORE_ROOM_CREDENTIAL_SETTING_PREFIX) ||
    key.startsWith(MESHCORE_REPEATER_CREDENTIAL_SETTING_PREFIX)
  ) {
    return 512;
  }
  return APP_SETTINGS_MAX_VALUE_LENGTH;
}

export interface AppSettingsIpcDeps {
  getDatabase: () => NodeSqliteDB;
  /** Desktop: the "prevent sleep while connected" setting changed (re-evaluate the blocker). */
  onPreventSleepChange?: () => void;
}

/** Register `appSettings:get|set|remove`. Channel name literals keep check:ipc-contract aligned. */
export function registerAppSettingsIpcHandlers(deps: AppSettingsIpcDeps): void {
  ipcMain.handle('appSettings:get', (event) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    try {
      const rows = deps.getDatabase().prepareOnce('SELECT key, value FROM app_settings').all<{
        key: string;
        value: string;
      }>();
      const out: Record<string, string> = {};
      for (const row of rows) {
        // The AI provider config holds an API key: main reads it, renderers never do.
        if (
          row.key !== 'aiProviderConfig' &&
          typeof row.key === 'string' &&
          typeof row.value === 'string'
        ) {
          out[row.key] = row.value;
        }
      }
      return out;
    } catch (err) {
      console.error(
        'mcL0110 [IPC] appSettings:get failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('appSettings:set', (event, key: unknown, value: unknown) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    if (typeof key !== 'string' || !isAppSettingsKeyAllowed(key)) {
      throw new Error('appSettings:set: key not allowed');
    }
    if (isLegacyPlaintextCredentialKey(key)) {
      throw new Error('appSettings:set: plaintext credentials are not allowed');
    }
    const maxValueLength = appSettingsMaxValueLengthForKey(key);
    if (typeof value !== 'string' || value.length > maxValueLength) {
      throw new Error(`appSettings:set: value must be a string under ${maxValueLength} chars`);
    }
    try {
      const db = deps.getDatabase();
      const result = isRendererStorageDeletionSetting(key)
        ? writeRendererStorageDeletionState(db, key, value)
        : db
            .prepareOnce('INSERT OR REPLACE INTO app_settings(key, value) VALUES (?, ?)')
            .run(key, value);
      console.debug(`[IPC] appSettings:set: ${sanitizeLogMessage(key)} (${result.changes} rows)`);
      if (key === PREVENT_SLEEP_SETTING_KEY) deps.onPreventSleepChange?.();
      if (key === VERBOSE_LOGGING_SETTING_KEY) setVerboseLoggingEnabled(value === '1');
      return { changes: Number(result.changes) };
    } catch (err) {
      console.error(
        'mcL0111 [IPC] appSettings:set failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('appSettings:remove', (event, key: unknown) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    if (
      typeof key !== 'string' ||
      !isAppSettingsKeyAllowed(key) ||
      isRendererStorageDeletionSetting(key)
    ) {
      throw new Error('appSettings:remove: key not allowed');
    }
    const result = deps
      .getDatabase()
      .prepareOnce('DELETE FROM app_settings WHERE key = ?')
      .run(key);
    if (key === PREVENT_SLEEP_SETTING_KEY) deps.onPreventSleepChange?.();
    if (key === VERBOSE_LOGGING_SETTING_KEY) setVerboseLoggingEnabled(false);
    return { changes: Number(result.changes) };
  });
}
