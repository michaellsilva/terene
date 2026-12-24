import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };
const NO_SECOND_ADDRESS = { kind: "second_address", state: "blank" };
// A document that may be attached under another type: something to look at, not a finding
const MAYBE_NO_ADDRESS_PROOF = {
  kind: "missing_attachment",
  id: "address_proof",
  label: "Comprovante de endereço",
  kinds: ["address_proof"],
  certain: false,
};
// What the chat of a contract says is open, as models/pendency.js keeps it
const request = (field, description) => ({
  kind: "request",
  field,
  description,
  status: "open",
  from: "reviewer",
  at: "2026-12-01T15:00:00.000Z",
});
const BUYER_TO_SIGN = {
  kind: "signature",
  role: "buyer",
  from: "automatic",
  at: "2026-12-01T15:30:00.000Z",
};
const CLEAR = { verdict: "clear" };
// Nothing found, and how many attachments were sent after a moment, as the audit keeps it
const clearWithFiles = (at, files) => ({
  verdict: "clear",
  facts: { person: "found", sent_since: { at, files, undated: 0 } },
});
const UNREADABLE_IDENTITY = request(
  "Dados Pessoais › Nome",
  "RG ilegível, anexar de novo",
);
// The registration of a company, with nothing missing
const CLEAR_COMPANY = {
  verdict: "clear",
  facts: { person: "found", company: true },
};
const PARTNER_POWERS = request(
  "Dados Pessoais › Nome",
  "Falta: os poderes do sócio para comprar em nome da empresa",
);
// The same, in the automatic reviewer's list of what is missing
const PARTNER_POWERS_MISSING = {
  kind: "missing",
  text: "PJ: contrato social com os poderes do sócio para comprar em nome da empresa",
  from: "automatic",
  at: "2026-12-01T15:30:00.000Z",
};
const ARTICLES = request(
  "Dados Pessoais › Nome",
  "Anexar o contrato social da empresa",
);

// The chats and the signatures were seen in the night before the reading, as the nightly round does
const SEEN = { seenAt: "2026-12-04T06:10:00Z" };

