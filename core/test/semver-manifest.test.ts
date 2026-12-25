import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allowsMajor, satisfies, isValidRange } from '../src/semver.ts';
import { checkArgs, parseManifest, type CommandSpec } from '../src/manifest.ts';
import { msg, renderMessage, type Message, type MessageParams } from '../src/messages.ts';
import { textBy } from './message-text.ts';

test('ST-5001/1, ST-5001/3, ST-6002/2: диапазоны: каретка, тильда, префикс и звезда', () => {
  assert.ok(satisfies('1.4.0', '^1'));
  assert.ok(satisfies('1.4.0', '^1.3'));
  assert.ok(!satisfies('1.3.0', '^1.5'));
  assert.ok(satisfies('1.9.9', '^1.4'));
  assert.ok(!satisfies('1.3.9', '^1.4'));
  assert.ok(!satisfies('2.0.0', '^1'));
  assert.ok(satisfies('0.2.5', '^0.2'));
  assert.ok(!satisfies('0.3.0', '^0.2'));
  assert.ok(!satisfies('0.0.4', '^0.0.3'));
  assert.ok(satisfies('1.2.9', '~1.2'));
  assert.ok(!satisfies('1.3.0', '~1.2'));
  assert.ok(satisfies('1.4', '1.4'));
  assert.ok(!satisfies('1.5', '1.4'));
  assert.ok(satisfies('7.0.0', '*'));
  assert.ok(!isValidRange('>=1'));
  assert.ok(!satisfies('1.x', '^1'));
});

test('allowsMajor: есть ли в диапазоне версия этой мажорной', () => {
  assert.ok(allowsMajor('^1.4', 1));
  assert.ok(!allowsMajor('^1.4', 2));
  assert.ok(!allowsMajor('^1.4', 0));
  assert.ok(allowsMajor('~0.2', 0));
  assert.ok(allowsMajor('*', 7));
  assert.ok(allowsMajor('2', 2));
  assert.ok(!allowsMajor('^1', 1.5));
  assert.ok(!allowsMajor('^1', -1));
});

const base = { id: 'pin-lock', version: '1.0.0', engines: { cyborg: '^1' } };
/** Отказ разбора по кодам: текст `errors` берётся из каталога, тест его не повторяет (ADR-CH-0020). */
const refusal = (r: ReturnType<typeof parseManifest>) => {
  assert.ok(!r.ok);
  assert.deepEqual(r.errors, r.errorMessages.map((m) => renderMessage(m)));
  return { id: r.id, errors: r.errorMessages };
};
/** Коды и параметры отказа; у принятого манифеста их нет. */
const codes = (r: ReturnType<typeof parseManifest>): readonly Message[] => (r.ok ? [] : refusal(r).errors);
const { text } = textBy(renderMessage);
/** Ожидаемое замечание: код каталога и его параметры. */
const e = (code: string, params?: MessageParams): Message => (params === undefined ? { code } : { code, params });
/** Значение, которого в манифесте нет, в параметре названо словом каталога. */
const NOTHING = text('lifecycle.nothing');

test('манифест: незнакомое поле верхнего уровня - отказ с именем поля, $schema разрешён', () => {
  const typo = parseManifest({ ...base, keybinding: [], lok: { onStart: true } });
  assert.deepEqual(refusal(typo), { id: 'pin-lock', errors: ['keybinding', 'lok'].map((key) => ({ code: 'manifest.unknownField', params: { key } })) });
  assert.ok(parseManifest({ $schema: './manifest.schema.json', ...base }).ok);
});

test('ST-5001/3: манифест под другой API: при ошибках разбора одна причина - версия API', () => {
  const newer = { ...base, engines: { cyborg: '^1.3' }, layout: { kind: 'side' } };
  assert.deepEqual(refusal(parseManifest(newer, '1.2.0')), { id: 'pin-lock', errors: [{ code: 'manifest.apiMismatch', params: { engines: '^1.3', apiVersion: '1.2.0' } }] });
  assert.deepEqual(refusal(parseManifest(newer, '1.3.0')), { id: 'pin-lock', errors: [{ code: 'manifest.unknownField', params: { key: 'layout' } }] });
  assert.deepEqual(refusal(parseManifest(newer)), { id: 'pin-lock', errors: [{ code: 'manifest.unknownField', params: { key: 'layout' } }] });
  assert.ok(parseManifest({ ...base, engines: { cyborg: '^2' } }, '1.2.0').ok, 'без ошибок разбора версию судит граф');
});

