/**
 * MQTT IPC (`mqtt:*`) and manager → renderer event forwarding, for both the Meshtastic
 * `MQTTManager` and the `MeshcoreMqttAdapter`.
 *
 * Moved from `src/main/index.ts`; registered by the Electron main process and the headless
 * server. The client instances stay owned by the caller (Electron's quit / power handlers use
 * them too); this module only wires IPC and events to them.
 */
import { ipcMain } from 'electron';

import type { MQTTSettings, MQTTStatus } from '../../renderer/lib/types';
import type { MeshProtocol } from '../../shared/meshProtocol';
import {
  normalizeOptionalMeshtasticConnectionId,
  resolveMeshtasticConnectTarget,
} from '../../shared/meshtasticMqttConnections';
import type { MeshtasticWaypointInput } from '../../shared/meshtasticMqttWaypoint';
import { aggregateMqttLinkStats } from '../../shared/mqttLinkStats';
import { isValidHttpHostname } from '../httpHostValidation';
import {
  flushMqttNodeUpdateCoalesceViaSibling,
  forwardMqttNodeUpdateCoalescedViaSibling,
} from '../loadMqttNodeUpdateCoalesce';
import { loadValidateMqttPublishWaypointArgs } from '../loadMqttPublishWaypointValidation';
import { sanitizeLogMessage } from '../log-service';
import type { MeshcoreMqttAdapter } from '../meshcore-mqtt-adapter';
import {
  normalizeOptionalMeshcoreConnectionId,
  resolveMeshcoreConnectionId,
  resolveMeshcoreConnectTarget,
} from '../meshcore-mqtt-connection-id';
import type {
  MeshcoreMqttClientIdEvent,
  MeshcoreMqttErrorEvent,
  MeshcoreMqttPool,
  MeshcoreMqttStatusEvent,
  MeshcoreMqttTokenRefreshEvent,
  MeshcoreMqttWarningEvent,
} from '../meshcore-mqtt-pool';
import type {
  MeshtasticFeedClientIdEvent,
  MeshtasticFeedErrorEvent,
  MeshtasticFeedPool,
  MeshtasticFeedStatusEvent,
} from '../meshtastic-mqtt-feed-pool';
import { resolveMqttBrokerClientId } from '../mqtt-broker-client-id';
import { type CachedNode, type MQTTManager, parsePsk } from '../mqtt-manager';
import { isPublishProxyDataWithinLimit } from '../mqtt-packet-limits';
import { adjustMqttBrokerRawInterest, getMqttBrokerRawInterest } from '../mqttBrokerRawInterest';
import type { RendererPushTarget } from '../rendererPushTarget';
import { parseMeshtasticMqttTakNodeUpdate } from '../tak/node-update';
import type { TakServerManager } from '../tak-server-manager';
import { assertIpcSender } from '../validate-ipc-sender';
import { assertValidationRules, MAX_PAYLOAD_LENGTH } from './db-ipc-validation';

