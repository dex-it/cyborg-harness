// Окно playground: плагины с кнопками над ядром, сочетания клавиш, лента сообщений плагинов и журнал ядра (SAD §3.2, §3.5).

import { keyOfInput } from '@cyborg-harness/core/keys';
import { WindowLayerView, type FeedLine, type KeptPtyRow, type KeyRow, type PluginRow, type PluginsSnapshot, type Reply, type ResourceUsage } from '@cyborg-harness/electron/window';
import type { DisablePreview } from '@cyborg-harness/core/window';
import { byId, el } from './dom.ts';
import { ViewsPanel } from './views-panel.ts';
import { moveFocus } from './focus.ts';
import { SideTabs } from './side-tabs.ts';
import { actionsFor, clock, conflictText, diagnosticsLine, exportMessage, groupLabel, groupNote, isolationLabel, isolationNote, journalFor, keyStatus, mergeFeed, originNote, previousNote, resourceRows, sortedPlugins, STATE_LABEL, summary, traceArgsNotice, userPluginsNotice, workspaceActionError, type ActionButton, type ResourceRow } from './plugins-model.ts';
import { SessionStrip } from './session-strip.ts';
import { windowPlan } from './window-plan.ts';

export interface PluginsPort {
  pluginsSnapshot(): Promise<PluginsSnapshot>;
  enablePlugin(id: string): Promise<Reply>;
  disablePlugin(id: string, keepPty?: boolean): Promise<Reply>;
  disablePreview(id: string): Promise<Reply>;
  endKeptPty(id: string): Promise<Reply>;
  crashHost(id: string): Promise<Reply>;
  hangHost(id: string): Promise<Reply>;
  runCommand(command: string): Promise<Reply>;
  onPluginsChanged(listener: () => void): void;
  /** Новый замер памяти и процессора хостов и видов. */
  onResources(listener: (usage: ResourceUsage) => void): void;
  setViewVisible(id: string, view: string, visible: boolean): Promise<void>;
  answerDialog(id: number, choice: string | undefined): Promise<Reply>;
  cancelModal(id: number): Promise<Reply>;
  closeDocument(id: string): Promise<Reply>;
  /** Без файла - системный диалог выбора; смена воркспейса перезапускает приложение. */
  openWorkspace(file?: string): Promise<Reply>;
  /** Воркспейс в отдельном процессе с тем же `userData`; это окно остаётся. */
  openWorkspaceInNewWindow(file: string): Promise<Reply>;
  /** Перезапуск приложения с флагом `--safe-mode` или без него. */
  setSafeMode(on: boolean): Promise<Reply>;
  /** Выгрузка диагностики одним файлом: диалог «Сохранить как» открывает главный процесс. */
  exportDiagnostics(): Promise<Reply>;
  onWindowCommand(listener: (command: string) => void): void;
  /** Плагин просит сделать вкладку документа активной. */
  onRevealDocument(listener: (id: string) => void): void;
  /** Плагин просит показать область своего вида (`id` - плагин, `view` - имя вида). */
  onRevealView(listener: (reveal: { id: string; view: string }) => void): void;
}

const LOCAL_LIMIT = 50;

