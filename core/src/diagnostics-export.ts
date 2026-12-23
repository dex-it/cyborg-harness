import { PLUGIN_API_VERSION } from './api-version.ts';
import type { StoredRecord } from './diagnostics-record.ts';
import type { ContractGraph } from './graph.ts';
import type { Kernel } from './kernel-types.ts';
import { describeEntry, entryLevel, pluginStatuses, type PluginState } from './status.ts';
import { msg, renderMessage, tr, type Message } from './messages.ts';

/*
 * Выгрузка диагностики (K-30, FR-CH-4015, 4016): один текстовый файл, читаемый без инструментов. Что в него входит: версии ядра и плагинов, их состояние на момент выгрузки,
 * граф контрактов и записи всех хранимых файлов по времени; запись трассы несёт номер цепочки. Значений секретов в записях нет (NFR-CH-4002), содержимого аргументов нет,
 * пока приложение не запущено с `--trace-args` (FR-CH-4004, K-33): тогда записи несут аргументы, и заголовок выгрузки об этом предупреждает. Предупреждение выводится из самих записей,
 * а не из флага этого запуска: аргументы прошлого запуска остаются в файлах, пока их не вытеснит ротация. Этот модуль ничего не читает из сети и никуда не пишет: файл на диск кладёт приложение, отправки нет.
 */

export interface ExportContext {
  /** Имя и версия приложения. */
  readonly app?: string;
  /** Версия пакета ядра. */
  readonly core?: string;
  /** Ядро этого запуска: манифесты дают версии плагинов, журнал - их состояние, `hostOf` - хост. Без него в выгрузке только записи. */
  readonly kernel?: Pick<Kernel, 'manifests' | 'journal' | 'hostOf'>;
}

export interface ExportInput {
  readonly now: number;
  /** Запуск, который выгружает. */
  readonly run: number;
  readonly records: readonly StoredRecord[];
  readonly files: readonly { readonly name: string; readonly bytes: number }[];
  /** Сколько записей ещё не в файле (отказ записи): они в выгрузке есть. */
  readonly unsaved: number;
  /** Строк, которые не разобрались, и файлов, которые не прочитались. */
  readonly unreadable: number;
  readonly graph: ContractGraph | undefined;
  readonly limits: { readonly files: number; readonly fileBytes: number; readonly keepBytes?: number };
  readonly problem?: string;
  readonly context: ExportContext;
}

const STATE: Record<PluginState, Message> = { active: msg('report.stateActive'), waiting: msg('report.stateWaiting'), restarting: msg('report.stateRestarting'), stopped: msg('report.stateStopped'), disabled: msg('report.stateDisabled') };

function iso(at: number): string {
  try {
    return new Date(at).toISOString();
  } catch {
    return String(at);
  }
}

/** Строка записи в одну строку файла: перевод строки внутри текста плагина заменён, иначе одна запись выглядела бы как несколько. */
const oneLine = (text: string): string => text.replace(/\r?\n/g, ' ⏎ ');

function describeRecord({ record }: StoredRecord): string {
  switch (record.src) {
    case 'run':
      return tr('report.appStart', { details: record.app === undefined ? '' : ` ${record.app}` });
    case 'journal': {
      const e = record.entry;
      const subject = e.pluginId ?? (e.kind === 'key-ignored' ? tr('report.keys') : e.kind === 'trace-args' ? tr('context.trace') : e.kind === 'delivery-failed' ? tr('report.delivery') : tr('report.host', { hostId: e.hostId }));
      return tr('report.journalEntry', { kind: entryLevel(e), subject, text: oneLine(describeEntry(e)) });
    }
    case 'log':
      return tr('report.logLine', { level: record.level, pluginId: record.pluginId, text: oneLine(record.text) });
    case 'oversize':
      return tr('report.oversizedRecord', { from: record.from, bytes: record.bytes });
    case 'trace': {
      const t = record.record;
      if (t.kind === 'stream') return tr('report.traceStream', { stream: t.stream, pluginId: t.pluginId, host: t.hostId === undefined ? '' : msg('report.traceHost', { hostId: t.hostId }), messages: t.messages, bytes: t.bytes, intervalMs: t.intervalMs });
      if (t.kind === 'exit') return tr('report.traceExit', { target: t.target, pluginId: t.pluginId, chain: t.chain === undefined ? '' : msg('report.traceChain', { chain: t.chain }), code: String(t.code), signal: t.signal === undefined ? '' : msg('report.traceSignal', { signal: t.signal }) });
      const result = t.outcome === 'ok' ? tr('report.traceOk') : tr('report.traceFailed', { code: t.code ?? '?', reason: t.reason === undefined ? '' : ` (${t.reason})` });
      return (
        tr('report.traceOperation', { id: t.id, chain: t.chain, caller: t.caller, target: t.target, value: t.callee === undefined ? '' : ` [${t.callee}]`, boundaries: t.boundaries.join(' ') }) +
        tr('report.traceFigures', { operation: t.right === undefined ? '' : msg('report.traceRight', { right: t.right }), durationMs: t.durationMs, argsBytes: t.argsBytes, resultBytes: t.resultBytes, result }) +
        (t.args === undefined ? '' : tr('report.traceArgs', { args: oneLine(t.args) }))
      );
    }
  }
}

