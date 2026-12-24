import fs from 'node:fs/promises';
import path from 'node:path';
import type { Message } from '@cyborg-harness/core';
import { checkPlugin, formatProblem, type CheckOptions } from '@cyborg-harness/core/plugin-check';
import { buildPlugin } from './build.ts';
import { publicKeyOf } from '@cyborg-harness/core/integrity';
import { buildDelivery } from './delivery.ts';
import { errorText, msg, tr } from './messages.ts';
import { packPlugin } from './pack.ts';
import { DEFAULT_DAYS, keygen, signPlugin, verifyPlugin, writeRevocations } from './sign.ts';

/** Куда команда пишет: итог и права - в `out`, нарушения - в `err`. */
export interface CliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const usage = (): readonly string[] => [
  tr('cli.usageHeader'),
  tr('cli.usageCheck'),
  tr('cli.usageBuild'),
  tr('cli.usageDelivery'),
  tr('cli.usagePack'),
  tr('cli.usageKeygen'),
  tr('cli.usageSign'),
  tr('cli.usageRevoke'),
  tr('cli.usageVerify'),
  tr('cli.usageDirArg'),
  tr('cli.usageDeliveryHelp'),
  tr('cli.usageSource'),
  tr('cli.usageOutDir'),
  tr('cli.usageOutFile'),
  tr('cli.usageApiVersion'),
  tr('cli.usageDeclarations'),
  tr('cli.usageDeclarationsPackage'),
  tr('cli.usageKeygenHelp'),
  tr('cli.usageSignHelp'),
  tr('cli.usageDays', { days: DEFAULT_DAYS }),
  tr('cli.usageVerifyHelp'),
  tr('cli.usageRevokeHelp'),
  tr('cli.usageKey'),
  tr('cli.usageDryRun'),
  tr('cli.usageExitCodes'),
];

type Command = 'check' | 'build' | 'delivery' | 'pack' | 'keygen' | 'sign' | 'verify' | 'revoke';
const VALUES: Readonly<Record<Command, readonly string[]>> = {
  check: ['--out', '--api-version', '--declarations', '--declarations-package'],
  build: ['--out', '--api-version', '--declarations', '--declarations-package'],
  delivery: ['--out', '--api-version', '--declarations', '--declarations-package', '--sign-key', '--days', '--expires'],
  pack: ['--out', '--api-version'],
  keygen: ['--out'],
  sign: ['--key', '--days', '--expires'],
  verify: ['--key'],
  revoke: ['--key', '--serial', '--out', '--revoke-key', '--revoke-hash', '--reason', '--days'],
};
const SWITCHES: Readonly<Record<Command, readonly string[]>> = { check: ['--source'], build: [], delivery: [], pack: ['--dry-run'], keygen: [], sign: [], verify: [], revoke: [] };

interface Parsed {
  readonly dir: string | undefined;
  /** Все позиционные аргументы: у `delivery` их несколько. */
  readonly dirs: readonly string[];
  readonly values: ReadonlyMap<string, readonly string[]>;
  readonly switches: ReadonlySet<string>;
}

/** Разбор флагов команды: `--имя значение` и `--имя=значение`; сообщение об ошибке, если вызов неверен. */
function parse(command: Command, args: readonly string[]): Parsed | Message {
  const dirs: string[] = [];
  const values = new Map<string, string[]>();
  const switches = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (!arg.startsWith('--')) {
      dirs.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq < 0 ? arg : arg.slice(0, eq);
    if (SWITCHES[command].includes(name) && eq < 0) {
      switches.add(name);
      continue;
    }
    if (!VALUES[command].includes(name)) return msg('cli.unknownFlag', { name });
    const value = eq < 0 ? args[++i] : arg.slice(eq + 1);
    if (value === undefined || value === '') return msg('cli.valueRequired', { name });
    values.set(name, [...(values.get(name) ?? []), value]);
  }
  if (dirs.length > 1 && command !== 'delivery') return msg('cli.oneDir');
  for (const name of ['--out', '--api-version', '--days', '--expires', '--serial', '--reason']) {
    if ((values.get(name)?.length ?? 0) > 1) return msg('cli.oneValue', { name });
  }
  return { dir: dirs[0], dirs, values, switches };
}

