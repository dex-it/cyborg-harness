import { renderMessage, type MessageParams } from '@cyborg-harness/core';
// Каталог адаптера регистрируется при загрузке модуля: без импорта код `electron.*` здесь не найти.
import '../src/messages.ts';

// Сверка текста по коду каталога (ADR-CH-0020): правка формулировки тест не ломает.

/** Текст сообщения; неизвестный код - отказ теста, а не совпадение с самим кодом. */
export function textOf(code: string, params?: MessageParams): string {
  const rendered = renderMessage(params === undefined ? { code } : { code, params });
  if (rendered === code) throw new Error(`no such code: ${code}`);
  return rendered;
}

/** Тот же текст как выражение: подстановки, для которых параметр не назван, совпадают с любой строкой. */
export function like(code: string, params?: MessageParams): RegExp {
  return new RegExp(
    textOf(code, params)
      .split(/\{[A-Za-z0-9_]+\}/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[\\s\\S]*?'),
  );
}
