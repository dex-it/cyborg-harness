// Источник перетаскивания строки пути (`drag.startPath`), идёт в preload вида. Chromium не пускает перетаскивание страницы в чужой фрейм, а системное
// отдало бы ОС файл: поэтому мышь ведёт preload источника (кадр, где нажали кнопку, получает её движения и за своими краями), а события перетаскивания
// в приёмнике создаёт главный процесс. Слушаются только события человека (`isTrusted`): вид не отпустит путь за него созданным событием.

/** Точка в координатах документа источника, и за его краями тоже. */
export interface DragPoint {
  readonly x: number;
  readonly y: number;
}

export interface PathDragPort {
  start(path: string): void;
  /** Ответ - принимает ли путь вид под курсором. */
  move(point: DragPoint): Promise<boolean>;
  /** `null` - отмена. */
  end(point: DragPoint | null): void;
}

export type DragCursor = 'copy' | 'no-drop' | undefined;

/** Сдвиг от места нажатия, с которого это перетаскивание, а не клик. */
const THRESHOLD = 4;

interface Active {
  readonly origin: DragPoint;
  moved: boolean;
  busy: boolean;
  next: DragPoint | undefined;
}

const pointOf = (event: MouseEvent): DragPoint => ({ x: event.clientX, y: event.clientY });
const far = (a: DragPoint, b: DragPoint): boolean => Math.hypot(a.x - b.x, a.y - b.y) > THRESHOLD;

/** Вешает слушатели на документ вида; ответ - сам `startPath`. Звать до скриптов страницы, чтобы она не перехватила события раньше. */
export function pathDragSource(view: Window, port: PathDragPort, paint: (cursor: DragCursor) => void): (path: unknown) => void {
  let press: DragPoint | undefined;
  let drag: Active | undefined;

  const finish = (point: DragPoint | null): void => {
    drag = undefined;
    paint(undefined);
    port.end(point);
  };
  // Одна проверка в пути: пока главный процесс отвечает, копится только последняя точка.
  const flush = (current: Active): void => {
    const point = current.next;
    if (current.busy || point === undefined || drag !== current) return;
    current.next = undefined;
    current.busy = true;
    void port
      .move(point)
      .then((accepted) => {
        if (drag === current) paint(accepted ? 'copy' : 'no-drop');
      })
      .catch(() => undefined)
      .finally(() => {
        current.busy = false;
        flush(current);
      });
  };

  view.addEventListener('mousedown', (event) => {
    if (event.isTrusted && event.button === 0) press = pointOf(event);
  }, true);
  view.addEventListener('mousemove', (event) => {
    if (!event.isTrusted) return;
    // Отпускание кнопки потерялось (окно ушло из фокуса): сброса не было.
    if ((event.buttons & 1) === 0) {
      press = undefined;
      if (drag) finish(null);
      return;
    }
    if (!drag) return;
    const point = pointOf(event);
    drag.moved ||= far(drag.origin, point);
    if (!drag.moved) return;
    drag.next = point;
    flush(drag);
  }, true);
  view.addEventListener('mouseup', (event) => {
    if (!event.isTrusted || event.button !== 0) return;
    press = undefined;
    if (!drag) return;
    const point = pointOf(event);
    const dragged = drag.moved || far(drag.origin, point);
    finish(dragged ? point : null);
    if (!dragged) return;
    // Кнопка, отпущенная над той же строкой, дала бы клик, а это конец перетаскивания.
    const swallow = (click: Event): void => {
      click.preventDefault();
      click.stopImmediatePropagation();
    };
    view.addEventListener('click', swallow, true);
    view.setTimeout(() => view.removeEventListener('click', swallow, true), 0);
  }, true);
  view.addEventListener('keydown', (event) => {
    if (!event.isTrusted || !drag || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    finish(null);
  }, true);

  return (path) => {
    if (typeof path !== 'string' || press === undefined || drag !== undefined) return;
    drag = { origin: press, moved: false, busy: false, next: undefined };
    paint('no-drop');
    port.start(path);
  };
}
