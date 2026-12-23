import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Agent, AgentFacts, PluginModule } from '@cyborg-harness/contracts';
import { renderMessage } from '@cyborg-harness/core';
import { agentContractSuite, AGENT_CHECK_NAMES, checkAgentContract, fakePty, type AgentSuiteOptions, secretSourceContractSuite, SECRET_SOURCE_REQUIRED_CHECKS, KitError, type InlinePlugin } from '../src/index.ts';
import { textBy } from '../../core/test/message-text.ts';
import { failedCheck } from './failed-check.ts';

const { like } = textBy(renderMessage);

const FACTS: AgentFacts = { id: 'fake', title: 'Фальшивый', found: true, capabilities: { resume: false, history: false, events: false } };

const GOOD: Agent = {
  facts: async () => FACTS,
  launch: async (request) => ({ program: '/bin/sh', args: ['-c', 'true'], cwd: request.cwd, env: {} }),
  watch: () => ({ dispose: () => undefined }),
  ended: async (_id, exit) => (exit.code === 127 ? { kind: 'notFound', message: 'нет программы' } : null),
  history: async () => [],
};

/** Поставщик из кода теста; `agent` перекрывает члены хорошего, `launch` - право `launch` манифеста. */
function provider(agent: Partial<Agent> = {}, launch: unknown[] = ['/bin/sh']): InlinePlugin {
  const impl = { ...GOOD, ...agent };
  const module: PluginModule = { activate: (ctx) => void ctx.contracts.provide('cyborg.agent', '1.0', impl) };
  return { manifest: { id: 'fake-agent', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.agent': '1.0' }, permissions: { launch } }, module };
}

// Хороший поставщик проходит те же проверки, что встроенные: набор вызывается и как тесты этого файла.
agentContractSuite(provider());

describe('набор cyborg.agent на плохих поставщиках', () => {
  it('хороший поставщик проходит и через checkAgentContract', async () => {
    await checkAgentContract(provider());
  });

  it('запуск не данные: функция в LaunchSpec не проходит границу хоста', async () => {
    const bad = provider({ launch: (async (request: { cwd: string }) => ({ program: '/bin/sh', args: [], cwd: request.cwd, env: {}, run: () => 1 })) as unknown as Agent['launch'] });
    await assert.rejects(checkAgentContract(bad), failedCheck('agentSuite.launchCheck'));
  });

  it('неверный код выхода: 127 не переведён в notFound', async () => {
    await assert.rejects(checkAgentContract(provider({ ended: async () => null })), failedCheck('agentSuite.endedCheck', like('agentSuite.noHint')));
  });

  it('код 0 принят за сбой', async () => {
    await assert.rejects(checkAgentContract(provider({ ended: async () => ({ kind: 'notFound', message: 'всегда' }) })), failedCheck('agentSuite.endedCheck', like('agentSuite.cleanExit')));
  });

  it('программа не найдена в среде набора', async () => {
    await assert.rejects(checkAgentContract(provider({ facts: async () => ({ ...FACTS, found: false }) })), failedCheck('agentSuite.factsCheck', like('agentSuite.programNotFound')));
  });

  it('capabilities не булевы', async () => {
    const facts = { ...FACTS, capabilities: { resume: 'да', history: false, events: false } } as unknown as AgentFacts;
    await assert.rejects(checkAgentContract(provider({ facts: async () => facts })), failedCheck('agentSuite.factsCheck', /capabilities\.resume/));
  });

  it('models объявлены не списком строк', async () => {
    const facts = { ...FACTS, capabilities: { ...FACTS.capabilities, models: 'opus' } } as unknown as AgentFacts;
    await assert.rejects(checkAgentContract(provider({ facts: async () => facts })), failedCheck('agentSuite.factsCheck', /capabilities\.models/));
  });

  it('объявленная модель отвергается launch', async () => {
    const facts: AgentFacts = { ...FACTS, capabilities: { ...FACTS.capabilities, models: ['opus'] } };
    const bad = provider({ facts: async () => facts, launch: async (request) => (request.model === undefined ? GOOD.launch(request) : Promise.reject(new Error('модели нет'))) });
    await assert.rejects(checkAgentContract(bad), failedCheck('agentSuite.picksCheck', /модели нет/));
  });

  it('capabilities.input объявлен без методов', async () => {
    const facts: AgentFacts = { ...FACTS, capabilities: { ...FACTS.capabilities, input: true } };
    await assert.rejects(checkAgentContract(provider({ facts: async () => facts })), failedCheck('agentSuite.inputCheck', like('agentSuite.inputNoMethods')));
  });

  it('запуск шире права launch: pty потребителя отказывает, запуск не доходит до бэкенда', async () => {
    const bad = provider({ launch: async (request) => ({ program: '/bin/bash', args: [], cwd: request.cwd, env: {} }) });
    await assert.rejects(checkAgentContract(bad), failedCheck('agentSuite.spawnCheck'));
  });

  it('cwd подменён поставщиком', async () => {
    await assert.rejects(checkAgentContract(provider({ launch: async () => ({ program: '/bin/sh', args: [], cwd: '/elsewhere', env: {} }) })), failedCheck('agentSuite.launchCheck'));
  });

  it('история непуста без capabilities.history', async () => {
    const entry = { id: 'a', cwd: '/w', title: 't', updated: 1 };
    await assert.rejects(checkAgentContract(provider({ history: async () => [entry] })), failedCheck('agentSuite.historyCheck', like('agentSuite.historyNotEmpty')));
  });

  it('отказ шлюза, проглоченный поставщиком, виден в журнале: denied', async () => {
    const module: PluginModule = {
      activate: (ctx) =>
        void ctx.contracts.provide('cyborg.agent', '1.0', {
          ...GOOD,
          facts: async () => {
            await ctx.os.fs.readText('/etc/hosts').catch(() => undefined);
            return FACTS;
          },
        }),
    };
    await assert.rejects(checkAgentContract({ manifest: provider().manifest, module }), failedCheck('agentSuite.journalCheck'));
  });

  it('плагин, который не активируется, назван в ошибке', async () => {
    const broken: InlinePlugin = { manifest: { id: 'fake-agent', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.agent': '1.0' } }, module: { activate: () => Promise.reject(new Error('упал при активации')) } };
    await assert.rejects(checkAgentContract(broken), (error: Error) => {
      assert.match(error.message, like('kit.notActivated', { id: 'fake-agent' }));
      assert.match(error.message, /упал при активации/);
      return true;
    });
  });

  it('свой os.pty не принимается: набор сам наблюдает запуск, а не бэкенд теста', async () => {
    // Тип os набора исключает pty; в JS и через приведение типа отказ должен быть понятным, а не «pty не запущен».
    const withOwnPty = (() => ({ pty: fakePty() })) as unknown as NonNullable<AgentSuiteOptions['os']>;
    await assert.rejects(checkAgentContract(provider(), { os: withOwnPty }), (error: unknown) => error instanceof KitError && error.messageCode === 'agentSuite.osPty');
  });

  it('тип os набора не допускает pty', () => {
    // @ts-expect-error -- pty в os набора запрещён типом и рядом с другими полями среды
    const bad: AgentSuiteOptions = { os: () => ({ env: {}, pty: fakePty() }) };
    assert.ok(bad);
  });

  it('набор состоит из шести проверок, имена различны', () => {
    assert.equal(AGENT_CHECK_NAMES.length, 8);
    assert.equal(new Set(AGENT_CHECK_NAMES).size, 8);
  });
});

describe('каркасы наборов', () => {
  it('у каждой обязательной проверки есть источник и имя', () => {
    for (const c of SECRET_SOURCE_REQUIRED_CHECKS) {
      assert.ok(c.name.length > 10 && c.source.includes('sad.md'), c.name);
    }
    assert.equal(SECRET_SOURCE_REQUIRED_CHECKS.length, 5);
  });
});

// Каркасы регистрируют проверки как todo: в отчёте они видны, красными не бывают.
secretSourceContractSuite(provider());
