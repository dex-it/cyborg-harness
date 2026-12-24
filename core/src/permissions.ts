import type { PluginPermissions } from '@cyborg-harness/contracts';
import { isRecord } from './wire.ts';
import { msg, renderMessage, tr, type Message } from './messages.ts';

export type { PluginPermissions };

export const AREAS = ['workspace', 'plugin-data', 'plugin-temp', 'granted'] as const;
/** Область только права `fs.read`: связанные рабочие деревья git репозиториев `workspace`, лежащие вне них. */
export const WORKTREES = 'workspace.worktrees';

/** Права, которые знает разбор манифеста; по ним тест сверяет схему манифеста (`contracts/manifest.schema.json`). */
export const PERMISSION_KEYS = ['fs.read', 'fs.write', 'shell', 'process', 'pty', 'launch', 'net', 'env', 'env.layer', 'fs.read.protected', 'notify', 'clipboard', 'secrets.ref', 'security.roots', 'ui.lock', 'serve', 'serve.socket', 'ui.microphone'] as const;

const isPath = (v: string) => {
  if (!(v.startsWith('/') || v === '~' || v.startsWith('~/'))) return false;
  const parts = v.split('/').slice(1);
  if (parts.some((s) => s === '.' || s === '..')) return false;
  // Маска держится за названный каталог: `/*` или `~/*` открыли бы всё.
  return !parts[0]?.includes('*') && parts.every((s) => s === '**' || !s.includes('**'));
};
const isArea = (v: string) => (AREAS as readonly string[]).includes(v) || isPath(v);
const isWriteArea = (v: string) => v === 'workspace.git' || isArea(v);
/** Область только права `shell`: любой существующий документ или каталог, как ссылка из вывода сессии. Читать и писать там она не даёт. */
export const ANY_PATH = 'any';
// file: открыл бы путь мимо проверки областей, javascript: и data: - не адрес.
const isScheme = (v: string) => /^[a-z][a-z0-9+.-]*:$/.test(v) && !['file:', 'javascript:', 'data:', 'vbscript:'].includes(v);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Имя переменной в `env` правила `process`, `pty`, `launch`: точное или маска `ПРЕФИКС_*` - переменные с переменным номером (`GIT_CONFIG_KEY_<n>`). */
const ENV_RULE_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?:_\*)?$/;
/** Имя переменной подходит под запись `env` правила: точное совпадение либо префикс маски и номер из десятичных цифр (так читает `GIT_CONFIG_KEY_<n>` сам Git). `GIT_*` и `LD_*` покрывают поэтому лишь `GIT_<n>` и `LD_<n>`, а не `GIT_SSH_COMMAND` и `LD_PRELOAD`: права словами не обещают больше, чем пропускает шлюз. */
export const envNameAllowed = (entry: string, name: string): boolean => (entry.endsWith('*') ? name.startsWith(entry.slice(0, -1)) && /^\d+$/.test(name.slice(entry.length - 1)) : entry === name);
const isEnvNames = (raw: unknown): boolean => Array.isArray(raw) && raw.every((v) => typeof v === 'string' && ENV_RULE_NAME.test(v));

/** Программа правила `process` и `pty`: оболочка входа человека; ядро подставляет её путь само. */
export const LOGIN_SHELL = '$SHELL';
/** Первый флаг из `deny` правила, который стоит в argv после закреплённых `args`: элемент равен флагу или начинается с `флаг=`. Возвращает запись из `deny` (без значения аргумента). Склеенные короткие флаги (`-xD`) и значения других флагов (`--header --output`) эта проверка не отличает и не разбирает. */
export function deniedFlag(rule: { readonly args: readonly string[]; readonly deny?: readonly string[] }, argv: readonly string[]): string | undefined {
  if (rule.deny === undefined) return undefined;
  for (const arg of argv.slice(rule.args.length)) {
    const hit = rule.deny.find((flag) => arg === flag || arg.startsWith(`${flag}=`));
    if (hit !== undefined) return hit;
  }
  return undefined;
}

const HOST = /^(?:config:[A-Za-z][\w.]*|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d+)?)$/i;

function strings(field: string, raw: unknown, errors: Message[], ok: (v: string) => boolean, expected: string | Message): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((v): v is string => typeof v === 'string' && ok(v))) {
    errors.push(msg('permission.listExpected', { field, expected }));
    return undefined;
  }
  return [...new Set(raw)];
}

