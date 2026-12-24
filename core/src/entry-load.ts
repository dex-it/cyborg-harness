import { errorMessage } from './errors.ts';
import type { PluginModule } from './plugin.ts';
import { tr, codedError, msg } from './messages.ts';

// T-10: точку входа плагина хост грузит через import() по пути, которого ядро заранее не знает. Отказ автор читает в журнале,
// поэтому сообщение называет файл и, для известных причин, что менять. Исходная ошибка остаётся в тексте и в cause.

/** Подсказка по коду ошибки Node или форме SyntaxError; пусто - причина неизвестна, остаётся сообщение Node. */
function hintFor(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const code = (error as { code?: unknown }).code;
  if (code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') {
    return tr('entry.nonErasableTypes');
  }
  if (code === 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING') {
    return tr('entry.typesInNodeModules');
  }
  // ESM-код в области package.json с "type":"commonjs": Node читает файл как CommonJS и спотыкается на import/export.
  if (error.name === 'SyntaxError' && /\b(?:export|import)\b/.test(error.message)) {
    return tr('entry.esmInCommonjs');
  }
  return undefined;
}

/** Загружает модуль плагина и проверяет, что он отдаёт `export default { activate }`. */
export async function loadEntry(importer: (entry: string) => Promise<PluginModule>, entry: string): Promise<PluginModule> {
  let module: PluginModule;
  try {
    module = await importer(entry);
  } catch (error) {
    const hint = hintFor(error);
    throw codedError(msg('entry.loadFailed', { entry, error: errorMessage(error), hint: hint === undefined ? '' : ` (${hint})` }), (text) => new Error(text, { cause: error }));
  }
  // Импортёр отдаёт `default` как есть: модуль без default-экспорта приходит undefined, CommonJS без activate - чем угодно.
  if (typeof (module as Partial<PluginModule> | null | undefined)?.activate !== 'function') {
    throw codedError(msg('entry.noActivate', { entry }));
  }
  return module;
}