test('ST-1001/3: манифест: минимальный приводится к полной форме', () => {
  const r = parseManifest({ ...base, provides: { 'cyborg.lock': '1.0' } });
  assert.ok(r.ok);
  assert.deepEqual(r.manifest.provides, { 'cyborg.lock': ['1.0'] });
  assert.deepEqual(r.manifest.requires, {});
  assert.deepEqual(r.manifest.commands, {});
});

test('ST-1001/1: манифест: ошибки собираются все сразу и id сохраняется для журнала', () => {
  const r = parseManifest({
    ...base,
    version: 'one',
    engines: { cyborg: '>=1' },
    provides: { 'cyborg.lock': ['1.0', '1.2'] },
    requires: { 'cyborg.files': '^1' },
    optional: { 'cyborg.files': '^1' },
    commands: ['other.lock'],
    config: { version: 0 },
  });
  assert.ok(!r.ok);
  assert.equal(r.id, 'pin-lock');
  assert.equal(r.errors.length, 6);
});

test('манифест: контракт many не может быть одновременно one', () => {
  const r = parseManifest({ ...base, requires: { 'cyborg.tab': '^1' }, consumes: { 'cyborg.tab': '^1' } });
  assert.ok(!r.ok);
});

test('команды: список имён - без аргументов, объект - со схемой аргументов', () => {
  const short = parseManifest({ ...base, commands: ['pin-lock.lock'] });
  assert.ok(short.ok);
  assert.deepEqual(short.manifest.commands, { 'pin-lock.lock': { args: [] } });

  const full = parseManifest({ ...base, commands: { 'pin-lock.unlock': { args: ['string', 'number?'] }, 'pin-lock.log': { args: ['string'], rest: 'any' } } });
  assert.ok(full.ok);
  assert.deepEqual(full.manifest.commands['pin-lock.unlock'], {
    args: [
      { kind: 'string', optional: false },
      { kind: 'number', optional: true },
    ],
  });
  assert.equal(full.manifest.commands['pin-lock.log']?.rest, 'any');
});

test('команды: схема с ошибкой не проходит разбор', () => {
  const errors = (commands: unknown) => codes(parseManifest({ ...base, commands }));
  const where = 'commands.pin-lock.a';
  assert.deepEqual(errors({ 'pin-lock.a': { args: ['date'] } }), [e('manifest.unknownArgKind', { where, text: '"date"' })]);
  assert.deepEqual(errors({ 'pin-lock.a': { args: ['string?', 'number'] } }), [e('manifest.requiredAfterOptional', { where })]);
  assert.deepEqual(errors({ 'pin-lock.a': { args: ['string?'], rest: 'any' } }), [e('manifest.restAmbiguous', { where })]);
  assert.deepEqual(errors({ 'pin-lock.a': { rest: 'thing' } }), [e('manifest.unknownRestKind', { where, rest: '"thing"' })]);
  assert.deepEqual(errors({ 'pin-lock.a': 'string' }), [e('manifest.commandShape', { where })]);
  assert.deepEqual(errors({ 'other.a': {} }), [e('manifest.commandNamespace', { name: 'other.a', id: 'pin-lock' })]);
  assert.deepEqual(errors(['pin-lock.a', 'pin-lock.a']), [e('manifest.commandRepeated')]);
  assert.deepEqual(errors(5), [e('manifest.commandsShape')]);
});

