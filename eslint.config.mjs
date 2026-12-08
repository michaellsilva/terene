import { fileURLToPath } from "node:url";
import js from "@eslint/js";
import { defineConfig, globalIgnores, includeIgnoreFile } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import prettier from "eslint-config-prettier/flat";
import jest from "eslint-plugin-jest";
import playwright from "eslint-plugin-playwright";

const gitignorePath = fileURLToPath(new URL(".gitignore", import.meta.url));

export default defineConfig([
  // Same ignores as git (Prettier and secretlint already read .gitignore)
  includeIgnoreFile(gitignorePath, "Imported .gitignore patterns"),
  js.configs.recommended,
  ...nextVitals,
  {
    files: ["tests/**/*.js"],
    ignores: ["tests/e2e/**"],
    ...jest.configs["flat/recommended"],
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
