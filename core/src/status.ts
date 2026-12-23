import type { SectionResult } from './config.ts';
import type { Rejection } from './graph.ts';
import { DENIED_WINDOW_MS, DEPRECATED_WINDOW_MS, PTY_HOST_ID } from './journal.ts';
import { LEVEL_TITLES, type IsolationLevel } from './isolation.ts';
import type { JournalEntry } from './kernel-types.ts';
import { msg, tr, type Message } from './messages.ts';

/** Что показать на месте плагина: работает, ждёт перезапуска хоста, выключен (сбоем или человеком) или не включён в настройках. */
export type PluginState = 'active' | 'waiting' | 'restarting' | 'stopped' | 'disabled';

/** Уровень изоляции процесса плагина для окна «Плагины Cyborg» (TR-24): число 0-3, причина словами, закрыта ли сеть. */
export interface PluginIsolation {
  readonly level: IsolationLevel;
  readonly reason: string;
  readonly reasonMessage?: Message;
  /** `open` - соединение мимо `ctx.os.net` плагин открыть может. */
  readonly network: 'open' | 'closed';
}

export interface PluginStatus {
  readonly id: string;
  readonly state: PluginState;
  /** Как изолирован процесс плагина; нет, если запуск об изоляции ничего не заявил или плагин не прошёл проверку запретов (`sandbox-ineffective`). */
  readonly isolation?: PluginIsolation;
  /** Запись журнала, которая привела к состоянию. */
  readonly cause?: JournalEntry;
  /** «Включить снова» имеет смысл: причина в работе плагина, а не в манифесте или настройках. */
  readonly revivable: boolean;
}

/**
 * Какие виды записей журнала - события жизненного цикла плагина (загружен, пропущен, снят, упал), а какие о его работе ничего не говорят: конфликт сочетаний, отказ шлюза,
 * вызов устаревшего члена, удержанное хостом отклонение, завершённый по сроку pty, выбор хоста и группы. Вторые приходят в любой момент, в том числе после снятия плагина, и не должны
 * перекрывать запись жизненного цикла: по последней из них `pluginStatuses` показывает состояние, а `enable` поставщика решает, поднимать ли зависимого.
 * Таблица полная по типу: новый вид записи без пометки компилятор не пропустит.
 */
const LIFECYCLE: Record<JournalEntry['kind'], boolean> = {
  invalid: true,
  disabled: true,
  'not-found': true,
  rejected: true,
  'safe-mode': true,
  skipped: true,
  config: true,
  state: true,
  failed: true,
  activated: true,
  deactivated: true,
  revived: true,
  waiting: true,
  unloaded: true,
  uninstalled: true,
  'switched-off': true,
  'host-down': true,
  'host-restart': true,
  'host-abandoned': true,
  'key-conflict': false,
  'key-ignored': false,
  'trace-args': false,
  'menu-source': false,
  denied: false,
  'confirmed-write': false,
  'deprecated-call': false,
  'unhandled-rejection': false,
  'pty-expired': false,
  'host-isolated': false,
  'group-isolated': false,
  'host-own-grouped': false,
  'third-party': false,
  isolation: false,
  'sandbox-ineffective': true,
  'integrity-failed': true,
  'delivery-failed': false,
  'log-summary': false,
};

/** Запись о жизненном цикле плагина (таблица `LIFECYCLE`). */
export const isLifecycleEntry = (entry: JournalEntry): boolean => LIFECYCLE[entry.kind];

const REVIVABLE = new Set<JournalEntry['kind']>(['switched-off', 'failed', 'skipped', 'host-abandoned', 'integrity-failed', 'sandbox-ineffective']);

/** Плагины, которых касается запись: свой id или перечень у записей хоста; у вызова устаревшего члена ещё и поставщик, чтобы он видел своих вызывающих. */
export function entryPlugins(entry: JournalEntry): readonly string[] {
  if (entry.kind === 'deprecated-call') return [entry.pluginId, entry.provider];
  if (entry.pluginId !== undefined) return [entry.pluginId];
  if (entry.kind === 'key-ignored' || entry.kind === 'trace-args' || entry.kind === 'delivery-failed') return [];
  return entry.kind === 'host-down' ? [...new Set([...entry.plugins, ...entry.culprits])] : entry.plugins;
}

