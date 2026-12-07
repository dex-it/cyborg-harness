import fs from 'node:fs';
import path from 'node:path';

const isDir = (dir: string) => {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

/** С какой папки открыть диалог выбора воркспейса: прошлый выбор, иначе папка первого из «Недавних», которая ещё есть. */
export function openDialogDir(picked: string | undefined, recent: readonly string[]): string | undefined {
  return (picked === undefined ? recent : [picked, ...recent]).map((file) => path.dirname(file)).find(isDir);
}
