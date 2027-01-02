import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

// Lint is not typecheck: `tsc -b` already runs as its own script. These rules
// only catch mistakes the compiler accepts — unused bindings, unreachable
// branches, re-declared variables, stray debugger statements — so the script
// stays actionable instead of restating style preferences.
export default tseslint.config(
  { ignores: ['dist', 'node_modules', 'data', 'docs', 'server/server-bundle.cjs'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    files: ['server/**/*.ts', 'vite.config.ts'],
    languageOptions: { globals: globals.node },
  },
  {
    // data-core.ts and the other data-*.ts modules are one family behind the
    // './data' facade. Before the split their names were private to data.ts by
    // module scope; this keeps them private now that reaching them is an import
    // or a re-export. data-backup.ts is not part of the family and stays
    // importable. (A `regex` pattern would not do: it only covers imports, so a
    // re-export slipped through — scripts/lint-data-boundary.test.cjs.)
    files: ['server/**/*.ts', 'scripts/**/*.ts'],
    ignores: ['server/core/data*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{
          group: ['**/data-*', '!**/data-backup'],
          message: "Import from './data': data-core.ts and the other data-*.ts modules are private to it.",
        }],
      }],
    },
  },
  {
    // The store's internals (contexts, subscription, meta-echo, location-seed,
    // use-domain) were private to store/index.tsx by module scope before the
    // split. This keeps callers outside src/lib/store/ on the './store' facade
    // (and './store/types'), so nothing imports a context directly and splits
    // the provider tree. scripts/lint-store-boundary.test.cjs pins both sides.
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    ignores: ['src/lib/store/**'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{
          group: ['**/store/contexts', '**/store/subscription', '**/store/meta-echo', '**/store/location-seed', '**/store/use-domain'],
          message: "Import from '@/lib/store': the store's internal modules are private to it.",
        }],
      }],
    },
  },
  {
    // Build and release scripts under scripts/ are ESM run directly by Node.
    // Without Node globals every `process`/`console` read as undefined, which
    // kept this whole directory out of lint — including the release gates.
    files: ['scripts/**/*.mjs'],
    languageOptions: { globals: globals.node },
  },
  {
    // Browser specs and the configs that run them are Node-side files whose
    // page.evaluate callbacks are typed against the DOM, so both vocabularies
    // apply. They were in neither lint nor typecheck until 2026-12.
    files: ['e2e/**/*.ts', 'vitest.config.ts', 'playwright.config.ts'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  {
    rules: {
      // The codebase reads optional metadata with `any` in a handful of parser
      // boundaries; flagging those is noise, not a defect signal.
      '@typescript-eslint/no-explicit-any': 'off',
      // Unused parameters are often intentional (Express handlers keep the
      // signature); unused locals still fail.
      '@typescript-eslint/no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }],
    },
  },
  {
    // Node test files are plain scripts: some bindings exist only to describe a
    // scenario, and the harness is not shipped code.
    files: ['**/*.test.cjs', '**/*.test.mjs'],
    languageOptions: {
      sourceType: 'module',
      globals: { ...globals.node, URLSearchParams: 'readonly' },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': 'off',
      // Test files re-require modules Node also exposes as globals.
      'no-redeclare': 'off',
    },
  },
  {
    // Build/test harnesses are CommonJS runtimes under Node.
    files: ['**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: globals.node,
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-unused-expressions': 'off',
    },
  },
)
