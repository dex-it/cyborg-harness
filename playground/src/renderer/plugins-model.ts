import type { DiagnosticsStatus, FeedLine, KeyRow, LayoutRow, PluginJournalLine, PluginRow, PluginsSnapshot, PluginState, ProcessUsage, Reply, ResourceUsage } from '@cyborg-harness/electron/window';

export const STATE_LABEL: Record<PluginState, string> = {
  active: 'Работает',
  waiting: 'Ждёт вызова',
  restarting: 'Перезапуск',
  stopped: 'Выключен',
  disabled: 'Не включён',
};

// Выключенные сверху: ради них окно и открывают.
const ORDER: Record<PluginState, number> = { stopped: 0, restarting: 1, active: 2, waiting: 3, disabled: 4 };

export function sortedPlugins(rows: readonly PluginRow[]): PluginRow[] {
  return [...rows].sort((a, b) => ORDER[a.state] - ORDER[b.state] || a.id.localeCompare(b.id));
}

/** Метка строки стороннего плагина: права словами рядом, но проверки кода на этапе 1 нет, поэтому это предупреждение, а не защита. */
export function originNote(row: PluginRow): string | undefined {
  if (row.origin !== 'user') return undefined;
  return 'сторонний плагин из каталога пользователя: код не проверен; права ниже - то, что он заявил, а не то, что ему можно. Что процессу плагина закрыто на самом деле, сказано в строке «Изоляция»';
}

/** Метка уровня изоляции в шапке строки (TR-24): «Изоляция 2 из 3»; нет, если запуск об изоляции не заявил. */
export function isolationLabel(row: PluginRow): string | undefined {
  return row.isolation === undefined ? undefined : `Изоляция ${String(row.isolation.level)} из 3`;
}

/**
 * Уровень изоляции словами (FR-CH-3021): что закрыто и что нет. Сеть без ограничителя названа прямо: уровни 0-2 не закрывают сокеты, плагин в них может открыть соединение мимо шлюза.
 */
export function isolationNote(row: PluginRow): string | undefined {
  const { isolation } = row;
  if (isolation === undefined) return undefined;
  return `Изоляция ${String(isolation.level)} из 3 (${isolation.network === 'open' ? 'сеть открыта' : 'сеть закрыта ограничителем ОС'}): ${isolation.reason}`;
}

/** Метка группы рендера: нужна, только когда плагин делит origin и процесс рендера с другими, то есть группа не его id. Сторонний всегда один (его группа - `solo_<id>`), метки у него нет. */
export function groupLabel(row: PluginRow): string | undefined {
  return row.group === undefined || row.group === row.id || row.origin === 'user' ? undefined : `группа ${row.group}`;
}

/** Предупреждение о группе: сторонний плагин просил общую группу, ядро дало ему свою (запись `group-isolated` словами). */
export function groupNote(row: PluginRow): string | undefined {
  return row.groupWarning;
}

/** Плашка над списком: каталог пользователя включён запуском, и всё, что в нём лежит, исполняется. */
export function userPluginsNotice(snapshot: PluginsSnapshot): string | undefined {
  return snapshot.userPlugins ? 'Запуск с --user-plugins: плагины из каталога пользователя загружаются, их код не проверен. Без флага они не читаются.' : undefined;
}

/** Плашка над списком: трасса пишет аргументы операций (K-33), в файле диагностики и выгрузке окажутся пути и данные человека. */
export function traceArgsNotice(snapshot: PluginsSnapshot): string | undefined {
  return snapshot.traceArgs
    ? 'Запуск с --trace-args: записи трассы несут аргументы операций (пути, имена, данные), значения секретов из хранилища вычеркнуты. Они попадают в файл диагностики и в её выгрузку: просмотрите выгрузку, прежде чем отправлять. Без флага аргументов в записях нет.'
    : undefined;
}

/** Что показать на месте вида: фрейм, фрейм под плашкой или заглушку. */
export function viewMode(row: PluginRow, entry: LayoutRow): 'frame' | 'restarting' | 'placeholder' | undefined {
  if (entry.url === undefined) return undefined;
  if (entry.mark !== undefined || row.state === 'stopped') return 'placeholder';
  return row.state === 'restarting' ? 'restarting' : 'frame';
}

export interface ViewSlot {
  /** Плагин и вид: у плагина их может быть несколько. */
  readonly key: string;
  readonly row: PluginRow;
  readonly entry: LayoutRow;
  readonly mode: NonNullable<ReturnType<typeof viewMode>>;
}

