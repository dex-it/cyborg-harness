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

type Catalogs = Map<string, Map<string, string>>;

/** Каталоги пакетов (`messagesOf`): они есть в каждом процессе, куда пакет загружен. */
const catalogs: Catalogs = new Map();
/** Шаблоны приложения (`registerMessages`): сильнее каталогов пакетов и есть только там, где приложение их добавило. */
const added: Catalogs = new Map();
let language = DEFAULT_LANGUAGE;

function register(into: Catalogs, lang: string, messages: Catalog): void {
  const known = into.get(lang) ?? new Map<string, string>();
  for (const [code, template] of Object.entries(messages)) known.set(code, template);
  into.set(lang, known);
}

/** Добавляет шаблоны языка; повтор кода заменяет шаблон - так приложение правит формулировки и заводит новый язык. */
export function registerMessages(lang: string, messages: Catalog): void {
  register(added, lang, messages);
}

/** Язык текста для всего процесса; язык без единого зарегистрированного шаблона - ошибка настройки приложения. */
export function setLanguage(lang: string): void {
  if (!hasLanguage(lang)) throw codedError({ code: 'language.unknown', params: { lang } });
  language = lang;
}

export const currentLanguage = (): string => language;

export const hasLanguage = (lang: string): boolean => added.has(lang) || catalogs.has(lang);

/** Выбор языка и шаблоны приложения: ими ядро настраивает процесс хоста, куда `registerMessages` приложения не доходит. */
export interface LanguageSetup {
  readonly language: string;
  /** Шаблоны приложения выбранного языка и `ru`, на который падает отсутствующий шаблон. */
  readonly messages: Readonly<Record<string, Catalog>>;
}

export function languageSetup(): LanguageSetup {
  const messages: Record<string, Catalog> = {};
  for (const lang of new Set([DEFAULT_LANGUAGE, language])) {
    const own = added.get(lang);
    if (own !== undefined) messages[lang] = Object.fromEntries(own);
  }
  return { language, messages };
}

export function applyLanguage(setup: LanguageSetup): void {
  for (const [lang, messages] of Object.entries(setup.messages)) registerMessages(lang, messages);
  // Языка без единого шаблона здесь нет смысла выбирать: тексты остались бы на `ru`.
  if (hasLanguage(setup.language)) setLanguage(setup.language);
}

const template = (lang: string, code: string): string | undefined => added.get(lang)?.get(code) ?? catalogs.get(lang)?.get(code);

/** Текст сообщения на текущем языке. Нет шаблона в языке - берётся `ru`, нет и там - сам код. */
export function renderMessage(message: Message): string {
  const text = template(language, message.code) ?? template(DEFAULT_LANGUAGE, message.code) ?? message.code;
  return text.replace(/\{([A-Za-z0-9_]+)\}/g, (placeholder, name: string) => {
    const value = message.params?.[name];
    return value === undefined ? placeholder : renderValue(value);
  });
}

function renderValue(value: MessageValue): string {
  if (typeof value !== 'object') return String(value);
  if ('code' in value) return renderMessage(value);
  return value.map((item) => (typeof item === 'string' ? item : renderMessage(item))).join('; ');
}

/**
 * Поле записи журнала вместе с соседним полем кода (ADR-CH-0020, п. 5): `<имя>` - готовый текст на языке процесса,
 * `<имя>Message` - код и параметры; у чужого текста (исключение плагина, ОС) соседнего поля нет.
 */
export function textField<const N extends string>(name: N, value: Message | string): Readonly<Record<N, string>> & Readonly<Partial<Record<`${N}Message`, Message>>> {
  const fields = typeof value === 'string' ? { [name]: value } : { [name]: renderMessage(value), [`${name}Message`]: value };
  return fields as Readonly<Record<N, string>> & Readonly<Partial<Record<`${N}Message`, Message>>>;
}

/** Готовые тексты списка сообщений и чужих строк. */
export const renderAll = (values: readonly (Message | string)[]): string[] => values.map((value) => (typeof value === 'string' ? value : renderMessage(value)));

const origins = new WeakMap<Error, Message>();

/**
 * Отказ простым `Error` (или его подклассом) с кодом и параметрами, как у `CoreError` (ADR-CH-0020): текст берётся из каталога,
 * класс и прочие поля задаёт `create`.
 */
export function codedError(message: Message, create: (text: string) => Error = (text) => new Error(text)): Error {
  const error = create(renderMessage(message));
  origins.set(error, message);
  return Object.assign(error, { messageCode: message.code, ...(message.params && { params: message.params }) });
}

/**
 * Код и параметры отказа из `codedError` - для журнала и канала. `undefined` у чужой ошибки (поле `messageCode`, поставленное плагином, не в счёт)
 * и у отказа, чей текст с тех пор переписали: иначе текст по коду заменил бы переписанный.
 */
export function originOf(error: unknown): Message | undefined {
  const message = error instanceof Error ? origins.get(error) : undefined;
  return message !== undefined && (error as Error).message === renderMessage(message) ? message : undefined;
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
 * Типизированные конструкторы сообщений каталога пакета: заносит его шаблоны `ru` и проверяет компилятором код и параметры.
 * `msg` - сообщение (код и параметры), `tr` - готовый текст там, где наружу идёт строка.
 */
export interface Messages<C extends Catalog> {
  readonly msg: <K extends keyof C & string>(code: K, ...rest: ParamsOf<C[K]>) => Message;
  readonly tr: <K extends keyof C & string>(code: K, ...rest: ParamsOf<C[K]>) => string;
}

export function messagesOf<const C extends Catalog>(catalog: C): Messages<C> {
  register(catalogs, DEFAULT_LANGUAGE, catalog);
  const msg = <K extends keyof C & string>(code: K, ...rest: ParamsOf<C[K]>): Message => {
    const [params] = rest as readonly (MessageParams | undefined)[];
    return params === undefined ? { code } : { code, params };
  };
  const tr = <K extends keyof C & string>(code: K, ...rest: ParamsOf<C[K]>): string => renderMessage(msg(code, ...rest));
  return { msg, tr };
}

export const { msg, tr } = messagesOf(ru);
