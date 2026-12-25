import type { Subscription } from './index.ts';

/** Проект: набор локальных репозиториев под одним именем. Только то, чем владеет `projects`; настройки других плагинов - секции `cyborg.project-settings`. */
export interface ProjectInfo {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Абсолютные физические пути (без символьных ссылок), без повторов, в порядке проекта. */
  readonly repos: readonly string[];
}

/** Что изменилось: проект добавлен, изменён, удалён или выбран другой (`projectId: null` - выбор снят). */
export interface ProjectsChange {
  readonly type: 'added' | 'updated' | 'removed' | 'selected';
  readonly projectId: string | null;
}

/** Корень дерева файлов сессии: путь, подпись и подсказка о том, откуда он взялся. */
export interface ProjectRoot {
  readonly path: string;
  readonly label: string;
  readonly hint: string;
}

/** Что нужно знать о сессии, чтобы построить корни её дерева. `repo` - где сессия стартовала, `root` - её текущий корень (тот же репозиторий, его worktree или другой репозиторий проекта). */
export interface RootsRequest {
  readonly repo: string;
  readonly root: string;
  /** Проект, чьи репозитории берутся; не назван - проект, которому принадлежит `repo`, иначе выбранный. */
  readonly projectId?: string;
}

/**
 * Что лежит в файле проекта `<главный репозиторий>/.cyborg/project.json`. Владелец файла - `projects`: только он читает и пишет его.
 * Формат разделов - дело их плагинов, `projects` их не разбирает.
 */
export interface ProjectFile {
  /** Путь файла проекта главного репозитория (самого файла может не быть); у проекта нет репозитория - `null`. */
  readonly file: string | null;
  /** Главный репозиторий делят несколько проектов: `trackers` и `jira` из файла не берутся и в него не пишутся. */
  readonly shared: boolean;
  readonly trackers?: unknown;
  readonly jira?: unknown;
  readonly commands?: unknown;
  readonly actions?: unknown;
  /** Файл есть, но негоден или это символьная ссылка: разделов нет, запись откажет. */
  readonly problem?: string;
}

/** Что записать в файл проекта: названный раздел заменяется (`null` убирает его), не названный остаётся. */
export interface ProjectFilePatch {
  readonly commands?: unknown;
  readonly actions?: unknown;
}

/**
 * `cyborg.projects` 1, кратность one, поставщик `projects`: проекты воркспейса и выбранный проект.
 * Записи проектов меняет только владелец своим диалогом, остальные вызывают его команды.
 * Члены с версии 1.1 необязательны: поставщик 1.0 их не даёт, потребитель проверяет, что член есть.
 */
export interface Projects {
  /** Все проекты воркспейса. */
  list(): Promise<ProjectInfo[]>;
  /** Выбранный проект окна; не выбран - `null`. */
  selected(): Promise<ProjectInfo | null>;
  /** Есть ли выбранный проект: источник `enabled` для пунктов меню (`contributes.menus`). */
  hasSelected(): Promise<boolean>;
  /** Корни дерева файлов сессии: свой корень первым, затем остальные репозитории проекта; путь не повторяется. */
  roots(request: RootsRequest): Promise<ProjectRoot[]>;
  /** События проектов; прошлое не повторяется. Слушатель, бросивший исключение, соседям не мешает. */
  onChange(listener: (change: ProjectsChange) => void): Subscription;
  /** С версии 1.1: главный репозиторий проекта - отметка человека, иначе первый; репозиториев или проекта нет - `null`. */
  mainRepo?(projectId: string): Promise<string | null>;
  /** С версии 1.1: только отметка человека, без запасного «первого»: нет отметки или она вне репозиториев - `null`. */
  markedRepo?(projectId: string): Promise<string | null>;
  /** С версии 1.1: разделы файла проекта; читается с диска при каждом вызове. */
  projectFile?(projectId: string): Promise<ProjectFile>;
  /**
   * С версии 1.1: пишет разделы `commands` и `actions`; звать только по действию человека (это файл репозитория, коммитит его человек).
   * Отказ - исключение с причиной: репозитория нет, файл негоден или символьная ссылка.
   * Поставщик вправе открыть член только плагинам поставки (`provides.<контракт>.bundledOnly`).
   */
  writeProjectFile?(projectId: string, patch: ProjectFilePatch): Promise<void>;
}

