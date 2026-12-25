import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inlineHosts } from '@cyborg-harness/core';
import { writeDelivery } from '@cyborg-harness/core/delivery';
import type { PluginContext } from '@cyborg-harness/contracts';
import { startPlugins, type StartOptions } from '../src/plugins.ts';

const posix = process.platform !== 'win32';
const node = process.execPath;
const PRINT = `process.stdout.write(String(process.env.ANY_VAR))`;
const VALUE = 'любое значение';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-full-env-'));

function plugin(dir: string, id: string): void {
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  fs.writeFileSync(path.join(dir, id, 'manifest.json'), JSON.stringify({ id, version: '1.0.0', engines: { cyborg: '^1' }, permissions: { process: [{ program: node, args: ['-e'] }] } }));
  fs.writeFileSync(path.join(dir, id, 'index.mjs'), 'export default {}');
}

/** Запуск приложения над поставкой с плагином `files` и каталогом пользователя с `notes`; ответ - что увидела переменную программа каждого. */
async function seen(prepare: (builtinDir: string) => Promise<void>, extra: Partial<StartOptions> = { inheritEnv: true }): Promise<Record<string, string>> {
  const userData = tmp();
  const builtinDir = tmp();
  plugin(builtinDir, 'files');
  plugin(path.join(userData, 'plugins'), 'notes');
  await prepare(builtinDir);
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['files', 'notes'] } }));
  const contexts = new Map<string, PluginContext>();
  const kernel = await startPlugins({
    userData,
    builtinDir,
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => ({ activate: (c: PluginContext) => void contexts.set(path.basename(path.dirname(new URL(entry).pathname)), c) })),
    os: { dataDir: path.join(userData, 'data'), tempDir: path.join(userData, 'temp'), env: { PATH: '/usr/bin:/bin', ANY_VAR: VALUE } },
    log: () => {},
    ...extra,
  });
  try {
    const out: Record<string, string> = {};
    for (const [id, ctx] of contexts) out[id] = (await ctx.os.process!.run(node, ['-e', PRINT])).stdout;
    return out;
  } finally {
    await kernel.unload();
    for (const dir of [userData, builtinDir]) fs.rmSync(dir, { recursive: true, force: true });
  }
}

const signed = async (dir: string): Promise<void> => {
  await writeDelivery(dir);
};
const none = { files: 'undefined', notes: 'undefined' };

test('ST-3002/22: окружение целиком получает плагин поставки, сошедшейся с delivery.json; плагин каталога пользователя - нет; без опции - никто', { skip: !posix }, async () => {
  assert.deepEqual(await seen(signed), { files: VALUE, notes: 'undefined' });
  assert.deepEqual(await seen(signed, {}), none);
});

test('ST-3002/22: расхождение поставки, отсутствие delivery.json и режим stand - окружения не получает никто', { skip: !posix }, async () => {
  const changed = async (dir: string) => {
    await signed(dir);
    fs.appendFileSync(path.join(dir, 'files', 'index.mjs'), '\n// после выпуска');
  };
  assert.deepEqual(await seen(changed), none, 'изменённый файл');
  const added = async (dir: string) => {
    await signed(dir);
    plugin(dir, 'planted');
  };
  assert.equal((await seen(added)).files, 'undefined', 'каталог вне списка поставки');
  assert.deepEqual(await seen(async () => {}), none, 'нет списка');
  assert.deepEqual(await seen(signed, { inheritEnv: true, builtinMode: 'stand' }), none, 'stand');
});