/** Состояние каждого плагина по журналу, в порядке первого упоминания. */
export function pluginStatuses(journal: readonly JournalEntry[]): PluginStatus[] {
  const states = new Map<string, PluginStatus>();
  const isolations = new Map<string, PluginIsolation>();
  const revivable = (id: string, cause: JournalEntry) => REVIVABLE.has(cause.kind) || (cause.kind === 'unloaded' && cause.by === id);
  const set = (id: string, state: PluginState, cause: JournalEntry) => states.set(id, { id, state, cause, revivable: state === 'stopped' && revivable(id, cause) });
  for (const entry of journal) {
    if (entry.kind === 'isolation') isolations.set(entry.pluginId, { level: entry.level, reason: entry.reason, ...(entry.reasonMessage && { reasonMessage: entry.reasonMessage }), network: entry.network });
    // Заявленная изоляция не подтвердилась: прежняя запись о ней больше не верна.
    if (entry.kind === 'sandbox-ineffective') isolations.delete(entry.pluginId);
    if (!isLifecycleEntry(entry)) continue;
    for (const id of entryPlugins(entry)) {
      switch (entry.kind) {
        case 'activated':
          set(id, 'active', entry);
          break;
        case 'waiting':
          set(id, 'waiting', entry);
          break;
        case 'disabled':
          set(id, 'disabled', entry);
          break;
        case 'host-down':
        case 'revived':
          set(id, 'restarting', entry);
          break;
        case 'host-restart':
          // Причиной остаётся падение: «перезапуск» без «почему» человеку ничего не говорит.
          if (states.get(id)?.state !== 'restarting') set(id, 'restarting', entry);
          break;
        default:
          set(id, 'stopped', entry);
      }
    }
  }
  return [...states.values()].map((status) => {
    const isolation = isolations.get(status.id);
    return isolation === undefined ? status : { ...status, isolation };
  });
}

/** Уровень изоляции словами для окна и журнала: «уровень 2 из 3 (запреты Node, сеть открыта): причина». */
export const describeIsolation = (isolation: PluginIsolation): string => tr('status.isolation', { level: isolation.level, levelTitles: LEVEL_TITLES[isolation.level], reason: isolation.reason });

function rejection(r: Rejection): string {
  switch (r.kind) {
    case 'duplicate':
      return tr('status.duplicateId');
    case 'engines':
      return tr('status.apiMismatch', { range: r.range, api: r.api });
    case 'missing':
      return tr('status.missingProvider', { contract: r.contract, range: r.range });
    case 'ambiguous':
      return tr('status.ambiguousProviders', { contract: r.contract, providers: r.providers.join(', ') });
    case 'cycle':
      return tr('status.cycle', { members: r.members.join(' → ') });
    case 'command':
      return tr('status.commandClash', { command: r.command, with: list(r.with) });
    case 'reserved':
      return r.what === 'id'
        ? tr('status.reservedId', { name: r.name, prefix: r.prefix })
        : tr('status.reservedContract', { name: r.name, prefix: r.prefix });
    case 'delivery-only':
      return tr('status.deliveryOnlyRight', { right: r.right });
  }
}

function section(kind: 'config' | 'state', r: SectionResult): string {
  const name = kind === 'config' ? tr('status.config') : tr('status.state');
  switch (r.status) {
    case 'newer':
      return tr('status.sectionNewer', { name, layer: r.layer, found: r.found, known: r.expected });
    case 'migrate-error':
      return tr('status.sectionMigrateError', { name, layer: r.layer, from: r.from, error: r.error });
    case 'invalid':
      return tr('status.sectionInvalid', { name, errors: r.errors.join('; ') });
    case 'ok':
      return tr('status.sectionOk', { name });
  }
}

