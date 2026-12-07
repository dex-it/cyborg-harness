// Главный процесс проверки окна «записать CLAUDE.md?» на настоящем Electron: отвечает клавишами и печатает исходы одной строкой.
import { app, BrowserWindow } from 'electron';
import { electronOs } from '@cyborg-harness/electron';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const request = { pluginId: 'editor', path: '/home/u/.claude/CLAUDE.md', text: `# Правила\n<b>не тег</b>\n${'строка\n'.repeat(200)}` };

const key = (win, keyCode, char) => {
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
  if (char) win.webContents.sendInputEvent({ type: 'char', keyCode: char });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
};
const enter = (win) => key(win, 'Return', '\r');

async function main() {
  // Тот же вопрос, что получает ядро приложения.
  const { confirm } = electronOs({ userData: app.getPath('userData'), roots: () => [], protectedPaths: [], raiseWindow: () => {} }).confirmedWrite;
  const results = { noWindow: await confirm(request).then(String, () => 'rejected') };
  const parent = new BrowserWindow({ width: 900, height: 700 });
  await parent.loadURL('data:text/html,parent');

  async function ask(name, act) {
    let answer = 'waiting';
    const pending = confirm(request).then((v) => (answer = String(v)), () => (answer = 'rejected'));
    let child;
    for (let i = 0; i < 250 && !child; i++) {
      await wait(20);
      child = BrowserWindow.getAllWindows().find((w) => w !== parent && w.isVisible());
    }
    if (child) {
      child.focus();
      child.webContents.focus();
      await act(child, () => answer);
      await Promise.race([pending, wait(2000)]);
    }
    results[name] = child ? answer : 'not shown';
    if (child && !child.isDestroyed()) child.destroy();
    await pending;
  }

  await ask('enterOnFocus', async (win) => {
    await wait(800);
    enter(win);
  });
  await ask('tabEnter', async (win) => {
    await wait(800);
    key(win, 'Tab');
    await wait(100);
    enter(win);
  });
  await ask('tooEarly', async (win, now) => {
    key(win, 'Tab');
    enter(win);
    await wait(100);
    results.tooEarlyBeforeEscape = now();
    key(win, 'Escape');
  });
  await ask('closed', async (win) => {
    await wait(100);
    win.close();
  });

  process.stdout.write(`RESULT ${JSON.stringify(results)}\n`);
  app.exit(0);
}

app.on('window-all-closed', () => {});
// Не `await` на верхнем уровне: у ESM-входа Electron событие ready ждёт конца разбора модуля.
app.whenReady().then(main).catch((error) => {
  process.stderr.write(`${String(error?.stack ?? error)}\n`);
  app.exit(1);
});