test('команды: аргументы сверяются по числу и виду', () => {
  const spec: CommandSpec = {
    args: [
      { kind: 'string', optional: false },
      { kind: 'number', optional: true },
    ],
  };
  checkArgs('c', spec, ['a']);
  checkArgs('c', spec, ['a', 2]);
  /** Отказ проверки аргументов: вид ошибки, код сообщения и параметры. */
  const invalid = (messageCode: string, params: MessageParams) => ({ code: 'Invalid', messageCode, params });
  assert.throws(() => checkArgs('c', spec, []), invalid('manifest.argCount', { name: 'c', argsCount: 0, expected: '1-2' }));
  assert.throws(() => checkArgs('c', spec, ['a', 2, 3]), invalid('manifest.argCount', { name: 'c', argsCount: 3, expected: '1-2' }));
  assert.throws(() => checkArgs('c', spec, [1]), invalid('manifest.argKind', { name: 'c', i: 1, kind: 'string' }));
  assert.throws(() => checkArgs('c', spec, ['a', Number.NaN]), invalid('manifest.argKind', { name: 'c', i: 2, kind: 'number' }));

  const rest: CommandSpec = { args: [{ kind: 'string', optional: false }], rest: 'record' };
  checkArgs('r', rest, ['a', {}, {}]);
  assert.throws(() => checkArgs('r', rest, ['a', {}, []]), invalid('manifest.argKind', { name: 'r', i: 3, kind: 'record' }));
  assert.throws(() => checkArgs('r', { args: [{ kind: 'any', optional: false }] }, [undefined]), invalid('manifest.argKind', { name: 'r', i: 1, kind: 'any' }));
});

// K-03: род области (area), order и заголовок вида; area и order типа документа. Строка "./ui.js" остаётся краткой записью.
const uiErrors = (ui: unknown) => codes(parseManifest({ ...base, ui }));
const docErrors = (documents: unknown) => codes(parseManifest({ ...base, documents }));
const badArea = (where: string, area: string, hint: Message | '' = '') => e('manifest.badArea', { where, areas: 'sidebar, main, toolbar, popup', moreAreas: 'modal', area, hint });

test('ST-2003/1: вид: объект с module, area, order и title; строка остаётся краткой записью и не получает размещения', () => {
  const r = parseManifest({
    ...base,
    ui: { views: { sessions: { module: './ui/s.js', area: 'main', order: 100, title: 'Сессии' }, tree: './ui/tree.js', bar: { module: './bar.js' } } },
  });
  assert.ok(r.ok);
  const { views, placement } = r.manifest.ui ?? {};
  assert.deepEqual(views, { sessions: './ui/s.js', tree: './ui/tree.js', bar: './bar.js' });
  assert.deepEqual(placement, { sessions: { area: 'main', order: 100, title: 'Сессии' } });
  const short = parseManifest({ ...base, ui: { views: { tree: './ui/tree.js' } } });
  assert.ok(short.ok);
  assert.equal(short.manifest.ui?.placement, undefined, 'старая форма манифеста не получает новых полей');
});

test('ST-2003/8: вид: неизвестная область и нечисловой order - отказ с именем поля', () => {
  assert.deepEqual(uiErrors({ views: { a: { module: './a.js', area: 'basement' } } }), [badArea('ui.views.a', '"basement"')]);
  assert.deepEqual(uiErrors({ views: { a: { module: './a.js', area: 7 } } }), [badArea('ui.views.a', '7')]);
  assert.deepEqual(uiErrors({ views: { a: { module: './a.js', order: '100' } } }), [e('manifest.badOrder', { where: 'ui.views.a', order: '"100"' })]);
  assert.deepEqual(uiErrors({ views: { a: { module: './a.js', order: null } } }), [e('manifest.badOrder', { where: 'ui.views.a', order: 'null' })]);
  assert.equal(uiErrors({ views: { a: { module: './a.js', order: Number.POSITIVE_INFINITY } } }).length, 1, 'бесконечность - не порядок');
  assert.deepEqual(uiErrors({ views: { a: { module: './a.js', area: 'overlay' } } }), [badArea('ui.views.a', '"overlay"', msg('manifest.lockLayerHint'))]);
});

