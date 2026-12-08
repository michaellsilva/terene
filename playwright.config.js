import nextEnv from "@next/env";
import { defineConfig, devices } from "@playwright/test";

// The bot: a browser that uses the app as a person does, against `next dev` with the test database,
// Mailpit and the fake source system (tests/fake-source.js). Only the test setup: .env.test, never the
// .env.local that points to the real source system.
process.env.NODE_ENV = "test";
nextEnv.loadEnvConfig(process.cwd());

export default defineConfig({
  testDir: "tests/e2e",
  // One browser at a time: the journeys share the test database, the worker and the fake source's port
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  // Each journey is one test, step by step; next dev compiles each screen the first time it opens
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: "http://localhost:3000",
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "next dev --port 3000",
    url: "http://localhost:3000/api/v1/status",
    // Refuses a server already on the port, like the npm run dev one, which reads the real source system
    reuseExistingServer: false,
    timeout: 120_000,
    env: { NODE_ENV: "test" },
  },
});
