import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { PluginContext, ProjectSettings, Remote, SettingsField, SettingsValues } from '@cyborg-harness/contracts';
import type { OsEnvironment } from '@cyborg-harness/core';
import { resolvePlugin, startKernel, type InlinePlugin, type TestKernel, type TestPlugin } from './kernel.ts';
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
  readonly name: string;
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
    assert.ok(kernel.active.includes(resolved.id), `${resolved.id} не активирован: ${JSON.stringify(failed)}`);
    assert.ok(consumer, 'потребитель набора не активирован');
    const entry = consumer.contracts.all('cyborg.project-settings', 1).find((x) => x.pluginId === resolved.id);
    assert.ok(entry, `${resolved.id} не отдаёт cyborg.project-settings`);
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
  for (const field of fields) assert.ok(KINDS[field.kind](values[field.id]), `load(${JSON.stringify(projectId)}): значение поля ${field.id} не вида ${field.kind}`);
  return values;
}

const SETTINGS_CHECKS: readonly Check[] = [
  {
    name: 'section - данные: id, название и поля известного вида с подписью, id полей различны',
    async run({ settings }) {
      const section = await settings.section();
      assert.deepEqual(structuredClone(section), section, 'секция не данные');
      assert.ok(typeof section.id === 'string' && section.id !== '', 'section.id');
      assert.ok(typeof section.title === 'string' && section.title !== '', 'section.title');
      if (section.order !== undefined) assert.ok(Number.isFinite(section.order), 'section.order - конечное число');
      assert.equal(Array.isArray(section.fields), true, 'section.fields - список');
      for (const field of section.fields) {
        assert.ok(typeof field.id === 'string' && field.id !== '', 'field.id');
        assert.ok(Object.hasOwn(KINDS, field.kind), `поле ${field.id}: неизвестный вид ${field.kind}`);
        assert.ok(typeof field.label === 'string' && field.label !== '', `поле ${field.id}: нет подписи`);
      }
      assert.equal(new Set(section.fields.map((f) => f.id)).size, section.fields.length, 'id полей повторяются');
    },
  },
  {
    name: 'load без проекта и с незнакомым проектом - значения по умолчанию у каждого поля, по его виду',
    async run(env) {
      const empty = await assertValues(env, null);
      assert.deepEqual(await assertValues(env, 'contract-unknown'), empty, 'незнакомый проект получил не значения по умолчанию');
    },
  },
  {
    name: 'validate: значения по умолчанию годятся, ответ - список строк',
    async run(env) {
      for (const projectId of [null, env.projectId]) assert.deepEqual(await env.settings.validate(projectId, await env.settings.load(projectId)), [], 'значения по умолчанию отвергнуты');
    },
  },
  {
    name: 'save, затем load отдаёт сохранённое по виду поля',
    async run(env) {
      const values = env.values ?? (await env.settings.load(env.projectId));
      assert.deepEqual(await env.settings.validate(env.projectId, values), [], 'значения для сохранения отвергнуты');
      await env.settings.save(env.projectId, values);
      const saved = await assertValues(env, env.projectId);
      for (const [key, value] of Object.entries(values)) assert.deepEqual(saved[key], value, `поле ${key} не сохранено`);
    },
  },
  {
    name: 'onChange отдаёт подписку',
    async run({ settings }) {
      const subscription = await settings.onChange(() => undefined);
      assert.equal(typeof subscription.dispose, 'function');
      subscription.dispose();
    },
  },
  {
    name: 'fileFields, если есть (с 1.1), отдаёт объект значений файла проекта',
    async run({ settings, projectId }) {
      if (settings.fileFields === undefined) return;
      const fields = await settings.fileFields(await settings.load(projectId));
      assert.ok(typeof fields === 'object' && !Array.isArray(fields), 'fileFields - объект');
    },
  },
  {
    name: 'в журнале нет denied и failed: поставщик уложился в свои права',
    async run({ kernel }) {
      assert.deepEqual(
        kernel.journal.filter((e) => e.kind === 'denied' || e.kind === 'failed'),
        [],
        'журнал',
      );
    },
  },
];

/** Имена проверок набора по порядку. */
export const PROJECT_SETTINGS_CHECK_NAMES: readonly string[] = SETTINGS_CHECKS.map((c) => c.name);

/** Прогоняет все проверки на поставщике и бросает на первой неудачной (в сообщении её имя): для проверки самого набора и для запуска вне `node:test`. */
export async function checkProjectSettingsContract(provider: TestPlugin, options: ProjectSettingsSuiteOptions = {}): Promise<void> {
  await using env = await openEnv(provider, options);
  for (const check of SETTINGS_CHECKS) {
    try {
      await check.run(env);
    } catch (error) {
      throw new Error(`${env.providerId}: ${check.name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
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
  void describe(`cyborg.project-settings, общий набор: ${id}`, () => {
    let env: (SettingsEnv & AsyncDisposable) | undefined;
    before(async () => {
      env = await openEnv(provider, options);
    });
    after(async () => {
      await env?.[Symbol.asyncDispose]();
    });
    for (const check of SETTINGS_CHECKS) {
      void test(check.name, async () => {
        assert.ok(env, 'ядро набора не поднялось');
        await check.run(env);
      });
    }
  });
}
