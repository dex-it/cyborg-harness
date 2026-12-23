// Сверка текста продукта по коду каталога (ADR-CH-0020): правка формулировки тест не ломает.
// `render` передаёт вызывающий: у пакетов из `dist` и у исходников каталоги зарегистрированы в разных копиях механизма.
import assert from 'node:assert/strict';
import type { Message, MessageParams } from '../src/messages.ts';

export function textBy(render: (message: Message) => string): {
  /** Текст сообщения; неизвестный код - отказ теста, а не совпадение с самим кодом. */
  readonly text: (code: string, params?: MessageParams) => string;
  /** Тот же текст как выражение: подстановки, для которых параметр не назван, совпадают с любой строкой. */
  readonly like: (code: string, params?: MessageParams) => RegExp;
} {
  const text = (code: string, params?: MessageParams): string => {
    const rendered = render(params === undefined ? { code } : { code, params });
    assert.notEqual(rendered, code, `в каталоге нет кода ${code}`);
    return rendered;
  };
  const like = (code: string, params?: MessageParams): RegExp =>
    new RegExp(
      text(code, params)
        .split(/\{[A-Za-z0-9_]+\}/)
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('[\\s\\S]*?'),
    );
  return { text, like };
}
