import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import database from "#infra/database.js";
import fakeDocuments from "#tests/fake-documents.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const {
  STATUS,
  PERSON,
  PHONE,
  LINKED,
  FILE,
  sourceContract,
  approvedToday,
  sourcePerson,
} = fakeSource;
const HTTP_500 =
  "O sistema de origem recusou a consulta do cadastro do cliente (HTTP 500).";
const { picture, pdf, scanned } = fakeDocuments;
// What invented documents say, with the words tests/fake-source.profile.json recognizes each by
const CARD = [
  "IDENTITY CARD",
  "Republic of Nowhere",
  "Name: Fulano Secreto",
  "Born 01/02/1990",
];
const BILL = [
  "WATER AND POWER COMPANY",
  "MONTHLY BILL",
  "Customer: Fulano Secreto",
  "Consumption 120 kWh",
  "Due date 10/12/2026",
];
const BIRTH = ["CIVIL REGISTRY", "BIRTH CERTIFICATE", "Name: Fulano Secreto"];
const WEDDING = [
  "CIVIL REGISTRY",
  "MARRIAGE CERTIFICATE",
  "Name: Fulano Secreto",
];
const ARTICLES = [
  "ARTICLES OF ASSOCIATION",
  "Company Secreta Ltda",
  "Partner: Fulano Secreto",
];
// A paper that is none of the documents the profile knows
const LETTER = [
  "Dear neighbour Fulano Secreto,",
  "the garden party is on Sunday.",
  "Bring the children and a cake.",
];
const MISSING_ADDRESS_PROOF = {
  kind: "missing_attachment",
  id: "address_proof",
  label: "Comprovante de endereço",
  kinds: ["address_proof"],
};

let source;
let worker;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  source = await fakeSource.start();
  worker = await orchestrator.startWorker();
});

afterAll(async () => {
  await orchestrator.stopWorker(worker);
  await source.close();
});

beforeEach(async () => {
  source.reset();
  await database.query(
    "TRUNCATE readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, bot_attendances, bot_attendance_steps;",
  );
});

async function read(contracts) {
  source.setContracts(contracts);
  const { id } = await orchestrator.requestReading();
  const reading = await orchestrator.waitForReading(id);
  expect(reading.status).toBe("done");
  return reading;
}

async function audit() {
  const { id } = await orchestrator.requestAuditRun();
  return orchestrator.waitForAuditRun(id);
}

