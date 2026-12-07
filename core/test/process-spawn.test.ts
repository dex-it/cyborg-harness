import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginContext, SpawnedProcess } from '@cyborg-harness/contracts';
import { load } from '../src/loader.ts';
import { inlineHosts } from '../src/transports.ts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';

const posix = process.platform !== 'win32';
const node = process.execPath;

async function kernel(permissions: Record<string, unknown>, limits: Record<string, number> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'cyborg-sp-'));
  let ctx: PluginContext | undefined;
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async () => ({
      activate: (c: PluginContext) => {
        ctx = c;
        return undefined;
      },
    })),
    enabled: ['srv'],
    manifests: [{ id: 'srv', version: '1.0.0', engines: { cyborg: '^1' }, permissions }],
    os: { dataDir: path.join(root, 'data'), tempDir: path.join(root, 'temp'), limits },
  });
  assert.ok(ctx, JSON.stringify(k.journal));
  return {
    k,
    ctx,
    root,
    denied: () => k.journal.filter((e) => e.kind === 'denied').map((e) => `${e.pluginId}:${e.method}`),
    [Symbol.asyncDispose]: async () => {
      await k.unload();
      await rm(root, { recursive: true, force: true });
    },
  };
}

const until = async (cond: () => boolean | Promise<boolean>, what = 'не дождались'): Promise<void> => {
  for (let i = 0; i < 300 && !(await cond()); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(await cond(), what);
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const rule = [{ program: node, args: ['-e'] }];
// Эхо-демон: строка в stdin -> строка в stdout, `err:<текст>` -> stderr, `bye` -> выход с кодом 3.
const echo = `process.stdin.setEncoding('utf8');let b='';process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+1);if(l==='bye')process.exit(3);if(l.startsWith('err:'))process.stderr.write(l.slice(4)+'\\n');else console.log('echo:'+l)}})`;
const collect = (p: SpawnedProcess) => {
  const out = { lines: [] as string[], err: '', exit: undefined as { code: number | null; signal: string | null } | undefined };
  p.onLine((l) => out.lines.push(l));
  p.onStderr((t) => (out.err += t));
  p.onExit((e) => (out.exit = e));
  return out;
};

test('ST-3002/9: process.spawn: длинная сессия - строки туда и обратно, stderr отдельно, выход с кодом', async () => {
  await using s = await kernel({ process: rule });
  const p = await s.ctx.os.process!.spawn(node, ['-e', echo]);
  const got = collect(p);
  assert.equal(p.running, true);
  for (let i = 0; i < 200; i++) await p.write(`m${String(i)}`);
  await p.write('err:плохо');
  await until(() => got.lines.length === 200 && got.err === 'плохо\n');
  assert.deepEqual(got.lines.slice(0, 2), ['echo:m0', 'echo:m1']);
  assert.equal(got.lines[199], 'echo:m199');
  await p.write('bye');
  await until(() => got.exit !== undefined);
  assert.deepEqual(got.exit, { code: 3, signal: null });
  assert.equal(p.running, false);
  await assert.rejects(p.write('x'), { code: 'Unavailable' });
  let late = false;
  p.onExit(() => (late = true));
  assert.equal(late, true, 'подписка после выхода вызывается сразу');
});

test('ST-3002/9: process.spawn: onData отдаёт байты, вывод до подписки не теряется, строка без перевода приходит при выходе', async () => {
  await using s = await kernel({ process: rule });
  const p = await s.ctx.os.process!.spawn(node, ['-e', "process.stdout.write('привет\\r\\nхвост')"]);
  await new Promise((r) => setTimeout(r, 300));
  const lines: string[] = [];
  const bytes: number[] = [];
  let exited = false;
  p.onLine((l) => lines.push(l));
  p.onData((c) => bytes.push(...c));
  p.onExit(() => (exited = true));
  await until(() => exited);
  assert.deepEqual(lines, ['привет', 'хвост']);
  assert.equal(Buffer.from(bytes).toString('utf8'), 'привет\r\nхвост');
});

test('ST-3002/9: process.spawn: обрыв - процесс убит снаружи, выход с сигналом, ввод отклонён', { skip: !posix && 'сигналы - POSIX' }, async () => {
  await using s = await kernel({ process: rule });
  const p = await s.ctx.os.process!.spawn(node, ['-e', 'console.log(process.pid);setInterval(()=>{},1e3)']);
  const got = collect(p);
  await until(() => got.lines.length === 1);
  process.kill(Number(got.lines[0]), 'SIGKILL');
  await until(() => got.exit !== undefined);
  assert.deepEqual(got.exit, { code: null, signal: 'SIGKILL' });
  await assert.rejects(p.write('x'), { code: 'Unavailable' });
});

test('ST-3002/9: process.spawn: kill и AbortSignal гасят процесс; место в пределе освобождается; отмена до запуска - Cancelled', { skip: !posix && 'сигналы - POSIX' }, async () => {
  await using s = await kernel({ process: rule });
  const idle = ['-e', 'setInterval(()=>{},1e3)'];
  const a = await s.ctx.os.process!.spawn(node, idle);
  const ga = collect(a);
  a.kill();
  a.kill();
  await until(() => ga.exit !== undefined);
  assert.equal(ga.exit?.signal, 'SIGTERM');
  const ac = new AbortController();
  const b = await s.ctx.os.process!.spawn(node, idle, { signal: ac.signal });
  const gb = collect(b);
  ac.abort();
  await until(() => gb.exit !== undefined);
  assert.equal(gb.exit?.signal, 'SIGTERM');
  const done = new AbortController();
  done.abort();
  await assert.rejects(s.ctx.os.process!.spawn(node, idle, { signal: done.signal }), { code: 'Cancelled' });
});

test('ST-3002/9: process.spawn: программа, глухая к SIGTERM, добивается SIGKILL через 2 с', { skip: !posix && 'сигналы - POSIX' }, async () => {
  await using s = await kernel({ process: rule });
  const p = await s.ctx.os.process!.spawn(node, ['-e', "process.on('SIGTERM',()=>{});console.log('up');setInterval(()=>{},1e3)"]);
  const got = collect(p);
  await until(() => got.lines.length === 1);
  p.kill();
  await until(() => got.exit !== undefined);
  assert.equal(got.exit?.signal, 'SIGKILL');
});

test('ST-3002/9: process.spawn: выключение плагина и выгрузка ядра убивают процесс и его потомков, сирот нет', { skip: !posix && 'группы процессов - POSIX' }, async () => {
  await using s = await kernel({ process: rule });
  const file = path.join(s.root, 'pids');
  const family = `const g=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{stdio:'ignore'});require('fs').writeFileSync(${JSON.stringify(file)},process.pid+' '+g.pid);setInterval(()=>{},1e3)`;
  const pids: number[] = [];
  try {
    await s.ctx.os.process!.spawn(node, ['-e', family]);
    await until(async () => (await readFile(file, 'utf8').catch(() => '')).includes(' '));
    pids.push(...(await readFile(file, 'utf8')).split(' ').map(Number));
    assert.ok(pids.every(alive));
    await s.k.disable('srv');
    await until(() => pids.every((pid) => !alive(pid)), 'программа и внук живы после выключения плагина');
  } finally {
    for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL');
  }
});

test('ST-3002/9: process.spawn: правила process те же - чужая программа, deny, env; без права члена нет; счёт в общий предел 16', async () => {
  await using none = await kernel({});
  assert.equal(none.ctx.os.process, undefined);
  await using s = await kernel({ process: [{ program: node, args: ['-e'], deny: ['--bad'] }] });
  await assert.rejects(s.ctx.os.process!.spawn('/bin/sh', ['-c', 'true']), { code: 'PermissionDenied' });
  await assert.rejects(s.ctx.os.process!.spawn(node, ['-e', '0', '--bad']), { code: 'PermissionDenied' });
  await assert.rejects(s.ctx.os.process!.spawn(node, ['-e', '0'], { env: { SECRET: 'x' } }), { code: 'PermissionDenied' });
  await assert.rejects(s.ctx.os.process!.spawn('/no/such/program-xyz', []), { code: 'PermissionDenied' });
  assert.ok(s.denied().length >= 4);
  const live: SpawnedProcess[] = [];
  for (let i = 0; i < 16; i++) live.push(await s.ctx.os.process!.spawn(node, ['-e', 'setInterval(()=>{},1e3)']));
  await assert.rejects(s.ctx.os.process!.spawn(node, ['-e', '0']), { code: 'Invalid' });
  await assert.rejects(s.ctx.os.process!.run(node, ['-e', '0']), { code: 'Invalid' });
  const g = collect(live[0]!);
  live[0]!.kill();
  await until(() => g.exit !== undefined);
  const again = await s.ctx.os.process!.spawn(node, ['-e', 'setInterval(()=>{},1e3)']);
  live.push(again);
  for (const p of live) p.kill();
});

test('ST-3002/9: process.spawn: программа не найдена - NotFound и место не занято', async () => {
  await using s = await kernel({ process: ['/no/such/program-xyz'] });
  for (let i = 0; i < 20; i++) await assert.rejects(s.ctx.os.process!.spawn('/no/such/program-xyz', []), { code: 'NotFound' });
});

test('ST-3002/9: process.spawn: читающая программа принимает много крупных строк подряд (давление, а не отказ); не читающая - через срок процесс остановлен, Unavailable', { skip: !posix && 'сигналы - POSIX' }, async () => {
  await using s = await kernel({ process: rule }, { spawnStallMs: 400 });
  const sink = await s.ctx.os.process!.spawn(node, ['-e', "let n=0;process.stdin.on('data',d=>{n+=d.length});process.stdin.on('end',()=>console.log('got:'+n))"]);
  const got = collect(sink);
  const line = 'x'.repeat(700 * 1024);
  await Promise.all(Array.from({ length: 12 }, () => sink.write(line)));
  await sink.end();
  await until(() => got.exit !== undefined, 'читающая программа вышла');
  assert.deepEqual(got.lines, [`got:${String(12 * (700 * 1024 + 1))}`], 'ни байта не потеряно');
  const p = await s.ctx.os.process!.spawn(node, ['-e', 'setInterval(()=>{},1e3)']);
  const dead = collect(p);
  const chunk = 'x'.repeat(256 * 1024);
  let failure: unknown;
  for (let i = 0; i < 400 && failure === undefined; i++) await p.write(chunk).catch((e: unknown) => (failure = e));
  assert.equal((failure as { code?: string } | undefined)?.code, 'Unavailable');
  await until(() => dead.exit !== undefined);
});

test('process.run: программа, вышедшая не читая ввод, не роняет ядро - EPIPE на stdin гасится', { skip: !posix }, async () => {
  await using s = await kernel({ process: rule });
  const crashed: Error[] = [];
  const listener = (error: Error) => void crashed.push(error);
  process.on('uncaughtException', listener);
  try {
    // Больше буфера трубы: запись ещё идёт, когда читателя уже нет.
    const result = await s.ctx.os.process!.run(node, ['-e', 'process.exit(3)'], { input: 'x'.repeat(4 * 1024 * 1024) });
    assert.equal(result.code, 3);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(crashed.map((e) => e.message), []);
  } finally {
    process.off('uncaughtException', listener);
  }
});
