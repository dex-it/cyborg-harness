import type { ConfirmWriteRequest } from '@cyborg-harness/core';
import { msg, tr } from './messages.ts';

/** Символы, которых на экране не видно или которые переставляют видимое (управляющие, формат, bidi, пустые по Unicode): вместо них - их код. */
const HIDDEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const visible = (text: string) => escape(text).replace(HIDDEN, (char) => `<b>U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}</b>`);

/**
 * Страница вопроса о записи (FR-CH-3031): скриптов нет, ответ - переход по одной из двух ссылок `answer`. Фокус на «Отмена».
 * Текст показан целиком; переводы строк CRLF названы словами, остальное невидимое - кодами.
 */
export function confirmWritePage(request: ConfirmWriteRequest, answer: { readonly yes: string; readonly no: string }): string {
  const crlf = request.text.includes('\r\n');
  const shown = request.text.replaceAll('\r\n', '\n');
  const lines = request.text === '' ? 0 : shown.replace(/\n$/, '').split('\n').length;
  const size = tr('electron.confirmWrite.size', { lines, bytes: Buffer.byteLength(request.text, 'utf8'), crlf: crlf ? msg('electron.confirmWrite.crlf') : '' });
  return `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escape(tr('electron.confirmWrite.title'))}</title>
<style>
  :root { color-scheme: light dark; font: 13px system-ui, sans-serif; }
  body { margin: 0; height: 100vh; display: flex; flex-direction: column; gap: 8px; padding: 16px; box-sizing: border-box; }
  h1 { font-size: 15px; margin: 0; }
  div { overflow-wrap: anywhere; }
  pre { flex: 1; min-height: 0; overflow: auto; margin: 0; padding: 8px; border: 1px solid GrayText; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px ui-monospace, monospace; }
  pre b { background: Mark; color: MarkText; font-weight: normal; }
  nav { display: flex; justify-content: flex-end; gap: 12px; }
  a { border: 1px solid GrayText; border-radius: 6px; padding: 6px 16px; color: CanvasText; text-decoration: none; }
</style>
<h1>${escape(tr('electron.confirmWrite.heading'))}</h1>
<div>${escape(tr('electron.confirmWrite.plugin'))}: <strong>${visible(request.pluginId)}</strong></div>
<div>${escape(tr('electron.confirmWrite.file'))}: <strong>${visible(request.path)}</strong></div>
<div>${escape(tr('electron.confirmWrite.warning', { size }))}</div>
<pre>
${visible(shown)}</pre>
<nav><a href="${answer.no}" autofocus draggable="false">${escape(tr('electron.loss.cancel'))}</a><a href="${answer.yes}" draggable="false">${escape(tr('electron.confirmWrite.write'))}</a></nav>
`;
}
