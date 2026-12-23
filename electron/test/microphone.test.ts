import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inlineHosts } from '@cyborg-harness/core';
import type { PluginModule } from '@cyborg-harness/core';
import type { MicrophoneEnd } from '@cyborg-harness/contracts';
import { guardMicrophone, MIC_STOP_GRACE_MS, MicrophoneGate, micSeconds, microphoneAllowed, type MicrophoneTimers } from '../src/microphone.ts';
import { PluginsService } from '../src/plugins.ts';

/** Часы вручную: таймеры срабатывают, когда тест двигает время. */
function clock() {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: MicrophoneTimers = {
    set: (fn, ms) => {
      pending.set(next, { at: now + ms, fn });
      return next++;
    },
    clear: (timer) => void pending.delete(timer as number),
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...pending]) {
      if (t.at > now) continue;
      pending.delete(id);
      t.fn();
    }
  };
  return { timers, advance };
}

const groups = { groupOf: (id: string) => (id === 'remote-sessions' ? 'g1' : undefined) };
const url = (view: string, plugin = 'remote-sessions', group = 'g1') => `cyborg-plugin://${group}/${plugin}/?view=${view}`;

function gate() {
  const c = clock();
  const ends: [string, string, MicrophoneEnd][] = [];
  const forced: string[] = [];
  const g = new MicrophoneGate(
    (p, v, r) => void ends.push([p, v, r]),
    (p, v) => void forced.push(`${p}/${v}`),
    c.timers,
  );
  return { g, c, ends, forced };
}

test('ST-3005/8: микрофон: окно доступа закрывается по времени, и не раньше', () => {
  const { g, c, ends } = gate();
  g.open('remote-sessions', 'main', 60);
  assert.equal(g.allows('remote-sessions', 'main'), true);
  c.advance(59_000);
  assert.equal(g.allows('remote-sessions', 'main'), true);
  c.advance(1_000);
  assert.equal(g.allows('remote-sessions', 'main'), false);
  assert.deepEqual(ends, [['remote-sessions', 'main', 'expired']]);
});

test('ST-3005/8: микрофон: смена вкладки (скрытие вида) рвёт окно; скрытие чужого вида его не трогает', () => {
  const { g, ends } = gate();
  g.open('remote-sessions', 'main', 60);
  g.hide('remote-sessions', 'side');
  assert.equal(g.allows('remote-sessions', 'main'), true);
  g.hide('remote-sessions', 'main');
  assert.equal(g.allows('remote-sessions', 'main'), false);
  assert.deepEqual(ends, [['remote-sessions', 'main', 'hidden']]);
});

test('ST-3005/8: микрофон: не остановил дорожки за срок - кадр перезагружается; остановил - нет; звука не было - нечего перезагружать', () => {
  const a = gate();
  a.g.open('p', 'main', 5);
  assert.equal(a.g.use('p', 'main'), true);
  a.g.hide('p', 'main');
  a.c.advance(MIC_STOP_GRACE_MS);
  assert.deepEqual(a.forced, ['p/main']);

  const b = gate();
  b.g.open('p', 'main', 5);
  b.g.use('p', 'main');
  b.g.hide('p', 'main');
  b.g.stopped('p', 'main');
  b.c.advance(MIC_STOP_GRACE_MS * 2);
  assert.deepEqual(b.forced, []);

  const d = gate();
  d.g.open('p', 'main', 5);
  d.g.hide('p', 'main');
  d.c.advance(MIC_STOP_GRACE_MS * 2);
  assert.deepEqual(d.forced, [], 'звук не выдавался');

  const e = gate();
  e.g.open('p', 'main', 5);
  e.g.use('p', 'main');
  e.g.close('p', 'released');
  e.c.advance(MIC_STOP_GRACE_MS * 2);
  assert.deepEqual(e.forced, [], 'вид закрыл сам');
});

test('ST-3005/9: микрофон: только аудио, только свой вид плагина из своей группы, только пока окно открыто', () => {
  const { g } = gate();
  const ask = (requestingUrl: string, mediaTypes: string[] = ['audio']) => ({ requestingUrl, mediaTypes });
  assert.equal(microphoneAllowed(g, groups, ask(url('main'))), false, 'окна нет');
  g.open('remote-sessions', 'main', 60);
  assert.equal(microphoneAllowed(g, groups, ask(url('main'))), true);
  assert.equal(microphoneAllowed(g, groups, ask(url('main'), ['audio', 'video'])), false, 'видео никогда');
  assert.equal(microphoneAllowed(g, groups, ask(url('main'), ['video'])), false);
  assert.equal(microphoneAllowed(g, groups, ask(url('side'))), false, 'другой вид');
  assert.equal(microphoneAllowed(g, groups, ask(url('main', 'remote-sessions', 'g2'))), false, 'чужая группа');
  assert.equal(microphoneAllowed(g, groups, ask(url('main', 'other'))), false, 'чужой плагин');
  assert.equal(microphoneAllowed(g, groups, ask('file:///app/index.html')), false, 'окно приложения');
  assert.equal(microphoneAllowed(g, groups, { mediaTypes: ['audio'] }), false, 'без адреса');
  assert.equal(microphoneAllowed(g, groups, { requestingUrl: url('main'), mediaType: 'audio' }), true, 'проверка наличия: mediaType');
});

