import type { PtyExit } from './os.ts';
import type { Subscription } from './index.ts';

/** `cyborg.agent` 1, кратность many (ADR-CH-0004): поставщик описывает запуск и переводит следы агента в события, pty держит потребитель. */
export interface Agent {
  /** Факты, а не обещания: потребитель не зовёт того, чего нет в `capabilities`. */
  facts(): Promise<AgentFacts>;
  launch(request: LaunchRequest): Promise<LaunchSpec>;
  /** События сессии с момента подписки; у агента без следов подписка молчит. */
  watch(sessionId: string, listener: (event: AgentEvent) => void): Subscription;
  /** Процесс сессии завершился: поставщик убирает свои файлы и называет причину по коду выхода, без разбора текста. */
  ended(sessionId: string, exit: PtyExit): Promise<RecoveryHint | null>;
  /** Прошлые сессии в каталоге; без `capabilities.history` - пусто. */
  history(cwd: string): Promise<HistoryEntry[]>;
  /**
   * С версии 1.2, при `capabilities.input`: примет ли строка ввода агента текст и Enter сейчас. `true` - они не попадут в диалог разрешения, вопрос или меню:
   * ход закончен (в том числе агент ждёт фоновую задачу) либо идёт, но без открытых вызовов инструментов, включая вызовы субагентов.
   * Ответ - по всем следам, записанным к моменту вызова: потребитель спрашивает перед вставкой и ещё раз перед Enter. Неизвестная, не начавшаяся и завершённая сессия - `false`.
   * Отказ в разрешении и Esc часто не дают события конца вызова: такой вызов не держит ввод вечно - поставщик снимает его самое позднее концом ближайшего хода или когда агент сообщил о простое.
   * Гарантия не абсолютна: запоздавший след фонового агента поставщик увидит только после его записи.
   */
  acceptsInput?(sessionId: string): Promise<boolean>;
  /** С версии 1.2, при `capabilities.input`: то же значение сразу после подписки и каждая его смена. */
  onInput?(sessionId: string, listener: (accepts: boolean) => void): Subscription;
}

export interface AgentFacts {
  readonly id: string;
  readonly title: string;
  /** Программа агента найдена там, где её запустит `launch`. */
  readonly found: boolean;
  readonly version?: string;
  readonly capabilities: {
    readonly resume: boolean;
    readonly history: boolean;
    /** Агент сообщает о себе через `watch`, а не только выводом в терминал. */
    readonly events: boolean;
    /** С версии 1.1: значения, которые поставщик принимает в `LaunchRequest.model`. Нет поля или список пуст - выбора модели у поставщика нет, потребитель её не передаёт и отказывает просящему понятным текстом. */
    readonly models?: readonly string[];
    /** С версии 1.1: значения, которые поставщик принимает в `LaunchRequest.effort`, от меньшего к большему; нет поля или список пуст - выбора нет. */
    readonly efforts?: readonly string[];
    /** С версии 1.2: поставщик отвечает `acceptsInput` и `onInput`. Нет - потребитель знает только `turnEnd` и `waiting` и пишет в сессию между ходами. */
    readonly input?: boolean;
  };
}

export interface LaunchRequest {
  /** Устойчивый id сессии у потребителя: им поставщик называет свои файлы, он же приходит в `watch` и `ended`. */
  readonly sessionId: string;
  readonly cwd: string;
  readonly extraDirs?: readonly string[];
  /** Первый запрос человека. */
  readonly prompt?: string;
  /** id прошлой сессии из `history`. */
  readonly resumeId?: string;
  /** С версии 1.1: модель агента из `capabilities.models`; без поля - выбор самого агента. Значение вне списка поставщик отвергает ошибкой, а не запускает молча на другой. */
  readonly model?: string;
  /** С версии 1.1: уровень усилия из `capabilities.efforts`; правила те же, что у `model`. */
  readonly effort?: string;
  /** Дополнения потребителя к системному промпту: изоляция, кнопки. */
  readonly promptFragments?: readonly string[];
  /** Инструменты плагинов для этой сессии; агент без MCP их пропускает. */
  readonly tools?: AgentToolsEndpoint;
}

