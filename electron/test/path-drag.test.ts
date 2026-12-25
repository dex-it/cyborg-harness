import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pathDragSource, type DragCursor, type DragPoint } from '../src/path-drag-source.ts';
import { dragHit, dragInFrame, PathDrags, type PathDragPort, type PathSource, type PathTarget } from '../src/view-drag.ts';

// Перетаскивание строки пути (`drag.startPath`): источник в preload, порядок шагов в главном процессе и функции, уходящие в кадры.
// Настоящие мышь и кадры - playground/test/real/views-real-frames.test.ts.

interface Input {
  isTrusted?: boolean;
  button?: number;
  buttons?: number;
  clientX?: number;
  clientY?: number;
  key?: string;
}

function source(accept: (point: DragPoint) => boolean = () => true) {
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const timers: (() => void)[] = [];
  const sent: unknown[][] = [];
  const cursors: DragCursor[] = [];
  const view = {
    addEventListener: (type: string, listener: (event: unknown) => void) => void listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    removeEventListener: (type: string, listener: (event: unknown) => void) => void listeners.set(type, (listeners.get(type) ?? []).filter((l) => l !== listener)),
    setTimeout: (run: () => void) => timers.push(run),
  };
  const start = pathDragSource(
    view as unknown as Window,
    {
      start: (path) => sent.push(['start', path]),
      move: async (point) => (sent.push(['move', point.x, point.y]), accept(point)),
      end: (point) => sent.push(['end', point]),
    },
    (cursor) => cursors.push(cursor),
  );
  const fire = (type: string, input: Input = {}) => {
    const seen = { stopped: false };
    const event = { isTrusted: true, button: 0, buttons: 1, clientX: 0, clientY: 0, ...input, preventDefault: () => undefined, stopImmediatePropagation: () => (seen.stopped = true) };
    for (const listener of listeners.get(type) ?? []) listener(event);
    return seen.stopped;
  };
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  return { start, fire, sent, cursors, tick, runTimers: () => timers.splice(0).forEach((run) => run()) };
}

describe('источник перетаскивания строки', () => {
  it('без нажатой человеком кнопки startPath ничего не делает, и созданное видом нажатие не считается', () => {
    const s = source();
    s.start('/w/a');
    s.fire('mousedown', { isTrusted: false });
    s.start('/w/a');
    s.fire('mousedown', { button: 2 });
    s.start('/w/a');
    s.fire('mousedown');
    s.start(7);
    assert.deepEqual(s.sent, []);
  });

  it('движения идут по одному с последней точкой, отпускание отдаёт точку, клик после него гасится один раз', async () => {
    const s = source((point) => point.x > 20);
    s.fire('mousedown', { clientX: 5, clientY: 5 });
    s.start('/w/a');
    s.fire('mousemove', { clientX: 6, clientY: 5 });
    assert.deepEqual(s.sent, [['start', '/w/a']], 'дрожание на месте - ещё не перетаскивание');
    s.fire('mousemove', { clientX: 15, clientY: 5 });
    s.fire('mousemove', { clientX: 25, clientY: 5 });
    s.fire('mousemove', { clientX: 30, clientY: 5 });
    await s.tick();
    await s.tick();
    assert.deepEqual(s.sent.slice(1), [['move', 15, 5], ['move', 30, 5]]);
    assert.deepEqual(s.cursors, ['no-drop', 'no-drop', 'copy']);
    s.fire('mouseup', { clientX: 31, clientY: 5, buttons: 0 });
    assert.deepEqual(s.sent.at(-1), ['end', { x: 31, y: 5 }]);
    assert.equal(s.cursors.at(-1), undefined);
    assert.equal(s.fire('click'), true, 'отпущенная кнопка не стала кликом по строке');
    s.runTimers();
    assert.equal(s.fire('click'), false, 'следующий клик проходит');
  });

  it('клик без сдвига - не перетаскивание: сброса нет и клик не гасится', () => {
    const s = source();
    s.fire('mousedown');
    s.start('/w/a');
    s.fire('mouseup', { buttons: 0 });
    assert.deepEqual(s.sent, [['start', '/w/a'], ['end', null]]);
    assert.equal(s.fire('click'), false);
  });

  it('отпускание, созданное видом, путь не отдаёт; Escape и потерянное отпускание отменяют', () => {
    const s = source();
    s.fire('mousedown');
    s.start('/w/a');
    s.fire('mouseup', { isTrusted: false, clientX: 90 });
    s.fire('mousemove', { isTrusted: false, clientX: 90 });
    assert.deepEqual(s.sent, [['start', '/w/a']]);
    s.fire('keydown', { key: 'a' });
    assert.equal(s.fire('keydown', { key: 'Escape' }), true);
    assert.deepEqual(s.sent.at(-1), ['end', null]);
    s.fire('mouseup', { clientX: 90 });
    assert.equal(s.sent.length, 2, 'после отмены сброса нет');

    s.fire('mousedown');
    s.start('/w/b');
    s.fire('mousemove', { clientX: 90, buttons: 0 });
    assert.deepEqual(s.sent.slice(-2), [['start', '/w/b'], ['end', null]]);
  });
});

