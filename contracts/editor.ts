/** Что открыть в редакторе. */
export interface EditRequest {
  readonly title: string;
  readonly text: string;
  /** Подсветка и разбор; по умолчанию `text`. */
  readonly language?: 'json' | 'markdown' | 'text';
}

/** Что человек сделал с текстом: сохранил (и что получилось) или закрыл без сохранения. */
export type EditResult = { readonly saved: true; readonly text: string } | { readonly saved: false };

/** `cyborg.editor` 1, кратность one, поставщик `viewer`: редактор документов, чтобы плагину, которому он нужен, не встраивать свой. */
export interface Editor {
  /** Открывает текст; кнопка «Сохранить» возвращает правленый текст без проверки. */
  open(request: EditRequest): Promise<EditResult>;
  /**
   * Открывает текст с проверкой по схеме (подмножество JSON Schema ядра): текст, не прошедший её, остаётся в редакторе с замечаниями, а не возвращается.
   * Функция проверки через границу плагинов не проходит, поэтому проверка - данные, а не обратный вызов.
   */
  openWithValidation(request: EditRequest & { readonly schema: Readonly<Record<string, unknown>> }): Promise<EditResult>;
}
