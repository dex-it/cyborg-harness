import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LogLevel, MicrophoneEnd } from '@cyborg-harness/contracts';
import {
  describeEntry,
  describeOpenCommands,
  describePermissions,
  entryLevel,
  entryPlugins,
  appendBounded,
  keyOfInput,
  load,
  pluginStatuses,
  openWorkspace,
  createProvenance,
  PLUGIN_API_VERSION,
  TRUST_FILE,
  TrustStore,
  type DeliveryState,
  type Diagnostics,
  type JournalEntry,
  type Kernel,
  type KeyInput,
  type KeyPress,
  type LoadOptions,
  type MenuEntry,
  type MigrateWorkspace,
  type OsEnvironment,
  type Provenance,
  type SpawnHost,
  type SystemEvent,
  type TerminalChannel,
  type TerminalView,
  type TraceRecord,
  type TrustMode,
  type WatchdogOptions,
  type UnsavedEdits,
  type WindowSnapshot,
  MENU_OWNER,
  WINDOW_OWNER,
} from '@cyborg-harness/core';
import { checkDeliveryFiles, readDelivery, verifyDeliverySignature } from '@cyborg-harness/core/delivery';
import { renderMessage, type Message } from '@cyborg-harness/core/window';
import { errorMessage, isRecord } from './guards.ts';
import { LossGuard } from './loss-guard.ts';
import { MicrophoneGate, micSeconds } from './microphone.ts';
import type { DiagnosticsExport, DiagnosticsStatus, FeedLine, KeyRow, LayoutRow, PluginJournalLine, PluginOrigin, PluginRow, PluginsSnapshot, Reply, ResourceUsage, WorkspaceInfo } from './snapshot.ts';
import type { ResourceTargets } from './resources.ts';
import { violationMessage } from './shell/csp-note.ts';
import { frameAddress, viewUrl } from './view-protocol.ts';
import type { ViewGroups } from './view-frames.ts';
import { resolveViewRequest, type PluginUi, type ViewRequest } from './view-files.ts';
import { msg, tr } from './messages.ts';

/** Имена точки входа главной части по порядку; тот же набор у `check` и `build` (`ENTRY_FILES` в `@cyborg-harness/core/plugin-check`, их равенство держит electron/test/plugins.test.ts). Угадывание по ним - плагины каталога пользователя и режим стенда (SAD 3.2). */
export const ENTRY_FILES: readonly string[] = ['index.mjs', 'index.js', 'index.ts'];
/** Точка входа плагина поставки: собранный `cyborg-plugin build` плагин всегда несёт `index.mjs`, и только его грузит поставка (SAD 3.2, «Точка входа»). */
const DELIVERY_ENTRY = 'index.mjs';

/** Флаг запуска, включающий каталог плагинов пользователя (политика этапа 1, SAD 6.1). */
export const USER_PLUGINS_FLAG = '--user-plugins';

/** Флаг запуска, включающий аргументы операций в записях трассы (K-33, решение владельца 2026-11-11). Только командная строка: файлы настроек и воркспейса его не читают. */
export const TRACE_ARGS_FLAG = '--trace-args';

function countDirs(dir: string): number {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
  } catch {
    return 0;
  }
}

export interface Discovered {
  readonly manifests: unknown[];
  /** id -> разобранный JSON манифеста, как его прочёл поиск: проверка пакета сверяет с ним подписанный `manifest.json`. */
  readonly rawManifests: Map<string, unknown>;
  /** id -> file URL точки входа (первая найденная по порядку `ENTRY_FILES`; файла нет - путь первого кандидата, причина в `problems`); при повторе id остаётся первый, второй манифест пропущен с записью в `problems`. */
  readonly entries: Map<string, string>;
  /** id -> каталог, где найден первым. */
  readonly origins: Map<string, string>;
  /** id -> каталог плагина, объявившего `ui` в манифесте; сами виды берутся из разобранного ядром манифеста. */
  readonly views: Map<string, string>;
  /** id -> каталог плагина: оттуда ядро берёт файлы схем разделов. */
  readonly homes: Map<string, string>;
  /** id -> причина, по которой точки входа нет: плагин ядру передан, а его активация откажет этой причиной. */
  readonly missing: Map<string, string>;
  readonly problems: string[];
}

export interface DiscoverOptions {
  /** Каталоги поставки: плагин оттуда грузится только по `index.mjs`, без угадывания по именам файлов. */
  readonly strictEntry?: readonly string[];
}

/** Каталоги по порядку приоритета: встроенные раньше пользовательских. */
export function discoverPlugins(dirs: readonly string[], options: DiscoverOptions = {}): Discovered {
  const found: Discovered = { manifests: [], rawManifests: new Map(), entries: new Map(), origins: new Map(), views: new Map(), homes: new Map(), missing: new Map(), problems: [] };
  for (const dir of dirs) {
    let names: string[];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      const home = path.join(dir, name);
      let raw: unknown;
      try {
        raw = JSON.parse(fs.readFileSync(path.join(home, 'manifest.json'), 'utf8'));
      } catch (error) {
        found.problems.push(tr('electron.discover.manifestUnreadable', { home, error: (error as Error).message }));
        continue;
      }
      const id = isRecord(raw) && typeof raw.id === 'string' ? raw.id : undefined;
      // Второй манифест с тем же id ядру не отдаётся: граф отверг бы оба, и встроенный плагин пропал бы вместе с пользовательским.
      const first = id === undefined ? undefined : found.homes.get(id);
      if (id !== undefined && first !== undefined) {
        found.problems.push(tr('electron.discover.duplicateId', { id, home, first }));
        continue;
      }
      found.manifests.push(raw);
      const isFile = (f: string): boolean => fs.statSync(path.join(home, f), { throwIfNoEntry: false })?.isFile() === true;
      if (options.strictEntry?.includes(dir) === true) {
        // Поставка не угадывает: рядом мог оказаться чужой index.js, и встроенный плагин не должен зависеть от того, что положили в его каталог.
        if (id && isFile(DELIVERY_ENTRY)) found.entries.set(id, pathToFileURL(path.join(home, DELIVERY_ENTRY)).href);
        else if (id) {
          const other = ENTRY_FILES.find((f) => f !== DELIVERY_ENTRY && isFile(f));
          const why = tr('electron.discover.noDeliveryEntry', { entry: DELIVERY_ENTRY, note: other === undefined ? '' : msg('electron.discover.otherEntry', { other, entry: DELIVERY_ENTRY }) });
          found.missing.set(id, why);
          found.problems.push(tr('electron.discover.plugin', { id, home, why }));
        }
      } else {
        const present = ENTRY_FILES.filter(isFile);
        if (present.length > 1) found.problems.push(tr('electron.discover.severalEntries', { home, present: present.join(', '), first: present[0] ?? '' }));
        if (present.length === 0) found.problems.push(tr('electron.discover.noEntry', { home, files: ENTRY_FILES.join(', '), note: id === undefined ? '' : msg('electron.discover.pluginWillNotStart', { id }) }));
        // Без файла ядро получает путь первого кандидата, а не id: отказ загрузки в журнале назовёт файл, которого нет.
        if (id) found.entries.set(id, pathToFileURL(path.join(home, present[0] ?? ENTRY_FILES[0] ?? '')).href);
      }
      if (id) {
        found.origins.set(id, dir);
        found.homes.set(id, home);
        found.rawManifests.set(id, raw);
        if (isRecord(raw) && raw.ui !== undefined) found.views.set(id, home);
      }
    }
  }
  return found;
}

