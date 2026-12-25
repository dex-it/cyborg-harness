import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginContext } from '@cyborg-harness/contracts';
import type { HostHandle } from '../src/transports.ts';
import { load, type LoadOptions } from '../src/loader.ts';
import { parseManifest } from '../src/manifest.ts';
import type { PluginModule } from '../src/plugin.ts';
import { inlineHosts } from '../src/transports.ts';
import { keepFocus } from '../src/ui-shell.ts';
import { KERNEL_OWNER, parseDialog, reservedId, WINDOW_OWNER, WindowLayer, type WindowSnapshot } from '../src/window-layer.ts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { waitFor } from './wait-for.ts';

const shown = (layer: WindowLayer) => layer.snapshot.dialog;
const shownId = (layer: WindowLayer): number => {
  const dialog = layer.snapshot.dialog;
  assert.ok(dialog, 'диалога на экране нет');
  return dialog.id;
};
/** Снимок читается заново: после assert на undefined компилятор считал бы поле навсегда пустым. */
const modalOf = (w: { readonly snapshot: WindowSnapshot }) => w.snapshot.modal;
const ask = (...ids: string[]) => ({ kind: 'ask', title: 'Вопрос', buttons: ids.map((id) => ({ id, label: id })) });

test('ST-2004/1: parseDialog: описание вида проверяется, в окно уходит разобранная копия', () => {
  assert.deepEqual(parseDialog({ kind: 'ask', title: 'Удалить?', message: 'Файл', buttons: [{ id: 'yes', label: 'Да', extra: 1 }] }), {
    kind: 'ask',
    title: 'Удалить?',
    message: 'Файл',
    buttons: [{ id: 'yes', label: 'Да' }],
  });
  assert.deepEqual(parseDialog({ kind: 'menu', items: [{ id: 'a', label: 'A' }], at: { x: 1, y: 2 } }), { kind: 'menu', items: [{ id: 'a', label: 'A' }], at: { x: 1, y: 2 } });
  const menuOf = (count: number, label = 'x') => ({ kind: 'menu', items: Array.from({ length: count }, (_, i) => ({ id: String(i), label })), at: { x: 0, y: 0 } });
  assert.doesNotThrow(() => parseDialog(menuOf(12, 'я'.repeat(80))), 'граница: 12 пунктов, подпись 80 символов');
  for (const bad of [
    menuOf(13),
    menuOf(1, 'я'.repeat(81)),
    null,
    { kind: 'html', title: 'x' },
    { kind: 'ask', title: '', buttons: [{ id: 'a', label: 'A' }] },
    { kind: 'ask', title: 'x', buttons: [] },
    { kind: 'ask', title: 'x', buttons: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] },
    { kind: 'ask', title: 'x'.repeat(201), buttons: [{ id: 'a', label: 'A' }] },
    { kind: 'ask', title: 'x', buttons: Array.from({ length: 13 }, (_, i) => ({ id: String(i), label: 'x' })) },
    { kind: 'menu', items: [{ id: 'a', label: 'A' }], at: { x: Number.NaN, y: 0 } },
  ]) {
    assert.throws(() => parseDialog(bad), { code: 'Invalid' }, JSON.stringify(bad));
  }
});

test('ST-2004/1, ST-2004/2: слой окна: диалоги по одному и по порядку, ответ - только пункт показанного диалога, выгрузка закрывает свои', async () => {
  const snaps: WindowSnapshot[] = [];
  const layer = new WindowLayer((s) => snaps.push(s));
  const first = layer.show('a', 'main', ask('yes', 'no'));
  const second = layer.show('b', 'main', ask('ok'));
  const third = layer.show('a', 'main', ask('ok'));
  assert.equal(shown(layer)?.pluginId, 'a');
  assert.equal(layer.snapshot.queued, 2);
  const first_ = shownId(layer);
  assert.throws(() => layer.answer(first_ + 1, 'ok'), { code: 'NotFound' });
  assert.throws(() => layer.answer(first_, 'ok'), { code: 'Invalid' }, 'пункт не из этого диалога');
  layer.answer(first_, 'no');
  assert.equal(await first, 'no');
  assert.equal(shown(layer)?.pluginId, 'b');
  layer.forget('a');
  assert.equal(await third, undefined, 'выгрузка плагина закрывает его диалоги в очереди');
  layer.answer(shownId(layer), undefined);
  assert.equal(await second, undefined, 'Escape - undefined');
  assert.equal(shown(layer), undefined);
  assert.ok(snaps.length >= 4);
  for (let i = 0; i < 8; i++) void layer.show('c', 'main', ask('ok'));
  assert.throws(() => layer.show('c', 'main', ask('ok')), { code: 'Invalid' }, 'очередь одного плагина ограничена');
  layer.clear();
});

test('слой окна под замком: чужой диалог уходит в очередь, свои у владельца идут первыми; окно открыто, когда сняты все замки', async () => {
  const layer = new WindowLayer(() => undefined);
  const other = layer.show('chat', 'main', ask('ok'));
  assert.equal(shown(layer)?.pluginId, 'chat');
  layer.lock('pin', true);
  layer.lock('guard', false);
  assert.equal(shown(layer), undefined, 'чужой диалог не виден под замком');
  assert.equal(layer.hideNotifications, true);
  assert.ok(!layer.allows('chat') && layer.allows('pin') && layer.allows('guard'));
  const own = layer.show('pin', 'overlay', ask('ok'));
  assert.equal(shown(layer)?.pluginId, 'pin');
  layer.answer(shownId(layer), 'ok');
  assert.equal(await own, 'ok');
  layer.release('chat');
  layer.release('pin');
  assert.equal(shown(layer), undefined, 'второй замок ещё стоит');
  assert.equal(layer.hideNotifications, false);
  layer.release('guard');
  assert.equal(shown(layer)?.pluginId, 'chat', 'отложенный диалог вернулся после снятия замков');
  layer.answer(shownId(layer), 'ok');
  assert.equal(await other, 'ok');
});

const manifest = (id: string, fields: Record<string, unknown> = {}) => ({ id, version: '1.0.0', engines: { cyborg: '^1' }, ...fields });
const pinManifest = (fields: Record<string, unknown> = {}) =>
  manifest('pin', { commands: { 'pin.lock': { args: ['boolean'] }, 'pin.unlock': {}, 'pin.notify': {} }, keybindings: [{ key: 'Ctrl+L', command: 'pin.unlock' }], permissions: { 'ui.lock': true, notify: true }, ui: { overlay: './lock.js' }, ...fields });
