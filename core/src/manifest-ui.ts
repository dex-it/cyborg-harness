import { isValidId, show, VIEW_NAME } from './manifest-fields.ts';
import { readPlace, readTitle, type Placement } from './manifest-layout.ts';
import { isRecord } from './wire.ts';
import { msg, type Message } from './messages.ts';

// Путь попадает в атрибут страницы-оболочки и в import(): только вниз от каталога плагина, без экранируемых символов.
const VIEW_ENTRY = /^\.\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.js$/;

const isEntry = (entry: unknown): entry is string => typeof entry === 'string' && VIEW_ENTRY.test(entry) && !entry.split('/').includes('..');

const ENTRY_HINT = msg('manifestUi.entryHint');
const VIEW_KEYS = new Set(['module', 'area', 'order', 'title']);

/** Вид-объект: `module` обязателен, остальное - размещение; в `placement` вид попадает, только если что-то объявил. */
function readViewObject(name: string, raw: Record<string, unknown>, views: Record<string, string>, placement: Record<string, Placement>, errors: Message[]): void {
  const where = `ui.views.${name}`;
  for (const key of Object.keys(raw)) if (!VIEW_KEYS.has(key)) errors.push(msg('manifestUi.unknownViewField', { where, key }));
  if (isEntry(raw.module)) views[name] = raw.module;
  else errors.push(msg('manifestUi.module', { where, hint: ENTRY_HINT, module: show(raw.module) }));
  const title = readTitle(raw, where, errors);
  const place: Placement = { ...readPlace(raw, where, errors), ...(title !== undefined && { title }) };
  if (Object.keys(place).length > 0) placement[name] = place;
}

const GROUP_HINT = msg('manifestUi.groupHint');

/** Имя группы рендера становится хостом адреса вида (`cyborg-plugin://<группа>/`), поэтому грамматика та же, что у id плагина. */
export function readGroup(where: string, value: unknown, errors: Message[]): string | undefined {
  if (typeof value === 'string' && isValidId(value)) return value;
  errors.push(msg('manifestUi.group', { where, hint: GROUP_HINT, value: show(value) }));
  return undefined;
}

/** Флаг осознанного выбора автора: булев, любое другое значение - ошибка, а не молчаливое «нет». */
function readInlineStyles(value: unknown, errors: Message[]): boolean {
  if (typeof value !== 'boolean') errors.push(msg('manifestUi.inlineStyles', { got: show(value) }));
  return value === true;
}

/** Результат разбора `ui`: `inlineStyles` есть только при `true`, `false` и отсутствие поля - одно и то же. */
export interface ParsedUi {
  views: Record<string, string>;
  placement?: Record<string, Placement>;
  overlay?: string;
  group?: string;
  inlineStyles?: true;
}

export function readUi(raw: unknown, errors: Message[]): ParsedUi | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw) || (raw.views !== undefined && !isRecord(raw.views)) || (raw.views === undefined && raw.overlay === undefined)) {
    errors.push(msg('manifestUi.uiShape'));
    return undefined;
  }
  for (const key of Object.keys(raw)) if (key !== 'views' && key !== 'overlay' && key !== 'group' && key !== 'inlineStyles') errors.push(msg('manifestUi.uiUnknownField', { key }));
  const views: Record<string, string> = {};
  const placement: Record<string, Placement> = {};
  const rawViews = isRecord(raw.views) ? raw.views : {};
  for (const [name, entry] of Object.entries(rawViews)) {
    if (!VIEW_NAME.test(name)) errors.push(msg('manifestUi.viewName', { name }));
    else if (name === 'overlay') errors.push(msg('manifestUi.overlayNameTaken'));
    else if (isRecord(entry)) readViewObject(name, entry, views, placement, errors);
    else if (typeof entry !== 'string') errors.push(msg('manifestUi.viewShape', { name, hint: ENTRY_HINT, entry: show(entry) }));
    else if (!isEntry(entry)) errors.push(msg('manifestUi.viewModule', { name, hint: ENTRY_HINT, entry: show(entry) }));
    else views[name] = entry;
  }
  if (raw.views !== undefined && Object.keys(rawViews).length === 0) errors.push(msg('manifestUi.noViews'));
  const group = Object.hasOwn(raw, 'group') ? readGroup('ui.group', raw.group, errors) : undefined;
  const inlineStyles = Object.hasOwn(raw, 'inlineStyles') ? readInlineStyles(raw.inlineStyles, errors) : false;
  const base = { views, ...(Object.keys(placement).length > 0 && { placement }), ...(group !== undefined && { group }), ...(inlineStyles && { inlineStyles: true as const }) };
  if (raw.overlay === undefined) return base;
  if (!isEntry(raw.overlay)) {
    errors.push(msg('manifestUi.overlayModule', { hint: ENTRY_HINT, overlay: show(raw.overlay) }));
    return base;
  }
  return { ...base, overlay: raw.overlay };
}