let readingId;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();

  readingId = await seed.insertDoneReading({
    at: "2026-12-04T18:00:00Z",
    cities: [seed.CITY, BETA],
  });
  await seed.insertContracts(
    readingId,
    [
      // Nothing to fix, nothing open in the chat, both signatures
      [
        1,
        "Residencial Alfa",
        "QD 01 LT 02",
        "Corretor Um",
        "Atendente Ana",
        "pending",
        "signed",
        { items: [] },
        CLEAR,
      ],
      // Only the buyer's signature is left: the chat asks for it and the sweep says the same
      [
        2,
        "Residencial Alfa",
        "QD 01 LT 01",
        "Corretor Um",
        "Atendente Ana",
        "pending",
        "missing_buyer",
        { items: [BUYER_TO_SIGN] },
        CLEAR,
      ],
      // The reviewer asked for the second address, the audit no longer finds it missing, and the broker
      // wrote last
      [
        3,
        "Residencial Alfa",
        "QD 02 LT 01",
        "Corretor Dois",
        "Atendente Bia",
        "pending",
        "company_only",
        {
          items: [request("Endereço › CEP", "Falta o endereço secundário")],
          last_message: { from: "broker", at: "2026-12-02T12:00:00.000Z" },
        },
        CLEAR,
      ],
      // Something to fix in the registration, and a request for a document the audit is not sure of
      [
        4,
        "Residencial Alfa",
        "QD 02 LT 02",
        "Corretor Dois",
        "Atendente Bia",
        "pending",
        "signed",
        {
          items: [
            request("Dados Pessoais › Nome", "ANEXAR COMPROVANTE DE ENDEREÇO"),
            request("Endereço › CEP", "Falta o endereço secundário"),
          ],
        },
        {
          verdict: "findings",
          findings: [NO_SECOND_ADDRESS, MAYBE_NO_ADDRESS_PROOF],
        },
      ],
      // Back in review: nothing left open in the chat, and both signed
      [
        5,
        "Residencial Alfa",
        "QD 03 LT 01",
        "Corretor Dois",
        "Atendente Bia",
        "in_review",
        "signed",
        { items: [] },
        CLEAR,
      ],
      // Never audited
      [6, "Residencial Alfa", "QD 03 LT 02", "Corretor Um", null, "awaiting"],
      // The client was not found, and the chat was never read
      [
        7,
        "Residencial Alfa",
        "QD 04 LT 01",
        "Corretor Um",
        "Atendente Ana",
        "pending",
        "signed",
        { error: "O sistema de origem recusou a consulta do chat (HTTP 500)." },
        { verdict: "unknown", facts: { person: "not_found" } },
      ],
      // A request only reading the document can settle, with no file sent since
      [
        8,
        "Residencial Alfa",
        "QD 04 LT 02",
        "Corretor Um",
        "Atendente Ana",
        "pending",
        "signed",
        { items: [UNREADABLE_IDENTITY] },
        clearWithFiles("2026-12-01T15:00:00.000Z", 0),
      ],
      // The same request, and a file sent after it
      [
        12,
        "Residencial Alfa",
        "QD 06 LT 02",
        "Corretor Um",
        "Atendente Ana",
        "pending",
        "signed",
        { items: [UNREADABLE_IDENTITY] },
        clearWithFiles("2026-12-01T15:00:00.000Z", 1),
      ],
      // The files were counted from an older request: this one came later and still stands
      [
        13,
        "Residencial Alfa",
        "QD 06 LT 03",
        "Corretor Um",
        "Atendente Ana",
        "pending",
        "signed",
        { items: [UNREADABLE_IDENTITY] },
        clearWithFiles("2026-12-01T10:00:00.000Z", 2),
      ],
      // In review too, but the chat and the signatures were seen two nights before: left from an
      // earlier status, or a night without the round
      [
        14,
        "Residencial Alfa",
        "QD 07 LT 01",
        "Corretor Dois",
        "Atendente Bia",
        "in_review",
        { state: "signed", checkedAt: "2026-12-03T06:10:00Z" },
        {
          items: [],
          last_message: { from: "broker", at: "2026-12-02T12:00:00.000Z" },
          readAt: "2026-12-03T06:05:00Z",
        },
        CLEAR,
      ],
      // A company: the partner's powers are seldom written out in the articles, so the bot does not
      // ask for them
      [
        15,
        "Residencial Alfa",
        "QD 08 LT 01",
        "Corretor Um",
        "Atendente Ana",
        "pending",
        "signed",
        { items: [PARTNER_POWERS_MISSING, PARTNER_POWERS] },
        CLEAR_COMPANY,
      ],
      // A company's articles, asked for and no longer missing in the audit
      [
        16,
        "Residencial Alfa",
        "QD 08 LT 02",
        "Corretor Um",
        "Atendente Ana",
        "pending",
        "signed",
        { items: [ARTICLES] },
        CLEAR_COMPANY,
      ],
      // The same request of a person's contract: the audit has no articles to look for
      [
        17,
        "Residencial Alfa",
        "QD 08 LT 03",
        "Corretor Um",
        "Atendente Ana",
        "pending",
        "signed",
        { items: [ARTICLES] },
        CLEAR,
      ],
      // Approved since the bot gave its opinions, and one that is out of every list
      [9, "Residencial Alfa", "QD 05 LT 01", "Corretor Um", null, "approved"],
      [10, "Residencial Alfa", "QD 05 LT 02", "Corretor Um", null, "approved"],
      [11, "Residencial Alfa", "QD 06 LT 01", "Corretor Um", null, "cancelled"],
    ],
    SEEN,
  );
  await seed.insertContracts(
    readingId,
    [
      [
        21,
        "Jardim Beta",
        "QD 01 LT 01",
        "Corretor Três",
        "Atendente Bia",
        "in_review",
        null,
        null,
        { verdict: "findings", findings: [NO_SECOND_ADDRESS] },
      ],
    ],
    { city: BETA, ...SEEN },
  );

  // What the bot said of some of them on earlier nights
  await seed.insertReviews(9, [
    { verdict: "pendency", at: "2026-12-02T06:30:00Z" },
    { verdict: "approve", at: "2026-12-03T06:30:00Z" },
  ]);
  await seed.insertReviews(10, [
    { verdict: "signature", at: "2026-12-03T06:30:00Z", status: "in_review" },
  ]);
  // A reviewer asked for the proof of address after the bot had nothing against the contract
  await seed.insertReviews(4, [
    { verdict: "approve", at: "2026-12-02T06:30:00Z" },
    {
      verdict: "pendency",
      at: "2026-12-03T06:30:00Z",
      reasons: [{ kind: "request", subject: "address_proof" }],
    },
  ]);
  // What the bot itself came to see is not a reviewer asking: the audit that ran afterwards, and a
  // request that was already in a chat it had not read
  await seed.insertReviews(6, [
    {
      verdict: "unknown",
      at: "2026-12-02T06:30:00Z",
      status: "awaiting",
      reasons: [{ kind: "unaudited" }],
    },
    {
      verdict: "pendency",
      at: "2026-12-03T06:30:00Z",
      status: "awaiting",
      reasons: [{ kind: "finding", finding: NO_SECOND_ADDRESS }],
    },
  ]);
  // Nor is a request the old rules did not look for: in review, they left the chat out
  await seed.insertReviews(5, [
    {
      verdict: "signature",
      at: "2026-12-02T06:30:00Z",
      status: "in_review",
      rules: "2",
      reasons: [{ kind: "signature_unchecked" }],
    },
    {
      verdict: "pendency",
      at: "2026-12-03T06:30:00Z",
      status: "in_review",
      rules: "3",
      reasons: [{ kind: "request", subject: "identity_document" }],
    },
  ]);
  await seed.insertReviews(14, [
    {
      verdict: "unknown",
      at: "2026-12-02T06:30:00Z",
      status: "in_review",
      reasons: [{ kind: "chat_unread" }],
    },
    {
      verdict: "pendency",
      at: "2026-12-03T06:30:00Z",
      status: "in_review",
      reasons: [{ kind: "request", subject: "identity_document" }],
    },
  ]);
});

