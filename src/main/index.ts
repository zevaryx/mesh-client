import {
  app,
  BrowserWindow,
  clipboard,
  crashReporter,
  dialog,
  type Event as ElectronEvent,
  ipcMain,
  Menu,
  type NativeImage,
  nativeImage,
  net,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  screen,
  type SerialPort,
  type Session,
  shell,
  systemPreferences,
  Tray,
  type WebContents,
} from 'electron';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import zlib from 'zlib';

import { APP_ABOUT_TAGLINE } from '../shared/appTagline';
import {
  CLOSE_TO_TRAY_SETTING_KEY,
  closeToTrayEnabledFromStored,
  resolveWindowCloseAction,
} from '../shared/closeToTray';
import { docsSitePageUrl } from '../shared/docsSite';
import { findLxmUrlInArgv, isForwardableMeshClientOpenUrl } from '../shared/meshClientDeepLink';
import {
  DEFAULT_POWER_SAVE_MODE,
  normalizePowerSaveLinkType,
  type PowerSaveLinkType,
  type PowerSaveMode,
  powerSaveModeFromStored,
  PREVENT_SLEEP_SETTING_KEY,
  shouldHoldPowerSaveBlocker,
} from '../shared/powerSavePolicy';
import {
  isRendererStorageDeletionSetting,
  RENDERER_INDEX_URL,
  RENDERER_SCHEME,
  RENDERER_STORAGE_DELETION_SETTING_PREFIX,
} from '../shared/rendererOrigin';
import { parseRendererStorageDeletionState } from '../shared/rendererStorageIntent';
import type { AppDataCleanupDeps, CleanupProgress } from './app-data-cleanup';
import { bleCoexistenceCoordinator } from './ble-coexistence-coordinator';
import { ensureCameraAccess, isAllowedCameraPrivacySettingsUrl } from './cameraAccess';
import { showCrashReportDialog } from './crash-report-dialog';
import {
  closeDatabase,
  getDatabase,
  getDatabaseIfOpen,
  initDatabase,
  isDatabaseSchemaTooNewError,
  isDatabaseSchemaUpgradeDeclinedError,
} from './database';
import { finishDbIpcHandler, finishDbIpcReadHandler, getDbForIpc } from './db-ipc-lifecycle';
import { resetDurableRendererData, seedDurableRendererSettings } from './durableRendererSettings';
import { formatDatabaseSchemaTooNewMessage, showFatalStartupError } from './fatal-startup-dialog';
import { gattSidecarProxy } from './gatt-sidecar-proxy';
import {
  isHarmlessSocketOptionError,
  isHarmlessStdioBrokenPipeError,
} from './harmlessSocketOptionError';
import { validateHttpHost } from './httpHostValidation';
import { seedIncidentsOn } from './incident-database';
import { notifyAiStatusForCleanup, registerAiHandlers, stopAiForCleanup } from './ipc/ai-handlers';
import { registerAppSettingsIpcHandlers } from './ipc/app-settings-handlers';
import { registerChatContentIpcHandlers } from './ipc/chat-content-handlers';
import { registerChatOutboxIpcHandlers } from './ipc/chat-outbox-handlers';
import {
  registerIdentityHydrationIpc,
  registerMeshcoreDbIpcHandlers,
} from './ipc/db-meshcore-handlers';
import {
  insertMeshtasticMessageRow,
  insertPositionHistoryRow,
  registerMeshtasticDbIpcHandlers,
  upsertMeshtasticNodeRow,
} from './ipc/db-meshtastic-handlers';
import { registerDeviceBackupHandlers } from './ipc/device-backup-handlers';
import {
  clearRegisteredElevationCache,
  registerElevationIpcHandlers,
} from './ipc/elevation-handlers';
import type {
  EnvironmentTelemetryIpcDeps,
  EnvironmentTelemetryIpcHandles,
} from './ipc/environment-telemetry-handlers';
import { registerFileDialogIpcHandlers } from './ipc/file-dialog-handlers';
import { registerFlasherHandlers } from './ipc/flasher-handlers';
import { registerGattIpcHandlers } from './ipc/gatt-handlers';
import { registerGeoIpcHandlers } from './ipc/geo-ipc-loader';
import { registerGpsIpcHandlers } from './ipc/gps-handlers';
import {
  connectMeshtasticHttpFromMain,
  registerHttpBridgeIpcHandlers,
  stopHttpBridgePolling,
} from './ipc/http-bridge';
import { registerIncidentIpcHandlers } from './ipc/incident-handlers';
import { registerLiveMapWindows } from './ipc/live-map-handlers';
import type { connectTcpFromMain as ConnectTcpFromMain, TcpBridgeTap } from './ipc/loadTcpBridge';
import { registerLogIpcHandlers } from './ipc/log-handlers';
import { registerMapOverlayIpcHandlers } from './ipc/map-overlay-handlers';
import type { MeshcomDbIpcDeps } from './ipc/meshcom-db-handlers';
import { registerMqttIpcHandlers } from './ipc/mqtt-handlers';
import { registerMtMcIdentityDbIpcHandlers } from './ipc/mt-mc-identity-db-handlers';
import { registerNotificationSoundHandlers } from './ipc/notification-sound-handlers';
import { registerOfflineMapsIpcHandlers } from './ipc/offline-maps-handlers';
import {
  IDLE_RETICULUM_STATUS,
  registerReticulumIpcHandlers,
  wireReticulumSidecarBridge,
} from './ipc/reticulum-handlers';
import { registerReticulumIdentityIpcHandlers } from './ipc/reticulum-identity-handlers';
import { registerRrcDbIpcHandlers } from './ipc/rrc-db-handlers';
import { registerScheduledBroadcastIpcHandlers } from './ipc/scheduled-broadcast-handlers';
import { registerSecureSecretsIpcHandlers } from './ipc/secure-secrets-handlers';
import { registerServiceAnnouncementIpcHandlers } from './ipc/service-announcement-handlers';
import { registerTakIpcHandlers } from './ipc/tak-handlers';
import { registerTranslationHandlers } from './ipc/translation-handlers';
import { registerWeatherIpcHandlers } from './ipc/weather-handlers';
import { loadMeshcoreMqttAdapterClass, loadMeshcoreMqttPoolClass } from './loadMeshcoreMqttPool';
import { loadMeshtasticFeedPoolClass } from './loadMeshtasticFeedPool';
import { loadPaintTrayUnreadDot } from './loadTrayUnreadDot';
import { configureUpdaterRuntime, getCheckNowFromMenu, initUpdater } from './loadUpdater';
import {
  flushLogBeforeQuit,
  formatRuntimeLogTag,
  forwardRendererConsoleMessage,
  initLogFile,
  patchMainConsole,
  sanitizeLogMessage,
  setMainWindow,
  setVerboseLoggingEnabled,
  VERBOSE_LOGGING_SETTING_KEY,
} from './log-service';
import { resetLogLineInterest } from './logLineInterest';
import { clearMecpReceivedLog } from './mecp-received-log';
import { loadDesktopMeshtasticHost } from './meshtastic-backend/desktopHostLoader';
import { ensureMicrophoneAccess, isAllowedMicrophonePrivacySettingsUrl } from './microphoneAccess';
import { MQTTManager } from './mqtt-manager';
import { resetMqttBrokerRawInterest } from './mqttBrokerRawInterest';
import { CustomMapSourceStore } from './offline-maps/custom-sources';
import { CustomMapSourcesService } from './offline-maps/custom-sources-service';
import { createMeshTilesProtocolHandler } from './offline-maps/protocol';
import { createTileCache, type TileCache } from './offline-maps/tile-cache';
import { PermissionDecisionLogger } from './permissionDecisionLog';
import { createRendererMemoryAutoSampler } from './renderer-memory-auto-sampler';
import { createRendererHeartbeatWatchdog } from './rendererHeartbeatWatchdog';
import {
  isAllowedRendererDeviceOrigin,
  isAllowedRendererNavigation,
  isAllowedRendererPermission,
} from './rendererNavigationPolicy';
import { createRendererOriginProtocolHandler } from './rendererOriginProtocol';
import { rendererProcessMemoryBytes } from './rendererProcessMemory';
import { commitImportedRendererStorageIntents } from './rendererStorageIntentMigration';
import { resolveRendererLoadUrl } from './resolveRendererLoadUrl';
import { assertReticulumAttachmentPathJailed } from './reticulum-attachment-path';
import { reticulumConfigDirHasEnabledLocalRadio } from './reticulum-ble-rnode-config';
import { reticulumUserConfigDir } from './reticulum-config-validate';
import { ReticulumSidecarManager } from './reticulum-sidecar-manager';
import { errorMessageText } from './sanitize-log-message';
import { createTakServerHost, IDLE_TAK_STATUS, validateTakSettings } from './tak/tak-server-host';
import type { TakServerManager } from './tak-server-manager';
import { updateUnreadAppBadge } from './unreadAppBadge';
import { assertIpcSender, suspendIpcSender, validateIpcSender } from './validate-ipc-sender';
import { createWeatherProtocolHandler } from './weather/weather-protocol';
import {
  beginRendererStorageReset,
  checkRendererOriginStorageHealth,
  resumePendingRendererStorageReset,
  runWebStorageOriginMigration,
} from './webStorageOriginMigration';
import { attachWindowContextMenu } from './windowContextMenu';
import { buildWindowsAboutDocumentHtml } from './windows-about-html';
import {
  attachWindowStatePersistence,
  DEFAULT_WINDOW_STATE,
  isWindowStateOnScreen,
  readWindowState,
  writeWindowState,
} from './windowState';

// Route main-process console through log file + Log panel (must run before other code logs)
patchMainConsole();

// Capture native minidumps locally (no upload). Failure point: crashReporter unavailable in some test harnesses.
try {
  crashReporter.start({ uploadToServer: false });
  console.debug('[main] crashReporter started (uploadToServer: false)');
} catch (e: unknown) {
  console.warn(
    'mcL0039 [main] crashReporter.start failed:',
    sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
  );
}

