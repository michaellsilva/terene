import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };
const BLANK_MOTHER = {
  kind: "blank_field",
  id: "mother_name",
  label: "Nome da mãe",
};
const NO_SECOND_ADDRESS = { kind: "second_address", state: "blank" };
const FEW_REFERENCES = { kind: "reference_contacts", count: 1, minimum: 2 };
// A document that may be attached under another type: something to look at, not a finding
const MAYBE_NO_IDENTITY = {
  kind: "missing_attachment",
  id: "identity",
  label: "Documento de identidade",
  kinds: ["identity"],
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
const REFUSED =
  "O sistema de origem recusou a consulta do cadastro do cliente (HTTP 500).";
const NO_ARTICLES = {
  kind: "missing_attachment",
  id: "articles",
  label: "Contrato social",
  kinds: ["company"],
  certain: true,
};

let readingId;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();

  readingId = await seed.insertDoneReading({
    at: "2026-12-04T18:00:00Z",
    cities: [seed.CITY, BETA],
  });
  const audited = (verdict, findings = [], facts) => ({
    verdict,
    findings,
    facts,
    at: "2026-12-01T17:00:00Z",
  });
  await seed.insertContracts(readingId, [
    [
      1,
      "Residencial Alfa",
      "QD 01 LT 02",
      "Corretor Um",
      "Atendente Ana",
      "approved",
      null,
      null,
      audited("findings", [BLANK_MOTHER, NO_SECOND_ADDRESS]),
    ],
    [
      2,
      "Residencial Alfa",
      "QD 01 LT 01",
      "Corretor Um",
      "Atendente Ana",
      "approved",
      null,
      null,
      audited("clear"),
    ],
    [
      3,
      "Residencial Alfa",
      "QD 02 LT 01",
      "Corretor Dois",
      "Atendente Bia",
      "approved_with_pending",
      null,
      // The reviewer asks for the second address, which the audit also found, and for a readable
      // identity document, which only reading the document tells
      {
        items: [
          request("Endereço › CEP", "Falta o endereço secundário"),
          request("Dados Pessoais › Nome", "RG ilegível, anexar de novo"),
        ],
      },
      audited("findings", [NO_SECOND_ADDRESS, MAYBE_NO_IDENTITY]),
    ],
    [
      4,
      "Residencial Alfa",
      "QD 02 LT 02",
      "Corretor Dois",
      "Atendente Bia",
      "approved",
      null,
      null,
      audited("unknown", [], { person: "not_found" }),
    ],
    // Never audited, and one the external system refused the only time the audit looked
    [5, "Residencial Alfa", "QD 03 LT 01", "Corretor Dois", null, "approved"],
    [
      6,
      "Residencial Alfa",
      "QD 03 LT 02",
      "Corretor Um",
      "Atendente Ana",
      "approved",
      null,
      null,
      { error: REFUSED, at: "2026-12-01T17:00:00Z" },
    ],
    [
      7,
      "Residencial Alfa",
      "QD 04 LT 01",
      "Corretor Um",
      "Atendente Ana",
      "pending",
      null,
      // The reviewers ask for two documents the audit says nothing of, and not for the reference
      // contacts the audit found
      {
        items: [
          request("Dados Pessoais › Nome", "ANEXAR COMPROVANTE DE ENDEREÇO"),
          {
            kind: "missing",
            text: "Certidão de nascimento",
            from: "automatic",
            at: "2026-12-01T15:30:00.000Z",
          },
          {
            kind: "signature",
            role: "buyer",
            from: "automatic",
            at: "2026-12-01T15:30:00.000Z",
          },
          // A person's request that names the company the client works for
          request(
            "Dados Pessoais › Profissão",
            "Informar a empresa onde trabalha",
          ),
        ],
      },
      audited("findings", [FEW_REFERENCES]),
    ],
    // A company: the reviewer asks for the articles of association, which the audit also found missing
    [
      9,
      "Residencial Alfa",
      "QD 05 LT 01",
      "Corretor Um",
      "Atendente Ana",
      "pending",
      null,
      {
        items: [
          request(
            "Dados Pessoais › Nome",
            "Anexar o contrato social da empresa",
          ),
        ],
      },
      audited("findings", [NO_ARTICLES], { person: "found", company: true }),
    ],
    [8, "Residencial Alfa", "QD 04 LT 02", "Corretor Um", null, "cancelled"],
  ]);
  await seed.insertContracts(
    readingId,
    [
      [
        21,
        "Jardim Beta",
        "QD 01 LT 01",
        "Corretor Três",
        "Atendente Bia",
        "approved",
        null,
        null,
        audited("findings", [BLANK_MOTHER]),
      ],
    ],
    { city: BETA },
  );
});

