import { describe, test } from 'node:test';
import { renderMessage, type Message } from '@cyborg-harness/core';
import { resolvePlugin, type TestPlugin } from './kernel.ts';
import { msg, tr } from './messages.ts';

/** Обязательная проверка будущего набора: что она доказывает и откуда требование. */
export interface RequiredCheck {
  readonly name: string;
  readonly source: string;
}

const SOURCE = 'docs/04-architecture/design/sad.md';

/** Текст проверки - из каталога по коду, на языке процесса в момент чтения. */
const required = (name: Message, source: Message): RequiredCheck => ({
  get name() {
    return renderMessage(name);
  },
  get source() {
    return renderMessage(source);
  },
});

/**
 * Обязательные проверки каркасов - только то, что записано в SAD. Новая проверка сначала попадает в SAD или SRS как требование к контракту, потом сюда:
 * иначе будущий автор набора примет догадку за норму. Правила ядра (схему выбирает ядро, значения секретов не попадают в `config`, `state` и журнал) проверяются тестами ядра, а не набором поставщика.
 */

/** `cyborg.secret-source` 1, кратность many, поставщик выбирается по схеме ссылки (SAD, раздел «Секреты»). */
export const SECRET_SOURCE_REQUIRED_CHECKS: readonly RequiredCheck[] = [
  required(msg('skeletonSuite.resolve'), msg('skeletonSuite.sourceContract', { doc: SOURCE })),
  required(msg('skeletonSuite.scheme'), msg('skeletonSuite.sourceResolveSchemeStep', { doc: SOURCE })),
  required(msg('skeletonSuite.denied'), msg('skeletonSuite.sourceResolveRightStep', { doc: SOURCE })),
  required(msg('skeletonSuite.list'), msg('skeletonSuite.sourceContract', { doc: SOURCE })),
  required(msg('skeletonSuite.schemes'), msg('skeletonSuite.sourceContract', { doc: SOURCE })),
];

function skeleton(contract: string, provider: TestPlugin, checks: readonly RequiredCheck[]): void {
  const { id } = resolvePlugin(provider);
  void describe(tr('skeletonSuite.title', { contract, id }), () => {
    for (const check of checks) void test(`${check.name} [${check.source}]`, { todo: tr('skeletonSuite.pending') });
  });
}

/** Каркас набора для `cyborg.secret-source`: регистрирует обязательные проверки как `todo`, ничего не проверяя. Сами проверки появятся с типом контракта. */
export function secretSourceContractSuite(provider: TestPlugin): void {
  skeleton('cyborg.secret-source', provider, SECRET_SOURCE_REQUIRED_CHECKS);
}