/** Ссылка из каталога плагина наружу отдала бы хосту плагина чужой JSON, например файл пользователя. */
export function readSchemaFile(home: string | undefined, file: string): unknown {
  if (home === undefined) throw new Error(tr('electron.files.noPluginDir'));
  const root = fs.realpathSync(home);
  const real = fs.realpathSync(path.join(home, file));
  if (!real.startsWith(root + path.sep)) throw new Error(tr('electron.files.outsidePlugin'));
  return JSON.parse(fs.readFileSync(real, 'utf8'));
}

/**
 * Сверка каталога поставки с `delivery.json` при старте: строки о расхождениях (в `problems` и в журнал) и состояние для проверки перед запуском плагина.
 * Подпись списка проверяется, если приложение дало ключи выпуска (TR-12); без ключей список читается как раньше.
 */
async function checkDelivery(dir: string, releaseKeys: readonly string[], now: number): Promise<{ readonly problems: (Message | string)[]; readonly state: DeliveryState }> {
  try {
    const list = await readDelivery(dir);
    if (list === undefined) return { problems: [msg('electron.delivery.noList', { dir })], state: { manifest: undefined } };
    const problems = (await checkDeliveryFiles(dir, list)).map((problem) => msg('electron.delivery.checksum', { problem }));
    const signature = releaseKeys.length > 0 ? verifyDeliverySignature(list, releaseKeys, now) : undefined;
    if (signature !== undefined && !signature.ok) problems.unshift(msg('electron.delivery.signature', { reason: signature.reasonMessage ?? signature.reason }));
    return { problems, state: { manifest: list, ...(signature !== undefined && { signature }) } };
  } catch (error) {
    return { problems: [msg('electron.delivery.failed', { dir, error: errorMessage(error) })], state: { manifest: undefined } };
  }
}

/** Проверка происхождения пакетов (TR-11, ADR-CH-0017): подпись, хеши, версия, отзыв до запуска. Без этого поля пакеты не проверяются, как раньше. */
export interface TrustOptions {
  /** Открытые ключи издателя поставки (`ed25519:…`), зашитые в приложение: корень доверия - само приложение. Ими же проверяется подпись `delivery.json` и принимаются пакеты каталога пользователя. */
  readonly releaseKeys?: readonly string[];
  /** Режим по происхождению. По умолчанию поставка - `warn` (подпись не «окирпичивает» приложение, пока выпуск не обкатан), каталог пользователя - `enforce`. Режим стенда (`builtinMode: 'stand'`) поставку не проверяет вовсе. */
  readonly modes?: { readonly bundled?: TrustMode; readonly user?: TrustMode };
  /** Файл хранилища доверия; по умолчанию `<userData>/trust.json`. */
  readonly file?: string;
  /** Подписанный список отозванных ключей и хешей (`cyborg-plugin revoke`), который применяется при каждом запуске; по умолчанию `<userData>/revocations.json`, если файл есть. */
  readonly revocations?: string;
  readonly now?: () => number;
}

export interface StartOptions {
  readonly userData: string;
  /** Файл воркспейса; по умолчанию `<userData>/workspace.cyborg.json`. */
  readonly workspace?: string;
  /** Перенос формата старого файла воркспейса при открытии; приложение, у которого такого формата не было, его не задаёт. */
  readonly migrate?: MigrateWorkspace;
  /** Последний фрагмент заголовка окна: имя приложения; по умолчанию «Cyborg». */
  readonly appName?: string;
  /** Имя воркспейса в заголовке окна, например без расширения `.cyws`; по умолчанию - имя файла. */
  readonly workspaceName?: (file: string) => string;
  readonly builtinDir: string;
  /**
   * Что такое `builtinDir`. `delivery` (по умолчанию) - каталог поставки приложения: точка входа плагина только `index.mjs`, а `delivery.json`
   * рядом сверяется с файлами при старте (расхождение - в лог и `problems`, не отказ: этап 1). `stand` - режим разработки стенда: точка входа
   * угадывается по `index.mjs`, `index.js`, `index.ts`, сумм нет (стенд собирает плагины как исходники).
   */
  readonly builtinMode?: 'delivery' | 'stand';
  /**
   * Программы плагинов поставки получают окружение приложения целиком (ключи, прокси, токены), а значения слоёв `env.layer` идут только им
   * (`LoadOptions.inheritEnv`). Плагины поставки - из `builtinDir` в режиме `delivery`, сошедшемся с `delivery.json`; при расхождении, без списка и в
   * режиме `stand` таких нет. Не прошедший проверку пакета (`trust`) из них выпадает. Без поля - базовое окружение у всех.
   */
  readonly inheritEnv?: boolean;
  /**
   * Читать ли каталог плагинов пользователя (`<userData>/plugins`). Политика этапа 1 (SAD 6.1): по умолчанию нет.
   * Включает только человек за машиной, флагом запуска: файл воркспейса может лежать в репозитории и включить это от чужого имени.
   */
  readonly userPlugins?: boolean;
  /**
   * Писать аргументы операций в записи трассы (`LoadOptions.traceArgs`, K-33): в файле диагностики и выгрузке окажутся пути и данные человека, выгрузка предупреждает.
   * Включает только человек за машиной, флагом `--trace-args`: файл воркспейса может лежать в репозитории команды и включил бы запись данных от чужого имени, поэтому из файлов поле не берётся.
   * Нужен приёмник трассы (`diagnostics` или `onTrace`), без него поле ничего не делает.
   */
  readonly traceArgs?: boolean;
  readonly spawnHost: SpawnHost;
  readonly log: (line: string) => void;
  readonly watchdog?: WatchdogOptions;
  /** Среда шлюза ctx.os; без неё - каталоги во временном каталоге ОС, без секретов и уведомлений. */
  readonly os?: OsEnvironment;
  /** Под какую платформу читать CmdOrCtrl; по умолчанию - текущая. */
  readonly platform?: string;
  /**
   * Акселераторы меню приложения: путь пункта -> сочетание (`baseAccelerators(base)`). Ядро держит их в одном реестре с командами окна, манифестами и `ctx.keys.register`:
   * манифест на такое сочетание проигрывает с `key-conflict` при загрузке, плагину динамически оно недоступно (PL-03; вместо списка занятых сочетаний, который приложение ведёт руками).
   */
  readonly menuKeys?: Readonly<Record<string, string>>;
  /** Секунды простоя пользователя по ОС - для `ctx.system.onIdle`. */
  readonly idleSeconds?: () => number;
  readonly onJournal?: (entry: JournalEntry) => void;
  readonly onLog?: (pluginId: string, message: string, level: LogLevel) => void;
  /** Запись трассы операций ядра (FR-CH-4001…4008); без обработчика (и без `diagnostics`) трасса выключена. */
  readonly onTrace?: (record: TraceRecord) => void;
  /**
   * Хранение диагностики (K-30): журнал, строки плагинов и трасса идут в кольцо и в файлы в `userData`, причина сбоя прошлого запуска видна в окне, выгрузка - из окна.
   * Создаёт приложение (`fileDiagnostics`) до запуска ядра; `unload` закрывает хранилище. С ним трасса включена, а ядро платит за неё по NFR-CH-4001.
   */
  readonly diagnostics?: Diagnostics;
  /** Версии для выгрузки диагностики: приложение и пакет ядра; не названные в выгрузке не показываются. */
  readonly versions?: { readonly app?: string; readonly core?: string };
  /** Главная часть плагина послала сообщение виду: окно отдаёт его фреймам этого плагина с этим именем вида. */
  readonly onViewMessage?: (pluginId: string, view: string, message: unknown) => void;
  /** Что не дошло до ядра; по умолчанию - в log. */
  readonly onProblem?: (problem: string) => void;
  readonly onDiscovered?: (found: Discovered) => void;
  readonly onWindow?: (snapshot: WindowSnapshot) => void;
  readonly onDocuments?: () => void;
  /** Плагин просит активировать вкладку своего документа (`ctx.documents.reveal`); id проверен ядром. */
  readonly onDocumentReveal?: (id: string) => void;
  /** Плагин просит показать область своего вида (`ctx.views.reveal`); плагин и вид проверены ядром. */
  readonly onViewReveal?: (pluginId: string, view: string) => void;
  /** Окно в фокусе сейчас: ядро спрашивает, пока не пришло первое событие `focus` (окно могло потерять фокус, пока ядро запускалось). */
  readonly windowFocused?: () => boolean;
  readonly onKeptPty?: () => void;
  /** Снимок меню ядра (`Kernel.menus`) поменялся: приложение пересобирает меню ОС. */
  readonly onMenus?: () => void;
  /** `plugins.enabled` из файла применён. */
  readonly onEnabled?: () => void;
  /** Безопасный режим: манифесты разобраны, хосты не запускаются, «Включить» отвечает `Unavailable`. */
  readonly safeMode?: boolean;
  /** Соседние окна того же `userData` (`workspaceNeighbors`): `Kernel.uninstall` не стирает общие данные из-под плагина, который может работать у соседа (#154). */
  readonly neighbors?: LoadOptions['neighbors'];
  /** Проверка происхождения пакетов перед запуском (TR-11); без поля - как раньше, без проверки. */
  readonly trust?: TrustOptions;
}

