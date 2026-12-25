// Смена воркспейса и безопасного режима: перезапуск приложения; воркспейс «в новом окне» - ещё один процесс (K-20).
// Один экземпляр - один воркспейс - одно окно; ядро решает про безопасный режим один раз, до первого хоста.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { app, dialog, type BrowserWindow } from 'electron';
import { askInBox } from './loss-ask.ts';
import { openDialogDir } from './open-dir.ts';
import { workspaceHolder, type RecentWorkspaces } from '@cyborg-harness/core';
import { newWindowArgs } from './instances.ts';
import type { PluginsService } from './plugins.ts';
import type { WorkspaceInfo } from './snapshot.ts';
import { errorOf, msg, tr } from './messages.ts';

/** Флаги командной строки, которыми приложение передаёт себе же состояние при перезапуске. */
export interface RestartFlags {
  /** Префикс флага воркспейса: `--workspace=<файл>`. */
  readonly workspace: string;
  /** Флаг окна без воркспейса. */
  readonly noWorkspace: string;
  /** Флаг безопасного режима (BR-CH-005). */
  readonly safeMode: string;
}

export const DEFAULT_RESTART_FLAGS: RestartFlags = { workspace: '--workspace=', noWorkspace: '--no-workspace', safeMode: '--safe-mode' };

export interface RestartOptions {
  readonly plugins: PluginsService;
  readonly window: () => BrowserWindow | undefined;
  readonly recent: RecentWorkspaces;
  /** Воркспейс, с которым приложение запущено сейчас; `undefined` - окно без воркспейса. */
  readonly workspaceFile: string | undefined;
  /** Безопасный режим включён в этом запуске. */
  readonly safeMode: boolean;
  readonly flags?: RestartFlags;
  /** Фильтры окна «Открыть воркспейс», первый - по умолчанию; без поля - «Воркспейс Cyborg» (`*.json`). */
  readonly openFilters?: readonly { readonly name: string; readonly extensions: readonly string[] }[];
}

const defaultOpenFilters = () => [{ name: tr('electron.restarts.filterName'), extensions: ['json'] }];

/** Копия для диалога ОС: он принимает изменяемые массивы. */
const openFilters = (filters: RestartOptions['openFilters'] = defaultOpenFilters()): { name: string; extensions: string[] }[] => filters.map((f) => ({ name: f.name, extensions: [...f.extensions] }));

export interface Restarts {
  /** «Открыть…» без аргумента спрашивает файл, со строкой берёт воркспейс из «Недавних». */
  openWorkspace(arg: unknown): Promise<void>;
  /** То же, что `openWorkspace`, но текущее окно остаётся: воркспейс открывает новый процесс с тем же `userData`. Уже открытый где-то воркспейс процесс только поднимет. */
  openWorkspaceInNewWindow(arg: unknown): Promise<void>;
  /** Включает или выключает безопасный режим перезапуском. */
  switchSafeMode(on: unknown): Promise<void>;
}

const realOf = (file: string) => {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};

/** Воркспейс окна и «Недавние» без текущего - то, что `PluginsService.setWorkspace` отдаёт окну. */
export function workspaceInfo(workspaceFile: string | undefined, recent: RecentWorkspaces): WorkspaceInfo {
  const current = workspaceFile === undefined ? null : realOf(workspaceFile);
  return { current: workspaceFile ?? null, recent: recent.list().filter((f) => f !== current) };
}

