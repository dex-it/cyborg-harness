import { hiddenValues } from './env-inherit.ts';
import { isRecord } from './wire.ts';

// `LoadOptions.inheritEnv`: программы названных приложением плагинов поставки получают окружение приложения целиком. Здесь - кому оно положено
// и какие его значения ядро считает секретами и вычёркивает из журнала и трассы.

/**
 * Кому ядро отдаёт всё окружение; `undefined` - опции нет. `bundled` - плагины поставки: названный приложением не из них окружения не получает.
 * `failed` - не прошедшие проверку пакета и режим отказа: `true` (`warn`) - код всё равно запущен, и плагины его хоста неотличимы друг от друга,
 * поэтому окружения лишается весь хост.
 */
export function fullEnvFor(
  inheritEnv: readonly string[] | undefined,
  bundled: readonly string[] | undefined,
  failed: ReadonlyMap<string, boolean>,
  hostOf: (pluginId: string) => string | undefined,
): ((pluginId: string) => boolean) | undefined {
  if (inheritEnv === undefined) return undefined;
  const named = new Set(inheritEnv.filter((id) => bundled?.includes(id) !== false));
  return (pluginId) => named.has(pluginId) && ![...failed].some(([other, ran]) => other === pluginId || (ran && hostOf(other) === hostOf(pluginId)));
}

const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|KEY|CREDENTIAL|COOKIE|_(?:PAT|PWD|AUTH)$/i;
/** Учётные данные в адресе (прокси, строка подключения): со схемой - любые перед `@`, без схемы - только пара `имя:пароль`. */
const USERINFO = /^(?:[a-z][a-z0-9+.-]*:\/\/([^/\s?#]+)|([^/\s?#@:]+:[^/\s?#]+))@/i;
/** Заголовок авторизации целиком в значении (`GIT_CONFIG_VALUE_<n>` и подобные). */
const AUTHORIZATION = /\bauthorization:\s*(?:[a-z]+\s+)?(\S+)/i;

/** Значения окружения, похожие на секреты: по имени переменной или по виду значения. Короче восьми знаков не берутся, как у `inherit`. */
export function secretEnvValues(env: Readonly<Record<string, string | undefined>>): string[] {
  const found: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const userinfo = USERINFO.exec(value);
    const credentials = userinfo?.[1] ?? userinfo?.[2];
    const header = AUTHORIZATION.exec(value)?.[1];
    if (credentials !== undefined) found.push(value, credentials, credentials.slice(credentials.indexOf(':') + 1));
    if (header !== undefined) found.push(value, header);
    if (SECRET_NAME.test(name)) found.push(value);
  }
  return hiddenValues(found);
}

/** Поля записи журнала со свободным текстом. Id плагинов, хостов и виды записей не трогаются: по ним считается состояние. */
const TEXT_FIELD = /^(?:error|errors|reason|reasons|detail|lastError|result|erased|left)(?:Message|Messages)?$/;

function hidden(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => hidden(item, redact));
  return isRecord(value) ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, hidden(item, redact)])) : value;
}

/** Запись журнала с вычеркнутыми значениями в полях свободного текста: в тексте исключения плагина бывает вывод его программы. */
export function hideInEntry<E extends object>(entry: E, redact: (text: string) => string): E {
  return Object.fromEntries(Object.entries(entry).map(([name, value]) => [name, TEXT_FIELD.test(name) ? hidden(value, redact) : value])) as E;
}
