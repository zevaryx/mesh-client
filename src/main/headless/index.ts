/**
 * Headless server entry point: serves the renderer to a browser and runs ported main-process
 * handlers under plain Node (no Electron). Built by `scripts/build-headless.mjs` with
 * `electron` aliased to `./electronShim`. See docs/development/headless-webui.md.
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  app,
  type BrowserWindow as ElectronBrowserWindow,
  ipcMain,
  type IpcMainInvokeEvent,
  net,
  type WebContents as ElectronWebContents,
} from 'electron';

import {
  WEB_BRIDGE_DATA_CHANGED_EVENT,
  WEB_BRIDGE_LINK_CHANGED_EVENT,
  WEB_BRIDGE_LINK_STATE,
  type WebBridgeDataChange,
  type WebBridgeLinkChange,
} from '../../shared/webBridgeDataSync';
import {
  closeDatabase,
  getDatabase,
  initDatabase,
  isDatabaseSchemaTooNewError,
  isDatabaseSchemaUpgradeDeclinedError,
} from '../database';
import { finishDbIpcHandler, finishDbIpcReadHandler, getDbForIpc } from '../db-ipc-lifecycle';
import { MESH_CLIENT_ACCEPT_SCHEMA_UPGRADE_ENV } from '../fatal-startup-dialog';
import { gattSidecarProxy } from '../gatt-sidecar-proxy';
import { validateHttpHost } from '../httpHostValidation';
import { notifyAiStatusForCleanup, registerAiHandlers, stopAiForCleanup } from '../ipc/ai-handlers';
import { registerAppDataCleanupIpcHandlers } from '../ipc/app-data-cleanup-handlers';
import { registerAppSettingsIpcHandlers } from '../ipc/app-settings-handlers';
import { registerBeaconIpcHandlers } from '../ipc/beacon-handlers';
import { registerChatContentIpcHandlers } from '../ipc/chat-content-handlers';
import { registerChatOutboxIpcHandlers } from '../ipc/chat-outbox-handlers';
import { registerConnectionPreflightIpcHandlers } from '../ipc/connection-preflight-handlers';
import {
  registerIdentityHydrationIpc,
  registerMeshcoreDbIpcHandlers,
} from '../ipc/db-meshcore-handlers';
import { registerMeshtasticDbIpcHandlers } from '../ipc/db-meshtastic-handlers';
import { registerDeviceBackupHandlers } from '../ipc/device-backup-handlers';
import {
  clearRegisteredElevationCache,
  registerElevationIpcHandlers,
} from '../ipc/elevation-handlers';
import { registerEnvironmentTelemetryIpcHandlers } from '../ipc/environment-telemetry-handlers';
import { registerFileDialogIpcHandlers } from '../ipc/file-dialog-handlers';
import { registerFlasherHandlers } from '../ipc/flasher-handlers';
import { registerGattIpcHandlers } from '../ipc/gatt-handlers';
import { registerGeoIpcHandlers } from '../ipc/geo-handlers';
import { registerGpsIpcHandlers } from '../ipc/gps-handlers';
import { registerHttpBridgeIpcHandlers, stopHttpBridgePolling } from '../ipc/http-bridge';
import { registerIncidentIpcHandlers } from '../ipc/incident-handlers';
import { combineTaps, createSharedLinkTap, type SharedLinkTap } from '../ipc/linkSharing';
import { registerLogIpcHandlers } from '../ipc/log-handlers';
import { registerMapOverlayIpcHandlers } from '../ipc/map-overlay-handlers';
import { registerMeshProfileHandlers } from '../ipc/mesh-profile-handlers';
import { registerMeshcomDbIpcHandlers } from '../ipc/meshcom-db-handlers';
import { sendMeshtasticBackendCaughtUp } from '../ipc/meshtastic-backend-push';
import { type MqttIpcHandle, registerMqttIpcHandlers } from '../ipc/mqtt-handlers';
import { registerMtMcIdentityDbIpcHandlers } from '../ipc/mt-mc-identity-db-handlers';
import { registerNotificationSoundHandlers } from '../ipc/notification-sound-handlers';
import { registerOfflineMapsIpcHandlers } from '../ipc/offline-maps-handlers';
import { registerReachCheckIpcHandlers } from '../ipc/reach-check-handlers';
import { registerReticulumDbIpcHandlers } from '../ipc/reticulum-db-handlers';
import {
  IDLE_RETICULUM_STATUS,
  registerReticulumIpcHandlers,
  wireReticulumSidecarBridge,
} from '../ipc/reticulum-handlers';
import { registerReticulumIdentityIpcHandlers } from '../ipc/reticulum-identity-handlers';
import { registerRrcDbIpcHandlers } from '../ipc/rrc-db-handlers';
import { registerScheduledBroadcastIpcHandlers } from '../ipc/scheduled-broadcast-handlers';
import { registerSecureSecretsIpcHandlers } from '../ipc/secure-secrets-handlers';
import { registerServiceAnnouncementIpcHandlers } from '../ipc/service-announcement-handlers';
import { registerTakIpcHandlers } from '../ipc/tak-handlers';
import { destroyRegisteredTcpBridgeSockets, registerTcpBridgeIpcHandlers } from '../ipc/tcp-bridge';
import { registerTeamRosterIpcHandlers } from '../ipc/team-roster-handlers';
import { registerTranslationHandlers } from '../ipc/translation-handlers';
import { destroyRegisteredUdpBridgeSockets, registerUdpBridgeIpcHandlers } from '../ipc/udp-bridge';
import { registerWardriveHandlers } from '../ipc/wardrive-handlers';
import { registerWeatherIpcHandlers } from '../ipc/weather-handlers';
import { initLogFile, patchMainConsole, setMainWindow } from '../log-service';
import { clearMecpReceivedLog } from '../mecp-received-log';
import { MeshcoreMqttAdapter } from '../meshcore-mqtt-adapter';
import { MeshcoreMqttPool } from '../meshcore-mqtt-pool';
import { attachMeshtasticGattTap } from '../meshtastic-backend/gattTap';
import type { MeshtasticBackendHandle } from '../meshtastic-backend/hostProtocol';
import { startInProcessMeshtasticBackend } from '../meshtastic-backend/inProcessHost';
import { withMeshtasticLinkKeeper } from '../meshtastic-backend/keptLink';
import { mainMeshtasticLinkKeeperDeps } from '../meshtastic-backend/mainLinks';
import { mainMeshtasticBackendPersistDb } from '../meshtastic-backend/mainPersist';
import { createMeshtasticMqttBackground } from '../meshtastic-backend/mqttRecords';
import { createMeshtasticBackendPersist } from '../meshtastic-backend/persist';
import { MeshtasticFeedPool } from '../meshtastic-mqtt-feed-pool';
import { MQTTManager } from '../mqtt-manager';
import { createMeshTilesProtocolHandler } from '../offline-maps/protocol';
import { createTileCache, type TileCache } from '../offline-maps/tile-cache';
import { ReticulumSidecarManager } from '../reticulum-sidecar-manager';
import { errorMessageText, sanitizeLogMessage } from '../sanitize-log-message';
import { createTakServerHost, IDLE_TAK_STATUS, validateTakSettings } from '../tak/tak-server-host';
import { configureUpdaterRuntime, initUpdater } from '../updater';
import { assertIpcSender } from '../validate-ipc-sender';
import { createWeatherProtocolHandler } from '../weather/weather-protocol';
import { formatHeadlessAccessUrl, HeadlessConfigError, resolveHeadlessConfig } from './config';
import {
  BrowserWindow,
  configureHeadlessApp,
  configureHeadlessSafeStorage,
  headlessProtocolHandler,
} from './electronShim';
import { registerHeadlessAppHandlers } from './headlessAppHandlers';
import { headlessIpcRegistry } from './ipcRegistry';
import { type MeshcoreBackgroundHost, startMeshcoreBackground } from './meshcoreBackgroundHost';
import { createMqttConnectionReuse } from './mqttConnectionReuse';
import {
  registerSerialBridgeIpcHandlers,
  type SerialBridge,
  type SerialLinkProtocol,
} from './serialBridge';
import { openSerialDevice } from './serialDevice';
import { listSerialPorts } from './serialPorts';
import { createHeadlessWebServer } from './webServer';

// Resolves to the headless shim at bundle time (scripts/build-headless.mjs aliases `electron`).

declare const __MESH_CLIENT_APP_VERSION__: string | undefined;

let headlessWindow: BrowserWindow | null = null;
const pushTarget = (): BrowserWindow | null =>
  headlessWindow && !headlessWindow.isDestroyed() ? headlessWindow : null;

const mqttManager = new MQTTManager();
/** Publish-only Meshtastic uplink feeds, beside the primary broker. */
const meshtasticFeedPool = new MeshtasticFeedPool();
/** MeshCore chat broker plus analyzer feeds. */
const meshcoreMqttPool = new MeshcoreMqttPool();
// MeshCom MQTT shares the MeshCore adapter class (desktop parity, `index.ts`).
const meshcomMqttAdapter = new MeshcoreMqttAdapter('meshcom');
const takServerHost = createTakServerHost({ getMainWindow: pushTarget });