export class PluginsPanel {
  private readonly summaryEl = byId('plugins-summary', HTMLElement);
  private readonly problemsEl = byId('plugins-problems', HTMLElement);
  private readonly listEl = byId('plugins-list', HTMLElement);
  private readonly keysEl = byId('keys-list', HTMLElement);
  private readonly resourcesEl = byId('resources-list', HTMLElement);
  private readonly documentsEl = byId('documents-list', HTMLElement);
  private readonly workspaceEl = byId('workspace-current', HTMLElement);
  private readonly recentEl = byId('workspace-recent', HTMLElement);
  private readonly workspaceErrorEl = byId('workspace-error', HTMLElement);
  private readonly safeModeEl = byId('safe-mode', HTMLElement);
  private readonly userPluginsEl = byId('user-plugins', HTMLElement);
  private readonly traceArgsEl = byId('trace-args', HTMLElement);
  private readonly safeModeEnter = byId('safe-mode-enter', HTMLButtonElement);
  private readonly diagnosticsEl = byId('diagnostics', HTMLElement);
  private readonly diagnosticsStatusEl = byId('diagnostics-status', HTMLElement);
  private readonly diagnosticsResultEl = byId('diagnostics-result', HTMLElement);
  private readonly diagnosticsExport = byId('diagnostics-export', HTMLButtonElement);
  private readonly feedEl = byId('feed', HTMLElement);
  private readonly journalTitle = byId('plugins-journal-title', HTMLElement);
  private readonly journalAll = byId('plugins-journal-all', HTMLButtonElement);
  private readonly journalEl = byId('plugins-journal', HTMLElement);
  private readonly views: ViewsPanel;
  private readonly tabs = new SideTabs(byId('side-tabs', HTMLElement));
  private readonly strip = new SessionStrip(byId('session-strip', HTMLElement), (id) => {
    this.activeDocument = id;
    this.markActiveDocument();
  });
  private readonly popupEl = byId('popup-view', HTMLElement);
  private readonly popupToggle = byId('popup-toggle', HTMLButtonElement);
  private snapshot: PluginsSnapshot | null = null;
  private focus: string | null = null;
  /** Вкладка документа, которую выбрал плагин (`ctx.documents.reveal`); строки перерисовываются по снимку, поэтому id помнит панель. */
  private activeDocument: string | null = null;
  /** Прокрутить к активной строке при ближайшей отметке: просьба могла прийти раньше снимка с документом. */
  private scrollToActive = false;
  private readonly errors = new Map<string, string>();
  private readonly busy = new Set<string>();
  /** Нажатия, которые ядро не забрало: о них знает только страница. */
  private readonly local: FeedLine[] = [];
  private loading = false;
  private again = false;
  private readonly port: PluginsPort;
  private readonly layer: WindowLayerView;

  constructor(port: PluginsPort) {
    this.port = port;
    this.layer = new WindowLayerView(port, byId('playground', HTMLElement), byId('lock-layer', HTMLElement));
    // Область вида задаёт раскладка ядра: окно знает свои места, а не плагины.
    this.views = new ViewsPanel(
      { sidebar: byId('views', HTMLElement), main: byId('main-view', HTMLElement), toolbar: byId('toolbar-view', HTMLElement), popup: byId('popup-view', HTMLElement) },
      {
        setViewVisible: (id, view, visible) => port.setViewVisible(id, view, visible),
        actions: (row) => actionsFor(row, false).filter((b) => b.action === 'enable' || b.action === 'journal').map((b) => this.button(row.id, b)),
      },
      this.tabs,
    );
    this.popupToggle.addEventListener('click', () => this.openPopup(this.popupEl.dataset.open !== 'true'));
    this.journalAll.addEventListener('click', () => this.showJournal(null));
    byId('workspace-open', HTMLButtonElement).addEventListener('click', () => void this.workspaceAction('Открыть воркспейс', () => port.openWorkspace()));
    this.safeModeEnter.addEventListener('click', () => void port.setSafeMode(true));
    this.diagnosticsExport.addEventListener('click', () => void this.exportDiagnostics());
    byId('safe-mode-exit', HTMLButtonElement).addEventListener('click', () => void port.setSafeMode(false));
    port.onPluginsChanged(() => void this.refresh());
    // Замер перерисовывает только свою таблицу: остальное окно от таймера не теряет фокус и прокрутку.
    port.onResources((usage) => {
      if (this.snapshot) this.snapshot = { ...this.snapshot, resources: usage };
      this.renderResources();
    });
    port.onWindowCommand((command) => {
      if (command === 'cyborg.window.focus-next') moveFocus(1);
      if (command === 'cyborg.window.focus-prev') moveFocus(-1);
    });
    port.onRevealDocument((id) => this.revealDocument(id));
    port.onRevealView(({ id, view }) => void this.views.reveal(id, view, () => this.openPopup(true)));
    window.addEventListener('keydown', (event) => this.reached(event));
  }

  /** Просьба плагина: вкладка документа становится активной и видимой, даже если человек ушёл на другую панель или другой документ. */
  private revealDocument(id: string): void {
    this.activeDocument = id;
    this.scrollToActive = true;
    this.strip.reveal(id);
    this.tabs.reveal(this.documentsEl);
    this.markActiveDocument();
    // Строки приходят со снимком: если документ открыт только что, а снимка с ним ещё нет, отметка встанет при ближайшей отрисовке.
    void this.refresh();
  }

  /** Выезжающая панель: кнопка окна открывает и закрывает её; закрытая недоступна для фокуса, пока в ней нет видов - кнопки нет. */
  private openPopup(open: boolean): void {
    this.popupEl.dataset.open = String(open);
    this.popupEl.inert = !open;
    this.popupToggle.setAttribute('aria-expanded', String(open));
  }

