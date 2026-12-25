import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginContext } from '@cyborg-harness/contracts';
import { load as loadKernel, type Kernel, type LoadOptions } from '../src/loader.ts';
import type { OsEnvironment, ProtectedFileRule } from '../src/os-gateway.ts';
import { describePermissions } from '../src/permissions.ts';
import { inlineHosts } from '../src/transports.ts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { trackKernels } from './kernels.ts';
import { runCommand } from './run-command.ts';

// Кандидат rc.16: то, чего ядру не хватало, чтобы плагины повторили ai-cyborg. Каждое расширение - с отказом рядом.

const track = trackKernels();
const load = async (options: LoadOptions): Promise<Kernel> => track(await loadKernel(options));
const manifest = (id: string, permissions?: unknown) => ({ id, version: '1.0.0', engines: { cyborg: '^1' }, ...(permissions !== undefined && { permissions }) });

async function sandbox() {
  // На macOS tmpdir - симлинк /var -> /private/var, а шлюз отдаёт пути после realpath.
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cyborg-parity-')));
  const dirs = { data: path.join(root, 'data'), temp: path.join(root, 'temp'), work: path.join(root, 'work'), outside: path.join(root, 'outside'), home: path.join(root, 'home') };
  for (const d of [dirs.work, dirs.outside, dirs.home]) await mkdir(d, { recursive: true });
  return { root, ...dirs, [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) };
}
type Box = Awaited<ReturnType<typeof sandbox>>;

async function kernel(box: Box, plugins: Record<string, unknown>, env: Partial<OsEnvironment> = {}, options: Partial<LoadOptions> = {}) {
  const contexts = new Map<string, PluginContext>();
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async (entry) => ({ activate: (ctx: PluginContext) => void contexts.set(entry, ctx) })),
    enabled: Object.keys(plugins),
    manifests: Object.entries(plugins).map(([id, p]) => manifest(id, p)),
    os: { dataDir: box.data, tempDir: box.temp, home: box.home, roots: () => [box.work], ...env },
    ...options,
  });
  const os = (id: string) => contexts.get(id)!.os;
  const denied = () => k.journal.filter((e) => e.kind === 'denied').map((e) => `${e.pluginId}:${e.method}`);
  return { k, os, fs: (id: string) => os(id).fs, denied };
}

const mode = async (p: string) => (await stat(p)).mode & 0o777;
const exists = (p: string) => stat(p).then(() => true, () => false);
const put = async (file: string, text: string) => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
};
const posix = process.platform !== 'win32';

test('fs.writeText и fs.mkdir с private: новое и существующее закрыто от других, режим держится; без private - как было', { skip: !posix }, async () => {
  await using box = await sandbox();
  const previous = process.umask(0);
  try {
    const { fs } = await kernel(box, { p: { 'fs.write': ['workspace'] } });
    const events = path.join(box.work, 'events');
    const nested = path.join(events, 'a', 'b');
    await fs('p').mkdir(nested, { private: true });
    for (const dir of [events, path.join(events, 'a'), nested]) assert.equal(await mode(dir), 0o700, `новый каталог ${dir}`);
    const file = path.join(nested, 'events.jsonl');
    await fs('p').writeText(file, 'первая', { private: true });
    assert.equal(await mode(file), 0o600, 'новый файл при umask 000');
    await fs('p').writeText(file, 'вторая');
    assert.equal(await mode(file), 0o600, 'обычная запись режим существующего файла сохраняет');

    const open = path.join(box.work, 'open.txt');
    await writeFile(open, 'было', { mode: 0o666 });
    await chmod(open, 0o666);
    await fs('p').writeText(open, 'стало', { private: true });
    assert.deepEqual([await mode(open), await readFile(open, 'utf8')], [0o600, 'стало'], 'существующий файл сужается');

    const shared = path.join(box.work, 'shared');
    await mkdir(shared, { mode: 0o775 });
    await chmod(shared, 0o775);
    await fs('p').mkdir(shared, { private: true });
    assert.equal(await mode(shared), 0o700, 'существующий каталог сужается');
    await chmod(shared, 0o555);
    await fs('p').mkdir(shared, { private: true });
    assert.equal(await mode(shared), 0o500, 'право записи владельца не добавляется: режим только сужается');
    await chmod(shared, 0o700);

    const plain = path.join(box.work, 'plain');
    await fs('p').mkdir(plain);
    await fs('p').writeText(path.join(plain, 'x.txt'), 'x', {});
    assert.deepEqual([await mode(plain), await mode(path.join(plain, 'x.txt'))], [0o777, 0o644], 'без private режимы прежние');
  } finally {
    process.umask(previous);
  }
});

