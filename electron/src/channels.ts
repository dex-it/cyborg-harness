// Каналы IPC главного процесса: окно -> служба плагинов и виды -> служба плагинов. Имена те же, что в preload.ts (test/channels.test.ts).
import { BrowserWindow, dialog, ipcMain, MessageChannelMain, nativeImage, nativeTheme, screen, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents, type WebFrameMain } from 'electron';
import { isRecord } from './guards.ts';
import type { PluginsService } from './plugins.ts';
import { themeTokens } from './theme.ts';
import { frameAddress, PATH_MIME, viewOfUrl, viewOrigin } from './view-protocol.ts';
import { dragHit, dragInFrame, dragTarget, PathDrags, ViewDrags, type DragHit, type PathSource, type PathTarget } from './view-drag.ts';
import type { DragPoint } from './path-drag-source.ts';
import { ViewTerminals, type TerminalFrame } from './view-terminals.ts';
import { framesOfPlugin, openedView, senderPlugin, type ViewGroups } from './view-frames.ts';
import { framesOf, fromWindow } from './views.ts';
import { errorOf, msg, tr } from './messages.ts';

/** Канал, который принимает только документ окна: вид плагина не выключит соседа, даже если обойдёт свой preload. */
export function windowChannel(channel: string, handler: (arg: unknown) => unknown): void {
  ipcMain.handle(channel, (event: IpcMainInvokeEvent, arg: unknown) => {
    if (!fromWindow(event)) throw errorOf(msg('electron.channel.windowOnly', { channel }));
    return handler(arg);
  });
}

/**
 * Канал, который принимает вид плагина: плагин берётся из адреса фрейма-отправителя (группа из origin, плагин из пути, плагин обязан состоять в группе),
 * а не из аргументов, поэтому вид не вызовет команду плагина вне своей группы. Внутри группы плагины друг друга не различают (SAD 3.8).
 * Не вид (окно, чужая страница) получает `notView`. Точка расширения для каналов приложения (K-13); `groups` - служба плагинов.
 */
export function viewChannel(groups: ViewGroups, channel: string, handler: (pluginId: string, ...args: unknown[]) => unknown, notView?: unknown): void {
  ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    const pluginId = senderPlugin(event, groups);
    // Текст по умолчанию - при отказе, а не при регистрации: приложение может выбрать язык позже.
    return pluginId === undefined ? (notView === undefined ? { error: tr('electron.channel.notView') } : notView) : handler(pluginId, ...args);
  });
}

export interface WindowChannelsOptions {
  readonly plugins: PluginsService;
  /** Окно приложения; пока его нет, `views:visibility` ничего не делает. */
  readonly window: () => BrowserWindow | undefined;
  /** Куда класть выгрузку диагностики: имя файла предлагается, `undefined` - человек отказался. По умолчанию - системный диалог «Сохранить как». */
  readonly exportTarget?: (suggested: string) => Promise<string | undefined>;
}

/**
 * Обрывает звук кадра вида: документ окна заново вставляет его <iframe>. Не `frame.reload()`: его вид отменил бы через `beforeunload`;
 * и не по адресу кадра: его вид меняет сам (`pushState`), а атрибут `src` ставит окно. Остальные виды не трогаются: у них могут быть открытые формы.
 * Фрейм не найден (убран из окна - звук уже оборван) или скрипт не выполнился - перезагрузка кадров, чей адрес называет этот вид.
 */
async function restartViewFrame(contents: WebContents, group: string, pluginId: string, view: string): Promise<void> {
  const origin = viewOrigin(group);
  const match = `el.tagName === 'IFRAME' && el.src.startsWith(${JSON.stringify(`${origin}/${pluginId}/`)}) && new URL(el.src).searchParams.get('view') === ${JSON.stringify(view)}`;
  const script = `(() => { let found = 0; const walk = (root) => { for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) walk(el.shadowRoot); if (${match}) { const parent = el.parentNode, next = el.nextSibling; el.remove(); parent.insertBefore(el, next); found += 1; } } }; walk(document); return found; })()`;
  const found: unknown = await contents.executeJavaScript(script).catch(() => 0);
  if (found !== 0) return;
  for (const frame of framesOf(contents, origin)) if (frameAddress(frame.url)?.plugin === pluginId && viewOfUrl(frame.url) === view) frame.reload();
}

