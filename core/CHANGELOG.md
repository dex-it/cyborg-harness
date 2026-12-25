# Журнал изменений @cyborg-harness/core

Формат - [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/), версии - [semver](https://semver.org/lang/ru/). Выпуск по тегу `v<версия>` (задача P-10, `.github/workflows/release.yml`) требует заголовка `## <версия> - ГГГГ-ММ-ДД` в этом файле: без него выпуск не пройдёт проверку.

## Правило записи

- Изменение публичного имени точки входа (`exports`, перечень в `test/public-api.test.ts`) - строка в `Unreleased` в том же PR; добавление имени - минор, удаление и смена сигнатуры - мажор (до `1.0.0` - минор).
- При выпуске `Unreleased` переименовывается в номер версии и дату, версия в `package.json` повышается тем же коммитом.

## Unreleased

Пакет ещё не выпускался в реестр: первый выпуск ставит владелец (канал - npm, scope `@cyborg-harness`; D-00, строка 3). До него пакет собирается из репозитория и ставится из архива `npm pack`.

- Меняет поведение (минор): `openWorkspace` не создаёт пропавший файл (он появляется с первой записью в его слой), а каталог вместо файла - отказ `workspace.isDirectory`, не пустой воркспейс. `RecentWorkspaces.list` отдаёт и пропавшие файлы: приложение называет ошибку и убирает такой пункт (`remove`), а при выборе воркспейса на запуске пропускает его само. Новое имя `workspaceHolder` - pid процесса, который держит замок воркспейса.
- Меняет поведение (минор): `cy-tabs` по стрелкам, `Home` и `End` переводит только фокус, выбирают `Enter`, пробел и клик; `ArrowUp` и `ArrowDown` ходят по вкладкам, сочетания с `Ctrl`, `Alt`, `Cmd` не перехватываются. `cy-button` переносит `aria-pressed` на кнопку в тени.
- `ShownModal.backdrop` - просьба автора окна закрывать его кликом по затемнению (`ModalInit.backdrop`). Минор.
- Тексты для человека берутся из каталога сообщений ([ADR-CH-0020](../docs/04-architecture/adr/ADR-CH-0020-message-catalog.md), #254): функции `renderMessage`, `setLanguage`, `registerMessages`, `currentLanguage`, константа `DEFAULT_LANGUAGE`, типы `Message`, `MessageParams`, `MessageValue`, `Catalog`, `LoadOptions.language`, поля `messageCode` и `params` у `CoreError`. Тексты отказов и журнала не изменились. Минор.
- Записи журнала несут рядом с текстом код и параметры (ADR-CH-0020, #254): `reasonMessage`, `errorMessage`, `detailMessage`, у списков - `reasonMessages`, `erasedMessages`, `leftMessages`; то же у вердиктов `verifyIntegrity`, `describeDiff`, `verifyDeliverySignature` и проверки происхождения и у `HostIsolation`. Новые имена: `checkDeliveryFiles` и `DeliveryCheckOptions` в `./delivery`. Тексты и прежние поля не изменились.
- Ошибки манифеста несут коды (ADR-CH-0020, #254): у записи журнала `invalid` и у отказа `parseManifest` - `errorMessages` рядом с `errors`, в том же порядке; замечания `checkPlugin` и `checkDeclarations` (`Problem`) - `messageCode` и `params`. Тексты и прежние поля не изменились. Минор.
- Файл диагностики: запись журнала, не помещающаяся в строку вместе с кодами, сохраняется с текстами без них, а не заменяется меткой `oversize` (#254).
- Свой язык и свои формулировки приложения (`registerMessages`) действуют и в процессах хостов плагинов и pty-хоста: раньше хост оставался на `ru` (#254).
- Наружу из главного входа: `messagesOf` и типы `Messages`, `ParamsOf`, `ParamNames` - пакет или приложение заводит свой каталог с проверкой кодов и параметров компилятором (#254). Минор.
- Точка входа `./window` отдаёт `messagesOf`, `registerMessages`, `renderMessage`, `setLanguage`, `currentLanguage`, `DEFAULT_LANGUAGE` и их типы - каталог пакета в коде окна без `node:*`; `viewCspDenied` принимает и сообщение, а `applyRevocations` называет код отказа (`reasonMessage`) (#254). Минор.
- Элементы `cy-*` отвечают на `forced-colors` и `prefers-contrast: more`: текст, границы и выбранное различимы (FR-CH-2038).
- Исправлено: `enable`, вызванный раньше, чем выключенный сторожем или за поток строк плагин снят, больше не теряется - плагин снимается и активируется заново.
- `verifyDelivery` и `writeDelivery` читают и хешируют файлы поставки одновременно (не больше 16): сверка при запуске быстрее, записи и расхождения те же (cyborg-plugins#39).
- Доступ вида (безопасность, FR-CH-3035): тип `ViewAccess` и методы `Kernel.viewAllowed`, `admitView`, `viewFiles`; успешный `ProvenanceVerdict` несёт проверенные файлы (`files`). Минор.
- `PtyBackend.drain?()` (необязательный метод): `PtyHost` на `endAll` дожидается выхода процессов бэкенда до ответа, так что `releaseAll()` и `kernel.unload()` возвращаются после доставки выходов (#185).
- Приватные файлы данных приложения (TR-05, FR-CH-3026): `PRIVATE_FILE_MODE`, `PRIVATE_DIR_MODE`, `narrowMode`, `ensurePrivateDir`, `writeFileAtomic` и тип `AtomicWriteOptions` - одна запись через временный файл с сужением прав для ядра, адаптера и приложения (#246).
