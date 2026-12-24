// Тексты проверки снимка - из своего каталога по коду (ADR-CH-0020). Механизм берётся исходником ядра: проверка идёт без сборки пакетов.
import { messagesOf } from '../../core/src/messages.ts';
import { ru } from './messages-ru.ts';

export const { msg, tr } = messagesOf(ru);
