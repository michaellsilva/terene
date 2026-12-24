import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import distributionSeed from "#tests/distribution-seed.js";
import orchestrator from "#tests/orchestrator.js";

const { PAULA, ERICA } = distributionSeed;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  await distributionSeed.insert();
});

beforeEach(async () => {
  await database.query("TRUNCATE attendants_not_reviewing;");
});

async function patch(code, body, as = orchestrator.asAdministrator) {
  return fetch(
    `${orchestrator.origin}/api/v1/attendants/${code}`,
    await as({
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

async function marked() {
  const { rows } = await database.query(`
    SELECT attendants_not_reviewing.code::integer, attendants_not_reviewing.name, users.username
    FROM attendants_not_reviewing
    LEFT JOIN users ON users.id = attendants_not_reviewing.marked_by
    ORDER BY attendants_not_reviewing.code;
  `);
  return rows;
}

describe("PATCH /api/v1/attendants/[code]", () => {
  test("Anonymous user", async () => {
    const response = await fetch(
      `${orchestrator.origin}/api/v1/attendants/${PAULA.code}`,
      { method: "PATCH" },
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(
      orchestrator.forbidden("update:attendant"),
    );
  });

  test("Whoever hands out contracts without being an administrator", async () => {
    const response = await patch(
      PAULA.code,
      { reviewing: false },
      orchestrator.asDistributor,
    );
    expect(response.status).toBe(403);
    expect(await marked()).toEqual([]);
  });

  describe("Administrator", () => {
    test("Marks someone as not reviewing, for every city, and back", async () => {
      // A second press keeps the first one
      for (let press = 1; press <= 2; press++) {
        const response = await patch(ERICA.code, { reviewing: false });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ...ERICA, reviewing: false });
      }

      expect(await marked()).toEqual([{ ...ERICA, username: "administrador" }]);

      const preview = await fetch(
        `${orchestrator.origin}/api/v1/contract-distributions`,
        await orchestrator.asApprover(),
      );
      const { attendants } = await preview.json();
      expect(
        attendants.people.find(({ code }) => code === ERICA.code),
      ).toMatchObject({
        reviewing: false,
        cities: ["Cidade Alfa", "Cidade Gama"],
      });

      const back = await patch(ERICA.code, { reviewing: true });
      expect(back.status).toBe(200);
      expect(await back.json()).toEqual({ ...ERICA, reviewing: true });
      expect(await marked()).toEqual([]);
    });

    test("Without saying whether the person is reviewing", async () => {
      for (const body of [{}, { reviewing: "false" }]) {
        const response = await patch(PAULA.code, body);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          name: "ValidationError",
          message: "Diga em reviewing se a pessoa está conferindo.",
          action: 'Envie { "reviewing": false } ou { "reviewing": true }.',
          status_code: 400,
        });
      }
      expect(await marked()).toEqual([]);
    });

    test("A code that is in no list", async () => {
      for (const code of [999, "abc", "1e400"]) {
        const response = await patch(code, { reviewing: false });
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({
          name: "NotFoundError",
          message: "Assistente não encontrado.",
          action:
            "Confira o código: a pessoa precisa estar na lista de quem pode receber os contratos.",
          status_code: 404,
        });
      }
    });

    test("Someone of a city the account does not see", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        username: "administrabeta",
        features: authorization.features.privileged,
        cities: [distributionSeed.OTHER_CITY.code],
      });
      const response = await patch(
        PAULA.code,
        { reviewing: false },
        async (options) => ({
          ...options,
          headers: { ...options.headers, cookie },
        }),
      );
      expect(response.status).toBe(404);
      expect(await marked()).toEqual([]);
    });
  });
});
