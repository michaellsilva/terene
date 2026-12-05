import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /api/v1/readings/[id]", () => {
  describe("Anonymous user", () => {
    describe("Retrieving a reading", () => {
      test("That exists", async () => {
        const reading = await orchestrator.requestReading();

        const response = await fetch(
          `http://localhost:3000/api/v1/readings/${reading.id}`,
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");

        const responseBody = await response.json();

        expect(responseBody).toEqual(reading);
      });

      test("That does not exist", async () => {
        const response = await fetch(
          "http://localhost:3000/api/v1/readings/1c5f0a64-9a3e-4f6b-8f0e-3d1b2a4c5d6e",
        );
        expect(response.status).toBe(404);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          name: "NotFoundError",
          message: "Leitura não encontrada.",
          action: "Verifique se o id da leitura está certo.",
          status_code: 404,
        });
      });

      test("With an id that is not a UUID", async () => {
        const response = await fetch(
          "http://localhost:3000/api/v1/readings/not-an-id",
        );
        expect(response.status).toBe(404);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          name: "NotFoundError",
          message: "Leitura não encontrada.",
          action: "Verifique se o id da leitura está certo.",
          status_code: 404,
        });
      });
    });
  });
});
