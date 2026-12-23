import { spawn, type ChildProcess } from 'node:child_process';
import { LineHider } from './env-inherit.ts';
import { CoreError } from './errors.ts';
import { killGroup } from './pty.ts';

/** Кусок вывода в сторону хоста: больше режется. */
export const MAX_SPAWN_CHUNK = 64 * 1024;
/** Сколько записанного плагином программа может не прочесть, пока процесс не остановлен. */
export const MAX_SPAWN_BACKLOG = 1024 * 1024;
/** Срок между SIGTERM и SIGKILL, как у `process.run`. */
export const SPAWN_KILL_GRACE_MS = 2000;

/** Событие процесса, которое ядро присылает хосту плагина: порядок `stdout`/`stderr`..., затем один `exit` сохраняется каналом. */
export interface SpawnEvent {
  readonly pluginId: string;
  readonly id: string;
  readonly kind: 'stdout' | 'stderr' | 'exit';
  /** Куски вывода идут base64: так их переносит любой транспорт хоста. */
  readonly data?: string;
  readonly code?: number | null;
  readonly signal?: string | null;
}

interface Live {
  readonly pluginId: string;
  readonly child: ChildProcess;
  exited: boolean;
  term: NodeJS.Timeout | undefined;
  /** Записи идут по очереди: порядок байт в stdin - порядок вызовов. */
  writes: Promise<void>;
}

/** Параметры запуска, уже прошедшие проверки шлюза (право, правило `process`, область `cwd`). */
export interface SpawnTarget {
  readonly program: string;
  readonly file: string;
  readonly argv: string[];
  readonly cwd: string | undefined;
  readonly env: Record<string, string>;
  /** Значения переменных `inherit`: из вывода, который уходит плагину, вычёркиваются. */
  readonly hidden?: readonly string[];
}

/**
 * Долгоживущие процессы плагинов (`ctx.os.process.spawn`): своя группа процессов, stdout и stderr по отдельности хосту плагина.
 * Ядро перекладывает байты, ничего не разбирает и на диск не пишет; процесс не переживает хост плагина.
 */
export class ProcessSpawns {
  readonly #live = new Map<string, Live>();
  readonly #push: (event: SpawnEvent) => void;
  readonly #stallMs: number;

  constructor(push: (event: SpawnEvent) => void, stallMs = 30_000) {
    this.#push = push;
    this.#stallMs = stallMs;
  }