function plugins(kernel: NonNullable<ExportContext['kernel']>): string[] {
  const states = new Map(pluginStatuses(kernel.journal).map((s) => [s.id, s]));
  const lines = [...kernel.manifests]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((m) => {
      const s = states.get(m.id);
      const host = s && s.state !== 'disabled' ? kernel.hostOf(m.id) : undefined;
      const why = s?.cause && s.state !== 'active' ? `: ${oneLine(describeEntry(s.cause))}` : '';
      return `  ${m.id} ${m.version} - ${s ? renderMessage(STATE[s.state]) : tr('report.noState')}${host === undefined ? '' : tr('report.isolationHost', { host })}${why}`;
    });
  return lines.length === 0 ? [tr('report.noPlugins')] : lines;
}

function graph(g: ContractGraph): string[] {
  const out = [tr('report.activationOrder', { order: g.order.join(', ') || msg('report.empty') })];
  const bound = [...g.bindings].flatMap(([consumer, byContract]) => [...byContract].map(([contract, provider]) => `${consumer} <- ${contract}: ${provider}`));
  out.push(tr('report.bindings', { bindings: bound.length === 0 ? msg('report.none') : '' }).trimEnd(), ...bound.map((b) => `    ${b}`));
  for (const [id, reasons] of g.rejected) out.push(tr('report.rejected', { id, reasons: oneLine(describeEntry({ pluginId: id, kind: 'rejected', reasons })) }));
  return out;
}

export function formatExport(input: ExportInput): string {
  const { context, records } = input;
  const sorted = [...records].sort((a, b) => a.record.at - b.record.at);
  const runs = [...new Set(records.map((r) => r.run).concat(input.run))].sort((a, b) => a - b);
  const tag = (run: number) => tr('report.run', { run: runs.indexOf(run) + 1 });
  const earliest = sorted[0]?.record.at;
  const withArgs = records.some(({ record }) => (record.src === 'trace' && record.record.kind === 'operation' && record.record.args !== undefined) || (record.src === 'journal' && record.entry.kind === 'trace-args'));
  const kib = (n: number) => tr('report.kib', { size: Math.round(n / 1024) });
  const out: string[] = [
    tr('report.title'),
    tr('report.exported', { now: iso(input.now) }),
    ...(context.app === undefined ? [] : [tr('report.app', { app: context.app })]),
    tr('report.kernel', { packageNote: context.core === undefined ? '' : msg('report.kernelPackage', { core: context.core }), pluginApiVersion: PLUGIN_API_VERSION }),
    tr('report.totals', { recordsCount: records.length, earliest: earliest === undefined ? msg('report.none') : iso(earliest), filesCount: input.files.length, names: kib(input.files.reduce((n, f) => n + f.bytes, 0)) }),
    tr('report.retention', { files: input.limits.files, fileBytes: kib(input.limits.fileBytes), journalNote: input.limits.keepBytes === undefined ? '' : msg('report.retentionFailures', { keepBytes: kib(input.limits.keepBytes) }) }),
    tr('report.runs', { runs: runs.map((run) => tr('report.runLine', { started: tag(run), runId: iso(run), current: run === input.run ? msg('report.runCurrent') : '' })).join('; ') }),
    ...(input.unsaved > 0 ? [tr('report.unsaved', { unsaved: input.unsaved, problem: input.problem === undefined ? '' : `: ${input.problem}` })] : []),
    ...(input.unreadable > 0 ? [tr('report.unreadable', { unreadable: input.unreadable })] : []),
    ...(withArgs
      ? [
          tr('report.argsWarning'),
        ]
      : [tr('report.noContents')]),
    '',
  ];
  if (context.kernel) out.push(tr('report.pluginsHeader'), ...plugins(context.kernel), '');
  if (input.graph) out.push(tr('report.graphHeader'), ...graph(input.graph), '');
  out.push(tr('report.entriesHeader'));
  for (const stored of sorted) {
    let text: string;
    try {
      text = describeRecord(stored);
    } catch {
      // Файл могли править руками: запись с неожиданной формой не должна ломать выгрузку целиком.
      text = tr('report.unreadableRecord');
    }
    out.push(`${iso(stored.record.at)} ${tag(stored.run)} ${text}`);
  }
  return `${out.join('\n')}\n`;
}
