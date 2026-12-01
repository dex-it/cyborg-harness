import type { LogLevel, PtyInfo } from '@cyborg-harness/contracts';
import type { SectionResult, SectionStore } from './config.ts';
import type { DocumentRow } from './documents.ts';
import type { ContractGraph, Rejection } from './graph.ts';
import type { SystemEvent } from './host-runtime.ts';
import type { IntegrityCode } from './integrity.ts';
import type { IsolationLevel } from './isolation.ts';
import type { LayoutEntry } from './layout.ts';
import type { MenuEntry } from './menu-entry.ts';
import type { ResourceLimits } from './limits.ts';
import type { PluginManifest } from './manifest.ts';
import type { Provenance } from './provenance.ts';
import type { OsEnvironment } from './os-gateway.ts';
import type { KeptPty, TerminalChannel, TerminalView } from './pty.ts';
import type { ContractRegistry } from './registry.ts';
import type { TraceRecord } from './trace-record.ts';
import type { SpawnHost } from './transports.ts';
import type { UnsavedEdits, WindowSnapshot, WindowTitle } from './window-layer.ts';


export type JournalEntry =
  | { readonly pluginId: string; readonly kind: 'invalid'; readonly errors: readonly string[] }
  | { readonly pluginId: string; readonly kind: 'disabled' }
  | { readonly pluginId: string; readonly kind: 'not-found' }
  | { readonly pluginId: string; readonly kind: 'rejected'; readonly reasons: readonly Rejection[] }
  | { readonly pluginId: string; readonly kind: 'safe-mode' }
  | { readonly pluginId: string; readonly kind: 'skipped'; readonly reason: string }
  | { readonly pluginId: string; readonly kind: 'config' | 'state'; readonly result: SectionResult }
  | { readonly pluginId: string; readonly kind: 'failed'; readonly hostId: string; readonly error: string }
  | { readonly pluginId: string; readonly kind: 'activated'; readonly hostId: string; readonly ms: number }
  | { readonly pluginId: string; readonly kind: 'deactivated'; readonly error?: string }
  | { readonly pluginId: string; readonly kind: 'revived' }
  /** `activation: "lazy"`: ждёт первой команды, сочетания, показа вида или потребителя своего контракта. */
  | { readonly pluginId: string; readonly kind: 'waiting' }
  /** Шлюз `ctx.os` отказал: вызов вне прав манифеста; `reason: 'window'` - окно не пустило вид на чужой адрес; `reason: 'command-callers'` - команда не открыта главным частям других плагинов; `reason: 'csp'` - CSP не пустила на странице вида запрос или стиль. */
  | {
      readonly pluginId: string;
      readonly kind: 'denied';
      readonly method: string;
      readonly detail: string;
      readonly reason?: 'via-contract' | 'window' | 'command-callers' | 'csp';
      /** Столько таких же отказов склеено за окно после первого. */
      readonly repeats?: number;
    }
  /**
   * Плагин `pluginId` вызвал член контракта `contract` поставщика `provider`, помеченный `@deprecated` в его манифесте (`provides.<контракт>.deprecated`).
   * Пишется после проверок вызова; повторы склеиваются за окно, `repeats` - сколько их было после первой записи.
   */
  | {
      readonly pluginId: string;
      readonly kind: 'deprecated-call';
      readonly provider: string;
      readonly contract: string;
      readonly member: string;
      readonly repeats?: number;
    }
  /** Снят по disable: сам (`by` - он же) или вместе с поставщиком, которого требовал. */
  | { readonly pluginId: string; readonly kind: 'unloaded'; readonly by: string; readonly error?: string; readonly keptPty?: number }
  /** `Kernel.uninstall`: что стёрто и что ядро оставило, словами; `error` - шаги, которые не удались (повтор доделает). */
  | { readonly pluginId: string; readonly kind: 'uninstalled'; readonly erased: readonly string[]; readonly left: readonly string[]; readonly error?: string }
  /** pty без владельца не взят через `attach` за льготное время после падения хоста или активации плагина и завершён. */
  | { readonly pluginId: string; readonly kind: 'pty-expired'; readonly id: string; readonly program: string; readonly graceMs: number }
  /** Источник `enabled` или `checked` пункта меню не отдал boolean: пункт недоступен, пока чтение не удастся. Та же ошибка подряд пишется один раз; выгруженный владелец состояния ошибкой не считается. */
  | { readonly pluginId: string; readonly kind: 'menu-source'; readonly item: string; readonly field: 'enabled' | 'checked'; readonly error: string }
  /** Сочетание объявлено и другим плагином; нажатие получает `winner`. */
  | { readonly pluginId: string; readonly kind: 'key-conflict'; readonly key: string; readonly command: string; readonly winner: string }
  /** Привязка `plugins.keybindings` не применена: сочетание не разобралось или команды нет ни у одного плагина. */
  | { readonly pluginId?: undefined; readonly kind: 'key-ignored'; readonly key: string; readonly command: string | null; readonly reason: string }
  /** Ядро запущено с `LoadOptions.traceArgs` (`--trace-args`) и приёмником трассы: записи трассы несут аргументы операций, не длиннее `limit` байт (K-33). Пишется один раз при запуске. */
  | { readonly pluginId?: undefined; readonly kind: 'trace-args'; readonly limit: number }
  /** Сторонний плагин назван в группе plugins.hosts с другими - ядро всё равно дало ему свой хост. */
  | { readonly pluginId: string; readonly kind: 'host-isolated'; readonly group: string; readonly hostId: string }
  /** Сторонний плагин назван в группе рендера с другими (`plugins.uiGroups`, `ui.group`) - ядро всё равно дало ему свою `renderGroup` (id плагина; origin его видов - `Kernel.groupOf`). */
  | { readonly pluginId: string; readonly kind: 'group-isolated'; readonly group: string; readonly renderGroup: string; readonly reason: 'third-party' }
  /** Загружен плагин не из поставки (по `bundled`): его код не проверен, а на этапе 1 хост - обычный процесс Node. Состояния плагину запись не меняет. */
  | { readonly pluginId: string; readonly kind: 'third-party' }
  /** Происхождение пакета не подтверждено (TR-11, ADR-CH-0017): подпись, хеши, версия, отзыв. `enforce` - плагин не запущен, `warn` - запущен; `reason` - слова для окна «Плагины Cyborg», `keyId` - ключ подписи. */
  | { readonly pluginId: string; readonly kind: 'integrity-failed'; readonly code: IntegrityCode; readonly reason: string; readonly mode: 'warn' | 'enforce'; readonly keyId?: string }
  /** Уровень изоляции процесса плагина 0-3 и причина словами (TR-24, ADR-CH-0019): пишется, когда хост прошёл проверку запретов (или не обязан); запуск без заявления записи не оставляет. `open` - сеть мимо `ctx.os.net` не закрыта (FR-CH-3021). */
  | { readonly pluginId: string; readonly kind: 'isolation'; readonly hostId: string; readonly level: IsolationLevel; readonly reason: string; readonly network: 'open' | 'closed' }
  /** Хост не доказал заявленные запреты (TR-21, canary): `--permission` не действует или сокет открылся при ограничителе ОС. Плагин не активирован, хост остановлен; `level` заявленный, `reasons` - что не подтвердилось. */
  | { readonly pluginId: string; readonly kind: 'sandbox-ineffective'; readonly hostId: string; readonly level: IsolationLevel; readonly reasons: readonly string[] }
  /** Поставка не прошла сверку при старте (TR-12): `delivery.json` без подписи ключа выпуска или файл не сошёлся. Запись пишет приложение до загрузки ядра; запуск плагинов решает `mode` через `integrity-failed`. */
  | { readonly pluginId?: undefined; readonly kind: 'delivery-failed'; readonly reasons: readonly string[]; readonly mode: 'warn' | 'enforce' }
  /** Промис плагина отклонён без обработчика; хост держится, плагину страйк. */
  | { readonly pluginId: string; readonly kind: 'unhandled-rejection'; readonly error: string }
  /** Плагин поставки просит свой хост (`"host": "own"`), а группа plugins.hosts сажает его к соседям: действует группа. */
  | { readonly pluginId: string; readonly kind: 'host-own-grouped'; readonly group: string; readonly neighbours: readonly string[] }
  | {
      readonly pluginId: string;
      readonly kind: 'switched-off';
      /** Сбоев подряд; при `reason: 'log-flood'` сбоев не было - 0. */
      readonly strikes: number;
      /** Активные плагины, которые брали его контракты. */
      readonly affects: readonly string[];
      /** `log-flood` - поток строк `ctx.log` и вывода хоста дольше `LIMITS.logFloodMs` выше `LIMITS.logRate`; без поля - сбои сторожа. */
      readonly reason?: 'log-flood';
    }
  /**
   * Строки плагина сверх предела частоты за интервал (`LIMITS.logRate` за `LIMITS.logWindowMs`): по одной они в журнал не идут, в конце интервала пишется эта запись.
   * Состояния плагина она не меняет. `lastError` - последняя пропущенная строка уровня `error`, обрезанная до предела длины.
   */
  | { readonly pluginId: string; readonly kind: 'log-summary'; readonly skipped: number; readonly errors: number; readonly lastError?: string }
  | {
      readonly pluginId?: undefined;
      readonly kind: 'host-down';
      readonly hostId: string;
      readonly reason: 'hang' | 'crash';
      readonly culprits: readonly string[];
      readonly plugins: readonly string[];
      /** Активные плагины других хостов, которые брали контракты снятых. */
      readonly affects: readonly string[];
      /** Только у pty-хоста (`hostId: 'pty-host'`): плагины, чьи живые pty пропали вместе с ним; они получили `onExit`. */
      readonly lostPtys?: readonly string[];
    }
  | { readonly pluginId?: undefined; readonly kind: 'host-restart'; readonly hostId: string; readonly plugins: readonly string[] }
  | {
      readonly pluginId?: undefined;
      readonly kind: 'host-abandoned';
      readonly hostId: string;
      readonly failures: number;
      /** Остались выключенными до «Включить снова». */
      readonly plugins: readonly string[];
    };

