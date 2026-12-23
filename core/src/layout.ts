import type { PluginManifest } from './manifest.ts';
import type { Area } from './manifest-layout.ts';
import type { WindowSnapshot } from './window-layer.ts';

/*
 * Раскладка окна по манифестам (SAD 3.8): что ядро знает о месте видов и типов документов. Приложение рисует области по этому снимку
 * и не называет плагины по именам; как именно выглядит область, решает приложение, ядро задаёт род области и порядок.
 */

/** Не объявлено в манифесте: вид встаёт в боковую колонку, документ - в основную область. */
const DEFAULT_AREA = { view: 'sidebar', document: 'main' } as const satisfies Record<'view' | 'document', Area>;
/** Конец диапазона встроенных плагинов (0-1000 с шагом 100, D-00 строка 2): не объявившие порядок идут за ними. */
export const DEFAULT_ORDER = 1000;

/**
 * Почему плагин не работает по решению настроек, человека, сторожа или графа. `not-enabled` - его не было в `plugins.enabled` при запуске ядра:
 * места вида окно не резервирует, фрейма и заглушки нет; `disabled` - выключен человеком, сторожем или убран из `plugins.enabled` на ходу:
 * окно ставит заглушку с возвратом; `out-of-graph` - граф контрактов его отверг. Сбой активации, пропуск без поставщика и безопасный режим
 * метки не дают: их причина - в журнале (`pluginStatuses`).
 */
export type LayoutMark = 'not-enabled' | 'disabled' | 'out-of-graph';

export interface LayoutEntry {
  readonly pluginId: string;
  readonly kind: 'view' | 'document';
  /** Имя вида из `ui.views` или тип документа. */
  readonly name: string;
  readonly area: Area;
  readonly order: number;
  readonly title?: string;
  /** Причина из `LayoutMark`; нет метки - не значит, что плагин работает (сбой активации виден только в журнале). */
  readonly mark?: LayoutMark;
}

/** Сначала `order`, при равенстве id плагина, затем род (вид раньше документа) и имя: порядок не зависит от порядка манифестов. */
const compare = (a: LayoutEntry, b: LayoutEntry): number =>
  a.order - b.order || cmp(a.pluginId, b.pluginId) || KIND_RANK[a.kind] - KIND_RANK[b.kind] || cmp(a.name, b.name);

const KIND_RANK = { view: 0, document: 1 } as const satisfies Record<LayoutEntry['kind'], number>;

// Не localeCompare: порядок не должен зависеть от языка и ICU машины.
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Снимок по разобранным манифестам; `markOf` говорит, почему плагин сейчас не работает. */
export function buildLayout(manifests: readonly PluginManifest[], markOf: (pluginId: string) => LayoutMark | undefined): LayoutEntry[] {
  const out: LayoutEntry[] = [];
  for (const m of manifests) {
    const mark = markOf(m.id);
    const base = { pluginId: m.id, ...(mark && { mark }) };
    for (const name of Object.keys(m.ui?.views ?? {})) {
      const place = m.ui?.placement?.[name];
      out.push({ ...base, kind: 'view', name, area: place?.area ?? DEFAULT_AREA.view, order: place?.order ?? DEFAULT_ORDER, ...(place?.title !== undefined && { title: place.title }) });
    }
    for (const [name, doc] of Object.entries(m.documents ?? {})) {
      out.push({ ...base, kind: 'document', name, area: doc.area ?? DEFAULT_AREA.document, order: doc.order ?? DEFAULT_ORDER });
    }
  }
  return out.sort(compare);
}

/** Что окну известно о ядре до первой активации: то же, что отвечают одноимённые поля `Kernel`. */
export interface StartingKernel {
  readonly manifests: readonly PluginManifest[];
  readonly layout: readonly LayoutEntry[];
  readonly groupOf: (pluginId: string) => string | undefined;
  readonly window: WindowSnapshot;
}

export interface StartingHook {
  /**
   * Замки окна стоят, ни один плагин ещё не активируется: по раскладке окно может создать кадры видов, не дожидаясь конца `load`.
   * Вызовы видов в ядро приложение обязано держать до конца `load`: плагины до этого не активны. В безопасном режиме не вызывается.
   */
  readonly onStarting?: ((kernel: StartingKernel) => void) | undefined;
}
