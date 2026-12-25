export interface UserKeybinding {
  readonly key: string;
  readonly command: string | null;
}

/** Что приложение знает о нажатии: ядру это недоступно (`before-input-event` не видит DOM фрейма). */
export interface KeyPress {
  readonly repeat?: boolean;
  /** Фокус: `text` - поле ввода, `terminal` - терминал (он поле ввода не считается), остальное - `other` или не названо. */
  readonly focus?: 'text' | 'terminal' | 'other';
}

export interface Keybinding {
  readonly key: string;
  readonly command: string;
  readonly pluginId: string;
  /** Зарегистрировано `ctx.keys.register`; в манифесте и у человека такого сочетания нет. */
  readonly dynamic?: true;
  /** Аргументы команды при нажатии (только динамические). */
  readonly args?: readonly unknown[];
  /** Привязку задал пользователь в `plugins.keybindings`. */
  readonly user?: true;
  /** Проигравшие в конфликте: то же сочетание у других плагинов. */
  readonly shadowed: readonly { readonly pluginId: string; readonly command: string }[];
}
