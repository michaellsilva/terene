import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function get(query = {}) {
  return fetch(
    `${orchestrator.origin}/api/v1/contracts?${new URLSearchParams(query)}`,
    await orchestrator.asOperator(),
  );
}

async function getList(query) {
  const response = await get(query);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}

const codes = (body) => body.contracts.map((contract) => contract.source_code);

// What a reading saw in the chat of contract 5
const PENDENCY = {
  items: [
    {
      kind: "missing",
      text: "Proof of address",
      from: "automatic",
      at: "2026-12-01T14:00:00.000Z",
    },
    {
      kind: "signature",
      role: "buyer",
      from: "automatic",
      at: "2026-12-01T14:00:00.000Z",
    },
    {
      kind: "request",
      field: "Address › Postal code",
      status: "in_progress",
      from: "admin",
      at: "2026-12-01T15:00:00.000Z",
    },
  ],
  automatic: { at: "2026-12-01T14:00:00.000Z", clear: false },
  last_message: { from: "broker", at: "2026-12-01T15:10:00.000Z" },
};

describe("GET /api/v1/contracts", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch(`${orchestrator.origin}/api/v1/contracts`);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:contract"),
      );
    });
  });

  describe("Default user", () => {
    test("With no finished reading", async () => {
      const body = await getList();

      expect(body).toEqual({
        latestReading: null,
        latestSweep: null,
        latestDoneSweep: null,
        cities: [],
        city: null,
        developments: [],
        development: null,
        status: "approved",
        signature: "pending",
        integration: "all",
        status_counts: {},
        signature_counts: {
          pending: 0,
          broker: 0,
          buyer: 0,
          company: 0,
          signed: 0,
          unchecked: 0,
          all: 0,
        },
        integration_counts: {
          all: 0,
          missing: 0,
          integrated: 0,
          unchecked: 0,
        },
        review_queue: null,
        contracts: [],
      });
    });

    describe("With the contracts of a reading", () => {
      let readingId;

      beforeAll(async () => {
        readingId = await seed.insertDoneReading({
          at: "2026-12-01T16:00:00Z",
        });
        await seed.insertContracts(readingId, [
          [
            1,
            "Residencial Alfa",
            "QD 10 LT 1",
            "Ana Corretora",
            "Bia Atendente",
            "approved",
            "missing_broker",
          ],
          [
            2,
            "Residencial Alfa",
            "QD 9 LT 12",
            "Caio Corretor",
            "Bia Atendente",
            "approved",
            "company_only",
          ],
          [
            3,
            "Residencial Alfa",
            "QD 9 LT 2",
            "Ana Corretora",
            null,
            "approved",
            "not_sent",
          ],
          [
            4,
            "Residencial Alfa",
            "CASA 7",
            "Ana Corretora",
            "Bia Atendente",
            "approved",
            "missing_buyer",
          ],
          [
            5,
            "Residencial Alfa",
            "QD 1 LT 1",
            "Caio Corretor",
            "Bia Atendente",
            "pending",
            null,
            PENDENCY,
          ],
          [
            6,
            "Jardim Beta",
            "QD 2 LT 3",
            "Dani Corretora",
            "Edu Atendente",
            "approved",
            "missing_both",
          ],
          [
            7,
            "Residencial Alfa",
            "QD 1 LT 2",
            "Caio Corretor",
            "Bia Atendente",
            "cancelled",
            null,
          ],
          [
            8,
            "Residencial Alfa",
            "QD 3 LT 4",
            null,
            "Bia Atendente",
            "approved",
            null,
          ],
        ]);
      });

      test("Lists the approved contracts that lack the broker's or the buyer's signature", async () => {
        const body = await getList();

        expect(body.latestReading).toEqual({
          id: readingId,
          finished_at: "2026-12-01T16:00:00.000Z",
          position_at: "2026-12-01T16:00:00.000Z",
          chat_total: null,
          chat_read: 0,
          chat_failed: 0,
          chat_finished_at: null,
          chat_error: null,
        });
        expect(body.developments).toEqual([
          { name: "Jardim Beta", total: 1 },
          { name: "Residencial Alfa", total: 6 },
        ]);
        expect(body).toMatchObject({
          development: null,
          status: "approved",
          signature: "pending",
          status_counts: { approved: 6, pending: 1 },
          signature_counts: {
            pending: 4,
            broker: 3,
            buyer: 3,
            company: 1,
            signed: 0,
            unchecked: 1,
            all: 6,
          },
        });
        // By development, then block and lot as numbers, and a unit out of the pattern last
        expect(codes(body)).toEqual([6, 3, 1, 4]);
        expect(body.contracts[1]).toEqual({
          source_code: 3,
          city: "Cidade Alfa",
          development: "Residencial Alfa",
          identifier: "QD 9 LT 2",
          block: "9",
          lot: "2",
          broker: "Ana Corretora",
          reviewer: null,
          returned_from: null,
          status: "approved",
          sent_at: "2026-12-01T13:00:00.000Z",
          refreshed_at: null,
          signature: {
            state: "not_sent",
            error: null,
            checked_at: "2026-12-01T15:30:00.000Z",
          },
          approved_at: null,
          integration: { state: "unchecked", checked_at: null },
          pendency: null,
        });
        expect(body.contracts[3]).toMatchObject({
          identifier: "CASA 7",
          block: null,
          lot: null,
        });
        expect(JSON.stringify(body)).not.toContain("Cliente Secreto");
        expect(JSON.stringify(body)).not.toContain("vendedor.teste");
      });

      test("Filters by development and by signature", async () => {
        const body = await getList({
          development: "Residencial Alfa",
          signature: "company",
        });

        expect(body).toMatchObject({
          development: "Residencial Alfa",
          signature: "company",
          status_counts: { approved: 5, pending: 1 },
        });
        expect(body.signature_counts.all).toBe(5);
        expect(codes(body)).toEqual([2]);

        expect(codes(await getList({ signature: "unchecked" }))).toEqual([8]);
        expect(codes(await getList({ signature: "all" }))).toEqual([
          6, 8, 3, 2, 1, 4,
        ]);
      });

      test("Lists the contracts with a pendência with what their chat says", async () => {
        const body = await getList({ status: "pending" });

        // A contract with a pendência may also wait for a signature, so every filter applies
        expect(body).toMatchObject({
          status: "pending",
          signature: "all",
          signature_counts: {
            pending: 0,
            broker: 0,
            buyer: 0,
            company: 0,
            signed: 0,
            unchecked: 1,
            all: 1,
          },
        });
        expect(body.contracts).toEqual([
          expect.objectContaining({
            source_code: 5,
            signature: { state: "unchecked", error: null, checked_at: null },
            pendency: {
              ...PENDENCY,
              read_at: "2026-12-01T16:00:00.000Z",
              error: null,
              checked_at: "2026-12-01T16:00:00.000Z",
            },
          }),
        ]);
      });

      test("With a development that is not in the reading", async () => {
        const body = await getList({ development: "Vila Gama" });

        expect(body.development).toBeNull();
        expect(codes(body)).toEqual([6, 3, 1, 4]);
      });

      test("With an unknown status", async () => {
        const response = await get({ status: "cancelled" });
        expect(response.status).toBe(400);

        expect(await response.json()).toEqual({
          name: "ValidationError",
          message:
            'Status desconhecido: use "approved", "approved_by_broker", "approved_with_pending", "pending", "corrected", "in_review", "reviewed_awaiting_broker", "awaiting", "unknown".',
          action: "Confira os dados enviados e tente de novo.",
          status_code: 400,
        });
      });

      test("With a city that is not in the reading", async () => {
        const body = await getList({ city: "Cidade Gama" });

        expect(body.cities).toEqual([{ name: "Cidade Alfa", total: 7 }]);
        expect(body.city).toBeNull();
        expect(codes(body)).toEqual([6, 3, 1, 4]);
      });

      test("With an unknown signature filter", async () => {
        const response = await get({ signature: "maybe" });
        expect(response.status).toBe(400);

        expect(await response.json()).toEqual({
          name: "ValidationError",
          message:
            'Filtro de assinatura desconhecido: use "pending", "broker", "buyer", "company", "signed", "unchecked", "all".',
          action: "Confira os dados enviados e tente de novo.",
          status_code: 400,
        });
      });
    });

    describe("With approved contracts seen in and out of the ERP", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-01T20:00:00Z",
        });
        const approved = (code, signature, approval, status = "approved") => [
          code,
          "Residencial Alfa",
          `QD 1 LT ${code}`,
          "Ana Corretora",
          "Bia Atendente",
          status,
          signature,
          null,
          null,
          approval,
        ];
        await seed.insertContracts(readingId, [
          approved(31, "signed", {
            since: "2026-12-01T14:00:00Z",
            integration: "none",
          }),
          approved(32, "missing_buyer", {
            since: "2026-12-01T14:10:00Z",
            integration: "undone",
          }),
          approved(33, "signed", {
            since: "2026-12-01T14:20:00Z",
            integration: "integrated",
          }),
          // Approved after it was seen without integration: it may be there by now
          approved(34, "signed", {
            since: "2026-12-01T18:00:00Z",
            integration: "none",
          }),
          // Sent before the approval, as some contracts are
          approved(35, "missing_both", {
            since: "2026-12-01T18:10:00Z",
            integration: "integrated",
          }),
          // The source does not say when it was approved
          approved(36, "not_sent", { integration: "none" }),
          approved(37, "signed", null),
          approved(
            38,
            "signed",
            { since: "2026-12-01T14:30:00Z", integration: "none" },
            "approved_with_pending",
          ),
          approved(39, "signed", { integration: "none" }, "pending"),
        ]);
      });

      test("Says where each one stands and when it was approved", async () => {
        const body = await getList({ signature: "all" });

        expect(body.integration).toBe("all");
        expect(body.integration_counts).toEqual({
          all: 7,
          missing: 3,
          integrated: 2,
          unchecked: 2,
        });
        expect(
          body.contracts.map(({ source_code, integration }) => [
            source_code,
            integration.state,
          ]),
        ).toEqual([
          [31, "none"],
          [32, "undone"],
          [33, "integrated"],
          [34, "unchecked"],
          [35, "integrated"],
          [36, "none"],
          [37, "unchecked"],
        ]);
        expect(body.contracts[0]).toMatchObject({
          approved_at: "2026-12-01T14:00:00.000Z",
          integration: {
            state: "none",
            checked_at: "2026-12-01T15:30:00.000Z",
          },
        });
      });

      test("Lists the ones out of the ERP whatever their signatures, unless one is chosen", async () => {
        const missing = await getList({ integration: "missing" });

        expect(missing).toMatchObject({
          integration: "missing",
          signature: "all",
          // Of every approved contract
          integration_counts: { all: 7, missing: 3 },
          // Of the ones out of the ERP
          signature_counts: { all: 3, signed: 1, pending: 2 },
        });
        expect(codes(missing)).toEqual([31, 32, 36]);

        expect(
          codes(await getList({ integration: "missing", signature: "signed" })),
        ).toEqual([31]);
        expect(codes(await getList({ integration: "integrated" }))).toEqual([
          33, 35,
        ]);
        expect(codes(await getList({ integration: "unchecked" }))).toEqual([
          34, 37,
        ]);
      });

      test("Has the filter in Aprovado com pendência too, and in no other status", async () => {
        expect(
          codes(
            await getList({
              status: "approved_with_pending",
              integration: "missing",
            }),
          ),
        ).toEqual([38]);

        const pending = await getList({
          status: "pending",
          integration: "missing",
        });
        expect(pending).toMatchObject({
          integration: null,
          integration_counts: null,
        });
        expect(pending.contracts).toEqual([
          expect.objectContaining({
            source_code: 39,
            approved_at: null,
            integration: null,
          }),
        ]);
      });

      test("With an unknown integration filter", async () => {
        const response = await get({ integration: "maybe" });
        expect(response.status).toBe(400);

        expect(await response.json()).toEqual({
          name: "ValidationError",
          message:
            'Filtro de integração desconhecido: use "all", "missing", "integrated", "unchecked".',
          action: "Confira os dados enviados e tente de novo.",
          status_code: 400,
        });
      });
    });

    describe("With the contracts of more than one city", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-02T16:00:00Z",
        });
        await seed.insertContracts(readingId, [
          [
            11,
            "Residencial Alfa",
            "QD 1 LT 1",
            "Ana Corretora",
            "Bia Atendente",
            "approved",
            "missing_broker",
          ],
          [
            12,
            "Jardim Beta",
            "QD 1 LT 2",
            "Ana Corretora",
            "Bia Atendente",
            "pending",
            null,
          ],
        ]);
        await seed.insertContracts(
          readingId,
          [
            [
              21,
              "Jardim Delta",
              "QD 5 LT 2",
              "Caio Corretor",
              "Edu Atendente",
              "approved",
              "missing_buyer",
            ],
            [
              22,
              "Jardim Delta",
              "QD 5 LT 10",
              "Caio Corretor",
              "Edu Atendente",
              "approved",
              "missing_both",
            ],
            // A development with the name of one in the other city
            [
              23,
              "Jardim Beta",
              "QD 7 LT 1",
              "Caio Corretor",
              "Edu Atendente",
              "approved",
              "missing_broker",
            ],
          ],
          { city: { code: "20", name: "Cidade Beta" } },
        );
      });

      test("Lists the contracts of every city, by city", async () => {
        const body = await getList();

        expect(body.cities).toEqual([
          { name: "Cidade Alfa", total: 2 },
          { name: "Cidade Beta", total: 3 },
        ]);
        expect(body.city).toBeNull();
        expect(body.developments).toEqual([
          { name: "Jardim Beta", total: 2 },
          { name: "Jardim Delta", total: 2 },
          { name: "Residencial Alfa", total: 1 },
        ]);
        expect(body.status_counts).toEqual({ approved: 4, pending: 1 });
        // By city, then development, block and lot
        expect(codes(body)).toEqual([11, 23, 21, 22]);
        expect(body.contracts.map((contract) => contract.city)).toEqual([
          "Cidade Alfa",
          "Cidade Beta",
          "Cidade Beta",
          "Cidade Beta",
        ]);
      });

      test("Filters by city, and then by one of its developments", async () => {
        const body = await getList({ city: "Cidade Beta" });

        expect(body).toMatchObject({
          city: "Cidade Beta",
          development: null,
          status_counts: { approved: 3 },
        });
        expect(body.developments).toEqual([
          { name: "Jardim Beta", total: 1 },
          { name: "Jardim Delta", total: 2 },
        ]);
        expect(codes(body)).toEqual([23, 21, 22]);

        // The development of the same name in the other city stays out
        const named = await getList({
          city: "Cidade Beta",
          development: "Jardim Beta",
        });

        expect(named).toMatchObject({
          city: "Cidade Beta",
          development: "Jardim Beta",
          status_counts: { approved: 1 },
        });
        expect(codes(named)).toEqual([23]);
      });

      test("A development of another city than the one chosen shows the whole city", async () => {
        const body = await getList({
          city: "Cidade Beta",
          development: "Residencial Alfa",
        });

        expect(body.city).toBe("Cidade Beta");
        expect(body.development).toBeNull();
        expect(codes(body)).toEqual([23, 21, 22]);
      });

      test("Lists for an account only the contracts of its cities", async () => {
        const { cookie } = await orchestrator.createAuthenticatedUser({
          cities: ["20"],
        });

        // A city it does not see is like one the reading does not have
        const response = await fetch(
          `${orchestrator.origin}/api/v1/contracts?city=Cidade+Alfa`,
          { headers: { cookie } },
        );
        expect(response.status).toBe(200);

        const body = await response.json();

        expect(body.cities).toEqual([{ name: "Cidade Beta", total: 3 }]);
        expect(body.city).toBeNull();
        expect(body.status_counts).toEqual({ approved: 3 });
        expect(codes(body)).toEqual([23, 21, 22]);
      });

      test("Leaves the attendants out for an account that may not see them", async () => {
        const withReviewers = await getList({ city: "Cidade Beta" });
        expect(withReviewers.contracts.map(({ reviewer }) => reviewer)).toEqual(
          ["Edu Atendente", "Edu Atendente", "Edu Atendente"],
        );

        // A new account starts without "Vê atendentes"
        const { cookie } = await orchestrator.createAuthenticatedUser();

        const response = await fetch(
          `${orchestrator.origin}/api/v1/contracts?city=Cidade+Beta`,
          { headers: { cookie } },
        );
        expect(response.status).toBe(200);

        const body = await response.json();

        expect(codes(body)).toEqual([23, 21, 22]);
        expect(body.contracts.some((item) => "reviewer" in item)).toBe(false);
        expect(JSON.stringify(body)).not.toContain("Atendente");
      });

      test("Lists nothing for an account that sees no city", async () => {
        const { cookie } = await orchestrator.createAuthenticatedUser({
          cities: [],
        });

        const response = await fetch(
          `${orchestrator.origin}/api/v1/contracts`,
          {
            headers: { cookie },
          },
        );
        expect(response.status).toBe(200);

        const body = await response.json();

        expect(body.cities).toEqual([]);
        expect(body.developments).toEqual([]);
        expect(body.status_counts).toEqual({});
        expect(body.contracts).toEqual([]);
      });

      describe("With contracts in the review queue", () => {
        const DAY_MS = 86_400_000;
        const daysAgo = (days) =>
          new Date(Date.now() - days * DAY_MS).toISOString();
        const queued = (code, unit, status = "awaiting") => [
          code,
          "Residencial Alfa",
          unit,
          "Ana Corretora",
          null,
          status,
        ];
        const BETA = { code: "20", name: "Cidade Beta" };
        // Read at 13:00 and 13:05 of the day after the reading
        const refreshedAt = {
          10: "2026-12-03T13:00:00.000Z",
          20: "2026-12-03T13:05:00.000Z",
        };

        // loadsOnly: a city a distribution read only the contracts in review of
        async function insertRefresh({
          status,
          codes: cities,
          at,
          loadsOnly = false,
        }) {
          await database.query({
            text: `
              INSERT INTO review_queue_refreshes (status, cities, created_at, started_at)
              VALUES ($1, $2, $3, $3);
            `,
            values: [
              status,
              JSON.stringify(
                cities.map((code) => ({
                  code,
                  name: code === "10" ? "Cidade Alfa" : BETA.name,
                  status: "done",
                  read_at: refreshedAt[code],
                  awaiting: loadsOnly ? null : 1,
                  in_review: 1,
                })),
              ),
              at,
            ],
          });
        }

        beforeAll(async () => {
          const readingId = await seed.insertDoneReading({
            at: "2026-12-03T06:00:00Z",
            cities: [seed.CITY, BETA],
          });
          await seed.insertContracts(readingId, [queued(61, "QD 1 LT 1")], {
            sentAt: daysAgo(1),
          });
          await seed.insertContracts(
            readingId,
            [
              queued(62, "QD 7 LT 1"),
              queued(63, "QD 6 LT 1"),
              queued(64, "QD 5 LT 1", "in_review"),
            ],
            { sentAt: daysAgo(4) },
          );
          await seed.insertContracts(readingId, [queued(65, "QD 9 LT 1")], {
            sentAt: daysAgo(0),
            city: BETA,
          });
        });

        test("Lists first, in each development, the ones sent first, with how many days they have waited", async () => {
          const body = await getList({ status: "awaiting" });

          expect(
            body.contracts.map((contract) => [
              contract.source_code,
              contract.waiting_days,
            ]),
          ).toEqual([
            [63, 4],
            [62, 4],
            [61, 1],
            [65, 0],
          ]);
          const inReview = await getList({ status: "in_review" });
          expect(inReview.contracts).toEqual([
            expect.objectContaining({ source_code: 64, waiting_days: 4 }),
          ]);
        });

        test("Says who had a contract that came back to the queue, only to who sees the attendants", async () => {
          await database.query(
            "UPDATE contracts SET returned_from = 'Paula Conferente', returned_from_code = 501 WHERE source_code = 63;",
          );

          const { contracts } = await getList({ status: "awaiting" });
          expect(
            contracts.map((item) => [item.source_code, item.returned_from]),
          ).toEqual([
            [63, "Paula Conferente"],
            [62, null],
            [61, null],
            [65, null],
          ]);

          const { cookie } = await orchestrator.createAuthenticatedUser({
            username: "semconferentes",
          });
          const response = await fetch(
            `${orchestrator.origin}/api/v1/contracts?status=awaiting`,
            { headers: { cookie } },
          );
          const body = await response.json();
          expect(body.contracts).toHaveLength(4);
          expect(JSON.stringify(body)).not.toContain("returned_from");
        });

        test("Says when the queue was read: with the reading, until it is read on its own", async () => {
          const reading = "2026-12-03T06:00:00.000Z";
          const queueOf = async (query = {}) =>
            (await getList({ status: "awaiting", ...query })).review_queue;

          expect(await queueOf()).toEqual({
            position_at: reading,
            active: null,
          });

          // One from before the reading says nothing
          await insertRefresh({
            status: "done",
            codes: ["10", "20"],
            at: "2026-12-02T13:00:00Z",
          });
          expect((await queueOf()).position_at).toBe(reading);

          await insertRefresh({
            status: "done",
            codes: ["10"],
            at: "2026-12-03T13:00:00Z",
          });
          expect((await queueOf({ city: "Cidade Alfa" })).position_at).toBe(
            refreshedAt[10],
          );
          // The oldest of the two cities, also when a distribution counted what each one has in review
          // in the other
          await insertRefresh({
            status: "done",
            codes: ["20"],
            at: "2026-12-03T13:00:00Z",
            loadsOnly: true,
          });
          expect((await queueOf()).position_at).toBe(reading);

          // The cities a refresh read before it failed count too
          await insertRefresh({
            status: "failed",
            codes: ["20"],
            at: "2026-12-03T13:05:00Z",
          });
          expect((await queueOf()).position_at).toBe(refreshedAt[10]);
          expect((await queueOf({ city: "Cidade Beta" })).position_at).toBe(
            refreshedAt[20],
          );

          const approved = await getList({ status: "approved" });
          expect(approved.review_queue).toBeNull();
        });

        test("Shows the refresh on its way, with the cities the account sees", async () => {
          await insertRefresh({
            status: "running",
            codes: ["10", "20"],
            at: "2026-12-03T14:00:00Z",
          });
          const { cookie } = await orchestrator.createAuthenticatedUser({
            cities: ["20"],
          });
          const response = await fetch(
            `${orchestrator.origin}/api/v1/contracts?status=awaiting`,
            { headers: { cookie } },
          );
          expect(response.status).toBe(200);
          const { review_queue: reviewQueue } = await response.json();

          expect(reviewQueue.active).toMatchObject({
            status: "running",
            cities: [{ code: "20", name: "Cidade Beta" }],
          });
          expect(reviewQueue.active.cities).toHaveLength(1);
          await database.query("DELETE FROM review_queue_refreshes;");
        });
      });

      // Last: the reading it adds is the latest one from here on
      test("Counts for an account the chats of its cities only", async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-03T16:00:00Z",
          cities: [
            { ...seed.CITY, chat: { total: 5, read: 2 } },
            {
              code: "20",
              name: "Cidade Beta",
              chat: { total: 2, read: 0, failed: 1 },
            },
          ],
          chat: { total: 7, read: 2, failed: 1 },
        });
        const { cookie } = await orchestrator.createAuthenticatedUser({
          cities: ["20"],
        });

        const response = await fetch(
          `${orchestrator.origin}/api/v1/contracts`,
          {
            headers: { cookie },
          },
        );
        expect(response.status).toBe(200);
        expect((await response.json()).latestReading).toEqual({
          id: readingId,
          finished_at: "2026-12-03T16:00:00.000Z",
          position_at: "2026-12-03T16:00:00.000Z",
          chat_total: 2,
          chat_read: 0,
          chat_failed: 1,
          chat_finished_at: null,
          chat_error: null,
        });

        const everyCity = await getList();

        expect(everyCity.latestReading).toMatchObject({
          chat_total: 7,
          chat_read: 2,
          chat_failed: 1,
        });
      });
    });
  });
});