const list = (ids: readonly string[]) => ids.join(', ');

/** Запись журнала словами для человека. */
export function describeEntry(e: JournalEntry): string {
  switch (e.kind) {
    case 'invalid':
      return tr('status.manifestErrors', { errors: e.errors.join('; ') });
    case 'disabled':
      return tr('status.disabled');
    case 'not-found':
      return tr('status.notFound');
    case 'rejected':
      return e.reasons.map(rejection).join('; ');
    case 'safe-mode':
      return tr('status.safeMode');
    case 'skipped':
      return tr('status.skipped', { reason: e.reason });
    case 'config':
    case 'state':
      return section(e.kind, e.result);
    case 'failed':
      return tr('status.failed', { hostId: e.hostId, error: e.error });
    case 'activated':
      return tr('status.activated', { hostId: e.hostId, ms: Math.round(e.ms) });
    case 'deactivated':
      return e.error ? tr('status.deactivatedWithError', { error: e.error }) : tr('status.deactivated');
    case 'waiting':
      return tr('status.waiting');
    case 'revived':
      return tr('status.revived');
    case 'denied': {
      const source = e.reason === 'window' ? tr('status.deniedWindow') : e.reason === 'command-callers' ? tr('status.deniedCommand') : e.reason === 'csp' ? tr('status.deniedCsp') : e.reason === 'bundled-only' ? tr('status.deniedContract') : tr('status.deniedOs');
      const what = `${source}: ${e.detail}`;
      return e.repeats ? tr('status.repeated', { entry: what, repeats: e.repeats, deniedWindowMs: DENIED_WINDOW_MS / 1000 }) : what;
    }
    case 'confirmed-write': {
      const outcome = { written: tr('status.writeConfirmed'), declined: tr('status.writeDeclined'), link: tr('status.writeSymlink'), 'no-dialog': tr('status.writeAskFailed'), unloaded: tr('status.writeUnloaded') }[e.result];
      return tr('status.write', { path: e.path, bytes: e.bytes, outcome });
    }
    case 'deprecated-call': {
      const what = tr('status.deprecatedCall', { pluginId: e.pluginId, contract: e.contract, member: e.member, provider: e.provider });
      return e.repeats ? tr('status.repeated', { entry: what, repeats: e.repeats, deniedWindowMs: DEPRECATED_WINDOW_MS / 1000 }) : what;
    }
    case 'pty-expired':
      return tr('status.ptyExpired', { id: e.id, program: e.program, graceMs: e.graceMs / 1000 });
    case 'unloaded': {
      const base = e.by === e.pluginId ? tr('status.unloaded') : tr('status.unloadedWith', { by: e.by });
      const what = e.keptPty ? tr('status.keptPty', { base, keptPty: e.keptPty }) : base;
      return e.error ? tr('status.deactivateError', { unloaded: what, error: e.error }) : what;
    }
    case 'uninstalled':
      return tr('status.uninstalled', { erased: list(e.erased) || msg('lifecycle.nothing'), left: list(e.left) }) + (e.error ? tr('status.uninstallError', { error: e.error }) : '');
    case 'key-conflict':
      return tr('status.keyConflict', { key: e.key, command: e.command, winner: e.winner, winner2: e.winner });
    case 'key-ignored':
      return tr('status.keyIgnored', { key: e.key, command: String(e.command), reason: e.reason });
    case 'trace-args':
      return tr('status.traceArgs', { limit: e.limit });
    case 'menu-source':
      return tr('status.menuSource', { item: e.item, field: e.field, error: e.error });
    case 'host-isolated':
      return tr('status.hostIsolated', { group: e.group, hostId: e.hostId });
    case 'group-isolated':
      return tr('status.groupIsolated', { group: e.group, renderGroup: e.renderGroup });
    case 'third-party':
      return tr('status.thirdParty');
    case 'isolation':
      return describeIsolation(e);
    case 'sandbox-ineffective':
      return tr('status.sandboxIneffective', { level: e.level, reasons: e.reasons.join('; ') });
    case 'integrity-failed':
      return e.mode === 'enforce' ? tr('status.integritySkipped', { reason: e.reason }) : tr('status.integrityWarned', { reason: e.reason });
    case 'delivery-failed':
      return tr('status.deliveryFailed', { subject: e.mode === 'enforce' ? msg('status.deliveryEnforce') : msg('status.deliveryWarn'), reasons: e.reasons.join('; ') });
    case 'unhandled-rejection':
      return tr('status.unhandledRejection', { error: e.error });
    case 'host-own-grouped':
      return tr('status.hostOwnGrouped', { group: e.group, neighbours: list(e.neighbours) });
    case 'log-summary':
      return tr('log.overLimit', { skipped: e.skipped, errors: e.errors }) + (e.lastError === undefined ? '' : tr('log.lastError', { last: e.lastError }));
    case 'switched-off':
      if (e.reason === 'log-flood') return tr('status.logFlood') + (e.affects.length ? tr('status.logFloodAffects', { affects: list(e.affects) }) : '');
      return tr('status.switchedOff', { strikes: e.strikes }) + (e.affects.length ? tr('status.logFloodAffects', { affects: list(e.affects) }) : '');
    case 'host-down': {
      const what = e.reason === 'hang' ? tr('hostPool.hang') : tr('hostPool.crash');
      if (e.hostId === PTY_HOST_ID) return tr('status.ptyHostDown', { failure: what, lost: e.lostPtys?.length ? msg('status.ptyLost', { lostPtys: list(e.lostPtys) }) : '' });
      const blame = e.culprits.length ? tr('status.culprits', { culprits: list(e.culprits) }) : tr('status.noCulprit');
      return tr('status.hostDown', { hostId: e.hostId, failure: what, blame, plugins: list(e.plugins) || msg('status.nobody') }) + (e.affects.length ? tr('status.affected', { affects: list(e.affects) }) : '');
    }
    case 'host-restart':
      return e.hostId === PTY_HOST_ID ? tr('status.ptyHostRestarted') : tr('status.hostRestart', { hostId: e.hostId, plugins: list(e.plugins) });
    case 'host-abandoned':
      if (e.hostId === PTY_HOST_ID) return tr('status.ptyHostAbandoned', { failures: e.failures });
      return tr('status.hostAbandoned', { hostId: e.hostId, failures: e.failures, plugins: list(e.plugins) || msg('status.nobody') });
  }
}

