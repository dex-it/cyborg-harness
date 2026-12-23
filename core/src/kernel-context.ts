import type { LogLevel, NotifyClick } from '@cyborg-harness/contracts';
import type { SectionResult } from './config.ts';
import type { DocumentTable } from './documents.ts';
import type { CoreError } from './errors.ts';
import type { ContractGraph } from './graph.ts';
import type { SectionInput, SystemEvent } from './host-runtime.ts';
import type { DisableOptions, DisablePreview, EnabledChange, JournalEntry, Keybinding, KeyPress, LoadOptions, UninstallReport } from './kernel-types.ts';
import type { ResourceLimits } from './limits.ts';
import type { MenuEntry } from './menu-entry.ts';
import type { PluginManifest } from './manifest.ts';
import type { Notices } from './notices.ts';
import type { OsEnvironment, OsGateway } from './os-gateway.ts';
import type { ContractRegistry } from './registry.ts';
import type { Endpoint } from './rpc.ts';
import type { OpHandle, Trace } from './trace.ts';
import type { HostHandle } from './transports.ts';
import type { Parsed, WireSpec } from './wire.ts';
import type { WindowLayer } from './window-layer.ts';
import type { LanguageSetup, Message } from './messages.ts';

/*
 * Общее состояние ядра и узкие интерфейсы его частей.
 *
 * `load()` собирает `KernelContext` один раз; каждая часть (`host-pool`, `lifecycle`, `activation`, ...) получает его целиком,
 * держит своё изменяемое состояние у себя и открывает остальным только то, что названо в `Parts`.
 * Части зовут друг друга через `ctx.parts` в момент вызова, а не при создании: так нет ни круговых импортов, ни порядка создания.
 * Модули частей импортируют отсюда только типы.
 */

/** Как плагин отпускают: `detach` - хост упал и плагин вернётся, `park` - pty оставлены человеком, `release` - завершить. */
export type PtyDrop = 'release' | 'detach' | 'park';

/** Счётчик подряд идущих сбоев: сбой позже окна после прошлого начинает счёт заново. */
export interface Counter {
  n: number;
  at: number;
}

export interface Host {
  readonly id: string;
  readonly handle: HostHandle;
  readonly endpoint: Endpoint;
  readonly inflight: Map<number, string>;
  seq: number;
  /** Номер последнего вызова до пинга, на который хост ответил: эти вызовы хост уже принял, они его не держат. */
  answered: number;
  /** Плагин, чей код хост назвал после последнего отвеченного пинга: он и выполняется, если хост встал. */
  running?: string | undefined;
  /** Сколько уведомлений `running` пришло от хоста: ответ на пинг называет, сколько хост послал до ответа. */
  notes: number;
  /** Плагин, чей код завершил процесс хоста: хост называет его из обработчика exit. */
  exiting?: string | undefined;
  down: boolean;
  /** Итог проверки запретов хоста (TR-21): пусто - заявленное подтверждено, иначе что не подтвердилось. Проверка идёт один раз за жизнь процесса. */
  sandbox?: Promise<readonly (Message | string)[]> | undefined;
  pingAt?: number | undefined;
  timer?: ReturnType<typeof setInterval>;
}

/** Подписка через границу: колбэки живут в хосте потребителя, снятие - у поставщика. */
export interface Subscription {
  readonly consumer: string;
  readonly consumerHost: Host;
  readonly provider: string;
  readonly providerHost: Host;
  /** Номер аргумента -> номер колбэка в хосте потребителя. */
  readonly callbacks: readonly (string | undefined)[];
  /** Вызов, который открыл подписку, в записи трассы: `<контракт>@<версия>#<член>` (события подписки пишутся от него). */
  readonly of: string;
}

/** Что часть получает при подключении к хосту: проверка, что плагин из этого хоста, и регистрация обработчиков его сообщений. */
export interface BridgeEnd {
  readonly host: Host;
  readonly mine: (pluginId: string) => PluginManifest;
  /** `mine` плюс плагин active или активируется: снятый плагин общего хоста (хост жив ради соседей) ничего не пишет в ядро. */
  readonly live: (pluginId: string) => PluginManifest;
  /** Запрос с ответом: недоверенный вход сверяется со схемой до обработчика. Запрос - операция трассы (Г1): обработчик дописывает в `op` границы, адресата и право. */
  readonly onRequest: <const S extends WireSpec>(method: string, spec: S, handler: (p: Parsed<S>, signal: AbortSignal, op: OpHandle) => unknown) => void;
  /** Уведомление: отказ идёт в лог, потому что вернуть его отправителю некому, и в трассу записью об отказе. */
  readonly onNote: <const S extends WireSpec>(method: string, spec: S, handler: (p: Parsed<S>) => void) => void;
}

