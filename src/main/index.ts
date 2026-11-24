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
import type { MeshProtocol } from '../shared/meshProtocol';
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
import { getDbForIpc } from './db-ipc-lifecycle';
import { resetDurableRendererData, seedDurableRendererSettings } from './durableRendererSettings';
import { formatDatabaseSchemaTooNewMessage, showFatalStartupError } from './fatal-startup-dialog';
import { gattSidecarProxy } from './gatt-sidecar-proxy';
import {
  isHarmlessSocketOptionError,
  isHarmlessStdioBrokenPipeError,
} from './harmlessSocketOptionError';
import { validateHttpHost } from './httpHostValidation';
import { seedIncidentsOn } from './incident-database';
import { registerAiHandlers } from './ipc/ai-handlers';
import { registerAppSettingsIpcHandlers } from './ipc/app-settings-handlers';
import { registerBeaconIpcHandlers } from './ipc/beacon-handlers';
import { registerChatContentIpcHandlers } from './ipc/chat-content-handlers';
import { registerChatOutboxIpcHandlers } from './ipc/chat-outbox-handlers';
import { registerMeshcoreDbIpcHandlers } from './ipc/db-meshcore-handlers';
import {
  insertMeshtasticMessageRow,
  insertPositionHistoryRow,
  registerMeshtasticDbIpcHandlers,
  upsertMeshtasticNodeRow,
} from './ipc/db-meshtastic-handlers';
import { registerElevationIpcHandlers } from './ipc/elevation-handlers';
import { registerFileDialogIpcHandlers } from './ipc/file-dialog-handlers';
import { registerFlasherHandlers } from './ipc/flasher-handlers';
import { registerGattIpcHandlers } from './ipc/gatt-handlers';
import { registerGeoIpcHandlers } from './ipc/geo-handlers';
import { registerGpsIpcHandlers } from './ipc/gps-handlers';
import { connectMeshtasticHttpFromMain, registerHttpBridgeIpcHandlers } from './ipc/http-bridge';
import { registerIncidentIpcHandlers } from './ipc/incident-handlers';
import { registerLinuxBluetoothIpcHandlers } from './ipc/linux-bluetooth-handlers';
import { registerLiveMapWindows } from './ipc/live-map-handlers';
import { registerLogIpcHandlers } from './ipc/log-handlers';
import { registerMapOverlayIpcHandlers } from './ipc/map-overlay-handlers';
import { registerMqttIpcHandlers } from './ipc/mqtt-handlers';
import { registerNotificationSoundHandlers } from './ipc/notification-sound-handlers';
import { registerOfflineMapsIpcHandlers } from './ipc/offline-maps-handlers';
import { registerReticulumDbIpcHandlers } from './ipc/reticulum-db-handlers';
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
import {
  connectMeshtasticTcpFromMain,
  destroyRegisteredTcpBridgeSockets,
  registerTcpBridgeIpcHandlers,
} from './ipc/tcp-bridge';
import { registerTranslationHandlers } from './ipc/translation-handlers';
import { registerWeatherIpcHandlers } from './ipc/weather-handlers';
import { loadPaintTrayUnreadDot } from './loadTrayUnreadDot';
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
import { MeshcoreMqttAdapter } from './meshcore-mqtt-adapter';
import { loadDesktopMeshtasticHost } from './meshtastic-backend/desktopHostLoader';
import { ensureMicrophoneAccess, isAllowedMicrophonePrivacySettingsUrl } from './microphoneAccess';
import { MQTTManager } from './mqtt-manager';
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
import { getCheckNowFromMenu, initUpdater } from './updater';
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
const meshcoreMqttAdapter = new MeshcoreMqttAdapter();
/** MeshCom uses the same generic MQTT.js adapter; envelopes are MeshCore-specific and ignored. */
const meshcomMqttAdapter = new MeshcoreMqttAdapter();
const takServerHost = createTakServerHost({ getMainWindow: () => mainWindow });
const ensureTakServerManager = (): Promise<TakServerManager> => takServerHost.ensure();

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

