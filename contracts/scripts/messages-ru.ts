// Каталог сообщений проверки снимка контрактов на русском (ADR-CH-0020): код -> шаблон.
export const ru = {
  'contractsApi.noHeader': 'в снимке нет строки-заголовка «// @cyborg-harness/contracts <версия>»',
  'contractsApi.versionMismatch': 'снимок снят для версии {snapshot}, а в package.json {version}: обновите снимок (npm run snapshot:contracts)',
  'contractsApi.declarationsChanged': 'декларации пакета изменены, а снимок {version} - нет: {raise}запишите изменение в CHANGELOG.md и обновите снимок (npm run snapshot:contracts)',
  'contractsApi.raiseVersion': 'повысьте версию пакета, ',
  'contractsApi.versionLowered': 'версия пакета понижена: {base} -> {version}',
  'contractsApi.changedWithoutRaise': 'публичные декларации изменены без повышения версии пакета ({version}): повысьте версию по правилам README.md и обновите снимок',
  'contractsApi.updated': 'api-snapshot.txt обновлён для версии {version}',
  'contractsApi.baseRefRequired': '--base требует ссылку git, например origin/master',
  'contractsApi.noBaseSnapshot': 'в {ref} снимка нет: сравнивать не с чем',
  'contractsApi.error': 'ошибка: {problem}',
  'contractsApi.matches': '{note}публичные декларации совпадают со снимком {version}{agreed}',
  'contractsApi.agreedWithBase': ', версия согласована с {ref}',
} as const;
