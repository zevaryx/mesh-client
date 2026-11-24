/**
 * Log panel IPC (`log:*`). Moved verbatim from `src/main/index.ts`; registered by the Electron
 * main process and the headless server (which opens the same log file under its data dir).
 */
import { ipcMain } from 'electron';

import {
  clearLogFile,
  getLogPath,
  getRecentLines,
  isVerboseLoggingEnabled,
  logDeviceConnection,
  sanitizeLogMessage,
} from '../log-service';
import { assertIpcSender, validateIpcSender } from '../validate-ipc-sender';

/** Register `log:*`. Channel name literals keep check:ipc-contract aligned. */
export function registerLogIpcHandlers(): void {
  ipcMain.handle('log:isVerboseEnabled', (event) => {
    assertIpcSender(event, 'log:isVerboseEnabled');
    return isVerboseLoggingEnabled();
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
