/**
 * Main-process boundary validation for the `db:*` IPC handlers (payload caps, id coercion,
 * MeshCore contact/message shape checks). Shared by the Electron main process and the headless
 * server through `db-meshtastic-handlers.ts` / `db-meshcore-handlers.ts`.
 */
import { isChannelIdentityKey } from '../../shared/channelIdentityKey';
import { chatReceivedAtForDb } from '../../shared/chatReceivedAt';
import { meshcoreMessageChannelIndex } from '../../shared/meshcoreMessageChannel';
import { effectiveMessageTimestampMs } from '../../shared/messageTimestampSkew';
import { sanitizeUnicodeReactionScalar } from '../../shared/reactionEmoji';
import { isMeshcoreLastSyncedFromRadioValue } from '../meshcoreContactInput';
import type { persistMeshcoreMessage } from '../meshcoreMessageChannel';
import { validateMeshcoreMessageLocalOrder } from '../meshcoreMessageChannel';
import type { persistMeshtasticMessage } from '../meshtasticMessageRow';
import { resolvePersistedMtMcIdentityId } from './mt-mc-identity-db-handlers';

export const MAX_PAYLOAD_LENGTH = 1024 * 1024; // 1MB cap for message payload
export const MAX_STATUS_STRING = 1024;
// Align with reasonable Meshtastic/DB bounds to prevent unbounded string allocation
export const MAX_NODE_STRING = 512;
export const MAX_HW_MODEL = 128;
export const MAX_GROUP_NAME = 100;

export function safeNonNegativeInt(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error('Invalid non-negative integer');
  return n >>> 0;
}

/** Full-range non-negative safe integer (no 32-bit `>>> 0` coercion; numbers only). */
export function safeNonNegativeSafeInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Invalid non-negative safe integer');
  }
  return value;
}

/** Optional non-negative safe integer; `undefined` / `null` → null. */
export function optionalNonNegativeSafeInteger(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  return safeNonNegativeSafeInteger(value);
}

/** MeshCore chat channel index (-2 Rooms, -1 DMs, 0+ group channels). */
export function safeMeshcoreChannelIndex(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < -2 || n > 1_000_000) {
    throw new Error('Invalid MeshCore channel index');
  }
  return Math.trunc(n);
}

/** 0 means the connected radio is unknown. Positive values are companion node ids. */
export function safeMeshcoreRadioNodeId(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(
      'db:clearMeshcoreMessagesByChannel: radioNodeId must be a non-negative integer',
    );
  }
  return n;
}

export type SaveMeshcoreMessageInput = Record<string, unknown> & {
  payload: string;
  timestamp: number;
};

export type ValidationRule = readonly [ok: boolean, message: string];

/** Throws the first failing rule's message, preserving declaration order. */
export function assertValidationRules(rules: readonly ValidationRule[]): void {
  for (const rule of rules) {
    if (!rule[0]) throw new Error(rule[1]);
  }
}

function isOptionalStringWithin(value: unknown, max: number): boolean {
  return value == null || typeof value !== 'string' || value.length <= max;
}

function isOptionalIntWithin(value: unknown, min: number, max: number): boolean {
  if (value == null) return true;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max;
}

function isOptionalSafeNonNegativeInt(value: unknown): boolean {
  if (value == null) return true;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0;
}

function requireFiniteNodeId(target: Record<string, unknown>, key: string, message: string): void {
  const raw = Number(target[key]);
  if (!Number.isFinite(raw)) throw new Error(message);
  target[key] = raw >>> 0;
}

function normalizeOptionalNodeId(
  target: Record<string, unknown>,
  key: string,
  message: string,
): void {
  if (target[key] == null) return;
  const raw = Number(target[key]);
  if (!Number.isFinite(raw)) throw new Error(message);
  target[key] = raw >>> 0;
}

/** `db:saveMessage` payload after {@link validateSaveMessage}. */
export type SaveMessageInput = Record<string, unknown> & {
  sender_id: number;
  sender_name: string;
  payload: string;
  channel: number;
  timestamp: number;
  packetId?: number;
  status?: string;
  error?: string;
  emoji?: number;
  replyId?: number;
  to?: number;
  mqttStatus?: string;
  receivedVia?: string;
};