export interface WatchdogOptions {
  /** Как часто пинговать хост, мс. */
  readonly interval?: number;
  /** Сколько ждать ответа на пинг, мс; дольше - хост завис. */
  readonly timeout?: number;
  /** Сколько сбоев подряд, после которых плагин выключается. */
  readonly strikes?: number;
  /** Сбой позже стольких мс после прошлого - уже не «подряд»: счёт начинается заново. */
  readonly window?: number;
}

export interface EnabledChange {
  /** Не было в графе при запуске: граф без перезапуска не перестраивается. */
  readonly restart: readonly string[];
  /** Не выключились: например, под замком окна. */
  readonly failed: readonly string[];
}

export interface LoadOptions {
  readonly apiVersion: string;
  /** `plugins.enabled`: порядок не важен, порядок даёт граф. */
  readonly enabled: readonly string[];
  readonly manifests: readonly unknown[];
  readonly spawnHost: SpawnHost;
  /** Что хост передаст импортёру; по умолчанию id плагина. */
  readonly entry?: ((manifest: PluginManifest) => string) | undefined;
  /** Проверка происхождения пакета перед каждой активацией (TR-11, `createProvenance`): ядро проверяет прочитанные байты и отдаёт хосту их же. Без неё пакеты не проверяются. */
  readonly provenance?: Provenance | undefined;
  /** `plugins.hosts`: группа -> плагины; не названный идёт в `builtin` или в свой хост по `host: "own"`. */
  readonly hosts?: Readonly<Record<string, readonly string[]>> | undefined;
  /** `plugins.uiGroups`: группа рендера -> плагины с видами; перекрывает `ui.group` манифеста. Не названный идёт в группу по `ui.group`, без неё - в группу со своим id; сторонний всегда один (`Kernel.groupOf` даёт ему `solo_<id>`). */
  readonly uiGroups?: Readonly<Record<string, readonly string[]>> | undefined;
  /** Акселераторы меню приложения: id пункта -> сочетание. Заняты наравне с командами окна: манифест проигрывает с `key-conflict`, динамически занять нельзя. */
  readonly menuKeys?: Readonly<Record<string, string>> | undefined;
  /** `plugins.keybindings` пользователя: перекрывают манифесты; `command: null` освобождает сочетание для окна. */
  readonly keybindings?: readonly UserKeybinding[] | undefined;
  /** Плагины из поставки Cyborg; только они делят хост. Не названный здесь - сторонний и всегда один в своём хосте. */
  readonly bundled?: readonly string[] | undefined;
  /** Префиксы пространств поставки (`app.`): сторонний плагин с таким `id` или `provides` отвергается до графа. Без `bundled` проверка выключена - поставку не от чего отличить. */
  readonly reservedPrefixes?: readonly string[] | undefined;
  readonly config?: SectionStore | undefined;
  readonly state?: SectionStore | undefined;
  /** Разобранный JSON файла схемы раздела (`config.schema`, `state.schema`) из каталога плагина; бросок - отказ разделу. */
  readonly schema?: ((manifest: PluginManifest, file: string) => unknown) | undefined;
  /** Окно без плагинов: манифесты разобраны, хосты не запускаются. */
  readonly safeMode?: boolean | undefined;
  readonly watchdog?: WatchdogOptions | undefined;
  readonly activationTimeout?: number | undefined;
  /** Сколько ждать ответа поставщика на метод контракта, мс; по умолчанию 10 минут, дольше - `Timeout` вызывающему. */
  readonly callTimeout?: number | undefined;
  /** Среда шлюза `ctx.os`; по умолчанию каталоги плагинов во временном каталоге ОС, без секретов, уведомлений и буфера обмена. */
  readonly os?: OsEnvironment | undefined;
  /** Пределы ресурсов плагина поверх `LIMITS` и `os.limits`. */
  readonly limits?: Partial<ResourceLimits> | undefined;
  /** Под какую ОС раскрыть `CmdOrCtrl`; по умолчанию текущая. */
  readonly platform?: string | undefined;
  /** Секунды простоя пользователя по ОС; без него `onIdle` не срабатывает. */
  readonly idleSeconds?: (() => number) | undefined;
  /** Как часто спрашивать `idleSeconds`, пока есть подписчики, мс. */
  readonly idlePoll?: number | undefined;
  /** Граф решён, код плагинов ещё не запускался. */
  readonly onGraph?: ((graph: ContractGraph) => Promise<void> | undefined) | undefined;
  readonly onJournal?: ((entry: JournalEntry) => void) | undefined;
  /** Строка плагина (`ctx.log`) или хоста, с уровнем; `pluginId` у строки хоста, чей плагин определить нельзя, - `хост <id>`. */
  readonly onLog?: ((pluginId: string, message: string, level: LogLevel) => void) | undefined;
  /**
   * Запись трассы операций на границах Г1 - Г5 (FR-CH-4001…4008): операция, счётчик частого потока или выход запущенной программы. Содержимого результатов в записях нет, содержимого аргументов - без `traceArgs` тоже.
   * Без обработчика трасса выключена и ничего не стоит. Записи читает окно ядра; плагину они не отдаются ни через `ctx`, ни через контракт. Хранит их приложение или K-30.
   */
  readonly onTrace?: ((record: TraceRecord) => void) | undefined;
  /**
   * Записывать аргументы операций в записи трассы (K-33, флаг запуска `--trace-args`): текст не длиннее `ResourceLimits.traceArgsBytes`, значения секретов, прошедшие через шлюз, вычеркнуты.
   * Включает человек за машиной командной строкой приложения: из файлов настроек и воркспейса это поле не берётся. Без `onTrace` ничего не делает.
   */
  readonly traceArgs?: boolean | undefined;
  /** Из чего ядро собирает заголовок окна вокруг фрагментов плагинов. */
  readonly windowTitle?: WindowTitle | undefined;
  /**
   * Окно в фокусе сейчас: ядро спрашивает, пока приложение не прислало первое событие `focus` (окно могло потерять фокус, пока ядро запускалось),
   * и отдаёт ответ плагину в `ctx.window.focused()`. Без источника окно считается активным.
   */
  readonly windowFocused?: (() => boolean) | undefined;
  /** Диалог на экране, очередь и замки поменялись: приложение перерисовывает слой окна. */
  readonly onWindow?: ((snapshot: WindowSnapshot) => void) | undefined;
  /** Главная часть плагина послала сообщение виду `view` (`ctx.views.channel(view).post`): приложение отдаёт его открытым видам этого плагина с этим именем и никому больше. */
  readonly onViewMessage?: ((pluginId: string, view: string, message: unknown) => void) | undefined;
  /** Плагин просит показать область своего вида (`ctx.views.reveal`): приложение выбирает её и показывает, если у него есть такое место. Каждая просьба доходит, повтор не схлопывается; плагин и вид проверены ядром, модальные виды и экран замка сюда не приходят. */
  readonly onViewReveal?: ((pluginId: string, view: string) => void) | undefined;
  /** Документ открыт, переименован или закрыт: приложение перерисовывает вкладки по `kernel.documents`. */
  readonly onDocuments?: (() => void) | undefined;
  /** Плагин просит активировать вкладку своего документа (`ctx.documents.reveal`): приложение выбирает её и показывает. Каждая просьба доходит, повтор не схлопывается; id проверен ядром. */
  readonly onDocumentReveal?: ((id: string) => void) | undefined;
  /** Снимок `Kernel.menus` поменялся после чтения источников состояния или смены состояния плагинов: приложение пересобирает меню ОС. */
  readonly onMenus?: (() => void) | undefined;
  /** Оставленные процессы выключенных плагинов поменялись: приложение перечитывает `kernel.keptPty()`. */
  readonly onKeptPty?: (() => void) | undefined;
  /**
   * Соседние окна того же `userData` (K-20): другие экземпляры приложения с другими воркспейсами и плагины, которые могут работать у них
   * (`neighborInstances`, #154). `Kernel.uninstall` отказывает, пока плагин может работать у соседа или сосед не ответил: `plugin-data`,
   * `plugin-temp` и секреты общие, и стирание из одного окна ушло бы из-под живого плагина другого. Без него ядро соседей не видит, и об этом
   * говорит `UninstallReport.left`. Бросок - отказ `uninstall` с `Unavailable`, ничего не стёрто.
   */
  readonly neighbors?: (() => Promise<readonly NeighborInstance[]>) | undefined;
}

