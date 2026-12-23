import type { Subscription } from './index.ts';

/**
 * Буква `git status --porcelain=v1`: `M` изменён, `T` сменился тип, `A` добавлен, `D` удалён, `R` переименован, `C` скопирован, `U` не слит, `?` не отслеживается, пробел - без изменений.
 * Поставщик отдаёт буквы как есть, а смысл (что показать в дереве) придаёт потребитель.
 */
export type GitCode = ' ' | 'M' | 'T' | 'A' | 'D' | 'R' | 'C' | 'U' | '?';

export interface GitChange {
  /** Относительно корня рабочего дерева, разделитель `/`. */
  readonly path: string;
  /** Состояние в индексе (X). */
  readonly index: GitCode;
  /** Состояние в рабочем дереве (Y). */
  readonly worktree: GitCode;
  /** Откуда переименован или скопирован. */
  readonly from?: string;
}

export interface GitStatus {
  /** Ветка; `null` - голова отсоединена. */
  readonly branch: string | null;
  /** Отслеживаемая ветка (`origin/main`); нет - поля нет. */
  readonly upstream?: string;
  readonly ahead: number;
  readonly behind: number;
  readonly changes: readonly GitChange[];
}

/**
 * `cyborg.git` 1, кратность one (SAD, раздел 4, правило 11): плагин `git` держит право `process` на программу `git`, остальные плагины его не просят.
 * Всё, кроме `status` и `onChange`, добавлено минорными версиями и необязательно: потребитель проверяет, что член есть.
 * Поставщик объявляет `guard: { "fs.read": 0 }` на каждый член с путём: вызывающий без права читать репозиторий сведений о нём не получает.
 * На `switch` - `{ "fs.read": 0, "fs.write": 0 }`: он меняет рабочее дерево.
 * Ошибка git в читающем запросе даёт пустой ответ (`null`, пустой список), если у члена не сказано иначе.
 */
export interface Git {
  /** Состояние рабочего дерева; `repo` - абсолютный корень дерева. Не репозиторий - `null`. */
  status(repo: string): Promise<GitStatus | null>;
  /** Изменился индекс, голова или ветка репозитория (коммит, `checkout`, `add` снаружи). Правка файлов рабочего дерева сюда не входит: о ней знает тот, кто за ним следит. */
  onChange(repo: string, listener: () => void): Subscription;
  /** С версии 1.1: корень рабочего дерева, которому принадлежит каталог; не репозиторий - `null`. */
  root?(dir: string): Promise<string | null>;
  /** С версии 1.1: имя ветки; голова отсоединена - `HEAD` (как у `rev-parse --abbrev-ref`); репозитория или коммитов нет - `null`. */
  branch?(root: string): Promise<string | null>;
  /** С версии 1.1: текст файла в HEAD его репозитория; нет репозитория или файла в HEAD, файл двоичный или больше 5 МиБ - `null`. */
  headContent?(file: string): Promise<string | null>;
  /** С версии 1.1: ветки репозитория; `root` должен быть репозиторием проекта (`cyborg.projects`), иначе отказ. Не репозиторий - пустые списки. */
  branches?(root: string): Promise<GitBranches>;
  /**
   * С версии 1.1: меняет ветку командой `git switch` по имени из `branches`. Отказ словами в `error`: в конфиге репозитория есть `filter.*`,
   * докачка partial clone или команда из конфига, в репозитории работает сессия (`cyborg.sessions.uses`), git не смог. Незакоммиченные правки git переносит сам или отказывает.
   * `root` не репозиторий проекта или `branch` не строка - исключение.
   */
  switch?(root: string, branch: string): Promise<GitSwitchResult>;
  /** С версии 1.1: адреса всех fetch-remote репозитория; не репозиторий или нет remote - пусто. */
  remotes?(root: string): Promise<string[]>;
  /** С версии 1.1: файлы под `root` относительно него, без игнорируемых `.gitignore`; `root` не в git - `null`. */
  files?(root: string): Promise<string[] | null>;
  /** С версии 1.2: поиск по содержимому файлов корня (отслеживаемые и новые без игнорируемых, вне репозитория - каталог целиком). Срок 15 с, вывод до 16 МиБ; отмена убивает процесс git. */
  grep?(root: string, request: GitGrepRequest, signal?: AbortSignal): Promise<GitGrepReply>;
  /** С версии 1.2: строки `+` и `-` рабочего дерева и индекса против HEAD (clean-фильтры, внешний diff и textconv репозитория не запускаются) и список новых файлов; отмена убивает процесс git. */
  changes?(root: string, signal?: AbortSignal): Promise<GitChanges>;
}

/** Ветки репозитория: текущая, локальные (свежие первыми) и ветки remote без локальной копии (без имени remote). */
export interface GitBranches {
  /** Текущая ветка; голова отсоединена или репозитория нет - `null`. */
  readonly current: string | null;
  readonly local: readonly string[];
  /** `git switch` по такому имени заведёт локальную ветку с отслеживанием. */
  readonly remote: readonly string[];
}

/** Итог смены ветки: пустой объект, когда ветка сменилась, или отказ словами. */
export interface GitSwitchResult {
  readonly error?: string;
}

/** Запрос поиска по содержимому: подстрока или выражение PCRE (`regex`). */
export interface GitGrepRequest {
  readonly query: string;
  readonly regex: boolean;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
}

/** Совпавшая строка: файл относительно корня, номер строки рабочего файла, текст (до 1000 знаков). */
export interface GitGrepHit {
  readonly rel: string;
  readonly line: number;
  readonly text: string;
}

export interface GitGrepReply {
  /** Не больше 500 совпадений. */
  readonly hits: readonly GitGrepHit[];
  /** Совпадений больше показанных или вывод git оборван пределом. */
  readonly truncated: boolean;
  /** Причина, по которой поиска нет (негодное выражение, git без PCRE, срок). */
  readonly error?: string;
}

/** Строка `+` или `-` изменений: у `+` номер - строка рабочего файла, у `-` - место удаления в нём. */
export interface GitChangedLine {
  readonly rel: string;
  readonly line: number;
  readonly sign: '+' | '-';
  readonly text: string;
}

export interface GitChanges {
  readonly lines: readonly GitChangedLine[];
  /** Новые неигнорируемые файлы (первые 300): их строки читает потребитель. */
  readonly untracked: readonly string[];
  /** Вывод `git diff` оборван пределом. */
  readonly truncated: boolean;
  /** Причина, по которой изменений нет: не репозиторий, нет коммита HEAD, срок. */
  readonly error?: string;
}
