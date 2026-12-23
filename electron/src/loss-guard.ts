// Вопрос «правка будет потеряна» перед закрытием окна, выходом и сменой воркспейса (ctx.window.setUnsaved, ST-2004/7). Без Electron: вопрос рисует приложение.
import type { UnsavedEdits } from '@cyborg-harness/core/window';
import { tr } from './messages.ts';

/** Что стоит под вопросом: живые pty плагинов, несохранённые правки и идущая работа (`PluginsService`). */
export interface LossSource {
  readonly livePty: number;
  /** Идущая работа плагинов, которую остановит выход (`ctx.window.setRunning`). */
  readonly running?: number;
  readonly unsaved: readonly UnsavedEdits[];
}

/** Вопрос окну: два пункта, первый - `action`, второй - «Отмена». */
export interface LossPrompt {
  readonly action: string;
  readonly message: string;
  readonly detail: string;
}

/** `true` - человек выбрал `action`. */
export type AskLoss = (prompt: LossPrompt) => Promise<boolean>;

export interface LossQuestion {
  /** Название кнопки согласия у вопроса про живые процессы («Открыть», «Перезапустить»); у вопроса про правку всегда «Закрыть». */
  readonly action: string;
  /** Вопрос про живые процессы; без него и без `livePty` они не спрашиваются. */
  readonly question?: string;
  /** Спросить и про живые pty плагинов: их завершит перезапуск, закрытие окна и выход их не трогают. */
  readonly livePty?: boolean;
}

/** Вопрос про идущую работу плагинов; кнопка согласия - та, что назвал спрашивающий. */
export function runningPrompt(action: string, running: number): LossPrompt {
  return { action, message: tr('electron.loss.running', { running }), detail: tr('electron.loss.willEnd') };
}

const SHOWN_DETAILS = 5;

/** Текст вопроса про правку: число по всем плагинам и пояснения, которые они дали (не больше пяти, остальные - счётом). */
export function unsavedPrompt(unsaved: readonly UnsavedEdits[]): LossPrompt {
  const total = unsaved.reduce((n, u) => n + u.count, 0);
  const lines = unsaved.filter((u) => u.detail !== undefined).map((u) => `${u.pluginId}: ${u.detail ?? ''}`);
  const rest = lines.length > SHOWN_DETAILS ? [tr('electron.loss.morePlugins', { linesCount: lines.length - SHOWN_DETAILS })] : [];
  return { action: tr('electron.loss.close'), message: tr('electron.loss.unsaved', { total }), detail: [tr('electron.loss.editsLost'), ...lines.slice(0, SHOWN_DETAILS), ...rest].join('\n') };
}

/**
 * Одна очередь вопросов о потере на приложение: вопрос о живых процессах и о несохранённой правке идут по одному, как диалоги окна, и два закрытия
 * подряд не открывают два окна вопроса. Согласие помнится, пока не вызван `clear`: повторное закрытие окна после ответа «Закрыть», выход после
 * вопроса при смене воркспейса не спрашивают второй раз.
 */
export class LossGuard {
  readonly #source: LossSource;
  readonly #inflight = new Map<string, Promise<boolean>>();
  #tail: Promise<unknown> = Promise.resolve();
  #agreed = false;

  constructor(source: LossSource) {
    this.#source = source;
  }

  /** Человек уже согласился потерять правку: закрытие и выход идут без вопроса. */
  get agreed(): boolean {
    return this.#agreed;
  }

  /** Есть о чём спросить при закрытии окна (несохранённая правка или идущая работа); синхронно, чтобы `close` успел отменить. */
  get pending(): boolean {
    return !this.#agreed && (this.#source.unsaved.length > 0 || (this.#source.running ?? 0) > 0);
  }

  /** Окно закрыто и приложение живёт дальше: следующее окно спросит заново. */
  clear(): void {
    this.#agreed = false;
  }

  /** Вопросы по очереди; `false` - человек отказался или окно вопроса не показалось: закрытие не идёт, правка цела. */
  confirm(question: LossQuestion, ask: AskLoss): Promise<boolean> {
    if (this.#agreed) return Promise.resolve(true);
    const key = `${question.action}\n${question.question ?? ''}\n${String(question.livePty === true)}`;
    const running = this.#inflight.get(key);
    if (running) return running;
    const run = async (): Promise<boolean> => {
      if (this.#agreed) return true;
      const live = this.#source.livePty;
      if (question.livePty === true && live > 0 && !(await ask({ action: question.action, message: question.question ?? '', detail: tr('electron.loss.livePty', { live }) }))) return false;
      const unsaved = this.#source.unsaved;
      if (unsaved.length > 0 && !(await ask(unsavedPrompt(unsaved)))) return false;
      const running = this.#source.running ?? 0;
      if (running > 0 && !(await ask(runningPrompt(question.action, running)))) return false;
      this.#agreed = true;
      return true;
    };
    const next = this.#tail.then(run, run).catch(() => false);
    this.#tail = next;
    const tracked = next.finally(() => this.#inflight.delete(key));
    this.#inflight.set(key, tracked);
    return tracked;
  }
}
