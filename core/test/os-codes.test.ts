import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { OsGateway } from '../src/os-gateway.ts';
import { parseManifest } from '../src/manifest.ts';
import type { CoreError } from '../src/errors.ts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';

// ADR-CH-0020 (#254): отказы шлюза несут код и параметры; причину проверяют по ним, а не по тексту.
const posix = process.platform !== 'win32';

test('отказы записи с подтверждением, чужой тип аргумента и сбой запуска программы несут messageCode и params', { skip: !posix }, async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cyborg-codes-')));
  try {
    const home = path.join(root, 'home');
    await mkdir(path.join(home, '.claude'), { recursive: true });
    const file = path.join(home, '.claude', 'CLAUDE.md');
    const missing = path.join(root, 'no-such-program');
    const parsed = parseManifest({ id: 'p', version: '1.0.0', engines: { cyborg: '^1' }, permissions: { 'fs.write': ['~/.claude/CLAUDE.md'], process: [missing] } }, PLUGIN_API_VERSION);
    assert.ok(parsed.ok);
    let answer: () => Promise<boolean> = () => Promise.resolve(false);
    const gateway = new OsGateway({ dataDir: path.join(root, 'data'), tempDir: path.join(root, 'temp'), home, confirmedWrite: { file: ['.claude', 'CLAUDE.md'], confirm: () => answer() } }, () => undefined);
    const refusal = async (method: string, args: unknown[]): Promise<CoreError> => {
      const error = await gateway.call(parsed.manifest, method, args).then(
        () => assert.fail(`${method} прошёл`),
        (e: unknown) => e as CoreError,
      );
      return error;
    };
    const detail = (e: CoreError) => (e.params?.detail as { code?: string } | undefined)?.code;

    const declined = await refusal('fs.writeText', [file, 'x']);
    assert.deepEqual([declined.code, declined.messageCode, detail(declined)], ['PermissionDenied', 'os.denied', 'os.notConfirmed']);
    answer = () => Promise.reject(new Error('нет окна'));
    const noDialog = await refusal('fs.writeText', [file, 'x']);
    assert.deepEqual([noDialog.code, noDialog.messageCode, detail(noDialog)], ['Unavailable', 'os.denied', 'os.askFailed']);

    const shape = await refusal('fs.writeText', [file, 1]);
    assert.deepEqual([shape.messageCode, shape.params?.name], ['os.dialogNotString', { code: 'os.text' }]);

    const spawned = await refusal('process.run', [missing, []]);
    assert.deepEqual([spawned.code, spawned.messageCode, spawned.params?.method], ['NotFound', 'wire.prefixed', missing]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