/** Каналы окна: снимок и кнопки службы плагинов, ответ диалога, закрытие документа, видимость видов. */
export function registerWindowChannels({ plugins, window, exportTarget }: WindowChannelsOptions): void {
  const choose =
    exportTarget ??
    (async (suggested: string) => {
      const win = window();
      const options = { defaultPath: suggested, filters: [{ name: tr('electron.channel.textFilter'), extensions: ['txt'] }] };
      const { canceled, filePath } = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
      return canceled ? undefined : filePath;
    });
  windowChannel('diagnostics:export', async () => {
    const file = await choose(`cyborg-diagnostics-${new Date().toISOString().replaceAll(/[:.]/g, '-')}.txt`);
    return file === undefined ? {} : plugins.exportDiagnostics(file);
  });
  plugins.onMicrophone(
    (pluginId, view, reason) => {
      const win = window();
      if (win) for (const frame of framesOfPlugin(win.webContents, plugins.groupOf(pluginId), pluginId)) if (viewOfUrl(frame.url) === view) frame.send('view:microphone-end', reason);
    },
    (pluginId, view) => {
      const win = window();
      const group = plugins.groupOf(pluginId);
      if (win && group !== undefined) void restartViewFrame(win.webContents, group, pluginId, view);
    },
  );
  windowChannel('plugins:snapshot', () => plugins.snapshot());
  windowChannel('plugins:enable', (id) => plugins.enable(id));
  windowChannel('plugins:disable', (arg) => (isRecord(arg) ? plugins.disable(arg.id, arg.keepPty) : plugins.disable(arg)));
  windowChannel('plugins:disable-preview', (id) => plugins.disablePreview(id));
  windowChannel('plugins:end-kept-pty', (id) => plugins.endKeptPty(id));
  windowChannel('plugins:crash', (id) => plugins.crash(id));
  windowChannel('plugins:hang', (id) => plugins.hang(id));
  windowChannel('plugins:run', (command) => plugins.run(command));
  windowChannel('window:answer', (arg) => plugins.answerDialog(arg));
  windowChannel('window:modal-cancel', (arg) => plugins.cancelModal(arg));
  windowChannel('documents:close', (id) => plugins.closeDocument(id));
  windowChannel('views:visibility', (arg) => {
    const win = window();
    if (!isRecord(arg) || typeof arg.id !== 'string' || typeof arg.view !== 'string' || typeof arg.visible !== 'boolean' || !win) return;
    // Видов у плагина может быть несколько, каждый во фрейме со своим ?view=: свёрнутый вид не прячет остальные, а сосед по группе рендера - тем более.
    for (const frame of framesOfPlugin(win.webContents, plugins.groupOf(arg.id), arg.id)) if (viewOfUrl(frame.url) === arg.view) frame.send('view:visibility', arg.visible);
    plugins.setViewVisible(arg.id, arg.visible, arg.view);
    if (!arg.visible) plugins.microphone.hide(arg.id, arg.view);
  });
}

/** Вид под точкой экрана: прямоугольники фреймов знает только документ окна. */
async function viewAt(contents: WebContents, point: Electron.Point): Promise<string | undefined> {
  const owner = BrowserWindow.fromWebContents(contents);
  if (!owner) return undefined;
  const bounds = owner.getContentBounds();
  const [x, y] = [point.x - bounds.x, point.y - bounds.y];
  const id: unknown = await contents
    .executeJavaScript(
      `(() => { for (const f of document.querySelectorAll('.views iframe')) { const r = f.getBoundingClientRect(); if (${x} >= r.left && ${x} < r.right && ${y} >= r.top && ${y} < r.bottom) return f.closest('[data-plugin]')?.dataset.plugin ?? null; } return null; })()`,
    )
    .catch(() => null);
  return typeof id === 'string' ? id : undefined;
}

interface FrameSource extends PathSource {
  /** Окно, в котором тащат. */
  readonly contents: WebContents;
}

interface FrameTarget extends PathTarget {
  readonly frame: WebFrameMain;
}

const dragPoint = (value: unknown): DragPoint | undefined =>
  isRecord(value) && typeof value.x === 'number' && typeof value.y === 'number' && Number.isFinite(value.x) && Number.isFinite(value.y) ? { x: value.x, y: value.y } : undefined;

