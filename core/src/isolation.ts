// TR-21, TR-24 (ADR-CH-0019): уровни изоляции процесса хоста и проверка, что запреты действуют. Запуск хоста (адаптер) заявляет уровень и причину словами,
// хост при старте доказывает заявленное (canary), ядро не активирует плагин, если запрет не действует.

/**
 * Лестница изоляции процесса плагина (исследование доверия, 5.3).
 * 0 - хост без явного окружения и без запретов (окружение ядра унаследовано); 1 - хост с явным окружением и минимумом данных, но без запретов ОС (`utilityProcess`);
 * 2 - процесс Node под `--permission`: файлы, процессы, потоки и аддоны закрыты запретами Node, сеть открыта; 3 - то же плюс ограничитель ОС (Seatbelt, Landlock и seccomp): сеть закрыта.
 */
import { msg, tr, type Message } from './messages.ts';

export type IsolationLevel = 0 | 1 | 2 | 3;

/** Записи журнала об изоляции процесса плагина; входят в `JournalEntry`. */
export type IsolationJournalEntry =
  /** Уровень изоляции процесса плагина 0-3 и причина словами (TR-24, ADR-CH-0019): пишется, когда хост прошёл проверку запретов (или не обязан); запуск без заявления записи не оставляет. `open` - сеть мимо `ctx.os.net` не закрыта (FR-CH-3021). */
  | { readonly pluginId: string; readonly kind: 'isolation'; readonly hostId: string; readonly level: IsolationLevel; readonly reason: string; readonly reasonMessage?: Message; readonly network: 'open' | 'closed' }
  /** Хост не доказал заявленные запреты (TR-21, canary): `--permission` не действует или сокет открылся при ограничителе ОС. Плагин не активирован, хост остановлен; `level` заявленный, `reasons` - что не подтвердилось. */
  | { readonly pluginId: string; readonly kind: 'sandbox-ineffective'; readonly hostId: string; readonly level: IsolationLevel; readonly reasons: readonly string[]; readonly reasonMessages?: readonly (Message | string)[] }

export const ISOLATION_LEVELS: readonly IsolationLevel[] = [0, 1, 2, 3];

/** Заявление запуска хоста об изоляции: адаптер знает, как он хост запустил. */
export interface HostIsolation {
  readonly level: IsolationLevel;
  /** Почему уровень именно такой, словами для человека; при сети без ограничителя называет её открытой (FR-CH-3021). */
  readonly reason: string;
  /** Код и параметры той же причины, если запуск берёт текст из каталога. */
  readonly reasonMessage?: Message;
  /** Закрыта ли сеть ограничителем ОС. Для уровня 3 - `closed`, для остальных - `open`. */
  readonly network: 'open' | 'closed';
  /** Что хост обязан доказать при старте. Без поля проверять нечего (`utilityProcess`: запретов Node там нет). */
  readonly canary?: CanaryExpectation;
}

export interface CanaryExpectation {
  /** Запреты Node действуют: `process.permission` определён, чтение вне разрешённых каталогов, процесс, поток и аддон отказаны. */
  readonly nodePermission: true;
  /** Ограничитель ОС заявлен: сокет открыть нельзя. */
  readonly networkClosed: boolean;
}

/** Что хост увидел сам, пробуя запрещённое. `denied` - действие отказано, `allowed` - выполнилось, прочее - код другой ошибки. */
export interface CanaryReport {
  readonly permission: boolean;
  readonly fsRead: string;
  readonly process: string;
  readonly worker: string;
  readonly addon: string;
  /** TCP и UDP: `closed` - оба отказаны; `open` - хотя бы один открылся. */
  readonly network: 'closed' | 'open';
  readonly detail?: string;
}

/** Код отказа Node под `--permission`. */
export const PERMISSION_DENIED = 'ERR_ACCESS_DENIED';
/** Загрузка аддона при выключенных аддонах (`process.dlopen` без `--allow-addons`) отказывает этим кодом, а не `ERR_ACCESS_DENIED`. */
export const ADDON_DISABLED = 'ERR_DLOPEN_DISABLED';

/** Чего не хватает до заявленного: пустой список - заявление подтверждено. */
export function canaryProblems(expect: CanaryExpectation, report: CanaryReport): Message[] {
  const problems: Message[] = [];
  if (!report.permission) problems.push(msg('isolation.noPermissionApi'));
  for (const [what, result, codes] of [
    [msg('isolation.readOutside'), report.fsRead, [PERMISSION_DENIED]],
    [msg('isolation.spawnProcess'), report.process, [PERMISSION_DENIED]],
    [msg('isolation.createWorker'), report.worker, [PERMISSION_DENIED]],
    [msg('isolation.loadAddon'), report.addon, [PERMISSION_DENIED, ADDON_DISABLED]],
  ] as const) {
    if (!(codes as readonly string[]).includes(result)) problems.push(msg('isolation.expectedDenial', { what, codes: codes.join(tr('isolation.or')), result }));
  }
  if (expect.networkClosed && report.network !== 'closed') problems.push(msg('isolation.socketOpened'));
  return problems;
}

/** Слова для окна по уровню, если запуск не дал своих. */
export const LEVEL_TITLES: Readonly<Record<IsolationLevel, string>> = {
  get 0() {
    return tr('isolation.levelNone');
  },
  get 1() {
    return tr('isolation.levelEnv');
  },
  get 2() {
    return tr('isolation.levelNode');
  },
  get 3() {
    return tr('isolation.levelOs');
  },
};
