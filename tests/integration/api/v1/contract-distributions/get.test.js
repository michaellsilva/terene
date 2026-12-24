import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";
import distributionSeed from "#tests/distribution-seed.js";

const { PAULA, RAFAEL, ERICA, SILVIO, NEIDE, BRUNO, CARLA } = distributionSeed;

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

const UNKNOWN_CITY = {
  name: "ValidationError",
  message: "Escolha em cities só cidades com contratos na última leitura.",
  action: 'Envie, por exemplo, { "cities": ["Cidade"], "people": [501, 502] }.',
  status_code: 400,
};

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
    test("With a city no reading has seen", async () => {
      const response = await get([
        ["city", "Cidade Alfa"],
        ["city", "Cidade Zeta"],
      ]);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(UNKNOWN_CITY);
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
      expect(await response.json()).toEqual(UNKNOWN_CITY);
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

    test("With a development and not its city alone", async () => {
      for (const query of [
        [["development", "Residencial Alfa"]],
        [
          ["development", "Residencial Alfa"],
          ["city", "Cidade Alfa"],
          ["city", "Cidade Beta"],
        ],
      ]) {
        const response = await get(query);
        expect(response.status).toBe(400);
        expect((await response.json()).message).toBe(
          "Para distribuir os contratos de um empreendimento, escolha só a cidade dele.",
        );
      }
    });

    test("The city's contracts awaiting review, the oldest first, and who a distribution may give them to", async () => {
      const response = await get({ city: "Cidade Alfa" });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");

      const body = await response.json();
      expect(body).toEqual({
        cities: [
          {
            name: "Cidade Alfa",
            contracts: 4,
            attendants_read_at: expect.any(String),
          },
        ],
        development: null,
        contracts: [
          {
            source_code: 2,
            city: "Cidade Alfa",
            development: "Residencial Alfa",
            identifier: "QD 01 LT 02",
            block: "01",
            lot: "02",
            sent_at: "2026-12-01T13:00:00.000Z",
            returned_from: null,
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
              reviewing: true,
              limit: 2,
              teams: ["Equipe Alfa", "Equipe Geral"],
              cities: ["Cidade Alfa"],
              load: 0,
            },
            // In review with her in the two cities, however the list of contracts writes the name
            {
              ...PAULA,
              online: true,
              reviewing: true,
              limit: 3,
              teams: ["Equipe Alfa"],
              cities: ["Cidade Alfa"],
              load: 3,
            },
            {
              ...RAFAEL,
              online: true,
              reviewing: true,
              limit: null,
              teams: [],
              cities: ["Cidade Alfa"],
              load: 1,
            },
            // Offline: on the list, last, for the screen to say why they receive nothing
            {
              ...SILVIO,
              online: false,
              reviewing: true,
              limit: 4,
              teams: ["Equipe Alfa"],
              cities: ["Cidade Alfa"],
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

    test("Without a city, the contracts of every one with contracts awaiting, and each person once", async () => {
      const response = await get({});
      expect(response.status).toBe(200);

      const { cities, contracts, attendants } = await response.json();
      expect(cities.map(({ name, contracts: count }) => [name, count])).toEqual(
        [
          ["Cidade Alfa", 4],
          ["Cidade Beta", 1],
          ["Cidade Gama", 1],
        ],
      );
      // The oldest first, whatever the city
      expect(contracts.map((item) => [item.source_code, item.city])).toEqual([
        [2, "Cidade Alfa"],
        [10, "Cidade Beta"],
        [20, "Cidade Gama"],
        [3, "Cidade Alfa"],
        [1, "Cidade Alfa"],
        [4, "Cidade Alfa"],
      ]);
      expect(attendants.people.map((item) => [item.name, item.cities])).toEqual(
        [
          [BRUNO.name, ["Cidade Beta"]],
          [CARLA.name, ["Cidade Gama"]],
          [ERICA.name, ["Cidade Alfa", "Cidade Gama"]],
          [PAULA.name, ["Cidade Alfa"]],
          [RAFAEL.name, ["Cidade Alfa"]],
          [SILVIO.name, ["Cidade Alfa"]],
        ],
      );
      expect(
        attendants.people.find(({ code }) => code === ERICA.code),
      ).toMatchObject({
        limit: 2,
        teams: ["Equipe Alfa", "Equipe Geral", "Equipe Gama"],
      });
    });

    test("An account that sees one city counts each one's contracts in the others too, and only the number", async () => {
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

      const body = await response.json();
      // One of Paula's three is in Cidade Beta, and the source counts it against her limit
      expect(
        body.attendants.people.map(({ name, load }) => [name, load]),
      ).toEqual([
        [ERICA.name, 0],
        [PAULA.name, 3],
        [RAFAEL.name, 1],
        [SILVIO.name, 0],
      ]);
      expect(JSON.stringify(body)).not.toContain("Cidade Beta");

      // Nor does it see the other cities when it chooses none
      const every = await fetch(
        `${orchestrator.origin}/api/v1/contract-distributions`,
        { headers: { cookie } },
      );
      expect((await every.json()).cities.map(({ name }) => name)).toEqual([
        "Cidade Alfa",
      ]);
    });

    test("Two accounts with the same name count apart, by the code", async () => {
      const homonym = { code: 509, name: PAULA.name };
      await database.query({
        text: "INSERT INTO source_attendants (city_code, code, name, online, review_limit) VALUES ('10', $1, $2, true, 3);",
        values: [homonym.code, homonym.name],
      });
      // The three of the seed, one of them in Cidade Beta, with who has each one as the source says
      const give = (sourceCode, code) =>
        database.query({
          text: "UPDATE contracts SET reviewer_code = $2 WHERE source_code = $1;",
          values: [sourceCode, code],
        });
      await give(5, PAULA.code);
      await give(6, homonym.code);
      await give(9, homonym.code);

      const loads = async () => {
        const { attendants } = await (
          await get({ city: "Cidade Alfa" })
        ).json();
        return attendants.people
          .filter(({ name }) => name === PAULA.name)
          .map(({ code, load }) => [code, load]);
      };
      expect(await loads()).toEqual([
        [PAULA.code, 1],
        [homonym.code, 2],
      ]);

      // Saved before the codes were read: nobody knows whose it is, so it counts for both
      await give(5, null);
      expect(await loads()).toEqual([
        [PAULA.code, 1],
        [homonym.code, 3],
      ]);

      await database.query({
        text: "DELETE FROM source_attendants WHERE code = $1;",
        values: [homonym.code],
      });
      await database.query("UPDATE contracts SET reviewer_code = NULL;");
    });

    test("A contract being directed to someone already counts as theirs", async () => {
      const { id } = await orchestrator.requestContractAction(
        10,
        "assign",
        "awaiting",
        { assignee: BRUNO.code },
      );

      const { cities, attendants } = await (await get({})).json();
      expect(cities.map(({ name }) => name)).toEqual([
        "Cidade Alfa",
        "Cidade Gama",
      ]);
      expect(attendants.people.map(({ name }) => name)).not.toContain(
        BRUNO.name,
      );

      const beta = await (await get({ city: "Cidade Beta" })).json();
      expect(beta.contracts).toEqual([]);
      expect(beta.attendants.people).toEqual([
        expect.objectContaining({ ...BRUNO, load: 1 }),
      ]);

      await database.query({
        text: "DELETE FROM contract_actions WHERE id = $1;",
        values: [id],
      });
    });

    test("Who an administrator marked as not reviewing comes last, and who had a contract that came back", async () => {
      await database.query({
        text: "INSERT INTO attendants_not_reviewing (code, name) VALUES ($1, $2);",
        values: [ERICA.code, ERICA.name],
      });
      await database.query({
        text: "UPDATE contracts SET returned_from = $1, returned_from_code = $2 WHERE source_code = 3;",
        values: [RAFAEL.name, RAFAEL.code],
      });

      const { contracts, attendants } = await (
        await get({ city: "Cidade Alfa" })
      ).json();
      expect(
        attendants.people.map(({ name, online, reviewing }) => [
          name,
          online,
          reviewing,
        ]),
      ).toEqual([
        [PAULA.name, true, true],
        [RAFAEL.name, true, true],
        [ERICA.name, true, false],
        [SILVIO.name, false, true],
      ]);
      expect(
        contracts.map((item) => [item.source_code, item.returned_from]),
      ).toEqual([
        [2, null],
        [3, { code: RAFAEL.code, name: RAFAEL.name }],
        [1, null],
        [4, null],
      ]);
    });

    test("A city whose list of attendants was never read", async () => {
      await database.query(
        "DELETE FROM source_attendants WHERE city_code = '20';",
      );

      const response = await get({ city: "Cidade Beta" });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        cities: [
          { name: "Cidade Beta", contracts: 1, attendants_read_at: null },
        ],
        contracts: [expect.objectContaining({ source_code: 10 })],
        attendants: null,
        active: null,
      });
    });
  });
});
