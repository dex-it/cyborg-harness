import { redactSecrets, SECRET_MARK } from './log-text.ts';

/**
 * Значения переменных `inherit` правила `process` ядро отдаёт программе, а не плагину (#276): здесь они убираются из вывода программы до того, как он уйдёт плагину.
 * Это защита от случайной печати (сообщение об ошибке, отладочный вывод), а не от программы, которая значение преобразует (base64, по частям): программе из правила
 * человек доверяет так же, как любой программе `process`.
 */

/** Короче этого значение не вычёркивается: `bearer` или `basic` в `JIRA_AUTH_TYPE` не секрет, а замена такого слова испортила бы вывод. */
export const MIN_INHERITED_SECRET_LENGTH = 8;

/** Дальше этого строку `process.spawn` без перевода строки ядро не копит. */
const MAX_HELD_LINE = 64 * 1024;

/** Что вычёркивать: значения по строкам (ключ PEM печатается построчно) без коротких и повторов, длинные первыми. */
export function hiddenValues(values: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const value of values) for (const line of value.split('\n')) if (line.trim().length >= MIN_INHERITED_SECRET_LENGTH) out.add(line.trim());
  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * Вывод `process.run`. `cut` - программу остановили или вывод обрезан пределом: значение могло оборваться на полуслове, поэтому отбрасывается хвост длиной с самое
 * длинное значение. Хвост отбрасывается всегда, а не только когда похож на начало значения: иначе по длине ответа значение подбиралось бы по символу.
 */
export function hideText(text: string, hidden: readonly string[], cut: boolean): string {
  const longest = hidden[0]?.length ?? 0;
  if (longest === 0) return text;
  const out = redactSecrets(text, hidden);
  return cut ? out.slice(0, Math.max(0, out.length - (longest - 1))) : out;
}

/** Байты как строка «байт на символ»: так замена не портит UTF-8, разрезанный границей куска. */
const bytes = (text: string): string => Buffer.from(text, 'utf8').toString('latin1');

/**
 * Поток `process.spawn`: плагину уходят только целые строки, поэтому значение, разрезанное на два куска, вычёркивается целиком.
 * Что задерживается, от значения не зависит: задержка «только похожего на начало значения» подсказывала бы его.
 */
export class LineHider {
  readonly #values: readonly string[];
  readonly #longest: number;
  #held = '';

  constructor(hidden: readonly string[]) {
    this.#values = hidden.map(bytes).sort((a, b) => b.length - a.length);
    this.#longest = this.#values[0]?.length ?? 0;
  }

  /** Что из накопленного можно отдать сейчас. */
  push(chunk: Buffer): Buffer {
    // Задержанное хранится сырым: замена в незаконченной строке разорвала бы длинное значение, начало которого совпадает с коротким.
    const text = this.#held + chunk.toString('latin1');
    let end = text.lastIndexOf('\n') + 1;
    // Строка длиннее предела уходит без хвоста: в нём может начинаться значение. Значение, заходящее в хвост, уходит целиком и заменённым.
    if (text.length - end > MAX_HELD_LINE) end = this.#past(text, Math.max(end, text.length - (this.#longest - 1)));
    this.#held = text.slice(end);
    return Buffer.from(this.#replace(text.slice(0, end)), 'latin1');
  }

  /** Остаток после выхода программы; `cut` - её остановили: незаконченная строка могла оборваться посреди значения, её хвост отбрасывается. */
  end(cut: boolean): Buffer {
    const text = this.#replace(this.#held);
    this.#held = '';
    return Buffer.from(cut ? text.slice(0, Math.max(0, text.length - (this.#longest - 1))) : text, 'latin1');
  }

  /** Граница не раньше `end`, не разрезающая ни одного значения, целиком лежащего в `text`. Значения идут от длинных к коротким. */
  #past(text: string, end: number): number {
    let out = end;
    for (const value of this.#values) {
      for (let at = text.indexOf(value, Math.max(0, out - value.length + 1)); at !== -1 && at < out; at = text.indexOf(value, at + 1)) out = Math.max(out, at + value.length);
    }
    return out;
  }

  #replace(text: string): string {
    let out = text;
    for (const value of this.#values) out = out.replaceAll(value, bytes(SECRET_MARK));
    return out;
  }
}
