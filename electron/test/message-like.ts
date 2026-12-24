import { renderMessage } from '@cyborg-harness/core';

/** Сверка текста по коду каталога (ADR-CH-0020): подстановки совпадают с любой строкой, правка формулировки тест не ломает. */
export function like(code: string): RegExp {
  const text = renderMessage({ code });
  if (text === code) throw new Error(`no such code: ${code}`);
  return new RegExp(text.split(/\{[A-Za-z0-9_]+\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]*?'));
}
