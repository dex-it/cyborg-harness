import fs from 'node:fs/promises';
import path from 'node:path';

// Сравнение путей в запретах шлюза. Только для запретов: на ФС с учётом регистра ключ шире самой ФС, и разрешение по нему открыло бы чужой каталог.

/** Второе имя каталогов данных на macOS (firmlink): `/System/Volumes/Data/Users` - тот же каталог, что `/Users`, и `realpath` их не сводит. */
const DATA_VOLUME = '/System/Volumes/Data';
const ASCII = /^[\0-\x7f]*$/;

/**
 * Ключ пути: записи, которые файловая система macOS считает одним объектом (регистр, форма Unicode), и firmlink дают один ключ.
 * Свёртка регистра - `toLowerCase().toUpperCase().toLowerCase()`: одного `toLowerCase` мало (`ſ` и `s`, `ẞ`, `ß` и `ss` - одно имя).
 */
export function canonicalPath(p: string): string {
  // Имена из ASCII - почти все: им хватает нижнего регистра, а ключ считается на каждое имя пачки `fs.watch`.
  const folded = ASCII.test(p) ? p.toLowerCase() : p.normalize('NFD').toLowerCase().toUpperCase().toLowerCase().replaceAll('ς', 'σ').normalize('NFD');
  const volume = DATA_VOLUME.toLowerCase();
  if (folded === volume) return '/';
  return folded.startsWith(`${volume}/`) ? folded.slice(volume.length) : folded;
}

/** `target` - это `dir` или лежит внутри него; имена сверяются по `canonicalPath`. */
export function closedInside(dir: string, target: string): boolean {
  const [d, t] = [canonicalPath(dir), canonicalPath(target)];
  return t === d || t.startsWith(d.endsWith(path.sep) ? d : d + path.sep);
}

/**
 * Каталог `dir` - это сам `closed` или один из его предков, значит, открыть его - открыть и `closed`. Кроме имён сверяется сам объект (`dev`, `ino`):
 * firmlink и монтирование дают тому же каталогу другую строку. Каталога, которого нет, ни один объект не повторяет: для него остаётся сверка имён.
 */
export async function covers(dir: string, closed: string): Promise<boolean> {
  if (closedInside(dir, closed)) return true;
  const own = await fs.stat(dir, { bigint: true }).catch(() => undefined);
  if (own === undefined) return false;
  // Предки пути на томе данных - тоже предки: `/System` содержит `/System/Volumes/Data/Users/...`, хотя строки `/Users/...` этого не говорят.
  for (const name of [closed, path.join(DATA_VOLUME, closed)]) {
    for (let current = name; ; current = path.dirname(current)) {
      const st = await fs.stat(current, { bigint: true }).catch(() => undefined);
      if (st?.dev === own.dev && st.ino === own.ino) return true;
      if (path.dirname(current) === current) break;
    }
  }
  return false;
}
