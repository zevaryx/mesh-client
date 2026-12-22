/**
 * MeshCore SQLite IPC (`db:*`: messages, contacts, contact groups, hop/trace/path history).
 *
 * Moved verbatim from `src/main/index.ts`; registered by the Electron main process and the
 * headless server. Writes go through `getDbForIpc` / `finishDbIpcHandler` (db-ipc-lifecycle).
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { ipcMain } from 'electron';

import { isChannelIdentityKey } from '../../shared/channelIdentityKey';
import {
  maxQueryableChatReceiptMs,
  SQL_CHAT_RECEIPT_ORDER_MS,
} from '../../shared/chatReceiptDbOrder';
import { clampQueryLimit } from '../../shared/clampQueryLimit';
import {
  sanitizeMeshcoreAdvLatLonForDb,
  sanitizeMeshcoreLastAdvertForDb,
} from '../../shared/meshcoreContactSanitize';
import { MESHCORE_CONTACTS_BATCH_MAX } from '../../shared/meshcoreContactsBatchLimit';
import { isMeshProtocol } from '../../shared/meshProtocol';
import { effectiveMessageTimestampMs } from '../../shared/messageTimestampSkew';
import { clearChannelMessagesByKey } from '../channelIdentityDb';
import {
  addContactToGroup,
  clearAllProfilesChatHistoryOn,
  clearMeshcoreRepeatersOn,
  clearMeshcoreRoomsOn,
  countMeshcoreContactsOnRadioOn,
  createContactGroup,
  deleteAllMeshcorePathHistory,
  deleteContactGroup,
  deleteMeshcoreContactOn,
  deleteMeshcoreContactsByAge,
  deleteMeshcoreContactsNeverAdvertised,
  deleteMeshcoreContactsWithoutPubkeyOn,
  deleteMeshcorePathHistoryForNode,
  deleteUnresolvedMeshcoreRoomMessageOn,
  forgetMeshcoreContactAdvertOn,
  getAllMeshcoreHopHistoryRows,
  getAllMeshcorePathHistory,
  getContactGroupMembers,
  getContactGroups,
  getDatabase,
  getMeshcoreContactByIdOn,
  getMeshcoreHopHistory,
  getMeshcorePathHistory,
  getMeshcoreTraceHistory,
  markAllMeshcoreContactsOffRadioOn,
  markMeshcoreContactOffRadioOn,
  type MeshcoreContactUpsertParams,
  offloadAllMeshcoreContactsOn,
  pruneMeshcoreContactsByCount,
  pruneMeshcoreMessagesByCountOn,
  pruneMeshcorePathHistory,
  recordMeshcorePathOutcome,
  removeContactFromGroup,
  saveMeshcoreContactsBatch,
  saveMeshcoreHopHistory,
  saveMeshcoreTraceHistory,
  searchMeshcoreMessages,
  updateContactGroup,
  updateMeshcoreContactAdvertOn,
  updateMeshcoreContactFavoritedOn,
  updateMeshcoreContactLastRfOn,
  updateMeshcoreContactNicknameOn,
  updateMeshcoreContactRfTransportOn,
  updateMeshcoreContactTypeOn,
  updateMeshcoreMessageStatusByKeyOn,
  updateMeshcoreMessageStatusOn,
  upsertMeshcorePathHistory,
  wasDatabaseCreatedThisLaunch,
} from '../database';
import { finishDbIpcHandler, finishDbIpcReadHandler, getDbForIpc } from '../db-ipc-lifecycle';
import {
  clearMeshcoreDmMessages,
  parseClearDmOwnNodeIds,
  parseClearDmPeerNodeId,
} from '../dmMessageClear';
import { listMeshcoreDmPeersFromDb } from '../listDmPeers';
import { sanitizeLogMessage } from '../log-service';
import { meshcoreContactInputToUpsertParams } from '../meshcoreContactInput';
import {
  clearMeshcoreMessagesByChannel,
  MESHCORE_MESSAGE_CHANNEL_SQL,
  persistMeshcoreMessage,
  persistMeshcoreMessagesBatch,
} from '../meshcoreMessageChannel';
import { mtMcIdentityMatchSql, offlineIdentityIdForMtMcProtocol } from '../mtMcIdentityDb';
import { assertIpcSender, validateIpcSender } from '../validate-ipc-sender';
import {
  buildMeshcoreMessageRowParams,
  MAX_GROUP_NAME,
  MAX_NODE_STRING,
  MAX_PAYLOAD_LENGTH,
  MAX_STATUS_STRING,
  safeMeshcoreChannelIndex,
  safeMeshcoreRadioNodeId,
  safeNonNegativeInt,
  validateSaveMeshcoreContact,
  validateSaveMeshcoreMessage,
} from './db-ipc-validation';
import { resolvePersistedMtMcIdentityId } from './mt-mc-identity-db-handlers';

/** Min node ID for MeshCore chat stub nodes (derived from meshcoreUtils). */
const MESHCORE_CHAT_STUB_ID_MIN = 0xa0000000 >>> 0;
/** Max node ID for MeshCore chat stub nodes (derived from meshcoreUtils). */
const MESHCORE_CHAT_STUB_ID_MAX = 0xafffffff >>> 0;

/** Upper bound for one `db:saveMeshcoreMessages` batch. */
const MAX_SAVE_MESHCORE_MESSAGES_BATCH = 200;

/** Production ships `identity-hydration.js` beside index.js (out of measured budget). */
export async function registerIdentityHydrationIpc(): Promise<void> {
  try {
    const mod = (
      process.env.VITEST
        ? await import('../identityHydrationSnapshot')
        : await import(pathToFileURL(path.join(__dirname, 'identity-hydration.js')).href)
    ) as {
      registerIdentityHydrationIpcHandlers: (deps: {
        ipcMain: typeof ipcMain;
        assertIpcSender: typeof assertIpcSender;
        getDbForIpc: typeof getDbForIpc;
        finishDbIpcHandler: typeof finishDbIpcHandler;
        wasDatabaseCreatedThisLaunch: typeof wasDatabaseCreatedThisLaunch;
      }) => void;
    };
    mod.registerIdentityHydrationIpcHandlers({
      ipcMain,
      assertIpcSender,
      getDbForIpc,
      finishDbIpcHandler,
      wasDatabaseCreatedThisLaunch,
    });
  } catch (err: unknown) {
    console.error(
      'mcL0131 [main] identity hydration IPC register failed:',
      sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
    );
  }
}

function saveMeshcoreMessagesBatchIpc(
  messages: unknown,
  channel: 'db:saveMeshcoreMessages' | 'db:saveMeshcoreMessagesSync',
): { ok: boolean; changes: number } {
  if (!Array.isArray(messages)) {
    throw new Error(`${channel}: messages must be an array`);
  }
  if (messages.length > MAX_SAVE_MESHCORE_MESSAGES_BATCH) {
    throw new Error(`${channel}: array exceeds ${MAX_SAVE_MESHCORE_MESSAGES_BATCH} rows`);
  }
  const db = getDbForIpc(channel);
  // A missing database is a failed save. A finished INSERT OR IGNORE is ok with changes 0.
  if (!db) return { ok: false, changes: 0 };
  const rowParams: Parameters<typeof persistMeshcoreMessagesBatch>[1] = [];
  for (const message of messages) {
    validateSaveMeshcoreMessage(message);
    rowParams.push(buildMeshcoreMessageRowParams(message));
  }
  const saved = persistMeshcoreMessagesBatch(db, rowParams);
  return { ok: true, changes: saved.changes };
}

