/**
 * Server-side serial for the headless web UI (`serial:*`, see `shared/webSerialBridge.ts`). The
 * browser's `navigator.serial` polyfill opens ports here; the renderer's Web Serial code runs
 * unchanged on top.
 *
 * Shared viewing: a port is opened once. Another tab opening the same port joins the open link
 * (its baud rate is ignored); every tab on the link gets the radio's bytes and can write. Like the
 * TCP links, the port stays open when tabs close (a tab that comes back joins it again); it closes
 * when the last tab on it disconnects (`serial:close`). The protocol is not known up front: the first
 * write decides it. MeshCore frames start with `<`, and MeshCore has no request ids, so its
 * commands then go through {@link MeshcoreTcpMux} (one at a time, replies to the asking tab only,
 * pushes to all). Anything else (Meshtastic) passes through.
 *
 * Background (no tab open): once the protocol is known, the link is handed to that protocol's
 * tap (`deps.taps`, the background ingest behind the link keeper) like the TCP bridge's links;
 * the keeper reopens a port it lost with {@link SerialBridge.openFromMain}. Open links are
 * announced to the tabs and listed by {@link SerialBridge.openLinks} so a tab opened later joins.
 *
 * Only ports the server lists can be opened, so a token holder cannot open arbitrary files.
 * Failure behavior: an open failure rejects to the caller; an unplugged device pushes
 * `serial:closed` to its tabs and drops the link; a write failure rejects to the writer.
 */
import { ipcMain, type IpcMainInvokeEvent } from 'electron';

import type { WebBridgeLinkChange } from '../../shared/webBridgeDataSync';
import {
  WEB_SERIAL_BAUD_RATES,
  WEB_SERIAL_CLOSE,
  WEB_SERIAL_CLOSED_EVENT,
  WEB_SERIAL_DATA_EVENT,
  WEB_SERIAL_LIST,
  WEB_SERIAL_OPEN,
  WEB_SERIAL_WRITE,
  type WebSerialOpenResult,
  type WebSerialPortListing,
} from '../../shared/webSerialBridge';
import { MeshcoreTcpMux } from '../ipc/meshcoreTcpMux';
import type { TcpBridgeTap } from '../ipc/tcp-bridge';
import type { MeshtasticLinkOrigin } from '../meshtastic-backend/linkTarget';
import { errorMessageText, sanitizeLogMessage } from '../sanitize-log-message';
import { assertIpcSender } from '../validate-ipc-sender';
import type { SerialDevice } from './serialDevice';

/** Max bytes per `serial:write` (DoS guard; radio frames are far smaller). */
export const SERIAL_WRITE_MAX_BYTES = 64 * 1024;
const MESHCORE_FRAME_OUTGOING = 0x3c; // '<'

interface TabSender {
  id?: unknown;
  send: (channel: string, ...args: unknown[]) => void;
  once?: (name: 'destroyed', fn: () => void) => unknown;
}

export type SerialLinkProtocol = 'meshtastic' | 'meshcore';

interface SerialLink {
  id: number;
  portId: string;
  baudRate: number;
  device: SerialDevice;
  members: Map<number, TabSender>;
  /** Decided by the first write (or the opener): unknown until then. */
  protocol: SerialLinkProtocol | undefined;
  /** MeshCore: the command serializer (replies to the asking tab only). */
  mux: MeshcoreTcpMux | null;
}

export interface SerialBridgeDeps {
  listPorts: () => WebSerialPortListing[];
  openDevice: (devicePath: string, baudRate: number) => Promise<SerialDevice>;
  /** Background handling per protocol (ingest + link keeper), as for the TCP bridge's links. */
  taps?: Partial<Record<SerialLinkProtocol, TcpBridgeTap>>;
  /** Tell every tab a link opened or was disconnected (shared viewing). */
  announce?: (change: WebBridgeLinkChange) => void;
}

export interface SerialBridge {
  /** Open a port for the background (no tab): the link keeper after a restart or a drop. */
  openFromMain: (portId: string, baudRate: number, protocol: SerialLinkProtocol) => Promise<void>;
  /** Open links whose protocol is known, as `headless:linkState` reports them. */
  openLinks: () => WebBridgeLinkChange[];
  /** Close every open port (server shutdown). */
  closeAll: () => void;
}