/** Перетаскивание строк пути: приёмник ищет документ окна, события создаются в кадре приёмника, путь он берёт из `drags`. */
function registerPathDrags(plugins: PluginsService, drags: ViewDrags): void {
  const paths = new PathDrags<FrameSource, FrameTarget>({
    locate: async (source, point) => {
      const { contents } = source;
      if (contents.isDestroyed()) return undefined;
      const hit = (await contents.executeJavaScript(`(${dragHit.toString()})(${JSON.stringify({ plugin: source.plugin, view: source.view, ...point })})`)) as DragHit | null;
      if (!hit || !plugins.viewAllowed(hit.plugin)) return undefined;
      const view = viewOfUrl(hit.src) ?? '';
      const frame = framesOfPlugin(contents, plugins.groupOf(hit.plugin), hit.plugin).find((f) => openedView(f) === view);
      return frame && { key: String(frame.frameTreeNodeId), plugin: hit.plugin, x: hit.x, y: hit.y, frame };
    },
    fire: async ({ frame, x, y }, phase, file) => (await frame.executeJavaScript(`(${dragInFrame.toString()})(${JSON.stringify({ phase, x, y, mime: PATH_MIME, path: file })})`)) === true,
    deliver: (from, file, to) => {
      const drag = drags.start(from, file);
      drags.landed(drag, to.plugin);
      setTimeout(() => drags.end(drag), 1000);
    },
  });
  const keyOf = (event: IpcMainEvent | IpcMainInvokeEvent): string => `${String(event.processId)}:${String(event.frameId)}`;
  ipcMain.on('view:drag:path', (event, requested: unknown) => {
    const pluginId = senderPlugin(event, plugins);
    if (pluginId === undefined || !event.senderFrame || typeof requested !== 'string') return;
    // Приёмнику идёт путь, который назвал источник; проверка - та же, что у перетаскивания файла, только пути может уже не быть.
    const approved = plugins.dragFile(pluginId, requested, { line: true }).then((file) => file !== undefined);
    paths.start({ key: keyOf(event), plugin: pluginId, view: openedView(event.senderFrame), contents: event.sender }, requested, approved);
  });
  ipcMain.handle('view:drag:move', (event, value: unknown) => {
    const point = dragPoint(value);
    return senderPlugin(event, plugins) === undefined || !point ? false : paths.move(keyOf(event), point);
  });
  ipcMain.on('view:drag:end', (event, value: unknown) => {
    if (senderPlugin(event, plugins) !== undefined) void paths.end(keyOf(event), dragPoint(value) ?? null);
  });
}

export interface ViewChannelsOptions {
  readonly plugins: PluginsService;
  /** Корень относительных путей, которые виды могут перетаскивать. Сам права не даёт: любой путь ядро проверяет по `fs.read` плагина вида. */
  readonly dragRoot: () => string;
}