function validateMqttSettings(settings: unknown): void {
  if (!settings || typeof settings !== 'object')
    throw new Error('mqtt:connect: settings must be an object');
  const s = settings as Record<string, unknown>;
  if (typeof s.server !== 'string' || !s.server.trim())
    throw new Error('mqtt:connect: server must be a non-empty string');
  if (!isValidHttpHostname(s.server.trim()))
    throw new Error('mqtt:connect: server hostname invalid');
  const port = Number(s.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('mqtt:connect: port must be 1–65535');
  assertOptionalString(s.topicPrefix, 'mqtt:connect: topicPrefix must be a string');
  assertOptionalString(s.username, 'mqtt:connect: username must be a string');
  assertOptionalString(s.password, 'mqtt:connect: password must be a string');
  assertOptionalBoolean(s.tlsInsecure, 'mqtt:connect: tlsInsecure must be a boolean');
  assertOptionalBoolean(s.tlsEnabled, 'mqtt:connect: tlsEnabled must be a boolean');
  assertOptionalBoolean(s.useWebSocket, 'mqtt:connect: useWebSocket must be a boolean');
  assertOptionalBoolean(
    s.meshcorePacketLoggerEnabled,
    'mqtt:connect: meshcorePacketLoggerEnabled must be a boolean',
  );
  assertOptionalBoolean(s.publishJsonMirror, 'mqtt:connect: publishJsonMirror must be a boolean');
  assertOptionalString(s.connectionId, 'mqtt:connect: connectionId must be a string');
  if (typeof s.connectionId === 'string' && s.connectionId.length > 64) {
    throw new Error('mqtt:connect: connectionId too long');
  }
  if (s.role !== undefined && s.role !== 'chat' && s.role !== 'feed') {
    throw new Error("mqtt:connect: role must be 'chat' or 'feed'");
  }
  assertMqttTransportProtocol(s.mqttTransportProtocol);
}

const MAX_MESHCORE_MQTT_TEXT = 16000;

function validateMqttPublishMeshcoreArgs(args: unknown): void {
  if (!args || typeof args !== 'object')
    throw new Error('mqtt:publishMeshcore: args must be an object');
  const a = args as Record<string, unknown>;
  const ch = Number(a.channelIdx);
  assertValidationRules([
    [typeof a.text === 'string', 'mqtt:publishMeshcore: text must be a string'],
    [
      typeof a.text === 'string' && a.text.length <= MAX_MESHCORE_MQTT_TEXT,
      'mqtt:publishMeshcore: text too long',
    ],
    [Number.isFinite(ch) && ch >= 0 && ch <= 255, 'mqtt:publishMeshcore: channelIdx must be 0–255'],
    [
      a.senderName == null || (typeof a.senderName === 'string' && a.senderName.length <= 200),
      'mqtt:publishMeshcore: senderName invalid',
    ],
    [
      a.senderNodeId == null ||
        (Number.isFinite(Number(a.senderNodeId)) && Number(a.senderNodeId) >= 0),
      'mqtt:publishMeshcore: senderNodeId invalid',
    ],
    [
      a.timestamp == null || Number.isFinite(Number(a.timestamp)),
      'mqtt:publishMeshcore: timestamp invalid',
    ],
  ]);
}

const MAX_MESHCORE_PACKET_LOG_ORIGIN = 200;
const MAX_MESHCORE_PACKET_LOG_RAW_HEX = 2048;

function validateMqttPublishMeshcorePacketLogArgs(args: unknown): void {
  if (!args || typeof args !== 'object')
    throw new Error('mqtt:publishMeshcorePacketLog: args must be an object');
  const a = args as Record<string, unknown>;
  if (typeof a.origin !== 'string' || a.origin.length === 0)
    throw new Error('mqtt:publishMeshcorePacketLog: origin must be a non-empty string');
  if (a.origin.length > MAX_MESHCORE_PACKET_LOG_ORIGIN)
    throw new Error('mqtt:publishMeshcorePacketLog: origin too long');
  const snr = Number(a.snr);
  const rssi = Number(a.rssi);
  if (!Number.isFinite(snr)) throw new Error('mqtt:publishMeshcorePacketLog: snr must be finite');
  if (!Number.isFinite(rssi)) throw new Error('mqtt:publishMeshcorePacketLog: rssi must be finite');
  if (a.rawHex != null) {
    if (typeof a.rawHex !== 'string')
      throw new Error('mqtt:publishMeshcorePacketLog: rawHex invalid');
    if (a.rawHex.length > MAX_MESHCORE_PACKET_LOG_RAW_HEX)
      throw new Error('mqtt:publishMeshcorePacketLog: rawHex too long');
    if (!/^[0-9a-fA-F]*$/.test(a.rawHex))
      throw new Error('mqtt:publishMeshcorePacketLog: rawHex must be hex');
  }
}

function validateOptionalPskBase64(value: unknown, channel: string): void {
  if (value == null) return;
  if (typeof value !== 'string') throw new Error(`${channel}: pskBase64 must be a string`);
  if (!parsePsk(value)) throw new Error(`${channel}: pskBase64 must decode to 16 or 32 bytes`);
}

function validateMqttChannelKeyEntry(entry: unknown): void {
  if (!entry || typeof entry !== 'object')
    throw new Error('mqtt:updateChannelKeys: each entry must be an object');
  const e = entry as Record<string, unknown>;
  assertValidationRules([
    [
      typeof e.name === 'string' && e.name.trim().length > 0,
      'mqtt:updateChannelKeys: name must be a non-empty string',
    ],
    [typeof e.name === 'string' && e.name.length <= 64, 'mqtt:updateChannelKeys: name too long'],
  ]);
  if (typeof e.pskBase64 !== 'string')
    throw new Error('mqtt:updateChannelKeys: pskBase64 must be a string');
  validateOptionalPskBase64(e.pskBase64, 'mqtt:updateChannelKeys');
  assertValidationRules([
    [
      e.index === undefined ||
        (typeof e.index === 'number' && Number.isInteger(e.index) && e.index >= 0 && e.index <= 7),
      'mqtt:updateChannelKeys: index must be an integer 0–7',
    ],
  ]);
}

function validateMqttUpdateChannelKeysArgs(args: unknown): void {
  if (!args || typeof args !== 'object')
    throw new Error('mqtt:updateChannelKeys: args must be an object');
  const a = args as Record<string, unknown>;
  if (!Array.isArray(a.entries))
    throw new Error('mqtt:updateChannelKeys: entries must be an array');
  if (a.entries.length > 32) throw new Error('mqtt:updateChannelKeys: too many entries');
  for (const entry of a.entries) validateMqttChannelKeyEntry(entry);
  assertValidationRules([
    [
      a.radioSessionId === undefined || typeof a.radioSessionId === 'string',
      'mqtt:updateChannelKeys: radioSessionId must be a string',
    ],
    [
      a.radioSessionId === undefined ||
        (typeof a.radioSessionId === 'string' && a.radioSessionId.length <= 64),
      'mqtt:updateChannelKeys: radioSessionId too long',
    ],
  ]);
}

function validateMqttUpdateTopicPrefixArgs(args: unknown): void {
  if (!args || typeof args !== 'object')
    throw new Error('mqtt:updateTopicPrefix: args must be an object');
  const a = args as Record<string, unknown>;
  if (typeof a.topicPrefix !== 'string')
    throw new Error('mqtt:updateTopicPrefix: topicPrefix must be a string');
  if (a.topicPrefix.length > 128) throw new Error('mqtt:updateTopicPrefix: topicPrefix too long');
}

function assertPositiveFiniteNodeId(value: unknown, label: string): void {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`mqtt:publish: ${label} must be a positive node id`);
  }
}

function assertNonNegativeInteger(value: unknown, label: string): void {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`mqtt:publish: ${label} must be a non-negative integer`);
  }
}

function assertOptionalNonNegativeInteger(value: unknown, label: string): void {
  if (value == null) return;
  assertNonNegativeInteger(value, label);
}

function assertOptionalString(value: unknown, message: string): void {
  if (value != null && typeof value !== 'string') throw new Error(message);
}

function assertOptionalBoolean(value: unknown, message: string): void {
  if (value != null && typeof value !== 'boolean') throw new Error(message);
}

function assertMqttTransportProtocol(value: unknown): void {
  if (value == null) return;
  if (value === 'meshtastic' || value === 'meshcore' || value === 'meshcom') return;
  throw new Error('mqtt:connect: mqttTransportProtocol must be meshtastic, meshcore, or meshcom');
}

