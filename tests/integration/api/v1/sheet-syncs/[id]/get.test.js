import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

const notFound = {
  name: "NotFoundError",
  message: "Comparação com a planilha não encontrada.",
  action: "Verifique se o id está certo.",
  status_code: 404,
};

describe("GET /api/v1/sheet-syncs/[id]", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch(
        "http://localhost:3000/api/v1/sheet-syncs/6f1c8a52-2b0d-4c51-9a3e-0d5f1e2b7c44",
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:sheet_sync"),
      );
    });
  });

  describe("Default user", () => {
    describe("Following a comparison with the spreadsheet", () => {
      test("That exists", async () => {
        const inserted = await database.query(
          "INSERT INTO sheet_syncs (mode, status, started_at) VALUES ('simulation', 'running', now()) RETURNING id;",
        );
        const [{ id }] = inserted.rows;

        const response = await fetch(
          `http://localhost:3000/api/v1/sheet-syncs/${id}`,
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");

        const responseBody = await response.json();

        expect(responseBody.id).toBe(id);
        expect(responseBody.mode).toBe("simulation");
        expect(responseBody.status).toBe("running");
        expect(Date.parse(responseBody.started_at)).not.toBeNaN();
      });

      test("That does not exist", async () => {
        const response = await fetch(
          "http://localhost:3000/api/v1/sheet-syncs/7c1f2f5e-8f0a-4c3e-9b1d-2a6f0e9d4b11",
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(404);

        const responseBody = await response.json();

        expect(responseBody).toEqual(notFound);
      });

      test("With an id that is not a UUID", async () => {
        const response = await fetch(
          "http://localhost:3000/api/v1/sheet-syncs/latest",
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(404);

        const responseBody = await response.json();

        expect(responseBody).toEqual(notFound);
      });
    });
  });
});