/** Ошибка или предупреждение - то, что человеку стоит заметить в журнале. */
export function entryLevel(e: JournalEntry): 'info' | 'warn' | 'error' {
  switch (e.kind) {
    // Уровень изоляции (`isolation`) - сведение, а не сбой: что он низкий у стороннего плагина, говорит его текст и запись third-party.
    case 'activated':
    case 'waiting':
    case 'disabled':
    case 'revived':
    case 'host-restart':
    case 'isolation':
      return 'info';
    case 'unloaded':
      return e.error ? 'warn' : 'info';
    case 'uninstalled':
      return e.error ? 'error' : 'info';
    case 'key-conflict':
    case 'key-ignored':
    case 'trace-args':
    case 'menu-source':
    case 'denied':
    case 'deprecated-call':
    case 'pty-expired':
    case 'log-summary':
      return 'warn';
    case 'deactivated':
      return e.error ? 'warn' : 'info';
    case 'integrity-failed':
    case 'delivery-failed':
      return e.mode === 'enforce' ? 'error' : 'warn';

    case 'config':
    case 'state':
      return e.result.status === 'ok' ? 'info' : 'error';
    case 'safe-mode':
    case 'skipped':
    case 'unhandled-rejection':
    case 'host-down':
    case 'host-isolated':
    case 'group-isolated':
    case 'host-own-grouped':
    case 'third-party':
      return 'warn';
    default:
      return 'error';
  }
}
