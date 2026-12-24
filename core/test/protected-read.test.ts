import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginContext } from '@cyborg-harness/contracts';
import { load as loadKernel, type Kernel, type LoadOptions } from '../src/loader.ts';
import type { ProtectedFileRule } from '../src/os-gateway.ts';
import { describePermissions } from '../src/permissions.ts';
import type { TraceRecord } from '../src/trace-record.ts';
import { inlineHosts } from '../src/transports.ts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { trackKernels } from './kernels.ts';
import { renderMessage } from '../src/messages.ts';
import { textBy } from './message-text.ts';

const { text: say, like } = textBy(renderMessage);

// Кандидат rc.16, право fs.read.protected (разрешил владелец 2026-12-23): плагин поставки читает настройки агента и серверы MCP, и только читает.

const track = trackKernels();
const load = async (options: LoadOptions): Promise<Kernel> => track(await loadKernel(options));
const manifest = (id: string, permissions?: unknown, rest: Record<string, unknown> = {}) => ({ id, version: '1.0.0', engines: { cyborg: '^1' }, ...(permissions !== undefined && { permissions }), ...rest });

const READABLE = 'fs.read.protected';
const RULES: readonly ProtectedFileRule[] = [
  { path: ['.mcp.json'], closed: 'all', readable: true },
  { path: ['.claude.json'], under: 'home', closed: 'all', readable: true },
  { path: ['.claude', 'settings*.json'], closed: 'all', readable: true },
  { path: ['CLAUDE.md'], closed: 'write' },
  // Правило приложения без readable право не открывает.
  { path: ['vault.key'], closed: 'all' },
];
const RELOCATED = [{ from: ['.claude'], env: 'CFG_DIR' }] as const;
const TOKEN = 'sk-ant-секрет-7f3a91';

async function box() {
  // На macOS tmpdir - симлинк /var -> /private/var: области шлюза считаются по настоящему пути.
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cyborg-agentread-')));
  const dirs = { data: path.join(root, 'data'), temp: path.join(root, 'temp'), work: path.join(root, 'work'), home: path.join(root, 'home'), cfg: path.join(root, 'cfg') };
  const files = {
    mcp: path.join(dirs.work, '.mcp.json'),
    settings: path.join(dirs.work, '.claude', 'settings.json'),
    local: path.join(dirs.work, '.claude', 'settings.local.json'),
    state: path.join(dirs.home, '.claude.json'),
    user: path.join(dirs.home, '.claude', 'settings.json'),
    moved: path.join(dirs.cfg, 'settings.json'),
  };
  const put = async (file: string, text = `{"token":"${TOKEN}"}`) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  };
  for (const file of Object.values(files)) await put(file);
  return { root, ...dirs, files, put, [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) };
}
type Box = Awaited<ReturnType<typeof box>>;

async function kernel(b: Box, plugins: Record<string, unknown>, options: { readonly extra?: readonly Record<string, unknown>[]; readonly load?: Partial<LoadOptions>; readonly env?: Record<string, string> } = {}) {
  const contexts = new Map<string, PluginContext>();
  const records: TraceRecord[] = [];
  const manifests = [...Object.entries(plugins).map(([id, p]) => manifest(id, p)), ...(options.extra ?? [])];
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async (entry) => ({ activate: (ctx: PluginContext) => void contexts.set(entry, ctx) })),
    enabled: manifests.map((m) => String(m.id)),
    manifests,
    bundled: Object.keys(plugins),
    reservedPrefixes: ['cyborg.'],
    os: { dataDir: b.data, tempDir: b.temp, home: b.home, roots: () => [b.work], protectedFiles: RULES, relocated: RELOCATED, env: options.env ?? {} },
    onTrace: (r) => void records.push(r),
    traceArgs: true,
    ...options.load,
  });
  const os = (id: string) => contexts.get(id)!.os;
  const denied = () => k.journal.filter((e) => e.kind === 'denied').map((e) => `${e.pluginId}:${e.method}`);
  return { k, os, fs: (id: string) => os(id).fs, denied, records, contexts };
}

