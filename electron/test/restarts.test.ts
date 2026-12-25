import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  const plugins = { loss: { confirm: ({ question }: { question: string }) => (questions.push(question), Promise.resolve(false)) } } as unknown as PluginsService;
  Object.assign(electron, { relaunched: 0, quits: 0 });
  const control = restarts({ plugins, window: () => undefined, recent, workspaceFile: current, safeMode: false });
  return { control, current, other, questions };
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

test('пропавший файл из «Недавних» отклоняется до вопроса, сессии не трогаются', async (t) => {
  const s = fakeSpawn(t);
  const { control, other, questions } = setup();
  // Пока файл на месте, открытие в этом окне доходит до вопроса: иначе пустой список вопросов ниже ничего бы не значил.
  await control.openWorkspace(other);
  assert.equal(questions.length, 1);
  questions.length = 0;

  rmSync(other);
  const notRecent = { messageCode: 'electron.restarts.notRecent', message: textOf('electron.restarts.notRecent') };
  await assert.rejects(control.openWorkspace(other), notRecent);
  await assert.rejects(control.openWorkspaceInNewWindow(other), notRecent);
  assert.deepEqual([questions, electron.relaunched, electron.quits, s.calls], [[], 0, 0, []]);
});

test('режим безопасности: не булев аргумент - отказ с кодом, без вопроса и перезапуска', async () => {
  const { control, questions } = setup();
  await assert.rejects(control.switchSafeMode('да'), { messageCode: 'electron.request.boolean', message: textOf('electron.request.boolean') });
  assert.deepEqual([questions, electron.relaunched, electron.quits], [[], 0, 0]);
});
