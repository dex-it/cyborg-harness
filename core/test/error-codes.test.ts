import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { PluginContext } from '@cyborg-harness/contracts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { SectionStore } from '../src/config.ts';
import { readDelivery, writeDelivery } from '../src/delivery.ts';
import { Diagnostics, type DiagnosticsFs } from '../src/diagnostics.ts';
import { DisposableStore, toDisposable } from '../src/disposable.ts';
import { checkItems, checkTree } from '../src/elements-model.ts';
import { loadEntry } from '../src/entry-load.ts';
import { fromWire, messageOf, toWire } from '../src/errors.ts';
import { claimInstance } from '../src/instance.ts';
import { generateSigningKey, keyIdOf, signIntegrity } from '../src/integrity.ts';
import { load, type JournalEntry, type Kernel } from '../src/loader.ts';
import { codedError, msg, originOf, renderMessage, setLanguage, type Message, type MessageParams } from '../src/messages.ts';
import { guardedLookup, transport, type Lookup } from '../src/net-transport.ts';
import type { PluginModule } from '../src/plugin.ts';
import { forkHosts, inlineHosts } from '../src/transports.ts';
import { startTreeWatch } from '../src/tree-watch.ts';
import { signRevocations, TrustStore } from '../src/trust-store.ts';
import { connectView, mountModule, type ViewBridge } from '../src/ui-shell.ts';
import { installVerified, releaseVerified } from '../src/verified-sources.ts';
import { decodeWire, encodeWire } from '../src/wire-codec.ts';
import { openWorkspace, readJson, withFileLock } from '../src/workspace.ts';
import { memoryStore } from '../../testing/src/memory.ts';
import { trackKernels } from './kernels.ts';
import { textBy } from './message-text.ts';
import { waitFor } from './wait-for.ts';

// ADR-CH-0020, #254: отказ простым `Error` несёт код и параметры каталога, класс ошибки и текст - прежние.
const { text } = textBy(renderMessage);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-codes-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const track = trackKernels();
let counter = 0;
const fresh = (): string => {
  const dir = path.join(root, String(++counter));
  fs.mkdirSync(dir);
  return dir;
};

type Coded = Error & { readonly messageCode?: string; readonly params?: MessageParams; readonly code?: string };

/** Проверка отказа: код, названные параметры, прежний класс и текст из того же шаблона. */
const refusal =
  (code: string, params: MessageParams = {}, type: ErrorConstructor | AggregateErrorConstructor = Error) =>
  (error: unknown): true => {
    assert.ok(error instanceof Error);
    assert.equal(Object.getPrototypeOf(error), type.prototype, 'класс ошибки');
    const { messageCode, params: actual, message } = error as Coded;
    assert.equal(messageCode, code, message);
    for (const [name, value] of Object.entries(params)) assert.deepEqual(actual?.[name], value, `параметр ${name}`);
    assert.equal(message, text(code, actual));
    return true;
  };

const thrown = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return assert.fail('отказа нет');
};

describe('код простого Error', () => {
  it('идёт в канал и в сообщение; чужое поле messageCode и переписанный текст кодом не считаются', () => {
    const coded = codedError(msg('config.noLayer', { layer: 'team' }));
    assert.deepEqual(toWire(coded), { code: 'Remote', message: coded.message, messageCode: 'config.noLayer', params: { layer: 'team' } });
    assert.equal(fromWire(toWire(coded)).messageCode, 'config.noLayer');
    assert.deepEqual(messageOf(coded), msg('config.noLayer', { layer: 'team' }));

    const foreign = Object.assign(new Error('текст плагина'), { messageCode: 'config.noLayer', params: { layer: 'x' } });
    assert.equal(messageOf(foreign), 'текст плагина');
    assert.deepEqual(toWire(foreign), { code: 'Remote', message: 'текст плагина' });

    coded.message = `плагин: ${coded.message}`;
    assert.equal(originOf(coded), undefined);
    assert.equal(messageOf(coded), coded.message);
  });

  it('язык без шаблонов', () => {
    assert.throws(() => setLanguage('xx'), refusal('language.unknown', { lang: 'xx' }));
  });
});

