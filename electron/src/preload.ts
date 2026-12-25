// Preload окна и видов: мосты к каналам главного процесса. Имена каналов те же, что в channels.ts; их соответствие держит test/channels.test.ts.
import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron';
import type { MicrophoneEnd, ThemeTokens } from '@cyborg-harness/contracts';
import type { FeedLine, PluginsSnapshot, Reply, ResourceUsage, WindowApi } from './snapshot.ts';
import { VIEW_SCHEME, type ShellBridge, type TerminalEvent } from './view-protocol.ts';
import { terminalPorts } from './terminal-ports.ts';
import { middleClickGuard } from './middle-click.ts';
import { pathDragSource, type DragCursor } from './path-drag-source.ts';
import { tr } from './messages.ts';

/** Мост окна к службе плагинов: приложение кладёт его в окно под своим именем (`contextBridge.exposeInMainWorld`). */
export function windowApi(): WindowApi {
  return {
    pluginsSnapshot: (): Promise<PluginsSnapshot> => ipcRenderer.invoke('plugins:snapshot'),
    enablePlugin: (id: string): Promise<Reply> => ipcRenderer.invoke('plugins:enable', id),
    disablePlugin: (id: string, keepPty = false): Promise<Reply> => ipcRenderer.invoke('plugins:disable', { id, keepPty }),
    disablePreview: (id: string): Promise<Reply> => ipcRenderer.invoke('plugins:disable-preview', id),
    endKeptPty: (id: string): Promise<Reply> => ipcRenderer.invoke('plugins:end-kept-pty', id),
    crashHost: (id: string): Promise<Reply> => ipcRenderer.invoke('plugins:crash', id),
    hangHost: (id: string): Promise<Reply> => ipcRenderer.invoke('plugins:hang', id),
    runCommand: (command: string): Promise<Reply> => ipcRenderer.invoke('plugins:run', command),
    onPluginsChanged: (listener: () => void): void => void ipcRenderer.on('plugins:changed', () => listener()),
    onResources: (listener: (usage: ResourceUsage) => void): void => void ipcRenderer.on('plugins:resources', (_event, usage: ResourceUsage) => listener(usage)),
    onWindowCommand: (listener: (command: string) => void): void => void ipcRenderer.on('window:command', (_event, command: string) => listener(command)),
    onRevealDocument: (listener: (id: string) => void): void => void ipcRenderer.on('documents:reveal', (_event, id: string) => listener(id)),
    onRevealView: (listener: (reveal: { id: string; view: string }) => void): void => void ipcRenderer.on('views:reveal', (_event, reveal: { id: string; view: string }) => listener(reveal)),
    setViewVisible: (id: string, view: string, visible: boolean): Promise<void> => ipcRenderer.invoke('views:visibility', { id, view, visible }),
    answerDialog: (id: number, choice: string | undefined): Promise<Reply> => ipcRenderer.invoke('window:answer', { id, choice }),
    cancelModal: (id: number): Promise<Reply> => ipcRenderer.invoke('window:modal-cancel', { id }),
    closeDocument: (id: string): Promise<Reply> => ipcRenderer.invoke('documents:close', id),
    openWorkspace: (file?: string): Promise<Reply> => ipcRenderer.invoke('workspace:open', file),
    openWorkspaceInNewWindow: (file: string): Promise<Reply> => ipcRenderer.invoke('workspace:open-new', file),
    setSafeMode: (on: boolean): Promise<Reply> => ipcRenderer.invoke('app:safe-mode', on),
    exportDiagnostics: (): Promise<Reply> => ipcRenderer.invoke('diagnostics:export'),
  };
}

/** Курсор источника на время перетаскивания строки; `insertCSS` CSP вида не касается. */
function dragCursor(): (cursor: DragCursor) => void {
  let shown: { readonly cursor: DragCursor; readonly key: string } | undefined;
  return (cursor) => {
    if (cursor === shown?.cursor) return;
    if (shown) webFrame.removeInsertedCSS(shown.key);
    shown = cursor === undefined ? undefined : { cursor, key: webFrame.insertCSS(`* { cursor: ${cursor} !important; user-select: none !important; }`) };
  };
}

