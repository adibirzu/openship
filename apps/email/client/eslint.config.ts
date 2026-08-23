import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

const reactHooksRecommended = reactHooks.configs['recommended-latest'];

// The vendored Zero client re-exported `@zero/eslint-config`, a package that has
// never existed in this repo, so `eslint .` aborted before linting anything.
// This config keeps the same entry point and the same intent (React Hooks
// correctness), wired to the TypeScript parser so ESLint can actually read the
// client's `.ts`/`.tsx` sources.
export default [
  {
    ignores: ['.react-router/**', '.wrangler/**', 'build/**', 'public/**'],
  },
  {
    ...reactHooksRecommended,
    files: ['**/*.{ts,tsx,js,jsx}'],
    plugins: {
      ...reactHooksRecommended.plugins,
      // Registered so the pre-existing `@typescript-eslint/...` disable
      // directives in the vendored sources resolve. No rules from it are on.
      '@typescript-eslint': tseslint.plugin,
    },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
    },
  },
];
