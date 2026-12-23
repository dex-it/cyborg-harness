import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CoreError, errorMessage, ignore, messageOf } from './errors.ts';
import { providesMatching } from './graph.ts';
import type { ActivateResult } from './host-runtime.ts';
import type { Activation, Host, KernelContext } from './kernel-context.ts';
import type { PluginManifest } from './manifest.ts';
import { checkPlugin, ENTRY_FILES, formatProblem } from './plugin-check.ts';
import type { Provenance, ProvenanceVerdict, VerifiedPackage } from './provenance.ts';
import { entryPlugins, isLifecycleEntry } from './status.ts';
import { msg, tr, textField, renderAll } from './messages.ts';

/** Последняя запись жизненного цикла, при которой плагин не выключен: остальные - состояние «остановлен» (`pluginStatuses`). */
const RUNNING = new Set(['activated', 'waiting', 'revived', 'host-down', 'host-restart']);

/** Проверка происхождения, которая не может уронить активацию: бросок проверяющего - отказ `unavailable` в режиме `enforce`. */
async function check(provenance: Provenance, m: PluginManifest): Promise<ProvenanceVerdict> {
  try {
    return await provenance.check({ id: m.id, version: m.version });
  } catch (error) {
    return { ok: false, code: 'unavailable', ...textField('reason', msg('activation.checkFailed', { error: messageOf(error) })), mode: 'enforce' };
  }
}

/**
 * Адрес точки входа для хоста. Проверенный пакет несёт настоящий путь каталога (`realpath`), а адрес мог быть назван через ссылку (`/var` -> `/private/var` на macOS):
 * хуки хоста сверяют адрес с проверенным каталогом буквально, и под `--permission` загрузка с диска невозможна. Адрес приводится к настоящему пути, если пакет проверен.
 */
function entryOf(entry: string | undefined, pluginId: string, verified: VerifiedPackage | undefined): string {
  if (entry === undefined) return pluginId;
  if (verified === undefined || !entry.startsWith('file:')) return entry;
  try {
    return pathToFileURL(fs.realpathSync(fileURLToPath(entry))).href;
  } catch {
    return entry;
  }
}

/** Сколько найденных нарушений ядро пишет строками: остальное одной строкой «и ещё N»; журнал строк плагина ограничен по частоте. */
const AUDIT_LINES = 10;

