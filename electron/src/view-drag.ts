import fs from 'node:fs';
import path from 'node:path';
import type { DragPoint } from './path-drag-source.ts';
import type { ViewDrop } from './view-protocol.ts';

/** Файл внутри корня, который ядро разрешило перетаскивать; ссылки раскрываются до проверки, иначе ссылка в корне вывела бы наружу. */
export function resolveDragFile(root: string, relative: unknown): string | undefined {
  if (typeof relative !== 'string' || relative.length === 0 || relative.length > 4096 || relative.includes('\0')) return undefined;
  if (path.isAbsolute(relative)) return undefined;
  try {
    const base = fs.realpathSync(root);
    const file = fs.realpathSync(path.resolve(base, relative));
    if (!file.startsWith(base + path.sep) || !fs.statSync(file).isFile()) return undefined;
    return file;
  } catch {
    return undefined;
  }
}

/**
 * Что отдать системе по просьбе вида: абсолютный путь или путь от `root`. Права плагина вида проверяет `allowed` (`PluginsService.dragFile`) в обоих случаях:
 * корень приложения права на файл не даёт.
 */
export async function dragTarget(root: () => string, requested: string, allowed: (file: string) => Promise<string | undefined>): Promise<string | undefined> {
  const file = path.isAbsolute(requested) ? requested : resolveDragFile(root(), requested);
  return file === undefined ? undefined : allowed(file);
}

interface ActiveDrag extends ViewDrop {
  /** Вид под курсором в момент отпускания; до него путь не выдаётся никому. */
  target?: string | undefined;
  readonly landed: Promise<void>;
  readonly land: () => void;
}

/** Перетаскивание между видами ведёт ядро: путь получает только вид, над которым отпущена кнопка, и только один раз. */
export class ViewDrags {
  private current: ActiveDrag | undefined;

  start(from: string, relative: string): ViewDrop {
    let land!: () => void;
    const landed = new Promise<void>((resolve) => {
      land = resolve;
    });
    this.current = { from, path: relative, landed, land };
    return this.current;
  }

  /** Куда сброшено; `undefined` - мимо видов. */
  landed(drag: ViewDrop, target: string | undefined): void {
    const current = this.current;
    if (!current || current !== drag) return;
    current.target = target;
    current.land();
  }

  async take(plugin: string): Promise<ViewDrop | undefined> {
    const drag = this.current;
    if (!drag) return undefined;
    await drag.landed;
    if (this.current !== drag || drag.target !== plugin) return undefined;
    this.current = undefined;
    return { from: drag.from, path: drag.path };
  }

  /** Сброс мимо видов: забытый путь не должен достаться следующему сбросу файла из ОС. */
  end(drag: ViewDrop): void {
    const current = this.current;
    if (!current || current !== drag) return;
    current.land();
    this.current = undefined;
  }
}

/** Вид, из которого тащат строку пути: кадр, его плагин и вид. */
export interface PathSource {
  readonly key: string;
  readonly plugin: string;
  readonly view: string;
}

/** Приёмник под курсором: кадр, его плагин и точка в его документе. */
export interface PathTarget {
  readonly key: string;
  readonly plugin: string;
  readonly x: number;
  readonly y: number;
}

export type DragPhase = 'over' | 'leave' | 'drop';

export interface PathDragPort<S extends PathSource, T extends PathTarget> {
  /** Приёмник под точкой документа источника; мимо видов - undefined. */
  locate(source: S, point: DragPoint): Promise<T | undefined>;
  /** События перетаскивания в приёмнике; ответ - принял ли он (`dragover` отменён). */
  fire(target: T, phase: DragPhase, path: string): Promise<boolean>;
  /** Путь достаётся приёмнику по `drop()`. */
  deliver(from: string, path: string, to: T): void;
}

interface PathDrag<S, T> {
  readonly source: S;
  readonly path: string;
  readonly approved: Promise<boolean>;
  over: T | undefined;
  tail: Promise<unknown>;
}

/** Кадр в перезагрузке не отвечает никогда: перетаскивание его не ждёт. */
const settled = <T>(promise: Promise<T>, fallback: T, ms: number): Promise<T> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    void promise
      .catch(() => fallback)
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      });
  });

/**
 * Перетаскивание строки пути внутри окна: системе файл не отдаётся. Приёмник видит события перетаскивания с пустым значением, а путь - только в `drop`,
 * то есть под отпущенной кнопкой; шаги одного перетаскивания идут по порядку.
 */
export class PathDrags<S extends PathSource, T extends PathTarget> {
  private current: PathDrag<S, T> | undefined;
  private readonly port: PathDragPort<S, T>;
  private readonly waitMs: number;

  constructor(port: PathDragPort<S, T>, waitMs = 1000) {
    this.port = port;
    this.waitMs = waitMs;
  }

  /** `approved` - проверка прав источника на путь; без неё дальше не идёт ничего. */
  start(source: S, dragged: string, approved: Promise<boolean>): void {
    if (this.current) void this.end(this.current.source.key, null);
    this.current = { source, path: dragged, approved: approved.catch(() => false), over: undefined, tail: Promise.resolve() };
  }

