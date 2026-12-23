// Замер различимости для smoke (FR-CH-2038): выражения выполняются в документе окна и вида под эмуляцией `forced-colors` и `prefers-contrast`
// и отдают список того, что слилось с фоном. Порог - WCAG 2.2 AA: 4,5:1 для текста, 3:1 для границ (вопрос 7 SRS фичи 02).

// Общая часть выражений: цвета computed style, фон под элементом (сквозь тень и полупрозрачность) и отношение яркостей.
const COMMON = `
  const rgba = (css) => { const [r, g, b, a = 1] = css.match(/[\\d.]+/g).map(Number); return { r, g, b, a }; };
  const over = (top, under) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 });
  const background = (node) => {
    const layers = [];
    for (let e = node; e; e = e.parentElement ?? e.getRootNode().host) {
      const c = rgba(getComputedStyle(e).backgroundColor);
      if (c.a > 0) layers.push(c);
      if (c.a === 1) break;
    }
    return layers.reverse().reduce((under, c) => over(c, under), { r: 255, g: 255, b: 255, a: 1 });
  };
  const luminance = ({ r, g, b }) => [r, g, b].map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const ratio = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  const fails = [];
  const need = (what, color, under, min) => {
    const got = ratio(over(rgba(color), under), under);
    if (got < min) fails.push(what + ': ' + got.toFixed(2) + ' < ' + min);
  };
  const text = (what, e) => need(what + ', текст', getComputedStyle(e).color, background(e), 4.5);
  // Граница и подчёркивание лежат на краю элемента: сравниваются с тем, что вокруг него.
  const around = (e) => background(e.parentElement ?? e.getRootNode().host);
  const border = (what, e, side = 'Top') => {
    const s = getComputedStyle(e);
    if (s['border' + side + 'Style'] === 'none' || parseFloat(s['border' + side + 'Width']) === 0) fails.push(what + ': границы нет');
    else need(what + ', граница', s['border' + side + 'Color'], around(e), 3);
  };
  const shown = (e) => {
    const c = rgba(getComputedStyle(e).borderBottomColor);
    return c.a > 0 && ratio(over(c, around(e)), around(e)) >= 3;
  };
  const tabs = (what, selected, other) => {
    if (!shown(selected)) fails.push(what + ': выбранная вкладка не подчёркнута');
    if (shown(other)) fails.push(what + ': невыбранная вкладка подчёркнута, как выбранная');
  };
  const forced = matchMedia('(forced-colors: active)').matches;
`;

const RESULT = `return JSON.stringify({ forced, contrast: matchMedia('(prefers-contrast: more)').matches, fails });`;

