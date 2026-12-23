// Тексты инструмента - из своего каталога по коду (ADR-CH-0020). Замечания и ошибки инструмента несут код и параметры рядом с текстом.
import { CoreError, messagesOf, renderMessage, type Message, type MessageParams } from '@cyborg-harness/core';
import type { Problem } from '@cyborg-harness/core/plugin-check';
import { ru } from './messages-ru.ts';

export const { msg, tr } = messagesOf(ru);

/** Замечание отчёта инструмента: у своих замечаний есть код сообщения, замечания `checkPlugin` несут только текст. */
export type ToolProblem = Problem & { readonly messageCode?: string; readonly params?: MessageParams };

const originOf = (message: Message) => ({ messageCode: message.code, ...(message.params !== undefined && { params: message.params }) });

export const problemOf = (file: string, message: Message): ToolProblem => ({ file, message: renderMessage(message), ...originOf(message) });

/** Отказ инструмента, брошенный исключением. */
export class ToolError extends Error {
  readonly messageCode: string;
  readonly params: MessageParams | undefined;

  constructor(message: Message) {
    super(renderMessage(message));
    this.name = 'ToolError';
    this.messageCode = message.code;
    this.params = message.params;
  }
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Замечание из исключения: код и параметры отказа инструмента или ядра сохраняются. */
export function thrownProblem(file: string, error: unknown): ToolProblem {
  const known = error instanceof ToolError || error instanceof CoreError ? error : undefined;
  if (known?.messageCode === undefined) return { file, message: errorText(error) };
  return { file, message: known.message, messageCode: known.messageCode, ...(known.params !== undefined && { params: known.params }) };
}
