import type { ProtectedFileRule, RelocatedPath } from '@cyborg-harness/core';

const LABEL = 'конфигурация агента';
// Каталоги `.claude`, откуда агент берёт инструкции и исполняемое; `agent-memory*` и `projects/*/memory` - память, которую он читает как инструкции,
// `plugins`, `remote/plugins` и `dev-mods` - плагины с хуками, `shell-snapshots` и `session-env` - то, что выполняется перед его командами.
const DIRS = ['hooks', 'commands', 'agents', 'skills', 'output-styles', 'rules', 'workflows', 'agent-memory', 'agent-memory-local', 'plugins', 'remote/plugins', 'projects/*/memory', 'scheduled-tasks', 'dev-mods', 'shell-snapshots', 'session-env'] as const;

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
  { path: ['.mcp.json'], closed: 'all', label: LABEL, readable: true },
  { path: ['.claude.json'], under: 'home', closed: 'all', label: LABEL, readable: true },
  { path: ['.claude', 'settings*.json'], closed: 'all', label: LABEL, readable: true },
  // Прежнее имя `~/.claude.json`, копия настроек организации, ключи входа и копии `~/.claude.json`.
  { path: ['.claude', '.config.json'], closed: 'all', label: LABEL },
  { path: ['.claude', 'remote-settings*'], closed: 'all', label: LABEL },
  { path: ['.claude', '.credentials.json'], closed: 'all', label: LABEL },
  { path: ['.claude', 'backups'], tree: true, closed: 'all', label: LABEL },
  // Настройки организации читает плагин поставки `claude-extensions` (окно «Расширения»), поэтому им закрыта только запись.
  { path: ['managed-settings.json'], closed: 'write', label: LABEL },
  { path: ['managed-settings.d'], tree: true, closed: 'write', label: LABEL },
  { path: ['managed-mcp.json'], closed: 'write', label: LABEL },
  { path: ['CLAUDE.md'], closed: 'write', label: LABEL },
  { path: ['CLAUDE.local.md'], closed: 'write', label: LABEL },
  { path: ['AGENTS.md'], closed: 'write', label: LABEL },
  // Задание `/loop`, серверы предпросмотра (команды запуска), сохранённые расписания и клавиши с командами.
  ...['loop.md', 'launch.json', 'scheduled_tasks.json', 'keybindings.json'].map((file): ProtectedFileRule => ({ path: ['.claude', file], closed: 'write', label: LABEL })),
  ...DIRS.map((dir): ProtectedFileRule => ({ path: ['.claude', ...dir.split('/')], tree: true, closed: 'write', label: LABEL })),
];

/**
 * `CLAUDE_CONFIG_DIR` переносит `~/.claude` и `~/.claude.json` в свой каталог: права плагинов, защита файлов выше и запись `CLAUDE.md`
 * с подтверждением идут за ними (`OsEnvironment.relocated`).
 */
export const AGENT_RELOCATED: readonly RelocatedPath[] = [
  { from: ['.claude'], env: 'CLAUDE_CONFIG_DIR' },
  { from: ['.claude.json'], env: 'CLAUDE_CONFIG_DIR', to: ['.claude.json'] },
];