const AREAS = ['workspace', '~/.claude', '~/.claude.json'];
const READER = { 'fs.read': AREAS, [READABLE]: true };
const DENIED = { code: 'PermissionDenied', message: like('os.protectedPath') };

test('fs.read.protected: настройки и MCP читаются readText, readSlice, stat и realpath; без права тот же fs.read получает отказ', async () => {
  await using b = await box();
  const { fs, denied } = await kernel(b, { extensions: READER, plain: { 'fs.read': AREAS } });
  for (const file of [b.files.mcp, b.files.settings, b.files.local, b.files.state, b.files.user]) {
    assert.match(await fs('extensions').readText(file), new RegExp(TOKEN), file);
    assert.match((await fs('extensions').readSlice(file, 0, 1024)).text, new RegExp(TOKEN), file);
    assert.equal((await fs('extensions').stat(file)).kind, 'file');
    assert.equal(await fs('extensions').realpath(file), file);
  }
  assert.deepEqual(denied(), []);
  for (const file of [b.files.mcp, b.files.settings, b.files.local, b.files.state, b.files.user]) {
    await assert.rejects(fs('plain').readText(file), DENIED, `без права: ${file}`);
    await assert.rejects(fs('plain').readSlice(file, 0, 1024), DENIED);
    await assert.rejects(fs('plain').stat(file), DENIED);
    await assert.rejects(fs('plain').realpath(file), DENIED);
  }
  assert.equal(denied().length, 20);
});

test('fs.read.protected: областей не добавляет; запись, удаление, копии <имя>.*, чужое правило, watch, readDataUrl и перетаскивание закрыты', async () => {
  await using b = await box();
  const backups = [`${b.files.mcp}.bak`, `${b.files.state}.backup`, `${b.files.settings}.old`];
  for (const file of backups) await b.put(file);
  const vault = path.join(b.work, 'vault.key');
  await b.put(vault);
  // `~` - чтобы копии в доме были внутри области и отказ шёл от защиты, а не от её отсутствия.
  const wide = { 'fs.read': [...AREAS, '~'], 'fs.write': ['workspace', '~/.claude', '~/.claude.json'], [READABLE]: true };
  const { fs, k, denied } = await kernel(b, { extensions: wide, narrow: { 'fs.read': ['workspace'], [READABLE]: true } });
  await assert.rejects(fs('narrow').readText(b.files.state), { code: 'PermissionDenied', message: like('os.outsideRight', { right: 'fs.read' }) });
  await assert.rejects(fs('narrow').readText(b.files.user), { code: 'PermissionDenied', message: like('os.outsideRight', { right: 'fs.read' }) });

  const ext = fs('extensions');
  for (const file of [...backups, vault]) await assert.rejects(ext.readText(file), DENIED, file);
  for (const file of [b.files.mcp, b.files.settings, b.files.state]) {
    await assert.rejects(ext.writeText(file, '{}'), DENIED, `запись ${file}`);
    await assert.rejects(ext.writeText(file, '{}', { private: true }), DENIED);
    await assert.rejects(ext.remove(file), DENIED, `удаление ${file}`);
    await assert.rejects(ext.watch(file, () => undefined), DENIED, `watch ${file}`);
    await assert.rejects(ext.readDataUrl(file), DENIED, `readDataUrl ${file}`);
    assert.equal(await k.readablePath('extensions', file), undefined, `перетаскивание ${file}`);
    assert.match(await readFile(file, 'utf8'), new RegExp(TOKEN), 'файл не тронут');
  }
  await assert.rejects(ext.mkdir(path.join(b.work, '.claude', 'settings.d.json')), DENIED);
  assert.ok(denied().includes('extensions:fs.writeText'));

  // Имя, которым назван путь, тоже проверяется: ссылка с именем копии на настоящий файл не открывает.
  const alias = path.join(b.work, '.mcp.json.link');
  await symlink(b.files.mcp, alias);
  await assert.rejects(ext.readText(alias), DENIED);
});

