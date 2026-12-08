import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const { STATUS, PERSON, PHONE, LINKED, FILE, sourceContract, sourcePerson } =
  fakeSource;
const HTTP_500 =
  "O sistema de origem recusou a consulta do cadastro do cliente (HTTP 500).";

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
    "TRUNCATE readings, contracts, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, audit_runs, contract_audits;",
  );
});

async function read(contracts) {
  source.setContracts(contracts);
  const { id } = await orchestrator.requestReading();
  const reading = await orchestrator.waitForReading(id);
  expect(reading.status).toBe("done");
  return reading;
}

async function audit(options) {
  const { id } = await orchestrator.requestAuditRun(options);
  return orchestrator.waitForAuditRun(id);
}

async function list(query = {}) {
  const response = await fetch(
    `http://localhost:3000/api/v1/audits?${new URLSearchParams({ verdict: "all", ...query })}`,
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

function married(id, spouse, overrides = {}) {
  return sourcePerson(id, {
    marital: "Married",
    regime: "Partial",
    linked: spouse ? [{ document: spouse.document, role: LINKED.spouse }] : [],
    files: [FILE.identity, FILE.addressProof, FILE.marriageCertificate],
    ...overrides,
  });
}

describe("Worker process", () => {
  describe("Auditing the registration of the clients", () => {
    test("Reads the registration of each contract's client and saves what is missing", async () => {
      const reading = await read([
        sourceContract(1),
        sourceContract(2),
        sourceContract(3),
        sourceContract(4),
        sourceContract(5),
        sourceContract(6),
        sourceContract(7),
        sourceContract(8),
        sourceContract(9, { review: { status: STATUS.pending } }),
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
        scope: null,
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

      // The counts of the approved ones, whatever the verdict asked for
      expect(approved.scope_counts).toEqual({ approved: 8, open: 1 });
      expect(approved.verdict_counts).toEqual({
        all: 8,
        findings: 6,
        clear: 2,
        unknown: 0,
        unaudited: 0,
      });
      // The most common findings first
      expect(approved.finding_counts.slice(0, 2)).toEqual([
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
          total: 8,
          findings: 6,
          clear: 2,
          unknown: 0,
          unaudited: 0,
        },
      ]);

      // The contract still on its way is audited too; the cancelled one is not
      const open = await list({ scope: "open" });

      expect(open.contracts.map((contract) => contract.source_code)).toEqual([
        9,
      ]);
      expect(open.contracts[0].findings).toEqual([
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

      // Each client is searched among the seller's, and the spouses are read by their document
      expect(source.state.peopleSearches).toHaveLength(9);
      expect(source.state.peopleSearches).toContainEqual({
        name: "Cliente 1",
        seller: "vendedor.teste",
      });
      expect(source.state.personRequests).toHaveLength(11);
    });

    test("Keeps no personal data of the registration", async () => {
      await read([sourceContract(1), sourceContract(2)]);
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

    test("Says it could not tell when the client is not found, has a namesake, or is a company", async () => {
      await read([
        sourceContract(1),
        sourceContract(2),
        sourceContract(3),
        sourceContract(4),
        sourceContract(5),
        sourceContract(6),
      ]);
      source.setPeople([
        // 1: nobody with the name. 2: two people with the name, of the same seller
        sourcePerson(2),
        sourcePerson(2, { document: "70000000002" }),
        // 3: a company
        sourcePerson(3, { kind: PERSON.company }),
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
      expect(result.audited_count).toBe(6);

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
      expect(contracts[3]).toMatchObject({
        verdict: "unknown",
        findings: [],
        facts: { person: "company" },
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
        "90000000003",
      ]);
    });

    test("Reads again what may have changed, and leaves alone the approved contracts with nothing to fix", async () => {
      await read([
        sourceContract(1),
        sourceContract(2),
        sourceContract(3, { review: { status: STATUS.inReview } }),
        sourceContract(4),
      ]);
      source.setPeople([
        sourcePerson(1),
        sourcePerson(2, { mother: "" }),
        sourcePerson(3),
        // 4: not found
      ]);

      const first = await audit();
      expect(first.target_count).toBe(4);

      source.state.peopleSearches.length = 0;
      // The broker fixed the registration of the second contract
      source.setPeople([sourcePerson(1), sourcePerson(2), sourcePerson(3)]);

      const second = await audit();

      expect(second).toMatchObject({
        status: "done",
        target_count: 3,
        audited_count: 3,
      });
      expect(
        source.state.peopleSearches
          .filter(({ seller }) => seller !== "")
          .map(({ name }) => name)
          .sort(),
      ).toEqual(["Cliente 2", "Cliente 3", "Cliente 4"]);
      expect(verdictsOf(await list())).toEqual({
        1: "clear",
        2: "clear",
        4: "unknown",
      });

      // Once approved, the contract that was on its way gets one more look
      source.state.peopleSearches.length = 0;
      await read([
        sourceContract(1),
        sourceContract(2),
        sourceContract(3),
        sourceContract(4),
      ]);

      const third = await audit();

      expect(third.target_count).toBe(2);
      expect(
        source.state.peopleSearches
          .filter(({ seller }) => seller !== "")
          .map(({ name }) => name)
          .sort(),
      ).toEqual(["Cliente 3", "Cliente 4"]);

      const fourth = await audit();

      expect(fourth.target_count).toBe(1);
    });

    test("Audits only the group of contracts asked for", async () => {
      await read([
        sourceContract(1),
        sourceContract(2, { review: { status: STATUS.inReview } }),
        sourceContract(3, { review: { status: STATUS.pending } }),
      ]);
      source.setPeople([1, 2, 3].map((id) => sourcePerson(id)));

      const open = await audit({ scope: "open" });

      expect(open).toMatchObject({
        status: "done",
        scope: "open",
        target_count: 2,
        waiting_count: 0,
        audited_count: 2,
      });
      expect(verdictsOf(await list())).toEqual({ 1: "unaudited" });
      expect(verdictsOf(await list({ scope: "open" }))).toEqual({
        2: "clear",
        3: "clear",
      });

      const approved = await audit({ scope: "approved" });

      expect(approved).toMatchObject({
        scope: "approved",
        target_count: 1,
        audited_count: 1,
      });
      expect(verdictsOf(await list())).toEqual({ 1: "clear" });
    });

    test("Keeps the verdict of a registration the external system refuses, with the reason", async () => {
      await read([sourceContract(1), sourceContract(2), sourceContract(3)]);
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
      await read(ids.map((id) => sourceContract(id)));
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
      await read([sourceContract(1), sourceContract(2)]);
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
      await read([sourceContract(1), sourceContract(2)]);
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
      await read([sourceContract(1)]);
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

    test("Leaves the contracts past the limit for the next run, the approved and the newest first", async () => {
      await read([
        sourceContract(1, { review: { status: STATUS.pending } }),
        sourceContract(2),
        sourceContract(3),
        sourceContract(4),
      ]);
      source.setPeople([1, 2, 3, 4].map((id) => sourcePerson(id)));

      const first = await audit();

      expect(first).toMatchObject({
        status: "done",
        target_count: 2,
        waiting_count: 2,
        audited_count: 2,
        cities: [
          {
            code: "10",
            target_count: 2,
            waiting_count: 2,
            audited_count: 2,
            failed_count: 0,
          },
        ],
      });
      expect(verdictsOf(await list())).toEqual({
        2: "unaudited",
        3: "clear",
        4: "clear",
      });

      const second = await audit();

      expect(second).toMatchObject({
        target_count: 2,
        waiting_count: 0,
        audited_count: 2,
      });
      expect(verdictsOf(await list())).toEqual({
        2: "clear",
        3: "clear",
        4: "clear",
      });
      expect(verdictsOf(await list({ scope: "open" }))).toEqual({ 1: "clear" });
    });

    test("Reads the contracts on their way before the approved ones it already audited", async () => {
      await read([
        sourceContract(1, { review: { status: STATUS.pending } }),
        sourceContract(2, { review: { status: STATUS.inReview } }),
        sourceContract(3),
        sourceContract(4),
      ]);
      // The approved ones have something to fix, so every run reads them again
      source.setPeople([
        sourcePerson(1),
        sourcePerson(2),
        sourcePerson(3, { mother: "" }),
        sourcePerson(4, { mother: "" }),
      ]);

      await audit();
      await audit();
      expect(verdictsOf(await list())).toEqual({
        3: "findings",
        4: "findings",
      });
      expect(verdictsOf(await list({ scope: "open" }))).toEqual({
        1: "clear",
        2: "clear",
      });

      source.state.peopleSearches.length = 0;
      const third = await audit();

      expect(third).toMatchObject({ target_count: 2, waiting_count: 2 });
      expect(
        source.state.peopleSearches
          .filter(({ seller }) => seller !== "")
          .map(({ name }) => name)
          .sort(),
      ).toEqual(["Cliente 1", "Cliente 2"]);
    });
  });
});
