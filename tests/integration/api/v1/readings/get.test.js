import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /api/v1/readings", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch("http://localhost:3000/api/v1/readings");
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:reading"),
      );
    });
  });

  describe("Default user", () => {
    describe("Listing readings", () => {
      test("With no readings yet", async () => {
        const response = await fetch(
          "http://localhost:3000/api/v1/readings",
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(responseBody).toEqual([]);
      });

      test("With two readings, after the first case", async () => {
        const first = await orchestrator.requestReading();
        const second = await orchestrator.requestReading();

        const response = await fetch(
          "http://localhost:3000/api/v1/readings",
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");

        const responseBody = await response.json();

        expect(responseBody).toEqual([second, first]);
      });
    });
  });

  describe("User limited to some cities", () => {
    test("Sees the totals of its cities, and of the others only that they were read", async () => {
      const readingId = await seed.insertDoneReading({
        at: "2026-12-02T16:00:00Z",
        cities: [seed.CITY, { code: "20", name: "Cidade Beta" }],
        totals: [
          {
            city: "Cidade Alfa",
            development: "Residencial Alfa",
            status: "approved",
            count: 4,
          },
          {
            city: "Cidade Beta",
            development: "Jardim Delta",
            status: "approved",
            count: 2,
          },
          {
            city: "Cidade Beta",
            development: "Jardim Delta",
            status: "pending",
            count: 1,
          },
        ],
      });
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: ["20"],
      });

      const response = await fetch("http://localhost:3000/api/v1/readings", {
        headers: { cookie },
      });
      expect(response.status).toBe(200);

      const reading = (await response.json()).find(
        (candidate) => candidate.id === readingId,
      );

      expect(reading).toMatchObject({
        status: "done",
        contract_count: 3,
        totals: [
          {
            city: "Cidade Beta",
            development: "Jardim Delta",
            status: "approved",
            count: 2,
          },
          {
            city: "Cidade Beta",
            development: "Jardim Delta",
            status: "pending",
            count: 1,
          },
        ],
        cities: [
          {
            code: "10",
            developments: null,
            launch_date: null,
            name: null,
            status: "done",
            passes: 2,
            contract_count: null,
          },
          {
            code: "20",
            developments: [],
            name: "Cidade Beta",
            status: "done",
            passes: 2,
            contract_count: 3,
          },
        ],
      });

      const single = await fetch(
        `http://localhost:3000/api/v1/readings/${readingId}`,
        { headers: { cookie } },
      );
      expect(single.status).toBe(200);
      expect(await single.json()).toEqual(reading);
    });

    test("Of a hidden city, not even its launch date", async () => {
      const readingId = await seed.insertDoneReading({
        cities: [
          { ...seed.CITY, launchDate: "2026-12-01" },
          { code: "20", name: "Cidade Beta", launchDate: "2026-11-24" },
        ],
      });
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: ["20"],
      });

      const response = await fetch(
        `http://localhost:3000/api/v1/readings/${readingId}`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(200);

      const { cities } = await response.json();

      expect(cities.map((city) => city.launch_date)).toEqual([
        null,
        "2026-11-24",
      ]);
    });
  });

  describe("User who sees no city", () => {
    test("Gets neither the totals nor the chat counters, which cover every city", async () => {
      const readingId = await seed.insertDoneReading({
        totals: [
          {
            city: "Cidade Alfa",
            development: "Residencial Alfa",
            status: "pending",
            count: 3,
          },
        ],
        chat: { total: 3, read: 2, failed: 1, finished: true },
      });
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: [],
      });

      const response = await fetch(
        `http://localhost:3000/api/v1/readings/${readingId}`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(200);

      expect(await response.json()).toMatchObject({
        contract_count: 0,
        totals: [],
        chat_total: null,
        chat_read: null,
        chat_failed: null,
        unknown_statuses: null,
      });
    });
  });
});
