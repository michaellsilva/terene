import { fileURLToPath } from "node:url";
import js from "@eslint/js";
import { defineConfig, globalIgnores, includeIgnoreFile } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import prettier from "eslint-config-prettier/flat";
import jest from "eslint-plugin-jest";

const gitignorePath = fileURLToPath(new URL(".gitignore", import.meta.url));

export default defineConfig([
  // Same ignores as git (Prettier and secretlint already read .gitignore)
  includeIgnoreFile(gitignorePath, "Imported .gitignore patterns"),
  js.configs.recommended,
  ...nextVitals,
  {
    files: ["tests/**/*.js"],
    ...jest.configs["flat/recommended"],
  },
  // Must stay after every other config: it turns off the rules that conflict with Prettier
  prettier,
  globalIgnores([".next/**", "out/**", "build/**", "next-env.d.ts"]),
]);
