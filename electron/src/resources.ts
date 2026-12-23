// Память и процессор хостов и видов (FR-CH-4017): замер с интервалом вне горячего пути, чтение асинхронное - главный процесс на нём не стоит.
// Linux - /proc, macOS - `ps` и `footprint`. Один читатель на все процессы: `app.getAppMetrics` не видит хосты сторонних плагинов (отдельный Node),
// а его память на Linux считает общие страницы в каждом процессе (docs/05-verification/spike-iframe-ui.md).
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import type { HostUsage, MemoryMeasure, ProcessUsage, ResourceUsage, ViewUsage } from './snapshot.ts';

/** Период замера. На macOS замер десятка процессов - два коротких запуска программ, около 0,1 с. */
export const RESOURCES_INTERVAL_MS = 5000;

/** Что прочитано о процессе: память и процессорное время с его запуска, мс. */
export interface ProcessReading {
  readonly memory?: { readonly kb: number; readonly measure: MemoryMeasure };
  readonly cpuMs?: number;
}

/** Процесса, которого не прочитать, в ответе нет; читатель не отклоняет промис. */
export type ReadProcesses = (pids: readonly number[]) => Promise<ReadonlyMap<number, ProcessReading>>;

/** Чьи процессы мерить: хосты с плагинами в них и процессы рендера с видами в них. */
export interface ResourceTargets {
  readonly hosts: readonly Pick<HostUsage, 'host' | 'pid' | 'plugins'>[];
  readonly views: readonly Pick<ViewUsage, 'pid' | 'views'>[];
}

/** USER_HZ: единица времени в /proc/<pid>/stat, 100 в секунду на всех архитектурах Electron. */
const TICK_MS = 10;

/** utime и stime из /proc/<pid>/stat: имя процесса в скобках может нести пробелы и скобки, поля считаются после последней. */
export function parseProcStatCpuMs(stat: string): number | undefined {
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ticks = Number(fields[11]) + Number(fields[12]);
  return Number.isFinite(ticks) ? ticks * TICK_MS : undefined;
}

/** Строки `ps -o pid=,rss=,time=` macOS: RSS в КиБ, время процессора «минуты:секунды.сотые». */
export function parsePs(output: string): Map<number, { readonly rssKb: number; readonly cpuMs: number }> {
  const found = new Map<number, { rssKb: number; cpuMs: number }>();
  for (const m of output.matchAll(/^\s*(\d+)\s+(\d+)\s+([\d:.]+)\s*$/gm)) {
    const seconds = (m[3] ?? '').split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
    found.set(Number(m[1]), { rssKb: Number(m[2]), cpuMs: Math.round(seconds * 1000) });
  }
  return found;
}

/** Заголовки разделов `footprint -f bytes -p …`: «имя [pid]: 64-bit    Footprint: N B». Итоговая строка без pid не берётся. */
export function parseFootprints(output: string): Map<number, number> {
  const found = new Map<number, number>();
  for (const m of output.matchAll(/\[(\d+)\]:[^\n]*?Footprint:\s+(\d+) B\b/g)) found.set(Number(m[1]), Math.round(Number(m[2]) / 1024));
  return found;
}

const output = (program: string, args: readonly string[]): Promise<string> =>
  new Promise((resolve) => {
    execFile(program, args, { encoding: 'utf8', timeout: 10_000 }, (error, stdout) => resolve(error ? '' : stdout));
  });

const text = (file: string): Promise<string> => fs.readFile(file, 'utf8').catch(() => '');

async function readLinux(pid: number): Promise<ProcessReading | undefined> {
  const cpuMs = parseProcStatCpuMs(await text(`/proc/${String(pid)}/stat`));
  const pss = /^Pss:\s+(\d+) kB/m.exec(await text(`/proc/${String(pid)}/smaps_rollup`))?.[1];
  // Процесс рендера в песочнице Chromium не отдаёт smaps даже своему пользователю: остаётся RSS из status.
  const rss = pss === undefined ? /^VmRSS:\s+(\d+) kB/m.exec(await text(`/proc/${String(pid)}/status`))?.[1] : undefined;
  const memory = pss !== undefined ? { kb: Number(pss), measure: 'pss' as const } : rss !== undefined ? { kb: Number(rss), measure: 'rss' as const } : undefined;
  return cpuMs === undefined && memory === undefined ? undefined : { ...(memory && { memory }), ...(cpuMs !== undefined && { cpuMs }) };
}