let reticulumSidecarManager: ReticulumSidecarManager | null = null;
/** Server-side serial ports (set when handlers register). */
let serialBridge: SerialBridge | null = null;
/** Set once on SIGINT / SIGTERM; BLE handlers refuse new work after it. */
let shuttingDown = false;

/** Same lazy creation as the Electron app (the sidecar binary is spawned on reticulum:start). */
function ensureReticulumSidecarManager(): ReticulumSidecarManager {
  if (!reticulumSidecarManager) {
    reticulumSidecarManager = new ReticulumSidecarManager();
    wireReticulumSidecarBridge(reticulumSidecarManager, pushTarget);
  }
  return reticulumSidecarManager;
}

/**
 * Meshtastic background ingest (in-process): stores TCP chat, nodes, positions and telemetry
 * while no browser tab owns the
 * radio link, then tells the tab that takes the link back to reload. `null` when disabled.
 */
let meshtasticBackend: MeshtasticBackendHandle | null = null;
/** Background-ingest sink (RF and MQTT records) on the server's database. */
const persistMeshtasticBackendRecord = createMeshtasticBackendPersist(
  mainMeshtasticBackendPersistDb(),
);
/** MeshCore background session (TCP / serial companion while no tab is open); `null` when off. */
let meshcoreBackground: MeshcoreBackgroundHost | null = null;
/** Browser tabs connected right now (bridge sessions). */
let attachedTabs = 0;
/** Map tile cache under the data dir (same layout as the desktop app's userData). */
let tileCache: TileCache | null = null;
/** Stops the translation worker on shutdown (set when handlers register). */
let disposeTranslation: (() => void) | null = null;
/** Cancels AI summaries and model downloads on shutdown (set when handlers register). */
let disposeAi: (() => void) | null = null;

