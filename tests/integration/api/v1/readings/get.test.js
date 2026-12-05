import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /api/v1/readings", () => {
  describe("Anonymous user", () => {
    describe("Listing readings", () => {
      test("With no readings yet", async () => {
        const response = await fetch("http://localhost:3000/api/v1/readings");
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(responseBody).toEqual([]);
      });

      test("With two readings, after the first case", async () => {
        const first = await orchestrator.requestReading();
        const second = await orchestrator.requestReading();

        const response = await fetch("http://localhost:3000/api/v1/readings");
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");

        const responseBody = await response.json();

        expect(responseBody).toEqual([second, first]);
      });
    });
  });
});
