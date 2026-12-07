import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginContext } from '@cyborg-harness/contracts';
import { load } from '../src/loader.ts';
import { inlineHosts } from '../src/transports.ts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';

const posix = process.platform !== 'win32';

async function kernel(permissions: (root: string) => Record<string, unknown>, trashing = true) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cyborg-trash-')));
  const project = path.join(root, 'project');
  const outside = path.join(root, 'outside');
  const bin = path.join(root, 'bin');
  await Promise.all([project, outside, bin].map((dir) => mkdir(dir)));
  let ctx: PluginContext | undefined;
  let n = 0;
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async () => ({
      activate: (c: PluginContext) => {
        ctx = c;
        return undefined;
      },
    })),
    enabled: ['tree'],
    manifests: [{ id: 'tree', version: '1.0.0', engines: { cyborg: '^1' }, permissions: permissions(root) }],
    os: {
      dataDir: path.join(root, 'data'),
      tempDir: path.join(root, 'temp'),
      roots: () => [project],
      ...(trashing && {
        shell: { openPath: () => Promise.resolve(), openExternal: () => Promise.resolve(), trashItem: (target: string) => rename(target, path.join(bin, `${String(n++)}-${path.basename(target)}`)) },
      }),
    },
  });
  assert.ok(ctx, JSON.stringify(k.journal));
  return {
    ctx,
    root,
    project,
    outside,
    bin,
    [Symbol.asyncDispose]: async () => {
      await k.unload();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('ST-3001/14: trash: файл и каталог уходят в корзину; ссылка - сама; вне права, .git, корень и ссылка наружу - отказ', { skip: !posix }, async () => {
  await using s = await kernel(() => ({ 'fs.read': ['workspace'], 'fs.write': ['workspace'] }));
  const at = (...parts: string[]) => path.join(s.project, ...parts);
  await writeFile(at('a.txt'), 'a');
  await mkdir(at('dir'));
  await writeFile(at('dir', 'b.txt'), 'b');
  await writeFile(path.join(s.outside, 'keep.txt'), 'keep');
  await symlink(s.outside, at('link'));
  await mkdir(at('.git'));
  await mkdir(at('sub', '.git'), { recursive: true });
  const trash = (target: string) => s.ctx.os.fs.trash(target);
  await trash(at('a.txt'));
  await trash(at('dir'));
  assert.deepEqual([existsSync(at('a.txt')), existsSync(at('dir'))], [false, false]);
  const denied = { code: 'PermissionDenied' };
  await assert.rejects(trash(path.join(s.outside, 'keep.txt')), denied, 'вне права');
  await assert.rejects(trash(at('link', 'keep.txt')), denied, 'через ссылку наружу области');
  await assert.rejects(trash(at('.git')), denied);
  await assert.rejects(trash(at('sub')), denied, 'внутри есть .git');
  await assert.rejects(trash(s.project), denied, 'корень области');
  await assert.rejects(trash(at('нет')), { code: 'NotFound' });
  await trash(at('link'));
  await assert.rejects(lstat(at('link')), 'ссылки больше нет');
  assert.equal(await readFile(path.join(s.outside, 'keep.txt'), 'utf8'), 'keep', 'цель ссылки не тронута');
});

test('ST-3001/14: без корзины в среде - Unavailable, а не удаление', { skip: !posix }, async () => {
  await using s = await kernel(() => ({ 'fs.write': ['workspace'] }), false);
  const file = path.join(s.project, 'a.txt');
  await writeFile(file, 'a');
  await assert.rejects(s.ctx.os.fs.trash(file), { code: 'Unavailable' });
  assert.equal(existsSync(file), true);
});

test('ST-3001/15: ссылка ровно на названном в праве пути - право идёт за ней, и ссылка остаётся ссылкой', { skip: !posix }, async () => {
  await using s = await kernel((root) => ({ 'fs.read': [path.join(root, 'project', 'note.md')], 'fs.write': [path.join(root, 'project', 'note.md')] }));
  const named = path.join(s.project, 'note.md');
  const target = path.join(s.outside, 'dotfiles-note.md');
  await writeFile(target, 'как было');
  await symlink(target, named);
  await s.ctx.os.fs.writeText(named, 'новое');
  assert.equal(await s.ctx.os.fs.readText(named), 'новое');
  assert.equal(await readFile(target, 'utf8'), 'новое');
  assert.equal((await lstat(named)).isSymbolicLink(), true);
  await writeFile(path.join(s.outside, 'other.md'), 'чужое');
  await assert.rejects(s.ctx.os.fs.readText(path.join(s.outside, 'other.md')), { code: 'PermissionDenied' }, 'соседи цели не открылись');
});

test('ST-3001/15: прочие ссылки закрыты - внутри каталога, маски и проекта ссылка наружу не расширяет область', { skip: !posix }, async () => {
  await using s = await kernel((root) => ({ 'fs.read': ['workspace', path.join(root, 'project', '*.md')], 'fs.write': ['workspace', path.join(root, 'project', '*.md')] }));
  const target = path.join(s.outside, 'secret.md');
  await writeFile(target, 'как было');
  const link = path.join(s.project, 'note.md');
  await symlink(target, link);
  await assert.rejects(s.ctx.os.fs.writeText(link, 'новое'), { code: 'PermissionDenied' });
  await assert.rejects(s.ctx.os.fs.readText(link), { code: 'PermissionDenied' });
  assert.equal(await readFile(target, 'utf8'), 'как было');
});