export function validateSaveMessage(message: unknown): asserts message is SaveMessageInput {
  if (!message || typeof message !== 'object')
    throw new Error('db:saveMessage: message must be an object');
  const m = message as Record<string, unknown>;
  assertValidationRules([
    [typeof m.payload === 'string', 'db:saveMessage: payload must be a string'],
    [
      typeof m.payload === 'string' && m.payload.length <= MAX_PAYLOAD_LENGTH,
      'db:saveMessage: payload too long',
    ],
  ]);
  requireFiniteNodeId(m, 'sender_id', 'db:saveMessage: sender_id must be a finite number');
  normalizeOptionalNodeId(m, 'to', 'db:saveMessage: to must be a finite number');
  safeNonNegativeInt(m.channel);
  assertValidationRules([
    [typeof m.sender_name === 'string', 'db:saveMessage: sender_name must be a string'],
    [
      typeof m.sender_name === 'string' && m.sender_name.length <= MAX_NODE_STRING,
      'db:saveMessage: sender_name too long',
    ],
    [isOptionalStringWithin(m.status, MAX_STATUS_STRING), 'db:saveMessage: status too long'],
    [isOptionalStringWithin(m.error, MAX_STATUS_STRING), 'db:saveMessage: error too long'],
    [
      isOptionalStringWithin(m.mqttStatus, MAX_STATUS_STRING),
      'db:saveMessage: mqttStatus too long',
    ],
    [
      typeof m.timestamp === 'number' || typeof m.timestamp === 'undefined',
      'db:saveMessage: timestamp must be a number',
    ],
    [m.timestamp == null || Number.isFinite(m.timestamp), 'db:saveMessage: invalid timestamp'],
    [
      isOptionalIntWithin(m.rxHops, 0, Number.MAX_SAFE_INTEGER),
      'db:saveMessage: rxHops must be a non-negative integer',
    ],
    [
      isOptionalSafeNonNegativeInt(m.radioNodeId),
      'db:saveMessage: radioNodeId must be a non-negative integer',
    ],
    [
      m.channelKey == null || isChannelIdentityKey(m.channelKey),
      'db:saveMessage: channelKey must be a channel identity key',
    ],
  ]);
}

export function validateSaveNode(
  node: unknown,
): asserts node is Record<string, unknown> & { node_id: number } {
  if (!node || typeof node !== 'object') throw new Error('db:saveNode: node must be an object');
  const n = node as Record<string, unknown>;
  const rawNodeId = Number(n.node_id);
  if (!Number.isFinite(rawNodeId)) throw new Error('db:saveNode: node_id must be a finite number');
  n.node_id = rawNodeId >>> 0;
  const checkStr = (key: string, max: number) => {
    const v = n[key];
    if (v != null && typeof v === 'string' && v.length > max)
      throw new Error(`db:saveNode: ${key} exceeds maximum length`);
  };
  checkStr('long_name', MAX_NODE_STRING);
  checkStr('short_name', 64);
  checkStr('hw_model', MAX_HW_MODEL);
  checkStr('source', 64);
}

