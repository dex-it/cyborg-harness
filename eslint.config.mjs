import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

// Гейт ADR-CH-0020: в коде продукта нет литералов текста для человека, текст берётся из каталога сообщений по коду.
// Признак текста - кириллица: другого языка каталога нет. Каталоги и тесты не проверяются. Пакет, переведённый на каталог, добавляется в `GATED`.
const GATED = ['core/src/**/*.ts', 'core/elements/**/*.ts', 'electron/src/**/*.ts', 'testing/src/**/*.ts', 'tools/cyborg-plugin/src/**/*.ts', 'contracts/*.ts', 'contracts/scripts/**/*.ts'];
const CATALOGS = ['**/messages-ru.ts'];
const LITERAL_TEXT = 'Текст для человека - только из каталога сообщений: msg() или tr() (ADR-CH-0020).';
const textSelectors = ['Literal[value=/[А-Яа-яЁё]/]', 'Literal[regex.pattern=/[А-Яа-яЁё]/]', 'TemplateElement[value.raw=/[А-Яа-яЁё]/]'];

export default defineConfig(
  // Спайки ресёрча - архив замеров к документам, не код харнесса; запускаются один раз и не поддерживаются.
  { ignores: ['node_modules/', 'playground/dist/', 'core/dist/', 'contracts/dist/', 'testing/dist/', 'electron/dist/', 'tools/cyborg-plugin/dist/', 'templates/*/dist/', '.claude/', 'docs/research/spikes/', 'site/'] },
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  js.configs.recommended,
  {
    files: ['**/*.ts'],
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      eqeqeq: ['error', 'always'],
      'no-console': 'error',
      '@typescript-eslint/explicit-module-boundary-types': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: true }],
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-import-type-side-effects': 'error',
      '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      // Метод асинхронного контракта пишется async и без await: обещание видно в сигнатуре, а синхронный throw становится отказом промиса.
      '@typescript-eslint/require-await': 'off',
    },
  },
  {
    files: ['**/*.test.ts', 'core/test/**', 'tools/cyborg-plugin/test/**'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/no-empty-function': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
    },
  },
  {
    files: ['core/examples/run.ts', 'core/examples/scenarios.ts'],
    rules: { 'no-console': 'off', '@typescript-eslint/explicit-module-boundary-types': 'off' },
  },
  {
    files: GATED,
    ignores: CATALOGS,
    rules: { 'no-restricted-syntax': ['error', ...textSelectors.map((selector) => ({ selector, message: LITERAL_TEXT }))] },
  },
  {
    files: ['**/*.mjs'],
    languageOptions: { globals: { process: 'readonly', console: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', URL: 'readonly', fetch: 'readonly', WebSocket: 'readonly' } },
  },
);
