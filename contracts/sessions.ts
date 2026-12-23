import type { Subscription } from './index.ts';

/**
 * `cyborg.sessions` 1, кратность one, поставщик `sessions`: реестр сессий агентов.
 * Всё, кроме `onChange`, добавлено минорными версиями и необязательно: потребитель проверяет, что член есть. Новый вариант `SessionChange` - тоже минорная версия, потребитель пропускает незнакомый.
 * Поставщик вправе открыть члены, действующие в сессии агента (`create`, `send`, `paste`, `adoptRemote`), только плагинам поставки (`provides.<контракт>.bundledOnly`): остальным - `PermissionDenied`.
 */
export interface Sessions {
  /** Изменения всех сессий с момента подписки; прошлое не повторяется. Слушатель, бросивший исключение, соседям не мешает. */
  onChange(listener: (event: SessionEvent) => void): Subscription;
  /**
   * С версии 1.1: открыть вкладку сессии в окне, то есть сделать её документ активным (`ctx.documents.reveal` поставщика). Окно из фона не поднимает.
   * Вкладка вышедшей сессии остаётся и открывается тоже. Сессии нет (не этого запуска или вкладку закрыл человек) - отказ с понятным текстом.
   * Поставщик 1.0 члена не даёт: потребитель проверяет, что он есть.
   */
  reveal?(sessionId: string): Promise<void>;
  /**
   * С версии 1.4: все вкладки сессий этого запуска, в порядке открытия: `id`, `title`, `cwd` и, для удалённой сессии на SSH-хосте, `remote`.
   * Вкладка вышедшей сессии остаётся в списке, пока её не закрыл человек. Потребитель не выводит `resumeId` и клоны из путей хоста: их отдаёт поставщик.
   * Поставщик 1.3 и старше члена не даёт: потребитель проверяет, что он есть.
   */
  list?(): Promise<SessionInfo[]>;
  /**
   * С версии 1.4: id сессии, чью вкладку человек выбрал последней; `null` - вкладок нет. Выбор другого документа (просмотр файла) активную сессию не сбрасывает:
   * дерево и поиск остаются на прежней сессии. Закрытие активной вкладки переводит на ту, которую окно показало следом, а если её нет, даёт `null`.
   */
  active?(): Promise<string | null>;
  /**
   * С версии 1.4: смена активной вкладки (см. `active`) с момента подписки; прошлое не повторяется, одинаковое значение подряд не приходит.
   * Слушатель получает id новой активной сессии или `null`; описание сессии - в `list`.
   * Слушатель, бросивший исключение, соседям не мешает.
   */
  onActive?(listener: (sessionId: string | null) => void): Subscription;
  /** С версии 1.2: открывает сессию агента. Каталог вне репозиториев проектов, агент, которого нет или который не найден, и негодный `resumeId` - отказ с понятным текстом. */
  create?(request: SessionCreateRequest): Promise<SessionHandle>;
  /** С версии 1.2: ввод в сессию как с клавиатуры: текст идёт в pty без обёртки, перевод строки в нём - нажатие Enter. Не больше 1 МиБ; сессии нет или она вышла - отказ. */
  send?(sessionId: string, text: string): Promise<void>;
  /** С версии 1.2: вставка текста в строку ввода агента (bracketed paste) без Enter, если не просили `submit`. Управляющие символы из текста убираются: ESC закрыл бы вставку. */
  paste?(sessionId: string, text: string, options?: PasteOptions): Promise<void>;
  /** С версии 1.2: метки сессии; сессии нет (не этого запуска) - `null`. */
  labels?(sessionId: string): Promise<SessionLabels | null>;
  /**
   * С версии 1.2: меняет метки и возвращает итог. Метки живут только в памяти поставщика и на диск не пишутся.
   * Привязку к тому же объекту, которую держала другая сессия, эта забирает себе: объект трекера - у одной сессии. Сессии нет - отказ.
   */
  setLabels?(sessionId: string, patch: SessionLabelsPatch): Promise<SessionLabels>;
  /** С версии 1.2: живая сессия, привязанная к объекту трекера; нет такой или она вышла - `null`: привязка выходом снимается. */
  find?(kind: SessionBindingKind, key: string): Promise<string | null>;
  /** С версии 1.2: идёт ли живая сессия, запущенная с каталогом `root` (рабочим или из `addDirs`): git не меняет ветку под работающей сессией. Переход сессии в worktree после запуска не считается. */
  uses?(root: string): Promise<boolean>;
  /**
   * С версии 1.3: привязывает удалённую сессию к вкладке. Вызывается из `launch` поставщика `cyborg.agent` для сессии `sessionId` (id запуска), которой уже выдан токен.
   * Негодный токен или сессия без выданного токена - отказ. Привязка живёт, пока жива сессия: выход процесса и закрытие вкладки отзывают токен.
   */
  adoptRemote?(sessionId: string, remote: RemoteSessionBinding): Promise<void>;
}

