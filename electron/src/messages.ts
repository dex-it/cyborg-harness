// Каталог текстов адаптера (ADR-CH-0020): механизм - у ядра. Без `node:*`: модуль идёт в главный процесс, окно, preload и оболочку вида.
import { messagesOf, renderMessage, type Message } from '@cyborg-harness/core/window';
import { ru } from './messages-ru.ts';

export const { msg, tr } = messagesOf(ru);

/** Причина готовым текстом и рядом её код с параметрами - поля записи журнала и отказа. */
export const reasonOf = (message: Message): { readonly reason: string; readonly reasonMessage: Message } => ({ reason: renderMessage(message), reasonMessage: message });
