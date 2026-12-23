import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { CoreError, messageOf } from './errors.ts';
import { msg } from './messages.ts';

export const MAX_SOCKET_SERVERS = 2;
export const MAX_SOCKET_CONNECTIONS = 8;
/** Кусок данных в обе стороны: больше - `Invalid` при записи, куски при чтении. */
export const MAX_SOCKET_CHUNK = 64 * 1024;
/** Сколько записанного плагином клиент может не прочесть, пока соединение не закроется. */
export const MAX_SOCKET_BACKLOG = 1024 * 1024;
// Длиннее путь сокета не поместится в `sockaddr_un` (104 байта на macOS, 108 на Linux): остаток на `<каталог>/s<N>.sock` берём с запасом.
const MAX_SOCKET_PATH = 100;

/** Событие соединения, которое ядро присылает хосту плагина: порядок `open`, `data`..., `close` сохраняется каналом. */
export interface SocketEvent {
  readonly pluginId: string;
  /** Сервер: id, названный хостом при `socket.serve`. */
  readonly server: string;
  /** Соединение: `<сервер>#<номер>`. */
  readonly conn: string;
  readonly kind: 'open' | 'data' | 'close';
  /** Куски данных идут base64: так их переносит любой транспорт хоста. */
  readonly data?: string;
}

interface Server {
  readonly pluginId: string;
  readonly net: net.Server | null;
  readonly file: string;
}

interface Conn {
  readonly pluginId: string;
  readonly server: string;
  readonly socket: net.Socket;
}

/**
 * Серверы сокетов Unix плагинов с правом `serve.socket`: сокет в каталоге `0700`, который создаёт ядро, сам сокет `0600`;
 * ядро только перекладывает байты хосту плагина и обратно, ничего не разбирает и на диск не пишет.
 */
export class UnixServes {
  readonly #servers = new Map<string, Server>();
  readonly #conns = new Map<string, Conn>();
  readonly #dirs = new Map<string, string>();
  readonly #push: (event: SocketEvent) => void;
  readonly #base: string;
  #seq = 0;

  constructor(push: (event: SocketEvent) => void, base: string = os.tmpdir()) {
    this.#push = push;
    this.#base = base;
  }

  async open(pluginId: string, id: string): Promise<string> {
    const key = `${pluginId}\0${id}`;
    if (this.#servers.has(key)) throw new CoreError('Invalid', msg('serve.socketIdTaken', { id }));
    if (this.#count(pluginId) >= MAX_SOCKET_SERVERS) throw new CoreError('Invalid', msg('serve.tooManySocketServers', { maxSocketServers: MAX_SOCKET_SERVERS }));
    // Место занято до await: выгрузка посреди listen закроет сервер, а не оставит его без владельца.
    const file = this.#fileFor(pluginId);
    this.#servers.set(key, { pluginId, net: null, file });
    const server = net.createServer((socket) => this.#accept(pluginId, id, socket));
    server.on('error', () => undefined);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(file, () => resolve());
      });
      fs.chmodSync(file, 0o600);
    } catch (error) {
      this.#servers.delete(key);
      server.close();
      this.#dropDir(pluginId);
      throw new CoreError('Unavailable', msg('wire.prefixed', { method: 'socket.serve', what: messageOf(error) }));
    }
    if (!this.#servers.has(key)) {
      server.close();
      throw new CoreError('Unavailable', msg('serve.socketUnloaded'));
    }
    this.#servers.set(key, { pluginId, net: server, file });
    return file;
  }

  close(pluginId: string, id: string): void {
    const key = `${pluginId}\0${id}`;
    const server = this.#servers.get(key);
    this.#servers.delete(key);
    if (!server) return;
    server.net?.close();
    for (const conn of this.#conns.values()) if (conn.pluginId === pluginId && conn.server === id) conn.socket.destroy();
    fs.rmSync(server.file, { force: true });
    this.#dropDir(pluginId);
  }

  /** Запись клиенту: `data` - base64, `end` закрывает свою сторону после записи. */
  async write(pluginId: string, conn: string, data: string, end: boolean): Promise<void> {
    const c = this.#own(pluginId, conn);
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > MAX_SOCKET_CHUNK) throw new CoreError('Invalid', msg('serve.socketChunk', { maxSocketChunk: MAX_SOCKET_CHUNK }));
    if (c.socket.writableLength + bytes.length > MAX_SOCKET_BACKLOG) {
      c.socket.destroy();
      throw new CoreError('Unavailable', msg('serve.socketNotReading'));
    }
    await new Promise<void>((resolve, reject) => {
      const done = (error?: Error | null) => (error ? reject(new CoreError('Unavailable', msg('wire.prefixed', { method: 'socket.write', what: error.message }))) : resolve());
      if (end) c.socket.end(bytes, () => done());
      else c.socket.write(bytes, done);
    });
  }

  destroy(pluginId: string, conn: string): void {
    this.#conns.get(`${pluginId}\0${conn}`)?.socket.destroy();
  }

  forget(pluginId: string): void {
    for (const key of [...this.#servers.keys()]) if (key.startsWith(`${pluginId}\0`)) this.close(pluginId, key.slice(pluginId.length + 1));
  }

  #own(pluginId: string, conn: string): Conn {
    const c = this.#conns.get(`${pluginId}\0${conn}`);
    if (!c || c.socket.destroyed || c.socket.writableEnded) throw new CoreError('Unavailable', msg('serve.noSocket', { conn }));
    return c;
  }

  #accept(pluginId: string, server: string, socket: net.Socket): void {
    socket.on('error', () => socket.destroy());
    if (this.#connections(pluginId) >= MAX_SOCKET_CONNECTIONS) {
      socket.destroy();
      return;
    }
    const conn = `${server}#${String(++this.#seq)}`;
    const key = `${pluginId}\0${conn}`;
    this.#conns.set(key, { pluginId, server, socket });
    const event = (kind: SocketEvent['kind'], data?: string) => this.#push({ pluginId, server, conn, kind, ...(data !== undefined && { data }) });
    event('open');
    socket.on('data', (chunk: Buffer) => {
      for (let at = 0; at < chunk.length; at += MAX_SOCKET_CHUNK) event('data', chunk.subarray(at, at + MAX_SOCKET_CHUNK).toString('base64'));
    });
    socket.once('close', () => {
      if (this.#conns.delete(key)) event('close');
    });
  }

  #connections(pluginId: string): number {
    let n = 0;
    for (const c of this.#conns.values()) if (c.pluginId === pluginId) n++;
    return n;
  }

  #count(pluginId: string): number {
    return [...this.#servers.values()].filter((s) => s.pluginId === pluginId).length;
  }

  #fileFor(pluginId: string): string {
    let dir = this.#dirs.get(pluginId);
    if (dir === undefined) {
      dir = fs.mkdtempSync(path.join(this.#base, 'cyborg-sock-'));
      fs.chmodSync(dir, 0o700);
      this.#dirs.set(pluginId, dir);
    }
    const file = path.join(dir, `s${String(++this.#seq)}.sock`);
    if (Buffer.byteLength(file) > MAX_SOCKET_PATH) {
      this.#dropDir(pluginId);
      throw new CoreError('Unavailable', msg('serve.socketPathTooLong', { maxSocketPath: MAX_SOCKET_PATH, file }));
    }
    return file;
  }

  /** Каталог плагина стирается, когда в нём не осталось серверов. */
  #dropDir(pluginId: string): void {
    if (this.#count(pluginId) > 0) return;
    const dir = this.#dirs.get(pluginId);
    this.#dirs.delete(pluginId);
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
  }
}
