import authorization from "#models/authorization.js";
import calendar from "#models/calendar.js";
import actionSeed from "#tests/action-seed.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };
const PAULA = { code: 501, name: "PAULA CONFERENTE" };
// The day of the tests, in Brasília: from 03:00Z of it to 03:00Z of the next
const DAY = "2026-12-10";

const UNCONFIRMED = {
  name: "SourceError",
  message:
    "O sistema de origem respondeu que mandou, mas o pedido de assinatura não aparece.",
  action: "Confira o contrato no sistema de origem.",
};
const WRITES_OFF = {
  name: "RefusedError",
  message:
    "A escrita no sistema de origem está desligada neste worker. Nada foi mudado.",
  action: "Nada foi mudado no sistema de origem.",
};
const NO_ANSWER = {
  name: "SourceError",
  message: "O sistema de origem não respondeu a tempo.",
  action: "Tente de novo daqui a pouco.",
};
// What a person wrote for the bot to say in the chat: it never leaves the database
const CHAT_TEXT = "Bom dia! Falta o RG da Maria Cliente.";

let asker;
const ids = {};

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();

  const readingId = await seed.insertDoneReading({ cities: [seed.CITY, BETA] });
  await seed.insertContracts(readingId, [
    [1, "Residencial Alfa", "QD 01 LT 01", "Corretor Um", null, "in_review"],
    [2, "Residencial Alfa", "QD 01 LT 02", "Corretor Um", null, "approved"],
    [3, "Residencial Gama", "QD 02 LT 01", "Corretor Dois", null, "awaiting"],
  ]);
  await seed.insertContracts(
    readingId,
    [[21, "Jardim Beta", "QD 05 LT 01", "Corretor Tres", null, "awaiting"]],
    { city: BETA },
  );

  asker = (
    await orchestrator.createAuthenticatedUser({ username: "quem.pediu" })
  ).user;
  const by = asker.id;

  // From the menu: one that went through, one written and not confirmed, and one still on its way,
  // asked late in the night by an account that is gone
  ids.approved = await actionSeed.insertAction(1, {
    action: "approve",
    at: "2026-12-10T13:00:00Z",
    by,
    statusBefore: "in_review",
    statusAfter: "approved",
    signatureBefore: "signed",
    signatureAfter: "signed",
  });
  ids.unconfirmed = await actionSeed.insertAction(2, {
    action: "collect_signature",
    status: "failed",
    written: true,
    at: "2026-12-10T14:00:00Z",
    by,
    statusBefore: "approved",
    statusAfter: "approved",
    signatureBefore: "not_sent",
    signatureAfter: "not_sent",
    error: UNCONFIRMED,
  });
  ids.queued = await actionSeed.insertAction(2, {
    action: "approve_with_pending",
    status: "queued",
    at: "2026-12-11T02:30:00Z",
  });

  // From a distribution of the two cities: one directed, one refused with the writes off
  const distributionId = await actionSeed.insertDistribution({
    cities: [seed.CITY.code, BETA.code],
    by,
    at: "2026-12-10T15:00:00Z",
  });
  ids.directed = await actionSeed.insertAction(3, {
    action: "assign",
    at: "2026-12-10T15:00:00Z",
    by,
    statusBefore: "awaiting",
    statusAfter: "in_review",
    signatureBefore: "not_sent",
    signatureAfter: "not_sent",
    assignee: PAULA,
    distributionId,
  });
  ids.refused = await actionSeed.insertAction(21, {
    action: "assign",
    status: "refused",
    at: "2026-12-10T15:00:01Z",
    by,
    assignee: PAULA,
    error: WRITES_OFF,
    distributionId,
  });

  // From the bot: it took a contract, and a message to the chat failed before it went
  ids.taken = await actionSeed.insertBotStep(1, {
    kind: "take",
    at: "2026-12-10T16:00:00Z",
    by,
    result: { status_after: "in_review", signature_after: "not_sent" },
  });
  ids.chatFailed = await actionSeed.insertBotStep(1, {
    kind: "announce",
    status: "failed",
    at: "2026-12-10T16:05:00Z",
    by,
    text: CHAT_TEXT,
    error: NO_ANSWER,
  });

  // What asked the source system for no change stays out: a step that only reads, one that found
  // nothing to do, one that reads for the bill, and one a person left out
  await actionSeed.insertBotStep(1, {
    kind: "review",
    at: "2026-12-10T16:06:00Z",
    written: false,
    result: { verdict: "approve" },
  });
  await actionSeed.insertBotStep(1, {
    kind: "integrate",
    at: "2026-12-10T16:07:00Z",
    by,
    written: false,
    result: { already: true },
  });
  await actionSeed.insertBotStep(1, {
    kind: "find_bill",
    status: "refused",
    at: "2026-12-10T16:08:00Z",
    error: WRITES_OFF,
  });
  await actionSeed.insertBotStep(1, {
    kind: "bill",
    status: "skipped",
    at: "2026-12-10T16:09:00Z",
    by,
  });

  // One minute before the day starts in Brasília
  ids.dayBefore = await actionSeed.insertAction(3, {
    action: "approve",
    status: "refused",
    at: "2026-12-10T02:59:00Z",
    by,
    error: WRITES_OFF,
  });
});