/** Аргументы в трассе действуют, если их просили флагом и есть кому записи читать (то же условие у ядра). */
const tracesArgs = (options: Pick<StartOptions, 'traceArgs' | 'diagnostics' | 'onTrace'>): boolean => options.traceArgs === true && (options.diagnostics !== undefined || options.onTrace !== undefined);

/** Хранилище доверия, список отзыва и проверка пакетов (TR-11). Всё, что не удалось, - в `report` словами; проверка тогда отказывает сама (хранилище закрыто на запись). */
async function openProvenance(options: StartOptions, found: Discovered, delivery: boolean, state: DeliveryState | undefined, report: (problem: string) => void): Promise<Provenance> {
  const trust = options.trust ?? {};
  const store = await TrustStore.open(trust.file ?? path.join(options.userData, TRUST_FILE));
  if (store.error !== undefined) report(tr('electron.trust.storeClosed', { error: store.error }));
  const releaseKeys = trust.releaseKeys ?? [];
  const now = trust.now ?? Date.now;
  const revocations = trust.revocations ?? path.join(options.userData, 'revocations.json');
  try {
    const applied = await store.applyRevocations(fs.readFileSync(revocations, 'utf8'), releaseKeys, now());
    if (!applied.ok && applied.reasonMessage?.code !== 'trust.revocationStale') report(tr('electron.trust.revocationList', { revocations, reason: applied.reason }));
    if (applied.ok) options.log(tr('electron.trust.revocationApplied', { serial: applied.serial, added: applied.added }));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) report(tr('electron.trust.revocationList', { revocations, reason: errorMessage(error) }));
  }
  if (store.revocationsStale(now())) report(tr('electron.trust.revocationStale', { notAfter: store.revocationState()?.notAfter ?? '' }));
  const modes = { bundled: trust.modes?.bundled ?? 'warn', user: trust.modes?.user ?? 'enforce' };
  const bundled = new Set([...found.origins].filter(([, dir]) => dir === options.builtinDir).map(([id]) => id));
  return createProvenance({
    trust: store,
    releaseKeys,
    // Поставка стенда собрана как исходники и сумм не имеет: проверять нечего.
    mode: (id) => (bundled.has(id) ? (delivery ? modes.bundled : 'off') : modes.user),
    bundled: (id) => bundled.has(id),
    homeOf: (id) => found.homes.get(id),
    rawManifestOf: (id) => found.rawManifests.get(id),
    delivery: state,
    now,
  });
}

export async function startPlugins(options: StartOptions): Promise<Kernel & { readonly workspace: string }> {
  const report = (p: string) => {
    options.log(`[plugins] ${p}`);
    options.onProblem?.(p);
  };
  const file = options.workspace ?? path.join(options.userData, 'workspace.cyborg.json');
  const opened = await openWorkspace({ file, userFile: path.join(options.userData, 'cyborg.json'), stateDir: path.join(options.userData, 'state'), ...(options.migrate !== undefined && { migrate: options.migrate }) });
  if (!opened.ok) throw new Error(tr('electron.workspace.alreadyOpen', { file, owner: opened.owner > 0 ? msg('electron.workspace.byProcess', { owner: opened.owner }) : msg('electron.workspace.byOtherProcess') }));
  const ws = opened.workspace;
  for (const p of ws.problems) report(p);
  for (const m of ws.migrated) options.log(`[plugins] ${m}`);
  const userDir = path.join(options.userData, 'plugins');
  const delivery = options.builtinMode !== 'stand';
  let provenance: Provenance | undefined;
  const found = discoverPlugins(options.userPlugins === true ? [options.builtinDir, userDir] : [options.builtinDir], { strictEntry: delivery ? [options.builtinDir] : [] });
  if (options.userPlugins !== true) {
    const skipped = countDirs(userDir);
    if (skipped > 0) options.log(tr('electron.discover.userDirSkipped', { userDir, skipped, flag: USER_PLUGINS_FLAG }));
  }
  for (const p of found.problems) report(p);
  const journal = (entry: JournalEntry) => {
    options.log(`[plugins] ${JSON.stringify(entry)}`);
    options.diagnostics?.sinks.onJournal(entry);
    options.onJournal?.(entry);
  };
  let deliveryState: DeliveryState | undefined;
  let deliveryIntact = false;
  if (delivery && countDirs(options.builtinDir) > 0) {
    const checked = await checkDelivery(options.builtinDir, options.trust?.releaseKeys ?? [], (options.trust?.now ?? Date.now)());
    deliveryState = checked.state;
    deliveryIntact = checked.problems.length === 0;
    const problems = checked.problems.map((p) => (typeof p === 'string' ? p : renderMessage(p)));
    for (const p of problems) report(p);
    // Расхождение поставки - в журнал (TR-12): окно показывает его словами; отказ запуска плагинов включает режим `enforce` у поставки.
    if (checked.problems.length > 0) journal({ kind: 'delivery-failed', reasons: problems, reasonMessages: checked.problems, mode: options.trust?.modes?.bundled === 'enforce' ? 'enforce' : 'warn' });
  }
  options.onDiscovered?.(found);
  if (options.trust !== undefined) provenance = await openProvenance(options, found, delivery, deliveryState, report);

  // Признак поставки - каталог установки, а не манифест: сторонний автор пишет в манифест что угодно.
  const bundled = [...found.origins].filter(([, dir]) => dir === options.builtinDir).map(([id]) => id);
  const kernel = await load({
    apiVersion: PLUGIN_API_VERSION,
    enabled: ws.plugins.enabled,
    manifests: found.manifests,
    hosts: ws.plugins.hosts,
    uiGroups: ws.plugins.uiGroups,
    keybindings: ws.plugins.keybindings,
    menuKeys: options.menuKeys,
    bundled,
    ...(options.inheritEnv === true && { inheritEnv: deliveryIntact ? bundled : [] }),
    // ADR-CH-0002 п. 6: cyborg.* - пространство поставки; чужой поставщик cyborg.agent сделал бы встроенного потребителя ambiguous.
    reservedPrefixes: ['cyborg.'],
    spawnHost: options.spawnHost,
    ...(provenance !== undefined && { provenance }),
    entry: (m) => {
      const entry = found.entries.get(m.id);
      // Выброшенное здесь ядро записывает в журнал как отказ активации этого плагина, с текстом причины.
      if (entry === undefined) throw new Error(found.missing.get(m.id) ?? tr('electron.discover.noEntryPoint'));
      return entry;
    },
    config: ws.config,
    state: ws.state,
    schema: (m, file) => readSchemaFile(found.homes.get(m.id), file),
    onJournal: journal,
    watchdog: options.watchdog,
    os: options.os,
    platform: options.platform,
    idleSeconds: options.idleSeconds,
    windowTitle: { workspace: options.workspaceName?.(file) ?? path.basename(file), app: options.appName ?? 'Cyborg' },
    safeMode: options.safeMode,
    traceArgs: tracesArgs(options),
    neighbors: options.neighbors,
    onWindow: (snapshot) => options.onWindow?.(snapshot),
    onDocuments: () => options.onDocuments?.(),
    onDocumentReveal: (id) => options.onDocumentReveal?.(id),
    onViewReveal: (pluginId, view) => options.onViewReveal?.(pluginId, view),
    windowFocused: options.windowFocused,
    onKeptPty: () => options.onKeptPty?.(),
    onMenus: () => options.onMenus?.(),
    onLog: (id, message, level) => {
      options.log(`[plugins] ${id}${level === 'info' ? '' : ` [${level}]`}: ${message}`);
      options.diagnostics?.sinks.onLog(id, message, level);
      options.onLog?.(id, message, level);
    },
    // Без обработчика ядро трассу не ведёт вовсе: хранилище и приложение получают записи через один приёмник.
    onTrace:
      options.diagnostics === undefined
        ? options.onTrace
        : (record) => {
            options.diagnostics?.sinks.onTrace(record);
            options.onTrace?.(record);
          },
    ...(options.diagnostics !== undefined && { onGraph: options.diagnostics.sinks.onGraph }),
    onViewMessage: (id, view, message) => options.onViewMessage?.(id, view, message),
  }).catch((error: unknown) => {
    ws.close();
    options.diagnostics?.close();
    throw error;
  });
  const watching = ws.watch(
    (ids) => void kernel.reloadSections('config', ids),
    report,
    (enabled) =>
      void kernel.setEnabled(enabled).then(
        ({ restart, failed }) => {
          if (restart.length > 0) report(tr('electron.plugins.enabledAfterRestart', { restart: restart.join(', ') }));
          for (const f of failed) report(`plugins.enabled: ${f}`);
          options.onEnabled?.();
        },
        (error: unknown) => report(`plugins.enabled: ${error instanceof Error ? error.message : String(error)}`),
      ),
  );
  return {
    ...kernel,
    // Спред вычисляет геттер один раз: без этого снимок слоя застыл бы на старте.
    get window() {
      return kernel.window;
    },
    get unsaved() {
      return kernel.unsaved;
    },
    get running() {
      return kernel.running;
    },
    get documents() {
      return kernel.documents;
    },
    get layout() {
      return kernel.layout;
    },
    get menus() {
      return kernel.menus;
    },
    workspace: ws.file,
    async unload() {
      watching.dispose();
      try {
        await kernel.unload();
      } finally {
        ws.close();
        // После выгрузки ядра: её записи (снятие плагинов, остановка хостов) тоже уходят в файл.
        options.diagnostics?.close();
      }
    },
  };
}

