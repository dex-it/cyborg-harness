import { spawn } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs/promises';
import { constants, watch as watchFs, type Dirent, type FSWatcher, type Stats } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { DirEntry, FileSlice, FileStat, HttpResponse, OpenDialogOptions, ProcessResult, PtyInfo, SecretValue } from '@cyborg-harness/contracts';
import { canonicalPath, closedInside, covers } from './canonical-path.ts';
import { secretEnvValues, type FullEnv } from './env-full.ts';
import { hiddenValues, hideText } from './env-inherit.ts';
import { CoreError, errorMessage, messageOf } from './errors.ts';
import { limitsOf, type ResourceLimits } from './limits.ts';
import { isValidId } from './manifest-fields.ts';
import { namedPaths } from './named-paths.ts';
import type { PluginManifest } from './manifest.ts';
import { closePools, guardedLookup, isForbiddenAddress, isLocalAddress, transport } from './net-transport.ts';
import type { NotifyLimits, ShowNotice } from './notices.ts';
import { ANY_PATH, deniedFlag, envNameAllowed, LOGIN_SHELL, WORKTREES } from './permissions.ts';
import { killGroup, PTY_SIGNALS, PtyTable, type PtyBackend, type KeptPty, type PtyExpiry, type PtyHostEvents, type TerminalChannel, type TerminalView } from './pty.ts';
import { inlinePtyHost, type PtyWatchdog, type SpawnPtyHost } from './pty-link.ts';
import { HttpServes, type AskHost } from './serve.ts';
import { ProcessSpawns, type SpawnEvent } from './process-spawn.ts';
import { UnixServes, type SocketEvent } from './serve-socket.ts';
import type { GuardRight } from './via-contract.ts';
import { startTreeWatch } from './tree-watch.ts';
import { isRecord } from './wire.ts';
import { msg, tr, type Message, textField, renderAll } from './messages.ts';

/** Хранилище секретов ядра: ключи `<pluginId>/<key>`; без шифрования ОС `available()` - false, и ядро отказывает, а не пишет открытым текстом. */
export interface SecretStore {
  available(): boolean | Promise<boolean>;
  /** Почему хранилище недоступно, словами для человека (например, на Linux нет хранилища паролей): ядро кладёт её в отказ `Unavailable` и в журнал строк при запуске. Без причины - общая «нет шифрования ОС». */
  unavailableReason?(): string | undefined;
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** Стирает все ключи, начинающиеся с `prefix` (ядро зовёт с `<pluginId>/` при удалении плагина); число стёртых. Шифрование ОС не нужно. */
  deletePrefix(prefix: string): Promise<number>;
}

/** Причина недоступности секретов от приложения; сбой самой причины - её нет: чужая реализация не должна подменить отказ `Unavailable` своим исключением. */
export function secretsReason(store: SecretStore | undefined): string | undefined {
  try {
    return store?.unavailableReason?.();
  } catch {
    return undefined;
  }
}

/** Среда шлюза: каталоги и то, что даёт только приложение (Electron). Нет адаптера - вызов получает `Unavailable`. */
export interface OsEnvironment {
  /** Каталог данных плагинов: `<dataDir>/<pluginId>` - область `plugin-data`. */
  readonly dataDir: string;
  readonly tempDir: string;
  /** Где ядро заводит каталоги сокетов `ctx.os.socket`; по умолчанию - каталог временных файлов ОС. Путь сокета вмещается в 100 байт, поэтому каталог должен быть коротким. */
  readonly socketDir?: string;
  /** Домашний каталог: `~` в правах и `paths.home`; по умолчанию - домашний каталог ОС. */
  readonly home?: string;
  /** Закрыты всегда вместе с соседями `<файл>.*`: файл воркспейса, его замок, файл пользователя. */
  readonly protectedPaths?: readonly string[];
  /** Файлы, закрытые плагинам по имени в любом месте дерева (настройки агента: запись, ключи: чтение и запись); см. `ProtectedFileRule`. Пусто - ядро ничего сверх `protectedPaths` не закрывает. */
  readonly protectedFiles?: readonly ProtectedFileRule[];
  /** Единственное исключение из `protectedFiles`: запись одного файла с подтверждением человека (`ConfirmedWrite`). Без поля файл закрыт, как остальные. */
  readonly confirmedWrite?: ConfirmedWrite;
  /** Пути от домашнего каталога, которые переменная окружения переносит в другое место (`RelocatedPath`). */
  readonly relocated?: readonly RelocatedPath[];
  /** Каталог данных приложения: закрыт целиком, кроме своих каталогов плагина и корней проектов от приложения. */
  readonly appDir?: string;
  /** Корни проектов от приложения; к ним добавляются корни плагинов с правом `security.roots`. */
  readonly roots?: () => readonly string[];
  readonly secrets?: SecretStore;
  /** Системное уведомление; дескриптор нужен для `ctx.os.notify.close`, события - для клика и учёта живых. */
  readonly notify?: ShowNotice;
  /** Пределы уведомлений; по умолчанию `NOTIFY_LIMITS`. */
  readonly notifyLimits?: NotifyLimits;
  /** Поднять и сфокусировать окно приложения: так начинается клик по уведомлению. */
  readonly raiseWindow?: () => void;
  readonly clipboard?: { readText(): string | Promise<string>; writeText(text: string): void | Promise<void> };
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Подмена всей передачи `net.fetch` для тестов. Она заменяет и соединение, поэтому проверка адреса (`lookup`) к ней не относится;
   * адаптер приложения её не задаёт, и его запросы идут через `node:http(s)` с проверкой.
   */
  readonly fetch?: typeof fetch;
  /** Резолв имён для `net.fetch`; по умолчанию `dns.lookup`. Адрес из его ответа проверяет шлюз: локальные и частные отвергаются. */
  readonly lookup?: typeof dns.lookup;
  readonly watch?: typeof watchFs;
  /** Псевдотерминал в этом же процессе: ядро запускает над ним pty-хост без изоляции (тесты, замеры). Нет ни `pty`, ни `ptyHost` - `ctx.os.pty` отвечает `Unavailable`. */
  readonly pty?: PtyBackend;
  /** Отдельный процесс pty-хоста (`utilityProcess` ядра, K-01): держит `node-pty`, хвосты вывода и зрителей; ядро следит за ним сторожем и перезапускает. Сильнее `pty`. */
  readonly ptyHost?: SpawnPtyHost;
  /** Хвост вывода pty, символов; по умолчанию 256 К. */
  readonly ptyBacklog?: number;
  /** Сколько мс pty с `persist` ждёт `attach` плагина после падения его хоста; по умолчанию 60 000. */
  readonly ptyOrphanGrace?: number;
  /** Пределы ресурсов плагина поверх `LIMITS`; загрузчик кладёт сюда `LoadOptions.limits`. */
  readonly limits?: Partial<ResourceLimits> | undefined;
  /** Открыть программой ОС; путь и URL шлюз уже проверил. */
  /** `env` задан, когда действует слой управляемого окружения (право `env.layer`): открывающая программа должна получить его, а не окружение приложения. */
  readonly shell?: { openPath(path: string, env?: Readonly<Record<string, string>>): Promise<void>; openExternal(url: string, env?: Readonly<Record<string, string>>): Promise<void>; showItemInFolder?(path: string): void | Promise<void>; trashItem?(path: string): Promise<void> };
  /** Файл воркспейса: его показывает в файловом менеджере команда ядра, а не плагин. */
  readonly workspaceFile?: string;
  /** Системный выбор файла; ответ - выбранные пути, отмена - пустой список. */
  readonly dialog?: { open(options: OpenDialogOptions): Promise<readonly string[]> };
}

/** Где живёт область `granted`: state воркспейса, чтобы выбор человека пережил перезапуск. */
export interface GrantStore {
  /** `{ <pluginId>: [путь, ...] }` из прошлых запусков; чужая форма - как пустая. */
  read(): unknown;
  write(byPlugin: Readonly<Record<string, readonly string[]>>): Promise<void>;
}

/** Область пути: каталог после realpath и хвост маски; `git` - запись в `.git` разрешена (`workspace.git`). */
interface Area {
  readonly root: string;
  readonly segs: readonly string[];
  readonly git: boolean;
  /** Область `any`: файл в ней мог положить кто угодно, не только человек. */
  readonly any?: boolean;
}

// Открыть такой файл - запустить его: это право `process`, а не `shell`.
// PATHEXT и список высокого риска Windows, пакеты и ярлыки macOS, установщики и скрипты Linux: всё, что система откроет запуском.
const EXECUTABLE =
  /\.(exe|bat|cmd|com|pif|scr|ps1|ps1xml|psc1|psm1|msi|msp|mst|msc|msix|appx|appinstaller|application|appref-ms|gadget|lnk|url|scf|settingcontent-ms|library-ms|reg|inf|ins|isp|chm|hta|cpl|xll|xbap|diagcab|vsix|vb|vbs|vbe|js|jse|mjs|cjs|ws|wsf|wsh|jar|py|pyw|pl|rb|iso|img|vhd|vhdx|app|bundle|prefpane|workflow|action|scpt|applescript|terminal|fileloc|inetloc|webloc|command|tool|sh|bash|zsh|csh|ksh|fish|desktop|appimage|run|bin|deb|rpm|snap|flatpakref|pkg|mpkg|dmg)$/i;

// Файл в области своей записи плагин мог создать сам, а запретительный список не бывает полным: там открывается только документ.
// HTML и SVG не здесь: браузер выполнит их скрипт и сходит в сеть в обход права `net`.
const DOCUMENT =
  /\.(txt|text|md|markdown|log|csv|tsv|json|pdf|rtf|odt|ods|odp|docx|xlsx|pptx|epub|png|jpe?g|gif|webp|bmp|tiff?|avif|heic|mp3|wav|ogg|oga|flac|m4a|opus|mp4|m4v|webm|mkv|mov|ogv)$/i;

export interface Denial {
  readonly pluginId: string;
  readonly method: string;
  /** Что именно не пропущено; значения секретов и тела запросов сюда не попадают. */
  readonly detail: string;
  /** Код и параметры той же подробности. */
  readonly detailMessage?: Message;
  /** Право проверено у вызывающего чужого контракта, а не у того, кто выполняет. */
  readonly reason?: 'via-contract';
}

const MAX_BODY = 16 * 1024 * 1024;
/** Сколько программа, остановленная `SIGTERM` (тайм-аутом или пределом вывода), может его глушить до `SIGKILL`. */
const KILL_GRACE_MS = 2000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_SLICE = 1024 * 1024;
/** `fs.readDataUrl`: предел размера по умолчанию и потолок, выше которого предел поднять нельзя. */
const IMAGE_DEFAULT = 1024 * 1024;
const IMAGE_MAX = 4 * 1024 * 1024;
// Корень SVG: после необязательных BOM, объявления XML, комментариев и `<!DOCTYPE svg ...>` (без внутреннего подмножества). Всё остальное, в том числе XHTML с вложенным <svg>, - не картинка.
const SVG_ROOT = /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE\s+svg[^>[]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>/]/i;

/** Тип картинки по первым байтам: png, jpeg, gif, webp и svg. Расширение файла ничего не решает; `undefined` - не из закрытого списка. */
function imageMime(head: Buffer): string | undefined {
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.subarray(0, 6).toString('latin1') === 'GIF87a' || head.subarray(0, 6).toString('latin1') === 'GIF89a') return 'image/gif';
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return SVG_ROOT.test(head.subarray(0, 4096).toString('utf8')) ? 'image/svg+xml' : undefined;
}
const MAX_WATCHES = 64;
/** Сколько значений секретов на плагин ядро помнит для вычёркивания из строк; сверх этого забываются самые старые. */
const MAX_SEEN_SECRETS = 256;
const WATCH_COALESCE_MS = 50;

type PushMethod = 'pty.data' | 'pty.exit' | 'fs.change' | 'socket.event' | 'process.event';

// Конец куска внутри многобайтного символа: кусок обрезается до его начала, символ придёт следующим куском.
function utf8End(buf: Buffer, n: number): number {
  for (let i = n - 1; i >= Math.max(0, n - 4); i--) {
    const b = buf[i] ?? 0;
    if ((b & 0xc0) === 0x80) continue;
    const len = b < 0x80 ? 1 : b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return i + len > n ? i : n;
  }
  return n;
}

/** Обычный файл без ссылки в последнем компоненте; O_NONBLOCK - FIFO не повесит поток пула в ожидании писателя. */
async function openFile(method: string, file: string): Promise<{ handle: fs.FileHandle; size: number }> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const st = await handle.stat().catch(async (error: unknown) => {
    await handle.close();
    throw error;
  });
  if (!st.isFile()) {
    await handle.close();
    throw new CoreError('Invalid', msg('os.notRegularFile', { method, file }));
  }
  return { handle, size: st.size };
}

/** Размер из stat - только подсказка: файл растёт и после проверки, поэтому предел держит само чтение. */
async function readAtMost(method: string, handle: fs.FileHandle, size: number, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(Math.max(size + 1 - total, 64 * 1024), max + 1 - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) return Buffer.concat(chunks, total).toString('utf8');
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
    if (total > max) throw new CoreError('Invalid', msg('os.fileTooLargeSlice', { method, max }));
  }
}

/** То же, что `readAtMost`, но байты: картинка не текст. */
async function readBytesAtMost(method: string, handle: fs.FileHandle, size: number, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(Math.max(size + 1 - total, 64 * 1024), max + 1 - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) return Buffer.concat(chunks, total);
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
    if (total > max) throw new CoreError('Invalid', msg('os.fileTooLarge', { method, max }));
  }
}

/** Запись через соседний временный файл и `rename`: читатель и оборванная запись видят прежний файл или новый целиком, а не пустой или недописанный. Режим существующего файла сохраняется; файл без права записи (0444) не заменяется - `EACCES`, как при записи на месте. Без `fsync`: он не вошёл бы в бюджет шлюза (1 мс на p99), так что защита от падения процесса, а не питания.
 * Временный файл лежит рядом с целью, поэтому ему нужно право записи на его имя (`tempAllowed`): область из одного файла или маска `*.json` его не покрывают. Нет права на имя или каталог цели закрыт для создания файлов (`EACCES`) - запись идёт на месте, как до атомарной: цель целиком, но без защиты от обрыва. Ни временного файла вне права, ни отказа записи, которая раньше проходила. */
