import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PluginModule, ProjectSettings, SettingsSection, SettingsValues } from '@cyborg-harness/contracts';
import { checkProjectSettingsContract, PROJECT_SETTINGS_CHECK_NAMES, projectSettingsContractSuite, type InlinePlugin } from '../src/index.ts';

const SECTION: SettingsSection = {
  id: 'fake',
  title: 'Фальшивая секция',
  fields: [
    { id: 'on', kind: 'boolean', label: 'Включено' },
    { id: 'name', kind: 'text', label: 'Имя' },
    { id: 'hosts', kind: 'list', label: 'Хосты' },
  ],
};

/** Поставщик из кода теста; `override` перекрывает члены хорошего. */
function provider(override: Partial<ProjectSettings> = {}): InlinePlugin {
  const saved = new Map<string, SettingsValues>();
  const impl: ProjectSettings = {
    section: async () => SECTION,
    load: async (projectId) => (projectId === null ? undefined : saved.get(projectId)) ?? { on: false, name: '', hosts: [] },
    validate: async () => [],
    save: async (projectId, values) => void saved.set(projectId, values),
    onChange: () => ({ dispose: () => undefined }),
    ...override,
  };
  const module: PluginModule = { activate: (ctx) => void ctx.contracts.provide('cyborg.project-settings', '1.0', impl) };
  return { manifest: { id: 'fake-settings', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.project-settings': '1.0' } }, module };
}

const values = { on: true, name: 'x', hosts: ['a', 'b'] };

projectSettingsContractSuite(provider(), { values });

describe('набор cyborg.project-settings на плохих поставщиках', () => {
  it('хороший поставщик проходит и через checkProjectSettingsContract', async () => {
    await checkProjectSettingsContract(provider(), { values });
    assert.equal(new Set(PROJECT_SETTINGS_CHECK_NAMES).size, PROJECT_SETTINGS_CHECK_NAMES.length);
  });

  const bad: readonly (readonly [string, Partial<ProjectSettings>, RegExp])[] = [
    ['поля с одним id', { section: async () => ({ ...SECTION, fields: [SECTION.fields[0]!, SECTION.fields[0]!] }) }, /section - данные.*id полей повторяются/],
    ['нет значения по умолчанию у поля', { load: async () => ({ on: false, name: '' }) }, /load без проекта.*поля hosts не вида list/],
    ['вместо значения - ссылка на секрет', { load: async () => ({ on: false, name: { $secret: 'token' }, hosts: [] }) }, /load без проекта.*поля name не вида text/],
    ['значения по умолчанию отвергнуты', { validate: async () => ['не годится'] }, /validate: значения по умолчанию/],
    ['save ничего не сохраняет', { save: async () => undefined }, /save, затем load.*не сохранено/],
  ];
  for (const [name, override, message] of bad) {
    it(name, async () => {
      await assert.rejects(checkProjectSettingsContract(provider(override), { values }), message);
    });
  }
});