/** Права из манифеста; неизвестное право - ошибка манифеста, а не молчаливое «нет права». */
export function readPermissions(raw: unknown, errors: Message[]): PluginPermissions {
  if (raw === undefined) return {};
  if (!isRecord(raw)) {
    errors.push(msg('permission.objectExpected'));
    return {};
  }
  for (const key of Object.keys(raw)) if (!(PERMISSION_KEYS as readonly string[]).includes(key)) errors.push(msg('permission.unknownRight', { key }));
  const out: Record<string, unknown> = {};
  const set = (key: string, value: unknown) => {
    if (value !== undefined) out[key] = value;
  };
  const areas = tr('permission.pathsExpected', { areas: AREAS.join(', ') });
  set('fs.read', strings('fs.read', raw['fs.read'], errors, (v) => v === WORKTREES || isArea(v), `${areas}, ${WORKTREES}`));
  set('fs.write', strings('fs.write', raw['fs.write'], errors, isWriteArea, `${areas}, workspace.git`));
  set('shell', strings('shell', raw.shell, errors, (v) => v === ANY_PATH || isArea(v) || isScheme(v), msg('permission.shellExpected', { areas, anyPath: ANY_PATH })));
  set('net', strings('net', raw.net, errors, (v) => HOST.test(v), msg('permission.netExpected')));
  set('env', strings('env', raw.env, errors, (v) => ENV_NAME.test(v), msg('permission.envExpected')));
  set('secrets.ref', strings('secrets.ref', raw['secrets.ref'], errors, (v) => /^[a-z][a-z0-9+.-]*:\/\/./.test(v), msg('permission.linksExpected')));
  set('clipboard', strings('clipboard', raw.clipboard, errors, (v) => v === 'read' || v === 'write', 'read, write'));
  for (const flag of ['env.layer', 'fs.read.protected', 'notify', 'security.roots', 'ui.lock', 'serve', 'serve.socket', 'ui.microphone'] as const) {
    if (raw[flag] === undefined) continue;
    if (typeof raw[flag] !== 'boolean') errors.push(msg('permission.boolExpected', { flag }));
    else if (raw[flag]) set(flag, true);
  }
  for (const key of ['process', 'pty', 'launch'] as const) {
    if (raw[key] === undefined) continue;
    const rules = Array.isArray(raw[key]) ? raw[key] : undefined;
    const ok = rules?.every(
      (r) =>
        (typeof r === 'string' && r.length > 0 && r !== LOGIN_SHELL) ||
        (isRecord(r) &&
          typeof r.program === 'string' &&
          r.program.length > 0 &&
          Array.isArray(r.args) &&
          // Оболочка без закреплённого скрипта (`-lc` и текст) запустила бы что угодно.
          (r.program !== LOGIN_SHELL || r.args.length >= 2) &&
          r.args.every((a) => typeof a === 'string') &&
          (r.env === undefined || isEnvNames(r.env))),
    );
    if (!ok) errors.push(msg('permission.programsExpected', { key, value: key === 'launch' ? '' : ', deny?', loginShell: LOGIN_SHELL }));
    else {
      // Запрет флагов - у запуска самого плагина; `launch` описывает запуск потребителя, и молчаливое «запрещено» там ничего бы не держало.
      const badDeny = (rules ?? []).flatMap((r, i) => {
        if (!isRecord(r) || r.deny === undefined) return [];
        if (key === 'launch') return [msg('permission.denyOnlyProcess', { key, i })];
        return Array.isArray(r.deny) && r.deny.every((f) => typeof f === 'string' && f.length > 0) ? [] : [msg('permission.denyShape', { key, i })];
      });
      // Переменные приложения получает только программа `process`: у `pty` вывод идёт виду потоком, и убрать из него значение ядру нечем.
      const badInherit = (rules ?? []).flatMap((r, i) => {
        if (!isRecord(r) || r.inherit === undefined) return [];
        if (key !== 'process') return [msg('permission.inheritOnlyProcess', { key, i })];
        return isEnvNames(r.inherit) ? [] : [msg('permission.inheritShape', { key, i })];
      });
      errors.push(...badDeny, ...badInherit);
      if (badDeny.length === 0 && badInherit.length === 0) set(key, rules);
    }
  }
  return out;
}

