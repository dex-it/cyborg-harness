import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { PluginContext, ProjectSettings, Remote, SettingsField, SettingsValues } from '@cyborg-harness/contracts';
import { renderMessage, type Message, type OsEnvironment } from '@cyborg-harness/core';
import { resolvePlugin, startKernel, type InlinePlugin, type TestKernel, type TestPlugin } from './kernel.ts';
import { KitError, msg, tr } from './messages.ts';
import { sandbox, type Sandbox } from './sandbox.ts';

export interface ProjectSettingsSuiteOptions {
  /** Среда поставщика, например подставные программы в PATH. Получает песочницу набора. Без неё работает среда `startKernel` по умолчанию. */
  readonly os?: (box: Sandbox) => Partial<OsEnvironment> | Promise<Partial<OsEnvironment>>;
  /** Плагины, без которых поставщик не активируется (его `requires`). */
  readonly plugins?: readonly TestPlugin[];
  /** Id проекта, под которым набор сохраняет значения: поставщику, сверяющему проект, назовите существующий. */
  readonly projectId?: string;
  /** Значения не по умолчанию, которые поставщик принимает: набор сохраняет их и читает обратно. Без них сохраняются значения по умолчанию. */
  readonly values?: SettingsValues;
}

/** Потребитель набора вместо `projects`: единственный плагин, который зовёт контракт. */
const CONSUMER_ID = 'contract-consumer';

interface SettingsEnv {
  readonly kernel: TestKernel;
  readonly providerId: string;
  readonly settings: Remote<ProjectSettings>;
  readonly projectId: string;
  readonly values: SettingsValues | undefined;
}

interface Check {
  readonly title: Message;
  run(env: SettingsEnv): Promise<void>;
}