  private syncPopup(label: string, any: boolean): void {
    this.popupToggle.hidden = !any;
    this.popupToggle.textContent = label;
    if (!any) this.openPopup(false);
  }

  private markActiveDocument(): void {
    for (const item of this.documentsEl.querySelectorAll<HTMLElement>('.document-row')) {
      const active = item.dataset.document === this.activeDocument;
      if (!active) {
        item.removeAttribute('aria-current');
        continue;
      }
      item.setAttribute('aria-current', 'true');
      if (this.scrollToActive) item.scrollIntoView({ block: 'nearest' });
      this.scrollToActive = false;
    }
  }

  /** Записи журнала идут пачками: пока снимок в пути, следующие изменения сливаются в один повтор. */
  async refresh(): Promise<void> {
    if (this.loading) {
      this.again = true;
      return;
    }
    this.loading = true;
    try {
      do {
        this.again = false;
        this.snapshot = await this.port.pluginsSnapshot();
        this.render();
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- again взводит refresh, пришедший во время await
      } while (this.again);
    } finally {
      this.loading = false;
    }
  }

  private reached(event: KeyboardEvent): void {
    if (event.repeat) return;
    const key = keyOfInput({ key: event.key, code: event.code, control: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey });
    // Буквы без модификатора - обычный ввод, не сочетание.
    if (key === undefined || (!key.includes('+') && !/^F\d/.test(key))) return;
    this.local.push({ at: Date.now(), kind: 'window', subject: key, text: 'до окна дошло: ядро не забрало' });
    if (this.local.length > LOCAL_LIMIT) this.local.shift();
    this.renderFeed();
  }

  private render(): void {
    const snapshot = this.snapshot;
    if (!snapshot) return;
    this.summaryEl.textContent = summary(snapshot);
    this.problemsEl.textContent = snapshot.problems.length ? `Не дошло до ядра:\n${snapshot.problems.join('\n')}` : '';
    this.problemsEl.hidden = snapshot.problems.length === 0;
    this.safeModeEl.hidden = !snapshot.safeMode;
    const notice = userPluginsNotice(snapshot);
    this.userPluginsEl.textContent = notice ?? '';
    this.userPluginsEl.hidden = notice === undefined;
    const traceNotice = traceArgsNotice(snapshot);
    this.traceArgsEl.textContent = traceNotice ?? '';
    this.traceArgsEl.hidden = traceNotice === undefined;
    this.safeModeEnter.hidden = snapshot.safeMode || snapshot.phase === 'no-workspace';
    const diagnostics = diagnosticsLine(snapshot.diagnostics);
    this.diagnosticsEl.hidden = diagnostics === undefined;
    this.diagnosticsStatusEl.textContent = diagnostics ?? '';
    this.listEl.replaceChildren(...sortedPlugins(snapshot.plugins).map((row) => this.row(row, snapshot.canHang)));
    this.keysEl.replaceChildren(...(snapshot.keys.length ? snapshot.keys.map((row) => this.keyRow(row)) : [this.emptyKeys()]));
    const { current, recent } = snapshot.workspace;
    this.workspaceEl.textContent = current === null ? 'Воркспейс не открыт' : `Воркспейс: ${current}`;
    this.recentEl.replaceChildren(...recent.map((file) => this.recentRow(file)));
    this.documentsEl.replaceChildren(...(snapshot.documents.length ? snapshot.documents.map((row) => this.documentRow(row)) : [el('li', 'empty', 'Документов нет')]));
    this.markActiveDocument();
    this.renderFeed();
    this.renderJournal();
    this.renderResources();
    const plan = windowPlan(snapshot.plugins, snapshot.layout, snapshot.documents);
    this.views.sync(plan);
    this.strip.sync(plan.strip, this.activeDocument);
    this.syncPopup(plan.popup[0]?.entry.title ?? 'Панель', plan.popup.length > 0);
    this.layer.sync(snapshot.window, snapshot.plugins, snapshot.layout);
  }

