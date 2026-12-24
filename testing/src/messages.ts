// Тексты тест-кита - из своего каталога по коду (ADR-CH-0020). Отказы кита несут код и параметры рядом с текстом.
import { messagesOf, renderMessage, type Message, type MessageParams } from '@cyborg-harness/core';
import { ru } from './messages-ru.ts';

export const { msg, tr } = messagesOf(ru);

/** Отказ тест-кита: проверять причину - по `messageCode` и `params`, а не по `message`. */
export class KitError extends Error {
  readonly messageCode: string;
  readonly params: MessageParams | undefined;

  constructor(message: Message, options?: ErrorOptions) {
    super(renderMessage(message), options);
    this.name = 'KitError';
    this.messageCode = message.code;
    this.params = message.params;
  }
}
