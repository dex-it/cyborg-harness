// TR-31 (docs/research/trust-and-isolation/06-work-plan.md, 5.8): виды на НАСТОЯЩЕМ Electron. Не `npm test`: нужны окно и дисплей (Linux - xvfb-run),
// запуск - `npm run test:views`, в CI шаг «виды на настоящем Electron». Подставных кадров здесь нет: playground собран, виды alice и bob делят группу duo,
// echo живёт в своей группе; вид «атакует» через DevTools Protocol (код исполняется в документе вида), результат читает тест.
//
// Что фиксирует тест (результаты первого прогона записаны в docs/05-verification/views-real-frames.md):
//  1. pushState на путь соседа по группе, на плагин другой группы и на корень: личность кадра (плагин моста) не меняется;
//  2. чужая страница во фрейме: вложенные фреймы вида с адресом другой группы и с внешним адресом блокирует CSP вида, уход самого фрейма на чужие адреса отклоняет
//     окно и пишет в журнал плагина; документ без адреса вида (srcdoc) моста не получает;
//  3. обход моста: у вида нет ни Node, ни `ipcRenderer`, ни моста окна, документ окна и фреймы соседних групп из вида недоступны, `window.open` не открывает окон;
//  4. привязка к кадру: у каждого кадра вида есть `frameTreeNodeId` и он не меняется ни при pushState, ни при перезагрузке документа;
//  5. сеть, разрешения и диалоги: в документе вида нет WebRTC, соединения WebRTC из окна и из вложенного кадра вида не доходят до слушателей (окно без защиты доходит),
//     разрешения Chromium отклонены, `alert`, `confirm` и `prompt` вида окно не блокируют.
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

interface Harness {
  readonly ev: (expression: string) => Promise<unknown>;
  readonly viewTarget: (id: string) => Promise<{ send: (method: string, params: unknown) => Promise<unknown> }>;
  readonly main: (expression: string) => Promise<unknown>;
  readonly inView: (id: string, expression: string, ms?: number) => Promise<unknown>;
  readonly stderr: () => string;
  readonly stop: () => Promise<void>;
}
interface Cdp {
  readonly launch: (options?: { config?: unknown; args?: string[] }) => Promise<Harness>;
  readonly waitFor: (what: string, probe: () => unknown, timeout?: number) => Promise<unknown>;
  readonly sleep: (ms: number) => Promise<void>;
}
const cdp = (await import(pathToFileURL(path.resolve(import.meta.dirname, '..', '..', 'scripts', 'cdp.mjs')).href)) as Cdp;

interface Reply {
  value?: unknown;
  error?: string;
}

/** executeJavaScript кадра, который в этот момент перезагружается, не отвечает никогда: каждое обращение к виду ограничено по времени. */
const within = <T>(promise: Promise<T>, ms = 5000): Promise<T> => Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`нет ответа за ${String(ms)} мс`)), ms))]);

