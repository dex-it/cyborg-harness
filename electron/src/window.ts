// Окно и приложение: события ядра -> окно, окно и ОС -> ядро, экземпляры приложения. Раскладку окна и меню делает приложение.
import { app, BrowserWindow, nativeTheme, Notification, powerMonitor } from 'electron';
import { askInBox } from './loss-ask.ts';
import { claimWorkspace, sessionDataDir } from './instances.ts';
import { routeInput } from './key-route.ts';
import { monitorResources } from './resources.ts';
import type { PluginsEvents, PluginsService } from './plugins.ts';
import { themeTokens } from './theme.ts';
import { viewOfUrl } from './view-protocol.ts';
import { framesOfPlugin, viewProcesses } from './view-frames.ts';
import { viewFrames } from './views.ts';
import { tr } from './messages.ts';

const alive = (win: BrowserWindow | undefined): win is BrowserWindow => win !== undefined && !win.isDestroyed();

/** Поднимает окно из свёрнутого и фона; нет окна - ничего. */
export function showWindow(win: BrowserWindow | undefined): void {
  if (!alive(win)) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// Без ссылки сборщик мусора забирает Notification, и клик по нему уже ничего не вызывает.
const notices = new Set<Notification>();

/** Уведомление ОС от приложения; клик поднимает окно. */
export function alertNotification(title: string, body: string, onClick: () => void): void {
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title, body });
  const forget = () => notices.delete(notification);
  notification.on('click', () => {
    forget();
    onClick();
  });
  notification.on('close', forget);
  notification.on('failed', forget);
  notices.add(notification);
  notification.show();
}

/** События службы плагинов -> окно приложения: снимок, команда окна, лента вида, сообщение главной части виду, заголовок, уведомление о выключении плагина. */
export function windowEvents(getWindow: () => BrowserWindow | undefined): PluginsEvents {
  return {
    windowCommand: (command) => {
      const win = getWindow();
      if (alive(win)) win.webContents.send('window:command', command);
    },
    changed: () => {
      const win = getWindow();
      if (alive(win)) win.webContents.send('plugins:changed');
    },
    alert: (title, body) => alertNotification(title, body, () => showWindow(getWindow())),
    log: (pluginId, line, group) => {
      const win = getWindow();
      // Строку лога получают кадры самого плагина, а не всей группы рендера.
      if (alive(win)) for (const frame of framesOfPlugin(win.webContents, group, pluginId)) frame.send('view:log', line);
    },
    viewMessage: (pluginId, view, message, group) => {
      const win = getWindow();
      // Фрейм вида знает своё имя по ?view= в адресе, плагин - по адресу внутри группы рендера: сосед по группе и чужой вид сообщение не получают.
      if (alive(win)) for (const frame of framesOfPlugin(win.webContents, group, pluginId)) if (viewOfUrl(frame.url) === view) frame.send('view:channel', message);
    },
    resources: (usage) => {
      const win = getWindow();
      // Только документу окна: `webContents.send` во фреймы видов не идёт.
      if (alive(win)) win.webContents.send('plugins:resources', usage);
    },
    title: (title) => {
      const win = getWindow();
      if (alive(win)) win.setTitle(title);
    },
    revealDocument: (id) => {
      const win = getWindow();
      if (alive(win)) win.webContents.send('documents:reveal', id);
    },
    revealView: (pluginId, view) => {
      const win = getWindow();
      if (alive(win)) win.webContents.send('views:reveal', { id: pluginId, view });
    },
  };
}

/** Ядро видит нажатие раньше страницы, а фокус окна и питание ОС становятся системными событиями плагинов. */
export function bindWindow(win: BrowserWindow, plugins: PluginsService): void {
  // Ядро видит нажатие раньше страницы: сочетание активного плагина до окна не доходит.
  win.webContents.on('before-input-event', (event, input) => {
    if (routeInput(plugins, input)) event.preventDefault();
  });
  // Несохранённая правка плагина (`ctx.window.setUnsaved`): закрытие окна ждёт ответа человека, «Отмена» оставляет окно; согласие - повторное закрытие уже без вопроса.
  win.on('close', (event) => {
    if (!plugins.loss.pending) return;
    event.preventDefault();
    void plugins.loss.confirm({ action: tr('electron.loss.close') }, askInBox(win)).then((agreed) => {
      if (agreed && alive(win)) win.close();
    });
  });
  win.on('closed', () => plugins.loss.clear());
  win.on('focus', () => plugins.emit({ kind: 'focus', focused: true }));
  win.on('blur', () => plugins.emit({ kind: 'focus', focused: false }));
}

/** Сон, пробуждение и блокировка экрана -> `ctx.system` плагинов. */
export function watchPower(plugins: PluginsService): void {
  powerMonitor.on('suspend', () => plugins.emit({ kind: 'suspend' }));
  powerMonitor.on('resume', () => plugins.emit({ kind: 'resume' }));
  powerMonitor.on('lock-screen', () => plugins.emit({ kind: 'screen-lock' }));
}