/** Привязка сессии к задаче или MR трекера (метка сессии). */
export interface SessionBinding {
  /** Ключ объекта в трекере (номер задачи или MR, ключ Jira); трекер сам делает его уникальным в разрезе проекта. Вместе с видом называет объект: одна сессия на объект. */
  readonly key: string;
  /** Название для заголовка вкладки. */
  readonly title: string;
  /** Статус для заголовка; обновляет трекер. */
  readonly status?: string;
  /** Ссылка на объект в трекере. */
  readonly url?: string;
}

/** Виды привязки: задача и MR. */
export type SessionBindingKind = 'task' | 'mr';

/** Метки сессии; новое поле меток - минорная версия, потребитель пропускает незнакомое. */
export interface SessionLabels {
  readonly task?: SessionBinding;
  readonly mr?: SessionBinding;
}

/** Правка меток: поле со значением ставит привязку, `null` снимает её, не названное - не трогает. */
export type SessionLabelsPatch = Readonly<Partial<Record<SessionBindingKind, SessionBinding | null>>>;

/** Что нужно, чтобы открыть сессию (`Sessions.create`). Каталоги поставщик проверяет по репозиториям проектов (`cyborg.projects`). */
export interface SessionCreateRequest {
  /** Рабочий каталог: репозиторий одного из проектов. */
  readonly cwd: string;
  /** Дополнительные каталоги: тоже репозитории проектов. */
  readonly addDirs?: readonly string[];
  /** Первый запрос человека; пустой - сессия ждёт ввода. */
  readonly prompt?: string;
  /** Плагин-агент (`id` поставщика `cyborg.agent`); не назван - первый найденный по порядку id. */
  readonly agent?: string;
  /** Продолжить прошлую сессию агента (`id` из `history`). */
  readonly resumeId?: string;
  /** Метки с самого начала: вкладка получает заголовок без гонки с `setLabels`. */
  readonly labels?: SessionLabels;
}

/** Открытая сессия. */
export interface SessionHandle {
  /** Устойчивый id сессии у `sessions`, тот же, что `SessionEvent.sessionId`. */
  readonly sessionId: string;
  /** Подпись для человека (заголовок вкладки). */
  readonly title: string;
}

/** Параметры `Sessions.paste`. */
export interface PasteOptions {
  /** После вставки отправить Enter отдельной записью. */
  readonly submit?: boolean;
}

/** Удалённая сессия на SSH-хосте, которую `Sessions.adoptRemote` привязывает к вкладке. */
export interface RemoteSessionBinding {
  /** Алиас хоста из `~/.ssh/config`. */
  readonly host: string;
  /** Идентификатор сессии на хосте (UUID демона). */
  readonly sid: string;
  /** Токен MCP, который демон хоста записал в конфиг сессии: сервер `sessions` принимает его вместо выданного. 43 знака base64url. */
  readonly token: string;
  /** С версии 1.4: каталоги клонов на хосте (абсолютные, рабочий первым): `sessions` отдаёт их в `SessionInfo.remote.roots`. */
  readonly roots?: readonly string[];
}

/** Вкладка сессии в `Sessions.list`. */
export interface SessionInfo {
  /** Устойчивый id сессии у `sessions`: тот же, что `SessionEvent.sessionId` и `LaunchRequest.sessionId`. */
  readonly id: string;
  /** Подпись сессии для человека (заголовок вкладки). */
  readonly title: string;
  /** Рабочий каталог сессии; у удалённой сессии - путь на хосте. */
  readonly cwd: string;
  /** Есть только у сессии на SSH-хосте. */
  readonly remote?: RemoteSessionInfo;
}

/** Где идёт удалённая сессия: по этому описанию плагин читает и ищет в её клонах командами плагина удалённых сессий, не разбирая пути хоста. */
export interface RemoteSessionInfo {
  /** Идентификатор сессии на хосте (UUID демона): `LaunchRequest.resumeId` и первый аргумент команд работы с хостом. */
  readonly resumeId: string;
  /** Каталоги клонов на хосте (абсолютные пути); выбранный первым - рабочий. Пока клоны не известны - пусто. */
  readonly roots: readonly string[];
}

export interface SessionEvent {
  /** Устойчивый id сессии у `sessions`: тот же, что `LaunchRequest.sessionId`. */
  readonly sessionId: string;
  /** Подпись сессии для человека (уведомление, список). */
  readonly title: string;
  readonly change: SessionChange;
}

export type SessionChange =
  /** Рабочий каталог сессии изменился. */
  | { readonly type: 'cwd'; readonly cwd: string }
  /** Агент работает или человек отправил запрос: сессия снова занята, прежнее ожидание снято. */
  | { readonly type: 'activity'; readonly tool?: string }
  /** Агент стоит на вопросе, разрешении или лимите либо закончил ход и молчит; `reason` зависит только от рода ожидания. */
  | { readonly type: 'waiting'; readonly reason: string }
  /** Процесс сессии завершился. */
  | { readonly type: 'exit'; readonly code: number };