const pin: PluginModule = {
  activate(ctx) {
    ctx.commands.register('pin.lock', async (hide) => {
      await ctx.os.ui?.lock({ hideNotifications: hide === true });
    });
    ctx.commands.register('pin.unlock', async () => {
      const lock = await ctx.os.ui?.lock();
      await lock?.release();
    });
    ctx.commands.register('pin.notify', () => ctx.os.notify?.show('Сессия', 'ждёт ответа'));
    return undefined;
  },
};

function kernel(table: Record<string, PluginModule>, options: Omit<LoadOptions, 'apiVersion' | 'spawnHost'>) {
  const handles = new Map<string, HostHandle>();
  const notes: string[] = [];
  const snaps: WindowSnapshot[] = [];
  const base = inlineHosts(async (entry) => {
    const mod = table[entry];
    if (!mod) throw new Error(`нет модуля ${entry}`);
    return mod;
  });
  const dir = mkdtempSync(path.join(tmpdir(), 'cyborg-window-'));
  return {
    handles,
    notes,
    snaps,
    start: () =>
      load({
        apiVersion: PLUGIN_API_VERSION,
        spawnHost: (id) => {
          const h = base(id);
          handles.set(id, h);
          return h;
        },
        os: { dataDir: dir, tempDir: dir, notify: (t, b) => void notes.push(`${t}: ${b ?? ''}`) },
        onWindow: (s) => snaps.push(s),
        watchdog: { interval: 20, timeout: 1000, strikes: 3 },
        ...options,
      }),
  };
}

test('ST-2004/3: замок окна: только с правом, сочетания и выключение - только у владельца, падение хоста окно не открывает, уведомления без текста', async () => {
  const chat: PluginModule = {
    activate(ctx) {
      ctx.commands.register('chat.go', () => 'go');
      ctx.commands.register('chat.lock', async () => {
        await (ctx.os as { ui?: { lock(): Promise<unknown> } }).ui?.lock();
      });
      return undefined;
    },
  };
  const { start, handles, notes } = kernel(
    { pin, chat, store: { activate: () => undefined } },
    {
      enabled: ['store', 'pin', 'chat'],
      manifests: [
        manifest('store', { provides: { 'test.files': '1.0' } }),
        pinManifest({ requires: { 'test.files': '^1' } }),
        manifest('chat', { commands: { 'chat.go': {}, 'chat.lock': {} }, keybindings: [{ key: 'Ctrl+G', command: 'chat.go' }] }),
      ],
      hosts: { p: ['pin'], c: ['chat'], s: ['store'] },
      platform: 'linux',
    },
  );
  const k = await start();
  await k.run('chat.lock');
  assert.deepEqual(k.window.locks, [], 'ctx.os.ui без права нет');

  await k.run('pin.lock', true);
  assert.deepEqual(k.window.locks, [{ pluginId: 'pin', hideNotifications: true }]);
  assert.equal(k.keybinding('Ctrl+G'), undefined, 'чужое сочетание под замком не работает');
  assert.equal(k.keybinding('Ctrl+L')?.command, 'pin.unlock');
  await assert.rejects(k.disable('pin'), { code: 'Invalid' });
  await assert.rejects(k.disable('store'), { code: 'Invalid' }, 'store унёс бы pin по requires');
  await k.run('pin.notify');
  assert.deepEqual(notes, ['Cyborg: новое событие']);

  handles.get('p')?.kill();
  await waitFor('сторож записал падение хоста', () => k.journal.some((e) => e.kind === 'host-down'));
  await k.idle();
  assert.deepEqual(k.window.locks, [{ pluginId: 'pin', hideNotifications: true }], 'хост владельца упал - окно закрыто');
  assert.ok(k.active.includes('pin'), 'сторож вернул плагин замка');

  await k.run('pin.unlock');
  assert.deepEqual(k.window.locks, []);
  assert.equal(k.keybinding('Ctrl+G')?.command, 'chat.go');
  await k.run('pin.notify');
  assert.deepEqual(notes, ['Cyborg: новое событие', 'Сессия: ждёт ответа']);
  await k.disable('pin');
  await k.unload();
});

test('диалог вида: только объявленный вид, ответ человека доходит, выключение плагина закрывает его диалог', async () => {
  const { start, snaps } = kernel(
    { chat: { activate: () => undefined } },
    { enabled: ['chat'], manifests: [manifest('chat', { ui: { views: { main: './ui.js' } } })] },
  );
  const k = await start();
  assert.throws(() => k.showDialog('chat', 'side', ask('ok')), { code: 'Invalid' });
  assert.throws(() => k.showDialog('chat', 'main', { kind: 'ask' }), { code: 'Invalid' });
  const answered = k.showDialog('chat', 'main', ask('yes', 'no'));
  const onScreen = k.window.dialog;
  assert.equal(snaps.at(-1)?.dialog?.id, onScreen?.id, 'окно узнало о диалоге');
  k.answerDialog(onScreen?.id ?? -1, 'yes');
  assert.equal(await answered, 'yes');
  const dropped = k.showDialog('chat', 'main', ask('ok'));
  await k.disable('chat');
  assert.equal(await dropped, undefined);
  assert.equal(k.window.dialog, undefined);
  await k.unload();
});

test('ST-1006/4, ST-3008/1: lock.onStart: окно закрыто до активации, ленивый плагин замка активируется сразу; безопасный режим не запирает', async () => {
  const order: string[] = [];
  const watched: PluginModule = {
    activate(ctx) {
      order.push('activate');
      return pin.activate(ctx);
    },
  };
  const options = { enabled: ['pin'], manifests: [pinManifest({ lock: { onStart: true }, activation: 'lazy' })] };
  const { start, snaps } = kernel({ pin: watched }, options);
  const k = await start();
  assert.equal(snaps[0]?.locks[0]?.pluginId, 'pin', 'первый снимок окна уже с замком');
  assert.deepEqual(order, ['activate']);
  assert.deepEqual(k.keysOf('pin'), { 'pin.unlock': 'Ctrl+L' });
  await k.run('pin.unlock');
  assert.deepEqual(k.window.locks, []);
  await k.unload();

  const safe = await kernel({ pin: watched }, { ...options, safeMode: true }).start();
  assert.deepEqual(safe.window.locks, [], 'безопасный режим - выход, если плагин замка не открывает окно');
  await safe.unload();
});