/** Хосты: запуск, остановка, вызовы в них, сторож. */
export interface HostPool {
  readonly hosts: Map<string, Host>;
  start(hostId: string): Host;
  stop(host: Host, error: CoreError): void;
  /**
   * Проверка запретов хоста до активации плагина (TR-21, canary): хост пробует запрещённое, ядро сверяет с заявленным запуском. `undefined` - запуск ничего не заявил, проверять нечего.
   * Пустой список - заявленное подтверждено. Результат на хост запоминается.
   */
  verifySandbox(host: Host): Promise<readonly (Message | string)[]> | undefined;
  /** `signal` отменяет вызов и у вызывающего, и у хоста поставщика; `timeout` - то же самое с причиной `Timeout`. */
  call<T>(host: Host, pluginId: string, method: string, params: unknown, timeout?: number, signal?: AbortSignal, discard?: (value: unknown) => void): Promise<T>;
  /** Хост активного плагина; плагин не активен - `Unavailable`. */
  live(pluginId: string): Host;
  /** Сброс счёта сбоев хоста без виновника: «Включить снова». */
  forgetFailures(hostId: string): void;
  emit(event: SystemEvent): void;
  /** Окно в фокусе: последнее событие `focus`, до него - `LoadOptions.windowFocused`, без источника - `true`. */
  focused(): boolean;
  beforeQuit(budget: number): Promise<void>;
  stopAll(): void;
}

/** Очередь операций, выключение и сбои плагинов, снятие и выгрузка. */
export interface Lifecycle {
  /** Выключены сторожем после череды сбоев. */
  readonly switchedOff: Set<string>;
  /** Выключены пользователем: сторож их не перезапускает, enable соседа не поднимает. */
  readonly userOff: Set<string>;
  enqueue(step: () => Promise<void>): Promise<void>;
  idle(): Promise<void>;
  /** Сбой плагина; череда подряд выключает его, а снять выключенного с хоста - дело вызывающего. */
  strike(id: string): boolean;
  /** Выключает плагин, чей поток строк не стихает (FR-CH-4018): запись `switched-off` с `reason: 'log-flood'`, снятие с живого хоста. */
  switchOffFlood(id: string): void;
  /** Выключенного сторожем плагина снимает с живого хоста в очереди операций; соседи по хосту не перезапускаются. */
  unloadSwitchedOff(id: string): void;
  affected(gone: readonly string[]): string[];
  dropPlugin(pluginId: string, pty?: PtyDrop): number;
  forgetOs(pluginId: string, pty?: PtyDrop): number;
  unloadPlugin(pluginId: string, keepPty?: boolean): Promise<{ error?: string; errorMessage?: Message; keptPty: number }>;
  enable(pluginId: string): Promise<void>;
  disable(pluginId: string, options?: DisableOptions): Promise<void>;
  setEnabled(next: readonly string[]): Promise<EnabledChange>;
  disablePreview(pluginId: string): DisablePreview;
  uninstall(pluginId: string): Promise<UninstallReport>;
  /** Плагины, которые могут работать здесь (`Kernel.working`). */
  working(): string[];
  shutdown(): Promise<void>;
}

/** Ленивые плагины, пробуждение и сама активация. */
export interface Activation {
  /** Ждущие первого обращения; править их может только activation: снять с ожидания - `forget`. */
  readonly waiting: ReadonlySet<string>;
  readonly waking: ReadonlyMap<string, Promise<void>>;
  readonly activating: ReadonlyMap<string, Promise<void>>;
  /** Плагин больше не ждёт: его включили или выключили сами, будить его уже не нужно. */
  forget(pluginId: string): void;
  /** Плагин снят: итог проверки происхождения больше не действует. */
  revoke(pluginId: string): void;
  viewAllowed(pluginId: string): boolean;
  admitView(pluginId: string): Promise<boolean>;
  viewFiles(pluginId: string): ReadonlyMap<string, Uint8Array> | undefined;
  activate(pluginId: string): Promise<void>;
  wake(pluginId: string): Promise<void>;
  /** Замок окна, затем активация в порядке графа. */
  start(): Promise<void>;
}