function drags(options: { accepts?: (target: PathTarget) => boolean; wait?: number; hang?: boolean } = {}) {
  const log: string[] = [];
  const port: PathDragPort<PathSource, PathTarget> = {
    locate: async (_source, point) => (point.x < 0 ? undefined : { key: point.x < 100 ? 'bob' : 'eve', plugin: point.x < 100 ? 'bob' : 'eve', x: point.x, y: point.y }),
    fire: (target, phase, path) => {
      log.push(`${phase} ${target.key}${path === '' ? '' : ` ${path}`}`);
      if (options.hang && phase === 'over') return new Promise(() => undefined);
      return Promise.resolve(options.accepts?.(target) ?? true);
    },
    deliver: (from, path, to) => log.push(`deliver ${from} ${path} ${to.plugin}`),
  };
  return { paths: new PathDrags(port, options.wait ?? 1000), log };
}
const src: PathSource = { key: '1:2', plugin: 'alice', view: 'main' };
const at = (x: number) => ({ x, y: 1 });

describe('перетаскивание строки пути в главном процессе', () => {
  it('путь видит только приёмник под отпущенной кнопкой: над остальными значение пустое', async () => {
    const { paths, log } = drags();
    paths.start(src, '/w/a', Promise.resolve(true));
    assert.equal(await paths.move(src.key, at(10)), true);
    assert.equal(await paths.move(src.key, at(200)), true);
    await paths.end(src.key, at(20));
    assert.deepEqual(log, ['over bob', 'leave bob', 'over eve', 'leave eve', 'over bob', 'deliver alice /w/a bob', 'drop bob /w/a']);
    assert.equal(await paths.move(src.key, at(10)), false, 'после сброса двигать нечего');
  });

  it('без права, из чужого кадра, мимо видов, при отмене и отказе приёмника путь не доставляется', async () => {
    const denied = drags();
    denied.paths.start(src, '/etc/x', Promise.resolve(false));
    assert.equal(await denied.paths.move(src.key, at(10)), false);
    await denied.paths.end(src.key, at(10));
    denied.paths.start(src, '/etc/x', Promise.reject(new Error('ядра нет')));
    await denied.paths.end(src.key, at(10));
    assert.deepEqual(denied.log, []);

    const other = drags();
    other.paths.start(src, '/w/a', Promise.resolve(true));
    assert.equal(await other.paths.move('9:9', at(10)), false);
    await other.paths.end('9:9', at(10));
    assert.deepEqual(other.log, []);
    await other.paths.move(src.key, at(10));
    await other.paths.end(src.key, null);
    assert.deepEqual(other.log, ['over bob', 'leave bob']);

    const outside = drags();
    outside.paths.start(src, '/w/a', Promise.resolve(true));
    await outside.paths.move(src.key, at(10));
    await outside.paths.end(src.key, at(-5));
    assert.deepEqual(outside.log, ['over bob', 'leave bob']);

    const refusing = drags({ accepts: () => false });
    refusing.paths.start(src, '/w/a', Promise.resolve(true));
    assert.equal(await refusing.paths.move(src.key, at(10)), false);
    await refusing.paths.end(src.key, at(10));
    assert.deepEqual(refusing.log, ['over bob', 'over bob', 'leave bob']);
  });

  it('зависший кадр перетаскивание не держит', async () => {
    const { paths, log } = drags({ hang: true, wait: 5 });
    paths.start(src, '/w/a', Promise.resolve(true));
    assert.equal(await paths.move(src.key, at(10)), false);
    await paths.end(src.key, at(10));
    assert.ok(!log.some((line) => line.startsWith('deliver')));
  });
});

