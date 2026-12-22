/**
 * Meshtastic HTTP bridge IPC (`http:*`) and host-link probes (`hostLink:*`).
 *
 * `../http-bridge.ts` polls a Wi-Fi radio's `/api/v1/fromradio`; this pushes its frames as
 * `http:data` and tells the headless link tap about them. Moved from `src/main/index.ts`; registered by the Electron main process and the headless server, which
 * differ only in the push target passed as `getMainWindow`.
 */
import { ipcMain, type IpcMainInvokeEvent } from 'electron';

import { probeHttpRttMs, probeTcpRttMs } from '../host-link-rtt';
import {
  createMeshtasticHttpBridge,
  httpPreflight,
  type MeshtasticHttpBridge,
} from '../http-bridge';
import { validateHttpHost } from '../httpHostValidation';
import { snapshotLiveSessionMeter } from '../live-session-meter';
import { logDeviceConnection, sanitizeLogMessage } from '../log-service';
import type { MeshtasticLinkOrigin } from '../meshtastic-backend/linkTarget';
import type { RendererPushTarget } from '../rendererPushTarget';
import { assertIpcSender, validateIpcSender } from '../validate-ipc-sender';
import type { TcpBridgeTap } from './tcp-bridge';

/** Max Meshtastic HTTP toRadio payload (aligned with meshcore:tcp-write cap). */
const HTTP_WRITE_TO_RADIO_MAX_BYTES = 256 * 1024;

export interface HttpBridgeIpcDeps {
  getMainWindow: () => RendererPushTarget | null;
  /** Meshtastic background ingest: sees each polled FromRadio (same shape as `TcpBridgeTap`). */
  meshtasticTap?: TcpBridgeTap | undefined;
}

/** Background-ingest tap of the registered bridge (one per process, like the bridge). */
let httpTap: TcpBridgeTap | undefined;
let startMeshtasticHttpFromMain: ((host: string, tls: boolean) => Promise<void>) | null = null;

/** Start the Meshtastic HTTP link from the main process (background-ingest link keeper). */
export function connectMeshtasticHttpFromMain(host: string, tls: boolean): Promise<void> {
  if (!startMeshtasticHttpFromMain) {
    return Promise.reject(new Error('http bridge not registered'));
  }
  return startMeshtasticHttpFromMain(host, tls);
}

let httpBridge: MeshtasticHttpBridge | null = null;

/** Stop polling the radio (quit, headless shutdown), telling the tap the link is gone. */
export function stopHttpBridgePolling(): void {
  if (httpBridge?.disconnect()) httpTap?.onClose();
}

function normalizeHttpWritePayload(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) {
    if (data.length > HTTP_WRITE_TO_RADIO_MAX_BYTES) {
      throw new Error(
        `http:write: invalid or oversized payload (max ${HTTP_WRITE_TO_RADIO_MAX_BYTES} bytes)`,
      );
    }
    return data;
  }
  if (ArrayBuffer.isView(data)) {
    const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (view.length > HTTP_WRITE_TO_RADIO_MAX_BYTES) {
      throw new Error(
        `http:write: invalid or oversized payload (max ${HTTP_WRITE_TO_RADIO_MAX_BYTES} bytes)`,
      );
    }
    return view;
  }
  if (!Array.isArray(data) || data.length > HTTP_WRITE_TO_RADIO_MAX_BYTES) {
    throw new Error(
      `http:write: invalid or oversized payload (max ${HTTP_WRITE_TO_RADIO_MAX_BYTES} bytes)`,
    );
  }
  if (!data.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    throw new Error('http:write: byte values must be integers 0-255');
  }
  return new Uint8Array(data);
}