// Custom scheme for offline map tiles (must register before app.whenReady).
protocol.registerSchemesAsPrivileged([
  {
    scheme: RENDERER_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      allowServiceWorkers: false,
    },
  },
  {
    scheme: 'mesh-ai',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
  {
    scheme: 'mesh-tiles',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
  {
    scheme: 'mesh-weather',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

// Linux: SIGSEGV in Electron GPU process on some Wayland / driver stacks (electron#41980).
// Must run before app.whenReady(). CLI flags --disable-gpu also work; env avoids wrapper scripts.
if (process.platform === 'linux' && process.env.MESH_CLIENT_DISABLE_GPU === '1') {
  app.disableHardwareAcceleration();
}

// ─── Single instance lock ───────────────────────────────────────────
// Must run before app.whenReady() to take effect. Second instance will
// focus the existing window and exit.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

if (process.platform === 'win32') {
  app.setAppUserModelId('com.meshclient.app');
}

/** Trusted Help menu / About credits URLs (static, not user-controlled). */
const HELP_URL_WEBSITE = 'https://coloradomesh.org/';
const HELP_URL_GITHUB = 'https://github.com/Colorado-Mesh/mesh-client';
const HELP_URL_DISCORD = 'https://discord.com/invite/McChKR5NpS';

// ─── Window state persistence ───────────────────────────────────────
const WINDOW_STATE_PATH = path.join(app.getPath('userData'), 'window-state.json');

const mqttManager = new MQTTManager();
/** Publish-only Meshtastic uplink feeds (e.g. Liam's map); the primary stays `mqttManager`. */
const meshtasticFeedPool = new (loadMeshtasticFeedPoolClass())();
/** Chat connection + publish-only analyzer feeds (N brokers). */
const meshcoreMqttPool = new (loadMeshcoreMqttPoolClass())();
/** MeshCom uses the same generic MQTT.js adapter; envelopes are MeshCore-specific and ignored. */
const meshcomMqttAdapter = new (loadMeshcoreMqttAdapterClass())('meshcom');
const takServerHost = createTakServerHost({ getMainWindow: () => mainWindow });

let reticulumSidecarManager: ReticulumSidecarManager | null = null;

function ensureReticulumSidecarManager(): ReticulumSidecarManager {
  if (!reticulumSidecarManager) {
    reticulumSidecarManager = new ReticulumSidecarManager();
    reticulumSidecarManager.on('status', () => {
      syncPowerSaveBlocker();
    });
    wireReticulumSidecarBridge(reticulumSidecarManager, () => mainWindow);
  }
  return reticulumSidecarManager;
}
const ensureTakServerManager = (): Promise<TakServerManager> => takServerHost.ensure();

function isAnyMqttConnected(): boolean {
  return (
    mqttManager.getStatus() === 'connected' ||
    meshtasticFeedPool.isAnyConnected() ||
    meshcoreMqttPool.isAnyConnected() ||
    meshcomMqttAdapter.getStatus() === 'connected'
  );
}

function isReticulumSidecarRunning(): boolean {
  return reticulumSidecarManager?.getStatus().running === true;
}

/** Meshtastic, MeshCore, the Reticulum sidecar, and MQTT are independent. */
function hasLiveConnection(): boolean {
  return (
    meshtasticDeviceConnected ||
    meshcoreDeviceConnected ||
    isReticulumSidecarRunning() ||
    isAnyMqttConnected()
  );
}

/** Last computed decision; used only to avoid a debug line per status event. */
let lastPowerSaveHold: boolean | null = null;

function syncPowerSaveBlocker(): void {
  const mode = readPowerSaveMode();
  const sidecarRunning = isReticulumSidecarRunning();
  const hold = shouldHoldPowerSaveBlocker(mode, {
    meshtastic: { connected: meshtasticDeviceConnected, link: meshtasticConnectionType },
    meshcore: { connected: meshcoreDeviceConnected, link: meshcoreConnectionType },
    mqtt: isAnyMqttConnected(),
    reticulumSidecar: sidecarRunning,
    reticulumLocalRadio:
      sidecarRunning && reticulumConfigDirHasEnabledLocalRadio(reticulumUserConfigDir()),
  });
  if (hold !== lastPowerSaveHold) {
    lastPowerSaveHold = hold;
    console.debug('[main] power-save policy:', mode, hold ? 'hold' : 'release');
  }
  if (hold) startPowerSaveBlocker();
  else stopPowerSaveBlocker();
}

let mainWindow: BrowserWindow | null = null;
/** Set when MeshCom UDP bridge sibling chunk loads (out of measured main budget). */
let destroyRegisteredTcpBridgeSocketsRef: ((reason: string) => void) | null = null;
let destroyRegisteredUdpBridgeSocketsRef: ((reason: string) => void) | null = null;
let wadameshSessionsRef: EnvironmentTelemetryIpcHandles | null = null;
let reloadMainRenderer: ((beforeLoad?: () => void) => Promise<void>) | null = null;
let rendererLoadPromise: Promise<void> | null = null;
let rendererMemoryAutoSampler: ReturnType<typeof createRendererMemoryAutoSampler> | null = null;
const rendererHeartbeatWatchdog = createRendererHeartbeatWatchdog();
let offlineTileCache: TileCache | null = null;
let customMapSources: CustomMapSourcesService | null = null;
/** Win32 About: native About panel can hard-crash; use a small HTML BrowserWindow instead (#406). */
let windowsAboutWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
/** Retain tray context menu so macOS menu bridge does not see a freed model (avoids console warning / crashes). */
let trayContextMenu: Menu | null = null;
/** Retain application menu on macOS so the menu bridge has a stable model. */
let appMenu: Menu | null = null;
let meshtasticDeviceConnected = false;
let meshcoreDeviceConnected = false;
let meshtasticConnectionType: PowerSaveLinkType | null = null;
let meshcoreConnectionType: PowerSaveLinkType | null = null;
let isQuitting = false;
let shutdownDone = false;
/** Shared quit/relaunch single-flight (app:quit, app:relaunch). */
let quitMainInFlight = false;
/** Last tray unread count for Dock/taskbar badge. */
let lastTrayUnreadCount = 0;
/** Last connection-attention latch for tray / dock chrome (ZapOff aggregate). */
let lastTrayConnectionAttention = false;

/**
 * Graceful main-process exit used by app:quit / app:relaunch.
 * Mirrors historical app:quit cleanup; optional relaunch schedules a new instance before exit.
 */
/** Relaunch after quit, tolerating platforms where relaunch throws. */
function relaunchMainApp(): void {
  try {
    app.relaunch();
  } catch (e: unknown) {
    console.debug(
      '[main/index] catch:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
  }
}

async function quitMainProcess(opts: { relaunch?: boolean } = {}): Promise<void> {
  if (quitMainInFlight) return;
  quitMainInFlight = true;
  isQuitting = true;
  meshtasticDeviceConnected = false;
  meshcoreDeviceConnected = false;
  meshtasticConnectionType = null;
  meshcoreConnectionType = null;
  gattSidecarProxy.setQuitting();
  // Drop exclusive hold locally without HTTP so quit never ensurePort()-respawns sidecar.
  gattSidecarProxy.setRnodeBondRecoveryExclusive(false);
  try {
    try {
      await gattSidecarProxy.disconnectAll();
    } catch (err) {
      console.error(
        'mcL0040 [main] quitMainProcess GATT disconnectAll failed:',
        sanitizeLogMessage(errorMessageText(err)),
      );
    }

    await shutdownAppResources();

    stopHttpBridgePolling();
    destroyRegisteredTcpBridgeSocketsRef?.('quitMainProcess TCP socket destroy (ignored)');
    meshtasticDesktopBackend?.dispose();
    destroyRegisteredUdpBridgeSocketsRef?.('quitMainProcess UDP socket destroy (ignored)');
    wadameshSessionsRef?.closeWadameshSessionsForQuit();
    stopPowerSaveBlocker();

    tray?.destroy();
    tray = null;
    if (opts.relaunch) relaunchMainApp();
    // Close windows gracefully so renderer beforeunload can drain pending writes while SQLite is still open.
    // will-quit closes the database. app.exit() would skip that drain.
    const win = mainWindow;
    if (win && !win.isDestroyed()) {
      win.close();
      // Bounded fallback if a wedged renderer blocks window close indefinitely.
      setTimeout(() => {
        if (!win.isDestroyed()) win.destroy();
        app.quit();
      }, 5000).unref();
    }
    app.quit();
  } catch (err) {
    console.error(
      'mcL0041 [main] quitMainProcess failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
    shutdownDone = true;
    if (opts.relaunch) relaunchMainApp();
    app.quit();
  }
}

let shutdownResourcesPromise: Promise<void> | null = null;
let beforeQuitInFlight = false;

/** Stop network services and flush logs. SQLite stays open until will-quit. */
async function shutdownAppResources(): Promise<void> {
  if (shutdownDone) return;
  if (shutdownResourcesPromise) {
    await shutdownResourcesPromise;
    return;
  }
  isQuitting = true;
  shutdownResourcesPromise = (async () => {
    stopHttpBridgePolling();
    try {
      takServerHost.get()?.stop();
      takServerHost.get()?.stopRemote();
    } catch (err) {
      console.debug(
        '[main] TAK server stop during shutdown (ignored):',
        err instanceof Error ? err.message : err,
      ); // log-injection-ok internal cleanup
    }
    try {
      await reticulumSidecarManager?.stop({ forQuit: true });
    } catch (err) {
      console.debug(
        '[main] Reticulum sidecar stop during shutdown (ignored):',
        err instanceof Error ? err.message : err,
      ); // log-injection-ok internal cleanup
    }
    try {
      mqttIpc.flushNodeUpdates();
    } catch (err) {
      console.debug(
        '[main] MQTT node-update coalesce flush during shutdown (ignored):',
        err instanceof Error ? err.message : err,
      ); // log-injection-ok internal cleanup
    }
    try {
      mqttManager.disconnect();
      meshtasticFeedPool.disconnect();
      meshcoreMqttPool.disconnect();
      meshcomMqttAdapter.disconnect();
    } catch (err) {
      console.debug(
        '[main] MQTT disconnect during shutdown (ignored):',
        err instanceof Error ? err.message : err,
      ); // log-injection-ok internal library error during cleanup
    }
    await flushLogBeforeQuit();
    shutdownDone = true;
  })().finally(() => {
    if (!shutdownDone) shutdownResourcesPromise = null;
  });
  await shutdownResourcesPromise;
}

/** powerSaveBlocker ID while a device is connected; null when not active. */
let powerSaveBlockerId: number | null = null;

// ─── Windows taskbar overlay badge icon ────────────────────────────
/** Build a minimal 16×16 RGBA PNG buffer for use as the Windows taskbar overlay icon. */
function buildBadgePng(): Buffer {
  const W = 16,
    H = 16;
  // CRC32 (used by PNG chunk format)
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c;
  }
  function crc32(buf: Buffer): number {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type: string, data: Buffer): Buffer {
    const typeBytes = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.allocUnsafe(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.allocUnsafe(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
    return Buffer.concat([lenBuf, typeBytes, data, crcBuf]);
  }
  // IHDR: 16×16, 8-bit RGBA
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  // Raw scanlines: filter byte (0) + RGBA per pixel — red with circular alpha mask
  const rows: Buffer[] = [];
  const cx = (W - 1) / 2,
    cy = (H - 1) / 2,
    r2 = (W / 2) * (W / 2);
  for (let y = 0; y < H; y++) {
    const row = Buffer.allocUnsafe(1 + W * 4);
    row[0] = 0; // filter: None
    for (let x = 0; x < W; x++) {
      const off = 1 + x * 4;
      const inside = (x - cx) * (x - cx) + (y - cy) * (y - cy) <= r2;
      row[off] = 220; // R
      row[off + 1] = 53; // G
      row[off + 2] = 69; // B
      row[off + 3] = inside ? 255 : 0; // A
    }
    rows.push(row);
  }
  const idat = zlib.deflateSync(Buffer.concat(rows));
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Pending Serial callback
let pendingSerialCallback: ((portId: string) => void) | null = null;
let pendingSerialSelectionTimer: ReturnType<typeof setTimeout> | null = null;
const SERIAL_PORT_SELECTION_TIMEOUT_MS = 120_000;

function clearPendingSerialSelectionTimer(): void {
  if (pendingSerialSelectionTimer) {
    clearTimeout(pendingSerialSelectionTimer);
    pendingSerialSelectionTimer = null;
  }
}
// Last serial port discovery set: only allow selection IPC to resolve with ids from this set
// (empty string always allowed = cancel). Prevents arbitrary id injection from a compromised renderer.
let lastSerialPortIds = new Set<string>();
/** Short-lived metadata from the pending select-serial-port list (for support-bundle logs). */
interface PendingSerialPortMeta {
  displayName: string;
  portName: string;
  vendorId: string | number | undefined;
  productId: string | number | undefined;
}
let lastSerialPortsById = new Map<string, PendingSerialPortMeta>();

function clearLastSerialPortDiscovery(): void {
  lastSerialPortIds.clear();
  lastSerialPortsById.clear();
}

let hasInstalledOsmReferrerHook = false;
const OSM_HTTP_REFERRER = 'https://meshtastic-client.app/';

// ─── Global error handlers (prevent silent crashes in packaged app) ──
process.on('uncaughtException', (error) => {
  if (isHarmlessSocketOptionError(error)) {
    console.warn(
      'mcL0042 [main] Ignoring best-effort socket QoS failure:',
      sanitizeLogMessage(error.message),
    );
    return;
  }
  if (isHarmlessStdioBrokenPipeError(error)) {
    // Terminal echo lost its pipe (GUI/AppImage); disk log still works (#1492).
    console.warn(
      'mcL0043 [main] Ignoring broken stdout/stderr pipe:',
      sanitizeLogMessage(error.message),
    );
    return;
  }
  console.error(
    'mcL0044 [main] Uncaught exception:',
    sanitizeLogMessage(error?.stack ?? error?.message ?? String(error)),
  );
  void flushLogBeforeQuit();
  // Offer a consent-gated crash report. The dialog throttles itself (60s) and
  // fails silently if a native dialog is unavailable (early startup / after quit).
  showCrashReportDialog({ source: 'uncaughtException', error });
});

process.on('unhandledRejection', (reason) => {
  if (isHarmlessSocketOptionError(reason)) {
    console.warn(
      'mcL0045 [main] Ignoring best-effort socket QoS failure:',
      sanitizeLogMessage(reason instanceof Error ? reason.message : String(reason)),
    );
    return;
  }
  if (isHarmlessStdioBrokenPipeError(reason)) {
    console.warn(
      'mcL0046 [main] Ignoring broken stdout/stderr pipe:',
      sanitizeLogMessage(errorMessageText(reason)),
    );
    return;
  }
  console.error(
    'mcL0047 [main] Unhandled rejection:',
    sanitizeLogMessage(reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)),
  );
  void flushLogBeforeQuit();
  // Normalize to an Error so the report includes a stack trace where possible.
  const error = reason instanceof Error ? reason : new Error(String(reason));
  showCrashReportDialog({ source: 'unhandledRejection', error });
});

// ─── IPC validation helpers (main process boundary) ───────────────────
// db:* validators live in ipc/db-ipc-validation.ts.
// Enable Web Serial at the process level (LoRa BLE uses sidecar btleplug, not Web Bluetooth).
app.commandLine.appendSwitch('enable-blink-features', 'Serial');
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-experimental-web-platform-features');
}
// OS-specific (#1487): Chromium audio utility can open no WASAPI session on some Win11 USB outs.
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('disable-features', 'AudioServiceOutOfProcess,AudioServiceSandbox');
}

// ─── Icon Path Helper ──────────────────────────────────────────────
/**
 * Resolves the correct icon file based on the platform and package status.
 */
function getAppIconPath() {
  if (process.platform === 'win32') {
    return app.isPackaged
      ? path.join(process.resourcesPath, 'colorado-mesh.ico')
      : path.join(__dirname, '../../resources/icons/win/colorado-mesh.ico');
  }
  if (process.platform === 'darwin') {
    return app.isPackaged
      ? path.join(process.resourcesPath, 'icon.icns')
      : path.join(__dirname, '../../resources/icons/mac/icon.icns');
  }
  // Linux
  return app.isPackaged
    ? path.join(process.resourcesPath, '256x256.png')
    : path.join(__dirname, '../../resources/icons/linux/256x256.png');
}

function buildTrayIcon(hasUnread: boolean): Electron.NativeImage {
  let base = nativeImage.createEmpty();
  try {
    if (process.platform === 'darwin') {
      const trayIconPath = app.isPackaged
        ? path.join(process.resourcesPath, 'macos-menubar-icon-Template.png')
        : path.join(
            __dirname,
            '../../resources/icons/mac/macos-menubar-icon-Template/macos-menubar-icon-Template.png',
          );
      base = nativeImage.createFromPath(trayIconPath);
      base.setTemplateImage(true);
    } else {
      const trayIconPath = app.isPackaged
        ? path.join(process.resourcesPath, '256x256.png')
        : path.join(__dirname, '../../resources/icons/linux/256x256.png');
      base = nativeImage.createFromPath(trayIconPath).resize({ width: 22, height: 22 });
    }
  } catch (e) {
    console.error(
      'mcL0048 [main] tray icon load failed:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
  }

  if (!hasUnread) return base;

  try {
    // Overlay the red unread dot (BGRA + halo; see paintTrayUnreadDot / #1455).
    // Use getSize() after resize so the dot scales correctly with retina/2x template images.
    // toBitmap() on macOS template images may return a buffer that is not exactly
    // width*height*4 bytes, so we allocate the expected size and copy what we have.
    const { width: actualW, height: actualH } = base.getSize();
    const expectedSize = actualW * actualH * 4;
    const rawBitmap = base.toBitmap();
    const bitmap = Buffer.alloc(expectedSize, 0);
    rawBitmap.copy(bitmap, 0, 0, Math.min(rawBitmap.length, expectedSize));

    // Production ships `tray-unread-dot.js` beside index.js (out of measured budget).
    loadPaintTrayUnreadDot()(bitmap, actualW, actualH);
    // OS-specific: createFromBitmap() builds a fresh NSImage and drops the template flag
    // set on the base load above. Leave unread non-template so the red badge stays colored.
    return nativeImage.createFromBitmap(bitmap, { width: actualW, height: actualH });
  } catch (e) {
    console.error(
      'mcL0049 [main] tray unread icon overlay failed:',
      sanitizeLogMessage(errorMessageText(e)),
    );
    return base;
  }
}

function setupTray() {
  if (tray && !tray.isDestroyed()) return;
  try {
    tray = new Tray(buildTrayIcon(false));
    tray.setToolTip('Mesh-Client');
    tray.on('click', () => {
      showOrCreateMainWindow();
    });
    trayContextMenu = Menu.buildFromTemplate([
      {
        label: 'Show Mesh-Client',
        click: () => {
          showOrCreateMainWindow();
        },
      },
      { type: 'separator' },
      {
        label: `About ${app.name}`,
        click: () => {
          showAboutDialog();
        },
      },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          void quitMainProcess();
        },
      },
    ]);
    tray.setContextMenu(trayContextMenu);
  } catch (e) {
    console.error(
      'mcL0050 [main] tray setup failed:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
    tray = null;
    trayContextMenu = null;
  }
}

function applyAboutPanelOptions(): void {
  // GitHub #406: On Windows 11, Electron’s native About path (`setAboutPanelOptions` / `showAboutPanel`)
  // can fault the process with no JS exception (upstream Electron + Win32 shell bug). We skip
  // registering the panel on win32 because `showAboutDialog` uses the HTML fallback instead.
  if (process.platform === 'win32') {
    return;
  }
  const version = app.getVersion();
  const credits = [
    `Version ${version}`,
    '',
    APP_ABOUT_TAGLINE,
    '',
    `Reticulum support uses a bundled AGPL-3.0-or-later sidecar (mesh-client-reticulum). See ${docsSitePageUrl('reticulum')} and ${docsSitePageUrl('license')}.`,
    '',
    'Reticulum stack inspiration: Ratspeak (https://github.com/ratspeak/Ratspeak)',
    '',
    'License: GPL-3.0-or-later (application code). AGPL-3.0-or-later applies to the bundled Reticulum sidecar binary.',
    'Author: Colorado Mesh',
    '',
    `Website:  ${HELP_URL_WEBSITE}`,
    `GitHub:   ${HELP_URL_GITHUB}`,
    `Discord:  ${HELP_URL_DISCORD}`,
  ].join('\n');

  const iconCandidate = path.join(process.resourcesPath, '256x256.png');
  const iconPath = fs.existsSync(iconCandidate) ? iconCandidate : undefined;

  try {
    if (process.platform === 'linux') {
      app.setAboutPanelOptions({
        applicationName: app.name,
        applicationVersion: version,
        copyright: 'Copyright © Colorado Mesh',
        credits,
        authors: ['Colorado Mesh'],
        website: HELP_URL_WEBSITE,
        ...(iconPath ? { iconPath } : {}),
      });
    } else {
      app.setAboutPanelOptions({
        applicationName: app.name,
        applicationVersion: version,
        copyright: 'Copyright © Colorado Mesh',
        credits,
        ...(iconPath ? { iconPath } : {}),
      });
    }
  } catch (e: unknown) {
    console.warn(
      'mcL0051 [main] setAboutPanelOptions failed:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
  }
}

function openHelpExternalLink(rawUrl: string): void {
  const target = parseHttpOrHttpsUrl(rawUrl);
  if (!target) {
    console.warn('mcL0052 [main] help link: invalid url', sanitizeLogMessage(rawUrl.slice(0, 200)));
    return;
  }
  console.debug(`[main] help link: openExternal url=${sanitizeLogMessage(target.toString())}`);
  void shell.openExternal(target.toString() /* parseHttpOrHttpsUrl */).catch((e: unknown) => {
    console.error(
      'mcL0053 [main] help link: openExternal failed',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
  });
}

function buildHelpMenuExternalLinkItems(): (
  { type: 'separator' } | { label: string; click: () => void }
)[] {
  return [
    { type: 'separator' as const },
    {
      label: 'Colorado Mesh Website',
      click: () => {
        openHelpExternalLink(HELP_URL_WEBSITE);
      },
    },
    {
      label: 'GitHub Repository',
      click: () => {
        openHelpExternalLink(HELP_URL_GITHUB);
      },
    },
    {
      label: 'Discord',
      click: () => {
        openHelpExternalLink(HELP_URL_DISCORD);
      },
    },
  ];
}

/**
 * GitHub #406: Windows 11 can hard-exit the app inside Electron’s native About APIs (`showAboutPanel`
 * and related Win32 shell UI) before any try/catch — upstream Electron/Win32 bug. This replaces
 * that path with a sandboxed data-URL window; https navigations are routed to `openHelpExternalLink`.
 */
function showWindowsAboutFallbackWindow(): void {
  try {
    if (windowsAboutWindow && !windowsAboutWindow.isDestroyed()) {
      windowsAboutWindow.show();
      windowsAboutWindow.focus();
      return;
    }

    const parent = BrowserWindow.getFocusedWindow() ?? mainWindow ?? undefined;
    const html = buildWindowsAboutDocumentHtml(app.name, app.getVersion());
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

    console.debug(
      '[main] about: opening Windows HTML fallback',
      sanitizeLogMessage(`parent=${Boolean(parent)}`),
    );

    const win = new BrowserWindow({
      width: 440,
      height: 480,
      resizable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      parent: parent ?? undefined,
      modal: Boolean(parent),
      title: `About ${app.name}`,
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    });

    windowsAboutWindow = win;

    win.webContents.on('will-navigate', (event, url) => {
      if (url.startsWith('data:') || url === 'about:blank') return;
      const t = parseHttpOrHttpsUrl(url);
      if (t) {
        event.preventDefault();
        openHelpExternalLink(t.toString());
        return;
      }
      event.preventDefault();
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      // deny unexpected child windows (check:electron-security scans this block)
      const t = parseHttpOrHttpsUrl(url);
      if (t) {
        openHelpExternalLink(t.toString());
      }
      return { action: 'deny' };
    });

    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.show();
    });

    win.on('closed', () => {
      if (windowsAboutWindow === win) windowsAboutWindow = null;
    });

    void win.loadURL(dataUrl).catch((e: unknown) => {
      console.error(
        'mcL0054 [main] about: Windows HTML load failed',
        sanitizeLogMessage(errorMessageText(e)),
      );
      if (!win.isDestroyed()) win.destroy();
      if (windowsAboutWindow === win) windowsAboutWindow = null;
    });
  } catch (e: unknown) {
    console.error(
      'mcL0055 [main] about: Windows HTML fallback failed',
      sanitizeLogMessage(errorMessageText(e)),
    );
    try {
      dialog.showErrorBox(
        `About ${app.name}`,
        `${app.name}\nVersion ${app.getVersion()}\n\nCould not open the About window.`,
      );
    } catch (e: unknown) {
      console.debug(
        '[main/index] catch:',
        sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
      );
    }
  }
}

function showAboutDialog(): void {
  const appName = app.name;
  const version = app.getVersion();

  try {
    console.debug(`[main] about dialog: opening app=${sanitizeLogMessage(appName)}`);
    // GitHub #406: same Electron/Win32 native About bug as above — do not call `showAboutPanel` here.
    if (process.platform === 'win32') {
      showWindowsAboutFallbackWindow();
      return;
    }
    app.showAboutPanel();
  } catch (e) {
    console.error(
      'mcL0056 [main] about dialog failed',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );

    try {
      dialog.showErrorBox(`About ${appName}`, `${appName}\nVersion ${version}`);
    } catch (fallbackError) {
      console.error(
        'mcL0057 [main] about dialog fallback failed',
        sanitizeLogMessage(errorMessageText(fallbackError)),
      );
    }
  }
}

/**
 * Application menu: macOS uses the app-name menu (About, updates, Hide, Quit), editMenu,
 * and Help (project links). Windows/Linux get File (Quit), Edit, and Help (About, updates, links)
 * so About is reachable from the menu bar and standard edit shortcuts work.
 */
function setupAppMenu() {
  applyAboutPanelOptions();

  if (process.platform === 'darwin') {
    appMenu = Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          {
            label: `About ${app.name}`,
            click: () => {
              showAboutDialog();
            },
          },
          { type: 'separator' as const },
          {
            label: 'Check for Updates\u2026',
            click: () => getCheckNowFromMenu()?.(),
          },
          { type: 'separator' as const },
          {
            label: 'Hide',
            accelerator: 'Command+H',
            click: () => {
              app.hide();
            },
          },
          { type: 'separator' as const },
          {
            label: 'Quit',
            accelerator: 'Command+Q',
            click: () => {
              isQuitting = true;
              mqttManager.disconnect();
              meshtasticFeedPool.disconnect();
              meshcoreMqttPool.disconnect();
              meshcomMqttAdapter.disconnect();
              app.quit();
            },
          },
        ],
      },
      { role: 'editMenu' as const },
      {
        label: 'Help',
        submenu: buildHelpMenuExternalLinkItems().filter(
          (item): item is { label: string; click: () => void } => !('type' in item),
        ),
      },
    ]);
  } else {
    appMenu = Menu.buildFromTemplate([
      {
        label: 'File',
        submenu: [
          {
            label: 'Quit',
            accelerator: 'Ctrl+Q',
            click: () => {
              isQuitting = true;
              mqttManager.disconnect();
              meshtasticFeedPool.disconnect();
              meshcoreMqttPool.disconnect();
              meshcomMqttAdapter.disconnect();
              app.quit();
            },
          },
        ],
      },
      { role: 'editMenu' as const },
      {
        label: 'Help',
        submenu: [
          {
            label: `About ${app.name}`,
            click: () => {
              showAboutDialog();
            },
          },
          { type: 'separator' as const },
          {
            label: 'Check for Updates\u2026',
            click: () => getCheckNowFromMenu()?.(),
          },
          ...buildHelpMenuExternalLinkItems(),
        ],
      },
    ]);
  }
  Menu.setApplicationMenu(appMenu);
}

/**
 * Win/Linux: Hunspell only runs after languages are set (see Electron spellchecker tutorial).
 * macOS: native checker; still ensure the session flag is on. Re-run after load in case
 * dictionary lists populate asynchronously.
 */
function pickSpellcheckerLanguages(available: string[], locale: string): string[] {
  // Normalize codes for matching (both sides to hyphens) but pass original codes through.
  const normAvailable = available.map((c) => c.replace(/_/g, '-'));
  const loc = locale.replace(/_/g, '-');
  const picked: string[] = [];

  const exactIdx = normAvailable.indexOf(loc);
  if (exactIdx !== -1) picked.push(available[exactIdx]);
  const region = loc.split(/[-_]/)[0];
  if (region) {
    for (let i = 0; i < available.length; i++) {
      const normCode = normAvailable[i];
      if (
        (normCode === region || normCode.startsWith(`${region}-`)) &&
        !picked.includes(available[i])
      ) {
        picked.push(available[i]);
      }
    }
  }
  if (picked.length === 0) {
    const enIdx = normAvailable.indexOf('en-US');
    if (enIdx !== -1) picked.push(available[enIdx]);
  }
  if (picked.length === 0) picked.push(available[0]);
  return picked.slice(0, 3);
}

function configureRendererSpellcheck(sess: Session): void {
  try {
    sess.setSpellCheckerEnabled(true);

    const available = sess.availableSpellCheckerLanguages;
    if (!Array.isArray(available) || available.length === 0) {
      console.warn('mcL0058 [main] spellcheck: no dictionaries listed yet (retry after load)');
      return;
    }
    sess.setSpellCheckerLanguages(pickSpellcheckerLanguages(available, app.getLocale()));
  } catch (e) {
    console.warn(
      'mcL0059 [main] configureRendererSpellcheck',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
  }
}

function retryRendererSpellcheck(sess: Session): void {
  configureRendererSpellcheck(sess);
  for (const delayMs of [250, 1000, 5000]) {
    setTimeout(() => {
      configureRendererSpellcheck(sess);
    }, delayMs);
  }
}

interface SpellcheckReplacePayload {
  suggestion: string;
  misspelledWord: string;
  selectionStartOffset?: number;
}

/** Chromium replaceMisspelling does not update React-controlled fields; renderer syncs via IPC. */
function applySpellcheckSuggestion(
  win: BrowserWindow,
  suggestion: string,
  misspelledWord: string,
  selectionStartOffset?: number,
): void {
  const wc = win.webContents;
  wc.replaceMisspelling(suggestion);
  if (!misspelledWord) return;
  const payload: SpellcheckReplacePayload = {
    suggestion,
    misspelledWord,
    ...(selectionStartOffset != null ? { selectionStartOffset } : {}),
  };
  wc.send('spellcheck:replace', payload);
}

function parseHttpOrHttpsUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed;
  } catch (e: unknown) {
    console.debug(
      '[main/index] catch:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
  }
  return null;
}

function openExternalHttpOrHttpsIfExternal(currentUrl: string, targetUrl: string): boolean {
  const target = parseHttpOrHttpsUrl(targetUrl);
  if (!target) return false;

  // Keep same-origin navigations inside Electron; only external websites are routed to the system browser.
  const current = parseHttpOrHttpsUrl(currentUrl);
  if (current?.origin === target.origin) return false;

  shell.openExternal(target.toString()).catch((e: unknown) => {
    console.error(
      'mcL0060 [main] external link open failed',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
  });
  return true;
}

/**
 * Whether the App → Window "close to tray" setting is on. Main reads only SQLite
 * (the renderer persists via appSettings:set), so no extra IPC channel is needed.
 * A read error is not a stored "off" value; fall back to the first-run default (on).
 */
function readCloseToTrayEnabled(): boolean {
  try {
    const row = getDatabase()
      .prepareOnce('SELECT value FROM app_settings WHERE key = ?')
      .get<{ value: string }>(CLOSE_TO_TRAY_SETTING_KEY);
    return closeToTrayEnabledFromStored(row?.value);
  } catch (e) {
    console.debug(
      '[main] close-to-tray flag read failed:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
    return true;
  }
}

/**
 * App → Window keep-awake mode. Main reads only SQLite (the renderer persists via
 * appSettings:set), so no extra IPC channel is needed. A read error is not a stored
 * "off"; fall back to the default (radio hardware only).
 */
function readPowerSaveMode(): PowerSaveMode {
  try {
    const row = getDatabase()
      .prepareOnce('SELECT value FROM app_settings WHERE key = ?')
      .get<{ value: string }>(PREVENT_SLEEP_SETTING_KEY);
    return powerSaveModeFromStored(row?.value);
  } catch (e) {
    console.debug(
      '[main] power-save mode read failed:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
    return DEFAULT_POWER_SAVE_MODE;
  }
}

function createWindow() {
  rendererHeartbeatWatchdog.expectVisibleHeartbeat();
  const savedState = readWindowState(WINDOW_STATE_PATH);
  const bounds = isWindowStateOnScreen(savedState, screen.getAllDisplays())
    ? savedState
    : DEFAULT_WINDOW_STATE;
  const center = bounds === DEFAULT_WINDOW_STATE;

  const win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: center ? undefined : bounds.x,
    y: center ? undefined : bounds.y,
    minWidth: 900,
    minHeight: 600,
    title: 'Mesh Client',
    // Use the helper to select .ico, .icns, or .png automatically
    icon: getAppIconPath(),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      webviewTag: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Inline misspelling marks and context-menu suggestions (all platforms). macOS app menu
      // stays minimal (no role-based Edit menu) to reduce WeakPtr menu-bridge noise.
      spellcheck: true,
      // Security note: experimentalFeatures enables Web Serial for direct serial communication.
      // Its origin-scoped grants use setPermissionCheckHandler and the guarded serial picker.
      // LoRa BLE uses the native sidecar, not Chromium Web Bluetooth permissions.
      experimentalFeatures: true,
    },
  });
  mainWindow = win;
  rendererMemoryAutoSampler?.stop();
  rendererMemoryAutoSampler = createRendererMemoryAutoSampler({
    getWindow: () => mainWindow,
    getDb: () => getDatabaseIfOpen(),
    getAppMetrics: () => app.getAppMetrics(),
    getAppVersion: () => app.getVersion(),
  });
  let trustedRendererUrl = '';

  // Save listeners first, then restore, so a maximized/full-screen relaunch is persisted.
  attachWindowStatePersistence(win, {
    initialState: bounds,
    writeState: (state) => {
      writeWindowState(WINDOW_STATE_PATH, state);
    },
  });

  // External link handling: route http/https websites to the system browser.
  // Failure point: malicious URL schemes attempting protocol-handler abuse.
  // Guardrail: only pass validated http:/https: URLs to `shell.openExternal()`.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (typeof url === 'string') openExternalHttpOrHttpsIfExternal(trustedRendererUrl, url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedRendererNavigation(trustedRendererUrl, url)) {
      event.preventDefault();
      openExternalHttpOrHttpsIfExternal(trustedRendererUrl, url);
    }
  });
  win.webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !isAllowedRendererNavigation(trustedRendererUrl, event.url)) {
      event.preventDefault();
    }
  });
  win.webContents.on('will-redirect', (event, url) => {
    if (!isAllowedRendererNavigation(trustedRendererUrl, url)) event.preventDefault();
  });

  configureRendererSpellcheck(win.webContents.session);
  // Reset after a committed main-frame navigation. did-start-navigation also fires for
  // navigations that are later cancelled; did-navigate only runs once the load commits.
  // Same-document hash changes use did-navigate-in-page and do not clear interest.
  win.webContents.on('did-navigate', () => {
    resetLogLineInterest();
    resetMqttBrokerRawInterest();
  });
  win.webContents.on('did-finish-load', () => {
    retryRendererSpellcheck(win.webContents.session);
    flushPendingOpenUrl();
  });

  // Electron does not show any context menu by default. Spell suggestions only exist on this
  // event (see spellchecker tutorial). Text fields get cut/copy/paste even with no misspelling;
  // selected read-only text (trace results, node details, logs) gets Copy.
  attachWindowContextMenu(win, (params) => ({
    replaceMisspelling: (suggestion) => {
      applySpellcheckSuggestion(
        win,
        suggestion,
        params.misspelledWord ?? '',
        params.selectionStartOffset,
      );
    },
    addToDictionary: (word) => {
      win.webContents.session.addWordToSpellCheckerDictionary(word);
    },
  }));

  // ─── Web Serial: Port Selection ────────────────────────────────────
  // Electron requires this handler for navigator.serial.requestPort()
  // to work. Without it, the Web Serial API throws.
  const winContents = win.webContents;
  const serialSession = winContents.session;
  const handleSelectSerialPort = (
    event: ElectronEvent,
    portList: SerialPort[],
    requestingContents: WebContents,
    callback: (portId: string) => void,
  ): void => {
    event.preventDefault();
    // Session-scoped handlers outlive the window; never dereference a destroyed WebContents.
    try {
      if (
        winContents.isDestroyed() ||
        requestingContents !== winContents ||
        requestingContents.isDestroyed() ||
        !isAllowedRendererNavigation(trustedRendererUrl, requestingContents.mainFrame.url)
      ) {
        callback('');
        return;
      }
    } catch (e: unknown) {
      console.debug(
        '[IPC] select-serial-port origin check failed ' +
          sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
      );
      callback('');
      return;
    }

    // Warn if a previous callback is being replaced (renderer re-triggered before resolving)
    if (pendingSerialCallback) {
      console.warn('mcL0061 [IPC] select-serial-port: replacing stale pendingSerialCallback');
    }

    // Store callback so we can resolve it when the user picks a port
    pendingSerialCallback = callback;
    clearPendingSerialSelectionTimer();

    console.debug(`[IPC] select-serial-port: discovered ${portList.length} port(s)`);

    // Auto-cancel if the picker is left open too long (flashing can take longer than 60s)
    pendingSerialSelectionTimer = setTimeout(() => {
      if (pendingSerialCallback === callback) {
        console.warn(
          'mcL0062 [IPC] Serial port selection callback stale after timeout — auto-cancelling',
        );
        pendingSerialCallback('');
        pendingSerialCallback = null;
        clearLastSerialPortDiscovery();
      }
      pendingSerialSelectionTimer = null;
    }, SERIAL_PORT_SELECTION_TIMEOUT_MS);

    lastSerialPortIds = new Set(portList.map((p) => p.portId));
    lastSerialPortsById = new Map(
      portList.map((p) => [
        p.portId,
        {
          displayName: p.displayName || p.portName || `Port ${p.portId}`,
          portName: p.portName || '',
          vendorId: p.vendorId,
          productId: p.productId,
        },
      ]),
    );
    // Send port list to renderer for selection
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(
          'serial-ports-discovered',
          portList.map((p) => ({
            portId: p.portId,
            displayName: p.displayName || p.portName || `Port ${p.portId}`,
            portName: p.portName || '',
            vendorId: p.vendorId,
            productId: p.productId,
          })),
        );
      }
    } catch (e: unknown) {
      console.debug(
        '[IPC] serial-ports-discovered send failed ' +
          sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
      );
      callback('');
      return;
    }
  };
  serialSession.on('select-serial-port', handleSelectSerialPort);
  win.once('closed', () => {
    serialSession.removeListener('select-serial-port', handleSelectSerialPort);
  });

  // ─── Legacy Chromium Bluetooth chooser cancellation ───────────────────
  // LoRa BLE uses sidecar GATT on all platforms. Cancel Chromium's chooser so a
  // stray requestDevice() cannot hang the session.
  mainWindow.webContents.on('select-bluetooth-device', (event, deviceList, callback) => {
    event.preventDefault();
    console.debug(
      `[IPC] select-bluetooth-device: cancelling (${deviceList.length} device(s); Web BT LoRa removed)`,
    );
    callback('');
  });

  const permissionLog = new PermissionDecisionLogger();
  // Session-scoped handlers outlive this window. Read only captured values plus guarded
  // WebContents APIs; touching the window's webContents after close throws
  // "Object has been destroyed" from Chromium's callback (see #1641).
  const sameRendererContents = (contents: WebContents | null | undefined): boolean =>
    contents === winContents;
  const requestingFrameUrl = (
    contents: WebContents | null | undefined,
    requestUrl: string | undefined,
  ): string => {
    if (requestUrl) return requestUrl;
    try {
      if (contents && !contents.isDestroyed()) return contents.mainFrame.url;
    } catch (e: unknown) {
      console.debug(
        '[main] permission requesting frame url failed ' +
          sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
      );
    }
    return '';
  };
  const rendererContentsAvailable = (): boolean => !winContents.isDestroyed();

  // Allow serial, geolocation, and media (camera / future live audio). Deny web-app-installation etc.
  serialSession.setPermissionCheckHandler(
    (requestingContents, permission, requestingOrigin, details) => {
      try {
        if (!rendererContentsAvailable()) return false;
        const trusted = isAllowedRendererPermission({
          rendererUrl: trustedRendererUrl,
          sameWebContents: sameRendererContents(requestingContents),
          isMainFrame: details.isMainFrame,
          requestingUrl: requestingFrameUrl(requestingContents, details.requestingUrl),
          requestingOrigin,
        });
        const granted =
          trusted &&
          (permission === 'serial' ||
            permission === 'geolocation' ||
            permission === 'media' ||
            permission === 'notifications');
        permissionLog.log('checkHandler', permission, granted);
        return granted;
      } catch (e: unknown) {
        console.debug(
          '[main] permission check handler failed ' +
            sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
        );
        return false;
      }
    },
  );

  // Grant geolocation (browser GPS fallback), media (camera QR; microphone reserved for future LXST)
  // and notifications (renderer `new Notification` for chat / node / ops / MECP alerts).
  serialSession.setPermissionRequestHandler((requestingContents, permission, callback, details) => {
    try {
      if (!rendererContentsAvailable()) {
        callback(false);
        return;
      }
      const trusted = isAllowedRendererPermission({
        rendererUrl: trustedRendererUrl,
        sameWebContents: sameRendererContents(requestingContents),
        isMainFrame: details.isMainFrame,
        requestingUrl: requestingFrameUrl(requestingContents, details.requestingUrl),
      });
      const grant =
        trusted &&
        (permission === 'geolocation' || permission === 'media' || permission === 'notifications');
      permissionLog.log('requestHandler', permission, grant);
      callback(grant);
    } catch (e: unknown) {
      console.debug(
        '[main] permission request handler failed ' +
          sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
      );
      callback(false);
    }
  });

  // ─── Device permission (serial / HID / USB only) ───────────────────
  // setDevicePermissionHandler covers navigator.serial / hid / usb — not Bluetooth.
  // Bluetooth uses select-bluetooth-device above. Without a handler, Chromium can
  // show a blank overlay for device permission prompts.
  serialSession.setDevicePermissionHandler((details) => {
    try {
      return (
        details.deviceType === 'serial' &&
        isAllowedRendererDeviceOrigin(trustedRendererUrl, details.origin)
      );
    } catch (e: unknown) {
      console.debug(
        '[main] device permission handler failed ' +
          sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
      );
      return false;
    }
  });

  if (!hasInstalledOsmReferrerHook) {
    hasInstalledOsmReferrerHook = true;
    mainWindow.webContents.session.webRequest.onBeforeSendHeaders(
      { urls: ['https://*.tile.openstreetmap.org/*'] },
      (details, callback) => {
        const nextHeaders = details.requestHeaders;
        nextHeaders.Referer = OSM_HTTP_REFERRER;
        callback({ requestHeaders: nextHeaders });
      },
    );
  }

  // ─── Renderer crash / load failure detection ──────────────────────
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    // Drop stale +1 from the dead renderer; survivors remount after reload.
    resetLogLineInterest();
    resetMqttBrokerRawInterest();
    if (details.reason === 'clean-exit' || isQuitting) {
      return;
    }
    const detail = `reason=${details.reason} exit=${String(details.exitCode ?? 'n/a')}`;
    console.error('mcL0065 [main] Renderer process gone:', sanitizeLogMessage(detail));
    showCrashReportDialog({
      source: 'render-process-gone',
      error: new Error(`Renderer process gone: ${detail}`),
    });
  });

  mainWindow.webContents.on('unresponsive', () => {
    rendererHeartbeatWatchdog.markRendererUnresponsive();
  });
  mainWindow.webContents.on('responsive', () => {
    rendererHeartbeatWatchdog.markRendererResponsive();
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDesc, validatedURL) => {
    console.error(
      'mcL0066 [main] Failed to load:',
      errorCode,
      sanitizeLogMessage(errorDesc),
      sanitizeLogMessage(validatedURL),
    );
    // ERR_ABORTED (-3) often means navigation was cancelled; avoid noisy dialog
    if (errorCode === -3) return;
    try {
      const isDev = Boolean(process.env.VITE_DEV_SERVER_URL);
      const hint = isDev
        ? 'Ensure the dev server is running (pnpm run dev) and the URL is reachable.'
        : 'The app bundle may be missing or damaged. Try reinstalling or run from source with pnpm run build && pnpm start.';
      dialog.showErrorBox(
        'Mesh-Client — Failed to Load',
        `Could not load the application UI (code ${errorCode}: ${errorDesc}).\n\n${hint}\n\nURL: ${validatedURL}`,
      );
    } catch (e: unknown) {
      console.debug(
        '[main/index] catch:',
        sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
      );
    }
  });

  setMainWindow(mainWindow);
  mainWindow.webContents.on('console-message', (details) => {
    forwardRendererConsoleMessage(details);
  });

  // Load the app
  const loadRenderer = async (beforeLoad?: () => void) => {
    const distIndexPath = path.join(__dirname, '../../dist/renderer/index.html');
    const devServerUrl = process.env.VITE_DEV_SERVER_URL;
    const migrationOptions = {
      devServerUrl,
      userDataPath: app.getPath('userData'),
      legacyMigrationUrl: pathToFileURL(path.join(__dirname, '../../dist/renderer/migration.html'))
        .href,
      appVersion: app.getVersion(),
      unloadRendererBeforeRepair: async () => {
        await win.loadURL('about:blank');
        if (win.isDestroyed()) throw new Error('Renderer window closed before storage repair');
      },
      readStorageDeletionStates: () => {
        const rows = getDatabase()
          .prepareOnce('SELECT key, value FROM app_settings WHERE key LIKE ?')
          .all<{ key: string; value: string }>(`${RENDERER_STORAGE_DELETION_SETTING_PREFIX}%`);
        return Object.fromEntries(
          rows
            .filter((row) => isRendererStorageDeletionSetting(row.key))
            .map((row) => [
              row.key.slice(RENDERER_STORAGE_DELETION_SETTING_PREFIX.length),
              parseRendererStorageDeletionState(row.value),
            ]),
        );
      },
      commitImportedStorageIntents: (
        intents: Parameters<typeof commitImportedRendererStorageIntents>[1],
      ) => {
        commitImportedRendererStorageIntents(getDatabase(), intents);
      },
      seedDurableStorage: (entries: Record<string, string>) => {
        seedDurableRendererSettings(getDatabase(), entries);
        seedIncidentsOn(getDatabase(), entries['mesh-client:incidents'] ?? null);
      },
    };
    // Explicit resets take priority over origin recovery flags and must finish before any UI loads.
    await resumePendingRendererStorageReset({
      ...migrationOptions,
      clearSessionStorage: async () => {
        await win.webContents.session.clearStorageData({
          storages: ['cookies', 'localstorage', 'cachestorage', 'shadercache', 'serviceworkers'],
        });
        win.webContents.session.flushStorageData();
        await win.webContents.session.clearCache();
        await wadameshSessionsRef?.clearWadameshSessions();
      },
      resetDurableStorage: () => {
        resetDurableRendererData(getDatabase());
      },
    });
    const migrationResult = await runWebStorageOriginMigration(migrationOptions);
    const resolved = resolveRendererLoadUrl({
      devServerUrl,
      distIndexPath,
      customProtocolUrl: RENDERER_INDEX_URL,
      migrationCompleted: migrationResult === 'completed',
    });
    if (win.isDestroyed()) return;
    beforeLoad?.();
    trustedRendererUrl = resolved.url;
    console.debug('[Startup] renderer URL:', sanitizeLogMessage(resolved.url));
    console.debug('[Startup] app.isPackaged:', app.isPackaged);
    console.debug('[Startup] userData:', sanitizeLogMessage(app.getPath('userData')));
    if (resolved.openDevTools) {
      win.webContents.openDevTools();
    }
    let source = resolved.source;
    let phase: string = migrationResult;
    if (resolved.source === 'dist' || resolved.source === 'custom-protocol') {
      await win.loadURL(resolved.url, {
        httpReferrer: OSM_HTTP_REFERRER,
      });
      if (resolved.source === 'custom-protocol') {
        let health = await checkRendererOriginStorageHealth(migrationOptions, win.webContents);
        if (win.isDestroyed()) return;
        if (health === 'repaired') {
          phase = 'repaired';
          await win.loadURL(resolved.url, { httpReferrer: OSM_HTTP_REFERRER });
          if (win.isDestroyed()) return;
          health = await checkRendererOriginStorageHealth(migrationOptions, win.webContents, false);
          if (win.isDestroyed()) return;
        }
        if (health === 'failed') {
          phase = 'health-failed';
          source = 'dist';
          trustedRendererUrl = pathToFileURL(distIndexPath).href;
          await win.loadURL(trustedRendererUrl, { httpReferrer: OSM_HTTP_REFERRER });
        }
      }
    } else {
      await win.loadURL(resolved.url);
    }
    if (win.isDestroyed()) return;
    // One start baseline + ~15 min cadence after the trusted app URL (not about:blank repair loads).
    const loadedUrl = win.webContents.getURL();
    if (loadedUrl && loadedUrl !== 'about:blank' && !loadedUrl.startsWith('data:')) {
      rendererMemoryAutoSampler?.stop();
      rendererMemoryAutoSampler?.start();
    }
    // Diagnostics must not delay startup or poison the promise awaited by data reset.
    void (async () => {
      let isolated: boolean | 'unknown' = 'unknown';
      try {
        isolated =
          (await win.webContents.executeJavaScript('globalThis.crossOriginIsolated === true')) ===
          true;
      } catch (e: unknown) {
        console.debug(
          '[main/index] catch:',
          sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
        );
      }
      console.debug(
        '[Startup] renderer load source:',
        source,
        'phase:',
        phase,
        'crossOriginIsolated:',
        isolated,
      );
    })();
    console.debug('[Startup] renderer loaded:', sanitizeLogMessage(win.webContents.getURL()));
  };
  reloadMainRenderer = loadRenderer;
  rendererLoadPromise = loadRenderer();
  void rendererLoadPromise.catch((e: unknown) => {
    console.error(
      'mcL0067 [main] Failed to load renderer:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
  });

  mainWindow.on('closed', () => {
    // Session handlers capture this window; clear them so a later Chromium callback cannot
    // dereference the destroyed window (#1641). createWindow re-registers on the next open.
    try {
      serialSession.setPermissionCheckHandler(null);
      serialSession.setPermissionRequestHandler(null);
      serialSession.setDevicePermissionHandler(null);
    } catch (e: unknown) {
      console.debug(
        '[main] session handler cleanup failed ' +
          sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
      );
    }
    rendererMemoryAutoSampler?.stop();
    rendererMemoryAutoSampler = null;
    setMainWindow(null);
    mainWindow = null;
    reloadMainRenderer = null;
    rendererLoadPromise = null;
  });
  meshtasticDesktopBackend?.watchWindow(mainWindow);
  // Handle window close event (prevent-close when device connected).
  // Close-to-tray (default on) hides the window when a tray exists; if tray
  // setup failed, the helper falls back to the legacy hide/minimize behaviour
  // so the window is not stranded hidden with nothing to restore it from.
  win.on('close', (event) => {
    const action = resolveWindowCloseAction({
      platform: process.platform,
      isQuitting,
      hasConnection: hasLiveConnection(),
      closeToTrayEnabled: readCloseToTrayEnabled(),
      trayAvailable: tray !== null,
    });
    if (action === 'allow') return;
    event.preventDefault();
    if (action === 'hide') {
      console.debug('[main] window close event: hiding to tray (device connected)');
      win.hide();
    } else {
      console.debug('[main] window close event: minimizing (device connected)');
      win.minimize();
    }
  });

  win.on('focus', () => {
    rendererHeartbeatWatchdog.expectVisibleHeartbeat();
    refreshUnreadAppBadge();
  });

  setupTray();

  if (!offlineTileCache) {
    offlineTileCache = createTileCache(app.getPath('userData'));
    // Custom XYZ / MBTiles live outside tile-cache/ so "Clear tile cache" never drops the allowlist.
    customMapSources = new CustomMapSourcesService(
      new CustomMapSourceStore(path.join(app.getPath('userData'), 'offline-maps')),
      () => offlineTileCache,
      async (kind: 'mbtiles' | 'pmtiles') => {
        const opts: Electron.OpenDialogOptions = {
          properties: ['openFile'],
          filters: [{ name: kind === 'pmtiles' ? 'PMTiles' : 'MBTiles', extensions: [kind] }],
        };
        const result = mainWindow
          ? await dialog.showOpenDialog(mainWindow, opts)
          : await dialog.showOpenDialog(opts);
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
    );
    protocol.handle(
      'mesh-tiles',
      createMeshTilesProtocolHandler({
        cache: offlineTileCache,
        getAppVersion: () => app.getVersion(),
        customSources: customMapSources,
      }),
    );
    registerOfflineMapsIpcHandlers(
      () => mainWindow,
      () => offlineTileCache,
      () => customMapSources,
    );
    registerMapOverlayIpcHandlers(() => mainWindow);
    protocol.handle(
      'mesh-weather',
      createWeatherProtocolHandler({
        getAppVersion: () => app.getVersion(),
      }),
    );
    registerWeatherIpcHandlers({ getAppVersion: () => app.getVersion() });
    registerElevationIpcHandlers({
      getAppVersion: () => app.getVersion(),
      userDataPath: app.getPath('userData'),
      getMainWindow: () => mainWindow,
      isOnline: () => net.isOnline(),
    });
  }
}

// ─── Tray unread badge ──────────────────────────────────────────────
let _cachedBadgeIcon: ReturnType<typeof nativeImage.createFromBuffer> | null = null;
let _cachedTrayIconUnread: Electron.NativeImage | null = null;
let _cachedTrayIconRead: Electron.NativeImage | null = null;
let _lastTrayUnreadVariant: boolean | null = null;
function refreshUnreadAppBadge(): void {
  try {
    updateUnreadAppBadge(
      lastTrayUnreadCount,
      {
        platform: process.platform,
        initializeNotifications: () => {
          // OS-specific: Electron 44 initializes UNUserNotificationCenter and requests
          // badge authorization here. setBadge alone does not request permission.
          // https://github.com/electron/electron/blob/v44.1.1/shell/browser/notifications/mac/notification_presenter_mac.mm
          Notification.isSupported();
        },
        suppressDockBadge: () => false,
        setDockBadge: (text) => {
          app.dock?.setBadge(text);
        },
        setLauncherBadge: (count) => {
          app.setBadgeCount(count);
        },
        setTaskbarBadge: (count) => {
          if (!mainWindow || mainWindow.isDestroyed()) return;
          if (count > 0) {
            _cachedBadgeIcon ??= nativeImage.createFromBuffer(buildBadgePng());
            const description =
              lastTrayUnreadCount > 0
                ? `${lastTrayUnreadCount} unread messages`
                : 'Connection needs attention';
            mainWindow.setOverlayIcon(_cachedBadgeIcon, description);
          } else {
            mainWindow.setOverlayIcon(null, '');
          }
        },
      },
      { connectionAttention: lastTrayConnectionAttention },
    );
  } catch (e) {
    console.error(
      'mcL0068 [main] app unread badge update failed:',
      sanitizeLogMessage(errorMessageText(e)),
    );
  }
}

function parseTrayUnreadPayload(payload: unknown): {
  unread: number;
  connectionAttention: boolean;
} {
  if (payload != null && typeof payload === 'object' && !Array.isArray(payload)) {
    const record = payload as { unread?: unknown; connectionAttention?: unknown };
    const unread = Math.max(0, Math.min(Math.floor(Number(record.unread)) || 0, 99999));
    return {
      unread,
      connectionAttention: record.connectionAttention === true,
    };
  }
  return {
    unread: Math.max(0, Math.min(Math.floor(Number(payload)) || 0, 99999)),
    connectionAttention: false,
  };
}

ipcMain.on('set-tray-unread', (event, payload: unknown) => {
  if (!validateIpcSender(event)) {
    console.warn('mcL0069 [IPC] set-tray-unread: unauthorized sender');
    return;
  }
  try {
    const { unread: n, connectionAttention } = parseTrayUnreadPayload(payload);
    lastTrayUnreadCount = n;
    lastTrayConnectionAttention = connectionAttention;
    refreshUnreadAppBadge();
    const showDot = n > 0 || connectionAttention;
    if (_lastTrayUnreadVariant !== showDot) {
      _lastTrayUnreadVariant = showDot;
      let img: NativeImage;
      if (showDot) {
        _cachedTrayIconUnread ??= buildTrayIcon(true);
        img = _cachedTrayIconUnread;
      } else {
        _cachedTrayIconRead ??= buildTrayIcon(false);
        img = _cachedTrayIconRead;
      }
      tray?.setImage(img);
    }
    let tooltip = 'Mesh-Client';
    if (n > 0 && connectionAttention) {
      tooltip = `Mesh-Client (${n} unread, connection needs attention)`;
    } else if (n > 0) {
      tooltip = `Mesh-Client (${n} unread)`;
    } else if (connectionAttention) {
      tooltip = 'Mesh-Client (connection needs attention)';
    }
    tray?.setToolTip(tooltip);
  } catch (e) {
    console.error(
      'mcL0070 [main] tray unread update failed:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
  }
});

function startPowerSaveBlocker(): void {
  if (powerSaveBlockerId !== null) return;
  try {
    powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    console.debug('[main] powerSaveBlocker started, id =', powerSaveBlockerId);
  } catch (e) {
    console.error(
      'mcL0071 [main] powerSaveBlocker start failed:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
    powerSaveBlockerId = null;
  }
}

function stopPowerSaveBlocker(): void {
  if (powerSaveBlockerId === null) return;
  try {
    if (powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlocker.stop(powerSaveBlockerId);
      console.debug('[main] powerSaveBlocker stopped, id =', powerSaveBlockerId);
    }
  } catch (e) {
    console.error(
      'mcL0072 [main] powerSaveBlocker stop failed:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
  } finally {
    powerSaveBlockerId = null;
  }
}

// ─── IPC: Serial port selected by user ──────────────────────────────
ipcMain.on('serial-port-selected', (event, portId: unknown) => {
  if (!validateIpcSender(event)) {
    console.warn('mcL0073 [IPC] serial-port-selected: unauthorized sender');
    return;
  }
  if (!pendingSerialCallback) return;
  const id = typeof portId === 'string' ? portId : '';
  if (id !== '' && !lastSerialPortIds.has(id)) {
    console.warn('mcL0074 [IPC] serial-port-selected: ignoring unknown portId');
    return;
  }
  if (id === '') {
    console.debug('[IPC] serial-port-selected:', '(cancelled)');
  } else {
    const meta = lastSerialPortsById.get(id);
    console.debug(
      '[IPC] serial-port-selected:',
      sanitizeLogMessage(id),
      sanitizeLogMessage(meta?.displayName || ''),
      sanitizeLogMessage(meta?.portName || ''),
      `vid=${sanitizeLogMessage(meta?.vendorId != null ? String(meta.vendorId) : '')}`,
      `pid=${sanitizeLogMessage(meta?.productId != null ? String(meta.productId) : '')}`,
    );
  }
  clearPendingSerialSelectionTimer();
  pendingSerialCallback(id);
  pendingSerialCallback = null;
  clearLastSerialPortDiscovery();
});

// ─── IPC: Cancel Serial selection ───────────────────────────────────
ipcMain.on('serial-port-cancelled', (event) => {
  if (!validateIpcSender(event)) {
    console.warn('mcL0075 [IPC] serial-port-cancelled: unauthorized sender');
    return;
  }
  clearPendingSerialSelectionTimer();
  if (pendingSerialCallback) {
    pendingSerialCallback(''); // Empty string cancels the request
    pendingSerialCallback = null;
  }
  clearLastSerialPortDiscovery();
});

// ─── IPC: Connection status tracking (module-scope, not per-window) ─
ipcMain.on('device-connected', (event, source: unknown, connectionType: unknown) => {
  if (!validateIpcSender(event)) {
    console.warn('mcL0080 [IPC] device-connected: unauthorized sender');
    return;
  }
  const link = normalizePowerSaveLinkType(connectionType);
  if (source === 'meshcore') {
    meshcoreDeviceConnected = true;
    meshcoreConnectionType = link;
  } else {
    meshtasticDeviceConnected = true;
    meshtasticConnectionType = link;
  }
  console.debug('[main] device-connected');
  syncPowerSaveBlocker();
});
ipcMain.on('device-disconnected', (event, source: unknown) => {
  if (!validateIpcSender(event)) {
    console.warn('mcL0081 [IPC] device-disconnected: unauthorized sender');
    return;
  }
  if (source === 'meshcore') {
    meshcoreDeviceConnected = false;
    meshcoreConnectionType = null;
  } else {
    meshtasticDeviceConnected = false;
    meshtasticConnectionType = null;
  }
  console.debug('[main] device-disconnected');
  syncPowerSaveBlocker();
});

// ─── Meshtastic background ingest (opt-in) ─────────────────────────
// Stores Meshtastic TCP chat, nodes, positions and telemetry in a utilityProcess while the
// window's renderer is not decoding.
/** Opens a TCP link from the main process, once sibling `tcp-bridge.js` has registered. */
let connectTcpFromMain: typeof ConnectTcpFromMain | null = null;
const meshtasticDesktopBackend = loadDesktopMeshtasticHost()?.startDesktopMeshtasticBackend({
  getDb: () => getDbForIpc('meshtastic-backend'),
  insertMessage: insertMeshtasticMessageRow,
  upsertNode: upsertMeshtasticNodeRow,
  insertPosition: insertPositionHistoryRow,
  // The TCP bridge is a sibling bundle registered later in startup (`onConnectFromMain`).
  connectTcp: (host: string, port: number) =>
    connectTcpFromMain
      ? connectTcpFromMain('meshtastic', host, port)
      : Promise.reject(new Error('meshtastic:tcp bridge not registered')),
  connectHttp: connectMeshtasticHttpFromMain,
  getMainWindow: () => mainWindow,
  // Its Meshtastic BLE session feeds the ingest too (desktop only).
  gatt: gattSidecarProxy,
});

// ─── GATT BLE: sidecar GATT proxy, BLE coexistence (ipc/gatt-handlers.ts) ──
registerGattIpcHandlers({
  getMainWindow: () => mainWindow,
  isQuitting: () => isQuitting,
  ensureSidecar: ensureReticulumSidecarManager,
});

// ─── MQTT: event forwarding + IPC (ipc/mqtt-handlers.ts) ─────────────
const mqttIpc = registerMqttIpcHandlers({
  mqttManager,
  meshtasticFeedPool,
  meshcoreMqttPool,
  meshcomMqttAdapter,
  getMainWindow: () => mainWindow,
  getTakServerManager: () => takServerHost.get(),
  onStatusChange: syncPowerSaveBlocker,
});
// Event-driven BLE coexistence: a Reticulum scan lease or RNode bond recovery releasing the
// adapter wakes busy-retrying reconnects immediately (no blind poll wait).
const sendBleCoexistenceReleased = (reason: 'scan' | 'rnode-bond-recovery'): void => {
  mainWindow?.webContents.send('bleCoexistence:released', { reason });
};
bleCoexistenceCoordinator.onScanReleased(() => {
  sendBleCoexistenceReleased('scan');
});
gattSidecarProxy.on('rnodeBondRecoveryCleared', () => {
  sendBleCoexistenceReleased('rnode-bond-recovery');
});

registerGeoIpcHandlers();
const popOutWindowDeps = {
  getMainWindow: () => mainWindow,
  preloadPath: path.join(__dirname, '../preload/index.js'),
  iconPath: getAppIconPath(),
  allowDevServer: !app.isPackaged,
  openExternal: openExternalHttpOrHttpsIfExternal,
};
registerLiveMapWindows({
  ...popOutWindowDeps,
  statePath: path.join(app.getPath('userData'), 'live-map-window-state.json'),
});
void registerSatellitePanelWindows({
  ...popOutWindowDeps,
  statePath: path.join(app.getPath('userData'), 'satellite-panel-window-state.json'),
  validateIpcSender,
});
registerGpsIpcHandlers();
registerNotificationSoundHandlers();
const disposeAi = registerAiHandlers({
  getSetting: (key) =>
    getDatabase()
      .prepareOnce('SELECT value FROM app_settings WHERE key = ?')
      .get<{ value: string }>(key)?.value,
  setSetting: (key, value) => {
    getDatabase()
      .prepareOnce('INSERT OR REPLACE INTO app_settings(key, value) VALUES (?, ?)')
      .run(key, value);
  },
  getWebContents: () => mainWindow?.webContents,
});
app.on('before-quit', () => {
  customMapSources?.dispose();
});
app.on('before-quit', disposeAi);
const disposeTranslation = registerTranslationHandlers({
  getSetting: (key) =>
    getDatabase()
      .prepareOnce('SELECT value FROM app_settings WHERE key = ?')
      .get<{ value: string }>(key)?.value,
  setSetting: (key, value) => {
    getDatabase()
      .prepareOnce('INSERT OR REPLACE INTO app_settings(key, value) VALUES (?, ?)')
      .run(key, value);
  },
  onProgress: (progress) => {
    if (mainWindow && !mainWindow.isDestroyed())
      mainWindow.webContents.send('translation:packProgress', progress);
  },
});
app.on('before-quit', disposeTranslation);
registerFlasherHandlers();
registerServiceAnnouncementIpcHandlers({ ipcMain });

// ─── IPC: Force quit (disconnect all, then quit) ────────────────────
// ─── IPC: Native OS notification ───────────────────────────────────
ipcMain.handle('notify:message', (event, title: unknown, body: unknown) => {
  assertIpcSender(event, 'notify:message');
  if (typeof title !== 'string' || title.length > 128) return;
  if (typeof body !== 'string' || body.length > 512) return;
  try {
    if (Notification.isSupported()) {
      new Notification({ title, body }).show();
    }
  } catch (e) {
    console.warn(
      'mcL0106 [IPC] notify:message failed:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
  }
});

// ─── IPC: Main-owned secure secret storage ─────────────────────────
const secureSecretStore = registerSecureSecretsIpcHandlers({ getDatabase });

// ─── IPC: Login item (launch at startup) ───────────────────────────
ipcMain.handle('app:getProcessUptimeSec', (event) => {
  assertIpcSender(event, 'app:getProcessUptimeSec');
  return Math.floor(process.uptime());
});

ipcMain.handle('app:getRendererLiveness', (event) => {
  if (!validateIpcSender(event)) {
    throw new Error('IPC sender validation failed');
  }
  const mem = process.memoryUsage();
  const hb = rendererHeartbeatWatchdog.getLivenessSnapshot();
  let rendererMemory: number | undefined;
  try {
    rendererMemory = rendererProcessMemoryBytes(app.getAppMetrics(), event.sender.getOSProcessId());
  } catch (error) {
    console.warn(
      'mcL0107 [IPC] Renderer process memory unavailable:',
      sanitizeLogMessage(error instanceof Error ? error.message : String(error)),
    );
  }
  return {
    ...(rendererMemory === undefined ? {} : { rendererProcessMemoryBytes: rendererMemory }),
    mainUptimeSec: Math.floor(process.uptime()),
    lastRendererHeartbeatAgeMs: hb.lastRendererHeartbeatAgeMs,
    rendererUnresponsiveSeen: hb.rendererUnresponsiveSeen,
    rss: mem.rss,
    heapUsed: mem.heapUsed,
  };
});

ipcMain.handle('app:getLoginItem', (event) => {
  assertIpcSender(event, 'app:getLoginItem');
  try {
    const settings = app.getLoginItemSettings();
    return { openAtLogin: settings.openAtLogin };
  } catch (e) {
    console.error(
      'mcL0108 [IPC] app:getLoginItem failed:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
    throw e;
  }
});

ipcMain.handle('app:setLoginItem', (event, openAtLogin: unknown) => {
  assertIpcSender(event, 'app:setLoginItem');
  if (typeof openAtLogin !== 'boolean')
    throw new Error('app:setLoginItem: openAtLogin must be a boolean');
  try {
    app.setLoginItemSettings({ openAtLogin });
  } catch (e) {
    console.error(
      'mcL0109 [IPC] app:setLoginItem failed:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
    throw e;
  }
});

ipcMain.handle('app:rendererHeartbeat', (event, payload?: { ts?: number; hidden?: boolean }) => {
  if (!validateIpcSender(event)) return;
  if (event.sender !== mainWindow?.webContents) return;
  rendererHeartbeatWatchdog.recordHeartbeat(payload?.ts, payload?.hidden === true);
});

// ─── IPC: Persistent app settings (SQLite-backed key/value) ────────
registerAppSettingsIpcHandlers({ getDatabase, onPreventSleepChange: syncPowerSaveBlocker });

/** Notification click → bring the sender's window forward (restores from minimize / tray). */
ipcMain.handle('app:focusWindow', (event) => {
  assertIpcSender(event, 'app:focusWindow');
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
});

const windowsRequestingAttention = new WeakSet<BrowserWindow>();

/**
 * Unseen MAYDAY/URGENT: flash the taskbar entry / bounce the dock without stealing focus.
 * Electron maps `flashFrame` per OS, so there is no platform branch; cleared on next focus.
 */
ipcMain.handle('app:requestAttention', (event) => {
  assertIpcSender(event, 'app:requestAttention');
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || window.isDestroyed() || window.isFocused()) return;
  window.flashFrame(true);
  if (windowsRequestingAttention.has(window)) return;
  windowsRequestingAttention.add(window);
  window.once('focus', () => {
    windowsRequestingAttention.delete(window);
    if (!window.isDestroyed()) window.flashFrame(false);
  });
});

ipcMain.handle('app:showEmojiPanel', (event) => {
  if (!validateIpcSender(event)) {
    throw new Error('IPC sender validation failed');
  }
  if (process.platform === 'darwin' || process.platform === 'win32') {
    try {
      app.showEmojiPanel();
    } catch (e) {
      console.error(
        'mcL0112 [IPC] app:showEmojiPanel failed:',
        sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
      );
      throw e;
    }
  }
});

const CLIPBOARD_WRITE_TEXT_MAX_CHARS = 256 * 1024;

ipcMain.handle('clipboard:readText', async (event) => {
  if (!validateIpcSender(event)) {
    throw new Error('IPC sender validation failed');
  }
  try {
    return await clipboard.readText();
  } catch (e: unknown) {
    console.debug(
      '[main] clipboard readText failed ' +
        sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
    return '';
  }
});

ipcMain.handle('clipboard:writeText', async (event, text: unknown) => {
  if (!validateIpcSender(event)) {
    throw new Error('IPC sender validation failed');
  }
  if (typeof text !== 'string') {
    throw new Error('clipboard:writeText: text must be a string');
  }
  if (text.length > CLIPBOARD_WRITE_TEXT_MAX_CHARS) {
    throw new Error('clipboard:writeText: text too long');
  }
  try {
    await clipboard.writeText(text);
  } catch (e) {
    console.warn(
      'mcL0113 [IPC] clipboard:writeText failed:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
    throw e;
  }
});

ipcMain.handle('media:ensureMicrophoneAccess', async (event) => {
  assertIpcSender(event, 'media:ensureMicrophoneAccess');
  try {
    return await ensureMicrophoneAccess({
      platform: process.platform,
      getMediaAccessStatus: (mediaType) => systemPreferences.getMediaAccessStatus(mediaType),
      askForMediaAccess: (mediaType) => systemPreferences.askForMediaAccess(mediaType),
      openExternal: (url) => {
        const validateUrl = isAllowedMicrophonePrivacySettingsUrl;
        if (!validateUrl(url)) {
          return Promise.reject(new Error('Blocked unexpected microphone privacy settings URL'));
        }
        return shell.openExternal(url);
      },
    });
  } catch (e) {
    console.warn(
      'mcL0114 [IPC] media:ensureMicrophoneAccess failed:',
      sanitizeLogMessage(errorMessageText(e)),
    );
    return { granted: false, status: 'denied' };
  }
});

ipcMain.handle('media:ensureCameraAccess', async (event) => {
  assertIpcSender(event, 'media:ensureCameraAccess');
  try {
    return await ensureCameraAccess({
      platform: process.platform,
      getMediaAccessStatus: (mediaType) => systemPreferences.getMediaAccessStatus(mediaType),
      askForMediaAccess: (mediaType) => systemPreferences.askForMediaAccess(mediaType),
      openExternal: (url) => {
        const validateUrl = isAllowedCameraPrivacySettingsUrl;
        if (!validateUrl(url)) {
          return Promise.reject(new Error('Blocked unexpected camera privacy settings URL'));
        }
        return shell.openExternal(url);
      },
    });
  } catch (e) {
    console.warn(
      'mcL0115 [IPC] media:ensureCameraAccess failed:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
    return { granted: false, status: 'denied' };
  }
});

ipcMain.handle('app:quit', async (event) => {
  if (!validateIpcSender(event)) {
    throw new Error('IPC sender validation failed');
  }
  await quitMainProcess({ relaunch: false });
});

ipcMain.handle('app:relaunch', async (event) => {
  assertIpcSender(event, 'app:relaunch');
  await quitMainProcess({ relaunch: true });
});

// ─── IPC: SQLite db:* (shared with the headless server) ─────────────
registerMeshtasticDbIpcHandlers();
registerMeshcoreDbIpcHandlers();

// ─── IPC: file-dialog handlers (export / import; ipc/file-dialog-handlers.ts) ─
registerFileDialogIpcHandlers({ getMainWindow: () => mainWindow });

// ─── IPC: Database operations ──────────────────────────────────────
registerMtMcIdentityDbIpcHandlers({
  ipcMain,
  assertIpcSender: (event, channel) => {
    assertIpcSender(event as Parameters<typeof assertIpcSender>[0], channel);
  },
  getDbForIpc,
  finishDbIpcHandler,
});

// ─── IPC: Clear Chromium session data (BLE cache, cookies, etc.) ──
ipcMain.handle('session:clearData', async (event) => {
  if (!validateIpcSender(event)) {
    throw new Error('IPC sender validation failed');
  }
  let resumeIpc: (() => void) | undefined;
  let resetStarted = false;
  try {
    const win = mainWindow;
    const reload = reloadMainRenderer;
    if (!reload || event.sender !== win?.webContents) {
      throw new Error('Data reset requires the main renderer');
    }
    // Suspend synchronously: a second clear or queued store write cannot pass its IPC guard.
    resumeIpc = suspendIpcSender(win.webContents);
    // Finish any startup health probe before it can race the explicit reset baseline.
    await rendererLoadPromise;
    // A rename may persist the intent even if its final directory fsync throws: stay fenced.
    resetStarted = true;
    beginRendererStorageReset({ userDataPath: app.getPath('userData') });
    // Destroy React stores and their retry journals before clearing persistent data. Queued IPC
    // is fenced until reset and migration finish; branch-owned durable writes are synchronous.
    await win.loadURL('about:blank');
    rendererLoadPromise = reload(resumeIpc);
    await rendererLoadPromise;
  } catch (err) {
    if (!resetStarted) resumeIpc?.();
    console.error(
      'mcL0116 [IPC] session:clearData failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
    dialog.showErrorBox(
      'Mesh-Client — Data Reset Failed',
      'The data reset could not finish. Restart Mesh Client to retry before opening your data.',
    );
    throw err;
  }
});

// ─── IPC: Log panel ─────────────────────────────────────────────────
registerLogIpcHandlers();
ipcMain.handle('chat:showItemInFolder', (event, filePath: unknown) => {
  if (!validateIpcSender(event)) throw new Error('IPC sender validation failed');
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('filePath must be a non-empty string');
  }
  try {
    shell.showItemInFolder(assertReticulumAttachmentPathJailed(filePath));
    return { ok: true };
  } catch (err) {
    console.error(
      'mcL0126 [IPC] chat:showItemInFolder failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
    throw err;
  }
});

// ─── IPC: Chat content (MECP log, attachments, link preview) ─────────
registerChatContentIpcHandlers();

// ─── IPC: Chat outbox ─────────────────────────────────────────────────
registerChatOutboxIpcHandlers();

// ─── Meshtastic HTTP bridge ─────────────────────────────────────────
registerHttpBridgeIpcHandlers({
  getMainWindow: () => mainWindow,
  meshtasticTap: meshtasticDesktopBackend?.taps.http,
});

registerTakIpcHandlers({
  idleTakStatus: IDLE_TAK_STATUS,
  ensureTakServerManager,
  getTakServerManager: () => takServerHost.get(),
  validateTakSettings,
});

registerDeviceBackupHandlers(ipcMain);

registerReticulumIpcHandlers({
  idleStatus: IDLE_RETICULUM_STATUS,
  ensureManager: ensureReticulumSidecarManager,
  getManager: () => reticulumSidecarManager,
  getMainWindow: () => mainWindow,
});
registerRrcDbIpcHandlers({ ipcMain });
registerReticulumIdentityIpcHandlers({ ipcMain });

// ─── App lifecycle ─────────────────────────────────────────────────
/** Pending lxm:// URL until mainWindow is ready (cold start / race). */
let pendingOpenUrl: string | null = null;

function forwardOpenUrlToRenderer(url: string): void {
  const trimmed = url.trim();
  if (!trimmed) return;
  if (!isForwardableMeshClientOpenUrl(trimmed)) {
    console.debug('[main] ignoring non-mesh open URL:', sanitizeLogMessage(trimmed.slice(0, 120)));
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('mesh-client:openUrl', trimmed);
    return;
  }
  pendingOpenUrl = trimmed;
}

function flushPendingOpenUrl(): void {
  if (!pendingOpenUrl || !mainWindow || mainWindow.isDestroyed()) return;
  const url = pendingOpenUrl;
  pendingOpenUrl = null;
  mainWindow.webContents.send('mesh-client:openUrl', url);
}

// macOS: custom protocol open-url (must register before ready).
app.on('open-url', (event, url) => {
  event.preventDefault();
  forwardOpenUrlToRenderer(url);
});

// ─── Second-instance handler ────────────────────────────────────────
// Registered here (before whenReady) so it's ready before any second
// instance can send its data.
app.on('second-instance', (_event, argv) => {
  const url = findLxmUrlInArgv(argv);
  if (url) forwardOpenUrlToRenderer(url);
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on('child-process-gone', (_event, details) => {
  console.error(
    'mcL0138 [main] child-process-gone:',
    sanitizeLogMessage(
      `${details.type} ${details.reason ?? ''} exit=${String(details.exitCode ?? 'n/a')}`,
    ),
  );
});

async function registerMeshcomDbIpcWithFallback(): Promise<void> {
  // Production ships `meshcom-db-handlers.js` beside index.js (out of measured budget).
  try {
    const meshcomDbMod = (
      process.env.VITEST
        ? await import('./ipc/meshcom-db-handlers')
        : await import(pathToFileURL(path.join(__dirname, 'meshcom-db-handlers.js')).href)
    ) as {
      registerMeshcomDbIpcHandlers: (deps: MeshcomDbIpcDeps) => void;
    };
    // Main's guard + DB lifecycle: sibling must not ship its own session:clearData or dbClosed.
    meshcomDbMod.registerMeshcomDbIpcHandlers({
      ipcMain,
      assertIpcSender,
      getDbForIpc,
      finishDbIpcHandler,
    });
  } catch (err: unknown) {
    console.error(
      'mcL0143 [main] meshcom-db IPC registration failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
    const meshcomDbFallbackMod = (
      process.env.VITEST
        ? await import('./ipc/meshcom-db-handlers-fallback')
        : await import(pathToFileURL(path.join(__dirname, 'meshcom-db-handlers-fallback.js')).href)
    ) as {
      registerMeshcomDbIpcFallbackHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: typeof assertIpcSender;
      }) => void;
    };
    meshcomDbFallbackMod.registerMeshcomDbIpcFallbackHandlers({ ipcMain, assertIpcSender });
  }
}

async function registerReticulumDbIpcWithFallback(): Promise<void> {
  // Production ships `reticulum-db-handlers.js` beside index.js (out of measured budget).
  try {
    const reticulumDbMod = (
      process.env.VITEST
        ? await import('./ipc/reticulum-db-handlers')
        : await import(pathToFileURL(path.join(__dirname, 'reticulum-db-handlers.js')).href)
    ) as {
      registerReticulumDbIpcHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: typeof assertIpcSender;
        getDbForIpc: typeof getDbForIpc;
        finishDbIpcHandler: typeof finishDbIpcHandler;
      }) => void;
    };
    // Main's guard + DB lifecycle: sibling must not ship its own session:clearData or dbClosed.
    reticulumDbMod.registerReticulumDbIpcHandlers({
      ipcMain,
      assertIpcSender,
      getDbForIpc,
      finishDbIpcHandler,
    });
  } catch (err: unknown) {
    console.error(
      'mcL1554 [main] reticulum-db IPC registration failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
    const reticulumDbFallbackMod = (
      process.env.VITEST
        ? await import('./ipc/reticulum-db-handlers-fallback')
        : await import(
            pathToFileURL(path.join(__dirname, 'reticulum-db-handlers-fallback.js')).href
          )
    ) as {
      registerReticulumDbIpcFallbackHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: typeof assertIpcSender;
      }) => void;
    };
    reticulumDbFallbackMod.registerReticulumDbIpcFallbackHandlers({ ipcMain, assertIpcSender });
  }
}

let disposeLocalApiIpc: (() => void) | null = null;

app.on('before-quit', () => {
  disposeLocalApiIpc?.();
  disposeLocalApiIpc = null;
});

async function registerLocalApiIpcWithFallback(): Promise<void> {
  try {
    const mod = (
      process.env.VITEST
        ? await import('./ipc/local-api-handlers')
        : await import(pathToFileURL(path.join(__dirname, 'local-api-handlers.js')).href)
    ) as {
      registerLocalApiIpcHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: typeof assertIpcSender;
        validateIpcSender: typeof validateIpcSender;
        getDatabase: typeof getDatabase;
        secureSecrets: typeof secureSecretStore;
        getMainWindow: () => BrowserWindow | null;
        getAppVersion: () => string;
        isRadioConnected: () => boolean;
      }) => () => void;
    };
    disposeLocalApiIpc = mod.registerLocalApiIpcHandlers({
      ipcMain,
      assertIpcSender,
      validateIpcSender,
      getDatabase,
      secureSecrets: secureSecretStore,
      getMainWindow: () => mainWindow,
      getAppVersion: () => app.getVersion(),
      isRadioConnected: () => {
        const retStatus = reticulumSidecarManager?.getStatus();
        return meshtasticDeviceConnected || meshcoreDeviceConnected || Boolean(retStatus?.running);
      },
    });
  } catch (err: unknown) {
    console.error(
      'mcL1524 [main] local-api IPC registration failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
  }
}

async function registerMeshProfileIpcWithFallback(): Promise<void> {
  try {
    const mod = (
      process.env.VITEST
        ? await import('./ipc/mesh-profile-handlers')
        : await import(pathToFileURL(path.join(__dirname, 'mesh-profile-handlers.js')).href)
    ) as {
      registerMeshProfileHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: (event: unknown, channel: string) => void;
        getDatabase: typeof getDatabase;
        finishDbIpcHandler: typeof finishDbIpcHandler;
      }) => void;
    };
    mod.registerMeshProfileHandlers({
      ipcMain,
      assertIpcSender: (event, channel) => {
        assertIpcSender(event as Parameters<typeof assertIpcSender>[0], channel);
      },
      getDatabase,
      finishDbIpcHandler,
    });
  } catch (err: unknown) {
    console.error(
      'mcL1532 [main] mesh-profile IPC registration failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
  }
}

async function registerWardriveIpcWithFallback(): Promise<void> {
  try {
    const mod = (
      process.env.VITEST
        ? await import('./ipc/wardrive-handlers')
        : await import(pathToFileURL(path.join(__dirname, 'wardrive-handlers.js')).href)
    ) as {
      registerWardriveHandlers: (
        ipc: typeof ipcMain,
        deps: {
          getDatabase: () => ReturnType<typeof getDatabase>;
          getMainWindow: () => BrowserWindow | null;
          assertIpcSender: typeof assertIpcSender;
        },
      ) => void;
    };
    mod.registerWardriveHandlers(ipcMain, {
      getDatabase: () => {
        const db = getDbForIpc('wardrive:start');
        if (!db) throw new Error('Database not ready');
        return db;
      },
      getMainWindow: () => mainWindow,
      // Main's guard: the sibling bundle's own copy would miss the session:clearData fence.
      assertIpcSender,
    });
  } catch (err: unknown) {
    console.error(
      'mcL1531 [main] wardrive IPC registration failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
    const fallbackMod = (
      process.env.VITEST
        ? await import('./ipc/wardrive-handlers-fallback')
        : await import(pathToFileURL(path.join(__dirname, 'wardrive-handlers-fallback.js')).href)
    ) as {
      registerWardriveIpcFallbackHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: typeof assertIpcSender;
      }) => void;
    };
    fallbackMod.registerWardriveIpcFallbackHandlers({ ipcMain, assertIpcSender });
  }
}
async function registerTeamRosterIpcWithFallback(): Promise<void> {
  // Production ships `team-roster-handlers.js` beside index.js (out of measured budget).
  try {
    const mod = (
      process.env.VITEST
        ? await import('./ipc/team-roster-handlers')
        : await import(pathToFileURL(path.join(__dirname, 'team-roster-handlers.js')).href)
    ) as {
      registerTeamRosterIpcHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: typeof assertIpcSender;
        getDatabase: typeof getDatabase;
      }) => void;
    };
    mod.registerTeamRosterIpcHandlers({ ipcMain, assertIpcSender, getDatabase });
  } catch (err: unknown) {
    console.error(
      'mcL0141 [main] team-roster IPC registration failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
    const fallbackMod = (
      process.env.VITEST
        ? await import('./ipc/team-roster-handlers-fallback')
        : await import(pathToFileURL(path.join(__dirname, 'team-roster-handlers-fallback.js')).href)
    ) as {
      registerTeamRosterIpcFallbackHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: typeof assertIpcSender;
      }) => void;
    };
    fallbackMod.registerTeamRosterIpcFallbackHandlers({ ipcMain, assertIpcSender });
  }
}

async function registerBeaconIpc(): Promise<void> {
  // Production ships `beacon-handlers.js` beside index.js (out of measured budget). No fallback:
  // if it fails to load, beacon invokes reject and the regional map shows its error state.
  try {
    const mod = (
      process.env.VITEST
        ? await import('./ipc/beacon-handlers')
        : await import(pathToFileURL(path.join(__dirname, 'beacon-handlers.js')).href)
    ) as {
      registerBeaconIpcHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: typeof assertIpcSender;
      }) => void;
    };
    mod.registerBeaconIpcHandlers({ ipcMain, assertIpcSender });
  } catch (err: unknown) {
    console.error(
      'mcL1549 [main] beacon IPC registration failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
  }
}

/**
 * Connection troubleshooter preflight (read-only probes). Ships as sibling
 * `connection-preflight-handlers.js`. A load failure only disables the on-demand probes;
 * the renderer reports the preflight as unavailable and the inline causes still show.
 */
async function registerConnectionPreflightIpc(): Promise<void> {
  try {
    const mod = (
      process.env.VITEST
        ? await import('./ipc/connection-preflight-handlers')
        : await import(pathToFileURL(path.join(__dirname, 'connection-preflight-handlers.js')).href)
    ) as {
      registerConnectionPreflightIpcHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: typeof assertIpcSender;
        probeBleAdapter: () => Promise<{ ok: boolean; code: string }>;
      }) => void;
    };
    mod.registerConnectionPreflightIpcHandlers({
      ipcMain,
      assertIpcSender,
      probeBleAdapter: () => gattSidecarProxy.adapterAvailability(),
    });
  } catch (err: unknown) {
    console.error(
      'mcL1573 [main] connection preflight IPC registration failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
  }
}

