import { test } from 'node:test';
import assert from 'node:assert/strict';
import { violationDetail, violationNote } from '../src/shell/csp-note.ts';
import { textOf } from './message-like.ts';

const inlineStyle = (directive: string) => ({ code: 'electron.csp.inlineStyle', params: { directive } });
const blocked = (what: string | { code: string }, directive: string) => ({ code: 'electron.csp.blocked', params: { what, directive, suffix: { code: 'electron.csp.suffix' } } });
/** Строка консоли фрейма вида целиком: префикс вида и причина. */
const rejected = (violation: string | ReturnType<typeof inlineStyle | typeof blocked>) => textOf('electron.csp.rejected', { plugin: 'echo', violation });

// K-05: под строгой CSP вставленный <style> не применяется молча; оболочка называет причину и способ исправить в консоли фрейма вида.
test('отказ CSP вида: стили называют ui.inlineStyles, остальное - директиву и адрес', () => {
  for (const directive of ['style-src', 'style-src-elem', 'style-src-attr']) {
    const note = violationNote('echo', { violatedDirective: directive, blockedURI: 'inline' });
    assert.equal(note, rejected(inlineStyle(directive)), directive);
    assert.match(note, /"inlineStyles": true/, 'подсказка: флаг манифеста');
    assert.match(note, /adoptedStyleSheets/, 'подсказка: стили без флага');
  }
  assert.equal(violationNote('echo', { violatedDirective: 'style-src-elem', blockedURI: 'https://cdn.example/x.css' }), rejected(blocked('https://cdn.example/x.css', 'style-src-elem')));
  assert.equal(violationNote('echo', { violatedDirective: 'connect-src', blockedURI: 'https://evil.example/' }), rejected(blocked('https://evil.example/', 'connect-src')));
  assert.equal(violationNote('echo', { violatedDirective: 'script-src-elem', blockedURI: 'inline' }), rejected(blocked({ code: 'electron.csp.inlineScript' }, 'script-src-elem')));
});

// #160: тот же текст идёт в журнал плагина (без «Вид <id>:» - запись и так лежит у плагина).
test('отказ CSP вида: текст для журнала плагина - тот же, что в консоли фрейма, без префикса вида', () => {
  const inline = { violatedDirective: 'style-src-elem', blockedURI: 'inline' };
  assert.equal(violationNote('echo', inline), rejected(violationDetail(inline)));
  assert.equal(violationDetail(inline), textOf('electron.csp.inlineStyle', { directive: 'style-src-elem' }));
  assert.equal(violationDetail({ violatedDirective: 'connect-src', blockedURI: 'https://evil.example/' }), textOf('electron.csp.blocked', { what: 'https://evil.example/', directive: 'connect-src', suffix: { code: 'electron.csp.suffix' } }));
});