export function validateSaveMeshcoreMessage(msg: unknown): asserts msg is SaveMeshcoreMessageInput {
  if (!msg || typeof msg !== 'object')
    throw new Error('db:saveMeshcoreMessage: message must be an object');
  const m = msg as Record<string, unknown>;
  assertValidationRules([
    [typeof m.payload === 'string', 'db:saveMeshcoreMessage: payload must be a string'],
    [
      typeof m.payload === 'string' && m.payload.length <= MAX_PAYLOAD_LENGTH,
      'db:saveMeshcoreMessage: payload too long',
    ],
    [
      typeof m.timestamp === 'number' && Number.isFinite(m.timestamp),
      'db:saveMeshcoreMessage: timestamp must be a finite number',
    ],
    [
      isOptionalStringWithin(m.sender_name, MAX_NODE_STRING),
      'db:saveMeshcoreMessage: sender_name too long',
    ],
    [
      isOptionalStringWithin(m.status, MAX_STATUS_STRING),
      'db:saveMeshcoreMessage: status too long',
    ],
    [
      isOptionalStringWithin(m.meshcore_wire_text, MAX_PAYLOAD_LENGTH),
      'db:saveMeshcoreMessage: meshcore_wire_text too long',
    ],
    [
      m.received_via == null || (typeof m.received_via === 'string' && m.received_via.length <= 8),
      'db:saveMeshcoreMessage: received_via invalid',
    ],
    [
      m.received_via == null || ['rf', 'mqtt', 'both'].includes(m.received_via as string),
      'db:saveMeshcoreMessage: received_via must be rf, mqtt, or both',
    ],
    [
      m.rx_packet_fingerprint == null ||
        (typeof m.rx_packet_fingerprint === 'string' &&
          /^[0-9A-Fa-f]{8}$/.test(m.rx_packet_fingerprint)),
      'db:saveMeshcoreMessage: rx_packet_fingerprint must be 8 hex chars',
    ],
  ]);
  validateMeshcoreMessageLocalOrder(m.local_order);
  assertValidationRules([
    [
      isOptionalIntWithin(m.rx_hops, 0, Number.MAX_SAFE_INTEGER),
      'db:saveMeshcoreMessage: rx_hops must be a non-negative integer',
    ],
    [
      isOptionalIntWithin(m.room_server_id, 0, Number.MAX_SAFE_INTEGER),
      'db:saveMeshcoreMessage: room_server_id must be a non-negative integer',
    ],
  ]);
  normalizeOptionalNodeId(
    m,
    'sender_id',
    'db:saveMeshcoreMessage: sender_id must be a finite number',
  );
  normalizeOptionalNodeId(m, 'to_node', 'db:saveMeshcoreMessage: to_node must be a finite number');
  assertValidationRules([
    [
      isOptionalSafeNonNegativeInt(m.radio_node_id),
      'db:saveMeshcoreMessage: radio_node_id must be a non-negative integer',
    ],
    [
      m.channel_key == null || isChannelIdentityKey(m.channel_key),
      'db:saveMeshcoreMessage: channel_key must be a channel identity key',
    ],
  ]);
}

export function validateSaveMeshcoreContact(contact: unknown): asserts contact is Record<
  string,
  unknown
> & {
  node_id: number;
  public_key: string;
} {
  if (!contact || typeof contact !== 'object')
    throw new Error('db:saveMeshcoreContact: contact must be an object');
  const c = contact as Record<string, unknown>;
  const nodeId = Number(c.node_id);
  assertValidationRules([
    [
      Number.isFinite(nodeId) && nodeId >= 0,
      'db:saveMeshcoreContact: node_id must be a finite non-negative number',
    ],
    [typeof c.public_key === 'string', 'db:saveMeshcoreContact: public_key must be a string'],
    [
      typeof c.public_key === 'string' && c.public_key.length <= 128,
      'db:saveMeshcoreContact: public_key too long',
    ],
    [
      isOptionalStringWithin(c.adv_name, MAX_NODE_STRING),
      'db:saveMeshcoreContact: adv_name too long',
    ],
    [
      isOptionalStringWithin(c.nickname, MAX_NODE_STRING),
      'db:saveMeshcoreContact: nickname too long',
    ],
    [
      isOptionalIntWithin(c.contact_flags, 0, 255),
      'db:saveMeshcoreContact: contact_flags must be 0–255',
    ],
    [
      isOptionalIntWithin(c.hops_away, 0, Number.MAX_SAFE_INTEGER),
      'db:saveMeshcoreContact: hops_away must be a non-negative integer',
    ],
    [
      c.on_radio == null || Number(c.on_radio) === 0 || Number(c.on_radio) === 1,
      'db:saveMeshcoreContact: on_radio must be 0 or 1',
    ],
    [
      isMeshcoreLastSyncedFromRadioValue(c.last_synced_from_radio),
      'db:saveMeshcoreContact: last_synced_from_radio must be a string <= 128',
    ],
    [
      c.create_only == null || typeof c.create_only === 'boolean',
      'db:saveMeshcoreContact: create_only must be a boolean',
    ],
  ]);
}

