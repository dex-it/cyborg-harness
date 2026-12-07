import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { middleClickGuard } from '../src/middle-click.ts';
import { openDialogDir } from '../src/open-dir.ts';

test('диалог воркспейса открывается с прошлой папки; удалённая не мешает', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cyborg-dir-'));
  try {
    const [last, older] = [path.join(root, 'last'), path.join(root, 'older')];
    await mkdir(last);
    await mkdir(older);
    const recent = [path.join(older, 'b.json')];
    assert.equal(openDialogDir(path.join(last, 'a.json'), recent), last);
    assert.equal(openDialogDir(undefined, recent), older);
    await rm(last, { recursive: true });
    assert.equal(openDialogDir(path.join(last, 'a.json'), [path.join(root, 'gone', 'c.json'), ...recent]), older);
    assert.equal(openDialogDir(undefined, []), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('средняя кнопка гасится везде, кроме поля ввода, терминала и редактора', () => {
  // Узел пути события: «подходит под селектор», если селектор называет его признак.
  const node = (mark: string) => ({ matches: (selector: string) => selector.split(', ').some((part) => part.startsWith(mark)) });
  const click = (button: number, ...nodes: unknown[]) => {
    let prevented = false;
    middleClickGuard({ button, composedPath: () => nodes, preventDefault: () => void (prevented = true) });
    return prevented;
  };
  assert.equal(click(1, node('button.tab'), {}), true, 'вкладка и кнопка');
  for (const mark of ['input', 'textarea', '[contenteditable]', '.xterm', '.monaco-editor']) assert.equal(click(1, {}, node(mark)), false, mark);
  assert.equal(click(0, node('button.tab')), false, 'левую кнопку не трогает');
});
