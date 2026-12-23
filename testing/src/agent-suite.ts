import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { Agent, PluginContext, Remote } from '@cyborg-harness/contracts';
import { renderMessage, type Message, type OsEnvironment } from '@cyborg-harness/core';
import { resolvePlugin, startKernel, type InlinePlugin, type TestKernel, type TestPlugin } from './kernel.ts';
import { KitError, msg, tr } from './messages.ts';
import { sandbox, type Sandbox } from './sandbox.ts';

/** `pty?: never`, а не один `Omit`: объект с `pty` рядом с другим полем среды `Omit` пропускает, отказ ловит только объект из одного `pty`. */
type SuiteOs = Omit<Partial<OsEnvironment>, 'pty'> & { readonly pty?: never };

export interface AgentSuiteOptions {
  /**
   * Среда, в которой программа агента находится: например PATH с подставным исполняемым файлом и `SHELL`, если поставщик запускает `$SHELL`.
   * Получает песочницу набора; её корень - `cwd` всех запросов набора. Без неё работает среда `startKernel` по умолчанию.
   * `pty` здесь нет: запуск через потребителя набор наблюдает в своём `fakePty()`, а свой бэкенд оставил бы проверку слепой.
   */
  readonly os?: (box: Sandbox) => SuiteOs | Promise<SuiteOs>;
  /** Плагины, без которых поставщик не активируется (его `requires`). */
  readonly plugins?: readonly TestPlugin[];
}

/** Потребитель набора: единственный плагин, который зовёт контракт. Право `pty` у него то же, что `launch` у поставщика: пересечение прав не пускает запуск шире описанного. */
const CONSUMER_ID = 'contract-consumer';

interface AgentEnv {
  readonly kernel: TestKernel;
  readonly providerId: string;
  readonly agent: Remote<Agent>;
  readonly consumer: PluginContext;
  readonly cwd: string;
}

interface Check {
  readonly title: Message;
  run(env: AgentEnv): Promise<void>;
}

function launchRules(manifest: unknown): unknown[] {
  const permissions = typeof manifest === 'object' && manifest !== null && 'permissions' in manifest ? manifest.permissions : undefined;
  const launch = typeof permissions === 'object' && permissions !== null && 'launch' in permissions ? permissions.launch : undefined;
  return Array.isArray(launch) ? (launch as unknown[]) : [];
}

async function openEnv(provider: TestPlugin, options: AgentSuiteOptions): Promise<AgentEnv & AsyncDisposable> {
  const resolved = resolvePlugin(provider);
  const box = await sandbox('cyborg-agent-suite-');
  let consumer: PluginContext | undefined;
  const probe: InlinePlugin = {
    manifest: {
      id: CONSUMER_ID,
      version: '1.0.0',
      engines: { cyborg: '^1' },
      consumes: { 'cyborg.agent': '^1' },
      permissions: { pty: launchRules(resolved.manifest) },
    },
    module: {
      activate(ctx) {
        consumer = ctx;
      },
    },
  };
  let kernel: TestKernel | undefined;
  try {
    const os = await options.os?.(box);
    if (os && 'pty' in os) throw new KitError(msg('agentSuite.osPty'));
    kernel = await startKernel({ plugins: [provider, ...(options.plugins ?? []), probe], ...(os && { os }) });
    const failed = kernel.journal.filter((e) => e.kind === 'failed' || e.kind === 'invalid' || e.kind === 'rejected');
    assert.ok(kernel.active.includes(resolved.id), tr('kit.notActivated', { id: resolved.id, entries: JSON.stringify(failed) }));
    assert.ok(consumer, tr('kit.consumerNotActivated'));
    const ctx = consumer;
    const entry = ctx.contracts.all('cyborg.agent', 1).find((x) => x.pluginId === resolved.id);
    assert.ok(entry, tr('kit.notProvided', { id: resolved.id, contract: 'cyborg.agent' }));
    const live = kernel;
    return {
      kernel: live,
      providerId: resolved.id,
      agent: entry.impl,
      consumer: ctx,
      cwd: box.root,
      [Symbol.asyncDispose]: async () => {
        await live[Symbol.asyncDispose]();
        await box[Symbol.asyncDispose]();
      },
    };
  } catch (error) {
    await kernel?.[Symbol.asyncDispose]();
    await box[Symbol.asyncDispose]();
    throw error;
  }
}