async function openEnv(provider: TestPlugin, options: ProjectSettingsSuiteOptions): Promise<SettingsEnv & AsyncDisposable> {
  const resolved = resolvePlugin(provider);
  const box = await sandbox('cyborg-settings-suite-');
  let consumer: PluginContext | undefined;
  const probe: InlinePlugin = {
    manifest: { id: CONSUMER_ID, version: '1.0.0', engines: { cyborg: '^1' }, consumes: { 'cyborg.project-settings': '^1' } },
    module: {
      activate(ctx) {
        consumer = ctx;
      },
    },
  };
  let kernel: TestKernel | undefined;
  try {
    const os = await options.os?.(box);
    kernel = await startKernel({ plugins: [provider, ...(options.plugins ?? []), probe], ...(os && { os }) });
    const failed = kernel.journal.filter((e) => e.kind === 'failed' || e.kind === 'invalid' || e.kind === 'rejected');
    assert.ok(kernel.active.includes(resolved.id), tr('kit.notActivated', { id: resolved.id, entries: JSON.stringify(failed) }));
    assert.ok(consumer, tr('kit.consumerNotActivated'));
    const entry = consumer.contracts.all('cyborg.project-settings', 1).find((x) => x.pluginId === resolved.id);
    assert.ok(entry, tr('kit.notProvided', { id: resolved.id, contract: 'cyborg.project-settings' }));
    const live = kernel;
    return {
      kernel: live,
      providerId: resolved.id,
      settings: entry.impl,
      projectId: options.projectId ?? 'contract-project',
      values: options.values,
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

const KINDS: Readonly<Record<SettingsField['kind'], (value: unknown) => boolean>> = {
  boolean: (v) => typeof v === 'boolean',
  text: (v) => typeof v === 'string',
  list: (v) => Array.isArray(v) && v.every((item) => typeof item === 'string'),
};

/** Значение есть у каждого поля и отвечает его виду: объект со ссылкой на секрет или сам секрет-объект вида поля не имеет. */
async function assertValues({ settings }: SettingsEnv, projectId: string | null): Promise<SettingsValues> {
  const { fields } = await settings.section();
  const values = await settings.load(projectId);
  for (const field of fields) assert.ok(KINDS[field.kind](values[field.id]), tr('settingsSuite.wrongKind', { projectId: JSON.stringify(projectId), field: field.id, kind: field.kind }));
  return values;
}

const SETTINGS_CHECKS: readonly Check[] = [
  {
    title: msg('settingsSuite.sectionCheck'),
    async run({ settings }) {
      const section = await settings.section();
      assert.deepEqual(structuredClone(section), section, tr('settingsSuite.sectionNotData'));
      assert.ok(typeof section.id === 'string' && section.id !== '', 'section.id');
      assert.ok(typeof section.title === 'string' && section.title !== '', 'section.title');
      if (section.order !== undefined) assert.ok(Number.isFinite(section.order), tr('settingsSuite.orderFinite'));
      assert.equal(Array.isArray(section.fields), true, tr('settingsSuite.fieldsList'));
      for (const field of section.fields) {
        assert.ok(typeof field.id === 'string' && field.id !== '', 'field.id');
        assert.ok(Object.hasOwn(KINDS, field.kind), tr('settingsSuite.unknownKind', { field: field.id, kind: field.kind }));
        assert.ok(typeof field.label === 'string' && field.label !== '', tr('settingsSuite.noLabel', { field: field.id }));
      }
      assert.equal(new Set(section.fields.map((f) => f.id)).size, section.fields.length, tr('settingsSuite.duplicateIds'));
    },
  },
  {
    title: msg('settingsSuite.defaultsCheck'),
    async run(env) {
      const empty = await assertValues(env, null);
      assert.deepEqual(await assertValues(env, 'contract-unknown'), empty, tr('settingsSuite.unknownNotDefaults'));
    },
  },
  {
    title: msg('settingsSuite.validateCheck'),
    async run(env) {
      for (const projectId of [null, env.projectId]) assert.deepEqual(await env.settings.validate(projectId, await env.settings.load(projectId)), [], tr('settingsSuite.defaultsRejected'));
    },
  },
  {
    title: msg('settingsSuite.saveCheck'),
    async run(env) {
      const values = env.values ?? (await env.settings.load(env.projectId));
      assert.deepEqual(await env.settings.validate(env.projectId, values), [], tr('settingsSuite.valuesRejected'));
      await env.settings.save(env.projectId, values);
      const saved = await assertValues(env, env.projectId);
      for (const [key, value] of Object.entries(values)) assert.deepEqual(saved[key], value, tr('settingsSuite.notSaved', { field: key }));
    },
  },
  {
    title: msg('settingsSuite.onChangeCheck'),
    async run({ settings }) {
      const subscription = await settings.onChange(() => undefined);
      assert.equal(typeof subscription.dispose, 'function');
      subscription.dispose();
    },
  },
  {
    title: msg('settingsSuite.fileFieldsCheck'),
    async run({ settings, projectId }) {
      if (settings.fileFields === undefined) return;
      const fields = await settings.fileFields(await settings.load(projectId));
      assert.ok(typeof fields === 'object' && !Array.isArray(fields), tr('settingsSuite.fileFieldsObject'));
    },
  },
  {
    title: msg('settingsSuite.journalCheck'),
    async run({ kernel }) {
      assert.deepEqual(
        kernel.journal.filter((e) => e.kind === 'denied' || e.kind === 'failed'),
        [],
        tr('kit.journal'),
      );
    },
  },
];

/** Имена проверок набора по порядку. */
export const PROJECT_SETTINGS_CHECK_NAMES: readonly string[] = SETTINGS_CHECKS.map((c) => renderMessage(c.title));

/** Прогоняет все проверки на поставщике и бросает на первой неудачной (в сообщении её имя): для проверки самого набора и для запуска вне `node:test`. */
export async function checkProjectSettingsContract(provider: TestPlugin, options: ProjectSettingsSuiteOptions = {}): Promise<void> {
  await using env = await openEnv(provider, options);
  for (const check of SETTINGS_CHECKS) {
    try {
      await check.run(env);
    } catch (error) {
      throw new KitError(msg('kit.checkFailed', { provider: env.providerId, check: check.title, error: error instanceof Error ? error.message : String(error) }), { cause: error });
    }
  }
}

/**
 * Общий набор тестов `cyborg.project-settings`: один и тот же для встроенных и сторонних поставщиков. Вызывается на верхнем уровне тестового файла:
 *
 *     projectSettingsContractSuite('/path/to/my-plugin', { values: { enabled: true } });
 *
 * Поставщик - каталог плагина или плагин из кода. Потребителя и ядро набор поднимает сам.
 */
export function projectSettingsContractSuite(provider: TestPlugin, options: ProjectSettingsSuiteOptions = {}): void {
  const { id } = resolvePlugin(provider);
  void describe(tr('settingsSuite.title', { id }), () => {
    let env: (SettingsEnv & AsyncDisposable) | undefined;
    before(async () => {
      env = await openEnv(provider, options);
    });
    after(async () => {
      await env?.[Symbol.asyncDispose]();
    });
    for (const check of SETTINGS_CHECKS) {
      void test(renderMessage(check.title), async () => {
        assert.ok(env, tr('kit.kernelNotStarted'));
        await check.run(env);
      });
    }
  });
}
