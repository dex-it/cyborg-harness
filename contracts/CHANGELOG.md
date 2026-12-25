# Журнал изменений @cyborg-harness/contracts

Формат - [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/), версии - [semver](https://semver.org/lang/ru/) по правилам из [README](README.md#установка-и-версии). Запись обязательна в каждом изменении, которое меняет `api-snapshot.txt`.

## Правило записи

- Каждое изменение карты `Contracts`, `PluginContext`, `UiContext`, `PluginPermissions` или другого экспортируемого типа - строка в разделе `Unreleased` в том же PR.
- Строка начинается с затронутого имени в обратных кавычках и называет, что повышает версию: `[major]`, `[minor]` или `[patch]`.
- Для контракта (`cyborg.agent`) добавляется его мажорная версия: `cyborg.agent` v1.
- При выпуске `Unreleased` переименовывается в номер версии и дату (`## 1.1.0 - 2026-12-01`), версия в `package.json` и в `api-snapshot.txt` повышается тем же коммитом.

## Unreleased

- `UiContext.drag.startPath?(path)` [minor]: перетаскивание строки пути внутри окна, файл системе не отдаётся; приёмник получает обычные события перетаскивания с типом `application/x-cyborg-path` или берёт путь `drag.drop()`. Путь может уже не быть на диске (удалённый в git). На ядре старше rc.18 члена нет.
- `PluginOs.shell.openPath` [patch]: в области записи открывается и обычный каталог (файловым менеджером); каталог, похожий на пакет (расширение в имени, `Contents` или `Info.plist` внутри), не открывается, а показывается в родительском - и вне областей записи тоже.

- `manifest.schema.json` [patch]: схема манифеста плагина (JSON Schema draft-07) входит в пакет и адресуется из манифеста автора через `$schema` (`./node_modules/@cyborg-harness/contracts/manifest.schema.json`, экспорт `@cyborg-harness/contracts/manifest.schema.json`). Объявления типов не менялись, снимок `api-snapshot.txt` тот же; поля схемы сверяет с `core/src/manifest.ts` тест `core/test/manifest-schema.test.ts` (P-04).
- Описания (TSDoc) добавлены каждому публичному члену `PluginContext`, `UiContext`, `PluginOs` и связанных типов; из них собирается справочник `docs/guide/reference/ctx-api.md` (P-04). Объявления не менялись.

## 1.0.0-rc.17 - 2026-12-23

Кандидат ([#256](https://github.com/dex-it/cyborg-harness/issues/256) - [#259](https://github.com/dex-it/cyborg-harness/issues/259), [#276](https://github.com/dex-it/cyborg-harness/issues/276)): API не заморожен, каждое изменение формы - новый кандидат. Построен на rc.16.

### Добавлено
- `cyborg.projects` v1 [minor]: `Projects`, `ProjectInfo`, `ProjectsChange`, `ProjectRoot`, `RootsRequest`, `ProjectFile`, `ProjectFilePatch`; с 1.1 необязательные `mainRepo`, `markedRepo`, `projectFile`, `writeProjectFile`.
- `cyborg.project-settings` v1 [minor]: `ProjectSettings`, `SettingsSection`, `SettingsField`, `SettingsValues`; с 1.1 необязательный `fileFields`.
- `cyborg.editor` v1 [minor]: `Editor`, `EditRequest`, `EditResult`.
- `cyborg.sessions` v1 [minor]: необязательные `create`, `send`, `paste`, `labels`, `setLabels`, `find`, `uses` (1.2) и `adoptRemote` (1.3); `SessionCreateRequest`, `SessionHandle`, `PasteOptions`, `SessionBinding`, `SessionLabels`, `RemoteSessionBinding`.
- `cyborg.git` v1 [minor]: необязательные `root`, `branch`, `headContent`, `branches`, `switch`, `remotes`, `files` (1.1), `grep`, `changes` (1.2) и их типы.
- `SessionPrompt.order?: number` [minor]: порядок фрагментов промпта; без поля 1000, при равных - по id поставщика.
- `ProgramRule.inherit?: readonly string[]` [minor], только у `process`: программа получает названные переменные окружения приложения, плагину их значения не отдаются и из вывода и журнала вычёркиваются. Ядро старше rc.17 поле молча пропускает.
- `manifest.schema.json` [minor]: `inherit` у правила `process`; `provides.<контракт>.bundledOnly` - члены только для плагинов поставки (`PermissionDenied` остальным). Ядро старше rc.17 манифест с `bundledOnly` отвергает.

## 1.0.0-rc.16 - 2026-12-23

Кандидат (пробелы ядра, из-за которых плагины не повторяют ai-cyborg, [cyborg-plugins#5](https://github.com/dex-it/cyborg-plugins/issues/5)): API не заморожен, каждое изменение формы - новый кандидат. Построен на rc.15.

### Добавлено
- `OsFs.writeText` и `OsFs.mkdir`: необязательный `FsCreateOptions { private?: boolean }` [minor] - файл только владельцу (0600), новые каталоги 0700, существующий каталог сужается; расширить режим нельзя. Ядро старше rc.16 признак молча пропускает.
- `PluginWindow.setRunning(count)` [minor]: идущая работа плагина; перед закрытием окна, выходом и сменой воркспейса ядро спрашивает «Фоновых команд: N».
- `ViewDrag.pathForFile(file)` [minor]: путь файла ОС, брошенного на вид; доступа к файлу не даёт.
- `ModalResize.width?` [minor]: ширина области вида модального окна; прежнее ядро поле отвергает.
- Манифест: право `fs.read.protected` [minor] - плагин поставки читает `.mcp.json`, `~/.claude.json` и `.claude/settings*.json` по путям из `fs.read`, без записи; ядро старше rc.16 такой манифест не принимает.
- Манифест `fs.read`: область `workspace.worktrees` [minor] - связанные рабочие деревья git репозиториев воркспейса, только чтение и `cwd`; ядро старше rc.16 такой манифест не принимает.

### Изменено
- `ViewDrag.start` [поведение]: абсолютный путь проходит по праву `fs.read` плагина вида (раньше отвергался); каталог - только у плагина поставки. Путь от корня приложения теперь тоже требует `fs.read`: плагину без права перетаскивание отказывает.
- Права на `~/.claude` и `~/.claude.json` [поведение] действуют и в `CLAUDE_CONFIG_DIR` приложения, вместе с защитой конфигурации агента.

## 1.0.0-rc.15 - 2026-12-07

Кандидат ([#294](https://github.com/dex-it/cyborg-harness/issues/294), источник - хабы магазинов, [cyborg-plugins#34](https://github.com/dex-it/cyborg-plugins/issues/34)): API не заморожен, каждое изменение формы - новый кандидат. Построен на rc.14.

### Добавлено
- `HttpRequest.publicOnly?: boolean` [minor]: запрос идёт только на публичные адреса, и у хоста из `config:<поле>`, IP-адреса или `localhost` в праве. Адрес соединения проверяется на том же разрешении имени, которым оно открывается; локальный, частный или служебный - `PermissionDenied` и запись `denied`. Прав не добавляет. Без поля поведение прежнее. Ядро старше rc.15 поле молча пропускает: проверки там нет.

## 1.0.0-rc.14 - 2026-12-07

Кандидат (разрешил владелец 2026-12-07, источник - редактор глобальных инструкций, [cyborg-plugins#126](https://github.com/dex-it/cyborg-plugins/issues/126)): API не заморожен, каждое изменение формы - новый кандидат. Построен на rc.13.

### Изменено
- `OsFs.writeText` [поведение]: приложение может открыть запись одного защищённого файла с подтверждением человека на каждую запись (`OsEnvironment.confirmedWrite` ядра; `electronOs` даёт `~/.claude/CLAUDE.md`). Плагину нужно `fs.write: ["~/.claude/CLAUDE.md"]`; форма членов не менялась. Отказ человека и символьная ссылка на пути - `PermissionDenied`, нет окна - `Unavailable`, текст больше 128 КиБ - `Invalid`. Остальная конфигурация агента закрыта, как была (FR-CH-3031).

### Исправлено
- `process.run`: программа, вышедшая не читая ввод, больше не роняет процесс ядра (`EPIPE` на её stdin гасится); итог - код выхода и вывод, как обычно.

## 1.0.0-rc.13 - 2026-12-07

Кандидат ([#289](https://github.com/dex-it/cyborg-harness/issues/289), [#284](https://github.com/dex-it/cyborg-harness/issues/284), источник - меню строки дерева и вкладки дочерних сессий, [cyborg-plugins#108](https://github.com/dex-it/cyborg-plugins/issues/108), [cyborg-plugins#124](https://github.com/dex-it/cyborg-plugins/issues/124)): API не заморожен, каждое изменение формы - новый кандидат. Построен на rc.12.

### Добавлено
- `OsFs.trash(path: string): Promise<void>` [minor]: файл или каталог в корзину системы по праву `fs.write`. Ссылка уходит сама; путь через ссылку наружу области, корень области, `.git` и защищённые пути - `PermissionDenied`; нет пути - `NotFound`; нет корзины - `Unavailable`, удаления вместо неё нет. Приложение даёт `OsEnvironment.shell.trashItem`. На ядре старше rc.13 проверять `typeof ctx.os.fs.trash === 'function'`.
- `DocumentInit.after?: string` [minor]: вкладка встаёт сразу после своего документа с этим id, без него - в конец; порядок переживает перезапуск, выбранная вкладка не меняется. Ядро старше rc.13 отвергает незнакомое поле (`Invalid`).
- Системного контекстного меню ядро не даёт: меню строки рисует вид ([#289](https://github.com/dex-it/cyborg-harness/issues/289)). Поведение ссылок на названных в праве путях записано решением ([#286](https://github.com/dex-it/cyborg-harness/issues/286)), код не менялся.

## 1.0.0-rc.12 - 2026-12-07

Кандидат ([#282](https://github.com/dex-it/cyborg-harness/issues/282), источник - доставка сообщений между сессиями, [cyborg-plugins#115](https://github.com/dex-it/cyborg-plugins/issues/115)): API не заморожен, каждое изменение формы - новый кандидат. Построен на rc.11. API плагина (`ctx`, манифест) не менялся.

### Добавлено
- `cyborg.agent` v1, версия контракта 1.2 [minor]: необязательные `Agent.acceptsInput(sessionId): Promise<boolean>`, `Agent.onInput(sessionId, listener): Subscription` и `AgentFacts.capabilities.input`. Форма - готовый признак «ввод принимается» от поставщика, а не события начала и конца вызова: какие вызовы держат ввод (контейнеры, субагенты, отказ и Esc без события конца), знает только поставщик. Поставщик прежней версии принимается новым потребителем (`capabilities.input` нет), новый работает с прежним (члены не зовутся).
- `cyborg.agent` v1: необязательный `text` у события `prompt` (начало запроса, до 2000 знаков). Ядро не пишет его в трассу и с `--trace-args`.
- `agentContractSuite` получил проверку ввода.

## 1.0.0-rc.11 - 2026-12-07

Кандидат ([#288](https://github.com/dex-it/cyborg-harness/issues/288), источник - фича «Управляемое окружение» ai-cyborg, [cyborg-plugins#111](https://github.com/dex-it/cyborg-plugins/issues/111)): API не заморожен, каждое изменение формы - новый кандидат. Построен на rc.10.

### Добавлено
- `PluginPermissions['env.layer']`, `PluginOs.envLayer?: OsEnvLayer` (`set(layer: EnvLayer): Promise<void>`, `names(): Promise<string[]>`) [minor]: слой переменных окружения, который ядро накладывает на `process.run`, `process.spawn`, `pty.spawn`, `shell.openPath`, `shell.openExternal` и `env.get` всех плагинов. Порядок: окружение приложения, слой (`unset`, затем `set`), `env` вызова. `set` заменяет слой целиком; пока владелец не вызвал его после активации, запуски других плагинов ждут (до 5 минут). Свои программы (`process`) владелец получает со всем окружением приложения. Право - только у плагинов поставки и без `requires`, `optional`, `activation: "lazy"`; такой плагин активируется раньше остальных. Значения не пишутся на диск, в журнал и трассу. Без права члена нет; на ядре старше rc.11 - тоже.
- Открытие адреса и файла при непустом слое идёт `xdg-open` или `open` с этим окружением; уже запущенный обработчик (браузер) и приложение, запущенное LaunchServices на macOS, окружения не получают.

## 1.0.0-rc.10 - 2026-12-07

Кандидат ([#283](https://github.com/dex-it/cyborg-harness/issues/283), [#290](https://github.com/dex-it/cyborg-harness/issues/290), источник - перенос доработок ai-cyborg, [cyborg-plugins#5](https://github.com/dex-it/cyborg-plugins/issues/5)): API не заморожен, каждое изменение формы - новый кандидат. Построен на rc.9. API плагина (`ctx`, манифест) не менялся, эталон `core/test/api-snapshot/1.0.0.txt` тот же.

### Добавлено
- `cyborg.agent` v1, версия контракта 1.1 [minor]: необязательные `LaunchRequest.model`, `LaunchRequest.effort` и списки допустимых значений `AgentFacts.capabilities.models`, `capabilities.efforts`. Нет списка - выбора у поставщика нет: потребитель поле не передаёт и отказывает просящему. Поставщик 1.0 принимается новым потребителем, поставщик 1.1 работает с прежним. `agentContractSuite` получил проверку «каждое объявленное значение запускается в пределах права launch».
- `cyborg.agent-tool` v1, версия контракта 1.1 [minor]: `AgentTool.tools(session?: AgentToolSession)`. Потребитель называет сессию на каждом `tools/list` и `tools/call`; поставщик с `tools()` без аргумента принимается.
- Где объявляются типы остальных контрактов тех же доработок (действия дерева, кнопки запуска, значок проекта, окно терминала, окружение) - [README](README.md#где-объявляется-тип-нового-контракта).

## 1.0.0-rc.9 - 2026-12-01

Кандидат ([#277](https://github.com/dex-it/cyborg-harness/issues/277), источник - [cyborg-plugins#26](https://github.com/dex-it/cyborg-plugins/issues/26), кнопка «К #N в списке» плагина `trackers`): API не заморожен, каждое изменение формы - новый кандидат. Построен на rc.8. Решение владельца принято 2026-12-01: показывается область вида только своего плагина, имя проверяет ядро, без области - молча ничего, окно из фона не поднимается.

### Добавлено
- `PluginViews.reveal(view: string): Promise<void>` [minor]: `ctx.views.reveal(view)` - просьба окну показать область вида этого плагина (выбрать вкладку или панель, где вид стоит). Вид другого плагина, неизвестный, модальный (`area: "modal"`) и экран замка - `Invalid`; под замком окна другого плагина - `Unavailable`; права не нужно. Просьба не схлопывается, как у `ctx.documents.reveal`; приложение без такой области молча ничего не делает; окно из фона и свёрнутого не поднимается. Приложение получает её в `LoadOptions.onViewReveal(pluginId, view)`. Член у объекта, который строит ядро: плагин, собранный под rc.8, работает как раньше; на ядре старше rc.9 `ctx.views.reveal` будет `undefined` (проверять `typeof ctx.views.reveal === 'function'`).

## 1.0.0-rc.8 - 2026-12-01

Кандидат ([#260](https://github.com/dex-it/cyborg-harness/issues/260), источник - [cyborg-plugins#82](https://github.com/dex-it/cyborg-plugins/issues/82), долгоживущий `ssh` плагина `remote-sessions`): API не заморожен, каждое изменение формы - новый кандидат. Построен на rc.7. Решение владельца вместо `needs-design` принято 2026-12-01: новый член, без `persist`.

### Добавлено
- `PluginOs.process.spawn(program: string, args: readonly string[], options?: SpawnOptions): Promise<SpawnedProcess>` [minor]: долгоживущий процесс со стримингом stdin и stdout без оболочки. Те же правила `process` манифеста, что у `run` (закреплённые аргументы, `deny`, `env`, `cwd` в области плагина), процесс считается в общий предел 16 программ, своя группа процессов гаснет при `kill`, отмене `options.signal`, выключении и выгрузке плагина (потомков не остаётся). Нового права нет. `persist` нет: процесс не переживает перезапуск хоста плагина, демон держит сессию сам, а `ssh` переподключает плагин.
- `SpawnedProcess`: `running`, `write(line)` (добавляет `\n`; очередь ввода до 1 МиБ, больше - вызов ждёт чтения программой (порядок сохраняется), не читает 30 с - процесс останавливается, `Unavailable`), `end()`, `onData(chunk: Uint8Array)` (куски до 64 КиБ), `onLine(line)` (по `\n` и `\r\n`, последняя недописанная строка - при выходе), отдельный `onStderr(text)`, `onExit({ code, signal })` (опоздавший подписчик вызывается сразу), `kill()` (`SIGTERM`, через 2 с `SIGKILL`). Вывод до подписки копится (stdout до 1 МиБ, stderr до 64 КиБ) и отдаётся в конце такта. Типы `SpawnOptions` (`cwd`, `env`, `signal`) и `SpawnExit`.
- Член у объекта, который строит ядро: плагин, собранный под rc.7, работает как раньше; на ядре старше rc.8 `ctx.os.process.spawn` будет `undefined` (проверять `typeof ctx.os.process.spawn === 'function'`).

## 1.0.0-rc.7 - 2026-11-30

Кандидат ([#261](https://github.com/dex-it/cyborg-harness/issues/261), источник - [cyborg-plugins#7](https://github.com/dex-it/cyborg-plugins/issues/7), голос `/voice` плагина `remote-sessions`): API не заморожен, каждое изменение формы - новый кандидат. Построен на rc.6.

### Добавлено
- `PluginPermissions['serve.socket']` и `PluginOs.socket?: { serve(handler: (connection: SocketConnection) => void | Promise<void>): Promise<SocketServer> }` [minor]: сервер сокета Unix в личном каталоге ядра (каталог `0700`, сокет `0600`, имя выбирает ядро); не больше 2 серверов и 8 соединений на плагин; выгрузка плагина закрывает серверы и удаляет файл. `SocketConnection`: `onData`, `onClose`, `write`, `end`, `destroy`, только байты (куски до 64 КиБ, непрочитанное клиентом больше 1 МиБ закрывает соединение). `SocketServer`: `path`, `dispose`. Члена у плагина без права нет: проверять `ctx.os.socket !== undefined`.
- `PluginPermissions['ui.microphone']`, `UiContext.microphone: ViewMicrophone` (`request(options?: { seconds?: number }): Promise<boolean>`, `release(): Promise<void>`, `onEnd(listener: (reason: MicrophoneEnd) => void): Disposable`) и тип `MicrophoneEnd` (`'expired' | 'hidden' | 'released' | 'unloaded'`) [minor]: микрофон кадра вида. Право лишь допускает просьбу; доступ открывает ответ человека в диалоге ядра, на 1..300 секунд (по умолчанию 60), для одного вида плагина; смена вкладки, срок и выгрузка закрывают его, и вид, не остановивший дорожки за 1,5 с, перезагружается. Звук на диск ядра не пишется, видео не пускается никогда. Новый член `UiContext`, который строит ядро: плагин, собранный под rc.5, работает как раньше, на ядре старше rc.7 `ctx.microphone` будет `undefined`.
- Поток звука «вид - главная часть» новых членов не требует: идёт `UiContext.channel.post` кусками до 64 КиБ (SAD 3.8, K-13).

## 1.0.0-rc.6 - 2026-11-30

Кандидат M-05d ([#268](https://github.com/dex-it/cyborg-harness/issues/268), источник - [cyborg-plugins#81](https://github.com/dex-it/cyborg-plugins/issues/81), хвост [M-05b](https://github.com/dex-it/cyborg-plugins/issues/67)): API не заморожен, каждое изменение формы - новый кандидат. Построен на rc.5.

### Добавлено
- `cyborg.sessions` v1, версия контракта 1.4 [minor]: необязательные члены `Sessions.list(): Promise<SessionInfo[]>`, `Sessions.active(): Promise<string | null>` и `Sessions.onActive(listener: (sessionId: string | null) => void): Subscription`; новые типы `SessionInfo` (`id`, `title`, `cwd`, необязательный `remote`) и `RemoteSessionInfo` (`resumeId`, `roots`). `list` отдаёт вкладки сессий в порядке открытия, `remote` есть только у сессии на SSH-хосте: `resumeId` (идентификатор сессии на хосте) и `roots` (каталоги клонов на хосте, выбранный первым - рабочий), поэтому плагины не выводят их из путей хоста. `active` - сессия, чью вкладку человек выбрал последней: выбор документа другого плагина её не сбрасывает, закрытие активной вкладки переводит на следующую или даёт `null`; `onActive` сообщает о смене, подряд одинаковое значение не приходит. Ключ карты прежний (`cyborg.sessions` 1), номера 1.2 и 1.3 уже заняты расширениями поставщика `sessions` в `@cyborg-plugins/contracts` (`SessionsV12`, `SessionsV13`, ждут [#257](https://github.com/dex-it/cyborg-harness/issues/257)), поэтому члены помечены «с версии 1.4»: поставщик 1.3 и старше их не даёт, потребитель проверяет, что член есть. API плагина (`ctx`, манифест) не менялся, эталон `core/test/api-snapshot/1.0.0.txt` тот же.

## 1.0.0-rc.5 - 2026-11-30

Кандидат M-11 ([#270](https://github.com/dex-it/cyborg-harness/issues/270), источник - [cyborg-plugins#23](https://github.com/dex-it/cyborg-plugins/issues/23)): API не заморожен, каждое изменение формы - новый кандидат. Построен на rc.4.

### Добавлено
- `OsFs.readDataUrl(path: string, maxBytes?: number): Promise<string>` [minor]: картинка из области `fs.read` строкой `data:<тип>;base64,<байты>` для `<img>` вида (CSP вида пускает `img-src data:`). Отдельного права нет: то же `fs.read` и та же проверка пути, что у `readText`, вне области `PermissionDenied`; без права - только свои каталоги плагина. Тип по первым байтам из закрытого списка `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/svg+xml` (SVG - с корнем `<svg>`, только как изображение); остальное, пустой файл, каталог - `Invalid`. Предел размера `maxBytes` - целое от 1 байта до 4 МиБ, по умолчанию 1 МиБ, файл больше - `Invalid`. Новый член у типа, который создаёт ядро (`ctx.os.fs`): плагин, собранный под rc.4, работает как раньше, а на ядре старше rc.5 вызов даст `TypeError` (проверять `typeof ctx.os.fs.readDataUrl === 'function'`). Сообщение «главная часть - вид» по-прежнему до 64 КиБ: крупную картинку плагин отдаёт кусками. Контракты `cyborg.*` не менялись.

## 1.0.0-rc.4 - 2026-11-30

Кандидат M-11 ([#269](https://github.com/dex-it/cyborg-harness/issues/269), источник - [cyborg-plugins#23](https://github.com/dex-it/cyborg-plugins/issues/23)): API не заморожен, каждое изменение формы - новый кандидат. Построен на rc.3.

### Добавлено
- `PluginWindow.setUnsaved(count: number, detail?: string): Promise<void>` [minor]: плагин сообщает ядру число несохранённых правок; пока оно больше нуля, закрытие окна, выход и смена воркспейса останавливаются вопросом ядра «Файлов с несохранённой правкой: N» с кнопками «Закрыть» и «Отмена». Права не нужно; число - целое 0..10000, пояснение до 200 символов, иначе `Invalid`; ноль и выгрузка плагина снимают счёт. Новый член у типа, который создаёт ядро (`PluginContext.window`): плагин, собранный под rc.3, продолжает работать, а плагин, который вызывает метод, на ядре rc.3 получит `TypeError` (проверять `typeof ctx.window.setUnsaved === 'function'`, если нужна совместимость). Контракты `cyborg.*` не менялись.

## 1.0.0-rc.3 - 2026-11-12

Кандидат PL-10 ([#226](https://github.com/dex-it/cyborg-harness/issues/226)): API не заморожен (решение владельца 2026-11-11), каждое изменение формы - новый кандидат. Кандидат построен на rc.2 (K-34, [#225](https://github.com/dex-it/cyborg-harness/issues/225)); его запись выше.

### Добавлено
- `PluginPermissions.net` (запись `config:<поле>`) [minor]: значение поля config может быть списком строк, а не только строкой, - хабов трекера (свои GitLab и Jira) у человека бывает несколько, и одной строкой они не выражаются (D-00 строка 17). Каждая строка списка - адрес (`https://gitlab.corp:8443/api`) или `хост:порт`; не строки списка пропускаются; хост берётся только из слоя пользователя (ADR-CH-0015), как у строки. Запись `хост:порт` без схемы теперь тоже читается (прежний разбор давал пустой хост). Прежние плагины со строкой работают как раньше. Объявления типов не менялись (`net` остаётся `readonly string[]`), поэтому снимок `api-snapshot.txt` отличается только номером версии пакета в заголовке, а эталон `core/test/api-snapshot/1.0.0.txt` не менялся; описание (TSDoc) `net` и `OsNet.fetch` дополнено, справочник `ctx-api.md` пересобран. Плагин на более старом ядре (rc.2) список прочёл бы как отсутствие хоста и отказал в запросе (`PermissionDenied`), а не открыл лишнего: безопасная сторона.
- Правило частного адреса закреплено: хост из `config:<поле>`, названный человеком, получает loopback и частные сети (RFC 1918, ULA), запись с фиксированным именем в манифесте - нет (SAD 3.7, решение PL-10). Сужение без нового поля и без изменения деклараций: link-local (`169.254.0.0/16`, `fe80::/10`, в том числе IPv4 внутри IPv6 и литералы во всех записях числа) и известные адреса метаданных облака (`168.63.129.16`, `100.100.100.200`, `192.0.0.192`, `fd00:ec2::254`) ядро отвергает любому хосту, и названному человеком тоже (`PermissionDenied`, запись `denied`). Плагин, которому нужен был такой адрес по `config:<поле>`, теперь получает отказ; в стенде и поставке таких нет. Отдельный кандидат не заведён: кандидат rc.3 не слит и не выпущен, сужение входит в него.

## 1.0.0-rc.2 - 2026-11-12

Кандидат K-34 ([#225](https://github.com/dex-it/cyborg-harness/issues/225)): API не заморожен (решение владельца 2026-11-11), каждое изменение формы - новый кандидат.

### Добавлено
- `ProgramRule` (поле `deny`) [minor]: необязательный список флагов в правиле `process` и `pty` рядом с `args`. Запуск отклоняется (`PermissionDenied`, запись `denied` с именем флага без значений аргументов), если элемент argv после закреплённых `args` равен флагу или начинается с `флаг=`. Ядро списков не хранит - их ведёт автор плагина; склеенные короткие флаги (`-xD`) запрет не ловит. У `launch` поле не принимается. Снимок API плагина видит правку как смену варианта объединения `ProgramRule` (удалён прежний вариант, добавлен новый): в линии кандидата это допустимо новым номером, после выпуска 1.0.0 такую правку тест назвал бы ломающей, пока классификатор не научится сравнивать объектные варианты по членам (открытое наблюдение K-34). Схема `manifest.schema.json`: `deny` у правил `process` и `pty`, у `launch` отвергается.

## 1.0.0-rc.1 - 2026-11-11

Кандидат в первый выпуск (K-21, [#62](https://github.com/dex-it/cyborg-harness/issues/62)). Эталон API плагина `core/test/api-snapshot/1.0.0.txt` принят как форма 1.0: с этой версии декларации без нового номера кандидата не меняются. API при этом не заморожен (решение владельца 2026-11-11): идёт пилотная разработка, и каждое изменение, в том числе ломающее, поднимает номер кандидата `1.0.0-rc.N` с записью здесь. Не выпущен в реестр; выпуск `1.0.0` и публикация в npm - после пилотов, решение владельца (дорожная карта, раздел 17; открыта угроза У-42). Изменения API, набранные на линии разработки:

### Добавлено
- Пакет собирается в декларации (`dist/*.d.ts`) без расширений `.ts` в путях и ставится по номеру версии; в `exports` только условие `types`, кода выполнения в пакете нет.
- Снимок деклараций `api-snapshot.txt` и проверка `npm run check:contracts`: изменение публичных типов без повышения версии пакета - ошибка CI.
- `PluginContext.keys`, `PluginKeys`, `KeyBinding`, `KeyWhen`, `KeyRegistration` [minor]: `ctx.keys.register` - сочетание клавиш с условиями во время работы плагина (K-07).
- `ProcessOptions.signal` [minor]: отмена `ctx.os.process.run` сигналом `AbortSignal`, код отказа `Cancelled` (K-09); в пакете объявлен минимум `AbortSignal` (`aborted`), чтобы потребитель без lib DOM и @types/node собирал плагин.
- `ProcessResult.truncated`, `ProcessOptions.maxOutputBytes` [minor]: вывод `process.run` до предела с признаком обрезки вместо тихой потери; предел задаёт плагин (K-12).
- `OsFs.realpath` [minor]: настоящий путь с проверкой области; ссылка наружу - `PermissionDenied`, нет пути - `NotFound` (K-12).
- `PluginContext.views`, `PluginViews`, `ViewChannel`, `UiContext.channel` [minor]: канал «главная часть - вид» по имени вида, `post` и `onMessage` в обе стороны, сообщение до 64 КиБ (K-13).
- `PluginViews.modal`, `ModalInit`, `UiContext.modal`, `ViewModal`, область `modal` в `ui.views` [minor]: модальное окно плагина - вид с `area: "modal"`, главная часть открывает его `ctx.views.modal(view, { title?, data? })` и получает результат из `ctx.modal.close(result)` вида; Escape и выгрузка плагина дают `undefined` (K-13).
- `ModalInit.size`, `ModalSize`, `ModalInit.escape` [minor]: размер модального окна задаёт автор (`{ width?, height? }`, целые пиксели от 100 до 4096), а `escape: "view"` оставляет Escape виду окна вместо закрытия окна ядром (#163).
- `ViewModal.resize`, `ModalResize` [minor]: `ctx.modal.resize({ height })` - вид просит окно подогнать высоту под содержимое (высота области вида в CSS-пикселях, целое от 100 до 4096; окно не выше 80% экрана); заменяет `ModalInit.size.height`, ширина остаётся (#197). Вид только вызывает метод; тест, подменяющий `ViewModal` своей подделкой, добавит `resize`.
- `PluginContext.dialogs`, `PluginDialogs`, `AskDialog` [minor]: `ctx.dialogs.show(ask)` - вопрос человеку из главной части без вида, в той же очереди окна, что диалоги видов; `menu` у главной части нет (K-13).
- `PluginContext.log`, `LogLevel` [minor]: второй необязательный параметр `level` (`info`, `warn`, `error`; по умолчанию `info`), существующие плагины с одним аргументом работают как прежде; ядро обрезает строку длиннее предела и не кладёт в журнал по одной строки сверх предела частоты (K-29).
- `OsFs.watch` четвёртый параметр `options`, `WatchOptions` [minor]: `{ recursive: true }` следит за всем деревом под каталогом одной записью лимита, имя в `listener` - путь от каталога через `/`; удаление наблюдаемого каталога (в том числе без `recursive`; замена каталогом с другим inode - тоже) закрывает наблюдение с причиной в `onClose`; отказ ОС по числу слежений - `Unavailable` с названием предела (#182). Существующие вызовы `watch` работают как прежде.
- `Contracts['cyborg.git']`, `Git`, `GitStatus`, `GitChange`, `GitCode` [minor]: черновик контракта `cyborg.git` v1 - `status(repo)` и `onChange(repo, listener)`; остальные члены SAD (`headContent`, `branches`, `switch`, `remotes`, `files`) придут необязательными (PL-04).
- `Contracts['cyborg.tree-decoration']`, `TreeDecoration`, `TreeMark`, `TreeMarkKind` [minor]: черновик контракта `cyborg.tree-decoration` v1, кратность many - `marks(root)` и `onChange(listener)` (PL-04).
- `cyborg.sessions` v1, `Sessions`, `SessionEvent`, `SessionChange` [minor]: черновик пилота PL-02 - события сессий `onChange` (`cwd`, `activity`, `waiting`, `exit`); остальные члены реестра (`create`, `send`, `reveal`, метки) придут минорными версиями.
- `PluginWindow.focused` [minor]: `ctx.window.focused()` - окно в фокусе сейчас (последнее событие приложения; до него - ответ приложения `LoadOptions.windowFocused`; без источника - «активно»); `onFocusChange` по-прежнему сообщает только перемены, плагин, поднятый при окне без фокуса, больше не пропускает первое событие (#193; принято по поручению владельца 2026-11-10).
- `PluginDocuments.reveal` [minor]: `ctx.documents.reveal(id)` - просьба сделать вкладку своего документа активной; чужой и закрытый - `NotFound`, под чужим замком окна - `Unavailable`, окно из фона сама не поднимает; приложение получает её в `LoadOptions.onDocumentReveal` (#194; принято по поручению владельца 2026-11-10).
- `Sessions.reveal` (`cyborg.sessions` v1, поставщик объявляет `1.1`) [minor]: необязательный член `reveal?(sessionId)` - открыть вкладку сессии; поставщик 1.0 его не даёт, потребитель проверяет, что он есть (#194).

### Эталон API плагина
- Эталон `core/test/api-snapshot/1.0.0.txt` дополнен записями, которых снимок T-06 не видел (типы деклараций не менялись): вклады в меню (`Contributes`, `MenuItemDecl`, `StateSource`, `MENU_NAMES`, K-08), открытые свойства и события элементов `cy-*` (`items`, `tabs`, `expanded`, `cy-select`, `cy-toggle` и другие). Теперь удаление любого из них краснеет так же, как удаление члена `ctx`.

## 1.0.0-dev - не выпущена

Линия разработки до кандидата: типы менялись без повышения версии (проверка `--base` её не требовала), снимок `api-snapshot.txt` обновлялся. Первый выпуск `1.0.0` фиксирует набор: `cyborg.agent` v1, `cyborg.agent-tool` v1, `cyborg.session-prompt` v1, `cyborg.sessions` v1 (черновик), API плагина (`PluginModule`, `PluginContext`, `UiModule`, `UiContext`), `ctx.os`, элементы ядра `cy-*`. Выпуск в реестр - задача P-10 после заморозки API (K-21).