test('манифест: ui.lock только с ui.overlay, overlay и lock.onStart - только с правом, имя overlay занято', () => {
  const errors = (fields: Record<string, unknown>) => {
    const r = parseManifest(manifest('pin', fields));
    return r.ok ? [] : r.errors;
  };
  assert.deepEqual(errors({ permissions: { 'ui.lock': true }, ui: { overlay: './lock.js' }, lock: { onStart: true } }), []);
  assert.match(errors({ permissions: { 'ui.lock': true } }).join(), /нужен ui.overlay/);
  assert.match(errors({ ui: { overlay: './lock.js' } }).join(), /ui.overlay: только с правом/);
  assert.match(errors({ lock: { onStart: true } }).join(), /lock.onStart: только с правом/);
  assert.match(errors({ lock: { onStart: false } }).join(), /lock: допустимо только/);
  assert.match(errors({ ui: { views: { overlay: './x.js' } } }).join(), /имя занято/);
  assert.match(errors({ permissions: { 'ui.lock': true }, ui: { overlay: '../lock.js' } }).join(), /ui.overlay: ожидается путь/);
});

test('ST-2005/2: команды окна: F6 и Shift+F6 у ядра, плагин их не перехватит, человек переназначит и даст сочетание команде ядра; под замком не работают', async () => {
  const pad: PluginModule = {
    activate(ctx) {
      ctx.commands.register('pad.open', () => 'open');
      return undefined;
    },
  };
  const { start } = kernel(
    { pin, pad },
    {
      enabled: ['pin', 'pad'],
      manifests: [pinManifest(), manifest('pad', { commands: { 'pad.open': {} }, keybindings: [{ key: 'F6', command: 'pad.open' }] })],
      keybindings: [
        { key: 'Ctrl+Alt+Right', command: 'cyborg.window.focus-next' },
        { key: 'Shift+F6', command: null },
        { key: 'Ctrl+Alt+W', command: 'cyborg.workspace.reveal' },
      ],
      platform: 'linux',
    },
  );
  const k = await start();
  assert.deepEqual(k.keybinding('F6'), { key: 'F6', command: 'cyborg.window.focus-next', pluginId: WINDOW_OWNER, shadowed: [{ pluginId: 'pad', command: 'pad.open' }] });
  assert.ok(k.journal.some((e) => e.kind === 'key-conflict' && e.pluginId === 'pad' && e.winner === WINDOW_OWNER));
  assert.equal(k.keybinding('Ctrl+Alt+Right')?.command, 'cyborg.window.focus-next');
  assert.ok(!k.journal.some((e) => e.kind === 'key-ignored'), 'команда окна - известная команда');
  assert.equal(k.keybinding('Shift+F6'), undefined, 'освобождённое сочетание идёт в окно');
  assert.equal(k.keybinding('Ctrl+Alt+W')?.pluginId, KERNEL_OWNER, 'команда ядра берёт сочетание человека');
  await k.run('pin.lock', false);
  assert.equal(k.keybinding('F6'), undefined, 'под замком области недоступны');
  await k.run('pin.unlock');
  assert.equal(k.keybinding('F6')?.pluginId, WINDOW_OWNER);
  await k.unload();
});

test('ST-1001/2: манифест: id, в пространстве которого лежат команды окна, занят', () => {
  for (const id of ['cyborg', 'cyborg.window', 'cyborg.workspace']) assert.equal(reservedId(id), true, id);
  for (const id of ['cyborg.files', 'cyborg.window.focus-next', 'window']) assert.equal(reservedId(id), false, id);
  const r = parseManifest(manifest('cyborg.window'));
  assert.ok(!r.ok && r.errors.join().includes('занято командами окна'));
});

test('ST-2005/2: keepFocus: фокус, пришедший во фрейм, ложится на autofocus или первый элемент, но не сбивает запомненный', () => {
  const focused: string[] = [];
  const el = (name: string) => ({ focus: () => void focused.push(name) });
  const listeners = new Set<() => void>();
  const doc: { activeElement: unknown; body: unknown } = { activeElement: null, body: {} };
  const win = {
    document: doc,
    addEventListener: (_: 'focus', l: () => void) => void listeners.add(l),
    removeEventListener: (_: 'focus', l: () => void) => void listeners.delete(l),
  };
  let auto: ReturnType<typeof el> | null = null;
  const sub = keepFocus(win, { querySelector: (s) => (s === '[autofocus]' ? auto : el('первая кнопка')) });
  const arrive = () => listeners.forEach((l) => l());
  arrive();
  doc.activeElement = doc.body;
  auto = el('поле');
  arrive();
  doc.activeElement = { name: 'запомненный' };
  arrive();
  assert.deepEqual(focused, ['первая кнопка', 'поле']);
  sub.dispose();
  assert.equal(listeners.size, 0);
});

test('ST-3001/6: замок окна: системный диалог чужого плагина не встаёт поверх экрана замка', async () => {
  const picker: PluginModule = {
    activate(ctx) {
      ctx.commands.register('picker.pick', () => ctx.os.dialog.open());
      return undefined;
    },
  };
  const dir = mkdtempSync(path.join(tmpdir(), 'cyborg-window-dialog-'));
  const { start } = kernel(
    { pin, picker },
    {
      enabled: ['pin', 'picker'],
      manifests: [pinManifest(), manifest('picker', { commands: { 'picker.pick': {} } })],
      os: { dataDir: dir, tempDir: dir, dialog: { open: async () => ['/выбран'] } },
    },
  );
  const k = await start();
  assert.deepEqual(await k.run('picker.pick'), ['/выбран']);
  await k.run('pin.lock', false);
  await assert.rejects(k.run('picker.pick'), { code: 'Unavailable' });
  await k.run('pin.unlock');
  assert.deepEqual(await k.run('picker.pick'), ['/выбран']);
  await k.unload();
});

