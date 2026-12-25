import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inlineHosts, type JournalEntry, type PluginModule } from '@cyborg-harness/core';
import { writeDelivery } from '@cyborg-harness/core/delivery';
import { generateSigningKey, hashFiles, renderIntegrity, signIntegrity, signRevocations, type SigningKey } from '@cyborg-harness/core/integrity';
import { PluginsService, startPlugins, type StartOptions } from '../src/plugins.ts';
import { like, textOf } from './message-like.ts';

// TR-11 (ADR-CH-0017): адаптер открывает хранилище доверия, применяет список отзыва и проверяет пакеты перед запуском; причина отказа доходит до окна «Плагины Cyborg».
// Хост здесь - inlineHosts с настоящим import(): так проверенные байты идут тем же путём, что в хосте процесса.
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-provenance-'));
const importer = (entry: string) => import(entry).then((m: { default: PluginModule }) => m.default);
const CODE = 'export default { activate() {} };\n';
/** Строка окна о происхождении пакета: плагин не запущен или запущен с предупреждением. */
const aboutProvenance = (line: string) => like('status.integritySkipped').test(line) || like('status.integrityWarned').test(line);
const NOW = Date.parse('2026-11-13T12:00:00Z');
const DAY = 86_400_000;

function plugin(dir: string, id: string, options: { key?: SigningKey; version?: string; code?: string } = {}): string {
  const home = path.join(dir, id);
  const version = options.version ?? '1.0.0';
  const files = { 'manifest.json': JSON.stringify({ id, version, engines: { cyborg: '^1' } }), 'index.mjs': options.code ?? CODE };
  fs.mkdirSync(home, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(home, name), text);
  if (options.key !== undefined) {
    const map = new Map(Object.entries(files).map(([name, text]) => [name, Buffer.from(text)]));
    fs.writeFileSync(path.join(home, 'integrity.json'), renderIntegrity(signIntegrity({ id, version, files: hashFiles(map), notAfter: new Date(NOW + DAY) }, options.key.secretKey)));
  }
  return home;
}

function setup(enabled: string[]): { userData: string; builtinDir: string; user: string } {
  const userData = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled } }));
  return { userData, builtinDir: tmp(), user: path.join(userData, 'plugins') };
}

async function start(base: Omit<StartOptions, 'spawnHost' | 'log'>) {
  const service = new PluginsService({ changed: () => {}, alert: () => {} }, () => NOW);
  await service.start({ ...base, spawnHost: inlineHosts(importer), log: () => {} });
  return service;
}

test('ST-3009/4: каталог пользователя: неподписанный пакет не запущен, окно называет причину словами и позволяет «Включить снова»', async (t) => {
  const { userData, builtinDir, user } = setup(['notes']);
  plugin(user, 'notes');
  const service = await start({ userData, builtinDir, userPlugins: true, trust: { releaseKeys: [], now: () => NOW } });
  t.after(() => service.unload());
  const row = service.snapshot().plugins.find((r) => r.id === 'notes');
  assert.equal(row?.state, 'stopped');
  assert.equal(row.revivable, true);
  assert.equal(row.origin, 'user');
  assert.ok(row.reason?.startsWith(textOf('status.integritySkipped', { reason: { code: 'integrity.notSigned', params: { integrityFile: 'integrity.json' } } })), row.reason);
  const line = service.snapshot().journal.find((j) => j.text.includes('integrity.json'));
  assert.deepEqual([line?.level, line?.plugins], ['error', ['notes']]);
});

test('ST-3009/4: подписанный ключом из trust.json пакет запущен, версия записана в trust.json (0600); тот же пакет без ключа - нет', async (t) => {
  const key = generateSigningKey();
  const { userData, builtinDir, user } = setup(['notes']);
  plugin(user, 'notes', { key, version: '1.4.0' });
  fs.writeFileSync(path.join(userData, 'trust.json'), JSON.stringify({ format: 1, publishers: { [key.keyId]: { publicKey: key.publicKey, name: 'Acme' } } }));
  const service = await start({ userData, builtinDir, userPlugins: true, trust: { now: () => NOW } });
  t.after(() => service.unload());
  assert.equal(service.snapshot().plugins.find((r) => r.id === 'notes')?.state, 'active');
  const stored = JSON.parse(fs.readFileSync(path.join(userData, 'trust.json'), 'utf8')) as { versions: Record<string, string>; publishers: Record<string, { name: string }> };
  assert.equal(stored.versions.notes, '1.4.0');
  assert.equal(stored.publishers[key.keyId]?.name, 'Acme');
  assert.equal(fs.statSync(path.join(userData, 'trust.json')).mode & 0o777, 0o600);

  const other = setup(['notes']);
  plugin(other.user, 'notes', { key, version: '1.4.0' });
  const refused = await start({ ...other, userPlugins: true, trust: { now: () => NOW } });
  t.after(() => refused.unload());
  assert.match(refused.snapshot().plugins.find((r) => r.id === 'notes')?.reason ?? '', like('integrity.keyUntrusted', { keyId: key.keyId }));
});

