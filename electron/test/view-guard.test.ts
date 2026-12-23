import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import vm from 'node:vm';
import type { WebContents } from 'electron';
import { guardMicrophone, MicrophoneGate } from '../src/microphone.ts';
import { guardNavigation } from '../src/navigation.ts';

type Request = (contents: unknown, permission: string, callback: (ok: boolean) => void, details: unknown) => void;
type Check = (contents: unknown, permission: string, origin: string, details: unknown) => boolean;

function fakeWindow() {
  const state: { request?: Request; check?: Check; proxy?: unknown; webrtc?: string } = {};
  const session = {
    setPermissionRequestHandler: (handler: Request) => void (state.request = handler),
    setPermissionCheckHandler: (handler: Check) => void (state.check = handler),
    setProxy: (config: unknown) => {
      state.proxy = config;
      return Promise.resolve();
    },
  };
  const contents = {
    mainFrame: {},
    session,
    setWebRTCIPHandlingPolicy: (policy: string) => void (state.webrtc = policy),
    setWindowOpenHandler: () => undefined,
    on: () => undefined,
    once: () => undefined,
  } as unknown as WebContents;
  const guard = (url = 'file:///app/renderer/index.html') => guardNavigation(contents, url, () => undefined, { groupOf: () => undefined });
  const ask = (permission: string, details: unknown = {}) => {
    let answer: boolean | undefined;
    state.request?.(null, permission, (ok) => void (answer = ok), details);
    return answer;
  };
  return { state, session, guard, ask };
}

const permissions = ['media', 'clipboard-read', 'clipboard-sanitized-write', 'notifications', 'geolocation', 'openExternal', 'fullscreen', 'pointerLock', 'midiSysex'];

test('ST-3005/12: сеть сессии окна: WebRTC без UDP мимо прокси, прокси ведёт в никуда и для loopback', () => {
  const { state, guard } = fakeWindow();
  guard();
  assert.equal(state.webrtc, 'disable_non_proxied_udp');
  assert.deepEqual(state.proxy, { mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:9', proxyBypassRules: '<-loopback>' });
});

test('ST-3005/12: сеть сессии окна: страница окна с сервера разработки ходит только на свой адрес', () => {
  const { state, guard } = fakeWindow();
  guard('http://localhost:5173/index.html');
  assert.equal((state.proxy as { proxyBypassRules: string }).proxyBypassRules, '<-loopback>;localhost:5173');
  guard('https://app.example/index.html');
  assert.equal((state.proxy as { proxyBypassRules: string }).proxyBypassRules, '<-loopback>;app.example:443');
});

test('ST-3005/13: разрешения: окно с видами без guardMicrophone отказывает во всём', () => {
  const { state, guard, ask } = fakeWindow();
  guard();
  for (const permission of permissions) {
    assert.equal(ask(permission, { requestingUrl: 'cyborg-plugin://voice/voice/?view=main', mediaTypes: ['audio'] }), false, permission);
    assert.equal(state.check?.(null, permission, '', {}), false, permission);
  }
});

test('ST-3005/13: разрешения: guardMicrophone до и после guardNavigation остаётся в силе', () => {
  for (const micFirst of [true, false]) {
    const { session, guard, ask } = fakeWindow();
    const gate = new MicrophoneGate(() => undefined, () => undefined);
    gate.open('voice', 'main', 60);
    const mic = () => guardMicrophone(session, gate, { groupOf: () => 'voice' });
    if (micFirst) mic();
    guard();
    if (!micFirst) mic();
    assert.equal(ask('media', { requestingUrl: 'cyborg-plugin://voice/voice/?view=main', mediaTypes: ['audio'] }), true, `микрофон по окну доступа, micFirst=${micFirst}`);
    assert.equal(ask('notifications'), false, `micFirst=${micFirst}`);
    gate.close('voice', 'released');
  }
});

// preload берёт `electron` настоящим импортом: на Node он подменяется заглушкой, главный мир кадра изображает объект с конструкторами WebRTC.
test('ST-3005/12: preload убирает WebRTC во всех кадрах под документом окна, а документ окна не трогает', async () => {
  const stub = `export const contextBridge = { executeInMainWorld: ({ func }) => globalThis.__world.run(func), exposeInMainWorld: () => {} };
export const ipcRenderer = { on: () => {}, send: () => {}, invoke: () => Promise.resolve() };`;
  const hooks = registerHooks({
    resolve: (specifier, context, next) => (specifier === 'electron' ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true } : next(specifier, context)),
  });
  const saved = { window: Object.getOwnPropertyDescriptor(globalThis, 'window'), location: Object.getOwnPropertyDescriptor(globalThis, 'location') };
  const restore = (name: 'window' | 'location') => {
    const descriptor = saved[name];
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  };
  const scope = globalThis as unknown as Record<string, unknown>;
  try {
    const { exposeViewBridge } = await import('../src/preload.ts');
    const left = (protocol: string, top: boolean) => {
      const world: Record<string, unknown> = { RTCPeerConnection: () => undefined, webkitRTCPeerConnection: () => undefined, fetch: () => undefined };
      // Функция уходит в главный мир текстом: исполняется без замыканий preload, над его глобалами.
      scope.__world = { run: (func: () => void) => void vm.runInNewContext(`(${func.toString()})()`, world) };
      const window: Record<string, unknown> = { addEventListener: () => undefined };
      window.top = top ? window : {};
      Object.defineProperty(globalThis, 'window', { value: window, configurable: true });
      Object.defineProperty(globalThis, 'location', { value: { protocol }, configurable: true });
      exposeViewBridge();
      return Object.keys(world).sort();
    };
    assert.deepEqual(left('cyborg-plugin:', false), ['fetch'], 'кадр вида');
    assert.deepEqual(left('about:', false), ['fetch'], 'about:blank и srcdoc внутри вида');
    assert.deepEqual(left('data:', false), ['fetch'], 'прочий вложенный документ');
    assert.deepEqual(left('file:', true), ['RTCPeerConnection', 'fetch', 'webkitRTCPeerConnection'], 'документ окна');
  } finally {
    hooks.deregister();
    delete scope.__world;
    restore('window');
    restore('location');
  }
});
