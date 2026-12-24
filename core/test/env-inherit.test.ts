import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginContext, SpawnedProcess } from '@cyborg-harness/contracts';
import { load } from '../src/loader.ts';
import { inlineHosts } from '../src/transports.ts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { hiddenValues, hideText, LineHider } from '../src/env-inherit.ts';
import { describePermissions, readPermissions } from '../src/permissions.ts';
import type { Message } from '../src/messages.ts';
import { renderMessage } from '../src/messages.ts';
import { textBy } from './message-text.ts';

const { text: say } = textBy(renderMessage);
/** Метка на месте вычеркнутого значения. */
const MARK = say('log.secretMark');

const posix = process.platform !== 'win32';
const node = process.execPath;
const TOKEN = 'jira-секрет-0123456789abcdef';
const NUMBERED = 'numbered-token-value-000';
const OUTSIDE = 'outside-the-list-value';
const APP_ENV = {
  PATH: '/usr/bin:/bin',
  HOME: '/h',
  JIRA_API_TOKEN: TOKEN,
  JIRA_AUTH_TYPE: 'bearer',
  EXTRA_TOKEN_1: NUMBERED,
  EXTRA_TOKEN_NAME: OUTSIDE,
  OTHER_TOKEN: OUTSIDE,
};
const INHERIT = ['JIRA_API_TOKEN', 'JIRA_AUTH_TYPE', 'EXTRA_TOKEN_*', 'ABSENT_VARIABLE'];
/** Отпечатки, а не значения: они проходят вычёркивание и показывают, что программа получила настоящее значение. */
const DIGESTS = `process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(process.env).map(([k,v])=>[k,require('crypto').createHash('sha256').update(v).digest('hex')]))))`;
const PRINT = `process.stdout.write('out='+process.env.JIRA_API_TOKEN+' '+process.env.EXTRA_TOKEN_1+' '+process.env.JIRA_AUTH_TYPE);process.stderr.write('err='+process.env.JIRA_API_TOKEN)`;
const digest = (v: string) => createHash('sha256').update(v).digest('hex');
/** Правило с `inherit` - у `-e` с меткой `--`; правило без него на ту же программу ничего не передаёт. */
const rules = [
  { program: node, args: ['-e'], env: ['OWN'], inherit: INHERIT },
  { program: node, args: ['-p'] },
];

async function kernel() {
  const trace: unknown[] = [];
  const logged: string[] = [];
  const root = await mkdtemp(path.join(tmpdir(), 'cyborg-inherit-'));
  let ctx: PluginContext | undefined;
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async () => ({
      activate: (c: PluginContext) => {
        ctx = c;
        c.commands.register('app.print', async () => (await c.os.process!.run(node, ['-e', PRINT])).stdout);
        return undefined;
      },
    })),
    enabled: ['app'],
    manifests: [{ id: 'app', version: '1.0.0', engines: { cyborg: '^1' }, permissions: { process: rules }, commands: { 'app.print': { title: 'Печать' } } }],
    traceArgs: true,
    onTrace: (record) => void trace.push(record),
    onLog: (_pluginId, message) => void logged.push(message),
    os: { dataDir: path.join(root, 'data'), tempDir: path.join(root, 'temp'), env: APP_ENV },
  });
  assert.ok(ctx, JSON.stringify(k.journal));
  return {
    k,
    ctx,
    root,
    trace,
    logged,
    process: ctx.os.process!,
    [Symbol.asyncDispose]: async () => {
      await k.unload();
      await rm(root, { recursive: true, force: true });
    },
  };
}

const until = async (cond: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(cond(), what);
};
const collect = (p: SpawnedProcess) => {
  const out = { lines: [] as string[], data: '', err: '', exited: false };
  p.onLine((l) => out.lines.push(l));
  p.onData((c) => (out.data += Buffer.from(c).toString('latin1')));
  p.onStderr((t) => (out.err += t));
  p.onExit(() => (out.exited = true));
  return out;
};
/** Всё, что ядро записало на диск под каталогом теста. */
const onDisk = async (root: string): Promise<string> => {
  const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter((e) => e.isFile());
  return (await Promise.all(files.map((f) => readFile(path.join(f.parentPath, f.name), 'utf8')))).join('\n');
};

