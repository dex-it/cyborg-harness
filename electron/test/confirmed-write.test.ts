import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginContext } from '@cyborg-harness/contracts';
import { inlineHosts, load, PLUGIN_API_VERSION, type ConfirmWriteRequest } from '@cyborg-harness/core';
import { AGENT_FILES } from '../src/agent-files.ts';
import { confirmWritePage } from '../src/confirm-write-page.ts';
import { like, textOf } from './message-like.ts';

// confirm-write.ts берёт из electron только `BrowserWindow`: на время импорта он подменён модулем, отдающим окна из очереди теста.
const windows: unknown[][] = [];
Object.assign(globalThis, { confirmWriteWindows: windows });
const stub = 'export const BrowserWindow = { getAllWindows: () => globalThis.confirmWriteWindows.shift() ?? [], getFocusedWindow: () => null };';
const hooks = registerHooks({
  resolve: (specifier, context, next) => (specifier === 'electron' ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true } : next(specifier, context)),
});
const { confirmWriteInWindow } = await import('../src/confirm-write.ts').finally(() => {
  hooks.deregister();
});

// Исключение из FR-CH-3031 (владелец, 2026-12-07): `~/.claude/CLAUDE.md` пишется только после подтверждения человека на каждую запись.

const posix = process.platform !== 'win32';
const manifest = (id: string, permissions: unknown) => ({ id, version: '1.0.0', engines: { cyborg: '^1' }, permissions });
const exists = (p: string) => stat(p).then(() => true, () => false);

type Answer = (request: ConfirmWriteRequest) => Promise<boolean>;

async function box(options: { readonly dialog?: boolean; readonly prepare?: (home: string) => Promise<void> } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cyborg-confirm-')));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  await mkdir(path.join(home, '.claude'), { recursive: true });
  await mkdir(work);
  await options.prepare?.(home);
  const file = path.join(home, '.claude', 'CLAUDE.md');
  const asked: ConfirmWriteRequest[] = [];
  const answers: Answer[] = [];
  const contexts = new Map<string, PluginContext>();
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async (entry) => ({ activate: (ctx: PluginContext) => void contexts.set(entry, ctx) })),
    enabled: ['editor', 'broad'],
    manifests: [
      manifest('editor', { 'fs.read': ['~/.claude/CLAUDE.md'], 'fs.write': ['~/.claude/CLAUDE.md', work] }),
      // Право на весь домашний каталог исключением не пользуется: файл не назван.
      manifest('broad', { 'fs.write': [home] }),
    ],
    os: {
      dataDir: path.join(root, 'data'),
      tempDir: path.join(root, 'temp'),
      home,
      protectedFiles: AGENT_FILES,
      ...(options.dialog !== false && {
        confirmedWrite: {
          file: ['.claude', 'CLAUDE.md'],
          confirm: (request: ConfirmWriteRequest) => {
            asked.push(request);
            return (answers.shift() ?? (async () => false))(request);
          },
        },
      }),
    },
  });
  const journal = () => k.journal.flatMap((e) => (e.kind === 'confirmed-write' ? [`${e.pluginId}:${e.result}:${String(e.bytes)}`] : []));
  return { k, root, home, work, file, asked, answers, journal, fs: (id = 'editor') => contexts.get(id)!.os.fs, [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) };
}

const yes: Answer = async () => true;

test('ST-3001/16: подтверждённая запись пишет ровно показанный текст, и каждая спрашивает заново', { skip: !posix }, async () => {
  await using b = await box();
  b.answers.push(yes, yes);
  await b.fs().writeText(b.file, 'первое\n');
  assert.equal(await readFile(b.file, 'utf8'), 'первое\n');
  await b.fs().writeText(b.file, 'второе\n');
  await assert.rejects(b.fs().writeText(b.file, 'третье\n'), { code: 'PermissionDenied' }, 'прошлое согласие не запоминается');
  assert.equal(await readFile(b.file, 'utf8'), 'второе\n');
  assert.deepEqual(b.asked.map((a) => [a.pluginId, a.path, a.text]), [['editor', b.file, 'первое\n'], ['editor', b.file, 'второе\n'], ['editor', b.file, 'третье\n']]);
  assert.deepEqual(b.journal(), ['editor:written:13', 'editor:written:13', 'editor:declined:13']);
  assert.ok(!JSON.stringify(b.k.journal).includes('второе'), 'текста файла в журнале нет');
});

