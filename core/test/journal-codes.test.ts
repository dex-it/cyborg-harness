import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DEFAULT_LANGUAGE, msg, registerMessages, renderAll, renderMessage, setLanguage, textField } from '../src/messages.ts';
import { decodeRecord, encodeRecord } from '../src/diagnostics-record.ts';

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