test('ST-3009/4: список отзыва, подписанный ключом поставки, останавливает плагин с отозванным ключом; чужая подпись списка названа в problems', async (t) => {
  const publisher = generateSigningKey();
  const release = generateSigningKey();
  const { userData, builtinDir, user } = setup(['notes']);
  plugin(user, 'notes', { key: publisher });
  fs.writeFileSync(path.join(userData, 'trust.json'), JSON.stringify({ format: 1, publishers: { [publisher.keyId]: { publicKey: publisher.publicKey } } }));
  const forged = signRevocations({ serial: 1, keys: { [publisher.keyId]: 'подделка' }, issuedAt: new Date(NOW), notAfter: new Date(NOW + DAY) }, generateSigningKey().secretKey);
  fs.writeFileSync(path.join(userData, 'revocations.json'), forged);
  const first = await start({ userData, builtinDir, userPlugins: true, trust: { releaseKeys: [release.publicKey], now: () => NOW } });
  assert.equal(first.snapshot().plugins.find((r) => r.id === 'notes')?.state, 'active', 'список чужого ключа не действует');
  assert.ok(first.snapshot().problems.some((p) => like('electron.trust.revocationList', { reason: { code: 'trust.listKeyNotAllowed' } }).test(p)), first.snapshot().problems.join('\n'));
  await first.unload();

  fs.writeFileSync(path.join(userData, 'revocations.json'), signRevocations({ serial: 1, keys: { [publisher.keyId]: 'утёк' }, issuedAt: new Date(NOW), notAfter: new Date(NOW + DAY) }, release.secretKey));
  const second = await start({ userData, builtinDir, userPlugins: true, trust: { releaseKeys: [release.publicKey], now: () => NOW } });
  t.after(() => second.unload());
  const row = second.snapshot().plugins.find((r) => r.id === 'notes');
  assert.equal(row?.state, 'stopped');
  assert.ok(row.reason?.includes(textOf('integrity.keyRevoked', { keyId: publisher.keyId })), row.reason);

  // Тот же неистёкший список при следующем запуске: он уже применён, говорить о нём нечего.
  const repeat = await start({ userData, builtinDir, userPlugins: true, trust: { releaseKeys: [release.publicKey], now: () => NOW } });
  t.after(() => repeat.unload());
  assert.equal(repeat.snapshot().plugins.find((r) => r.id === 'notes')?.state, 'stopped');
  assert.deepEqual(repeat.snapshot().problems.filter((p) => like('electron.trust.revocationList').test(p) || like('electron.trust.revocationStale').test(p)), []);

  // Устаревший список: отзыв действует, окно предупреждает.
  const third = await start({ userData, builtinDir, userPlugins: true, trust: { releaseKeys: [release.publicKey], now: () => NOW + 3 * DAY } });
  t.after(() => third.unload());
  assert.equal(third.snapshot().plugins.find((r) => r.id === 'notes')?.state, 'stopped');
  assert.ok(third.snapshot().problems.some((p) => like('electron.trust.revocationStale').test(p)));
});

test('ST-3009/4: trust.json повреждён - проверка отказывает с причиной, файл не стёрт; назван в problems', async (t) => {
  const { userData, builtinDir, user } = setup(['notes']);
  plugin(user, 'notes', { key: generateSigningKey() });
  fs.writeFileSync(path.join(userData, 'trust.json'), '{ битый');
  const service = await start({ userData, builtinDir, userPlugins: true, trust: { now: () => NOW } });
  t.after(() => service.unload());
  const snapshot = service.snapshot();
  assert.match(snapshot.plugins.find((r) => r.id === 'notes')?.reason ?? '', like('integrity.unparsed', { integrityFile: 'trust.json' }));
  assert.ok(snapshot.problems.some((p) => like('electron.trust.storeClosed', { error: { code: 'integrity.unparsed', params: { integrityFile: 'trust.json' } } }).test(p)));
  assert.equal(fs.readFileSync(path.join(userData, 'trust.json'), 'utf8'), '{ битый');
});