  private row(row: PluginRow, canHang: boolean): HTMLElement {
    const item = el('li', 'plugin-row');
    item.dataset.state = row.state;
    item.dataset.plugin = row.id;
    if (row.origin) item.dataset.origin = row.origin;
    const head = el('div', 'plugin-head');
    head.append(el('span', 'plugin-name', row.id));
    if (row.version) head.append(el('span', 'plugin-version', row.version));
    if (row.host) head.append(el('span', 'plugin-host', row.pid === undefined ? `хост ${row.host}` : `хост ${row.host} · pid ${row.pid}`));
    const group = groupLabel(row);
    if (group) head.append(el('span', 'plugin-group', group));
    if (row.origin === 'user') head.append(el('span', 'plugin-origin', 'сторонний'));
    const level = isolationLabel(row);
    if (level) {
      const badge = el('span', 'plugin-isolation', level);
      if (row.isolation) badge.dataset.level = String(row.isolation.level);
      head.append(badge);
    }
    head.append(el('span', 'spacer'), el('span', 'plugin-state', STATE_LABEL[row.state]));
    item.append(head);
    const origin = originNote(row);
    if (origin) item.append(el('p', 'plugin-origin-note', origin));
    const isolation = isolationNote(row);
    if (isolation) item.append(el('p', 'plugin-isolation-note', isolation));
    const groupWarning = groupNote(row);
    if (groupWarning) item.append(el('p', 'plugin-group-note', groupWarning));
    if (row.reason) item.append(el('p', 'plugin-reason', row.reason));
    const previous = previousNote(row);
    if (previous) item.append(el('p', 'plugin-previous', previous));
    if (row.permissions.length > 0) {
      const list = el('ul', 'plugin-permissions');
      list.setAttribute('aria-label', `Права ${row.id}`);
      list.append(...row.permissions.map((p) => el('li', '', p)));
      item.append(list);
    }
    if (row.kept) item.append(this.keptList(row.id, row.kept));
    const error = this.errors.get(row.id);
    if (error) {
      const line = el('p', 'plugin-error', error);
      line.setAttribute('role', 'alert');
      item.append(line);
    }
    const bar = el('div', 'plugin-actions');
    bar.append(...actionsFor(row, canHang).map((button) => this.button(row.id, button)));
    item.append(bar);
    return item;
  }

  /** SAD 3.6: оставленный процесс ждёт без срока, поэтому человек видит его и может завершить сам. */
  private keptList(pluginId: string, kept: readonly KeptPtyRow[]): HTMLElement {
    const box = el('div', 'plugin-kept');
    box.append(el('p', '', 'Оставлены работать до возвращения плагина:'));
    const list = el('ul', 'pty-list');
    list.setAttribute('aria-label', `Оставленные процессы ${pluginId}`);
    for (const p of kept) {
      const item = el('li', 'kept-row');
      item.dataset.pty = p.id;
      const state = p.exitCode === undefined ? `pid ${String(p.pid)}, с ${clock(p.keptAt)}` : `завершился, код ${String(p.exitCode)}`;
      const end = el('button', '', p.exitCode === undefined ? 'Завершить' : 'Убрать') as HTMLButtonElement;
      end.type = 'button';
      end.setAttribute('aria-label', `${end.textContent} ${p.command} (${pluginId})`);
      end.disabled = this.busy.has(pluginId);
      end.addEventListener('click', () => void this.endKept(pluginId, p.id));
      item.append(el('span', '', `${p.command} - ${state} `), end);
      list.append(item);
    }
    box.append(list);
    return box;
  }

  private async endKept(pluginId: string, id: string): Promise<void> {
    this.busy.add(pluginId);
    this.errors.delete(pluginId);
    this.render();
    try {
      const reply = await this.port.endKeptPty(id);
      if (reply.error) this.errors.set(pluginId, reply.error);
    } finally {
      this.busy.delete(pluginId);
    }
    await this.refresh();
  }

  private button(id: string, spec: ActionButton): HTMLButtonElement {
    const button = el('button', [spec.primary ? 'primary' : '', spec.action === 'run' ? 'command' : ''].join(' ').trim(), spec.label) as HTMLButtonElement;
    button.type = 'button';
    button.dataset.action = spec.action;
    if (spec.action === 'journal') {
      button.setAttribute('aria-label', `Журнал ${id}`);
      button.addEventListener('click', () => this.showJournal(id));
      return button;
    }
    button.disabled = this.busy.has(id);
    button.addEventListener('click', () => void this.act(id, spec));
    return button;
  }