/** Активация плагина и ленивые плагины, которые ждут первой команды, сочетания, показа вида или потребителя. */
export function createActivation(ctx: KernelContext): Activation {
  const { options, graph, active, gateway } = ctx;
  const waiting = new Set<string>();
  const waking = new Map<string, Promise<void>>();
  const activating = new Map<string, Promise<void>>();
  const audited = new Set<string>();
  // ADR-CH-0017: итог последней проверки пакета. `files` - проверенные байты вида (нет - файлы читаются с диска), `refused` - отказ в режиме «отказывать».
  const admitted = new Map<string, { readonly files?: ReadonlyMap<string, Uint8Array>; readonly refused?: true }>();
  const checking = new Map<string, Promise<ProvenanceVerdict>>();

  /** Проверка пакета с учётом итога; идущая проверка того же плагина - одна на активацию и на показ вида. */
  function verify(provenance: Provenance, m: PluginManifest): Promise<ProvenanceVerdict> {
    const running = checking.get(m.id);
    if (running) return running;
    const started = check(provenance, m)
      .then((verdict) => {
        const files = verdict.ok && m.ui !== undefined ? verdict.files : undefined;
        admitted.set(m.id, { ...(files !== undefined && { files }), ...(!verdict.ok && verdict.mode === 'enforce' && { refused: true }) });
        return verdict;
      })
      .finally(() => checking.delete(m.id));
    checking.set(m.id, started);
    return started;
  }

  /** Плагин не выключен человеком, сторожем, сбоем или каскадом выключения. */
  function running(pluginId: string): boolean {
    const { userOff, switchedOff } = ctx.parts.lifecycle;
    if (!graph.order.includes(pluginId) || options.safeMode || ctx.unloading || userOff.has(pluginId) || switchedOff.has(pluginId)) return false;
    // Идущая активация - уже не «выключен»: вид поднимается вместе с enable раньше записи `activated`. Активный работает при любой записи после неё
    // (отказ разделу настроек при перечитывании): иначе у замка на экране перестал бы отвечать мост.
    if (activating.has(pluginId) || ctx.active.includes(pluginId)) return true;
    const last = ctx.journal.findLast((e) => isLifecycleEntry(e) && entryPlugins(e).includes(pluginId));
    return last !== undefined && RUNNING.has(last.kind);
  }

  function viewAllowed(pluginId: string): boolean {
    if (!running(pluginId)) return false;
    if (options.provenance === undefined) return true;
    const checked = admitted.get(pluginId);
    return checked !== undefined && checked.refused !== true;
  }

  async function admitView(pluginId: string): Promise<boolean> {
    if (!running(pluginId)) return false;
    // Идущую проверку ждём: прежний итог она может заменить. Ленивого будим здесь же: если пакет не пройдёт проверку, отказ запишет его активация.
    if (options.provenance !== undefined && (!admitted.has(pluginId) || checking.has(pluginId))) {
      if (waiting.has(pluginId)) void wake(pluginId).catch(ignore);
      await verify(options.provenance, ctx.manifestOf(pluginId));
    }
    return viewAllowed(pluginId);
  }

  /**
   * Плагин вне поставки (TR-06, ADR-CH-0003, п. 6): до первой активации `checkPlugin` читает его исходники и манифест (импорты, манифест, файлы из него, точку входа), найденное идёт в журнал строк плагина
   * уровнем `warn`. Плагин при этом не блокируется: проверка - дисциплина автора, а не защита (код может обойти её динамикой). Один раз за запуск ядра.
   * Каталог плагина берётся из точки входа (`index.mjs|js|ts` рядом с `manifest.json`); нет файла-точки или `manifest.json` рядом - проверять нечего.
   */
  async function auditImports(m: PluginManifest): Promise<void> {
    if (options.bundled === undefined || options.bundled.includes(m.id) || audited.has(m.id)) return;
    audited.add(m.id);
    let entry: string | undefined;
    try {
      entry = options.entry?.(m);
    } catch {
      // Сбой точки входа - отказ активации этого плагина: его записывает `failed` ниже, а не обрыв всей загрузки отсюда.
      return;
    }
    if (typeof entry !== 'string' || !entry.startsWith('file:')) return;
    let file: string;
    try {
      file = fileURLToPath(entry);
    } catch {
      return;
    }
    const dir = path.dirname(file);
    if (!ENTRY_FILES.includes(path.basename(file)) || !fs.existsSync(path.join(dir, 'manifest.json'))) return;
    try {
      const { problems } = await checkPlugin(dir, { apiVersion: options.apiVersion });
      for (const problem of problems.slice(0, AUDIT_LINES)) ctx.parts.logs.pluginLine(m.id, tr('activation.checkProblem', { problem: formatProblem(problem) }), 'warn');
      if (problems.length > AUDIT_LINES) ctx.parts.logs.pluginLine(m.id, tr('activation.checkMore', { problemsCount: problems.length - AUDIT_LINES }), 'warn');
    } catch (error) {
      ctx.parts.logs.pluginLine(m.id, tr('activation.checkCrashed', { error: errorMessage(error) }), 'warn');
    }
  }

  /** Поставщики по графу (requires, optional) - их ждём; поставщики consumes будятся без ожидания: у many бывают встречные пары. */
  async function wakeProviders(m: PluginManifest): Promise<void> {
    for (const p of graph.bindings.get(m.id)?.values() ?? []) await wake(p);
    for (const id of waiting) if (Object.entries(m.consumes).some(([c, r]) => providesMatching(ctx.manifestOf(id), c, r))) void wake(id);
  }

  function wake(pluginId: string): Promise<void> {
    const pending = waking.get(pluginId);
    if (pending) return pending;
    if (!waiting.has(pluginId) || ctx.unloading) return Promise.resolve();
    waiting.delete(pluginId);
    const started = activate(pluginId).finally(() => waking.delete(pluginId));
    waking.set(pluginId, started);
    return started;
  }

  // Вид поднимается вместе с enable и зовёт команды главной части раньше, чем та их зарегистрирует: run ждёт любую идущую активацию.
  function activate(pluginId: string): Promise<void> {
    const started = activateNow(pluginId).finally(() => activating.delete(pluginId));
    activating.set(pluginId, started);
    return started;
  }

  async function activateNow(pluginId: string): Promise<void> {
    const { pool, lifecycle, sections } = ctx.parts;
    const m = ctx.manifestOf(pluginId);
    await wakeProviders(m);
    const down = [...(graph.bindings.get(pluginId) ?? [])].find(([c, p]) => c in m.requires && !active.includes(p));
    if (down) {
      ctx.record({ pluginId, kind: 'skipped', ...textField('reason', msg('activation.providerInactive', { providerId: down[0], contract: down[1] })) });
      return;
    }
    let verified: VerifiedPackage | undefined;
    if (options.provenance) {
      const verdict = await verify(options.provenance, m);
      if (!verdict.ok) {
        ctx.record({ pluginId, kind: 'integrity-failed', code: verdict.code, reason: verdict.reason, ...(verdict.reasonMessage && { reasonMessage: verdict.reasonMessage }), mode: verdict.mode, ...(verdict.keyId !== undefined && { keyId: verdict.keyId }) });
        if (verdict.mode === 'enforce') return;
      } else verified = verdict.verified;
    }
    await auditImports(m);
    const hostId = ctx.hostOf(m.id) ?? m.id;
    let host: Host;
    try {
      host = pool.hosts.get(hostId) ?? pool.start(hostId);
    } catch (error) {
      lifecycle.forgetOs(pluginId);
      ctx.record({ pluginId, kind: 'failed', hostId, ...textField('error', msg('activation.hostNotStarted', { error: messageOf(error) })) });
      return;
    }
    // TR-21: заявленные запреты хоста доказаны им самим до того, как код плагина загружен; не доказаны - плагин не запускается, хост останавливается.
    const problems = await pool.verifySandbox(host);
    if (problems !== undefined && problems.length > 0) {
      lifecycle.forgetOs(pluginId);
      ctx.record({ pluginId, kind: 'sandbox-ineffective', hostId, level: host.handle.isolation?.level ?? 0, reasons: renderAll(problems), reasonMessages: problems });
      pool.stop(host, new CoreError('Unavailable', msg('activation.sandboxIneffective', { hostId })));
      return;
    }
    const isolation = host.handle.isolation;
    if (isolation !== undefined) ctx.record({ pluginId, kind: 'isolation', hostId, level: isolation.level, reason: isolation.reason, ...(isolation.reasonMessage && { reasonMessage: isolation.reasonMessage }), network: isolation.network });
    const started = performance.now();
    try {
      const config = sections.input('config', m);
      const state = sections.input('state', m);
      for (const [kind, s] of [['config', config], ['state', state]] as const) {
        if (s && 'status' in s) {
          ctx.record({ pluginId, kind, result: s });
          return;
        }
      }
      gateway.approve(pluginId);
      gateway.holdEnvLayer(pluginId);
      const params = { pluginId, entry: entryOf(options.entry?.(m), pluginId, verified), paths: gateway.pathsOf(pluginId), config, state, ...(verified !== undefined && { verified }) };
      const result = await pool.call<ActivateResult>(host, pluginId, 'activate', params, ctx.activationTimeout);
      if (!result.ok) {
        gateway.dropEnvLayer(pluginId);
        ctx.record({ pluginId, kind: result.kind, result: result.result });
        return;
      }
      active.push(pluginId);
      gateway.claimPty(pluginId);
      ctx.record({ pluginId, kind: 'activated', hostId, ms: performance.now() - started });
    } catch (error) {
      if (host.down) return;
      lifecycle.dropPlugin(pluginId);
      if (error instanceof CoreError && error.code === 'Timeout') host.endpoint.request('deactivate', { pluginId }).catch(ignore);
      ctx.record({ pluginId, kind: 'failed', hostId, ...textField('error', messageOf(error)) });
    }
  }

  /** Запуск ядра: окно закрыто до первого кадра, плагины активируются в порядке графа, ленивые ждут. */
  async function start(): Promise<void> {
    const { lifecycle } = ctx.parts;
    // Окно закрыто до первого кадра: иначе виды успели бы показаться до активации плагина замка.
    if (!options.safeMode) for (const pluginId of graph.order) if (ctx.manifestOf(pluginId).lock) ctx.layer.lock(pluginId, false);
    // Владельцы слоя окружения - первыми: запуск программы в чужой `activate` ждал бы того, кто активируется позже него.
    const first = (id: string) => ctx.manifestOf(id).permissions['env.layer'] === true;
    for (const pluginId of [...graph.order.filter(first), ...graph.order.filter((id) => !first(id))]) {
      if (options.safeMode) {
        ctx.record({ pluginId, kind: 'safe-mode' });
        continue;
      }
      if (ctx.manifestOf(pluginId).activation === 'lazy' && !ctx.manifestOf(pluginId).lock) {
        waiting.add(pluginId);
        ctx.record({ pluginId, kind: 'waiting' });
        continue;
      }
      await lifecycle.idle();
      await activate(pluginId);
    }
    await lifecycle.idle();
  }

  return {
    waiting,
    waking,
    activating,
    forget: (pluginId) => void waiting.delete(pluginId),
    revoke: (pluginId) => void admitted.delete(pluginId),
    viewAllowed,
    admitView,
    viewFiles: (pluginId) => admitted.get(pluginId)?.files,
    activate,
    wake,
    start,
  };
}