export interface PluginsEvents {
  /** Снимок поменялся: открытое окно перечитывает его. */
  changed(): void;
  /** Плагин выключился во время работы: видов у плагинов пока нет, поэтому одно уведомление ядра (SAD §3.5). */
  alert(title: string, body: string): void;
  /** Сообщение плагина: его вид получает строку сразу, без снимка. `group` - группа рендера плагина: кадры соседей по группе строки не получают. */
  log?(pluginId: string, line: FeedLine, group: string | undefined): void;
  /** Главная часть плагина послала сообщение виду `view` (`ctx.views.channel`): окно отдаёт его фреймам этого плагина с этим именем и никому больше (`group` - группа рендера плагина). */
  viewMessage?(pluginId: string, view: string, message: unknown, group: string | undefined): void;
  /** Новый замер памяти и процессора хостов и видов: окну, не плагинам. */
  resources?(usage: ResourceUsage): void;
  /** Заголовок окна от ядра: воркспейс, фрагменты плагинов, приложение. */
  title?(title: string): void;
  /** Плагин просит сделать вкладку документа активной (`ctx.documents.reveal`): окно выбирает её и показывает. Каждая просьба доходит отдельно. */
  revealDocument?(id: string): void;
  /** Плагин просит показать область своего вида (`ctx.views.reveal`): окно выбирает вкладку или панель, где вид стоит, без подъёма окна из фона. Каждая просьба доходит отдельно. */
  revealView?(pluginId: string, view: string): void;
  /** Команда окна (`WINDOW_COMMANDS`): исполняет окно, а не плагин. */
  windowCommand?(command: string): void;
}

export interface ServiceOptions extends Omit<StartOptions, 'onJournal' | 'onProblem' | 'onLog' | 'onViewMessage' | 'onDiscovered' | 'onWindow' | 'onDocuments' | 'onDocumentReveal' | 'onViewReveal' | 'onKeptPty' | 'onMenus'> {
  /** Процесс хоста для «Уронить» и «Повесить»; у хостов в том же процессе его нет. */
  readonly pidOf?: (hostId: string) => number | undefined;
}

const FEED_LIMIT = 300;

/** Ядро плагинов глазами окна playground: журнал, состояние плагинов, клавиши, лента сообщений и кнопки над ними. */
export class PluginsService implements ViewGroups {
  private kernel: Kernel | undefined;
  private phase: PluginsSnapshot['phase'] = 'starting';
  private workspace: WorkspaceInfo = { current: null, recent: [] };
  private error: string | undefined;
  private pidOf: ServiceOptions['pidOf'];
  private title: string | undefined;
  private safeMode = false;
  private userPlugins = false;
  private traceArgs = false;
  private diagnostics: Diagnostics | undefined;
  private resources: ResourceUsage | undefined;
  private versions: StartOptions['versions'];
  /** id плагинов не из каталога поставки: происхождение определяет каталог установки, а не манифест. */
  private origins = new Map<string, PluginOrigin>();
  private readonly entries: { at: number; entry: JournalEntry }[] = [];
  private readonly problems: string[] = [];
  private readonly feed: FeedLine[] = [];
  private views = new Map<string, string>();
  private quitting: Promise<void> | undefined;
  /** Вопрос «правка будет потеряна» перед закрытием окна, выходом и сменой воркспейса: одна очередь на приложение (`ctx.window.setUnsaved`). */
  readonly loss: LossGuard = new LossGuard(this);
  private readonly watchers = new Set<() => void>();
  private readonly visibleViews = new Set<string>();
  private readonly micEnds = new Set<(pluginId: string, view: string, reason: MicrophoneEnd) => void>();
  private readonly micForces = new Set<(pluginId: string, view: string) => void>();
  /** Окна доступа видов к микрофону (`ctx.microphone`): сессия окна подключает их к разрешениям Chromium через `guardMicrophone`. */
  readonly microphone: MicrophoneGate = new MicrophoneGate(
    (pluginId, view, reason) => {
      for (const l of this.micEnds) l(pluginId, view, reason);
    },
    (pluginId, view) => {
      for (const l of this.micForces) l(pluginId, view);
    },
  );

  private readonly events: PluginsEvents;
  private readonly now: () => number;

  constructor(events: PluginsEvents, now: () => number = Date.now) {
    this.events = events;
    this.now = now;
  }

  /** Снимок поменялся: окно перечитывает его, а наблюдатели (меню приложения) пересобирают своё. */
  private changed(): void {
    this.events.changed();
    for (const watcher of [...this.watchers]) watcher();
  }

