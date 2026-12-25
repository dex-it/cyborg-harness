import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginContext, SpawnedProcess } from '@cyborg-harness/contracts';
import { load } from '../src/loader.ts';
import { inlineHosts } from '../src/transports.ts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { secretEnvValues } from '../src/env-full.ts';
import type { Provenance } from '../src/provenance.ts';
import { fakePty } from '../../testing/src/fake-pty.ts';

const posix = process.platform !== 'win32';
const node = process.execPath;
const GH = 'ghp_app_token_value_123';
const PROXY_PASSWORD = 'proxy-pass-123';
const PROXY = `http://user:${PROXY_PASSWORD}@proxy.local:8080`;
const NAMED = 'named-token-value-123';
const CHOSEN = 'chosen-token-value-123';
const APP_ENV = {
  PATH: '/usr/bin:/bin',
  HOME: '/h',
  LANG: 'C',
  SSH_AUTH_SOCK: '/tmp/agent.sock',
  HTTPS_PROXY: PROXY,
  ANY_VAR: 'любое значение',
  GH_TOKEN: GH,
  NAMED_TOKEN: NAMED,
  DROPPED: 'унаследовано',
};
/** Отпечатки, а не значения: они проходят вычёркивание и показывают, что программа получила настоящее значение. */
const DUMP = `process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(process.env).map(([k,v])=>[k,require('crypto').createHash('sha256').update(v).digest('hex')])))+'\\n')`;
const digest = (v: string) => createHash('sha256').update(v).digest('hex');

const rule = [{ program: node, args: ['-e'], env: ['OWN'], inherit: ['NAMED_TOKEN'] }];
const runs = { process: rule, pty: [{ program: node, args: ['-e'], env: ['OWN'] }], env: ['CHOSEN', 'DROPPED'], shell: ['https:'] };
const describes = { launch: [{ program: node, args: ['-e'], env: ['OWN'] }] };
const manifest = (id: string, permissions: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id, version: '1.0.0', engines: { cyborg: '^1' }, permissions, ...extra });
const APP = manifest('app', runs);
const THIRD = manifest('third', runs);
const AGENT = manifest('agent', describes);
const FOREIGN_AGENT = manifest('foreign-agent', describes);
const OWNER = manifest('zz-env', { 'env.layer': true });

interface Setup {
  readonly manifests?: readonly Record<string, unknown>[];
  readonly inheritEnv?: readonly string[] | undefined;
  readonly bundled?: readonly string[];
  readonly load?: Record<string, unknown>;
}

const BUNDLED = ['app', 'agent', 'zz-env', 'bad'];