/** Проверки из теста `cyborg.agent, общий набор` (ADR-CH-0004): факты и клонируемость, запуск через потребителя по его праву `pty`, причина выхода, история, отсутствие `denied`. */
const AGENT_CHECKS: readonly Check[] = [
  {
    title: msg('agentSuite.factsCheck'),
    async run({ agent }) {
      const facts = await agent.facts();
      assert.deepEqual(structuredClone(facts), facts, tr('agentSuite.factsNotData'));
      assert.equal(typeof facts.id, 'string', 'facts.id');
      assert.notEqual(facts.id, '', tr('agentSuite.factsIdEmpty'));
      assert.equal(typeof facts.title, 'string', 'facts.title');
      assert.equal(facts.found, true, tr('agentSuite.programNotFound'));
      for (const flag of ['resume', 'history', 'events'] as const) assert.equal(typeof facts.capabilities[flag], 'boolean', `capabilities.${flag}`);
      for (const key of ['models', 'efforts'] as const) {
        const values: unknown = facts.capabilities[key];
        if (values !== undefined) assert.ok(Array.isArray(values) && values.every((v) => typeof v === 'string' && v !== ''), tr('agentSuite.capabilityList', { key }));
      }
    },
  },
  {
    title: msg('agentSuite.launchCheck'),
    async run({ agent, cwd }) {
      const spec = await agent.launch({ sessionId: 'contract-launch', cwd });
      assert.deepEqual(structuredClone(spec), spec, tr('agentSuite.launchNotData'));
      assert.equal(spec.cwd, cwd);
      assert.equal(typeof spec.program, 'string', 'program');
      assert.ok(spec.args.every((a) => typeof a === 'string'), tr('agentSuite.argsStrings'));
      assert.ok(Object.values(spec.env).every((v) => typeof v === 'string'), tr('agentSuite.envStrings'));
    },
  },
  {
    title: msg('agentSuite.picksCheck'),
    async run({ agent, kernel, consumer, providerId }) {
      const { models = [], efforts = [] } = (await agent.facts()).capabilities;
      const pty = consumer.os.pty;
      assert.ok(pty, tr('agentSuite.noConsumerPty'));
      const picks = [...models.map((model) => ({ model })), ...efforts.map((effort) => ({ effort }))];
      for (const [index, pick] of picks.entries()) {
        const spec = await agent.launch({ sessionId: `contract-pick-${String(index)}`, cwd: consumer.os.paths.data, ...pick });
        const before = kernel.pty.procs.length;
        await pty.spawn({ ...spec, cols: 120, rows: 32, describedBy: providerId });
        assert.equal(kernel.pty.procs.length, before + 1, tr('agentSuite.pickNotSpawned', { pick: JSON.stringify(pick) }));
      }
    },
  },
  {
    title: msg('agentSuite.spawnCheck'),
    async run({ agent, kernel, consumer, providerId }) {
      // Каталог запуска pty должен лежать в области потребителя; свой каталог данных есть у любого плагина.
      const spec = await agent.launch({ sessionId: 'contract-pty', cwd: consumer.os.paths.data });
      const pty = consumer.os.pty;
      assert.ok(pty, tr('agentSuite.noConsumerPty'));
      const before = kernel.pty.procs.length;
      await pty.spawn({ ...spec, cols: 120, rows: 32, describedBy: providerId });
      const proc = kernel.pty.procs[before];
      assert.ok(proc, tr('agentSuite.notSpawned'));
      // `$SHELL` ядро заменяет путём оболочки входа; остальное доходит как описано.
      if (spec.program !== '$SHELL') assert.equal(proc.file, spec.program);
      assert.deepEqual(proc.args, spec.args);
      assert.equal(proc.options.cwd, spec.cwd);
    },
  },
  {
    title: msg('agentSuite.endedCheck'),
    async run({ agent, cwd }) {
      await agent.launch({ sessionId: 'contract-ended', cwd });
      const hint = await agent.ended('contract-ended', { code: 127 });
      assert.ok(hint, tr('agentSuite.noHint'));
      assert.equal(hint.kind, 'notFound', tr('agentSuite.notFoundKind'));
      assert.equal(typeof hint.message, 'string', 'RecoveryHint.message');
      assert.equal(await agent.ended('contract-ended', { code: 0 }), null, tr('agentSuite.cleanExit'));
    },
  },
  {
    title: msg('agentSuite.historyCheck'),
    async run({ agent, cwd }) {
      const facts = await agent.facts();
      const list = await agent.history(cwd);
      assert.ok(Array.isArray(list), tr('agentSuite.historyNotList'));
      if (!facts.capabilities.history) assert.deepEqual(list, [], tr('agentSuite.historyNotEmpty'));
      for (const e of list) assert.deepEqual([typeof e.id, typeof e.cwd, typeof e.title, typeof e.updated], ['string', 'string', 'string', 'number'], 'HistoryEntry');
    },
  },
  {
    title: msg('agentSuite.inputCheck'),
    async run({ agent, cwd }) {
      if ((await agent.facts()).capabilities.input !== true) return;
      const { acceptsInput, onInput } = agent;
      assert.ok(acceptsInput && onInput, tr('agentSuite.inputNoMethods'));
      assert.equal(await acceptsInput('contract-never'), false, tr('agentSuite.inputNever'));
      await agent.launch({ sessionId: 'contract-input', cwd });
      assert.equal(typeof (await acceptsInput('contract-input')), 'boolean', tr('agentSuite.inputBoolean'));
      const subscription = await onInput('contract-input', () => undefined);
      assert.equal(typeof subscription.dispose, 'function', tr('agentSuite.inputSubscription'));
      subscription.dispose();
      await agent.ended('contract-input', { code: 0 });
      assert.equal(await acceptsInput('contract-input'), false, tr('agentSuite.inputEnded'));
    },
  },
  {
    title: msg('agentSuite.journalCheck'),
    async run({ kernel }) {
      const bad = kernel.journal.filter((e) => e.kind === 'denied' || e.kind === 'failed');
      assert.deepEqual(bad, [], tr('kit.journal'));
    },
  },
];