/** Элементы cy-* в документе вида. */
export const ELEMENTS_PROBE = `(() => {
  ${COMMON}
  const make = (tag, props = {}, attributes = {}) => {
    const e = Object.assign(document.createElement(tag), props);
    for (const [name, value] of Object.entries(attributes)) e.setAttribute(name, value);
    return e;
  };
  const plain = make('cy-button', { textContent: 'Кнопка' });
  const primary = make('cy-button', { textContent: 'Главная' }, { variant: 'primary' });
  const off = make('cy-button', { textContent: 'Выключена' }, { disabled: '' });
  const field = make('cy-field', {}, { label: 'Поле', value: 'значение' });
  const list = make('cy-list', { items: [{ id: 'a', label: 'A', detail: 'первая' }, { id: 'b', label: 'B', detail: 'вторая' }] }, { selected: 'b' });
  const tree = make('cy-tree', { items: [{ id: 'src', label: 'src', children: [{ id: 'x', label: 'x.ts' }] }] }, { selected: 'src' });
  const strip = make('cy-tabs', { tabs: [{ id: 'one', label: 'Один' }, { id: 'two', label: 'Два' }] }, { selected: 'two' });
  const empty = make('cy-empty', { textContent: 'Пока пусто' }, { heading: 'Заголовок' });
  const spinner = make('cy-spinner', {}, { label: 'Идёт' });
  const box = document.createElement('div');
  document.body.append(box);
  box.append(plain, primary, off, field, list, tree, strip, empty, spinner);
  const part = (e, selector) => e.shadowRoot.querySelector(selector);
  const button = (e) => part(e, 'button');
  for (const [what, e] of [['cy-button', button(plain)], ['cy-button primary', button(primary)], ['cy-field, подпись', part(field, 'span')], ['cy-field, ввод', part(field, 'input')],
    ['cy-list', part(list, '[role="option"] span')], ['cy-list, detail', part(list, 'small')], ['cy-tree', part(tree, '[role="treeitem"] span:last-child')],
    ['cy-tabs', part(strip, '[aria-selected="false"]')], ['cy-empty', empty], ['cy-empty, заголовок', part(empty, 'strong')], ['cy-spinner', part(spinner, '.label')]]) text(what, e);
  border('cy-button', button(plain));
  border('cy-field', part(field, 'input'));
  border('cy-tabs, полоса', strip, 'Bottom');
  border('cy-spinner, кольцо', part(spinner, '.ring'), 'Left');
  const ring = getComputedStyle(part(spinner, '.ring'));
  if (ring.borderTopColor === ring.borderLeftColor) fails.push('cy-spinner: кольцо сплошное, вращения не видно');
  tabs('cy-tabs', part(strip, '[aria-selected="true"]'), part(strip, '[aria-selected="false"]'));
  // Выбранный пункт отличим от соседа и без фокуса на списке: своим фоном или обводкой.
  for (const [what, e] of [['cy-list', list], ['cy-tree', tree]]) {
    const row = getComputedStyle(part(e, '[aria-selected="true"]'));
    if (row.outlineStyle === 'none' && ratio(background(part(e, '[aria-selected="true"]')), background(e)) < 3) fails.push(what + ': выбранный пункт не отличим');
    else if (row.outlineStyle !== 'none') need(what + ', обводка выбранного', row.outlineColor, background(e), 3);
  }
  if (forced) {
    if (getComputedStyle(button(off)).color === getComputedStyle(button(plain)).color) fails.push('cy-button: выключенная кнопка не отличается от включённой');
    if (getComputedStyle(button(primary)).backgroundColor === getComputedStyle(button(plain)).backgroundColor) fails.push('cy-button: primary не отличается от обычной');
  }
  box.remove();
  ${RESULT}
})()`;

/** Каркас окна стенда. */
export const WINDOW_PROBE = `(() => {
  ${COMMON}
  const all = (what, selector, check) => {
    const found = [...document.querySelectorAll(selector)];
    if (found.length === 0) fails.push(what + ': нет ' + selector);
    for (const e of found) check(what, e);
  };
  all('заголовок окна', '.playground h1', text);
  all('сводка плагинов', '#plugins-summary', text);
  all('заголовок области', '#session-title', text);
  all('имя плагина', '#plugins-list .plugin-name', text);
  all('версия плагина', '#plugins-list .plugin-version', text);
  all('состояние плагина', '#plugins-list .plugin-state', text);
  all('вкладка боковой колонки', '#side-tabs [role="tab"]', text);
  all('кнопка плагина', '#plugins-list .plugin-actions button:not(:disabled)', (what, e) => { text(what, e); border(what, e); });
  all('карточка плагина', '#plugins-list .plugin-row', (what, e) => border(what, e));
  all('рамка вида', '.view iframe', (what, e) => border(what, e));
  all('полоса вкладок', '#side-tabs', (what, e) => border(what, e, 'Bottom'));
  for (const id of ['#side-tabs', '#session-strip']) {
    const strip = document.querySelector(id);
    const selected = strip.querySelector('[role="tab"][aria-selected="true"]');
    const other = strip.querySelector('[role="tab"][aria-selected="false"]');
    if (!strip.hidden && selected && other) tabs(id, selected, other);
  }
  ${RESULT}
})()`;
