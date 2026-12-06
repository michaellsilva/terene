import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /api/v1/sheet-syncs", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch("http://localhost:3000/api/v1/sheet-syncs");
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:sheet_sync"),
      );
    });
  });

  describe("Default user", () => {
    describe("Listing the comparisons with the spreadsheet", () => {
      test("With none yet", async () => {
        const response = await fetch(
          "http://localhost:3000/api/v1/sheet-syncs",
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");

        const responseBody = await response.json();

        expect(responseBody).toEqual([]);
      });

      test("Newest first", async () => {
        await database.query(
          "INSERT INTO sheet_syncs (mode, status, created_at) VALUES ('simulation', 'done', '2026-12-01T13:00:00Z'), ('write', 'failed', '2026-12-01T14:00:00Z');",
        );

        const response = await fetch(
          "http://localhost:3000/api/v1/sheet-syncs",
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(
          responseBody.map(({ mode, status, created_at }) => ({
            mode,
            status,
            created_at,
          })),
        ).toEqual([
          {
            mode: "write",
            status: "failed",
            created_at: "2026-12-01T14:00:00.000Z",
          },
          {
            mode: "simulation",
            status: "done",
            created_at: "2026-12-01T13:00:00.000Z",
          },
        ]);
      });
    });
  });
});