/** Мост вида к главному процессу (`window.cyborgView`). */
export function viewBridge(): ShellBridge {
  // Вывод терминала идёт из pty-хоста прямо в порт, ввод и размер - обратно по нему же; главный процесс отдаёт порт и в потоке не стоит.
  const terminals = terminalPorts();
  ipcRenderer.on('view:terminal:port', (event, message: { tid?: unknown }) => {
    if (typeof message.tid === 'number' && event.ports[0]) terminals.arrived(message.tid, event.ports[0]);
  });
  return {
    run: (command, args) => ipcRenderer.invoke('view:run', command, args),
    contract: (contract, major) => ipcRenderer.invoke('view:contract', contract, major),
    call: (contract, major, method, args) => ipcRenderer.invoke('view:call', contract, major, method, args),
    theme: () => ipcRenderer.invoke('view:theme'),
    onTheme: (listener) => void ipcRenderer.on('view:theme', (_event, tokens: ThemeTokens) => listener(tokens)),
    onVisibility: (listener) => void ipcRenderer.on('view:visibility', (_event, visible: boolean) => listener(visible)),
    logs: () => ipcRenderer.invoke('view:logs'),
    onLog: (listener) => void ipcRenderer.on('view:log', (_event, line: FeedLine) => listener(line)),
    startDrag: (path) => ipcRenderer.send('view:drag', path),
    startPathDrag: pathDragSource(
      window,
      {
        start: (path) => ipcRenderer.send('view:drag:path', path),
        move: (point) => ipcRenderer.invoke('view:drag:move', point) as Promise<boolean>,
        end: (point) => ipcRenderer.send('view:drag:end', point),
      },
      dragCursor(),
    ),
    drop: () => ipcRenderer.invoke('view:drop'),
    // Путь есть только у File, который пришёл от человека (бросок, выбор в поле файла); созданный кодом и не File - пустая строка.
    pathForFile: (file) => {
      try {
        return webUtils.getPathForFile(file as Parameters<typeof webUtils.getPathForFile>[0]);
      } catch {
        return '';
      }
    },
    terminalOpen: async (ticket) => {
      const reply = (await ipcRenderer.invoke('view:terminal:open', ticket)) as Reply;
      const tid = (reply.value as { tid?: unknown } | undefined)?.tid;
      if (reply.error !== undefined || typeof tid !== 'number') return reply;
      const input = (reply.value as { input?: unknown }).input;
      if (await terminals.connect(tid, typeof input === 'number' ? input : undefined)) return reply;
      // Вид получает отказ и не позовёт `terminalClose`: запись терминала и зритель в pty-хосте закрываются здесь.
      ipcRenderer.send('view:terminal:close', tid);
      return { error: tr('electron.terminal.noPort', { tid }) };
    },
    terminalWrite: (tid, data) => terminals.request(tid, { op: 'write', data }),
    terminalResize: (tid, cols, rows) => terminals.request(tid, { op: 'resize', cols, rows }),
    terminalClose: (tid) => {
      terminals.close(tid);
      ipcRenderer.send('view:terminal:close', tid);
    },
    cspViolation: (directive, blocked) => ipcRenderer.send('view:csp', directive, blocked),
    state: (viewName) => ipcRenderer.invoke('view:state', viewName),
    setState: (viewName, value) => ipcRenderer.invoke('view:state:set', viewName, value),
    dialog: (viewName, spec) => ipcRenderer.invoke('view:dialog', viewName, spec),
    keys: () => ipcRenderer.invoke('view:keys'),
    modal: (viewName) => ipcRenderer.invoke('view:modal', viewName),
    modalResize: (viewName, size) => ipcRenderer.invoke('view:modal:resize', viewName, size),
    microphoneRequest: (viewName, seconds) => ipcRenderer.invoke('view:microphone', viewName, seconds),
    microphoneRelease: (viewName) => ipcRenderer.invoke('view:microphone:release', viewName),
    onMicrophoneEnd: (listener) => void ipcRenderer.on('view:microphone-end', (_event, reason: MicrophoneEnd) => listener(reason)),
    modalClose: (viewName, result) => ipcRenderer.invoke('view:modal:close', viewName, result),
    channelPost: (viewName, message) => ipcRenderer.invoke('view:channel:post', viewName, message),
    onChannel: (listener) => void ipcRenderer.on('view:channel', (_event, message: unknown) => listener(message)),
    onTerminal: (listener) => {
      terminals.listen(listener);
      // Потеря pty-хоста: порт молчит, главный процесс сообщает о конце событием управления.
      ipcRenderer.on('view:terminal', (_event, event: TerminalEvent) => terminals.lost(event));
    },
  };
}

// nodeIntegrationInSubFrames: тот же preload идёт в каждый фрейм, включая чужие страницы внутри вида, - мост получает только свой документ.
/** Документ вида плагина: схема cyborg-plugin. */
export function inViewFrame(): boolean {
  return location.protocol === `${VIEW_SCHEME}:`;
}

/** Верхний документ окна: файл, а не фрейм. */
export function inWindowDocument(): boolean {
  return location.protocol === 'file:' && window.top === window;
}

/** Что в фокусе: поле ввода, терминал (xterm держит скрытый textarea) или остальное; ядро по этому решает судьбу сочетаний с `when.input`. */
function focusKind(target: EventTarget | null): 'text' | 'terminal' | 'other' {
  if (!(target instanceof HTMLElement)) return 'other';
  if (target.classList.contains('xterm-helper-textarea')) return 'terminal';
  if (target.isContentEditable || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return 'text';
  if (target instanceof HTMLInputElement) return ['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'image', 'file'].includes(target.type) ? 'other' : 'text';
  return 'other';
}

/**
 * Уходит в главный мир кадра: CSP вида WebRTC не ограничивает. Функция передаётся текстом: без замыканий.
 * Это не граница: во вложенных `about:blank` и `srcdoc` preload не исполняется, соединения оттуда закрывает сессия окна (`view-guard.ts`).
 */
function removeWebRtc(): void {
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) Reflect.deleteProperty(globalThis, name);
}

/** Кладёт `window.cyborgView` во фрейм вида плагина и сообщает главному процессу, где фокус ввода (в виде и в документе окна). В документе вида убирает конструкторы WebRTC. */
export function exposeViewBridge(): void {
  if (inViewFrame()) contextBridge.executeInMainWorld({ func: removeWebRtc });
  if (inViewFrame() || inWindowDocument()) {
    if (process.platform === 'linux') window.addEventListener('mouseup', middleClickGuard, true);
    window.addEventListener(
      'focusin',
      (event) => {
        const target = event.composedPath()[0] ?? event.target;
        // Фокус во вложенном фрейме сообщает сам фрейм: элемент <iframe> в родителе - не место ввода.
        if (!(target instanceof HTMLIFrameElement)) ipcRenderer.send('input:focus', focusKind(target));
      },
      true,
    );
    window.addEventListener('focusout', () => ipcRenderer.send('input:focus', 'blur'), true);
  }
  if (inViewFrame()) contextBridge.exposeInMainWorld('cyborgView', viewBridge());
}