function startMeshtasticBackend(): MeshtasticBackendHandle {
  const ingest = startInProcessMeshtasticBackend({
    persist: (record) => {
      persistMeshtasticBackendRecord(record);
    },
    onCaughtUp: (count) => {
      console.debug(`[headless] Meshtastic: ${count} record(s) stored while no tab was attached`);
      sendMeshtasticBackendCaughtUp(pushTarget(), { count });
    },
  });
  // Reconnects TCP / HTTP / serial to the last radio a tab used, e.g. after a server restart.
  return withMeshtasticLinkKeeper(
    ingest,
    mainMeshtasticLinkKeeperDeps(openSerialFromMain('meshtastic')),
  );
}

/** Link keepers reopen a serial port through the bridge (registered with the handlers). */
const openSerialFromMain =
  (protocol: SerialLinkProtocol) =>
  (portId: string, baudRate: number): Promise<void> =>
    serialBridge
      ? serialBridge.openFromMain(portId, baudRate, protocol)
      : Promise.reject(new Error('serial bridge not registered'));

function startHeadlessMeshcoreBackground(): MeshcoreBackgroundHost {
  return startMeshcoreBackground({
    onCaughtUp: (count) => {
      console.debug(`[headless] MeshCore: ${count} message(s) stored while no tab was attached`);
      const change: WebBridgeDataChange = { protocol: 'meshcore', kind: 'messages' };
      pushTarget()?.webContents.send(WEB_BRIDGE_DATA_CHANGED_EVENT, change);
    },
    connectSerial: openSerialFromMain('meshcore'),
  });
}

/**
 * Shared viewing: tabs join an open radio link (TCP or HTTP) instead of reconnecting it, and every
 * tab follows a connect or a user's disconnect (`ipc/linkSharing.ts`, `shared/webBridgeDataSync.ts`).
 */