function validateMqttPublishArgs(args: unknown): void {
  if (!args || typeof args !== 'object') throw new Error('mqtt:publish: args must be an object');
  const a = args as Record<string, unknown>;
  if (typeof a.text !== 'string') throw new Error('mqtt:publish: text must be a string');
  if (a.text.length > MAX_PAYLOAD_LENGTH) throw new Error('mqtt:publish: text too long');
  assertPositiveFiniteNodeId(a.from, 'from');
  assertNonNegativeInteger(a.channel, 'channel');
  assertOptionalNonNegativeInteger(a.destination, 'destination');
  assertOptionalString(a.channelName, 'mqtt:publish: channelName must be a string');
  assertOptionalNonNegativeInteger(a.emoji, 'emoji');
  assertOptionalNonNegativeInteger(a.replyId, 'replyId');
  if (typeof a.publishJsonMirror !== 'boolean') {
    throw new Error('mqtt:publish: publishJsonMirror must be a boolean');
  }
  assertOptionalBoolean(a.primaryOnly, 'mqtt:publish: primaryOnly must be a boolean');
  validateOptionalPskBase64(a.pskBase64, 'mqtt:publish');
}

function validateMqttPublishProxyArgs(args: unknown): void {
  if (!args || typeof args !== 'object') {
    throw new Error('mqtt:publishProxy: args must be an object');
  }
  const a = args as Record<string, unknown>;
  const hasData = a.data != null;
  const hasText = typeof a.text === 'string';
  assertValidationRules([
    [
      typeof a.topic === 'string' && a.topic.trim().length > 0,
      'mqtt:publishProxy: topic must be a non-empty string',
    ],
    [typeof a.topic === 'string' && a.topic.length <= 512, 'mqtt:publishProxy: topic too long'],
    [hasData || hasText, 'mqtt:publishProxy: data or text required'],
    [!hasText || (a.text as string).length <= 512 * 1024, 'mqtt:publishProxy: text too long'],
    [
      !hasData || a.data instanceof Uint8Array || ArrayBuffer.isView(a.data),
      'mqtt:publishProxy: data must be Uint8Array',
    ],
    [!hasData || isPublishProxyDataWithinLimit(a.data), 'mqtt:publishProxy: data too long'],
    [
      a.retained == null || typeof a.retained === 'boolean',
      'mqtt:publishProxy: retained must be a boolean',
    ],
  ]);
}

const MQTT_MESHCORE_TOKEN_MAX_LENGTH = 8192;

function assertMeshcoreConnectionId(connectionId: unknown, channel: string): string {
  return resolveMeshcoreConnectionId(connectionId, channel);
}

export interface MqttIpcDeps {
  mqttManager: MQTTManager;
  /** Publish-only Meshtastic uplink feeds (beside the primary broker). */
  meshtasticFeedPool: MeshtasticFeedPool;
  /** MeshCore brokers: chat plus analyzer feeds, each with its own connection id. */
  meshcoreMqttPool: MeshcoreMqttPool;
  /** MeshCom uses the same generic MQTT.js adapter (MeshCore envelopes are ignored). */
  meshcomMqttAdapter: MeshcoreMqttAdapter;
  getMainWindow: () => RendererPushTarget | null;
  /** MQTT node updates also feed the TAK bridge when it is running. */
  getTakServerManager: () => Pick<TakServerManager, 'onNodeUpdate'> | null;
  /** Desktop: an MQTT client's status changed (re-evaluate the power-save blocker). */
  onStatusChange?: () => void;
  /**
   * Headless: stores Meshtastic MQTT chat / node updates while no browser tab is attached
   * (`meshtastic-backend/mqttRecords.ts`). Gets every event; it checks presence itself.
   */
  meshtasticBackground?: {
    message: (message: unknown) => void;
    nodeUpdate: (update: unknown) => void;
  };
  /**
   * Headless shared viewing: every browser tab auto-connects MQTT when it opens. `true` keeps the
   * live connection (its status is re-sent to the tabs) instead of reconnecting the broker for
   * everyone (`headless/mqttConnectionReuse.ts`). `connection` names one broker connection
   * (`meshcore:<connection id>`, `meshtastic:primary`, …).
   */
  keepLiveConnection?: (connection: string, settings: MQTTSettings, status: MQTTStatus) => boolean;
}

export interface MqttIpcHandle {
  /** Deliver coalesced node updates still waiting (shutdown). */
  flushNodeUpdates: () => void;
}