test('вид: у объекта module обязателен, лишнее поле и неверный заголовок - отказ, ошибки пути прежние', () => {
  const hint = msg('manifestUi.entryHint');
  const where = 'ui.views.a';
  assert.deepEqual(uiErrors({ views: { a: { area: 'main' } } }), [e('manifestUi.module', { where, hint, module: NOTHING })]);
  assert.deepEqual(uiErrors({ views: { a: { module: '../a.js' } } }), [e('manifestUi.module', { where, hint, module: '"../a.js"' })]);
  assert.deepEqual(uiErrors({ views: { a: './../a.js' } }), [e('manifestUi.viewModule', { name: 'a', hint, entry: '"./../a.js"' })]);
  assert.deepEqual(uiErrors({ views: { a: { module: './a.js', colour: 'red' } } }), [e('manifestUi.unknownViewField', { where, key: 'colour' })]);
  assert.deepEqual(uiErrors({ views: { a: { module: './a.js', title: '' } } }), [e('manifest.badTitle', { where, maxTitle: 80, title: '""' })]);
  assert.equal(uiErrors({ views: { a: { module: './a.js', title: 'x'.repeat(81) } } }).length, 1);
  assert.deepEqual(uiErrors({ views: { a: 7 } }), [e('manifestUi.viewShape', { name: 'a', hint, entry: '7' })]);
});

// K-04: ui.group - рекомендация автора о группе рендера (один origin и процесс на группу); решает ядро с plugins.uiGroups.
test('ui.group: имя группы в манифесте разбирается, без поля его нет, ошибка называет поле', () => {
  const ok = parseManifest({ ...base, ui: { views: { main: './ui.js' }, group: 'cyborg.panels' } });
  assert.ok(ok.ok);
  assert.equal(ok.manifest.ui?.group, 'cyborg.panels');
  const overlayOnly = parseManifest({ ...base, permissions: { 'ui.lock': true }, ui: { overlay: './lock.js', group: 'locks' } });
  assert.ok(overlayOnly.ok && overlayOnly.manifest.ui?.group === 'locks');
  const without = parseManifest({ ...base, ui: { views: { main: './ui.js' } } });
  assert.ok(without.ok);
  assert.equal(without.manifest.ui?.group, undefined, 'старая форма манифеста не получает новых полей');
  const badGroup = (value: string) => e('manifestUi.group', { where: 'ui.group', hint: msg('manifestUi.groupHint'), value });
  for (const bad of ['Panels', '', 'a b', 'a/b', '.a', 'a..b', '1a', 'a:80', '../x'])
    assert.deepEqual(uiErrors({ views: { a: './a.js' }, group: bad }), [badGroup(JSON.stringify(bad))], bad);
  assert.deepEqual(uiErrors({ views: { a: './a.js' }, group: 7 }), [badGroup('7')]);
  assert.deepEqual(uiErrors({ views: { a: './a.js' }, group: null }), [badGroup('null')]);
  assert.deepEqual(uiErrors({ group: 'panels' }), [e('manifestUi.uiShape')], 'группа без видов и экрана замка - не ui');
  assert.deepEqual(uiErrors({ views: { a: './a.js' }, groups: 'x' }), [e('manifestUi.uiUnknownField', { key: 'groups' })]);
});

// K-05: ui.inlineStyles - только true включает инлайн-стили вида; без поля, как и с false, поля в разборе нет.
test('ST-3005/5: ui.inlineStyles: только булев true включает инлайн-стили вида, прочее - отказ с именем поля', () => {
  const ok = parseManifest({ ...base, ui: { views: { main: './ui.js' }, inlineStyles: true } });
  assert.ok(ok.ok);
  assert.equal(ok.manifest.ui?.inlineStyles, true);
  const off = parseManifest({ ...base, ui: { views: { main: './ui.js' }, inlineStyles: false } });
  assert.ok(off.ok);
  assert.equal(off.manifest.ui?.inlineStyles, undefined, 'false - то же, что без поля: в разборе его нет');
  const without = parseManifest({ ...base, ui: { views: { main: './ui.js' } } });
  assert.ok(without.ok);
  assert.equal(without.manifest.ui?.inlineStyles, undefined, 'старая форма манифеста не получает новых полей');
  const overlayOnly = parseManifest({ ...base, permissions: { 'ui.lock': true }, ui: { overlay: './lock.js', inlineStyles: true } });
  assert.ok(overlayOnly.ok && overlayOnly.manifest.ui?.inlineStyles === true, 'экран замка тоже вид: флаг действует и на него');
  for (const bad of ['true', 1, null, 'yes', {}])
    assert.deepEqual(uiErrors({ views: { a: './a.js' }, inlineStyles: bad }), [e('manifestUi.inlineStyles', { got: JSON.stringify(bad) })], JSON.stringify(bad));
  assert.deepEqual(uiErrors({ views: { a: './a.js' }, inlineStyle: true }), [e('manifestUi.uiUnknownField', { key: 'inlineStyle' })]);
});