/** Контракты между хостами: описатели поставщиков, подписки, вызов члена. */
export interface ContractCalls {
  attach(end: BridgeEnd): void;
  /** Новому хосту - всё, что уже предоставлено. */
  announce(host: Host): void;
  dropFor(pluginId: string): void;
  /** `op` - операция трассы, если вызов её начал (мост вида); меню и прочие чтения ядра идут без записи. */
  callAs(caller: string, contract: string, major: number, member: string, args: readonly unknown[], op?: OpHandle): Promise<unknown>;
}

/** Реестр команд и их запуск. */
export interface Commands {
  readonly owners: Map<string, string>;
  attach(end: BridgeEnd): void;
  dropFor(pluginId: string): void;
  run(command: string, ...args: unknown[]): Promise<unknown>;
  /** `from` - кто просит: вид плагина (мост, по умолчанию) либо человек (клик по уведомлению) - от этого зависят caller и граница записи в трассе. */
  runOwn(pluginId: string, command: string, args: unknown[], from?: 'view' | 'user'): Promise<unknown>;
}

/** Динамические сочетания рядом со статической таблицей `ctx.keys`; нажатие и список читают обе через эту часть. */
export interface KeyRegistry {
  attach(end: BridgeEnd): void;
  dropFor(pluginId: string): void;
  /** Владелец не работает или условия не прошли - undefined; без `press` условия не проверяются. */
  lookup(key: string, press?: KeyPress): Keybinding | undefined;
  rows(): Keybinding[];
  /** Видимость вида; без `view` - признак на весь плагин (`false` скрывает все его виды). Нет плагина или вида - `Unavailable`. */
  setVisible(pluginId: string, visible: boolean, view?: string): void;
}

/** Меню окна по вкладам плагинов: снимок, перечитывание источников состояния и нажатие пункта. */
export interface Menus {
  snapshot(): MenuEntry[];
  /** Запуск ядра окончен: первое чтение источников; дальше перемены снимка идут в `onMenus`. */
  start(): Promise<void>;
  /** Источники читаются разом; вызовы, пришедшие во время чтения, склеиваются в один повтор. Ответ - когда снимок свежий. */
  refresh(): Promise<void>;
  /** Плагин выполнил команду или принял вызов контракта: его состояние могло измениться, а пункт его читает. */
  touch(pluginId: string): void;
  /** Запись журнала: после смены состояния плагинов источники читаются заново. */
  onJournal(kind: string): void;
  run(pluginId: string, id: string): Promise<unknown>;
}

/** Слушатели простоя пользователя. */
export interface IdleWatch {
  attach(end: BridgeEnd): void;
  drop(pluginId: string): void;
  /** Опрос ОС идёт, только пока кто-то ждёт простоя. */
  sync(): void;
}

/** Разделы `config` и `state` плагинов. */
export interface Sections {
  attach(end: BridgeEnd): void;
  input(kind: 'config' | 'state', m: PluginManifest): SectionInput | SectionResult | undefined;
  reload(kind: 'config' | 'state', ids: readonly string[]): Promise<void>;
}

/** Запросы плагина к ядру: документы, `ctx.os`, уведомления, замок. */
export interface OsRequests {
  attach(end: BridgeEnd): void;
  clickNotice(pluginId: string, click: NotifyClick): void;
}

/** Память видов в state воркспейса. */
export interface ViewsState {
  viewKey(pluginId: string, view: string): string;
  viewState(pluginId: string, view: string): unknown;
  setViewState(pluginId: string, view: string, value: unknown): Promise<void>;
  /** Плагин удалён: стирает все ключи `<плагин>/*`, манифест не нужен; число стёртых. */
  forget(pluginId: string): Promise<number>;
}

/** Главная часть и вид: канал сообщений (в `LoadOptions.onViewMessage` и слушателям в хосте), модальные окна и диалоги главной части. */
export interface ViewChannels {
  attach(end: BridgeEnd): void;
  /** Сообщение вида; плагин назвало приложение по origin фрейма. */
  fromView(pluginId: string, view: string, message: unknown): Promise<void>;
  /** Вид закрывает своё модальное окно с результатом. */
  closeModal(pluginId: string, view: string, result: unknown): void;
  /** Вид просит высоту области своего окна (`{ height }`, недоверенные данные). */
  resizeModal(pluginId: string, view: string, size: unknown): void;
}