test('ST-2004/4: заголовок окна: воркспейс, фрагменты по id плагина, приложение; undefined и выгрузка снимают, управляющие символы убираются, длинный - Invalid, под замком только свои', async () => {
  const contexts = new Map<string, PluginContext>();
  const titled: PluginModule = {
    activate(ctx) {
      contexts.set(ctx.pluginId, ctx);
      return undefined;
    },
  };
  const { start, snaps } = kernel(
    { zeta: titled, alpha: titled, pin },
    { enabled: ['zeta', 'alpha', 'pin'], manifests: [manifest('zeta'), manifest('alpha'), pinManifest()], windowTitle: { workspace: 'team.cyborg.json', app: 'Cyborg' } },
  );
  const k = await start();
  assert.equal(k.window.title, 'team.cyborg.json - Cyborg');
  const win = (id: string) => contexts.get(id)!.window;
  await win('zeta').setTitle('Проект\n\u202eX\t');
  await win('alpha').setTitle('main');
  assert.equal(k.window.title, 'team.cyborg.json - main - Проект X - Cyborg');
  assert.equal(snaps.at(-1)?.title, k.window.title, 'приложение получает строку');
  await assert.rejects(win('alpha').setTitle('x'.repeat(81)), { code: 'Invalid' });
  assert.equal(k.window.title, 'team.cyborg.json - main - Проект X - Cyborg');
  await k.run('pin.lock', false);
  assert.equal(k.window.title, 'team.cyborg.json - Cyborg', 'под замком фрагменты других плагинов не видны');
  await k.run('pin.lock', true);
  assert.equal(k.window.title, 'Cyborg', 'с hideNotifications имя воркспейса тоже скрыто');
  assert.equal(snaps.at(-1)?.title, 'Cyborg', 'приложение получает скрытый заголовок');
  await k.run('pin.unlock');
  await win('alpha').setTitle(undefined);
  assert.equal(k.window.title, 'team.cyborg.json - Проект X - Cyborg');
  await k.disable('zeta');
  assert.equal(k.window.title, 'team.cyborg.json - Cyborg');
  await k.unload();
});

// #193: у onFocusChange нет начального состояния, плагин, поднятый при окне без фокуса, пропускал первое событие.
test('ctx.window.focused: без источника окно активно, источник приложения задаёт начальное, события ядра ведут дальше, поздний плагин видит текущее', async () => {
  const contexts = new Map<string, PluginContext>();
  const watcher: PluginModule = {
    activate(ctx) {
      contexts.set(ctx.pluginId, ctx);
      return undefined;
    },
  };
  let appFocus = false;
  const bare = kernel({ early: watcher }, { enabled: ['early'], manifests: [manifest('early')] });
  const k0 = await bare.start();
  assert.equal(await contexts.get('early')?.window.focused(), true, 'приложение фокус не называло - окно считается активным, как и до этого API');
  k0.emit({ kind: 'focus', focused: false });
  assert.equal(await contexts.get('early')?.window.focused(), false, 'событие приложения запоминается без источника');
  await k0.unload();

  const { start } = kernel({ early: watcher, late: watcher }, { enabled: ['early', 'late'], manifests: [manifest('early'), manifest('late')], windowFocused: () => appFocus });
  const k = await start();
  const early = contexts.get('early')!;
  assert.equal(await early.window.focused(), false, 'окно запущено без фокуса: источник приложения называет это до первого события');
  const seen: boolean[] = [];
  early.window.onFocusChange((f) => seen.push(f));
  k.emit({ kind: 'focus', focused: true });
  assert.equal(await early.window.focused(), true, 'после события ответ идёт от события, а не от источника');
  appFocus = false;
  assert.equal(await early.window.focused(), true, 'источник только задаёт начальное значение');
  k.emit({ kind: 'focus', focused: false });
  assert.equal(await early.window.focused(), false);
  await k.disable('late');
  await k.enable('late');
  assert.equal(await contexts.get('late')?.window.focused(), false, 'плагин, включённый позже, видит текущее состояние, а не «активно»');
  await waitFor('слушатель получил перемены', () => seen.length === 2);
  assert.deepEqual(seen, [true, false], 'onFocusChange по-прежнему сообщает только перемены');
  await k.unload();
});

// #194: активация вкладки меняет то, что видит человек, а под чужим замком окно ему не принадлежит (как диалог системы и команда клика).
test('documents.reveal под чужим замком окна - Unavailable и окно не тронуто, после снятия замка работает', async () => {
  const contexts = new Map<string, PluginContext>();
  const revealed: string[] = [];
  const ed: PluginModule = {
    activate(ctx) {
      contexts.set(ctx.pluginId, ctx);
      return undefined;
    },
  };
  const { start } = kernel({ ed, pin }, { enabled: ['ed', 'pin'], manifests: [manifest('ed', { documents: { note: {} } }), pinManifest()], onDocumentReveal: (id) => revealed.push(id) });
  const k = await start();
  const docs = contexts.get('ed')!.documents;
  const id = await docs.open('note', { title: 'A' });
  await k.run('pin.lock', false);
  await assert.rejects(docs.reveal(id), { code: 'Unavailable' });
  assert.deepEqual(revealed, []);
  await k.run('pin.unlock');
  await docs.reveal(id);
  assert.deepEqual(revealed, [id]);
  await k.unload();
});

// K-13: модальное окно плагина (вид с area "modal"). Слой хранит очередь и результат, окно рисует показанное.
test('модальное окно в слое: по одному и по порядку, закрывает владелец своего вида, отмена окна даёт undefined, выгрузка закрывает свои', async () => {
  const snaps: WindowSnapshot[] = [];
  const layer = new WindowLayer((s) => snaps.push(s));
  const first = layer.showModal('a', 'form', 'Форма a', { n: 1 });
  const second = layer.showModal('b', 'form', 'Форма b', undefined);
  const third = layer.showModal('a', 'form', 'Ещё', undefined);
  assert.deepEqual(layer.snapshot.modal, { id: first.id, pluginId: 'a', view: 'form', title: 'Форма a' });
  assert.equal(layer.snapshot.queued, 2);
  assert.deepEqual(layer.modalData('a', 'form'), { data: { n: 1 } });
  assert.equal(layer.modalData('b', 'form'), undefined, 'чужому виду данные чужого окна не отдаются');
  assert.equal(layer.modalData('a', 'other'), undefined);

  assert.throws(() => layer.closeModal('b', 'form', 'чужой результат'), { code: 'NotFound' }, 'закрыть окно может только вид, которому оно показано');
  assert.throws(() => layer.closeModal('a', 'other', 1), { code: 'NotFound' });
  layer.closeModal('a', 'form', { имя: 'Проект' });
  assert.deepEqual(await first.result, { имя: 'Проект' });
  assert.equal(modalOf(layer)?.id, second.id, 'следом встало окно из очереди');
  assert.throws(() => layer.cancelModal(second.id + 99), { code: 'NotFound' });
  layer.cancelModal(second.id);
  assert.equal(await second.result, undefined, 'Escape или закрытие окна - undefined');
  assert.equal(modalOf(layer)?.id, third.id);
  layer.forget('a');
  assert.equal(await third.result, undefined, 'выгрузка плагина закрывает его окно');
  assert.equal(layer.snapshot.modal, undefined);
  assert.ok(snaps.length >= 4);

  for (let i = 0; i < 8; i++) layer.showModal('c', 'form', 'x', undefined);
  assert.throws(() => layer.showModal('c', 'form', 'x', undefined), { code: 'Invalid' }, 'очередь окон одного плагина ограничена');
  layer.clear();
  assert.equal(layer.snapshot.modal, undefined);
});