/**
 * Panel pop-out windows (map, chat, rooms, RRC, Nomad). Ships as sibling
 * `satellite-panel-handlers.js` so the handlers stay out of measured `index.js`.
 */
async function registerSatellitePanelWindows(deps: {
  getMainWindow: () => BrowserWindow | null;
  preloadPath: string;
  iconPath?: string;
  statePath: string;
  allowDevServer: boolean;
  openExternal: (currentUrl: string, targetUrl: string) => boolean;
  validateIpcSender: typeof validateIpcSender;
}): Promise<void> {
  try {
    const mod = (
      process.env.VITEST
        ? await import('./ipc/satellite-panel-handlers')
        : await import(pathToFileURL(path.join(__dirname, 'satellite-panel-handlers.js')).href)
    ) as {
      registerSatellitePanelHandlers: (windowDeps: typeof deps) => void;
    };
    mod.registerSatellitePanelHandlers(deps);
  } catch (err: unknown) {
    console.error(
      'mcL1616 [satellite-panel] register failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
  }
}

/**
 * Renderer heap snapshot (Support memory card). Ships as sibling `heap-snapshot-handlers.js`.
 * A load failure only disables the capture button; the invoke rejects and Support shows it.
 */
async function registerHeapSnapshotIpc(): Promise<void> {
  try {
    const mod = (
      process.env.VITEST
        ? await import('./ipc/heap-snapshot-handlers')
        : await import(pathToFileURL(path.join(__dirname, 'heap-snapshot-handlers.js')).href)
    ) as {
      registerHeapSnapshotIpcHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: typeof assertIpcSender;
        getUserDataPath: () => string;
        getRendererMemoryBytes: (webContents: Electron.WebContents) => number | undefined;
        showItemInFolder: (fullPath: string) => void;
      }) => void;
    };
    mod.registerHeapSnapshotIpcHandlers({
      ipcMain,
      assertIpcSender,
      getUserDataPath: () => app.getPath('userData'),
      getRendererMemoryBytes: (webContents) =>
        rendererProcessMemoryBytes(app.getAppMetrics(), webContents.getOSProcessId()),
      showItemInFolder: (fullPath) => {
        shell.showItemInFolder(fullPath);
      },
    });
  } catch (err: unknown) {
    console.error(
      'mcL1578 [main] heap snapshot IPC registration failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
  }
}