function checkOptions(parsed: Parsed): CheckOptions & { out?: string } {
  const one = (name: string) => parsed.values.get(name)?.[0];
  const out = one('--out');
  const apiVersion = one('--api-version');
  return {
    declarations: parsed.values.get('--declarations') ?? [],
    declarationPackages: parsed.values.get('--declarations-package') ?? [],
    ...(apiVersion === undefined ? {} : { apiVersion }),
    ...(out === undefined ? {} : { out }),
  };
}

async function runCheck(parsed: Parsed, io: CliIo): Promise<number> {
  const { out, ...options } = checkOptions(parsed);
  const dir = parsed.dir ?? '.';
  const outDir = path.resolve(out ?? path.join(dir, 'dist'));
  // Результат прежней сборки не исходники: его проверяет pack.
  const relOut = path.relative(path.resolve(dir), outDir);
  const ignore = relOut !== '' && !relOut.startsWith('..') && !path.isAbsolute(relOut) ? [relOut] : [];
  const report = await checkPlugin(dir, { ...options, bundled: !parsed.switches.has('--source'), ignore });
  io.out(tr('cli.plugin', { id: report.id ?? msg('cli.idUnread'), dir: report.dir }));
  if (report.manifest) io.out(report.permissions.length > 0 ? tr('cli.permissions', { list: report.permissions.map((p) => `  - ${p}`).join('\n') }) : tr('cli.noPermissions'));
  for (const problem of report.problems) io.err(formatProblem(problem));
  if (report.ok) {
    io.out(tr('cli.checkOk', { count: report.files }));
    return 0;
  }
  io.err(tr('cli.problems', { count: report.problems.length }));
  return 1;
}

async function runBuild(parsed: Parsed, io: CliIo): Promise<number> {
  const { out, ...options } = checkOptions(parsed);
  const report = await buildPlugin(parsed.dir ?? '.', { ...options, ...(out === undefined ? {} : { out }) });
  for (const warning of report.warnings) io.err(tr('cli.warning', { warning }));
  for (const problem of report.problems) io.err(formatProblem(problem));
  if (!report.ok) {
    io.err(tr('cli.buildFailed', { count: report.problems.length }));
    return 1;
  }
  io.out(tr('cli.plugin', { id: report.id ?? '', dir: report.dir }));
  io.out(tr('cli.built', { out: report.out, count: report.files.length }));
  for (const file of report.files) io.out(`  ${file}`);
  // TR-14 (У-42): что из npm уехало внутрь index.mjs. Перечень читает ревью поставки; его версии проверяет `npm audit --omit=dev` по lock-файлу плагина.
  io.out(report.packages.length === 0 ? tr('cli.noBundledPackages') : tr('cli.bundledPackages', { count: report.packages.length }));
  for (const p of report.packages) io.out(tr('cli.packageLine', { name: p.name, version: p.version ?? msg('cli.versionUnread'), bytes: p.bytes }));
  return 0;
}

