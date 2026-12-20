import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";
import distributionSeed from "#tests/distribution-seed.js";

const { PAULA, RAFAEL, ERICA, SILVIO, NEIDE } = distributionSeed;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  await distributionSeed.insert();
});

async function get(query, as = orchestrator.asApprover) {
  return fetch(
    `${orchestrator.origin}/api/v1/contract-distributions?${new URLSearchParams(query)}`,
    await as(),
  );
}

describe("GET /api/v1/contract-distributions", () => {
  describe("Without the permissions", () => {
    test("Anonymous user", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-distributions?city=Cidade+Alfa`,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:contract_action"),
      );
    });

    test("A user who may search but not change contracts", async () => {
      const response = await get(
        { city: "Cidade Alfa" },
        orchestrator.asOperator,
      );
      expect(response.status).toBe(403);
    });

    test("A user who may change contracts but does not see the attendants", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        username: "sematendentes",
        features: authorization.features.write,
      });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-distributions?city=Cidade+Alfa`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        name: "ForbiddenError",
        message:
          "Sua conta não vê os atendentes, então não pode distribuir os contratos.",
        action: 'Peça a um administrador a permissão "Vê atendentes".',
        status_code: 403,
      });
    });
  });

  describe("User who may change contracts and sees the attendants", () => {
    test("Without a city", async () => {
      const response = await get({});
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        name: "ValidationError",
        message: "Escolha em city uma cidade com contratos na última leitura.",
        action: "A distribuição é de uma cidade de cada vez.",
        status_code: 400,
      });
    });

    test("With a city no reading has seen", async () => {
      const response = await get({ city: "Cidade Zeta" });
      expect(response.status).toBe(400);
    });

    test("With a city the account does not see", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        username: "distribuibeta",
        features: [
          ...authorization.features.write,
          ...authorization.features.reviewer,
        ],
        cities: [distributionSeed.OTHER_CITY.code],
      });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-distributions?city=Cidade+Alfa`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(400);
      expect((await response.json()).message).toBe(
        "Escolha em city uma cidade com contratos na última leitura.",
      );
    });

    test("With a development the city does not have", async () => {
      const response = await get({
        city: "Cidade Alfa",
        development: "Residencial Beta",
      });
      expect(response.status).toBe(400);
      expect((await response.json()).message).toBe(
        "O empreendimento em development não tem contratos nesta cidade.",
      );
    });

    test("The city's contracts awaiting review, the oldest first, and who a distribution may give them to", async () => {
      const response = await get({ city: "Cidade Alfa" });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");

      const body = await response.json();
      expect(body).toEqual({
        city: "Cidade Alfa",
        development: null,
        contracts: [
          {
            source_code: 2,
            development: "Residencial Alfa",
            identifier: "QD 01 LT 02",
            block: "01",
            lot: "02",
            sent_at: "2026-12-01T13:00:00.000Z",
          },
          expect.objectContaining({ source_code: 3 }),
          expect.objectContaining({ source_code: 1 }),
          expect.objectContaining({
            source_code: 4,
            development: "Residencial Gama",
          }),
        ],
        attendants: {
          read_at: expect.any(String),
          people: [
            // The contract with a pendency is not in review
            {
              ...ERICA,
              online: true,
              limit: 2,
              teams: ["Equipe Alfa", "Equipe Geral"],
              load: 0,
            },
            // In review with her in the two cities, however the list of contracts writes the name
            {
              ...PAULA,
              online: true,
              limit: 3,
              teams: ["Equipe Alfa"],
              load: 3,
            },
            { ...RAFAEL, online: true, limit: null, teams: [], load: 1 },
            // Offline: on the list, last, for the screen to say why they receive nothing
            {
              ...SILVIO,
              online: false,
              limit: 4,
              teams: ["Equipe Alfa"],
              load: 0,
            },
          ],
        },
        active: null,
      });
      expect(JSON.stringify(body)).not.toContain("Cliente Secreto");
      // Whoever the worker's settings leave out of every distribution is not on the list
      expect(JSON.stringify(body)).not.toContain(NEIDE.name);
    });

    test("Only the contracts of the development chosen", async () => {
      const response = await get({
        city: "Cidade Alfa",
        development: "Residencial Gama",
      });
      expect(response.status).toBe(200);

      const body = await response.json();
      expect(body.development).toBe("Residencial Gama");
      expect(body.contracts.map((item) => item.source_code)).toEqual([4]);
    });

    test("An account that sees one city counts only its contracts in review", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        username: "distribuialfa",
        features: [
          ...authorization.features.write,
          ...authorization.features.reviewer,
        ],
        cities: [seed.CITY.code],
      });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-distributions?city=Cidade+Alfa`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(200);

      const { attendants } = await response.json();
      expect(attendants.people.map(({ name, load }) => [name, load])).toEqual([
        [ERICA.name, 0],
        [PAULA.name, 2],
        [RAFAEL.name, 1],
        [SILVIO.name, 0],
      ]);
    });

    test("A city whose list of attendants was never read", async () => {
      await database.query(
        "DELETE FROM source_attendants WHERE city_code = '20';",
      );

      const response = await get({ city: "Cidade Beta" });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        city: "Cidade Beta",
        contracts: [expect.objectContaining({ source_code: 10 })],
        attendants: null,
        active: null,
      });
    });
  });
});