const sessionOfTab = (event: { sender: unknown }): number | null => {
  const id = (event.sender as { id?: unknown }).id;
  return typeof id === 'number' ? id : null;
};
const announceLink = (change: WebBridgeLinkChange): void => {
  pushTarget()?.webContents.send(WEB_BRIDGE_LINK_CHANGED_EVENT, change);
};
/** Every shared tap, so `headless:linkState` can list the open links. */
const sharedLinkTaps: { protocol: 'meshtastic' | 'meshcore'; tap: SharedLinkTap }[] = [];
const sharedLinkTap = (protocol: 'meshtastic' | 'meshcore', transport: 'tcp' | 'http') => {
  const tap = createSharedLinkTap({
    protocol,
    transport,
    sessionOf: sessionOfTab,
    announce: (p, change) => {
      announceLink({ protocol: p, ...change });
    },
    broadcast: (frame) => {
      pushTarget()?.webContents.send(`${protocol}:tcp-data`, frame);
    },
  });
  sharedLinkTaps.push({ protocol, tap });
  return tap;
};

let mqttIpc: MqttIpcHandle | null = null;

/** Register every handler module that runs headless. Grow this list as modules are ported. */
async function registerHeadlessHandlers(window: BrowserWindow): Promise<void> {
  headlessWindow = window;
  registerHeadlessAppHandlers();
  registerSecureSecretsIpcHandlers({ getDatabase });
  registerAppSettingsIpcHandlers({ getDatabase });
  registerMeshtasticDbIpcHandlers();
  registerMeshcoreDbIpcHandlers();
  const hydrationReady = registerIdentityHydrationIpc();
  registerIncidentIpcHandlers();
  registerChatOutboxIpcHandlers();
  // Same injected guard and database lifecycle as the desktop's sibling bundles get.
  const dbDeps = { ipcMain, assertIpcSender, getDbForIpc, finishDbIpcHandler };
  registerReticulumDbIpcHandlers(dbDeps);
  registerRrcDbIpcHandlers({ ipcMain });
  registerEnvironmentTelemetryIpcHandlers({ ...dbDeps, finishDbIpcReadHandler });
  registerMtMcIdentityDbIpcHandlers({
    ...dbDeps,
    assertIpcSender: (event, channel) => {
      assertIpcSender(event as IpcMainInvokeEvent, channel);
    },
  });
  registerMeshProfileHandlers({
    ipcMain,
    assertIpcSender: (event, channel) => {
      assertIpcSender(event as IpcMainInvokeEvent, channel);
    },
    getDatabase,
    finishDbIpcHandler,
  });
  registerScheduledBroadcastIpcHandlers();
  registerTeamRosterIpcHandlers({ ipcMain, assertIpcSender, getDatabase });
  registerMeshcomDbIpcHandlers(dbDeps);
  // These modules type the window as Electron's but only push events through `webContents.send`,
  // which the headless window provides; one cast for them.
  const electronWindow = () => pushTarget() as unknown as ElectronBrowserWindow | null;
  // MeshCom EXTUDP: the server is the UDP peer the radio talks to (as the desktop app is).
  registerUdpBridgeIpcHandlers({
    getMainWindow: electronWindow,
    validateHost: validateHttpHost,
    assertIpcSender,
  });
  // Internet weather (forecast / radar frames) and terrain elevation, fetched by the server.
  registerWeatherIpcHandlers({ getAppVersion: () => app.getVersion() });
  registerElevationIpcHandlers({
    getAppVersion: () => app.getVersion(),
    userDataPath: app.getPath('userData'),
    getMainWindow: electronWindow,
    isOnline: () => net.isOnline(),
  });
  // Reachability checks and connection preflight run from the server, where the radio links are.
  registerReachCheckIpcHandlers({ ipcMain, assertIpcSender, isPackaged: app.isPackaged });
  registerConnectionPreflightIpcHandlers({
    ipcMain,
    assertIpcSender,
    probeBleAdapter: () => gattSidecarProxy.adapterAvailability(),
  });
  // Device backup and wardrive exports go through the shim's dialogs (browser upload / download).
  registerDeviceBackupHandlers(ipcMain);
  registerWardriveHandlers(ipcMain, {
    getDatabase: () => {
      const db = getDbForIpc('wardrive:start');
      if (!db) throw new Error('Database not ready');
      return db;
    },
    getMainWindow: electronWindow,
    assertIpcSender,
  });
  // App → Support storage cleanup of the server's data directory (no Electron session or crash dumps).
  registerAppDataCleanupIpcHandlers({
    ipcMain,
    assertIpcSender,
    cleanup: {
      getUserDataPath: () => app.getPath('userData'),
      stopAiHelpers: stopAiForCleanup,
      notifyAiChanged: notifyAiStatusForCleanup,
      clearElevationCache: clearRegisteredElevationCache,
      clearMecpAuditLog: clearMecpReceivedLog,
    },
  });
  // GPX / KML overlay import: the shim's file dialog asks the calling browser for the file.
  registerMapOverlayIpcHandlers(electronWindow);
  registerTcpBridgeIpcHandlers({
    getMainWindow: pushTarget,
    validateHost: validateHttpHost,
    assertIpcSender,
    meshtasticTap: combineTaps(meshtasticBackend?.taps.tcp, sharedLinkTap('meshtastic', 'tcp')),
    meshcoreTap: combineTaps(meshcoreBackground?.taps.tcp, sharedLinkTap('meshcore', 'tcp')),
  });
  registerHttpBridgeIpcHandlers({
    getMainWindow: pushTarget,
    meshtasticTap: combineTaps(meshtasticBackend?.taps.http, sharedLinkTap('meshtastic', 'http')),
  });
  mqttIpc = registerMqttIpcHandlers({
    mqttManager,
    meshtasticFeedPool,
    meshcoreMqttPool,
    meshcomMqttAdapter,
    getMainWindow: pushTarget,
    getTakServerManager: () => takServerHost.get(),
    // Every tab auto-connects MQTT on open; keep a matching live connection instead of bouncing it.
    keepLiveConnection: createMqttConnectionReuse(),
    // MQTT chat / nodes are stored here while no tab is open (the tabs store them otherwise).
    ...(meshtasticBackend
      ? {
          meshtasticBackground: createMeshtasticMqttBackground({
            isRendererPresent: () => attachedTabs > 0,
            persist: (record) => {
              persistMeshtasticBackendRecord(record);
            },
            ...(meshtasticBackend.channelIdentity
              ? { channelIdentity: meshtasticBackend.channelIdentity }
              : {}),
          }),
        }
      : {}),
  });
  registerTakIpcHandlers({
    idleTakStatus: IDLE_TAK_STATUS,
    ensureTakServerManager: () => takServerHost.ensure(),
    getTakServerManager: () => takServerHost.get(),
    validateTakSettings,
  });
  // Server location (OS / IP geolocation), not the viewer's: the server is the station.
  registerGpsIpcHandlers();
  registerServiceAnnouncementIpcHandlers({ ipcMain });
  registerLogIpcHandlers();
  registerChatContentIpcHandlers();
  registerGeoIpcHandlers({ assertIpcSender });
  registerBeaconIpcHandlers({ ipcMain, assertIpcSender });
  registerNotificationSoundHandlers();
  registerFlasherHandlers();
  // Region downloads fill the cache the web server's /tiles route reads.
  registerOfflineMapsIpcHandlers(
    () => pushTarget() as unknown as ElectronBrowserWindow | null,
    () => tileCache,
  );
  // AI conversation summaries: endpoints and model downloads run on the server, offline models in
  // the browser (served at /ai-models/…). Status and summary events go to every tab; each tab
  // only follows the request ids it sent.
  disposeAi = registerAiHandlers({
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
    getWebContents: () => pushTarget()?.webContents as unknown as ElectronWebContents | undefined,
  });
  disposeTranslation = registerTranslationHandlers({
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
      pushTarget()?.webContents.send('translation:packProgress', progress);
    },
  });
  // Typed against Electron's BrowserWindow (the dialog parent). At runtime `electron` is the shim,
  // whose dialogs ignore the parent and serve the calling browser instead; one cast, here.
  registerFileDialogIpcHandlers({
    getMainWindow: () => pushTarget() as unknown as ElectronBrowserWindow | null,
  });
  // LoRa BLE through the sidecar GATT central (btleplug). Linux hosts only: the container needs
  // the host's BlueZ over the system D-Bus (docs/development/headless-webui.md#bluetooth).
  // Serial ports on the server, opened through the browser's navigator.serial polyfill.
  serialBridge = registerSerialBridgeIpcHandlers({
    listPorts: () => listSerialPorts(process.platform),
    openDevice: (devicePath, baudRate) => openSerialDevice(devicePath, baudRate),
    taps: {
      ...(meshtasticBackend ? { meshtastic: meshtasticBackend.taps.serial } : {}),
      ...(meshcoreBackground ? { meshcore: meshcoreBackground.taps.serial } : {}),
    },
    announce: announceLink,
  });
  // The links open right now, for a tab opened later (another browser) to join.
  ipcMain.handle(WEB_BRIDGE_LINK_STATE, (event): WebBridgeLinkChange[] => {
    assertIpcSender(event, WEB_BRIDGE_LINK_STATE);
    return [
      ...sharedLinkTaps.flatMap(({ protocol, tap }) => {
        const open = tap.current();
        return open ? [{ protocol, ...open }] : [];
      }),
      ...(serialBridge?.openLinks() ?? []),
    ];
  });
  registerGattIpcHandlers({
    getMainWindow: pushTarget,
    isQuitting: () => shuttingDown,
    ensureSidecar: ensureReticulumSidecarManager,
  });
  // The background ingest also stores what the Meshtastic BLE session receives.
  if (meshtasticBackend) attachMeshtasticGattTap(gattSidecarProxy, meshtasticBackend.taps.ble);
  registerReticulumIpcHandlers({
    idleStatus: IDLE_RETICULUM_STATUS,
    ensureManager: ensureReticulumSidecarManager,
    getManager: () => reticulumSidecarManager,
    getMainWindow: pushTarget,
  });
  registerReticulumIdentityIpcHandlers({ ipcMain });
  // Reports new releases; container images update by pulling a new image.
  configureUpdaterRuntime({ getDatabase, assertIpcSender });
  initUpdater(window, { releaseCheckOnly: true });
  await hydrationReady;
}

