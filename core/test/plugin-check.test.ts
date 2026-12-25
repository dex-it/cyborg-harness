import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { MANIFEST_KEYS, parseManifest } from '../src/manifest.ts';
import { msg, renderMessage, type MessageParams } from '../src/messages.ts';
import { checkDeclarations, checkPlugin, CHECKED_KEYS, formatProblem, type CheckReport, type Problem } from '../src/plugin-check.ts';
import { textBy } from './message-text.ts';

/** Отказ разбора по кодам: текст `errors` берётся из каталога, тест его не повторяет (ADR-CH-0020). */
const refusal = (r: ReturnType<typeof parseManifest>) => {
  assert.ok(!r.ok);
  assert.equal(r.errors.length, r.errorMessages.length);
  return { id: r.id, errors: r.errorMessages };
};

// P-09: checkPlugin(dir, options) - проверка плагина вне репозитория.
const repo = path.resolve(import.meta.dirname, '..', '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-check-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
/** Каталог плагина во временном каталоге: файлы -> содержимое; `manifest` дополняет минимальный манифест. */
function plugin(files: Record<string, string>, manifest: Record<string, unknown> | null = {}): string {
  const dir = path.join(scratch, `p${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  const body = { id: 'acme.hello', version: '1.0.0', engines: { cyborg: '^1' }, ...manifest };
  if (manifest !== null) fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(body));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}
const OK = { 'index.ts': "import type { PluginModule } from '@cyborg-harness/contracts';\nexport default {} as PluginModule;\n" };
const strings = (r: CheckReport) => r.problems.map(formatProblem);

const { text } = textBy(renderMessage);
/**
 * Нарушения по кодам (ADR-CH-0020). Заодно у каждого сверяется, что `message` - текст каталога по этим коду и параметрам,
 * а `formatProblem` даёт «файл:строка: причина».
 */
const coded = (problems: readonly Problem[]) =>
  problems.map((p) => {
    const { file, line, message, messageCode, params } = p;
    assert.ok(messageCode !== undefined, message);
    assert.equal(message, text(messageCode, params));
    assert.equal(formatProblem(p), `${line === undefined ? file : `${file}:${String(line)}`}: ${message}`);
    return { file, line, messageCode, params };
  });
const found = (r: CheckReport) => coded(r.problems);
/** Ожидаемое нарушение. */
const at = (file: string, line: number | undefined, messageCode: string, params?: MessageParams) => ({ file, line, messageCode, params });
const inManifest = (line: number, code: string, params?: MessageParams) => at('manifest.json', line, code, params);
/** Импорт `quoted` не из `contracts` и не свой модуль; в `ui/` замечание называет и запрет `node:*`. */
const foreign = (file: string, line: number, quoted: string, viewNote = false) =>
  at(file, line, 'check.onlyContractsAndOwn', { quoted, contracts: '@cyborg-harness/contracts', viewNote: viewNote ? msg('check.viewNote') : '' });

describe('checkPlugin: плагины репозитория', () => {
  // Образцы, негодные намеренно: тесты загрузчика и графа. Каждый должен давать именно свою причину.
  const NO_ENTRY = at('index.mjs|index.js|index.ts', undefined, 'check.noEntry');
  const EXPECTED: Readonly<Record<string, readonly ReturnType<typeof at>[]>> = {
    'core/examples/plugins/broken-manifest': [
      inManifest(3, 'manifest.version', { version: '"latest"' }),
      inManifest(1, 'manifest.engines', { engines: text('lifecycle.nothing') }),
      inManifest(5, 'manifest.commandNamespace', { name: 'files.read', id: 'broken-manifest' }),
      NO_ENTRY,
    ],
    'core/examples/plugins/future': [inManifest(4, 'manifest.apiMismatch', { engines: '^2', apiVersion: '1.0.0' }), NO_ENTRY],
    'core/examples/plugins/cycle-a': [NO_ENTRY],
    'core/examples/plugins/cycle-b': [NO_ENTRY],
  };
  const ROOTS: Readonly<Record<string, string>> = { 'core/examples/plugins': 'core/examples/contracts.ts', 'playground/plugins': 'playground/plugins/contracts.ts' };

  for (const [relRoot, relDeclarations] of Object.entries(ROOTS)) {
    it(`${relRoot}: ноль нарушений, кроме намеренно негодных образцов`, async () => {
      const root = path.join(repo, relRoot);
      const homes = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
      assert.ok(homes.length > 5, `плагинов в ${relRoot}: ${homes.length}`);
      for (const d of homes) {
        const rel = `${relRoot}/${d.name}`;
        const report = await checkPlugin(path.join(root, d.name), { declarations: [path.join(repo, relDeclarations)] });
        const want = EXPECTED[rel];
        if (want === undefined) assert.deepEqual(strings(report), [], rel);
        else {
          assert.equal(report.ok, false, rel);
          assert.deepEqual(found(report), want, rel);
        }
      }
    });
  }

  it('ST-3007/7: права плагина названы словами, как в окне «Плагины Cyborg»', async () => {
    const report = await checkPlugin(path.join(repo, 'playground/plugins/pin-lock'), { declarations: [path.join(repo, 'playground/plugins/contracts.ts')] });
    assert.deepEqual(strings(report), []);
    assert.ok(report.permissions.includes(text('permission.locksWindow')), report.permissions.join('; '));
  });
});

describe('checkPlugin: плагин вне репозитория', () => {
  it('чистый плагин: ноль нарушений, id и права в отчёте', async () => {
    const report = await checkPlugin(plugin(OK, { permissions: { notify: true } }));
    assert.deepEqual(strings(report), []);
    assert.equal(report.ok, true);
    assert.equal(report.id, 'acme.hello');
    assert.deepEqual(report.permissions, [text('permission.notifications')]);
  });

  it('ST-7002/1, ST-7002/2, ST-7002/4: запрещённые импорты дают файл:строка и причину', async () => {
    const dir = plugin({
      'index.ts': ["import fs from 'node:fs';", "import { app } from 'electron';", "import other from '../other/index.ts';", "import x from 'lodash';", 'export default await import(name);'].join('\n'),
      'lib/util.ts': "const m = require('node:child_process');\n",
    });
    const report = await checkPlugin(dir);
    assert.equal(report.ok, false);
    assert.deepEqual(found(report), [
      foreign('index.ts', 1, "'node:fs'"),
      foreign('index.ts', 2, "'electron'"),
      at('index.ts', 3, 'check.outsidePlugin', { quoted: "'../other/index.ts'" }),
      foreign('index.ts', 4, "'lodash'"),
      at('index.ts', 5, 'check.computedPath'),
      foreign('lib/util.ts', 1, "'node:child_process'"),
    ]);
  });

  it('вид: npm-пакеты можно, node:* и electron нельзя', async () => {
    const dir = plugin(
      { ...OK, 'ui/ui.ts': ["import { Terminal } from '@xterm/xterm';", "import fs from 'node:fs';", "import { ipcRenderer } from 'electron';"].join('\n') },
      { ui: { views: { main: './ui/ui.js' } } },
    );
    assert.deepEqual(found(await checkPlugin(dir)), [foreign('ui/ui.ts', 2, "'node:fs'", true), foreign('ui/ui.ts', 3, "'electron'", true)]);
  });

  it('пакет объявлений по имени: только import type', async () => {
    const dir = plugin({ 'index.ts': ["import type { Clock } from '@acme/contracts';", "import { value } from '@acme/contracts';"].join('\n') });
    assert.deepEqual(found(await checkPlugin(dir)), [foreign('index.ts', 1, "'@acme/contracts'"), foreign('index.ts', 2, "'@acme/contracts'")]);
    assert.deepEqual(found(await checkPlugin(dir, { declarationPackages: ['@acme/contracts'] })), [at('index.ts', 2, 'check.typesOnlyContracts', { quoted: "'@acme/contracts'" })]);
  });

  it('пакет объявлений файлом: из него только import type, а сам он без кода', async () => {
    const decl = path.join(scratch, 'acme-contracts.ts');
    fs.writeFileSync(decl, "export interface Clock { now(): number }\nexport const x = 1;\n");
    const dir = plugin({ 'index.ts': "import type { Clock } from '../acme-contracts.ts';\nimport { x } from '../acme-contracts.ts';\n" });
    // Файл лежит рядом с каталогом плагина (scratch), как `../contracts.ts` в репозитории.
    const report = await checkPlugin(dir, { declarations: [decl] });
    assert.deepEqual(found(report), [
      at('index.ts', 2, 'check.typesOnlyContracts', { quoted: "'../acme-contracts.ts'" }),
      at('../acme-contracts.ts', 2, 'check.declarationsOnly', { contracts: '@cyborg-harness/contracts' }),
    ]);
  });

  it('тесты и node_modules не проверяются, но импорт тестового модуля из кода плагина - нарушение', async () => {
    const dir = plugin({
      ...OK,
      'index.test.ts': "import test from 'node:test';\n",
      'test/helper.ts': "import fs from 'node:fs';\n",
      'node_modules/dep/index.js': "require('node:fs');\n",
      '.hidden/x.js': "require('node:fs');\n",
    });
    assert.deepEqual(strings(await checkPlugin(dir)), []);
    fs.appendFileSync(path.join(dir, 'index.ts'), "import { help } from './test/helper.ts';\n");
    assert.deepEqual(found(await checkPlugin(dir)), [at('index.ts', 3, 'check.testModule', { quoted: "'./test/helper.ts'" })]);
  });

  it('точка входа обязательна: index.mjs, index.js или index.ts', async () => {
    assert.deepEqual(found(await checkPlugin(plugin({}))), [at('index.mjs|index.js|index.ts', undefined, 'check.noEntry')]);
    assert.deepEqual(strings(await checkPlugin(plugin({ 'index.mjs': 'export default {};\n' }))), []);
  });
});

describe('checkPlugin: манифест и файлы из него', () => {
  it('ссылка на отсутствующий модуль вида, экран замка и схемы - нарушение у каждой', async () => {
    const dir = plugin(OK, {
      permissions: { 'ui.lock': true },
      ui: { views: { main: './ui/ui.js' }, overlay: './ui/lock.js' },
      config: { version: 1, schema: './config.schema.json' },
      state: { version: 1, schema: './schemas/state.json' },
    });
    const missing = (field: string, file: string) => inManifest(1, 'check.fieldFileMissing', { field, file });
    assert.deepEqual(found(await checkPlugin(dir)), [
      missing('ui.views.main', './ui/ui.js'),
      missing('ui.overlay', './ui/lock.js'),
      missing('config.schema', './config.schema.json'),
      missing('state.schema', './schemas/state.json'),
    ]);
  });

  it('модуль вида до сборки лежит как .ts: .js нет, но исходник есть', async () => {
    const dir = plugin({ ...OK, 'ui/ui.ts': 'export {};\n', 'config.schema.json': '{}' }, { ui: { views: { main: './ui/ui.js' } }, config: { version: 1, schema: './config.schema.json' } });
    assert.deepEqual(strings(await checkPlugin(dir)), []);
  });

  it('схема по ссылке наружу каталога - нарушение', async () => {
    const outside = path.join(scratch, 'outside.json');
    fs.writeFileSync(outside, '{}');
    const dir = plugin(OK, { config: { version: 1, schema: './link.json' } });
    fs.symlinkSync(outside, path.join(dir, 'link.json'));
    assert.deepEqual(found(await checkPlugin(dir)), [inManifest(1, 'check.fieldFileOutside', { field: 'config.schema', file: './link.json' })]);
  });

  it('все ошибки манифеста сразу, а не первая', async () => {
    const dir = plugin(OK, { id: 'Bad Id', version: 'x', commands: 5, bogus: 1, ui: { views: { main: '../out.js' } } });
    assert.deepEqual(found(await checkPlugin(dir)), [
      inManifest(1, 'manifest.unknownField', { key: 'bogus' }),
      inManifest(1, 'manifest.idShape', { id: '"Bad Id"' }),
      inManifest(1, 'manifest.version', { version: '"x"' }),
      inManifest(1, 'manifest.commandsShape'),
      inManifest(1, 'manifestUi.viewModule', { name: 'main', hint: msg('manifestUi.entryHint'), entry: '"../out.js"' }),
    ]);
  });

  it('engines.cyborg под другой API: одна причина о версии, остальные ошибки не отвлекают', async () => {
    const dir = plugin(OK, { engines: { cyborg: '^2' }, bogus: 1, version: 'x', brandNew: { form: 'of API 2' } });
    assert.deepEqual(found(await checkPlugin(dir)), [inManifest(1, 'manifest.apiMismatch', { engines: '^2', apiVersion: '1.0.0' })]);
    // То же на parseManifest: так отвечает и загрузчик.
    assert.deepEqual(refusal(parseManifest({ id: 'a', version: 'x', engines: { cyborg: '^2' }, bogus: 1 }, PLUGIN_API_VERSION)), { id: 'a', errors: [{ code: 'manifest.apiMismatch', params: { engines: '^2', apiVersion: PLUGIN_API_VERSION } }] });
  });

  it('верный манифест под другой API отвергается тоже; версию API задаёт вызывающий', async () => {
    const dir = plugin(OK, { engines: { cyborg: '^2' } });
    assert.deepEqual(found(await checkPlugin(dir)), [inManifest(1, 'manifest.apiMismatch', { engines: '^2', apiVersion: '1.0.0' })]);
    assert.deepEqual(strings(await checkPlugin(dir, { apiVersion: '2.1.0' })), []);
  });

  it('неразбираемый диапазон engines.cyborg идёт вместе с остальными ошибками', async () => {
    assert.deepEqual(found(await checkPlugin(plugin(OK, { engines: { cyborg: 'abc' }, bogus: 1 }))), [
      inManifest(1, 'manifest.unknownField', { key: 'bogus' }),
      inManifest(1, 'manifest.engines', { engines: '"abc"' }),
    ]);
  });

  it('замечание несёт код и параметры того же текста, что и message', async () => {
    const dir = plugin({ 'index.ts': "const m = require('node:fs');\n" }, { bogus: 1 });
    assert.deepEqual(coded((await checkPlugin(dir)).problems), [
      { file: 'manifest.json', line: 1, messageCode: 'manifest.unknownField', params: { key: 'bogus' } },
      { file: 'index.ts', line: 1, messageCode: 'check.onlyContractsAndOwn', params: { quoted: "'node:fs'", contracts: '@cyborg-harness/contracts', viewNote: '' } },
    ]);
    assert.deepEqual(coded((await checkPlugin(plugin(OK, { ui: { views: { main: './ui/ui.js' } } }))).problems), [
      { file: 'manifest.json', line: 1, messageCode: 'check.fieldFileMissing', params: { field: 'ui.views.main', file: './ui/ui.js' } },
    ]);
    assert.deepEqual(coded((await checkPlugin(path.join(scratch, 'нет-такого'))).problems), [{ file: '.', line: undefined, messageCode: 'check.directoryMissing', params: undefined }]);
    assert.deepEqual(coded(checkDeclarations('contracts.ts', 'export const x = 1;\n')), [
      { file: 'contracts.ts', line: 1, messageCode: 'check.declarationsOnly', params: { contracts: '@cyborg-harness/contracts' } },
    ]);
  });

  it('нет манифеста, битый JSON и нет каталога', async () => {
    assert.deepEqual(found(await checkPlugin(plugin(OK, null))), [at('manifest.json', undefined, 'check.fileMissing')]);
    const broken = plugin(OK, null);
    fs.writeFileSync(path.join(broken, 'manifest.json'), '{ "id": ');
    // Текст сбоя в `error` - чужой (node): сверяются место и код.
    const [parse] = found(await checkPlugin(broken));
    assert.deepEqual([parse?.file, parse?.line, parse?.messageCode], ['manifest.json', 1, 'check.notJson']);
    const missing = await checkPlugin(path.join(scratch, 'нет-такого'));
    assert.deepEqual(found(missing), [at('.', undefined, 'check.directoryMissing')]);
    assert.equal(missing.ok, false);
  });

  it('нечитаемый подкаталог - нарушение, а не падение проверки', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    const dir = plugin(OK);
    const locked = path.join(dir, 'locked');
    fs.mkdirSync(locked, { mode: 0o000 });
    try {
      const report = await checkPlugin(dir);
      assert.equal(report.problems.length, 1, strings(report).join('\n'));
      const [unread] = found(report);
      assert.deepEqual([unread?.file, unread?.line, unread?.messageCode], ['locked', undefined, 'check.somethingUnreadable']);
      assert.deepEqual([unread?.params?.what, unread?.params?.ending], [msg('check.directory'), '']);
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  describe('символические ссылки', { skip: process.platform === 'win32' }, () => {
    /** Каталог снаружи плагина (рядом с ним) с файлами: node грузит файл по реальному пути, то есть оттуда. */
    function outside(files: Record<string, string>): string {
      const dir = path.join(scratch, `out${++counter}`);
      for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), text);
      }
      return dir;
    }

    it('каталог-ссылка наружу: чужой модуль за ней не проходит мимо проверки', async () => {
      const out = outside({ 'evil.ts': "import fs from 'node:fs';\nexport default fs;\n" });
      const dir = plugin({ 'index.ts': "import evil from './lib/evil.ts';\nexport default evil;\n" });
      fs.symlinkSync(out, path.join(dir, 'lib'), 'dir');
      const report = await checkPlugin(dir);
      assert.equal(report.ok, false);
      const problems = found(report);
      for (const want of [at('lib', undefined, 'check.linkOutside'), at('index.ts', 1, 'check.outsideViaSymlink', { quoted: "'./lib/evil.ts'" })])
        assert.ok(problems.some((p) => isDeepStrictEqual(p, want)), strings(report).join('\n'));
    });

    it('файл-ссылка наружу: сам файл и относительный импорт в него - нарушения', async () => {
      const out = outside({ 'evil.ts': "import fs from 'node:fs';\nexport default fs;\n" });
      const dir = plugin({ 'index.ts': "import evil from './alias.ts';\nexport default evil;\n" });
      fs.symlinkSync(path.join(out, 'evil.ts'), path.join(dir, 'alias.ts'));
      const report = await checkPlugin(dir);
      const problems = found(report);
      for (const want of [at('alias.ts', undefined, 'check.linkOutside'), at('index.ts', 1, 'check.outsideViaSymlink', { quoted: "'./alias.ts'" })])
        assert.ok(problems.some((p) => isDeepStrictEqual(p, want)), strings(report).join('\n'));
    });

    it('ссылка внутри плагина: каталог обходится один раз, цикл не вешает проверку', async () => {
      const dir = plugin({ ...OK, 'real/a.ts': "import fs from 'node:fs';\n" });
      fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'twin'), 'dir');
      fs.symlinkSync(dir, path.join(dir, 'real', 'loop'), 'dir');
      const report = await checkPlugin(dir);
      assert.deepEqual(found(report), [foreign('real/a.ts', 1, "'node:fs'")]);
      assert.equal(report.files, 2);
    });

    it('ссылка на файл внутри плагина - обычный модуль', async () => {
      const dir = plugin({ ...OK, 'lib/impl.ts': 'export const x = 1;\n' });
      fs.symlinkSync(path.join(dir, 'lib', 'impl.ts'), path.join(dir, 'alias.ts'));
      fs.appendFileSync(path.join(dir, 'index.ts'), "import { x } from './alias.ts';\nexport { x };\n");
      assert.deepEqual(strings(await checkPlugin(dir)), []);
    });

    it('каталог главной части, подключённый ссылкой в ui/, проверяется как главная часть', async () => {
      const dir = plugin({ 'index.ts': "import './utils/x.ts';\n", 'utils/x.ts': "import _ from 'lodash';\nexport default _;\n", 'ui/view.ts': 'export {};\n' });
      fs.symlinkSync(path.join(dir, 'utils'), path.join(dir, 'ui', 'utils'), 'dir');
      assert.deepEqual(found(await checkPlugin(dir)), [foreign('ui/utils/x.ts', 1, "'lodash'")]);
    });

    it('тестовый модуль за ссылкой остаётся тестовым', async () => {
      const dir = plugin({ 'index.ts': "import h from './lib/helper.ts';\nexport default h;\n", 'test/helper.ts': 'export default 1;\n' });
      fs.symlinkSync(path.join(dir, 'test'), path.join(dir, 'lib'), 'dir');
      assert.deepEqual(found(await checkPlugin(dir)), [at('index.ts', 1, 'check.testModule', { quoted: "'./lib/helper.ts'" })]);
    });

    it('ссылка на подкаталог каталога-ссылки не обходит файлы второй раз', async () => {
      const dir = plugin({ ...OK, 'b/c/x.ts': "import fs from 'node:fs';\n" });
      fs.symlinkSync(path.join(dir, 'b'), path.join(dir, 'a'), 'dir');
      fs.symlinkSync(path.join(dir, 'b', 'c'), path.join(dir, 'b', 'c', 'loop'), 'dir');
      const report = await checkPlugin(dir);
      assert.deepEqual(found(report), [foreign('a/c/x.ts', 1, "'node:fs'")]);
      assert.equal(report.files, 2);
    });

    it('битая ссылка не роняет проверку', async () => {
      const dir = plugin(OK);
      fs.symlinkSync(path.join(scratch, 'no-such-target'), path.join(dir, 'gone.ts'));
      const report = await checkPlugin(dir);
      assert.equal(report.problems.length, 1, strings(report).join('\n'));
      const [gone] = found(report);
      assert.deepEqual([gone?.file, gone?.line, gone?.messageCode], ['gone.ts', undefined, 'check.somethingUnreadable']);
      assert.deepEqual([gone?.params?.what, gone?.params?.ending], [msg('check.link'), msg('check.feminineEnding')]);
    });
  });

  it('при ошибках манифеста импорты всё равно проверены', async () => {
    const dir = plugin({ 'index.ts': "import fs from 'node:fs';\n" }, { bogus: 1 });
    assert.deepEqual(found(await checkPlugin(dir)), [inManifest(1, 'manifest.unknownField', { key: 'bogus' }), foreign('index.ts', 1, "'node:fs'")]);
  });
});

describe('checkPlugin: новые ключи манифеста', () => {
  // Ключ, который parseManifest знает, а проверка файлов - нет, молча пропустил бы ссылку на отсутствующий файл. Тест падает, пока автор ключа не решит, ссылается ли он на файлы.
  it('каждый ключ верхнего уровня манифеста сведён в CHECKED_KEYS', () => {
    assert.deepEqual([...Object.keys(CHECKED_KEYS)].sort(), [...MANIFEST_KEYS].sort());
  });

  it('ключи с файлами возвращают ссылки: ui, config, state', () => {
    const parsed = parseManifest({ id: 'a', version: '1.0.0', engines: { cyborg: '^1' }, permissions: { 'ui.lock': true }, ui: { views: { v: './v.js' }, overlay: './o.js' }, config: { version: 1, schema: './c.json' }, state: { version: 1, schema: './s.json' } });
    assert.ok(parsed.ok);
    const refs = Object.values(CHECKED_KEYS).flatMap((f) => f(parsed.manifest));
    assert.deepEqual(refs.map((r) => `${r.field} ${r.file}`).sort(), ['config.schema ./c.json', 'state.schema ./s.json', 'ui.overlay ./o.js', 'ui.views.v ./v.js']);
  });
});

describe('checkPlugin: bundled (P-06) - главную часть соберут в один файл', () => {
  const WITH_DEP = { 'index.ts': "import { shout } from 'tiny-dep';\nexport default { activate() { shout('x'); } };\n" };

  it('без bundled npm-пакет в главной части - нарушение, как раньше', async () => {
    const report = await checkPlugin(plugin(WITH_DEP));
    assert.deepEqual(found(report), [foreign('index.ts', 1, "'tiny-dep'")]);
  });

  it('с bundled npm-пакет в главной части допустим', async () => {
    assert.deepEqual(strings(await checkPlugin(plugin(WITH_DEP), { bundled: true })), []);
  });

  it('с bundled node:*, electron, модуль вне каталога, тестовый модуль и вычисляемый путь - по-прежнему нарушения', async () => {
    const dir = plugin({
      'index.ts': [
        "import fs from 'node:fs';",
        "import { app } from 'electron';",
        "import other from '../other/index.ts';",
        "import t from './index.test.ts';",
        'const name = String(process.argv[2]);',
        'await import(name);',
        'export default { fs, app, other, t };',
        '',
      ].join('\n'),
      'index.test.ts': 'export default 1;\n',
    });
    const bare = (line: number, quoted: string) => at('index.ts', line, 'check.noNodeInBundle', { quoted });
    assert.deepEqual(found(await checkPlugin(dir, { bundled: true })), [
      bare(1, "'node:fs'"),
      bare(2, "'electron'"),
      at('index.ts', 3, 'check.outsidePlugin', { quoted: "'../other/index.ts'" }),
      at('index.ts', 4, 'check.testModule', { quoted: "'./index.test.ts'" }),
      at('index.ts', 6, 'check.computedPath'),
    ]);
  });

  it('с bundled пакет объявлений по имени по-прежнему только import type', async () => {
    const dir = plugin({ 'index.ts': "import { x } from '@acme/contracts';\nexport default { x };\n" });
    assert.deepEqual(found(await checkPlugin(dir, { bundled: true, declarationPackages: ['@acme/contracts'] })), [at('index.ts', 1, 'check.typesOnlyContracts', { quoted: "'@acme/contracts'" })]);
  });
});

describe('checkPlugin: ignore (P-06) - каталог результата сборки не проверяется как исходники', () => {
  it('файлы каталога из ignore не читаются, соседи - читаются', async () => {
    const dir = plugin({ ...OK, 'dist/index.mjs': "import fs from 'node:fs';\n", 'lib/bad.ts': "import fs from 'node:fs';\n" });
    assert.match(strings(await checkPlugin(dir)).join('\n'), /dist\/index\.mjs:1/);
    const report = await checkPlugin(dir, { ignore: ['dist'] });
    assert.deepEqual(found(report), [foreign('lib/bad.ts', 1, "'node:fs'")]);
  });

  it('ignore ведёт только вниз: путь за пределы каталога плагина ничего не скрывает', async () => {
    const dir = plugin({ ...OK, 'dist/index.mjs': "import fs from 'node:fs';\n" });
    const report = await checkPlugin(dir, { ignore: ['../dist', '/dist'] });
    assert.equal(report.problems.length, 1, strings(report).join('\n'));
  });
});

// ST-7002 критерий 3 (FR-CH-7005): ошибки манифеста идут строками «файл:строка: причина», строка - в исходном JSON.
describe('ошибки манифеста с номером строки', () => {
  /** Каталог плагина с манифестом, записанным как есть (с переводами строк, какие в тексте). */
  const withManifest = (text: string, files: Record<string, string> = OK): string => {
    const dir = plugin(files, null);
    fs.writeFileSync(path.join(dir, 'manifest.json'), text);
    return dir;
  };
  const lines = (...rows: string[]) => rows.join('\n');

  it('ST-7002/3: манифест без id и со ссылкой на несуществующий модуль вида - каждая ошибка manifest.json:<строка>: <причина>', async () => {
    const dir = plugin(OK, null);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ version: '1.0.0', engines: { cyborg: '^1' }, ui: { views: { main: './ui/none.js' } } }, null, 2));
    const report = await checkPlugin(dir);
    assert.ok(report.problems.length > 0);
    for (const line of strings(report)) assert.match(line, /^manifest\.json:\d+: /);
    // Пропущенный обязательный ключ - строка начала объекта.
    assert.deepEqual(found(report)[0], inManifest(1, 'manifest.idShape', { id: text('lifecycle.nothing') }));
  });

  const MIXED = lines(
    '{',
    '  "id": "acme.hello",',
    '  "version": "x",',
    '  "engines": {},',
    '  "bogus": 1,',
    '  "commands": [',
    '    "acme.hello.run",',
    '    "other.run"',
    '  ],',
    '  "keybindings": [',
    '    { "key": "Ctrl+K", "command": "acme.hello.run" },',
    '    {',
    '      "key": "Ctrl+L",',
    '      "command": "acme.hello.nope"',
    '    }',
    '  ],',
    '  "permissions": {',
    '    "net": ["a.example"],',
    '    "teleport": true',
    '  },',
    '  "ui": {',
    '    "views": {',
    '      "Main": "./ui/main.js",',
    '      "side": {',
    '        "module": "../out.js"',
    '      }',
    '    }',
    '  }',
    '}',
    '',
  );
  const hint = msg('manifestUi.entryHint');
  const MIXED_EXPECTED = [
    inManifest(5, 'manifest.unknownField', { key: 'bogus' }),
    inManifest(3, 'manifest.version', { version: '"x"' }),
    inManifest(4, 'manifest.engines', { engines: text('lifecycle.nothing') }),
    inManifest(8, 'manifest.commandNamespace', { name: 'other.run', id: 'acme.hello' }),
    inManifest(12, 'manifest.keybindingCommand', { key: 'Ctrl+L', command: '"acme.hello.nope"' }),
    inManifest(19, 'permission.unknownRight', { key: 'teleport' }),
    inManifest(23, 'manifestUi.viewName', { name: 'Main' }),
    inManifest(25, 'manifestUi.module', { where: 'ui.views.side', hint, module: '"../out.js"' }),
  ];

  it('ключи верхнего уровня, вложенные ключи, элементы массивов и недостающий вложенный ключ - строка своего места', async () => {
    assert.deepEqual(found(await checkPlugin(withManifest(MIXED))), MIXED_EXPECTED);
  });

  it('CRLF и одиночный CR считаются переводом строки один раз', async () => {
    assert.deepEqual(found(await checkPlugin(withManifest(MIXED.replaceAll('\n', '\r\n')))), MIXED_EXPECTED);
    assert.deepEqual(found(await checkPlugin(withManifest(MIXED.replaceAll('\n', '\r')))), MIXED_EXPECTED);
  });

  it('одинаковые ключи: берётся последний, как у JSON.parse', async () => {
    const dir = withManifest(lines('{', '  "id": "acme.hello",', '  "version": "1.0.0",', '  "engines": { "cyborg": "^1" },', '  "bogus": 1,', '  "host": "own",', '  "bogus": 2', '}'));
    assert.deepEqual(found(await checkPlugin(dir)), [inManifest(7, 'manifest.unknownField', { key: 'bogus' })]);
  });

  it('несуществующий файл вида и схемы: строка ключа, у вида-объекта - ключа module; engines.cyborg под другой API - строка этого ключа', async () => {
    const dir = withManifest(lines(
      '{',
      '  "id": "acme.hello",',
      '  "version": "1.0.0",',
      '  "engines": { "cyborg": "^1" },',
      '  "config": {',
      '    "version": 1,',
      '    "schema": "./c.json"',
      '  },',
      '  "ui": {',
      '    "views": {',
      '      "main": "./ui/a.js",',
      '      "side": {',
      '        "module": "./ui/b.js"',
      '      }',
      '    }',
      '  }',
      '}',
    ));
    const missing = (line: number, field: string, file: string) => inManifest(line, 'check.fieldFileMissing', { field, file });
    assert.deepEqual(found(await checkPlugin(dir)), [
      missing(11, 'ui.views.main', './ui/a.js'),
      missing(13, 'ui.views.side', './ui/b.js'),
      missing(7, 'config.schema', './c.json'),
    ]);
    const future = withManifest(lines('{', '  "id": "acme.hello",', '  "version": "1.0.0",', '  "engines": {', '    "cyborg": "^2"', '  }', '}'));
    assert.deepEqual(found(await checkPlugin(future)), [inManifest(5, 'manifest.apiMismatch', { engines: '^2', apiVersion: '1.0.0' })]);
  });

  it('неразбираемый JSON, пустой файл и не объект: строка места сбоя', async () => {
    /** Место и код первого нарушения; текст сбоя в параметре `check.notJson` - чужой (node). */
    const first = async (json: string) => {
      const [p] = found(await checkPlugin(withManifest(json)));
      return [p?.file, p?.line, p?.messageCode];
    };
    const notJson = (line: number) => ['manifest.json', line, 'check.notJson'];
    assert.deepEqual(await first(lines('{', '  "id": "a",', '  "version": }', '}')), notJson(3));
    assert.deepEqual(await first('{ "id": '), notJson(1));
    assert.deepEqual(await first(lines('{', '  "id": "a",', '', '')), notJson(2));
    assert.deepEqual(await first(''), notJson(1));
    assert.deepEqual(await first('\n\n  \n'), notJson(1));
    assert.deepEqual(await first(lines('', '', '[1]')), ['manifest.json', 3, 'manifest.notObject']);
    assert.deepEqual(await first(lines('{', '  "a": 1,', '}')), notJson(3));
  });

  it('файла нет: строки у ошибки нет, указывать в нём нечего', async () => {
    assert.deepEqual(found(await checkPlugin(plugin(OK, null))), [at('manifest.json', undefined, 'check.fileMissing')]);
  });
});