/** Сервер MCP (Streamable HTTP) потребителя: токен называет сессию, поэтому он у каждой свой и в argv не идёт. */
export interface AgentToolsEndpoint {
  readonly url: string;
  readonly token: string;
}

/** `cyborg.agent-tool` 1, кратность many: инструменты, которые агент зовёт по MCP; сервер держит потребитель `cyborg.agent`. */
export interface AgentTool {
  /**
   * С версии 1.1 потребитель называет сессию, и поставщик может отдать разным сессиям разный набор. Потребитель спрашивает список на каждом `tools/list` и `tools/call`
   * и зовёт только то, что в нём есть. Потребитель 1.0 аргумента не передаёт: инструмент, предназначенный отдельным сессиям, поставщик тогда не отдаёт.
   * Поставщик 1.0 аргумент не читает и отдаёт один набор всем.
   */
  tools(session?: AgentToolSession): readonly AgentToolSpec[] | Promise<readonly AgentToolSpec[]>;
  call(name: string, input: unknown, session: AgentToolSession): Promise<AgentToolResult>;
}

export interface AgentToolSpec {
  /** `[A-Za-z0-9_-]`, до 64 знаков; повтор у другого поставщика отброшен - первым идёт меньший id плагина. */
  readonly name: string;
  readonly description: string;
  /** JSON Schema аргумента, `type: "object"`; проверяет его поставщик. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface AgentToolSession {
  /** `LaunchRequest.sessionId` сессии, чей агент позвал. */
  readonly sessionId: string;
}

export interface AgentToolResult {
  /** Ответ агенту. */
  readonly text: string;
  readonly isError?: boolean;
  /** Действия, которые инструмент предлагает человеку в этой сессии; следующий запрос человека их снимает. */
  readonly actions?: readonly SessionAction[];
}

/** Кнопка: `text` уходит в сессию; `submit` - сразу с Enter, если агент ждёт новой реплики, иначе в строку ввода. */
export interface SessionAction {
  readonly label: string;
  readonly text: string;
  readonly submit?: boolean;
}

/** Готовый вход `ctx.os.pty.spawn`; `program` бывает `$SHELL` - оболочка входа, путь подставит ядро. */
export interface LaunchSpec {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export type AgentEvent =
  | { readonly type: 'cwd'; readonly cwd: string }
  /** Сессия агента началась или сменилась; `launch({ resumeId })` её продолжит. */
  | { readonly type: 'session'; readonly resumeId: string }
  /** Агент работает; `tool` - инструмент, если известен. */
  | { readonly type: 'activity'; readonly tool?: string }
  /**
   * Человек отправил запрос: прошлые предложения агента больше не к месту. С версии 1.2 `text` - начало запроса, не длиннее 2000 знаков;
   * у части агентов такое событие даёт и фоновая задача. Ядро этот текст в журнал и трассу не пишет; хранить его на диске потребитель не должен.
   */
  | { readonly type: 'prompt'; readonly text?: string }
  /** Ход закончен; `background` - агент проснётся сам (фоновая задача, расписание). */
  | { readonly type: 'turnEnd'; readonly text?: string; readonly background: boolean }
  /** Агент стоит на вопросе, разрешении или лимите; текст зависит только от рода ожидания. */
  | { readonly type: 'waiting'; readonly reason: string };

export interface RecoveryHint {
  readonly kind: 'notFound' | 'authRequired' | 'rateLimited' | 'resumeFailed';
  readonly message: string;
}

export interface HistoryEntry {
  readonly id: string;
  readonly cwd: string;
  readonly title: string;
  /** Последняя запись журнала, мс. */
  readonly updated: number;
}
