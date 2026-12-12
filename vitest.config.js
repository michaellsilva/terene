import { globSync, readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

// NODE_ENV=test before the .env files load: .env.test, never .env.local, so the tests never reach the
// real source system nor the development database
process.env.NODE_ENV = "test";
await import("./infra/env.js");
const { lanes } = await import("./tests/lanes.js");

// The files that stop the Postgres container, which every lane shares: they run after the others, alone
const ALONE = globSync("tests/integration/**/*.test.js")
  .filter((file) => readFileSync(file, "utf8").includes("stopDatabase("))
  // As globs: a folder such as [id] would be read as a set of letters
  .map((file) => file.replaceAll(/[[\]{}()*?!]/g, "\\$&"));

export default defineConfig({
  test: {
    // describe, test, expect and the hooks without an import in each file
    globals: true,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // A test that checks nothing fails, instead of passing without saying anything
    expect: { requireAssertions: true },
    // Each worker is a lane: up to three test files at a time, each with its own database, web server,
    // fake source system and email server (tests/lanes.js)
    maxWorkers: lanes(),
    globalSetup: ["tests/global-setup.js"],
    setupFiles: ["tests/lane-env.js"],
    projects: [
      {
        extends: true,
        test: {
          name: "lanes",
          include: ["tests/integration/**/*.test.js"],
          exclude: ALONE,
        },
      },
      {
        extends: true,
        test: {
          name: "alone",
          include: ALONE,
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
