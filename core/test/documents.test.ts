import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PluginContext } from '@cyborg-harness/contracts';
import { SectionStore, type LayerStore } from '../src/config.ts';
import { DocumentTable } from '../src/documents.ts';
import { load } from '../src/loader.ts';
import { parseManifest } from '../src/manifest.ts';
import { inlineHosts } from '../src/transports.ts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { renderMessage } from '../src/messages.ts';
import { textBy } from './message-text.ts';

const { like } = textBy(renderMessage);

const ED = { id: 'ed', version: '1.0.0', engines: { cyborg: '^1' }, documents: { note: { restorable: true }, scratch: {} } };

async function start(saved: unknown[]) {
  let doc: Record<string, unknown> = { $documents: { $version: 1, list: saved } };
  const store: LayerStore = { load: async () => structuredClone(doc), save: async (_layer, next) => void (doc = structuredClone(next)) };
  let ctx: PluginContext | undefined;
  let changes = 0;
  const revealed: string[] = [];
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async () => ({
      activate: (c) => {
        ctx = c;
        return undefined;
      },
    })),
    enabled: ['ed'],
    manifests: [ED],
    state: await SectionStore.open(store, ['workspace']),
    onDocuments: () => changes++,
    onDocumentReveal: (id) => revealed.push(id),
  });
  assert.ok(ctx);
  return { k, ctx, revealed, disk: () => (doc.$documents as { list: { id: string; type: string }[] }).list, changes: () => changes };
}

test('ST-2003/6: документы: тип с restorable переживает перезапуск, без владельца вкладка недоступна, убранный тип отсеян', async () => {
  const { k, ctx, disk, changes } = await start([
    { id: 'n1', pluginId: 'ed', type: 'note', title: 'Заметка', data: { path: 'a.md' } },
    { id: 'o1', pluginId: 'ed', type: 'old', title: 'Тип убран' },
    { id: 's0', pluginId: 'ed', type: 'scratch', title: 'Черновик без restorable' },
    { id: 'g1', pluginId: 'ghost', type: 'x', title: 'Плагина нет' },
    { id: 'n1', pluginId: 'ed', type: 'note', title: 'Повтор id' },
    { pluginId: 'ed', type: 'note', title: 'Без id' },
  ]);
  assert.deepEqual(await ctx.documents.list(), [{ id: 'n1', type: 'note', title: 'Заметка', data: { path: 'a.md' } }]);
  const note = await ctx.documents.open('note', { title: 'Вторая', data: { path: 'b.md' } });
  const scratch = await ctx.documents.open('scratch', { title: 'Черновик' });
  assert.deepEqual(
    k.documents.map((d) => [d.id === note ? 'note' : d.id === scratch ? 'scratch' : d.id, d.pluginId, d.available]),
    [['n1', 'ed', true], ['g1', 'ghost', false], ['note', 'ed', true], ['scratch', 'ed', true]],
    'порядок окна - порядок открытия, сохранённые впереди',
  );
  assert.deepEqual(disk().map((d) => (d.id === note ? 'note' : d.id)), ['n1', 'g1', 'note'], 'на диск - только restorable и строки без владельца');
  assert.ok(changes() >= 2);

  await ctx.documents.save(note, { title: 'Переименована' });
  assert.deepEqual((await ctx.documents.list()).find((d) => d.id === note), { id: note, type: 'note', title: 'Переименована', data: { path: 'b.md' } }, 'не названное поле не тронуто');
  await ctx.documents.save(note, { data: undefined });
  assert.deepEqual((await ctx.documents.list()).find((d) => d.id === note), { id: note, type: 'note', title: 'Переименована' }, 'data: undefined - забыть');
  await k.unload();
});

