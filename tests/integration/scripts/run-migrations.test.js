import { execFile } from "node:child_process";
import { promisify } from "node:util";
import orchestrator from "#tests/orchestrator.js";

const execFileAsync = promisify(execFile);
// Nothing listens on port 1: a connection there fails at once
const NOWHERE = "postgres://127.0.0.1:1/nowhere";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
});

// Runs `npm run migrations:up` with these variables in place of the test ones
async function migrate(variables) {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["infra/scripts/run-migrations.js"],
      { env: { ...process.env, ...variables } },
    );
    return { code: 0, output: stdout.trim() };
  } catch (error) {
    return { code: error.code, output: `${error.stdout}${error.stderr}` };
  }
}

describe("npm run migrations:up", () => {
  describe("With a pooled DATABASE_URL and a direct DATABASE_URL_UNPOOLED, as Neon gives them", () => {
    test("Runs the migrations on the direct connection", async () => {
      const result = await migrate({
        DATABASE_URL: NOWHERE,
        DATABASE_URL_UNPOOLED: process.env.DATABASE_URL,
      });

      expect(result.code).toBe(0);
      expect(result.output).toMatch(/^Migrated: \d+_create-/m);
    });
  });

  describe("With only DATABASE_URL", () => {
    test("Runs them there, as in development", async () => {
      const result = await migrate({ DATABASE_URL_UNPOOLED: "" });

      expect(result).toEqual({ code: 0, output: "No pending migrations." });
    });

    test("Fails when it does not answer", async () => {
      const result = await migrate({
        DATABASE_URL: NOWHERE,
        DATABASE_URL_UNPOOLED: "",
      });

      expect(result.code).toBe(1);
      expect(result.output).toContain("Erro na conexão com o Banco de Dados.");
    });
  });
});
