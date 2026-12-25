import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import type { PluginsService } from '../src/plugins.ts';

// Каналы перетаскивания строки пути целиком: плагин источника - из адреса кадра, путь проверяется правом, приёмник берёт его через `view:drop` один раз.

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const ipc = new Map<string, Handler>();
Object.assign(globalThis, { pathDragIpc: ipc });
const stub = `
const ipc = globalThis.pathDragIpc;
export const ipcMain = { handle: (c, f) => ipc.set(c, f), on: (c, f) => ipc.set(c, f) };
export const BrowserWindow = {}; export const dialog = {}; export const nativeTheme = {}; export const protocol = {};
export const nativeImage = {}; export const screen = {}; export class MessageChannelMain {}`;
const hooks = registerHooks({
  resolve: (specifier, context, next) => (specifier === 'electron' ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true } : next(specifier, context)),
});
const { registerViewChannels } = await import('../src/channels.ts').finally(() => hooks.deregister());

const url = (plugin: string) => `cyborg-plugin://solo_${plugin}/${plugin}/?view=main`;

test('строка пути: проверка права, приёмник под курсором, один drop(); без права и из окна - ничего', async () => {
  const checked: unknown[] = [];
  const plugins = {
    groupOf: (id: string) => `solo_${id}`,
    viewAllowed: () => true,
    dragFile: async (plugin: string, file: string, options: unknown) => (checked.push([plugin, file, options]), file.startsWith('/w/') ? file : undefined),
  };
  registerViewChannels({ plugins: plugins as unknown as PluginsService, dragRoot: () => '/' });

  const fired: string[] = [];
  const drops: unknown[] = [];
  const target = {
    url: url('bob'),
    origin: 'cyborg-plugin://solo_bob',
    // Приёмник в drop берёт путь так же, как обработчик вида.
    executeJavaScript: async (code: string) => {
      const input = JSON.parse(code.slice(code.lastIndexOf('})(') + 3, -1)) as { phase: string; path: string };
      fired.push(`${input.phase} ${input.path}`);
      if (input.phase === 'drop') drops.push(await ipc.get('view:drop')?.(asBob), await ipc.get('view:drop')?.(asBob));
      return true;
    },
  };
  const asBob = { senderFrame: { url: url('bob'), origin: 'cyborg-plugin://solo_bob' } };
  const sender = {
    isDestroyed: () => false,
    executeJavaScript: async () => ({ plugin: 'bob', src: url('bob'), x: 1, y: 2 }),
    mainFrame: { framesInSubtree: [target] },
  };
  const event = { sender, processId: 1, frameId: 2, senderFrame: { url: url('alice'), origin: 'cyborg-plugin://solo_alice' } };
  const drag = async (path: string, from: unknown = event) => {
    ipc.get('view:drag:path')?.(from, path);
    const accepted = await ipc.get('view:drag:move')?.(from, { x: 5, y: 5 });
    ipc.get('view:drag:end')?.(from, { x: 5, y: 5 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    return accepted;
  };

  assert.equal(await drag('/w/deleted.ts'), true);
  assert.deepEqual(checked, [['alice', '/w/deleted.ts', { line: true }]]);
  assert.deepEqual(fired, ['over ', 'over ', 'drop /w/deleted.ts']);
  assert.deepEqual(drops, [{ from: 'alice', path: '/w/deleted.ts' }, null]);

  fired.length = 0;
  assert.equal(await drag('/etc/passwd'), false);
  assert.equal(await drag('/w/a', { ...event, senderFrame: { url: 'file:///window.html', origin: 'file://' } }), false);
  assert.deepEqual(fired, []);
  assert.equal(await ipc.get('view:drop')?.(asBob), null);
});
