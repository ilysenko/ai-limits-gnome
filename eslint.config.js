// ESLint 9 flat config, run with `make lint`. Self-contained on purpose: no
// plugin or shared config to install, so `npx eslint` is all it needs.

const gjsGlobals = {
    // GJS / GNOME Shell runtime
    console: 'readonly',
    print: 'readonly',
    printerr: 'readonly',
    log: 'readonly',
    logError: 'readonly',
    imports: 'readonly',
    global: 'readonly',
    TextEncoder: 'readonly',
    TextDecoder: 'readonly',
    setTimeout: 'readonly',
    clearTimeout: 'readonly',
};

export default [
    {
        files: ['extension/**/*.js', 'tests/**/*.js'],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module',
            globals: gjsGlobals,
        },
        rules: {
            'no-undef': 'error',
            'no-unused-vars': ['error', {args: 'none', caughtErrors: 'none'}],
            'no-unreachable': 'error',
            'no-dupe-keys': 'error',
            'no-dupe-class-members': 'error',
            'no-duplicate-imports': 'error',
            'no-self-assign': 'error',
            'no-constant-condition': ['error', {checkLoops: false}],
            'no-async-promise-executor': 'error',
            'no-unsafe-finally': 'error',
            'no-fallthrough': 'error',
            'no-var': 'error',
            'prefer-const': 'error',
            'eqeqeq': ['error', 'always'],
            'curly': ['error', 'multi-or-nest', 'consistent'],
            'indent': ['error', 4, {SwitchCase: 1}],
            'semi': ['error', 'always'],
            'quotes': ['error', 'single', {avoidEscape: true, allowTemplateLiterals: true}],
        },
    },
];
