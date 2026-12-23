import { CoreError, errorMessage, ignore, messageOf } from './errors.ts';
import { providesMatching } from './graph.ts';
import { bump } from './host-pool.ts';
import type { Counter, KernelContext, Lifecycle, PtyDrop } from './kernel-context.ts';
import type { DisableOptions, NeighborInstance, UninstallReport } from './kernel-types.ts';
import { isValidId } from './manifest-fields.ts';
import type { PluginManifest } from './manifest.ts';
import { isLifecycleEntry } from './status.ts';
import { msg, tr, textField, renderAll, type Message } from './messages.ts';

/** Очередь операций над плагинами, выключение и включение, страйки сторожа, снятие плагина и выгрузка ядра. */
export function createLifecycle(ctx: KernelContext): Lifecycle {
  const { active, graph, layer, gateway, notices, options, watchdog } = ctx;
  const strikes = new Map<string, Counter>();
  const switchedOff = new Set<string>();
  const userOff = new Set<string>();
  // Последний список из файла: setEnabled применяет разницу с ним, а не с выключенными в окне.
  let listed = new Set(options.enabled);
  let chain: Promise<void> = Promise.resolve();

  // Отказ одного шага не отравляет очередь: иначе idle, enable, disable и unload отвечали бы им вечно.
  const enqueue = <T>(step: () => Promise<T>): Promise<T> => {
    const run = chain.then(step);
    chain = run.then(ignore, ignore);
    return run;
  };

  async function idle(): Promise<void> {
    const { activation } = ctx.parts;
    for (;;) {
      const current = chain;
      await current;
      await Promise.allSettled([...activation.waking.values()]);
      if (current === chain && activation.waking.size === 0) return;
    }
  }

  function strike(id: string): boolean {
    const n = bump(strikes, id, watchdog.window);
    if (n < watchdog.strikes) return false;
    switchedOff.add(id);
    ctx.record({ pluginId: id, kind: 'switched-off', strikes: n, affects: affected([id]) });
    return true;
  }

  function unloadSwitchedOff(id: string): void {
    const { activation } = ctx.parts;
    enqueue(async () => {
      await activation.activating.get(id);
      if (!ctx.unloading && active.includes(id)) await unloadPlugin(id);
    }).catch((error: unknown) => ctx.parts.logs.pluginLine(id, tr('lifecycle.disableCleanupFailed', { error: errorMessage(error) }), 'error'));
  }

  function switchOffFlood(id: string): void {
    if (switchedOff.has(id) || ctx.unloading) return;
    switchedOff.add(id);
    ctx.record({ pluginId: id, kind: 'switched-off', strikes: 0, affects: affected([id]), reason: 'log-flood' });
    unloadSwitchedOff(id);
  }

  function affected(gone: readonly string[]): string[] {
    const uses = (consumer: PluginManifest, provider: PluginManifest) =>
      [...(graph.bindings.get(consumer.id)?.values() ?? [])].includes(provider.id) ||
      Object.entries(consumer.consumes).some(([contract, range]) => providesMatching(provider, contract, range));
    return active.filter((id) => !gone.includes(id) && gone.some((p) => uses(ctx.manifestOf(id), ctx.manifestOf(p))));
  }

  /** Падение хоста (`detach`) уведомления не закрывает: клик дойдёт до вернувшегося плагина. */
  function forgetOs(pluginId: string, pty: PtyDrop = 'release'): number {
    if (pty !== 'detach') notices.forget(pluginId);
    return gateway.forget(pluginId, pty);
  }

  function dropPlugin(pluginId: string, pty: PtyDrop = 'release'): number {
    const { idleWatch, contracts, commands, keyRegistry, logs } = ctx.parts;
    idleWatch.drop(pluginId);
    logs.drop(pluginId);
    ctx.trace.drop(pluginId);
    contracts.dropFor(pluginId);
    commands.dropFor(pluginId);
    keyRegistry.dropFor(pluginId);
    const kept = forgetOs(pluginId, pty);
    layer.forget(pluginId);
    // Снятому плагину прежняя проверка не действует; упавший хост перезапускается, и виды на это время живы.
    if (pty !== 'detach') ctx.parts.activation.revoke(pluginId);
    const i = active.indexOf(pluginId);
    if (i >= 0) active.splice(i, 1);
    return kept;
  }

  function guard(pluginId: string): void {
    if (!graph.order.includes(pluginId)) throw new CoreError('Unavailable', msg('lifecycle.notLoaded', { pluginId }));
    if (ctx.unloading) throw new CoreError('Unavailable', msg('kernel.unloading'));
    if (options.safeMode) throw new CoreError('Unavailable', msg('lifecycle.safeMode'));
  }

  /** Активные, кто через requires прямо или по цепочке держится за `root`. */
  function dependents(root: string): Set<string> {
    const gone = new Set([root]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const id of active) {
        if (gone.has(id)) continue;
        const m = ctx.manifestOf(id);
        if (![...(graph.bindings.get(id) ?? [])].some(([c, p]) => c in m.requires && gone.has(p))) continue;
        gone.add(id);
        grew = true;
      }
    }
    return gone;
  }

  async function unloadPlugin(pluginId: string, keepPty = false): Promise<{ error?: string; errorMessage?: Message; keptPty: number }> {
    const { pool } = ctx.parts;
    const host = pool.hosts.get(ctx.hostOf(pluginId) ?? '');
    let failure: Message | string | undefined;
    try {
      if (host) await pool.call(host, pluginId, 'deactivate', { pluginId }, ctx.activationTimeout);
    } catch (e) {
      failure = messageOf(e);
    }
    const keptPty = dropPlugin(pluginId, keepPty ? 'park' : 'release');
    // Пустой хост гасится: следующая активация импортирует код плагина заново, в новом процессе.
    if (host && !host.down && !active.some((id) => ctx.hostOf(id) === host.id)) pool.stop(host, new CoreError('HostGone', msg('lifecycle.emptyHost', { id: host.id })));
    return { ...(failure !== undefined && textField('error', failure)), keptPty };
  }

  async function deactivate(pluginId: string, by: string, keepPty = false): Promise<void> {
    const { keptPty, ...failure } = await unloadPlugin(pluginId, keepPty);
    ctx.record({ pluginId, kind: 'unloaded', by, ...failure, ...(keptPty > 0 && { keptPty }) });
  }

  async function enable(pluginId: string): Promise<void> {
    const { activation, pool } = ctx.parts;
    guard(pluginId);
    userOff.delete(pluginId);
    activation.forget(pluginId);
    // Идущая активация (wake ленивого) - та же самая: вторая дала бы двойной activate и дубль в active.
    await activation.waking.get(pluginId);
    // Выключенный сторожем или за поток строк числится активным, пока его снятие стоит в очереди: включение встаёт за ним, а не считается ненужным.
    if (active.includes(pluginId) && !switchedOff.has(pluginId)) return;
    const last = (id: string) => ctx.journal.findLast((e) => e.pluginId === id && isLifecycleEntry(e));
    const follows = (id: string) => {
      const e = last(id);
      return e?.kind === 'skipped' || (e?.kind === 'unloaded' && e.by === pluginId && id !== pluginId);
    };
    const run = enqueue(async () => {
      await activation.activating.get(pluginId);
      if (ctx.unloading || active.includes(pluginId)) return;
      // Отметки снимаются, когда прежний экземпляр уже снят: иначе его запоздалые отказы выключили бы плагин снова и сняли новый.
      strikes.delete(pluginId);
      switchedOff.delete(pluginId);
      pool.forgetFailures(ctx.hostOf(pluginId) ?? pluginId);
      ctx.record({ pluginId, kind: 'revived' });
      await activation.activate(pluginId);
      for (const id of graph.order) if (!active.includes(id) && !switchedOff.has(id) && !userOff.has(id) && follows(id)) await activation.activate(id);
    });
    await run;
    await idle();
  }

  async function disable(pluginId: string, disableOptions: DisableOptions = {}): Promise<void> {
    const { activation } = ctx.parts;
    guard(pluginId);
    const owner = [...(active.includes(pluginId) ? dependents(pluginId) : [pluginId])].find((id) => layer.isOwner(id));
    if (owner !== undefined) throw new CoreError('Invalid', msg('lifecycle.windowLocked', { owner }));
    userOff.add(pluginId);
    activation.forget(pluginId);
    await activation.waking.get(pluginId);
    const run = enqueue(async () => {
      if (ctx.unloading) return;
      if (!active.includes(pluginId)) {
        ctx.record({ pluginId, kind: 'unloaded', by: pluginId });
        return;
      }
      const gone = dependents(pluginId);
      for (const id of [...active].reverse()) if (gone.has(id)) await deactivate(id, pluginId, disableOptions.keepPty === true);
    });
    await run;
    await idle();
  }

  /** Что осталось после `uninstall` и почему: человек читает это до того, как поставит плагин с тем же id. */
  function leftAfterUninstall(pluginId: string): Message[] {
    const hasConfig = (options.config?.raw(pluginId) ?? []).some(([, data]) => data !== undefined);
    return [
      ...(hasConfig ? [msg('lifecycle.keptConfig')] : []),
      msg('lifecycle.keptState'),
      ...(options.neighbors === undefined
        ? [msg('lifecycle.keptNeighbors')]
        : []),
      msg('lifecycle.keptCode'),
      msg('lifecycle.keptWebStorage'),
    ];
  }

  /** Плагин работает, ждёт запуска или вернётся сам: хост может поднять его (сторож, первый вызов), и он пересоздал бы стёртое. */
  function mayRun(pluginId: string): boolean {
    const { activation } = ctx.parts;
    const running = active.includes(pluginId) || activation.waiting.has(pluginId) || activation.waking.has(pluginId) || activation.activating.has(pluginId);
    return running || (!options.safeMode && graph.order.includes(pluginId) && !userOff.has(pluginId) && !switchedOff.has(pluginId));
  }

  function working(): string[] {
    return [...new Set([...active, ...graph.order.filter(mayRun)])];
  }

  /** Общие данные `userData` стирать нельзя, пока плагин может работать в окне другого воркспейса: `neighbors` назвал бы его, а не ответивший сосед - тоже отказ. */
  async function assertNoNeighbor(pluginId: string): Promise<void> {
    if (options.neighbors === undefined) return;
    let neighbors: readonly NeighborInstance[];
    try {
      neighbors = await options.neighbors();
    } catch (error) {
      throw new CoreError('Unavailable', msg('lifecycle.neighborsUnchecked', { pluginId, error: errorMessage(error) }));
    }
    const holding = neighbors.filter((n) => n.plugins?.includes(pluginId) === true).map((n) => n.key);
    if (holding.length > 0) throw new CoreError('Invalid', msg('lifecycle.neighborRunning', { pluginId, holding: holding.join(', ') }));
    const unknown = neighbors.filter((n) => n.plugins === null).map((n) => n.key);
    if (unknown.length > 0) throw new CoreError('Unavailable', msg('lifecycle.neighborSilent', { pluginId, unknown: unknown.join(', ') }));
  }

  async function uninstall(pluginId: string): Promise<UninstallReport> {
    if (ctx.unloading) throw new CoreError('Unavailable', msg('kernel.unloading'));
    // Путь и ключи строятся из id: недопустимый не доходит ни до одного шага.
    if (!isValidId(pluginId)) throw new CoreError('Invalid', msg('lifecycle.badPluginId', { pluginId: JSON.stringify(pluginId) }));
    // В очереди вместе с enable и disable: пока идёт стирание, плагин не поднимется.
    return enqueue(async (): Promise<UninstallReport> => {
      if (ctx.unloading) throw new CoreError('Unavailable', msg('kernel.unloading'));
      const { views } = ctx.parts;
      // Плагин в графе, но не выключен ни человеком, ни сторожем: хост может вернуть его, и он пересоздал бы стёртое.
      // Снятый плагин общего хоста, который жив ради соседей, пересоздать не может: шлюз (`live` в host-bridge) отказывает в os, documents и section.write всем, кто не active.
      // В безопасном режиме хостов нет и enable/disable недоступны: ждать нечего, а удалить сломанный плагин нужно именно здесь (BR-CH-005).
      if (mayRun(pluginId)) throw new CoreError('Invalid', msg('lifecycle.stillRunning', { pluginId }));
      await assertNoNeighbor(pluginId);
      const erasedMessages: Message[] = [];
      const failed: Message[] = [];
      const step = async (what: Message | string, run: () => Promise<Message | readonly Message[] | undefined> | Message | undefined): Promise<void> => {
        try {
          const done = await run();
          if (done !== undefined) erasedMessages.push(...[done].flat());
        } catch (error) {
          failed.push(msg('wire.prefixed', { method: what, what: messageOf(error) }));
        }
      };
      const counted = (n: number, what: Message) => (n > 0 ? msg('wire.prefixed', { method: what, what: n }) : undefined);
      dropPlugin(pluginId);
      await step(msg('lifecycle.terminals'), () => counted(gateway.endAllPty(pluginId), msg('lifecycle.terminalsStopped')));
      await step(msg('lifecycle.files'), () => gateway.eraseFileNotes(pluginId));
      await step(msg('lifecycle.secrets'), async () => counted(await gateway.eraseSecrets(pluginId), msg('lifecycle.secrets')));
      await step(msg('lifecycle.selectedPaths'), async () => counted(await gateway.eraseGrants(pluginId), msg('lifecycle.granted')));
      await step(msg('lifecycle.viewState'), async () => counted(await views.forget(pluginId), msg('lifecycle.viewState')));
      await step(msg('lifecycle.documents'), async () => counted(await ctx.documents.removeOf(pluginId), msg('lifecycle.documents')));
      await step('state', async () => ((await options.state?.remove('workspace', pluginId)) === true ? msg('lifecycle.workspaceState') : undefined));
      const leftMessages = leftAfterUninstall(pluginId);
      const erased = renderAll(erasedMessages);
      const left = renderAll(leftMessages);
      const failure = failed.length > 0 ? textField('error', msg('lifecycle.failedSteps', { failed })) : undefined;
      const error = failure?.error ?? '';
      ctx.record({ pluginId, kind: 'uninstalled', erased, left, erasedMessages, leftMessages, ...failure });
      if (error !== '') throw new CoreError('Unavailable', msg('lifecycle.partialErase', { pluginId, error: failure?.errorMessage ?? error, erased: erased.join(', ') || msg('lifecycle.nothing') }));
      return { pluginId, erased, left };
    });
  }

  /** Снимает плагины в обратном порядке активации и гасит хосты. */
  async function shutdown(): Promise<void> {
    const { pool, idleWatch } = ctx.parts;
    await idle();
    ctx.unloading = true;
    idleWatch.sync();
    const unloaded = [...active].reverse();
    for (const pluginId of unloaded) {
      try {
        await pool.call(pool.live(pluginId), pluginId, 'deactivate', { pluginId }, ctx.activationTimeout);
        ctx.record({ pluginId, kind: 'deactivated' });
      } catch (error) {
        ctx.record({ pluginId, kind: 'deactivated', ...textField('error', messageOf(error)) });
      }
      dropPlugin(pluginId);
    }
    await gateway.releaseAllPty();
    // Запасная зачистка: запрос `os` снятого плагина отклоняется на входе (K-10), слежение в пути теряет резерв в шлюзе, но хосты плагинов живы, пока ждали pty-хост.
    // Хосты останавливаются следом в том же такте, поэтому эта зачистка последняя и ничего не оставляет.
    for (const pluginId of unloaded) forgetOs(pluginId);
    layer.clear();
    pool.stopAll();
    ctx.parts.logs.flush();
    ctx.trace.flush();
    ctx.flushRepeats();
  }

  return {
    switchedOff,
    userOff,
    enqueue,
    idle,
    strike,
    switchOffFlood,
    unloadSwitchedOff,
    affected,
    dropPlugin,
    forgetOs,
    unloadPlugin,
    enable,
    disable,
    uninstall,
    working,
    shutdown,
    async setEnabled(next) {
      const want = new Set(next);
      const restart: string[] = [];
      const failed: string[] = [];
      const inGraph = (id: string) => graph.order.includes(id);
      const removed = [...listed].filter((id) => !want.has(id));
      const added = [...want].filter((id) => !listed.has(id));
      listed = want;
      for (const id of removed) {
        if (!inGraph(id)) continue;
        try {
          await disable(id);
        } catch (error) {
          failed.push(`${id}: ${errorMessage(error)}`);
        }
      }
      for (const id of added) {
        if (inGraph(id)) await enable(id);
        else if (!ctx.enabled.has(id)) restart.push(id);
      }
      return { restart, failed };
    },
    disablePreview(pluginId) {
      guard(pluginId);
      const plugins = active.includes(pluginId) ? [...dependents(pluginId)] : [];
      return { plugins, ptys: plugins.flatMap((id) => gateway.ptysOf(id).map((p) => ({ ...p, pluginId: id }))) };
    },
  };
}