test('модальное окно в слое: диалог из его вида встаёт поверх и не ждёт окна, Escape окна отдаёт диалогу первенство, замок откладывает чужое окно', async () => {
  const layer = new WindowLayer(() => undefined);
  const modal = layer.showModal('a', 'form', 'Форма', undefined);
  const ask_ = layer.show('a', 'form', ask('yes', 'no'));
  assert.equal(layer.snapshot.dialog?.pluginId, 'a', 'диалог вида не ждёт закрытия окна, иначе оба ждали бы друг друга');
  assert.equal(layer.dismissModal(), false, 'диалог сверху - Escape принадлежит ему');
  layer.answer(shownId(layer), 'no');
  assert.equal(await ask_, 'no');
  assert.equal(layer.dismissModal(), true);
  assert.equal(await modal.result, undefined);
  assert.equal(layer.dismissModal(), false, 'окна нет - нечего закрывать');

  const other = layer.showModal('chat', 'form', 'Чужое', undefined);
  layer.lock('pin', false);
  assert.equal(layer.snapshot.modal, undefined, 'под замком чужое окно ждёт');
  assert.equal(layer.snapshot.queued, 1);
  const own = layer.showModal('pin', 'overlay', 'Свой', undefined);
  assert.equal(modalOf(layer)?.pluginId, 'pin');
  layer.closeModal('pin', 'overlay', 'ок');
  assert.equal(await own.result, 'ок');
  layer.release('pin');
  assert.equal(modalOf(layer)?.pluginId, 'chat', 'после снятия замка отложенное окно вернулось');
  layer.cancelModal(modalOf(layer)?.id ?? -1);
  assert.equal(await other.result, undefined);
});

test('модальное окно в слое: размер и Escape задаёт автор, снимок несёт только заданное, Escape вида слой не закрывает', async () => {
  const layer = new WindowLayer(() => undefined);
  const plain = layer.showModal('a', 'form', 'Простое', undefined);
  assert.deepEqual(layer.snapshot.modal, { id: plain.id, pluginId: 'a', view: 'form', title: 'Простое' }, 'без просьбы автора в снимке нет ни размера, ни Escape: умолчание остаётся за окном');
  layer.cancelModal(plain.id);
  await plain.result;

  const own = layer.showModal('a', 'form', 'Большое', undefined, { size: { width: 800, height: 600 }, escape: 'view' });
  assert.deepEqual(layer.snapshot.modal, { id: own.id, pluginId: 'a', view: 'form', title: 'Большое', size: { width: 800, height: 600 }, escape: 'view' });
  assert.equal(layer.dismissModal(), false, 'Escape принадлежит виду: слой окна не закрывает');
  assert.equal(modalOf(layer)?.id, own.id, 'окно осталось на экране');
  layer.cancelModal(own.id);
  assert.equal(await own.result, undefined, 'закрыть такое окно по-прежнему можно: крестиком и самим видом');

  const half = layer.showModal('a', 'form', 'Узкое', undefined, { size: { width: 300 } });
  assert.deepEqual(modalOf(layer)?.size, { width: 300 }, 'заданная одна сторона не дополняется выдуманной другой');
  assert.equal(modalOf(layer)?.escape, undefined);
  assert.equal(layer.dismissModal(), true, 'escape "close" - прежнее поведение');
  await half.result;
});

test('модальное окно в слое: вид просит высоту своей области, снимок её несёт, повтор окно не будит, чужому виду и закрытому окну - NotFound', async () => {
  const snaps: WindowSnapshot[] = [];
  const layer = new WindowLayer((s) => snaps.push(s));
  const shown = layer.showModal('a', 'form', 'Форма', undefined, { size: { width: 600, height: 300 } });
  assert.equal(modalOf(layer)?.contentHeight, undefined, 'пока вид не просил, высоты области в снимке нет');
  const before = snaps.length;
  layer.resizeModal('a', 'form', { height: 420 });
  assert.deepEqual(modalOf(layer), { id: shown.id, pluginId: 'a', view: 'form', title: 'Форма', size: { width: 600, height: 300 }, contentHeight: 420 }, 'просьба вида не стирает размер автора');
  assert.equal(snaps.length, before + 1, 'окно узнало о новой высоте');
  assert.equal(snaps.at(-1)?.modal?.contentHeight, 420);
  layer.resizeModal('a', 'form', { height: 420 });
  assert.equal(snaps.length, before + 1, 'та же высота окно не будит: вид может слать её на каждое изменение содержимого');
  layer.resizeModal('a', 'form', { height: 180 });
  assert.equal(modalOf(layer)?.contentHeight, 180, 'вид просит снова - берётся последняя');
  assert.equal(modalOf(layer)?.contentWidth, undefined, 'ширину вид не называл');
  layer.resizeModal('a', 'form', { height: 180, width: 900 });
  assert.equal(modalOf(layer)?.contentWidth, 900);
  const wide = snaps.length;
  layer.resizeModal('a', 'form', { height: 180, width: 900 });
  layer.resizeModal('a', 'form', { height: 180 });
  assert.deepEqual([snaps.length, modalOf(layer)?.contentWidth], [wide, 900], 'без ширины остаётся прежняя, тот же размер окно не будит');

  assert.throws(() => layer.resizeModal('b', 'form', { height: 300 }), { code: 'NotFound' }, 'чужой плагин окно не меняет');
  assert.throws(() => layer.resizeModal('a', 'other', { height: 300 }), { code: 'NotFound' }, 'другой вид плагина тоже');
  layer.lock('pin', false);
  assert.equal(layer.snapshot.modal, undefined, 'под замком чужое окно ждёт');
  assert.throws(() => layer.resizeModal('a', 'form', { height: 300 }), { code: 'NotFound' }, 'отложенное окно не показано, менять его вид не может');
  layer.release('pin');
  assert.equal(modalOf(layer)?.contentHeight, 180, 'отложенное окно вернулось с той высотой, о которой вид просил');

  layer.cancelModal(shown.id);
  await shown.result;
  assert.throws(() => layer.resizeModal('a', 'form', { height: 300 }), { code: 'NotFound' }, 'окна уже нет');
  const next = layer.showModal('a', 'form', 'Новая', undefined);
  assert.equal(modalOf(layer)?.contentHeight, undefined, 'высота прошлого окна новому не достаётся');
  layer.cancelModal(next.id);
  await next.result;
});