test('документы: отказы - чужой и незнакомый документ, необъявленный тип, title и размер данных', async () => {
  const { k, ctx } = await start([{ id: 'g1', pluginId: 'ghost', type: 'x', title: 'Чужой' }]);
  await assert.rejects(ctx.documents.open('nope', { title: 'X' }), { code: 'NotDeclared' });
  await assert.rejects(ctx.documents.open('note', { title: ' ' }), { code: 'Invalid' });
  await assert.rejects(ctx.documents.open('note', { title: 'x'.repeat(201) }), { code: 'Invalid' });
  await assert.rejects(ctx.documents.open('note', { title: 'X', data: 'x'.repeat(64 * 1024) }), like('document.dataTooLarge', { pluginId: 'ed', data: 65536 }));
  await assert.rejects(ctx.documents.open('note', { title: 'X', extra: 1 } as never), like('document.unknownField', { pluginId: 'ed', unknownKey: 'extra' }));
  await assert.rejects(ctx.documents.save('g1', { title: 'Моё' }), { code: 'NotFound' }, 'чужой документ для плагина не существует');
  await assert.rejects(ctx.documents.close('нет'), { code: 'NotFound' });
  assert.deepEqual(await ctx.documents.list(), []);
  await k.unload();
});

// #194: у плагина не было способа сделать вкладку активной, клик по уведомлению открывал окно, но не сессию.
test('документы: reveal просит окно активировать вкладку своего документа; чужой, закрытый и незнакомый - NotFound, окно не тронуто', async () => {
  const { k, ctx, revealed } = await start([{ id: 'g1', pluginId: 'ghost', type: 'x', title: 'Чужой' }]);
  const a = await ctx.documents.open('note', { title: 'A' });
  const b = await ctx.documents.open('scratch', { title: 'B' });
  await ctx.documents.reveal(a);
  await ctx.documents.reveal(b);
  await ctx.documents.reveal(a);
  assert.deepEqual(revealed, [a, b, a], 'каждая просьба доходит до окна: человек мог уйти на другую вкладку, поэтому повтор не схлопывается');
  await assert.rejects(ctx.documents.reveal('g1'), { code: 'NotFound' }, 'чужой документ для плагина не существует');
  await assert.rejects(ctx.documents.reveal('нет'), { code: 'NotFound' });
  await assert.rejects(ctx.documents.reveal(undefined as never), { code: 'NotFound' });
  await ctx.documents.close(a);
  await assert.rejects(ctx.documents.reveal(a), { code: 'NotFound' }, 'закрытый документ');
  assert.deepEqual(revealed, [a, b, a]);
  await k.unload();
});

test('документы: приложение без обработчика reveal - просьба принята и ничего не делает', async () => {
  let ctx: PluginContext | undefined;
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async () => ({
      activate: (c) => {
        ctx = c;
        return undefined;
      },
    })),
    enabled: ['ed'],
    manifests: [ED],
  });
  const id = await ctx?.documents.open('note', { title: 'A' });
  assert.equal(await ctx?.documents.reveal(id ?? ''), undefined);
  await k.unload();
});

test('документы: человек закрывает вкладку - владелец получает onClose; выгруженный владелец - вкладка недоступна', async () => {
  const { k, ctx, disk } = await start([]);
  const closed: string[] = [];
  ctx.documents.onClose((id) => closed.push(id));
  const a = await ctx.documents.open('note', { title: 'A' });
  const b = await ctx.documents.open('note', { title: 'B' });
  await k.closeDocument(a);
  await k.idle();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(closed, [a]);
  assert.deepEqual(disk().map((d) => d.id), [b]);
  await assert.rejects(k.closeDocument(a), { code: 'NotFound' });
  await k.disable('ed');
  assert.deepEqual(k.documents.map((d) => [d.id, d.available]), [[b, false]], 'выключенный владелец не теряет вкладку');
  await k.closeDocument(b);
  assert.deepEqual(k.documents, []);
  await k.unload();
});

test('таблица документов: removeOf уносит строки одного плагина, в том числе без манифеста, и пишет на диск один раз', async () => {
  const writes: unknown[][] = [];
  let changes = 0;
  const saved = [
    { id: 'a1', pluginId: 'gone', type: 'note', title: 'Заметка' },
    { id: 'a2', pluginId: 'gone', type: 'note', title: 'Вторая' },
    { id: 'b1', pluginId: 'stay', type: 'note', title: 'Чужая' },
  ];
  const table = new DocumentTable({ read: () => saved, write: async (list) => void writes.push([...list]) }, () => true, () => {
    changes++;
  });
  assert.equal(await table.removeOf('gone'), 2);
  assert.deepEqual(table.rows(() => true).map((d) => d.id), ['b1']);
  assert.deepEqual(writes.map((w) => w.map((d) => (d as { id: string }).id)), [['b1']]);
  assert.equal(changes, 1, 'окно перерисовано');
  assert.equal(await table.removeOf('gone'), 0);
  assert.equal(writes.length, 1, 'нечего стирать - нечего писать');
  assert.equal(changes, 1);
});

