import type { Session } from 'electron';
import type { MicrophoneEnd } from '@cyborg-harness/contracts';
import { frameAddress, viewOfUrl } from './view-protocol.ts';
import { claimsOtherView, type FrameLike, type ViewGroups } from './view-frames.ts';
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

/** Сколько вид получает на остановку дорожек после закрытия окна не по его слову, мс; потом кадр перезагружается. */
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

/** Перезагрузка кадра, которую ядро ещё должно: звук выдавался, а остановлены ли дорожки, ядро не видит и словам вида не верит. */
interface Owed {
  readonly pluginId: string;
  readonly view: string;
  readonly timer: unknown;
  /** Уже назначена через `MIC_STOP_GRACE_MS`, а не на конец срока: повтор её не откладывает. */
  readonly soon: boolean;
}

/**
 * Окно доступа к микрофону: один плагин - одно окно, привязанное к виду и ко времени. Окно открывают только после ответа человека
 * в диалоге ядра; ни звука, ни пути на диск здесь нет - ядро лишь отвечает, пускать ли кадр к `getUserMedia`.
 * Выданный звук кончается вместе с документом вида: окно закрылось по сроку, скрытию или выгрузке - через `MIC_STOP_GRACE_MS` (время остановить дорожки самому)
 * `force` пересоздаёт кадр; вид закрыл окно сам (`release`) - кадр пересоздаётся по концу срока, на который согласился человек, или раньше, при скрытии и выгрузке.
 */
export class MicrophoneGate {
  readonly #leases = new Map<string, Lease>();
  readonly #owed = new Map<string, Owed>();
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
    // Долг этого вида переходит на новое окно: прежние дорожки могли остаться, и перезагрузка придёт с его сроком.
    const key = `${pluginId}\0${view}`;
    const owed = this.#owed.get(key);
    if (owed) this.#timers.clear(owed.timer);
    this.#owed.delete(key);
    const lease: Lease = { view, used: owed !== undefined, timer: this.#timers.set(() => this.#expire(pluginId, lease), seconds * 1000) };
    this.#leases.set(pluginId, lease);
  }

  /** Окно открыто именно этому виду плагина. */
  allows(pluginId: string, view: string | undefined): boolean {
    const lease = this.#leases.get(pluginId);
    return lease !== undefined && lease.view === view;
  }

  /** `allows` и пометка, что звук выдан: по ней закрытие окна потребует пересоздать кадр. */
  use(pluginId: string, view: string | undefined): boolean {
    const lease = this.#leases.get(pluginId);
    if (!lease || lease.view !== view) return false;
    lease.used = true;
    return true;
  }

  /** Закрывает окно плагина и сообщает слушателю, чьё оно было. */
  close(pluginId: string, reason: MicrophoneEnd): void {
    if (reason === 'unloaded') this.#hurry(pluginId);
    const lease = this.#shut(pluginId, reason === 'released');
    if (lease) this.#end(pluginId, lease.view, reason);
  }

  /** Вид сам закрывает своё окно: сообщать ему не о чем, а срок перезагрузки остаётся прежним. */
  release(pluginId: string, view: string): void {
    if (this.#leases.get(pluginId)?.view === view) this.#shut(pluginId, true);
  }

  /** Вид скрыли: его окно закрывается, чужого вида - нет. */
  hide(pluginId: string, view: string | undefined): void {
    const lease = this.#leases.get(pluginId);
    this.#hurry(pluginId, view);
    if (lease && (view === undefined || lease.view === view)) this.close(pluginId, 'hidden');
  }

  get size(): number {
    return this.#leases.size;
  }

  /** `own` - по слову вида: выданный звук тогда обрывается не сразу, а по сроку окна (его таймер остаётся). */
  #shut(pluginId: string, own: boolean): Lease | undefined {
    const lease = this.#leases.get(pluginId);
    if (!lease) return undefined;
    this.#leases.delete(pluginId);
    if (lease.used && own) this.#owed.set(`${pluginId}\0${lease.view}`, { pluginId, view: lease.view, timer: lease.timer, soon: false });
    else {
      this.#timers.clear(lease.timer);
      if (lease.used) this.#later(pluginId, lease.view);
    }
    return lease;
  }

  #expire(pluginId: string, lease: Lease): void {
    if (this.#leases.get(pluginId) === lease) this.close(pluginId, 'expired');
    else if (this.#owed.delete(`${pluginId}\0${lease.view}`)) this.#force(pluginId, lease.view);
  }

  #later(pluginId: string, view: string): void {
    const key = `${pluginId}\0${view}`;
    const timer = this.#timers.set(() => {
      this.#owed.delete(key);
      this.#force(pluginId, view);
    }, MIC_STOP_GRACE_MS);
    this.#owed.set(key, { pluginId, view, timer, soon: true });
  }

  /** Скрытие и выгрузка не ждут конца срока. */
  #hurry(pluginId: string, view?: string): void {
    for (const owed of [...this.#owed.values()]) {
      if (owed.pluginId !== pluginId || owed.soon || (view !== undefined && owed.view !== view)) continue;
      this.#timers.clear(owed.timer);
      this.#later(pluginId, owed.view);
    }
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
  if (address === undefined || groups.groupOf(address.plugin) !== address.group || groups.viewAllowed?.(address.plugin) === false) return false;
  return grant ? gate.use(address.plugin, viewOfUrl(ask.requestingUrl)) : gate.allows(address.plugin, viewOfUrl(ask.requestingUrl));
}

type Contents = { readonly mainFrame?: { readonly framesInSubtree: readonly FrameLike[] } } | null;

/**
 * Политика разрешений сессии: `media` решает окно доступа, всё остальное - отказ.
 * Вызывать приложению после `app.whenReady()` на сессии окна; без этого вызова микрофон вида не работает: `guardNavigation` отказывает во всех разрешениях.
 */
export function guardMicrophone(session: Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>, gate: MicrophoneGate, groups: ViewGroups): void {
  claimPermissions(session);
  // Звук получает только кадр, открытый под этим видом: по концу срока окно пересоздаёт <iframe> по его `src`, и чужой кадр пережил бы это.
  const posed = (contents: Contents, url: string | undefined): boolean => url !== undefined && claimsOtherView(contents?.mainFrame?.framesInSubtree ?? [], url);
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(permission === 'media' && !posed(contents, details.requestingUrl) && microphoneAllowed(gate, groups, details, true));
  });
  session.setPermissionCheckHandler((contents, permission, _origin, details) => permission === 'media' && !posed(contents, details.requestingUrl) && microphoneAllowed(gate, groups, details));
}