  move(key: string, point: DragPoint): Promise<boolean> {
    const drag = this.current;
    if (drag?.source.key !== key) return Promise.resolve(false);
    return this.then(drag, async () => (await this.hover(drag, await this.locate(drag, point))) !== undefined);
  }

  /** Отпущена кнопка (`point`) или отмена (`null`). */
  end(key: string, point: DragPoint | null): Promise<void> {
    const drag = this.current;
    if (drag?.source.key !== key) return Promise.resolve();
    this.current = undefined;
    return this.then(drag, async () => {
      const target = await this.hover(drag, point === null ? undefined : await this.locate(drag, point));
      if (target === undefined) {
        await this.hover(drag, undefined);
        return;
      }
      drag.over = undefined;
      this.port.deliver(drag.source.plugin, drag.path, target);
      await this.fire(target, 'drop', drag.path);
    });
  }

  private then<R>(drag: PathDrag<S, T>, step: () => Promise<R>): Promise<R> {
    const next = drag.tail.then(async () => ((await drag.approved) ? step() : (false as R)));
    drag.tail = next.catch(() => undefined);
    return next;
  }

  private locate(drag: PathDrag<S, T>, point: DragPoint): Promise<T | undefined> {
    return settled(this.port.locate(drag.source, point), undefined, this.waitMs);
  }

  private fire(target: T, phase: DragPhase, dragged: string): Promise<boolean> {
    return settled(this.port.fire(target, phase, dragged), false, this.waitMs);
  }

  /** Ведёт курсор над `target`: прежний приёмник получает уход; ответ - приёмник, если он принимает. */
  private async hover(drag: PathDrag<S, T>, target: T | undefined): Promise<T | undefined> {
    const left = drag.over;
    if (left && left.key !== target?.key) await this.fire(left, 'leave', '');
    drag.over = target;
    return target && (await this.fire(target, 'over', '')) ? target : undefined;
  }
}

export interface DragHitRequest {
  readonly plugin: string;
  readonly view: string;
  readonly x: number;
  readonly y: number;
}

export interface DragHit {
  readonly plugin: string;
  readonly src: string;
  readonly x: number;
  readonly y: number;
}

/**
 * Исполняется в документе окна (в кадр уходит текст функции, поэтому без обращений наружу): какой вид под точкой документа источника.
 * Виды - `<iframe>` внутри `[data-plugin]`; `elementFromPoint` видит только то, что человек может нажать, - не скрытое и не `inert`.
 */
export function dragHit(request: DragHitRequest): DragHit | null {
  for (const source of document.querySelectorAll('iframe')) {
    if (source.closest<HTMLElement>('[data-plugin]')?.dataset.plugin !== request.plugin || !URL.canParse(source.src)) continue;
    if ((new URL(source.src).searchParams.get('view') ?? '') !== request.view) continue;
    const from = source.getBoundingClientRect();
    if (from.width === 0 || getComputedStyle(source).visibility === 'hidden') continue;
    const x = from.left + source.clientLeft + request.x;
    const y = from.top + source.clientTop + request.y;
    const hit = document.elementFromPoint(x, y);
    if (!(hit instanceof HTMLIFrameElement)) return null;
    const plugin = hit.closest<HTMLElement>('[data-plugin]')?.dataset.plugin;
    if (plugin === undefined) return null;
    const to = hit.getBoundingClientRect();
    return { plugin, src: hit.src, x: x - to.left - hit.clientLeft, y: y - to.top - hit.clientTop };
  }
  return null;
}

export interface FrameDrag {
  readonly phase: DragPhase;
  readonly x: number;
  readonly y: number;
  readonly mime: string;
  readonly path: string;
}

/**
 * Исполняется в документе приёмника (уходит текстом, без обращений наружу): обычные события перетаскивания с путём в своём типе, `text/plain` нет.
 * Созданные события действий браузера не вызывают, поэтому в поле ввода путь не вставится. Ответ - отменён ли `dragover` (приёмник принимает).
 */
export function dragInFrame({ phase, x, y, mime, path: dragged }: FrameDrag): boolean {
  const memory = window as unknown as Record<symbol, Element | undefined>;
  const last = Symbol.for('cyborg.drag');
  const previous = memory[last];
  let element = phase === 'leave' ? null : document.elementFromPoint(x, y);
  while (element?.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  const data = new DataTransfer();
  data.setData(mime, phase === 'drop' ? dragged : '');
  const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, dataTransfer: data };
  if (previous && previous !== element) previous.dispatchEvent(new DragEvent('dragleave', init));
  memory[last] = phase === 'drop' ? undefined : (element ?? undefined);
  if (!element) return false;
  if (previous !== element) element.dispatchEvent(new DragEvent('dragenter', init));
  if (phase !== 'drop') return !element.dispatchEvent(new DragEvent('dragover', init));
  element.dispatchEvent(new DragEvent('drop', init));
  return true;
}
