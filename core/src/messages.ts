// Механизм текстов для человека (ADR-CH-0020): сообщение - это код и параметры, шаблон берётся из каталога выбранного языка.
// Без `node:*` и DOM: модуль работает в ядре, хостах и окне.
import { ru } from './messages-ru.ts';

/** Значение параметра шаблона: текст, число, вложенное сообщение или их список (склеивается через «; »). */
export type MessageValue = string | number | boolean | Message | readonly (string | Message)[];

export type MessageParams = Readonly<Record<string, MessageValue | undefined>>;

/** Текст для человека без языка: код каталога и параметры подстановки `{имя}`. */
export interface Message {
  readonly code: string;
  readonly params?: MessageParams;
}

/** Каталог одного языка: код -> шаблон. */
export type Catalog = Readonly<Record<string, string>>;

export const DEFAULT_LANGUAGE = 'ru';

const catalogs = new Map<string, Map<string, string>>();
let language = DEFAULT_LANGUAGE;

/** Добавляет шаблоны языка; повтор кода заменяет шаблон - так приложение правит формулировки и заводит новый язык. */
export function registerMessages(lang: string, messages: Catalog): void {
  const known = catalogs.get(lang) ?? new Map<string, string>();
  for (const [code, template] of Object.entries(messages)) known.set(code, template);
  catalogs.set(lang, known);
}

/** Язык текста для всего процесса; язык без единого зарегистрированного шаблона - ошибка настройки приложения. */
export function setLanguage(lang: string): void {
  if (!catalogs.has(lang)) throw new Error(renderMessage({ code: 'language.unknown', params: { lang } }));
  language = lang;
}

export const currentLanguage = (): string => language;

export const hasLanguage = (lang: string): boolean => catalogs.has(lang);

/** Текст сообщения на текущем языке. Нет шаблона в языке - берётся `ru`, нет и там - сам код. */
export function renderMessage(message: Message): string {
  const template = catalogs.get(language)?.get(message.code) ?? catalogs.get(DEFAULT_LANGUAGE)?.get(message.code) ?? message.code;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (placeholder, name: string) => {
    const value = message.params?.[name];
    return value === undefined ? placeholder : renderValue(value);
  });
}

function renderValue(value: MessageValue): string {
  if (typeof value !== 'object') return String(value);
  if ('code' in value) return renderMessage(value);
  return value.map((item) => (typeof item === 'string' ? item : renderMessage(item))).join('; ');
}

/** Имена подстановок шаблона. */
export type ParamNames<S> = S extends `${string}{${infer R}`
  ? R extends `${infer P}}${infer Tail}`
    ? P extends `${string}{${string}` | `${string} ${string}` | `${string}$${string}`
      ? ParamNames<R>
      : P | ParamNames<Tail>
    : never
  : never;

/** Аргументы после кода: объект ровно с подстановками шаблона, без подстановок - ничего. */
// eslint-disable-next-line @typescript-eslint/consistent-indexed-object-style -- с `Record` линтер видит `{}` от `never`, а эта ветка для шаблона без подстановок не берётся
export type ParamsOf<S> = [ParamNames<S>] extends [never] ? [] : [{ readonly [P in ParamNames<S>]: MessageValue }];

/**
 * Типизированные конструкторы сообщений каталога пакета: регистрирует его шаблоны `ru` и проверяет компилятором код и параметры.
 * `msg` - сообщение (код и параметры), `tr` - готовый текст там, где наружу идёт строка.
 */
export interface Messages<C extends Catalog> {
  readonly msg: <K extends keyof C & string>(code: K, ...rest: ParamsOf<C[K]>) => Message;
  readonly tr: <K extends keyof C & string>(code: K, ...rest: ParamsOf<C[K]>) => string;
}

export function messagesOf<const C extends Catalog>(catalog: C): Messages<C> {
  registerMessages(DEFAULT_LANGUAGE, catalog);
  const msg = <K extends keyof C & string>(code: K, ...rest: ParamsOf<C[K]>): Message => {
    const [params] = rest as readonly (MessageParams | undefined)[];
    return params === undefined ? { code } : { code, params };
  };
  const tr = <K extends keyof C & string>(code: K, ...rest: ParamsOf<C[K]>): string => renderMessage(msg(code, ...rest));
  return { msg, tr };
}

export const { msg, tr } = messagesOf(ru);