async function runDelivery(parsed: Parsed, io: CliIo): Promise<number> {
  const out = parsed.values.get('--out')?.[0];
  if (out === undefined || parsed.dirs.length === 0) {
    io.err(tr('cli.deliveryArgs'));
    for (const line of usage()) io.err(line);
    return 2;
  }
  const signKey = parsed.values.get('--sign-key')?.[0];
  const days = parsed.values.get('--days')?.[0];
  const expires = parsed.values.get('--expires')?.[0];
  if (signKey === undefined && (days !== undefined || expires !== undefined)) {
    io.err(tr('cli.deliveryTermWithoutKey'));
    return 2;
  }
  if ((days !== undefined && expires !== undefined) || (days !== undefined && !/^[1-9]\d{0,4}$/.test(days))) {
    io.err(tr('cli.deliveryTermForm'));
    return 2;
  }
  let sign: { secretKey: string; notAfter: Date } | undefined;
  if (signKey !== undefined) {
    let secretKey: string;
    try {
      secretKey = (await fs.readFile(signKey, 'utf8')).trim();
    } catch (error) {
      io.err(tr('cli.deliveryKeyUnread', { file: signKey, error: errorText(error) }));
      return 1;
    }
    try {
      publicKeyOf(secretKey);
    } catch (error) {
      io.err(tr('cli.deliveryNotSecretKey', { file: signKey, error: errorText(error) }));
      return 1;
    }
    const notAfter = expires === undefined ? new Date(Date.now() + Number(days ?? DEFAULT_DAYS) * 86_400_000) : parseExpires(expires);
    if (Number.isNaN(notAfter.getTime()) || notAfter.getTime() <= Date.now()) {
      io.err(tr('cli.deliveryTermPast'));
      return 2;
    }
    sign = { secretKey, notAfter };
  }
  const report = await buildDelivery(parsed.dirs, { ...checkOptions(parsed), out, ...(sign !== undefined && { sign }) });
  for (const warning of report.warnings) io.err(tr('cli.warning', { warning }));
  for (const problem of report.problems) io.err(formatProblem(problem));
  if (!report.ok) {
    io.err(tr('cli.deliveryFailed', { count: report.problems.length }));
    return 1;
  }
  io.out(tr('cli.delivered', { out: report.out, count: report.plugins.length, plugins: report.plugins.join(', ') }));
  for (const id of report.plugins) {
    const packages = report.bundles?.[id] ?? [];
    io.out(packages.length === 0 ? tr('cli.deliveryNoPackages', { id }) : tr('cli.deliveryPackages', { id, packages: packages.map((p) => `${p.name} ${p.version ?? '?'}`).join(', ') }));
  }
  io.out(report.keyId === undefined ? tr('cli.deliveryUnsigned') : tr('cli.deliverySigned', { keyId: report.keyId }));
  return 0;
}

async function runPack(parsed: Parsed, io: CliIo): Promise<number> {
  const out = parsed.values.get('--out')?.[0];
  const apiVersion = parsed.values.get('--api-version')?.[0];
  const report = await packPlugin(parsed.dir ?? 'dist', { dryRun: parsed.switches.has('--dry-run'), ...(out === undefined ? {} : { out }), ...(apiVersion === undefined ? {} : { apiVersion }) });
  for (const problem of report.problems) io.err(formatProblem(problem));
  if (!report.ok) {
    io.err(tr('cli.packFailed', { count: report.problems.length }));
    return 1;
  }
  io.out(tr('cli.pluginVersion', { id: report.id ?? '', version: report.version ?? '', dir: report.dir }));
  for (const file of report.files) io.out(tr('cli.fileSize', { path: file.path, size: file.size }));
  const count = report.files.length;
  io.out(report.archive === undefined ? tr('cli.packDryRun', { count, bytes: report.bytes }) : tr('cli.packed', { archive: report.archive, count, bytes: report.bytes }));
  return 0;
}

async function runKeygen(parsed: Parsed, io: CliIo): Promise<number> {
  const out = parsed.values.get('--out')?.[0];
  if (out === undefined) {
    io.err(tr('cli.keygenArgs'));
    return 2;
  }
  const report = await keygen(out);
  for (const problem of report.problems) io.err(formatProblem(problem));
  if (!report.ok) return 1;
  io.out(tr('cli.key', { keyId: report.keyId ?? '' }));
  io.out(tr('cli.secretKeyFile', { file: report.secretFile ?? '' }));
  io.out(tr('cli.publicKeyFile', { file: report.publicFile ?? '' }));
  return 0;
}