function tabOf(event: IpcMainInvokeEvent): { sid: number; sender: TabSender } {
  const sender = event.sender as unknown as TabSender;
  if (typeof sender.id !== 'number') throw new Error('serial: unknown browser tab');
  return { sid: sender.id, sender };
}

export function registerSerialBridgeIpcHandlers(deps: SerialBridgeDeps): SerialBridge {
  const links = new Map<number, SerialLink>();
  const byPort = new Map<string, SerialLink>();
  /** Opens in flight, so two tabs opening one port at once share one device. */
  const opening = new Map<string, Promise<SerialLink>>();
  let nextLink = 1;

  const dropLink = (link: SerialLink): void => {
    links.delete(link.id);
    if (byPort.get(link.portId) === link) byPort.delete(link.portId);
    link.mux?.reset();
    if (link.protocol) deps.taps?.[link.protocol]?.onClose();
  };

  const linkChange = (link: SerialLink): WebBridgeLinkChange | null =>
    link.protocol
      ? { protocol: link.protocol, transport: 'serial', state: 'connected', portId: link.portId }
      : null;

  /** The protocol is known: serialize MeshCore, hand the link to its tap, tell the tabs. */
  const decideProtocol = (
    link: SerialLink,
    protocol: SerialLinkProtocol,
    origin: MeshtasticLinkOrigin,
  ): void => {
    if (link.protocol) return;
    link.protocol = protocol;
    if (protocol === 'meshcore') {
      link.mux = new MeshcoreTcpMux({
        writeToRadio: (frame) => {
          link.device.write(frame).catch((err: unknown) => {
            console.warn(
              'mcL1525 [serial] write failed:',
              sanitizeLogMessage(errorMessageText(err)),
            );
          });
        },
        deliver: (target, frame) => {
          deliver(link, target, frame);
        },
      });
    }
    deps.taps?.[protocol]?.onOpen(
      (bytes) => {
        if (links.get(link.id) !== link) return;
        link.device.write(bytes).catch((err: unknown) => {
          console.debug(
            '[serial] background write failed:',
            sanitizeLogMessage(errorMessageText(err)),
          );
        });
      },
      { origin, target: { kind: 'serial', portId: link.portId, baudRate: link.baudRate } },
    );
    const change = linkChange(link);
    if (change) deps.announce?.(change);
  };

  /** `disconnect`: the tab closed the port, rather than going away (tab closed, page reloaded). */
  const leave = (link: SerialLink, sid: number, disconnect: boolean): void => {
    if (!link.members.delete(sid)) return;
    link.mux?.sessionClosed(sid);
    if (link.members.size > 0) return;
    if (!disconnect) {
      console.debug(`[serial] ${sanitizeLogMessage(link.portId)}: no tab left; keeping it open`);
      return;
    }
    console.debug(`[serial] ${sanitizeLogMessage(link.portId)}: last tab left; closing`);
    dropLink(link);
    link.device.close();
    // An explicit disconnect: the background must not reopen it, and other tabs drop it too.
    if (link.protocol) {
      deps.taps?.[link.protocol]?.onUserDisconnect?.(true);
      deps.announce?.({ protocol: link.protocol, transport: 'serial', state: 'disconnected' });
    }
  };

  const join = (link: SerialLink, sid: number, sender: TabSender): void => {
    if (link.members.has(sid)) return;
    link.members.set(sid, sender);
    sender.once?.('destroyed', () => {
      leave(link, sid, false);
    });
  };

  const deliver = (link: SerialLink, sid: number | null, bytes: Uint8Array): void => {
    if (sid !== null) {
      link.members.get(sid)?.send(WEB_SERIAL_DATA_EVENT, link.id, bytes);
      return;
    }
    for (const member of link.members.values()) member.send(WEB_SERIAL_DATA_EVENT, link.id, bytes);
  };

  const openLink = async (portId: string, baudRate: number): Promise<SerialLink> => {
    const device = await deps.openDevice(portId, baudRate);
    const link: SerialLink = {
      id: nextLink++,
      portId,
      baudRate,
      device,
      members: new Map(),
      protocol: undefined,
      mux: null,
    };
    device.onData((bytes) => {
      if (link.protocol) deps.taps?.[link.protocol]?.onData(bytes);
      if (link.mux) link.mux.fromRadio(bytes);
      else deliver(link, null, bytes);
    });
    device.onClose((reason) => {
      console.warn(
        `mcL1526 [serial] ${sanitizeLogMessage(portId)} closed: ${sanitizeLogMessage(reason)}`,
      );
      dropLink(link);
      for (const member of link.members.values()) {
        member.send(WEB_SERIAL_CLOSED_EVENT, link.id, reason);
      }
      link.members.clear();
    });
    links.set(link.id, link);
    byPort.set(portId, link);
    console.debug(`[serial] opened ${sanitizeLogMessage(portId)} at ${baudRate} baud`);
    return link;
  };

  /** The existing link for a port, or a new one (two openers at once share one device). */
  const linkFor = async (portId: string, baudRate: number): Promise<SerialLink> => {
    const existing = byPort.get(portId);
    if (existing) return existing;
    let pending = opening.get(portId);
    if (!pending) {
      pending = openLink(portId, baudRate).finally(() => {
        opening.delete(portId);
      });
      opening.set(portId, pending);
    }
    return pending;
  };

  ipcMain.handle(WEB_SERIAL_LIST, (event) => {
    assertIpcSender(event, WEB_SERIAL_LIST);
    // Ports with an open link are offered to every tab (it may join without the picker).
    return deps.listPorts().map((p) => (byPort.has(p.portId) ? { ...p, open: true } : p));
  });

  ipcMain.handle(
    WEB_SERIAL_OPEN,
    async (event, portId: unknown, baudRate: unknown): Promise<WebSerialOpenResult> => {
      assertIpcSender(event, WEB_SERIAL_OPEN);
      if (typeof portId !== 'string' || !deps.listPorts().some((p) => p.portId === portId)) {
        throw new Error('serial:open: unknown port');
      }
      if (typeof baudRate !== 'number' || !WEB_SERIAL_BAUD_RATES.includes(baudRate)) {
        throw new Error('serial:open: unsupported baud rate');
      }
      const { sid, sender } = tabOf(event);
      if (byPort.has(portId))
        console.debug(`[serial] tab ${sid} joined ${sanitizeLogMessage(portId)}`);
      const link = await linkFor(portId, baudRate);
      join(link, sid, sender);
      return { link: link.id };
    },
  );

  ipcMain.handle(WEB_SERIAL_WRITE, async (event, linkId: unknown, bytes: unknown) => {
    assertIpcSender(event, WEB_SERIAL_WRITE);
    const { sid } = tabOf(event);
    const link = typeof linkId === 'number' ? links.get(linkId) : undefined;
    if (!link?.members.has(sid)) throw new Error('serial:write: port not open');
    if (!(bytes instanceof Uint8Array) || bytes.length > SERIAL_WRITE_MAX_BYTES) {
      throw new Error(`serial:write: invalid or oversized payload (max ${SERIAL_WRITE_MAX_BYTES})`);
    }
    if (bytes.length === 0) return;
    decideProtocol(
      link,
      bytes[0] === MESHCORE_FRAME_OUTGOING ? 'meshcore' : 'meshtastic',
      'renderer',
    );
    if (link.mux) link.mux.fromSession(sid, bytes);
    else await link.device.write(bytes);
  });

  ipcMain.handle(WEB_SERIAL_CLOSE, (event, linkId: unknown) => {
    assertIpcSender(event, WEB_SERIAL_CLOSE);
    const { sid } = tabOf(event);
    const link = typeof linkId === 'number' ? links.get(linkId) : undefined;
    if (link) leave(link, sid, true);
  });

  return {
    openFromMain: async (portId, baudRate, protocol) => {
      if (!deps.listPorts().some((p) => p.portId === portId)) {
        throw new Error(`serial port ${portId} is not present`);
      }
      const link = await linkFor(portId, baudRate);
      decideProtocol(link, protocol, 'backend');
    },
    openLinks: () =>
      [...links.values()].flatMap((link) => {
        const change = linkChange(link);
        return change ? [change] : [];
      }),
    closeAll: () => {
      for (const link of [...links.values()]) {
        dropLink(link);
        link.device.close();
      }
    },
  };
}
