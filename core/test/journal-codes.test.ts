import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { PluginContext } from '@cyborg-harness/contracts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { load, type JournalEntry, type Kernel } from '../src/loader.ts';
import { DEFAULT_LANGUAGE, msg, registerMessages, renderAll, renderMessage, setLanguage, textField } from '../src/messages.ts';
import { decodeRecord, encodeRecord } from '../src/diagnostics-record.ts';
import { forkHosts, inlineHosts } from '../src/transports.ts';
import { waitFor } from './wait-for.ts';

// ADR-CH-0020, п. 5: рядом с готовым текстом запись журнала несёт код и параметры.
after(() => setLanguage(DEFAULT_LANGUAGE));

test('поле записи: текст на языке процесса и соседнее поле кода; чужой текст - без кода', () => {
  registerMessages('journal-test', { 'key.noCommand': 'no such command' });
  const reason = msg('key.noCommand');
  assert.deepEqual(textField('reason', reason), { reason: renderMessage(reason), reasonMessage: reason });
  assert.deepEqual(textField('error', 'чужой текст'), { error: 'чужой текст' });
  setLanguage('journal-test');
  assert.deepEqual(textField('reason', reason), { reason: 'no such command', reasonMessage: reason });
  assert.deepEqual(renderAll([reason, 'as is']), ['no such command', 'as is']);
});

test('код и параметры переживают файл диагностики, запись без них читается как прежде', () => {
  const entry = { pluginId: 'p', kind: 'skipped', ...textField('reason', msg('activation.providerInactive', { providerId: 'a', contract: 'c' })) } as const;
  for (const written of [entry, { pluginId: 'p', kind: 'skipped', reason: 'прежняя запись' } as const]) {
    const stored = decodeRecord(encodeRecord(1, { src: 'journal', at: 2, entry: written }));
    assert.deepEqual(stored?.record, { src: 'journal', at: 2, entry: written });
  }
});

const entry = <K extends JournalEntry['kind']>(k: Kernel, kind: K) => k.journal.find((e): e is Extract<JournalEntry, { kind: K }> => e.kind === kind);
const undeclared = (consumerId: string) => ({ code: 'registry.notRequired', params: { consumerId, contract: 'test.undeclared' } });

test('отказ ядра в активации - errorMessage записи failed, пропуск потребителя - reasonMessage записи skipped', async () => {
  const manifest = (id: string, fields: Record<string, unknown>) => ({ id, version: '1.0.0', engines: { cyborg: '^1' }, ...fields });
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    enabled: ['provider', 'consumer'],
    manifests: [manifest('provider', { provides: { 'test.thing': '1.0' } }), manifest('consumer', { requires: { 'test.thing': '^1' } })],
    spawnHost: inlineHosts(async () => ({ activate: (ctx: PluginContext) => void (ctx.contracts.get as (contract: string, major: number) => unknown)('test.undeclared', 1) })),
  });
  try {
    assert.deepEqual(entry(k, 'failed')?.errorMessage, undeclared('provider'));
    assert.equal(entry(k, 'skipped')?.reasonMessage?.code, 'activation.providerInactive');
  } finally {
    await k.unload();
  }
});

test('необработанный отказ ядра в процессе хоста - errorMessage записи unhandled-rejection', async () => {
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    enabled: ['rejecting'],
    manifests: [{ id: 'rejecting', version: '1.0.0', engines: { cyborg: '^1' }, commands: { 'rejecting.go': {} } }],
    spawnHost: forkHosts(),
    entry: () => new URL('./fixtures/rejecting.ts', import.meta.url).href,
  });
  try {
    await k.run('rejecting.go');
    await waitFor('запись unhandled-rejection в журнале', () => entry(k, 'unhandled-rejection') !== undefined);
    assert.deepEqual(entry(k, 'unhandled-rejection')?.errorMessage, undeclared('rejecting'));
  } finally {
    await k.unload();
  }
});