async function writeAtomic(method: string, file: string, text: string, tempAllowed: (temp: string) => boolean, ownerOnly: boolean): Promise<void> {
  const old = await fs.lstat(file).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (old !== undefined && !old.isFile()) throw new CoreError('Invalid', msg('os.notRegularFile', { method, file }));
  // `rename` проверяет право на каталог, а не на файл: без этой проверки файл 0444 молча заменялся бы, а `O_TRUNC` (запись на месте) даёт EACCES. Отказ тот же, и `chmod a-w` пользователя продолжает защищать файл.
  if (old !== undefined) await fs.access(file, constants.W_OK);
  const mode = ownerOnly ? 0o600 : old === undefined ? 0o644 : old.mode & 0o777;
  // Имя `<файл>.<n>.tmp`: соседи защищённого файла закрыты для плагинов (`sibling`), в том числе временный файл его записи.
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  const handle = tempAllowed(temp)
    ? await fs.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode).catch((error: unknown) => {
        if (['EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
        throw error;
      })
    : undefined;
  if (handle === undefined) {
    // `private`: режим сужается до усечения и записи, чтобы новый текст не лежал под прежним, более широким режимом.
    const direct = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | (ownerOnly ? 0 : constants.O_TRUNC) | constants.O_NOFOLLOW, mode);
    try {
      if (ownerOnly) {
        await direct.chmod(mode);
        await direct.truncate(0);
      }
      await direct.writeFile(text, 'utf8');
    } finally {
      await direct.close();
    }
    return;
  }
  try {
    try {
      await handle.writeFile(text, 'utf8');
      // mode у open урезан umask, а у существующего файла режим должен остаться как был.
      if (old !== undefined || ownerOnly) await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

/** Что открывает `fs.read.protected` в защищённых файлах: содержимое и сведения о самом файле. */
const PROTECTED_READS = new Set(['fs.readText', 'fs.readSlice', 'fs.stat', 'fs.realpath']);
const READS = new Set(['fs.readText', 'fs.readSlice', 'fs.readDataUrl', 'fs.list', 'fs.stat', 'fs.watch', 'fs.realpath']);

/** Чтение несуществующего: плагин различает «нет» и «ошибка» по коду, а не по тексту ОС. До этой точки путь уже проверен областью, поэтому чужой путь отвечает `PermissionDenied`, а не `NotFound`. */
function missing(method: string, error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return error instanceof Error && !(error instanceof CoreError) && (code === 'ENOENT' || code === 'ENOTDIR') && READS.has(method) ? new CoreError('NotFound', error.message) : error;
}

const int = (method: string, v: unknown, name: string, min: number, max: number): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new CoreError('Invalid', msg('os.intRange', { method, name, min, max }));
  return v;
};

/** Окружение запущенной программы: то, без чего она не найдёт себя и пользователя; остальное - по правилу. */
const BASE_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|TMPDIR|LANG|LC_[A-Z]+|SystemRoot|SYSTEMROOT|ComSpec|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|WINDIR)$/;

const MAX_LAYER_NAMES = 256;
const MAX_LAYER_BYTES = 256 * 1024;
const LAYER_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface Layer {
  readonly set: ReadonlyMap<string, string>;
  readonly unset: ReadonlySet<string>;
}

/** Слой из аргумента плагина; в тексте ошибки значений нет. */
function readLayer(method: string, raw: unknown): Layer {
  const bad = (what: Message) => new CoreError('Invalid', msg('wire.prefixed', { method, what }));
  if (!isRecord(raw)) throw bad(msg('os.envChangeShape'));
  const set: unknown = raw.set ?? {};
  const unset: unknown = raw.unset ?? [];
  if (!isRecord(set) || !Array.isArray(unset)) throw bad(msg('os.envChangeTypes'));
  const entries = Object.entries(set);
  if (entries.length + unset.length > MAX_LAYER_NAMES) throw bad(msg('os.tooManyNames', { maxLayerNames: MAX_LAYER_NAMES }));
  let bytes = 0;
  for (const [name, value] of entries) {
    if (!LAYER_NAME.test(name)) throw bad(msg('os.badSetName'));
    if (typeof value !== 'string' || value.includes('\0')) throw bad(msg('os.badSetValue', { name }));
    bytes += Buffer.byteLength(value);
  }
  if (bytes > MAX_LAYER_BYTES) throw bad(msg('os.valuesTooLarge', { maxLayerBytes: MAX_LAYER_BYTES }));
  if (!unset.every((n): n is string => typeof n === 'string' && LAYER_NAME.test(n))) throw bad(msg('os.badUnsetName'));
  return { set: new Map(entries as [string, string][]), unset: new Set(unset) };
}

const inside = (dir: string, target: string) => target === dir || target.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
/** Сосед `<файл>.<что угодно>` несёт содержимое защищённого файла: копия `.corrupt-<время>`, `.v1.bak`, временный файл атомарной записи. */
const sibling = (file: string, target: string) => {
  const [f, t] = [canonicalPath(file), canonicalPath(target)];
  return path.dirname(t) === path.dirname(f) && path.basename(t).startsWith(`${path.basename(f)}.`);
};

/**
 * Правило защиты файлов по имени в любом месте дерева, а не по одному пути (`OsEnvironment.protectedFiles`; TR-25, У-46). Ядро ничего не знает о том, что лежит в защищённых файлах:
 * перечень - данные приложения (адаптер Electron даёт файлы настроек агента, `electron/src/agent-files.ts`). Рядом с файлом закрыты его соседи `<имя>.*` (копии, `.bak`).
 */
export interface ProtectedFileRule {
  /** Хвост пути по сегментам; `*` внутри сегмента - любая подстрока; без учёта регистра и формы Unicode (на macOS `readme.md` и `README.md` - один файл). */
  readonly path: readonly string[];
  /** `home` - путь отсчитывается от домашнего каталога; без поля хвост ищется на любой глубине. */
  readonly under?: 'home';
  /** Правило действует и на всё под путём (каталог целиком). */
  readonly tree?: boolean;
  /** `write` - читать можно, писать, удалять и создавать нельзя; `all` - закрыто и чтение. */
  readonly closed: 'write' | 'all';
  /** Что это за файлы, словами для отказа: «защищённый путь (<label>)». */
  readonly label?: string;
  /**
   * С `closed: 'all'`: сам названный файл читает плагин с правом манифеста `fs.read.protected` - `fs.readText`, `readSlice`, `stat`, `realpath`, по пути в его `fs.read`.
   * Копии `<имя>.*`, запись, слежение и передача через контракт остаются закрыты.
   */
  readonly readable?: boolean;
}

/** Что показать человеку перед записью: кто пишет, куда и текст целиком - он же и будет записан. */
export interface ConfirmWriteRequest {
  readonly pluginId: string;
  readonly path: string;
  readonly text: string;
}

/**
 * Узкое исключение из `protectedFiles` (FR-CH-3031, разрешил владелец 2026-12-07): один файл под домашним каталогом, который `ctx.os.fs.writeText`
 * пишет только после подтверждения человека на каждую запись. Действует для плагина, чьё `fs.write` называет этот путь целиком, и только когда на пути нет
 * символьных ссылок; остальные способы изменить файл (`remove`, `trash`, `mkdir`) закрыты. Спрашивает приложение, а не плагин; ответ не запоминается.
 */
export interface ConfirmedWrite {
  /** Путь от домашнего каталога по сегментам: `['.claude', 'CLAUDE.md']`. */
  readonly file: readonly string[];
  /** `true` - человек разрешил записать ровно этот текст; отклонение промиса - спросить негде (нет окна). */
  confirm(request: ConfirmWriteRequest): Promise<boolean>;
}

/** Исход одной просьбы о записи с подтверждением (запись `confirmed-write` в журнале). */
export type ConfirmedWriteResult = 'written' | 'declined' | 'link' | 'no-dialog' | 'unloaded';

/** Просьба о записи с подтверждением человека (`OsEnvironment.confirmedWrite`) и чем она кончилась; текста файла здесь нет. */
export interface ConfirmedWriteEntry {
  readonly pluginId: string;
  readonly kind: 'confirmed-write';
  readonly path: string;
  readonly bytes: number;
  readonly result: ConfirmedWriteResult;
}

/** Больше человеку целиком не показать. */
const CONFIRM_MAX_BYTES = 128 * 1024;

/**
 * Каталог или файл под домашним каталогом, который переменная окружения переносит (`CLAUDE_CONFIG_DIR` переносит `~/.claude` и `~/.claude.json`).
 * Права манифеста, названные по прежнему пути, действуют и на новом месте, а защита файлов и `ConfirmedWrite` идут за ними; нового права это не даёт.
 * Права переносятся по значению из окружения приложения, и только если новое место не содержит домашний каталог и каталоги приложения; защита -
 * по значению и из окружения приложения, и из слоя `env.layer`: лишней она не бывает.
 */
export interface RelocatedPath {
  /** Прежнее место по сегментам от домашнего каталога: `['.claude']`. */
  readonly from: readonly string[];
  /** Переменная с каталогом; действует только абсолютный путь. */
  readonly env: string;
  /** Новое место по сегментам внутри каталога из переменной; без поля - сам каталог. */
  readonly to?: readonly string[];
}

/** Перенос, разобранный из окружения: `from` и `to` - абсолютные пути. */
interface Relocation {
  readonly from: string;
  readonly to: string;
}

/** Строка из служебного файла git (`.git` связанного дерева, `gitdir` в репозитории): только небольшой обычный файл, не ссылка. */
async function gitPointer(file: string, pattern: RegExp): Promise<string | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = await handle.stat();
    if (!st.isFile() || st.size > 4096) return undefined;
    return pattern.exec(await handle.readFile('utf8'))?.[1];
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

/** Первая символьная ссылка на пути к файлу, считая сам файл; файла ещё может не быть, каталога - нет (`NotFound`). */
async function linkOnPath(method: string, file: string): Promise<string | undefined> {
  const parts = file.split(path.sep);
  for (let i = 2; i <= parts.length; i++) {
    const current = parts.slice(0, i).join(path.sep);
    const stat = await fs.lstat(current).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    if (stat === undefined) {
      if (i === parts.length) return undefined;
      throw new CoreError('NotFound', msg('os.noDirectory', { method, current }));
    }
    if (stat.isSymbolicLink()) return current;
  }
  return undefined;
}

interface CompiledRule {
  readonly rule: ProtectedFileRule;
  readonly segments: readonly RegExp[];
  /** Последний сегмент с соседями `<имя>.*`; для `tree` не нужен. */
  readonly last: RegExp;
}

const globRegExp = (pattern: string, tail = ''): RegExp => new RegExp(`^${canonicalPath(pattern).split('*').map((part) => part.replaceAll(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}${tail}$`);

const compileRules = (rules: readonly ProtectedFileRule[]): readonly CompiledRule[] =>
  rules.map((rule) => ({ rule, segments: rule.path.map((segment) => globRegExp(segment)), last: globRegExp(rule.path.at(-1) ?? '', '(\\..*)?') }));

/** Правило, под которое попал настоящий путь `target`; `home` - настоящий домашний каталог; `protectedRead` - читает плагин с правом `fs.read.protected`. */
function matchRule(rules: readonly CompiledRule[], home: string, target: string, protectedRead: boolean): ProtectedFileRule | undefined {
  const parts = canonicalPath(target).split(path.sep).filter((s) => s !== '');
  const homeLength = canonicalPath(home).split(path.sep).filter((s) => s !== '').length;
  return rules.find(({ rule, segments, last }) => {
    const size = segments.length;
    const starts = rule.under === 'home' ? (closedInside(home, target) ? [homeLength] : []) : Array.from({ length: Math.max(0, parts.length - size + 1) }, (_, i) => i);
    return starts.some((i) => {
      if (!rule.tree && i + size !== parts.length) return false;
      // Право открывает только названный файл: копия `<имя>.*` и правило без `readable` на том же пути закрывают дальше.
      if (protectedRead && rule.readable === true && !rule.tree && segments.every((re, k) => re.test(parts[i + k] ?? ''))) return false;
      return segments.every((re, k) => (k === size - 1 && !rule.tree ? last : re).test(parts[i + k] ?? ''));
    });
  })?.rule;
}

/** Закрытые места внутри области чтения (`#zones`), настоящие пути. */
interface Zones {
  readonly own: readonly string[];
  readonly plugins: readonly string[];
  readonly appDir?: string;
  readonly appRoots: readonly string[];
  readonly protectedPaths: readonly string[];
  /** Настоящий домашний каталог: от него отсчитываются правила `under: 'home'`. */
  readonly home: string;
  /** Правила `OsEnvironment.protectedFiles`. */
  readonly rules: readonly CompiledRule[];
  /** Файл, на который правила не действуют в этой проверке: запись, которую подтверждает человек (`ConfirmedWrite`). */
  readonly confirmed?: string;
  /** Перенесённые места (`OsEnvironment.relocated`): правила действуют на путь и под новым, и под прежним именем. */
  readonly relocations: readonly Relocation[];
  /** Чтение плагином с правом `fs.read.protected` (`ProtectedFileRule.readable`). */
  readonly protectedRead?: boolean;
}

/** Тот же путь под прежними именами мест, перенесённых переменной окружения; копия `<место>.*` - под прежним именем с тем же хвостом. Имена сверяются по `canonicalPath`, как в правилах. */
const beforeMove = (relocations: readonly Relocation[], target: string): string[] => {
  const t = canonicalPath(target);
  return relocations.flatMap((r) => {
    const to = canonicalPath(r.to);
    if (t !== to && !t.startsWith(to + path.sep) && !t.startsWith(`${to}.`)) return [];
    return [r.from + t.slice(to.length)];
  });
};

/** Правило, под которое путь попал под своим или прежним именем. */
function ruleFor(zones: Zones, target: string, write: boolean): ProtectedFileRule | undefined {
  for (const name of [target, ...beforeMove(zones.relocations, target)]) {
    const rule = matchRule(zones.rules, zones.home, name, !write && zones.protectedRead === true);
    if (rule !== undefined && (write || rule.closed === 'all')) return rule;
  }
  return undefined;
}

const ZONE_TEXT = { plugin: msg('os.otherPluginDir'), app: msg('os.appData'), protected: msg('os.protectedPath') } as const;

/** `own` - путь в своих каталогах плагина, открыт целиком; иначе к какому закрытому месту относится путь. Для записи предок защищённого пути закрыт тоже: удаление или перезапись каталога унесли бы и его. */
function zoneOf(zones: Zones, target: string, write: boolean): 'own' | keyof typeof ZONE_TEXT | undefined {
  if (zones.own.some((dir) => inside(dir, target))) return 'own';
  // Закрытые места сверяются по `canonicalPath`, исключения из них (`own`, `appRoots`) - по строке: в обе стороны ошибка закрывает, а не открывает.
  if (zones.plugins.some((dir) => closedInside(dir, target))) return 'plugin';
  if (zones.appDir !== undefined && closedInside(zones.appDir, target) && !zones.appRoots.some((r) => inside(r, target))) return 'app';
  if (zones.protectedPaths.some((p) => closedInside(p, target) || (write && closedInside(target, p)) || sibling(p, target))) return 'protected';
  if (target !== zones.confirmed && ruleFor(zones, target, write) !== undefined) return 'protected';
  return undefined;
}

/** Параметры `fs.writeText` и `fs.mkdir` последним аргументом: сейчас только `private`. */
function ownerOnlyOption(method: string, raw: unknown): boolean {
  if (raw === undefined) return false;
  if (!isRecord(raw) || Array.isArray(raw) || Object.keys(raw).some((k) => k !== 'private') || (raw.private !== undefined && typeof raw.private !== 'boolean')) {
    throw new CoreError('Invalid', msg('os.privateOption', { method }));
  }
  return raw.private === true;
}

/** Параметры `fs.watch` третьим аргументом: сейчас только `recursive`. */
function watchRecursive(method: string, raw: unknown): boolean {
  if (raw === undefined) return false;
  if (!isRecord(raw) || (raw.recursive !== undefined && typeof raw.recursive !== 'boolean')) throw new CoreError('Invalid', msg('os.recursiveOption', { method }));
  return raw.recursive === true;
}

/** Каталога под наблюдением больше нет (удалён, заменён файлом, ссылкой или другим каталогом): причина для `onClose`; `undefined` - на месте. */
async function dirGone(target: string, known: { readonly ino: number; readonly dev: number }): Promise<string | undefined> {
  let now: Stats;
  try {
    now = await fs.lstat(target);
  } catch (error) {
    return tr('os.watchDirRemoved', { code: (error as NodeJS.ErrnoException).code ?? msg('os.watchNoPath') });
  }
  if (!now.isDirectory()) return tr('os.watchNotDir');
  if (now.ino !== known.ino || now.dev !== known.dev) return tr('os.watchDirReplaced');
  return undefined;
}

/** Отказ ОС при постановке слежения: нехватка слежений (inotify на Linux считает по каталогу внутри, у `recursive` их тысячи) называется своим именем, а не кодом ОС. */
function watchFailure(method: string, error: unknown, recursive: boolean): unknown {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOSPC' || code === 'EMFILE' || code === 'ENFILE') {
    return new CoreError('Unavailable', msg('os.watchRefused', { method, code, hint: recursive ? msg('os.watchLimitHint') : '' }));
  }
  if (code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM') return new CoreError('Unavailable', msg('os.recursiveUnavailable', { method }));
  // Поток слежения не запустился или упал при постановке: отказ тот же, но с причиной и именем метода.
  if (error instanceof CoreError && error.code === 'Unavailable') return new CoreError('Unavailable', msg('wire.prefixed', { method, what: messageOf(error) }));
  return error;
}

async function real(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    return path.resolve(p);
  }
}

