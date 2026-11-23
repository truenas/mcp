import js from '@eslint/js';
import truenas from '@truenas/eslint-rules';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/', 'coverage/', 'node_modules/'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    plugins: { truenas },
    rules: { 'truenas/max-comment-lines': ['error', 20] },
  },
);
