/**
 * Meshtastic SQLite IPC (`db:*`: messages, nodes, notes, positions, retention/pruning).
 *
 * Moved verbatim from `src/main/index.ts`; registered by the Electron main process and the
 * headless server. Writes go through `getDbForIpc` / `finishDbIpcHandler` (db-ipc-lifecycle).
 */
import { app, ipcMain } from 'electron';

import { isChannelIdentityKey } from '../../shared/channelIdentityKey';
import { clampQueryLimit } from '../../shared/clampQueryLimit';
import {
  IDENTITY_HYDRATION_INITIAL_NODE_LIMIT,
  IDENTITY_HYDRATION_NODE_LIMIT_MAX,
} from '../../shared/identityNodeHydrationLimits';
import { NODES_LAST_HEARD_SEC_SQL, normalizeLastHeardToUnixSec } from '../../shared/lastHeardUnits';
import { sanitizeMemoryGauges } from '../../shared/memoryGauges';
import {
  backfillChannelKeys,
  type ChannelKeyBackfillEntry,
  clearMeshtasticMessagesByChannel,
} from '../channelIdentityDb';
import { countNodeListRows, readMeshtasticListableNodesPage } from '../countNodeListRows';
import {
  DB_SAVE_NODE_PATH_MAX_BYTES,
  deleteFailedMeshcoreOutboundOn,
  deleteNodesBySource,
  deleteNodesWithoutLongname,
  MAX_SAVE_NODES_BATCH,
  migrateRfStubNodes,
  pruneMessagesByCountOn,
  prunePositionHistory,
  prunePositionHistoryPerNode,
  sanitizeExemptNodeIdsArg,
  saveNodeRow,
  saveNodesBatch,
  searchMessages,
  toNodeUpsertParams,
  upsertNodePath,
} from '../database';
import type { NodeSqliteDB } from '../db-compat';
import { finishDbIpcHandler, finishDbIpcReadHandler, getDbForIpc } from '../db-ipc-lifecycle';
import { runDatabaseMaintenance } from '../dbMaintenance';
import {
  clearMeshtasticDmMessages,
  parseClearDmOwnNodeIds,
  parseClearDmPeerNodeId,
} from '../dmMessageClear';
import { listMeshtasticDmPeersFromDb } from '../listDmPeers';
import { saveNodeRowViaSibling, toNodeUpsertParamsViaSibling } from '../loadNodeUpsert';
import { sanitizeLogMessage } from '../log-service';
import { decodePathPayload, isPathPacket } from '../meshcore-path-decoder';
import {
  deleteFailedMeshtasticOutboundOn,
  deleteMeshtasticMessageByPacketIdOn,
  persistMeshtasticMessage,
  updateMeshtasticMessagePacketIdOn,
  updateMeshtasticMessageReceivedViaOn,
  updateMeshtasticMessageStatusOn,
} from '../meshtasticMessageRow';
import { migrateMeshtasticNodeNumInDb } from '../meshtasticNodeRenumber';
import { mtMcIdentityMatchSql, offlineIdentityIdForMtMcProtocol } from '../mtMcIdentityDb';
import {
  annotateRendererMemorySample,
  exportRendererMemorySamples,
  insertRendererMemorySample,
} from '../renderer-memory-samples';
import { assertIpcSender, validateIpcSender } from '../validate-ipc-sender';
import {
  buildPersistableMeshtasticMessage,
  capStatusString,
  optionalNonNegativeSafeInteger,
  safeMeshcoreRadioNodeId,
  safeNonNegativeInt,
  safeNonNegativeSafeInteger,
  type SaveMessageInput,
  validateSaveMessage,
  validateSaveNode,
} from './db-ipc-validation';
import { resolvePersistedMtMcIdentityId } from './mt-mc-identity-db-handlers';

/**
 * `INSERT OR IGNORE` one Meshtastic chat row (dedup: `idx_msg_packet_dedup` on sender + packet id).
 * Shared by `db:saveMessage` and the main-process background ingest; callers validate first.
 */
export function insertMeshtasticMessageRow(db: NodeSqliteDB, message: SaveMessageInput) {
  return persistMeshtasticMessage(db, buildPersistableMeshtasticMessage(message));
}

/**
 * Upsert one Meshtastic node row, merging field by field (empty / null keeps the stored value).
 * Shared by `db:saveNode` and the main-process background ingest; callers validate first.
 */
export function upsertMeshtasticNodeRow(
  db: NodeSqliteDB,
  node: Record<string, unknown> & { node_id: number },
) {
  // The renderer sends full rows; background ingest patches only what a packet carried, so the
  // identity fields it leaves out default to null (the shared upsert keeps stored values for nulls).
  return saveNodeRowViaSibling(
    db,
    toNodeUpsertParamsViaSibling({
      long_name: null,
      short_name: null,
      hw_model: null,
      snr: null,
      battery: null,
      latitude: null,
      longitude: null,
      ...node,
    }),
  );
}

/** Append one `position_history` point (shared with the background ingest). */
export function insertPositionHistoryRow(
  db: NodeSqliteDB,
  nodeId: number,
  lat: number,
  lon: number,
  recordedAt: number,
  source: string,
): void {
  db.prepareOnce(
    'INSERT INTO position_history (node_id, latitude, longitude, recorded_at, source) VALUES (?, ?, ?, ?, ?)',
  ).run(nodeId, lat, lon, recordedAt, source);
}