/**
 * Storage-cleanup scan/delete IPC. Ships as sibling `app-data-cleanup-handlers.js` to stay out
 * of the measured main bundle.
 */
async function clearRrcHubAuditForCleanup(): Promise<CleanupProgress | undefined> {
  const storageDir = path.join(app.getPath('userData'), 'reticulum', 'storage');
  const auditPath = path.join(storageDir, 'rrc_hub_audit.json');
  let size = 0;
  try {
    const stat = await fs.promises.lstat(auditPath);
    if (stat.isFile() && !stat.isSymbolicLink()) size = stat.size;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { bytesFreed: 0, itemsRemoved: 0, failedCount: 0 };
    }
    throw err;
  }
  const manager = reticulumSidecarManager;
  const status = manager?.getStatus();
  if (manager && (status?.running === true || status?.processRunning === true)) {
    const result = (await manager.proxyDelete('/api/v1/rrc/hub/audit')) as {
      ok?: boolean;
      error?: string;
    };
    if (!result?.ok) throw new Error(result?.error ?? 'RRC hub audit clear failed');
  } else {
    await fs.promises.rm(auditPath, { force: true });
  }
  return { bytesFreed: size, itemsRemoved: size > 0 ? 1 : 0, failedCount: 0 };
}

async function registerAppDataCleanupIpc(): Promise<void> {
  try {
    const mod = (
      process.env.VITEST
        ? await import('./ipc/app-data-cleanup-handlers')
        : await import(pathToFileURL(path.join(__dirname, 'app-data-cleanup-handlers.js')).href)
    ) as {
      registerAppDataCleanupIpcHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: typeof assertIpcSender;
        cleanup: AppDataCleanupDeps;
      }) => void;
    };
    mod.registerAppDataCleanupIpcHandlers({
      ipcMain,
      assertIpcSender,
      cleanup: {
        getUserDataPath: () => app.getPath('userData'),
        getCrashDumpsPath: () => app.getPath('crashDumps'),
        getBrowserSession: () =>
          mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.session : null,
        getAppPath: () => app.getAppPath(),
        getResourcesPath: () => process.resourcesPath,
        isPackaged: () => app.isPackaged,
        stopAiHelpers: stopAiForCleanup,
        notifyAiChanged: notifyAiStatusForCleanup,
        clearElevationCache: clearRegisteredElevationCache,
        clearMecpAuditLog: clearMecpReceivedLog,
        clearRrcHubAuditLog: clearRrcHubAuditForCleanup,
      },
    });
  } catch (err: unknown) {
    console.error(
      'mcL1640 [main] app data cleanup IPC registration failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
  }
}