test('ST-3009/5: поставка по умолчанию в режиме «предупреждать»: подмена файла записана и показана, плагин запущен; целая поставка чиста', async (t) => {
  const { userData, builtinDir } = setup(['files']);
  const home = plugin(builtinDir, 'files');
  await writeDelivery(builtinDir);
  const clean = await start({ userData, builtinDir, trust: { now: () => NOW } });
  assert.deepEqual(clean.snapshot().journal.filter((j) => aboutProvenance(j.text)), [], 'целая поставка без записей');
  assert.equal(clean.snapshot().plugins.find((r) => r.id === 'files')?.state, 'active');
  await clean.unload();

  fs.appendFileSync(path.join(home, 'index.mjs'), '// подмена');
  const tampered = await start({ userData, builtinDir, trust: { now: () => NOW } });
  t.after(() => tampered.unload());
  const row = tampered.snapshot().plugins.find((r) => r.id === 'files');
  assert.equal(row?.state, 'active', 'warn не останавливает');
  assert.equal(row.origin, 'bundled');
  const line = tampered.snapshot().journal.find((j) => j.plugins.includes('files') && like('status.integrityWarned').test(j.text));
  assert.equal(line?.level, 'warn');
  assert.ok(line.text.includes(textOf('integrity.modifiedAfterRelease', { modified: 'index.mjs' })), line.text);
});

test('ST-3009/5: режим «отказывать» для поставки включается настройкой; режим стенда поставку не проверяет', async (t) => {
  const { userData, builtinDir } = setup(['files']);
  const home = plugin(builtinDir, 'files');
  await writeDelivery(builtinDir);
  fs.appendFileSync(path.join(home, 'index.mjs'), '// подмена');
  const strict = await start({ userData, builtinDir, trust: { modes: { bundled: 'enforce' }, now: () => NOW } });
  t.after(() => strict.unload());
  assert.equal(strict.snapshot().plugins.find((r) => r.id === 'files')?.state, 'stopped');
  const stand = await start({ userData, builtinDir, builtinMode: 'stand', trust: { modes: { bundled: 'enforce' }, now: () => NOW } });
  t.after(() => stand.unload());
  assert.equal(stand.snapshot().plugins.find((r) => r.id === 'files')?.state, 'active');
  assert.deepEqual(stand.snapshot().journal.filter((j) => aboutProvenance(j.text)), []);
});

test('ST-3009/3: startPlugins без trust не проверяет ничего (прежнее поведение)', async (t) => {
  const { userData, builtinDir, user } = setup(['notes']);
  plugin(user, 'notes');
  const kernel = await startPlugins({ userData, builtinDir, userPlugins: true, spawnHost: inlineHosts(importer), log: () => {} });
  t.after(() => kernel.unload());
  assert.deepEqual(kernel.active, ['notes']);
  assert.equal(kernel.journal.some((e) => e.kind === 'integrity-failed'), false);
});