interface NodeUpsertBatch {
  params: ReturnType<typeof toNodeUpsertParams>[];
  dropped: number;
}

function buildNodeUpsertParams(nodes: unknown[]): NodeUpsertBatch {
  const params: ReturnType<typeof toNodeUpsertParams>[] = [];
  let dropped = 0;
  for (const node of nodes) {
    try {
      validateSaveNode(node);
      if (node.path != null) {
        const pathJson = JSON.stringify(node.path);
        if (pathJson.length > DB_SAVE_NODE_PATH_MAX_BYTES) {
          dropped++;
          continue;
        }
      }
      params.push(toNodeUpsertParams(node));
    } catch (e: unknown) {
      console.debug(
        '[main/index] catch:',
        sanitizeLogMessage(e instanceof Error ? e.message : String(e)),
      );
      dropped++;
    }
  }
  return { params, dropped };
}

/** Register the Meshtastic `db:*` handlers. Channel name literals keep check:ipc-contract aligned. */
export function registerMeshtasticDbIpcHandlers(): void {
  ipcMain.handle('db:saveMessage', (event, message) => {
    if (!validateIpcSender(event)) throw new Error('db:saveMessage: unauthorized sender');
    try {
      validateSaveMessage(message);
      const db = getDbForIpc('db:saveMessage');
      if (!db) return { changes: 0 };
      return insertMeshtasticMessageRow(db, message);
    } catch (err) {
      finishDbIpcHandler('db:saveMessage', err);
    }
  });

  // `db:getMessages` lives in `identity-hydration.js` beside the Meshtastic cold-hydrate query
  // it shares columns and load order with (out of the measured main bundle).

  ipcMain.handle(
    'db:listMeshtasticDmPeers',
    (event, ownNodeId: unknown, limit?: unknown, identityId?: unknown) => {
      try {
        assertIpcSender(event, 'db:listMeshtasticDmPeers');
        if (typeof ownNodeId !== 'number' || !Number.isFinite(ownNodeId)) return [];
        const db = getDbForIpc('db:listMeshtasticDmPeers');
        if (!db) return [];
        return listMeshtasticDmPeersFromDb(db, ownNodeId, limit, identityId);
      } catch (err) {
        return finishDbIpcReadHandler('db:listMeshtasticDmPeers', err, []);
      }
    },
  );

  ipcMain.handle('db:saveNode', (event, node) => {
    if (!validateIpcSender(event)) throw new Error('db:saveNode: unauthorized sender');
    try {
      validateSaveNode(node);
      if (node.path != null) {
        const pathJson = JSON.stringify(node.path);
        if (pathJson.length > DB_SAVE_NODE_PATH_MAX_BYTES) {
          throw new Error('db:saveNode: path too large');
        }
      }
      if (!getDbForIpc('db:saveNode')) return { changes: 0 };
      return saveNodeRow(toNodeUpsertParams(node));
    } catch (err) {
      finishDbIpcHandler('db:saveNode', err);
    }
  });

  ipcMain.handle('db:saveNodes', (event, nodes) => {
    if (!validateIpcSender(event)) throw new Error('db:saveNodes: unauthorized sender');
    try {
      if (!Array.isArray(nodes)) throw new Error('db:saveNodes: nodes must be an array');
      if (nodes.length > MAX_SAVE_NODES_BATCH) {
        throw new Error(`db:saveNodes: array exceeds ${MAX_SAVE_NODES_BATCH} rows`);
      }
      if (!getDbForIpc('db:saveNodes')) {
        if (nodes.length > 0) throw new Error('db:saveNodes: database unavailable');
        return { saved: 0, dropped: 0 };
      }
      const { params, dropped } = buildNodeUpsertParams(nodes);
      const result = saveNodesBatch(params);
      return { saved: result.saved, dropped: result.dropped + dropped };
    } catch (err) {
      finishDbIpcHandler('db:saveNodes', err);
    }
  });

  ipcMain.handle('db:migrateMeshtasticNodeNum', (event, oldNum, newNum, key) => {
    if (!validateIpcSender(event)) {
      throw new Error('db:migrateMeshtasticNodeNum: unauthorized sender');
    }
    try {
      const db = getDbForIpc('db:migrateMeshtasticNodeNum');
      if (!db) return { migrated: false, messagesUpdated: 0 };
      return migrateMeshtasticNodeNumInDb(db, oldNum, newNum, key);
    } catch (err) {
      finishDbIpcHandler('db:migrateMeshtasticNodeNum', err);
    }
  });

  ipcMain.handle('db:saveNodePath', (event, nodeId: number, lastHeard: number, buffer: Buffer) => {
    if (!validateIpcSender(event)) throw new Error('db:saveNodePath: unauthorized sender');
    try {
      if (!getDbForIpc('db:saveNodePath')) return undefined;
      if (!isPathPacket(buffer)) {
        throw new Error('Not a PATH packet');
      }
      const { hops, path } = decodePathPayload(buffer);
      upsertNodePath(nodeId, normalizeLastHeardToUnixSec(lastHeard), hops, path);
      return { success: true, hops, path };
    } catch (err) {
      finishDbIpcHandler('db:saveNodePath', err);
    }
  });

  ipcMain.handle('db:setNodeFavorited', (event, nodeId: number, favorited: boolean) => {
    if (!validateIpcSender(event)) throw new Error('db:setNodeFavorited: unauthorized sender');
    try {
      const id = safeNonNegativeInt(nodeId);
      if (typeof favorited !== 'boolean')
        throw new Error('db:setNodeFavorited: favorited must be a boolean');
      const db = getDbForIpc('db:setNodeFavorited');
      if (!db) return { changes: 0 };
      return db
        .prepareOnce('UPDATE nodes SET favorited = ? WHERE node_id = ?')
        .run(favorited ? 1 : 0, id);
    } catch (err) {
      finishDbIpcHandler('db:setNodeFavorited', err);
    }
  });

  ipcMain.handle('db:getNodeNote', (event, nodeId: number) => {
    try {
      assertIpcSender(event, 'db:getNodeNote');
      const id = safeNonNegativeInt(nodeId);
      const db = getDbForIpc('db:getNodeNote');
      if (!db) return null;
      const row = db
        .prepareOnce('SELECT notes FROM node_notes WHERE node_id = ?')
        .get<{ notes: string }>(id);
      return row?.notes ?? null;
    } catch (err) {
      finishDbIpcHandler('db:getNodeNote', err);
    }
  });

  ipcMain.handle('db:setNodeNote', (event, nodeId: number, note: string) => {
    if (!validateIpcSender(event)) throw new Error('db:setNodeNote: unauthorized sender');
    try {
      const id = safeNonNegativeInt(nodeId);
      if (typeof note !== 'string') throw new Error('db:setNodeNote: note must be a string');
      if (note.length > 4000) throw new Error('db:setNodeNote: note too long (max 4000 chars)');
      const db = getDbForIpc('db:setNodeNote');
      if (!db) return { changes: 0 };
      db.prepareOnce(
        'INSERT INTO node_notes (node_id, notes, updated_at) VALUES (?, ?, ?) ON CONFLICT(node_id) DO UPDATE SET notes = excluded.notes, updated_at = excluded.updated_at',
      ).run(id, note, Date.now());
    } catch (err) {
      finishDbIpcHandler('db:setNodeNote', err);
    }
  });

  ipcMain.handle(
    'db:recordRendererMemorySample',
    (
      event,
      sample: {
        capturedAt?: unknown;
        bytes?: unknown;
        source?: unknown;
        sessionId?: unknown;
        jsHeapBytes?: unknown;
        totalJsHeapBytes?: unknown;
        domNodes?: unknown;
        gauges?: unknown;
      },
    ) => {
      if (!validateIpcSender(event)) {
        throw new Error('db:recordRendererMemorySample: unauthorized sender');
      }
      try {
        const capturedAt = safeNonNegativeSafeInteger(sample?.capturedAt);
        const bytes = safeNonNegativeSafeInteger(sample?.bytes);
        const source = sample?.source;
        if (source !== 'user-agent' && source !== 'renderer-process') {
          throw new Error('db:recordRendererMemorySample: invalid source');
        }
        const sessionId =
          typeof sample?.sessionId === 'string' && sample.sessionId.length <= 64
            ? sample.sessionId
            : null;
        const db = getDbForIpc('db:recordRendererMemorySample');
        if (!db) return;
        insertRendererMemorySample(db, {
          captured_at: capturedAt,
          bytes,
          source,
          app_version: app.getVersion(),
          session_id: sessionId,
          js_heap_bytes: optionalNonNegativeSafeInteger(sample?.jsHeapBytes),
          total_js_heap_bytes: optionalNonNegativeSafeInteger(sample?.totalJsHeapBytes),
          dom_nodes: optionalNonNegativeSafeInteger(sample?.domNodes),
          gauges: sanitizeMemoryGauges(sample?.gauges),
        });
      } catch (err) {
        finishDbIpcHandler('db:recordRendererMemorySample', err);
      }
    },
  );

  /** Fill JS heap / DOM / gauges on a main-owned auto sample row (renderer-only diagnostics). */
  ipcMain.handle(
    'db:annotateRendererMemorySample',
    (
      event,
      sample: {
        capturedAt?: unknown;
        jsHeapBytes?: unknown;
        totalJsHeapBytes?: unknown;
        domNodes?: unknown;
        gauges?: unknown;
      },
    ) => {
      if (!validateIpcSender(event)) {
        throw new Error('db:annotateRendererMemorySample: unauthorized sender');
      }
      try {
        const capturedAt = safeNonNegativeSafeInteger(sample?.capturedAt);
        const db = getDbForIpc('db:annotateRendererMemorySample');
        if (!db) return;
        annotateRendererMemorySample(db, capturedAt, {
          js_heap_bytes: optionalNonNegativeSafeInteger(sample?.jsHeapBytes),
          total_js_heap_bytes: optionalNonNegativeSafeInteger(sample?.totalJsHeapBytes),
          dom_nodes: optionalNonNegativeSafeInteger(sample?.domNodes),
          gauges: sanitizeMemoryGauges(sample?.gauges),
        });
      } catch (err) {
        finishDbIpcHandler('db:annotateRendererMemorySample', err);
      }
    },
  );

  ipcMain.handle('db:runMaintenance', (event) => {
    try {
      assertIpcSender(event, 'db:runMaintenance');
      const db = getDbForIpc('db:runMaintenance');
      if (!db) return { ok: false };
      return runDatabaseMaintenance(db);
    } catch (err) {
      finishDbIpcHandler('db:runMaintenance', err);
    }
  });

  ipcMain.handle('db:getRendererMemorySampleSummary', (event) => {
    if (!validateIpcSender(event)) {
      throw new Error('db:getRendererMemorySampleSummary: unauthorized sender');
    }
    try {
      const db = getDbForIpc('db:getRendererMemorySampleSummary');
      if (!db) {
        return {
          count: 0,
          firstAt: null,
          lastAt: null,
          minBytes: null,
          maxBytes: null,
          spanMs: null,
          samples: [],
        };
      }
      return exportRendererMemorySamples(db);
    } catch (err) {
      finishDbIpcHandler('db:getRendererMemorySampleSummary', err);
    }
  });

  ipcMain.handle('db:getNodes', (event, limit?: unknown) => {
    try {
      assertIpcSender(event, 'db:getNodes');
      const db = getDbForIpc('db:getNodes');
      if (!db) return [];
      if (limit === undefined) {
        return db.prepareOnce('SELECT * FROM nodes ORDER BY last_heard DESC, node_id DESC').all();
      }
      const safeLimit = clampQueryLimit(limit, {
        default: IDENTITY_HYDRATION_INITIAL_NODE_LIMIT,
        max: IDENTITY_HYDRATION_NODE_LIMIT_MAX,
      });
      return readMeshtasticListableNodesPage(db, safeLimit);
    } catch (err) {
      finishDbIpcHandler('db:getNodes', err);
    }
  });

  ipcMain.handle('db:countNodes', (event) => {
    try {
      assertIpcSender(event, 'db:countNodes');
      const db = getDbForIpc('db:countNodes');
      if (!db) return 0;
      const row = db.prepareOnce('SELECT COUNT(*) AS count FROM nodes').get<{ count: number }>();
      return typeof row?.count === 'number' ? row.count : 0;
    } catch (err) {
      finishDbIpcHandler('db:countNodes', err);
    }
  });

  /** Protocol-scoped COUNT for the Nodes/Contacts partial-hydrate banner (not Support scaleSummary). */
  ipcMain.handle('db:countNodeListRows', (event, protocol: unknown, identityId: unknown) => {
    try {
      assertIpcSender(event, 'db:countNodeListRows');
      if (protocol !== 'meshtastic' && protocol !== 'meshcore') {
        throw new Error('db:countNodeListRows: protocol must be meshtastic or meshcore');
      }
      const db = getDbForIpc('db:countNodeListRows');
      if (!db) return 0;
      const identity =
        protocol === 'meshcore'
          ? resolvePersistedMtMcIdentityId(identityId, 'db:countNodeListRows')
          : undefined;
      return countNodeListRows(db, protocol, identity);
    } catch (err) {
      finishDbIpcHandler('db:countNodeListRows', err);
    }
  });

  ipcMain.handle('db:getNodeById', (event, nodeId: unknown) => {
    try {
      assertIpcSender(event, 'db:getNodeById');
      const db = getDbForIpc('db:getNodeById');
      if (!db) return null;
      const id = safeNonNegativeInt(nodeId);
      return db.prepareOnce('SELECT * FROM nodes WHERE node_id = ?').get(id) ?? null;
    } catch (err) {
      finishDbIpcHandler('db:getNodeById', err);
    }
  });

  ipcMain.handle('db:getNodesByIds', (event, nodeIds: unknown) => {
    try {
      assertIpcSender(event, 'db:getNodesByIds');
      const db = getDbForIpc('db:getNodesByIds');
      if (!db) return [];
      if (!Array.isArray(nodeIds) || nodeIds.length === 0) return [];
      const safe: number[] = [];
      for (const id of nodeIds) {
        if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) continue;
        safe.push(id);
        if (safe.length >= 10_000) break;
      }
      if (safe.length === 0) return [];
      const placeholders = safe.map(() => '?').join(', ');
      const stmt = db.prepareOnce(`SELECT * FROM nodes WHERE node_id IN (${placeholders})`);
      return stmt.all(...safe);
    } catch (err) {
      finishDbIpcHandler('db:getNodesByIds', err);
    }
  });

  ipcMain.handle('db:clearMessages', (event, identityId: unknown) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    try {
      const db = getDbForIpc('db:clearMessages');
      if (!db) return { changes: 0 };
      const identity = resolvePersistedMtMcIdentityId(identityId, 'db:clearMessages');
      const result = db.prepareOnce(`DELETE FROM messages WHERE ${mtMcIdentityMatchSql()}`).run({
        identity_id: identity,
        offline_identity_id: offlineIdentityIdForMtMcProtocol('meshtastic'),
      });
      console.debug(`[IPC] db:clearMessages: deleted ${result.changes} messages`);
      return result;
    } catch (err) {
      finishDbIpcHandler('db:clearMessages', err);
    }
  });

  ipcMain.handle('db:clearNodes', (event) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    try {
      const db = getDbForIpc('db:clearNodes');
      if (!db) return { changes: 0 };
      const result = db.prepareOnce('DELETE FROM nodes').run();
      console.debug(`[IPC] db:clearNodes: deleted ${result.changes} nodes`);
      return result;
    } catch (err) {
      finishDbIpcHandler('db:clearNodes', err);
    }
  });

  ipcMain.handle('db:clearNodePositions', (event) => {
    if (!validateIpcSender(event)) throw new Error('db:clearNodePositions: unauthorized sender');
    try {
      const db = getDbForIpc('db:clearNodePositions');
      if (!db) return { changes: 0 };
      const result = db
        .prepareOnce('UPDATE nodes SET latitude = NULL, longitude = NULL, altitude = NULL')
        .run();
      console.debug(`[IPC] db:clearNodePositions: cleared positions for ${result.changes} nodes`);
      return result;
    } catch (err) {
      finishDbIpcHandler('db:clearNodePositions', err);
    }
  });

  ipcMain.handle('db:deleteNode', (event, nodeId: number) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    try {
      const id = safeNonNegativeInt(nodeId);
      const db = getDbForIpc('db:deleteNode');
      if (!db) return { changes: 0 };
      const result = db.prepareOnce('DELETE FROM nodes WHERE node_id = ?').run(id);
      console.debug(
        `[IPC] db:deleteNode: deleted node 0x${id.toString(16).toUpperCase()} (${result.changes} rows)`,
      );
      return result;
    } catch (err) {
      finishDbIpcHandler('db:deleteNode', err);
    }
  });

  ipcMain.handle('db:deleteNodesNeverHeard', (event) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    try {
      const db = getDbForIpc('db:deleteNodesNeverHeard');
      if (!db) return { changes: 0 };
      const result = db
        .prepareOnce(
          "DELETE FROM nodes WHERE (last_heard IS NULL OR last_heard = 0) AND (favorited IS NULL OR favorited = 0) AND source != 'meshcore'",
        )
        .run();
      if (result.changes > 0) {
        console.debug(`[IPC] db:deleteNodesNeverHeard: pruned ${result.changes} never-heard nodes`);
      }
      return result;
    } catch (err) {
      finishDbIpcHandler('db:deleteNodesNeverHeard', err);
    }
  });

  ipcMain.handle('db:deleteNodesByAge', (event, days: number) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    try {
      const db = getDbForIpc('db:deleteNodesByAge');
      if (!db) return 0;
      if (typeof days !== 'number' || days < 1 || !isFinite(days)) return { changes: 0 };
      const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
      const result = db
        .prepareOnce(
          `DELETE FROM nodes WHERE (${NODES_LAST_HEARD_SEC_SQL} < ? OR last_heard IS NULL OR last_heard = 0) AND (favorited IS NULL OR favorited = 0) AND source != 'meshcore'`,
        )
        .run(cutoff);
      if (result.changes > 0) {
        console.debug(
          `[IPC] db:deleteNodesByAge: pruned ${result.changes} nodes older than ${days}d`,
        );
      }
      return result;
    } catch (err) {
      finishDbIpcHandler('db:deleteNodesByAge', err);
    }
  });

  ipcMain.handle('db:pruneNodesByCount', (event, maxCount: number) => {
    if (!validateIpcSender(event)) throw new Error('db:pruneNodesByCount: unauthorized sender');
    try {
      const db = getDbForIpc('db:pruneNodesByCount');
      if (!db) return 0;
      if (typeof maxCount !== 'number' || maxCount < 1 || !isFinite(maxCount))
        return { changes: 0 };
      const total =
        db.prepareOnce('SELECT COUNT(*) as cnt FROM nodes').get<{ cnt: number }>()?.cnt ?? 0;
      if (total <= maxCount) return { changes: 0 };
      const deletable =
        db
          .prepareOnce(
            'SELECT COUNT(*) as cnt FROM nodes WHERE (favorited IS NULL OR favorited = 0)',
          )
          .get<{ cnt: number }>()?.cnt ?? 0;
      const toDelete = Math.min(total - maxCount, deletable);
      if (toDelete <= 0) return { changes: 0 };
      const result = db
        .prepareOnce(
          `DELETE FROM nodes
         WHERE (favorited IS NULL OR favorited = 0)
           AND node_id IN (
             SELECT node_id FROM nodes
             WHERE (favorited IS NULL OR favorited = 0)
             ORDER BY ${NODES_LAST_HEARD_SEC_SQL} ASC
             LIMIT ?
           )`,
        )
        .run(toDelete);
      if (result.changes > 0) {
        console.debug(
          `[IPC] db:pruneNodesByCount: pruned ${result.changes} nodes, keeping top ${maxCount}`,
        );
      }
      return { changes: Number(result.changes) };
    } catch (err) {
      finishDbIpcHandler('db:pruneNodesByCount', err);
    }
  });

  ipcMain.handle('db:pruneMessagesByCount', (event, maxCount: number) => {
    if (!validateIpcSender(event)) throw new Error('db:pruneMessagesByCount: unauthorized sender');
    try {
      const db = getDbForIpc('db:pruneMessagesByCount');
      if (!db) return 0;
      if (typeof maxCount !== 'number' || maxCount < 100 || !isFinite(maxCount))
        return { changes: 0 };
      const cap = Math.floor(maxCount);
      const changes = pruneMessagesByCountOn(db, cap);
      if (changes > 0) {
        console.debug(
          `[IPC] db:pruneMessagesByCount: pruned ${changes} messages, keeping newest ${cap} per identity`,
        );
      }
      return { changes };
    } catch (err) {
      finishDbIpcHandler('db:pruneMessagesByCount', err);
    }
  });

  ipcMain.handle('db:deleteNodesBatch', (event, nodeIds: number[]) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    try {
      const db = getDbForIpc('db:deleteNodesBatch');
      if (!db) return 0;
      if (!Array.isArray(nodeIds) || nodeIds.length === 0) return 0;
      const safe = nodeIds
        .filter((id) => typeof id === 'number' && Number.isInteger(id) && id > 0)
        .slice(0, 10_000);
      if (safe.length === 0) return 0;
      const placeholders = safe.map(() => '?').join(', ');
      const result = db
        .prepareOnce(`DELETE FROM nodes WHERE node_id IN (${placeholders})`)
        .run(...safe);
      console.debug(`[IPC] db:deleteNodesBatch: deleted ${result.changes} nodes`);
      return result.changes;
    } catch (err) {
      finishDbIpcHandler('db:deleteNodesBatch', err);
    }
  });

  ipcMain.handle(
    'db:backfillChannelKeys',
    (event, protocol: unknown, radioNodeId: unknown, entries: unknown) => {
      assertIpcSender(event, 'db:backfillChannelKeys');
      try {
        if (protocol !== 'meshtastic' && protocol !== 'meshcore') {
          throw new Error('db:backfillChannelKeys: protocol must be meshtastic or meshcore');
        }
        const radio = Number(radioNodeId);
        if (!Number.isSafeInteger(radio) || radio <= 0) {
          throw new Error('db:backfillChannelKeys: radioNodeId must be a positive integer');
        }
        if (!Array.isArray(entries) || entries.length > 256) {
          throw new Error('db:backfillChannelKeys: entries must be an array (max 256)');
        }
        const safeEntries: ChannelKeyBackfillEntry[] = [];
        for (const raw of entries as unknown[]) {
          const rec = raw as { index?: unknown; key?: unknown } | null;
          const index = Number(rec?.index);
          if (!Number.isInteger(index) || index < 0 || index > 255) {
            throw new Error('db:backfillChannelKeys: entry index must be 0..255');
          }
          if (!isChannelIdentityKey(rec?.key)) {
            throw new Error('db:backfillChannelKeys: entry key must be a channel identity key');
          }
          safeEntries.push({ index, key: rec.key });
        }
        const db = getDbForIpc('db:backfillChannelKeys');
        if (!db) return { changes: 0 };
        const result = backfillChannelKeys(db, protocol, radio, safeEntries);
        if (result.changes > 0) {
          console.debug(
            `[IPC] db:backfillChannelKeys: stamped ${result.changes} ${protocol} rows for radio ${radio}`,
          );
        }
        return result;
      } catch (err) {
        finishDbIpcHandler('db:backfillChannelKeys', err);
      }
    },
  );

  ipcMain.handle(
    'db:clearMessagesByChannel',
    (event, channel: number, radioNodeId?: unknown, channelKey?: unknown, identityId?: unknown) => {
      if (!validateIpcSender(event)) {
        throw new Error('IPC sender validation failed');
      }
      try {
        const db = getDbForIpc('db:clearMessagesByChannel');
        if (!db) return { changes: 0 };
        const identity = resolvePersistedMtMcIdentityId(identityId, 'db:clearMessagesByChannel');
        const ch = safeNonNegativeInt(channel);
        const radio = radioNodeId != null ? safeMeshcoreRadioNodeId(radioNodeId) : 0;
        const result = clearMeshtasticMessagesByChannel(db, identity, ch, radio, channelKey);
        console.debug(
          `[IPC] db:clearMessagesByChannel: deleted ${result.changes} messages for channel ${ch}`,
        );
        return result;
      } catch (err) {
        finishDbIpcHandler('db:clearMessagesByChannel', err);
      }
    },
  );

  ipcMain.handle(
    'db:clearMeshtasticDmMessages',
    (event, identityId: unknown, peerNodeId: unknown, ownNodeIds?: unknown) => {
      try {
        assertIpcSender(event, 'db:clearMeshtasticDmMessages');
        const db = getDbForIpc('db:clearMeshtasticDmMessages');
        if (!db) return { changes: 0 };
        const identity = resolvePersistedMtMcIdentityId(identityId, 'db:clearMeshtasticDmMessages');
        const peer = parseClearDmPeerNodeId(peerNodeId, 'db:clearMeshtasticDmMessages');
        const own = parseClearDmOwnNodeIds(ownNodeIds);
        const result = clearMeshtasticDmMessages(db, identity, peer, own);
        console.debug(
          `[IPC] db:clearMeshtasticDmMessages: deleted ${result.changes} messages for peer ${peer}`,
        );
        return result;
      } catch (err) {
        finishDbIpcHandler('db:clearMeshtasticDmMessages', err);
      }
    },
  );

  ipcMain.handle('db:getMessageChannels', (event) => {
    try {
      assertIpcSender(event, 'db:getMessageChannels');
      const db = getDbForIpc('db:getMessageChannels');
      if (!db) return [];
      return db.prepareOnce('SELECT DISTINCT channel FROM messages ORDER BY channel').all();
    } catch (err) {
      finishDbIpcHandler('db:getMessageChannels', err);
    }
  });

  ipcMain.handle('db:deleteNodesBySource', (event, source: string) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    try {
      if (!getDbForIpc('db:deleteNodesBySource')) return 0;
      if (typeof source !== 'string')
        throw new Error('db:deleteNodesBySource: source must be a string');
      if (source.length > 64) throw new Error('db:deleteNodesBySource: source string too long');
      const changes = deleteNodesBySource(source);
      console.debug(
        `[IPC] db:deleteNodesBySource(${sanitizeLogMessage(source)}): pruned ${changes} nodes`,
      );
      return changes;
    } catch (err) {
      finishDbIpcHandler('db:deleteNodesBySource', err);
    }
  });

  ipcMain.handle('db:migrateRfStubNodes', (event) => {
    if (!validateIpcSender(event)) throw new Error('db:migrateRfStubNodes: unauthorized sender');
    try {
      if (!getDbForIpc('db:migrateRfStubNodes')) return 0;
      const changes = migrateRfStubNodes();
      if (changes > 0) {
        console.debug(`[IPC] db:migrateRfStubNodes: renamed ${changes} RF stub nodes`);
      }
      return changes;
    } catch (err) {
      finishDbIpcHandler('db:migrateRfStubNodes', err);
    }
  });

  ipcMain.handle('db:deleteNodesWithoutLongname', (event) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    try {
      if (!getDbForIpc('db:deleteNodesWithoutLongname')) return 0;
      const changes = deleteNodesWithoutLongname();
      if (changes > 0) {
        console.debug(`[IPC] db:deleteNodesWithoutLongname: pruned ${changes} unnamed nodes`);
      }
      return changes;
    } catch (err) {
      finishDbIpcHandler('db:deleteNodesWithoutLongname', err);
    }
  });

  ipcMain.handle('db:prunePositionHistory', (event, days: number, exemptNodeIds?: unknown) => {
    if (!validateIpcSender(event)) throw new Error('db:prunePositionHistory: unauthorized sender');
    try {
      if (!getDbForIpc('db:prunePositionHistory')) return 0;
      const safeDays = typeof days === 'number' && days > 0 ? Math.floor(days) : 30;
      const changes = prunePositionHistory(safeDays, sanitizeExemptNodeIdsArg(exemptNodeIds));
      if (changes > 0) {
        console.debug(
          `[IPC] db:prunePositionHistory: pruned ${changes} rows older than ${safeDays}d`,
        );
      }
      return changes;
    } catch (err) {
      finishDbIpcHandler('db:prunePositionHistory', err);
    }
  });

  ipcMain.handle(
    'db:prunePositionHistoryPerNode',
    (event, maxPerNode: number, exemptNodeIds?: unknown) => {
      if (!validateIpcSender(event))
        throw new Error('db:prunePositionHistoryPerNode: unauthorized sender');
      try {
        if (!getDbForIpc('db:prunePositionHistoryPerNode')) return 0;
        const cap =
          typeof maxPerNode === 'number' && maxPerNode > 0 ? Math.floor(maxPerNode) : 2000;
        const changes = prunePositionHistoryPerNode(cap, sanitizeExemptNodeIdsArg(exemptNodeIds));
        if (changes > 0) {
          console.debug(
            `[IPC] db:prunePositionHistoryPerNode: pruned ${changes} rows, keeping ${cap} per node`,
          );
        }
        return changes;
      } catch (err) {
        finishDbIpcHandler('db:prunePositionHistoryPerNode', err);
      }
    },
  );

  // ─── IPC: Update message delivery status (scoped to mesh-profile identity) ─
  ipcMain.handle(
    'db:updateMessageStatus',
    (
      event,
      identityId: unknown,
      packetId: number,
      status: string,
      error?: string,
      mqttStatus?: string,
    ) => {
      if (!validateIpcSender(event)) throw new Error('db:updateMessageStatus: unauthorized sender');
      try {
        const identity = resolvePersistedMtMcIdentityId(identityId, 'db:updateMessageStatus');
        const pid = safeNonNegativeInt(packetId);
        if (typeof status !== 'string')
          throw new Error('db:updateMessageStatus: status must be a string');
        const statusSafe = capStatusString('db:updateMessageStatus: status', status)!;
        const errorSafe = capStatusString('db:updateMessageStatus: error', error);
        const db = getDbForIpc('db:updateMessageStatus');
        if (!db) return { changes: 0 };
        if (mqttStatus !== undefined) {
          if (typeof mqttStatus !== 'string')
            throw new Error('db:updateMessageStatus: mqttStatus must be a string');
          const mqttSafe = capStatusString('db:updateMessageStatus: mqttStatus', mqttStatus)!;
          return updateMeshtasticMessageStatusOn(
            db,
            identity,
            pid,
            statusSafe,
            errorSafe ?? null,
            mqttSafe,
          );
        }
        return updateMeshtasticMessageStatusOn(db, identity, pid, statusSafe, errorSafe ?? null);
      } catch (err) {
        finishDbIpcHandler('db:updateMessageStatus', err);
      }
    },
  );

  // ─── IPC: Upgrade received_via to 'both' when packet arrives on second transport ─
  ipcMain.handle(
    'db:updateMessageReceivedVia',
    (event, identityId: unknown, packetId: number, rxHops?: number | null) => {
      if (!validateIpcSender(event))
        throw new Error('db:updateMessageReceivedVia: unauthorized sender');
      try {
        const identity = resolvePersistedMtMcIdentityId(identityId, 'db:updateMessageReceivedVia');
        const pid = safeNonNegativeInt(packetId);
        const db = getDbForIpc('db:updateMessageReceivedVia');
        if (!db) return { changes: 0 };
        const hopBind =
          rxHops != null && typeof rxHops === 'number' && Number.isFinite(rxHops)
            ? Math.trunc(rxHops)
            : null;
        return updateMeshtasticMessageReceivedViaOn(db, identity, pid, hopBind);
      } catch (err) {
        finishDbIpcHandler('db:updateMessageReceivedVia', err);
      }
    },
  );

  /** Replace optimistic temp `packet_id` with the real mesh id from `sendText()` (tapbacks key on `reply_id`). */
  ipcMain.handle(
    'db:updateMessagePacketId',
    (event, identityId: unknown, oldPacketId: number, newPacketId: number, senderId?: number) => {
      if (!validateIpcSender(event))
        throw new Error('db:updateMessagePacketId: unauthorized sender');
      const identity = resolvePersistedMtMcIdentityId(identityId, 'db:updateMessagePacketId');
      const oldPid = safeNonNegativeInt(oldPacketId);
      const newPid = safeNonNegativeInt(newPacketId);
      if (oldPid === newPid) return;
      const db = getDbForIpc('db:updateMessagePacketId');
      if (!db) return;
      try {
        const scopedSenderId =
          senderId != null && Number.isFinite(senderId) ? safeNonNegativeInt(senderId) : undefined;
        const updated = updateMeshtasticMessagePacketIdOn(
          db,
          identity,
          oldPid,
          newPid,
          scopedSenderId,
        );
        if (updated.changes > 0) return;
        // RF echo may have inserted the real packet_id before this runs; drop orphan temp row.
        deleteMeshtasticMessageByPacketIdOn(db, identity, oldPid);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('UNIQUE constraint failed')) {
          deleteMeshtasticMessageByPacketIdOn(db, identity, oldPid);
          return;
        }
        finishDbIpcHandler('db:updateMessagePacketId', err);
      }
    },
  );

  ipcMain.handle(
    'db:searchMessages',
    (event, identityId: unknown, query: string, limit?: number) => {
      try {
        assertIpcSender(event, 'db:searchMessages');
        if (!getDbForIpc('db:searchMessages')) return [];
        if (typeof query !== 'string' || query.length > 500) return [];
        const identity = resolvePersistedMtMcIdentityId(identityId, 'db:searchMessages');
        return searchMessages(identity, query, Math.min(limit ?? 50, 200));
      } catch (err) {
        finishDbIpcHandler('db:searchMessages', err);
      }
    },
  );

  // ─── IPC: Drop a failed outbound row superseded by an automatic resend ─────
  // Only `status = 'failed'` rows match, so a packet-id collision cannot delete delivered or
  // inbound history.
  ipcMain.handle(
    'db:deleteFailedOutboundMessage',
    (
      event,
      protocol: unknown,
      identityId: unknown,
      packetId: unknown,
    ): { changes: number } | undefined => {
      if (!validateIpcSender(event))
        throw new Error('db:deleteFailedOutboundMessage: unauthorized sender');
      try {
        if (protocol !== 'meshtastic' && protocol !== 'meshcore')
          throw new Error('db:deleteFailedOutboundMessage: invalid protocol');
        const identity = resolvePersistedMtMcIdentityId(
          identityId,
          'db:deleteFailedOutboundMessage',
        );
        const pid = safeNonNegativeInt(packetId);
        const db = getDbForIpc('db:deleteFailedOutboundMessage');
        if (!db) return { changes: 0 };
        if (protocol === 'meshtastic') {
          return deleteFailedMeshtasticOutboundOn(db, identity, pid);
        }
        return deleteFailedMeshcoreOutboundOn(db, identity, pid);
      } catch (err) {
        finishDbIpcHandler('db:deleteFailedOutboundMessage', err);
      }
    },
  );

  // ─── IPC: Position history ────────────────────────────────────────
  ipcMain.handle(
    'db:savePositionHistory',
    (event, nodeId: number, lat: number, lon: number, recordedAt: number, source: string) => {
      if (!validateIpcSender(event)) throw new Error('db:savePositionHistory: unauthorized sender');
      try {
        const db = getDbForIpc('db:savePositionHistory');
        if (!db) return { changes: 0 };
        const id = safeNonNegativeInt(nodeId);
        if (
          typeof lat !== 'number' ||
          !isFinite(lat) ||
          typeof lon !== 'number' ||
          !isFinite(lon) ||
          typeof recordedAt !== 'number' ||
          !isFinite(recordedAt)
        )
          return;
        const src = typeof source === 'string' ? source.slice(0, 16) : 'rf';
        insertPositionHistoryRow(db, id, lat, lon, recordedAt, src);
      } catch (err) {
        finishDbIpcHandler('db:savePositionHistory', err);
      }
    },
  );

  ipcMain.handle('db:getPositionHistory', (event, sinceMs: number) => {
    try {
      assertIpcSender(event, 'db:getPositionHistory');
      const db = getDbForIpc('db:getPositionHistory');
      if (!db) return [];
      const since = typeof sinceMs === 'number' && isFinite(sinceMs) ? sinceMs : 0;
      return db
        .prepareOnce(
          'SELECT node_id, latitude, longitude, recorded_at, source FROM position_history WHERE recorded_at >= ? ORDER BY node_id, recorded_at',
        )
        .all(since);
    } catch (err) {
      return finishDbIpcReadHandler('db:getPositionHistory', err, []);
    }
  });

  ipcMain.handle('db:clearPositionHistory', (event) => {
    if (!validateIpcSender(event)) throw new Error('db:clearPositionHistory: unauthorized sender');
    try {
      const db = getDbForIpc('db:clearPositionHistory');
      if (!db) return { changes: 0 };
      return db.prepareOnce('DELETE FROM position_history').run();
    } catch (err) {
      finishDbIpcHandler('db:clearPositionHistory', err);
    }
  });
}