  private async act(id: string, spec: ActionButton): Promise<void> {
    if (spec.action === 'journal') return;
    const call: Record<Exclude<ActionButton['action'], 'journal'>, () => Promise<Reply>> = {
      run: () => this.port.runCommand(spec.command ?? ''),
      disable: () => this.disable(id),
      enable: () => this.port.enablePlugin(id),
      crash: () => this.port.crashHost(id),
      hang: () => this.port.hangHost(id),
    };
    this.busy.add(id);
    this.errors.delete(id);
    this.render();
    try {
      const reply = await call[spec.action]();
      if (reply.error) this.errors.set(id, reply.error);
    } catch (error) {
      this.errors.set(id, (error as Error).message);
    } finally {
      this.busy.delete(id);
    }
    await this.refresh();
  }

  /** SAD 3.6: выключение не завершает процессы в терминале молча - человек решает, оставить их или завершить. */
  private async disable(id: string): Promise<Reply> {
    const preview = await this.port.disablePreview(id);
    if (preview.error !== undefined) return preview;
    const { plugins, ptys } = preview.value as DisablePreview;
    if (ptys.length === 0) return this.port.disablePlugin(id);
    const choice = await askPty(id, plugins, ptys);
    return choice === 'cancel' ? {} : this.port.disablePlugin(id, choice === 'keep');
  }