test('private: запись на месте (область из одного файла) тоже сужает; корень проекта и дом не сужаются; чужие параметры - Invalid; вне области - отказ без изменения режима', { skip: !posix }, async () => {
  await using box = await sandbox();
  const single = path.join(box.outside, 'one.log');
  const foreign = path.join(box.outside, 'foreign');
  await writeFile(single, 'длинный прежний текст');
  await chmod(single, 0o644);
  await mkdir(foreign);
  await chmod(foreign, 0o755);
  const { fs, denied } = await kernel(box, { p: { 'fs.write': ['workspace', single, '~'] } });
  await fs('p').writeText(single, 'ok', { private: true });
  assert.deepEqual([await mode(single), await readFile(single, 'utf8')], [0o600, 'ok']);

  await chmod(box.work, 0o755);
  await chmod(box.home, 0o755);
  for (const dir of [box.work, box.home]) await assert.rejects(fs('p').mkdir(dir, { private: true }), { code: 'PermissionDenied' }, dir);
  assert.deepEqual([await mode(box.work), await mode(box.home)], [0o755, 0o755]);
  await assert.rejects(fs('p').mkdir(foreign, { private: true }), { code: 'PermissionDenied' });
  assert.equal(await mode(foreign), 0o755);
  assert.equal(denied().length, 3);

  for (const bad of [{ mode: 0o777 }, { private: 1 }, 'private', null]) {
    await assert.rejects(fs('p').writeText(path.join(box.work, 'n'), 'x', bad as never), { code: 'Invalid' }, JSON.stringify(bad));
    await assert.rejects(fs('p').mkdir(path.join(box.work, 'd'), bad as never), { code: 'Invalid' }, JSON.stringify(bad));
  }
  assert.equal(await exists(path.join(box.work, 'n')), false);
});

/** Репозиторий в корне проекта и его связанное дерево вне корня, заведённые настоящим git. */
async function repoWithWorktree(box: Box) {
  const git = (...args: string[]) => runCommand('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: box.work });
  git('init', '-q');
  await writeFile(path.join(box.work, 'a.txt'), 'из репозитория');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'a');
  const tree = path.join(box.outside, 'feature');
  git('worktree', 'add', '-q', tree);
  return tree;
}

test('workspace.worktrees: связанное дерево git вне корней читается и годится в cwd; без области, записью и соседним каталогом - отказ', async () => {
  await using box = await sandbox();
  const tree = await repoWithWorktree(box);
  await put(path.join(tree, 'src', 'deep.txt'), 'глубоко');
  await put(path.join(box.outside, 'neighbor', 'secret.txt'), 'чужое');
  const rule = { process: ['git'] };
  const { fs, os, denied } = await kernel(box, {
    reader: { 'fs.read': ['workspace', 'workspace.worktrees'], 'fs.write': ['workspace'], ...rule },
    plain: { 'fs.read': ['workspace'], ...rule },
  });
  assert.equal(await fs('reader').readText(path.join(tree, 'a.txt')), 'из репозитория');
  assert.equal(await fs('reader').readText(path.join(tree, 'src', 'deep.txt')), 'глубоко');
  assert.ok((await fs('reader').list(tree)).some((e) => e.name === 'src'));
  assert.equal((await os('reader').process!.run('git', ['rev-parse', '--show-toplevel'], { cwd: path.join(tree, 'src') })).stdout.trim(), tree);
  assert.deepEqual(denied(), []);

  await assert.rejects(fs('plain').readText(path.join(tree, 'a.txt')), { code: 'PermissionDenied' }, 'без области');
  await assert.rejects(os('plain').process!.run('git', ['status'], { cwd: tree }), { code: 'PermissionDenied' });
  await assert.rejects(fs('reader').writeText(path.join(tree, 'a.txt'), 'x'), { code: 'PermissionDenied' }, 'только чтение');
  await assert.rejects(fs('reader').remove(path.join(tree, 'src')), { code: 'PermissionDenied' });
  await assert.rejects(fs('reader').readText(path.join(box.outside, 'neighbor', 'secret.txt')), { code: 'PermissionDenied' }, 'соседний каталог');
  await assert.rejects(fs('reader').list(box.outside), { code: 'PermissionDenied' }, 'родитель дерева');
  await symlink(path.join(box.outside, 'neighbor'), path.join(tree, 'out'));
  await assert.rejects(fs('reader').readText(path.join(tree, 'out', 'secret.txt')), { code: 'PermissionDenied' }, 'ссылка из дерева наружу');
  assert.equal(await readFile(path.join(tree, 'a.txt'), 'utf8'), 'из репозитория');
});

