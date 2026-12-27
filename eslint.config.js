import globals from 'globals';

// Correctness only, no style rules. no-undef is the one that matters: a typo'd or missing variable
// (like `noPing`) parses fine, passes `node --check`, and only throws when that line runs in production.
export default [
  { ignores: ['node_modules/**', 'data/**', '**/.wrangler/**'] },
  { files: ['deploy/mac/view.js'], languageOptions: { globals: { ...globals.browser } } },
  { files: ['deploy/live-worker/worker.js'], languageOptions: { globals: { ...globals.serviceworker, WebSocketPair: 'readonly' } } },
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.node } },
    rules: {
      'no-undef': 'error',
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-duplicate-case': 'error',
      'no-const-assign': 'error',
      'no-import-assign': 'error',
      'no-func-assign': 'error',
      'no-self-assign': 'error',
      'no-unreachable': 'error',
      'no-unsafe-finally': 'error',
      'no-unsafe-negation': 'error',
      'use-isnan': 'error',
      'valid-typeof': 'error',
      'no-obj-calls': 'error',
      'getter-return': 'error',
      'no-setter-return': 'error',
      'no-async-promise-executor': 'error',
      'no-compare-neg-zero': 'error',
      'no-unused-private-class-members': 'error',
    },
  },
];
