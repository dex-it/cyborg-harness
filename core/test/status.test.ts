import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { JournalEntry } from '../src/loader.ts';
import { describeEntry, entryLevel, entryPlugins, isLifecycleEntry, pluginStatuses } from '../src/status.ts';
import { renderMessage } from '../src/messages.ts';
import { textBy } from './message-text.ts';

const { text: say } = textBy(renderMessage);

const view = (journal: JournalEntry[]) => pluginStatuses(journal).map((s) => `${s.id}:${s.state}:${s.cause?.kind}:${s.revivable ? 'R' : '-'}`);

test('ST-1001/8: состояние по журналу: работает, перезапуск хоста, выключен сторожем, брошенный хост, не включён', () => {
  const journal: JournalEntry[] = [
    { pluginId: 'old', kind: 'disabled' },
    { pluginId: 'bad', kind: 'rejected', reasons: [{ kind: 'missing', contract: 'x', range: '^1' }] },
    { pluginId: 'a', kind: 'activated', hostId: 'h', ms: 3 },
    { pluginId: 'b', kind: 'activated', hostId: 'h', ms: 3 },
    { pluginId: 'c', kind: 'activated', hostId: 'g', ms: 3 },
    { kind: 'host-down', hostId: 'h', reason: 'hang', culprits: ['a'], plugins: ['a', 'b'], affects: ['c'] },
    { pluginId: 'a', kind: 'switched-off', strikes: 3, affects: ['c'] },
    { kind: 'host-restart', hostId: 'h', plugins: ['b'] },
  ];
  assert.deepEqual(view(journal), ['old:disabled:disabled:-', 'bad:stopped:rejected:-', 'a:stopped:switched-off:R', 'b:restarting:host-down:-', 'c:active:activated:-']);

  journal.push({ pluginId: 'b', kind: 'activated', hostId: 'h', ms: 4 }, { kind: 'host-down', hostId: 'g', reason: 'crash', culprits: [], plugins: ['c'], affects: [] });
  journal.push({ kind: 'host-abandoned', hostId: 'g', failures: 3, plugins: ['c'] });
  assert.deepEqual(view(journal).slice(2), ['a:stopped:switched-off:R', 'b:active:activated:-', 'c:stopped:host-abandoned:R']);

  journal.push({ pluginId: 'a', kind: 'revived' });
  assert.equal(view(journal)[2], 'a:restarting:revived:-');
});

test('ST-1002/3, ST-4005/1: запись журнала словами и уровень', () => {
  const down: JournalEntry = { kind: 'host-down', hostId: 'ui', reason: 'crash', culprits: ['echo'], plugins: ['echo'], affects: ['probe'] };
  assert.equal(describeEntry(down), say('status.hostDown', { hostId: 'ui', failure: { code: 'hostPool.crash' }, blame: { code: 'status.culprits', params: { culprits: 'echo' } }, plugins: 'echo' }) + say('status.affected', { affects: 'probe' }));
  assert.equal(entryLevel(down), 'warn');
  const off: JournalEntry = { pluginId: 'echo', kind: 'switched-off', strikes: 2, affects: [] };
  assert.equal(describeEntry(off), say('status.switchedOff', { strikes: 2 }));
  assert.equal(entryLevel(off), 'error');
  assert.equal(describeEntry({ pluginId: 'x', kind: 'rejected', reasons: [{ kind: 'cycle', members: ['x', 'y', 'x'] }] }), say('status.cycle', { members: 'x → y → x' }));
  const expired: JournalEntry = { pluginId: 'agent', kind: 'pty-expired', id: 'pty-2', program: 'claude', graceMs: 60_000 };
  assert.equal(describeEntry(expired), say('status.ptyExpired', { id: 'pty-2', program: 'claude', graceMs: 60 }));
  assert.equal(entryLevel(expired), 'warn');
  assert.deepEqual(pluginStatuses([{ pluginId: 'agent', kind: 'activated', hostId: 'h', ms: 1 }, expired]).map((s) => s.state), ['active']);
  assert.equal(
    describeEntry({ pluginId: 'rogue', kind: 'rejected', reasons: [{ kind: 'reserved', what: 'provides', name: 'cyborg.agent', prefix: 'cyborg.' }] }),
    say('status.reservedContract', { name: 'cyborg.agent', prefix: 'cyborg.' }),
  );
  assert.equal(
    describeEntry({ pluginId: 'cyborg.x', kind: 'rejected', reasons: [{ kind: 'reserved', what: 'id', name: 'cyborg.x', prefix: 'cyborg.' }] }),
    say('status.reservedId', { name: 'cyborg.x', prefix: 'cyborg.' }),
  );
});

test('ST-4005/1: записи журнала из окна «Плагины Cyborg» - invalid, not-found, rejected, failed, denied, host-down, key-conflict - у каждой описание словами и уровень', () => {
  const cases: [JournalEntry, string, 'info' | 'warn' | 'error'][] = [
    [{ pluginId: 'a', kind: 'invalid', errors: ['нет поля version', 'id не строка'] }, say('status.manifestErrors', { errors: 'нет поля version; id не строка' }), 'error'],
    [{ pluginId: 'a', kind: 'not-found' }, say('status.notFound'), 'error'],
    [{ pluginId: 'a', kind: 'rejected', reasons: [{ kind: 'cycle', members: ['a', 'b', 'a'] }] }, say('status.cycle', { members: 'a → b → a' }), 'error'],
    [{ pluginId: 'a', kind: 'failed', hostId: 'h', error: 'нет ключа' }, say('status.failed', { hostId: 'h', error: 'нет ключа' }), 'error'],
    [{ pluginId: 'a', kind: 'denied', method: 'fs.readText', detail: 'вне области fs.read: /etc/passwd' }, `${say('status.deniedOs')}: вне области fs.read: /etc/passwd`, 'warn'],
    [{ kind: 'host-down', hostId: 'h', reason: 'hang', culprits: [], plugins: ['a'], affects: [] }, say('status.hostDown', { hostId: 'h', failure: { code: 'hostPool.hang' }, blame: { code: 'status.noCulprit' }, plugins: 'a' }), 'warn'],
    [{ pluginId: 'a', kind: 'key-conflict', key: 'mod+k', command: 'a.go', winner: 'b' }, say('status.keyConflict', { key: 'mod+k', command: 'a.go', winner: 'b', winner2: 'b' }), 'warn'],
  ];
  assert.deepEqual(
    cases.map(([e]) => [e.kind, describeEntry(e), entryLevel(e)]),
    cases.map(([e, text, level]) => [e.kind, text, level]),
  );
});

