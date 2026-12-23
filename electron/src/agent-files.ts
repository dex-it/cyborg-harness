import type { ProtectedFileRule, RelocatedPath } from '@cyborg-harness/core';

const LABEL = 'конфигурация агента';
const DIRS = ['hooks', 'commands', 'agents', 'skills', 'output-styles'] as const;

/**
 * Файлы, из которых агент (Claude Code) берёт хуки, правила `allow`, серверы MCP и инструкции (TR-25, У-46, FR-CH-3031): хук в настройках - команда оболочки с правами пользователя
 * мимо права `process`, поэтому плагину они закрыты при любом праве `fs.write`.
 * `all` - файлы, где бывают ключи и переменные окружения (закрыты и для чтения); `write` - тексты инструкций и команды (читать можно, писать нельзя).
 * Рабочие каталоги самого агента (`.claude/worktrees`, `~/.claude/projects`) конфигурацией не считаются. `electronOs({ protectedFiles })` заменяет перечень, `[]` снимает защиту.
 * Читать файлы `all` может только плагин поставки с правом `fs.read.protected` (разрешил владелец, 2026-12-23); записи оно не даёт.
 * Одно исключение из запрета записи - `~/.claude/CLAUDE.md`: `electronOs` даёт `confirmedWrite`, и ядро пишет этот файл только после подтверждения человека на каждую запись (разрешил владелец, 2026-12-07).
 */
export const AGENT_FILES: readonly ProtectedFileRule[] = [
  { path: ['.mcp.json'], closed: 'all', label: LABEL, readable: true },
  { path: ['.claude.json'], under: 'home', closed: 'all', label: LABEL, readable: true },
  { path: ['.claude', 'settings*.json'], closed: 'all', label: LABEL, readable: true },
  { path: ['CLAUDE.md'], closed: 'write', label: LABEL },
  { path: ['CLAUDE.local.md'], closed: 'write', label: LABEL },
  ...DIRS.map((dir): ProtectedFileRule => ({ path: ['.claude', dir], tree: true, closed: 'write', label: LABEL })),
];

/**
 * `CLAUDE_CONFIG_DIR` переносит `~/.claude` и `~/.claude.json` в свой каталог: права плагинов, защита файлов выше и запись `CLAUDE.md`
 * с подтверждением идут за ними (`OsEnvironment.relocated`).
 */
export const AGENT_RELOCATED: readonly RelocatedPath[] = [
  { from: ['.claude'], env: 'CLAUDE_CONFIG_DIR' },
  { from: ['.claude.json'], env: 'CLAUDE_CONFIG_DIR', to: ['.claude.json'] },
];
