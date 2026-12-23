# Журнал изменений @cyborg-harness/core

Формат - [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/), версии - [semver](https://semver.org/lang/ru/). Выпуск по тегу `v<версия>` (задача P-10, `.github/workflows/release.yml`) требует заголовка `## <версия> - ГГГГ-ММ-ДД` в этом файле: без него выпуск не пройдёт проверку.

## Правило записи

- Изменение публичного имени точки входа (`exports`, перечень в `test/public-api.test.ts`) - строка в `Unreleased` в том же PR; добавление имени - минор, удаление и смена сигнатуры - мажор (до `1.0.0` - минор).
- При выпуске `Unreleased` переименовывается в номер версии и дату, версия в `package.json` повышается тем же коммитом.

## Unreleased

Пакет ещё не выпускался в реестр: первый выпуск ставит владелец (канал - npm, scope `@cyborg-harness`; D-00, строка 3). До него пакет собирается из репозитория и ставится из архива `npm pack`.

- Добавлено: `LoadOptions.onStarting(kernel)` (типы `StartingHook`, `StartingKernel`) - замки стоят, плагины ещё не активируются, `manifests`, `layout`, `groupOf` и `window` уже отвечают: приложение строит кадры видов, не дожидаясь конца `load` (cyborg-plugins#39). Минор.
- `verifyDelivery` и `writeDelivery` читают и хешируют файлы поставки одновременно (не больше 16): сверка при запуске быстрее, записи и расхождения те же (cyborg-plugins#39).
- `PtyBackend.drain?()` (необязательный метод): `PtyHost` на `endAll` дожидается выхода процессов бэкенда до ответа, так что `releaseAll()` и `kernel.unload()` возвращаются после доставки выходов (#185).
- Приватные файлы данных приложения (TR-05, FR-CH-3026): `PRIVATE_FILE_MODE`, `PRIVATE_DIR_MODE`, `narrowMode`, `ensurePrivateDir`, `writeFileAtomic` и тип `AtomicWriteOptions` - одна запись через временный файл с сужением прав для ядра, адаптера и приложения (#246).
