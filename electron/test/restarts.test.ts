import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { RecentWorkspaces } from '@cyborg-harness/core';
import type { PluginsService } from '../src/plugins.ts';

// `restarts`: второе окно - независимый процесс, отказ запуска уходит вызывающему; чужой путь отклоняется до вопроса о живых процессах.
// Electron подменён: из него `restarts` берёт только `app` (перезапуск) и `dialog` (здесь не спрашивается - путь всегда задан).

const electron = { relaunched: 0, quits: 0 };
(globalThis as Record<string, unknown>).fakeRestartsElectron = {
  relaunch: () => {
    electron.relaunched++;
  },
  quit: () => {
    electron.quits++;
  },
};
registerHooks({
  resolve: (specifier, context, next) => (specifier === 'electron' ? { url: 'fake:electron', format: 'module', shortCircuit: true } : next(specifier, context)),
  load: (url, context, next) =>
    url === 'fake:electron'
      ? { format: 'module', shortCircuit: true, source: 'export const app = globalThis.fakeRestartsElectron; export const dialog = {};' }
      : next(url, context),
});
const { restarts } = await import('../src/restarts.ts');
const { textOf } = await import('./message-like.ts');

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-restarts-')));
after(() => rmSync(root, { recursive: true, force: true }));

let runs = 0;
/** Окно с открытым воркспейсом `current` и вторым файлом `other` в «Недавних»; у плагинов есть живой процесс, поэтому смена окна спрашивает. */
function setup() {
  const prefix = path.join(root, String(++runs));
  const current = `${prefix}-current.cyws`;
  const other = `${prefix}-other.cyws`;
  for (const file of [current, other]) writeFileSync(file, '{}\n');
  const recent = new RecentWorkspaces(`${prefix}-recent.json`);
  recent.add(other);
  recent.add(current);
  const questions: string[] = [];
  const answer = { agreed: false, meanwhile: (): void => undefined };
  const shown: (readonly string[])[] = [];
  const plugins = {
    loss: { confirm: ({ question }: { question: string }) => (questions.push(question), answer.meanwhile(), Promise.resolve(answer.agreed)) },
    setWorkspace: ({ recent: list }: { recent: readonly string[] }) => void shown.push(list),
  } as unknown as PluginsService;
  Object.assign(electron, { relaunched: 0, quits: 0 });
  const control = restarts({ plugins, window: () => undefined, recent, workspaceFile: current, safeMode: false });
  return { control, current, other, questions, recent, answer, shown };
}

/** `spawn` отдаёт ребёнка, события которого (`spawn`, `error`) шлёт сам тест. */
function fakeSpawn(t: TestContext) {
  const calls: { command: string; args: readonly string[]; options: unknown }[] = [];
  let unrefs = 0;
  const child = Object.assign(new EventEmitter(), {
    unref: () => {
      unrefs++;
    },
  });
  const mocked = t.mock.method(childProcess, 'spawn', ((command: string, args: readonly string[], options: unknown) => {
    calls.push({ command, args, options });
    return child;
  }) as unknown as typeof childProcess.spawn);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  return { calls, child, unrefs: () => unrefs };
}

test('с воркспейсом - новый процесс', async (t) => {
  const s = fakeSpawn(t);
  const { control, other, questions } = setup();
  const opening = control.openWorkspaceInNewWindow(other);
  await tick();
  s.child.emit('spawn');
  await opening;
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0]?.args.at(-1), `--workspace=${other}`);
  assert.deepEqual([electron.relaunched, electron.quits, questions], [0, 0, []], 'это окно остаётся, вопроса нет');
});

test('detached, stdio ignore, unref после spawn', async (t) => {
  const s = fakeSpawn(t);
  const { control, other } = setup();
  let done = false;
  const opening = control.openWorkspaceInNewWindow(other).then(() => void (done = true));
  await tick();
  assert.equal(s.calls[0]?.command, process.execPath);
  assert.deepEqual(s.calls[0].options, { detached: true, stdio: 'ignore' });
  assert.deepEqual([done, s.unrefs()], [false, 0], 'до события spawn ответа и unref нет');
  s.child.emit('spawn');
  await opening;
  assert.equal(s.unrefs(), 1);
});

test('ошибка запуска - в результате, unref не вызывается', async (t) => {
  const s = fakeSpawn(t);
  const { control, other } = setup();
  const refused = assert.rejects(control.openWorkspaceInNewWindow(other), /spawn x ENOENT/);
  await tick();
  s.child.emit('error', new Error('spawn x ENOENT'));
  await refused;
  assert.equal(s.unrefs(), 0);
});