  /** Запускает процесс; `release` зовётся один раз, когда место в пределе программ освободилось (процесс закрыт или не запустился). */
  open(pluginId: string, id: string, target: SpawnTarget, release: () => void): Promise<void> {
    const key = `${pluginId}\0${id}`;
    if (this.#live.has(key)) {
      release();
      return Promise.reject(new CoreError('Invalid', `process.spawn: id ${id} уже занят`));
    }
    return new Promise((resolve, reject) => {
      // Своя группа процессов: kill, отмена и выгрузка плагина гасят и то, что программа запустила сама.
      const child = spawn(target.file, target.argv, { cwd: target.cwd, env: target.env, shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
      const live: Live = { pluginId, child, exited: false, term: undefined, writes: Promise.resolve() };
      let started = false;
      const event = (e: Omit<SpawnEvent, 'pluginId' | 'id'>) => this.#push({ pluginId, id, ...e });
      child.stdin.on('error', () => undefined);
      child.stdout.on('error', () => undefined);
      child.stderr.on('error', () => undefined);
      child.once('spawn', () => {
        started = true;
        this.#live.set(key, live);
        resolve();
      });
      child.once('exit', () => {
        live.exited = true;
      });
      child.once('error', (error) => {
        if (started) return;
        release();
        reject(new CoreError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'NotFound' : 'Remote', `${target.program}: ${error.message}`));
      });
      const send = (kind: 'stdout' | 'stderr', chunk: Buffer) => {
        for (let at = 0; at < chunk.length; at += MAX_SPAWN_CHUNK) event({ kind, data: chunk.subarray(at, at + MAX_SPAWN_CHUNK).toString('base64') });
      };
      // С переменными `inherit` поток идёт целыми строками через вычёркиватель, без них - кусками как есть.
      const hiders = target.hidden?.length ? { stdout: new LineHider(target.hidden), stderr: new LineHider(target.hidden) } : undefined;
      const forward = (kind: 'stdout' | 'stderr') => (chunk: Buffer) => send(kind, hiders ? hiders[kind].push(chunk) : chunk);
      child.stdout.on('data', forward('stdout'));
      child.stderr.on('data', forward('stderr'));
      child.once('close', (code, signal) => {
        clearTimeout(live.term);
        live.exited = true;
        release();
        const stopped = live.term !== undefined || signal !== null;
        if (hiders && this.#live.has(key)) for (const kind of ['stdout', 'stderr'] as const) send(kind, hiders[kind].end(stopped));
        // Потомки, державшие вывод, к close уже отпустили его; остаток группы добит выгрузкой или kill.
        if (this.#live.delete(key) || started) event({ kind: 'exit', code, signal });
      });
    });
  }

  /**
   * Запись в stdin: `data` - текст UTF-8 как есть. Очередь ввода программы не больше 1 МиБ: больше - вызов ждёт, пока программа читает (давление идёт к плагину);
   * не дождался за `spawnStallMs` - программа не читает ввод, процесс остановлен, вызов отклонён `Unavailable`.
   */
  write(pluginId: string, id: string, data: string, end: boolean): Promise<void> {
    const live = this.#own(pluginId, id);
    const stdin = live.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return Promise.reject(new CoreError('Unavailable', `process.write: ввод процесса ${id} закрыт`));
    const bytes = Buffer.from(data, 'utf8');
    const run = async (): Promise<void> => {
      if (live.exited || stdin.destroyed || stdin.writableEnded) throw new CoreError('Unavailable', `process.write: ввод процесса ${id} закрыт`);
      if (stdin.writableLength + bytes.length > MAX_SPAWN_BACKLOG && !(await this.#room(live, stdin, bytes.length))) {
        this.kill(pluginId, id);
        throw new CoreError('Unavailable', 'process.write: программа не читает ввод, процесс остановлен');
      }
      // Ждать записи в трубу нельзя: программа, не читающая ввод, не вернула бы вызов никогда; очередь ограничена пределом выше.
      if (end) stdin.end(bytes);
      else stdin.write(bytes);
    };
    const result = live.writes.then(run);
    live.writes = result.catch(() => undefined);
    return result;
  }

  /** Ждёт, пока очередь ввода освободит место; false - не дождался (или процесс вышел). */
  #room(live: Live, stdin: NodeJS.WritableStream & { writableLength: number; destroyed: boolean }, need: number): Promise<boolean> {
    return new Promise((resolve) => {
      const check = (): boolean => stdin.writableLength + need <= MAX_SPAWN_BACKLOG;
      // eslint-disable-next-line prefer-const -- finish ссылается на timer до его создания
      let timer: NodeJS.Timeout | undefined;
      const finish = (ok: boolean): void => {
        clearTimeout(timer);
        stdin.off('drain', onDrain);
        live.child.off('close', onClose);
        resolve(ok);
      };
      const onDrain = (): void => {
        if (check()) finish(true);
      };
      const onClose = (): void => finish(false);
      timer = setTimeout(() => finish(check()), this.#stallMs);
      stdin.on('drain', onDrain);
      live.child.once('close', onClose);
    });
  }

  /** `SIGTERM` группе, глухой к нему - `SIGKILL` через 2 с; вышедший или неизвестный процесс - не ошибка. */
  kill(pluginId: string, id: string): void {
    const live = this.#live.get(`${pluginId}\0${id}`);
    if (live?.child.pid === undefined) return;
    this.#signal(live, 'SIGTERM');
    live.term ??= setTimeout(() => this.#signal(live, 'SIGKILL'), SPAWN_KILL_GRACE_MS);
  }

  /** Выгрузка или выключение плагина: группы его процессов гасятся сразу, без отсрочки. */
  forget(pluginId: string): void {
    for (const [key, live] of this.#live) {
      if (live.pluginId !== pluginId) continue;
      this.#signal(live, 'SIGKILL');
      this.#live.delete(key);
    }
  }

  #own(pluginId: string, id: string): Live {
    const live = this.#live.get(`${pluginId}\0${id}`);
    if (!live || live.exited) throw new CoreError('Unavailable', `process: процесса ${id} нет`);
    return live;
  }

  #signal(live: Live, signal: NodeJS.Signals): void {
    const pid = live.child.pid;
    if (pid === undefined) return;
    // Лидер собран, его pid свободен для чужого процесса: сигнал только группе - её номер не переиспользуется, пока в ней кто-то жив.
    if (!live.exited) killGroup(pid, signal);
    else if (process.platform !== 'win32') {
      try {
        process.kill(-pid, signal);
      } catch {
        // Группа пуста: добивать некого.
      }
    }
  }
}