test('fs.read.protected: идёт за перенесённым каталогом агента; без права там тот же отказ', async () => {
  await using b = await box();
  const { fs } = await kernel(b, { extensions: READER, plain: { 'fs.read': AREAS } }, { env: { CFG_DIR: b.cfg } });
  assert.match(await fs('extensions').readText(b.files.moved), new RegExp(TOKEN));
  await assert.rejects(fs('plain').readText(b.files.moved), DENIED);
  // Копию перенесённого файла право не открывает.
  const copy = `${b.files.moved}.bak`;
  await b.put(copy);
  await assert.rejects(fs('extensions').readText(copy), DENIED);
});

test('fs.read.protected: только плагину поставки; сторонний с ним отвергнут', async () => {
  await using b = await box();
  const { k } = await kernel(b, { extensions: READER }, { extra: [manifest('third', READER)] });
  assert.deepEqual(k.active, ['extensions']);
  const reasons = JSON.stringify(k.journal.filter((e) => 'pluginId' in e && e.pluginId === 'third'));
  assert.match(reasons, /delivery-only/);
  assert.match(reasons, /fs\.read\.protected/);
});

test('fs.read.protected: право вызывающего через контракт не действует - ни у него самого, ни через поставщика', async () => {
  await using b = await box();
  const provider = manifest('cyborg.reader', READER, { commands: { 'cyborg.reader.open': { args: ['string'], callers: 'plugins', guard: { 'fs.read': 0 } } } });
  const caller = manifest('caller', READER, { optional: {} });
  const contexts = new Map<string, PluginContext>();
  const ran: unknown[] = [];
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async (entry) => ({
      activate: (ctx: PluginContext) => {
        contexts.set(entry, ctx);
        if (entry === 'cyborg.reader') ctx.commands.register('cyborg.reader.open', (file) => (ran.push(file), 'ok'));
      },
    })),
    enabled: ['cyborg.reader', 'caller'],
    manifests: [provider, caller],
    bundled: ['cyborg.reader', 'caller'],
    reservedPrefixes: ['cyborg.'],
    os: { dataDir: b.data, tempDir: b.temp, home: b.home, roots: () => [b.work], protectedFiles: RULES },
  });
  const plain = path.join(b.work, 'a.txt');
  await b.put(plain, 'x');
  await contexts.get('caller')!.commands.run('cyborg.reader.open', plain);
  await assert.rejects(contexts.get('caller')!.commands.run('cyborg.reader.open', b.files.mcp), { code: 'PermissionDenied' });
  assert.deepEqual(ran, [plain]);
  assert.ok(k.journal.some((e) => e.kind === 'denied' && e.pluginId === 'caller'));
});

test('fs.read.protected: само чтение не пишет содержимое в журнал и трассу, даже с --trace-args; отказ называет только путь', async () => {
  await using b = await box();
  await b.put(b.files.mcp, `{"mcpServers":{"jira":{"env":{"TOKEN":"${TOKEN}"}}}}`);
  const { k, fs, records } = await kernel(b, { extensions: READER, plain: { 'fs.read': AREAS } });
  const text = await fs('extensions').readText(b.files.mcp);
  assert.match(text, new RegExp(TOKEN), 'плагин содержимое получил - значит проверки ниже не пустые');
  await fs('extensions').readSlice(b.files.state, 0, 1024);
  await assert.rejects(fs('plain').readText(b.files.mcp), (error: Error) => !error.message.includes(TOKEN));
  await assert.rejects(fs('extensions').writeText(b.files.mcp, '{}'), { code: 'PermissionDenied' });
  assert.ok(records.some((r) => r.kind === 'operation' && r.target.includes('fs.readText')), 'трасса включена и чтение в ней есть');
  assert.ok(!JSON.stringify(records).includes(TOKEN), 'трасса без содержимого');
  assert.ok(!JSON.stringify(k.journal).includes(TOKEN), 'журнал без содержимого');
});

test('fs.read.protected словами: названы пример файла, ключи и токены и отсутствие записи', () => {
  assert.deepEqual(describePermissions({ [READABLE]: true }), [say('permission.readsProtected')]);
});