describe('коды по модулям', () => {
  it('разделы настроек в ядре', async () => {
    const { store } = memoryStore({ user: { newer: { $version: 9 } } });
    const sections = await SectionStore.open(store, ['user']);
    const newer = await sections.section('newer', { version: 1 });
    await assert.rejects(newer.set('user', {}), refusal('config.sectionNotLoaded', { id: 'newer', status: 'newer' }));
    const own = await sections.section('own', { version: 1, validate: (v) => (v.bad === true ? ['bad'] : []) });
    await assert.rejects(own.set('workspace', {}), refusal('config.noLayer', { layer: 'workspace' }));
    await assert.rejects(own.set('user', { bad: true }), refusal('config.sectionError', { id: 'own' }));
    await assert.rejects(sections.write('workspace', 'own', 1, {}), refusal('config.noLayer'));
    await assert.rejects(sections.remove('workspace', 'own'), refusal('config.noLayer'));
  });

  it('список поставки', async () => {
    const read = async (content: string | undefined) => {
      const dir = fresh();
      if (content === undefined) fs.mkdirSync(path.join(dir, 'delivery.json'));
      else fs.writeFileSync(path.join(dir, 'delivery.json'), content);
      return readDelivery(dir);
    };
    await assert.rejects(read(undefined), refusal('delivery.unreadable'));
    await assert.rejects(read('{'), refusal('delivery.unparsed'));
    await assert.rejects(read('[]'), refusal('delivery.notObject'));
    await assert.rejects(read('{"format":2}'), refusal('delivery.badFormat', { format: '2' }));
    await assert.rejects(read('{"format":1}'), refusal('delivery.noPlugins'));
    await assert.rejects(read('{"format":1,"plugins":{"a":1}}'), refusal('delivery.pluginFilesNotObject', { name: 'a' }));
    await assert.rejects(read('{"format":1,"plugins":{"a":{"f":"x"}}}'), refusal('delivery.fileNotSha', { name: 'a', file: 'f' }));
    await assert.rejects(read('{"format":1,"plugins":{},"signature":{}}'), refusal('delivery.badSignatureShape'));
    const { secretKey } = generateSigningKey();
    await assert.rejects(writeDelivery(fresh(), { sign: { secretKey, notAfter: new Date(Number.NaN) } }), refusal('delivery.expiryNotDate'));
  });

  it('ключи и подпись пакета: имя ключа - вложенное сообщение', () => {
    assert.throws(() => keyIdOf('чужое'), refusal('integrity.expectedPrefixed', { what: msg('integrity.publicKey'), prefix: 'ed25519:' }));
    assert.throws(() => keyIdOf('ed25519:AAAA'), refusal('integrity.expectedKeyBytes', { what: msg('integrity.publicKey') }));
    const { secretKey } = generateSigningKey();
    const sign = (files: Record<string, string>, notAfter = new Date(0)) => () => signIntegrity({ id: 'a', version: '1.0.0', files, notAfter }, secretKey);
    assert.throws(sign({}, new Date(Number.NaN)), refusal('integrity.expiryNotDate'));
    assert.throws(sign({ '../x': 'a'.repeat(64) }), refusal('wire.prefixed', { method: '../x', what: msg('integrity.badPath') }));
    assert.throws(sign({ x: 'нет' }), refusal('integrity.fileNotSha', { file: 'x' }));
  });

  it('хранилище доверия и список отзыва', async () => {
    const file = path.join(fresh(), 'trust.json');
    const store = await TrustStore.open(file);
    await assert.rejects(store.addPublisher('чужое'), refusal('integrity.expectedPrefixed'));
    assert.equal(fs.existsSync(file), false, 'негодный ключ ничего не пишет');
    await assert.rejects(store.recordVersion('a', 'x'), refusal('trust.badVersion', { version: 'x' }));
    await assert.rejects(store.revokeKey('abc'), refusal('trust.badKeyId'));
    await assert.rejects(store.revokeHash('abc'), refusal('trust.badHash'));
    fs.writeFileSync(file, '{');
    const broken = await TrustStore.open(file);
    await assert.rejects(broken.recordVersion('a', '1.0.0'), (error: unknown) => refusal(broken.errorMessage?.code ?? '')(error));

    const { secretKey } = generateSigningKey();
    const input = { serial: 1, issuedAt: new Date(0), notAfter: new Date(0) };
    assert.throws(() => signRevocations({ ...input, serial: 0 }, secretKey), refusal('trust.badSerial'));
    assert.throws(() => signRevocations({ ...input, keys: { abc: 'r' } }, secretKey), refusal('trust.listKeyId', { id: 'abc' }));
    assert.throws(() => signRevocations({ ...input, hashes: { abc: 'r' } }, secretKey), refusal('trust.listHash', { id: 'abc' }));
  });

  it('значения для канала: причина - вложенный код', () => {
    assert.throws(() => encodeWire(() => 1), refusal('codec.dataClone', { what: msg('codec.function') }));
    assert.throws(() => decodeWire({ $t: 'BigInt', v: 'x' }), refusal('codec.channel', { what: msg('codec.badBigInt') }));
    assert.throws(() => decodeWire({ $t: 'ArrayBuffer', v: 1 }), refusal('codec.channel', { what: msg('codec.notBase64', { what: 'ArrayBuffer' }) }));
  });

  it('элементы вида: TypeError остаётся TypeError', () => {
    const many = Array.from({ length: 10_001 }, (_, i) => ({ id: String(i), label: '' }));
    const cases: [() => unknown, string][] = [
      [() => checkItems('cy-list', 1), 'element.itemsNotArray'],
      [() => checkItems('cy-list', many), 'element.tooManyItems'],
      [() => checkTree('cy-tree', 1), 'element.itemsNotArray'],
      [() => checkTree('cy-tree', many), 'element.tooManyNodes'],
      [() => checkTree('cy-tree', [{ id: 'a', label: '', children: 1 }]), 'element.childrenNotArray'],
      [() => checkItems('cy-list', [{ label: '' }]), 'element.idRequired'],
      [() => checkItems('cy-list', [{ id: 'a' }]), 'element.labelNotString'],
      [() => checkItems('cy-list', [many[0], many[0]]), 'element.idRepeated'],
    ];
    for (const [run, code] of cases) refusal(code, {}, TypeError)(thrown(run));
  });

  it('несколько отказов при освобождении: AggregateError', () => {
    const store = new DisposableStore();
    const failing = () => toDisposable(() => {
      throw new Error('нет');
    });
    store.add(failing(), failing());
    assert.throws(() => store.dispose(), refusal('dispose.several', {}, AggregateError));
  });

  it('точка входа плагина', async () => {
    await assert.rejects(loadEntry(async () => Promise.reject(new Error('нет файла')), 'p.ts'), refusal('entry.loadFailed', { entry: 'p.ts', error: 'нет файла' }));
    await assert.rejects(loadEntry(async () => ({}) as PluginModule, 'p.ts'), refusal('entry.noActivate', { entry: 'p.ts' }));
  });

  it('вход процесса хоста без канала родителя', { skip: process.send !== undefined }, async () => {
    await assert.rejects(import('../src/host-entry.ts'), refusal('hostEntry.forkOnly'));
  });

  it('каталог адресов - ссылка', { skip: process.platform === 'win32' }, async () => {
    const dir = path.join(fresh(), 'link');
    fs.symlinkSync(fresh(), dir);
    await assert.rejects(claimInstance('k', {}, () => undefined, { dir }), refusal('instance.foreignAddressDir', { dir }));
  });

  it('пустой ответ DNS и цепочка кодировок: код ОС на месте', async () => {
    const empty = ((_host: string, _options: unknown, done: (e: null, a: []) => void) => done(null, [])) as unknown as Lookup;
    const error = await new Promise<unknown>((resolve) => guardedLookup(empty, () => undefined)('host.test', {}, resolve));
    refusal('net.noAddresses', { hostname: 'host.test' })(error);
    assert.equal((error as Coded).code, 'ENOTFOUND');

    const server = http.createServer((_req, res) => res.writeHead(200, { 'Content-Encoding': 'gzip, gzip, gzip, gzip, gzip' }).end('x'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const url = new URL(`http://127.0.0.1:${String((server.address() as net.AddressInfo).port)}/`);
      await assert.rejects(
        transport(url, { method: 'GET', headers: {}, owner: 'codes', local: true, lookup: undefined, signal: AbortSignal.timeout(20_000) } as unknown as Parameters<typeof transport>[1]),
        refusal('net.tooManyEncodings', { codingsCount: 5, maxCodings: 4 }),
      );
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('модуль вида и терминал', async () => {
    const bridge = new Proxy({}, { get: (_t, name) => (String(name).startsWith('on') ? () => undefined : async () => ({})) }) as ViewBridge;
    const ctx = await connectView(bridge, { pluginId: 'own', view: 'main', applyTheme: () => undefined, report: () => undefined });
    assert.throws(() => mountModule({}, {}, ctx), refusal('viewModule.noMount', { pluginId: 'own', view: 'main' }));
    await assert.rejects(ctx.terminal.open(1 as unknown as string), refusal('viewModule.terminalTicket'));
  });

  it('файла нет среди проверенных: код Node на месте', async () => {
    const base = pathToFileURL(`${fresh()}${path.sep}`).href;
    installVerified('codes', { base, files: {} });
    try {
      await assert.rejects(import(`${base}absent.mjs`), (error: unknown) => {
        assert.equal((error as Coded).code, 'ERR_MODULE_NOT_FOUND');
        return refusal('source.notVerified', { rel: 'absent.mjs' })(error);
      });
    } finally {
      releaseVerified('codes');
    }
  });

  it('воркспейс: замок, корень файла, запрет записи', async () => {
    const dir = fresh();
    const locked = path.join(dir, 'user.json');
    fs.writeFileSync(`${locked}.write.lock`, JSON.stringify({ pid: process.ppid }));
    assert.throws(() => withFileLock(locked, () => 1, { timeoutMs: 20, staleMs: 600_000 }), refusal('workspace.lockTimeout', { file: locked, holder: msg('workspace.lockHeld', { owner: process.ppid }) }));
    const list = path.join(dir, 'list.json');
    fs.writeFileSync(list, '[]');
    assert.throws(() => readJson(list), refusal('workspace.rootNotObject', { file: list }));

    const open = async (content: object, mode: number) => {
      const home = fresh();
      const file = path.join(home, 'team.cyws');
      fs.writeFileSync(file, JSON.stringify(content), { mode });
      const opened = await openWorkspace({ file, userFile: path.join(home, 'user.json'), stateDir: path.join(home, 'state') });
      assert.ok(opened.ok);
      return opened.workspace;
    };
    const newer = await open({ cyborg: 999 }, 0o600);
    await assert.rejects(newer.config.write('workspace', 'a', 1, {}), refusal('workspace.newerFormatNoWrite'));
    newer.close();
    const closed = await open({ cyborg: 1, plugins: {}, settings: {} }, 0o400);
    // Под root право на запись есть всегда.
    if (process.getuid?.() !== 0) await assert.rejects(closed.config.write('workspace', 'a', 1, {}), refusal('workspace.readOnlyNoWrite'));
    closed.close();
  });

  it('запись самого хранилища диагностики о сбое - текст и код рядом', () => {
    const refuse = (): never => {
      throw Object.assign(new Error('нет места'), { code: 'ENOSPC' });
    };
    const disk: DiagnosticsFs = { list: () => [], read: () => '', append: refuse, size: () => 0, rename: () => undefined, remove: () => undefined };
    const store = new Diagnostics({ fs: disk });
    store.sinks.onJournal({ pluginId: 'p', kind: 'activated', hostId: 'h', ms: 1 });
    store.flush();
    const [own, ...others] = store.recent().flatMap((record) => (record.src === 'log' ? [record] : []));
    assert.ok(own);
    assert.equal(others.length, 0);
    assert.deepEqual(own.textMessage, msg('diag.writeFailed', { problem: 'ENOSPC' }));
    assert.equal(own.text, renderMessage(msg('diag.writeFailed', { problem: 'ENOSPC' })));
    store.close();
  });
});

describe('слежение за деревом', () => {
  const ready = `const { parentPort } = require('node:worker_threads'); parentPort.postMessage({ type: 'ready' });`;

  it('выход и падение потока: код в отказе постановки и в вести о прерывании', async () => {
    const before = startTreeWatch(root, { names: () => undefined, failed: () => undefined }, { source: 'process.exit(0);' });
    await assert.rejects(before, (error: unknown) => (error as Coded).messageCode === 'watch.workerExited');
    await assert.rejects(
      startTreeWatch(root, { names: () => undefined, failed: () => undefined }, { source: ready, signal: AbortSignal.abort() }),
      (error: unknown) => (error as Coded).messageCode === 'watch.cancelledBeforeReady',
    );

    const reports: [string, Message | undefined][] = [];
    await startTreeWatch(root, { names: () => undefined, failed: (reason, message) => reports.push([reason, message]) }, { source: `${ready} setTimeout(() => { throw new Error('сбой'); }, 20);` });
    await waitFor('весть о падении', () => reports.length === 1);
    assert.deepEqual(reports, [[text('watch.workerCrashed', { error: 'сбой' }), msg('watch.workerCrashed', { error: 'сбой' })]]);

    const foreign: [string, Message | undefined][] = [];
    await startTreeWatch(root, { names: () => undefined, failed: (reason, message) => foreign.push([reason, message]) }, { source: `${ready} parentPort.postMessage({ type: 'error', message: 'ENOSPC' });` });
    await waitFor('весть об ошибке наблюдателя', () => foreign.length === 1);
    assert.deepEqual(foreign, [['ENOSPC', undefined]]);
  });
});

describe('код доходит из процесса хоста до плагина и журнала', () => {
  const manifest = { id: 'own', version: '1.0.0', engines: { cyborg: '^1' }, config: { version: 1 }, commands: { 'own.go': {} } };
  const entry = <K extends JournalEntry['kind']>(k: Kernel, kind: K) => k.journal.find((e): e is Extract<JournalEntry, { kind: K }> => e.kind === kind);

  it('раздел настроек плагина', async () => {
    const errors: unknown[] = [];
    track(
      await load({
        apiVersion: PLUGIN_API_VERSION,
        enabled: ['own'],
        manifests: [manifest],
        config: await SectionStore.open(memoryStore().store, ['user']),
        spawnHost: inlineHosts(async () => ({
          config: { validate: (v: Readonly<Record<string, unknown>>) => (v.bad === true ? ['bad'] : []) },
          activate: async (ctx: PluginContext) => {
            const { config } = ctx;
            assert.ok(config);
            const set = config.set.bind(config) as (layer: string, data: Record<string, unknown>) => Promise<unknown>;
            for (const [layer, data] of [['team', {}], ['user', { bad: true }]] as const) await set(layer, data).catch((error: unknown) => errors.push(error));
          },
        })),
      }),
    );
    assert.equal(errors.length, 2);
    refusal('config.noLayer', { layer: 'team' })(errors[0]);
    refusal('runtime.sectionChecked', { kind: 'config', pluginId: 'own' })(errors[1]);
  });

  it('отказ загрузки точки входа - errorMessage записи failed', async () => {
    const k = track(await load({ apiVersion: PLUGIN_API_VERSION, enabled: ['own'], manifests: [manifest], spawnHost: inlineHosts(async () => ({}) as PluginModule) }));
    assert.equal(entry(k, 'failed')?.errorMessage?.code, 'entry.noActivate');
  });

  it('необработанный отказ в процессе хоста - errorMessage записи unhandled-rejection', async () => {
    const file = path.join(fresh(), 'plugin.mjs');
    fs.writeFileSync(file, `export default { activate(ctx) { ctx.commands.register('own.go', () => { void ctx.config.set('team', {}); }); } };\n`);
    const k = track(
      await load({
        apiVersion: PLUGIN_API_VERSION,
        enabled: ['own'],
        manifests: [manifest],
        config: await SectionStore.open(memoryStore().store, ['user']),
        spawnHost: forkHosts(),
        entry: () => pathToFileURL(file).href,
      }),
    );
    await k.run('own.go');
    await waitFor('запись unhandled-rejection в журнале', () => entry(k, 'unhandled-rejection') !== undefined);
    assert.deepEqual(entry(k, 'unhandled-rejection')?.errorMessage, msg('config.noLayer', { layer: 'team' }));
  });
});