test('документ: area и order типа; короткая запись прежняя, ошибка называет поле', () => {
  const ok = parseManifest({ ...base, documents: { note: { restorable: true, area: 'main', order: 200 }, plain: {} } });
  assert.ok(ok.ok);
  assert.deepEqual(ok.manifest.documents, { note: { restorable: true, area: 'main', order: 200 }, plain: { restorable: false } });
  const where = 'documents.note';
  assert.deepEqual(docErrors({ note: { area: 'cellar' } }), [badArea(where, '"cellar"')]);
  assert.deepEqual(docErrors({ note: { order: 'first' } }), [e('manifest.badOrder', { where, order: '"first"' })]);
  assert.deepEqual(docErrors({ note: { colour: 1 } }), [e('manifest.documentUnknownField', { where, key: 'colour' })]);
  assert.deepEqual(docErrors({ note: { restorable: 'yes' } }), [e('manifest.documentRestorable', { where, restorable: '"yes"' })]);
  assert.deepEqual(docErrors({ note: true }), [e('manifest.documentShape', { where, spec: 'true' })]);
});

test('вид: area modal - окно по просьбе главной части (K-13); у типа документа модального рода нет', () => {
  const ok = parseManifest({ ...base, ui: { views: { form: { module: './form.js', area: 'modal', title: 'Новый проект' } } } });
  assert.ok(ok.ok);
  assert.deepEqual(ok.manifest.ui?.placement, { form: { area: 'modal', title: 'Новый проект' } });
  assert.deepEqual(docErrors({ note: { area: 'modal' } }), [e('manifest.documentModal', { where: 'documents.note' })]);
});

test('манифест: deprecated у provides - члены с пометкой @deprecated, ошибки называют поле', () => {
  const ok = parseManifest({ ...base, provides: { 'test.old': { version: ['1.4', '2.0'], deprecated: ['list', 'get_one'], guard: { list: { 'fs.read': 0 } } }, 'test.new': '1.0' } });
  assert.ok(ok.ok);
  assert.deepEqual(ok.manifest.deprecated, { 'test.old': ['list', 'get_one'] });
  assert.deepEqual(ok.manifest.provides, { 'test.old': ['1.4', '2.0'], 'test.new': ['1.0'] });
  const none = parseManifest({ ...base, provides: { 'test.old': { version: '1.0', deprecated: [] }, 'test.new': '1.0' } });
  assert.ok(none.ok);
  assert.equal(none.manifest.deprecated, undefined, 'пустой список - пометок нет');

  const notList = parseManifest({ ...base, provides: { 'test.old': { version: '1.0', deprecated: 'list' } } });
  assert.deepEqual(refusal(notList), { id: 'pin-lock', errors: [{ code: 'manifestProvides.memberListShape', params: { field: 'provides.test.old.deprecated', raw: '"list"' } }] });

  const bad = parseManifest({ ...base, provides: { 'test.old': { version: '1.0', deprecated: ['list', 7, 'a b', '', 'list', 'x.y'] } } });
  const field = 'provides.test.old.deprecated';
  assert.deepEqual(refusal(bad), {
    id: 'pin-lock',
    errors: [
      e('manifestProvides.memberShape', { field, i: 1, member: '7' }),
      e('manifestProvides.memberShape', { field, i: 2, member: '"a b"' }),
      e('manifestProvides.memberShape', { field, i: 3, member: '""' }),
      e('manifestProvides.memberRepeated', { field, i: 4, member: 'list' }),
      e('manifestProvides.memberShape', { field, i: 5, member: '"x.y"' }),
    ],
  });
});

// K-08: вклады плагина в меню окна (`contributes.menus`). Ошибки называют поле целиком; команда и источник состояния должны принадлежать плагину.
const menuBase = {
  ...base,
  commands: ['pin-lock.lock', 'pin-lock.status'],
  provides: { 'cyborg.lock': '1.2' },
  optional: { 'cyborg.projects': '^1.3' },
  consumes: { 'cyborg.tools': '^1' },
};
const menuItem = { id: 'lock', menu: 'view', title: 'Заблокировать', command: 'pin-lock.lock' };
const menuErrors = (menus: unknown, extra: Record<string, unknown> = {}) => codes(parseManifest({ ...menuBase, ...extra, contributes: { menus } }));
/** Поле пункта `lock`, как его называют замечания. */
const LOCK = 'contributes.menus.lock';