test('ST-3009/6: подписанная поставка ключом выпуска чиста; неподписанная, подписанная чужим ключом и правленная - запись delivery-failed в журнале окна, предупреждение и problems', async (t) => {
  const release = generateSigningKey();
  const { userData, builtinDir } = setup(['files']);
  const home = plugin(builtinDir, 'files');
  await writeDelivery(builtinDir, { sign: { secretKey: release.secretKey, notAfter: new Date(NOW + DAY) } });
  const trust = { releaseKeys: [release.publicKey], now: () => NOW };
  const clean = await start({ userData, builtinDir, trust });
  assert.deepEqual(clean.snapshot().journal.filter((j) => like('status.deliveryFailed').test(j.text)), []);
  assert.deepEqual(clean.snapshot().journal.filter((j) => aboutProvenance(j.text)), []);
  assert.equal(clean.snapshot().plugins.find((r) => r.id === 'files')?.state, 'active');
  await clean.unload();

  await writeDelivery(builtinDir);
  const unsigned = await start({ userData, builtinDir, trust });
  t.after(() => unsigned.unload());
  const snap = unsigned.snapshot();
  const delivery = snap.journal.find((j) => j.subject === textOf('electron.journal.delivery'));
  assert.equal(delivery?.level, 'warn');
  assert.match(delivery.text, like('status.deliveryFailed', { subject: { code: 'status.deliveryWarn' }, reasons: [{ code: 'electron.delivery.signature', params: { reason: { code: 'delivery.unsigned', params: { deliveryFile: 'delivery.json' } } } }] }));
  assert.ok(snap.problems.some((p) => p.startsWith(textOf('electron.delivery.signature', { reason: '' }))));
  assert.equal(snap.plugins.find((r) => r.id === 'files')?.state, 'active', 'warn не останавливает');
  assert.ok(snap.journal.some((j) => j.plugins.includes('files') && j.text.includes(textOf('delivery.unsigned', { deliveryFile: 'delivery.json' }))), 'и запись плагина');

  await writeDelivery(builtinDir, { sign: { secretKey: generateSigningKey().secretKey, notAfter: new Date(NOW + DAY) } });
  const foreign = await start({ userData, builtinDir, trust });
  t.after(() => foreign.unload());
  assert.match(foreign.snapshot().journal.find((j) => j.subject === textOf('electron.journal.delivery'))?.text ?? '', like('delivery.unknownKey'));

  await writeDelivery(builtinDir, { sign: { secretKey: release.secretKey, notAfter: new Date(NOW + DAY) } });
  fs.appendFileSync(path.join(home, 'index.mjs'), '// подмена');
  const strict = await start({ userData, builtinDir, trust: { ...trust, modes: { bundled: 'enforce' } } });
  t.after(() => strict.unload());
  const row = strict.snapshot().plugins.find((r) => r.id === 'files');
  assert.equal(row?.state, 'stopped');
  assert.ok(row.reason?.includes(textOf('integrity.modifiedAfterRelease', { modified: 'index.mjs' })), row.reason);
  const line = strict.snapshot().journal.find((j) => j.subject === textOf('electron.journal.delivery'));
  assert.deepEqual([line?.level, line?.plugins], ['error', []]);
  assert.match(line?.text ?? '', like('status.deliveryFailed', { subject: { code: 'status.deliveryEnforce' } }));
});

test('ST-3009/6: без trust расхождение поставки тоже пишется в журнал (режим «предупреждать»), плагины не проверяются', async (t) => {
  const { userData, builtinDir } = setup(['files']);
  const home = plugin(builtinDir, 'files');
  await writeDelivery(builtinDir);
  fs.appendFileSync(path.join(home, 'index.mjs'), '// подмена');
  const service = await start({ userData, builtinDir });
  t.after(() => service.unload());
  const snap = service.snapshot();
  assert.match(snap.journal.find((j) => j.subject === textOf('electron.journal.delivery'))?.text ?? '', like('status.deliveryFailed', { reasons: [{ code: 'electron.delivery.checksum', params: { problem: { code: 'delivery.checksumMismatch' } } }] }));
  assert.equal(snap.plugins.find((r) => r.id === 'files')?.state, 'active');
});

test('ST-3009/6: запись delivery-failed несёт коды расхождений и отказа подписи', async (t) => {
  const release = generateSigningKey();
  const { userData, builtinDir } = setup(['files']);
  const home = plugin(builtinDir, 'files');
  await writeDelivery(builtinDir);
  fs.appendFileSync(path.join(home, 'index.mjs'), '// подмена');
  const journal: JournalEntry[] = [];
  const kernel = await startPlugins({ userData, builtinDir, spawnHost: inlineHosts(importer), log: () => {}, onJournal: (entry) => journal.push(entry), trust: { releaseKeys: [release.publicKey], now: () => NOW } });
  t.after(() => kernel.unload());
  const failed = journal.find((e) => e.kind === 'delivery-failed');
  assert.ok(failed?.kind === 'delivery-failed');
  const codes = (failed.reasonMessages ?? []).map((m) => {
    if (typeof m === 'string') return [m];
    const inner = m.params?.reason ?? m.params?.problem;
    return [m.code, typeof inner === 'object' && 'code' in inner ? inner.code : inner];
  });
  assert.deepEqual(codes, [['electron.delivery.signature', 'delivery.unsigned'], ['electron.delivery.checksum', 'delivery.checksumMismatch']]);
});