test('ST-3005/9: микрофон: обработчики сессии решают только media, остальное - отказ', () => {
  const { g } = gate();
  g.open('remote-sessions', 'main', 60);
  let request: ((c: unknown, permission: string, cb: (ok: boolean) => void, d: unknown) => void) | undefined;
  let check: ((c: unknown, permission: string, o: string, d: unknown) => boolean) | undefined;
  guardMicrophone(
    {
      setPermissionRequestHandler: (h) => void (request = h as typeof request),
      setPermissionCheckHandler: (h) => void (check = h as typeof check),
    },
    g,
    groups,
  );
  const answers: boolean[] = [];
  request?.(null, 'media', (ok) => answers.push(ok), { requestingUrl: url('main'), mediaTypes: ['audio'] });
  request?.(null, 'media', (ok) => answers.push(ok), { requestingUrl: url('side'), mediaTypes: ['audio'] });
  for (const other of ['clipboard-read', 'clipboard-sanitized-write', 'notifications', 'geolocation', 'openExternal', 'fullscreen']) request?.(null, other, (ok) => answers.push(ok), {});
  assert.deepEqual(answers, [true, false, false, false, false, false, false, false]);
  for (const other of ['clipboard-read', 'notifications', 'geolocation']) assert.equal(check?.(null, other, '', {}), false, other);
  assert.equal(check?.(null, 'media', '', { requestingUrl: url('main'), mediaType: 'audio' }), true);
  g.close('remote-sessions', 'released');
  assert.equal(check(null, 'media', '', { requestingUrl: url('main'), mediaType: 'audio' }), false);
});

test('ST-3005/8: микрофон: секунды - целое от 1 до 300, по умолчанию 60', () => {
  assert.equal(micSeconds(undefined), 60);
  assert.equal(micSeconds(300), 300);
  for (const bad of [0, 301, 1.5, '5', Number.NaN, null]) assert.equal(micSeconds(bad), undefined, String(bad));
});

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-mic-'));
}

async function service(t: { after(fn: () => unknown): void }, permissions: Record<string, unknown>) {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['voice'] } }));
  fs.mkdirSync(path.join(dir, 'voice'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'voice', 'manifest.json'), JSON.stringify({ id: 'voice', version: '1.0.0', engines: { cyborg: '^1' }, permissions, ui: { views: { main: './ui.js' } } }));
  fs.writeFileSync(path.join(dir, 'voice', 'index.mjs'), 'export default {}');
  const modules: Record<string, PluginModule> = { voice: { activate() {} } };
  const s = new PluginsService({ changed: () => {}, alert: () => {} }, () => 5);
  await s.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => modules[/\/(\w+)\/index\.mjs$/.exec(entry)?.[1] ?? ''] ?? { activate() {} }),
    platform: 'linux',
    log: () => {},
  });
  t.after(() => s.unload());
  return s;
}

test('ST-3005/9: микрофон: без права, с невидимым видом и с чужими секундами - отказ, диалога нет', async (t) => {
  const bare = await service(t, {});
  bare.setViewVisible('voice', true, 'main');
  assert.match((await bare.microphoneFor('voice', 'main', undefined)).error ?? '', /PermissionDenied/);
  const s = await service(t, { 'ui.microphone': true });
  assert.match((await s.microphoneFor('voice', 'main', undefined)).error ?? '', /не показан/);
  s.setViewVisible('voice', true, 'main');
  assert.match((await s.microphoneFor('voice', 'main', 999)).error ?? '', /от 1 до 300/);
  assert.equal(s.snapshot().window.dialog, undefined);
  assert.equal(s.microphone.size, 0);
});

test('ST-3005/9: микрофон: окно открывает только ответ человека в диалоге ядра; отказ и скрытие вида за время диалога не открывают', async (t) => {
  const s = await service(t, { 'ui.microphone': true });
  s.setViewVisible('voice', true, 'main');

  const denied = s.microphoneFor('voice', 'main', 30);
  await new Promise((r) => setTimeout(r, 20));
  const first = s.snapshot().window.dialog;
  assert.equal(first?.spec.kind, 'ask');
  assert.equal(s.microphone.allows('voice', 'main'), false, 'пока человек не ответил, доступа нет');
  s.answerDialog({ id: first.id, choice: 'deny' });
  assert.deepEqual(await denied, { value: false });
  assert.equal(s.microphone.size, 0);

  const hidden = s.microphoneFor('voice', 'main', 30);
  await new Promise((r) => setTimeout(r, 20));
  const second = s.snapshot().window.dialog;
  s.setViewVisible('voice', false, 'main');
  s.answerDialog({ id: second?.id, choice: 'allow' });
  assert.deepEqual(await hidden, { value: false });
  assert.equal(s.microphone.size, 0);

  s.setViewVisible('voice', true, 'main');
  const allowed = s.microphoneFor('voice', 'main', 30);
  await new Promise((r) => setTimeout(r, 20));
  s.answerDialog({ id: s.snapshot().window.dialog?.id, choice: 'allow' });
  assert.deepEqual(await allowed, { value: true });
  assert.equal(s.microphone.allows('voice', 'main'), true);
  const ended: MicrophoneEnd[] = [];
  s.onMicrophone((_p, _v, reason) => ended.push(reason), () => undefined);
  s.setViewVisible('voice', false, 'main');
  s.microphone.hide('voice', 'main');
  assert.deepEqual(ended, ['hidden']);
  assert.equal(s.microphone.allows('voice', 'main'), false);
});