/** Виды раскладки в порядке ядра; документы, виды без адреса и плагины, которых нет в списке, окно не рисует. */
export function viewSlots(plugins: readonly PluginRow[], layout: readonly LayoutRow[]): ViewSlot[] {
  const rows = new Map(plugins.map((p) => [p.id, p]));
  return layout.flatMap((entry) => {
    const row = rows.get(entry.pluginId);
    const mode = row && entry.kind === 'view' ? viewMode(row, entry) : undefined;
    return row && mode ? [{ key: `${entry.pluginId}/${entry.name}`, row, entry, mode }] : [];
  });
}

export type Action = 'run' | 'disable' | 'enable' | 'crash' | 'hang' | 'journal';

export interface ActionButton {
  readonly action: Action;
  readonly label: string;
  /** Команда для `run`. */
  readonly command?: string;
  readonly primary?: boolean;
}

/** Кнопки строки плагина по его состоянию: у работающего - команды и то, чем его снять, у выключенного - чем вернуть. */
export function actionsFor(row: PluginRow, canHang: boolean): ActionButton[] {
  const journal: ActionButton = { action: 'journal', label: 'Журнал' };
  if (row.state === 'active') {
    const hosted = row.pid !== undefined;
    return [
      ...row.commands.map((command): ActionButton => ({ action: 'run', label: command, command })),
      { action: 'disable', label: 'Выгрузить' },
      ...(hosted ? [{ action: 'crash', label: 'Уронить хост' } as const] : []),
      ...(hosted && canHang ? [{ action: 'hang', label: 'Повесить хост' } as const] : []),
      journal,
    ];
  }
  // Команда будит ленивый плагин: ядро активирует его перед вызовом.
  if (row.state === 'waiting') return [...row.commands.map((command): ActionButton => ({ action: 'run', label: command, command })), { action: 'disable', label: 'Выгрузить' }, journal];
  if (row.state === 'stopped' && row.revivable) return [{ action: 'enable', label: row.unloaded ? 'Загрузить' : 'Включить снова', primary: true }, journal];
  return [journal];
}

/** Что будет с нажатием: ядро заберёт, окно получит, потому что владелец не работает. */
export function keyStatus(row: KeyRow): string {
  return row.live ? 'перехват' : `${row.pluginId} не работает - нажатие уйдёт в окно`;
}

export function conflictText(row: KeyRow): string | undefined {
  if (row.shadowed.length === 0) return undefined;
  return `конфликт: ${row.shadowed.map((s) => `${s.command} (${s.pluginId})`).join(', ')} не получает сочетание`;
}

/** Лента: строки ядра и нажатия, дошедшие до окна, по времени. */
export function mergeFeed(core: readonly FeedLine[], local: readonly FeedLine[]): FeedLine[] {
  return [...core, ...local].sort((a, b) => a.at - b.at);
}

export function journalFor(lines: readonly PluginJournalLine[], pluginId: string | null): PluginJournalLine[] {
  return pluginId === null ? [...lines] : lines.filter((line) => line.plugins.includes(pluginId));
}

/** Строка под заголовком: что с ядром и сколько плагинов не работает. */
export function summary(snapshot: PluginsSnapshot): string {
  if (snapshot.phase === 'no-workspace') return 'Воркспейс не открыт: выберите его в «Недавних» или кнопкой «Открыть…».';
  if (snapshot.phase === 'starting') return 'Ядро плагинов запускается…';
  if (snapshot.phase === 'failed') return `Ядро плагинов не запустилось: ${snapshot.error ?? 'причина неизвестна'}`;
  const enabled = snapshot.plugins.filter((p) => p.state !== 'disabled');
  if (snapshot.safeMode) return `Безопасный режим: включённых плагинов ${enabled.length}, их код не запускается.`;
  if (enabled.length === 0) return 'Включённых плагинов нет: список включённых - plugins.enabled в cyborg.json в папке настроек Cyborg.';
  const count = (state: PluginState) => enabled.filter((p) => p.state === state).length;
  const parts = [`работает: ${count('active')} из ${enabled.length}`];
  if (count('waiting')) parts.push(`ждут вызова: ${count('waiting')}`);
  if (count('restarting')) parts.push(`ждут перезапуска: ${count('restarting')}`);
  if (count('stopped')) parts.push(`выключено: ${count('stopped')}`);
  return parts.join(', ');
}