test('исключение spawn - тоже в результате', async (t) => {
  const mocked = t.mock.method(childProcess, 'spawn', () => {
    throw new Error('boom');
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  const { control, other } = setup();
  await assert.rejects(control.openWorkspaceInNewWindow(other), /boom/);
});

test('сбой запуска возвращается ошибкой', async (t) => {
  const { control, other } = setup();
  const execPath = process.execPath;
  Object.defineProperty(process, 'execPath', { configurable: true, writable: true, value: path.join(root, 'нет-такой-программы') });
  t.after(() => void (process.execPath = execPath));
  await assert.rejects(control.openWorkspaceInNewWindow(other), { code: 'ENOENT' });
  assert.deepEqual([electron.relaunched, electron.quits], [0, 0]);
});

/** Замок воркспейса у живого чужого процесса - родителя прогона тестов. */
const hold = (file: string): void => writeFileSync(`${file}.lock`, JSON.stringify({ pid: process.ppid }));
const busy = (file: string) => ({
  messageCode: 'electron.workspace.alreadyOpen',
  message: textOf('electron.workspace.alreadyOpen', { file, owner: textOf('electron.workspace.byProcess', { owner: process.ppid }) }),
});

test('пропавший файл из «Недавних» называется до вопроса и уходит из списка, сессии не трогаются', async (t) => {
  const s = fakeSpawn(t);
  for (const method of ['openWorkspace', 'openWorkspaceInNewWindow'] as const) {
    const { control, other, questions, recent, shown } = setup();
    rmSync(other);
    await assert.rejects(control[method](other), { messageCode: 'electron.restarts.missing', message: textOf('electron.restarts.missing', { file: other }) });
    assert.deepEqual([questions, electron.relaunched, electron.quits, s.calls], [[], 0, 0, []]);
    assert.ok(!recent.list().includes(other), 'пропавший остался в «Недавних»');
    assert.deepEqual(shown, [[]], 'окну не отдан новый список');
    await assert.rejects(control[method](other), { messageCode: 'electron.restarts.notRecent' });
  }
});

test('каталог из «Недавних» называется ошибкой до вопроса', async () => {
  const { control, other, questions, recent } = setup();
  rmSync(other);
  mkdirSync(other);
  await assert.rejects(control.openWorkspace(other), { messageCode: 'electron.restarts.directory', message: textOf('electron.restarts.directory', { file: other }) });
  assert.deepEqual([questions, electron.relaunched, recent.list().includes(other)], [[], 0, false]);
});

test('пропавший или занятый файл называется до вопроса, сессии не трогаются', async () => {
  const { control, other, questions, recent } = setup();
  hold(other);
  await assert.rejects(control.openWorkspace(other), busy(other));
  assert.deepEqual([questions, electron.relaunched, electron.quits], [[], 0, 0]);
  assert.ok(recent.list().includes(other), 'занятый файл из «Недавних» не уходит');

  // Замок умершего процесса не мешает: вопрос задаётся.
  writeFileSync(`${other}.lock`, JSON.stringify({ pid: 2 ** 30 }));
  await control.openWorkspace(other);
  assert.equal(questions.length, 1);
  assert.ok(!existsSync(`${other}.lock`), 'проверка оставила замок за собой');
});

test('замок лежит у пути, по которому воркспейс открыли: занятый через ссылку тоже называется', async () => {
  const { other, questions, recent } = setup();
  const link = `${other}.link.cyws`;
  symlinkSync(other, link);
  hold(other);
  // `--workspace=<ссылка>` кладёт замок у ссылки, а «Недавние» и выбор в окне отдают путь, какой дали: проверяются оба.
  const picked = { ...recent, list: () => [link], remove: () => undefined } as unknown as RecentWorkspaces;
  const plugins = { loss: { confirm: () => Promise.resolve(false) } } as unknown as PluginsService;
  await assert.rejects(restarts({ plugins, window: () => undefined, recent: picked, workspaceFile: undefined, safeMode: false }).openWorkspace(link), busy(link));
  rmSync(`${other}.lock`);
  hold(link);
  await assert.rejects(restarts({ plugins, window: () => undefined, recent: picked, workspaceFile: undefined, safeMode: false }).openWorkspace(link), busy(link));
  assert.deepEqual([questions, electron.relaunched], [[], 0]);
});

test('файл заняли, пока человек отвечал: отказ вместо перезапуска', async () => {
  const { control, other, questions, answer } = setup();
  answer.agreed = true;
  answer.meanwhile = () => hold(other);
  await assert.rejects(control.openWorkspace(other), busy(other));
  assert.deepEqual([questions.length, electron.relaunched, electron.quits], [1, 0, 0]);
});

test('режим безопасности: не булев аргумент - отказ с кодом, без вопроса и перезапуска', async () => {
  const { control, questions } = setup();
  await assert.rejects(control.switchSafeMode('да'), { messageCode: 'electron.request.boolean', message: textOf('electron.request.boolean') });
  assert.deepEqual([questions, electron.relaunched, electron.quits], [[], 0, 0]);
});