/**
 * Память и процессор хостов и видов с интервалом (FR-CH-4017): замер уходит в снимок службы и в окно. Без окна не меряется: смотреть некому.
 * Возвращает остановку.
 */
export function watchResources(getWindow: () => BrowserWindow | undefined, plugins: PluginsService, interval?: number): () => void {
  return monitorResources({
    ...(interval !== undefined && { interval }),
    targets: () => {
      const win = getWindow();
      return alive(win) ? { hosts: plugins.hostProcesses(), views: viewProcesses(win.webContents.mainFrame.framesInSubtree, plugins) } : { hosts: [], views: [] };
    },
    publish: (usage) => plugins.setResources(usage),
  });
}

/** Смена темы ОС -> токены темы во все фреймы видов. */
export function watchTheme(getWindow: () => BrowserWindow | undefined): void {
  nativeTheme.on('updated', () => {
    const win = getWindow();
    if (!alive(win)) return;
    const tokens = themeTokens(nativeTheme.shouldUseDarkColors);
    for (const frame of viewFrames(win.webContents)) frame.send('view:theme', tokens);
  });
}

/**
 * Один экземпляр на воркспейс, процессов может быть несколько (K-20, SAD 3.1). Исход:
 * - `owner` - процесс владелец: он слушает адрес воркспейса и зовёт `onSecond(data)`, когда второй запуск того же воркспейса просит поднять окно.
 *   Если контроль экземпляров недоступен (каталог адресов чужой или не создаётся, ошибка сокета), причина уходит в `onUnavailable`, а процесс
 *   всё равно `owner`, только без адреса: окно открывается, данные держит замок воркспейса, повторный запуск получит отказ замка в своём окне;
 * - `handed` - воркспейс уже открыт другим процессом, ему передан `data`, текущему пора выйти;
 * - `unresponsive` - владелец жив, но не ответил в срок: запрос не доставлен, текущему тоже пора выйти, но человеку об этом надо сказать.
 * Другой воркспейс с тем же `userData` не мешает. Окно без воркспейса (`workspaceFile` не задан) в `userData` одно. Вызывать до готовности
 * приложения; адрес отдаётся при выходе. Промис не отклоняется.
 * `working` - плагины, которые могут работать в этом окне (`PluginsService.working`): их называет владелец соседним окнам, когда те готовятся удалить плагин (`workspaceNeighbors`, #154); читается при запросе, ядро может появиться позже.
 */
export async function workspaceInstance(
  userData: string,
  workspaceFile: string | undefined,
  data: Record<string, unknown>,
  onSecond: (data: unknown) => void,
  onUnavailable?: (error: Error) => void,
  working?: () => readonly string[],
): Promise<'owner' | 'handed' | 'unresponsive'> {
  const claim = await claimWorkspace(userData, workspaceFile, data, onSecond, onUnavailable, working);
  if (claim.kind !== 'owner') return claim.kind;
  app.once('will-quit', () => claim.close());
  return 'owner';
}

/**
 * Сессия Chromium этого воркспейса в своём каталоге внутри `userData` (`sessionData`): localStorage, IndexedDB и кэш двух процессов
 * не смешиваются и не спорят за замки. Вызывать до готовности приложения, когда воркспейс уже известен.
 */
export function isolateSession(userData: string, workspaceFile: string | undefined): void {
  app.setPath('sessionData', sessionDataDir(userData, workspaceFile));
}

/**
 * Один экземпляр приложения на весь `userData`: `false` - замок держит другой процесс, текущему пора выйти. `data` уходит первому экземпляру,
 * когда второй запущен; что ответить человеку, решает приложение.
 */
export function singleInstance(data: Record<string, unknown>, onSecond: (data: unknown) => void): boolean {
  if (!app.requestSingleInstanceLock(data)) return false;
  app.on('second-instance', (_event, _argv, _cwd, asked) => onSecond(asked));
  return true;
}

/**
 * Выход при несохранённой правке плагина (`ctx.window.setUnsaved`) сначала спрашивает человека; «Отмена» оставляет приложение. Потом выход ждёт
 * `onBeforeQuit` плагинов не дольше бюджета (мс): второй `before-quit` уже не откладывается. `window` - окно, к которому привязан вопрос.
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- getAllWindows() отдаёт настоящие окна; правило typescript-eslint 8.5x не видит конструктор Electron
export function quitAfterPlugins(plugins: PluginsService, budget = 3000, window: () => BrowserWindow | undefined = () => BrowserWindow.getAllWindows()[0]): void {
  let ready = false;
  let asking = false;
  app.on('before-quit', (event) => {
    if (ready) return;
    event.preventDefault();
    if (asking) return;
    asking = true;
    void (async () => {
      const agreed = !plugins.loss.pending || (await plugins.loss.confirm({ action: tr('electron.loss.close') }, askInBox(window())));
      asking = false;
      if (!agreed) return;
      await plugins.quit(budget).finally(() => {
        ready = true;
        app.quit();
      });
    })();
  });
}
