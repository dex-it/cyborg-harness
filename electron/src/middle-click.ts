// На Linux средняя кнопка вставляет выделение X11 в то, что в фокусе: клик по вкладке или кнопке печатал бы его в терминал. Chromium делает это на `mouseup`;
// `auxclick` (закрытие вкладки) отмена не затрагивает.

/** Куда средняя кнопка вставляет по праву: поле ввода, терминал, редактор. */
const PASTE_INTO =
  'input:not([type=button]):not([type=submit]):not([type=reset]):not([type=checkbox]):not([type=radio]), textarea, [contenteditable]:not([contenteditable="false"]), .xterm, .monaco-editor';

export interface MiddleClick {
  readonly button: number;
  composedPath(): readonly unknown[];
  preventDefault(): void;
}

export function middleClickGuard(event: MiddleClick): void {
  if (event.button !== 1) return;
  if (event.composedPath().some((node) => (node as { matches?(selector: string): boolean }).matches?.(PASTE_INTO) === true)) return;
  event.preventDefault();
}
