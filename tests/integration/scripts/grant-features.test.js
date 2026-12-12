import { execFile } from "node:child_process";
import { promisify } from "node:util";
import authorization from "#models/authorization.js";
import user from "#models/user.js";
import orchestrator from "#tests/orchestrator.js";

const execFileAsync = promisify(execFile);

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

// Runs `npm run users:grant -- ...args` and returns how it ended
async function grant(...args) {
  try {
    // process.env carries the settings of this file's lane (tests/lane-env.js)
    const { stdout } = await execFileAsync(
      process.execPath,
      ["infra/scripts/grant-features.js", ...args],
      { env: process.env },
    );
    return { code: 0, output: stdout.trim() };
  } catch (error) {
    return { code: error.code, output: error.stderr.trim() };
  }
}

async function featuresOf(username) {
  return (await user.findOneByUsername(username)).features;
}

describe("npm run users:grant", () => {
  describe("Giving the administrator features", () => {
    test("All of them to an activated account", async () => {
      await orchestrator.activateUser(
        await orchestrator.createUser({ username: "vira.admin" }),
      );

      const result = await grant("vira.admin");

      expect(result).toEqual({
        code: 0,
        output: `Dadas a vira.admin: ${authorization.features.privileged.join(", ")}`,
      });
      expect(await featuresOf("vira.admin")).toEqual(
        [
          ...authorization.features.activated,
          ...authorization.features.privileged,
        ].toSorted(),
      );
    });

    test("Only the one asked for, twice without repeating it", async () => {
      await orchestrator.activateUser(
        await orchestrator.createUser({ username: "so.migrations" }),
      );

      await grant("so.migrations", "--feature", "read:migration");
      const result = await grant(
        "so.migrations",
        "--feature",
        "read:migration",
      );

      expect(result.code).toBe(0);

      const features = await featuresOf("so.migrations");
      expect(features.filter((f) => f === "read:migration")).toHaveLength(1);
      expect(features).not.toContain("create:migration");
    });

    test("Changing contracts in the source system only when asked for by name", async () => {
      await orchestrator.activateUser(
        await orchestrator.createUser({ username: "aprova.contratos" }),
      );

      await grant("aprova.contratos");
      expect(await featuresOf("aprova.contratos")).not.toContain(
        "create:contract_action",
      );

      const result = await grant(
        "aprova.contratos",
        "--feature",
        "create:contract_action",
      );

      expect(result).toEqual({
        code: 0,
        output: "Dadas a aprova.contratos: create:contract_action",
      });
      expect(await featuresOf("aprova.contratos")).toContain(
        "create:contract_action",
      );

      await grant("aprova.contratos", "--revoke");
      expect(await featuresOf("aprova.contratos")).toContain(
        "create:contract_action",
      );
    });

    test("Taking them back with --revoke", async () => {
      await orchestrator.activateUser(
        await orchestrator.createUser({ username: "deixa.admin" }),
      );
      await grant("deixa.admin");

      const result = await grant("deixa.admin", "--revoke");

      expect(result).toEqual({
        code: 0,
        output: `Retiradas de deixa.admin: ${authorization.features.privileged.join(", ")}`,
      });
      expect(await featuresOf("deixa.admin")).toEqual(
        authorization.features.activated.toSorted(),
      );
    });
  });

  describe("Refusing", () => {
    test("Without a username", async () => {
      expect(await grant()).toEqual({
        code: 1,
        output: "Informe um nome de usuário: npm run users:grant -- <username>",
      });
    });

    test("A username that does not exist", async () => {
      expect(await grant("ninguem")).toEqual({
        code: 1,
        output: "O nome de usuário informado não foi encontrado.",
      });
    });

    test("An account that was not activated", async () => {
      await orchestrator.createUser({ username: "nao.ativou" });

      expect(await grant("nao.ativou")).toEqual({
        code: 1,
        output:
          "nao.ativou ainda não ativou a conta. Peça para clicar no link do email de ativação.",
      });
      expect(await featuresOf("nao.ativou")).toEqual(["read:activation_token"]);
    });

    test("A feature that is not an administrator's", async () => {
      await orchestrator.activateUser(
        await orchestrator.createUser({ username: "quer.demais" }),
      );

      expect(await grant("quer.demais", "--feature", "create:user")).toEqual({
        code: 1,
        output: `Permissão desconhecida: create:user. Use uma destas: ${[...authorization.features.privileged, ...authorization.features.write].join(", ")}.`,
      });
    });
  });
});