/** Строки плагинов и вывод хостов: уровень, предел длины и частоты, вычёркивание секретов, дальше - `LoadOptions.onLog`. */
export interface PluginLog {
  attach(end: BridgeEnd): void;
  /** Строка самого ядра о хосте (отказ по заметке, сбой перезапуска): с меткой `хост <id>` и под теми же пределами, что вывод хоста, - в ней может быть текст с провода. */
  hostLine(hostId: string, text: string, level: LogLevel): void;
  /** Строка самого ядра о плагине (снятие после выключения не удалось, сбой команды по клику на уведомление): под теми же пределами, что `ctx.log`, но и от выключенного сторожем плагина не отбрасывается. */
  pluginLine(pluginId: string, text: string, level: LogLevel): void;
  /** Плагин снят: начатый интервал дописывается сводной записью, счёт строк начинается заново. */
  drop(pluginId: string): void;
  /** Выгрузка ядра: то же для всех источников. */
  flush(): void;
}

/** Обработчики сообщений хоста. */
export interface Bridge {
  attach(host: Host): void;
}

export interface Parts {
  readonly pool: HostPool;
  readonly lifecycle: Lifecycle;
  readonly activation: Activation;
  readonly contracts: ContractCalls;
  readonly commands: Commands;
  readonly keyRegistry: KeyRegistry;
  readonly menus: Menus;
  readonly idleWatch: IdleWatch;
  readonly sections: Sections;
  readonly osRequests: OsRequests;
  readonly views: ViewsState;
  readonly viewChannels: ViewChannels;
  readonly logs: PluginLog;
  readonly bridge: Bridge;
}

/** `init` хосту: манифесты и привязки графа `[потребитель, [[контракт, поставщик]]]`. */
export interface HostWire {
  readonly manifests: readonly PluginManifest[];
  readonly bindings: readonly (readonly [string, readonly (readonly [string, string])[]])[];
  /** Плагины хоста не из поставки: им хост не отдаёт члены `bundledOnly`. */
  readonly external: readonly string[];
  /** Язык текстов, которые хост составляет сам, и шаблоны приложения для него. */
  readonly language: LanguageSetup;
}

export interface KernelContext {
  readonly options: LoadOptions;
  readonly journal: JournalEntry[];
  readonly record: (entry: JournalEntry) => void;
  /** Трасса операций на границах (K-28); без `LoadOptions.onTrace` выключена. */
  readonly trace: Trace;
  /** Закрывает окна склейки повторов (`denied`, `deprecated-call`): счёт не теряется при выгрузке. */
  readonly flushRepeats: () => void;
  /** Включённые в `plugins.enabled` при запуске. */
  readonly enabled: ReadonlySet<string>;
  readonly watchdog: { readonly interval: number; readonly timeout: number; readonly strikes: number; readonly window: number };
  readonly activationTimeout: number;
  readonly callTimeout: number;
  readonly limits: ResourceLimits;
  readonly osEnv: OsEnvironment;
  readonly layer: WindowLayer;
  readonly notices: Notices;
  readonly gateway: OsGateway;
  readonly documents: DocumentTable;
  /** Принятые к загрузке. */
  readonly manifests: PluginManifest[];
  /** Все разобранные, включённые и нет. */
  readonly known: PluginManifest[];
  readonly byId: ReadonlyMap<string, PluginManifest>;
  readonly graph: ContractGraph;
  readonly registry: ContractRegistry;
  /** Что хост `hostId` получает в `init` (TR-03): манифесты плагинов этого хоста и тех, с кем у них есть привязки графа, и привязки его плагинов; снимок на момент запуска ядра. */
  readonly wireOf: (hostId: string) => HostWire;
  readonly manifestOf: (pluginId: string) => PluginManifest;
  readonly hostOf: (pluginId: string) => string | undefined;
  readonly groupOf: (pluginId: string) => string | undefined;
  readonly keys: ReadonlyMap<string, Keybinding>;
  /** Активные сейчас, в порядке активации. */
  readonly active: string[];
  /** Ядро выгружается: новые активации, перезапуски и страйки не начинаются. */
  unloading: boolean;
  readonly parts: Parts;
}