  /** Наблюдатель за изменением снимка, например `bindAppMenu`; возвращает снятие. */
  watch(watcher: () => void): () => void {
    this.watchers.add(watcher);
    return () => void this.watchers.delete(watcher);
  }

  /** Плагины, которые могут работать в этом окне (`Kernel.working`): их называет приложение соседним окнам (`workspaceInstance`); ядро не запущено - пусто. */
  working(): readonly string[] {
    return this.kernel?.working ?? [];
  }

  /** Живые процессы хостов и активные плагины в каждом (FR-CH-4017). Хосты без своего процесса (`pidOf` не задан) не называются. */
  hostProcesses(): ResourceTargets['hosts'] {
    const kernel = this.kernel;
    if (!kernel) return [];
    const hosts = new Map<string, string[]>();
    for (const { id } of kernel.manifests) {
      const host = kernel.hostOf(id);
      if (host === undefined) continue;
      const plugins = hosts.get(host) ?? [];
      if (kernel.active.includes(id)) plugins.push(id);
      hosts.set(host, plugins);
    }
    return [...hosts].flatMap(([host, plugins]) => {
      const pid = this.pidOf?.(host);
      return pid === undefined ? [] : [{ host, pid, plugins: plugins.sort() }];
    });
  }

  /** Итог замера (`watchResources`): в снимок и отдельным событием в окно. `changed` не зовётся: перерисовка окна и меню по таймеру сбивала бы фокус. */
  setResources(usage: ResourceUsage): void {
    this.resources = usage;
    this.events.resources?.(usage);
  }

  /** Меню окна по вкладам плагинов (`Kernel.menus`); ядро не запущено - пусто. */
  menus(): readonly MenuEntry[] {
    return this.kernel?.menus ?? [];
  }

  /** Нажатие пункта меню ОС: команду исполняет ядро от имени вкладчика; отказ идёт в ленту и журнал приложения, а не в меню. */
  async runMenuItem(pluginId: string, id: string): Promise<Reply> {
    return this.act(id, tr('electron.request.noItemId'), async (kernel) => {
      try {
        return await kernel.runMenuItem(pluginId, id);
      } catch (error) {
        this.say({ kind: 'error', subject: `${pluginId}/${id}`, text: errorMessage(error) });
        throw error;
      }
    });
  }

  private showTitle(title: string): void {
    if (title === this.title) return;
    this.title = title;
    this.events.title?.(title);
  }

  setWorkspace(info: WorkspaceInfo): void {
    this.workspace = info;
    this.changed();
  }

  /** Окно без воркспейса: ядро не запускается, в окне - только выбор воркспейса. */
  withoutWorkspace(): void {
    this.phase = 'no-workspace';
    this.changed();
  }

  /** Живые pty плагинов: их завершит смена воркспейса, о них окно спрашивает человека. */
  get livePty(): number {
    const kernel = this.kernel;
    if (!kernel) return 0;
    return kernel.active.reduce((n, id) => n + kernel.disablePreview(id).ptys.filter((p) => p.pluginId === id).length, 0);
  }

  /** Идущая работа плагинов (`ctx.window.setRunning`): закрытие окна, выход и смена воркспейса про неё спрашивают. */
  get running(): number {
    return this.kernel?.running ?? 0;
  }

  /** Несохранённые правки плагинов (`ctx.window.setUnsaved`): закрытие окна, выход и смена воркспейса про них спрашивают. */
  get unsaved(): readonly UnsavedEdits[] {
    return this.kernel?.unsaved ?? [];
  }

  async start(options: ServiceOptions): Promise<void> {
    this.pidOf = options.pidOf;
    this.safeMode = options.safeMode === true;
    this.userPlugins = options.userPlugins === true;
    this.traceArgs = tracesArgs(options);
    this.diagnostics = options.diagnostics;
    this.versions = options.versions;
    try {
      this.kernel = await startPlugins({
        ...options,
        onJournal: (entry) => this.record(entry),
        onProblem: (problem) => {
          this.problems.push(problem);
          this.changed();
        },
        onDiscovered: (found) => {
          this.views = found.views;
          this.origins = new Map([...found.origins].map(([id, dir]): [string, PluginOrigin] => [id, dir === options.builtinDir ? 'bundled' : 'user']));
        },
        onWindow: (snapshot) => {
          this.showTitle(snapshot.title);
          this.changed();
        },
        onDocuments: () => this.changed(),
        onDocumentReveal: (id) => this.events.revealDocument?.(id),
        onViewReveal: (pluginId, view) => this.events.revealView?.(pluginId, view),
        onKeptPty: () => this.changed(),
        onMenus: () => this.changed(),
        onLog: (pluginId, text) => {
          const line = this.say({ kind: 'log', subject: pluginId, text });
          this.events.log?.(pluginId, line, this.groupOf(pluginId));
        },
        onViewMessage: (pluginId, view, message) => this.events.viewMessage?.(pluginId, view, message, this.groupOf(pluginId)),
      });
      this.phase = 'ready';
      this.showTitle(this.kernel.window.title);
    } catch (error) {
      this.phase = 'failed';
      this.error = errorMessage(error);
      options.log(tr('electron.plugins.kernelFailed', { stack: (error as Error).stack ?? this.error }));
    }
    this.changed();
  }

  private record(entry: JournalEntry): void {
    appendBounded(this.entries, { at: this.now(), entry }, (e) => e.entry);
    // Снятие сторожем или вместе с тем, от кого зависит, идёт мимо `disable` службы: окно доступа к микрофону закрывается по записи.
    if (entry.kind === 'unloaded' || entry.kind === 'switched-off') this.microphone.close(entry.pluginId, 'unloaded');
    // Под замком с hideNotifications уведомление ядра тоже уходит без текста: его видно на заблокированном экране ОС.
    const alert = (title: string, body: string) => (this.kernel?.window.locks.some((l) => l.hideNotifications) ? this.events.alert('Cyborg', tr('electron.notice.newEvent')) : this.events.alert(title, body));
    if (this.phase === 'ready' && entry.kind === 'switched-off') alert(tr('electron.notice.pluginOff', { pluginId: entry.pluginId }), describeEntry(entry));
    if (this.phase === 'ready' && entry.kind === 'host-abandoned') alert(tr('electron.notice.pluginsOff', { plugins: entry.plugins.join(', ') }), describeEntry(entry));
    this.changed();
  }

  private say(line: Omit<FeedLine, 'at'>): FeedLine {
    const stamped = { at: this.now(), ...line };
    this.feed.push(stamped);
    if (this.feed.length > FEED_LIMIT) this.feed.splice(0, this.feed.length - FEED_LIMIT);
    this.changed();
    return stamped;
  }

  /** Группа рендера плагина с видами (`Kernel.groupOf`): хост адреса его видов, по ней мост проверяет, что плагин кадра состоит в группе кадра. */
  groupOf(pluginId: string): string | undefined {
    return this.kernel?.groupOf(pluginId);
  }

  /** Открыт ли плагину мост вида (`Kernel.viewAllowed`). */
  viewAllowed(pluginId: string): boolean {
    return this.kernel?.viewAllowed(pluginId) === true;
  }

  /** Виды плагина: по ним протокол cyborg-plugin отдаёт оболочку и файлы; выключенному и не прошедшему проверку - ничего. Ленивый плагин не будит: см. `wake`. */
  uiOf(pluginId: string): PluginUi | undefined {
    const dir = this.views.get(pluginId);
    const ui = this.kernel?.manifests.find((m) => m.id === pluginId)?.ui;
    const group = this.groupOf(pluginId);
    if (dir === undefined || ui === undefined || group === undefined || !this.viewAllowed(pluginId)) return undefined;
    const verified = this.kernel?.viewFiles(pluginId);
    return { dir, group, views: ui.views, ...(ui.overlay !== undefined && { overlay: ui.overlay }), ...(ui.inlineStyles === true && { inlineStyles: true as const }), ...(verified !== undefined && { verified }) };
  }