test('ST-3001/16: отказ, ошибка диалога, не-булев ответ и выгрузка плагина ничего не пишут', { skip: !posix }, async () => {
  await using b = await box();
  await writeFile(b.file, 'было');
  b.answers.push(async () => false, async () => Promise.reject(new Error('нет окна приложения')), async () => 'да' as unknown as boolean);
  await assert.rejects(b.fs().writeText(b.file, 'x'), { code: 'PermissionDenied' });
  await assert.rejects(b.fs().writeText(b.file, 'x'), { code: 'Unavailable' });
  await assert.rejects(b.fs().writeText(b.file, 'x'), { code: 'PermissionDenied' });
  b.answers.push(async () => {
    await b.k.disable('editor');
    return true;
  });
  await assert.rejects(b.fs().writeText(b.file, 'x'));
  assert.equal(await readFile(b.file, 'utf8'), 'было');
  assert.deepEqual(b.journal(), ['editor:declined:1', 'editor:no-dialog:1', 'editor:declined:1', 'editor:unloaded:1']);
});

test('ST-3001/16: пока вопрос открыт, второго нет; слишком длинный текст не спрашивается', { skip: !posix }, async () => {
  await using b = await box();
  let release: (agreed: boolean) => void = () => undefined;
  const open = new Promise<void>((shown) => {
    b.answers.push(() => {
      shown();
      return new Promise<boolean>((resolve) => (release = resolve));
    });
  });
  const first = b.fs().writeText(b.file, 'a');
  await open;
  await assert.rejects(b.fs().writeText(b.file, 'b'), { code: 'Unavailable' });
  release(true);
  await first;
  await assert.rejects(b.fs().writeText(b.file, 'я'.repeat(70_000)), { code: 'Invalid' });
  assert.equal(b.asked.length, 1);
  assert.equal(await readFile(b.file, 'utf8'), 'a');
});

test('ST-3001/17: без диалога приложения файл закрыт, как прежде', async () => {
  await using b = await box({ dialog: false });
  await assert.rejects(b.fs().writeText(b.file, 'x'), { code: 'PermissionDenied' });
  assert.equal(await exists(b.file), false);
});

test('ST-3001/17: исключение узкое - другие файлы, другие способы, другое право и другое написание пути закрыты без вопроса', { skip: !posix }, async () => {
  await using b = await box();
  await writeFile(b.file, 'было');
  const denied = async (work: Promise<unknown>) => assert.rejects(work, { code: 'PermissionDenied' });
  b.answers.push(...Array<Answer>(10).fill(yes));
  await denied(b.fs('broad').writeText(b.file, 'x'));
  await denied(b.fs('broad').writeText(path.join(b.home, '.claude', 'settings.json'), 'x'));
  await denied(b.fs().writeText(path.join(b.work, 'CLAUDE.md'), 'x'));
  await denied(b.fs().writeText(path.join(b.home, '.claude', 'claude.md'), 'x'));
  await denied(b.fs().writeText(`${b.home}/.claude/../.claude/CLAUDE.md`, 'x'));
  await denied(b.fs().writeText(`${b.file}.bak`, 'x'));
  await denied(b.fs().remove(b.file));
  await denied(b.fs().trash(b.file));
  await denied(b.fs().mkdir(b.file));
  assert.equal(b.asked.length, 0);
  assert.equal(await readFile(b.file, 'utf8'), 'было');
});

