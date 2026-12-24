// Вопрос о потере, нарисованный ОС: нативное окно с двумя кнопками поверх окна приложения.
import { dialog, type BrowserWindow } from 'electron';
import type { AskLoss } from './loss-guard.ts';
import { tr } from './messages.ts';

/** Окно вопроса принадлежит `win`, а когда окна нет или оно уничтожено - без родителя. */
export function askInBox(win: BrowserWindow | undefined): AskLoss {
  return async (prompt) => {
    const message = { type: 'question' as const, buttons: [prompt.action, tr('electron.loss.cancel')], defaultId: 1, cancelId: 1, message: prompt.message, detail: prompt.detail };
    const answer = win && !win.isDestroyed() ? await dialog.showMessageBox(win, message) : await dialog.showMessageBox(message);
    return answer.response === 0;
  };
}