test('ST-3002/15: inherit: программа получает названные переменные приложения, переменная вне списка и без правила не идёт', { skip: !posix }, async () => {
  await using s = await kernel();
  const got = JSON.parse((await s.process.run(node, ['-e', DIGESTS])).stdout) as Record<string, string>;
  assert.equal(got.JIRA_API_TOKEN, digest(TOKEN));
  assert.equal(got.JIRA_AUTH_TYPE, digest('bearer'));
  assert.equal(got.EXTRA_TOKEN_1, digest(NUMBERED), 'маска ПРЕФИКС_* покрывает номерные имена');
  for (const name of ['OTHER_TOKEN', 'EXTRA_TOKEN_NAME', 'ABSENT_VARIABLE']) assert.equal(got[name], undefined, name);
  const other = (await s.process.run(node, ['-p', 'String(process.env.JIRA_API_TOKEN)'])).stdout;
  assert.equal(other, 'undefined\n', 'правило без inherit переменную не передаёт');
  // Назвать своё значение под тем же именем нельзя: имя не в `env` правила.
  await assert.rejects(s.process.run(node, ['-e', PRINT], { env: { JIRA_API_TOKEN: 'подмена' } }), { code: 'PermissionDenied' });
});

test('ST-3002/15: inherit: значения нет в ответе программы, команды, в журнале, трассе, config и state', { skip: !posix }, async () => {
  await using s = await kernel();
  const result = await s.process.run(node, ['-e', PRINT]);
  assert.equal(result.stdout, `out=${MARK} ${MARK} bearer`, 'короткое значение не вычёркивается');
  assert.equal(result.stderr, `err=${MARK}`);
  assert.equal(await s.k.run('app.print'), `out=${MARK} ${MARK} bearer`);
  // Плагин, получивший значение в обход вывода, в журнал и трассу его не положит.
  s.ctx.log(`утекло: ${TOKEN}`, 'warn');
  await assert.rejects(s.process.run(node, ['-x', TOKEN]), { code: 'PermissionDenied' });
  await until(() => s.logged.length > 0, 'строка плагина не дошла');
  assert.deepEqual(s.logged, [`утекло: ${MARK}`]);
  assert.ok(s.trace.length > 0);
  const seen = JSON.stringify([s.k.journal, s.trace]) + (await onDisk(s.root));
  for (const value of [TOKEN, NUMBERED]) assert.ok(!seen.includes(value), `значение ${value} утекло`);
});

test('ST-3002/15: inherit: обрезанный и остановленный вывод не оставляет начала значения', { skip: !posix }, async () => {
  await using s = await kernel();
  const printTwice = `process.stdout.write('x'.repeat(100)+process.env.JIRA_API_TOKEN)`;
  for (const at of [104, 110, 120]) {
    const cut = await s.process.run(node, ['-e', printTwice], { maxOutputBytes: at });
    assert.equal(cut.truncated, true);
    assert.ok(!cut.stdout.includes(TOKEN.slice(0, 4)), `обрезка на ${String(at)}: ${cut.stdout}`);
  }
  // Программа печатает половину значения и ждёт: срок её останавливает.
  const half = `process.stdout.write('x'.repeat(100)+process.env.JIRA_API_TOKEN.slice(0,12));setInterval(()=>{},1000)`;
  const stopped = await s.process.run(node, ['-e', half], { timeoutMs: 1500 });
  assert.equal(stopped.signal, 'SIGTERM');
  assert.ok(!stopped.stdout.includes(TOKEN.slice(0, 4)), stopped.stdout);
});

test('ST-3002/15: inherit: process.spawn отдаёт строки по мере вывода, значение из двух кусков вычеркнуто, остаток убитой программы без начала значения', { skip: !posix }, async () => {
  await using s = await kernel();
  const split = `const t=process.env.JIRA_API_TOKEN;process.stdout.write('a='+t.slice(0,9));process.stderr.write('e='+t.slice(0,9));
    setTimeout(()=>{process.stdout.write(t.slice(9)+'\\n');process.stderr.write(t.slice(9)+'\\n')},100);
    process.stdin.setEncoding('utf8');process.stdin.on('data',d=>{process.stdout.write('echo:'+d)});
    process.stdin.on('end',()=>{process.stdout.write('хвост='+t)})`;
  const p = await s.process.spawn(node, ['-e', split]);
  const got = collect(p);
  await until(() => got.lines.length === 1 && got.err.includes('\n'), 'первые строки');
  assert.deepEqual([got.lines[0], got.err], [`a=${MARK}`, `e=${MARK}\n`]);
  await p.write('запрос');
  await until(() => got.lines.length === 2, 'ответ на строку приходит сразу, а не при выходе');
  assert.equal(got.lines[1], 'echo:запрос');
  await p.end();
  await until(() => got.exited && got.lines.length === 3, 'выход');
  assert.equal(got.lines[2], `хвост=${MARK}`);
  assert.ok(!Buffer.from(got.data, 'latin1').toString('utf8').includes(TOKEN), 'сырые байты тоже без значения');

  const killed = await s.process.spawn(node, ['-e', `process.stdout.write('готов\\n'+process.env.JIRA_API_TOKEN.slice(0,12));setInterval(()=>{},1000)`]);
  const rest = collect(killed);
  await until(() => rest.lines.length === 1, 'первая строка');
  await new Promise((r) => setTimeout(r, 100));
  killed.kill();
  await until(() => rest.exited, 'выход после kill');
  assert.ok(!Buffer.from(rest.data, 'latin1').toString('utf8').includes(TOKEN.slice(0, 4)), rest.data);
});