/** Причина сбоя плагина в прошлом запуске (FR-CH-4013): отдельно от причины текущего состояния, которая говорит о этом запуске. */
export function previousNote(row: PluginRow): string | undefined {
  return row.previousFailure === undefined ? undefined : `В прошлом запуске, ${stamp(row.previousFailure.at)}: ${row.previousFailure.text}`;
}

/** Строка о хранении диагностики: сколько на диске, с какого времени, прошлый запуск, отказ записи. Нет хранения - строки нет. */
export function diagnosticsLine(status: DiagnosticsStatus | undefined): string | undefined {
  if (status === undefined) return undefined;
  const kib = Math.max(1, Math.round(status.bytes / 1024));
  const parts = [`Диагностика: файлов ${String(status.files)}, ${String(kib)} КиБ`];
  if (status.since !== undefined) parts.push(`записи с ${stamp(status.since)}`);
  parts.push(status.previousRunAt === undefined ? 'прошлого запуска в файлах нет' : `прошлый запуск с ${stamp(status.previousRunAt)}`);
  if (status.problem !== undefined) parts.push(`запись в файл не удаётся (${status.problem}), записи держатся в памяти`);
  return parts.join('; ');
}

/** Итог кнопки «Выгрузить диагностику»: куда лёг файл либо причина отказа; отмена диалога - пустая строка. */
export function exportMessage(reply: Reply): string {
  if (reply.error !== undefined) return reply.error;
  const done = reply.value as { file?: unknown; bytes?: unknown } | undefined;
  return done === undefined || typeof done.file !== 'string' ? '' : `Выгрузка сохранена: ${done.file} (${String(done.bytes)} Б). Файл остаётся на этом компьютере, приложение его никуда не отправляет.`;
}

const MEASURE: Record<NonNullable<ProcessUsage['memory']>['measure'], string> = { pss: 'PSS', footprint: 'footprint', rss: 'RSS' };

const oneDecimal = (n: number) => n.toFixed(1).replace('.', ',');

export interface ResourceRow {
  readonly kind: 'host' | 'view';
  /** «хост c» или «вид»: чей это процесс. */
  readonly name: string;
  /** Плагины хоста или виды процесса рендера («плагин/вид»). */
  readonly members: string;
  readonly pid: number;
  readonly memory: string;
  readonly cpu: string;
}

function usageCells(usage: ProcessUsage): Pick<ResourceRow, 'pid' | 'memory' | 'cpu'> {
  return {
    pid: usage.pid,
    memory: usage.memory === undefined ? 'нет данных' : `${oneDecimal(usage.memory.kb / 1024)} МБ ${MEASURE[usage.memory.measure]}`,
    // Загрузка - разность двух замеров: у только что появившегося процесса её ещё нет.
    cpu: usage.cpu === undefined ? '-' : `${oneDecimal(usage.cpu)} %`,
  };
}

/** Строки вкладки «Ресурсы» (FR-CH-4017): сначала хосты по имени, потом процессы рендера по первому виду. */
export function resourceRows(usage: ResourceUsage | undefined): ResourceRow[] {
  if (usage === undefined) return [];
  const hosts = usage.hosts.map((h): ResourceRow => ({ kind: 'host', name: `хост ${h.host}`, members: h.plugins.join(', '), ...usageCells(h) }));
  const views = usage.views.map((v): ResourceRow => ({ kind: 'view', name: 'вид', members: v.views.map((x) => `${x.pluginId}/${x.view}`).sort().join(', '), ...usageCells(v) }));
  return [...hosts.sort((a, b) => a.name.localeCompare(b.name)), ...views.sort((a, b) => a.members.localeCompare(b.members))];
}

export function stamp(at: number): string {
  return new Date(at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function clock(at: number): string {
  return new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/**
 * Действие над воркспейсом («Открыть…», «в новом окне»): отказ главного процесса приходит ответом с `error`, сбой самого вызова - исключением.
 * Оба становятся текстом для окна, иначе кнопка молча не работает; успех и отмену диалога возвращает `undefined`.
 */
export async function workspaceActionError(label: string, call: () => Promise<Reply>): Promise<string | undefined> {
  try {
    const reply = await call();
    return reply.error === undefined ? undefined : `${label}: ${reply.error}`;
  } catch (error) {
    return `${label}: ${error instanceof Error ? error.message : String(error)}`;
  }
}
