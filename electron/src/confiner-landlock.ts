import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import type { Message } from '@cyborg-harness/core/window';
import { confined, refused, type ConfinePolicy, type ConfinerLauncher, type ConfinerStatus } from './confiner.ts';
import { msg } from './messages.ts';

// TR-22b (ADR-CH-0019, п. 6): Linux. Запускатель `cyborg-confine` (electron/native/cyborg-confine.c, около 300 строк C без зависимостей) накладывает no_new_privs, Landlock по версии ABI
// ядра и seccomp, затем запускает Node. Вариант выбран из решения исследования (5.13): маленький запускатель вместо аддона (аддон под `--permission` запрещён самому хосту и нужен
// был бы в процессе ядра) и вместо bubblewrap (user namespaces Ubuntu 24.04 ограничивает AppArmor).

/** Что запускатель сообщил о ядре (`cyborg-confine --probe`). */
export interface LandlockProbe {
  readonly abi: number;
  readonly seccomp: boolean;
  readonly arch: string;
  readonly kernel: string;
}

/** Что хост читает всегда: загрузчик и системные библиотеки (их также исполняет ядро при запуске), конфигурация OpenSSL (Node читает её при старте), сведения о процессоре и cgroup. */
const SYSTEM_EXEC: readonly string[] = ['/lib', '/lib64', '/usr/lib', '/usr/lib64'];
const SYSTEM_READ: readonly string[] = ['/etc/ld.so.cache', '/etc/ssl/openssl.cnf', '/usr/local/ssl/openssl.cnf', '/proc/self', '/sys/devices/system/cpu', '/sys/fs/cgroup'];

export function parseProbe(text: string): LandlockProbe | undefined {
  try {
    const raw = JSON.parse(text) as Partial<LandlockProbe>;
    if (typeof raw.abi !== 'number' || typeof raw.seccomp !== 'boolean' || typeof raw.arch !== 'string' || typeof raw.kernel !== 'string') return undefined;
    return { abi: raw.abi, seccomp: raw.seccomp, arch: raw.arch, kernel: raw.kernel };
  } catch {
    return undefined;
  }
}

/** Что запускатель закроет на этом ядре, словами. Слои, которых ядро не даёт, названы: человек читает это в окне. */
export function describeProbe(probe: LandlockProbe): ConfinerStatus {
  if (!probe.seccomp) return refused(msg('electron.confiner.noSeccomp', { kernel: probe.kernel, arch: probe.arch }));
  const net = msg('electron.confiner.netClosed');
  if (probe.abi < 1) return confined(false, msg('electron.confiner.noLandlock', { net, kernel: probe.kernel }));
  const layers = [
    probe.abi >= 4 ? msg('electron.confiner.tcpClosed') : msg('electron.confiner.noTcpRules'),
    probe.abi >= 6 ? msg('electron.confiner.scopesClosed') : undefined,
  ].filter((x): x is Message => x !== undefined);
  return confined(true, msg('electron.confiner.landlockSummary', { abi: probe.abi, kernel: probe.kernel, net, layers }));
}

export function landlockConfiner(binary: string): ConfinerLauncher {
  const status = ((): ConfinerStatus => {
    if (!fs.existsSync(binary)) return refused(msg('electron.confiner.launcherMissing', { binary }));
    const run = spawnSync(binary, ['--probe'], { encoding: 'utf8', timeout: 5000 });
    if (run.status !== 0) return refused(msg('electron.confiner.probeFailed', { binary, error: run.error?.message ?? (run.stderr.trim() || msg('electron.confiner.exitCode', { status: String(run.status) })) }));
    const probe = parseProbe(run.stdout);
    return probe === undefined ? refused(msg('electron.confiner.probeShape', { binary, stdout: run.stdout.trim().slice(0, 200) })) : describeProbe(probe);
  })();
  return {
    name: 'landlock+seccomp',
    status,
    wrap: ({ command, args }, policy: ConfinePolicy) => ({
      command: binary,
      args: [...[...SYSTEM_READ, ...policy.read].map((p) => `--read=${p}`), ...[...SYSTEM_EXEC, ...policy.exec].map((p) => `--exec=${p}`), '--', command, ...args],
    }),
  };
}