test('ST-3001/18: ссылка на файле или каталоге по пути - отказ без вопроса, цель не тронута', { skip: !posix }, async () => {
  for (const linked of ['file', 'dir'] as const) {
    await using b = await box();
    const dotfiles = path.join(b.root, 'dotfiles');
    await mkdir(dotfiles);
    const target = path.join(dotfiles, 'CLAUDE.md');
    await writeFile(target, 'из dotfiles');
    if (linked === 'file') await symlink(target, b.file);
    else {
      await rm(path.dirname(b.file), { recursive: true });
      await symlink(dotfiles, path.dirname(b.file));
    }
    b.answers.push(yes);
    await assert.rejects(b.fs().writeText(b.file, 'новое'), { code: 'PermissionDenied', message: like('os.symlinkOnPath') });
    assert.equal(b.asked.length, 0, linked);
    assert.equal(await readFile(target, 'utf8'), 'из dotfiles');
    assert.deepEqual(b.journal(), ['editor:link:10']);
  }
});

test('ST-3001/18: ссылка, подложенная между вопросом и ответом, - отказ, цель не тронута', { skip: !posix }, async () => {
  for (const swapped of ['file', 'dir'] as const) {
    await using b = await box();
    await writeFile(b.file, 'было');
    const away = path.join(b.root, 'away');
    await mkdir(away);
    const target = path.join(away, 'CLAUDE.md');
    await writeFile(target, 'чужое');
    b.answers.push(async () => {
      if (swapped === 'file') {
        await rm(b.file);
        await symlink(target, b.file);
      } else {
        await rename(path.dirname(b.file), path.join(b.root, 'old-claude'));
        await symlink(away, path.dirname(b.file));
      }
      return true;
    });
    await assert.rejects(b.fs().writeText(b.file, 'новое'), { code: 'PermissionDenied', message: like('os.symlinkOnPath') });
    assert.equal(await readFile(target, 'utf8'), 'чужое', swapped);
    assert.equal((await lstat(swapped === 'file' ? b.file : path.dirname(b.file))).isSymbolicLink(), true);
    assert.deepEqual(await readdir(away), ['CLAUDE.md'], 'временных файлов рядом с целью нет');
  }
});

test('ST-3001/19: страница вопроса показывает плагин, путь и текст целиком; разметка и невидимое видны, скриптов нет', () => {
  const html = confirmWritePage({ pluginId: 'editor', path: '/home/u/.claude/CLAUDE.md', text: '\n<script>x</script> & "q"\r\nскрыто‮ txt\u0007\n' }, { yes: 'https://confirm.invalid/n/yes', no: 'https://confirm.invalid/n/no' });
  assert.ok(html.includes(`${textOf('electron.confirmWrite.plugin')}: <strong>editor</strong>`));
  assert.match(html, /\/home\/u\/\.claude\/CLAUDE\.md/);
  assert.match(html, /<pre>\n\n&lt;script&gt;x&lt;\/script&gt; &amp; &quot;q&quot;\nскрыто<b>U\+202E<\/b> txt<b>U\+0007<\/b>\n<\/pre>/);
  assert.ok(html.includes(textOf('electron.confirmWrite.crlf')));
  assert.doesNotMatch(html, /<script/);
  assert.ok(html.indexOf('/no" autofocus') < html.indexOf('/yes"'), 'фокус на отмене');
});

test('вопрос о записи без окна приложения: отказ с кодом - и когда окна нет сразу, и когда оно пропало после подъёма', async () => {
  let raised = 0;
  const confirm = confirmWriteInWindow(() => {
    raised += 1;
  });
  const request: ConfirmWriteRequest = { pluginId: 'editor', path: '/home/u/.claude/CLAUDE.md', text: 'x' };
  const noWindow = { messageCode: 'electron.confirmWrite.noWindow', message: textOf('electron.confirmWrite.noWindow') };
  await assert.rejects(confirm(request), noWindow);
  assert.equal(raised, 0);
  windows.push([{ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false }]);
  await assert.rejects(confirm(request), noWindow);
  assert.equal(raised, 1);
});