function buildMeshtasticMessageCore(
  message: SaveMessageInput,
): Pick<
  Parameters<typeof persistMeshtasticMessage>[1],
  | 'sender_id'
  | 'sender_name'
  | 'payload'
  | 'channel'
  | 'timestamp'
  | 'packet_id'
  | 'status'
  | 'error'
  | 'emoji'
  | 'reply_id'
  | 'to_node'
> {
  return {
    sender_id: safeNonNegativeInt(message.sender_id),
    sender_name: message.sender_name,
    payload: message.payload,
    channel: safeNonNegativeInt(message.channel),
    timestamp: message.timestamp,
    packet_id: message.packetId != null ? safeNonNegativeInt(message.packetId) : null,
    status: message.status ?? 'acked',
    error: message.error ?? null,
    emoji: message.emoji != null ? (sanitizeUnicodeReactionScalar(message.emoji) ?? null) : null,
    reply_id: message.replyId != null ? safeNonNegativeInt(message.replyId) : null,
    to_node: message.to != null ? safeNonNegativeInt(message.to) : null,
  };
}

function buildMeshtasticMessageMeta(
  message: SaveMessageInput,
): Pick<
  Parameters<typeof persistMeshtasticMessage>[1],
  | 'mqtt_status'
  | 'received_via'
  | 'reply_preview_text'
  | 'reply_preview_sender'
  | 'rx_hops'
  | 'via_store_forward'
  | 'radio_node_id'
  | 'channel_key'
  | 'received_at'
> {
  const radioNodeId = message.radioNodeId != null ? Number(message.radioNodeId) >>> 0 : 0;
  const validReceivedVia = ['rf', 'mqtt', 'both'];
  return {
    mqtt_status: message.mqttStatus ?? null,
    received_via:
      message.receivedVia != null && validReceivedVia.includes(message.receivedVia)
        ? message.receivedVia
        : null,
    reply_preview_text:
      typeof message.replyPreviewText === 'string' ? message.replyPreviewText : null,
    reply_preview_sender:
      typeof message.replyPreviewSender === 'string' ? message.replyPreviewSender : null,
    rx_hops:
      message.rxHops != null &&
      typeof message.rxHops === 'number' &&
      Number.isFinite(message.rxHops)
        ? Math.trunc(message.rxHops)
        : null,
    via_store_forward: message.viaStoreForward ? 1 : 0,
    radio_node_id: radioNodeId > 0 ? radioNodeId : null,
    channel_key: isChannelIdentityKey(message.channelKey) ? message.channelKey : null,
    received_at: chatReceivedAtForDb(message.receivedAt),
  };
}

export function buildPersistableMeshtasticMessage(
  message: SaveMessageInput,
): Parameters<typeof persistMeshtasticMessage>[1] {
  const identity_id = resolvePersistedMtMcIdentityId(
    message.identity_id ?? message.identityId,
    'db:saveMessage',
  );
  return {
    identity_id,
    ...buildMeshtasticMessageCore(message),
    ...buildMeshtasticMessageMeta(message),
  };
}

function resolveMeshcoreReplyId(m: SaveMeshcoreMessageInput): number | null {
  const replyId = m.reply_id != null ? Number(m.reply_id) : null;
  if (replyId != null && (!Number.isFinite(replyId) || replyId < 0)) {
    throw new Error('db:saveMeshcoreMessage: reply_id must be a non-negative finite number');
  }
  return replyId;
}

function buildMeshcoreMessageIdentity(
  m: SaveMeshcoreMessageInput,
  replyId: number | null,
): Pick<
  Parameters<typeof persistMeshcoreMessage>[1],
  | 'sender_id'
  | 'sender_name'
  | 'payload'
  | 'meshcore_wire_text'
  | 'channel_idx'
  | 'local_order'
  | 'packet_id'
  | 'reply_id'
  | 'to_node'
  | 'room_server_id'
  | 'radio_node_id'
  | 'channel_key'