  /** Ответ протоколу cyborg-plugin для `serveViews`: пакет, ещё не прошедший проверку, проверяется до выдачи, потом `resolveViewRequest`. */
  async resolveView(url: string): Promise<ViewRequest | undefined> {
    const address = frameAddress(url);
    // Адрес с чужой группой не будит и не проверяет плагин: та же сверка, что в `resolveViewRequest`.
    if (address === undefined || this.groupOf(address.plugin) !== address.group || (await this.kernel?.admitView(address.plugin)) !== true) return undefined;
    return resolveViewRequest(url, (id) => this.uiOf(id), (id) => this.wake(id));
  }

  /** Показ вида - вызов ленивого плагина: мосту вида нужна его главная часть. Зовут после сверки группы адреса (`resolveViewRequest`). */
  wake(pluginId: string): void {
    void this.kernel?.wake(pluginId).catch(() => undefined);
  }

  emit(event: SystemEvent): void {
    this.kernel?.emit(event);
  }

  /** Слушатели onBeforeQuit плагинов, потом выгрузка; повторный вызов ждёт первый. */
  quit(budget: number): Promise<void> {
    this.quitting ??= (async () => {
      await this.kernel?.beforeQuit(budget);
      await this.kernel?.unload();
    })();
    return this.quitting;
  }

  /** Лента одного плагина: её вид показывает при открытии. */
  logsOf(pluginId: string): FeedLine[] {
    return this.feed.filter((line) => line.kind === 'log' && line.subject === pluginId);
  }

  /** Команда из вида: плагин назван origin фрейма, и чужую команду вид не вызовет. */
  runFor(pluginId: string, command: unknown, args: unknown = []): Promise<Reply> {
    if (typeof command !== 'string') return Promise.resolve({ error: tr('electron.request.noCommandName') });
    if (!Array.isArray(args)) return Promise.resolve({ error: tr('electron.request.argsNotArray', { command }) });
    const own = this.kernel?.manifests.find((m) => m.id === pluginId)?.commands ?? {};
    if (!Object.hasOwn(own, command)) return Promise.resolve({ error: tr('electron.request.notOwnCommand', { command, pluginId }) });
    return this.run(command, args, pluginId);
  }

  /** Терминал вида по билету `share()` его главной части; плагин - из origin фрейма. */
  openTerminal(pluginId: string, ticket: string, channel: TerminalChannel): Promise<TerminalView> {
    if (!this.kernel) return Promise.reject(new Error(tr('electron.request.noKernel')));
    return this.kernel.openTerminal(pluginId, ticket, channel);
  }