test('workspace.worktrees: односторонняя или подставная связь, чужой репозиторий, ссылка на месте .git и дерево поверх дома не открываются', async () => {
  await using box = await sandbox();
  const admin = path.join(box.work, '.git', 'worktrees');
  const forged = path.join(box.outside, 'forged');
  const elsewhere = path.join(box.outside, 'elsewhere');
  const stranger = path.join(box.outside, 'stranger');
  const linked = path.join(box.outside, 'linked');
  const good = path.join(box.outside, 'good');
  for (const dir of [forged, elsewhere, stranger, linked, good]) await put(path.join(dir, 'f.txt'), 'x');
  // Запись в репозитории без файла .git в каталоге: репозиторий один не открывает ничего.
  await put(path.join(admin, 'forged', 'gitdir'), `${path.join(forged, '.git')}\n`);
  // Файл .git указывает на запись, а запись - на другой каталог.
  await put(path.join(admin, 'moved', 'gitdir'), `${path.join(box.outside, 'not-here', '.git')}\n`);
  await put(path.join(elsewhere, '.git'), `gitdir: ${path.join(admin, 'moved')}\n`);
  // Связь с обеих сторон, но репозиторий - не из проекта.
  await put(path.join(box.outside, 'foreign', '.git', 'worktrees', 's', 'gitdir'), `${path.join(stranger, '.git')}\n`);
  await put(path.join(stranger, '.git'), `gitdir: ${path.join(box.outside, 'foreign', '.git', 'worktrees', 's')}\n`);
  // .git - ссылка на настоящий файл связи другого дерева.
  await put(path.join(admin, 'linked', 'gitdir'), `${path.join(linked, '.git')}\n`);
  await put(path.join(box.outside, 'pointer'), `gitdir: ${path.join(admin, 'linked')}\n`);
  await symlink(path.join(box.outside, 'pointer'), path.join(linked, '.git'));
  // Связь верна, но каталог накрывает домашний.
  await put(path.join(admin, 'root', 'gitdir'), `${path.join(box.root, '.git')}\n`);
  await put(path.join(box.root, '.git'), `gitdir: ${path.join(admin, 'root')}\n`);
  await put(path.join(box.home, 'private.txt'), 'x');
  await put(path.join(admin, 'good', 'gitdir'), `${path.join(good, '.git')}\n`);
  await put(path.join(good, '.git'), `gitdir: ${path.join(admin, 'good')}\n`);
  const { fs } = await kernel(box, { reader: { 'fs.read': ['workspace', 'workspace.worktrees'] } });
  assert.equal(await fs('reader').readText(path.join(good, 'f.txt')), 'x', 'настоящая связь открывает - значит отказы ниже не из-за формата');
  for (const dir of [forged, elsewhere, stranger, linked]) await assert.rejects(fs('reader').readText(path.join(dir, 'f.txt')), { code: 'PermissionDenied' }, path.basename(dir));
  await assert.rejects(fs('reader').readText(path.join(box.home, 'private.txt')), { code: 'PermissionDenied' }, 'дерево поверх дома');
});

test('workspace.worktrees: только в fs.read, словами названа; в fs.write и shell - ошибка манифеста', async () => {
  await using box = await sandbox();
  const { k } = await kernel(box, { w: { 'fs.write': ['workspace.worktrees'] }, s: { shell: ['workspace.worktrees'] } });
  assert.deepEqual(k.active, []);
  assert.deepEqual(describePermissions({ 'fs.read': ['workspace.worktrees'] }), ['читает файлы: связанные рабочие деревья git проектов воркспейса, в том числе вне них']);
});