> {
  const radioNodeId = (() => {
    if (m.radio_node_id == null) return null;
    const radio = Number(m.radio_node_id) >>> 0;
    return radio > 0 ? radio : null;
  })();
  return {
    sender_id: m.sender_id != null ? Number(m.sender_id) >>> 0 : null,
    sender_name: typeof m.sender_name === 'string' ? m.sender_name : null,
    payload: m.payload,
    meshcore_wire_text:
      typeof m.meshcore_wire_text === 'string'
        ? m.meshcore_wire_text.slice(0, MAX_PAYLOAD_LENGTH)
        : null,
    channel_idx: meshcoreMessageChannelIndex(
      m.channel_idx != null ? Math.trunc(Number(m.channel_idx)) : 0,
      m.to_node != null ? Number(m.to_node) >>> 0 : null,
      m.room_server_id != null ? Number(m.room_server_id) : null,
    ),
    local_order: m.local_order != null ? Number(m.local_order) : null,
    packet_id: m.packet_id != null ? Number(m.packet_id) : null,
    reply_id: replyId,
    to_node: m.to_node != null ? Number(m.to_node) >>> 0 : null,
    room_server_id:
      m.room_server_id != null && Number.isFinite(Number(m.room_server_id))
        ? Math.trunc(Number(m.room_server_id))
        : null,
    radio_node_id: radioNodeId,
    channel_key: isChannelIdentityKey(m.channel_key) ? m.channel_key : null,
  };
}

function buildMeshcoreMessageDelivery(
  m: SaveMeshcoreMessageInput,
): Pick<
  Parameters<typeof persistMeshcoreMessage>[1],
  | 'timestamp'
  | 'status'
  | 'emoji'
  | 'received_via'
  | 'rx_packet_fingerprint'
  | 'reply_preview_text'
  | 'reply_preview_sender'
  | 'rx_hops'
  | 'rx_path_hash_bytes'
  | 'received_at'
> {
  const validReceivedVia = ['rf', 'mqtt', 'both'] as const;
  const receivedViaRaw = m.received_via;
  const received_via =
    typeof receivedViaRaw === 'string' &&
    (validReceivedVia as readonly string[]).includes(receivedViaRaw)
      ? receivedViaRaw
      : null;
  return {
    timestamp: effectiveMessageTimestampMs(m.timestamp),
    status: typeof m.status === 'string' ? m.status : 'acked',
    emoji: m.emoji != null ? (sanitizeUnicodeReactionScalar(m.emoji) ?? null) : null,
    received_via,
    rx_packet_fingerprint:
      typeof m.rx_packet_fingerprint === 'string' ? m.rx_packet_fingerprint.toUpperCase() : null,
    reply_preview_text:
      typeof m.reply_preview_text === 'string' ? m.reply_preview_text.slice(0, 50) : null,
    reply_preview_sender:
      typeof m.reply_preview_sender === 'string' ? m.reply_preview_sender.slice(0, 64) : null,
    rx_hops:
      m.rx_hops != null && Number.isFinite(Number(m.rx_hops))
        ? Math.trunc(Number(m.rx_hops))
        : null,
    rx_path_hash_bytes: m.rx_path_hash_bytes == null ? null : Number(m.rx_path_hash_bytes),
    received_at: chatReceivedAtForDb(m.received_at),
  };
}

export function buildMeshcoreMessageRowParams(
  m: SaveMeshcoreMessageInput,
): Parameters<typeof persistMeshcoreMessage>[1] {
  const replyId = resolveMeshcoreReplyId(m);
  const identity_id = resolvePersistedMtMcIdentityId(
    m.identity_id ?? m.identityId,
    'db:saveMeshcoreMessage',
  );
  return {
    identity_id,
    ...buildMeshcoreMessageIdentity(m, replyId),
    ...buildMeshcoreMessageDelivery(m),
  };
}

export function capStatusString(label: string, value: string | undefined | null): string | null {
  if (value == null) return null;
  if (value.length > MAX_STATUS_STRING)
    throw new Error(`${label} exceeds maximum length (${MAX_STATUS_STRING})`);
  return value;
}