async function get(query = "", options) {
  return fetch(
    `${orchestrator.origin}/api/v1/audits${query}`,
    options ?? (await orchestrator.asAdministrator()),
  );
}

// "2026-12-24", today in Brasília
function today() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
  }).format(new Date());
}

const codesOf = (body) =>
  body.contracts.map((contract) => contract.source_code);

describe("GET /api/v1/audits", () => {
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
    test("Gets the approved contracts with findings, and the counts of all the approved", async () => {
      const response = await get("?period=all");
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");

      const responseBody = await response.json();

      expect(responseBody).toEqual({
        latestReading: {
          id: readingId,
          finished_at: "2026-12-04T18:00:00.000Z",
          position_at: "2026-12-04T18:00:00.000Z",
        },
        latestRun: null,
        latestDoneRun: null,
        // The places count the approved ones, the group asked for
        cities: [
          { name: "Cidade Alfa", total: 6 },
          { name: "Cidade Beta", total: 1 },
        ],
        city: null,
        developments: [
          { name: "Jardim Beta", total: 1 },
          { name: "Residencial Alfa", total: 6 },
        ],
        development: null,
        scope: "approved",
        scope_counts: { approved: 7, open: 2 },
        period: "all",
        // Nobody knows when these were approved
        today: { day: today(), total: 0, audited: 0, findings: 0 },
        verdict: "findings",
        verdict_counts: {
          all: 7,
          findings: 3,
          clear: 1,
          unknown: 1,
          unaudited: 2,
        },
        finding_counts: [
          {
            key: "second_address:blank",
            label: "Endereço secundário em branco",
            group: "registration",
            count: 2,
          },
          {
            key: "blank_field:mother_name",
            label: "Nome da mãe em branco",
            group: "registration",
            count: 2,
          },
        ],
        reviewers: [
          {
            reviewer: "Atendente Bia",
            total: 3,
            findings: 2,
            clear: 0,
            unknown: 1,
            unaudited: 0,
          },
          {
            reviewer: "Atendente Ana",
            total: 3,
            findings: 1,
            clear: 1,
            unknown: 0,
            unaudited: 1,
          },
          {
            reviewer: null,
            total: 1,
            findings: 0,
            clear: 0,
            unknown: 0,
            unaudited: 1,
          },
        ],
        // Only the third contract has its chat read
        agreement: {
          compared: 1,
          subjects: [
            {
              subject: "second_address",
              label: "Endereço secundário",
              asked: 1,
              matched: 1,
              beyond: 0,
              audit_only: 0,
            },
            {
              subject: "identity_document",
              label: "Documento de identidade",
              asked: 0,
              matched: 0,
              beyond: 1,
              audit_only: 0,
            },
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
            status: "approved",
            sent_at: "2026-12-01T13:00:00.000Z",
            approved_at: null,
            verdict: "findings",
            findings: [BLANK_MOTHER, NO_SECOND_ADDRESS],
            facts: { person: "found" },
            audited_at: "2026-12-01T17:00:00.000Z",
            error: null,
            checked_at: "2026-12-01T17:00:00.000Z",
          },
          expect.objectContaining({
            source_code: 3,
            status: "approved_with_pending",
            findings: [NO_SECOND_ADDRESS, MAYBE_NO_IDENTITY],
          }),
          expect.objectContaining({ source_code: 21, city: "Cidade Beta" }),
        ],
      });
    });

    test("Never shows the client's name", async () => {
      const response = await get("?verdict=all&period=all");

      expect(await response.text()).not.toContain("Cliente Secreto");
    });

    test("With every verdict, by block and lot", async () => {
      const responseBody = await (await get("?verdict=all&period=all")).json();

      expect(codesOf(responseBody)).toEqual([2, 1, 3, 4, 5, 6, 21]);
      expect(
        Object.fromEntries(
          responseBody.contracts.map((contract) => [
            contract.source_code,
            contract.verdict,
          ]),
        ),
      ).toEqual({
        1: "findings",
        2: "clear",
        3: "findings",
        4: "unknown",
        5: "unaudited",
        6: "unaudited",
        21: "findings",
      });
      expect(responseBody.contracts[4]).toMatchObject({
        source_code: 5,
        findings: [],
        facts: null,
        audited_at: null,
        error: null,
        checked_at: null,
      });
      expect(responseBody.contracts[5]).toMatchObject({
        source_code: 6,
        findings: [],
        audited_at: null,
        error: REFUSED,
        checked_at: "2026-12-01T17:00:00.000Z",
      });
    });

    test("With one verdict", async () => {
      expect(
        codesOf(await (await get("?verdict=unknown&period=all")).json()),
      ).toEqual([4]);
      expect(
        codesOf(await (await get("?verdict=unaudited&period=all")).json()),
      ).toEqual([5, 6]);
    });

    test("With the contracts still on their way", async () => {
      const responseBody = await (await get("?scope=open")).json();

      expect(responseBody).toMatchObject({
        cities: [{ name: "Cidade Alfa", total: 2 }],
        scope: "open",
        verdict_counts: {
          all: 2,
          findings: 2,
          clear: 0,
          unknown: 0,
          unaudited: 0,
        },
        finding_counts: [
          {
            key: "missing_attachment:articles",
            label: "Falta anexar: contrato social",
            group: "attachment",
            count: 1,
          },
          {
            key: "reference_contacts",
            label: "Menos de 2 contatos de referência",
            group: "registration",
            count: 1,
          },
        ],
      });
      expect(codesOf(responseBody)).toEqual([7, 9]);
    });

    test("Sets the audit next to what the reviewers ask for in the chat", async () => {
      const responseBody = await (await get("?scope=open")).json();

      // A company's documents are compared only in a company's contract
      expect(responseBody.agreement).toEqual({
        compared: 2,
        subjects: [
          {
            subject: "reference_contacts",
            label: "Contatos de referência",
            asked: 0,
            matched: 0,
            beyond: 0,
            audit_only: 1,
          },
          {
            subject: "address_proof",
            label: "Comprovante de endereço",
            asked: 1,
            matched: 0,
            beyond: 0,
            audit_only: 0,
          },
          {
            subject: "civil_certificate",
            label: "Certidão e estado civil",
            asked: 1,
            matched: 0,
            beyond: 0,
            audit_only: 0,
          },
          {
            subject: "articles",
            label: "Contrato social",
            asked: 1,
            matched: 1,
            beyond: 0,
            audit_only: 0,
          },
        ],
      });
      expect(JSON.stringify(responseBody)).not.toContain("ANEXAR COMPROVANTE");
    });

    test("With one city and development", async () => {
      const responseBody = await (
        await get(
          "?city=Cidade+Beta&development=Jardim+Beta&verdict=all&period=all",
        )
      ).json();

      expect(responseBody).toMatchObject({
        city: "Cidade Beta",
        development: "Jardim Beta",
        developments: [{ name: "Jardim Beta", total: 1 }],
        scope_counts: { approved: 1, open: 0 },
        verdict_counts: { all: 1, findings: 1 },
        reviewers: [{ reviewer: "Atendente Bia", total: 1, findings: 1 }],
      });
      expect(codesOf(responseBody)).toEqual([21]);
    });

    test("With a group that does not exist", async () => {
      const response = await get("?scope=tudo");
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        name: "ValidationError",
        message: 'Grupo desconhecido: use "approved", "open".',
        action: "Confira os dados enviados e tente de novo.",
        status_code: 400,
      });
    });

    test("With a verdict that does not exist", async () => {
      const response = await get("?verdict=talvez");
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        name: "ValidationError",
        message:
          'Resultado desconhecido: use "all", "findings", "clear", "unknown", "unaudited".',
      });
    });

    test("With a period that does not exist", async () => {
      const response = await get("?period=ontem");
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        name: "ValidationError",
        message: 'Período desconhecido: use "today", "all".',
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
        await get("?verdict=all&period=all", { headers: { cookie } })
      ).json();

      expect(responseBody).toMatchObject({
        cities: [{ name: "Cidade Beta", total: 1 }],
        developments: [{ name: "Jardim Beta", total: 1 }],
        scope_counts: { approved: 1, open: 0 },
        verdict_counts: { all: 1, findings: 1, clear: 0 },
        finding_counts: [
          {
            key: "blank_field:mother_name",
            label: "Nome da mãe em branco",
            group: "registration",
            count: 1,
          },
        ],
        reviewers: [{ reviewer: "Atendente Bia", total: 1 }],
      });
      expect(codesOf(responseBody)).toEqual([21]);
    });

    test("Seeing no city, gets nothing", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: [],
      });

      const responseBody = await (
        await get("?verdict=all&period=all", { headers: { cookie } })
      ).json();

      expect(responseBody).toMatchObject({
        cities: [],
        developments: [],
        verdict_counts: { all: 0 },
        finding_counts: [],
        reviewers: [],
        contracts: [],
      });
    });
  });

  // Last, since it moves the approvals of some contracts to today
  describe("With contracts approved today", () => {
    beforeAll(async () => {
      // The registration of the first was read after the approval; of the second, before it; the fifth
      // was never read. The third one was approved yesterday.
      await database.query(`
        UPDATE contracts SET status_since = CASE source_code
          WHEN 3 THEN date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo')
            AT TIME ZONE 'America/Sao_Paulo' - interval '1 second'
          ELSE now()
        END
        WHERE source_code IN (1, 2, 3, 5, 21);
      `);
      await database.query(`
        UPDATE contract_audits SET audited_at = now() + interval '1 second'
        FROM contracts
        WHERE contracts.id = contract_audits.contract_id AND contracts.source_code IN (1, 21);
      `);
    });

    test("Gets only them unless asked for all, with how many were read since the approval", async () => {
      const responseBody = await (await get("?verdict=all")).json();

      expect(codesOf(responseBody)).toEqual([2, 1, 5, 21]);
      expect(responseBody).toMatchObject({
        period: "today",
        today: { day: today(), total: 4, audited: 2, findings: 2 },
        // The places count every approved one, so the city chosen in another tab is still here
        cities: [
          { name: "Cidade Alfa", total: 6 },
          { name: "Cidade Beta", total: 1 },
        ],
        scope_counts: { approved: 7, open: 2 },
        verdict_counts: {
          all: 4,
          findings: 2,
          clear: 1,
          unknown: 0,
          unaudited: 1,
        },
      });
      expect(responseBody.contracts[0].approved_at).toEqual(expect.any(String));
    });

    test("Counts the day of the city chosen, whatever the period", async () => {
      const responseBody = await (
        await get("?city=Cidade+Beta&verdict=all&period=all")
      ).json();

      expect(responseBody.today).toEqual({
        day: today(),
        total: 1,
        audited: 1,
        findings: 1,
      });
    });

    test("Counts the day of the cities the account sees", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: ["20"],
      });
      const responseBody = await (
        await get("?verdict=all", { headers: { cookie } })
      ).json();

      expect(responseBody.today).toMatchObject({ total: 1 });
      expect(codesOf(responseBody)).toEqual([21]);
    });

    test("The contracts on their way have no period", async () => {
      expect(codesOf(await (await get("?scope=open")).json())).toEqual([7, 9]);
    });
  });
});
