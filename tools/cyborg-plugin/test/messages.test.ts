import assert from 'node:assert/strict';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { DEFAULT_LANGUAGE, registerMessages, setLanguage } from '@cyborg-harness/core';
import { runCli } from '../src/cli.ts';
import { signPlugin } from '../src/sign.ts';
import { cleanup, fresh } from './fixture.ts';

after(cleanup);

// ADR-CH-0020: замечание инструмента несёт код и параметры, а язык каталога меняет только текст.
describe('тексты инструмента', () => {
  after(() => setLanguage(DEFAULT_LANGUAGE));

  it('смена языка меняет замечание и вывод команды при тех же кодах', async () => {
    registerMessages('tool-test', { 'check.directoryMissing': 'no directory', 'cli.error': 'cyborg-plugin! {error}', 'cli.unknownCommand': 'unknown command {command}' });
    const keyFile = path.join(fresh('keys'), 'none.key');
    const russian = (await signPlugin(fresh('missing'), { keyFile })).problems[0];
    setLanguage('tool-test');
    const other = (await signPlugin(fresh('missing'), { keyFile })).problems[0];
    assert.equal(russian?.messageCode, 'check.directoryMissing');
    assert.equal(other?.messageCode, russian.messageCode);
    assert.notEqual(other.message, russian.message);
    assert.equal(other.message, 'no directory');

    const err: string[] = [];
    assert.equal(await runCli(['deploy'], { out: () => undefined, err: (line) => err.push(line) }), 2);
    assert.equal(err[0], 'cyborg-plugin! unknown command deploy');
  });
});