  /** Память вида: плагин - из origin фрейма, имя вида - из слов вида, но чужого плагина вид так не достанет. */
  viewStateFor(pluginId: string, view: unknown): Reply {
    if (!this.kernel) return { error: tr('electron.request.noKernel') };
    try {
      const value = this.kernel.viewState(pluginId, view as string);
      return value === undefined ? {} : { value };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  async setViewStateFor(pluginId: string, view: unknown, value: unknown): Promise<Reply> {
    if (!this.kernel) return { error: tr('electron.request.noKernel') };
    try {
      await this.kernel.setViewState(pluginId, view as string, value);
      return {};
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  /** Настоящий путь для перетаскивания из вида плагина: только то, что плагин вправе читать (`Kernel.readablePath`, `line` - только строка пути). */
  async dragFile(pluginId: string, file: string, options?: { readonly line?: boolean }): Promise<string | undefined> {
    try {
      return await this.kernel?.readablePath(pluginId, file, options);
    } catch {
      return undefined;
    }
  }

  /** Слушатель закрытия окна доступа к микрофону (`reason`) и принудительного пересоздания кадров вида, которому выдавался звук; окно приложения подписывается через `registerWindowChannels`. */
  onMicrophone(end: (pluginId: string, view: string, reason: MicrophoneEnd) => void, force: (pluginId: string, view: string) => void): () => void {
    this.micEnds.add(end);
    this.micForces.add(force);
    return () => {
      this.micEnds.delete(end);
      this.micForces.delete(force);
    };
  }

  /**
   * Просьба микрофона из вида: нужно право `ui.microphone`, потом диалог ядра, и только ответ человека открывает окно доступа.
   * Плагин - из origin фрейма; вид, который не показан, просить не может.
   */
  async microphoneFor(pluginId: string, view: unknown, seconds: unknown): Promise<Reply> {
    const kernel = this.kernel;
    if (!kernel) return { error: tr('electron.request.noKernel') };
    if (typeof view !== 'string') return { error: tr('electron.microphone.viewName') };
    const length = micSeconds(seconds ?? undefined);
    if (length === undefined) return { error: tr('electron.microphone.seconds') };
    if (!kernel.manifests.find((m) => m.id === pluginId)?.permissions['ui.microphone']) return { error: tr('electron.microphone.noRight', { pluginId }) };
    if (!this.visibleViews.has(`${pluginId}\0${view}`)) return { error: tr('electron.microphone.viewHidden') };
    try {
      const answer = await kernel.showDialog(pluginId, view, {
        kind: 'ask',
        title: tr('electron.microphone.question'),
        message: tr('electron.microphone.details', { pluginId, length }),
        // Слой окна ставит фокус на первую кнопку: случайный Enter или пробел не даёт согласия (как «Отмена» в вопросе о записи).
        buttons: [
          { id: 'deny', label: tr('electron.microphone.deny') },
          { id: 'allow', label: tr('electron.microphone.allow') },
        ],
      });
      if (answer !== 'allow') return { value: false };
      // Вид могли скрыть, пока человек читал диалог: тогда доступ не открывается.
      if (!this.visibleViews.has(`${pluginId}\0${view}`)) return { value: false };
      this.microphone.open(pluginId, view, length);
      return { value: true };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  /** Вид закрывает своё окно доступа. */
  releaseMicrophoneFor(pluginId: string, view: unknown): Reply {
    if (typeof view !== 'string') return { error: tr('electron.microphone.viewName') };
    this.microphone.release(pluginId, view);
    return {};
  }

  /** Диалог вида в слое окна; плагин - из origin фрейма. */
  async dialogFor(pluginId: string, view: unknown, spec: unknown): Promise<Reply> {
    if (!this.kernel) return { error: tr('electron.request.noKernel') };
    try {
      const value = await this.kernel.showDialog(pluginId, view as string, spec);
      return value === undefined ? {} : { value };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  /** Сообщение вида своей главной части; плагин - из origin фрейма, имя вида - из слов вида (чужой плагин так недостижим). */
  async viewPostFrom(pluginId: string, view: unknown, message: unknown): Promise<Reply> {
    if (!this.kernel) return { error: tr('electron.request.noKernel') };
    if (typeof view !== 'string') return { error: tr('electron.request.channelViewName') };
    try {
      await this.kernel.viewPost(pluginId, view, message);
      return {};
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  /** Данные модального окна, показанного виду; не в окне - `{}` без значения. Плагин - из origin фрейма, имя вида - из слов вида. */
  modalFor(pluginId: string, view: unknown): Reply {
    if (!this.kernel) return { error: tr('electron.request.noKernel') };
    if (typeof view !== 'string') return { error: tr('electron.request.modalViewName') };
    const modal = this.kernel.modalFor(pluginId, view);
    return modal ? { value: modal } : {};
  }

  /** Вид закрывает своё модальное окно и отдаёт результат владельцу. */
  closeModalFor(pluginId: string, view: unknown, result: unknown): Reply {
    if (!this.kernel) return { error: tr('electron.request.noKernel') };
    if (typeof view !== 'string') return { error: tr('electron.request.modalViewName') };
    try {
      this.kernel.closeModal(pluginId, view, result);
      return {};
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  /** Вид просит окно подогнать высоту области вида под содержимое; высоту и принадлежность окна проверяет ядро, отказ доходит виду текстом. */
  resizeModalFor(pluginId: string, view: unknown, size: unknown): Reply {
    if (!this.kernel) return { error: tr('electron.request.noKernel') };
    if (typeof view !== 'string') return { error: tr('electron.request.modalViewName') };
    try {
      this.kernel.resizeModal(pluginId, view, size);
      return {};
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  /** Человек закрыл модальное окно в самом окне (крестик, клик мимо): владелец получает undefined. */
  cancelModal(arg: unknown): Reply {
    if (!isRecord(arg) || typeof arg.id !== 'number') return { error: tr('electron.request.closeModalShape') };
    if (!this.kernel) return { error: tr('electron.request.noKernel') };
    try {
      this.kernel.cancelModal(arg.id);
      return {};
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  /** Escape из `before-input-event`: `true` - нажатие принадлежит модальному окну, странице его отдавать не надо. */
  dismissModal(): boolean {
    return this.kernel?.dismissModal() ?? false;
  }

  keysFor(pluginId: string): Readonly<Record<string, string>> {
    return this.kernel?.keysOf(pluginId) ?? {};
  }

  /** Человек закрыл вкладку документа в окне. */
  closeDocument(id: unknown): Promise<Reply> {
    return this.act(id, tr('electron.request.noDocumentId'), (kernel, docId) => kernel.closeDocument(docId));
  }

  /** Ответ человека из окна. */
  answerDialog(arg: unknown): Reply {
    if (!isRecord(arg) || typeof arg.id !== 'number' || (arg.choice !== undefined && typeof arg.choice !== 'string')) return { error: tr('electron.request.dialogAnswerShape') };
    if (!this.kernel) return { error: tr('electron.request.noKernel') };
    try {
      this.kernel.answerDialog(arg.id, arg.choice);
      return {};
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  /** Окно не пустило вид на чужой адрес. */
  viewDenied(pluginId: string, url: string): void {
    this.kernel?.viewDenied(pluginId, url);
  }

  /** CSP отклонила запрос или стиль на странице вида: запись в журнал плагина (#160); плагин - из адреса фрейма, аргументы от вида - не строки игнорируются. */
  cspDeniedFrom(pluginId: string, directive: unknown, blocked: unknown): void {
    if (typeof directive !== 'string' || typeof blocked !== 'string') return;
    this.kernel?.viewCspDenied(pluginId, violationMessage({ violatedDirective: directive, blockedURI: blocked }));
  }

  /** Есть ли у плагина вида поставщик контракта; права те же, что у главной части: только requires и optional манифеста. */
  contractFor(pluginId: string, contract: unknown, major: unknown): Reply {
    if (typeof contract !== 'string' || typeof major !== 'number') return { error: tr('electron.request.contractShape') };
    if (!this.kernel) return { error: tr('electron.request.noKernel') };
    try {
      return { value: this.kernel.contracts.get(pluginId, contract, major) !== undefined };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  /** Метод контракта из вида: вызов идёт от имени плагина вида, аргументы и ответ - данные. */
  async callFor(pluginId: string, contract: unknown, major: unknown, method: unknown, args: unknown): Promise<Reply> {
    if (typeof contract !== 'string' || typeof major !== 'number' || typeof method !== 'string' || !Array.isArray(args)) return { error: tr('electron.request.contractCallShape') };
    if (!this.kernel) return { error: tr('electron.request.noKernel') };
    try {
      const value = await this.kernel.callAs(pluginId, contract, major, method, args);
      return value === undefined ? {} : { value };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  snapshot(): PluginsSnapshot {
    const kernel = this.kernel;
    const manifests = new Map(kernel?.manifests.map((m) => [m.id, m]));
    const kept = kernel?.keptPty() ?? [];
    const plugins: PluginRow[] = pluginStatuses(this.entries.map((e) => e.entry)).map((s) => {
      const manifest = manifests.get(s.id);
      const host = s.state === 'disabled' ? undefined : kernel?.hostOf(s.id);
      const pid = host !== undefined && s.state === 'active' ? this.pidOf?.(host) : undefined;
      const commands = Object.entries(manifest?.commands ?? {})
        .filter(([, spec]) => spec.args.every((a) => a.optional))
        .map(([name]) => name);
      const origin = this.origins.get(s.id);
      const previous = this.diagnostics?.previousFailures().get(s.id);
      const group = this.views.has(s.id) ? kernel?.groupOf(s.id) : undefined;
      const isolated = this.entries.findLast(({ entry }) => entry.kind === 'group-isolated' && entry.pluginId === s.id)?.entry;
      return {
        id: s.id,
        ...(origin !== undefined && { origin }),
        state: s.state,
        // В безопасном режиме кнопка остаётся: её отказ объясняет, почему плагин не работает.
        revivable: (s.revivable || s.cause?.kind === 'safe-mode') && kernel !== undefined,
        unloaded: s.cause?.kind === 'unloaded' && s.cause.by === s.id,
        commands,
        permissions: manifest ? [...describePermissions(manifest.permissions), ...describeOpenCommands(manifest.commands)] : [],
        ...(manifest && { version: manifest.version }),
        ...(manifest?.ui?.overlay !== undefined && this.views.has(s.id) && group !== undefined && { overlay: viewUrl(group, s.id, 'overlay') }),
        ...(group !== undefined && { group }),
        ...(isolated && { groupWarning: describeEntry(isolated) }),
        ...(host !== undefined && { host }),
        ...(pid !== undefined && { pid }),
        ...(s.isolation !== undefined && { isolation: s.isolation }),
        ...(s.cause && s.state !== 'active' && { reason: describeEntry(s.cause) }),
        ...(previous !== undefined && { previousFailure: { at: previous.at, text: previous.text } }),
        ...(kept.some((p) => p.pluginId === s.id) && {
          kept: kept
            .filter((p) => p.pluginId === s.id)
            .map((p) => ({ id: p.id, pid: p.pid, command: [p.program, ...p.args].join(' '), keptAt: p.keptAt, ...(p.exit && { exitCode: p.exit.code }) })),
        }),
      };
    });
    // Адрес вида решает метка раскладки ядра: у не включённого в настройках плагина вида нет, у снятого окно рисует заглушку на том же месте.
    const layout: LayoutRow[] = (kernel?.layout ?? []).map((e) => {
      const group = e.kind === 'view' && e.mark !== 'not-enabled' && this.views.has(e.pluginId) ? kernel?.groupOf(e.pluginId) : undefined;
      return { ...e, ...(group !== undefined && { url: viewUrl(group, e.pluginId, e.name) }) };
    });
    const keys: KeyRow[] = (kernel?.keybindings ?? []).map((k) => ({
      key: k.key,
      command: k.command,
      pluginId: k.pluginId,
      live: kernel?.keybinding(k.key) !== undefined,
      shadowed: k.shadowed,
    }));
    const journal: PluginJournalLine[] = this.entries.map(({ at, entry }) => ({
      at,
      subject: entry.pluginId ?? (entry.kind === 'key-ignored' ? tr('electron.journal.keys') : entry.kind === 'trace-args' ? tr('electron.journal.trace') : entry.kind === 'delivery-failed' ? tr('electron.journal.delivery') : tr('electron.journal.host', { hostId: entry.hostId })),
      // Задетые потребители тоже: в журнале плагина видно, что его поставщик пропадал.
      plugins: [...new Set([...entryPlugins(entry), ...('affects' in entry ? entry.affects : [])])],
      text: describeEntry(entry),
      level: entryLevel(entry),
    }));
    return {
      phase: this.phase,
      safeMode: this.safeMode,
      userPlugins: this.userPlugins,
      traceArgs: this.traceArgs,
      ...(this.error !== undefined && { error: this.error }),
      problems: [...this.problems],
      plugins,
      layout,
      keys,
      feed: [...this.feed],
      journal,
      ...(this.diagnostics !== undefined && { diagnostics: this.diagnosticsStatus(this.diagnostics) }),
      ...(this.resources !== undefined && { resources: this.resources }),
      canHang: process.platform !== 'win32' && this.pidOf !== undefined,
      window: kernel?.window ?? { title: '', queued: 0, locks: [] },
      documents: kernel?.documents ?? [],
      workspace: this.workspace,
    };
  }

  private diagnosticsStatus(diagnostics: Diagnostics): DiagnosticsStatus {
    const info = diagnostics.stored();
    return {
      files: info.files,
      bytes: info.bytes,
      ...(info.since !== undefined && { since: info.since }),
      ...(info.previousRunAt !== undefined && { previousRunAt: info.previousRunAt }),
      ...(info.problem !== undefined && { problem: info.problem }),
    };
  }

  /**
   * Выгрузка диагностики одним текстовым файлом (FR-CH-4015): путь называет окно (человек выбрал его в диалоге), файл остаётся там, где его положили, ядро его никуда не отправляет
   * (FR-CH-4016). Ядро не запустилось - выгрузка всё равно есть: записей запуска и прошлых запусков хватает, чтобы сказать, почему.
   */
  async exportDiagnostics(file: unknown): Promise<Reply> {
    if (typeof file !== 'string' || file === '') return { error: tr('electron.export.noPath') };
    if (!this.diagnostics) return { error: tr('electron.export.disabled') };
    try {
      const text = this.diagnostics.export({
        ...(this.versions?.app !== undefined && { app: this.versions.app }),
        ...(this.versions?.core !== undefined && { core: this.versions.core }),
        ...(this.kernel !== undefined && { kernel: this.kernel }),
      });
      await fs.promises.writeFile(file, text, { mode: 0o600 });
      const done: DiagnosticsExport = { file, bytes: Buffer.byteLength(text) };
      return { value: done };
    } catch (error) {
      return { error: tr('electron.export.failed', { error: errorMessage(error) }) };
    }
  }

  /** Где сейчас фокус ввода, по сообщениям страниц: `before-input-event` DOM не видит, а решать надо синхронно. */
  #focus: NonNullable<KeyPress['focus']> = 'other';

  setInputFocus(kind: unknown): void {
    if (kind === 'text' || kind === 'terminal' || kind === 'other') this.#focus = kind;
  }

  /** Окно сообщает, виден ли вид плагина (`when.visible` у динамических сочетаний: плагин виден, пока виден хоть один вид); плагина или вида нет или ядро не запущено - молча. */
  setViewVisible(pluginId: string, visible: boolean, view?: string): void {
    if (view !== undefined) {
      if (visible) this.visibleViews.add(`${pluginId}\0${view}`);
      else this.visibleViews.delete(`${pluginId}\0${view}`);
    }
    try {
      this.kernel?.setViewVisible(pluginId, visible, view);
    } catch {
      // Вид, которого ядро не знает, сочетаниям не нужен.
    }
  }

  /** Синхронно, иначе `preventDefault` в `before-input-event` опоздает: сочетание активного плагина страница не получает. */
  press(input: KeyInput, repeat = false): boolean {
    const key = keyOfInput(input);
    const kernel = this.kernel;
    const binding = key === undefined ? undefined : kernel?.keybinding(key, { repeat, focus: this.#focus });
    // Акселератор меню обрабатывает меню ОС, ядру его не отнять.
    if (!binding || binding.pluginId === MENU_OWNER) return false;
    this.say({ kind: 'key', subject: binding.key, text: `→ ${binding.command} (${binding.pluginId})` });
    if (binding.pluginId === WINDOW_OWNER) this.events.windowCommand?.(binding.command);
    else void this.run(binding.command, binding.args);
    return true;
  }

  /** `onBehalfOf` - плагин, от имени которого зовёт его вид: ядро исполняет только его команду, даже если то же имя объявил другой плагин. */
  run(command: unknown, args: readonly unknown[] = [], onBehalfOf?: string): Promise<Reply> {
    return this.act(command, tr('electron.request.noCommandName'), async (kernel, name) => {
      try {
        return await (onBehalfOf === undefined ? kernel.run(name, ...args) : kernel.runOwn(onBehalfOf, name, ...args));
      } catch (error) {
        this.say({ kind: 'error', subject: name, text: errorMessage(error) });
        throw error;
      }
    });
  }

  /** Вместе с плагином уходят те, кто требует его через requires. */
  /** `keepPty` - ответ человека на вопрос о процессах плагина: оставить их ждать его возвращения. */
  disable(id: unknown, keepPty: unknown = false): Promise<Reply> {
    if (typeof id === 'string') this.microphone.close(id, 'unloaded');
    return this.act(id, tr('electron.request.noPluginId'), (kernel, pluginId) => kernel.disable(pluginId, { keepPty: keepPty === true }));
  }

  /** Что заберёт выключение: окно спрашивает человека, только если есть живые pty. */
  disablePreview(id: unknown): Promise<Reply> {
    return this.act(id, tr('electron.request.noPluginId'), async (kernel, pluginId) => kernel.disablePreview(pluginId));
  }

  /** Человек завершил оставленный процесс выключенного плагина или убрал завершившийся. */
  endKeptPty(id: unknown): Promise<Reply> {
    return this.act(id, tr('electron.request.noProcessId'), async (kernel, ptyId) => kernel.endKeptPty(ptyId));
  }

  /** «Загрузить» и «Включить снова» - одно действие ядра. */
  enable(id: unknown): Promise<Reply> {
    return this.act(id, tr('electron.request.noPluginId'), (kernel, pluginId) => kernel.enable(pluginId));
  }

  /** Для ядра это падение хоста: сторож перезапустит его. */
  crash(id: unknown): Promise<Reply> {
    return this.signal(id, 'SIGKILL');
  }

  /** Пинги остаются без ответа, сторож признаёт зависание и убивает хост. */
  hang(id: unknown): Promise<Reply> {
    if (process.platform === 'win32') return Promise.resolve({ error: tr('electron.process.windows') });
    return this.signal(id, 'SIGSTOP');
  }

  private signal(id: unknown, signal: NodeJS.Signals): Promise<Reply> {
    return this.act(id, tr('electron.request.noPluginId'), async (kernel, pluginId) => {
      const host = kernel.hostOf(pluginId);
      const pid = host === undefined ? undefined : this.pidOf?.(host);
      if (pid === undefined) throw new Error(tr('electron.process.noHost', { pluginId }));
      process.kill(pid, signal);
    });
  }

  private async act(value: unknown, missing: string, action: (kernel: Kernel, value: string) => Promise<unknown>): Promise<Reply> {
    if (typeof value !== 'string') return { error: missing };
    if (!this.kernel) return { error: tr('electron.request.noKernel') };
    try {
      const result = await action(this.kernel, value);
      return result === undefined ? {} : { value: result };
    } catch (error) {
      return { error: errorMessage(error) };
    } finally {
      this.changed();
    }
  }

  async unload(): Promise<void> {
    await this.kernel?.unload();
  }
}
