// https://docs.expo.dev/guides/using-eslint/
//
// Expo's flat config minus its TypeScript layer. This app is JavaScript only, and `eslint-config-expo/flat` loads
// @typescript-eslint, which in turn requires the `typescript` package (not installed). The Expo core, React and Expo
// rules below are the same ones `eslint-config-expo/flat` applies to JavaScript files.
const { defineConfig } = require('eslint/config');
const globals = require('globals');
const core = require('eslint-config-expo/flat/utils/core.js');
const react = require('eslint-config-expo/flat/utils/react.js');
const expo = require('eslint-config-expo/flat/utils/expo.js');
const { jsExtensions } = require('eslint-config-expo/flat/utils/extensions.js');

// JavaScript extensions, each also with the platform variants Metro resolves (phoneAuth.web.js, phoneAuth.native.js ...), without .ts / .tsx.
// Listing .ts here would make the import rules try to parse the TypeScript sources inside packages (expo-router, expo-file-system ...).
const extensions = ['.android', '.ios', '.web', '.native', ''].flatMap((platform) => jsExtensions.map((ext) => platform + ext));

// Globals for the Jest unit tests (src/lib/__tests__, run in the node test environment).
const testGlobals = Object.fromEntries(
  [
    // Jest
    'describe', 'it', 'test', 'expect', 'jest', 'beforeAll', 'beforeEach', 'afterAll', 'afterEach',
    // Node (CommonJS)
    '__dirname', '__filename',
  ].map((name) => [name, 'readonly'])
);

module.exports = defineConfig([
  ...core,
  ...react,
  ...expo,
  {
    settings: {
      'import/extensions': extensions,
      // core.js also lists the `typescript` import resolver; JavaScript only needs the node resolver.
      'import/resolver': { node: { extensions } },
    },
    languageOptions: {
      globals: {
        ...globals.browser,
        __DEV__: 'readonly',
        ErrorUtils: false,
        FormData: false,
        XMLHttpRequest: false,
        alert: false,
        cancelAnimationFrame: false,
        cancelIdleCallback: false,
        clearImmediate: false,
        fetch: false,
        navigator: false,
        process: false,
        requestAnimationFrame: false,
        requestIdleCallback: false,
        setImmediate: false,
        window: false,
        'shared-node-browser': true,
      },
    },
  },
  {
    files: ['src/lib/__tests__/**/*.js'],
    languageOptions: { globals: testGlobals },
    // Many tests also declare their globals with a /* global ... */ comment; don't flag that as a redeclaration.
    rules: { 'no-redeclare': ['warn', { builtinGlobals: false }] },
  },
  {
    ignores: ['dist/*'],
  },
]);
