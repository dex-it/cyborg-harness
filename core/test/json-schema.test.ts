import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileSchema } from '../src/json-schema.ts';
import { renderMessage } from '../src/messages.ts';
import { textBy } from './message-text.ts';

/** У замечаний схемы нет поля кода (ошибки - строки): сверяется текст каталога по коду и параметрам. */
const { text } = textBy(renderMessage);

const check = (schema: unknown, value: unknown) => {
  const c = compileSchema(schema);
  if (!c.ok) throw new Error(c.errors.join('; '));
  return c.check(value);
};

test('схема раздела: типы, поля, границы и путь ошибки', () => {
  const schema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    required: ['minutes'],
    properties: {
      minutes: { type: 'integer', minimum: 1, maximum: 60 },
      sound: { type: 'boolean' },
      mode: { enum: ['pin', 'password'] },
      keys: { type: 'array', items: { type: 'string', pattern: '^[A-Z]', minLength: 1 }, maxItems: 2, uniqueItems: true },
      'a/b': { const: { x: 1, y: 2 } },
    },
    additionalProperties: false,
  };
  assert.deepEqual(check(schema, { minutes: 5, sound: true, mode: 'pin', keys: ['L'], 'a/b': { y: 2, x: 1 } }), []);
  assert.deepEqual(check(schema, { minutes: 1.5, mode: 'x', keys: ['l', 'l', 'M'], 'a/b': {}, extra: 1 }), [
    text('schema.typeMismatch', { at: '/minutes', types: 'integer', actual: 'number' }),
    text('schema.oneOf', { at: '/mode', shown: '"pin", "password"' }),
    text('schema.pattern', { at: '/keys/0', source: '^[A-Z]' }),
    text('schema.pattern', { at: '/keys/1', source: '^[A-Z]' }),
    text('schema.itemCount', { at: '/keys', count: '<=', bound: 2 }),
    text('schema.unique', { at: '/keys' }),
    text('schema.only', { at: '/a~1b', expected: '{"x":1,"y":2}' }),
    text('schema.forbidden', { at: '/extra' }),
  ]);
  assert.deepEqual(check(schema, {}), [text('schema.required', { at: '/minutes' })]);
  assert.deepEqual(check(schema, []), [text('schema.typeMismatch', { at: '/', types: 'object', actual: 'array' })]);
  assert.deepEqual(check({ type: ['number', 'null'], exclusiveMinimum: 0 }, 0), [text('schema.bound', { at: '/', sign: '>', limit: 0 })]);
  assert.deepEqual(check({ type: 'string', maxLength: 2 }, '😀😀'), [], 'длина в символах');
});

test('ST-5004/3: схема раздела: ключ вне подмножества и неверный ключ - ошибка схемы, а не пропуск', () => {
  const bad = compileSchema({ type: 'object', properties: { a: { $ref: '#/x' }, b: { type: 'date' } }, oneOf: [], pattern: '(' });
  if (bad.ok) throw new Error('схема с $ref и oneOf принята');
  assert.deepEqual(bad.errors, [
    text('schema.unknownKeyword', { path: '#/properties/a', key: '$ref' }),
    text('schema.badKeyword', { path: '#/properties/b', key: 'type', expected: text('schema.typeOrList', { types: 'object, array, string, number, integer, boolean, null' }) }),
    text('schema.unknownKeyword', { path: '#', key: 'oneOf' }),
    text('schema.badKeyword', { path: '#', key: 'pattern', expected: text('schema.regexp') }),
  ]);
  assert.equal(compileSchema('object').ok, false);
  assert.equal(compileSchema(true).ok, true);
});