async function registerReachCheckIpc(): Promise<void> {
  // Production ships `reach-check-handlers.js` beside index.js (out of measured budget). No fallback:
  // if it fails to load, renderer invokes reject and the reach check reports the server unreachable.
  try {
    const mod = (
      process.env.VITEST
        ? await import('./ipc/reach-check-handlers')
        : await import(pathToFileURL(path.join(__dirname, 'reach-check-handlers.js')).href)
    ) as {
      registerReachCheckIpcHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: typeof assertIpcSender;
        isPackaged: boolean;
      }) => void;
    };
    mod.registerReachCheckIpcHandlers({ ipcMain, assertIpcSender, isPackaged: app.isPackaged });
  } catch (err: unknown) {
    console.error(
      'mcL1548 [main] reach check IPC registration failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
  }
}

async function registerEnvironmentTelemetryIpcWithFallback(): Promise<void> {
  // Production ships `environment-telemetry-handlers.js` beside index.js (out of measured budget).
  try {
    const envTelMod = (
      process.env.VITEST
        ? await import('./ipc/environment-telemetry-handlers')
        : await import(
            pathToFileURL(path.join(__dirname, 'environment-telemetry-handlers.js')).href
          )
    ) as {
      registerEnvironmentTelemetryIpcHandlers: (
        deps: EnvironmentTelemetryIpcDeps,
      ) => EnvironmentTelemetryIpcHandles;
    };
    // Main's guard + DB lifecycle: sibling must not bundle its own SQLite singleton.
    wadameshSessionsRef = envTelMod.registerEnvironmentTelemetryIpcHandlers({
      ipcMain,
      assertIpcSender,
      getDbForIpc,
      finishDbIpcHandler,
      finishDbIpcReadHandler,
    });
  } catch (err: unknown) {
    console.error(
      'mcL0142 [main] environment-telemetry IPC registration failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
    const envTelFallbackMod = (
      process.env.VITEST
        ? await import('./ipc/environment-telemetry-handlers-fallback')
        : await import(
            pathToFileURL(path.join(__dirname, 'environment-telemetry-handlers-fallback.js')).href
          )
    ) as {
      registerEnvironmentTelemetryIpcFallbackHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: typeof assertIpcSender;
      }) => EnvironmentTelemetryIpcHandles;
    };
    wadameshSessionsRef = envTelFallbackMod.registerEnvironmentTelemetryIpcFallbackHandlers({
      ipcMain,
      assertIpcSender,
    });
  }
}

