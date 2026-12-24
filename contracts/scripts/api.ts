import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { msg, tr } from './messages.ts';

// Снимок публичного API пакета: собранные декларации без комментариев. Правило: снимок изменился - версия пакета выше, чем в снимке ветки назначения.
const contracts = path.resolve(import.meta.dirname, '..');
export const SNAPSHOT_FILE = path.join(contracts, 'api-snapshot.txt');
const HEADER = /^\/\/ @cyborg-harness\/contracts (\S+)\n/;
// eslint-disable-next-line no-restricted-syntax -- формат файла снимка: по этой строке он разбирается, язык процесса его не меняет
const NOTE = '// Снимок публичных деклараций без комментариев; правила - README.md, раздел «Установка и версии». Обновление: npm run snapshot:contracts после повышения версии в package.json.\n';

export interface Snapshot {
  readonly version: string;
  readonly body: string;
}

/** Все `.d.ts` каталога в порядке имён, без комментариев и с единым форматированием: правка JSDoc или отступов API не меняет. */
export function normalizeDeclarations(dir: string): string {
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const files = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.d.ts')).sort();
  return files
    .map((file) => `// ---- ${file}\n${printer.printFile(ts.createSourceFile(file, fs.readFileSync(path.join(dir, file), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS))}`)
    .join('');
}

export function renderSnapshot(version: string, body: string): string {
  return `// @cyborg-harness/contracts ${version}\n${NOTE}${body}`;
}

export function parseSnapshot(text: string): Snapshot {
  const match = HEADER.exec(text);
  if (!match?.[1]) throw new Error(tr('contractsApi.noHeader'));
  const rest = text.slice(match[0].length);
  return { version: match[1], body: rest.startsWith(NOTE) ? rest.slice(NOTE.length) : rest };
}

export function readSnapshot(file = SNAPSHOT_FILE): Snapshot {
  return parseSnapshot(fs.readFileSync(file, 'utf8'));
}

/** Линия разработки: любой суффикс, кроме `-rc.N`. Выпуска ещё нет и кандидата тоже: API меняется свободно, правило повышения действует после заморозки (K-21). */
const isDevLine = (version: string): boolean => version.includes('-') && !/-rc\.\d+$/.test(version);

/** Порядок версий: числа, затем выпуск старше предрелиза, кандидат `-rc.N` старше линии разработки, два кандидата - по номеру; две линии разработки не сравниваются. */
function lower(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => (v.split(/[-+]/)[0] ?? '').split('.').map(Number));
  for (let i = 0; i < 3; i++) {
    if ((x?.[i] ?? 0) !== (y?.[i] ?? 0)) return (x?.[i] ?? 0) < (y?.[i] ?? 0);
  }
  return rank(a) < rank(b);
}

/** Выпуск - бесконечность, кандидат - его номер, линия разработки - минус единица. */
function rank(version: string): number {
  if (!version.includes('-')) return Number.POSITIVE_INFINITY;
  const rc = /-rc\.(\d+)$/.exec(version);
  return rc?.[1] === undefined ? -1 : Number(rc[1]);
}

/** Снимок в репозитории против собранных деклараций `dir` и версии пакета. */
export function checkSnapshot(dir: string, packageVersion: string, file = SNAPSHOT_FILE): string[] {
  const snapshot = readSnapshot(file);
  const problems: string[] = [];
  if (snapshot.version !== packageVersion) problems.push(tr('contractsApi.versionMismatch', { snapshot: snapshot.version, version: packageVersion }));
  if (snapshot.body !== normalizeDeclarations(dir)) {
    // На линии разработки версию повышать не нужно (см. `isDevLine`): просим только запись в CHANGELOG и снимок.
    const raise = isDevLine(snapshot.version) ? '' : msg('contractsApi.raiseVersion');
    problems.push(tr('contractsApi.declarationsChanged', { version: snapshot.version, raise }));
  }
  return problems;
}

/** Снимок ветки против снимка в ветке назначения (`base`; `undefined` - снимка там ещё нет). */
export function compareWithBase(base: Snapshot | undefined, current: Snapshot): string[] {
  if (!base) return [];
  if (lower(current.version, base.version)) return [tr('contractsApi.versionLowered', { base: base.version, version: current.version })];
  if (current.body !== base.body && current.version === base.version && !isDevLine(base.version)) return [tr('contractsApi.changedWithoutRaise', { version: base.version })];
  return [];
}
