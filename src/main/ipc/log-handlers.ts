/**
 * Log panel IPC (`log:*`). Moved verbatim from `src/main/index.ts`; registered by the Electron
 * main process and the headless server (which opens the same log file under its data dir).
 */
import { ipcMain } from 'electron';
import path from 'path';
import { pathToFileURL } from 'url';

import { clampConnectionDebugCaptureMs } from '../../shared/connectionDebugCapture';
import { isMeshProtocol, type MeshProtocol } from '../../shared/meshProtocol';
import {
  clearLogFile,
  getConnectionDebugCaptureStatus,
  getLogPath,
  getRecentLines,
  isVerboseLoggingEnabled,
  logDeviceConnection,
  sanitizeLogMessage,
  startConnectionDebugCapture,
} from '../log-service';
import { adjustLogLineInterest } from '../logLineInterest';
import { assertIpcSender, validateIpcSender } from '../validate-ipc-sender';

/** Register `log:*`. Channel name literals keep check:ipc-contract aligned. */
export function registerLogIpcHandlers(): void {
  ipcMain.handle('log:isVerboseEnabled', (event) => {
    assertIpcSender(event, 'log:isVerboseEnabled');
    return isVerboseLoggingEnabled();
  });

  // Connection-only debug window: file-only, auto-reverting, does not change verboseLogging.
  ipcMain.handle('log:startConnectionDebugCapture', (event, durationMs: unknown) => {
    assertIpcSender(event, 'log:startConnectionDebugCapture');
    const ms = clampConnectionDebugCaptureMs(durationMs);
    if (ms === null)
      throw new Error('log:startConnectionDebugCapture: durationMs must be a number');
    startConnectionDebugCapture(ms);
    return getConnectionDebugCaptureStatus();
  });

  ipcMain.handle('log:getConnectionDebugCaptureStatus', (event) => {
    assertIpcSender(event, 'log:getConnectionDebugCaptureStatus');
    return getConnectionDebugCaptureStatus();
  });

  ipcMain.handle('log:setLineInterest', (event, delta: unknown) => {
    assertIpcSender(event, 'log:setLineInterest');
    if (delta !== 1 && delta !== -1) {
      throw new Error('log:setLineInterest: delta must be 1 or -1');
    }
    return adjustLogLineInterest(delta);
  });

  ipcMain.handle('log:getPath', (event) => {
    assertIpcSender(event, 'log:getPath');
    try {
      return getLogPath();
    } catch (err) {
      console.error(
        'mcL0117 [IPC] log:getPath failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('log:getRecentLines', (event) => {
    assertIpcSender(event, 'log:getRecentLines');
    try {
      return getRecentLines();
    } catch (err) {
      console.error(
        'mcL0118 [IPC] log:getRecentLines failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('log:getBackupLogSummary', async (event, protocol: unknown) => {
    assertIpcSender(event, 'log:getBackupLogSummary');
    if (typeof protocol !== 'string' || !isMeshProtocol(protocol)) {
      return { errors: 0, warnings: 0, mcLSamples: [] };
    }
    try {
      const mod = (await import(
        pathToFileURL(path.join(__dirname, 'reticulum-db-handlers.js')).href
      )) as {
        getBackupLogSummary: (
          protocol: MeshProtocol,
        ) => Promise<{ errors: number; warnings: number; mcLSamples: string[] }>;
      };
      return await mod.getBackupLogSummary(protocol);
    } catch (err) {
      console.debug(
        '[IPC] log:getBackupLogSummary failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      return { errors: 0, warnings: 0, mcLSamples: [] };
    }
  });

  ipcMain.handle('log:clear', (event) => {
    if (!validateIpcSender(event)) {
      throw new Error('IPC sender validation failed');
    }
    try {
      clearLogFile();
    } catch (err) {
      console.error(
        'mcL0119 [IPC] log:clear failed:',
        sanitizeLogMessage(err instanceof Error ? err.message : String(err)),
      );
      throw err;
    }
  });

  ipcMain.handle('log:device-connection', (event, detail: unknown) => {
    if (!validateIpcSender(event)) return;
    if (typeof detail !== 'string' || detail.length > 8192) return;
    logDeviceConnection(detail);
  });
}
