import assert from 'node:assert/strict';
import { KitError } from '../src/index.ts';

/** Отказ общего набора на проверке с кодом `check`; `reason` - чем кончилась сама проверка. */
export const failedCheck =
  (check: string, reason?: RegExp) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof KitError);
    assert.equal(error.messageCode, 'kit.checkFailed');
    const { check: failed, error: cause } = error.params ?? {};
    assert.deepEqual(failed, { code: check });
    if (reason !== undefined) {
      assert.ok(typeof cause === 'string');
      assert.match(cause, reason);
    }
    return true;
  };
