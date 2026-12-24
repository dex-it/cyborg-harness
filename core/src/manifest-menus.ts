import { normalizeKey } from './keys.ts';
import { isValidId, show, VIEW_NAME } from './manifest-fields.ts';
import { readTitle } from './manifest-layout.ts';
import { allowsMajor, parseVersion } from './semver.ts';
import { isRecord, own } from './wire.ts';
import { msg, type Message } from './messages.ts';

/*
 * Вклады плагина в меню окна (`contributes.menus`, SAD 3.9, FR-CH-2025). Тут только разбор; упорядоченный снимок для приложения собирает `menus.ts`.
 * Меню - вид ядра: плагин вкладывает пункты в меню из закрытого списка, а подпись, порядок и состояние пункта задаёт его манифест.
 */

/** Меню, которые держит ядро; приложение рисует их подписи и решает, где они стоят. Список расширяют без поломки: новое имя старые манифесты не затрагивает. */
export const MENU_NAMES = ['workspace', 'view', 'tools', 'window'] as const;
export type MenuName = (typeof MENU_NAMES)[number];

/** Откуда пункт берёт `enabled` или `checked`: булев член контракта, который этот плагин получает (requires, optional) или сам отдаёт (provides). */
export interface StateSource {
  readonly contract: string;
  readonly major: number;
  readonly member: string;
}

export interface MenuItemDecl {
  /** Имя пункта внутри плагина; в таблице сочетаний пункт называется `<плагин>/<id>`. */
  readonly id: string;
  readonly menu: MenuName;
  readonly title: string;
  /** Своя команда плагина без обязательных аргументов. */
  readonly command: string;
  readonly order?: number;
  /** Сочетание в записи `normalizeKey`; занято в едином реестре клавиш (K-07) наравне с акселераторами меню приложения. */
  readonly accelerator?: string;
  /** Нет источника - пункт доступен, пока работает плагин. */
  readonly enabled?: StateSource;
  /** Есть источник - пункт с галочкой; нет - обычный. */
  readonly checked?: StateSource;
}

export interface Contributes {
  readonly menus: readonly MenuItemDecl[];
}

/** Что пункту нужно знать о команде плагина: структурный тип вместо `CommandSpec`, чтобы манифест и разбор меню не зависели друг от друга по кругу. */
export interface MenuCommand {
  readonly args: readonly { readonly optional?: boolean }[];
}

const MAX_ITEMS = 32;
const ITEM_KEYS = new Set(['id', 'menu', 'title', 'command', 'order', 'accelerator', 'enabled', 'checked']);
const SOURCE_KEYS = new Set(['contract', 'major', 'member']);
const MEMBER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const isMenuName = (value: unknown): value is MenuName => MENU_NAMES.some((m) => m === value);

/** Что плагин объявил о контрактах: по этому источник и проверяется. */
export interface ContractDecls {
  readonly provides: Readonly<Record<string, readonly string[]>>;
  readonly requires: Readonly<Record<string, string>>;
  readonly optional: Readonly<Record<string, string>>;
}

/** Уже занятое в манифесте: id пунктов и сочетания (сочетание -> пункт). */
interface Taken {
  readonly ids: Set<string>;
  readonly keys: Map<string, string>;
}

function readSource(where: string, raw: unknown, decls: ContractDecls, errors: Message[]): StateSource | undefined {
  if (!isRecord(raw)) {
    errors.push(msg('manifestMenu.sourceShape', { where, raw: show(raw) }));
    return undefined;
  }
  const before = errors.length;
  for (const key of Object.keys(raw)) if (!SOURCE_KEYS.has(key)) errors.push(msg('manifestMenu.sourceUnknownField', { where, key }));
  const { contract, major, member } = raw;
  if (typeof contract !== 'string' || !isValidId(contract)) errors.push(msg('manifestMenu.sourceContract', { where, contract: show(contract) }));
  if (typeof major !== 'number' || !Number.isInteger(major) || major < 0) errors.push(msg('manifestMenu.sourceMajor', { where, major: show(major) }));
  if (typeof member !== 'string' || !MEMBER.test(member)) errors.push(msg('manifestMenu.sourceMember', { where, member: show(member) }));
  if (errors.length > before || typeof contract !== 'string' || typeof major !== 'number' || typeof member !== 'string') return undefined;

  const given = own(decls.provides, contract);
  const required = own(decls.requires, contract);
  const range = required ?? own(decls.optional, contract);
  if (given === undefined && range === undefined) {
    errors.push(msg('manifestMenu.sourceNotListed', { where, contract }));
    return undefined;
  }
  if (given !== undefined) {
    const majors = [...new Set(given.map((v) => parseVersion(v)?.[0] ?? -1))];
    if (!majors.includes(major)) {
      errors.push(msg('manifestMenu.sourceProvidedMajor', { where, contract, majors: majors.join(', ') }));
      return undefined;
    }
  } else if (range !== undefined && !allowsMajor(range, major)) {
    errors.push(msg('manifestMenu.sourceNoMajor', { where, contract, value: required === undefined ? 'optional' : 'requires', range, major }));
    return undefined;
  }
  return { contract, major, member };
}

