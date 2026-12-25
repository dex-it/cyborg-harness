import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PluginsService } from '../src/plugins.ts';
import { LossGuard, unsavedPrompt, type AskLoss, type LossPrompt, type LossSource } from '../src/loss-guard.ts';
import { textOf } from './message-like.ts';

// Вопрос о потере перед закрытием окна, выходом и сменой воркспейса (ctx.window.setUnsaved). Окно вопроса рисует Electron (loss-ask.ts), здесь - что и в каком порядке спрашивается.

const source = (live: number, unsaved: LossSource['unsaved']): LossSource => ({ livePty: live, unsaved });
/** Ответы по порядку вопросов; сами вопросы копятся в `asked`. */
const answering = (...answers: boolean[]): { readonly ask: AskLoss; readonly asked: LossPrompt[] } => {
  const asked: LossPrompt[] = [];
  return { asked, ask: (prompt) => Promise.resolve((asked.push(prompt), answers[asked.length - 1] ?? true)) };
};

test('ST-2004/7: правка плагина останавливает закрытие вопросом «Файлов с несохранённой правкой: N»: «Отмена» оставляет окно, «Закрыть» закрывает', async () => {
  const guard = new LossGuard(source(0, [{ pluginId: 'viewer', count: 2, detail: 'a.md, b.md' }, { pluginId: 'notes', count: 1 }]));
  assert.equal(guard.pending, true);
  const cancel = answering(false);
  assert.equal(await guard.confirm({ action: 'Закрыть' }, cancel.ask), false, '«Отмена»: окно остаётся');
  assert.equal(guard.agreed, false);
  assert.equal(guard.pending, true, 'после отказа вопрос задаётся снова');
  assert.deepEqual(cancel.asked, [{ action: textOf('electron.loss.close'), message: textOf('electron.loss.unsaved', { total: 3 }), detail: `${textOf('electron.loss.editsLost')}\nviewer: a.md, b.md` }]);
  const close = answering(true);
  assert.equal(await guard.confirm({ action: 'Закрыть' }, close.ask), true, '«Закрыть»: окно закрывается');
  assert.equal(close.asked.length, 1);
  assert.equal(guard.pending, false, 'повторное закрытие после согласия не спрашивает');
  const again = answering(false);
  assert.equal(await guard.confirm({ action: 'Закрыть' }, again.ask), true);
  assert.equal(again.asked.length, 0);
  guard.clear();
  assert.equal(guard.pending, true, 'следующее окно спросит заново');
});

test('идущая работа плагинов (ctx.window.setRunning) останавливает закрытие своим вопросом «Фоновых команд: N», после вопроса о правке', async () => {
  const guard = new LossGuard({ livePty: 0, unsaved: [{ pluginId: 'viewer', count: 1 }], running: 2 });
  const stop = answering(true, false);
  assert.equal(await guard.confirm({ action: 'Закрыть' }, stop.ask), false, '«Отмена» на вопросе о командах оставляет окно');
  assert.deepEqual(stop.asked.map((p) => p.message), [textOf('electron.loss.unsaved', { total: 1 }), textOf('electron.loss.running', { running: 2 })]);
  const only = new LossGuard({ livePty: 0, unsaved: [], running: 3 });
  assert.equal(only.pending, true);
  const close = answering(true);
  assert.equal(await only.confirm({ action: 'Открыть' }, close.ask), true);
  assert.deepEqual(close.asked, [{ action: 'Открыть', message: textOf('electron.loss.running', { running: 3 }), detail: textOf('electron.loss.willEnd') }]);
  assert.equal(only.pending, false);
});