/** Register the MeshCore `db:*` handlers. Channel name literals keep check:ipc-contract aligned. */
/**
 * Registers the MeshCore `db:*` handlers. `db:getMessages` and the other identity-hydration
 * channels come from {@link registerIdentityHydrationIpc}.
 */
export function registerMeshcoreDbIpcHandlers(): void {
  ipcMain.handle(
    'db:listMeshcoreDmPeers',
    (event, ownNodeId: unknown, limit?: unknown, identityId?: unknown) => {
      try {
        assertIpcSender(event, 'db:listMeshcoreDmPeers');
        if (typeof ownNodeId !== 'number' || !Number.isFinite(ownNodeId)) return [];
        const db = getDbForIpc('db:listMeshcoreDmPeers');
        if (!db) return [];
        return listMeshcoreDmPeersFromDb(db, ownNodeId, limit, identityId);
      } catch (err) {
        return finishDbIpcReadHandler('db:listMeshcoreDmPeers', err, []);
      }
    },
  );

  ipcMain.handle('db:pruneMeshcoreMessagesByCount', (event, maxCount: number) => {
    if (!validateIpcSender(event))
      throw new Error('db:pruneMeshcoreMessagesByCount: unauthorized sender');
    try {
      const db = getDbForIpc('db:pruneMeshcoreMessagesByCount');
      if (!db) return 0;
      if (typeof maxCount !== 'number' || maxCount < 100 || !isFinite(maxCount))
        return { changes: 0 };
      const cap = Math.floor(maxCount);
      // Room posts keep their own newest `cap` rows (see pruneMeshcoreMessagesByCountOn).
      const { chat, room } = pruneMeshcoreMessagesByCountOn(db, cap);
      const changes = chat + room;
      if (changes > 0) {
        console.debug(
          `[IPC] db:pruneMeshcoreMessagesByCount: pruned ${changes} messages (${room} room posts), keeping newest ${cap} messages and ${cap} room posts`,
        );
      }
      return { changes };
    } catch (err) {
      finishDbIpcHandler('db:pruneMeshcoreMessagesByCount', err);
    }
  });

  ipcMain.handle('db:deleteMeshcoreContactsNeverAdvertised', (event) => {
    if (!validateIpcSender(event))
      throw new Error('db:deleteMeshcoreContactsNeverAdvertised: unauthorized sender');
    try {
      if (!getDbForIpc('db:deleteMeshcoreContactsNeverAdvertised')) return 0;
      const changes = deleteMeshcoreContactsNeverAdvertised();
      if (changes > 0) {
        console.debug(
          `[IPC] db:deleteMeshcoreContactsNeverAdvertised: removed ${changes} contacts`,
        );
      }
      return changes;
    } catch (err) {
      finishDbIpcHandler('db:deleteMeshcoreContactsNeverAdvertised', err);
    }
  });

  ipcMain.handle('db:deleteMeshcoreContactsByAge', (event, days: number) => {
    if (!validateIpcSender(event))
      throw new Error('db:deleteMeshcoreContactsByAge: unauthorized sender');
    try {
      if (!getDbForIpc('db:deleteMeshcoreContactsByAge')) return 0;
      const safeDays = typeof days === 'number' && days > 0 ? Math.floor(days) : 30;
      const changes = deleteMeshcoreContactsByAge(safeDays);
      if (changes > 0) {
        console.debug(
          `[IPC] db:deleteMeshcoreContactsByAge: removed ${changes} contacts older than ${safeDays}d`,
        );
      }
      return changes;
    } catch (err) {
      finishDbIpcHandler('db:deleteMeshcoreContactsByAge', err);
    }
  });

  ipcMain.handle('db:pruneMeshcoreContactsByCount', (event, maxCount: number) => {
    if (!validateIpcSender(event))
      throw new Error('db:pruneMeshcoreContactsByCount: unauthorized sender');
    try {
      if (!getDbForIpc('db:pruneMeshcoreContactsByCount')) return 0;
      const safeMax = typeof maxCount === 'number' && maxCount > 0 ? Math.floor(maxCount) : 5000;
      const changes = pruneMeshcoreContactsByCount(safeMax);
      if (changes > 0) {
        console.debug(`[IPC] db:pruneMeshcoreContactsByCount: removed ${changes} excess contacts`);
      }
      return { changes };
    } catch (err) {
      finishDbIpcHandler('db:pruneMeshcoreContactsByCount', err);
    }
  });

  // ─── IPC: MeshCore database operations ──────────────────────────────
  ipcMain.handle(
    'db:getMeshcoreMessages',
    (event, identityId: unknown, channelIdx?: number, limit = 200) => {
      try {
        assertIpcSender(event, 'db:getMeshcoreMessages');
        const safeLimit = clampQueryLimit(limit, { default: 200, max: 10000 });
        const db = getDbForIpc('db:getMeshcoreMessages');
        if (!db) return [];
        const identity = resolvePersistedMtMcIdentityId(identityId, 'db:getMeshcoreMessages');
        const offlineIdentityId = offlineIdentityIdForMtMcProtocol('meshcore');
        const identityMatch = mtMcIdentityMatchSql();
        const maxReceipt = maxQueryableChatReceiptMs();
        const order = `ORDER BY ${SQL_CHAT_RECEIPT_ORDER_MS} DESC, id DESC LIMIT @limit`;
        if (channelIdx != null) {
          const ch = typeof channelIdx === 'number' ? Math.trunc(channelIdx) : 0;
          const rows = db
            .prepareOnce(
              `SELECT * FROM meshcore_messages WHERE ${identityMatch} AND ${MESHCORE_MESSAGE_CHANNEL_SQL} = @channel ${order}`,
            )
            .all<Record<string, unknown>>({
              identity_id: identity,
              offline_identity_id: offlineIdentityId,
              channel: ch,
              limit: safeLimit,
              max_receipt: maxReceipt,
            });
          rows.reverse();
          return rows.map((row) => ({
            ...row,
            timestamp: effectiveMessageTimestampMs(Number(row.timestamp)),
          }));
        }
        const rows = db
          .prepareOnce(`SELECT * FROM meshcore_messages WHERE ${identityMatch} ${order}`)
          .all<Record<string, unknown>>({
            identity_id: identity,
            offline_identity_id: offlineIdentityId,
            limit: safeLimit,
            max_receipt: maxReceipt,
          });
        rows.reverse();
        return rows.map((row) => ({
          ...row,
          timestamp: effectiveMessageTimestampMs(Number(row.timestamp)),
        }));
      } catch (err) {
        finishDbIpcHandler('db:getMeshcoreMessages', err);
      }
    },
  );

  ipcMain.handle(
    'db:searchMeshcoreMessages',
    (event, identityId: unknown, query: string, limit?: number) => {
      try {
        assertIpcSender(event, 'db:searchMeshcoreMessages');
        if (!getDbForIpc('db:searchMeshcoreMessages')) return [];
        if (typeof query !== 'string' || query.length > 500) return [];
        const identity = resolvePersistedMtMcIdentityId(identityId, 'db:searchMeshcoreMessages');
        return searchMeshcoreMessages(identity, query, Math.min(limit ?? 50, 200));
      } catch (err) {
        finishDbIpcHandler('db:searchMeshcoreMessages', err);
      }
    },
  );

  ipcMain.handle('db:getMeshcoreContacts', (event, identityId: unknown) => {
    try {
      assertIpcSender(event, 'db:getMeshcoreContacts');
      const db = getDbForIpc('db:getMeshcoreContacts');
      if (!db) return [];
      const identity = resolvePersistedMtMcIdentityId(identityId, 'db:getMeshcoreContacts');
      return db.prepareOnce(`SELECT * FROM meshcore_contacts WHERE ${mtMcIdentityMatchSql()}`).all({
        identity_id: identity,
        offline_identity_id: offlineIdentityIdForMtMcProtocol('meshcore'),
      });
    } catch (err) {
      finishDbIpcHandler('db:getMeshcoreContacts', err);
    }
  });

  ipcMain.handle('db:saveMeshcoreMessage', (event, message) => {
    if (!validateIpcSender(event)) throw new Error('db:saveMeshcoreMessage: unauthorized sender');
    try {
      validateSaveMeshcoreMessage(message);
      const rowParams = buildMeshcoreMessageRowParams(message);
      const db = getDbForIpc('db:saveMeshcoreMessage');
      if (!db) return { changes: 0 };
      return persistMeshcoreMessage(db, rowParams);
    } catch (err) {
      finishDbIpcHandler('db:saveMeshcoreMessage', err);
    }
  });

  ipcMain.handle('db:saveMeshcoreMessages', (event, messages) => {
    if (!validateIpcSender(event)) throw new Error('db:saveMeshcoreMessages: unauthorized sender');
    try {
      return saveMeshcoreMessagesBatchIpc(messages, 'db:saveMeshcoreMessages');
    } catch (err) {
      finishDbIpcHandler('db:saveMeshcoreMessages', err);
    }
  });

  /** Sync drain for renderer pagehide/beforeunload — one slice per call (≤200 rows). */
  ipcMain.on('db:saveMeshcoreMessagesSync', (event, messages) => {
    if (!validateIpcSender(event)) {
      event.returnValue = { ok: false, changes: 0 };
      return;
    }
    try {
      const saved = saveMeshcoreMessagesBatchIpc(messages, 'db:saveMeshcoreMessagesSync');
      event.returnValue = { ok: saved.ok, changes: saved.changes };
    } catch (err) {
      console.warn(
        'mcL1569 [db:saveMeshcoreMessagesSync] ' +
          sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      event.returnValue = { ok: false, changes: 0 };
    }
  });

  ipcMain.handle(
    'db:deleteUnresolvedMeshcoreRoomMessage',
    (event, identityId: unknown, key: unknown) => {
      if (!validateIpcSender(event)) {
        throw new Error('db:deleteUnresolvedMeshcoreRoomMessage: unauthorized sender');
      }
      try {
        const db = getDbForIpc('db:deleteUnresolvedMeshcoreRoomMessage');
        if (!db) return { changes: 0 };
        if (key == null || typeof key !== 'object') {
          throw new Error('db:deleteUnresolvedMeshcoreRoomMessage: invalid key');
        }
        const rec = key as Record<string, unknown>;
        const roomServerId = rec.roomServerId;
        const timestamp = rec.timestamp;
        const payload = rec.payload;
        if (
          typeof roomServerId !== 'number' ||
          !Number.isInteger(roomServerId) ||
          roomServerId <= 0
        ) {
          throw new Error('db:deleteUnresolvedMeshcoreRoomMessage: invalid roomServerId');
        }
        if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
          throw new Error('db:deleteUnresolvedMeshcoreRoomMessage: invalid timestamp');
        }
        if (typeof payload !== 'string' || payload.length > MAX_PAYLOAD_LENGTH) {
          throw new Error('db:deleteUnresolvedMeshcoreRoomMessage: invalid payload');
        }
        const identity = resolvePersistedMtMcIdentityId(
          identityId,
          'db:deleteUnresolvedMeshcoreRoomMessage',
        );
        return deleteUnresolvedMeshcoreRoomMessageOn(db, identity, {
          roomServerId,
          timestamp,
          payload,
        });
      } catch (err) {
        finishDbIpcHandler('db:deleteUnresolvedMeshcoreRoomMessage', err);
      }
    },
  );

  ipcMain.handle('db:saveMeshcoreContact', (event, contact) => {
    if (!validateIpcSender(event)) throw new Error('db:saveMeshcoreContact: unauthorized sender');
    try {
      if (!getDbForIpc('db:saveMeshcoreContact')) return { changes: 0 };
      validateSaveMeshcoreContact(contact);
      // The renderer names the mesh profile: a contact without one would land in Home.
      const identity = resolvePersistedMtMcIdentityId(
        contact.identity_id,
        'db:saveMeshcoreContact',
      );
      if (contact.create_only === true) {
        const existing = getMeshcoreContactByIdOn(getDatabase(), identity, contact.node_id);
        const incomingKey = contact.public_key.toLowerCase();
        if (
          existing?.public_key &&
          /^[0-9a-f]{64}$/i.test(existing.public_key) &&
          existing.public_key.toLowerCase() !== incomingKey
        ) {
          throw new Error('db:saveMeshcoreContact: folded node id already has a different key');
        }
      }
      return saveMeshcoreContactsBatch(
        [meshcoreContactInputToUpsertParams(contact)],
        undefined,
        identity,
      );
    } catch (err) {
      finishDbIpcHandler('db:saveMeshcoreContact', err);
    }
  });

  ipcMain.handle(
    'db:saveMeshcoreContactsBatch',
    (event, contacts: unknown, radioSnapshotBefore: unknown, identityId: unknown) => {
      if (!validateIpcSender(event))
        throw new Error('db:saveMeshcoreContactsBatch: unauthorized sender');
      try {
        if (!getDbForIpc('db:saveMeshcoreContactsBatch')) return { changes: 0 };
        if (!Array.isArray(contacts)) {
          throw new Error('db:saveMeshcoreContactsBatch: contacts must be an array');
        }
        // The batch's mesh profile: rows default to it and the snapshot reset touches only it.
        const identity = resolvePersistedMtMcIdentityId(identityId, 'db:saveMeshcoreContactsBatch');
        if (
          radioSnapshotBefore !== undefined &&
          (typeof radioSnapshotBefore !== 'string' ||
            new Date(radioSnapshotBefore).toJSON() !== radioSnapshotBefore)
        ) {
          throw new Error('Invalid snapshot');
        }
        const rows: MeshcoreContactUpsertParams[] = [];
        for (let i = 0; i < contacts.length; i += MESHCORE_CONTACTS_BATCH_MAX) {
          const slice = contacts.slice(i, i + MESHCORE_CONTACTS_BATCH_MAX);
          for (const contact of slice) {
            validateSaveMeshcoreContact(contact);
            rows.push(meshcoreContactInputToUpsertParams(contact));
          }
        }
        return saveMeshcoreContactsBatch(rows, radioSnapshotBefore, identity);
      } catch (err) {
        finishDbIpcHandler('db:saveMeshcoreContactsBatch', err);
      }
    },
  );

  ipcMain.handle(
    'db:updateMeshcoreContactRfTransport',
    (
      event,
      identityId: unknown,
      nodeId: number,
      transportScope: unknown,
      transportReturn: unknown,
    ) => {
      if (!validateIpcSender(event))
        throw new Error('db:updateMeshcoreContactRfTransport: unauthorized sender');
      try {
        const db = getDbForIpc('db:updateMeshcoreContactRfTransport');
        if (!db) return { changes: 0 };
        const identity = resolvePersistedMtMcIdentityId(
          identityId,
          'db:updateMeshcoreContactRfTransport',
        );
        const id = safeNonNegativeInt(nodeId);
        const ts =
          transportScope != null &&
          typeof transportScope === 'number' &&
          Number.isFinite(transportScope)
            ? Math.trunc(transportScope) & 0xffff
            : null;
        const tr =
          transportReturn != null &&
          typeof transportReturn === 'number' &&
          Number.isFinite(transportReturn)
            ? Math.trunc(transportReturn) & 0xffff
            : null;
        updateMeshcoreContactRfTransportOn(db, identity, id, ts, tr);
      } catch (err) {
        finishDbIpcHandler('db:updateMeshcoreContactRfTransport', err);
      }
    },
  );

  ipcMain.handle(
    'db:updateMeshcoreContactNickname',
    (event, identityId: unknown, nodeId: number, nickname: string | null) => {
      if (!validateIpcSender(event))
        throw new Error('db:updateMeshcoreContactNickname: unauthorized sender');
      try {
        const db = getDbForIpc('db:updateMeshcoreContactNickname');
        if (!db) return { changes: 0 };
        const identity = resolvePersistedMtMcIdentityId(
          identityId,
          'db:updateMeshcoreContactNickname',
        );
        const id = safeNonNegativeInt(nodeId);
        if (nickname != null && (typeof nickname !== 'string' || nickname.length > MAX_NODE_STRING))
          throw new Error('db:updateMeshcoreContactNickname: invalid nickname');
        updateMeshcoreContactNicknameOn(db, identity, id, nickname ?? null);
      } catch (err) {
        finishDbIpcHandler('db:updateMeshcoreContactNickname', err);
      }
    },
  );

  ipcMain.handle(
    'db:updateMeshcoreContactFavorited',
    (
      event,
      identityId: unknown,
      nodeId: number,
      favorited: boolean,
      publicKeyHex?: string | null,
    ) => {
      if (!validateIpcSender(event))
        throw new Error('db:updateMeshcoreContactFavorited: unauthorized sender');
      try {
        const identity = resolvePersistedMtMcIdentityId(
          identityId,
          'db:updateMeshcoreContactFavorited',
        );
        const id = safeNonNegativeInt(nodeId);
        if (typeof favorited !== 'boolean') {
          throw new Error('db:updateMeshcoreContactFavorited: favorited must be a boolean');
        }
        if (publicKeyHex != null && typeof publicKeyHex !== 'string') {
          throw new Error(
            'db:updateMeshcoreContactFavorited: publicKeyHex must be a string or null',
          );
        }
        if (publicKeyHex != null && publicKeyHex.length > 128) {
          throw new Error('db:updateMeshcoreContactFavorited: publicKeyHex too long');
        }
        const db = getDbForIpc('db:updateMeshcoreContactFavorited');
        if (!db) return null;
        return updateMeshcoreContactFavoritedOn(db, identity, id, favorited, publicKeyHex);
      } catch (err) {
        finishDbIpcHandler('db:updateMeshcoreContactFavorited', err);
      }
    },
  );

  ipcMain.handle(
    'db:updateMeshcoreMessageSender',
    (event, messageId: number, senderId: number, senderName: string) => {
      if (!validateIpcSender(event))
        throw new Error('db:updateMeshcoreMessageSender: unauthorized sender');
      try {
        const id = messageId;
        const sid = senderId;
        if (!Number.isFinite(id) || id < 1) {
          throw new Error('db:updateMeshcoreMessageSender: invalid messageId');
        }
        if (!Number.isFinite(sid) || sid < 1) {
          throw new Error('db:updateMeshcoreMessageSender: invalid senderId');
        }
        const name = typeof senderName === 'string' ? senderName.trim().slice(0, 64) : '';
        if (!name) throw new Error('db:updateMeshcoreMessageSender: senderName required');
        const db = getDbForIpc('db:updateMeshcoreMessageSender');
        if (!db) return { changes: 0 };
        return db
          .prepareOnce(
            'UPDATE meshcore_messages SET sender_id = @sender_id, sender_name = @sender_name WHERE id = @id',
          )
          .run({ id, sender_id: sid, sender_name: name });
      } catch (err) {
        finishDbIpcHandler('db:updateMeshcoreMessageSender', err);
      }
    },
  );

  ipcMain.handle(
    'db:updateMeshcoreMessageStatus',
    (event, identityId: unknown, packetId: number, status: string) => {
      if (!validateIpcSender(event))
        throw new Error('db:updateMeshcoreMessageStatus: unauthorized sender');
      try {
        const db = getDbForIpc('db:updateMeshcoreMessageStatus');
        if (!db) return { changes: 0 };
        // Two profiles can hold the same packet id; only the sending profile's copy changes.
        const identity = resolvePersistedMtMcIdentityId(
          identityId,
          'db:updateMeshcoreMessageStatus',
        );
        const pid = packetId;
        if (!Number.isFinite(pid))
          throw new Error('db:updateMeshcoreMessageStatus: invalid packetId');
        if (typeof status !== 'string' || status.length > MAX_STATUS_STRING)
          throw new Error('db:updateMeshcoreMessageStatus: invalid status');
        return updateMeshcoreMessageStatusOn(db, identity, pid, status);
      } catch (err) {
        finishDbIpcHandler('db:updateMeshcoreMessageStatus', err);
      }
    },
  );

  ipcMain.handle(
    'db:updateMeshcoreMessageStatusByKey',
    (
      event,
      identityId: unknown,
      senderId: number,
      timestamp: number,
      channelIdx: number,
      payload: string,
      status: string,
    ) => {
      if (!validateIpcSender(event))
        throw new Error('db:updateMeshcoreMessageStatusByKey: unauthorized sender');
      try {
        const db = getDbForIpc('db:updateMeshcoreMessageStatusByKey');
        if (!db) return { changes: 0 };
        const identity = resolvePersistedMtMcIdentityId(
          identityId,
          'db:updateMeshcoreMessageStatusByKey',
        );
        const sid = senderId;
        const ts = timestamp;
        const ch = Math.trunc(channelIdx);
        if (!Number.isFinite(sid) || sid < 0)
          throw new Error('db:updateMeshcoreMessageStatusByKey: invalid senderId');
        if (!Number.isFinite(ts))
          throw new Error('db:updateMeshcoreMessageStatusByKey: invalid timestamp');
        if (!Number.isFinite(ch))
          throw new Error('db:updateMeshcoreMessageStatusByKey: invalid channelIdx');
        if (typeof payload !== 'string')
          throw new Error('db:updateMeshcoreMessageStatusByKey: payload must be a string');
        if (payload.length > MAX_PAYLOAD_LENGTH)
          throw new Error('db:updateMeshcoreMessageStatusByKey: payload too long');
        if (typeof status !== 'string' || status.length > MAX_STATUS_STRING)
          throw new Error('db:updateMeshcoreMessageStatusByKey: invalid status');
        return updateMeshcoreMessageStatusByKeyOn(
          db,
          identity,
          { senderId: sid, timestamp: ts, channelIdx: ch, payload },
          status,
        );
      } catch (err) {
        finishDbIpcHandler('db:updateMeshcoreMessageStatusByKey', err);
      }
    },
  );

  ipcMain.handle('db:deleteMeshcoreContact', (event, identityId: unknown, nodeId: number) => {
    if (!validateIpcSender(event)) throw new Error('db:deleteMeshcoreContact: unauthorized sender');
    try {
      const db = getDbForIpc('db:deleteMeshcoreContact');
      if (!db) return { changes: 0 };
      const identity = resolvePersistedMtMcIdentityId(identityId, 'db:deleteMeshcoreContact');
      const id = safeNonNegativeInt(nodeId);
      return deleteMeshcoreContactOn(db, identity, id);
    } catch (err) {
      finishDbIpcHandler('db:deleteMeshcoreContact', err);
    }
  });

  ipcMain.handle('db:clearMeshcoreMessages', (event, identityId: unknown) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    try {
      const db = getDbForIpc('db:clearMeshcoreMessages');
      if (!db) return { changes: 0 };
      const identity = resolvePersistedMtMcIdentityId(identityId, 'db:clearMeshcoreMessages');
      return db.prepareOnce(`DELETE FROM meshcore_messages WHERE ${mtMcIdentityMatchSql()}`).run({
        identity_id: identity,
        offline_identity_id: offlineIdentityIdForMtMcProtocol('meshcore'),
      });
    } catch (err) {
      finishDbIpcHandler('db:clearMeshcoreMessages', err);
    }
  });

  ipcMain.handle('db:getMeshcoreMessageChannels', (event) => {
    try {
      assertIpcSender(event, 'db:getMeshcoreMessageChannels');
      const db = getDbForIpc('db:getMeshcoreMessageChannels');
      if (!db) return [];
      return db
        .prepareOnce(
          `SELECT DISTINCT ${MESHCORE_MESSAGE_CHANNEL_SQL} AS channel FROM meshcore_messages ORDER BY channel`,
        )
        .all();
    } catch (err) {
      finishDbIpcHandler('db:getMeshcoreMessageChannels', err);
    }
  });

  ipcMain.handle(
    'db:clearMeshcoreMessagesByChannel',
    (
      event,
      channelIdx: number,
      radioNodeId: number,
      channelKey?: unknown,
      identityId?: unknown,
    ) => {
      if (!validateIpcSender(event)) {
        throw new Error('IPC sender validation failed');
      }
      try {
        const db = getDbForIpc('db:clearMeshcoreMessagesByChannel');
        if (!db) return { changes: 0 };
        const ch = safeMeshcoreChannelIndex(channelIdx);
        const radio = safeMeshcoreRadioNodeId(radioNodeId);
        const identity = resolvePersistedMtMcIdentityId(
          identityId,
          'db:clearMeshcoreMessagesByChannel',
        );
        const result =
          ch >= 0 && isChannelIdentityKey(channelKey)
            ? clearChannelMessagesByKey(db, 'meshcore', identity, ch, radio, channelKey)
            : clearMeshcoreMessagesByChannel(db, identity, ch, radio);
        console.debug(
          `[IPC] db:clearMeshcoreMessagesByChannel: deleted ${result.changes} messages from channel_idx ${ch} radio_node_id ${radio}`,
        );
        return result;
      } catch (err) {
        finishDbIpcHandler('db:clearMeshcoreMessagesByChannel', err);
      }
    },
  );

  ipcMain.handle(
    'db:clearMeshcoreDmMessages',
    (event, identityId: unknown, peerNodeId: unknown, ownNodeIds?: unknown) => {
      try {
        assertIpcSender(event, 'db:clearMeshcoreDmMessages');
        const db = getDbForIpc('db:clearMeshcoreDmMessages');
        if (!db) return { changes: 0 };
        const identity = resolvePersistedMtMcIdentityId(identityId, 'db:clearMeshcoreDmMessages');
        const peer = parseClearDmPeerNodeId(peerNodeId, 'db:clearMeshcoreDmMessages');
        const own = parseClearDmOwnNodeIds(ownNodeIds);
        const result = clearMeshcoreDmMessages(db, identity, peer, own);
        console.debug(
          `[IPC] db:clearMeshcoreDmMessages: deleted ${result.changes} messages for peer ${peer}`,
        );
        return result;
      } catch (err) {
        finishDbIpcHandler('db:clearMeshcoreDmMessages', err);
      }
    },
  );

  ipcMain.handle('db:clearMeshcoreContacts', (event, identityId: unknown) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    try {
      const db = getDbForIpc('db:clearMeshcoreContacts');
      if (!db) return { changes: 0 };
      const identity = resolvePersistedMtMcIdentityId(identityId, 'db:clearMeshcoreContacts');
      return db.prepareOnce(`DELETE FROM meshcore_contacts WHERE ${mtMcIdentityMatchSql()}`).run({
        identity_id: identity,
        offline_identity_id: offlineIdentityIdForMtMcProtocol('meshcore'),
      });
    } catch (err) {
      finishDbIpcHandler('db:clearMeshcoreContacts', err);
    }
  });

  // Clear All Local Data: every mesh profile's chat history for one protocol.
  ipcMain.handle('db:clearAllProfilesChatHistory', (event, protocol: unknown) => {
    if (!validateIpcSender(event)) {
      throw new Error('db:clearAllProfilesChatHistory: unauthorized sender');
    }
    try {
      if (typeof protocol !== 'string' || !isMeshProtocol(protocol)) {
        throw new Error('db:clearAllProfilesChatHistory: invalid protocol');
      }
      const db = getDbForIpc('db:clearAllProfilesChatHistory');
      if (!db) return { changes: 0 };
      return clearAllProfilesChatHistoryOn(db, protocol);
    } catch (err) {
      finishDbIpcHandler('db:clearAllProfilesChatHistory', err);
    }
  });

  // Deletes only non-favorited Repeater-type contacts (contact_type = 2), leaving Chat and Room
  // contacts intact.
  ipcMain.handle('db:clearMeshcoreRepeaters', (event, identityId: unknown) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    try {
      const db = getDbForIpc('db:clearMeshcoreRepeaters');
      if (!db) return { changes: 0 };
      const identity = resolvePersistedMtMcIdentityId(identityId, 'db:clearMeshcoreRepeaters');
      return clearMeshcoreRepeatersOn(db, identity);
    } catch (err) {
      finishDbIpcHandler('db:clearMeshcoreRepeaters', err);
    }
  });

  // Deletes only non-favorited Room-type contacts (contact_type = 3), leaving Chat and Repeater contacts intact.
  ipcMain.handle('db:clearMeshcoreRooms', (event, identityId: unknown) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    try {
      const db = getDbForIpc('db:clearMeshcoreRooms');
      if (!db) return { changes: 0 };
      const identity = resolvePersistedMtMcIdentityId(identityId, 'db:clearMeshcoreRooms');
      return clearMeshcoreRoomsOn(db, identity);
    } catch (err) {
      finishDbIpcHandler('db:clearMeshcoreRooms', err);
    }
  });

  // Marks one mesh profile's contacts as not on radio (on_radio = 0).
  ipcMain.handle('db:markAllMeshcoreContactsOffRadio', (event, identityId: unknown) => {
    if (!validateIpcSender(event))
      throw new Error('db:markAllMeshcoreContactsOffRadio: unauthorized sender');
    try {
      const db = getDbForIpc('db:markAllMeshcoreContactsOffRadio');
      if (!db) return { changes: 0 };
      const identity = resolvePersistedMtMcIdentityId(
        identityId,
        'db:markAllMeshcoreContactsOffRadio',
      );
      return markAllMeshcoreContactsOffRadioOn(db, identity);
    } catch (err) {
      finishDbIpcHandler('db:markAllMeshcoreContactsOffRadio', err);
    }
  });

  // Returns count of contacts currently marked as on_radio = 1.
  // Contacts on the radio for one mesh profile (other profiles' rows are other radios' tables).
  ipcMain.handle('db:getMeshcoreContactCount', (event, identityId: unknown) => {
    try {
      assertIpcSender(event, 'db:getMeshcoreContactCount');
      const db = getDbForIpc('db:getMeshcoreContactCount');
      if (!db) return 0;
      const identity = resolvePersistedMtMcIdentityId(identityId, 'db:getMeshcoreContactCount');
      return countMeshcoreContactsOnRadioOn(db, identity);
    } catch (err) {
      finishDbIpcHandler('db:getMeshcoreContactCount', err);
    }
  });

  // Deletes one profile's contacts without pubkey, excluding chat stub nodes.
  // Returns { deleted, excludedStubCount }.
  ipcMain.handle('db:deleteMeshcoreContactsWithoutPubkey', (event, identityId: unknown) => {
    if (!validateIpcSender(event))
      throw new Error('db:deleteMeshcoreContactsWithoutPubkey: unauthorized sender');
    try {
      const db = getDbForIpc('db:deleteMeshcoreContactsWithoutPubkey');
      if (!db) return { changes: 0 };
      const identity = resolvePersistedMtMcIdentityId(
        identityId,
        'db:deleteMeshcoreContactsWithoutPubkey',
      );
      return deleteMeshcoreContactsWithoutPubkeyOn(
        db,
        identity,
        MESHCORE_CHAT_STUB_ID_MIN,
        MESHCORE_CHAT_STUB_ID_MAX,
      );
    } catch (err) {
      finishDbIpcHandler('db:deleteMeshcoreContactsWithoutPubkey', err);
    }
  });

  // Offloads one profile's contacts with pubkey from radio (sets on_radio = 0). Returns count offloaded.
  ipcMain.handle('db:offloadAllMeshcoreContacts', (event, identityId: unknown) => {
    if (!validateIpcSender(event))
      throw new Error('db:offloadAllMeshcoreContacts: unauthorized sender');
    try {
      const db = getDbForIpc('db:offloadAllMeshcoreContacts');
      if (!db) return { changes: 0 };
      const identity = resolvePersistedMtMcIdentityId(identityId, 'db:offloadAllMeshcoreContacts');
      return offloadAllMeshcoreContactsOn(db, identity);
    } catch (err) {
      finishDbIpcHandler('db:offloadAllMeshcoreContacts', err);
    }
  });

  // Mark one profile's contact off-radio by public_key (CONTACT_DELETED push). Returns { changes }.
  ipcMain.handle(
    'db:markMeshcoreContactOffRadio',
    (event, identityId: unknown, publicKeyHex: unknown) => {
      if (!validateIpcSender(event))
        throw new Error('db:markMeshcoreContactOffRadio: unauthorized sender');
      try {
        if (typeof publicKeyHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(publicKeyHex)) {
          throw new Error('db:markMeshcoreContactOffRadio: public_key must be 64 hex chars');
        }
        const db = getDbForIpc('db:markMeshcoreContactOffRadio');
        if (!db) return { changes: 0 };
        const identity = resolvePersistedMtMcIdentityId(
          identityId,
          'db:markMeshcoreContactOffRadio',
        );
        return markMeshcoreContactOffRadioOn(db, identity, publicKeyHex.toLowerCase());
      } catch (err) {
        return finishDbIpcReadHandler('db:markMeshcoreContactOffRadio', err, { changes: 0 });
      }
    },
  );

  // Get a single contact by node_id (returns on_radio status).
  ipcMain.handle('db:getMeshcoreContactById', (event, identityId: unknown, nodeId: number) => {
    try {
      assertIpcSender(event, 'db:getMeshcoreContactById');
      const db = getDbForIpc('db:getMeshcoreContactById');
      if (!db) return null;
      // null asks for any profile's row (public-key lookups); otherwise one profile's row.
      const identity =
        identityId === null
          ? null
          : resolvePersistedMtMcIdentityId(identityId, 'db:getMeshcoreContactById');
      return getMeshcoreContactByIdOn(db, identity, safeNonNegativeInt(nodeId)) ?? null;
    } catch (err) {
      finishDbIpcHandler('db:getMeshcoreContactById', err);
    }
  });

  ipcMain.handle('db:getContactGroups', (event, selfNodeId: number) => {
    try {
      assertIpcSender(event, 'db:getContactGroups');
      if (!getDbForIpc('db:getContactGroups')) return [];
      return getContactGroups(safeNonNegativeInt(selfNodeId));
    } catch (err) {
      finishDbIpcHandler('db:getContactGroups', err);
    }
  });

  ipcMain.handle('db:createContactGroup', (event, selfNodeId: number, name: string) => {
    if (!validateIpcSender(event)) throw new Error('db:createContactGroup: unauthorized sender');
    try {
      if (!getDbForIpc('db:createContactGroup')) return null;
      const id = safeNonNegativeInt(selfNodeId);
      if (typeof name !== 'string' || name.trim().length === 0)
        throw new Error('db:createContactGroup: name must be a non-empty string');
      if (name.length > MAX_GROUP_NAME) throw new Error('db:createContactGroup: name too long');
      return createContactGroup(id, name.trim());
    } catch (err) {
      finishDbIpcHandler('db:createContactGroup', err);
    }
  });

  ipcMain.handle('db:updateContactGroup', (event, groupId: number, name: string) => {
    if (!validateIpcSender(event)) throw new Error('db:updateContactGroup: unauthorized sender');
    try {
      if (!getDbForIpc('db:updateContactGroup')) return;
      const id = safeNonNegativeInt(groupId);
      if (typeof name !== 'string' || name.trim().length === 0)
        throw new Error('db:updateContactGroup: name must be a non-empty string');
      if (name.length > MAX_GROUP_NAME) throw new Error('db:updateContactGroup: name too long');
      updateContactGroup(id, name.trim());
    } catch (err) {
      finishDbIpcHandler('db:updateContactGroup', err);
    }
  });

  ipcMain.handle('db:deleteContactGroup', (event, groupId: number) => {
    if (!validateIpcSender(event)) throw new Error('db:deleteContactGroup: unauthorized sender');
    try {
      if (!getDbForIpc('db:deleteContactGroup')) return;
      deleteContactGroup(safeNonNegativeInt(groupId));
    } catch (err) {
      finishDbIpcHandler('db:deleteContactGroup', err);
    }
  });

  ipcMain.handle('db:addContactToGroup', (event, groupId: number, contactNodeId: number) => {
    if (!validateIpcSender(event)) throw new Error('db:addContactToGroup: unauthorized sender');
    try {
      if (!getDbForIpc('db:addContactToGroup')) return;
      addContactToGroup(safeNonNegativeInt(groupId), safeNonNegativeInt(contactNodeId));
    } catch (err) {
      finishDbIpcHandler('db:addContactToGroup', err);
    }
  });

  ipcMain.handle('db:removeContactFromGroup', (event, groupId: number, contactNodeId: number) => {
    if (!validateIpcSender(event))
      throw new Error('db:removeContactFromGroup: unauthorized sender');
    try {
      if (!getDbForIpc('db:removeContactFromGroup')) return;
      removeContactFromGroup(safeNonNegativeInt(groupId), safeNonNegativeInt(contactNodeId));
    } catch (err) {
      finishDbIpcHandler('db:removeContactFromGroup', err);
    }
  });

  ipcMain.handle('db:getContactGroupMembers', (event, groupId: number) => {
    try {
      assertIpcSender(event, 'db:getContactGroupMembers');
      if (!getDbForIpc('db:getContactGroupMembers')) return [];
      return getContactGroupMembers(safeNonNegativeInt(groupId));
    } catch (err) {
      finishDbIpcHandler('db:getContactGroupMembers', err);
    }
  });

  ipcMain.handle(
    'db:updateMeshcoreContactAdvert',
    (
      event,
      identityId: unknown,
      nodeId: number,
      lastAdvert: number | null,
      advLat: number | null,
      advLon: number | null,
      advName?: string | null,
    ) => {
      if (!validateIpcSender(event))
        throw new Error('db:updateMeshcoreContactAdvert: unauthorized sender');
      try {
        const identity = resolvePersistedMtMcIdentityId(
          identityId,
          'db:updateMeshcoreContactAdvert',
        );
        const safeNodeId = safeNonNegativeInt(nodeId);
        if (advName != null && (typeof advName !== 'string' || advName.length > MAX_NODE_STRING)) {
          throw new Error('db:updateMeshcoreContactAdvert: invalid adv_name');
        }
        const db = getDbForIpc('db:updateMeshcoreContactAdvert');
        if (!db) return { changes: 0 };
        const coords = sanitizeMeshcoreAdvLatLonForDb(advLat, advLon);
        updateMeshcoreContactAdvertOn(
          db,
          identity,
          safeNodeId,
          sanitizeMeshcoreLastAdvertForDb(lastAdvert),
          coords.adv_lat,
          coords.adv_lon,
          advName === undefined ? undefined : (advName ?? null),
        );
      } catch (err) {
        console.error(
          'mcL0133 [IPC] db:updateMeshcoreContactAdvert error:',
          sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
        );
        throw err;
      }
    },
  );

  ipcMain.handle(
    'db:forgetMeshcoreContactAdvert',
    (event, identityId: unknown, nodeId: number, opts?: { clearPosition?: boolean }) => {
      if (!validateIpcSender(event))
        throw new Error('db:forgetMeshcoreContactAdvert: unauthorized sender');
      try {
        const db = getDbForIpc('db:forgetMeshcoreContactAdvert');
        if (!db) return { changes: 0 };
        const identity = resolvePersistedMtMcIdentityId(
          identityId,
          'db:forgetMeshcoreContactAdvert',
        );
        return forgetMeshcoreContactAdvertOn(
          db,
          identity,
          safeNonNegativeInt(nodeId),
          opts?.clearPosition === true,
        );
      } catch (err) {
        console.error(
          'mcL0134 [IPC] db:forgetMeshcoreContactAdvert error:',
          sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
        );
        throw err;
      }
    },
  );

  ipcMain.handle(
    'db:updateMeshcoreContactType',
    (event, identityId: unknown, nodeId: number, contactType: number) => {
      if (!validateIpcSender(event))
        throw new Error('db:updateMeshcoreContactType: unauthorized sender');
      try {
        const db = getDbForIpc('db:updateMeshcoreContactType');
        if (!db) return { changes: 0 };
        const identity = resolvePersistedMtMcIdentityId(identityId, 'db:updateMeshcoreContactType');
        updateMeshcoreContactTypeOn(
          db,
          identity,
          safeNonNegativeInt(nodeId),
          safeNonNegativeInt(contactType),
        );
      } catch (err) {
        console.error(
          'mcL0135 [IPC] db:updateMeshcoreContactType error:',
          sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
        );
        throw err;
      }
    },
  );

  ipcMain.handle(
    'db:updateMeshcoreContactLastRf',
    (
      event,
      identityId: unknown,
      nodeId: number,
      lastSnr: number,
      lastRssi: number,
      hops?: number | null,
      timestamp?: number | null,
    ) => {
      if (!validateIpcSender(event))
        throw new Error('db:updateMeshcoreContactLastRf: unauthorized sender');
      try {
        const db = getDbForIpc('db:updateMeshcoreContactLastRf');
        if (!db) return { changes: 0 };
        const identity = resolvePersistedMtMcIdentityId(
          identityId,
          'db:updateMeshcoreContactLastRf',
        );
        const safeNodeId = safeNonNegativeInt(nodeId);
        if (typeof lastSnr !== 'number' || !Number.isFinite(lastSnr)) {
          throw new Error('db:updateMeshcoreContactLastRf: lastSnr must be a finite number');
        }
        if (typeof lastRssi !== 'number' || !Number.isFinite(lastRssi)) {
          throw new Error('db:updateMeshcoreContactLastRf: lastRssi must be a finite number');
        }
        updateMeshcoreContactLastRfOn(
          db,
          identity,
          safeNodeId,
          lastSnr,
          lastRssi,
          hops ?? null,
          sanitizeMeshcoreLastAdvertForDb(timestamp ?? null),
        );
      } catch (err) {
        console.error(
          'mcL0136 [IPC] db:updateMeshcoreContactLastRf error:',
          sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
        );
        throw err;
      }
    },
  );

  ipcMain.handle(
    'db:saveMeshcoreHopHistory',
    (
      event,
      nodeId: number,
      timestamp: number,
      hops: number | null,
      snr: number | null,
      rssi: number | null,
    ) => {
      if (!validateIpcSender(event))
        throw new Error('db:saveMeshcoreHopHistory: unauthorized sender');
      try {
        if (!getDbForIpc('db:saveMeshcoreHopHistory')) return false;
        saveMeshcoreHopHistory(nodeId, timestamp, hops, snr, rssi);
        return true;
      } catch (err) {
        finishDbIpcHandler('db:saveMeshcoreHopHistory', err);
      }
    },
  );

  ipcMain.handle('db:getMeshcoreHopHistory', (event, nodeId: number) => {
    try {
      assertIpcSender(event, 'db:getMeshcoreHopHistory');
      if (!getDbForIpc('db:getMeshcoreHopHistory')) return [];
      return getMeshcoreHopHistory(nodeId);
    } catch (err) {
      finishDbIpcHandler('db:getMeshcoreHopHistory', err);
    }
  });

  ipcMain.handle('db:getAllMeshcoreHopHistory', (event) => {
    try {
      assertIpcSender(event, 'db:getAllMeshcoreHopHistory');
      if (!getDbForIpc('db:getAllMeshcoreHopHistory')) return [];
      return getAllMeshcoreHopHistoryRows();
    } catch (err) {
      finishDbIpcHandler('db:getAllMeshcoreHopHistory', err);
    }
  });

  ipcMain.handle(
    'db:saveMeshcoreTraceHistory',
    (
      event,
      nodeId: number,
      timestamp: number,
      pathLen: number | null,
      pathSnrs: number[],
      lastSnr: number | null,
      tag: number,
    ) => {
      if (!validateIpcSender(event))
        throw new Error('db:saveMeshcoreTraceHistory: unauthorized sender');
      try {
        if (!getDbForIpc('db:saveMeshcoreTraceHistory')) return false;
        saveMeshcoreTraceHistory(nodeId, timestamp, pathLen, pathSnrs, lastSnr, tag);
        return true;
      } catch (err) {
        finishDbIpcHandler('db:saveMeshcoreTraceHistory', err);
      }
    },
  );

  ipcMain.handle('db:getMeshcoreTraceHistory', (event, nodeId: number) => {
    try {
      assertIpcSender(event, 'db:getMeshcoreTraceHistory');
      if (!getDbForIpc('db:getMeshcoreTraceHistory')) return [];
      return getMeshcoreTraceHistory(nodeId);
    } catch (err) {
      finishDbIpcHandler('db:getMeshcoreTraceHistory', err);
    }
  });

  ipcMain.handle('db:pruneMeshcorePathHistory', (event, nodeId: number) => {
    if (!validateIpcSender(event))
      throw new Error('db:pruneMeshcorePathHistory: unauthorized sender');
    try {
      if (!getDbForIpc('db:pruneMeshcorePathHistory')) return false;
      pruneMeshcorePathHistory(nodeId);
      return true;
    } catch (err) {
      finishDbIpcHandler('db:pruneMeshcorePathHistory', err);
    }
  });

  ipcMain.handle(
    'db:upsertMeshcorePathHistory',
    (
      event,
      nodeId: number,
      pathHash: string,
      hopCount: number,
      pathBytes: number[],
      wasFloodDiscovery: boolean,
      routeWeight: number,
    ) => {
      if (!validateIpcSender(event))
        throw new Error('db:upsertMeshcorePathHistory: unauthorized sender');
      try {
        if (!getDbForIpc('db:upsertMeshcorePathHistory')) return false;
        upsertMeshcorePathHistory(
          nodeId,
          pathHash,
          hopCount,
          pathBytes,
          wasFloodDiscovery,
          routeWeight,
        );
        return true;
      } catch (err) {
        finishDbIpcHandler('db:upsertMeshcorePathHistory', err);
      }
    },
  );

  ipcMain.handle(
    'db:recordMeshcorePathOutcome',
    (event, nodeId: number, pathHash: string, success: boolean, tripTimeMs?: number) => {
      if (!validateIpcSender(event))
        throw new Error('db:recordMeshcorePathOutcome: unauthorized sender');
      try {
        if (!getDbForIpc('db:recordMeshcorePathOutcome')) return false;
        recordMeshcorePathOutcome(nodeId, pathHash, success, tripTimeMs);
        return true;
      } catch (err) {
        finishDbIpcHandler('db:recordMeshcorePathOutcome', err);
      }
    },
  );

  ipcMain.handle('db:getAllMeshcorePathHistory', (event) => {
    try {
      assertIpcSender(event, 'db:getAllMeshcorePathHistory');
      if (!getDbForIpc('db:getAllMeshcorePathHistory')) return [];
      return getAllMeshcorePathHistory();
    } catch (err) {
      finishDbIpcHandler('db:getAllMeshcorePathHistory', err);
    }
  });

  ipcMain.handle('db:getMeshcorePathHistory', (event, nodeId: number) => {
    try {
      assertIpcSender(event, 'db:getMeshcorePathHistory');
      if (!getDbForIpc('db:getMeshcorePathHistory')) return [];
      return getMeshcorePathHistory(nodeId);
    } catch (err) {
      finishDbIpcHandler('db:getMeshcorePathHistory', err);
    }
  });

  ipcMain.handle('db:deleteMeshcorePathHistoryForNode', (event, nodeId: number) => {
    if (!validateIpcSender(event))
      throw new Error('db:deleteMeshcorePathHistoryForNode: unauthorized sender');
    try {
      if (!getDbForIpc('db:deleteMeshcorePathHistoryForNode')) return false;
      deleteMeshcorePathHistoryForNode(nodeId);
      return true;
    } catch (err) {
      finishDbIpcHandler('db:deleteMeshcorePathHistoryForNode', err);
    }
  });

  ipcMain.handle('db:deleteAllMeshcorePathHistory', (event) => {
    if (!validateIpcSender(event))
      throw new Error('db:deleteAllMeshcorePathHistory: unauthorized sender');
    try {
      if (!getDbForIpc('db:deleteAllMeshcorePathHistory')) return false;
      deleteAllMeshcorePathHistory();
      return true;
    } catch (err) {
      finishDbIpcHandler('db:deleteAllMeshcorePathHistory', err);
    }
  });

  ipcMain.handle(
    'db:getMeshcoreMessagesForHydration',
    async (
      event,
      identityId: unknown,
      limits?: {
        globalLimit?: number;
        perChannelLimit?: number;
        roomLimit?: number;
      },
    ) => {
      try {
        assertIpcSender(event, 'db:getMeshcoreMessagesForHydration');
        const db = getDbForIpc('db:getMeshcoreMessagesForHydration');
        if (!db) return [];
        const identity = resolvePersistedMtMcIdentityId(
          identityId,
          'db:getMeshcoreMessagesForHydration',
        );
        const mod: unknown = process.env.VITEST
          ? await import('../meshcoreHydrationSelect')
          : await import(pathToFileURL(path.join(__dirname, 'identity-hydration.js')).href);
        if (
          typeof mod !== 'object' ||
          mod == null ||
          !('selectMeshcoreMessagesForHydration' in mod) ||
          typeof mod.selectMeshcoreMessagesForHydration !== 'function'
        ) {
          throw new Error(
            'db:getMeshcoreMessagesForHydration: missing selectMeshcoreMessagesForHydration',
          );
        }
        const { selectMeshcoreMessagesForHydration } = mod as {
          selectMeshcoreMessagesForHydration: (
            database: NonNullable<ReturnType<typeof getDbForIpc>>,
            identityId: string,
            loadLimits?: {
              globalLimit?: number;
              perChannelLimit?: number;
              roomLimit?: number;
            },
          ) => Record<string, unknown>[];
        };
        // Defaults match src/shared/meshcoreMessageHydration.ts (500 / 100 / 200).
        const rows = selectMeshcoreMessagesForHydration(db, identity, {
          globalLimit: clampQueryLimit(limits?.globalLimit, { default: 500, max: 10000 }),
          perChannelLimit: clampQueryLimit(limits?.perChannelLimit, { default: 100, max: 10000 }),
          roomLimit: clampQueryLimit(limits?.roomLimit, { default: 200, max: 10000 }),
        });
        return rows.map((row) => ({
          ...row,
          timestamp: effectiveMessageTimestampMs(Number(row.timestamp)),
        }));
      } catch (err) {
        finishDbIpcHandler('db:getMeshcoreMessagesForHydration', err);
      }
    },
  );
}
