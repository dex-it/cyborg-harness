// Вопрос о записи с подтверждением (`OsEnvironment.confirmedWrite`): своё модальное окно приложения без скриптов и preload. Плагин в него не дотягивается.
import { randomUUID } from 'node:crypto';
import { BrowserWindow } from 'electron';
import type { ConfirmWriteRequest } from '@cyborg-harness/core';
import { confirmWritePage } from './confirm-write-page.ts';
import { errorOf, msg, tr } from './messages.ts';

/** Окно всплывает посреди работы: «Записать» под уже летящим щелчком не считается. */
const ARM_MS = 500;

export function confirmWriteInWindow(raiseWindow: () => void): (request: ConfirmWriteRequest) => Promise<boolean> {
  return async (request) => {
    const alive = () => BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && (w.isVisible() || w.isMinimized()));
    if (alive() === undefined) throw errorOf(msg('electron.confirmWrite.noWindow'));
    raiseWindow();
    const parent = BrowserWindow.getFocusedWindow() ?? alive();
    if (parent === undefined) throw errorOf(msg('electron.confirmWrite.noWindow'));
    const nonce = randomUUID();
    const answer = { yes: `https://confirm.invalid/${nonce}/yes`, no: `https://confirm.invalid/${nonce}/no` };
    const win = new BrowserWindow({
      parent,
      modal: true,
      show: false,
      width: 760,
      height: 620,
      minimizable: false,
      fullscreenable: false,
      title: tr('electron.confirmWrite.title'),
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, partition: 'cyborg-confirm-write' },
    });
    win.removeMenu();
    let shownAt = Infinity;
    try {
      return await new Promise<boolean>((resolve, reject) => {
        win.once('closed', () => resolve(false));
        win.webContents.once('render-process-gone', () => resolve(false));
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.on('will-navigate', (event, url) => {
          event.preventDefault();
          if (url === answer.no) resolve(false);
          else if (url === answer.yes && Date.now() - shownAt >= ARM_MS) resolve(true);
        });
        win.webContents.on('before-input-event', (event, input) => {
          if (input.key !== 'Escape') return;
          event.preventDefault();
          resolve(false);
        });
        win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(confirmWritePage(request, answer))}`).then(() => {
          if (win.isDestroyed()) return;
          shownAt = Date.now();
          win.show();
        }, reject);
      });
    } finally {
      if (!win.isDestroyed()) win.destroy();
    }
  };
}