/** С версии 1.2: значения поля `list` выбираются из вариантов `ProjectSettings.choices`, а не только пишутся строкой. */
export interface SettingsPicker {
  /** Сколько значений можно выбрать. */
  readonly max?: number;
  /** Подпись пустого выбора. */
  readonly empty?: string;
  /** Форма значения, введённого вручную: регулярное выражение на всю строку. */
  readonly pattern?: string;
  /** Введённое вручную переводится в верхний регистр. */
  readonly uppercase?: boolean;
  /** `id` поля `boolean` той же секции: выбор показан, а варианты запрошены, только пока оно включено. */
  readonly enabledBy?: string;
}

/** Вариант выбора. */
export interface SettingsChoice {
  readonly value: string;
  /** Пояснение рядом со значением, например название. */
  readonly label?: string;
}

/** Ответ `ProjectSettings.choices`. */
export interface SettingsChoices {
  /** Всё, из чего можно выбрать; поиск и показ части списка - дело формы. */
  readonly options: readonly SettingsChoice[];
  /** Подсказки над списком, самые подходящие первыми. */
  readonly suggestions?: {
    readonly title: string;
    readonly items: readonly { readonly value: string; readonly note?: string }[];
  };
  /** Список не получен: причина для человека. Значение всё равно можно ввести вручную. */
  readonly error?: string;
}

/** Что форма знает о правке, пока проект не сохранён. */
export interface SettingsDraft {
  readonly repos: readonly string[];
}

/** Поле секции. Значения: `boolean` - булево, `text` - строка, `list` - список строк (в форме строка через запятую, с `picker` - выбор из вариантов). */
export type SettingsField =
  | { readonly id: string; readonly kind: 'boolean'; readonly label: string; readonly hint?: string }
  | { readonly id: string; readonly kind: 'text'; readonly label: string; readonly placeholder?: string; readonly hint?: string }
  | {
      readonly id: string;
      readonly kind: 'list';
      readonly label: string;
      readonly placeholder?: string;
      readonly hint?: string;
      /** С версии 1.2. Форма, которая `picker` не знает, показывает поле строкой. */
      readonly picker?: SettingsPicker;
    };

/** Секция формы свойств проекта от плагина-поставщика: заголовок и поля; значения хранит поставщик в своём разделе. */
export interface SettingsSection {
  /** Идентификатор секции: `trackers`, `ssh`; уникален среди поставщиков. */
  readonly id: string;
  readonly title: string;
  /** Порядок в форме: меньше - раньше; без поля - 1000. */
  readonly order?: number;
  readonly fields: readonly SettingsField[];
}

/** Значения секции: ключи - `id` полей. Секретов в форме нет: хранится выбор и ссылка, а не значение. */
export type SettingsValues = Readonly<Record<string, unknown>>;

/**
 * `cyborg.project-settings` 1, кратность many: контракт объявляет и опрашивает `projects`, поставляют плагины со своими настройками проекта.
 * Проект, которого ещё нет (форма нового проекта), - `projectId: null`: поставщик отдаёт значения по умолчанию.
 * Общий набор проверок поставщика - `projectSettingsContractSuite` в `@cyborg-harness/testing`.
 */
export interface ProjectSettings {
  /** Описание секции: заголовок и поля. */
  section(): Promise<SettingsSection>;
  /** Значения секции для проекта; проекта нет или значений нет - значения по умолчанию. */
  load(projectId: string | null): Promise<SettingsValues>;
  /** Ошибки значений, по строке на ошибку; пустой список - значения годны. `projects` не сохраняет проект, пока хоть один поставщик отвечает ошибкой. */
  validate(projectId: string | null, values: SettingsValues): Promise<string[]>;
  /** Сохраняет значения после того, как проект сохранён (у нового проекта `projectId` уже есть). Секция, чьи значения не изменились, получает тот же вызов: сравнивает поставщик. */
  save(projectId: string, values: SettingsValues): Promise<void>;
  /** Значения секции у проекта изменились по причине вне формы; слушатель получает `projectId`. */
  onChange(listener: (projectId: string) => void): Subscription;
  /**
   * С версии 1.1: значения секции, общие для команды, в ключах файла проекта (`trackers`, `jira`); `null` - ключ из файла убрать.
   * `load` такого поставщика отдаёт значения файла проекта поверх своих.
   */
  fileFields?(values: SettingsValues): Promise<Readonly<Record<string, unknown>>>;
  /**
   * С версии 1.2: варианты поля `list` с `picker`. Форма спрашивает их не чаще раза за открытие, когда поле показано; список не получен - `error`, а не исключение.
   * Поставщик вправе открыть член только плагинам поставки (`provides.<контракт>.bundledOnly`).
   */
  choices?(projectId: string | null, fieldId: string, draft: SettingsDraft): Promise<SettingsChoices>;
}
