import type { CoreErrorCode } from '@cyborg-harness/contracts';
import { msg, originOf, renderMessage, type Message, type MessageParams, type MessageValue } from './messages.ts';

export type { CoreErrorCode };

export class CoreError extends Error {
  readonly code: CoreErrorCode;
  /** Код сообщения каталога и его параметры; нет у отказа с чужим текстом (исключение плагина, ОС). Проверять причину отказа - по ним, а не по `message`. */
  readonly messageCode: string | undefined;
  readonly params: MessageParams | undefined;

  /** `origin` - код и параметры отказа, чей текст уже собран другой стороной канала. */
  constructor(code: CoreErrorCode, message: Message | string, origin?: Message) {
    super(typeof message === 'string' ? message : renderMessage(message));
    this.name = 'CoreError';
    this.code = code;
    const known = typeof message === 'string' ? origin : message;
    this.messageCode = known?.code;
    this.params = known?.params;
  }
}

export interface WireError {
  readonly code: CoreErrorCode;
  readonly message: string;
  readonly messageCode?: string;
  readonly params?: MessageParams;
}

export function toWire(error: unknown): WireError {
  if (error instanceof CoreError) {
    const { code, message, messageCode, params } = error;
    return { code, message, ...(messageCode !== undefined && { messageCode }), ...(params !== undefined && { params }) };
  }
  if (error instanceof Error) {
    const origin = originOf(error);
    return { code: 'Remote', message: error.message, ...(origin && { messageCode: origin.code, ...(origin.params && { params: origin.params }) }) };
  }
  return { code: 'Remote', message: String(error) };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Отказ ядра (`CoreError` или `codedError`) - его кодом и параметрами, чужая ошибка - текстом: для вложения в сообщение. */
export function messageOf(error: unknown): Message | string {
  if (error instanceof CoreError && error.messageCode !== undefined) return { code: error.messageCode, ...(error.params && { params: error.params }) };
  return originOf(error) ?? errorMessage(error);
}

/** Отказ уже учтён в другом месте - например, падение хоста фиксирует его журнал. */
export function ignore(): undefined {
  return undefined;
}

/** Ошибка пришла от другой стороны канала и формы не обещает. */
export function fromWire(error: unknown): CoreError {
  if (typeof error !== 'object' || error === null) return new CoreError('Remote', msg('wire.shapeless'));
  const { code, message, messageCode, params } = error as Record<string, unknown>;
  if (typeof code !== 'string' || typeof message !== 'string') return new CoreError('Remote', msg('wire.shapeless'));
  return new CoreError(code as CoreErrorCode, message, readOrigin(messageCode, params));
}

/** Глубже сообщения в параметрах сообщений ядро не вкладывает; чужая сторона глубиной не должна ронять разбор. */
const MAX_PARAM_DEPTH = 4;

/** Код и параметры из канала: не по форме - отказ остаётся с одним текстом. */
function readOrigin(code: unknown, params: unknown, depth = 0): Message | undefined {
  if (typeof code !== 'string' || depth > MAX_PARAM_DEPTH) return undefined;
  if (params === undefined) return { code };
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return undefined;
  const out: Record<string, MessageValue> = {};
  for (const [name, raw] of Object.entries(params)) {
    const value = readValue(raw, depth);
    if (value === undefined) return undefined;
    out[name] = value;
  }
  return { code, params: out };
}

function readValue(raw: unknown, depth: number): MessageValue | undefined {
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') return raw;
  if (Array.isArray(raw)) {
    const items = raw.map((item: unknown) => (typeof item === 'string' ? item : readNested(item, depth)));
    return items.every((item) => item !== undefined) ? items : undefined;
  }
  return readNested(raw, depth);
}

function readNested(raw: unknown, depth: number): Message | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { code, params } = raw as Record<string, unknown>;
  return readOrigin(code, params, depth + 1);
}