/** Имена проверок набора по порядку. */
export const AGENT_CHECK_NAMES: readonly string[] = AGENT_CHECKS.map((c) => renderMessage(c.title));

/**
 * Прогоняет все проверки на поставщике и бросает на первой неудачной (в сообщении её имя). Нужна для проверки самого набора на плохом поставщике и для запуска вне `node:test`.
 */
export async function checkAgentContract(provider: TestPlugin, options: AgentSuiteOptions = {}): Promise<void> {
  await using env = await openEnv(provider, options);
  for (const check of AGENT_CHECKS) {
    try {
      await check.run(env);
    } catch (error) {
      throw new KitError(msg('kit.checkFailed', { provider: env.providerId, check: check.title, error: error instanceof Error ? error.message : String(error) }), { cause: error });
    }
  }
}

/**
 * Общий набор тестов `cyborg.agent`: один и тот же для встроенных и сторонних поставщиков. Вызывается на верхнем уровне тестового файла:
 *
 *     agentContractSuite('/path/to/my-agent', { os: (box) => ({ env: { PATH: '/usr/bin:/bin' } }) });
 *
 * Поставщик - каталог плагина или плагин из кода. Потребителя (с правом `pty`, равным `launch` поставщика) и ядро набор поднимает сам.
 */
export function agentContractSuite(provider: TestPlugin, options: AgentSuiteOptions = {}): void {
  const { id } = resolvePlugin(provider);
  void describe(tr('agentSuite.title', { id }), () => {
    let env: (AgentEnv & AsyncDisposable) | undefined;
    before(async () => {
      env = await openEnv(provider, options);
    });
    after(async () => {
      await env?.[Symbol.asyncDispose]();
    });
    for (const check of AGENT_CHECKS) {
      void test(renderMessage(check.title), async () => {
        assert.ok(env, tr('kit.kernelNotStarted'));
        await check.run(env);
      });
    }
  });
}
