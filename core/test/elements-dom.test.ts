import assert from 'node:assert/strict';
import test from 'node:test';

// Элементы `cy-*` без браузера: подделка DOM ровно под то, к чему обращаются cy-button и cy-tabs. Настоящие фокус и клавиши проверяет smoke.

class Node {
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly children: Node[] = [];
  readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  readonly part = { add: () => undefined };
  root: Node | undefined;
  adoptedStyleSheets: unknown[] = [];
  textContent = '';
  tabIndex = -1;
  focused: () => void = () => undefined;

  attachShadow(): Node {
    return (this.root = new Node());
  }
  append(...nodes: Node[]): void {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: Node[]): void {
    this.children.length = 0;
    this.children.push(...nodes);
  }
  setAttribute(name: string, value: string): void {
    this.#set(name, value);
  }
  removeAttribute(name: string): void {
    this.#set(name, null);
  }
  toggleAttribute(name: string, on: boolean): void {
    this.#set(name, on ? '' : null);
  }
  #set(name: string, value: string | null): void {
    const old = this.attributes.get(name) ?? null;
    if (value === null) this.attributes.delete(name);
    else this.attributes.set(name, value);
    const observed = (this.constructor as { observedAttributes?: readonly string[] }).observedAttributes;
    if (observed?.includes(name)) (this as unknown as { attributeChangedCallback(n: string, o: string | null, v: string | null): void }).attributeChangedCallback(name, old, value);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  dispatchEvent(event: { type: string }): boolean {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
    return true;
  }
  querySelector(selector: string): Node | null {
    const id = /^\[data-id="(.*)"\]$/.exec(selector)?.[1];
    return this.children.find((c) => c.dataset.id === id) ?? null;
  }
  focus(): void {
    this.focused();
  }
}

const defined = new Map<string, new () => Node>();
Object.assign(globalThis, {
  HTMLElement: Node,
  CSSStyleSheet: class {
    replaceSync(): void {}
  },
  CSS: { escape: (value: string) => value },
  CustomEvent: class {
    readonly type: string;
    readonly detail: unknown;
    constructor(type: string, init: { detail: unknown }) {
      this.type = type;
      this.detail = init.detail;
    }
  },
  document: { createElement: () => new Node() },
});
// Спецификатор строкой-выражением: проверка типов тестов ядра идёт без DOM и в исходник элементов не заходит.
const source = new URL('../elements/elements.ts', import.meta.url).href;
const { defineElements } = (await import(source)) as { defineElements(registry: unknown): void };
defineElements({ get: (tag: string) => defined.get(tag), define: (tag: string, cls: new () => Node) => void defined.set(tag, cls) });
const create = <T>(tag: string): Node & T => new (defined.get(tag)!)() as Node & T;

test('cy-tabs: стрелки, Home и End переводят только фокус; выбирает клик (им же Enter и пробел); Ctrl, Alt и Cmd не перехватываются', () => {
  const tabs = create<{ tabs: readonly { id: string; label: string }[]; selected: string | undefined }>('cy-tabs');
  const selected: string[] = [];
  tabs.addEventListener('cy-select', (event) => selected.push((event as { detail: { id: string } }).detail.id));
  tabs.tabs = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }];
  const strip = tabs.root!.children[0]!;
  let focus = 'a';
  const watch = () => {
    for (const button of strip.children) button.focused = () => void (focus = button.dataset.id!);
  };
  watch();
  const press = (key: string, modifiers: object = {}) => {
    let prevented = false;
    const target = strip.children.find((b) => b.dataset.id === focus);
    strip.dispatchEvent({ type: 'keydown', key, target, preventDefault: () => (prevented = true), ...modifiers } as { type: string });
    return prevented;
  };
  for (const [key, expected] of [['ArrowRight', 'b'], ['ArrowRight', 'c'], ['ArrowRight', 'a'], ['ArrowLeft', 'c'], ['Home', 'a'], ['End', 'c'], ['ArrowDown', 'a'], ['ArrowUp', 'c']] as const) {
    assert.ok(press(key));
    assert.equal(focus, expected, key);
  }
  assert.deepEqual([selected, tabs.selected], [[], undefined], 'фокус вкладку выбрал');
  assert.deepEqual(strip.children.map((b) => b.tabIndex), [0, -1, -1], 'в порядке табуляции остаётся выбранная');
  for (const modifier of ['ctrlKey', 'altKey', 'metaKey']) assert.equal(press('ArrowLeft', { [modifier]: true }), false, modifier);
  assert.equal(focus, 'c');
  strip.children[2]!.dispatchEvent({ type: 'click' });
  assert.deepEqual([selected, tabs.selected], [['c'], 'c']);
});

test('cy-button: aria-pressed элемента стоит на кнопке в тени', () => {
  const host = create<unknown>('cy-button');
  const button = host.root!.children[0]!;
  host.setAttribute('aria-pressed', 'true');
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  host.setAttribute('aria-pressed', 'false');
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  host.removeAttribute('aria-pressed');
  assert.equal(button.hasAttribute('aria-pressed'), false);
});