test('ST-1001/10: host-own-grouped словами называет группу и соседей, уровень warn, состояния плагину не меняет', () => {
  const grouped: JournalEntry = { pluginId: 'editor', kind: 'host-own-grouped', group: 'ui', neighbours: ['tabs', 'preview'] };
  assert.equal(describeEntry(grouped), say('status.hostOwnGrouped', { group: 'ui', neighbours: 'tabs, preview' }));
  assert.equal(entryLevel(grouped), 'warn');
  assert.deepEqual(entryPlugins(grouped), ['editor']);
  assert.equal(isLifecycleEntry(grouped), false);
  assert.deepEqual(view([{ pluginId: 'editor', kind: 'activated', hostId: 'ui', ms: 1 }, grouped]), ['editor:active:activated:-']);
});

test('ST-5003/3, ST-5003/4: вызов устаревшего члена: словами с вызывающим, поставщиком и повторами, уровень warn, состояние плагинов не меняет, виден обоим', () => {
  const call: JournalEntry = { pluginId: 'tabs', kind: 'deprecated-call', provider: 'sessions', contract: 'cyborg.sessions', member: 'list' };
  const deprecated = say('status.deprecatedCall', { pluginId: 'tabs', contract: 'cyborg.sessions', member: 'list', provider: 'sessions' });
  assert.equal(describeEntry(call), deprecated);
  assert.equal(describeEntry({ ...call, repeats: 41 }), say('status.repeated', { entry: deprecated, repeats: 41, deniedWindowMs: 5 }));
  assert.equal(entryLevel(call), 'warn');
  assert.deepEqual(entryPlugins(call), ['tabs', 'sessions']);
  const journal: JournalEntry[] = [
    { pluginId: 'tabs', kind: 'activated', hostId: 'h', ms: 1 },
    { pluginId: 'sessions', kind: 'activated', hostId: 'h', ms: 1 },
    call,
  ];
  assert.deepEqual(view(journal), ['tabs:active:activated:-', 'sessions:active:activated:-']);
  assert.deepEqual(view([call]), [], 'запись о вызове сама плагин в списке не заводит');
});

test('isLifecycleEntry: записи о работе плагина - да, отказы, вызовы устаревшего, сроки pty и выбор хоста - нет', () => {
  const lifecycle: JournalEntry[] = [
    { pluginId: 'a', kind: 'activated', hostId: 'h', ms: 1 },
    { pluginId: 'a', kind: 'skipped', reason: 'нет поставщика' },
    { pluginId: 'a', kind: 'unloaded', by: 'b' },
    { pluginId: 'a', kind: 'failed', hostId: 'h', error: 'x' },
    { pluginId: 'a', kind: 'revived' },
    { pluginId: 'a', kind: 'switched-off', strikes: 1, affects: [] },
  ];
  const aside: JournalEntry[] = [
    { pluginId: 'a', kind: 'denied', method: 'fs.readText', detail: '/etc/hostname', repeats: 2 },
    { pluginId: 'a', kind: 'deprecated-call', provider: 'b', contract: 'c.d', member: 'm' },
    { pluginId: 'a', kind: 'pty-expired', id: 'pty-1', program: 'sh', graceMs: 1 },
    { pluginId: 'a', kind: 'key-conflict', key: 'mod+k', command: 'a.go', winner: 'b' },
    { pluginId: 'a', kind: 'unhandled-rejection', error: 'x' },
    { pluginId: 'a', kind: 'host-isolated', group: 'g', hostId: 'h' },
    { pluginId: 'a', kind: 'host-own-grouped', group: 'g', neighbours: ['b'] },
    { pluginId: 'a', kind: 'third-party' },
    { kind: 'key-ignored', key: 'mod+x', command: null, reason: 'нет команды' },
    { kind: 'trace-args', limit: 4096 },
  ];
  assert.deepEqual(lifecycle.filter((e) => !isLifecycleEntry(e)), []);
  assert.deepEqual(aside.filter(isLifecycleEntry), []);
  // Состояние по журналу прежнее: запись не жизненного цикла после unloaded не будит плагин и не меняет причину остановки.
  const stopped = pluginStatuses([lifecycle[0]!, lifecycle[2]!, ...aside]);
  assert.deepEqual(stopped.map((s) => [s.id, s.state, s.cause?.kind]), [['a', 'stopped', 'unloaded']]);
});

test('запись trace-args (K-33): предупреждение словами с пределом, плагинов не касается, жизненным циклом не является', () => {
  const entry: JournalEntry = { kind: 'trace-args', limit: 4096 };
  assert.equal(describeEntry(entry), say('status.traceArgs', { limit: 4096 }));
  assert.equal(entryLevel(entry), 'warn');
  assert.deepEqual(entryPlugins(entry), []);
  assert.equal(isLifecycleEntry(entry), false);
});