/** Дата срока: `2027-01-31` или ISO 8601; без времени - конец суток по UTC. */
function parseExpires(text: string): Date {
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T23:59:59.999Z`) : new Date(text);
}

async function runSign(parsed: Parsed, io: CliIo): Promise<number> {
  const key = parsed.values.get('--key')?.[0];
  const days = parsed.values.get('--days')?.[0];
  const expires = parsed.values.get('--expires')?.[0];
  if (key === undefined) {
    io.err(tr('cli.signKeyRequired'));
    return 2;
  }
  if (days !== undefined && expires !== undefined) {
    io.err(tr('cli.signTwoTerms'));
    return 2;
  }
  if (days !== undefined && !/^[1-9]\d{0,4}$/.test(days)) {
    io.err(tr('cli.signDaysForm'));
    return 2;
  }
  const report = await signPlugin(parsed.dir ?? 'dist', { keyFile: key, ...(days !== undefined && { days: Number(days) }), ...(expires !== undefined && { expires: parseExpires(expires) }) });
  for (const problem of report.problems) io.err(formatProblem(problem));
  if (!report.ok) {
    io.err(tr('cli.signFailed', { count: report.problems.length }));
    return 1;
  }
  io.out(tr('cli.pluginVersion', { id: report.id ?? '', version: report.version ?? '', dir: report.dir }));
  io.out(tr('cli.signed', { keyId: report.keyId ?? '', count: report.files, notAfter: report.notAfter ?? '' }));
  return 0;
}

async function runRevoke(parsed: Parsed, io: CliIo): Promise<number> {
  const one = (name: string) => parsed.values.get(name)?.[0];
  const key = one('--key');
  const out = one('--out');
  const serial = one('--serial');
  const days = one('--days');
  if (key === undefined || out === undefined || serial === undefined || !/^[1-9]\d{0,8}$/.test(serial) || (days !== undefined && !/^[1-9]\d{0,4}$/.test(days))) {
    io.err(tr('cli.revokeArgs'));
    return 2;
  }
  const reason = one('--reason');
  const report = await writeRevocations({ keyFile: key, serial: Number(serial), keys: parsed.values.get('--revoke-key') ?? [], hashes: parsed.values.get('--revoke-hash') ?? [], out, ...(reason !== undefined && { reason }), ...(days !== undefined && { days: Number(days) }) });
  for (const problem of report.problems) io.err(formatProblem(problem));
  if (!report.ok) return 1;
  io.out(tr('cli.revoked', { serial, out: report.out ?? '', notAfter: report.notAfter ?? '' }));
  return 0;
}

async function runVerify(parsed: Parsed, io: CliIo): Promise<number> {
  if (parsed.dir === undefined) {
    io.err(tr('cli.verifyArgs'));
    return 2;
  }
  const report = await verifyPlugin(parsed.dir, { keys: parsed.values.get('--key') ?? [] });
  for (const problem of report.problems) io.err(formatProblem(problem));
  if (!report.ok) {
    io.err(tr('cli.rejected', { suffix: report.verdict?.ok === false ? ` (${report.verdict.code})` : '' }));
    return 1;
  }
  const manifest = report.verdict?.ok === true ? report.verdict.manifest : undefined;
  io.out(tr('cli.verified', { id: report.id ?? '', version: report.version ?? '', keyId: manifest?.keyId ?? '', count: report.files, notAfter: manifest?.notAfter ?? '' }));
  return 0;
}

/** Командная строка `cyborg-plugin`: `check`, `build`, `delivery`, `pack`, `keygen`, `sign`, `verify`, `revoke`. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  const known = command === 'check' || command === 'build' || command === 'delivery' || command === 'pack' || command === 'keygen' || command === 'sign' || command === 'verify' || command === 'revoke' ? command : undefined;
  const parsed = known === undefined ? (command === undefined ? msg('cli.noCommand') : msg('cli.unknownCommand', { command })) : parse(known, rest);
  if ('code' in parsed || known === undefined) {
    io.err(tr('cli.error', { error: 'code' in parsed ? parsed : msg('cli.badCall') }));
    for (const line of usage()) io.err(line);
    return 2;
  }
  if (known === 'check') return runCheck(parsed, io);
  if (known === 'build') return runBuild(parsed, io);
  if (known === 'delivery') return runDelivery(parsed, io);
  if (known === 'keygen') return runKeygen(parsed, io);
  if (known === 'sign') return runSign(parsed, io);
  if (known === 'verify') return runVerify(parsed, io);
  if (known === 'revoke') return runRevoke(parsed, io);
  return runPack(parsed, io);
}
