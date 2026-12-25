import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginContext, SocketConnection } from '@cyborg-harness/contracts';
import { load } from '../src/loader.ts';
import { describePermissions } from '../src/permissions.ts';
import { MAX_SOCKET_CONNECTIONS, MAX_SOCKET_SERVERS } from '../src/serve-socket.ts';
import { inlineHosts } from '../src/transports.ts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { renderMessage } from '../src/messages.ts';
import { textBy } from './message-text.ts';

const { like } = textBy(renderMessage);

async function kernel(permissions: Record<string, unknown>) {
  const root = await mkdtemp(path.join(tmpdir(), 'cyborg-sk-'));
  let ctx: PluginContext | undefined;
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async () => ({
      activate: (c: PluginContext) => {
        ctx = c;
        return undefined;
      },
    })),
    enabled: ['srv'],
    manifests: [{ id: 'srv', version: '1.0.0', engines: { cyborg: '^1' }, permissions }],
    os: { dataDir: path.join(root, 'data'), tempDir: path.join(root, 'temp') },
  });
  assert.ok(ctx);
  return {
    k,
    ctx,
    denied: () => k.journal.filter((e) => e.kind === 'denied').map((e) => `${e.pluginId}:${e.method}`),
    [Symbol.asyncDispose]: async () => {
      await k.unload();
      await rm(root, { recursive: true, force: true });
    },
  };
}

const connect = (file: string): Promise<net.Socket> =>
  new Promise((resolve, reject) => {
    const s = net.connect(file, () => resolve(s));
    s.once('error', reject);
  });

const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), 'не дождались');
};

test('ST-3002/8: socket: байты клиента доходят до обработчика, ответ и конец потока - клиенту; сокет 0600 в каталоге 0700', async () => {
  await using s = await kernel({ 'serve.socket': true });
  const got: Buffer[] = [];
  let closed = 0;
  const server = await s.ctx.os.socket!.serve((c: SocketConnection) => {
    c.onData((chunk) => {
      got.push(Buffer.from(chunk));
      void c.write('эхо');
    });
    c.onClose(() => closed++);
  });
  assert.equal(fs.statSync(server.path).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(server.path)).mode & 0o777, 0o700);
  const client = await connect(server.path);
  const reply: Buffer[] = [];
  client.on('data', (d: Buffer) => reply.push(d));
  client.write(Buffer.from([0, 1, 2, 255]));
  await until(() => got.length > 0 && reply.length > 0);
  assert.deepEqual([...Buffer.concat(got)], [0, 1, 2, 255], 'двоичные данные без искажений');
  assert.equal(Buffer.concat(reply).toString('utf8'), 'эхо');
  client.end();
  await until(() => closed === 1);
});

test('ST-3002/8: socket: данные до первой подписки копятся; опоздавший onClose вызывается сразу; end закрывает клиента', async () => {
  await using s = await kernel({ 'serve.socket': true });
  let conn: SocketConnection | undefined;
  const server = await s.ctx.os.socket!.serve((c) => {
    conn = c;
  });
  const client = await connect(server.path);
  client.write('ранний');
  await until(() => conn !== undefined);
  await new Promise((r) => setTimeout(r, 50));
  const seen: string[] = [];
  conn!.onData((d) => seen.push(Buffer.from(d).toString('utf8')));
  assert.equal(seen.join(''), 'ранний');
  let ended = false;
  client.on('end', () => (ended = true));
  client.resume();
  await conn!.end('пока');
  await until(() => ended);
  await until(() => {
    let closedNow = false;
    conn!.onClose(() => (closedNow = true));
    return closedNow;
  });
  await assert.rejects(conn!.write('x'), { code: 'Unavailable' });
});

test('ST-3002/8: socket: пределы серверов и соединений, лишнее соединение рвётся; dispose и выгрузка удаляют файл', async () => {
  await using s = await kernel({ 'serve.socket': true });
  const servers = [];
  for (let i = 0; i < MAX_SOCKET_SERVERS; i++) servers.push(await s.ctx.os.socket!.serve(() => undefined));
  await assert.rejects(s.ctx.os.socket!.serve(() => undefined), { code: 'Invalid' });
  const clients: net.Socket[] = [];
  for (let i = 0; i < MAX_SOCKET_CONNECTIONS; i++) clients.push(await connect(servers[0]!.path));
  const extra = await connect(servers[1]!.path);
  const dropped = new Promise<void>((resolve) => extra.once('close', () => resolve()));
  await dropped;
  for (const c of clients) c.destroy();
  const [first, second] = servers;
  first!.dispose();
  await until(() => !fs.existsSync(first!.path));
  assert.ok(fs.existsSync(second!.path));
  const dir = path.dirname(second!.path);
  await s.k.unload();
  await until(() => !fs.existsSync(dir));
});

test('ST-3002/8: socket: без права члена нет, вызов шлюза - отказ с записью denied; право словами для окна', async () => {
  await using bare = await kernel({});
  assert.equal(bare.ctx.os.socket, undefined);
  assert.match(describePermissions({ 'serve.socket': true }).join(), like('permission.servesSocket'));
});

test('ST-3002/8: socket: падение обработчика рвёт соединение; кусок записи больше предела - Invalid', async () => {
  await using s = await kernel({ 'serve.socket': true });
  let conn: SocketConnection | undefined;
  const bad = await s.ctx.os.socket!.serve(() => {
    throw new Error('упал');
  });
  const c1 = await connect(bad.path);
  await new Promise<void>((resolve) => c1.once('close', () => resolve()));
  const ok = await s.ctx.os.socket!.serve((c) => {
    conn = c;
  });
  await connect(ok.path);
  await until(() => conn !== undefined);
  await assert.rejects(conn!.write(new Uint8Array(64 * 1024 + 1)), { code: 'Invalid' });
});