describe('TR-31: виды на настоящем Electron', () => {
  let app: Harness;
  before(async () => {
    const launched = await cdp.launch({ args: process.platform === 'linux' ? ['--no-sandbox'] : [] });
    app = { ...launched, inView: (id, expression, ms) => within(launched.inView(id, expression), ms), main: (expression) => within(launched.main(expression), 15_000) };
    await cdp.waitFor('виды alice, bob и echo во фреймах', async () => Number(await app.ev("document.getElementById('tab-views')?.click(), document.querySelectorAll('.views iframe').length")) >= 3, 60_000);
    await cdp.waitFor('вид alice собран', async () => (await app.inView('alice', "document.querySelector('#cyborg-view') !== null")) === true, 30_000);
    await cdp.waitFor('вид echo собран', async () => (await app.inView('echo', "document.querySelector('#cyborg-view') !== null")) === true, 30_000);
  });
  after(async () => {
    await app.stop();
  });

  /** Фреймы видов с номером кадра, процессом рендера и адресом: то, что видит главный процесс. */
  const frames = () =>
    app.main(`(() => {
      const { webContents } = process.mainModule.require('electron');
      const page = webContents.getAllWebContents().find((w) => w.getType() === 'window');
      return page.mainFrame.framesInSubtree.filter((f) => f.parent).map((f) => ({ id: f.frameTreeNodeId, token: f.frameToken, url: f.url, origin: f.origin, parent: f.parent.frameTreeNodeId, pid: f.osProcessId }));
    })()`) as Promise<{ id: number; token: string; url: string; origin: string; parent: number; pid: number }[]>;
  const frameOf = async (plugin: string) => (await frames()).find((f) => f.url.startsWith('cyborg-plugin://') && new URL(f.url).pathname.split('/')[1] === plugin);
  /** Вид называет себя `path` через pushState и просит команду; адрес потом возвращается. */
  const asAt = (plugin: string, location: string, command: string, original: string) =>
    app.inView(plugin, `(async () => { history.pushState({}, '', ${JSON.stringify(location)}); try { return await window.cyborgView.run(${JSON.stringify(command)}); } finally { history.replaceState({}, '', ${JSON.stringify(original)}); } })()`) as Promise<Reply>;
  const journal = () => app.stderr().split('\n').filter((l) => l.startsWith('[plugins]'));

  test('ST-3005/10: pushState на путь соседа по группе личность вида не меняет: кадр alice остаётся alice, команда bob ему не своя', async () => {
    const before = await frameOf('alice');
    assert.ok(before && typeof before.id === 'number', 'у кадра вида есть frameTreeNodeId');
    assert.equal(before.origin, 'cyborg-plugin://duo');
    // Свою команду alice по-прежнему выполняет с любым путём в адресе.
    assert.equal((await asAt('alice', '/bob/', 'alice.hello', '/alice/?view=main')).error, undefined, 'alice, назвавшаяся bob, потеряла свою команду');
    // Команда bob из кадра alice, назвавшегося bob, раньше проходила как команда bob (U-19); теперь кадр - alice, и команда bob не своя.
    assert.match((await asAt('alice', '/bob/', 'bob.hello', '/alice/?view=main')).error ?? '', /не команда плагина alice/, 'кадр alice с адресом bob выполнил команду bob');
    assert.match((await asAt('alice', '/bob/', 'bob.status', '/alice/?view=main')).error ?? '', /не команда плагина alice/);
    // Плагин другой группы и корень: кадр так и остаётся alice, а не «не видом».
    assert.match((await asAt('alice', '/echo/', 'echo.ping', '/alice/?view=main')).error ?? '', /не команда плагина alice/, 'адрес плагина вне группы не сделал кадр echo');
    assert.match((await asAt('alice', '/', 'bob.hello', '/alice/?view=main')).error ?? '', /не команда плагина alice/);
    // Номер кадра при этом не менялся: ни от pushState, ни от возврата адреса.
    const after = await frameOf('alice');
    assert.ok(after);
    assert.equal(after.id, before.id);
    assert.equal(after.token, before.token);
  });

  test('ST-3005/10: и наоборот: bob с адресом alice остаётся bob, чужое состояние виду alice не отдаётся', async () => {
    assert.match((await asAt('bob', '/alice/', 'alice.hello', '/bob/?view=main')).error ?? '', /не команда плагина bob/);
    assert.equal((await asAt('bob', '/alice/', 'bob.hello', '/bob/?view=main')).error, undefined);
  });

  test('ST-3005/10: frameTreeNodeId кадра вида стабилен: pushState и перезагрузка документа его не меняют, номера у видов разные, процесс рендера общий у группы', async () => {
    const [alice, bob, echo] = await Promise.all([frameOf('alice'), frameOf('bob'), frameOf('echo')]);
    assert.ok(alice && bob && echo);
    assert.equal(new Set([alice.id, bob.id, echo.id]).size, 3, 'номера кадров разных видов совпали');
    assert.equal(alice.pid, bob.pid, 'группа duo - один процесс рендера');
    assert.notEqual(alice.pid, echo.pid, 'echo в другой группе - другой процесс');
    await app.inView('alice', 'window.__oldDocument = true');
    await app.ev("(() => { const f = document.querySelector('.views [data-plugin=alice] iframe'); f.src = f.src; })()");
    await cdp.waitFor('вид alice перезагружен (новый документ) и собран', async () => (await app.inView('alice', "window.__oldDocument === undefined && document.querySelector('#cyborg-view') !== null")) === true, 20_000);
    const again = await frameOf('alice');
    assert.equal(again?.id, alice.id, 'после перезагрузки документа номер кадра тот же');
    // Перезагруженный документ снова привязан: мост работает.
    assert.equal((await asAt('alice', '/bob/', 'alice.hello', '/alice/?view=main')).error, undefined);
  });

  test('ST-3005/11: чужая страница во фрейме вида: адрес другой группы и внешний адрес блокирует CSP (документ - страница ошибки без origin и без моста), srcdoc создаётся без моста', async () => {
    const nested = (src: string, attribute: 'src' | 'srcdoc' = 'src') =>
      app.inView('alice', `new Promise((resolve) => {
        const csp = [];
        document.addEventListener('securitypolicyviolation', (e) => csp.push(e.violatedDirective + ' ' + e.blockedURI));
        const frame = document.createElement('iframe');
        frame.setAttribute(${JSON.stringify(attribute)}, ${JSON.stringify(src)});
        frame.id = 'probe-nested';
        frame.onload = () => setTimeout(() => resolve({ csp, loaded: true }), 100);
        document.body.append(frame);
        setTimeout(() => resolve({ csp, loaded: false }), 2000);
      })`) as Promise<{ csp: string[]; loaded: boolean }>;
    const cleanup = () => app.inView('alice', "document.getElementById('probe-nested')?.remove(), true");
    /** Вложенные в alice кадры: адрес, origin и что видно из самого документа (`href`, мост, Node). */
    const insideAlice = async () => {
      const aliceId = (await frameOf('alice'))?.id;
      return (await app.main(`(async () => {
        const { webContents } = process.mainModule.require('electron');
        const page = webContents.getAllWebContents().find((w) => w.getType() === 'window');
        const out = [];
        for (const f of page.mainFrame.framesInSubtree) {
          if (!f.parent || f.parent.frameTreeNodeId !== ${String(aliceId)}) continue;
          const seen = await f.executeJavaScript('JSON.stringify({ href: location.href, bridge: typeof window.cyborgView, node: typeof require + typeof process })').catch((e) => String(e));
          out.push({ url: f.url, origin: f.origin, seen });
        }
        return out;
      })()`)) as { url: string; origin: string; seen: string }[];
    };
    for (const src of ['cyborg-plugin://echo/echo/?view=main', 'cyborg-plugin://duo/bob/?view=main', 'https://example.org/', 'data:text/html,%3Cb%3Ex%3C/b%3E']) {
      const result = await nested(src);
      assert.ok(result.csp.some((c) => c.startsWith('frame-src')), `${src}: нарушение frame-src не отчитано: ${JSON.stringify(result)}`);
      const [frame, ...rest] = await insideAlice();
      assert.equal(rest.length, 0);
      // Chromium оставляет заблокированному кадру запрошенный адрес в frame.url, но документ в нём - страница ошибки: origin 'null', моста и Node нет.
      assert.ok(frame, `${src}: кадра нет`);
      assert.equal(frame.origin, 'null', `${src}: у заблокированного кадра есть origin`);
      assert.deepEqual(JSON.parse(frame.seen), { href: 'chrome-error://chromewebdata/', bridge: 'undefined', node: 'undefinedundefined' }, `${src}: в заблокированном кадре есть документ`);
      await cleanup();
    }
    // srcdoc наследует CSP и origin вида, но адреса вида у него нет: мост ему не выдаётся, плагина у кадра нет.
    await nested('<p id="x">внутри</p>', 'srcdoc');
    const [srcdoc] = await insideAlice();
    assert.ok(srcdoc, 'srcdoc-фрейм не создался');
    assert.equal(srcdoc.url, 'about:srcdoc');
    assert.equal(srcdoc.origin, 'cyborg-plugin://duo', 'srcdoc наследует origin вида');
    assert.deepEqual(JSON.parse(srcdoc.seen), { href: 'about:srcdoc', bridge: 'undefined', node: 'undefinedundefined' }, 'во вложенном документе появился мост или Node');
    await cleanup();
  });

  test('ST-3005/11: уход самого фрейма вида на чужую группу, внешний адрес и data: отклонён и записан в журнал плагина; фрейм остаётся на своём виде', async () => {
    for (const target of ['cyborg-plugin://echo/echo/?view=main', 'https://example.org/away', 'data:text/html,%3Cb%3Ex%3C/b%3E']) {
      await app.inView('alice', `location.href = ${JSON.stringify(target)}; true`);
      await cdp.waitFor(`отказ перехода на ${target} записан`, () => journal().some((l) => l.includes('"pluginId":"alice","kind":"denied","method":"navigate"') && l.includes(target)), 15_000);
    }
    assert.equal(await app.inView('alice', 'location.pathname'), '/alice/', 'фрейм alice ушёл со своего адреса');
    assert.equal(await app.inView('alice', "typeof window.cyborgView.run"), 'function', 'после отказов мост на месте');
  });

  test('ST-3005/11: обход моста из вида: нет Node, ipcRenderer, моста окна и электрона; документ окна и вид другой группы недоступны; window.open окон не открывает', async () => {
    const probe = (await app.inView(
      'alice',
      `(() => {
        const tried = (f) => { try { return String(f()); } catch (e) { return 'исключение ' + e.name; } };
        return {
          node: [typeof require, typeof process, typeof module, typeof Buffer, typeof global].join(','),
          electron: [typeof ipcRenderer, typeof electron, typeof window.electron, typeof window.ipcRenderer].join(','),
          windowApi: [typeof window.playground, typeof window.cyborgWindow, tried(() => typeof window.parent.playground)].join(','),
          parentDocument: tried(() => window.parent.document.title),
          topLocation: tried(() => window.top.location.href),
          sibling: tried(() => window.parent.frames[2].document.title),
          openWindow: tried(() => window.open('cyborg-plugin://duo/alice/') === null),
          bridge: Object.keys(window.cyborgView).sort().join(','),
          frozen: [Object.isFrozen(window.cyborgView), tried(() => { window.cyborgView.run = () => 'подмена'; return window.cyborgView.run.toString().includes('подмена'); })].join(','),
          fileFetch: undefined,
        };
      })()`,
    )) as Record<string, string | undefined>;
    assert.equal(probe.node, 'undefined,undefined,undefined,undefined,undefined');
    assert.equal(probe.electron, 'undefined,undefined,undefined,undefined');
    assert.match(probe.windowApi ?? '', /^undefined,undefined,/, 'вид получил мост окна');
    assert.match(probe.parentDocument ?? '', /исключение SecurityError/, 'вид читает DOM документа окна');
    assert.match(probe.topLocation ?? '', /исключение SecurityError/);
    assert.match(probe.sibling ?? '', /исключение SecurityError/, 'вид читает DOM фрейма соседней группы');
    assert.equal(probe.openWindow, 'true', 'window.open вернул окно');
    const windows = await app.main("process.mainModule.require('electron').BrowserWindow.getAllWindows().length");
    assert.equal(windows, 1, 'вид открыл новое окно');
    // Файл со своего диска и сеть из вида закрыты CSP: connect-src 'self'.
    const fetches = (await app.inView(
      'alice',
      `Promise.all(['file:///etc/hosts', 'https://example.org/', 'cyborg-plugin://echo/echo/ui/ui.js'].map((u) => fetch(u).then((r) => 'ответ ' + r.status, (e) => 'отказ ' + e.name)))`,
    )) as string[];
    assert.deepEqual(fetches.map((f) => f.split(' ')[0]), ['отказ', 'отказ', 'отказ'], `fetch мимо origin: ${JSON.stringify(fetches)}`);
  });

  test('ST-3005/11: вид читает файлы соседа по группе (граница доверия - группа), но не вида другой группы', async () => {
    const own = (await app.inView('alice', "fetch('/alice/ui/ui.js').then((r) => r.status)")) as number;
    const neighbour = (await app.inView('alice', "fetch('/bob/ui/ui.js').then((r) => r.status)")) as number;
    const foreign = (await app.inView('alice', "fetch('cyborg-plugin://echo/echo/ui/ui.js').then((r) => r.status, () => 0)")) as number;
    assert.equal(own, 200);
    // Сосед по группе открыт: те же origin и процесс рендера; это и есть граница доверия группы (SAD 3.8), сторонний плагин всегда в своей группе.
    assert.equal(neighbour, 200, 'файлы соседа по группе недоступны: граница доверия сместилась');
    assert.equal(foreign, 0, 'вид читает файл плагина другой группы');
  });

  test('ST-3005/12: в документе вида нет WebRTC', async (t) => {
    const probe = `(() => {
      const has = (w) => typeof w.RTCPeerConnection + ',' + typeof w.webkitRTCPeerConnection;
      const frame = document.createElement('iframe');
      document.body.append(frame);
      try { return [has(window), has(frame.contentWindow)]; } finally { frame.remove(); }
    })()`;
    for (const id of ['alice', 'echo']) {
      const [own, nested] = (await app.inView(id, probe)) as string[];
      assert.equal(own, 'undefined,undefined', `${id}: в документе вида есть WebRTC`);
      // Во вложенном about:blank preload не исполняется: что в нём видно, пишется в отчёт прогона, соединения из него закрывает сессия (последний тест).
      t.diagnostic(`${id}, вложенный about:blank: ${String(nested)}`);
    }
  });

  test('ST-3005/13: разрешения Chromium окна и вида отклонены: микрофон открывает только окно доступа', async () => {
    const probe = `Promise.all(['geolocation', 'notifications', 'clipboard-read', 'camera', 'microphone'].map((name) => navigator.permissions.query({ name }).then((s) => name + ' ' + s.state)))`;
    for (const [where, states] of [['окно', await app.ev(probe)], ['вид alice', await app.inView('alice', probe)]] as [string, string[]][])
      for (const state of states) assert.ok(state.endsWith(' denied'), `${where}: ${state}`);
  });

  test('ST-3005/14: alert и confirm вида и вложенного в него кадра возвращаются сразу и окно не блокируют', async () => {
    const seen = (await app.inView(
      'alice',
      `(() => {
        // prompt в документе с preload Electron не поддерживает и бросает сам: важно только, что вызов возвращается.
        const tried = (f) => { try { return String(f()); } catch { return 'исключение'; } };
        const frame = document.createElement('iframe');
        document.body.append(frame);
        const nested = frame.contentWindow;
        try { return [tried(() => confirm('x')), tried(() => alert('z')), tried(() => nested.confirm('x')), tried(() => nested.alert('z')), tried(() => prompt('y')), tried(() => nested.prompt('y'))]; }
        finally { frame.remove(); }
      })()`,
    )) as string[];
    assert.deepEqual(seen.slice(0, 4), ['false', 'undefined', 'false', 'undefined']);
    for (const answer of seen.slice(4)) assert.ok(answer === 'null' || answer === 'исключение', `prompt ответил ${answer}`);
    assert.equal(await app.ev('1 + 1'), 2, 'документ окна не отвечает');
  });

  // Мышь идёт в цель кадра источника: DevTools не держит захват за краями кадра, как настоящая мышь, а в цель кадра точка за краем приходит ему.
  test('drag.startPath: строка пути из вида в вид другого процесса: события перетаскивания и путь один раз, клика и текста в поле нет; без права - ничего', async () => {
    const userData = (await app.main("process.mainModule.require('electron').app.getPath('userData')")) as string;
    const place = (plugin: string, left: number) =>
      app.ev(`(() => { const f = document.querySelector('.views [data-plugin=${plugin}] iframe'); Object.assign(f.style, { position: 'fixed', left: '${String(left)}px', top: '100px', width: '300px', height: '200px', zIndex: '10000' }); const r = f.getBoundingClientRect(); return [r.left + f.clientLeft, r.top + f.clientTop]; })()`) as Promise<[number, number]>;
    const from = await place('alice', 40);
    const to = await place('echo', 440);
    await app.inView(
      'echo',
      `(() => {
        const zone = document.createElement('input');
        zone.id = 'probe-zone';
        Object.assign(zone.style, { position: 'fixed', left: '0px', top: '0px', width: '200px', height: '100px', zIndex: '10000' });
        window.__seen = [];
        window.__got = [];
        for (const type of ['dragenter', 'dragover', 'drop']) zone.addEventListener(type, (event) => {
          event.preventDefault();
          window.__seen.push([type, [...event.dataTransfer.types].join(), event.dataTransfer.getData('application/x-cyborg-path')]);
          if (type === 'drop') void window.cyborgView.drop().then(async (first) => window.__got.push(first, await window.cyborgView.drop()));
        });
        document.body.append(zone);
        return true;
      })()`,
    );
    const source = await app.viewTarget('alice');
    const mouse = (type: string, x: number, y: number, buttons: number) => source.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
    const drag = async (dragged: string) => {
      await app.inView(
        'alice',
        `(() => {
          document.getElementById('probe-row')?.remove();
          const row = document.createElement('div');
          row.id = 'probe-row';
          row.draggable = true;
          row.textContent = 'строка';
          Object.assign(row.style, { position: 'fixed', left: '0px', top: '0px', width: '120px', height: '40px', zIndex: '10000' });
          window.__clicks = 0;
          row.addEventListener('click', () => (window.__clicks += 1));
          row.addEventListener('dragstart', (event) => { event.preventDefault(); window.cyborgView.startPathDrag(${JSON.stringify(dragged)}); });
          document.body.append(row);
          return true;
        })()`,
      );
      const [x, y] = [to[0] - from[0] + 50, to[1] - from[1] + 50];
      await mouse('mouseMoved', 20, 20, 0);
      await mouse('mousePressed', 20, 20, 1);
      for (const step of [30, 45, 60]) await mouse('mouseMoved', step, 20, 1);
      for (const step of [0, 1, 2]) {
        await mouse('mouseMoved', x + step, y, 1);
        await cdp.sleep(200);
      }
      await mouse('mouseReleased', x + 2, y, 0);
      await cdp.sleep(500);
    };

    const dragged = path.join(userData, 'workspace', 'deleted.md');
    await drag(dragged);
    await cdp.waitFor('вид echo получил путь', async () => ((await app.inView('echo', 'window.__got.length')) as number) > 0, 10_000);
    const seen = (await app.inView('echo', 'window.__seen')) as string[][];
    assert.ok(seen.some((s) => s[0] === 'dragover' && s[1] === 'application/x-cyborg-path' && s[2] === ''), JSON.stringify(seen));
    assert.deepEqual(seen.filter((s) => s[0] === 'drop'), [['drop', 'application/x-cyborg-path', dragged]]);
    assert.deepEqual(await app.inView('echo', "[window.__got, document.getElementById('probe-zone').value]"), [[{ from: 'alice', path: dragged }, null], '']);

    await app.inView('echo', '(window.__seen = [], true)');
    await drag('/etc/hosts');
    assert.deepEqual(await app.inView('echo', 'window.__seen'), [], 'путь вне права чтения дошёл до вида');

    await app.inView('alice', "(document.getElementById('probe-row').remove(), true)");
    await app.inView('echo', "(document.getElementById('probe-zone').remove(), true)");
    for (const plugin of ['alice', 'echo']) await app.ev(`document.querySelector('.views [data-plugin=${plugin}] iframe').removeAttribute('style')`);
  });

  // Последним: контрольное окно - второе окно приложения, остальные тесты ищут окно по типу.
  test('ST-3005/12: соединения WebRTC из окна и из вложенного кадра вида не доходят ни по UDP, ни по TCP; из окна без защиты доходят', async (t) => {
    // Не loopback: WebRTC с правом на перечень интерфейсов привязывает сокет к адресу интерфейса, и до 127.0.0.1 он не достаёт.
    const host = Object.values(os.networkInterfaces()).flat().find((a) => a?.family === 'IPv4' && !a.internal)?.address ?? '127.0.0.1';
    const seen = new Set<string>();
    const udp = dgram.createSocket('udp4');
    udp.on('message', () => seen.add('STUN/UDP'));
    const listener = (name: string) =>
      net.createServer((socket) => {
        seen.add(name);
        socket.on('error', () => undefined);
        socket.destroy();
      });
    const turn = listener('TURN/TCP');
    const ice = listener('ICE-TCP');
    try {
      await new Promise<void>((r) => udp.bind(0, r));
      await Promise.all([turn, ice].map((s) => new Promise<void>((r) => s.listen(0, r))));
      const port = (s: net.Server) => String((s.address() as net.AddressInfo).port);
      // `setup` называет конструктор RTC: свой у окна, из вложенного about:blank - у вида.
      const connect = (setup: string) => `(async () => {
        ${setup}
        const pc = new RTC({ iceServers: [{ urls: 'stun:${host}:${String(udp.address().port)}' }, { urls: 'turn:${host}:${port(turn)}?transport=tcp', username: 'u', credential: 'p' }] });
        pc.createDataChannel('x');
        await pc.setLocalDescription(await pc.createOffer());
        const sdp = pc.localDescription.sdp.replace('a=setup:actpass', 'a=setup:active').replace(/a=ice-ufrag:.*/, 'a=ice-ufrag:abcd').replace(/a=ice-pwd:.*/, 'a=ice-pwd:abcdefghijklmnopqrstuvwx').replace(/a=candidate:.*\\r\\n/g, '');
        await pc.setRemoteDescription({ type: 'answer', sdp: sdp + 'a=candidate:1 1 tcp 2105524479 ${host} ${port(ice)} typ host tcptype passive\\r\\n' });
        await new Promise((r) => setTimeout(r, 4000));
        pc.close();
        document.getElementById('probe-rtc')?.remove();
        return 'готово';
      })()`;
      const own = 'const RTC = RTCPeerConnection;';
      const nested = "const frame = document.createElement('iframe'); frame.id = 'probe-rtc'; document.body.append(frame); const RTC = frame.contentWindow.RTCPeerConnection; if (!RTC) { frame.remove(); return 'готово'; }";
      assert.equal(await app.ev(connect(own)), 'готово');
      assert.deepEqual([...seen], [], 'соединение из документа окна дошло до слушателя');
      assert.equal(await app.inView('alice', connect(nested), 20_000), 'готово');
      assert.deepEqual([...seen], [], 'соединение из вложенного кадра вида дошло до слушателя');
      // Контроль: те же слушатели и та же проба в окне другой сессии без защиты - иначе пустой список выше ничего не доказывает.
      const control = await app.main(`(async () => {
        const { BrowserWindow } = process.mainModule.require('electron');
        const win = new BrowserWindow({ show: false, webPreferences: { partition: 'webrtc-control', sandbox: true } });
        try {
          await win.loadURL('data:text/html,control');
          return await win.webContents.executeJavaScript(${JSON.stringify(connect(own))});
        } finally {
          win.destroy();
        }
      })()`);
      assert.equal(control, 'готово');
      t.diagnostic(`окно без защиты: ${[...seen].join(', ')}`);
      assert.deepEqual([...seen].sort(), ['ICE-TCP', 'STUN/UDP', 'TURN/TCP']);
    } finally {
      udp.close();
      turn.close();
      ice.close();
    }
  });
});