/** Forward MQTT client events and register `mqtt:*`. Channel name literals keep check:ipc-contract aligned. */
export function registerMqttIpcHandlers(deps: MqttIpcDeps): MqttIpcHandle {
  const { mqttManager, meshtasticFeedPool, meshcoreMqttPool, meshcomMqttAdapter, getMainWindow } =
    deps;

  /** Push to the renderer, or log that it was dropped because no window exists yet. */
  const push = (channel: string, payload: unknown, label: string, detail?: string): void => {
    const mainWindow = getMainWindow();
    if (mainWindow) mainWindow.webContents.send(channel, payload);
    // Literal format string (Semgrep unsafe-formatstring); the label is code, the detail is not.
    else if (detail === undefined) console.debug('[main] %s dropped (mainWindow not ready)', label);
    else
      console.debug('[main] %s dropped (mainWindow not ready)', label, sanitizeLogMessage(detail));
  };

  mqttManager.on('status', (s: string) => {
    deps.onStatusChange?.();
    push('mqtt:status', { status: s, protocol: 'meshtastic' }, 'mqtt:status', s);
  });
  mqttManager.on('error', (msg: string) => {
    push('mqtt:error', { error: msg, protocol: 'meshtastic' }, 'mqtt:error', msg);
  });
  mqttManager.on('clientId', (id: string) => {
    push('mqtt:clientId', { clientId: id, protocol: 'meshtastic' }, 'mqtt:clientId', id);
  });

  /** One coalesced Meshtastic MQTT node update, to the renderer and the TAK bridge. */
  const deliverMeshtasticMqttNodeUpdate = (
    n: Record<string, unknown> & { node_id: number },
  ): void => {
    push('mqtt:node-update', { ...n, protocol: 'meshtastic' as const }, 'mqtt:node-update');
    const takUpdate = parseMeshtasticMqttTakNodeUpdate(n);
    if (takUpdate) deps.getTakServerManager()?.onNodeUpdate(takUpdate);
  };
  mqttManager.on('nodeUpdate', (n: CachedNode) => {
    deps.meshtasticBackground?.nodeUpdate({ ...n, protocol: 'meshtastic' as const });
    forwardMqttNodeUpdateCoalescedViaSibling(
      n as unknown as Record<string, unknown> & { node_id: number },
      deliverMeshtasticMqttNodeUpdate,
    );
  });
  mqttManager.on(
    'traceRouteReply',
    (p: { meshFrom: number; route: number[]; routeBack: number[] }) => {
      push('mqtt:trace-route-reply', { ...p, protocol: 'meshtastic' }, 'mqtt:trace-route-reply');
    },
  );
  mqttManager.on('message', (m) => {
    push('mqtt:message', m, 'mqtt:message');
    deps.meshtasticBackground?.message(m);
  });

  mqttManager.on('brokerRaw', (payload: { topic: string; payload: Buffer; retained: boolean }) => {
    if (getMqttBrokerRawInterest() <= 0) return;
    push(
      'mqtt:brokerRaw',
      {
        topic: payload.topic,
        payload: new Uint8Array(payload.payload),
        retained: payload.retained,
      },
      'mqtt:brokerRaw',
    );
  });

  // Meshtastic feeds are publish-only brokers; their events carry the feed's connection id so the
  // renderer never confuses them with the primary broker.
  const feed = { protocol: 'meshtastic' as const, role: 'feed' as const };
  meshtasticFeedPool.on('status', ({ status, connectionId }: MeshtasticFeedStatusEvent) => {
    deps.onStatusChange?.();
    push('mqtt:status', { status, connectionId, ...feed }, 'mqtt:status (meshtastic feed)', status);
  });
  meshtasticFeedPool.on('error', ({ error, connectionId }: MeshtasticFeedErrorEvent) => {
    push('mqtt:error', { error, connectionId, ...feed }, 'mqtt:error (meshtastic feed)', error);
  });
  meshtasticFeedPool.on('clientId', ({ clientId, connectionId }: MeshtasticFeedClientIdEvent) => {
    push(
      'mqtt:clientId',
      { clientId, connectionId, ...feed },
      'mqtt:clientId (meshtastic feed)',
      clientId,
    );
  });

  // MeshCore has N connections (chat + analyzer feeds); each event carries its connection id.
  const meshcore = 'meshcore' as const;
  meshcoreMqttPool.on('status', ({ status, connectionId, role }: MeshcoreMqttStatusEvent) => {
    deps.onStatusChange?.();
    push(
      'mqtt:status',
      { status, protocol: meshcore, connectionId, role },
      'mqtt:status (meshcore)',
      status,
    );
  });
  meshcoreMqttPool.on('error', ({ error, connectionId, role }: MeshcoreMqttErrorEvent) => {
    push(
      'mqtt:error',
      { error, protocol: meshcore, connectionId, role },
      'mqtt:error (meshcore)',
      error,
    );
  });
  meshcoreMqttPool.on('warning', ({ warning, connectionId, role }: MeshcoreMqttWarningEvent) => {
    push(
      'mqtt:warning',
      { warning, protocol: meshcore, connectionId, role },
      'mqtt:warning (meshcore)',
      warning,
    );
  });
  meshcoreMqttPool.on('clientId', ({ clientId, connectionId, role }: MeshcoreMqttClientIdEvent) => {
    push(
      'mqtt:clientId',
      { clientId, protocol: meshcore, connectionId, role },
      'mqtt:clientId (meshcore)',
      clientId,
    );
  });
  meshcoreMqttPool.on('chatMessage', (m: unknown) => {
    push('mqtt:meshcore-chat', m, 'mqtt:meshcore-chat');
  });
  const forwardMeshcoreTokenRefresh = (event: MeshcoreMqttTokenRefreshEvent): void => {
    const mainWindow = getMainWindow();
    if (mainWindow) {
      mainWindow.webContents.send('mqtt:requestTokenRefresh', event);
    } else {
      console.warn('mcL0086 [main] token refresh: mainWindow not ready');
    }
  };
  meshcoreMqttPool.on('proactiveTokenRefresh', forwardMeshcoreTokenRefresh);
  meshcoreMqttPool.on('tokenRefreshNeeded', forwardMeshcoreTokenRefresh);
  meshcoreMqttPool.setDuplicateFeedWarningHandler((message: string) => {
    push('mqtt:warning', { warning: message, protocol: meshcore }, 'mqtt:warning (meshcore)');
  });

  // MeshCom: the generic MQTT.js adapter with one connection.
  const meshcom = 'meshcom' as const;
  meshcomMqttAdapter.on('status', (s: string) => {
    deps.onStatusChange?.();
    push('mqtt:status', { status: s, protocol: meshcom }, 'mqtt:status (meshcom)', s);
  });
  meshcomMqttAdapter.on('error', (msg: string) => {
    push('mqtt:error', { error: msg, protocol: meshcom }, 'mqtt:error (meshcom)', msg);
  });
  meshcomMqttAdapter.on('clientId', (id: string) => {
    push('mqtt:clientId', { clientId: id, protocol: meshcom }, 'mqtt:clientId (meshcom)', id);
  });
  meshcomMqttAdapter.on('subscribeWarning', (msg: string) => {
    push('mqtt:warning', { warning: msg, protocol: meshcom }, 'mqtt:warning (meshcom)', msg);
  });

  /**
   * Meshtastic uplink fan-out shared by the publish handlers: primary first (its packet id wins),
   * then every connected publish-only feed with that id. A failing primary never blocks feeds, and
   * with no feed connected this is exactly the legacy primary-only path (including its errors).
   */
  function publishWithMeshtasticFeeds(
    channelName: string,
    pskBase64: string | undefined,
    feedsOnly: boolean,
    publishPrimary: () => number,
    publishFeeds: (route: { psk: Buffer; packetId?: number }) => {
      published: number;
      packetId: number;
    },
  ): number {
    if (!meshtasticFeedPool.isAnyConnected()) {
      if (feedsOnly) throw new Error('MQTT not connected');
      return publishPrimary();
    }
    let packetId: number | undefined;
    let primaryError: unknown;
    if (!feedsOnly && mqttManager.getStatus() === 'connected') {
      try {
        packetId = publishPrimary();
      } catch (err) {
        // catch-no-log-ok kept in primaryError and rethrown below when no feed published
        primaryError = err;
      }
    }
    const feeds = publishFeeds({
      psk: mqttManager.resolveUplinkPsk(channelName, pskBase64),
      packetId,
    });
    if (packetId !== undefined) return packetId;
    if (feeds.published > 0) return feeds.packetId;
    throw primaryError instanceof Error ? primaryError : new Error('MQTT not connected');
  }

  /** Headless shared viewing: `true` when this tab joins the broker connection already live. */
  const keepsLiveConnection = (
    protocol: 'meshtastic' | 'meshcore' | 'meshcom',
    settings: MQTTSettings,
    status: MQTTStatus,
    target: { connectionId: string; role: string } | null = null,
  ): boolean => {
    const connection = `${protocol}:${target?.connectionId ?? 'primary'}`;
    if (!deps.keepLiveConnection?.(connection, settings, status)) return false;
    push('mqtt:status', { status, protocol, ...target }, 'mqtt:status');
    return true;
  };

  // ─── IPC: MQTT connect/disconnect ───────────────────────────────────
  ipcMain.handle('mqtt:connect', (event, settings) => {
    assertIpcSender(event, 'mqtt:connect');
    try {
      console.debug('[IPC] mqtt:connect');
      validateMqttSettings(settings);
      const s = settings as {
        mqttTransportProtocol?: string;
        connectionId?: string;
        role?: string;
      };
      const mode =
        s.mqttTransportProtocol === 'meshcore'
          ? 'meshcore'
          : s.mqttTransportProtocol === 'meshcom'
            ? 'meshcom'
            : 'meshtastic';
      // Dual-mode: only disconnect the target manager before reconnecting it.
      // The other manager stays connected independently.
      const mqttSettings = settings as MQTTSettings;
      if (mode === 'meshcore') {
        // Each broker keeps its own session: chat + publish-only analyzer feeds.
        const { connectionId, role } = resolveMeshcoreConnectTarget(s.connectionId, s.role);
        const clientId = resolveMqttBrokerClientId(mode, mqttSettings, connectionId);
        const withClientId: MQTTSettings = { ...mqttSettings, clientId };
        const live = meshcoreMqttPool.getStatus(connectionId);
        if (keepsLiveConnection(mode, withClientId, live, { connectionId, role })) return;
        meshcoreMqttPool.connect(connectionId, withClientId, {
          role,
          publishOnly: role === 'feed',
        });
      } else if (mode === 'meshtastic' && s.connectionId !== undefined) {
        // Publish-only uplink feed. Omitting `connectionId` keeps the legacy primary connection.
        const { connectionId, role } = resolveMeshtasticConnectTarget(s.connectionId, s.role);
        if (role === 'feed') {
          if (/[+#]/.test(mqttSettings.topicPrefix ?? '')) {
            throw new Error('mqtt:connect: feed topicPrefix must not contain wildcards');
          }
          const clientId = resolveMqttBrokerClientId(mode, mqttSettings, connectionId);
          const withClientId: MQTTSettings = { ...mqttSettings, clientId };
          const live = meshtasticFeedPool.getStatus(connectionId);
          if (keepsLiveConnection(mode, withClientId, live, { connectionId, role })) return;
          meshtasticFeedPool.connect(connectionId, withClientId, {
            publishJsonMirror:
              (settings as { publishJsonMirror?: unknown }).publishJsonMirror === true,
          });
        } else {
          const withClientId: MQTTSettings = {
            ...mqttSettings,
            clientId: resolveMqttBrokerClientId(mode, mqttSettings),
          };
          if (keepsLiveConnection(mode, withClientId, mqttManager.getStatus())) return;
          mqttManager.disconnect();
          mqttManager.connect(withClientId);
        }
      } else {
        const clientId = resolveMqttBrokerClientId(mode, mqttSettings);
        const settingsWithClientId: MQTTSettings = { ...mqttSettings, clientId };
        const live = (mode === 'meshcom' ? meshcomMqttAdapter : mqttManager).getStatus();
        if (keepsLiveConnection(mode, settingsWithClientId, live)) return;
        if (mode === 'meshcom') {
          meshcomMqttAdapter.disconnect();
          meshcomMqttAdapter.connect(settingsWithClientId);
        } else {
          mqttManager.disconnect();
          mqttManager.connect(settingsWithClientId);
        }
      }
    } catch (err) {
      console.error(
        'mcL0088 [IPC] mqtt:connect failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('mqtt:disconnect', (event, protocol?: MeshProtocol, connectionId?: string) => {
    assertIpcSender(event, 'mqtt:disconnect');
    try {
      const targetId = normalizeOptionalMeshcoreConnectionId(connectionId, 'mqtt:disconnect');
      console.debug(
        '[IPC] mqtt:disconnect',
        protocol ?? 'all',
        targetId ? sanitizeLogMessage(targetId) : '',
      );
      if (!protocol || protocol === 'meshtastic') {
        // A targeted Meshtastic disconnect closes one feed; `primary`/omitted closes the primary.
        const meshtasticTarget = normalizeOptionalMeshtasticConnectionId(
          connectionId,
          'mqtt:disconnect',
        );
        if (meshtasticTarget && meshtasticTarget !== 'primary') {
          meshtasticFeedPool.disconnect(meshtasticTarget);
        } else {
          mqttManager.disconnect();
          // An all-protocol disconnect also closes every uplink feed; a Meshtastic-only one leaves
          // them running (feeds are independent of the primary broker).
          if (!protocol) meshtasticFeedPool.disconnect();
        }
      }
      if (!protocol || protocol === 'meshcore') {
        if (targetId) meshcoreMqttPool.disconnect(targetId);
        else meshcoreMqttPool.disconnect();
      }
      if (!protocol || protocol === 'meshcom') meshcomMqttAdapter.disconnect();
    } catch (err) {
      console.error(
        'mcL0089 [IPC] mqtt:disconnect failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('mqtt:powerResume', (event) => {
    assertIpcSender(event, 'mqtt:powerResume');
    try {
      console.debug('[IPC] mqtt:powerResume');
      mqttManager.handlePowerResume();
      meshtasticFeedPool.handlePowerResume();
      meshcoreMqttPool.handlePowerResume();
      meshcomMqttAdapter.handlePowerResume();
    } catch (err) {
      console.error(
        'mcL0090 [IPC] mqtt:powerResume failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('mqtt:powerSuspend', (event) => {
    assertIpcSender(event, 'mqtt:powerSuspend');
    try {
      console.debug('[IPC] mqtt:powerSuspend');
      mqttManager.handlePowerSuspend();
      meshtasticFeedPool.handlePowerSuspend();
      meshcoreMqttPool.handlePowerSuspend();
      meshcomMqttAdapter.handlePowerSuspend();
    } catch (err) {
      console.error(
        'mcL0091 [IPC] mqtt:powerSuspend failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('mqtt:getClientId', (event, protocol?: MeshProtocol, connectionId?: string) => {
    assertIpcSender(event, 'mqtt:getClientId');
    try {
      const targetId = normalizeOptionalMeshcoreConnectionId(connectionId, 'mqtt:getClientId');
      console.debug(
        '[IPC] mqtt:getClientId',
        protocol,
        targetId ? sanitizeLogMessage(targetId) : '',
      );
      if (protocol === 'meshcore') return meshcoreMqttPool.getClientId(targetId ?? undefined);
      if (protocol === 'meshcom') return meshcomMqttAdapter.getClientId();
      if (protocol === 'meshtastic') return mqttManager.getClientId();
      // Fallback: return whichever is connected
      if (meshcoreMqttPool.isAnyConnected()) return meshcoreMqttPool.getClientId();
      if (meshcomMqttAdapter.getStatus() === 'connected') return meshcomMqttAdapter.getClientId();
      return mqttManager.getClientId();
    } catch (err) {
      console.error(
        'mcL0092 [IPC] mqtt:getClientId failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  /** Per-session MQTT publish counters for the Connection panel (never throws; null when idle). */
  ipcMain.handle('mqtt:getLinkStats', (event, protocol?: MeshProtocol, connectionId?: string) => {
    assertIpcSender(event, 'mqtt:getLinkStats');
    const targetId = normalizeOptionalMeshcoreConnectionId(connectionId, 'mqtt:getLinkStats');
    if (protocol === 'meshcore') {
      return meshcoreMqttPool.getLinkStats(targetId ?? undefined);
    }
    if (protocol === 'meshcom') return meshcomMqttAdapter.getLinkStats();
    if (protocol === 'meshtastic') return mqttManager.getLinkStats();
    return null;
  });

  /** Sum of publish counters across every MQTT session for one protocol (rate chart). */
  ipcMain.handle('mqtt:getAggregatedLinkStats', (event, protocol?: MeshProtocol) => {
    assertIpcSender(event, 'mqtt:getAggregatedLinkStats');
    if (protocol === 'meshcore') return meshcoreMqttPool.getAggregatedLinkStats();
    if (protocol === 'meshcom') return meshcomMqttAdapter.getLinkStats();
    if (protocol === 'meshtastic') {
      return aggregateMqttLinkStats([
        mqttManager.getLinkStats(),
        meshtasticFeedPool.getAggregatedLinkStats(),
      ]);
    }
    return null;
  });

  ipcMain.handle('mqtt:refreshMeshcoreToken', (event, connectionId: unknown) => {
    assertIpcSender(event, 'mqtt:refreshMeshcoreToken');
    try {
      const id = assertMeshcoreConnectionId(connectionId, 'mqtt:refreshMeshcoreToken');
      console.debug('[IPC] mqtt:refreshMeshcoreToken', sanitizeLogMessage(id));
      return meshcoreMqttPool.getTokenInfo(id);
    } catch (err) {
      console.error(
        'mcL0093 [IPC] mqtt:refreshMeshcoreToken failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle(
    'mqtt:updateMeshcoreToken',
    (
      event,
      {
        connectionId,
        serverHost,
        token,
        expiresAt,
      }: { connectionId?: string; serverHost?: string; token: string; expiresAt: number },
    ) => {
      assertIpcSender(event, 'mqtt:updateMeshcoreToken');
      try {
        const id = assertMeshcoreConnectionId(connectionId, 'mqtt:updateMeshcoreToken');
        if (
          serverHost !== undefined &&
          (typeof serverHost !== 'string' || serverHost.length > 256)
        ) {
          throw new Error(
            'mqtt:updateMeshcoreToken: serverHost must be a string of at most 256 characters',
          );
        }
        if (typeof token !== 'string' || token.length === 0) {
          throw new Error('mqtt:updateMeshcoreToken: token must be a non-empty string');
        }
        if (token.length > MQTT_MESHCORE_TOKEN_MAX_LENGTH) {
          throw new Error('mqtt:updateMeshcoreToken: token too long');
        }
        if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
          throw new Error('mqtt:updateMeshcoreToken: expiresAt must be a finite number');
        }
        console.debug('[IPC] mqtt:updateMeshcoreToken', sanitizeLogMessage(id), expiresAt);
        meshcoreMqttPool.updateToken(id, token, expiresAt, serverHost);
      } catch (err) {
        console.error(
          'mcL0094 [IPC] mqtt:updateMeshcoreToken failed:',
          sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
        );
        throw err;
      }
    },
  );
  ipcMain.handle('mqtt:updateChannelKeys', (event, args) => {
    assertIpcSender(event, 'mqtt:updateChannelKeys');
    try {
      console.debug('[IPC] mqtt:updateChannelKeys');
      validateMqttUpdateChannelKeysArgs(args);
      const a = args as {
        entries: { name: string; pskBase64: string; index?: number }[];
        radioSessionId?: string;
      };
      mqttManager.updateChannelKeys(a.entries, {
        radioSessionId: a.radioSessionId,
      });
    } catch (err) {
      console.error(
        'mcL0095 [IPC] mqtt:updateChannelKeys failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });
  ipcMain.handle('mqtt:updateTopicPrefix', (event, args) => {
    assertIpcSender(event, 'mqtt:updateTopicPrefix');
    try {
      console.debug('[IPC] mqtt:updateTopicPrefix');
      validateMqttUpdateTopicPrefixArgs(args);
      const a = args as { topicPrefix: string };
      mqttManager.updateTopicPrefix(a.topicPrefix);
    } catch (err) {
      console.error(
        'mcL0096 [IPC] mqtt:updateTopicPrefix failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('mqtt:publish', (event, args) => {
    assertIpcSender(event, 'mqtt:publish');
    try {
      console.debug('[IPC] mqtt:publish');
      validateMqttPublishArgs(args);
      const a = args as {
        text: string;
        from: number;
        channel: number;
        destination?: number;
        channelName?: string;
        pskBase64?: string;
        emoji?: number;
        replyId?: number;
        publishJsonMirror: boolean;
        primaryOnly?: boolean;
      };
      const channelName = a.channelName ?? 'LongFast';
      const publishPrimary = (): number =>
        mqttManager.publish({
          text: a.text,
          from: a.from,
          channel: a.channel,
          destination: a.destination,
          channelName: a.channelName,
          pskBase64: a.pskBase64,
          emoji: a.emoji,
          replyId: a.replyId,
          publishJsonMirror: a.publishJsonMirror,
        });
      // Relayed RF packets (other nodes' text) stay on the primary broker, never uplink feeds.
      if (a.primaryOnly === true) return publishPrimary();
      return publishWithMeshtasticFeeds(channelName, a.pskBase64, false, publishPrimary, (route) =>
        meshtasticFeedPool.publishText({
          ...route,
          text: a.text,
          from: a.from,
          destination: a.destination,
          channelName,
          emoji: a.emoji,
          replyId: a.replyId,
          publishJsonMirror: a.publishJsonMirror,
        }),
      );
    } catch (err) {
      console.error(
        'mcL0097 [IPC] mqtt:publish failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('mqtt:publishProxy', (event, args) => {
    assertIpcSender(event, 'mqtt:publishProxy');
    try {
      console.debug('[IPC] mqtt:publishProxy');
      validateMqttPublishProxyArgs(args);
      const a = args as {
        topic: string;
        data?: Uint8Array;
        text?: string;
        retained?: boolean;
      };
      mqttManager.publishProxyRaw({
        topic: a.topic,
        data: a.data,
        text: a.text,
        retained: a.retained,
      });
    } catch (err) {
      console.error(
        'mcL0098 [IPC] mqtt:publishProxy failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('mqtt:setBrokerRawInterest', (event, delta: unknown) => {
    assertIpcSender(event, 'mqtt:setBrokerRawInterest');
    if (delta !== 1 && delta !== -1) {
      throw new Error('mqtt:setBrokerRawInterest: delta must be 1 or -1');
    }
    return adjustMqttBrokerRawInterest(delta);
  });

  ipcMain.handle('mqtt:publishMeshcore', (event, args) => {
    assertIpcSender(event, 'mqtt:publishMeshcore');
    try {
      console.debug('[IPC] mqtt:publishMeshcore');
      validateMqttPublishMeshcoreArgs(args);
      const a = args as {
        text: string;
        channelIdx: number;
        senderName?: string;
        senderNodeId?: number;
        timestamp?: number;
      };
      meshcoreMqttPool.publishChat({
        v: 1,
        text: a.text,
        channelIdx: a.channelIdx,
        senderName: a.senderName,
        senderNodeId: a.senderNodeId,
        timestamp: a.timestamp,
      });
    } catch (err) {
      console.error(
        'mcL0099 [IPC] mqtt:publishMeshcore failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('mqtt:publishMeshcorePacketLog', (event, args) => {
    assertIpcSender(event, 'mqtt:publishMeshcorePacketLog');
    try {
      validateMqttPublishMeshcorePacketLogArgs(args);
      const a = args as {
        origin: string;
        snr: number;
        rssi: number;
        rawHex?: string;
        len?: number;
        packetType?: number;
        route?: string;
        payloadLen?: number;
        hash?: string;
        direction?: 'rx' | 'tx';
      };
      meshcoreMqttPool.publishPacketLog({
        origin: a.origin,
        snr: a.snr,
        rssi: a.rssi,
        rawHex: a.rawHex,
        len: a.len,
        packetType: a.packetType,
        route: a.route,
        payloadLen: a.payloadLen,
        hash: a.hash,
        direction: a.direction,
      });
    } catch (err) {
      console.error(
        'mcL0100 [IPC] mqtt:publishMeshcorePacketLog failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('mqtt:getCachedNodes', (event) => {
    assertIpcSender(event, 'mqtt:getCachedNodes');
    try {
      return mqttManager.getCachedNodes();
    } catch (err) {
      console.error(
        'mcL0101 [IPC] mqtt:getCachedNodes failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });
  ipcMain.handle('mqtt:getChannelNameToIndex', (event) => {
    assertIpcSender(event, 'mqtt:getChannelNameToIndex');
    try {
      return mqttManager.getChannelNameToIndex();
    } catch (err) {
      console.error(
        'mcL0102 [IPC] mqtt:getChannelNameToIndex failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('mqtt:publishNodeInfo', (event, args) => {
    assertIpcSender(event, 'mqtt:publishNodeInfo');
    try {
      const a = args as {
        from: number;
        longName: string;
        shortName: string;
        channelName?: string;
        hwModel?: number;
        pskBase64?: string;
        publishJsonMirror: boolean;
        feedsOnly?: boolean;
      };
      if (
        typeof a.from !== 'number' ||
        typeof a.longName !== 'string' ||
        typeof a.shortName !== 'string' ||
        typeof a.publishJsonMirror !== 'boolean'
      ) {
        throw new Error(
          'mqtt:publishNodeInfo requires from (number), longName (string), shortName (string), publishJsonMirror (boolean)',
        );
      }
      validateOptionalPskBase64(a.pskBase64, 'mqtt:publishNodeInfo');
      const channelName = a.channelName ?? 'LongFast';
      return publishWithMeshtasticFeeds(
        channelName,
        a.pskBase64,
        a.feedsOnly === true,
        () =>
          mqttManager.publishNodeInfo(
            a.from,
            a.longName,
            a.shortName,
            channelName,
            a.hwModel,
            a.publishJsonMirror,
            a.pskBase64,
          ),
        (route) =>
          meshtasticFeedPool.publishNodeInfo({
            ...route,
            from: a.from,
            longName: a.longName,
            shortName: a.shortName,
            hwModel: a.hwModel,
            channelName,
            publishJsonMirror: a.publishJsonMirror,
          }),
      );
    } catch (err) {
      // Presence broadcast is fire-and-forget; silently ignore if MQTT just disconnected
      if (err instanceof Error && err.message === 'MQTT not connected') {
        return null;
      }
      console.error(
        'mcL0103 [IPC] mqtt:publishNodeInfo failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('mqtt:publishPosition', (event, args) => {
    assertIpcSender(event, 'mqtt:publishPosition');
    try {
      const a = args as {
        from: number;
        channel: number;
        channelName: string;
        latitudeI: number;
        longitudeI: number;
        altitude?: number;
        pskBase64?: string;
        publishJsonMirror: boolean;
        feedsOnly?: boolean;
      };
      if (
        typeof a.from !== 'number' ||
        typeof a.channel !== 'number' ||
        typeof a.channelName !== 'string' ||
        typeof a.latitudeI !== 'number' ||
        typeof a.longitudeI !== 'number' ||
        typeof a.publishJsonMirror !== 'boolean'
      ) {
        throw new Error(
          'mqtt:publishPosition requires from, channel, channelName, latitudeI, longitudeI, publishJsonMirror',
        );
      }
      validateOptionalPskBase64(a.pskBase64, 'mqtt:publishPosition');
      return publishWithMeshtasticFeeds(
        a.channelName,
        a.pskBase64,
        a.feedsOnly === true,
        () =>
          mqttManager.publishPosition(
            a.from,
            a.channel,
            a.channelName,
            a.latitudeI,
            a.longitudeI,
            a.altitude,
            a.publishJsonMirror,
            a.pskBase64,
          ),
        (route) =>
          meshtasticFeedPool.publishPosition({
            ...route,
            from: a.from,
            latitudeI: a.latitudeI,
            longitudeI: a.longitudeI,
            altitude: a.altitude,
            channelName: a.channelName,
            publishJsonMirror: a.publishJsonMirror,
          }),
      );
    } catch (err) {
      // Feed presence is fire-and-forget; a feed that just disconnected is not an error.
      if (err instanceof Error && err.message === 'MQTT not connected') return null;
      console.error(
        'mcL0104 [IPC] mqtt:publishPosition failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('mqtt:publishWaypoint', (event, args) => {
    assertIpcSender(event, 'mqtt:publishWaypoint');
    try {
      console.debug('[IPC] mqtt:publishWaypoint');
      // Production: sibling mqtt-publish-waypoint-validation.js (out of measured index.js).
      loadValidateMqttPublishWaypointArgs()(args);
      const a = args as {
        from: number;
        to: number;
        channel: number;
        channelName: string;
        pskBase64?: string;
        publishJsonMirror: boolean;
        waypoint: MeshtasticWaypointInput;
        primaryOnly?: boolean;
      };
      validateOptionalPskBase64(a.pskBase64, 'mqtt:publishWaypoint');
      const publishPrimary = (): number =>
        mqttManager.publishWaypoint(
          a.from,
          a.to,
          a.channel,
          a.channelName,
          a.waypoint,
          a.publishJsonMirror,
          a.pskBase64,
        );
      // Relayed RF waypoints from other nodes stay on the primary broker, never uplink feeds.
      if (a.primaryOnly === true) return publishPrimary();
      return publishWithMeshtasticFeeds(
        a.channelName,
        a.pskBase64,
        false,
        publishPrimary,
        (route) =>
          meshtasticFeedPool.publishWaypoint({
            ...route,
            from: a.from,
            to: a.to,
            waypoint: a.waypoint,
            channelName: a.channelName,
            publishJsonMirror: a.publishJsonMirror,
          }),
      );
    } catch (err) {
      console.error(
        'mcL0105 [IPC] mqtt:publishWaypoint failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });
  return {
    flushNodeUpdates: () => {
      flushMqttNodeUpdateCoalesceViaSibling(deliverMeshtasticMqttNodeUpdate);
    },
  };
}
