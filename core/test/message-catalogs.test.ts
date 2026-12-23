import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ESLint } from 'eslint';
import { ru as contracts } from '../../contracts/scripts/messages-ru.ts';
import { ru as testing } from '../../testing/src/messages-ru.ts';
import { ru as tool } from '../../tools/cyborg-plugin/src/messages-ru.ts';
import { ru as core } from '../src/messages-ru.ts';

// ADR-CH-0020: механизм регистрирует каталоги всех пакетов в одной карте, и повтор кода молча заменил бы чужой шаблон.
const root = path.resolve(import.meta.dirname, '..', '..');

describe('каталоги пакетов', () => {
  it('коды каталогов ядра, тест-кита, инструмента и проверки контрактов не пересекаются', () => {
    const codes = [core, testing, tool, contracts].flatMap((catalog) => Object.keys(catalog));
    assert.deepEqual(codes.filter((code, i) => codes.indexOf(code) !== i), []);
  });

  it('гейт литералов держит тест-кит, инструмент и скрипты контрактов', async () => {
    const eslint = new ESLint({ cwd: root });
    for (const file of ['testing/src/kernel.ts', 'tools/cyborg-plugin/src/cli.ts', 'contracts/scripts/api.ts']) {
      const filePath = path.join(root, file);
      const [result] = await eslint.lintText(`${fs.readFileSync(filePath, 'utf8')}\nexport const a = 'текст';\n`, { filePath });
      assert.equal(result?.messages.filter((m) => m.ruleId === 'no-restricted-syntax').length, 1, file);
    }
  });
});