async function kernel(setup: Setup = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'cyborg-full-'));
  const contexts = new Map<string, PluginContext>();
  const opened: (Readonly<Record<string, string>> | undefined)[] = [];
  const pty = fakePty();
  const trace: unknown[] = [];
  const logged: string[] = [];
  const manifests = setup.manifests ?? [APP, THIRD, AGENT, FOREIGN_AGENT, OWNER];
  const bundled = setup.bundled ?? BUNDLED;
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async (entry) => ({ activate: (c: PluginContext) => void contexts.set(entry, c) })),
    entry: (m) => m.id,
    enabled: manifests.map((m) => String(m.id)),
    manifests,
    bundled,
    ...('inheritEnv' in setup ? { inheritEnv: setup.inheritEnv } : { inheritEnv: bundled }),
    traceArgs: true,
    onTrace: (record) => void trace.push(record),
    onLog: (_pluginId, message) => void logged.push(message),
    ...setup.load,
    os: {
      dataDir: path.join(root, 'data'),
      tempDir: path.join(root, 'temp'),
      env: APP_ENV,
      pty,
      shell: { openPath: () => Promise.resolve(), openExternal: (_url, env) => Promise.resolve(void opened.push(env)) },
    },
  });
  // Пустой слой: запуски иначе ждали бы первого `set` владельца.
  await contexts.get('zz-env')?.os.envLayer!.set({});
  const ctx = (id: string) => {
    const found = contexts.get(id);
    assert.ok(found, `${id} не активирован: ${JSON.stringify(k.journal)}`);
    return found;
  };
  const dump = async (id: string) => JSON.parse((await ctx(id).os.process!.run(node, ['-e', DUMP])).stdout) as Record<string, string>;
  const ptyEnv = async (id: string, describedBy?: string) => {
    await ctx(id).os.pty!.spawn({ program: node, args: ['-e', DUMP], cols: 80, rows: 24, ...(describedBy !== undefined && { describedBy }) });
    return pty.procs.at(-1)!.options.env;
  };
  return {
    k,
    ctx,
    dump,
    ptyEnv,
    opened,
    trace,
    logged,
    [Symbol.asyncDispose]: async () => {
      await k.unload();
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** Имена окружения приложения, которых нет в базовом окружении и в `inherit` правила. */
const EXTRA_NAMES = ['SSH_AUTH_SOCK', 'HTTPS_PROXY', 'ANY_VAR', 'GH_TOKEN', 'DROPPED'] as const;
const extras = (env: Readonly<Record<string, string>>) => EXTRA_NAMES.filter((name) => env[name] !== undefined);

const firstLine = (p: SpawnedProcess) => new Promise<string>((resolve) => void p.onLine(resolve));

test('ST-3002/16: inheritEnv: программы названного плагина поставки получают всё окружение приложения, сторонний - базовое и inherit', { skip: !posix }, async () => {
  await using s = await kernel();
  const got = await s.dump('app');
  assert.deepEqual(extras(got), [...EXTRA_NAMES]);
  assert.equal(got.GH_TOKEN, digest(GH));
  assert.equal(got.HTTPS_PROXY, digest(PROXY));
  const spawned = JSON.parse(await firstLine(await s.ctx('app').os.process!.spawn(node, ['-e', DUMP]))) as Record<string, string>;
  assert.deepEqual(extras(spawned), [...EXTRA_NAMES]);
  assert.deepEqual(extras(await s.ptyEnv('app')), [...EXTRA_NAMES]);

  const third = await s.dump('third');
  assert.deepEqual(extras(third), []);
  assert.equal(third.NAMED_TOKEN, digest(NAMED), 'объявленный inherit действует, как раньше');
  assert.deepEqual(extras(await s.ptyEnv('third')), []);
});

test('ST-3002/16: inheritEnv: плагин из списка приложения, но не из поставки, всё окружение не получает', { skip: !posix }, async () => {
  await using s = await kernel({ inheritEnv: ['app', 'third'] });
  assert.deepEqual(extras(await s.dump('third')), []);
  assert.deepEqual(extras(await s.dump('app')), [...EXTRA_NAMES]);
});

test('ST-3002/17: inheritEnv: выбранные значения слоя идут только названным плагинам - ни в программу, ни через env.get, ни в открытие системой стороннему; снятое действует на всех', { skip: !posix }, async () => {
  await using s = await kernel();
  const layer = s.ctx('zz-env').os.envLayer!;
  await layer.set({ set: { CHOSEN, GH_TOKEN: CHOSEN } });
  const app = await s.dump('app');
  assert.deepEqual([app.CHOSEN, app.GH_TOKEN], [digest(CHOSEN), digest(CHOSEN)]);
  assert.equal(await s.ctx('app').os.env!.get('CHOSEN'), CHOSEN);
  await s.ctx('app').os.shell!.openExternal!('https://example.org/');
  assert.equal(s.opened.at(-1)?.CHOSEN, CHOSEN);

  const third = await s.dump('third');
  assert.deepEqual([third.CHOSEN, third.GH_TOKEN], [undefined, undefined]);
  assert.equal((await s.ptyEnv('third')).CHOSEN, undefined);
  assert.equal(await s.ctx('third').os.env!.get('CHOSEN'), undefined);
  await s.ctx('third').os.shell!.openExternal!('https://example.org/');
  assert.equal(s.opened.at(-1), undefined, 'открывает приложение своим окружением');

  await layer.set({ set: { CHOSEN }, unset: ['DROPPED'] });
  assert.equal(await s.ctx('third').os.env!.get('DROPPED'), undefined);
  await s.ctx('third').os.shell!.openExternal!('https://example.org/');
  assert.deepEqual([s.opened.at(-1)?.CHOSEN, s.opened.at(-1)?.DROPPED, s.opened.at(-1)?.GH_TOKEN], [undefined, undefined, GH]);
});

test('ST-3002/18: inheritEnv: запуск терминала по описанию стороннего поставщика идёт без всего окружения и без слоя', { skip: !posix }, async () => {
  await using s = await kernel();
  await s.ctx('zz-env').os.envLayer!.set({ set: { CHOSEN } });
  const own = await s.ptyEnv('app', 'agent');
  assert.deepEqual([extras(own), own.CHOSEN], [[...EXTRA_NAMES], CHOSEN]);
  const foreign = await s.ptyEnv('app', 'foreign-agent');
  assert.deepEqual([extras(foreign), foreign.CHOSEN], [[], undefined]);
  await assert.rejects(s.ptyEnv('app', 'ghost'), { code: 'PermissionDenied' });
});

test('ST-3002/19: inheritEnv: не прошедший проверку пакета окружения не получает; запущенный вопреки проверке лишает его весь свой хост', { skip: !posix }, async () => {
  const failing = (mode: 'warn' | 'enforce'): Provenance => ({ check: async ({ id }) => (id === 'bad' ? { ok: false, code: 'modified', reason: 'подменён', mode } : { ok: true }) });
  const bad = manifest('bad', runs);
  // Свой хост: соседей по процессу нет, окружения лишается только он.
  await using own = await kernel({ manifests: [APP, manifest('bad', runs, { host: 'own' }), OWNER], load: { provenance: failing('warn') } });
  await own.ctx('zz-env').os.envLayer!.set({ set: { CHOSEN } });
  const tampered = await own.dump('bad');
  assert.deepEqual([extras(tampered), tampered.CHOSEN], [[], undefined]);
  assert.deepEqual(extras(await own.dump('app')), [...EXTRA_NAMES]);

  await using shared = await kernel({ manifests: [APP, bad], load: { provenance: failing('warn') } });
  assert.deepEqual([extras(await shared.dump('bad')), extras(await shared.dump('app'))], [[], []]);

  // `enforce`: код не запущен, соседи не задеты, а его описание запуска окружения не даёт.
  await using refused = await kernel({ manifests: [APP, manifest('bad', describes)], load: { provenance: failing('enforce') } });
  assert.deepEqual(extras(await refused.dump('app')), [...EXTRA_NAMES]);
  assert.deepEqual(extras(await refused.ptyEnv('app', 'bad')), []);
});

test('ST-3002/19: inheritEnv: владелец слоя, не прошедший проверку сам или соседством по хосту, всего окружения не получает и своими программами', { skip: !posix }, async () => {
  const failing = (failed: string, mode: 'warn' | 'enforce' = 'warn'): Provenance => ({ check: async ({ id }) => (id === failed ? { ok: false, code: 'modified', reason: 'подменён', mode } : { ok: true }) });
  const layer = { ...runs, 'env.layer': true };
  const spawned = async (s: Awaited<ReturnType<typeof kernel>>) => extras(JSON.parse(await firstLine(await s.ctx('zz-env').os.process!.spawn(node, ['-e', DUMP]))) as Record<string, string>);
  const manifests = [APP, manifest('zz-env', layer), manifest('bad', runs)];

  await using itself = await kernel({ manifests: [APP, manifest('zz-env', layer, { host: 'own' })], load: { provenance: failing('zz-env') } });
  assert.deepEqual([extras(await itself.dump('zz-env')), await spawned(itself)], [[], []]);
  assert.equal((await itself.dump('zz-env')).NAMED_TOKEN, digest(NAMED), 'объявленный inherit действует');

  await using neighbour = await kernel({ manifests, load: { provenance: failing('bad') } });
  assert.deepEqual([extras(await neighbour.dump('zz-env')), await spawned(neighbour)], [[], []]);

  // Прошедший проверку владелец получает всё, как раньше, и когда приложение его не называло; незапущенный сосед (`enforce`) его не задевает.
  await using unnamed = await kernel({ manifests, inheritEnv: [], load: { provenance: failing('bad', 'enforce') } });
  assert.deepEqual(extras(await unnamed.dump('zz-env')), [...EXTRA_NAMES]);
  assert.deepEqual(await spawned(unnamed), [...EXTRA_NAMES]);
});

test('ST-3002/20: без inheritEnv всё как раньше: у плагина поставки базовое окружение, слой идёт всем', { skip: !posix }, async () => {
  await using s = await kernel({ inheritEnv: undefined });
  await s.ctx('zz-env').os.envLayer!.set({ set: { CHOSEN } });
  for (const id of ['app', 'third']) {
    const got = await s.dump(id);
    assert.deepEqual([extras(got), got.CHOSEN], [[], digest(CHOSEN)], id);
    assert.equal(await s.ctx(id).os.env!.get('CHOSEN'), CHOSEN);
  }
  assert.deepEqual(extras(await s.ptyEnv('app', 'foreign-agent')), []);
});

test('ST-3002/21: inheritEnv: похожие на секреты значения окружения вычёркиваются из строк любого плагина, из трассы и из текста отказа в журнале', { skip: !posix }, async () => {
  const boom = manifest('boom', runs);
  const root: { run?: PluginContext } = {};
  const leak = `активация: ${GH} ${PROXY} ${PROXY_PASSWORD}`;
  await using s = await kernel({
    manifests: [APP, THIRD, boom],
    bundled: ['app', 'boom'],
    load: {
      spawnHost: inlineHosts(async (entry) => ({
        activate: (c: PluginContext) => {
          if (entry === 'boom') throw new Error(leak);
          if (entry === 'app') root.run = c;
          c.log(`${entry}: ${GH} ${PROXY} ${PROXY_PASSWORD} ${NAMED}`);
          return undefined;
        },
      })),
    },
  });
  await assert.rejects(root.run!.os.process!.run(node, ['-x', GH]), { code: 'PermissionDenied' });
  for (let i = 0; i < 100 && s.logged.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.logged.length, 2);
  assert.ok(s.trace.length > 0);
  assert.ok(s.k.journal.some((e) => e.kind === 'failed' && e.pluginId === 'boom' && e.error.includes('активация')));
  const seen = JSON.stringify([s.logged, s.trace, s.k.journal]);
  for (const value of [GH, PROXY_PASSWORD, NAMED]) assert.ok(!seen.includes(value), `значение ${value} утекло: ${seen}`);
});

test('ST-3002/21: что считается секретом: имя переменной, учётные данные в адресе, заголовок авторизации; обычные значения остаются', () => {
  const found = secretEnvValues({
    PATH: '/usr/bin:/bin',
    LANG: 'ru_RU.UTF-8',
    SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
    OLDPWD: '/home/person/project',
    API_KEY: 'key-value-0001',
    MYSQL_PWD: 'mysql-pwd-0002',
    GH_PAT: 'pat-value-0003',
    DB_PASSWORD: 'db-pass-0004',
    SHORT_TOKEN: 'bearer',
    DATABASE_URL: 'postgres://admin:db-url-pass@db.local/app',
    HTTP_PROXY: 'corp:proxy-only-pass@proxy:3128',
    REGISTRY: 'https://only-token-as-user@registry.local/',
    GIT_CONFIG_VALUE_0: 'Authorization: Bearer header-token-0005',
    REPO: 'git@github.com:org/repo.git',
  });
  for (const value of ['key-value-0001', 'mysql-pwd-0002', 'pat-value-0003', 'db-pass-0004', 'db-url-pass', 'proxy-only-pass', 'only-token-as-user', 'header-token-0005']) assert.ok(found.includes(value), value);
  for (const value of ['/usr/bin:/bin', 'ru_RU.UTF-8', '/tmp/ssh-agent.sock', '/home/person/project', 'bearer', 'git@github.com:org/repo.git']) assert.ok(!found.includes(value), value);
});
