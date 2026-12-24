import { show, VIEW_NAME } from './manifest-fields.ts';
import { isRecord } from './wire.ts';
import { msg, type Message } from './messages.ts';

/*
 * Размещение вида и типа документа в манифесте: род области и порядок (SAD 3.8, ADR-CH-0007 п. 1).
 * Тут только разбор; упорядоченный снимок для приложения собирает `layout.ts`. Слой замка (`overlay`) родом области не задаётся:
 * его объявляют как `ui.overlay`, и он есть только у плагина с правом `ui.lock`.
 */

/**
 * Род области окна: боковая колонка, основная область с группой документов, панель инструментов основной области, всплывающий слой
 * и модальное окно (K-13): вид без места в раскладке, который ядро показывает слоем поверх всего по просьбе главной части (`ctx.views.modal`).
 */
export const AREAS = ['sidebar', 'main', 'toolbar', 'popup', 'modal'] as const;
export type Area = (typeof AREAS)[number];

/** Что вид объявил о своём месте; чего нет, то подставляет снимок раскладки (`layout.ts`). */
export interface Placement {
  readonly area?: Area;
  readonly order?: number;
  /** Заголовок вида: у боковой колонки он над видом. */
  readonly title?: string;
}

export interface DocumentDecl {
  readonly restorable: boolean;
  readonly area?: Area;
  readonly order?: number;
}

const MAX_TITLE = 80;
const MAX_DOCUMENT_TYPES = 16;

const isArea = (value: unknown): value is Area => AREAS.some((a) => a === value);

/** `area` и `order` из объекта вида или типа документа; ошибка называет поле целиком (`ui.views.<имя>.area`). */
export function readPlace(raw: Record<string, unknown>, where: string, errors: Message[]): { area?: Area; order?: number } {
  const out: { area?: Area; order?: number } = {};
  if (raw.area !== undefined) {
    if (isArea(raw.area)) out.area = raw.area;
    else {
      const hint = raw.area === 'overlay' ? msg('manifest.lockLayerHint') : '';
      errors.push(msg('manifest.badArea', { where, areas: AREAS.slice(0, -1).join(', '), moreAreas: AREAS[AREAS.length - 1] ?? '', area: show(raw.area), hint }));
    }
  }
  if (raw.order !== undefined) {
    if (typeof raw.order === 'number' && Number.isFinite(raw.order)) out.order = raw.order;
    else errors.push(msg('manifest.badOrder', { where, order: show(raw.order) }));
  }
  return out;
}

export function readTitle(raw: Record<string, unknown>, where: string, errors: Message[]): string | undefined {
  if (raw.title === undefined) return undefined;
  if (typeof raw.title === 'string' && raw.title.length > 0 && raw.title.length <= MAX_TITLE) return raw.title;
  errors.push(msg('manifest.badTitle', { where, maxTitle: MAX_TITLE, title: show(raw.title) }));
  return undefined;
}

export function readDocuments(raw: unknown, errors: Message[]): Record<string, DocumentDecl> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw) || Object.keys(raw).length === 0) {
    errors.push(msg('manifest.documentsShape'));
    return undefined;
  }
  if (Object.keys(raw).length > MAX_DOCUMENT_TYPES) errors.push(msg('manifest.tooManyDocumentTypes', { maxDocumentTypes: MAX_DOCUMENT_TYPES }));
  const out: Record<string, DocumentDecl> = {};
  for (const [type, spec] of Object.entries(raw)) {
    const where = `documents.${type}`;
    if (!VIEW_NAME.test(type)) errors.push(msg('manifest.documentTypeName', { where }));
    else if (!isRecord(spec)) errors.push(msg('manifest.documentShape', { where, spec: show(spec) }));
    else {
      const before = errors.length;
      for (const key of Object.keys(spec)) if (key !== 'restorable' && key !== 'area' && key !== 'order') errors.push(msg('manifest.documentUnknownField', { where, key }));
      if (spec.restorable !== undefined && typeof spec.restorable !== 'boolean') errors.push(msg('manifest.documentRestorable', { where, restorable: show(spec.restorable) }));
      const place = readPlace(spec, where, errors);
      if (place.area === 'modal') errors.push(msg('manifest.documentModal', { where }));
      if (errors.length === before) out[type] = { restorable: spec.restorable === true, ...place };
    }
  }
  return out;
}