/** Ближайший раскрываемый предок после realpath плюс хвост, который раскрыть не удалось: так проверяется путь, которого ещё нет, и путь, который ОС не раскрывает (ENOENT, ENOTDIR, ELOOP, EACCES). Любая ошибка `realpath` идёт вверх, а не наружу: иначе её код дошёл бы до плагина раньше проверки области и выдал бы файл вне неё. Область решает по раскрытому пути; ошибка ОС достаётся плагину только из операции внутри области. */
async function realOrParent(p: string): Promise<string> {
  const rest: string[] = [];
  let current = path.resolve(p);
  for (;;) {
    try {
      return path.join(await fs.realpath(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(p);
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/** Имени нет на диске: не ссылка в никуда и не отказ доступа. */
const absent = (p: string): Promise<boolean> => fs.lstat(p).then(() => false, (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT');

/**
 * Каталог, который система не примет за пакет (`.app` и прочие она запускает или отдаёт программе): без расширения в имени и без состава пакета внутри.
 * Список расширений пакетов не бывает полным - их регистрирует любая установленная программа.
 */
async function plainDirectory(dir: string): Promise<boolean> {
  return path.extname(dir) === '' && (await Promise.all(['Contents', 'Info.plist'].map((name) => absent(path.join(dir, name))))).every(Boolean);
}

/** Удаление каталога с репозиторием внутри уносит историю: запрет записи в .git должен держать и его. */
async function containsGit(dir: string): Promise<boolean> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const e of entries) {
    if (canonicalPath(e.name) === '.git') return true;
    if (e.isDirectory() && (await containsGit(path.join(dir, e.name)))) return true;
  }
  return false;
}

const segmentGlob = (seg: string) => new RegExp(`^${seg.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/\\\\]*')}$`);

function segsMatch(segs: readonly string[], parts: readonly string[]): boolean {
  const [head, ...rest] = segs;
  if (head === undefined) return parts.length === 0;
  if (head === '**') return parts.some((_, i) => segsMatch(rest, parts.slice(i))) || segsMatch(rest, []);
  const [part, ...tail] = parts;
  return part !== undefined && segmentGlob(head).test(part) && segsMatch(rest, tail);
}

/** Каталог области, внутри которого лежит путь: корень или самый короткий префикс под маску. */
function areaDir(area: Area, target: string): string | undefined {
  if (!inside(area.root, target)) return undefined;
  if (area.segs.length === 0) return area.root;
  const parts = path.relative(area.root, target).split(path.sep).filter(Boolean);
  for (let k = 1; k <= parts.length; k++) if (segsMatch(area.segs, parts.slice(0, k))) return path.join(area.root, ...parts.slice(0, k));
  return undefined;
}

/** Сегмент `.` или `..`, в том числе закодированный: источник секретов нормализует путь сам и выйдет из-под маски. */
function dotSegment(ref: string): boolean {
  let current = ref;
  for (let i = 0; i < 4; i++) {
    if (current.split(/[/\\?#]/).some((s) => s === '.' || s === '..')) return true;
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (next === current) return false;
    current = next;
  }
  return true;
}

function wildcard(mask: string, value: string): boolean {
  const re = new RegExp(`^${mask.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(value);
}

function readDialogOptions(method: string, raw: unknown): OpenDialogOptions {
  if (raw === undefined) return {};
  if (!isRecord(raw)) throw new CoreError('Invalid', msg('os.dialogShape', { method }));
  const { title, directory, multiple, ...extra } = raw;
  const unknownKey = Object.keys(extra)[0];
  if (unknownKey !== undefined) throw new CoreError('Invalid', msg('os.dialogUnknownField', { method, unknownKey }));
  if (title !== undefined && (typeof title !== 'string' || title.length > 200)) throw new CoreError('Invalid', msg('os.dialogTitle', { method }));
  for (const [name, v] of [['directory', directory], ['multiple', multiple]] as const) if (v !== undefined && typeof v !== 'boolean') throw new CoreError('Invalid', msg('os.dialogFlag', { method, name }));
  return { ...(title !== undefined && { title }), ...(directory === true && { directory: true }), ...(multiple === true && { multiple: true }) };
}

const str = (method: string, v: unknown, name: Message | string): string => {
  if (typeof v !== 'string') throw new CoreError('Invalid', msg('os.dialogNotString', { method, name }));
  return v;
};

/** Config плагина для права `net`: `trusted` - слой пользователя, `untrusted` - остальные слои (файл воркспейса). */
export interface ConfigView {
  readonly trusted: Readonly<Record<string, unknown>>;
  readonly untrusted: Readonly<Record<string, unknown>>;
}

/** Хост из значения поля config: адрес (`https://gitlab.corp:8443/api`) или хост с портом без схемы (`gitlab.corp:8443`, `new URL` читает его как схему `gitlab.corp:`). */
function hostOf(value: string): string {
  try {
    const host = new URL(value).host.toLowerCase();
    if (host !== '') return host;
  } catch {
    // не адрес: ниже берётся как хост
  }
  return value.toLowerCase();
}

/**
 * Хосты записи `net`: имя как есть либо значение поля `config:<поле>` из `config`. Значение - строка либо список строк (хабов трекера у человека бывает несколько,
 * PL-10); не строки из списка пропускаются, нет значения - пусто.
 */
function configHost(entry: string, config: Readonly<Record<string, unknown>>): string[] {
  if (!entry.startsWith('config:')) return [entry.toLowerCase()];
  const v = config[entry.slice('config:'.length)];
  return (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string').map(hostOf);
}

/** Правила программы с подходящими закреплёнными аргументами; `rule` - по которому идёт запуск: первое из них без запретного флага в хвосте. */
function matchRules(m: PluginManifest, key: 'process' | 'pty' | 'launch', program: string, argv: readonly string[]) {
  const byPrefix = (m.permissions[key] ?? []).filter((r) => (typeof r === 'string' ? r === program : r.program === program && r.args.every((a, i) => argv[i] === a)));
  return { byPrefix, rule: byPrefix.find((r) => typeof r === 'string' || deniedFlag(r, argv) === undefined) };
}

/** Причина отказа правила `process`, `pty` или `launch`; undefined - запуск подходит. */
function ruleRefusal(m: PluginManifest, key: 'process' | 'pty' | 'launch', program: string, argv: readonly string[], envNames: readonly string[]): Message | undefined {
  const rules = m.permissions[key] ?? [];
  // Правило подходит, если закреплённые аргументы совпали, а в хвосте нет флага из его `deny`.
  const { byPrefix, rule } = matchRules(m, key, program, argv);
  if (rule === undefined) {
    // Аргументы в журнал не идут: в них бывают токены (`--header 'Authorization: …'`); от запретного флага в журнал попадает только его имя из `deny`, без значения.
    const flag = byPrefix.map((r) => (typeof r === 'string' ? undefined : deniedFlag(r, argv))).find((f) => f !== undefined);
    if (flag !== undefined) return msg('os.forbiddenFlag', { flag, key, program });
    return rules.some((r) => (typeof r === 'string' ? r : r.program) === program) ? msg('os.argsRejected', { key, program }) : msg('os.programNotAllowed', { key, program });
  }
  // Окружение - тоже ввод программы (GIT_CONFIG_*, NODE_OPTIONS, LD_PRELOAD): только имена из правила, маска `ПРЕФИКС_*` - для номерных `GIT_CONFIG_KEY_<n>`.
  const allowedEnv = typeof rule === 'string' ? [] : (rule.env ?? []);
  const foreign = envNames.filter((k) => !allowedEnv.some((a) => envNameAllowed(a, k)));
  return foreign.length > 0 ? msg('os.envNotAllowed', { key, foreign: foreign.join(', ') }) : undefined;
}

function assertOwnId(pluginId: string): void {
  if (!isValidId(pluginId)) throw new CoreError('Invalid', msg('lifecycle.badPluginId', { pluginId: JSON.stringify(pluginId) }));
}

/** `<base>/<id>` для допустимого id и только внутри `base`: вторая проверка держит и тогда, когда правило id ослабят. */
function ownDir(base: string, pluginId: string): string {
  assertOwnId(pluginId);
  const root = path.resolve(base);
  const dir = path.join(root, pluginId);
  const rel = path.relative(root, dir);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new CoreError('Invalid', msg('os.pluginDirOutside', { pluginId, base }));
  return dir;
}

/** Шлюз ОС в главном процессе: вызывающего знает ядро по каналу хоста, права - из его манифеста. */
export class OsGateway {
  readonly #env: OsEnvironment;
  readonly #deny: (denial: Denial) => void;
  readonly #configOf: (pluginId: string) => ConfigView;
  readonly #manifestOf: (pluginId: string) => PluginManifest | undefined;
  readonly #roots = new Map<string, readonly string[]>();
  /** Config на момент активации или правки файла человеком: своя запись плагина в config его не меняет. */
  readonly #approved = new Map<string, ConfigView>();

  readonly #pty: PtyTable | undefined;
  readonly #push: (pluginId: string, method: PushMethod, params: unknown) => void;
  readonly #watches = new Map<string, () => void>();
  /** Что гасит незавершённые `process.run` и `net.fetch` плагина: его результат больше некому принять. */
  readonly #pending = new Map<string, Set<() => void>>();
  /** Выбор человека в `dialog`: область `granted` плагина, с `GrantStore` - и после перезапуска. */
  readonly #granted = new Map<string, Set<string>>();
  readonly #grants: GrantStore | undefined;
  /** Значения секретов, которые прошли через шлюз в этом запуске (плагин -> значения): ядро вычёркивает их из строк плагинов и хоста (FR-CH-4018, K-29). Удаление и перезапись ключа значение не забывают. */
  readonly #secretValues = new Map<string, Set<string>>();
  #grantWrites: Promise<unknown> = Promise.resolve();
  /** Слои окружения по владельцам и ожидание их первого `envLayer.set`. */
  readonly #layers = new Map<string, Layer>();
  readonly #layerWaits = new Map<string, { readonly done: Promise<void>; readonly open: () => void }>();
  readonly #layerExpired: (pluginId: string) => void;
  readonly #confirmedWrites: (pluginId: string, file: string, bytes: number, result: ConfirmedWriteResult) => void;
  /** Кому окружение приложения целиком (`LoadOptions.inheritEnv`); без опции `undefined`: слой `env.layer` идёт программам всех плагинов. */
  readonly #fullEnv: FullEnv | undefined;
  /** Похожие на секреты значения окружения приложения: с опцией они доходят до программ, поэтому вычёркиваются из строк любого плагина. */
  readonly #appSecrets: readonly string[];
  /** Вопрос о записи уже открыт: второго поверх не будет. */
  #confirming = false;
  readonly #serves: HttpServes;
  readonly #sockets: UnixServes;
  readonly #spawns: ProcessSpawns;
  // Каталоги приложения ведёт ядро, а не человек: ссылка, подложенная на их место позже, по снятому realpath область не расширит.
  readonly #appReal = new Map<string, string>();
  readonly #ownMade = new Map<string, Promise<void>>();
  readonly #limits: ResourceLimits;
  readonly #rules: readonly CompiledRule[];
  // Счёт на поколение плагина: убитая при выгрузке программа закрывается позже, место уже у нового поколения.
  readonly #runs = new Map<string, { n: number }>();
  /** Запросы в пути и байты их ответов в памяти - тоже на поколение. */
  readonly #fetches = new Map<string, { n: number; bytes: number }>();

  constructor(
    env: OsEnvironment,
    deny: (denial: Denial) => void,
    configOf: (pluginId: string) => ConfigView = () => ({ trusted: {}, untrusted: {} }),
    push: (pluginId: string, method: PushMethod, params: unknown) => void = () => undefined,
    manifestOf: (pluginId: string) => PluginManifest | undefined = () => undefined,
    grants?: GrantStore,
    ask: AskHost = () => Promise.reject(new CoreError('Unavailable', msg('os.noHost'))),
    ptyEvents: { readonly expired?: (expiry: PtyExpiry) => void; readonly kept?: () => void; readonly watchdog?: Partial<PtyWatchdog> | undefined } & PtyHostEvents = {},
    layerExpired: (pluginId: string) => void = () => undefined,
    confirmedWrites: (pluginId: string, file: string, bytes: number, result: ConfirmedWriteResult) => void = () => undefined,
    fullEnv?: FullEnv,
  ) {
    this.#fullEnv = fullEnv;
    this.#appSecrets = fullEnv === undefined ? [] : secretEnvValues(env.env ?? process.env);
    this.#layerExpired = layerExpired;
    this.#confirmedWrites = confirmedWrites;
    this.#env = env;
    this.#rules = compileRules(env.protectedFiles ?? []);
    this.#limits = limitsOf(env.limits);
    this.#serves = new HttpServes(ask);
    this.#spawns = new ProcessSpawns((event: SpawnEvent) => push(event.pluginId, 'process.event', event), limitsOf(env.limits).spawnStallMs);
    this.#sockets = new UnixServes((event: SocketEvent) => push(event.pluginId, 'socket.event', event), env.socketDir);
    this.#grants = grants;
    const saved = grants?.read();
    if (isRecord(saved)) {
      for (const [pluginId, list] of Object.entries(saved)) {
        if (!Array.isArray(list)) continue;
        // Файл воркспейса правят руками: относительный путь сделал бы область зависимой от cwd приложения.
        const paths = list.filter((p): p is string => typeof p === 'string' && path.isAbsolute(p) && !p.includes('\0'));
        if (paths.length > 0) this.#granted.set(pluginId, new Set(paths));
      }
    }
    this.#manifestOf = manifestOf;
    this.#push = push;
    this.#deny = deny;
    this.#configOf = configOf;
    const ptyHost = env.ptyHost ?? (env.pty && inlinePtyHost(env.pty));
    this.#pty = ptyHost && new PtyTable(ptyHost, push, { ...this.#limits, ...(env.ptyBacklog !== undefined && { backlog: env.ptyBacklog }), ...(env.ptyOrphanGrace !== undefined && { graceMs: env.ptyOrphanGrace }), ...ptyEvents });
  }

  pathsOf(pluginId: string): { data: string; temp: string; home: string } {
    return { data: path.join(this.#env.dataDir, pluginId), temp: path.join(this.#env.tempDir, pluginId), home: this.#home() };
  }

  #home = (): string => this.#env.home ?? os.homedir();

  #expand = (p: string): string => (p === '~' ? this.#home() : p.startsWith('~/') ? path.join(this.#home(), p.slice(2)) : p);

  /** Корни, принятые хосты и pty плагина уходят вместе с ним. pty: `detach` - упал хост, ждут только `persist`; `park` - человек оставил все живые; число оставленных. */
  forget(pluginId: string, pty: 'release' | 'detach' | 'park' = 'release'): number {
    this.dropEnvLayer(pluginId);
    this.#roots.delete(pluginId);
    this.#approved.delete(pluginId);
    this.#ownMade.delete(pluginId);
    for (const [key, close] of this.#watches) if (key.startsWith(`${pluginId}\0`)) close();
    for (const cancel of this.#pending.get(pluginId) ?? []) cancel();
    this.#pending.delete(pluginId);
    closePools(pluginId);
    this.#runs.delete(pluginId);
    this.#fetches.delete(pluginId);
    this.#serves.forget(pluginId);
    this.#sockets.forget(pluginId);
    this.#spawns.forget(pluginId);
    if (pty === 'park') return this.#pty?.park(pluginId) ?? 0;
    if (pty === 'detach') this.#pty?.detach(pluginId);
    else this.#pty?.release(pluginId);
    return 0;
  }

  /*
   * Удаление плагина (`Kernel.uninstall`): каждый метод стирает один вид данных по id плагина и называет, что стёр.
   * Id проверяется здесь, а не у вызывающего: путь и ключ строятся из него, и `..` или `/` вывели бы за каталог данных.
   */

  /** `<dataDir>/<id>` и `<tempDir>/<id>`; ссылка на месте каталога стирается сама, а не то, на что она указывает. Что стёрто - словами. */
  async eraseFiles(pluginId: string): Promise<string[]> {
    return renderAll(await this.eraseFileNotes(pluginId));
  }

  /** То же стирание, что `eraseFiles`, с кодами стёртого для записи `uninstalled`. */
  async eraseFileNotes(pluginId: string): Promise<Message[]> {
    const dirs = [
      [ownDir(this.#env.dataDir, pluginId), msg('os.sourcePluginData')],
      [ownDir(this.#env.tempDir, pluginId), msg('os.sourcePluginTemp')],
    ] as const;
    const erased: Message[] = [];
    for (const [dir, what] of dirs) {
      const present = await fs.lstat(dir).then(
        () => true,
        (error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw error;
        },
      );
      if (!present) continue;
      await fs.rm(dir, { recursive: true, force: true });
      erased.push(what);
    }
    this.#ownMade.delete(pluginId);
    return erased;
  }

  /**
   * Значения секретов плагинов `pluginIds`, которые шлюз выдал или принял в этом запуске (в том числе стёртые и перезаписанные: плагин ещё держит их в памяти,
   * а прежний токен может действовать на сервере). Значение, которое плагин не получал через `ctx.os.secrets` и `ctx.secrets`, плагину неоткуда взять,
   * поэтому в его строки оно попасть не может.
   */
  secretValues(pluginIds: Iterable<string>): string[] {
    // Значения слоя окружения получают программы всех плагинов, поэтому вычёркиваются из строк любого.
    return [...[...pluginIds].flatMap((id) => [...(this.#secretValues.get(id) ?? [])]), ...[...this.#layers.values()].flatMap((l) => [...l.set.values()]), ...this.#appSecrets];
  }

  /** Владелец слоя начал активацию: до его первого `envLayer.set` запуски других плагинов ждут. Не владелец - ничего. */
  holdEnvLayer(pluginId: string): void {
    if (this.#manifestOf(pluginId)?.permissions['env.layer'] !== true) return;
    this.dropEnvLayer(pluginId);
    let open: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        open();
        this.#layerExpired(pluginId);
      }, this.#limits.envLayerWaitMs);
      timer.unref();
      open = () => {
        clearTimeout(timer);
        this.#layerWaits.delete(pluginId);
        resolve();
      };
    });
    this.#layerWaits.set(pluginId, { done, open });
  }

  /** Плагин выгружен или не активировался: его слоя нет, ждать его нечего. */
  dropEnvLayer(pluginId: string): void {
    this.#layerWaits.get(pluginId)?.open();
    this.#layers.delete(pluginId);
  }

  /** Дождаться слоёв окружения; выгрузка вызывающего и отмена запроса прерывают ожидание, программа тогда не запускается. */
  async #envReady(pluginId: string, method: string, signal?: AbortSignal): Promise<void> {
    const waits = [...this.#layerWaits].filter(([owner]) => owner !== pluginId).map(([, w]) => w.done);
    if (waits.length === 0) return;
    let stop: () => void = () => undefined;
    const stopped = new Promise<never>((_resolve, reject) => {
      stop = () => reject(new CoreError('Cancelled', msg('os.cancelledBeforeStart', { method })));
    });
    const untrack = this.#track(pluginId, stop);
    signal?.addEventListener('abort', stop, { once: true });
    try {
      if (signal?.aborted) stop();
      await Promise.race([stopped, Promise.all(waits)]);
    } finally {
      untrack();
      signal?.removeEventListener('abort', stop);
    }
  }

  /** Получает ли плагин значения, выбранные в слоях `env.layer`: без `inheritEnv` - любой, с ней - только тот, кому положено всё окружение. */
  #layerValues(pluginId: string): boolean {
    return this.#fullEnv?.granted(pluginId) ?? true;
  }

  /** Окружение приложения с наложенными слоями (по id владельца): сначала `unset`, потом `set`. `keep` отбирает унаследованное; без `values` слои только снимают. */
  #layered(keep: (name: string) => boolean = () => true, values = true): Record<string, string> {
    const env = new Map(Object.entries(this.#env.env ?? process.env).filter((e): e is [string, string] => typeof e[1] === 'string' && keep(e[0])));
    for (const [, layer] of [...this.#layers].toSorted(([a], [b]) => a.localeCompare(b))) {
      for (const name of layer.unset) env.delete(name);
      if (values) for (const [name, value] of layer.set) env.set(name, value);
    }
    return Object.fromEntries(env);
  }

  #seen<V extends string | undefined>(pluginId: string, value: V): V {
    if (value === undefined || value === '') return value;
    const seen = this.#secretValues.get(pluginId) ?? new Set<string>();
    this.#secretValues.set(pluginId, seen);
    // Свежее значение уходит в конец; плагин, пишущий без конца новые, вытесняет самые старые, а не растит память ядра и время вычёркивания.
    seen.delete(value);
    seen.add(value);
    const oldest = seen.values().next();
    if (seen.size > MAX_SEEN_SECRETS && !oldest.done) seen.delete(oldest.value);
    return value;
  }

  /** Ключи `<id>/` в хранилище секретов; шифрование ОС для стирания не нужно, поэтому `available()` не спрашивается. Число стёртых. */
  async eraseSecrets(pluginId: string): Promise<number> {
    assertOwnId(pluginId);
    this.#secretValues.delete(pluginId);
    return (await this.#env.secrets?.deletePrefix(`${pluginId}/`)) ?? 0;
  }

  /** Выбор человека в `dialog`: из памяти и из state воркспейса. Число стёртых путей. */
  async eraseGrants(pluginId: string): Promise<number> {
    assertOwnId(pluginId);
    const had = this.#granted.get(pluginId);
    if (had === undefined) return 0;
    this.#granted.delete(pluginId);
    try {
      await this.#saveGrants();
    } catch (error) {
      // Файл ещё хранит выбор: повтор должен записать его заново, а не счесть стёртым.
      this.#granted.set(pluginId, had);
      throw error;
    }
    return had.size;
  }

  /** Все pty плагина, оставленные человеком тоже; число живых, которые это завершило. */
  endAllPty(pluginId: string): number {
    return this.#pty?.endAll(pluginId) ?? 0;
  }

  /** Живые pty плагина - что завершит выключение без оставления. */
  ptysOf(pluginId: string): PtyInfo[] {
    return (this.#pty?.list(pluginId) ?? []).filter((p) => !p.exit);
  }

  /** Команда ядра, не плагина: файл воркспейса защищён от плагинов, а показать его человеку можно. */
  async revealWorkspace(): Promise<void> {
    const file = this.#env.workspaceFile;
    const shell = this.#env.shell;
    if (file === undefined || shell?.showItemInFolder === undefined) throw new CoreError('Unavailable', msg('os.revealUnavailable'));
    await shell.showItemInFolder(file);
  }

  /** Выгрузка ядра: процессы pty завершены, pty-хост остановлен. */
  async releaseAllPty(): Promise<void> {
    await this.#pty?.releaseAll();
  }

  /** Плагин активирован: с этого момента идёт льготный срок на `attach` его pty без владельца. */
  claimPty(pluginId: string): void {
    this.#pty?.claim(pluginId);
  }

  keptPty(): KeptPty[] {
    return this.#pty?.kept() ?? [];
  }

  endKeptPty(id: string): void {
    if (!this.#pty) throw new CoreError('NotFound', msg('os.noKeptPty', { id }));
    this.#pty.endKept(id);
  }

  /** Вид плагина предъявил билет своей главной части; `pluginId` приложение берёт из origin фрейма, а не из слов вида. */
  openTerminal(pluginId: string, ticket: string, channel: TerminalChannel): Promise<TerminalView> {
    return this.#ptyTable().openTerminal(pluginId, ticket, channel);
  }

  /** Запомнить config плагина как принятый: зовётся при активации и после правки файла извне, но не после записи самого плагина. */
  approve(pluginId: string): void {
    this.#approved.set(pluginId, structuredClone(this.#configOf(pluginId)));
  }

  #denied(m: PluginManifest, method: string, detail: Message, reason?: 'via-contract'): CoreError {
    this.#deny({ pluginId: m.id, method, ...textField('detail', detail), ...(reason && { reason }) });
    return new CoreError('PermissionDenied', msg('os.denied', { pluginId: m.id, method, detail }));
  }

  /** Отказ члену, которому нужно право, а в манифесте его нет: `PermissionDenied` и запись `denied`. */
  #needRight(m: PluginManifest, method: string, held: unknown, right: 'pty' | 'serve' | 'serve.socket' | 'process'): void {
    if (!held) throw this.#denied(m, method, msg('os.noRight', { right }));
  }

  async #realApp(p: string): Promise<string> {
    const known = this.#appReal.get(p);
    if (known !== undefined) return known;
    try {
      const resolved = await fs.realpath(p);
      this.#appReal.set(p, resolved);
      return resolved;
    } catch {
      return path.resolve(p);
    }
  }

  async #areas(m: PluginManifest, right: 'fs.read' | 'fs.write' | 'shell'): Promise<Area[]> {
    const own = this.pathsOf(m.id);
    const named = m.permissions[right] ?? [];
    const plain = async (p: string, git = false): Promise<Area> => ({ root: await real(p), segs: [], git });
    const ownArea = async (p: string): Promise<Area> => ({ root: await this.#realApp(p), segs: [], git: false });
    const workspace = () => [...(this.#env.roots?.() ?? []), ...[...this.#roots.values()].flat()];
    // У shell своих каталогов нет: открыть свой файл в системе - тоже выход наружу, и он объявляется.
    const out: Promise<Area>[] = right === 'shell' ? [] : [ownArea(own.data), ownArea(own.temp)];
    for (const area of named) {
      if (area === 'workspace' || area === 'workspace.git') out.push(...workspace().map((r) => plain(r, area === 'workspace.git')));
      else if (area === 'granted') out.push(...[...(this.#granted.get(m.id) ?? [])].map((g) => plain(g)));
      else if (area === 'plugin-data' || area === 'plugin-temp') out.push(...(right === 'shell' ? [ownArea(area === 'plugin-data' ? own.data : own.temp)] : []));
      else if (area === ANY_PATH && right === 'shell') out.push(plain(path.parse(process.cwd()).root).then((a) => ({ ...a, any: true })));
      else if (area.startsWith('/') || area.startsWith('~')) out.push(this.#maskArea(area));
    }
    const moved = await this.#grantedRelocations();
    for (const area of moved.length === 0 ? [] : named) {
      if (!area.startsWith('~') && !area.startsWith('/')) continue;
      const expanded = path.resolve(this.#expand(area));
      for (const { from, to } of moved) {
        // Переносится только названное внутри прежнего места: право на `~` само по себе за переменной не идёт.
        const home = path.resolve(this.#home());
        const given = path.join(home, path.relative(await this.#realApp(home), from));
        if (inside(given, expanded)) out.push(this.#maskArea(path.join(to, path.relative(given, expanded))));
      }
    }
    return Promise.all(out);
  }

  async #maskArea(area: string): Promise<Area> {
    const parts = this.#expand(area).split(/[\\/]/);
    const at = parts.findIndex((s) => s.includes('*'));
    if (at === -1) return { root: await real(this.#expand(area)), segs: [], git: false };
    return { root: await real(parts.slice(0, at).join(path.sep) || path.sep), segs: parts.slice(at).filter(Boolean), git: false };
  }

  /** Каталоги, закрытые и внутри области чтения: свои каталоги плагина (открыты), каталоги других плагинов, данные приложения вне корней воркспейса, защищённые пути. `target` решает, считать ли корни приложения. */
  async #zones(m: PluginManifest, target: string): Promise<Zones> {
    const own = this.pathsOf(m.id);
    const [ownData, ownTemp] = await Promise.all([this.#realApp(own.data), this.#realApp(own.temp)]);
    const plugins = await Promise.all([this.#env.dataDir, this.#env.tempDir].map((dir) => this.#realApp(dir)));
    const appDir = this.#env.appDir === undefined ? undefined : await this.#realApp(this.#env.appDir);
    // Корни приложения нужны, только если путь и каталог приложения лежат один в другом: иначе вопрос не возникает.
    const appRoots = appDir !== undefined && (closedInside(appDir, target) || closedInside(target, appDir)) ? await Promise.all((this.#env.roots?.() ?? []).map(real)) : [];
    // Обе формы: названная (ссылка по пути сама под защитой) и настоящая - защищённого файла может ещё не быть.
    const protectedPaths = (await Promise.all((this.#env.protectedPaths ?? []).map(async (p) => [path.resolve(p), await realOrParent(p)]))).flat();
    const home = await this.#realApp(this.#home());
    // Защита идёт и за значением из слоя окружения: claude, запущенный с ним, читает настройки там.
    const layered = [...this.#layers.values()].map((l) => (name: string) => l.set.get(name));
    const env = this.#env.env ?? process.env;
    const relocations = (await Promise.all([(name: string) => env[name], ...layered].map((read) => this.#relocations(read, home)))).flat();
    return { own: [ownData, ownTemp], plugins, ...(appDir !== undefined && { appDir }), appRoots, protectedPaths, home, rules: this.#rules, relocations: relocations.filter((r) => path.dirname(r.to) !== r.to) };
  }

  /** `OsEnvironment.relocated` по значениям переменных; `from` - от настоящего домашнего каталога `home`. Значение не абсолютное или пустое - переноса нет. */
  async #relocations(read: (name: string) => string | undefined, home: string): Promise<Relocation[]> {
    const out: Relocation[] = [];
    for (const rule of this.#env.relocated ?? []) {
      const value = read(rule.env);
      if (value === undefined || !path.isAbsolute(value) || value.includes('\0')) continue;
      // Обе формы: имя под настоящим каталогом (файл сам бывает ссылкой) и то, на что указывает путь целиком. Файла может ещё не быть, поэтому realOrParent.
      const tail = rule.to ?? [];
      const forms = [path.join(await realOrParent(value), ...tail), await realOrParent(path.join(value, ...tail))];
      for (const to of new Set(forms)) out.push({ from: path.join(home, ...rule.from), to });
    }
    return out;
  }

  /** Переносы, по которым идут права: только из окружения приложения и только в место, не накрывающее дом и каталоги приложения. */
  async #grantedRelocations(): Promise<Relocation[]> {
    if (this.#env.relocated === undefined) return [];
    const home = await this.#realApp(this.#home());
    const env = this.#env.env ?? process.env;
    const moved = await this.#relocations((name) => env[name], home);
    const own = await Promise.all([home, this.#env.dataDir, this.#env.tempDir, ...(this.#env.appDir === undefined ? [] : [this.#env.appDir])].map((p) => this.#realApp(p)));
    const wide = await Promise.all(moved.map(async (r) => (await Promise.all(own.map((dir) => covers(r.to, dir)))).includes(true)));
    return moved.filter((_, i) => wide[i] !== true);
  }

  async #checkPath(m: PluginManifest, method: string, raw: unknown, write: boolean, right: 'fs.read' | 'fs.write' | 'shell' = write ? 'fs.write' : 'fs.read', reason?: 'via-contract', followLast = true, confirmed?: string): Promise<string> {
    const given = str(method, raw, msg('os.path'));
    if (!path.isAbsolute(given) || given.includes('\0')) throw this.#denied(m, method, msg('os.pathNotAbsolute', { given }), reason);
    const target = followLast ? await realOrParent(given) : path.join(await realOrParent(path.dirname(path.resolve(given))), path.basename(path.resolve(given)));
    const matched = (await this.#areas(m, right)).flatMap((a) => {
      const dir = areaDir(a, target);
      return dir === undefined ? [] : [{ dir, root: a.root, git: a.git }];
    });
    if (matched.length === 0 && right === 'fs.read' && m.permissions['fs.read']?.includes(WORKTREES) === true) {
      const tree = await this.#worktreeOf(target);
      if (tree !== undefined) matched.push({ dir: tree, root: tree, git: false });
    }
    const area = matched[0]?.dir;
    if (area === undefined) throw this.#denied(m, method, msg('os.outsideRight', { right, given }), reason);
    // Только своё чтение содержимого: не запись, не `cwd`, не слежение и не аргумент чужого контракта.
    const protectedRead = !write && reason === undefined && PROTECTED_READS.has(method) && m.permissions['fs.read.protected'] === true;
    const zones = { ...(await this.#zones(m, target)), ...(confirmed !== undefined && { confirmed }), ...(protectedRead && { protectedRead }) };
    // Имя, которым плагин назвал путь, проверяется тоже: ссылка `CLAUDE.md` на обычный файл после realpath обычным файлом и стала бы.
    const zone = zoneOf(zones, target, write) ?? zoneOf({ ...zones, own: [] }, path.resolve(given), write);
    if (zone === 'own') return target;
    if (zone !== undefined) {
      const label = zone === 'protected' ? (ruleFor(zones, target, write) ?? ruleFor(zones, path.resolve(given), write))?.label : undefined;
      throw this.#denied(m, method, msg('os.zonePath', { zone: ZONE_TEXT[zone], label: label === undefined ? '' : ` (${label})`, given }), reason);
    }
    const gitOk = matched.some((a) => a.git);
    // От корня области, а не от каталога под маску: `*` совпадает и с самим `.git`, и путь внутри него был бы без сегмента `.git`.
    const inGit = matched.some((a) => canonicalPath(path.relative(a.root, target)).split(path.sep).includes('.git'));
    if (write && !gitOk && inGit) throw this.#denied(m, method, msg('os.gitWrite', { given }), reason);
    return target;
  }

  /**
   * Связанное рабочее дерево репозитория `workspace`, в котором лежит путь (область `workspace.worktrees`). Связь проверяется с обеих сторон:
   * файл `.git` каталога указывает на `<корень>/.git/worktrees/<имя>`, а `gitdir` оттуда - обратно на этот файл. Одной записи в репозитории мало:
   * она не открывает каталог, в котором git не заводил дерево. Ссылки на месте обоих файлов не читаются.
   */
  async #worktreeOf(target: string): Promise<string | undefined> {
    const roots = [...(this.#env.roots?.() ?? []), ...[...this.#roots.values()].flat()];
    const admins = await Promise.all(roots.map(async (root) => real(path.join(await real(root), '.git', 'worktrees'))));
    if (admins.length === 0) return undefined;
    for (let dir = target; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
      const link = await gitPointer(path.join(dir, '.git'), /^gitdir: (.+?)\r?\n?$/);
      if (link === undefined) continue;
      const admin = await real(path.resolve(dir, link));
      if (!admins.includes(path.dirname(admin))) continue;
      const back = await gitPointer(path.join(admin, 'gitdir'), /^(.+?)\r?\n?$/);
      if (back === undefined || (await real(path.resolve(admin, back))) !== path.join(dir, '.git')) continue;
      // Дерево, накрывающее дом или каталоги приложения, открыло бы больше проекта: такой корень не принимает и `security.setRoots`.
      return (await this.#coversOwn(dir)) ? undefined : dir;
    }
    return undefined;
  }

  /** Каталог накрывает дом, каталоги приложения или данные плагинов. */
  async #coversOwn(dir: string): Promise<boolean> {
    const own = await Promise.all([this.#home(), this.#env.dataDir, this.#env.tempDir, ...(this.#env.appDir === undefined ? [] : [this.#env.appDir])].map(realOrParent));
    return (await Promise.all(own.map((c) => covers(dir, c)))).includes(true);
  }

  /**
   * Путь, который плагин вправе читать (`fs.read`), после раскрытия ссылок: файл или каталог, который тащат из его вида. Нет права - `undefined`
   * и запись `denied`, как у чтения; сегмент `..` не принимается: приёмник получает путь строкой, и строка должна называть то, что проверено.
   * Каталог уходит со всем содержимым, а права по нему не проверяются: `directories` - только у плагина поставки, и не поверх дома и каталогов приложения.
   * `line` - тащат только строку пути, системе файл не отдаётся: пути может уже не быть на диске (удалённый в git), а управляющих символов в нём не бывает -
   * приёмник вставляет строку в поле ввода или терминал.
   */
  async readablePath(m: PluginManifest, raw: unknown, directories: boolean, line = false): Promise<string | undefined> {
    if (typeof raw !== 'string' || raw.split(/[\\/]/).includes('..')) return undefined;
    // eslint-disable-next-line no-control-regex -- управляющие символы и есть то, что отсекается
    if (line && (raw.length > 4096 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(raw))) return undefined;
    try {
      await this.#ownDirs(m.id);
      const target = await this.#checkPath(m, 'view:drag', raw, false);
      // Пропавший путь - только отсутствие самого имени: ссылка в никуда остаётся на диске и указывает куда угодно.
      const st = await fs.stat(target).catch(async (error: unknown) => {
        if (line && (error as NodeJS.ErrnoException).code === 'ENOENT' && (await absent(target))) return undefined;
        throw error;
      });
      if (st === undefined || st.isFile()) return target;
      if (!st.isDirectory()) return undefined;
      if (!directories) throw this.#denied(m, 'view:drag', msg('os.dragBundledOnly', { raw }));
      if (await this.#coversOwn(target)) throw this.#denied(m, 'view:drag', msg('os.dragCoversHome', { raw }));
      return target;
    } catch {
      return undefined;
    }
  }

  /** Путь, названный ровно так, как в `ConfirmedWrite`, плагином, чьё `fs.write` называет его целиком; иначе обычные правила. */
  #confirmable(m: PluginManifest, raw: unknown): string | undefined {
    const rule = this.#env.confirmedWrite;
    if (rule === undefined || typeof raw !== 'string') return undefined;
    const file = path.join(this.#home(), ...rule.file);
    if (!(m.permissions['fs.write'] ?? []).some((area) => (area.startsWith('~') || area.startsWith('/')) && this.#expand(area) === file)) return undefined;
    if (raw === file) return file;
    // Файл, перенесённый переменной окружения: то же право и тот же вопрос человеку на новом месте.
    const env = this.#env.env ?? process.env;
    for (const moved of this.#env.relocated ?? []) {
      const value = env[moved.env];
      if (value === undefined || !path.isAbsolute(value) || !moved.from.every((part, i) => rule.file[i] === part)) continue;
      if (raw === path.join(value, ...(moved.to ?? []), ...rule.file.slice(moved.from.length))) return raw;
    }
    return undefined;
  }

  /** Запись с подтверждением человека: текст, который он видел, и пишется; ссылки на пути проверяются до вопроса и после ответа. */
  async #writeConfirmed(m: PluginManifest, method: string, file: string, text: string, ownerOnly: boolean): Promise<void> {
    const rule = this.#env.confirmedWrite;
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > CONFIRM_MAX_BYTES) throw new CoreError('Invalid', msg('os.confirmTooLarge', { method, confirmMaxBytes: CONFIRM_MAX_BYTES }));
    const refuse = (result: ConfirmedWriteResult, code: 'PermissionDenied' | 'Unavailable', why: Message) => {
      this.#confirmedWrites(m.id, file, bytes, result);
      return new CoreError(code, msg('os.denied', { pluginId: m.id, method, detail: why }));
    };
    const check = async () => {
      const link = await linkOnPath(method, file);
      if (link !== undefined) throw refuse('link', 'PermissionDenied', msg('os.symlinkOnPath', { link }));
      await this.#checkPath(m, method, file, true, 'fs.write', undefined, true, file);
    };
    await check();
    if (this.#confirming || rule === undefined) throw new CoreError('Unavailable', msg('os.confirmPending', { method, file }));
    this.#confirming = true;
    const unloaded = new AbortController();
    const done = this.#track(m.id, () => unloaded.abort());
    try {
      const agreed: unknown = await rule.confirm({ pluginId: m.id, path: file, text }).catch((error: unknown) => {
        throw refuse('no-dialog', 'Unavailable', msg('os.askFailed', { error: errorMessage(error) }));
      });
      // Строгое сравнение: пишет только явное «да».
      if (agreed !== true) throw refuse('declined', 'PermissionDenied', msg('os.notConfirmed', { file }));
      if (unloaded.signal.aborted) throw refuse('unloaded', 'Unavailable', msg('os.unloadedWhileAsking'));
      await check();
      await writeAtomic(method, file, text, () => true, ownerOnly);
      this.#confirmedWrites(m.id, file, bytes, 'written');
    } finally {
      done();
      this.#confirming = false;
    }
  }

  /** `via-contract`: право вызывающего на аргумент чужого члена контракта; поставщик потом выполнит вызов по своим правам. */
  async checkFor(m: PluginManifest, method: string, right: GuardRight, value: string): Promise<void> {
    if (right !== 'secrets.ref') {
      const target = await this.#checkPath(m, method, value, right === 'fs.write', right, 'via-contract');
      // Иначе вызывающий запишет файл и попросит открыть его поставщика, который туда не пишет.
      if (right !== 'shell') return;
      const st = await fs.stat(target).catch(() => undefined);
      // Пропавший путь вызывающий успел бы создать, пока вызов идёт к поставщику.
      if (st === undefined) throw new CoreError('NotFound', msg('os.missingParam', { method, target: value }));
      await this.#checkOpen(m, method, target, st, value, 'via-contract');
      return;
    }
    if (!this.refAllowed(m, value)) throw this.#denied(m, method, msg('os.refNotSecretRef', { value }), 'via-contract');
  }

  refAllowed(m: PluginManifest, ref: string): boolean {
    return !dotSegment(ref) && m.permissions['secrets.ref']?.some((mask) => wildcard(mask, ref)) === true;
  }

  // Записи по очереди: два диалога подряд не затрут друг друга снимком, снятым до чужой записи.
  #saveGrants(): Promise<void> {
    const store = this.#grants;
    if (!store) return Promise.resolve();
    const write = this.#grantWrites.then(() => store.write(Object.fromEntries([...this.#granted].map(([id, set]) => [id, [...set]]))));
    this.#grantWrites = write.catch(() => undefined);
    return write;
  }

  /** `fs.mkdir` с `private`: новое - `0700`, существующий каталог только сужается. */
  async #mkdirOwnerOnly(m: PluginManifest, method: string, dir: string): Promise<void> {
    const before = await fs.stat(dir).catch(() => undefined);
    // Сужение корня проекта или дома отняло бы доступ у того, кто с ними работает, кроме владельца: плагину это решать не за человека.
    if (before !== undefined) {
      const roots = await Promise.all([this.#home(), ...(this.#env.roots?.() ?? []), ...[...this.#roots.values()].flat()].map(real));
      if (roots.some((r) => canonicalPath(r) === canonicalPath(dir))) throw this.#denied(m, method, msg('os.rootOrHomeNotNarrowed', { dir }));
    }
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const now = await fs.lstat(dir);
    if (now.isDirectory()) await fs.chmod(dir, before === undefined ? 0o700 : now.mode & 0o700);
  }

  /**
   * Программой ОС открывается не программа; файл, который мог подготовить не человек, - только документ.
   * Каталог, который система может счесть пакетом и запустить, не открывается: ответ `reveal` - показать его в родительском.
   */
  async #checkOpen(m: PluginManifest, method: string, target: string, st: Stats, given: string, reason?: 'via-contract'): Promise<'open' | 'reveal'> {
    if (EXECUTABLE.test(target) || (st.isFile() && (st.mode & 0o111) !== 0)) throw this.#denied(m, method, msg('os.executableFile', { given }), reason);
    const document = st.isFile() && DOCUMENT.test(target);
    const writable = (await this.#areas(m, 'fs.write')).some((a) => areaDir(a, target) !== undefined);
    if (writable && !document && !st.isDirectory()) throw this.#denied(m, method, msg('os.ownWriteOpensDocuments', { given }), reason);
    const named = (await this.#areas(m, 'shell')).some((a) => a.any !== true && areaDir(a, target) !== undefined);
    if (!named && st.isFile() && !document) throw this.#denied(m, method, msg('os.outsideOpensDocuments', { given }), reason);
    return st.isDirectory() && !(await plainDirectory(target)) ? 'reveal' : 'open';
  }

  /** Свои каталоги создаются раз за активацию плагина: удалить их целиком плагину не даёт `fs.remove`. */
  #ownDirs(pluginId: string): Promise<void> {
    const known = this.#ownMade.get(pluginId);
    if (known) return known;
    const own = this.pathsOf(pluginId);
    const made = Promise.all([fs.mkdir(own.data, { recursive: true }), fs.mkdir(own.temp, { recursive: true })]).then(() => undefined);
    this.#ownMade.set(pluginId, made);
    made.catch(() => {
      if (this.#ownMade.get(pluginId) === made) this.#ownMade.delete(pluginId);
    });
    return made;
  }

  /** `signal` - отмена запроса плагина: пока её слышит только `process.run` (программа и её группа завершаются). */
  async call(m: PluginManifest, method: string, args: readonly unknown[], signal?: AbortSignal): Promise<unknown> {
    try {
      return await this.#call(m, method, args, signal);
    } catch (error) {
      throw missing(method, error);
    }
  }

  async #call(m: PluginManifest, method: string, args: readonly unknown[], signal?: AbortSignal): Promise<unknown> {
    const p = m.permissions;
    switch (method) {
      case 'fs.readText': {
        await this.#ownDirs(m.id);
        const file = await this.#checkPath(m, method, args[0], false);
        // O_NOFOLLOW: путь уже без ссылок, подменённый на ссылку последний компонент не откроется.
        const { handle, size } = await openFile(method, file);
        try {
          const max = this.#limits.readText;
          if (size > max) throw new CoreError('Invalid', msg('os.fileTooLargeSlice', { method, max }));
          return await readAtMost(method, handle, size, max);
        } finally {
          await handle.close();
        }
      }
      case 'fs.readSlice': {
        await this.#ownDirs(m.id);
        const file = await this.#checkPath(m, method, args[0], false);
        const offset = int(method, args[1], 'offset', 0, Number.MAX_SAFE_INTEGER);
        const max = int(method, args[2], 'maxBytes', 4, MAX_SLICE);
        const { handle, size } = await openFile(method, file);
        try {
          const buf = Buffer.alloc(Math.min(max, Math.max(0, size - offset)));
          const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
          const end = offset + bytesRead >= size ? bytesRead : utf8End(buf, bytesRead);
          return { text: buf.toString('utf8', 0, end), bytes: end, size } satisfies FileSlice;
        } finally {
          await handle.close();
        }
      }
      case 'fs.readDataUrl': {
        await this.#ownDirs(m.id);
        const file = await this.#checkPath(m, method, args[0], false);
        const max = args[1] === undefined ? IMAGE_DEFAULT : int(method, args[1], 'maxBytes', 1, IMAGE_MAX);
        const { handle, size } = await openFile(method, file);
        try {
          if (size > max) throw new CoreError('Invalid', msg('os.fileTooLarge', { method, max }));
          const bytes = await readBytesAtMost(method, handle, size, max);
          const mime = imageMime(bytes);
          if (mime === undefined) throw new CoreError('Invalid', msg('os.notImage', { method }));
          return `data:${mime};base64,${bytes.toString('base64')}`;
        } finally {
          await handle.close();
        }
      }
      case 'fs.watch': {
        const id = str(method, args[1], 'id');
        const recursive = watchRecursive(method, args[2]);
        const key = `${m.id}\0${id}`;
        if (this.#watches.has(key)) throw new CoreError('Invalid', msg('os.idTaken', { method, id }));
        if ([...this.#watches.keys()].filter((k) => k.startsWith(`${m.id}\0`)).length >= MAX_WATCHES) throw new CoreError('Invalid', msg('os.tooManyWatches', { method, maxWatches: MAX_WATCHES }));
        // Место занято до первого await: иначе параллельные вызовы прошли бы лимит, а выгрузка посреди вызова оставила бы наблюдателя.
        const startup = new AbortController();
        const reserved = () => {
          this.#watches.delete(key);
          startup.abort();
        };
        this.#watches.set(key, reserved);
        let target: string;
        let first: Stats;
        try {
          await this.#ownDirs(m.id);
          target = await this.#checkPath(m, method, args[0], false);
          first = await fs.stat(target);
          if (recursive && !first.isDirectory()) throw new CoreError('Invalid', msg('os.recursiveNeedsDir', { method, args: String(args[0]) }));
        } catch (error) {
          if (this.#watches.get(key) === reserved) this.#watches.delete(key);
          throw error;
        }
        if (this.#watches.get(key) !== reserved) throw new CoreError('Unavailable', msg('os.pluginUnloaded', { method }));
        const names = new Set<string>();
        let timer: NodeJS.Timeout | undefined;
        const close = (reason?: string) => {
          clearTimeout(timer);
          void watcher.close();
          if (this.#watches.get(key) !== close) return;
          this.#watches.delete(key);
          if (reason !== undefined) this.#push(m.id, 'fs.change', { pluginId: m.id, id, names: [], closed: reason });
        };
        // Право проверяется на каждой пачке: корни воркспейса могли сузиться после подписки.
        const send = async () => {
          timer = undefined;
          let list = [...names];
          names.clear();
          if ((await this.#checkPath(m, method, args[0], false).catch(() => undefined)) !== target) {
            close(tr('os.pathRightsLost'));
            return;
          }
          // Под корнем бывают места, закрытые плагину и при обычном чтении: каталоги других плагинов, данные приложения, защищённые пути. Их имён он не получает.
          if (recursive && list.length > 0) {
            const zones = await this.#zones(m, target);
            list = list.filter((name) => {
              const zone = zoneOf(zones, path.join(target, name), false);
              return zone === undefined || zone === 'own';
            });
          }
          if (this.#watches.get(key) !== close) return;
          if (list.length > 0) this.#push(m.id, 'fs.change', { pluginId: m.id, id, names: list });
          // Наблюдаемый каталог удалён (или заменён другим): ОС следит за прежним и больше ничего не пришлёт. Событие об этом - имя самого каталога, которое плагин не отличит от правки.
          if (!isFile) {
            const gone = await dirGone(target, known);
            if (gone !== undefined && this.#watches.get(key) === close) close(gone);
          }
        };
        // Файл под наблюдением подменяют новым (writeText, редакторы с атомарной записью): наблюдатель привязан к прежнему inode и молчал бы дальше. Поэтому у файла по событию `rename` путь сверяется заново, а по `change` - если inode пути не тот, что у наблюдателя: пока другой процесс (`tail -f`, второй плагин) держит старый файл открытым, Linux не шлёт `rename`, а только `change` старого inode. Само событие передаётся плагину: запись между переоткрытием и чтением не теряется, плагин читает файл после склейки.
        // Не обычный файл по пути (каталог, ссылка) или нет пути - наблюдение закрыто с причиной: следить за детьми каталога плагин не просил.
        const isFile = first.isFile();
        let known = { ino: first.ino, dev: first.dev };
        // Поля объекта, а не переменные: события приходят во время `await`, и анализ потока иначе считает `more` всегда ложным (отсюда и `again`).
        const recheckState = { busy: false, more: false, forced: false };
        const again = (): boolean => recheckState.more;
        const recheck = async (force: boolean): Promise<void> => {
          recheckState.forced ||= force;
          if (recheckState.busy) {
            recheckState.more = true;
            return;
          }
          recheckState.busy = true;
          try {
            do {
              recheckState.more = false;
              const must = recheckState.forced;
              recheckState.forced = false;
              let now: Stats;
              try {
                now = await fs.lstat(target);
              } catch (error) {
                close(tr('os.fileGone', { error: (error as Error).message }));
                return;
              }
              if (this.#watches.get(key) !== close) return;
              if (!now.isFile()) {
                close(tr('os.notFileAnymore'));
                return;
              }
              if (!must && now.ino === known.ino && now.dev === known.dev) continue;
              const stale = watcher;
              try {
                watcher = attach();
              } catch (error) {
                close(tr('os.fileGone', { error: (error as Error).message }));
                return;
              }
              known = { ino: now.ino, dev: now.dev };
              stale.close();
            } while (again());
          } finally {
            recheckState.busy = false;
          }
        };
        const open = this.#env.watch ?? watchFs;
        const attach = (): FSWatcher => {
          const onEvent = (event: string, name: string | null) => {
            if (w !== watcher) return;
            if (name) names.add(path.sep === '/' ? name : name.split(path.sep).join('/'));
            timer ??= setTimeout(() => void send(), WATCH_COALESCE_MS);
            if (isFile) void recheck(event === 'rename');
          };
          const w = recursive ? open(target, { recursive: true }, onEvent) : open(target, onEvent);
          // Без слушателя ошибка наблюдателя (удалён каталог, кончились inotify) уронила бы главный процесс.
          w.on('error', (error) => {
            if (w === watcher) close(tr('os.watchInterrupted', { error: error.message }));
          });
          return w;
        };
        // Рекурсивное слежение идёт в потоке (#211): обход тысяч каталогов и разбор лавины событий не должны занимать цикл главного процесса. Подмена `env.watch` (тесты) остаётся в этом потоке.
        const inWorker = recursive && this.#env.watch === undefined;
        const onTreeNames = (batch: readonly string[]) => {
          for (const name of batch) names.add(path.sep === '/' ? name : name.split(path.sep).join('/'));
          timer ??= setTimeout(() => void send(), WATCH_COALESCE_MS);
        };
        let watcher: { close(): unknown };
        try {
          watcher = inWorker ? await startTreeWatch(target, { names: onTreeNames, failed: (reason, message) => close(tr('os.watchInterrupted', { error: message ?? reason })) }, { signal: startup.signal }) : attach();
        } catch (error) {
          if (this.#watches.get(key) === reserved) this.#watches.delete(key);
          throw watchFailure(method, error, recursive);
        }
        if (this.#watches.get(key) !== reserved) {
          void watcher.close();
          throw new CoreError('Unavailable', msg('os.pluginUnloaded', { method }));
        }
        this.#watches.set(key, close);
        return undefined;
      }
      case 'fs.unwatch': {
        this.#watches.get(`${m.id}\0${str(method, args[0], 'id')}`)?.();
        return undefined;
      }
      case 'fs.list': {
        await this.#ownDirs(m.id);
        const dir = await this.#checkPath(m, method, args[0], false);
        const entries = await fs.readdir(dir, { withFileTypes: true }).catch(async (error: unknown) => {
          // ENOTDIR самого пути при существующем пути: он есть, но не каталог. ENOTDIR предка (`файл/x`) уйдёт как «нет такого пути».
          if ((error as NodeJS.ErrnoException).code === 'ENOTDIR' && (await fs.lstat(dir).then(() => true, () => false))) throw new CoreError('Invalid', msg('os.notDirectory', { method, args: String(args[0]) }));
          throw error;
        });
        return entries.map((e): DirEntry => ({ name: e.name, kind: e.isFile() ? 'file' : e.isDirectory() ? 'dir' : e.isSymbolicLink() ? 'link' : 'other' }));
      }
      case 'fs.stat': {
        await this.#ownDirs(m.id);
        const file = await this.#checkPath(m, method, args[0], false);
        const s = await fs.stat(file);
        return { kind: s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other', size: s.size, mtimeMs: s.mtimeMs } satisfies FileStat;
      }
      case 'fs.realpath': {
        await this.#ownDirs(m.id);
        // Ответ - сам проверенный путь, а не результат второго `realpath`: ссылка, подложенная между проверкой и ответом, вывела бы наружу область. Второе обращение к ОС нужно только за существованием.
        // `stat`, а не `lstat`: висячая ссылка, которую `realOrParent` не раскрыл, иначе вернулась бы как «настоящий путь» вместо NotFound.
        const target = await this.#checkPath(m, method, args[0], false);
        await fs.stat(target);
        return target;
      }
      case 'fs.writeText': {
        await this.#ownDirs(m.id);
        const ownerOnly = ownerOnlyOption(method, args[2]);
        const confirmed = this.#confirmable(m, args[0]);
        if (confirmed !== undefined) return this.#writeConfirmed(m, method, confirmed, str(method, args[1], msg('os.text')), ownerOnly);
        const file = await this.#checkPath(m, method, args[0], true);
        const text = str(method, args[1], msg('os.text'));
        const areas = await this.#areas(m, 'fs.write');
        await writeAtomic(method, file, text, (temp) => areas.some((a) => areaDir(a, temp) !== undefined), ownerOnly);
        return undefined;
      }
      case 'fs.mkdir': {
        await this.#ownDirs(m.id);
        const ownerOnly = ownerOnlyOption(method, args[1]);
        const dir = await this.#checkPath(m, method, args[0], true);
        if (!ownerOnly) {
          await fs.mkdir(dir, { recursive: true });
          return undefined;
        }
        await this.#mkdirOwnerOnly(m, method, dir);
        return undefined;
      }
      case 'fs.remove':
      case 'fs.trash': {
        await this.#ownDirs(m.id);
        const trash = method === 'fs.trash';
        // В корзину уходит названное имя, а не то, на что оно указывает: ссылки разбираются только в каталогах пути.
        const target = await this.#checkPath(m, method, args[0], true, 'fs.write', undefined, !trash);
        const own = this.pathsOf(m.id);
        if (target === (await this.#realApp(own.data)) || target === (await this.#realApp(own.temp))) throw this.#denied(m, method, msg('os.ownDirNotRemoved'));
        const areas = await this.#areas(m, 'fs.write');
        // У `fs.trash` последнее имя идёт как названо: корень области сверяется и по `canonicalPath`.
        if (areas.some((a) => areaDir(a, target) === target || (a.segs.length === 0 && canonicalPath(a.root) === canonicalPath(target)))) throw this.#denied(m, method, msg('os.rootNotRemoved', { args: String(args[0]) }));
        // Ссылка сама ничего внутри не несёт: чтение каталога по ней смотрело бы чужое дерево.
        const named = trash ? await fs.lstat(target).catch(() => undefined) : undefined;
        if (trash && named === undefined) throw new CoreError('NotFound', msg('os.missingParam', { method, target: String(args[0]) }));
        const link = named?.isSymbolicLink() === true;
        if (!link && !inside(await this.#realApp(own.data), target) && !inside(await this.#realApp(own.temp), target) && (await containsGit(target))) {
          throw this.#denied(m, method, msg('os.containsGit', { args: String(args[0]) }));
        }
        if (!trash) await fs.rm(target, { recursive: true, force: true });
        else {
          if (!this.#env.shell?.trashItem) throw new CoreError('Unavailable', msg('os.noTrash'));
          await this.#env.shell.trashItem(target).catch((error: unknown) => {
            throw new CoreError('Unavailable', msg('os.trashFailed', { method, error: errorMessage(error) }));
          });
        }
        return undefined;
      }
      case 'envLayer.set': {
        if (!p['env.layer']) throw this.#denied(m, method, msg('os.noEnvLayer'));
        this.#layers.set(m.id, readLayer(method, args[0]));
        this.#layerWaits.get(m.id)?.open();
        return undefined;
      }
      case 'envLayer.names':
        if (!p['env.layer']) throw this.#denied(m, method, msg('os.noEnvLayer'));
        return Object.keys(this.#env.env ?? process.env).toSorted();
      case 'process.run':
        return this.#run(m, args, signal);
      case 'process.spawn':
        return this.#spawnLong(m, args);
      case 'process.write':
        this.#needRight(m, method, p.process, 'process');
        return this.#spawns.write(m.id, str(method, args[0], 'id'), str(method, args[1], msg('os.data')), args[2] === true).then(() => undefined);
      case 'process.kill':
        this.#needRight(m, method, p.process, 'process');
        this.#spawns.kill(m.id, str(method, args[0], 'id'));
        return undefined;
      case 'pty.spawn': {
        const table = this.#ptyTable();
        const o = isRecord(args[0]) ? args[0] : {};
        const program = str(method, o.program, msg('os.program'));
        const argv = o.args ?? [];
        const loaded = this.#whileLoaded(m.id, method);
        try {
          const checked = await this.#program(m, 'pty', method, program, argv, o);
          // Confused deputy: описание чужого поставщика идёт под правом потребителя, только если поставщик сам его объявил.
          if (o.describedBy !== undefined) {
            const id = str(method, o.describedBy, 'describedBy');
            const provider = this.#manifestOf(id);
            if (!provider) throw this.#denied(m, method, msg('context.noPlugin', { pluginId: id }));
            const refused = ruleRefusal(provider, 'launch', program, checked.argv, Object.keys(isRecord(o.env) ? o.env : {}));
            if (refused) throw this.#denied(m, method, msg('wire.prefixed', { method: id, what: refused }));
          }
          const size = (v: unknown, fallback: number) => (Number.isInteger(v) && (v as number) > 0 && (v as number) <= 1000 ? (v as number) : fallback);
          // Без await между проверкой и таблицей: дальше уход владельца видит она сама.
          loaded.check();
          return await table.spawn(m.id, { program: checked.file, args: checked.argv, ...(checked.cwd !== undefined && { cwd: checked.cwd }), env: checked.env, cols: size(o.cols, 80), rows: size(o.rows, 24), persist: o.persist === true });
        } finally {
          loaded.done();
        }
      }
      // Члены ниже работают по таблице самого плагина и права сами не проверяют: без права отказ - здесь, с записью denied (#241), а не побочный NotFound.
      case 'pty.share':
        this.#needRight(m, method, p.pty, 'pty');
        return this.#ptyTable().share(m.id, str(method, args[0], 'id'));
      case 'pty.list':
        this.#needRight(m, method, p.pty, 'pty');
        return this.#ptyTable().list(m.id);
      case 'pty.attach':
        this.#needRight(m, method, p.pty, 'pty');
        return await this.#ptyTable().attach(m.id, str(method, args[0], 'id'));
      case 'pty.write':
        this.#needRight(m, method, p.pty, 'pty');
        this.#ptyTable().write(m.id, str(method, args[0], 'id'), str(method, args[1], msg('os.input')));
        return undefined;
      case 'pty.resize': {
        this.#needRight(m, method, p.pty, 'pty');
        const [cols, rows] = [args[1], args[2]];
        if (!Number.isInteger(cols) || !Number.isInteger(rows) || (cols as number) < 1 || (rows as number) < 1 || (cols as number) > 1000 || (rows as number) > 1000) throw new CoreError('Invalid', msg('os.ptySize', { method }));
        this.#ptyTable().resize(m.id, str(method, args[0], 'id'), cols as number, rows as number);
        return undefined;
      }
      case 'pty.kill': {
        this.#needRight(m, method, p.pty, 'pty');
        const signal = args[1];
        if (signal !== undefined && !PTY_SIGNALS.includes(signal as never)) throw new CoreError('Invalid', msg('os.ptySignal', { method, ptySignals: PTY_SIGNALS.join(', ') }));
        this.#ptyTable().kill(m.id, str(method, args[0], 'id'), signal as string | undefined);
        return undefined;
      }
      case 'net.fetch':
        return this.#fetch(m, args);
      case 'serve.http':
        if (!p.serve) throw this.#denied(m, method, msg('os.noServe'));
        return this.#serves.open(m.id, str(method, args[0], 'id'));
      case 'serve.close':
        this.#needRight(m, method, p.serve, 'serve');
        this.#serves.close(m.id, str(method, args[0], 'id'));
        return undefined;
      case 'socket.serve':
        if (!p['serve.socket']) throw this.#denied(m, method, msg('os.noServeSocket'));
        return this.#sockets.open(m.id, str(method, args[0], 'id'));
      case 'socket.close':
        this.#needRight(m, method, p['serve.socket'], 'serve.socket');
        this.#sockets.close(m.id, str(method, args[0], 'id'));
        return undefined;
      case 'socket.write':
        this.#needRight(m, method, p['serve.socket'], 'serve.socket');
        return this.#sockets.write(m.id, str(method, args[0], msg('os.connection')), str(method, args[1], msg('os.data')), args[2] === true);
      case 'socket.destroy':
        this.#needRight(m, method, p['serve.socket'], 'serve.socket');
        this.#sockets.destroy(m.id, str(method, args[0], msg('os.connection')));
        return undefined;
      case 'env.get': {
        const name = str(method, args[0], msg('os.name'));
        if (!p.env?.includes(name)) throw this.#denied(m, method, msg('os.envNotAllowedName', { name }));
        return this.#layered((n) => n === name, this.#layerValues(m.id))[name];
      }
      case 'clipboard.readText':
      case 'clipboard.writeText': {
        const want = method === 'clipboard.readText' ? 'read' : 'write';
        if (!p.clipboard?.includes(want)) throw this.#denied(m, method, msg('os.noClipboard', { want }));
        if (!this.#env.clipboard) throw new CoreError('Unavailable', msg('os.noClipboardEnv'));
        if (want === 'read') return this.#env.clipboard.readText();
        await this.#env.clipboard.writeText(str(method, args[0], msg('os.text')));
        return undefined;
      }
      case 'secrets.get':
      case 'secrets.set':
      case 'secrets.delete': {
        const store = await this.#store();
        const key = `${m.id}/${str(method, args[0], msg('os.key'))}`;
        if (method === 'secrets.get') return this.#seen(m.id, await store.get(key));
        if (method === 'secrets.set') {
          const value = str(method, args[1], msg('os.value'));
          await store.set(key, value);
          this.#seen(m.id, value);
          return undefined;
        }
        return store.delete(key);
      }
      case 'secrets.resolve':
        return this.#resolve(m, args[0]);
      case 'shell.openPath': {
        const loaded = this.#whileLoaded(m.id, method);
        try {
          const target = await this.#checkPath(m, method, args[0], false, 'shell');
          const st = await fs.stat(target).catch(() => undefined);
          if (st === undefined) throw new CoreError('NotFound', msg('os.missingParam', { method, target: String(args[0]) }));
          const how = await this.#checkOpen(m, method, target, st, String(args[0]));
          if (!this.#env.shell) throw new CoreError('Unavailable', msg('os.noOpenEnv'));
          await this.#envReady(m.id, method);
          loaded.check();
          if (how === 'open') await this.#env.shell.openPath(target, this.#openEnv(m.id));
          else if (this.#env.shell.showItemInFolder) await this.#env.shell.showItemInFolder(target);
          else throw new CoreError('Unavailable', msg('os.noOpenEnv'));
        } finally {
          loaded.done();
        }
        return undefined;
      }
      case 'shell.openExternal': {
        const raw = str(method, args[0], 'URL');
        let url: URL;
        try {
          url = new URL(raw);
        } catch {
          throw new CoreError('Invalid', msg('os.notUrl', { method, raw }));
        }
        if (!(p.shell ?? []).includes(url.protocol)) throw this.#denied(m, method, msg('os.schemeNotInShell', { protocol: url.protocol }));
        if (!this.#env.shell) throw new CoreError('Unavailable', msg('os.noOpenEnv'));
        const loaded = this.#whileLoaded(m.id, method);
        try {
          await this.#envReady(m.id, method);
          loaded.check();
          await this.#env.shell.openExternal(url.href, this.#openEnv(m.id));
        } finally {
          loaded.done();
        }
        return undefined;
      }
      case 'dialog.open': {
        const options = readDialogOptions(method, args[0]);
        if (!this.#env.dialog) throw new CoreError('Unavailable', msg('os.noDialogEnv'));
        const chosen = (await this.#env.dialog.open(options)).filter((c) => path.isAbsolute(c));
        // Человек выбирал, пока плагин сняли (disable, uninstall): выбор снятому не записывается, иначе его унаследует новый плагин с тем же id.
        if (!this.#approved.has(m.id)) throw new CoreError('Unavailable', msg('os.dialogOwnerGone', { id: m.id }));
        const grants = this.#granted.get(m.id) ?? new Set<string>();
        const before = grants.size;
        for (const c of chosen) grants.add(await real(c));
        this.#granted.set(m.id, grants);
        // Выбор человека уже сделан и действует в этом запуске; несохранённый - его забота при следующем, а не отказ плагину сейчас.
        if (grants.size > before) await this.#saveGrants().catch(() => undefined);
        return chosen;
      }
      case 'security.setRoots': {
        if (!p['security.roots']) throw this.#denied(m, method, msg('os.noSecurityRoots'));
        const roots = args[0];
        if (!Array.isArray(roots) || !roots.every((r): r is string => typeof r === 'string' && path.isAbsolute(r))) throw new CoreError('Invalid', msg('os.absolutePathList', { method }));
        const accepted: string[] = [];
        const named = await this.#namedRoots(m);
        // Корень - каталог проекта: корень ФС, домашний каталог или каталог приложения открыли бы плагинам с workspace всё.
        const closed = await Promise.all([this.#home(), this.#env.dataDir, this.#env.tempDir, ...(this.#env.appDir === undefined ? [] : [this.#env.appDir]), ...(this.#env.protectedPaths ?? [])].map(realOrParent));
        closed.push(...(this.#env.protectedPaths ?? []).map((p) => path.resolve(p)));
        for (const r of roots) {
          const dir = await real(r);
          const stat = await fs.stat(dir).catch(() => undefined);
          if (!stat?.isDirectory()) throw this.#denied(m, method, msg('os.rootNotDir', { root: r }));
          if (path.dirname(dir) === dir || (await Promise.all(closed.map((c) => covers(dir, c)))).includes(true)) throw this.#denied(m, method, msg('os.rootTooWide', { root: r }));
          // Корень из присланного файла воркспейса области не открывает (У-40, ADR-CH-0015): его подтверждает человек - слоем пользователя или выбором в диалоге.
          const sent = named.workspace.find((w) => closedInside(w, dir) || closedInside(dir, w));
          if (sent !== undefined && !named.confirmed.some((c) => inside(c, dir))) {
            throw this.#denied(m, method, msg('os.rootFromWorkspace', { root: r, sent }));
          }
          accepted.push(dir);
        }
        this.#roots.set(m.id, accepted);
        return undefined;
      }
      default:
        throw new CoreError('Invalid', msg('os.noSuchCall', { method }));
    }
  }

  /**
   * Пути из config плагина по слоям: `workspace` - из файла воркспейса, `confirmed` - то, что назвал человек (слой пользователя) или выбрал в диалоге (`granted`).
   * Берётся принятое ядром значение (`approve`), а не то, что плагин записал после: запись плагина в слой пользователя защитой не считается.
   */
  async #namedRoots(m: PluginManifest): Promise<{ workspace: string[]; confirmed: string[] }> {
    const { trusted, untrusted } = this.#approved.get(m.id) ?? this.#configOf(m.id);
    const resolve = (config: Record<string, unknown>) => Promise.all(namedPaths(config).map((name) => real(this.#expand(name))));
    const [workspace, user] = await Promise.all([resolve(untrusted), resolve(trusted)]);
    return { workspace, confirmed: [...user, ...(this.#granted.get(m.id) ?? [])] };
  }

  async #store(): Promise<SecretStore> {
    const store = this.#env.secrets;
    if (store === undefined || !(await store.available())) throw new CoreError('Unavailable', msg('loader.secretsUnavailable', { reason: secretsReason(store) ?? msg('os.noOsEncryption') }));
    return store;
  }

  async #resolve(m: PluginManifest, raw: unknown): Promise<SecretValue> {
    const ref = typeof raw === 'string' ? raw : isRecord(raw) && typeof raw.$secret === 'string' ? raw.$secret : undefined;
    if (ref === undefined) throw new CoreError('Invalid', msg('os.secretResolveShape'));
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//.exec(ref)?.[1];
    if (scheme === undefined) {
      const value = await (await this.#store()).get(`${m.id}/${ref}`);
      if (value === undefined) throw new CoreError('Unavailable', msg('os.noSecret', { ref }));
      this.#seen(m.id, value);
      return { value };
    }
    if (!this.refAllowed(m, ref)) throw this.#denied(m, 'secrets.resolve', msg('os.refNotSecretRef', { value: ref }));
    throw new CoreError('Unavailable', msg('os.noSecretScheme', { scheme }));
  }

  #ptyTable(): PtyTable {
    if (!this.#pty) throw new CoreError('Unavailable', msg('os.noPty'));
    return this.#pty;
  }

  /** Окружение открывателя: только когда слой что-то меняет для этого плагина, иначе приложение открывает своими средствами. */
  #openEnv(pluginId: string): Record<string, string> | undefined {
    const values = this.#layerValues(pluginId);
    return [...this.#layers.values()].some((l) => (values && l.set.size > 0) || l.unset.size > 0) ? this.#layered(undefined, values) : undefined;
  }

  /** Одна проверка на `process` и `pty`: копии разъехались бы, и отставшая открыла бы обход. */
  async #program(m: PluginManifest, key: 'process' | 'pty', method: string, program: string, argv: unknown, options: Record<string, unknown>, signal?: AbortSignal) {
    if (!Array.isArray(argv) || !argv.every((a): a is string => typeof a === 'string')) throw new CoreError('Invalid', msg('os.argsNotStrings', { method }));
    const extra = isRecord(options.env) ? Object.fromEntries(Object.entries(options.env).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};
    const refused = ruleRefusal(m, key, program, argv, Object.keys(extra));
    if (refused) throw this.#denied(m, method, refused);
    const env0 = this.#env.env ?? process.env;
    // Оболочка входа даёт программе PATH из профиля человека: окно, открытое из Dock или меню, его не наследует.
    const file = program === LOGIN_SHELL ? (env0.SHELL?.length ? env0.SHELL : '/bin/sh') : program;
    const cwd = options.cwd === undefined ? undefined : await this.#checkPath(m, method, options.cwd, false);
    await this.#envReady(m.id, method, signal);
    // `inherit` правила `process` (#276): названные переменные приложения идут программе, а плагину их значения не отдаются.
    const rule = key === 'process' ? matchRules(m, key, program, argv).rule : undefined;
    const inherit = typeof rule === 'object' ? (rule.inherit ?? []) : [];
    const inherited = (name: string) => inherit.some((a) => envNameAllowed(a, name));
    // `inheritEnv`: всё окружение - плагину из списка приложения; запуск по описанию поставщика (`describedBy`) - только когда в списке и поставщик.
    const describer = key === 'pty' ? options.describedBy : undefined;
    const full = [m.id, ...(describer === undefined ? [] : [describer])].every((id) => typeof id === 'string' && this.#fullEnv?.granted(id) === true);
    // Владелец слоя вычисляет значения своими программами (`pass`, `vault`): им нужно всё окружение приложения, а не только базовое.
    // С `inheritEnv` - не тот, кто сам или чей хост не прошёл проверку: код в том же хосте от владельца неотличим.
    const owner = m.permissions['env.layer'] === true && key === 'process' && this.#fullEnv?.refused(m.id) !== true;
    const keep = full || owner ? undefined : (name: string) => BASE_ENV.test(name) || inherited(name);
    const base = this.#layered(keep, this.#fullEnv === undefined || full);
    // Значение, названное самим вызовом, плагин знает и так.
    const hidden = hiddenValues(Object.entries(base).flatMap(([name, value]) => (inherited(name) && !Object.hasOwn(extra, name) ? [value] : [])));
    // Плагин, получивший значение в обход вывода, не положит его в журнал и трассу: они вычёркивают все виденные секреты.
    for (const value of hidden) this.#seen(m.id, value);
    return { file, argv, cwd, env: { ...base, ...extra }, hidden };
  }

  async #run(m: PluginManifest, args: readonly unknown[], signal?: AbortSignal): Promise<ProcessResult> {
    const method = 'process.run';
    const program = str(method, args[0], msg('os.program'));
    const options = isRecord(args[2]) ? args[2] : {};
    const loaded = this.#whileLoaded(m.id, method);
    try {
      const { file, argv, cwd, env, hidden } = await this.#program(m, 'process', method, program, args[1], options, signal);
      loaded.check();
      const timeout = typeof options.timeoutMs === 'number' ? options.timeoutMs : 0;
      const maxOutput = options.maxOutputBytes === undefined ? this.#limits.processOutput : int(method, options.maxOutputBytes, 'maxOutputBytes', 1, this.#limits.processOutputMax);
      const runs = this.#runs.get(m.id) ?? { n: 0 };
      if (runs.n >= this.#limits.runs) throw new CoreError('Invalid', msg('os.tooManyPrograms', { method, id: m.id, count: runs.n }));
      this.#runs.set(m.id, runs);
      runs.n++;
      try {
        return await this.#spawnRun(m.id, program, file, argv, cwd, env, hidden, timeout, maxOutput, options.input, signal);
      } finally {
        runs.n--;
      }
    } finally {
      loaded.done();
    }
  }

  /** `process.spawn`: те же проверки и общий предел программ, что у `run`; процесс живёт до kill, выхода или выгрузки плагина. */
  async #spawnLong(m: PluginManifest, args: readonly unknown[]): Promise<undefined> {
    const method = 'process.spawn';
    const id = str(method, args[0], 'id');
    const program = str(method, args[1], msg('os.program'));
    const options = isRecord(args[3]) ? args[3] : {};
    const loaded = this.#whileLoaded(m.id, method);
    try {
      const { file, argv, cwd, env, hidden } = await this.#program(m, 'process', method, program, args[2], options);
      loaded.check();
      const runs = this.#runs.get(m.id) ?? { n: 0 };
      if (runs.n >= this.#limits.runs) throw new CoreError('Invalid', msg('os.tooManyPrograms', { method, id: m.id, count: runs.n }));
      this.#runs.set(m.id, runs);
      runs.n++;
      let freed = false;
      await this.#spawns.open(m.id, id, { program, file, argv, cwd, env, hidden }, () => {
        if (freed) return;
        freed = true;
        runs.n--;
      });
      // Выгрузка между запуском и событием `spawn`: `forget` этого процесса ещё не видел.
      try {
        loaded.check();
      } catch (error) {
        this.#spawns.kill(m.id, id);
        throw error;
      }
      return undefined;
    } finally {
      loaded.done();
    }
  }

  #spawnRun(pluginId: string, program: string, file: string, argv: string[], cwd: string | undefined, env: Record<string, string>, hidden: readonly string[], timeout: number, maxOutput: number, input: unknown, signal?: AbortSignal): Promise<ProcessResult> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new CoreError('Cancelled', msg('os.runCancelledBeforeStart')));
        return;
      }
      // Своя группа процессов: тайм-аут и выгрузка плагина гасят и то, что программа запустила сама.
      const child = spawn(file, argv, { cwd, env, shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
      let exited = false;
      child.once('exit', () => {
        exited = true;
      });
      const stop = (signal: NodeJS.Signals) => {
        if (child.pid === undefined) return;
        // До close, а не до выхода лидера: потомки, держащие его вывод, ещё живы в группе.
        if (!exited) killGroup(child.pid, signal);
        // Лидер собран, его pid свободен для чужого процесса: сигнал только группе - её номер не переиспользуется, пока в ней кто-то жив.
        else if (process.platform !== 'win32') {
          try {
            process.kill(-child.pid, signal);
          } catch {
            // Группа пуста: добивать некого.
          }
        }
      };
      // Программа, глушащая SIGTERM, иначе жила бы без срока, не возвращала бы `run` и держала место в пределе `runs`; таймер снимает `done`.
      let kill: NodeJS.Timeout | undefined;
      const terminate = () => {
        stop('SIGTERM');
        kill ??= setTimeout(() => stop('SIGKILL'), KILL_GRACE_MS);
      };
      const timer = timeout > 0 ? setTimeout(terminate, timeout) : undefined;
      const untrack = this.#track(pluginId, () => stop('SIGKILL'));
      // Отмена вызывающего: SIGTERM всей группе и SIGKILL через 2 с, как по тайм-ауту (программа, глухая к SIGTERM, иначе держала бы место в пределе runs до выгрузки плагина); вызывающий уже получил Cancelled от канала, здесь ждём close.
      let cancelled = false;
      const onAbort = () => {
        cancelled = true;
        terminate();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const done = () => {
        clearTimeout(timer);
        clearTimeout(kill);
        untrack();
        signal?.removeEventListener('abort', onAbort);
      };
      let truncated = false;
      // Предел в байтах и на каждый поток: символ UTF-8 бывает на границе кусков трубы, декодер держит недочитанные байты.
      const collect = () => {
        const decoder = new StringDecoder('utf8');
        let text = '';
        let bytes = 0;
        let full = false;
        return {
          write: (chunk: Buffer) => {
            if (full) return;
            const room = maxOutput - bytes;
            const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
            bytes += part.length;
            text += decoder.write(part);
            if (part !== chunk) {
              full = truncated = true;
              terminate();
            }
          },
          // Оборванный символ на границе предела не дописывается: `end()` дал бы U+FFFD.
          end: () => text + (full ? '' : decoder.end()),
        };
      };
      const out = collect();
      const err = collect();
      child.stdout.on('data', (c: Buffer) => out.write(c));
      child.stderr.on('data', (c: Buffer) => err.write(c));
      child.once('error', (error) => {
        done();
        reject(new CoreError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'NotFound' : 'Remote', msg('wire.prefixed', { method: program, what: error.message })));
      });
      child.once('close', (code, sig) => {
        done();
        if (cancelled) {
          reject(new CoreError('Cancelled', msg('os.runCancelled')));
          return;
        }
        // `kill` заведён, когда программу остановило ядро (тайм-аут, предел вывода), даже если она вышла сама с кодом.
        const cut = kill !== undefined || sig !== null;
        resolve({ code, signal: sig, stdout: hideText(out.end(), hidden, cut), stderr: hideText(err.end(), hidden, cut), truncated });
      });
      // Программа вправе выйти, не читая ввод: без слушателя EPIPE уронил бы процесс ядра. Итог скажут код выхода и вывод.
      child.stdin.on('error', () => undefined);
      child.stdin.end(typeof input === 'string' ? input : undefined);
    });
  }

  /** Отметка о выгрузке на время вызова: `check` зовётся после ожиданий, прямо перед запуском, - `forget` мог пройти, пока вызов ждал. */
  #whileLoaded(pluginId: string, method: string): { readonly check: () => void; readonly done: () => void } {
    let unloaded = false;
    const done = this.#track(pluginId, () => {
      unloaded = true;
    });
    return {
      check: () => {
        if (unloaded) throw new CoreError('Unavailable', msg('os.pluginUnloaded', { method }));
      },
      done,
    };
  }

  #track(pluginId: string, cancel: () => void): () => void {
    const set = this.#pending.get(pluginId) ?? new Set();
    this.#pending.set(pluginId, set);
    set.add(cancel);
    return () => void set.delete(cancel);
  }

  async #fetch(m: PluginManifest, args: readonly unknown[]): Promise<HttpResponse> {
    const method = 'net.fetch';
    let url: URL;
    try {
      url = new URL(str(method, args[0], msg('os.address')));
    } catch {
      throw new CoreError('Invalid', msg('os.addressNotUrl', { method }));
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw this.#denied(m, method, msg('os.scheme', { protocol: url.protocol }));
    // Прежний fetch отвергал учётные данные в адресе, а node:http отправил бы их как Basic: заголовок задаёт плагин явно.
    if (url.username !== '' || url.password !== '') throw new CoreError('Invalid', msg('os.urlCredentials', { method }));
    const { trusted, untrusted } = this.#approved.get(m.id) ?? { trusted: {}, untrusted: {} };
    const entries = m.permissions.net ?? [];
    // Хост из `config:<поле>` назвал человек, принимая настройку: внутренний адрес у него - ожидаемый (Jira за VPN).
    const rights = entries.flatMap((h) => configHost(h, trusted).map((host) => ({ host, named: h.startsWith('config:') })));
    // Запись без порта - только порт схемы по умолчанию: URL сводит его к пустой строке.
    const right = rights.find((r) => r.host === url.host.toLowerCase());
    if (!right) {
      // Значение из файла воркспейса хоста не даёт (ADR-CH-0015): причина называет поле, чтобы человек знал, где его задать.
      const field = entries.find((h) => h.startsWith('config:') && configHost(h, untrusted).includes(url.host.toLowerCase()));
      throw this.#denied(m, method, field === undefined ? msg('os.hostNotInNet', { host: url.host }) : msg('os.hostFromWorkspace', { host: url.host, field }));
    }
    const request = isRecord(args[1]) ? args[1] : {};
    // Признак защиты не той формы отвергается, а не читается как «выключен».
    if (request.publicOnly !== undefined && typeof request.publicOnly !== 'boolean') throw new CoreError('Invalid', msg('os.publicOnlyFlag', { method }));
    const publicOnly = request.publicOnly === true;
    // Локальный адрес открыт там, где его назвали: IP-адрес и localhost в праве, хост из настройки человека. `publicOnly` это послабление снимает.
    const bare = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const local = !publicOnly && (right.named || net.isIP(bare) !== 0 || bare === 'localhost' || bare.endsWith('.localhost'));
    // Link-local и метаданные облака закрыты и названному хосту; проверка одна на всех путях: адрес-литерал здесь (DNS ему не нужен), имя - в соединении.
    const refuse = (address: string): Error | undefined => {
      if (isForbiddenAddress(address)) return this.#denied(m, method, msg('os.linkLocalAddress', { address, host: url.host }));
      return !local && isLocalAddress(address) ? this.#denied(m, method, msg('os.localAddress', { address, note: publicOnly ? msg('os.publicOnlyNote') : '', host: url.host })) : undefined;
    };
    if (net.isIP(bare) !== 0) {
      const refusal = refuse(bare);
      if (refusal) throw refusal;
    }
    const headers = isRecord(request.headers) ? Object.fromEntries(Object.entries(request.headers).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};
    const timeout = typeof request.timeoutMs === 'number' && request.timeoutMs > 0 ? request.timeoutMs : FETCH_TIMEOUT_MS;
    const held = this.#fetches.get(m.id) ?? { n: 0, bytes: 0 };
    if (held.n >= this.#limits.fetches) throw new CoreError('Invalid', msg('os.tooManyRequests', { method, id: m.id, count: held.n }));
    this.#fetches.set(m.id, held);
    held.n++;
    let taken = 0;
    const take = (bytes: number) => {
      if (held.bytes + bytes > this.#limits.fetchBytes) throw new CoreError('Invalid', msg('os.responsesTooLarge', { method, id: m.id, fetchBytes: this.#limits.fetchBytes }));
      held.bytes += bytes;
      taken += bytes;
    };
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new CoreError('Timeout', msg('os.responseTimeout', { method, host: url.host, timeout }))), timeout);
    const untrack = this.#track(m.id, () => abort.abort(new CoreError('Unavailable', msg('os.pluginUnloaded', { method }))));
    try {
      // Переадресация не идёт сама: иначе ответ пришёл бы с хоста, которого нет в праве.
      const verb = typeof request.method === 'string' ? request.method : 'GET';
      const body = typeof request.body === 'string' ? { body: request.body } : {};
      const real = this.#env.lookup ?? dns.lookup;
      const response = this.#env.fetch
        ? await this.#env.fetch(url, { method: verb, headers, redirect: 'manual', signal: abort.signal, ...body })
        : await transport(url, {
            method: verb,
            headers,
            signal: abort.signal,
            local,
            owner: m.id,
            // Проверка на том же резолве, по которому идёт соединение: отдельный `dns.lookup` до запроса мог бы получить другой ответ.
            lookup: guardedLookup(real, refuse),
            ...body,
          });
      return { status: response.status, headers: Object.fromEntries(response.headers), body: await readBody(response, MAX_BODY, take) };
    } catch (error) {
      throw abort.signal.aborted && abort.signal.reason instanceof CoreError ? abort.signal.reason : error;
    } finally {
      clearTimeout(timer);
      untrack();
      held.n--;
      held.bytes -= taken;
    }
  }
}

/** Тело читается в главном процессе: без предела ответ сервера съел бы память всего приложения. `take` считает байты в общем пределе плагина. */
async function readBody(response: Response, limit: number, take: (bytes: number) => void): Promise<string> {
  if (!response.body) return '';
  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new CoreError('Remote', msg('os.responseTooLarge', { limit: limit / 1024 / 1024 }));
    }
    try {
      take(value.byteLength);
    } catch (error) {
      await reader.cancel();
      throw error;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