async function list(query = {}) {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/audits?${new URLSearchParams({ verdict: "all", ...query })}`,
    await orchestrator.asAdministrator(),
  );
  expect(response.status).toBe(200);
  return response.json();
}

function bySourceCode(body) {
  return Object.fromEntries(
    body.contracts.map((contract) => [contract.source_code, contract]),
  );
}

function verdictsOf(body) {
  return Object.fromEntries(
    body.contracts.map((contract) => [contract.source_code, contract.verdict]),
  );
}

// The spouse of the client of contract `id`, with a registration of their own
function spouseOf(id, overrides = {}) {
  return sourcePerson(id, {
    document: `8${String(id).padStart(10, "0")}`,
    name: `Cônjuge ${id}`,
    marital: "Married",
    regime: "Partial",
    files: [FILE.identity],
    ...overrides,
  });
}

// The representative of the company of contract `id`, with a registration of their own
function representativeOf(id, overrides = {}) {
  return sourcePerson(id, {
    document: `6${String(id).padStart(10, "0")}`,
    name: `Representante ${id}`,
    files: [],
    ...overrides,
  });
}

// The registration of a company, client of contract `id`: none of a person's fields, the
// representative linked, and the documents a company has to have attached
function companyOf(id, representative, overrides = {}) {
  return sourcePerson(id, {
    kind: PERSON.company,
    born: "",
    marital: "",
    mother: "",
    job: "",
    idNumber: "",
    origin: 0,
    linked: representative
      ? [{ document: representative.document, role: LINKED.representative }]
      : [],
    files: [FILE.articles, FILE.identity, FILE.addressProof],
    ...overrides,
  });
}

function married(id, spouse, overrides = {}) {
  return sourcePerson(id, {
    marital: "Married",
    regime: "Partial",
    linked: spouse ? [{ document: spouse.document, role: LINKED.spouse }] : [],
    files: [FILE.identity, FILE.addressProof, FILE.marriageCertificate],
    ...overrides,
  });
}

// The clients whose registration the runs asked for: each is first searched by the seller of the contract
function searchedClients() {
  return source.state.peopleSearches
    .filter(({ seller }) => seller !== "")
    .map(({ name }) => name)
    .sort();
}

describe("Worker process", () => {
  describe("Auditing the registration of the clients", () => {
    test("Reads the registration of each contract's client and saves what is missing", async () => {
      const reading = await read([
        approvedToday(1),
        approvedToday(2),
        approvedToday(3),
        approvedToday(4),
        approvedToday(5),
        approvedToday(6),
        approvedToday(7),
        approvedToday(8),
        approvedToday(9),
        // Neither the ones on their way nor the ones approved another day
        sourceContract(11, { review: { status: STATUS.pending } }),
        sourceContract(12, {
          review: { status: STATUS.approved, since: "2026-12-01T11:00:00" },
        }),
        sourceContract(13),
        sourceContract(10, { review: { status: STATUS.cancelled } }),
      ]);
      const spouse6 = spouseOf(6);
      const spouse7 = spouseOf(7, { mother: "", job: null, files: [] });
      source.setPeople([
        // Nothing to fix
        sourcePerson(1),
        // Required fields in blank, a code that means "none" and an e-mail that is not one
        sourcePerson(2, {
          born: null,
          mother: "  ",
          origin: 0,
          email: "cliente2 em example.com",
        }),
        // No second address and one reference contact
        sourcePerson(3, {
          other: { street: "", number: null, zip: "" },
          phones: [
            { type: PHONE.mobile, number: "82999990000" },
            { type: PHONE.reference, number: "82999990001" },
          ],
        }),
        // The second address copies the first, and no phone at all
        sourcePerson(4, {
          other: { street: "Rua Um", number: "10", zip: "57000000" },
          phones: [],
        }),
        // Half a second address; three phones of the client count as two contacts
        sourcePerson(5, {
          other: { street: "Rua Dois", number: "", zip: "57000001" },
          phones: [
            { type: PHONE.mobile, number: "82999990000" },
            { type: PHONE.mobile, number: "82999990003" },
            { type: PHONE.mobile, number: "82999990004" },
          ],
        }),
        // Married, everything in place: the spouse's document is in the spouse's own registration
        married(6, spouse6),
        spouse6,
        // Married without the regime, the spouse with blanks and no document of the spouse anywhere
        married(7, spouse7, { regime: "" }),
        spouse7,
        // Married with nobody linked, and no document attached at all
        married(8, null, { files: [] }),
        sourcePerson(9, { files: [FILE.identity] }),
      ]);

      const result = await audit();

      expect(result).toEqual({
        id: result.id,
        status: "done",
        scope: "approved",
        reading_id: reading.id,
        reading_finished_at: reading.finished_at,
        target_count: 9,
        waiting_count: 0,
        audited_count: 9,
        failed_count: 0,
        cities: [
          {
            code: "10",
            target_count: 9,
            waiting_count: 0,
            audited_count: 9,
            failed_count: 0,
          },
        ],
        error: null,
        created_at: result.created_at,
        started_at: result.started_at,
        finished_at: result.finished_at,
      });

      const approved = await list();
      const contracts = bySourceCode(approved);

      expect(verdictsOf(approved)).toEqual({
        1: "clear",
        2: "findings",
        3: "findings",
        4: "findings",
        5: "findings",
        6: "clear",
        7: "findings",
        8: "findings",
        9: "findings",
      });
      expect(contracts[1]).toEqual({
        source_code: 1,
        city: "Cidade Alfa",
        development: "Residencial Alfa",
        identifier: "QD 01 LT 01",
        block: "01",
        lot: "01",
        broker: "Corretor Teste",
        reviewer: "Conferente Teste",
        status: "approved",
        sent_at: "2026-12-01T13:00:00.000Z",
        approved_at: contracts[1].approved_at,
        verdict: "clear",
        findings: [],
        facts: {
          person: "found",
          outside_seller: false,
          attachments: 3,
          phones: 3,
          reference_contacts: 2,
        },
        audited_at: contracts[1].audited_at,
        error: null,
        checked_at: contracts[1].checked_at,
      });
      expect(contracts[2].findings).toEqual([
        { kind: "blank_field", id: "birth_date", label: "Nascimento" },
        { kind: "blank_field", id: "mother_name", label: "Nome da mãe" },
        { kind: "blank_field", id: "origin", label: "Origem do contato" },
        { kind: "invalid_email" },
      ]);
      expect(contracts[3].findings).toEqual([
        { kind: "second_address", state: "blank" },
        { kind: "reference_contacts", count: 1, minimum: 2 },
      ]);
      expect(contracts[4].findings).toEqual([
        { kind: "second_address", state: "same" },
        { kind: "reference_contacts", count: 0, minimum: 2 },
      ]);
      expect(contracts[5].findings).toEqual([
        { kind: "second_address", state: "partial" },
      ]);
      expect(contracts[7].findings).toEqual([
        { kind: "blank_field", id: "regime", label: "Regime de bens" },
        { kind: "blank_spouse_field", id: "mother_name", label: "Nome da mãe" },
        { kind: "blank_spouse_field", id: "job", label: "Profissão" },
        {
          kind: "missing_attachment",
          id: "spouse_identity",
          label: "Documento do cônjuge",
          kinds: ["spouse_identity"],
          certain: true,
        },
      ]);
      expect(contracts[8].findings).toEqual([
        { kind: "spouse_missing" },
        {
          kind: "missing_attachment",
          id: "identity",
          label: "Documento de identidade",
          kinds: ["identity"],
          certain: true,
        },
        {
          kind: "missing_attachment",
          id: "address_proof",
          label: "Comprovante de endereço",
          kinds: ["address_proof"],
          certain: true,
        },
        {
          kind: "missing_attachment",
          id: "marriage_certificate",
          label: "Certidão de casamento",
          kinds: ["marriage_certificate", "annotation"],
          certain: true,
        },
        {
          kind: "missing_attachment",
          id: "spouse_identity",
          label: "Documento do cônjuge",
          kinds: ["spouse_identity"],
          certain: true,
        },
      ]);

      expect(contracts[9].findings).toEqual([
        {
          kind: "missing_attachment",
          id: "address_proof",
          label: "Comprovante de endereço",
          kinds: ["address_proof"],
          certain: true,
        },
        {
          kind: "missing_attachment",
          id: "birth_certificate",
          label: "Certidão de nascimento",
          kinds: ["birth_certificate"],
          certain: true,
        },
      ]);

      // The counts of the ones approved today, whatever the verdict asked for, and of all of them
      expect(approved.scope_counts).toEqual({ approved: 11, open: 1 });
      expect(approved.verdict_counts).toEqual({
        all: 9,
        findings: 7,
        clear: 2,
        unknown: 0,
        unaudited: 0,
      });
      // The most common findings first
      expect(approved.finding_counts.slice(0, 3)).toEqual([
        {
          key: "missing_attachment:address_proof",
          label: "Falta anexar: comprovante de endereço",
          group: "attachment",
          count: 2,
        },
        {
          key: "missing_attachment:spouse_identity",
          label: "Falta anexar: documento do cônjuge",
          group: "attachment",
          count: 2,
        },
        {
          key: "reference_contacts",
          label: "Menos de 2 contatos de referência",
          group: "registration",
          count: 2,
        },
      ]);
      expect(approved.finding_counts).toContainEqual({
        key: "blank_field:birth_date",
        label: "Nascimento em branco",
        group: "registration",
        count: 1,
      });
      expect(approved.reviewers).toEqual([
        {
          reviewer: "Conferente Teste",
          total: 9,
          findings: 7,
          clear: 2,
          unknown: 0,
          unaudited: 0,
        },
      ]);

      // Each client is searched among the seller's, and the spouses are read by their document
      expect(source.state.peopleSearches).toHaveLength(9);
      expect(source.state.peopleSearches).toContainEqual({
        name: "Cliente 1",
        seller: "vendedor.teste",
      });
      expect(source.state.personRequests).toHaveLength(11);
    });

    test("Keeps no personal data of the registration", async () => {
      await read([approvedToday(1), approvedToday(2)]);
      const spouse = spouseOf(2, { mother: "" });
      source.setPeople([
        sourcePerson(1, { mother: "" }),
        married(2, spouse, { regime: "" }),
        spouse,
      ]);

      const result = await audit();
      expect(result.audited_count).toBe(2);

      const saved = await database.query(
        "SELECT contract_audits::text AS row FROM contract_audits UNION ALL SELECT audit_runs::text FROM audit_runs;",
      );
      const text = saved.rows.map(({ row }) => row).join("\n");

      for (const secret of [
        "90000000001",
        "90000000002",
        "80000000002",
        "example.com",
        "Mãe do Cliente",
        "Cônjuge 2",
        "8299999",
        "57000000",
        "Rua Um",
        "1234567",
        "01/02/1990",
        "files.example.com",
        "Single",
        "Married",
      ]) {
        expect(text).not.toContain(secret);
      }
    });

    test("Says it could not tell when the client is not found or has a namesake", async () => {
      await read([
        approvedToday(1),
        approvedToday(2),
        approvedToday(4),
        approvedToday(5),
        approvedToday(6),
      ]);
      source.setPeople([
        // 1: nobody with the name. 2: two people with the name, of the same seller
        sourcePerson(2),
        sourcePerson(2, { document: "70000000002" }),
        // 4: registered by another seller, and a longer name that the search finds too
        sourcePerson(4, { seller: "outro.vendedor" }),
        sourcePerson(40, {
          name: "Cliente 4 Junior",
          seller: "vendedor.teste",
        }),
        // 5: the documents may be there under the type people pick for anything
        sourcePerson(5, { files: [FILE.other, FILE.unlisted] }),
        // 6: two documents of identity, and one of them may be the proof of address
        sourcePerson(6, {
          files: [FILE.identity, FILE.driverLicense, FILE.birthCertificate],
        }),
      ]);

      const result = await audit();

      expect(result.status).toBe("done");
      expect(result.audited_count).toBe(5);

      const contracts = bySourceCode(await list());

      expect(contracts[1]).toMatchObject({
        verdict: "unknown",
        findings: [],
        facts: { person: "not_found" },
      });
      expect(contracts[2]).toMatchObject({
        verdict: "unknown",
        findings: [],
        facts: { person: "ambiguous" },
      });
      expect(contracts[4]).toMatchObject({
        verdict: "clear",
        findings: [],
        facts: { person: "found", outside_seller: true },
      });
      expect(contracts[5]).toMatchObject({
        verdict: "unknown",
        findings: [
          {
            kind: "missing_attachment",
            id: "identity",
            label: "Documento de identidade",
            kinds: ["identity"],
            certain: false,
          },
          {
            kind: "missing_attachment",
            id: "address_proof",
            label: "Comprovante de endereço",
            kinds: ["address_proof"],
            certain: false,
          },
          {
            kind: "missing_attachment",
            id: "birth_certificate",
            label: "Certidão de nascimento",
            kinds: ["birth_certificate"],
            certain: false,
          },
        ],
      });

      expect(contracts[6]).toMatchObject({
        verdict: "unknown",
        findings: [
          {
            kind: "missing_attachment",
            id: "address_proof",
            label: "Comprovante de endereço",
            kinds: ["address_proof"],
            certain: false,
          },
        ],
      });

      // The seller's clients first, then everyone's
      expect(
        source.state.peopleSearches.filter(({ name }) => name === "Cliente 1"),
      ).toEqual([
        { name: "Cliente 1", seller: "vendedor.teste" },
        { name: "Cliente 1", seller: "" },
      ]);
      // Nobody's registration is opened without knowing whose it is
      expect(source.state.personRequests).toEqual([
        "90000000006",
        "90000000005",
        "90000000004",
      ]);
    });

    test("Audits a company's registration by the rules of a company", async () => {
      await read([
        approvedToday(1),
        approvedToday(2),
        approvedToday(3),
        approvedToday(4),
      ]);
      const first = representativeOf(1);
      const third = representativeOf(3, { files: [FILE.identity] });
      const fourth = representativeOf(4);
      source.setPeople([
        // 1: everything a company has to have
        companyOf(1, first),
        // 2: no representative and nothing attached, no email, the second address blank and a single
        // phone
        companyOf(2, null, {
          email: "",
          other: { street: "", number: "", zip: "" },
          phones: [{ type: PHONE.mobile, number: "82999990000" }],
          files: [],
        }),
        // 3: the representative's identity card is in the representative's own registration
        companyOf(3, third, { files: [FILE.articles, FILE.addressProof] }),
        // 4: the articles of association in a file of another type
        companyOf(4, fourth, {
          files: [
            { type: FILE.other, content: pdf([ARTICLES]) },
            FILE.identity,
            FILE.addressProof,
          ],
        }),
        first,
        third,
        fourth,
      ]);

      const result = await audit();

      expect(result).toMatchObject({ status: "done", audited_count: 4 });

      const contracts = bySourceCode(await list());

      expect(contracts[1]).toMatchObject({
        verdict: "clear",
        findings: [],
        facts: { person: "found", company: true },
      });
      expect(contracts[2]).toMatchObject({
        verdict: "findings",
        facts: { person: "found", company: true },
      });
      // None of a person's rules: no marital status, no certificate, no personal field left blank
      expect(contracts[2].findings).toEqual([
        { kind: "blank_field", id: "email", label: "E-mail" },
        { kind: "representative_missing" },
        { kind: "second_address", state: "blank" },
        { kind: "reference_contacts", count: 0, minimum: 2 },
        {
          kind: "missing_attachment",
          id: "articles",
          label: "Contrato social",
          kinds: ["company"],
          certain: true,
        },
        {
          kind: "missing_attachment",
          id: "representative_identity",
          label: "Documento do representante",
          kinds: ["identity"],
          certain: true,
        },
        { ...MISSING_ADDRESS_PROOF, certain: true },
      ]);
      expect(contracts[3]).toMatchObject({ verdict: "clear", findings: [] });
      expect(contracts[4]).toMatchObject({
        verdict: "clear",
        findings: [],
        facts: { documents_read: 1 },
      });
      // The representatives' own registrations are read, like a spouse's
      expect(source.state.personRequests).toEqual(
        expect.arrayContaining([
          first.document,
          third.document,
          fourth.document,
        ]),
      );
    });

    test("Reads a company's registration in every run, and a person's only when something may have changed", async () => {
      await read([approvedToday(1), approvedToday(2)]);
      const representative = representativeOf(1);
      source.setPeople([
        companyOf(1, representative),
        representative,
        sourcePerson(2),
      ]);

      expect((await audit()).target_count).toBe(2);
      expect(verdictsOf(await list())).toEqual({ 1: "clear", 2: "clear" });

      source.state.peopleSearches.length = 0;
      const second = await audit();

      expect(second).toMatchObject({ status: "done", target_count: 1 });
      expect(
        source.state.peopleSearches
          .filter(({ seller }) => seller !== "")
          .map(({ name }) => name),
      ).toEqual(["Cliente 1"]);
    });

    test("Reads again the ones with something to fix, and leaves alone the ones with nothing to fix", async () => {
      const contracts = [1, 2, 3].map((id) => approvedToday(id));
      await read(contracts);
      source.setPeople([
        sourcePerson(1),
        sourcePerson(2, { mother: "" }),
        // 3: not found
      ]);

      expect((await audit()).target_count).toBe(3);

      source.state.peopleSearches.length = 0;
      // The broker fixed the registration of the second contract
      source.setPeople([sourcePerson(1), sourcePerson(2)]);

      expect(await audit()).toMatchObject({
        status: "done",
        target_count: 2,
        audited_count: 2,
      });
      expect(searchedClients()).toEqual(["Cliente 2", "Cliente 3"]);
      expect(verdictsOf(await list())).toEqual({
        1: "clear",
        2: "clear",
        3: "unknown",
      });
    });

    test("Reads again a registration read before the approval, whatever it had then", async () => {
      await read([approvedToday(1), approvedToday(2)]);
      source.setPeople([sourcePerson(1), sourcePerson(2)]);
      await audit();

      // As if the bot had read the first one the day before, with the contract still on its way
      await database.query(`
        UPDATE contract_audits SET
          audited_at = audited_at - interval '1 day', checked_at = checked_at - interval '1 day'
        FROM contracts
        WHERE contracts.id = contract_audits.contract_id AND contracts.source_code = 1;
      `);
      expect((await list()).today).toMatchObject({ total: 2, audited: 1 });

      source.state.peopleSearches.length = 0;
      source.setPeople([sourcePerson(1, { mother: "" }), sourcePerson(2)]);

      expect((await audit()).target_count).toBe(1);
      expect(searchedClients()).toEqual(["Cliente 1"]);

      const audits = await list();

      expect(verdictsOf(audits)).toEqual({ 1: "findings", 2: "clear" });
      expect(audits.today).toMatchObject({ total: 2, audited: 2, findings: 1 });
    });

    test("Reads only the contracts approved on the day, by Brasília's time", async () => {
      await read([1, 2, 3, 4, 5].map((id) => sourceContract(id)));
      source.setPeople([1, 2, 3, 4, 5].map((id) => sourcePerson(id)));
      // The first and the last second of the day, and the ones next to them. The fifth has no time of
      // approval anywhere.
      await database.query(`
        UPDATE contracts SET status_since = midnight + CASE source_code
          WHEN 1 THEN interval '-1 second'
          WHEN 2 THEN interval '0 seconds'
          WHEN 3 THEN interval '1 day - 1 second'
          WHEN 4 THEN interval '1 day'
        END
        FROM (
          SELECT date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo')
            AT TIME ZONE 'America/Sao_Paulo' AS midnight
        ) AS today;
      `);

      expect(await audit()).toMatchObject({
        status: "done",
        target_count: 2,
        waiting_count: 0,
      });
      expect(searchedClients()).toEqual(["Cliente 2", "Cliente 3"]);
      expect(verdictsOf(await list({ period: "all" }))).toEqual({
        1: "unaudited",
        2: "clear",
        3: "clear",
        4: "unaudited",
        5: "unaudited",
      });
    });

    test("Goes by when the app saw the approval where the source system does not tell its time", async () => {
      const pending = (id) =>
        sourceContract(id, { review: { status: STATUS.pending } });

      await read([pending(1), sourceContract(2)]);
      await read([sourceContract(1), sourceContract(2)]);
      source.setPeople([sourcePerson(1), sourcePerson(2)]);

      // The second one was already approved when the app first saw it
      expect((await audit()).target_count).toBe(1);
      expect(searchedClients()).toEqual(["Cliente 1"]);
    });

    test("Ends at once on a day without approvals", async () => {
      await read([
        sourceContract(1, { review: { status: STATUS.pending } }),
        sourceContract(2),
      ]);
      source.setPeople([sourcePerson(1), sourcePerson(2)]);

      expect(await audit()).toMatchObject({
        status: "done",
        target_count: 0,
        waiting_count: 0,
        audited_count: 0,
        cities: [],
      });
      expect(source.state.peopleSearches).toEqual([]);
    });

    test("Keeps the verdict of a registration the external system refuses, with the reason", async () => {
      await read([approvedToday(1), approvedToday(2), approvedToday(3)]);
      source.setPeople([
        sourcePerson(1, { mother: "" }),
        sourcePerson(2, { mother: "" }),
        sourcePerson(3),
      ]);
      source.failPerson("90000000002");

      const first = await audit();

      expect(first).toMatchObject({
        status: "done",
        target_count: 3,
        audited_count: 2,
        failed_count: 1,
        cities: [
          {
            code: "10",
            target_count: 3,
            waiting_count: 0,
            audited_count: 2,
            failed_count: 1,
          },
        ],
      });

      let contracts = bySourceCode(await list());

      expect(contracts[1]).toMatchObject({ verdict: "findings", error: null });
      expect(contracts[2]).toMatchObject({
        verdict: "unaudited",
        findings: [],
        facts: null,
        audited_at: null,
        error: HTTP_500,
      });
      expect(contracts[2].checked_at).not.toBeNull();

      // Now the first one is refused: what the audit saw before stays
      source.reset();
      source.setPeople([
        sourcePerson(1),
        sourcePerson(2, { mother: "" }),
        sourcePerson(3),
      ]);
      source.failPerson("90000000001");

      const second = await audit();

      expect(second).toMatchObject({
        status: "done",
        target_count: 2,
        audited_count: 1,
        failed_count: 1,
      });

      contracts = bySourceCode(await list());

      expect(contracts[1]).toMatchObject({
        verdict: "findings",
        findings: [
          { kind: "blank_field", id: "mother_name", label: "Nome da mãe" },
        ],
        error: HTTP_500,
      });
      expect(contracts[2]).toMatchObject({ verdict: "findings", error: null });
    });

    test("Stops when the external system refuses eight registrations in a row", async () => {
      const ids = Array.from({ length: 10 }, (_, index) => index + 1);
      await read(ids.map((id) => approvedToday(id)));
      source.setPeople(ids.map((id) => sourcePerson(id)));

      for (const id of ids) {
        source.failPerson(`9${String(id).padStart(10, "0")}`, 503);
      }

      const result = await audit();

      expect(result).toMatchObject({
        status: "failed",
        target_count: 10,
        audited_count: 0,
        failed_count: 8,
        error: {
          name: "SourceError",
          message:
            "O sistema de origem recusou 8 consultas de cadastro seguidas.",
          action:
            "O que já foi auditado ficou salvo. Tente de novo em alguns minutos.",
        },
      });
      expect(source.state.personRequests).toHaveLength(8);
    });

    test("Refuses a registration without a field the profile names, instead of calling it blank", async () => {
      await read([approvedToday(1), approvedToday(2)]);
      const changed = sourcePerson(1);
      delete changed.mother;
      source.setPeople([changed, sourcePerson(2)]);

      const result = await audit();

      expect(result).toMatchObject({
        status: "done",
        audited_count: 1,
        failed_count: 1,
      });

      const contracts = bySourceCode(await list());

      expect(contracts[1]).toMatchObject({
        verdict: "unaudited",
        error:
          "O sistema de origem respondeu num formato inesperado (campos: mother).",
      });
      expect(contracts[2].verdict).toBe("clear");
    });

    test("Signs in again when the session ends in the middle", async () => {
      await read([approvedToday(1), approvedToday(2)]);
      source.setPeople([sourcePerson(1), sourcePerson(2)]);
      const signInsBefore = source.state.signIns;
      source.state.personDelay = 50;

      const { id } = await orchestrator.requestAuditRun();

      // The run signed in and is reading the first registration
      while (source.state.personRequests.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      source.expireSessions();
      const result = await orchestrator.waitForAuditRun(id);

      expect(result).toMatchObject({
        status: "done",
        audited_count: 2,
        failed_count: 0,
      });
      expect(source.state.signIns).toBe(signInsBefore + 2);
      expect(verdictsOf(await list())).toEqual({ 1: "clear", 2: "clear" });
    });

    test("Only reads the registration: no other path of the external system is called", async () => {
      await read([approvedToday(1)]);
      source.setPeople([sourcePerson(1)]);
      source.state.requests.length = 0;

      await audit();

      expect(source.state.requests).toEqual([
        "POST /sign-in",
        "GET /people?name=Cliente+1&seller=vendedor.teste&document=",
        "POST /person",
        "POST /person-files",
      ]);
    });
  });

  describe("Reading the attached documents", () => {
    test("Finds a required document attached under another type, or inside another file", async () => {
      await read([approvedToday(1), approvedToday(2), approvedToday(3)]);
      source.setPeople([
        // The bill went in as a second identity document
        sourcePerson(1, {
          files: [
            { type: FILE.identity, content: picture(CARD) },
            { type: FILE.identity, content: picture(BILL) },
            { type: FILE.birthCertificate, content: pdf([BIRTH]) },
          ],
        }),
        // One file with everything: a scanned card, then the bill and the certificate
        sourcePerson(2, {
          files: [
            { type: FILE.other, content: pdf([scanned(CARD), BILL, BIRTH]) },
          ],
        }),
        // A photo taken with the phone on its side, and a certificate known by its type alone
        sourcePerson(3, {
          files: [
            { type: FILE.identity, content: picture(CARD) },
            {
              type: FILE.identity,
              content: picture(BILL, {
                format: "image/jpeg",
                quarterTurns: 1,
              }),
            },
            FILE.birthCertificate,
          ],
        }),
      ]);

      const result = await audit();

      expect(result).toMatchObject({ status: "done", audited_count: 3 });

      const contracts = bySourceCode(await list());

      expect(contracts[1]).toMatchObject({
        verdict: "clear",
        findings: [],
        // The reading stops at the bill: the third file is left alone
        facts: { attachments: 3, documents_read: 2, documents_unread: 0 },
      });
      expect(contracts[2]).toMatchObject({
        verdict: "clear",
        findings: [],
        facts: { attachments: 1, documents_read: 1, documents_unread: 0 },
      });
      expect(contracts[3]).toMatchObject({
        verdict: "clear",
        findings: [],
        facts: { attachments: 3, documents_read: 2, documents_unread: 0 },
      });
      expect(source.state.fileDownloads.map(({ path }) => path).sort()).toEqual(
        [
          "/files/90000000001/1",
          "/files/90000000001/2",
          "/files/90000000002/1",
          "/files/90000000003/1",
          "/files/90000000003/2",
        ],
      );
    });

    test("Says a document is missing only when every attachment was read and is something else", async () => {
      await read([1, 2, 3, 4, 5, 6].map((id) => approvedToday(id)));
      const spouse = spouseOf(6, { files: [] });
      source.setPeople([
        // Two cards and a certificate, all read: no proof of address
        sourcePerson(1, {
          files: [
            { type: FILE.identity, content: picture(CARD) },
            { type: FILE.driverLicense, content: pdf([scanned(CARD)]) },
            { type: FILE.birthCertificate, content: picture(BIRTH) },
          ],
        }),
        // A paper nobody recognizes may be the proof of address
        sourcePerson(2, {
          files: [
            { type: FILE.identity, content: picture(CARD) },
            { type: FILE.identity, content: picture(LETTER) },
            { type: FILE.birthCertificate, content: picture(BIRTH) },
          ],
        }),
        // So may a file that is gone
        sourcePerson(3, {
          files: [
            { type: FILE.identity, content: picture(CARD) },
            FILE.identity,
            { type: FILE.birthCertificate, content: picture(BIRTH) },
          ],
        }),
        // Missing by the types already, with no attachment to spare: reading does not undo it
        sourcePerson(4, {
          files: [
            FILE.identity,
            { type: FILE.birthCertificate, content: picture(LETTER) },
          ],
        }),
        // ...unless the document is found inside one of the files
        sourcePerson(5, {
          files: [
            { type: FILE.identity, content: pdf([scanned(CARD), BILL]) },
            FILE.birthCertificate,
          ],
        }),
        // Whose identity document it is, no word tells: the spouse's stays to be looked at
        married(6, spouse, {
          files: [
            { type: FILE.identity, content: picture(CARD) },
            { type: FILE.identity, content: picture(CARD) },
            { type: FILE.addressProof, content: picture(BILL) },
            { type: FILE.marriageCertificate, content: picture(WEDDING) },
          ],
        }),
        spouse,
      ]);

      await audit();

      const contracts = bySourceCode(await list());

      expect(contracts[1]).toMatchObject({
        verdict: "findings",
        findings: [{ ...MISSING_ADDRESS_PROOF, certain: true }],
        facts: { documents_read: 3, documents_unread: 0 },
      });
      expect(contracts[2]).toMatchObject({
        verdict: "unknown",
        findings: [{ ...MISSING_ADDRESS_PROOF, certain: false }],
        facts: { documents_read: 3, documents_unread: 0 },
      });
      expect(contracts[3]).toMatchObject({
        verdict: "unknown",
        findings: [{ ...MISSING_ADDRESS_PROOF, certain: false }],
        facts: { documents_read: 2, documents_unread: 1 },
      });
      expect(contracts[4]).toMatchObject({
        verdict: "findings",
        findings: [{ ...MISSING_ADDRESS_PROOF, certain: true }],
        facts: { documents_read: 1, documents_unread: 1 },
      });
      expect(contracts[5]).toMatchObject({ verdict: "clear", findings: [] });
      expect(contracts[6]).toMatchObject({
        verdict: "unknown",
        findings: [
          {
            kind: "missing_attachment",
            id: "spouse_identity",
            label: "Documento do cônjuge",
            kinds: ["spouse_identity"],
            certain: false,
          },
        ],
        facts: { documents_read: 4, documents_unread: 0 },
      });
    });

    test("Leaves the attachments alone when nothing is missing by their types", async () => {
      await read([approvedToday(1)]);
      source.setPeople([
        sourcePerson(1, {
          files: [
            { type: FILE.identity, content: picture(CARD) },
            { type: FILE.addressProof, content: picture(BILL) },
            { type: FILE.birthCertificate, content: picture(BIRTH) },
          ],
        }),
      ]);

      await audit();

      const contracts = bySourceCode(await list());

      expect(contracts[1].verdict).toBe("clear");
      expect(contracts[1].facts).not.toHaveProperty("documents_read");
      expect(source.state.fileDownloads).toEqual([]);
    });

    test("Reads a file only from the system's own host, without the session, and keeps nothing of it", async () => {
      await read([approvedToday(1)]);
      // The same server under another name: reachable, but not the host of the system
      const elsewhere = new URL(process.env.SOURCE_URL);
      elsewhere.hostname = "localhost";
      source.setPeople([
        sourcePerson(1, {
          files: [
            { type: FILE.identity, content: picture(CARD) },
            // The bill is at an address of another host: not read, so it may be the missing one
            {
              type: FILE.identity,
              content: picture(BILL),
              url: `${elsewhere.origin}/files/90000000001/2`,
            },
            { type: FILE.birthCertificate, content: picture(BIRTH) },
          ],
        }),
      ]);

      await audit();

      const contracts = bySourceCode(await list());

      expect(contracts[1]).toMatchObject({
        verdict: "unknown",
        findings: [{ ...MISSING_ADDRESS_PROOF, certain: false }],
        facts: { documents_read: 2, documents_unread: 1 },
      });
      expect(source.state.fileDownloads).toEqual([
        { path: "/files/90000000001/1", cookie: null },
        { path: "/files/90000000001/3", cookie: null },
      ]);

      const saved = await database.query(
        "SELECT contract_audits::text AS row FROM contract_audits UNION ALL SELECT audit_runs::text FROM audit_runs;",
      );
      const kept = `${saved.rows.map(({ row }) => row).join("\n")}\n${worker.readOutput()}`;

      for (const secret of [
        "Fulano",
        "Nowhere",
        "IDENTITY CARD",
        "01/02/1990",
        "/files/",
      ]) {
        expect(kept).not.toContain(secret);
      }
    });
  });

  describe("Reading the attached documents with another profile", () => {
    let folder;
    let other;

    // A worker whose profile is the fake one with another way of reading the attachments
    async function startWorkerWith(change) {
      const profile = JSON.parse(
        await readFile(process.env.SOURCE_PROFILE, "utf8"),
      );
      change(profile.registration.attachments);
      const path = join(folder, "profile.json");
      await writeFile(path, JSON.stringify(profile));
      other = await orchestrator.startWorker({ env: { SOURCE_PROFILE: path } });
    }

    beforeAll(async () => {
      folder = await mkdtemp(join(tmpdir(), "terene-profile-"));
    });

    afterEach(async () => {
      await orchestrator.stopWorker(other ?? worker);
      other = null;
      worker = await orchestrator.startWorker();
    });

    afterAll(async () => {
      await rm(folder, { recursive: true });
    });

    // The first registration has nothing missing; the second has a paper to spare, which the fake
    // profile does not recognize
    async function auditTwoContracts() {
      await read([approvedToday(1), approvedToday(2)]);
      source.setPeople([
        sourcePerson(1),
        sourcePerson(2, {
          files: [
            { type: FILE.identity, content: picture(CARD) },
            { type: FILE.identity, content: picture(LETTER) },
            { type: FILE.birthCertificate, content: picture(BIRTH) },
          ],
        }),
      ]);

      await audit();

      const contracts = bySourceCode(await list());

      expect(contracts[1].verdict).toBe("clear");
      expect(contracts[2]).toMatchObject({
        verdict: "unknown",
        findings: [{ ...MISSING_ADDRESS_PROOF, certain: false }],
      });

      await orchestrator.stopWorker(worker);

      return contracts;
    }

    test("Reads with the new words what was missing, without starting the audit over", async () => {
      const before = await auditTwoContracts();

      // The paper to spare is what this profile calls a proof of address
      await startWorkerWith((attachments) => {
        attachments.recognize.unshift({
          kind: "address_proof",
          anyOf: ["GARDEN PARTY"],
        });
      });

      const result = await audit();

      expect(result).toMatchObject({
        status: "done",
        target_count: 1,
        audited_count: 1,
      });

      const contracts = bySourceCode(await list());

      expect(contracts[1].checked_at).toBe(before[1].checked_at);
      expect(contracts[2]).toMatchObject({ verdict: "clear", findings: [] });
    });

    test("Reads no attachment when the profile does not say how", async () => {
      await auditTwoContracts();
      source.state.fileDownloads.length = 0;

      await startWorkerWith((attachments) => {
        delete attachments.file;
        delete attachments.recognize;
      });

      await audit();

      const contracts = bySourceCode(await list());

      expect(contracts[2]).toMatchObject({
        verdict: "unknown",
        findings: [{ ...MISSING_ADDRESS_PROOF, certain: false }],
      });
      expect(contracts[2].facts).not.toHaveProperty("documents_read");
      expect(source.state.fileDownloads).toEqual([]);
    });
  });

  describe("Auditing with a limit of contracts per run", () => {
    let limited;

    beforeAll(async () => {
      await orchestrator.stopWorker(worker);
      limited = await orchestrator.startWorker({
        env: { AUDIT_RUN_LIMIT: "2" },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(limited);
      worker = await orchestrator.startWorker();
    });

    test("Leaves the contracts past the limit for the next run, the newest first", async () => {
      await read([1, 2, 3].map((id) => approvedToday(id)));
      source.setPeople([1, 2, 3].map((id) => sourcePerson(id)));

      expect(await audit()).toMatchObject({
        status: "done",
        target_count: 2,
        waiting_count: 1,
        audited_count: 2,
        cities: [
          {
            code: "10",
            target_count: 2,
            waiting_count: 1,
            audited_count: 2,
            failed_count: 0,
          },
        ],
      });
      expect(verdictsOf(await list())).toEqual({
        1: "unaudited",
        2: "clear",
        3: "clear",
      });

      expect(await audit()).toMatchObject({
        target_count: 1,
        waiting_count: 0,
        audited_count: 1,
      });
      expect(verdictsOf(await list())).toEqual({
        1: "clear",
        2: "clear",
        3: "clear",
      });
    });

    test("Reads the ones it did not read yet before the ones with something to look at again", async () => {
      await read([approvedToday(2), approvedToday(3)]);
      // They have something to fix, so every run reads them again
      const blank = [2, 3].map((id) => sourcePerson(id, { mother: "" }));
      source.setPeople([sourcePerson(1), ...blank]);
      await audit();

      // One more approved since then, older than the other two
      await read([1, 2, 3].map((id) => approvedToday(id)));
      // The approvals of the two stay as they were
      await database.query(
        "UPDATE contracts SET status_since = now() - interval '1 minute' WHERE source_code <> 1;",
      );
      await database.query(`
        UPDATE contract_audits SET checked_at = checked_at - interval '1 minute'
        FROM contracts
        WHERE contracts.id = contract_audits.contract_id AND contracts.source_code = 2;
      `);
      source.state.peopleSearches.length = 0;

      // Of the ones already read, the one looked at longest ago
      expect(await audit()).toMatchObject({
        target_count: 2,
        waiting_count: 1,
      });
      expect(searchedClients()).toEqual(["Cliente 1", "Cliente 2"]);
    });
  });
});