test('contributes.menus: пункт приводится к полной форме, источники enabled и checked - член контракта', () => {
  const r = parseManifest({
    ...menuBase,
    contributes: {
      menus: [
        { ...menuItem, order: 300, accelerator: 'cmd+shift+l', enabled: { contract: 'cyborg.projects', major: 1, member: 'hasCurrent' }, checked: { contract: 'cyborg.lock', major: 1, member: 'isLocked' } },
        { id: 'status', menu: 'tools', title: 'Состояние', command: 'pin-lock.status' },
      ],
    },
  });
  assert.ok(r.ok);
  assert.deepEqual(r.manifest.contributes?.menus, [
    {
      id: 'lock',
      menu: 'view',
      title: 'Заблокировать',
      command: 'pin-lock.lock',
      order: 300,
      accelerator: 'Shift+Meta+L',
      enabled: { contract: 'cyborg.projects', major: 1, member: 'hasCurrent' },
      checked: { contract: 'cyborg.lock', major: 1, member: 'isLocked' },
    },
    { id: 'status', menu: 'tools', title: 'Состояние', command: 'pin-lock.status' },
  ]);
  const plain = parseManifest(menuBase);
  assert.ok(plain.ok);
  assert.equal(plain.manifest.contributes, undefined, 'манифест без вкладов не получает новых полей');
});

test('contributes: незнакомое поле, не объект и не список - отказ с именем поля', () => {
  const unknown = parseManifest({ ...menuBase, contributes: { menus: [menuItem], toolbar: [] } });
  assert.deepEqual(refusal(unknown), { id: 'pin-lock', errors: [{ code: 'manifestMenu.contributesUnknown', params: { key: 'toolbar' } }] });
  assert.deepEqual(refusal(parseManifest({ ...menuBase, contributes: [] })), { id: 'pin-lock', errors: [{ code: 'manifestMenu.contributesShape', params: { raw: '[]' } }] });
  assert.deepEqual(menuErrors({ view: [menuItem] }), [e('manifestMenu.menusShape', { menus: JSON.stringify({ view: [menuItem] }) })]);
  assert.deepEqual(menuErrors([]), [e('manifestMenu.menusEmpty')]);
  assert.deepEqual(menuErrors([7]), [e('manifestMenu.itemShape', { index: 0, raw: '7' })]);
});

test('contributes.menus: неизвестное поле пункта, меню не из списка ядра, пустой и длинный заголовок - отказ с именем поля', () => {
  const badMenu = (menu: string) => e('manifestMenu.badMenu', { where: LOCK, menuNames: 'workspace, view, tools', moreMenuNames: 'window', menu });
  const badTitle = (title: string) => e('manifest.badTitle', { where: LOCK, maxTitle: 80, title });
  assert.deepEqual(menuErrors([{ ...menuItem, icon: 'lock' }]), [e('manifestMenu.itemUnknownField', { where: LOCK, key: 'icon' })]);
  assert.deepEqual(menuErrors([{ ...menuItem, menu: 'edit' }]), [badMenu('"edit"')]);
  assert.deepEqual(menuErrors([{ ...menuItem, menu: undefined }]), [badMenu(NOTHING)]);
  assert.deepEqual(menuErrors([{ ...menuItem, title: '' }]), [badTitle('""')]);
  assert.equal(menuErrors([{ ...menuItem, title: 'x'.repeat(81) }]).length, 1);
  assert.deepEqual(menuErrors([{ ...menuItem, order: '1' }]), [e('manifest.badOrder', { where: LOCK, order: '"1"' })]);
  assert.deepEqual(menuErrors([{ ...menuItem, id: 'Bad Id' }]), [e('manifestMenu.itemId', { index: 0, id: '"Bad Id"' })]);
  assert.deepEqual(menuErrors([menuItem, menuItem]), [e('manifestMenu.idRepeated', { where: LOCK })]);
  const many = Array.from({ length: 33 }, (_, i) => ({ ...menuItem, id: `item-${String(i)}` }));
  assert.deepEqual(menuErrors(many), [e('manifestMenu.tooManyItems', { maxItems: 32 })]);
});