/** Register `http:*` and `hostLink:*`. Channel name literals keep check:ipc-contract aligned. */
export function registerHttpBridgeIpcHandlers(deps: HttpBridgeIpcDeps): void {
  httpTap = deps.meshtasticTap;
  const bridge = createMeshtasticHttpBridge({
    onData: (data) => {
      httpTap?.onData(data);
      const win = deps.getMainWindow();
      if (win && !win.isDestroyed?.() && !win.webContents.isDestroyed?.()) {
        win.webContents.send('http:data', data);
      }
    },
    onOversizedResponse: () => {
      console.error(
        'mcL0137 [IPC] http:connect: fromradio response exceeded size cap, disconnecting',
      );
      httpTap?.onClose(true);
    },
  });
  httpBridge = bridge;

  /** Write to the radio; the bridge drops the link when a write fails, so tell the tap. */
  const writeToRadio = async (bytes: Uint8Array): Promise<void> => {
    const wasConnected = bridge.isConnected();
    try {
      await bridge.write(bytes);
    } catch (err) {
      if (wasConnected && !bridge.isConnected()) httpTap?.onClose(true);
      throw err;
    }
  };

  ipcMain.handle('http:preflight', async (event, host: unknown, tls: unknown) => {
    if (!validateIpcSender(event)) throw new Error('http:preflight: unauthorized sender');
    validateHttpHost(host);
    if (typeof tls !== 'boolean') {
      throw new Error('Invalid tls');
    }
    await httpPreflight(host, tls);
  });

  ipcMain.handle('hostLink:probeHttpRtt', async (event, host: unknown, tls: unknown) => {
    assertIpcSender(event, 'hostLink:probeHttpRtt');
    validateHttpHost(host);
    if (typeof tls !== 'boolean') {
      throw new Error('Invalid tls');
    }
    return probeHttpRttMs(host, tls);
  });

  ipcMain.handle('hostLink:probeTcpRtt', async (event, host: unknown, port: unknown) => {
    assertIpcSender(event, 'hostLink:probeTcpRtt');
    validateHttpHost(host);
    if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
      throw new Error('Invalid port');
    }
    return probeTcpRttMs(host, port as number);
  });

  ipcMain.handle('hostLink:getSessionMeter', (event, protocol: unknown) => {
    assertIpcSender(event, 'hostLink:getSessionMeter');
    if (protocol !== 'meshtastic' && protocol !== 'meshcore' && protocol !== 'meshcom') {
      throw new Error('Invalid protocol');
    }
    return snapshotLiveSessionMeter(protocol);
  });

  /** Preflight, then poll `fromradio` until replaced or disconnected. */
  let linkGeneration = 0;
  const startHttpLink = async (
    host: string,
    tls: boolean,
    opener: IpcMainInvokeEvent | 'backend',
  ): Promise<void> => {
    const origin: MeshtasticLinkOrigin = opener === 'backend' ? 'backend' : 'renderer';
    const generation = ++linkGeneration;
    stopHttpBridgePolling();
    const authority = await bridge.connect(host, tls);
    // Replaced by a newer connect (or disconnected) during the preflight.
    if (!authority) return;
    httpTap?.onOpen(
      (bytes) => {
        if (generation !== linkGeneration || !bridge.isConnected()) return;
        writeToRadio(bytes).catch((err: unknown) => {
          console.debug(
            '[IPC] http background-ingest write failed:',
            sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
          );
        });
      },
      {
        origin,
        target: { kind: 'http', host, tls },
        ...(opener === 'backend' ? {} : { event: opener }),
      },
    );
    logDeviceConnection(
      `transport=http stack=meshtastic host=${sanitizeLogMessage(authority)} tls=${tls}`,
      'meshtastic',
    );
  };
  startMeshtasticHttpFromMain = (host, tls) => startHttpLink(host, tls, 'backend');

  ipcMain.handle('http:connect', async (event, host: unknown, tls: unknown) => {
    if (!validateIpcSender(event)) throw new Error('http:connect: unauthorized sender');
    validateHttpHost(host);
    if (typeof tls !== 'boolean') {
      throw new Error('Invalid tls');
    }
    if (bridge.isConnected() && httpTap?.join?.(event, { kind: 'http', host, tls })) return;
    await startHttpLink(host, tls, event);
  });

  ipcMain.handle('http:write', async (event, data: unknown) => {
    assertIpcSender(event, 'http:write');
    const bytes = normalizeHttpWritePayload(data);
    await writeToRadio(bytes);
  });

  ipcMain.handle('http:disconnect', (event) => {
    assertIpcSender(event, 'http:disconnect');
    if (bridge.isConnected() && httpTap?.keepOnDisconnect?.(event)) return;
    // Always reaches the bridge: a disconnect also cancels a connect still in its preflight.
    const hadLink = bridge.disconnect();
    if (hadLink) {
      console.debug('[IPC] http:disconnect');
      httpTap?.onClose();
    }
    // An explicit renderer disconnect: stop any background reconnect.
    httpTap?.onUserDisconnect?.(hadLink);
  });
}