function registerLxmProtocolClient(): string | null | undefined {
  // Register lxm:// deep links (dev + packaged). OS-specific: argv in defaultApp.
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('lxm', process.execPath, [path.resolve(process.argv[1])]);
    }
  } else {
    app.setAsDefaultProtocolClient('lxm');
  }
  const coldStartUrl = findLxmUrlInArgv(process.argv);
  return coldStartUrl;
}

function loadVerboseLoggingSetting(): void {
  try {
    const verboseRow = getDatabase()
      .prepareOnce('SELECT value FROM app_settings WHERE key = ?')
      .get<{ value: string }>(VERBOSE_LOGGING_SETTING_KEY);
    if (verboseRow?.value === '1' || process.env.MESH_CLIENT_VERBOSE_LOG === '1') {
      setVerboseLoggingEnabled(true);
    } else {
      setVerboseLoggingEnabled(false);
    }
  } catch (e: unknown) {
    console.warn(
      'mcL0140 [main] verboseLogging setting load failed:',
      sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
    );
  }
}

void app
  .whenReady()
  .then(async () => {
    try {
      initLogFile();
      // Verbose gate from env is already applied in initLogFile; DB override loaded after initDatabase.
      console.debug(`[Startup] runtime ${formatRuntimeLogTag()}`);
      try {
        console.debug('[main] crashDumps path:', sanitizeLogMessage(app.getPath('crashDumps')));
      } catch (e: unknown) {
        console.warn(
          'mcL0139 [main] crashDumps path unavailable:',
          sanitizeLogMessage(errorMessageText(e)),
        );
      }

      initDatabase();
      loadVerboseLoggingSetting();
      await Promise.all([
        registerIdentityHydrationIpc(),
        registerLocalApiIpcWithFallback(),
        registerMeshProfileIpcWithFallback(),
        registerTeamRosterIpcWithFallback(),
        registerWardriveIpcWithFallback(),
        registerEnvironmentTelemetryIpcWithFallback(),
        registerMeshcomDbIpcWithFallback(),
        registerReticulumDbIpcWithFallback(),
        registerReachCheckIpc(),
        registerConnectionPreflightIpc(),
        registerBeaconIpc(),
        registerHeapSnapshotIpc(),
        registerAppDataCleanupIpc(),
        (
          (process.env.VITEST
            ? import('./ipc/loadTcpBridge')
            : import(pathToFileURL(path.join(__dirname, 'loadTcpBridge.js')).href)) as Promise<{
            loadTcpBridge: (deps: {
              dirname: string;
              getMainWindow: () => BrowserWindow | null;
              validateHost: typeof validateHttpHost;
              assertIpcSender: typeof assertIpcSender;
              meshtasticTap?: TcpBridgeTap | undefined;
              onConnectFromMain?: (connect: typeof ConnectTcpFromMain) => void;
            }) => Promise<((reason: string) => void) | null>;
          }>
        ).then(async (loadTcpBridgeMod) => {
          destroyRegisteredTcpBridgeSocketsRef = await loadTcpBridgeMod.loadTcpBridge({
            dirname: __dirname,
            getMainWindow: () => mainWindow,
            validateHost: validateHttpHost,
            assertIpcSender,
            meshtasticTap: meshtasticDesktopBackend?.taps.tcp,
            onConnectFromMain: (connect) => {
              connectTcpFromMain = connect;
            },
          });
        }),
        (
          (process.env.VITEST
            ? import('./ipc/loadMeshcomUdpBridge')
            : import(
                pathToFileURL(path.join(__dirname, 'loadMeshcomUdpBridge.js')).href
              )) as Promise<{
            loadMeshcomUdpBridge: (deps: {
              dirname: string;
              getMainWindow: () => BrowserWindow | null;
              validateHost: typeof validateHttpHost;
              assertIpcSender: typeof assertIpcSender;
            }) => Promise<((reason: string) => void) | null>;
          }>
        ).then(async (loadUdpBridgeMod) => {
          destroyRegisteredUdpBridgeSocketsRef = await loadUdpBridgeMod.loadMeshcomUdpBridge({
            dirname: __dirname,
            getMainWindow: () => mainWindow,
            validateHost: validateHttpHost,
            assertIpcSender,
          });
        }),
      ]);
      const coldStartUrl = registerLxmProtocolClient();
      if (coldStartUrl) pendingOpenUrl = coldStartUrl;
      registerIncidentIpcHandlers();
      registerScheduledBroadcastIpcHandlers();
      protocol.handle(
        RENDERER_SCHEME,
        createRendererOriginProtocolHandler({
          distRoot: path.join(__dirname, '../../dist/renderer'),
        }),
      );

      // Force the dock icon in development on macOS
      if (!app.isPackaged && process.platform === 'darwin') {
        const iconPath = path.join(
          __dirname,
          '../../resources/icons/mac/iconset/icon_256x256@1x.png',
        );
        app.dock?.setIcon(iconPath);
      }
      meshtasticDesktopBackend?.start();
      configureUpdaterRuntime({ getDatabase, assertIpcSender });
      initUpdater(() => mainWindow);
      // Window first — TAK restore is not required for first paint.
      createWindow();

      // Auto-restore TAK after window so sync FS/JSON does not delay createWindow.
      setImmediate(() => {
        takServerHost.autoStartFromSavedSettings();
      });

      rendererHeartbeatWatchdog.startStallWatchdog(() => {
        const win = mainWindow;
        if (!win || win.isDestroyed()) return false;
        return win.isVisible() && !win.isMinimized();
      });

      const MAIN_PROCESS_HEALTH_LOG_INTERVAL_MS = 60 * 60 * 1000;
      const MAIN_PROCESS_HEALTH_UPTIME_THRESHOLD_SEC = 24 * 60 * 60;
      setInterval(() => {
        if (process.uptime() < MAIN_PROCESS_HEALTH_UPTIME_THRESHOLD_SEC) return;
        const uptimeSec = Math.floor(process.uptime());
        const mem = process.memoryUsage();
        console.debug(
          `[main] long-session health uptimeSec=${uptimeSec} rss=${mem.rss} heapUsed=${mem.heapUsed}`,
        );
      }, MAIN_PROCESS_HEALTH_LOG_INTERVAL_MS).unref();

      setupAppMenu();

      // ─── Power monitor: notify renderer on suspend/resume ──────────
      powerMonitor.on('suspend', () => {
        console.debug('[main] System suspending');
        rendererHeartbeatWatchdog.clearResumeWatchdog();
        mqttManager.handlePowerSuspend();
        meshtasticFeedPool.handlePowerSuspend();
        meshcoreMqttPool.handlePowerSuspend();
        meshcomMqttAdapter.handlePowerSuspend();
        mainWindow?.webContents.send('power:suspend');
      });
      powerMonitor.on('resume', () => {
        console.debug('[main] System resumed');
        rendererHeartbeatWatchdog.startResumeWatchdog(() => {
          const win = mainWindow;
          if (!win || win.isDestroyed()) return false;
          return win.isVisible() && !win.isMinimized();
        });
        mainWindow?.webContents.send('power:resume');
      });
    } catch (error) {
      if (isDatabaseSchemaUpgradeDeclinedError(error)) {
        console.debug(
          '[main] Schema upgrade declined; quitting without changing database:',
          sanitizeLogMessage(error.message),
        );
        app.quit();
        return;
      }
      console.error(
        'mcL0148 [main] Fatal startup error:',
        sanitizeLogMessage(error instanceof Error ? (error.stack ?? error.message) : String(error)),
      );
      const isNativeModuleError =
        error instanceof Error && (error as NodeJS.ErrnoException).code === 'ERR_DLOPEN_FAILED';
      const message = isDatabaseSchemaTooNewError(error)
        ? formatDatabaseSchemaTooNewMessage(error)
        : isNativeModuleError
          ? `A native module failed to load. This usually means the app needs to be rebuilt for this version of Electron.\n\nFix: run "pnpm install" in the project directory, then restart.\n\nDetails: ${error.message}`
          : `The application failed to start:\n\n${errorMessageText(error)}\n\nPlease report this issue.`;
      showFatalStartupError('Mesh-Client — Startup Error', message);
      app.quit();
      return;
    }

    app.on('activate', () => {
      showOrCreateMainWindow();
    });
  })
  .catch((error: unknown) => {
    console.error(
      'mcL0150 [main] app.whenReady failed:',
      sanitizeLogMessage(error instanceof Error ? (error.stack ?? error.message) : String(error)),
    );
    showFatalStartupError(
      'Mesh-Client — Startup Error',
      `The application failed to start:\n\n${errorMessageText(error)}\n\nPlease report this issue.`,
    );
    app.quit();
  });

function showOrCreateMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  if (BrowserWindow.getAllWindows().length === 0) {
    try {
      createWindow();
    } catch (error) {
      console.error(
        'mcL0149 [main] Window creation error:',
        sanitizeLogMessage(error instanceof Error ? error.message : String(error)),
      );
    }
  }
}

app.on('before-quit', (event) => {
  rendererHeartbeatWatchdog.stopStallWatchdog();
  rendererHeartbeatWatchdog.clearResumeWatchdog();

  if (shutdownDone) {
    return;
  }

  // Latch before async teardown so late gatt:to-radio / MQTT IPC ignore dead-sidecar races.
  isQuitting = true;
  gattSidecarProxy.setQuitting();
  event.preventDefault();
  if (beforeQuitInFlight || quitMainInFlight) {
    return;
  }
  beforeQuitInFlight = true;
  void (async () => {
    try {
      await gattSidecarProxy.disconnectAll();
    } catch (err) {
      console.error(
        'mcL0151 [main] GATT shutdown failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
    } finally {
      // quit() must run even if shutdown throws: before-quit was prevented, so an
      // escaping rejection here would leave the app running with no path to exit.
      try {
        await shutdownAppResources();
      } catch (err) {
        console.error(
          'mcL0152 [main] shutdownAppResources failed before quit:',
          sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
        );
      }
      app.quit();
    }
  })();
});

app.on('will-quit', (event) => {
  event.preventDefault();
  void (async () => {
    console.debug(
      `[main] will-quit userInitiated=${isQuitting} shutdownDone=${shutdownDone} uptimeSec=${Math.floor(process.uptime())}`,
    );
    // beforeunload has already run, so the renderer sync drain saw an open database.
    closeDatabase();
    await Promise.race([
      flushLogBeforeQuit(),
      new Promise<void>((resolve) => {
        setTimeout(resolve, 500);
      }),
    ]);
    try {
      takServerHost.get()?.stop();
      takServerHost.get()?.stopRemote();
    } catch (err) {
      console.debug(
        '[main] TAK server stop during will-quit (ignored):',
        err instanceof Error ? err.message : err,
      ); // log-injection-ok internal cleanup
    }
    try {
      await reticulumSidecarManager?.stop({ forQuit: true });
    } catch (err) {
      console.debug(
        '[main] Reticulum sidecar stop during will-quit (ignored):',
        err instanceof Error ? err.message : err,
      ); // log-injection-ok internal cleanup
    }
    try {
      mqttManager.disconnect();
      meshtasticFeedPool.disconnect();
      meshcoreMqttPool.disconnect();
      meshcomMqttAdapter.disconnect();
    } catch (err) {
      console.debug(
        '[main] MQTT disconnect during will-quit (ignored):',
        err instanceof Error ? err.message : err,
      ); // log-injection-ok internal library error during cleanup
    }
    stopHttpBridgePolling();
    destroyRegisteredTcpBridgeSocketsRef?.('TCP socket destroy during will-quit (ignored)');
    meshtasticDesktopBackend?.dispose();
    destroyRegisteredUdpBridgeSocketsRef?.('UDP socket destroy during will-quit (ignored)');
    wadameshSessionsRef?.closeWadameshSessionsForQuit();
    stopPowerSaveBlocker();
    tray?.destroy();
    tray = null;
    app.exit(0);
  })();
});

app.on('window-all-closed', () => {
  const hasConnection = hasLiveConnection();
  // On macOS: quit when user chose Quit, or when there's no connection (window closed with nothing to keep running for)
  if (process.platform !== 'darwin' || isQuitting || !hasConnection) {
    app.quit();
  }
});