const formManifest = (id: string, fields: Record<string, unknown> = {}) =>
  manifest(id, { commands: { [`${id}.form`]: {}, [`${id}.sure`]: {} }, ui: { views: { form: { module: './form.js', area: 'modal', title: 'Форма' }, main: './ui.js' } }, ...fields });
const formPlugin: PluginModule = {
  activate(ctx) {
    ctx.commands.register('chat.form', () => ctx.views.modal('form', { title: 'Новый проект', data: { имя: 'черновик' } }));
    ctx.commands.register('chat.badview', () => ctx.views.modal('main'));
    ctx.commands.register('chat.raw', (view: unknown, init: unknown) => ctx.views.modal(view as string, init as never));
    ctx.commands.register('chat.sure', () => ctx.dialogs.show({ kind: 'ask', title: 'Удалить?', message: 'Без возврата', buttons: [{ id: 'yes', label: 'Да' }, { id: 'no', label: 'Нет' }] }));
    ctx.commands.register('chat.menu', () => ctx.dialogs.show({ kind: 'menu', items: [{ id: 'a', label: 'A' }], at: { x: 0, y: 0 } } as never));
    return undefined;
  },
};
/** Команда идёт в хост и обратно, окно появляется не сразу: ждём состояния слоя, а не числа тиков. */
const until = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(condition(), 'слой окна не пришёл в ожидаемое состояние');
};
const formKernel = () =>
  kernel({ chat: formPlugin }, { enabled: ['chat'], manifests: [formManifest('chat', { commands: { 'chat.form': {}, 'chat.badview': {}, 'chat.raw': { rest: 'any' }, 'chat.sure': {}, 'chat.menu': {} } })] });

test('ST-2001/9, ST-2001/10: ctx.views.modal: вид с area modal показан слоем окна, данные видят только он, результат доходит владельцу, Escape и выгрузка дают undefined', async () => {
  const { start, snaps } = formKernel();
  const k = await start();
  const result = k.run('chat.form');
  await until(() => k.window.modal !== undefined);
  assert.deepEqual(k.window.modal && { pluginId: k.window.modal.pluginId, view: k.window.modal.view, title: k.window.modal.title }, { pluginId: 'chat', view: 'form', title: 'Новый проект' });
  assert.equal(snaps.at(-1)?.modal?.title, 'Новый проект', 'окно узнало о модальном окне');
  assert.deepEqual(k.modalFor('chat', 'form'), { data: { имя: 'черновик' } });
  assert.equal(k.modalFor('chat', 'main'), undefined);
  assert.throws(() => k.closeModal('chat', 'main', 1), { code: 'NotFound' }, 'другой вид плагина не закроет чужое окно');
  assert.throws(() => k.closeModal('chat', 'form', 'я'.repeat(70_000)), { code: 'Invalid' }, 'результат ограничен тем же пределом, что сообщение канала');
  k.closeModal('chat', 'form', { имя: 'Проект' });
  assert.deepEqual(await result, { имя: 'Проект' });
  assert.equal(k.window.modal, undefined);

  const escaped = k.run('chat.form');
  await until(() => k.window.modal !== undefined);
  assert.equal(k.dismissModal(), true);
  assert.equal(await escaped, undefined);
  const dropped = k.run('chat.form');
  await until(() => k.window.modal !== undefined);
  const gone = assert.rejects(dropped, { code: 'HostGone' }, 'хост без плагинов погашен, команда, ждавшая окно, не повисает');
  await k.disable('chat');
  await gone;
  assert.equal(k.window.modal, undefined, 'выгрузка плагина закрыла его окно');
  await k.unload();
});

test('ST-2001/10: чужой UI: плагин зовёт команду владельца, окно показывает владелец своим видом и отдаёт данные вызывающему', async () => {
  let asker: PluginContext | undefined;
  const { start } = kernel(
    { chat: formPlugin, asker: { activate: (ctx) => void (asker = ctx) } },
    {
      enabled: ['chat', 'asker'],
      manifests: [formManifest('chat', { commands: { 'chat.form': { callers: 'plugins' }, 'chat.badview': {}, 'chat.raw': { rest: 'any' }, 'chat.sure': {}, 'chat.menu': {} } }), manifest('asker')],
    },
  );
  const k = await start();
  assert.notEqual(k.hostOf('asker'), k.hostOf('chat'));
  const answer = asker!.commands.run('chat.form');
  await until(() => k.window.modal !== undefined);
  assert.deepEqual(k.window.modal && { pluginId: k.window.modal.pluginId, view: k.window.modal.view }, { pluginId: 'chat', view: 'form' }, 'окно - вид владельца, вызывающий свой UI не встраивает');
  assert.deepEqual(k.modalFor('chat', 'form'), { data: { имя: 'черновик' } });
  assert.equal(k.modalFor('asker', 'form'), undefined, 'данные окна видит только вид владельца');
  k.closeModal('chat', 'form', { имя: 'Проект' });
  assert.deepEqual(await answer, { имя: 'Проект' }, 'владелец вернул данные результатом команды');
  await k.unload();
});

