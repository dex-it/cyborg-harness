import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { load } from '../src/loader.ts';
import { DEFAULT_LANGUAGE, registerMessages, setLanguage } from '../src/messages.ts';
import { forkHosts } from '../src/transports.ts';

// ADR-CH-0020, п. 3: `registerMessages` приложения есть только в главном процессе - шаблоны и язык ядро передаёт хосту. Настоящий процесс хоста.
after(() => setLanguage(DEFAULT_LANGUAGE));

async function refusalFromHost(language: string): Promise<unknown> {
  const kernel = await load({
    apiVersion: PLUGIN_API_VERSION,
    enabled: ['localized'],
    manifests: [{ id: 'localized', version: '1.0.0', engines: { cyborg: '^1' }, commands: { 'localized.refusal': {} } }],
    spawnHost: forkHosts(),
    entry: () => new URL('./fixtures/localized.ts', import.meta.url).href,
    language,
  });
  try {
    return await kernel.run('localized.refusal');
  } finally {
    await kernel.unload();
  }
}

test('свой язык приложения действует в процессе хоста: отказ хоста идёт его шаблоном', async () => {
  registerMessages('host-test', { 'registry.notRequired': 'contract is not declared' });
  assert.equal(await refusalFromHost('host-test'), 'contract is not declared');
});

test('своя формулировка языка по умолчанию тоже действует в хосте', async () => {
  registerMessages(DEFAULT_LANGUAGE, { 'registry.notRequired': 'своя формулировка приложения' });
  assert.equal(await refusalFromHost(DEFAULT_LANGUAGE), 'своя формулировка приложения');
});
