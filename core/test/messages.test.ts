import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { ESLint } from 'eslint';
import { CoreError, fromWire, toWire } from '../src/errors.ts';
import { DEFAULT_LANGUAGE, msg, registerMessages, renderMessage, setLanguage } from '../src/messages.ts';
import { describeEntry, describeIsolation } from '../src/status.ts';

// ADR-CH-0020: сообщение - код и параметры, текст берётся из каталога выбранного языка.
const root = path.resolve(import.meta.dirname, '..', '..');

registerMessages('test', {
  'wire.prefixed': '<{method}> {what}',
  'os.noRight': 'no right: {right}',
  'status.disabled': 'switched off in settings',
  'isolation.levelNone': 'none',
});

describe('каталог сообщений', () => {
  after(() => setLanguage(DEFAULT_LANGUAGE));

  it('смена языка меняет текст отказа и журнала при тех же кодах', () => {
    const refusal = () => new CoreError('Invalid', msg('wire.prefixed', { method: 'm', what: msg('os.noRight', { right: 'fs.read' }) }));
    const russian = refusal();
    const entry = describeEntry({ pluginId: 'p', kind: 'disabled' });
    setLanguage('test');
    const other = refusal();
    assert.deepEqual([other.messageCode, other.params], [russian.messageCode, russian.params]);
    assert.equal(other.message, '<m> no right: fs.read');
    assert.notEqual(russian.message, other.message);
    assert.equal(describeEntry({ pluginId: 'p', kind: 'disabled' }), 'switched off in settings');
    assert.notEqual(entry, 'switched off in settings');
    assert.match(describeIsolation({ level: 0, reason: 'r', network: 'open' }), /none/);
    setLanguage(DEFAULT_LANGUAGE);
    assert.equal(refusal().message, russian.message);
  });

  it('нет шаблона в языке - берётся ru, нет и там - код; незнакомый язык - отказ', () => {
    setLanguage('test');
    const fallback = renderMessage(msg('os.noShell' as 'os.noTrash'));
    assert.equal(fallback, 'os.noShell');
    assert.notEqual(renderMessage(msg('os.noTrash')), 'os.noTrash');
    assert.throws(() => setLanguage('xx'), /xx/);
  });

  it('код и параметры переживают канал хоста, текст берётся присланный', () => {
    const sent = new CoreError('PermissionDenied', msg('os.denied', { pluginId: 'p', method: 'fs.read', detail: msg('os.noRight', { right: 'fs.read' }) }));
    const received = fromWire(structuredClone(toWire(sent)));
    assert.deepEqual([received.code, received.messageCode, received.params, received.message], [sent.code, 'os.denied', sent.params, sent.message]);
  });

  it('код и параметры не по форме из канала отбрасываются, отказ остаётся с текстом', () => {
    let deep: unknown = 'x';
    for (let i = 0; i < 50; i++) deep = { code: 'wire.prefixed', params: { what: deep } };
    for (const bad of [{ messageCode: 1 }, { messageCode: 'a', params: 'x' }, { messageCode: 'a', params: { x: () => 1 } }, { messageCode: 'a', params: { x: deep } }, { messageCode: 'a', params: { x: [1] } }]) {
      const error = fromWire({ code: 'Invalid', message: 'чужой текст', ...bad });
      assert.deepEqual([error.message, error.messageCode, error.params], ['чужой текст', undefined, undefined]);
    }
  });
});

describe('гейт литералов', () => {
  it('строка, шаблон и регулярное выражение с кириллицей в коде ядра не проходят линтер', async () => {
    const filePath = path.join(root, 'core', 'src', 'errors.ts');
    const code = `${fs.readFileSync(filePath, 'utf8')}\nexport const a = 'текст';\nexport const b = (x: string): string => \`\${x} текст\`;\nexport const c = /текст/;\n`;
    const [result] = await new ESLint({ cwd: root }).lintText(code, { filePath });
    assert.equal(result?.messages.filter((m) => m.ruleId === 'no-restricted-syntax').length, 3);
  });
});