test('readablePath: настоящий путь по праву fs.read плагина вида; чужое, защищённое, «..» и плагин без права - undefined', async () => {
  await using box = await sandbox();
  await put(path.join(box.work, 'src', 'a.ts'), 'x');
  await put(path.join(box.work, 'key.json'), '{}');
  await put(path.join(box.outside, 'o.txt'), 'x');
  await symlink(path.join(box.outside, 'o.txt'), path.join(box.work, 'out.txt'));
  const rules: readonly ProtectedFileRule[] = [{ path: ['key.json'], closed: 'all' }];
  const { k, denied } = await kernel(box, { files: { 'fs.read': ['workspace'] }, none: undefined }, { protectedFiles: rules }, { bundled: ['files', 'none'] });
  const file = path.join(box.work, 'src', 'a.ts');
  assert.equal(await k.readablePath('files', file), file);
  assert.equal(await k.readablePath('files', path.join(box.work, 'src')), path.join(box.work, 'src'));
  assert.equal(await k.readablePath('files', box.work), box.work, 'строка корня дерева');
  assert.deepEqual(denied(), []);
  for (const refused of [path.join(box.outside, 'o.txt'), path.join(box.work, 'out.txt'), path.join(box.work, 'key.json'), 'src/a.ts']) {
    assert.equal(await k.readablePath('files', refused), undefined, refused);
  }
  assert.equal(await k.readablePath('none', file), undefined, 'плагин без fs.read');
  assert.equal(denied().filter((d) => d.endsWith(':view:drag')).length, 5, 'отказы в журнале');
  assert.equal(await k.readablePath('files', `${box.work}/src/../src/a.ts`), undefined, 'сегмент ..');
  assert.equal(await k.readablePath('files', path.join(box.work, 'нет')), undefined);
  assert.equal(await k.readablePath('files', 7), undefined);
});

test('readablePath: каталог тащит только плагин поставки, и не тот, что накрывает дом или каталоги приложения; файл - любой с правом', async () => {
  await using box = await sandbox();
  const app = path.join(box.work, 'holder', 'app');
  const file = path.join(box.work, 'src', 'a.ts');
  await put(file, 'x');
  await put(path.join(app, 'x.txt'), 'x');
  const rights = { 'fs.read': [box.root] };
  const { k, denied } = await kernel(box, { files: rights, third: rights }, { appDir: app }, { bundled: ['files'], reservedPrefixes: ['cyborg.'] });
  assert.equal(await k.readablePath('third', file), file, 'файл стороннему можно');
  assert.equal(await k.readablePath('third', path.dirname(file)), undefined, 'каталог стороннему нельзя');
  assert.equal(await k.readablePath('files', path.dirname(file)), path.dirname(file));
  for (const covering of [box.root, box.home, box.data, box.temp, path.join(box.work, 'holder'), box.work]) {
    assert.equal(await k.readablePath('files', covering), undefined, `накрывает своё приложения: ${covering}`);
  }
  assert.equal(denied().filter((d) => d === 'files:view:drag').length, 6);
  assert.ok(denied().includes('third:view:drag'));

  // Без перечня поставки отличить своих не от чего: каталогов не тащит никто.
  const unknown = await kernel(box, { files: rights });
  assert.equal(await unknown.k.readablePath('files', path.dirname(file)), undefined);
  assert.equal(await unknown.k.readablePath('files', file), file);
});

test('readablePath строки пути: удалённый файл тащится; ссылка в никуда, управляющие символы, чужое и пропавшее без пометки - нет', async () => {
  await using box = await sandbox();
  await put(path.join(box.work, 'a.ts'), 'x');
  await put(path.join(box.outside, 'o.txt'), 'x');
  await symlink(path.join(box.outside, 'gone'), path.join(box.work, 'dangling'));
  await symlink(box.outside, path.join(box.work, 'out'));
  const rules: readonly ProtectedFileRule[] = [{ path: ['key.json'], closed: 'all' }];
  const { k } = await kernel(box, { files: { 'fs.read': ['workspace'] }, none: undefined }, { protectedFiles: rules }, { bundled: ['files', 'none'] });
  const line = { line: true };
  for (const gone of [path.join(box.work, 'deleted.ts'), path.join(box.work, 'gone-dir', 'deleted.ts')]) {
    assert.equal(await k.readablePath('files', gone, line), gone, 'удалённый в git');
    assert.equal(await k.readablePath('files', gone), undefined, 'системе отдавать нечего');
    assert.equal(await k.readablePath('none', gone, line), undefined, 'плагин без fs.read');
  }
  assert.equal(await k.readablePath('files', path.join(box.work, 'a.ts'), line), path.join(box.work, 'a.ts'));
  assert.equal(await k.readablePath('files', box.work, line), box.work, 'строка корня');
  const refused = {
    'вне права': path.join(box.outside, 'deleted'),
    'через ссылку наружу': path.join(box.work, 'out', 'deleted'),
    'ссылка в никуда': path.join(box.work, 'dangling'),
    'внутри файла': path.join(box.work, 'a.ts', 'x'),
    'защищённый': path.join(box.work, 'key.json'),
    'перевод строки': `${box.work}/a\nrm -rf x`,
    'escape': `${box.work}/a\u001b[201~`,
    'разделитель строк': `${box.work}/a\u2028b`,
    'слишком длинный': `${box.work}/${'a/'.repeat(2100)}`,
    'относительный': 'a.ts',
  };
  for (const [why, file] of Object.entries(refused)) assert.equal(await k.readablePath('files', file, line), undefined, why);
});