/** Каналы видов: плагин всегда берётся из адреса фрейма-отправителя внутри его группы, а не из аргументов. */
export function registerViewChannels({ plugins, dragRoot }: ViewChannelsOptions): void {
  viewChannel(plugins, 'view:dialog', (pluginId, view, spec) => plugins.dialogFor(pluginId, view, spec));
  viewChannel(plugins, 'view:channel:post', (pluginId, view, message) => plugins.viewPostFrom(pluginId, view, message));
  viewChannel(plugins, 'view:modal', (pluginId, view) => plugins.modalFor(pluginId, view), {});
  viewChannel(plugins, 'view:modal:resize', (pluginId, view, size) => plugins.resizeModalFor(pluginId, view, size));
  viewChannel(plugins, 'view:microphone', (pluginId, view, seconds) => plugins.microphoneFor(pluginId, view, seconds));
  viewChannel(plugins, 'view:microphone:release', (pluginId, view) => plugins.releaseMicrophoneFor(pluginId, view));
  viewChannel(plugins, 'view:modal:close', (pluginId, view, result) => plugins.closeModalFor(pluginId, view, result));
  viewChannel(plugins, 'view:keys', (pluginId) => plugins.keysFor(pluginId), {});
  viewChannel(plugins, 'view:logs', (pluginId) => plugins.logsOf(pluginId), []);
  viewChannel(plugins, 'view:run', (pluginId, command, args) => plugins.runFor(pluginId, command, args));
  viewChannel(plugins, 'view:contract', (pluginId, contract, major) => plugins.contractFor(pluginId, contract, major));
  viewChannel(plugins, 'view:call', (pluginId, contract, major, method, args) => plugins.callFor(pluginId, contract, major, method, args));
  viewChannel(plugins, 'view:state', (pluginId, view) => plugins.viewStateFor(pluginId, view));
  viewChannel(plugins, 'view:state:set', (pluginId, view, value) => plugins.setViewStateFor(pluginId, view, value));
  // Отказ CSP на странице вида (#160): односторонний, без ответа; плагин - из адреса фрейма, остальное от вида проверяет служба.
  ipcMain.on('view:csp', (event, directive: unknown, blocked: unknown) => {
    const pluginId = senderPlugin(event, plugins);
    if (pluginId !== undefined) plugins.cspDeniedFrom(pluginId, directive, blocked);
  });
  const terminals = new ViewTerminals((pluginId, ticket, channel) => plugins.openTerminal(pluginId, ticket, channel), () => new MessageChannelMain());
  const terminalChannel = (channel: string, handler: (frame: TerminalFrame, pluginId: string, ...args: unknown[]) => unknown): void => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const pluginId = senderPlugin(event, plugins);
      return pluginId === undefined || !event.senderFrame ? { error: tr('electron.channel.notView') } : handler(event.senderFrame, pluginId, ...args);
    });
  };
  terminalChannel('view:terminal:open', (frame, pluginId, ticket) => terminals.open(frame, pluginId, ticket));
  ipcMain.on('view:terminal:close', (event, tid: unknown) => {
    if (senderPlugin(event, plugins) !== undefined && event.senderFrame) terminals.close(event.senderFrame, tid);
  });
  ipcMain.handle('view:theme', () => themeTokens(nativeTheme.shouldUseDarkColors));
  // Фокус ввода сообщают документ окна и виды плагинов: ядро решает по нему, пускать ли сочетание с `when.input` в поле ввода.
  // Фреймы живут в разных процессах, и уход фокуса из старого приходит то раньше, то позже прихода в новый: уход засчитывается, только если фокус ещё у его фрейма.
  let focusFrame = '';
  ipcMain.on('input:focus', (event, kind: unknown) => {
    if (event.senderFrame !== event.sender.mainFrame && senderPlugin(event, plugins) === undefined) return;
    const frame = `${String(event.processId)}:${String(event.frameId)}`;
    if (kind === 'blur') {
      if (frame === focusFrame) plugins.setInputFocus('other');
      return;
    }
    focusFrame = frame;
    plugins.setInputFocus(kind);
  });
  const drags = new ViewDrags();
  registerPathDrags(plugins, drags);
  // Проверка прав асинхронная: начинается перетаскивание последней просьбы, а не той, что проверилась позже.
  let asked = 0;
  const begin = (event: IpcMainEvent, pluginId: string, file: string, shown: string): void => {
    const drag = drags.start(pluginId, shown);
    event.sender.startDrag({ file, icon: nativeImage.createFromBitmap(Buffer.alloc(16 * 16 * 4, 0x99), { width: 16, height: 16 }) });
    // На Linux startDrag держит вызов до отпускания кнопки: курсор сейчас - точка сброса, а view:drop приёмника придёт позже.
    void viewAt(event.sender, screen.getCursorScreenPoint()).then((target) => drags.landed(drag, target));
    setTimeout(() => drags.end(drag), 1000);
  };
  ipcMain.on('view:drag', (event, requested: unknown) => {
    const pluginId = senderPlugin(event, plugins);
    if (pluginId === undefined || typeof requested !== 'string') return;
    const turn = ++asked;
    // Приёмнику идёт путь, который назвал источник, а в систему - проверенный настоящий.
    void dragTarget(dragRoot, requested, (file) => plugins.dragFile(pluginId, file)).then((file) => {
      if (file !== undefined && turn === asked && !event.sender.isDestroyed()) begin(event, pluginId, file, requested);
    });
  });
  ipcMain.handle('view:drop', async (event) => {
    const pluginId = senderPlugin(event, plugins);
    return pluginId === undefined ? null : ((await drags.take(pluginId)) ?? null);
  });
}