test('ST-3002/15: вычёркивание: строки значения по отдельности, длинная строка без перевода не копится, хвост отбрасывается независимо от содержимого', () => {
  const hidden = hiddenValues(['-----BEGIN KEY-----\nAAAABBBBCCCC\nshort\n-----END KEY-----', 'bearer']);
  assert.deepEqual(hidden, ['-----BEGIN KEY-----', '-----END KEY-----', 'AAAABBBBCCCC']);
  assert.equal(hideText('k: AAAABBBBCCCC short', hidden, false), `k: ${MARK} short`);
  assert.equal(hideText('y'.repeat(40), hidden, true), 'y'.repeat(40 - (hidden[0]!.length - 1)));
  const hider = new LineHider(['0123456789']);
  const long = Buffer.from('z'.repeat(70_000));
  const first = hider.push(long);
  assert.equal(first.length, 70_000 - 9, 'без перевода строки держится только хвост длиной значения');
  assert.equal(Buffer.concat([first, hider.end(false)]).toString(), long.toString());
});

test('ST-3002/15: вычёркивание потока: значение, начало которого совпадает с другим, разрезанное между кусками, вычёркивается целиком', () => {
  const values = hiddenValues(['AAAABBBB', 'AAAABBBBCCCCDDDD']);
  const feed = (...chunks: string[]) => {
    const hider = new LineHider(values);
    return Buffer.concat([...chunks.map((c) => hider.push(Buffer.from(c))), hider.end(false)]).toString();
  };
  assert.equal(feed('x=AAAABBBBCC', 'CCDDDD\n'), `x=${MARK}\n`);
  // То же в строке длиннее предела: она уходит частями, не дожидаясь перевода строки.
  const long = 'z'.repeat(70_000);
  assert.equal(feed(`${long}AAAABBBBCC`, 'CCDDDD\n'), `${long}${MARK}\n`);
  assert.equal(feed(`${long}AAAABBBB${'y'.repeat(10)}`, '\n'), `${long}${MARK}${'y'.repeat(10)}\n`);
  // Значение на самой границе хвоста уходит заменённым, а не половиной.
  assert.equal(feed(`${long}AAAABBBBCCCCDDDD${'y'.repeat(7)}`, '\n'), `${long}${MARK}${'y'.repeat(7)}\n`);
});

test('ST-3002/15: inherit: только у process, имена как в env, права словами', () => {
  const rule = { program: 'jira', args: ['issue'], inherit: ['JIRA_API_TOKEN', 'JIRA_AUTH_TYPE'] };
  const inherits = say('permission.inheritsEnv', { inherit: 'JIRA_API_TOKEN, JIRA_AUTH_TYPE' });
  assert.deepEqual(describePermissions({ process: [rule] }), [say('permission.runsPrograms', { process: `jira issue${inherits}` })]);
  const errorsOf = (raw: unknown) => {
    const errors: Message[] = [];
    const permissions = readPermissions(raw, errors);
    return { errors, permissions };
  };
  assert.deepEqual(errorsOf({ process: [rule] }).errors, []);
  for (const key of ['pty', 'launch']) {
    const bad = errorsOf({ [key]: [rule] });
    assert.deepEqual(bad.errors, [{ code: 'permission.inheritOnlyProcess', params: { key, i: 0 } }]);
    assert.deepEqual(bad.permissions, {}, 'правило с ошибкой права не даёт');
  }
  for (const inherit of ['JIRA_API_TOKEN', ['*'], ['A*'], ['A=B'], [1]]) {
    assert.deepEqual(errorsOf({ process: [{ program: 'jira', args: [], inherit }] }).errors, [{ code: 'permission.inheritShape', params: { key: 'process', i: 0 } }], JSON.stringify(inherit));
  }
});