test('ST-2004/7: без правки вопроса нет; живые pty спрашиваются только перезапуском, а закрытие окна и выход их не трогают', async () => {
  const quiet = new LossGuard(source(0, []));
  assert.equal(quiet.pending, false);
  const none = answering();
  assert.equal(await quiet.confirm({ action: 'Закрыть' }, none.ask), true);
  assert.equal(none.asked.length, 0);

  const live = new LossGuard(source(2, []));
  assert.equal(live.pending, false, 'живые pty одни не останавливают закрытие окна: так было до setUnsaved');
  const closing = answering();
  assert.equal(await live.confirm({ action: 'Закрыть' }, closing.ask), true);
  assert.equal(closing.asked.length, 0);
  live.clear();
  const restart = answering(false);
  assert.equal(await live.confirm({ action: 'Перезапустить', question: 'Перезапустить в безопасном режиме?', livePty: true }, restart.ask), false);
  assert.deepEqual(restart.asked, [{ action: 'Перезапустить', message: 'Перезапустить в безопасном режиме?', detail: textOf('electron.loss.livePty', { live: 2 }) }]);
});

test('ST-2004/7: вопрос о живых pty и о правке идут в одной очереди по одному; отказ на первом снимает второй; согласие на оба запоминается', async () => {
  const guard = new LossGuard(source(1, [{ pluginId: 'viewer', count: 1 }]));
  const first = answering(false);
  assert.equal(await guard.confirm({ action: 'Открыть', question: 'Открыть team.json?', livePty: true }, first.ask), false);
  assert.equal(first.asked.length, 1, 'отказ про pty - про правку уже не спрашивают');

  let open = 0;
  let overlap = 0;
  const slow: AskLoss = async () => {
    open += 1;
    overlap = Math.max(overlap, open);
    await new Promise((resolve) => setImmediate(resolve));
    open -= 1;
    return true;
  };
  const both = await Promise.all([guard.confirm({ action: 'Открыть', question: 'Открыть team.json?', livePty: true }, slow), guard.confirm({ action: 'Закрыть' }, slow)]);
  assert.deepEqual(both, [true, true]);
  assert.equal(overlap, 1, 'два вопроса не висят на экране вместе');
  assert.equal(guard.agreed, true);
});

test('ST-2004/7: два закрытия подряд задают один вопрос; вопрос, который не показался, - отказ, правка цела', async () => {
  const guard = new LossGuard(source(0, [{ pluginId: 'viewer', count: 1 }]));
  let calls = 0;
  let release: (agreed: boolean) => void = () => undefined;
  const held: AskLoss = () => {
    calls += 1;
    return new Promise((resolve) => (release = resolve));
  };
  const a = guard.confirm({ action: 'Закрыть' }, held);
  const b = guard.confirm({ action: 'Закрыть' }, held);
  await new Promise((resolve) => setImmediate(resolve));
  release(false);
  assert.deepEqual(await Promise.all([a, b]), [false, false]);
  assert.equal(calls, 1);
  const broken: AskLoss = () => Promise.reject(new Error('нет окна'));
  assert.equal(await guard.confirm({ action: 'Закрыть' }, broken), false);
  assert.equal(guard.agreed, false);
});

test('ST-2004/7: текст вопроса: число по плагинам, пояснения не длиннее пяти, остальные счётом', () => {
  const many = Array.from({ length: 7 }, (_, i) => ({ pluginId: `p${String(i)}`, count: 1, detail: `f${String(i)}.md` }));
  const prompt = unsavedPrompt(many);
  assert.equal(prompt.message, textOf('electron.loss.unsaved', { total: 7 }));
  assert.equal(prompt.detail, [textOf('electron.loss.editsLost'), 'p0: f0.md', 'p1: f1.md', 'p2: f2.md', 'p3: f3.md', 'p4: f4.md', textOf('electron.loss.morePlugins', { linesCount: 2 })].join('\n'));
  assert.equal(unsavedPrompt([{ pluginId: 'x', count: 4 }]).detail, textOf('electron.loss.editsLost'));
});

test('ST-2004/7: PluginsService отдаёт правки ядра и держит одну очередь вопросов; без запущенного ядра правок нет', () => {
  const service = new PluginsService({} as never);
  assert.deepEqual(service.unsaved, []);
  assert.equal(service.loss.pending, false);
  assert.equal(service.loss, service.loss, 'очередь одна на приложение');
});
