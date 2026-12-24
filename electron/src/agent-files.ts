import type { ProtectedFileRule, RelocatedPath } from '@cyborg-harness/core';
import { tr } from './messages.ts';

// Каталоги `.claude`, откуда агент берёт инструкции и исполняемое; `agent-memory*` и `projects/*/memory` - память, которую он читает как инструкции,
// `plugins`, `remote/plugins` и `dev-mods` - плагины с хуками, `shell-snapshots` и `session-env` - то, что выполняется перед его командами.
const DIRS = ['hooks', 'commands', 'agents', 'skills', 'output-styles', 'rules', 'workflows', 'agent-memory', 'agent-memory-local', 'plugins', 'remote/plugins', 'projects/*/memory', 'scheduled-tasks', 'dev-mods', 'shell-snapshots', 'session-env'] as const;

// Геттер, а не значение: язык выбирает приложение после загрузки модуля. Раскрытие объекта читает его при создании правила, поэтому геттер кладётся в само правило.
const rule = (fields: Omit<ProtectedFileRule, 'label'>): ProtectedFileRule =>
  Object.defineProperty({ ...fields }, 'label', { enumerable: true, get: () => tr('electron.agentFiles.label') });

/**
 * Перечень сверен с документацией Claude Code (code.claude.com: claude-directory, settings, memory, permission-modes) 2026-12-23.
 * Файлы, из которых агент (Claude Code) берёт хуки, правила `allow`, серверы MCP и инструкции (TR-25, У-46, FR-CH-3031): хук в настройках - команда оболочки с правами пользователя
 * мимо права `process`, поэтому плагину они закрыты при любом праве `fs.write`.
 * `all` - файлы, где бывают ключи и переменные окружения (закрыты и для чтения); `write` - тексты инструкций и команды (читать можно, писать нельзя).
 * Рабочие каталоги самого агента (`.claude/worktrees`, журналы сессий в `~/.claude/projects`) конфигурацией не считаются. `electronOs({ protectedFiles })` заменяет перечень, `[]` снимает защиту.
 * Читать файлы `all` может только плагин поставки с правом `fs.read.protected` (разрешил владелец, 2026-12-23); записи оно не даёт.
 * Одно исключение из запрета записи - `~/.claude/CLAUDE.md`: `electronOs` даёт `confirmedWrite`, и ядро пишет этот файл только после подтверждения человека на каждую запись (разрешил владелец, 2026-12-07).
 */
export const AGENT_FILES: readonly ProtectedFileRule[] = [
  rule({ path: ['.mcp.json'], closed: 'all', readable: true }),
  rule({ path: ['.claude.json'], under: 'home', closed: 'all', readable: true }),
  rule({ path: ['.claude', 'settings*.json'], closed: 'all', readable: true }),
  // Прежнее имя `~/.claude.json`, копия настроек организации, ключи входа и копии `~/.claude.json`.
  rule({ path: ['.claude', '.config.json'], closed: 'all' }),
  rule({ path: ['.claude', 'remote-settings*'], closed: 'all' }),
  rule({ path: ['.claude', '.credentials.json'], closed: 'all' }),
  rule({ path: ['.claude', 'backups'], tree: true, closed: 'all' }),
  // Настройки организации читает плагин поставки `claude-extensions` (окно «Расширения»), поэтому им закрыта только запись.
  rule({ path: ['managed-settings.json'], closed: 'write' }),
  rule({ path: ['managed-settings.d'], tree: true, closed: 'write' }),
  rule({ path: ['managed-mcp.json'], closed: 'write' }),
  rule({ path: ['CLAUDE.md'], closed: 'write' }),
  rule({ path: ['CLAUDE.local.md'], closed: 'write' }),
  rule({ path: ['AGENTS.md'], closed: 'write' }),
  // Задание `/loop`, серверы предпросмотра (команды запуска), сохранённые расписания и клавиши с командами.
  ...['loop.md', 'launch.json', 'scheduled_tasks.json', 'keybindings.json'].map((file) => rule({ path: ['.claude', file], closed: 'write' })),
  ...DIRS.map((dir) => rule({ path: ['.claude', ...dir.split('/')], tree: true, closed: 'write' })),
];

/**
 * `CLAUDE_CONFIG_DIR` переносит `~/.claude` и `~/.claude.json` в свой каталог: права плагинов, защита файлов выше и запись `CLAUDE.md`
 * с подтверждением идут за ними (`OsEnvironment.relocated`).
 */
export const AGENT_RELOCATED: readonly RelocatedPath[] = [
  { from: ['.claude'], env: 'CLAUDE_CONFIG_DIR' },
  { from: ['.claude.json'], env: 'CLAUDE_CONFIG_DIR', to: ['.claude.json'] },
];