  /** Кнопка «Выгрузить диагностику…»: диалог выбора файла открывает главный процесс; итог (куда лёг файл или почему не вышло) виден рядом с кнопкой. */
  private async exportDiagnostics(): Promise<void> {
    this.diagnosticsExport.disabled = true;
    try {
      this.diagnosticsResultEl.textContent = exportMessage(await this.port.exportDiagnostics());
    } catch (error) {
      this.diagnosticsResultEl.textContent = `Выгрузка: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      this.diagnosticsExport.disabled = false;
    }
  }

  /** Отказ главного процесса (процесс не запустился, воркспейса нет в «Недавних») виден рядом с кнопкой, а не теряется. */
  private async workspaceAction(label: string, call: () => Promise<Reply>): Promise<void> {
    const text = await workspaceActionError(label, call);
    this.workspaceErrorEl.textContent = text ?? '';
    this.workspaceErrorEl.hidden = text === undefined;
  }

  private recentRow(file: string): HTMLElement {
    const item = el('li');
    const open = el('button', 'workspace-recent-item', file.split(/[\\/]/).at(-1) ?? file) as HTMLButtonElement;
    open.type = 'button';
    open.title = file;
    open.setAttribute('aria-label', `Открыть воркспейс ${file}`);
    open.addEventListener('click', () => void this.workspaceAction('Открыть воркспейс', () => this.port.openWorkspace(file)));
    const beside = el('button', 'workspace-recent-new', 'в новом окне') as HTMLButtonElement;
    beside.type = 'button';
    beside.setAttribute('aria-label', `Открыть воркспейс ${file} в новом окне`);
    beside.addEventListener('click', () => void this.workspaceAction('Открыть в новом окне', () => this.port.openWorkspaceInNewWindow(file)));
    item.append(open, beside);
    return item;
  }

  private documentRow(row: PluginsSnapshot['documents'][number]): HTMLElement {
    const item = el('li', 'document-row');
    item.dataset.document = row.id;
    item.dataset.available = String(row.available);
    item.append(el('span', 'document-title', row.title), el('span', 'document-owner', `${row.pluginId} · ${row.type}`));
    if (!row.available) item.append(el('span', 'document-off', 'недоступен: владелец не работает'));
    const close = el('button', '', 'Закрыть') as HTMLButtonElement;
    close.type = 'button';
    close.setAttribute('aria-label', `Закрыть ${row.title}`);
    close.addEventListener('click', () => void this.port.closeDocument(row.id).then(() => this.refresh()));
    item.append(close);
    return item;
  }

  private keyRow(row: KeyRow): HTMLElement {
    const tr = el('tr', 'key-row');
    tr.dataset.key = row.key;
    tr.dataset.live = String(row.live);
    const keyCell = el('td');
    keyCell.append(el('kbd', '', row.key));
    const command = el('td');
    command.append(el('span', 'key-command', row.command), el('span', 'key-owner', ` (${row.pluginId})`));
    const conflict = conflictText(row);
    if (conflict) command.append(el('div', 'key-conflict', conflict));
    tr.append(keyCell, command, el('td', 'key-status', keyStatus(row)));
    return tr;
  }

  private renderResources(): void {
    const usage = this.snapshot?.resources;
    this.resourcesEl.dataset.sampled = usage === undefined ? '' : String(usage.at);
    const rows = resourceRows(usage).map((row) => this.resourceRow(row));
    if (rows.length === 0) {
      const tr = el('tr');
      const td = el('td', 'empty', usage === undefined ? 'Замера ещё не было' : 'Процессов хостов и видов нет');
      td.setAttribute('colspan', '4');
      tr.append(td);
      rows.push(tr);
    }
    this.resourcesEl.replaceChildren(...rows);
  }

  private resourceRow(row: ResourceRow): HTMLElement {
    const tr = el('tr', 'resource-row');
    tr.dataset.kind = row.kind;
    tr.dataset.pid = String(row.pid);
    const name = el('td');
    name.append(el('span', 'resource-name', row.name), el('div', 'resource-members', row.members));
    tr.append(name, el('td', 'resource-pid', String(row.pid)), el('td', 'resource-memory', row.memory), el('td', 'resource-cpu', row.cpu));
    return tr;
  }

  private emptyKeys(): HTMLElement {
    const tr = el('tr');
    const td = el('td', 'empty', 'Плагины не объявили сочетаний');
    td.setAttribute('colspan', '3');
    tr.append(td);
    return tr;
  }

  private renderFeed(): void {
    const lines = mergeFeed(this.snapshot?.feed ?? [], this.local);
    const items = lines.map((line) => {
      const item = el('li', `log-line kind-${line.kind}`);
      item.append(el('time', 'log-time', clock(line.at)), el('span', 'log-subject', line.subject), el('span', 'log-text', line.text));
      return item;
    });
    this.feedEl.replaceChildren(...(items.length ? items : [el('li', 'empty', 'Сообщений нет: нажмите команду плагина или его сочетание')]));
    this.feedEl.scrollTop = this.feedEl.scrollHeight;
  }

  private showJournal(pluginId: string | null): void {
    this.focus = pluginId;
    this.renderJournal();
    this.tabs.reveal(this.journalEl);
  }

  private renderJournal(): void {
    const lines = journalFor(this.snapshot?.journal ?? [], this.focus);
    this.journalTitle.textContent = this.focus === null ? 'Журнал' : `Журнал: ${this.focus}`;
    this.journalAll.hidden = this.focus === null;
    const items = lines.map((line) => {
      const item = el('li', `log-line level-${line.level}`);
      item.append(el('time', 'log-time', clock(line.at)), el('span', 'log-subject', line.subject), el('span', 'log-text', line.text));
      return item;
    });
    this.journalEl.replaceChildren(...(items.length ? items : [el('li', 'empty', 'Записей нет')]));
    this.journalEl.scrollTop = this.journalEl.scrollHeight;
  }
}

/** Модальный вопрос в окне, а не нативный: его видят и клавиатура окна, и дымовой тест. */
function askPty(id: string, plugins: readonly string[], ptys: DisablePreview['ptys']): Promise<'kill' | 'keep' | 'cancel'> {
  const dialog = el('dialog', 'pty-dialog') as HTMLDialogElement;
  dialog.setAttribute('aria-labelledby', 'pty-dialog-title');
  const title = el('h3', '', `Выключить ${id}?`);
  title.id = 'pty-dialog-title';
  const others = plugins.filter((p) => p !== id);
  const list = el('ul', 'pty-list');
  for (const p of ptys) list.append(el('li', '', `${[p.program, ...p.args].join(' ')} - pid ${String(p.pid)}${p.pluginId === id ? '' : `, плагин ${p.pluginId}`}`));
  const lead = others.length > 0 ? `Вместе с ним выгружаются ${others.join(', ')}. В терминале работают процессы:` : 'В терминале работают процессы:';
  const buttons = el('div', 'pty-actions');
  const button = (value: string, text: string) => {
    const b = el('button', '', text) as HTMLButtonElement;
    b.type = 'button';
    b.dataset.choice = value;
    b.addEventListener('click', () => dialog.close(value));
    return b;
  };
  const keep = button('keep', 'Оставить работать');
  buttons.append(button('kill', 'Завершить'), keep, button('cancel', 'Отмена'));
  dialog.append(title, el('p', '', lead), list, el('p', 'pty-hint', 'Оставленные процессы дождутся, пока плагин включат снова; при выходе из Cyborg они завершатся.'), buttons);
  document.body.append(dialog);
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      dialog.remove();
      const v = dialog.returnValue;
      resolve(v === 'kill' || v === 'keep' ? v : 'cancel');
    });
    dialog.showModal();
    keep.focus();
  });
}