const AREA_WORDS: Readonly<Record<string, Message>> = {
  workspace: msg('permission.workspaceDirs'),
  'workspace.git': msg('permission.workspaceDirsWithGit'),
  [WORKTREES]: msg('permission.worktrees'),
  'plugin-data': msg('permission.ownData'),
  'plugin-temp': msg('permission.ownTemp'),
  granted: msg('permission.dialogChoice'),
  [ANY_PATH]: msg('permission.anyDocument'),
};
const areaWords = (areas: readonly string[]) => areas.map((a) => (AREA_WORDS[a] === undefined ? a : renderMessage(AREA_WORDS[a]))).join(', ');

/** Чужие плагины получают от этого плагина не право, а возможность: его команды с `callers: "plugins"`. Рядом с правами, теми же словами. */
export function describeOpenCommands(commands: Readonly<Record<string, { readonly callers?: string }>>): string[] {
  const open = Object.entries(commands).filter(([, spec]) => spec.callers === 'plugins');
  return open.length === 0 ? [] : [tr('permission.callsCommands', { commands: open.map(([name]) => name).join(', ') })];
}

/** Права словами: те же строки покажет окно согласия второго этапа. */
export function describePermissions(p: PluginPermissions): string[] {
  const out: string[] = [];
  if (p['fs.read']) out.push(tr('permission.readsFiles', { areas: areaWords(p['fs.read']) }));
  if (p['fs.write']) out.push(tr('permission.writesFiles', { areas: areaWords(p['fs.write']) }));
  // Свои каталоги плагин пишет и без права `fs.write`.
  const writes = p['fs.write'] !== undefined || p.shell?.some((a) => a === 'plugin-data' || a === 'plugin-temp' || a === ANY_PATH);
  if (p.shell) out.push(tr('permission.opensInSystem', { shell: areaWords(p.shell), note: writes ? msg('permission.ownWritesDocumentsOnly') : '' }));
  const program = (p: string) => (p === LOGIN_SHELL ? tr('permission.loginShell') : p);
  const programs = (rules: PluginPermissions['process']) =>
    (rules ?? [])
      .map((r) =>
        typeof r === 'string'
          ? r
          : [program(r.program), ...r.args].join(' ') +
            (r.env?.length ? tr('permission.withEnv', { env: r.env.join(', ') }) : '') +
            (r.inherit?.length ? tr('permission.inheritsEnv', { inherit: r.inherit.join(', ') }) : '') +
            (r.deny?.length ? tr('permission.deniedFlags', { deny: r.deny.join(', ') }) : ''),
      )
      .join(', ');
  if (p.process) out.push(tr('permission.runsPrograms', { process: programs(p.process) }));
  if (p.pty) out.push(tr('permission.runsInTerminal', { pty: programs(p.pty) }));
  if (p.launch) out.push(tr('permission.suggestsLaunch', { launch: programs(p.launch) }));
  if (p.net) out.push(tr('permission.usesNetwork', { hosts: p.net.map((h) => (h.startsWith('config:') ? tr('permission.hostFromSetting', { field: h.slice('config:'.length) }) : h)).join(', ') }));
  if (p.env) out.push(tr('permission.readsEnv', { env: p.env.join(', ') }));
  if (p['env.layer']) out.push(tr('permission.changesEnv'));
  if (p['fs.read.protected']) out.push(tr('permission.readsProtected'));
  if (p.notify) out.push(tr('permission.notifications'));
  if (p.clipboard) out.push(tr('permission.clipboard', { modes: p.clipboard.map((c) => (c === 'read' ? tr('permission.clipboardRead') : tr('permission.clipboardWrite'))).join(', ') }));
  if (p['secrets.ref']) out.push(tr('permission.readsSecrets', { refs: p['secrets.ref'].join(', ') }));
  if (p['security.roots']) out.push(tr('permission.setsRoots'));
  if (p['ui.lock']) out.push(tr('permission.locksWindow'));
  if (p.serve) out.push(tr('permission.servesHttp'));
  if (p['ui.microphone']) out.push(tr('permission.microphone'));
  if (p['serve.socket']) out.push(tr('permission.servesSocket'));
  return out;
}
