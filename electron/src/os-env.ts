import path from 'node:path';
import { BrowserWindow, clipboard, dialog, Notification, safeStorage, shell } from 'electron';
import type { NoticeEvents, NoticeHandle, OsEnvironment, ProtectedFileRule, SpawnPtyHost } from '@cyborg-harness/core';
import { confirmWriteInWindow } from './confirm-write.ts';
import { AGENT_FILES, AGENT_RELOCATED } from './agent-files.ts';
import { openTarget } from './open-target.ts';
import { nodePtyBackend } from './pty-backend.ts';
import { safeStorageCipher } from './secrets-backend.ts';
import { fileSecrets } from './secrets-file.ts';

const safeCipher = safeStorageCipher(safeStorage, process.platform);

// Без ссылки сборщик мусора забирает Notification, и клик по нему уже ничего не вызывает.
const shown = new Set<Notification>();

function showNotification(title: string, body: string | undefined, events: NoticeEvents): NoticeHandle | undefined {
  if (!Notification.isSupported()) return undefined;
  const notification = new Notification({ title, ...(body !== undefined && { body }) });
  const gone = () => {
    if (shown.delete(notification)) events.closed();
  };
  notification.on('click', () => {
    shown.delete(notification);
    events.click();
  });
  notification.on('close', gone);
  notification.on('failed', gone);
  shown.add(notification);
  notification.show();
  return {
    close: () => {
      shown.delete(notification);
      notification.close();
    },
  };
}

export interface ElectronOsOptions {
  readonly userData: string;
  readonly roots: () => readonly string[];
  readonly protectedPaths: readonly string[];
  /** Файлы, закрытые плагинам по имени в любом каталоге; по умолчанию - файлы настроек агента (`AGENT_FILES`, У-46), `[]` защиту снимает. */
  readonly protectedFiles?: readonly ProtectedFileRule[];
  readonly workspaceFile?: string;
  readonly raiseWindow: () => void;
  /** Отдельный процесс pty-хоста (`utilityPtyHost`, K-01): `node-pty` живёт в нём, ядро следит за ним сторожем. Сильнее `pty`. */
  readonly ptyHost?: SpawnPtyHost;
  /** Без `ptyHost` pty берутся из этого бэкенда в главном процессе (по умолчанию `node-pty`, загружается при первом pty): зависший нативный модуль заморозит окно. */
  readonly pty?: OsEnvironment['pty'];
}

export function electronOs(options: ElectronOsOptions): OsEnvironment {
  return {
    dataDir: path.join(options.userData, 'plugin-data'),
    tempDir: path.join(options.userData, 'plugin-temp'),
    appDir: options.userData,
    protectedPaths: options.protectedPaths,
    protectedFiles: options.protectedFiles ?? AGENT_FILES,
    relocated: AGENT_RELOCATED,
    // Единственное исключение из FR-CH-3031: глобальные инструкции пользователя, с подтверждением каждой записи (владелец, 2026-12-07).
    confirmedWrite: { file: ['.claude', 'CLAUDE.md'], confirm: confirmWriteInWindow(options.raiseWindow) },
    ...(options.workspaceFile !== undefined && { workspaceFile: options.workspaceFile }),
    roots: options.roots,
    secrets: fileSecrets(path.join(options.userData, 'secrets.json'), safeCipher),
    notify: showNotification,
    raiseWindow: options.raiseWindow,
    clipboard: { readText: () => clipboard.readText(), writeText: (text) => clipboard.writeText(text) },
    shell: {
      openPath: async (p, env) => {
        const error = await openTarget(p, env, (target) => shell.openPath(target));
        if (error) throw new Error(error);
      },
      openExternal: async (url, env) => {
        const error = await openTarget(url, env, (target) => shell.openExternal(target).then(() => ''));
        if (error) throw new Error(error);
      },
      showItemInFolder: (p) => shell.showItemInFolder(p),
      trashItem: (p) => shell.trashItem(p),
    },
    dialog: {
      open: async (o) => {
        const properties: ('openFile' | 'openDirectory' | 'multiSelections')[] = [o.directory ? 'openDirectory' : 'openFile', ...(o.multiple ? (['multiSelections'] as const) : [])];
        const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
        const result = await (win ? dialog.showOpenDialog(win, { properties, ...(o.title !== undefined && { title: o.title }) }) : dialog.showOpenDialog({ properties, ...(o.title !== undefined && { title: o.title }) }));
        return result.canceled ? [] : result.filePaths;
      },
    },
    ...(options.ptyHost !== undefined && { ptyHost: options.ptyHost }),
    pty: options.pty ?? nodePtyBackend(),
  };
}
