// Каталог текстов адаптера (ADR-CH-0020): механизм - у ядра. Без `node:*`: модуль идёт в главный процесс, окно, preload и оболочку вида.
import { messagesOf, renderMessage, type Message, type MessageParams } from '@cyborg-harness/core/window';
import { ru } from './messages-ru.ts';

export const { msg, tr } = messagesOf(ru);

/** Причина готовым текстом и рядом её код с параметрами - поля записи журнала и отказа. */
export const reasonOf = (message: Message): { readonly reason: string; readonly reasonMessage: Message } => ({ reason: renderMessage(message), reasonMessage: message });

/** Ошибка с текстом каталога: класс прежний - `Error`, код и параметры рядом, под теми же именами, что у `CoreError`. */
export const errorOf = (message: Message): Error & { readonly messageCode: string; readonly params?: MessageParams } =>
  Object.assign(new Error(renderMessage(message)), { messageCode: message.code, ...(message.params !== undefined && { params: message.params }) });