async function readDarwin(pids: readonly number[]): Promise<Map<number, ProcessReading>> {
  const [ps, footprint] = await Promise.all([
    output('ps', ['-o', 'pid=,rss=,time=', '-p', pids.join(',')]),
    output('footprint', ['--noCategories', '-f', 'bytes', ...pids.flatMap((pid) => ['-p', String(pid)])]),
  ]);
  const footprints = parseFootprints(footprint);
  return new Map(
    [...parsePs(ps)].map(([pid, { rssKb, cpuMs }]): [number, ProcessReading] => {
      const kb = footprints.get(pid);
      return [pid, { cpuMs, memory: kb === undefined ? { kb: rssKb, measure: 'rss' } : { kb, measure: 'footprint' } }];
    }),
  );
}

export const readProcesses: ReadProcesses = async (pids) => {
  if (pids.length === 0) return new Map();
  if (process.platform === 'darwin') return readDarwin(pids);
  if (process.platform !== 'linux') return new Map();
  const readings = await Promise.all(pids.map(async (pid) => [pid, await readLinux(pid)] as const));
  return new Map(readings.flatMap(([pid, reading]) => (reading ? [[pid, reading] as const] : [])));
};

export interface ResourceMonitorOptions {
  /** Спрашивается перед каждым замером: хосты и виды появляются и уходят. */
  readonly targets: () => ResourceTargets;
  readonly publish: (usage: ResourceUsage) => void;
  readonly interval?: number;
  readonly read?: ReadProcesses;
  /** Монотонные часы для загрузки процессора, мс. */
  readonly clock?: () => number;
}

/**
 * Замер по кругу: следующий начинается через интервал после конца предыдущего, поэтому замеры не накладываются. Загрузка процессора - процент одного ядра
 * за время между двумя замерами процесса. Возвращает остановку; таймер не держит процесс живым.
 */
export function monitorResources({ targets, publish, interval = RESOURCES_INTERVAL_MS, read = readProcesses, clock = () => performance.now() }: ResourceMonitorOptions): () => void {
  let previous = new Map<number, { readonly cpuMs: number; readonly at: number }>();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const sample = async (): Promise<void> => {
    const { hosts, views } = targets();
    const at = clock();
    const readings = await read([...new Set([...hosts, ...views].map((p) => p.pid))]);
    if (stopped) return;
    const next = new Map<number, { cpuMs: number; at: number }>();
    const usage = new Map<number, ProcessUsage>();
    for (const [pid, { memory, cpuMs }] of readings) {
      const before = previous.get(pid);
      // Отрицательный прирост - pid достался другому процессу.
      const cpu = cpuMs !== undefined && before && at > before.at && cpuMs >= before.cpuMs ? ((cpuMs - before.cpuMs) / (at - before.at)) * 100 : undefined;
      if (cpuMs !== undefined) next.set(pid, { cpuMs, at });
      usage.set(pid, { pid, ...(memory && { memory }), ...(cpu !== undefined && { cpu }) });
    }
    previous = next;
    const of = (pid: number): ProcessUsage => usage.get(pid) ?? { pid };
    publish({ at: Date.now(), hosts: hosts.map((h) => ({ ...h, ...of(h.pid) })), views: views.map((v) => ({ ...v, ...of(v.pid) })) });
  };
  const turn = (): void => {
    void sample()
      // Замер пропущен (окно закрывалось, пока спрашивали кадры): следующий будет через интервал.
      .catch(() => undefined)
      .finally(() => {
        if (!stopped) timer = setTimeout(turn, interval).unref();
      });
  };
  turn();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