const AGENT: readonly ProtectedFileRule[] = [
  { path: ['.claude.json'], under: 'home', closed: 'all' },
  { path: ['.claude', 'settings*.json'], closed: 'all' },
  { path: ['CLAUDE.md'], closed: 'write' },
  { path: ['.claude', 'commands'], tree: true, closed: 'write' },
];
const RELOCATED = [
  { from: ['.claude'], env: 'CFG_DIR' },
  { from: ['.claude.json'], env: 'CFG_DIR', to: ['.claude.json'] },
] as const;

test('relocated: права на ~/.claude идут за переменной окружения вместе с защитой; без права, на «~» и на значении, накрывающем дом, нового доступа нет', async () => {
  await using box = await sandbox();
  const cfg = path.join(box.outside, 'cfg');
  await put(path.join(cfg, 'projects', 'p', 's.jsonl'), 'журнал');
  await put(path.join(cfg, 'settings.json'), '{}');
  await put(path.join(cfg, '.claude.json'), '{}');
  await put(path.join(box.home, 'private.txt'), 'x');
  const plugins = { claude: { 'fs.read': ['~/.claude', '~/.claude.json'], 'fs.write': ['~/.claude'] }, none: { 'fs.read': ['workspace'] } };
  const env = { protectedFiles: AGENT, relocated: RELOCATED };
  const { fs } = await kernel(box, plugins, { ...env, env: { CFG_DIR: `${cfg}/` } });
  assert.equal(await fs('claude').readText(path.join(cfg, 'projects', 'p', 's.jsonl')), 'журнал');
  await fs('claude').writeText(path.join(cfg, 'notes.txt'), 'можно');
  for (const closed of ['settings.json', '.claude.json']) await assert.rejects(fs('claude').readText(path.join(cfg, closed)), { code: 'PermissionDenied' }, `чтение ${closed}`);
  for (const closed of ['settings.json', 'settings.local.json', '.claude.json', path.join('commands', 'x.md'), 'CLAUDE.md']) {
    await assert.rejects(fs('claude').writeText(path.join(cfg, closed), 'x'), { code: 'PermissionDenied' }, `запись ${closed}`);
  }
  await assert.rejects(fs('none').readText(path.join(cfg, 'notes.txt')), { code: 'PermissionDenied' }, 'права на ~/.claude у плагина нет');

  // Копии переноса `.claude.json` и настроек закрыты, как на прежнем месте: в них те же ключи.
  for (const copy of ['.claude.json.backup', '.claude.json.bak', '.Claude.json.tmp', 'settings.json.old']) {
    await put(path.join(cfg, copy), 'ключ');
    await assert.rejects(fs('claude').readText(path.join(cfg, copy)), { code: 'PermissionDenied', message: /защищённый путь/ }, `чтение копии ${copy}`);
    await assert.rejects(fs('claude').writeText(path.join(cfg, copy), 'x'), { code: 'PermissionDenied' }, `запись копии ${copy}`);
    await assert.rejects(fs('claude').remove(path.join(cfg, copy)), { code: 'PermissionDenied' }, `удаление копии ${copy}`);
    assert.equal(await readFile(path.join(cfg, copy), 'utf8'), 'ключ');
  }

  // Без переменной, с относительным значением и со значением, накрывающим дом, нового доступа нет.
  for (const value of [undefined, 'cfg', box.root, box.home]) {
    const other = await kernel(box, plugins, { ...env, env: { CFG_DIR: value } });
    await assert.rejects(other.fs('claude').readText(path.join(cfg, 'notes.txt')), { code: 'PermissionDenied' }, String(value));
    await assert.rejects(other.fs('claude').readText(path.join(box.home, 'private.txt')), { code: 'PermissionDenied' }, String(value));
    await other.k.unload();
  }
  const wide = await kernel(box, { home: { 'fs.read': ['~'] } }, { ...env, env: { CFG_DIR: cfg } });
  await assert.rejects(wide.fs('home').readText(path.join(cfg, 'notes.txt')), { code: 'PermissionDenied' }, 'право на ~ само за переменной не идёт');
});