test('ctx.views.modal: размер и Escape из просьбы доходят до окна, неверные размер и режим Escape отвергаются до показа', async () => {
  const { start } = formKernel();
  const k = await start();
  for (const size of [7, 'big', { width: 0 }, { width: -5 }, { width: 100.5 }, { width: 99 }, { height: 4097 }, { width: '800' }, { width: Number.NaN }, { depth: 3 }, []]) {
    await assert.rejects(k.run('chat.raw', 'form', { size }), { code: 'Invalid' }, `размер ${JSON.stringify(size)} не принят`);
  }
  for (const escape of ['', 'ignore', 1, true, null]) await assert.rejects(k.run('chat.raw', 'form', { escape }), { code: 'Invalid' }, `escape ${JSON.stringify(escape)} не принят`);
  assert.equal(k.window.modal, undefined, 'отвергнутое окно на экран не попало');

  const result = k.run('chat.raw', 'form', { size: { width: 720, height: 480 }, escape: 'view' });
  await until(() => k.window.modal !== undefined);
  assert.deepEqual(modalOf({ snapshot: k.window })?.size, { width: 720, height: 480 });
  assert.equal(modalOf({ snapshot: k.window })?.escape, 'view');
  assert.equal(k.dismissModal(), false, 'Escape принадлежит виду');
  k.closeModal('chat', 'form', 'ок');
  assert.equal(await result, 'ок');

  const close = k.run('chat.raw', 'form', { escape: 'close', size: { height: 200 } });
  await until(() => k.window.modal !== undefined);
  assert.deepEqual(modalOf({ snapshot: k.window })?.size, { height: 200 });
  assert.equal(modalOf({ snapshot: k.window })?.escape, undefined, '"close" - умолчание, в снимок не идёт');
  assert.equal(k.dismissModal(), true);
  assert.equal(await close, undefined);
  await k.unload();
});

test('ctx.views.modal: закрытие по затемнению - просьба автора, в снимок идёт только "close", прочее отвергается до показа', async () => {
  const { start } = formKernel();
  const k = await start();
  for (const backdrop of ['', 'view', 1, true, null]) await assert.rejects(k.run('chat.raw', 'form', { backdrop }), { code: 'Invalid', messageCode: 'view.modalBackdrop' }, `backdrop ${JSON.stringify(backdrop)} не принят`);
  assert.equal(k.window.modal, undefined, 'отвергнутое окно на экран не попало');
  for (const [init, shown] of [[{ backdrop: 'close' }, 'close'], [{ backdrop: 'ignore' }, undefined], [{}, undefined]] as const) {
    const result = k.run('chat.raw', 'form', init);
    await until(() => k.window.modal !== undefined);
    assert.equal(modalOf({ snapshot: k.window })?.backdrop, shown);
    k.closeModal('chat', 'form', 'ок');
    assert.equal(await result, 'ок');
  }
  await k.unload();
});

test('ctx.modal.resize: размер проверяет ядро (целые 100..4096, height и необязательная width), окно её получает, чужой вид и закрытое окно отвергаются', async () => {
  const { start } = formKernel();
  const k = await start();
  const result = k.run('chat.raw', 'form', { size: { width: 600 } });
  await until(() => k.window.modal !== undefined);
  for (const size of [undefined, null, 7, 'tall', [], {}, { height: 99 }, { height: 4097 }, { height: 0 }, { height: -1 }, { height: 120.5 }, { height: '300' }, { height: Number.NaN }, { height: Number.POSITIVE_INFINITY }, { width: 300 }, { height: 300, width: 99 }, { height: 300, width: 4097 }, { height: 300, width: '300' }, { height: 300, depth: 3 }, { depth: 3 }]) {
    assert.throws(() => k.resizeModal('chat', 'form', size), { code: 'Invalid' }, `просьба ${JSON.stringify(size)} не принята`);
  }
  assert.equal(modalOf({ snapshot: k.window })?.contentHeight, undefined, 'отвергнутая просьба окно не меняет');
  assert.throws(() => k.resizeModal('chat', 'main', { height: 300 }), { code: 'NotFound' }, 'другой вид плагина чужое окно не меняет');
  assert.throws(() => k.resizeModal('other', 'form', { height: 300 }), { code: 'NotFound' }, 'другой плагин тоже');
  for (const height of [100, 4096, 333]) {
    k.resizeModal('chat', 'form', { height });
    assert.equal(modalOf({ snapshot: k.window })?.contentHeight, height, `высота ${String(height)} не дошла до снимка окна`);
  }
  k.resizeModal('chat', 'form', { height: 333, width: 700 });
  assert.equal(modalOf({ snapshot: k.window })?.contentWidth, 700, 'ширина дошла до снимка окна');
  assert.deepEqual(modalOf({ snapshot: k.window })?.size, { width: 600 }, 'размер автора на месте');
  k.closeModal('chat', 'form', 'ок');
  assert.equal(await result, 'ок');
  assert.throws(() => k.resizeModal('chat', 'form', { height: 300 }), { code: 'NotFound' }, 'окно закрыто');
  await k.unload();
});

test('ctx.views.modal: только вид, объявленный area modal, и только свой плагина; недоверенные данные не проходят', async () => {
  const { start } = formKernel();
  const k = await start();
  await assert.rejects(k.run('chat.badview'), { code: 'Invalid' }, 'вид main - боковая колонка, окном он не станет');
  await assert.rejects(k.run('chat.raw', 'нет-такого'), { code: 'Invalid' }, 'вида нет в ui.views');
  await assert.rejects(k.run('chat.raw', 7), { code: 'Invalid' }, 'имя вида - строка');
  await assert.rejects(k.run('chat.raw', 'form', 'строка'), { code: 'Invalid' }, 'init - объект');
  await assert.rejects(k.run('chat.raw', 'form', { title: '' }), { code: 'Invalid' }, 'название окна не пустое');
  await assert.rejects(k.run('chat.raw', 'form', { title: 'я'.repeat(201) }), { code: 'Invalid' }, 'название окна до 200 символов');
  await assert.rejects(k.run('chat.raw', 'form', { data: 'я'.repeat(70_000) }), { code: 'Invalid' }, 'данные окна ограничены тем же пределом, что сообщение канала');
  assert.equal(k.window.modal, undefined, 'отвергнутое окно на экран не попало');
  const first = k.run('chat.form');
  await until(() => k.window.modal !== undefined);
  assert.equal(modalOf({ snapshot: k.window })?.title, 'Новый проект');
  const waiting = Array.from({ length: 7 }, () => k.run('chat.raw', 'form'));
  await until(() => k.window.queued === 7);
  await assert.rejects(k.run('chat.raw', 'form'), { code: 'Invalid' }, 'очередь окон одного плагина ограничена');
  k.closeModal('chat', 'form', 1);
  assert.equal(await first, 1);
  while (k.dismissModal()) await new Promise((r) => setTimeout(r, 1));
  assert.deepEqual(await Promise.all(waiting), Array(7).fill(undefined), 'Escape отдаёт ждавшим undefined');
  await k.unload();
});