async function get(query = "", options) {
  return fetch(
    `${orchestrator.origin}/api/v1/reviews${query}`,
    options ?? (await orchestrator.asAdministrator()),
  );
}

const codesOf = (body) =>
  body.contracts.map((contract) => contract.source_code);

describe("GET /api/v1/reviews", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await get("", {});
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:audit"),
      );
    });
  });

  describe("User who may search but is not an administrator", () => {
    test("Is refused", async () => {
      const response = await get("", await orchestrator.asOperator());
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:audit"),
      );
    });
  });

  describe("Administrator", () => {
    test("Gets the contracts that can be approved, and the counts of all the ones on their way", async () => {
      const response = await get();
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");

      expect(await response.json()).toEqual({
        latestReading: {
          id: readingId,
          finished_at: "2026-12-04T18:00:00.000Z",
          position_at: "2026-12-04T18:00:00.000Z",
        },
        cities: [
          { name: "Cidade Alfa", total: 14 },
          { name: "Cidade Beta", total: 1 },
        ],
        city: null,
        developments: [
          { name: "Jardim Beta", total: 1 },
          { name: "Residencial Alfa", total: 14 },
        ],
        development: null,
        verdict: "approve",
        verdict_counts: {
          all: 15,
          approve: 3,
          signature: 1,
          recheck: 3,
          pendency: 5,
          unknown: 3,
        },
        shadow: {
          since: "2026-12-02T06:30:00.000Z",
          verdicts: [
            { verdict: "approve", approved: 1, turned_pendency: 1, decided: 2 },
            {
              verdict: "signature",
              approved: 1,
              turned_pendency: 0,
              decided: 1,
            },
            { verdict: "recheck", approved: 0, turned_pendency: 0, decided: 0 },
            {
              verdict: "pendency",
              approved: 0,
              turned_pendency: 0,
              decided: 0,
            },
            { verdict: "unknown", approved: 0, turned_pendency: 0, decided: 0 },
          ],
        },
        contracts: [
          {
            source_code: 1,
            city: "Cidade Alfa",
            development: "Residencial Alfa",
            identifier: "QD 01 LT 02",
            block: "01",
            lot: "02",
            broker: "Corretor Um",
            reviewer: "Atendente Ana",
            status: "pending",
            sent_at: "2026-12-01T13:00:00.000Z",
            verdict: "approve",
            reasons: [],
            audited_at: expect.any(String),
            last_message: null,
          },
          {
            source_code: 5,
            city: "Cidade Alfa",
            development: "Residencial Alfa",
            identifier: "QD 03 LT 01",
            block: "03",
            lot: "01",
            broker: "Corretor Dois",
            reviewer: "Atendente Bia",
            status: "in_review",
            sent_at: "2026-12-01T13:00:00.000Z",
            verdict: "approve",
            reasons: [],
            audited_at: expect.any(String),
            last_message: null,
          },
          {
            source_code: 15,
            city: "Cidade Alfa",
            development: "Residencial Alfa",
            identifier: "QD 08 LT 01",
            block: "08",
            lot: "01",
            broker: "Corretor Um",
            reviewer: "Atendente Ana",
            status: "pending",
            sent_at: "2026-12-01T13:00:00.000Z",
            verdict: "approve",
            reasons: [],
            audited_at: expect.any(String),
            last_message: null,
          },
        ],
      });
    });

    test("Never shows the client's name nor the words of a request", async () => {
      const text = await (await get("?verdict=all")).text();

      expect(text).not.toContain("Cliente Secreto");
      expect(text).not.toContain("ANEXAR COMPROVANTE");
      expect(text).not.toContain("ilegível");
      expect(text).not.toContain("poderes");
    });

    test("With every opinion, by block and lot, and the reasons of each", async () => {
      const responseBody = await (await get("?verdict=all")).json();

      expect(codesOf(responseBody)).toEqual([
        2, 1, 3, 4, 5, 6, 7, 8, 12, 13, 14, 15, 16, 17, 21,
      ]);
      expect(
        Object.fromEntries(
          responseBody.contracts.map((contract) => [
            contract.source_code,
            [contract.verdict, contract.reasons],
          ]),
        ),
      ).toEqual({
        1: ["approve", []],
        2: ["signature", [{ kind: "signature", state: "missing_buyer" }]],
        3: ["recheck", [{ kind: "answered", subject: "second_address" }]],
        // The finding says the second address, so its request is not repeated; the proof of address
        // may be attached under another type, so its request stands
        4: [
          "pendency",
          [
            { kind: "finding", finding: NO_SECOND_ADDRESS },
            { kind: "request", subject: "address_proof" },
            { kind: "look", finding: MAYBE_NO_ADDRESS_PROOF },
          ],
        ],
        // In review, with everything seen in the night before: as any other
        5: ["approve", []],
        6: [
          "unknown",
          [
            { kind: "unaudited" },
            { kind: "chat_unread" },
            { kind: "signature_unchecked" },
          ],
        ],
        7: [
          "unknown",
          [
            { kind: "registration", state: "not_found" },
            { kind: "chat_unread" },
          ],
        ],
        8: ["pendency", [{ kind: "request", subject: "identity_document" }]],
        12: ["recheck", [{ kind: "new_file", subject: "identity_document" }]],
        13: ["pendency", [{ kind: "request", subject: "identity_document" }]],
        // What was seen more than a day before the reading does not count
        14: [
          "unknown",
          [{ kind: "chat_unread" }, { kind: "signature_unchecked" }],
        ],
        15: ["approve", []],
        16: ["recheck", [{ kind: "answered", subject: "articles" }]],
        17: ["pendency", [{ kind: "request", subject: "articles" }]],
        21: [
          "pendency",
          [
            { kind: "finding", finding: NO_SECOND_ADDRESS },
            { kind: "chat_unread" },
            { kind: "signature_unchecked" },
          ],
        ],
      });
    });

    test("Says who wrote last only where the chat was read not long ago", async () => {
      const responseBody = await (await get("?verdict=all")).json();
      const lastMessageOf = (code) =>
        responseBody.contracts.find((contract) => contract.source_code === code)
          .last_message;

      expect(lastMessageOf(3)).toEqual({
        from: "broker",
        at: "2026-12-02T12:00:00.000Z",
      });
      expect(lastMessageOf(14)).toBeNull();
    });

    test("With one opinion", async () => {
      expect(codesOf(await (await get("?verdict=recheck")).json())).toEqual([
        3, 12, 16,
      ]);
      expect(codesOf(await (await get("?verdict=pendency")).json())).toEqual([
        4, 8, 13, 17, 21,
      ]);
    });

    test("With one city and development", async () => {
      const responseBody = await (
        await get("?city=Cidade+Beta&development=Jardim+Beta&verdict=all")
      ).json();

      expect(responseBody).toMatchObject({
        city: "Cidade Beta",
        development: "Jardim Beta",
        developments: [{ name: "Jardim Beta", total: 1 }],
        verdict_counts: { all: 1, pendency: 1, approve: 0 },
        // No opinion was kept of a contract of this city yet
        shadow: null,
      });
      expect(codesOf(responseBody)).toEqual([21]);
    });

    test("With an opinion that does not exist", async () => {
      const response = await get("?verdict=talvez");
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        name: "ValidationError",
        message:
          'Parecer desconhecido: use "all", "approve", "signature", "recheck", "pendency", "unknown".',
        action: "Confira os dados enviados e tente de novo.",
        status_code: 400,
      });
    });
  });

  describe("Administrator limited to some cities", () => {
    test("Gets the contracts and the counts of its cities only", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: ["20"],
      });

      const responseBody = await (
        await get("?verdict=all", { headers: { cookie } })
      ).json();

      expect(responseBody).toMatchObject({
        cities: [{ name: "Cidade Beta", total: 1 }],
        developments: [{ name: "Jardim Beta", total: 1 }],
        verdict_counts: { all: 1, pendency: 1 },
        shadow: null,
      });
      expect(codesOf(responseBody)).toEqual([21]);
    });

    test("Seeing no city, gets nothing", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: [],
      });

      const responseBody = await (
        await get("?verdict=all", { headers: { cookie } })
      ).json();

      expect(responseBody).toMatchObject({
        cities: [],
        developments: [],
        verdict_counts: { all: 0 },
        shadow: null,
        contracts: [],
      });
    });
  });

  describe("With the registration read some days ago", () => {
    async function readHoursAgo(code, hours) {
      await database.query({
        text: `
          UPDATE contract_audits SET audited_at = now() - $2 * interval '1 hour'
          FROM contracts
          WHERE contracts.id = contract_audits.contract_id AND contracts.source_code = $1;
        `,
        values: [code, hours],
      });
    }

    test("Never says a contract may be approved more than two days after it", async () => {
      await readHoursAgo(1, 49);
      await readHoursAgo(5, 47);
      await readHoursAgo(2, 49);
      await readHoursAgo(4, 49);

      const { contracts } = await (await get("?verdict=all")).json();
      const opinionOf = (code) => {
        const { verdict, reasons } = contracts.find(
          (contract) => contract.source_code === code,
        );
        return [verdict, reasons];
      };

      expect(opinionOf(1)).toEqual(["recheck", [{ kind: "old_registration" }]]);
      expect(opinionOf(5)).toEqual(["approve", []]);
      // The signature still decides, and the registration has to be read again too
      expect(opinionOf(2)).toEqual([
        "signature",
        [
          { kind: "signature", state: "missing_buyer" },
          { kind: "old_registration" },
        ],
      ]);
      // With something else to do first, its age says nothing more
      expect(opinionOf(4)).toEqual([
        "pendency",
        [
          { kind: "finding", finding: NO_SECOND_ADDRESS },
          { kind: "request", subject: "address_proof" },
          { kind: "look", finding: MAYBE_NO_ADDRESS_PROOF },
        ],
      ]);
    });
  });

  describe("After a reading of only some cities", () => {
    test("Says when the contracts of the city chosen were read, or the oldest of the cities", async () => {
      // Cidade Beta came as the reading before saw it, 6 hours earlier
      const readingId = await seed.insertDoneReading({
        at: "2026-12-06T18:00:00Z",
        cities: [
          seed.CITY,
          { code: "20", name: "Cidade Beta", readAt: "2026-12-06T12:00:00Z" },
        ],
      });
      await seed.insertContracts(readingId, [
        [31, "Residencial Alfa", "QD 1 LT 1", "Ana", "Bia", "pending", null],
      ]);
      await seed.insertContracts(
        readingId,
        [[32, "Jardim Beta", "QD 1 LT 2", "Caio", "Edu", "pending", null]],
        { city: { code: "20", name: "Cidade Beta" } },
      );

      const everyCity = await (await get("?verdict=all")).json();
      const alfa = await (
        await get(`?city=${encodeURIComponent(seed.CITY.name)}&verdict=all`)
      ).json();
      const beta = await (await get("?city=Cidade+Beta&verdict=all")).json();

      expect(everyCity.latestReading).toEqual({
        id: readingId,
        finished_at: "2026-12-06T18:00:00.000Z",
        position_at: "2026-12-06T12:00:00.000Z",
      });
      expect(alfa.latestReading.position_at).toBe("2026-12-06T18:00:00.000Z");
      expect(beta.latestReading.position_at).toBe("2026-12-06T12:00:00.000Z");
    });
  });
});