/** Функции, уходящие в кадр, берут `document` и конструкторы событий из глобального объекта: на время вызова они подставные. */
function withGlobals<T>(given: Record<string, unknown>, run: () => T): T {
  const before = Object.keys(given).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(given)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  try {
    return run();
  } finally {
    for (const [key, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

describe('функции кадров', () => {
  class Data {
    readonly values = new Map<string, string>();
    setData(type: string, value: string): void {
      this.values.set(type, value);
    }
  }
  class Drag extends Event {
    readonly dataTransfer: Data;
    constructor(type: string, init: EventInit & { dataTransfer: Data }) {
      super(type, init);
      this.dataTransfer = init.dataTransfer;
    }
  }

  it('приёмник получает enter, over, leave и drop с путём только в своём типе; принимает отменивший dragover', () => {
    const seen: string[] = [];
    const zone = (name: string, accepts: boolean) => {
      const target = new EventTarget();
      for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) {
        target.addEventListener(type, (event) => {
          const data = (event as Drag).dataTransfer.values;
          seen.push(`${name} ${type} ${[...data.keys()].join()}=${[...data.values()].join()}`);
          if (accepts && type === 'dragover') event.preventDefault();
        });
      }
      return target;
    };
    const field = zone('поле', false);
    const terminal = zone('терминал', true);
    // Терминал - в открытом shadow root: событие идёт ему, а не хозяину.
    const host = { shadowRoot: { elementFromPoint: () => terminal } };
    const frameWindow = {};
    const fire = (phase: 'over' | 'leave' | 'drop', x: number) =>
      withGlobals({ window: frameWindow, document: { elementFromPoint: () => (x < 10 ? field : host) }, DataTransfer: Data, DragEvent: Drag }, () =>
        dragInFrame({ phase, x, y: 0, mime: 'application/x-cyborg-path', path: phase === 'drop' ? '/w/a' : 'не должен уйти' }),
      );
    assert.equal(fire('over', 1), false);
    assert.equal(fire('over', 20), true);
    assert.equal(fire('drop', 20), true);
    assert.deepEqual(seen, [
      'поле dragenter application/x-cyborg-path=',
      'поле dragover application/x-cyborg-path=',
      'поле dragleave application/x-cyborg-path=',
      'терминал dragenter application/x-cyborg-path=',
      'терминал dragover application/x-cyborg-path=',
      'терминал drop application/x-cyborg-path=/w/a',
    ]);
    seen.length = 0;
    fire('over', 20);
    assert.equal(fire('leave', 0), false);
    assert.equal(seen.at(-1), 'терминал dragleave application/x-cyborg-path=');
  });

  it('документ окна: приёмник - вид под точкой источника, не окно и не чужой iframe', () => {
    class Frame {
      readonly clientLeft = 0;
      readonly clientTop = 0;
      readonly src: string;
      private readonly left: number;
      private readonly plugin: string | undefined;
      constructor(plugin: string | undefined, left: number, view = 'main') {
        this.plugin = plugin;
        this.left = left;
        this.src = `cyborg-plugin://g/${String(plugin)}/?view=${view}`;
      }
      closest() {
        return this.plugin === undefined ? null : { dataset: { plugin: this.plugin } };
      }
      getBoundingClientRect() {
        return { left: this.left, top: 10, width: 100 };
      }
    }
    const frames = [new Frame('alice', 0, 'other'), new Frame('alice', 100), new Frame('bob', 300), new Frame(undefined, 500)];
    const hit = (x: number) =>
      withGlobals(
        {
          document: { querySelectorAll: () => frames, elementFromPoint: (px: number) => frames.find((f) => px >= f.getBoundingClientRect().left && px < f.getBoundingClientRect().left + 100) ?? {} },
          getComputedStyle: () => ({ visibility: 'visible' }),
          HTMLIFrameElement: Frame,
        },
        () => dragHit({ plugin: 'alice', view: 'main', x, y: 5 }),
      );
    assert.deepEqual(hit(210), { plugin: 'bob', src: 'cyborg-plugin://g/bob/?view=main', x: 10, y: 5 }, 'точка за краем источника');
    assert.equal(hit(150), null, 'между видами');
    assert.equal(hit(410), null, 'iframe без плагина');
  });
});