test('relocated: CLAUDE.md на новом месте пишется только с подтверждением человека; значение из слоя окружения защищает и доступа не даёт', async () => {
  await using box = await sandbox();
  const cfg = path.join(box.outside, 'cfg');
  await mkdir(cfg, { recursive: true });
  const asked: string[] = [];
  let answer = false;
  const confirmedWrite = { file: ['.claude', 'CLAUDE.md'], confirm: async (r: { path: string }) => (asked.push(r.path), answer) };
  const env = { protectedFiles: AGENT, relocated: RELOCATED, confirmedWrite };
  const file = path.join(cfg, 'CLAUDE.md');
  const { fs } = await kernel(box, { editor: { 'fs.read': ['~/.claude'], 'fs.write': ['~/.claude/CLAUDE.md'] } }, { ...env, env: { CFG_DIR: cfg } });
  await assert.rejects(fs('editor').writeText(file, 'нет'), { code: 'PermissionDenied' });
  answer = true;
  await fs('editor').writeText(file, 'да');
  assert.deepEqual([asked, await readFile(file, 'utf8')], [[file, file], 'да']);

  const layered = path.join(box.work, 'layered');
  await mkdir(layered);
  const layer = await kernel(
    box,
    { 'cyborg.env': { 'env.layer': true }, writer: { 'fs.read': ['workspace', '~/.claude'], 'fs.write': ['workspace'] }, claude: { 'fs.read': ['~/.claude'] } },
    { ...env, env: {} },
    { bundled: ['cyborg.env'], reservedPrefixes: ['cyborg.'] },
  );
  await layer.os('cyborg.env').envLayer!.set({ set: { CFG_DIR: layered } });
  await assert.rejects(layer.fs('writer').writeText(path.join(layered, 'settings.json'), 'x'), { code: 'PermissionDenied' }, 'настройки там, куда слой направил claude');
  await layer.fs('writer').writeText(path.join(layered, 'other.txt'), 'x');
  await assert.rejects(layer.fs('claude').readText(path.join(layered, 'other.txt')), { code: 'PermissionDenied' }, 'слой доступа не даёт');
});

test('relocated и символьные ссылки: защита держится, когда ссылкой стоит сам .claude.json и когда каталог задан через ссылку, а файла ещё нет', async () => {
  await using box = await sandbox();
  const plugins = { claude: { 'fs.read': ['~/.claude', '~/.claude.json'], 'fs.write': ['~/.claude', '~/.claude.json'] } };
  const env = { protectedFiles: AGENT, relocated: RELOCATED };
  const closed = async (fs: Awaited<ReturnType<typeof kernel>>['fs'], file: string) => {
    await assert.rejects(fs('claude').writeText(file, 'x'), { code: 'PermissionDenied' }, `запись ${file}`);
    await assert.rejects(fs('claude').readText(file), { code: 'PermissionDenied' }, `чтение ${file}`);
  };

  // Сам файл - ссылка (dotfiles): закрыты и имя ссылки с копиями, и то, на что она указывает.
  const cfg = path.join(box.outside, 'cfg');
  const target = path.join(cfg, 'dotfiles', 'state.json');
  await put(target, 'ключ');
  await symlink(target, path.join(cfg, '.claude.json'));
  await put(path.join(cfg, '.claude.json.bak'), 'ключ');
  const linked = await kernel(box, plugins, { ...env, env: { CFG_DIR: cfg } });
  for (const file of [path.join(cfg, '.claude.json'), path.join(cfg, '.claude.json.bak'), target]) await closed(linked.fs, file);
  assert.equal(await readFile(target, 'utf8'), 'ключ');
  assert.equal(await readFile(path.join(cfg, '.claude.json.bak'), 'utf8'), 'ключ');
  await linked.k.unload();

  // Каталог задан через ссылку, файла ещё нет: его не создать ни под одним из двух имён каталога.
  const real = path.join(box.outside, 'real');
  const alias = path.join(box.outside, 'alias');
  await mkdir(real);
  await symlink(real, alias);
  const fresh = await kernel(box, plugins, { ...env, env: { CFG_DIR: alias } });
  await fresh.fs('claude').writeText(path.join(real, 'notes.txt'), 'перенос действует');
  for (const dir of [real, alias]) for (const name of ['.claude.json', '.claude.json.bak', 'settings.json']) await closed(fresh.fs, path.join(dir, name));
  for (const name of ['.claude.json', '.claude.json.bak', 'settings.json']) assert.equal(await exists(path.join(real, name)), false, name);
});