async function main(): Promise<void> {
  let config;
  try {
    config = resolveHeadlessConfig(process.env, __dirname);
  } catch (err) {
    if (err instanceof HeadlessConfigError) {
      console.error(`mcL9008 [headless] ${err.message}`);
      process.exit(2);
    }
    throw err;
  }

  fs.mkdirSync(config.dataDir, { recursive: true });
  configureHeadlessApp({
    dataDir: config.dataDir,
    version:
      typeof __MESH_CLIENT_APP_VERSION__ === 'string' ? __MESH_CLIENT_APP_VERSION__ : '0.0.0',
    // dist-headless/.. — resources/reticulum-sidecar/<binary> is resolved under it.
    appPath: path.resolve(__dirname, '..'),
  });
  // Same log file as the desktop app (<data dir>/mesh-client.log), so the Log panel works.
  // console.* still echoes to stdout for `docker logs`.
  patchMainConsole();
  initLogFile();

  configureHeadlessSafeStorage(config.secretKey);
  if (config.secretKey === null) {
    console.warn(
      'mcL9009 [headless] no MESH_CLIENT_SECRET_KEY_FILE / MESH_CLIENT_SECRET_KEY — saved credentials ' +
        'stay in memory and are lost on restart',
    );
  } else {
    console.debug(`[headless] secret storage key from ${config.secretKeySource ?? 'unknown'}`);
  }

  try {
    initDatabase();
  } catch (err) {
    // Failure point: the DB is never half-migrated — initDatabase refuses an upgrade it cannot
    // confirm and closes the handle. Exit non-zero so the container restarts visibly.
    if (isDatabaseSchemaUpgradeDeclinedError(err)) {
      console.error(
        `mcL9010 [headless] database needs an irreversible schema upgrade; back up ${sanitizeLogMessage(config.dataDir)} ` +
          `and restart with ${MESH_CLIENT_ACCEPT_SCHEMA_UPGRADE_ENV}=1`,
      );
      process.exit(2);
    }
    if (isDatabaseSchemaTooNewError(err)) {
      console.error(
        'mcL9011 [headless] database was written by a newer Mesh Client; run that version or restore a backup',
      );
      process.exit(2);
    }
    throw err;
  }

  if (!fs.existsSync(`${config.rendererDir}/index.html`)) {
    console.error(
      `mcL9012 [headless] renderer build not found at ${sanitizeLogMessage(config.rendererDir)} ` +
        '(run pnpm run build:renderer or set MESH_CLIENT_RENDERER_DIR)',
    );
    process.exit(2);
  }

  if (config.meshtasticBackgroundIngest) meshtasticBackend = startMeshtasticBackend();
  if (config.meshcoreBackgroundIngest) meshcoreBackground = startHeadlessMeshcoreBackground();
  tileCache = createTileCache(config.dataDir);
  const server = createHeadlessWebServer({
    registry: headlessIpcRegistry,
    rendererDir: config.rendererDir,
    bridgeScriptFile: config.bridgeScriptFile,
    token: config.token,
    host: config.host,
    port: config.port,
    maxUploadBytes: config.maxUploadBytes,
    maxSessions: config.maxSessions,
    trustProxy: config.trustProxy,
    allowedHosts: config.allowedHosts,
    // The desktop `mesh-tiles:` handler: cached tile, else fetched from the basemap and cached.
    // Offline AI model files: the `mesh-ai:` handler `registerAiHandlers` registers.
    aiModelHandler: (request) =>
      headlessProtocolHandler('mesh-ai')?.(request) ??
      Promise.resolve(new Response(null, { status: 404 })),
    // Weather radar tiles (`mesh-weather:` on the desktop), under the same tile cookie.
    weatherHandler: createWeatherProtocolHandler({ getAppVersion: () => app.getVersion() }),
    tileHandler: createMeshTilesProtocolHandler({
      cache: tileCache,
      getAppVersion: () => app.getVersion(),
    }),
    onSessionCountChange: (count) => {
      attachedTabs = count;
      meshtasticBackend?.setRendererPresent(count > 0);
      meshcoreBackground?.setRendererPresent(count > 0);
    },
  });
  const window = new BrowserWindow(server.broadcast);
  setMainWindow(window as unknown as ElectronBrowserWindow);
  // Resolves once the sibling-loaded handlers (identity hydration) are in place, before any tab.
  await registerHeadlessHandlers(window);
  // Same restore as the Electron app: TAK server / remote relay when saved with auto-start.
  takServerHost.autoStartFromSavedSettings();

  const address = await server.listen();
  if (config.token === null) {
    console.warn(
      'mcL9013 [headless] MESH_CLIENT_WEB_AUTH=off — anyone who can reach this port has control',
    );
  }
  console.debug(
    `[headless] ${headlessIpcRegistry.invokeChannels().length} IPC channels available; ` +
      `data dir ${sanitizeLogMessage(config.dataDir)}`,
  );
  // log-injection-ok token is generated or operator-supplied config, printed once by design
  console.debug(`[headless] open ${formatHeadlessAccessUrl(config, address.port)}`);

  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.debug(`[headless] ${signal} — shutting down`);
    window.destroy();
    destroyRegisteredTcpBridgeSockets('headless shutdown');
    destroyRegisteredUdpBridgeSockets('headless shutdown');
    meshtasticBackend?.dispose();
    meshcoreBackground?.dispose();
    disposeTranslation?.();
    disposeAi?.();
    stopHttpBridgePolling();
    serialBridge?.closeAll();
    mqttManager.disconnect();
    mqttIpc?.flushNodeUpdates();
    meshtasticFeedPool.disconnect();
    meshcoreMqttPool.disconnect();
    meshcomMqttAdapter.disconnect();
    takServerHost.get()?.stop();
    takServerHost.get()?.stopRemote();
    gattSidecarProxy.setQuitting();
    gattSidecarProxy.setRnodeBondRecoveryExclusive(false);
    void server.close().then(async () => {
      // Drop LoRa BLE links before the sidecar that holds them stops (as the desktop quit does).
      try {
        await gattSidecarProxy.disconnectAll();
      } catch (err) {
        console.warn(
          'mcL9014 [headless] GATT disconnect failed:',
          sanitizeLogMessage(errorMessageText(err)),
        );
      }
      // Stop the Reticulum sidecar (it owns its own files) before closing SQLite. A failed
      // stop is logged, not fatal: the process is exiting and the sidecar is our child.
      try {
        await reticulumSidecarManager?.stop({ forQuit: true });
      } catch (err) {
        console.warn(
          'mcL9015 [headless] reticulum sidecar stop failed:',
          sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
        );
      }
      // After the server stops accepting invokes, so no handler races the close.
      closeDatabase();
      process.exit(0);
    });
  };
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
}

main().catch((err: unknown) => {
  console.error(
    'mcL9016 [headless] fatal:',
    sanitizeLogMessage(err instanceof Error ? (err.stack ?? err.message) : String(err)),
  );
  process.exit(1);
});
