// https://docs.expo.dev/guides/using-eslint/
const { defineConfig } = require('eslint/config');
const expoConfig = require("eslint-config-expo/flat");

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
  expoConfig,
  {
    files: ["**/__tests__/**/*.js", "**/*.test.js"],
    languageOptions: { globals: testGlobals },
    // Many tests also declare their globals with a /* global ... */ comment; don't flag that as a redeclaration.
    rules: { "no-redeclare": ["warn", { builtinGlobals: false }] },
  },
  {
    ignores: ["dist/*"],
  }
]);