function readItem(index: number, raw: unknown, commands: Readonly<Record<string, MenuCommand>>, decls: ContractDecls, taken: Taken, errors: Message[]): MenuItemDecl | undefined {
  if (!isRecord(raw)) {
    errors.push(msg('manifestMenu.itemShape', { index, raw: show(raw) }));
    return undefined;
  }
  const before = errors.length;
  const id = raw.id;
  if (typeof id !== 'string' || !VIEW_NAME.test(id)) {
    errors.push(msg('manifestMenu.itemId', { index, id: show(id) }));
    return undefined;
  }
  const where = `contributes.menus.${id}`;
  if (taken.ids.has(id)) errors.push(msg('manifestMenu.idRepeated', { where }));
  for (const key of Object.keys(raw)) if (!ITEM_KEYS.has(key)) errors.push(msg('manifestMenu.itemUnknownField', { where, key }));
  if (!isMenuName(raw.menu)) errors.push(msg('manifestMenu.badMenu', { where, menuNames: MENU_NAMES.slice(0, -1).join(', '), moreMenuNames: MENU_NAMES[MENU_NAMES.length - 1] ?? '', menu: show(raw.menu) }));
  const title = readTitle(raw, where, errors);
  if (raw.title === undefined) errors.push(msg('manifestMenu.titleMissing', { where }));

  const command = raw.command;
  const spec = typeof command === 'string' ? own(commands, command) : undefined;
  if (typeof command !== 'string' || !spec) errors.push(msg('manifestMenu.unknownCommand', { where, command: show(command) }));
  else if (spec.args.some((a) => !a.optional)) errors.push(msg('manifestMenu.commandRequiresArgs', { where, command }));

  if (raw.order !== undefined && (typeof raw.order !== 'number' || !Number.isFinite(raw.order))) errors.push(msg('manifest.badOrder', { where, order: show(raw.order) }));
  let accelerator: string | undefined;
  if (raw.accelerator !== undefined) {
    accelerator = typeof raw.accelerator === 'string' ? normalizeKey(raw.accelerator) : undefined;
    if (accelerator === undefined) errors.push(msg('manifestMenu.badAccelerator', { where, accelerator: show(raw.accelerator) }));
    else if (taken.keys.has(accelerator)) errors.push(msg('manifestMenu.acceleratorTaken', { where, accelerator, accelerator2: taken.keys.get(accelerator) ?? '' }));
  }
  const enabled = raw.enabled === undefined ? undefined : readSource(`${where}.enabled`, raw.enabled, decls, errors);
  const checked = raw.checked === undefined ? undefined : readSource(`${where}.checked`, raw.checked, decls, errors);

  if (errors.length > before || !isMenuName(raw.menu) || title === undefined || typeof command !== 'string') return undefined;
  taken.ids.add(id);
  if (accelerator !== undefined) taken.keys.set(accelerator, id);
  return {
    id,
    menu: raw.menu,
    title,
    command,
    ...(typeof raw.order === 'number' && { order: raw.order }),
    ...(accelerator !== undefined && { accelerator }),
    ...(enabled && { enabled }),
    ...(checked && { checked }),
  };
}

export function readContributes(raw: unknown, commands: Readonly<Record<string, MenuCommand>>, decls: ContractDecls, errors: Message[]): Contributes | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    errors.push(msg('manifestMenu.contributesShape', { raw: show(raw) }));
    return undefined;
  }
  for (const key of Object.keys(raw)) if (key !== 'menus') errors.push(msg('manifestMenu.contributesUnknown', { key }));
  if (raw.menus === undefined) return undefined;
  if (!Array.isArray(raw.menus)) {
    errors.push(msg('manifestMenu.menusShape', { menus: show(raw.menus) }));
    return undefined;
  }
  if (raw.menus.length === 0) {
    errors.push(msg('manifestMenu.menusEmpty'));
    return undefined;
  }
  if (raw.menus.length > MAX_ITEMS) {
    errors.push(msg('manifestMenu.tooManyItems', { maxItems: MAX_ITEMS }));
    return undefined;
  }
  const taken: Taken = { ids: new Set(), keys: new Map() };
  const menus: MenuItemDecl[] = [];
  raw.menus.forEach((item: unknown, i) => {
    const parsed = readItem(i, item, commands, decls, taken, errors);
    if (parsed) menus.push(parsed);
  });
  return menus.length === 0 ? undefined : { menus };
}
