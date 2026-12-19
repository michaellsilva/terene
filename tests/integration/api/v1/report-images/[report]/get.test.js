import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function getImage(path, as = orchestrator.asOperator) {
  return fetch(
    `${orchestrator.origin}/api/v1/report-images/${path}`,
    await as(),
  );
}

// The width and height a PNG file declares in its first chunk (IHDR)
function sizeOf(png) {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

describe("GET /api/v1/report-images/[report]", () => {
  describe("Anonymous user", () => {
    test("Is refused", async () => {
      const response = await getImage("summary", async () => ({}));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:contract"),
      );
    });
  });

  describe("Default user", () => {
    test("With no finished reading", async () => {
      const response = await getImage("pendencies");
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        name: "NotFoundError",
        message: "Ainda não há leitura concluída para montar o relatório.",
        action: "Espere a leitura da madrugada ou peça uma leitura.",
        status_code: 404,
      });
    });

    describe("With the contracts of a reading", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-05T18:00:00Z",
        });
        await seed.insertContracts(readingId, [
          [
            1,
            "Residencial Alfa",
            "QD 1 LT 1",
            "Ana Corretora",
            "Lia Atendente",
            "approved",
          ],
          [
            2,
            "Residencial Alfa",
            "QD 1 LT 2",
            "Ana Corretora",
            "Lia Atendente",
            "pending",
            null,
            {
              items: [
                {
                  kind: "missing",
                  text: "Comprovante de endereço",
                  from: "automatic",
                  at: "2026-12-03T12:00:00.000Z",
                },
              ],
            },
          ],
        ]);
      });

      test.each([
        ["summary", "relatorio-cidade-alfa-05-12-2026.png"],
        ["summary?day=2026-12-01", "relatorio-cidade-alfa-05-12-2026.png"],
        ["pendencies", "pendencias-cidade-alfa-05-12-2026.png"],
        ["signatures", "assinaturas-cidade-alfa-05-12-2026.png"],
      ])("Draws %s as a 1080x1350 image", async (path, fileName) => {
        const response = await getImage(
          `${path}${path.includes("?") ? "&" : "?"}city=Cidade+Alfa`,
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("image/png");
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("content-disposition")).toBe(
          `attachment; filename="${fileName}"`,
        );

        const png = Buffer.from(await response.arrayBuffer());

        expect(png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
        expect(sizeOf(png)).toEqual({ width: 1080, height: 1350 });
      });

      test("Draws the brokers in place of the attendants for an account that may not see them", async () => {
        // A new account starts without "Vê atendentes"
        const { cookie } = await orchestrator.createAuthenticatedUser();
        const path = "summary?day=2026-12-01&city=Cidade+Alfa";

        const withReviewers = await getImage(path);
        const withoutReviewers = await getImage(path, async () => ({
          headers: { cookie },
        }));
        expect(withReviewers.status).toBe(200);
        expect(withoutReviewers.status).toBe(200);

        const first = Buffer.from(await withReviewers.arrayBuffer());
        const second = Buffer.from(await withoutReviewers.arrayBuffer());

        expect(sizeOf(second)).toEqual({ width: 1080, height: 1350 });
        expect(second.equals(first)).toBe(false);
      });

      test("Puts the approved ones without signatures in the summary once the signatures are checked", async () => {
        const allDays = "summary?city=Cidade+Alfa";
        const oneDay = "summary?day=2026-12-01&city=Cidade+Alfa";
        const pngOf = async (path) =>
          Buffer.from(await (await getImage(path)).arrayBuffer());

        const allDaysBefore = await pngOf(allDays);
        const oneDayBefore = await pngOf(oneDay);

        await database.query(`
          INSERT INTO signature_sweeps (status, created_at, started_at, finished_at, reading_finished_at)
          VALUES (
            'done', '2026-12-05T18:10:00Z', '2026-12-05T18:10:00Z', '2026-12-05T18:40:00Z',
            '2026-12-05T18:00:00Z'
          );
        `);

        const allDaysAfter = await pngOf(allDays);
        const oneDayAfter = await pngOf(oneDay);

        expect(sizeOf(allDaysAfter)).toEqual({ width: 1080, height: 1350 });
        expect(allDaysAfter.equals(allDaysBefore)).toBe(false);
        // The signatures are not of one sending day: that image stays as it was
        expect(oneDayAfter.equals(oneDayBefore)).toBe(true);
      });

      test("Names the file after all the cities when none is chosen", async () => {
        const response = await getImage("pendencies");
        expect(response.status).toBe(200);
        expect(response.headers.get("content-disposition")).toBe(
          'attachment; filename="pendencias-todas-as-cidades-05-12-2026.png"',
        );
      });

      test("With a report that does not exist", async () => {
        const response = await getImage("whatever");
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({
          name: "NotFoundError",
          message: "Este relatório não existe.",
          action: 'Peça "summary", "pendencies" ou "signatures".',
          status_code: 404,
        });
      });
    });
  });
});