test('contributes.menus: команда должна принадлежать плагину и не требовать аргументов', () => {
  const where = LOCK;
  assert.deepEqual(menuErrors([{ ...menuItem, command: 'other.lock' }]), [e('manifestMenu.unknownCommand', { where, command: '"other.lock"' })]);
  assert.deepEqual(menuErrors([{ ...menuItem, command: undefined }]), [e('manifestMenu.unknownCommand', { where, command: NOTHING })]);
  assert.deepEqual(menuErrors([menuItem], { commands: { 'pin-lock.lock': { args: ['string'] } } }), [e('manifestMenu.commandRequiresArgs', { where, command: 'pin-lock.lock' })]);
  assert.ok(parseManifest({ ...menuBase, commands: { 'pin-lock.lock': { args: ['string?'] } }, contributes: { menus: [menuItem] } }).ok);
});

test('contributes.menus: сочетание пункта разбирается как в keybindings и не повторяется в плагине', () => {
  const bad = (accelerator: string) => e('manifestMenu.badAccelerator', { where: LOCK, accelerator });
  assert.deepEqual(menuErrors([{ ...menuItem, accelerator: 'Ctrl+Hyper+L' }]), [bad('"Ctrl+Hyper+L"')]);
  assert.deepEqual(menuErrors([{ ...menuItem, accelerator: 'L' }]), [bad('"L"')]);
  const twice = menuErrors([
    { ...menuItem, accelerator: 'CmdOrCtrl+L' },
    { id: 'status', menu: 'tools', title: 'Состояние', command: 'pin-lock.status', accelerator: 'cmdorctrl+l' },
  ]);
  assert.deepEqual(twice, [e('manifestMenu.acceleratorTaken', { where: 'contributes.menus.status', accelerator: 'CmdOrCtrl+L', accelerator2: 'lock' })]);
});

test('contributes.menus: источник состояния - член контракта из requires, optional или provides этого плагина', () => {
  const at = (field: 'enabled' | 'checked', source: unknown, extra: Record<string, unknown> = {}) => menuErrors([{ ...menuItem, [field]: source }], extra);
  const enabled = `${LOCK}.enabled`;
  const checked = `${LOCK}.checked`;
  assert.deepEqual(at('enabled', true), [e('manifestMenu.sourceShape', { where: enabled, raw: 'true' })]);
  assert.deepEqual(at('checked', { contract: 'cyborg.projects', major: 1 }), [e('manifestMenu.sourceMember', { where: checked, member: NOTHING })]);
  assert.deepEqual(at('enabled', { contract: 'cyborg.projects', major: 1.5, member: 'x' }), [e('manifestMenu.sourceMajor', { where: enabled, major: '1.5' })]);
  assert.deepEqual(at('enabled', { contract: 'Bad', major: 1, member: 'x' }), [e('manifestMenu.sourceContract', { where: enabled, contract: '"Bad"' })]);
  assert.deepEqual(at('enabled', { contract: 'cyborg.projects', major: 1, member: 'x', extra: 1 }), [e('manifestMenu.sourceUnknownField', { where: enabled, key: 'extra' })]);
  assert.deepEqual(at('enabled', { contract: 'cyborg.other', major: 1, member: 'x' }), [e('manifestMenu.sourceNotListed', { where: enabled, contract: 'cyborg.other' })]);
  assert.deepEqual(at('enabled', { contract: 'cyborg.tools', major: 1, member: 'x' }), [e('manifestMenu.sourceNotListed', { where: enabled, contract: 'cyborg.tools' })]);
  assert.deepEqual(at('checked', { contract: 'cyborg.projects', major: 2, member: 'x' }), [e('manifestMenu.sourceNoMajor', { where: checked, contract: 'cyborg.projects', value: 'optional', range: '^1.3', major: 2 })]);
  assert.deepEqual(at('checked', { contract: 'cyborg.lock', major: 2, member: 'x' }), [e('manifestMenu.sourceProvidedMajor', { where: checked, contract: 'cyborg.lock', majors: '1' })]);
});