test('таблица документов: removeOf при сбое записи возвращает строки в память, повтор пишет стирание', async () => {
  let fail = true;
  const writes: string[][] = [];
  const saved = [
    { id: 'a1', pluginId: 'gone', type: 'note', title: 'Заметка' },
    { id: 'b1', pluginId: 'stay', type: 'note', title: 'Чужая' },
  ];
  const table = new DocumentTable({
    read: () => saved,
    write: async (list) => {
      if (fail) throw new Error('диск полон');
      writes.push(list.map((d) => d.id));
    },
  }, () => true);
  await assert.rejects(table.removeOf('gone'), /диск полон/);
  assert.deepEqual(table.list('gone').map((d) => d.id), ['a1'], 'строка не стёрта из файла - остаётся и в памяти');
  fail = false;
  assert.equal(await table.removeOf('gone'), 1);
  assert.deepEqual(writes, [['b1']]);
});

test('таблица документов: строки, отброшенные при чтении (restorable снят), removeOf тоже стирает из файла и называет в счёте', async () => {
  const writes: string[][] = [];
  const saved = [
    { id: 'a1', pluginId: 'gone', type: 'note', title: 'Секретная', data: { token: 'old' } },
    { id: 'a2', pluginId: 'gone', type: 'plain', title: 'Открытая' },
    { id: 'b1', pluginId: 'stay', type: 'plain', title: 'Чужая' },
  ];
  // У gone тип note больше не restorable: в памяти строки нет, в файле она есть до первой записи.
  let fail = true;
  const table = new DocumentTable({
    read: () => saved,
    write: async (list) => {
      if (fail) throw new Error('диск полон');
      writes.push(list.map((d) => d.id));
    },
  }, (pluginId, type) => !(pluginId === 'gone' && type === 'note'));
  assert.deepEqual(table.list('gone').map((d) => d.id), ['a2']);
  await assert.rejects(table.removeOf('gone'), /диск полон/);
  fail = false;
  assert.equal(await table.removeOf('gone'), 2, 'и отброшенная при чтении строка названа');
  assert.deepEqual(writes, [['b1']], 'файл переписан без строк gone');
  assert.equal(await table.removeOf('gone'), 0);
  assert.equal(writes.length, 1, 'после записи отброшенных не осталось: повтор не пишет');
});

test('манифест: documents - имя типа и только restorable', () => {
  const r = (documents: unknown) => parseManifest({ ...ED, documents });
  const ok = r({ note: { restorable: true }, plain: {} });
  assert.ok(ok.ok);
  assert.deepEqual(ok.manifest.documents, { note: { restorable: true }, plain: { restorable: false } });
  for (const bad of [{}, [], { Note: {} }, { note: { restorable: 'да' } }, { note: { title: 'x' } }, { note: true }]) assert.equal(r(bad).ok, false, JSON.stringify(bad));
});

test('ST-2003/10: after ставит вкладку сразу после названной, без неё - в конец; порядок переживает перезапуск', async () => {
  const first = await start([]);
  const open = (title: string, after?: string) => first.ctx.documents.open('note', { title, ...(after !== undefined && { after }) });
  const a = await open('родитель');
  await open('сосед');
  const child = await open('потомок', a);
  await open('второй потомок', child);
  await open('закрытого нет', 'нет такого');
  const titles = (rows: readonly { title: string }[]) => rows.map((r) => r.title);
  const expected = ['родитель', 'потомок', 'второй потомок', 'сосед', 'закрытого нет'];
  assert.deepEqual(titles(first.k.documents), expected);
  assert.deepEqual(first.revealed, [], 'открытие вкладку не выбирает');
  await assert.rejects(first.ctx.documents.open('note', { title: 'X', after: 1 as never }), { code: 'Invalid' });
  await assert.rejects(first.ctx.documents.save(a, { after: child } as never), like('document.unknownField', { pluginId: 'ed', unknownKey: 'after' }));
  const saved = first.disk();
  await first.k.unload();
  const second = await start(saved);
  assert.deepEqual(titles(second.k.documents), expected);
  await second.k.unload();
});
