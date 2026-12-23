import type { Session } from 'electron';
import type { MicrophoneEnd } from '@cyborg-harness/contracts';
import { frameAddress, viewOfUrl } from './view-protocol.ts';
import type { ViewGroups } from './view-frames.ts';
import { claimPermissions } from './view-guard.ts';

/** Окно доступа к микрофону: по умолчанию и предел, секунды. */
export const MIC_DEFAULT_SECONDS = 60;
export const MIC_MAX_SECONDS = 300;

interface Lease {
  readonly view: string;
  readonly timer: unknown;
  /** Chromium уже выдал виду звук: без этого останавливать нечего. */
  used: boolean;
}

/** Сколько вид получает на остановку дорожек после закрытия окна, мс; потом кадр перезагружается. */
export const MIC_STOP_GRACE_MS = 1500;

export interface MicrophoneTimers {
  set(fn: () => void, ms: number): unknown;
  clear(timer: unknown): void;
}

const realTimers: MicrophoneTimers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return t;
  },
  clear: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

/** Секунды из просьбы вида: нет - по умолчанию, не целое или вне 1..300 - `undefined` (отказ). */
export function micSeconds(value: unknown): number | undefined {
  if (value === undefined) return MIC_DEFAULT_SECONDS;
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MIC_MAX_SECONDS ? value : undefined;
}

/**
 * Окно доступа к микрофону: один плагин - одно окно, привязанное к виду и ко времени. Окно открывают только после ответа человека
 * в диалоге ядра; ни звука, ни пути на диск здесь нет - ядро лишь отвечает, пускать ли кадр к `getUserMedia`.
 * Окно закрылось, а звук уже выдавался: виду даётся `MIC_STOP_GRACE_MS` на остановку дорожек (`stopped`), иначе `force` перезагружает кадр и поток обрывается.
 */
export class MicrophoneGate {
  readonly #leases = new Map<string, Lease>();
  readonly #stops = new Map<string, unknown>();
  readonly #end: (pluginId: string, view: string, reason: MicrophoneEnd) => void;
  readonly #force: (pluginId: string, view: string) => void;
  readonly #timers: MicrophoneTimers;

  constructor(end: (pluginId: string, view: string, reason: MicrophoneEnd) => void, force: (pluginId: string, view: string) => void, timers: MicrophoneTimers = realTimers) {
    this.#end = end;
    this.#force = force;
    this.#timers = timers;
  }

  /** Открывает окно виду; прежнее окно плагина закрывается с причиной `released`. */
  open(pluginId: string, view: string, seconds: number): void {
    this.close(pluginId, 'released');
    const timer = this.#timers.set(() => this.close(pluginId, 'expired'), seconds * 1000);
    this.#leases.set(pluginId, { view, timer, used: false });
  }

  /** Окно открыто именно этому виду плагина. */
  allows(pluginId: string, view: string | undefined): boolean {
    const lease = this.#leases.get(pluginId);
    return lease !== undefined && lease.view === view;
  }

  /** `allows` и пометка, что звук выдан: по ней закрытие окна потребует остановить дорожки. */
  use(pluginId: string, view: string | undefined): boolean {
    const lease = this.#leases.get(pluginId);
    if (!lease || lease.view !== view) return false;
    lease.used = true;
    return true;
  }

  /** Закрывает окно плагина и сообщает слушателю, чьё оно было. */
  close(pluginId: string, reason: MicrophoneEnd): void {
    const lease = this.#leases.get(pluginId);
    if (!lease) return;
    this.#leases.delete(pluginId);
    this.#timers.clear(lease.timer);
    if (lease.used && reason !== 'released') {
      const key = `${pluginId}\0${lease.view}`;
      this.#stops.set(
        key,
        this.#timers.set(() => {
          this.#stops.delete(key);
          this.#force(pluginId, lease.view);
        }, MIC_STOP_GRACE_MS),
      );
    }
    this.#end(pluginId, lease.view, reason);
  }

  /** Вид остановил дорожки: перезагружать кадр не нужно. */
  stopped(pluginId: string, view: string): void {
    const key = `${pluginId}\0${view}`;
    const timer = this.#stops.get(key);
    if (timer === undefined) return;
    this.#stops.delete(key);
    this.#timers.clear(timer);
  }

  /** Вид скрыли: его окно закрывается, чужого вида - нет. */
  hide(pluginId: string, view: string | undefined): void {
    const lease = this.#leases.get(pluginId);
    if (lease && (view === undefined || lease.view === view)) this.close(pluginId, 'hidden');
  }

  get size(): number {
    return this.#leases.size;
  }
}

/** Что Chromium сообщает о просьбе страницы (подмножество `PermissionRequestHandlerHandlerDetails` и `PermissionCheckHandlerHandlerDetails`). */
export interface MediaAsk {
  readonly requestingUrl?: string;
  readonly mediaTypes?: readonly string[];
  readonly mediaType?: string;
}

/**
 * Пускать ли страницу к микрофону: только аудио (без видео), только вид плагина из своей группы, только пока открыто окно доступа этого вида.
 * Окно, чужой кадр, кадр без адреса вида и любой другой вид получают отказ.
 */
export function microphoneAllowed(gate: MicrophoneGate, groups: ViewGroups, ask: MediaAsk, grant = false): boolean {
  const types = ask.mediaTypes ?? (ask.mediaType === undefined ? [] : [ask.mediaType]);
  if (types.length !== 1 || types[0] !== 'audio' || ask.requestingUrl === undefined) return false;
  const address = frameAddress(ask.requestingUrl);
  if (address === undefined || groups.groupOf(address.plugin) !== address.group) return false;
  return grant ? gate.use(address.plugin, viewOfUrl(ask.requestingUrl)) : gate.allows(address.plugin, viewOfUrl(ask.requestingUrl));
}

/**
 * Политика разрешений сессии: `media` решает окно доступа, всё остальное - отказ.
 * Вызывать приложению после `app.whenReady()` на сессии окна; без этого вызова микрофон вида не работает: `guardNavigation` отказывает во всех разрешениях.
 */
export function guardMicrophone(session: Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>, gate: MicrophoneGate, groups: ViewGroups): void {
  claimPermissions(session);
  session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    callback(permission === 'media' && microphoneAllowed(gate, groups, details, true));
  });
  session.setPermissionCheckHandler((_contents, permission, _origin, details) => permission === 'media' && microphoneAllowed(gate, groups, details));
}