export function restarts(options: RestartOptions): Restarts {
  const { plugins, recent, workspaceFile } = options;
  const flags = options.flags ?? DEFAULT_RESTART_FLAGS;

  /** Перезапуск завершает живые pty плагинов и теряет несохранённую правку (`ctx.window.setUnsaved`): без них вопросов нет, остальные идут одной очередью. */
  const livePtyAgreed = (action: string, question: string): Promise<boolean> => plugins.loss.confirm({ action, question, livePty: true }, askInBox(options.window()));

  let lastPicked: string | undefined;

  /** Файл из диалога (`arg` не задан) или из «Недавних»; `undefined` - человек отказался. */
  async function pick(arg: unknown): Promise<string | undefined> {
    if (arg === undefined) {
      const win = options.window();
      // Открытый воркспейс попадает в «Недавние», поэтому прошлый выбор переживает перезапуск без своего файла.
      const defaultPath = openDialogDir(lastPicked, recent.list());
      const dialogOptions = { title: tr('electron.restarts.openTitle'), filters: openFilters(options.openFilters), properties: ['openFile' as const], ...(defaultPath !== undefined && { defaultPath }) };
      const picked = win ? await dialog.showOpenDialog(win, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
      if (picked.canceled) return undefined;
      lastPicked = picked.filePaths[0];
      return lastPicked;
    }
    if (typeof arg === 'string' && recent.list().includes(arg)) return arg;
    throw errorOf(msg('electron.restarts.notRecent'));
  }
  const isCurrent = (file: string) => workspaceFile !== undefined && realOf(file) === realOf(workspaceFile);

  /** Пропавший файл и каталог называются ошибкой и уходят из «Недавних»: открыть их нечем. */
  function requireFile(file: string): void {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat !== undefined && !stat.isDirectory()) return;
    recent.remove(file);
    plugins.setWorkspace(workspaceInfo(workspaceFile, recent));
    throw errorOf(msg(stat === undefined ? 'electron.restarts.missing' : 'electron.restarts.directory', { file }));
  }

  /**
   * Воркспейс держит другой процесс - отказ здесь: после перезапуска новый процесс отдал бы запрос владельцу и вышел, и это окно
   * с его сессиями пропало бы. Замок лежит у того пути, по которому воркспейс открыли, поэтому смотрим и на сам путь, и на `realpath`.
   */
  function requireFree(file: string): void {
    for (const candidate of new Set([path.resolve(file), realOf(file)])) {
      const owner = workspaceHolder(candidate);
      if (owner === undefined) continue;
      throw errorOf(msg('electron.workspace.alreadyOpen', { file, owner: owner > 0 ? msg('electron.workspace.byProcess', { owner }) : msg('electron.workspace.byOtherProcess') }));
    }
  }

  return {
    async openWorkspace(arg) {
      const file = await pick(arg);
      if (file === undefined || isCurrent(file)) return;
      const check = () => {
        requireFile(file);
        requireFree(file);
      };
      check();
      if (!(await livePtyAgreed(tr('electron.restarts.open'), tr('electron.restarts.openFile', { file: path.basename(file) })))) return;
      // Пока человек отвечал, файл могли удалить или открыть в другом окне.
      check();
      const keep = process.argv.slice(1).filter((a) => a !== flags.noWorkspace && !a.startsWith(flags.workspace));
      app.relaunch({ args: [...keep, `${flags.workspace}${file}`] });
      app.quit();
    },
    async openWorkspaceInNewWindow(arg) {
      const file = await pick(arg);
      if (file === undefined || isCurrent(file)) return;
      requireFile(file);
      // Не перезапуск: текущий процесс, его плагины и pty остаются, вопроса про живые процессы нет.
      const child = spawn(process.execPath, newWindowArgs(process.argv.slice(1), file, flags), { detached: true, stdio: 'ignore' });
      // Процесс не запустился (`spawn` отказал) - отказ уходит ответом, окно показывает его рядом с кнопкой. Что новый процесс упал уже после запуска,
      // этот процесс не видит: такой отказ показывает сам новый процесс (диалог в своём окне или сообщение о занятом воркспейсе).
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', () => resolve());
      });
      child.unref();
    },
    async switchSafeMode(on) {
      if (typeof on !== 'boolean') throw errorOf(msg('electron.request.boolean'));
      if (on === options.safeMode) return;
      if (!(await livePtyAgreed(tr('electron.restarts.restart'), on ? tr('electron.restarts.safeMode') : tr('electron.restarts.leaveSafeMode')))) return;
      const keep = process.argv.slice(1).filter((a) => a !== flags.safeMode);
      app.relaunch({ args: on ? [...keep, flags.safeMode] : keep });
      app.quit();
    },
  };
}