/** Соседнее окно того же `userData`: его экземпляр держит адрес в каталоге адресов (`neighborInstances`, K-20, #154). */
export interface NeighborInstance {
  /** Ключ экземпляра (`workspaceKey` воркспейса). */
  readonly key: string;
  /** Плагины, которые могут работать в его окне; `null` - сосед жив, но не назвал их в срок или не умеет отвечать: решать нечем. */
  readonly plugins: readonly string[] | null;
}

export interface DisableOptions {
  readonly keepPty?: boolean;
}

export interface DisablePreview {
  /** Сам плагин и активные, кто требует его через requires. */
  readonly plugins: readonly string[];
  readonly ptys: readonly (PtyInfo & { readonly pluginId: string })[];
}

/** Итог `Kernel.uninstall`: те же строки идут в запись журнала `uninstalled`. */
export interface UninstallReport {
  readonly pluginId: string;
  /** Что стёрто, словами. */
  readonly erased: readonly string[];
  /** Что осталось и почему: человек читает это до того, как поставит плагин с тем же id. */
  readonly left: readonly string[];
}

export interface Kernel {
  readonly journal: readonly JournalEntry[];
  /** Активные сейчас, в порядке активации. */
  readonly active: readonly string[];
  /**
   * Плагины, которые могут работать в этом окне: активные, ждущие первого обращения и включённые, не выключенные ни человеком, ни сторожем; в безопасном режиме
   * никакие. Тот же перечень `uninstall` считает «работает». Приложение отдаёт его соседним окнам (`InstanceOptions.plugins`).
   */
  readonly working: readonly string[];
  /** Вид реестра из главного процесса: методы контрактов идут в хост поставщика. Звать метод от имени плагина - через `callAs`, иначе ядро не проверит права вызывающего. */
  readonly contracts: ContractRegistry;
  /** Метод контракта от имени плагина (его вида): те же проверки, что у вызова из главной части, включая `via-contract`. */
  callAs(caller: string, contract: string, major: number, member: string, args: readonly unknown[]): Promise<unknown>;
  /** Разобранные манифесты, включённые и нет. */
  readonly manifests: readonly PluginManifest[];
  /** Раскладка по манифестам: виды и типы документов по `order`, при равенстве по id плагина; не включённые, выключенные и вне графа помечены по-разному (`mark`: `not-enabled`, `disabled`, `out-of-graph`). Каждое чтение собирает снимок заново. */
  readonly layout: readonly LayoutEntry[];
  /**
   * Меню окна по вкладам плагинов (`contributes.menus`): пункты по меню из `MENU_NAMES`, `order`, id плагина и пункта; не работающий плагин оставляет пункты недоступными (`enabled: false`, `mark`).
   * `enabled` и `checked` читаются у владельцев состояния, когда меняется состояние плагинов, после команды и вызова контракта у владельца и по `refreshMenus`; изменение снимка сообщает `onMenus`.
   */
  readonly menus: readonly MenuEntry[];
  /** Перечитывает источники состояния пунктов; ответ - когда снимок свежий. Приложение зовёт, когда знает о перемене, которой ядро не видит. */
  refreshMenus(): Promise<void>;
  /** Нажатие пункта меню: исполняет его команду от имени вкладчика (ленивый плагин просыпается). Пункта нет - `NotFound`, пункт недоступен - `Unavailable`. */
  runMenuItem(pluginId: string, id: string): Promise<unknown>;
  hostOf(pluginId: string): string | undefined;
  /** Группа рендера плагина с видами: хост адреса `cyborg-plugin://<группа>/`, один процесс рендера на группу; у стороннего - `solo_<id>`, пространство имён, которого у групп поставки нет, чтобы веб-хранилище origin не переходило между ними от загрузки к загрузке; у плагина без `ui` и неизвестного id - undefined. */
  groupOf(pluginId: string): string | undefined;
  /** Все сочетания: окна и меню, манифесты принятых плагинов, выбор человека и динамические `ctx.keys.register`; `key` - под платформу, как его даёт `keyOfInput`. */
  readonly keybindings: readonly Keybinding[];
  /**
   * Синхронно, чтобы главный процесс успел отменить нажатие; владелец не активен - undefined.
   * С `press` проверяются условия: автоповтор не получает никто, кроме динамических с `when.repeat`, а остальные `when` касаются только динамических.
   * Без `press` условия не проверяются - так спрашивает список сочетаний.
   * Сочетание меню (`MENU_OWNER`) ядро отдаёт как есть: перехватывать его приложению не надо.
   */
  keybinding(key: string, press?: KeyPress): Keybinding | undefined;
  /**
   * Приложение сообщает, виден ли вид плагина: от этого зависят сочетания с `when.visible`. Плагин виден, пока виден хоть один его вид:
   * свёртка одного вида не гасит сочетания, если другой на экране. Без `view` признак относится ко всему плагину, а `false` скрывает все его виды.
   * Признак - состояние окна, выгрузка плагина его не сбрасывает; плагина или вида нет - `Unavailable`.
   */
  setViewVisible(pluginId: string, visible: boolean, view?: string): void;
  /** Выгружает плагин и тех, кто требует его через requires; хост без плагинов гасится, сторож и enable без явной просьбы их не поднимают. `keepPty` - живые pty не завершаются и ждут `attach` вернувшегося плагина. */
  disable(pluginId: string, options?: DisableOptions): Promise<void>;
  /** Что выключение заберёт с собой: плагины по requires и их живые pty - о них приложение спрашивает человека до `disable`. */
  disablePreview(pluginId: string): DisablePreview;
  /**
   * Удаление плагина после `disable`: стирает его данные и temp (`ctx.os.paths`), секреты `<id>/*`, выбранные человеком пути (`granted`),
   * память видов, документы и раздел `state` текущего воркспейса, завершает оставленные pty. Раздел `config` остаётся в файлах человека.
   * Активный (или ждущий первого вызова, или ещё не снятый после сбоя) плагин - `Invalid`: сначала `disablePreview` и вопрос о pty, затем `disable`.
   * Плагин, которого нет в графе (не включён в настройках, убран с диска), чистится без `disable`. Недопустимый id - `Invalid`, ничего не стёрто.
   * Какой-то шаг не удался - остальные всё равно выполнены, в журнале запись с `error`, вызов бросает `Unavailable`; повтор доделывает.
   * Код плагина на диске ядро не трогает.
   */
  uninstall(pluginId: string): Promise<UninstallReport>;
  /** «Включить снова»: сбрасывает счёт сбоев, активирует плагин, его пропущенных потребителей и снятых вместе с ним. */
  enable(pluginId: string): Promise<void>;
  /** `plugins.enabled` поменяли в файле: убранные выключаются, вернувшиеся включаются; ответ - кого нет в графе запуска и кто ждёт перезапуска. */
  setEnabled(next: readonly string[]): Promise<EnabledChange>;
  run(command: string, ...args: unknown[]): Promise<unknown>;
  /** Команда по просьбе вида плагина `pluginId`: исполняет её только он, чужую (в том числе объявленную и им) ядро не запускает - `PermissionDenied`. `callers` не проверяется: вид зовёт как пользователь. */
  runOwn(pluginId: string, command: string, ...args: unknown[]): Promise<unknown>;
  /** Раздел поменялся извне (файл воркспейса правили руками): активные владельцы получают `onChange`, не прошедший проверку - запись в журнал. */
  reloadSections(kind: 'config' | 'state', ids: readonly string[]): Promise<void>;
  /** Дожидается перезапусков хостов, начатых сторожем, и ленивых активаций. */
  idle(): Promise<void>;
  /** Плагин с `activation: "lazy"` нужен сейчас - например, показан его вид; активному или не ленивому ничего не делает. */
  wake(pluginId: string): Promise<void>;
  /** Вид плагина открывает pty по билету `share()` его главной части; вывод идёт из pty-хоста в порт `channel` мимо хоста плагинов и мимо главного процесса. */
  openTerminal(pluginId: string, ticket: string, channel: TerminalChannel): Promise<TerminalView>;
  /** Процессы, оставленные человеком при выключении плагинов, пока плагин не вернулся: без показа приложением их не видно до выхода. */
  keptPty(): KeptPty[];
  /** Человек завершил оставленный процесс или убрал завершившийся; чужой или не оставленный id - `NotFound`. */
  endKeptPty(id: string): void;
  /** Память вида из state воркспейса: раздел ядра `$views`, ключ `<плагин>/<вид>`; вида нет в манифесте - `Invalid`. */
  viewState(pluginId: string, view: string): unknown;
  /** JSON до 64 КБ, undefined - забыть; записи идут по очереди, чтобы параллельные не затёрли друг друга. */
  setViewState(pluginId: string, view: string, value: unknown): Promise<void>;
  /**
   * Сообщение вида своей главной части (`ctx.channel.post`): доходит до слушателей `ctx.views.channel(view).onMessage`. Вида нет в манифесте - `Invalid`,
   * сообщение больше `limits.viewMessage` - `Invalid`, не данные - `NotCloneable`. Ленивая главная часть просыпается; не работающая - `Unavailable`.
   */
  viewPost(pluginId: string, view: string, message: unknown): Promise<void>;
  /** Слой окна сейчас: диалог на экране и замки. */
  readonly window: WindowSnapshot;
  /** Несохранённые правки плагинов (`ctx.window.setUnsaved`) по id плагина, только с числом больше нуля. Приложение читает их, когда окно закрывают, и спрашивает человека; в снимок окна они не входят. */
  readonly unsaved: readonly UnsavedEdits[];
  /** Открытые документы в порядке окна; `available: false` - владелец не работает, вкладка ждёт его. */
  readonly documents: readonly DocumentRow[];
  /** Человек закрыл вкладку: строка уходит, активный владелец получает `onClose`. */
  closeDocument(id: string): Promise<void>;
  /** Диалог вида; ответ - id пункта или undefined. Описание проверяется здесь, окно получает разобранную копию. */
  showDialog(pluginId: string, view: string, spec: unknown): Promise<string | undefined>;
  /** Данные модального окна, показанного именно этому виду этого плагина (`ctx.modal.data`); чужому виду, другому плагину и когда окна нет - `undefined`. */
  modalFor(pluginId: string, view: string): { readonly data: unknown } | undefined;
  /** Вид закрывает своё модальное окно и отдаёт результат владельцу (`ctx.modal.close`); не его окно или окна нет - `NotFound`, результат больше `limits.viewMessage` - `Invalid`. */
  closeModal(pluginId: string, view: string, result: unknown): void;
  /** Вид просит высоту области своего модального окна (`ctx.modal.resize`, `{ height }` - целые пиксели 100..4096): не его окно или окна нет - `NotFound`, неверная высота - `Invalid`. */
  resizeModal(pluginId: string, view: string, size: unknown): void;
  /** Человек закрыл окно в самом окне (крестик, клик мимо): владелец получает undefined; id не того окна, что на экране, - `NotFound`. */
  cancelModal(id: number): void;
  /** Escape в главном процессе: закрывает модальное окно, если поверх него нет диалога; `false` - нажатие окну не принадлежит. */
  dismissModal(): boolean;
  /** Ответ человека на диалог `window.dialog`. */
  answerDialog(id: number, choice: string | undefined): void;
  /** Окно не пустило вид плагина на чужой адрес: запись `denied` в журнал плагина, повторы склеиваются. */
  viewDenied(pluginId: string, url: string): void;
  /** CSP не пустила на странице вида запрос или стиль (оболочка вида видит `securitypolicyviolation`): запись `denied` с `reason: 'csp'` в журнал плагина; `detail` обрезан, повторы склеиваются, как у `viewDenied`. */
  viewCspDenied(pluginId: string, detail: string): void;
  /** Свои команды плагина с сочетаниями, как их ловит `keybinding`. */
  keysOf(pluginId: string): Readonly<Record<string, string>>;
  /** Событие окна или ОС от приложения: ядро раздаёт его активным плагинам. */
  emit(event: SystemEvent): void;
  /** Слушатели `onBeforeQuit` всех хостов, не дольше `budget` мс; после него приложение зовёт `unload`. */
  beforeQuit(budget?: number): Promise<void>;
  /** Снимает плагины в обратном порядке активации и гасит хосты. */
  unload(): Promise<void>;
}

export interface UserKeybinding {
  readonly key: string;
  readonly command: string | null;
}

/** Что приложение знает о нажатии: ядру это недоступно (`before-input-event` не видит DOM фрейма). */
export interface KeyPress {
  readonly repeat?: boolean;
  /** Фокус: `text` - поле ввода, `terminal` - терминал (он поле ввода не считается), остальное - `other` или не названо. */
  readonly focus?: 'text' | 'terminal' | 'other';
}

export interface Keybinding {
  readonly key: string;
  readonly command: string;
  readonly pluginId: string;
  /** Зарегистрировано `ctx.keys.register`; в манифесте и у человека такого сочетания нет. */
  readonly dynamic?: true;
  /** Аргументы команды при нажатии (только динамические). */
  readonly args?: readonly unknown[];
  /** Привязку задал пользователь в `plugins.keybindings`. */
  readonly user?: true;
  /** Проигравшие в конфликте: то же сочетание у других плагинов. */
  readonly shadowed: readonly { readonly pluginId: string; readonly command: string }[];
}
