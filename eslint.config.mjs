import { fileURLToPath } from "node:url";
import js from "@eslint/js";
import { defineConfig, globalIgnores, includeIgnoreFile } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import prettier from "eslint-config-prettier/flat";
import playwright from "eslint-plugin-playwright";
import vitest from "@vitest/eslint-plugin";

const gitignorePath = fileURLToPath(new URL(".gitignore", import.meta.url));

export default defineConfig([
  // Same ignores as git (Prettier and secretlint already read .gitignore)
  includeIgnoreFile(gitignorePath, "Imported .gitignore patterns"),
  // The rules ESLint marks as recommended, set up as its docs do, on every file it lints by default
  {
    files: ["**/*.{js,mjs,cjs}"],
    plugins: { js },
    extends: ["js/recommended"],
  },
  ...nextVitals,
  // The integration tests, with Vitest and its globals (vitest.config.js)
  {
    files: ["tests/**/*.js"],
    ignores: ["tests/e2e/**"],
    plugins: { vitest },
    rules: {
      ...vitest.configs.recommended.rules,
      // Integration tests only: a real database, a real server and a real fetch, never a mock
      "vitest/no-restricted-vi-methods": [
        "error",
        Object.fromEntries(
          [
            "mock",
            "doMock",
            "importMock",
            "mockObject",
            "mocked",
            "fn",
            "spyOn",
            "when",
            "stubGlobal",
            "stubEnv",
          ].map((method) => [
            method,
            "No mocks here: write an integration test (AGENTS.md).",
          ]),
        ),
      ],
    },
    languageOptions: { globals: vitest.environments.env.globals },
  },
  // The bot's journeys, in a browser with Playwright
  {
    files: ["tests/e2e/**/*.js"],
    ...playwright.configs["flat/recommended"],
  },
  // Must stay after every other config: it turns off the rules that conflict with Prettier
  prettier,
  globalIgnores([".next/**", "out/**", "build/**", "next-env.d.ts"]),
]);