test('ctx.dialogs.show: безголовый плагин спрашивает человека через очередь окна; меню без вида - Invalid; выгрузка закрывает вопрос', async () => {
  const { start } = formKernel();
  const k = await start();
  const answer = k.run('chat.sure');
  await until(() => k.window.dialog !== undefined);
  const shown = k.window.dialog;
  assert.deepEqual(shown && { pluginId: shown.pluginId, view: shown.view, kind: shown.spec.kind }, { pluginId: 'chat', view: '', kind: 'ask' }, 'у диалога главной части вида нет');
  k.answerDialog(shown?.id ?? -1, 'yes');
  assert.equal(await answer, 'yes');
  await assert.rejects(k.run('chat.menu'), { code: 'Invalid' }, 'меню привязано к точке вида, у главной части её нет');
  const dropped = k.run('chat.sure');
  await until(() => k.window.dialog !== undefined);
  const gone = assert.rejects(dropped, { code: 'HostGone' }, 'команда, ждавшая ответа, не повисает');
  await k.disable('chat');
  await gone;
  assert.equal(k.window.dialog, undefined, 'выгрузка плагина закрыла его вопрос');
  await k.unload();
});

test('ST-2004/6: ctx.window.setUnsaved: счёт по плагинам, ноль и выгрузка снимают, число и пояснение ограничены, под замком с hideNotifications пояснения скрыты', async () => {
  const contexts = new Map<string, PluginContext>();
  const editor: PluginModule = {
    activate(ctx) {
      contexts.set(ctx.pluginId, ctx);
      return undefined;
    },
  };
  const { start } = kernel({ zeta: editor, alpha: editor, pin }, { enabled: ['zeta', 'alpha', 'pin'], manifests: [manifest('zeta'), manifest('alpha'), pinManifest()] });
  const k = await start();
  const win = (id: string) => contexts.get(id)!.window;
  const unsaved = () => k.unsaved;
  assert.deepEqual(unsaved(), [], 'пока никто не сообщал, несохранённого нет');
  await win('zeta').setUnsaved(2, 'a.md\n‮b.md\t');
  await win('alpha').setUnsaved(1);
  assert.deepEqual(unsaved(), [{ pluginId: 'alpha', count: 1 }, { pluginId: 'zeta', count: 2, detail: 'a.md b.md' }], 'по id плагина; пояснение очищено от управляющих знаков');
  await win('zeta').setUnsaved(3);
  assert.deepEqual(unsaved().find((u) => u.pluginId === 'zeta'), { pluginId: 'zeta', count: 3 }, 'вызов заменяет прежнее значение, в том числе пояснение');
  await win('zeta').setUnsaved(3, '   ');
  assert.equal(unsaved().find((u) => u.pluginId === 'zeta')?.detail, undefined, 'пустое пояснение равно отсутствию');
  for (const bad of [-1, 1.5, 10_001, Number.NaN, Number.POSITIVE_INFINITY, '2' as unknown as number]) {
    await assert.rejects(win('zeta').setUnsaved(bad), { code: 'Invalid' }, `число ${String(bad)}`);
  }
  await assert.rejects(win('zeta').setUnsaved(1, 'x'.repeat(201)), { code: 'Invalid' });
  await assert.rejects(win('zeta').setUnsaved(1, 5 as unknown as string), { code: 'Invalid' });
  assert.deepEqual(unsaved().find((u) => u.pluginId === 'zeta'), { pluginId: 'zeta', count: 3 }, 'отказ прежнего значения не трогает');
  await win('zeta').setUnsaved(10_000, 'x'.repeat(200));
  await win('zeta').setUnsaved(2, 'a.md');
  await k.run('pin.lock', true);
  assert.deepEqual(unsaved().find((u) => u.pluginId === 'zeta'), { pluginId: 'zeta', count: 2 }, 'под замком с hideNotifications пояснение скрыто, число остаётся');
  await k.run('pin.unlock');
  assert.equal(unsaved().find((u) => u.pluginId === 'zeta')?.detail, 'a.md');
  await win('zeta').setUnsaved(0);
  assert.deepEqual(unsaved().map((u) => u.pluginId), ['alpha'], 'ноль снимает счёт плагина');
  await k.disable('alpha');
  assert.deepEqual(unsaved(), [], 'выгрузка плагина снимает счёт');
  await k.unload();
});

test('ctx.window.setRunning: идущая работа считается суммой по плагинам отдельно от правки; ноль и выгрузка снимают, чужое значение - Invalid', async () => {
  const contexts = new Map<string, PluginContext>();
  const editor: PluginModule = {
    activate(ctx) {
      contexts.set(ctx.pluginId, ctx);
      return undefined;
    },
  };
  const { start } = kernel({ zeta: editor, alpha: editor }, { enabled: ['zeta', 'alpha'], manifests: [manifest('zeta'), manifest('alpha')] });
  const k = await start();
  const win = (id: string) => contexts.get(id)!.window;
  assert.equal(k.running, 0);
  await win('zeta').setRunning(2);
  await win('alpha').setRunning(1);
  assert.deepEqual([k.running, k.unsaved], [3, []], 'идущая работа не правка');
  for (const bad of [-1, 1.5, 10_001, Number.NaN, '2' as unknown as number]) await assert.rejects(win('zeta').setRunning(bad), { code: 'Invalid' }, `число ${String(bad)}`);
  assert.equal(k.running, 3);
  await win('zeta').setRunning(0);
  assert.equal(k.running, 1);
  await k.disable('alpha');
  assert.equal(k.running, 0, 'выгрузка плагина снимает счёт');
  await k.unload();
});