function isAnyMqttConnected(): boolean {
  return (
    mqttManager.getStatus() === 'connected' ||
    meshcoreMqttAdapter.getStatus() === 'connected' ||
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
let destroyRegisteredUdpBridgeSocketsRef: ((reason: string) => void) | null = null;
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

/**
 * Graceful main-process exit used by app:quit / app:relaunch.
 * Mirrors historical app:quit cleanup; optional relaunch schedules a new instance before exit.
 */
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

    destroyRegisteredTcpBridgeSockets('quitMainProcess TCP socket destroy (ignored)');
    meshtasticDesktopBackend?.dispose();
    destroyRegisteredUdpBridgeSocketsRef?.('quitMainProcess UDP socket destroy (ignored)');
    stopPowerSaveBlocker();

    tray?.destroy();
    tray = null;
    if (opts.relaunch) {
      app.relaunch();
    }
    app.exit(0);
  } catch (err) {
    console.error(
      'mcL0041 [main] quitMainProcess failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
    if (opts.relaunch) {
      try {
        app.relaunch();
      } catch (e: unknown) {
        console.debug(
          '[main/index] catch:',
          sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
        );
      }
    }
    app.quit();
  }
}

/** Stop network services, flush logs, and close SQLite before process exit. */
async function shutdownAppResources(): Promise<void> {
  if (shutdownDone) return;
  isQuitting = true;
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
    mqttManager.disconnect();
    meshcoreMqttAdapter.disconnect();
    meshcomMqttAdapter.disconnect();
  } catch (err) {
    console.debug(
      '[main] MQTT disconnect during shutdown (ignored):',
      err instanceof Error ? err.message : err,
    ); // log-injection-ok internal library error during cleanup
  }
  await flushLogBeforeQuit();
  closeDatabase();
  shutdownDone = true;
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

// Bluetooth pairing state (Linux only — setBluetoothPairingHandler)
// Electron's Response type requires confirmed: boolean, pin is optional
interface BluetoothPairingResponse {
  confirmed: boolean;
  pin?: string;
}
let pendingPairingCallback: ((response: BluetoothPairingResponse) => void) | null = null;
let pendingPairingRetryCount = 0;
/** Which BLE stack is connecting; MeshCore must not auto-use Meshtastic default PIN on first pairing. */
let blePairingSessionKind: MeshProtocol = 'meshtastic';

// Noble BLE pairing state (Win32 — no Chromium pairing handler available)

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

function setupTray(window: BrowserWindow) {
  try {
    tray = new Tray(buildTrayIcon(false));
    tray.setToolTip('Mesh-Client');
    tray.on('click', () => {
      window.show();
      window.focus();
    });
    trayContextMenu = Menu.buildFromTemplate([
      {
        label: 'Show Mesh-Client',
        click: () => {
          window.show();
          window.focus();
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
          isQuitting = true;
          mqttManager.disconnect();
          meshcoreMqttAdapter.disconnect();
          meshcomMqttAdapter.disconnect();
          meshtasticDeviceConnected = false;
          meshcoreDeviceConnected = false;
          mainWindow?.destroy();
          app.quit();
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
              meshcoreMqttAdapter.disconnect();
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
              meshcoreMqttAdapter.disconnect();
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
function configureRendererSpellcheck(sess: Session): void {
  try {
    sess.setSpellCheckerEnabled(true);

    const available = sess.availableSpellCheckerLanguages;
    if (!Array.isArray(available) || available.length === 0) {
      console.warn('mcL0058 [main] spellcheck: no dictionaries listed yet (retry after load)');
      return;
    }
    // Normalize codes for matching (both sides to hyphens) but pass original
    // codes to setSpellCheckerLanguages.
    const normAvailable = available.map((c) => c.replace(/_/g, '-'));
    const loc = app.getLocale().replace(/_/g, '-');
    const picked: string[] = [];

    const exactIdx = normAvailable.indexOf(loc);
    if (exactIdx !== -1) {
      picked.push(available[exactIdx]);
    }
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
      if (enIdx !== -1) {
        picked.push(available[enIdx]);
      }
    }
    if (picked.length === 0) {
      picked.push(available[0]);
    }

    sess.setSpellCheckerLanguages(picked.slice(0, 3));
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
      .get(CLOSE_TO_TRAY_SETTING_KEY) as { value: string } | undefined;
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
      .get(PREVENT_SLEEP_SETTING_KEY) as { value: string } | undefined;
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
  const serialSession = win.webContents.session;
  const handleSelectSerialPort = (
    event: ElectronEvent,
    portList: SerialPort[],
    requestingContents: WebContents,
    callback: (portId: string) => void,
  ): void => {
    event.preventDefault();
    if (
      requestingContents !== win.webContents ||
      !isAllowedRendererNavigation(trustedRendererUrl, requestingContents.mainFrame.url)
    ) {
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
    mainWindow?.webContents.send(
      'serial-ports-discovered',
      portList.map((p) => ({
        portId: p.portId,
        displayName: p.displayName || p.portName || `Port ${p.portId}`,
        portName: p.portName || '',
        vendorId: p.vendorId,
        productId: p.productId,
      })),
    );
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

  // ─── Legacy Chromium pairing callback ─────────────────────────────────
  // Retained for compatibility; active LoRa GATT pairing uses the native sidecar.
  mainWindow.webContents.session.setBluetoothPairingHandler((details, callback) => {
    console.debug('[main] bluetooth-pairing-request:', details.pairingKind, details.deviceId);

    if (details.pairingKind === 'providePin') {
      // Meshtastic devices use fixed PIN 123456. MeshCore uses a random PIN shown on the device.
      // Only auto-submit 123456 for Meshtastic; MeshCore must prompt on first PIN request.
      if (blePairingSessionKind === 'meshtastic' && pendingPairingRetryCount === 0) {
        console.debug(
          '[main] bluetooth-pairing: auto-providing default PIN (Meshtastic attempt 1)',
        );
        pendingPairingRetryCount++;
        callback({ pin: '123456', confirmed: true });
        return;
      }

      console.debug(
        '[main] bluetooth-pairing: prompting user for PIN',
        blePairingSessionKind === 'meshcore'
          ? '(MeshCore or Meshtastic retry)'
          : '(Meshtastic retry)',
      );

      if (!mainWindow || mainWindow.isDestroyed()) {
        console.warn('mcL0063 [main] bluetooth-pairing: mainWindow unavailable — aborting pairing');
        callback({ confirmed: false });
        return;
      }

      const pairingTimeoutId = setTimeout(() => {
        if (pendingPairingCallback) {
          console.warn(
            'mcL0064 [main] bluetooth-pairing: PIN prompt timed out after 120s — aborting',
          );
          pendingPairingCallback({ pin: '', confirmed: false });
          pendingPairingCallback = null;
          pendingPairingRetryCount = 0;
        }
      }, 120_000);

      pendingPairingCallback = (response: BluetoothPairingResponse) => {
        clearTimeout(pairingTimeoutId);
        callback(response);
        pendingPairingCallback = null;
      };
      mainWindow.webContents.send('bluetooth-pin-required', {
        deviceId: details.deviceId,
      });
    } else if (details.pairingKind === 'confirmPin') {
      // Device shows a PIN, user must confirm it matches
      console.debug('[main] bluetooth-pairing: confirming PIN match');
      callback({ confirmed: true });
    } else if (details.pairingKind === 'confirm') {
      // Just confirm without PIN
      console.debug('[main] bluetooth-pairing: confirming pairing');
      callback({ confirmed: true });
    } else {
      // Unknown pairing kind - log and confirm
      console.debug('[main] bluetooth-pairing: unknown kind, confirming', details.pairingKind);
      callback({ confirmed: true });
    }
  });

  const permissionLog = new PermissionDecisionLogger();
  // Allow serial, geolocation, and media (camera / future live audio). Deny web-app-installation etc.
  mainWindow.webContents.session.setPermissionCheckHandler(
    (requestingContents, permission, requestingOrigin, details) => {
      const trusted = isAllowedRendererPermission({
        rendererUrl: trustedRendererUrl,
        sameWebContents: requestingContents === win.webContents,
        isMainFrame: details.isMainFrame,
        requestingUrl: details.requestingUrl ?? requestingContents?.mainFrame.url,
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
    },
  );

  // Grant geolocation (browser GPS fallback), media (camera QR; microphone reserved for future LXST)
  // and notifications (renderer `new Notification` for chat / node / ops / MECP alerts).
  mainWindow.webContents.session.setPermissionRequestHandler(
    (requestingContents, permission, callback, details) => {
      const trusted = isAllowedRendererPermission({
        rendererUrl: trustedRendererUrl,
        sameWebContents: requestingContents === win.webContents,
        isMainFrame: details.isMainFrame,
        requestingUrl: details.requestingUrl,
      });
      const grant =
        trusted &&
        (permission === 'geolocation' || permission === 'media' || permission === 'notifications');
      permissionLog.log('requestHandler', permission, grant);
      callback(grant);
    },
  );

  // ─── Device permission (serial / HID / USB only) ───────────────────
  // setDevicePermissionHandler covers navigator.serial / hid / usb — not Bluetooth.
  // Bluetooth uses select-bluetooth-device above. Without a handler, Chromium can
  // show a blank overlay for device permission prompts.
  mainWindow.webContents.session.setDevicePermissionHandler((details) => {
    return (
      details.deviceType === 'serial' &&
      isAllowedRendererDeviceOrigin(trustedRendererUrl, details.origin)
    );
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
          .all(`${RENDERER_STORAGE_DELETION_SETTING_PREFIX}%`) as { key: string; value: string }[];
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
    // One start baseline + 2h cadence after the trusted app URL (not about:blank repair loads).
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

  setupTray(mainWindow);

  initUpdater(mainWindow);

  if (!offlineTileCache) {
    offlineTileCache = createTileCache(app.getPath('userData'));
    // Custom XYZ / MBTiles live outside tile-cache/ so "Clear tile cache" never drops the allowlist.
    customMapSources = new CustomMapSourcesService(
      new CustomMapSourceStore(path.join(app.getPath('userData'), 'offline-maps')),
      () => offlineTileCache,
      async () => {
        const opts: Electron.OpenDialogOptions = {
          properties: ['openFile'],
          filters: [{ name: 'MBTiles', extensions: ['mbtiles'] }],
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
    updateUnreadAppBadge(lastTrayUnreadCount, {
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
          mainWindow.setOverlayIcon(_cachedBadgeIcon, `${count} unread messages`);
        } else {
          mainWindow.setOverlayIcon(null, '');
        }
      },
    });
  } catch (e) {
    console.error(
      'mcL0068 [main] app unread badge update failed:',
      sanitizeLogMessage(errorMessageText(e)),
    );
  }
}

ipcMain.on('set-tray-unread', (event, count: unknown) => {
  if (!validateIpcSender(event)) {
    console.warn('mcL0069 [IPC] set-tray-unread: unauthorized sender');
    return;
  }
  try {
    const n = Math.max(0, Math.min(Math.floor(Number(count)) || 0, 99999));
    lastTrayUnreadCount = n;
    refreshUnreadAppBadge();
    const hasUnread = n > 0;
    if (_lastTrayUnreadVariant !== hasUnread) {
      _lastTrayUnreadVariant = hasUnread;
      let img: NativeImage;
      if (hasUnread) {
        _cachedTrayIconUnread ??= buildTrayIcon(true);
        img = _cachedTrayIconUnread;
      } else {
        _cachedTrayIconRead ??= buildTrayIcon(false);
        img = _cachedTrayIconRead;
      }
      tray?.setImage(img);
    }
    tray?.setToolTip(hasUnread ? `Mesh-Client (${n} unread)` : 'Mesh-Client');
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

// ─── IPC: Linux BlueZ pairing (D-Bus; see ipc/linux-bluetooth-handlers.ts) ──
registerLinuxBluetoothIpcHandlers();

// ─── IPC: Provide Bluetooth PIN (Linux) ───────────────────────────────
ipcMain.on('bluetooth-provide-pin', (event, pin: unknown) => {
  if (!validateIpcSender(event)) {
    console.warn('mcL0076 [IPC] bluetooth-provide-pin: unauthorized sender');
    return;
  }
  if (!pendingPairingCallback) {
    console.warn('mcL0077 [IPC] bluetooth-provide-pin: no pending pairing callback');
    return;
  }
  const pinStr = typeof pin === 'string' ? pin : '';
  console.debug('[IPC] bluetooth-provide-pin:', pinStr.length > 0 ? '****' : '(empty)');
  pendingPairingCallback({ pin: pinStr, confirmed: pinStr.length > 0 });
  pendingPairingCallback = null;
  // Reset retry count so next pairing starts fresh
  pendingPairingRetryCount = 0;
});

// ─── IPC: Cancel Bluetooth pairing (Linux) ────────────────────────────
ipcMain.on('bluetooth-cancel-pairing', (event) => {
  if (!validateIpcSender(event)) {
    console.warn('mcL0078 [IPC] bluetooth-cancel-pairing: unauthorized sender');
    return;
  }
  if (pendingPairingCallback) {
    console.debug('[IPC] bluetooth-cancel-pairing: cancelling');
    pendingPairingCallback({ pin: '', confirmed: false }); // confirmed: false cancels
    pendingPairingCallback = null;
  }
  // Reset retry count so next pairing starts fresh
  pendingPairingRetryCount = 0;
});

// ─── IPC: Reset BLE pairing retry count (Linux) ───────────────────────────
// Called when starting a new BLE connection so the first pairing attempt uses the default PIN
ipcMain.on('ble-reset-pairing-retry-count', (event, sessionKind?: unknown) => {
  if (!validateIpcSender(event)) {
    console.warn('mcL0079 [IPC] ble-reset-pairing-retry-count: unauthorized sender');
    return;
  }
  pendingPairingRetryCount = 0;
  blePairingSessionKind = sessionKind === 'meshcore' ? 'meshcore' : 'meshtastic';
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
const meshtasticDesktopBackend = loadDesktopMeshtasticHost()?.startDesktopMeshtasticBackend({
  getDb: () => getDbForIpc('meshtastic-backend'),
  insertMessage: insertMeshtasticMessageRow,
  upsertNode: upsertMeshtasticNodeRow,
  insertPosition: insertPositionHistoryRow,
  connectTcp: connectMeshtasticTcpFromMain,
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
registerMqttIpcHandlers({
  mqttManager,
  meshcoreMqttAdapter,
  meshcomMqttAdapter,
  getMainWindow: () => mainWindow,
  getTakServerManager: () => takServerHost.get(),
  onStatusChange: syncPowerSaveBlocker,
});

registerGeoIpcHandlers();
registerBeaconIpcHandlers();
registerLiveMapWindows({
  getMainWindow: () => mainWindow,
  preloadPath: path.join(__dirname, '../preload/index.js'),
  iconPath: getAppIconPath(),
  statePath: path.join(app.getPath('userData'), 'live-map-window-state.json'),
  allowDevServer: !app.isPackaged,
  openExternal: openExternalHttpOrHttpsIfExternal,
});
registerGpsIpcHandlers();
registerNotificationSoundHandlers();
const disposeAi = registerAiHandlers({
  getSetting: (key) =>
    (
      getDatabase().prepareOnce('SELECT value FROM app_settings WHERE key = ?').get(key) as
        { value: string } | undefined
    )?.value,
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
    (
      getDatabase().prepareOnce('SELECT value FROM app_settings WHERE key = ?').get(key) as
        { value: string } | undefined
    )?.value,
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
registerSecureSecretsIpcHandlers({ getDatabase });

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
void registerMeshcoreDbIpcHandlers();

// ─── IPC: file-dialog handlers (export / import; ipc/file-dialog-handlers.ts) ─
registerFileDialogIpcHandlers({ getMainWindow: () => mainWindow });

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

// ─── IPC: Contact groups ──────────────────────────────────────────────────────

// ─── MeshCore Path History ───────────────────────────────────────────────

// ─── MeshCore / Meshtastic TCP bridges ─────────────────────────────
// Independent sockets (two createTcpBridge instances). writeMissing is the
// only protocol fork: MeshCore rejects; Meshtastic returns 'no-socket'.
registerTcpBridgeIpcHandlers({
  getMainWindow: () => mainWindow,
  validateHost: validateHttpHost,
  meshtasticTap: meshtasticDesktopBackend?.taps.tcp,
});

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

registerReticulumIpcHandlers({
  idleStatus: IDLE_RETICULUM_STATUS,
  ensureManager: ensureReticulumSidecarManager,
  getManager: () => reticulumSidecarManager,
  getMainWindow: () => mainWindow,
});
registerReticulumDbIpcHandlers({ ipcMain });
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

      // Register lxm:// deep links (dev + packaged). OS-specific: argv in defaultApp.
      if (process.defaultApp) {
        if (process.argv.length >= 2) {
          app.setAsDefaultProtocolClient('lxm', process.execPath, [path.resolve(process.argv[1])]);
        }
      } else {
        app.setAsDefaultProtocolClient('lxm');
      }
      const coldStartUrl = findLxmUrlInArgv(process.argv);
      if (coldStartUrl) pendingOpenUrl = coldStartUrl;

      initDatabase();
      try {
        const verboseRow = getDatabase()
          .prepareOnce('SELECT value FROM app_settings WHERE key = ?')
          .get(VERBOSE_LOGGING_SETTING_KEY) as { value: string } | undefined;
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
      registerIncidentIpcHandlers();
      registerScheduledBroadcastIpcHandlers();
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
            : await import(
                pathToFileURL(path.join(__dirname, 'team-roster-handlers-fallback.js')).href
              )
        ) as {
          registerTeamRosterIpcFallbackHandlers: (deps: {
            ipcMain: typeof ipcMain;
            assertIpcSender: typeof assertIpcSender;
          }) => void;
        };
        fallbackMod.registerTeamRosterIpcFallbackHandlers({ ipcMain, assertIpcSender });
      }
      // Production ships `environment-telemetry-handlers.js` beside index.js (out of measured budget).
      try {
        const envTelMod = (
          process.env.VITEST
            ? await import('./ipc/environment-telemetry-handlers')
            : await import(
                pathToFileURL(path.join(__dirname, 'environment-telemetry-handlers.js')).href
              )
        ) as {
          registerEnvironmentTelemetryIpcHandlers: (deps: {
            ipcMain: typeof ipcMain;
            assertIpcSender: typeof assertIpcSender;
          }) => void;
        };
        envTelMod.registerEnvironmentTelemetryIpcHandlers({ ipcMain, assertIpcSender });
      } catch (err: unknown) {
        console.error(
          'mcL0142 [main] environment-telemetry IPC registration failed:',
          sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
        );
        const envTelFallbackMod = (
          process.env.VITEST
            ? await import('./ipc/environment-telemetry-handlers-fallback')
            : await import(
                pathToFileURL(path.join(__dirname, 'environment-telemetry-handlers-fallback.js'))
                  .href
              )
        ) as {
          registerEnvironmentTelemetryIpcFallbackHandlers: (deps: {
            ipcMain: typeof ipcMain;
            assertIpcSender: typeof assertIpcSender;
          }) => void;
        };
        envTelFallbackMod.registerEnvironmentTelemetryIpcFallbackHandlers({
          ipcMain,
          assertIpcSender,
        });
      }
      // Production ships `meshcom-db-handlers.js` beside index.js (out of measured budget).
      try {
        const meshcomDbMod = (
          process.env.VITEST
            ? await import('./ipc/meshcom-db-handlers')
            : await import(pathToFileURL(path.join(__dirname, 'meshcom-db-handlers.js')).href)
        ) as {
          registerMeshcomDbIpcHandlers: (deps: { ipcMain: typeof ipcMain }) => void;
        };
        meshcomDbMod.registerMeshcomDbIpcHandlers({ ipcMain });
      } catch (err: unknown) {
        console.error(
          'mcL0143 [main] meshcom-db IPC registration failed:',
          sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
        );
        const meshcomDbFallbackMod = (
          process.env.VITEST
            ? await import('./ipc/meshcom-db-handlers-fallback')
            : await import(
                pathToFileURL(path.join(__dirname, 'meshcom-db-handlers-fallback.js')).href
              )
        ) as {
          registerMeshcomDbIpcFallbackHandlers: (deps: {
            ipcMain: typeof ipcMain;
            assertIpcSender: typeof assertIpcSender;
          }) => void;
        };
        meshcomDbFallbackMod.registerMeshcomDbIpcFallbackHandlers({ ipcMain, assertIpcSender });
      }
      const loadUdpBridgeMod = (
        process.env.VITEST
          ? await import('./ipc/loadMeshcomUdpBridge')
          : await import(pathToFileURL(path.join(__dirname, 'loadMeshcomUdpBridge.js')).href)
      ) as {
        loadMeshcomUdpBridge: (deps: {
          dirname: string;
          getMainWindow: () => BrowserWindow | null;
          validateHost: typeof validateHttpHost;
        }) => Promise<((reason: string) => void) | null>;
      };
      destroyRegisteredUdpBridgeSocketsRef = await loadUdpBridgeMod.loadMeshcomUdpBridge({
        dirname: __dirname,
        getMainWindow: () => mainWindow,
        validateHost: validateHttpHost,
      });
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
        meshcoreMqttAdapter.handlePowerSuspend();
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
      if (BrowserWindow.getAllWindows().length === 0) {
        try {
          createWindow();
        } catch (error) {
          console.error(
            'mcL0149 [main] Window creation error:',
            sanitizeLogMessage(errorMessageText(error)),
          );
        }
      } else {
        mainWindow?.show(); // Restore hidden window on dock click
      }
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
          sanitizeLogMessage(errorMessageText(err)),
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
      meshcoreMqttAdapter.disconnect();
      meshcomMqttAdapter.disconnect();
    } catch (err) {
      console.debug(
        '[main] MQTT disconnect during will-quit (ignored):',
        err instanceof Error ? err.message : err,
      ); // log-injection-ok internal library error during cleanup
    }
    destroyRegisteredTcpBridgeSockets('TCP socket destroy during will-quit (ignored)');
    meshtasticDesktopBackend?.dispose();
    destroyRegisteredUdpBridgeSocketsRef?.('UDP socket destroy during will-quit (ignored)');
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