async function get(query, options) {
  return fetch(`${orchestrator.origin}/api/v1/actions${query}`, options);
}

async function getBody(query, options) {
  const response = await get(
    query,
    options ?? (await orchestrator.asAdministrator()),
  );
  expect(response.status).toBe(200);
  return response.json();
}

function idsOf(body) {
  return body.entries.map(({ id }) => id);
}

describe("GET /api/v1/actions", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await get(`?day=${DAY}`, {});

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:audit"),
      );
    });
  });

  describe("User with a session that ended", () => {
    test("Is told to log in again", async () => {
      const response = await get(`?day=${DAY}`, {
        headers: { cookie: "session_id=not-a-session" },
      });

      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        name: "UnauthorizedError",
        status_code: 401,
      });
    });
  });

  describe("User who may search but is not an administrator", () => {
    test("Is refused", async () => {
      const response = await get(
        `?day=${DAY}`,
        await orchestrator.asOperator(),
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:audit"),
      );
    });
  });

  describe("Administrator", () => {
    test("Gets the menu's actions, the distribution's and the bot's steps of the day in one list", async () => {
      const response = await get(
        `?day=${DAY}`,
        await orchestrator.asAdministrator(),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");

      const body = await response.json();

      expect(body).toEqual({
        day: DAY,
        today: calendar.dayOf(Date.now()),
        cities: [
          { name: "Cidade Alfa", total: 6 },
          { name: "Cidade Beta", total: 1 },
        ],
        city: null,
        developments: [
          { name: "Jardim Beta", total: 1 },
          { name: "Residencial Alfa", total: 5 },
          { name: "Residencial Gama", total: 1 },
        ],
        development: null,
        origin: null,
        kind: null,
        outcome: null,
        total: 7,
        needs_look: 2,
        origin_counts: { menu: 3, distribution: 2, bot: 2 },
        outcome_counts: {
          failed: 1,
          unconfirmed: 1,
          running: 1,
          refused: 1,
          done: 3,
        },
        entries: expect.any(Array),
      });
      // What failed or was not confirmed first, then the newest
      expect(idsOf(body)).toEqual([
        ids.chatFailed,
        ids.unconfirmed,
        ids.queued,
        ids.taken,
        ids.refused,
        ids.directed,
        ids.approved,
      ]);
    });

    test("Says of each one when, who, the contract, what changed and how it ended", async () => {
      const { entries } = await getBody(`?day=${DAY}`);
      const entry = (id) => entries.find((candidate) => candidate.id === id);

      expect(entry(ids.approved)).toEqual({
        id: ids.approved,
        origin: "menu",
        kind: "approve",
        at: "2026-12-10T13:00:00.000Z",
        requested_by: "quem.pediu",
        source_code: 1,
        identifier: "QD 01 LT 01",
        city: "Cidade Alfa",
        development: "Residencial Alfa",
        assignee: null,
        status_before: "in_review",
        status_after: "approved",
        signature_before: "signed",
        signature_after: "signed",
        outcome: "done",
        written_at: "2026-12-10T13:00:00.000Z",
        finished_at: "2026-12-10T13:00:00.000Z",
        error: null,
      });
      // Written, and the reading after it did not see the change
      expect(entry(ids.unconfirmed)).toMatchObject({
        origin: "menu",
        kind: "collect_signature",
        outcome: "unconfirmed",
        written_at: "2026-12-10T14:00:00.000Z",
        signature_before: "not_sent",
        signature_after: "not_sent",
        error: { message: UNCONFIRMED.message, action: UNCONFIRMED.action },
      });
      // Still on its way, asked by an account that is gone
      expect(entry(ids.queued)).toMatchObject({
        origin: "menu",
        kind: "approve_with_pending",
        at: "2026-12-11T02:30:00.000Z",
        requested_by: null,
        outcome: "running",
        written_at: null,
        finished_at: null,
        error: null,
      });
      expect(entry(ids.directed)).toMatchObject({
        origin: "distribution",
        kind: "assign",
        source_code: 3,
        development: "Residencial Gama",
        assignee: "PAULA CONFERENTE",
        status_before: "awaiting",
        status_after: "in_review",
        outcome: "done",
      });
      // Refused with a switch off: one more refused entry, nothing written
      expect(entry(ids.refused)).toMatchObject({
        origin: "distribution",
        kind: "assign",
        source_code: 21,
        city: "Cidade Beta",
        outcome: "refused",
        written_at: null,
        error: { message: WRITES_OFF.message, action: WRITES_OFF.action },
      });
      // A step of the bot keeps what it read after the write
      expect(entry(ids.taken)).toMatchObject({
        origin: "bot",
        kind: "take",
        requested_by: "quem.pediu",
        source_code: 1,
        assignee: null,
        status_before: null,
        status_after: "in_review",
        signature_before: null,
        signature_after: "not_sent",
        outcome: "done",
      });
      expect(entry(ids.chatFailed)).toMatchObject({
        origin: "bot",
        kind: "announce",
        outcome: "failed",
        written_at: null,
        error: { message: NO_ANSWER.message, action: NO_ANSWER.action },
      });
    });

    test("Never shows the client, the broker nor the words written in the chat", async () => {
      const response = await get(
        `?day=${DAY}`,
        await orchestrator.asAdministrator(),
      );
      const text = await response.text();

      expect(text).toContain("QD 01 LT 01");
      expect(text).not.toContain("Cliente Secreto");
      expect(text).not.toContain("Maria Cliente");
      expect(text).not.toContain("vendedor.teste");
      expect(text).not.toContain("Corretor Um");
      expect(Object.keys(JSON.parse(text).entries[0]).sort()).toEqual([
        "assignee",
        "at",
        "city",
        "development",
        "error",
        "finished_at",
        "id",
        "identifier",
        "kind",
        "origin",
        "outcome",
        "requested_by",
        "signature_after",
        "signature_before",
        "source_code",
        "status_after",
        "status_before",
        "written_at",
      ]);
    });

    test("Without a day, gets today's", async () => {
      const today = calendar.dayOf(Date.now());
      const id = await actionSeed.insertAction(21, {
        action: "approve",
        by: asker.id,
      });

      const body = await getBody("");

      expect(body).toMatchObject({ day: today, today, total: 1 });
      expect(idsOf(body)).toEqual([id]);
    });

    test("With another day, the one that ends at midnight in Brasília", async () => {
      const body = await getBody("?day=2026-12-09");

      expect(body).toMatchObject({
        day: "2026-12-09",
        total: 1,
        needs_look: 0,
        outcome_counts: { refused: 1, done: 0 },
      });
      expect(idsOf(body)).toEqual([ids.dayBefore]);
    });

    test("With a day without actions", async () => {
      const body = await getBody("?day=2026-11-30");

      expect(body).toMatchObject({
        cities: [],
        developments: [],
        total: 0,
        needs_look: 0,
        origin_counts: { menu: 0, distribution: 0, bot: 0 },
        entries: [],
      });
    });

    test("With one city", async () => {
      const body = await getBody(`?day=${DAY}&city=Cidade Beta`);

      expect(body).toMatchObject({
        city: "Cidade Beta",
        cities: [
          { name: "Cidade Alfa", total: 6 },
          { name: "Cidade Beta", total: 1 },
        ],
        developments: [{ name: "Jardim Beta", total: 1 }],
        total: 1,
        needs_look: 0,
        origin_counts: { menu: 0, distribution: 1, bot: 0 },
        outcome_counts: { refused: 1, done: 0 },
      });
      expect(idsOf(body)).toEqual([ids.refused]);
    });

    test("With one development", async () => {
      const body = await getBody(
        `?day=${DAY}&city=Cidade Alfa&development=Residencial Gama`,
      );

      expect(body).toMatchObject({
        city: "Cidade Alfa",
        development: "Residencial Gama",
        total: 1,
      });
      expect(idsOf(body)).toEqual([ids.directed]);
    });

    test("With a city or a development the day does not have, gets all of them", async () => {
      const body = await getBody(
        `?day=${DAY}&city=Cidade Zeta&development=Residencial Zeta`,
      );

      expect(body).toMatchObject({ city: null, development: null, total: 7 });
    });

    test("With one origin, counting the outcomes of that origin", async () => {
      const body = await getBody(`?day=${DAY}&origin=bot`);

      expect(body).toMatchObject({
        origin: "bot",
        total: 7,
        origin_counts: { menu: 3, distribution: 2, bot: 2 },
        outcome_counts: {
          failed: 1,
          unconfirmed: 0,
          running: 0,
          refused: 0,
          done: 1,
        },
      });
      expect(idsOf(body)).toEqual([ids.chatFailed, ids.taken]);

      expect(idsOf(await getBody(`?day=${DAY}&origin=menu`))).toEqual([
        ids.unconfirmed,
        ids.queued,
        ids.approved,
      ]);
      expect(idsOf(await getBody(`?day=${DAY}&origin=distribution`))).toEqual([
        ids.refused,
        ids.directed,
      ]);
    });

    test("With one outcome, counting the origins of that outcome", async () => {
      const body = await getBody(`?day=${DAY}&outcome=done`);

      expect(body).toMatchObject({
        outcome: "done",
        origin_counts: { menu: 1, distribution: 1, bot: 1 },
        outcome_counts: { failed: 1, unconfirmed: 1, running: 1, done: 3 },
      });
      expect(idsOf(body)).toEqual([ids.taken, ids.directed, ids.approved]);

      for (const [outcome, id] of [
        ["failed", ids.chatFailed],
        ["unconfirmed", ids.unconfirmed],
        ["running", ids.queued],
        ["refused", ids.refused],
      ]) {
        expect(idsOf(await getBody(`?day=${DAY}&outcome=${outcome}`))).toEqual([
          id,
        ]);
      }
    });

    test("With one kind of action", async () => {
      const body = await getBody(`?day=${DAY}&kind=assign`);

      expect(body).toMatchObject({
        kind: "assign",
        total: 7,
        origin_counts: { menu: 0, distribution: 2, bot: 0 },
        outcome_counts: { refused: 1, done: 1 },
      });
      expect(idsOf(body)).toEqual([ids.refused, ids.directed]);
    });

    test("With an origin and an outcome that have nothing in common", async () => {
      const body = await getBody(`?day=${DAY}&origin=bot&outcome=refused`);

      expect(body).toMatchObject({ total: 7, entries: [] });
    });

    test.each([
      ["a day that is not one", "day=10/12/2026", "Informe o dia em day"],
      ["a day the calendar does not have", "day=2026-02-30", "Informe o dia"],
      ["an origin that does not exist", "origin=email", "Origem desconhecida"],
      [
        "an outcome that does not exist",
        "outcome=ok",
        "Resultado desconhecido",
      ],
      ["a kind that does not exist", "kind=review", "Ação desconhecida"],
    ])("With %s", async (_, query, message) => {
      const response = await get(
        `?${query}`,
        await orchestrator.asAdministrator(),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        name: "ValidationError",
        message: expect.stringContaining(message),
        status_code: 400,
      });
    });
  });

  describe("Administrator limited to some cities", () => {
    test("Gets the actions and the counts of its cities only", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: ["20"],
      });

      const body = await getBody(`?day=${DAY}`, { headers: { cookie } });

      expect(body).toMatchObject({
        cities: [{ name: "Cidade Beta", total: 1 }],
        developments: [{ name: "Jardim Beta", total: 1 }],
        total: 1,
        needs_look: 0,
        origin_counts: { menu: 0, distribution: 1, bot: 0 },
        outcome_counts: {
          failed: 0,
          unconfirmed: 0,
          running: 0,
          refused: 1,
          done: 0,
        },
      });
      expect(idsOf(body)).toEqual([ids.refused]);

      // The name of a city it does not see changes nothing
      expect(
        idsOf(
          await getBody(`?day=${DAY}&city=Cidade Alfa`, {
            headers: { cookie },
          }),
        ),
      ).toEqual([ids.refused]);
    });

    test("Seeing no city, gets nothing", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: [],
      });

      const body = await getBody(`?day=${DAY}`, { headers: { cookie } });

      expect(body).toMatchObject({
        cities: [],
        developments: [],
        total: 0,
        needs_look: 0,
        origin_counts: { menu: 0, distribution: 0, bot: 0 },
        entries: [],
      });
    });
  });

  describe("User who reads the audit but does not see the attendants", () => {
    test("Gets the actions without whom each contract was directed to", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: ["read:audit"],
      });

      const response = await get(`?day=${DAY}`, { headers: { cookie } });
      const text = await response.text();
      const body = JSON.parse(text);

      expect(response.status).toBe(200);
      expect(idsOf(body)).toContain(ids.directed);
      expect(body.entries.every((entry) => !("assignee" in entry))).toBe(true);
      expect(text).not.toContain("PAULA");
    });
  });
});
