import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import database from "#infra/database.js";
import fakeDocuments from "#tests/fake-documents.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const { PERSON, LINKED, FILE, approvedToday, sourcePerson } = fakeSource;
const { picture, pdf, filledIn } = fakeDocuments;
// The clients of the contracts, each with a name of their own, as the search finds a person by the name
const FIRST_NAMES = ["Joana", "Marcela", "Beatriz", "Luciana", "Renata"];
const LETTER = [
  "Dear neighbour,",
  "the garden party is on Sunday.",
  "Bring the children and a cake.",
];
const ARTICLES = [
  "ARTICLES OF ASSOCIATION",
  "HORIZONTE CLARO COMERCIO LIMITADA",
  "NUMBER 11.222.333/0001-81",
];
const PERSONAL = ["identity", "birth_certificate"];
// What a profile compares, on top of the fake one
const COMPARE = [
  { id: "name", label: "Nome", field: "name", type: "name", kinds: PERSONAL },
  {
    id: "mother_name",
    label: "Nome da mãe",
    field: "mother",
    type: "parent",
    kinds: PERSONAL,
  },
  {
    id: "father_name",
    label: "Nome do pai",
    field: "father",
    type: "parent",
    kinds: PERSONAL,
  },
  {
    id: "identity_number",
    label: "RG",
    field: "idNumber",
    type: "number",
    kinds: ["identity"],
  },
  {
    id: "taxpayer",
    label: "CPF",
    field: "taxpayer",
    type: "taxpayer",
    kinds: ["identity"],
  },
  {
    id: "birth_date",
    label: "Nascimento",
    field: "born",
    type: "date",
    kinds: PERSONAL,
  },
  {
    id: "email",
    label: "E-mail",
    field: "email",
    type: "email",
    kinds: ["address_proof"],
  },
];
const COMPANY_COMPARE = [
  {
    id: "company_name",
    label: "Razão social",
    field: "name",
    type: "name",
    kinds: ["company"],
  },
  {
    id: "company_document",
    label: "CNPJ",
    field: "taxpayer",
    type: "number",
    kinds: ["company"],
  },
];
const SECOND_ADDRESS = [
  { label: "Logradouro", field: "other.street" },
  { label: "Número", field: "other.number" },
  { label: "CEP", field: "other.zip" },
];
const MISSING_ADDRESS_PROOF = {
  kind: "missing_attachment",
  id: "address_proof",
  label: "Comprovante de endereço",
  kinds: ["address_proof"],
};

let source;
let worker;
let folder;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  source = await fakeSource.start();

  const profile = JSON.parse(
    await readFile(process.env.SOURCE_PROFILE, "utf8"),
  );
  const { detail } = profile.registration;
  detail.compare = COMPARE;
  detail.secondAddress.fields = SECOND_ADDRESS;
  detail.company.compare = COMPANY_COMPARE;
  detail.company.attachments.find(
    ({ id }) => id === "articles",
  ).inRepresentative = ["company"];
  folder = await mkdtemp(join(tmpdir(), "terene-profile-"));
  const path = join(folder, "profile.json");
  await writeFile(path, JSON.stringify(profile));
  worker = await orchestrator.startWorker({ env: { SOURCE_PROFILE: path } });
});

afterAll(async () => {
  await orchestrator.stopWorker(worker);
  await source.close();
  await rm(folder, { recursive: true });
});

beforeEach(async () => {
  source.reset();
  await database.query(
    "TRUNCATE readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, bot_attendances, bot_attendance_steps;",
  );
});

// What the registration of the client of contract `id` says
function valuesOf(id) {
  return {
    name: `${FIRST_NAMES[id - 1]} Prado de Souza Lima`,
    mother: "Tereza Prado de Souza",
    father: "Carlos Souza Lima",
    idNumber: "12.345.678-9",
    taxpayer: "529.982.247-25",
    born: "01/02/1990",
    email: `cliente${id}@example.com`,
  };
}

// The lines of an identity card with these values, with the words tests/fake-source.profile.json
// recognizes it by
function cardLines(values) {
  return [
    "IDENTITY CARD",
    values.name.toUpperCase(),
    "PARENTS",
    values.mother.toUpperCase(),
    values.father.toUpperCase(),
    `NUMBER ${values.idNumber}`,
    `TAXPAYER ${values.taxpayer}`,
    `DATE OF BIRTH ${values.born}`,
    "ISSUED ON 10/03/2015",
  ];
}

function card(values, options) {
  return {
    type: FILE.identity,
    content: picture(cardLines(values), options),
  };
}

function bill({ email }) {
  return {
    type: FILE.addressProof,
    content: pdf([["MONTHLY BILL", "Due date 10/12/2026", email]]),
  };
}

function birth({ name }) {
  return {
    type: FILE.birthCertificate,
    content: pdf([["BIRTH CERTIFICATE", name.toUpperCase()]]),
  };
}

// The client of contract `id` with an identity card, a bill and a birth certificate. written is what the
// documents say in another way than the registration, and files makes other documents.
function client(
  id,
  {
    written = {},
    files = (values) => [card(values), bill(values), birth(values)],
    ...overrides
  } = {},
) {
  const values = { ...valuesOf(id), ...overrides };

  return sourcePerson(id, {
    ...values,
    files: files({ ...values, ...written }),
  });
}

// The contracts of the clients, one each, in order from 1, as the audit saved them. others are the
// people linked to them.
async function audit(clients, others = []) {
  source.setContracts(
    clients.map(({ name }, index) =>
      approvedToday(index + 1, { client: name }),
    ),
  );
  source.setPeople([...clients, ...others]);
  const { id: readingId } = await orchestrator.requestReading();
  expect((await orchestrator.waitForReading(readingId)).status).toBe("done");
  const { id } = await orchestrator.requestAuditRun();
  expect(await orchestrator.waitForAuditRun(id)).toMatchObject({
    status: "done",
    audited_count: clients.length,
    failed_count: 0,
  });

  const response = await fetch(
    `${orchestrator.origin}/api/v1/audits?verdict=all`,
    await orchestrator.asAdministrator(),
  );
  expect(response.status).toBe(200);
  const { contracts } = await response.json();

  return contracts.sort(
    (first, second) => first.source_code - second.source_code,
  );
}

// { name: "matches", birth_date: "unread" }
function statesOf({ facts }) {
  return Object.fromEntries(
    facts.compared.map(({ id, of, state }) => [of ? `${of}:${id}` : id, state]),
  );
}

function different(id, label, of) {
  return {
    kind: "different_field",
    id,
    label,
    ...(of && { of }),
    certain: false,
  };
}

describe("The audit of the registrations, set against the attached documents", () => {
  test("Finds each field in the documents, and stops reading when all are found", async () => {
    const [contract] = await audit([client(1)]);

    expect(contract).toMatchObject({ verdict: "clear", findings: [] });
    expect(contract.facts.compared).toEqual(
      COMPARE.map(({ id, label }) => ({ id, label, state: "matches" })),
    );
    expect(contract.facts).not.toHaveProperty("misfiled");
    // The birth certificate is left alone
    expect(source.state.fileDownloads.map(({ path }) => path)).toEqual([
      "/files/90000000001/1",
      "/files/90000000001/2",
    ]);
  });

  test("Points at what the client's own document says in another way, for a person to look at", async () => {
    const contracts = await audit([
      client(1, { written: { name: "Joana Prado de Sousa Lima" } }),
      client(2, { written: { mother: "Thereza Prado de Souza" } }),
      client(3, { written: { idNumber: "12.345.687-9" } }),
      client(4, { written: { taxpayer: "111.444.777-35" } }),
      client(5, { written: { born: "11/02/1990" } }),
    ]);

    expect(
      contracts.map(({ verdict, findings }) => ({ verdict, findings })),
    ).toEqual(
      [
        ["name", "Nome"],
        ["mother_name", "Nome da mãe"],
        ["identity_number", "RG"],
        ["taxpayer", "CPF"],
        ["birth_date", "Nascimento"],
      ].map(([id, label]) => ({
        verdict: "unknown",
        findings: [different(id, label)],
      })),
    );
  });

  test("Says it could not tell, and points at nothing, when the document does not settle it", async () => {
    const contracts = await audit([
      // Somebody else's card: its numbers and dates say nothing of the client
      client(1, {
        written: {
          name: "Otavio Reis Moura",
          mother: "Helena Reis Moura",
          father: "Bento Moura",
          idNumber: "98.765.432-1",
          taxpayer: "111.444.777-35",
          born: "05/06/1971",
        },
      }),
      // A word the reader was not sure of
      client(2, {
        files: (values) => [
          card(values, { scratched: "PRADO DE SOUZA LIMA" }),
          bill(values),
        ],
        marital: "",
      }),
      // The only name like the client's is the mother's
      client(3, {
        name: "Tereza Prado de Souza",
        mother: "Teresa Prado de Souza",
        files: (values) => [
          card({ ...values, name: "" }),
          bill(values),
          { ...birth(values), content: pdf([["BIRTH CERTIFICATE"]]) },
        ],
      }),
      // The only date on the card is the one it was issued on
      client(4, {
        files: (values) => [
          card({ ...values, born: "" }),
          bill(values),
          birth(values),
        ],
      }),
    ]);

    expect(contracts.map(({ findings }) => findings)).toEqual([[], [], [], []]);
    expect(statesOf(contracts[0])).toEqual({
      name: "unread",
      mother_name: "unread",
      father_name: "unread",
      identity_number: "unread",
      taxpayer: "unread",
      birth_date: "unread",
      email: "matches",
    });
    expect(statesOf(contracts[1])).toMatchObject({
      name: "unread",
      mother_name: "matches",
    });
    expect(statesOf(contracts[2])).toMatchObject({
      name: "unread",
      mother_name: "matches",
    });
    expect(statesOf(contracts[3])).toMatchObject({
      name: "matches",
      birth_date: "unread",
    });
  });

  test("Reads the picture that fills in the form of an app's card", async () => {
    const [contract] = await audit([
      client(1, {
        files: (values) => [
          {
            type: FILE.identity,
            content: pdf([
              filledIn(
                ["IDENTITY CARD", "Digital document"],
                cardLines(values),
              ),
            ]),
          },
          bill(values),
          birth(values),
        ],
      }),
    ]);

    expect(contract).toMatchObject({ verdict: "clear", findings: [] });
    expect(new Set(Object.values(statesOf(contract)))).toEqual(
      new Set(["matches"]),
    );
  });

  test("Keeps no value of the registration nor of the documents", async () => {
    await audit([
      client(1, { written: { name: "Joana Prado de Sousa Lima" } }),
      client(2, { written: { born: "11/02/1990" } }),
    ]);

    const saved = await database.query(
      "SELECT contract_audits::text AS row FROM contract_audits UNION ALL SELECT audit_runs::text FROM audit_runs;",
    );
    const kept = `${saved.rows.map(({ row }) => row).join("\n")}\n${worker.readOutput()}`;

    expect(saved.rows).toHaveLength(3);

    for (const secret of [
      /joana|marcela|prado|sou[sz]a|tereza|carlos/i,
      /12\.?345\.?678/,
      /529\.?982/,
      /[01]1\/02\/1990|1990-02/,
      /@example/,
      /\/files\//,
    ]) {
      expect(kept).not.toMatch(secret);
    }
  });

  test("Tells the attachments sent under the type of another document, without calling them a finding", async () => {
    const [contract] = await audit([
      client(1, {
        files: (values) => [
          card(values),
          { ...bill(values), type: FILE.driverLicense },
          birth(values),
        ],
      }),
    ]);

    expect(contract).toMatchObject({
      verdict: "clear",
      findings: [],
      facts: {
        misfiled: [{ filed_as: "identity", holds: ["address_proof"] }],
      },
    });
  });

  test("Names what lacks in an incomplete second address", async () => {
    const [contract] = await audit([
      client(1, { other: { street: "Rua Dois", number: "", zip: "" } }),
    ]);

    expect(contract).toMatchObject({
      verdict: "findings",
      findings: [
        {
          kind: "second_address",
          state: "partial",
          lacks: ["Número", "CEP"],
        },
      ],
    });
  });

  describe("A company", () => {
    const COMPANY = {
      kind: PERSON.company,
      name: "Horizonte Claro Comercio Ltda",
      taxpayer: "11.222.333/0001-81",
      born: "",
      marital: "",
      mother: "",
      father: "",
      idNumber: "",
      origin: 0,
    };

    test("Has its documents and its representative's looked for in both registrations", async () => {
      const values = valuesOf(2);
      // The company's articles, sent under the wrong type, are with the representative, whose surname
      // the identity card spells another way
      const representative = sourcePerson(2, {
        ...values,
        files: [{ type: FILE.other, content: pdf([ARTICLES]) }],
      });
      const company = sourcePerson(1, {
        ...COMPANY,
        email: "contato@example.com",
        linked: [
          { document: representative.document, role: LINKED.representative },
        ],
        files: [
          card({ ...values, name: "Marcela Prado de Sousa Lima" }),
          bill(values),
        ],
      });

      const [contract] = await audit([company], [representative]);

      expect(contract).toMatchObject({
        verdict: "unknown",
        findings: [different("name", "Nome", "representative")],
        facts: { company: true, documents_read: 3 },
      });
      expect(statesOf(contract)).toEqual({
        company_name: "matches",
        company_document: "matches",
        "representative:name": "differs",
        "representative:mother_name": "matches",
        "representative:father_name": "matches",
        "representative:identity_number": "matches",
        "representative:taxpayer": "matches",
        "representative:birth_date": "matches",
        "representative:email": "matches",
      });
    });

    test("Lacks a document only when it is in neither registration", async () => {
      const values = valuesOf(2);
      const representative = sourcePerson(2, {
        ...values,
        files: [birth(values)],
      });
      const company = sourcePerson(1, {
        ...COMPANY,
        linked: [
          { document: representative.document, role: LINKED.representative },
        ],
        files: [card(values), bill(values)],
      });

      const [contract] = await audit([company], [representative]);

      expect(contract).toMatchObject({
        verdict: "findings",
        findings: [
          {
            kind: "missing_attachment",
            id: "articles",
            label: "Contrato social",
            kinds: ["company"],
            certain: true,
          },
        ],
        facts: { documents_read: 3 },
      });
    });
  });

  describe("A file with more pages than the reader reads", () => {
    const longFile = (first, last) =>
      pdf([first, ...Array.from({ length: 8 }, () => LETTER), last]);
    const withFile = (id, content) =>
      client(id, {
        files: (values) => [
          card(values),
          { type: FILE.identity, content },
          birth(values),
        ],
      });

    test("Is read at its two ends, which tell what it is", async () => {
      const contracts = await audit([
        // The bill is the last page
        withFile(
          1,
          longFile(ARTICLES, ["MONTHLY BILL", "Due date 10/12/2026"]),
        ),
        // The same document from the first page to the last: the bill is missing for sure
        withFile(2, longFile(ARTICLES, ARTICLES)),
        // Nothing tells what the end is, so the bill may be there
        withFile(3, longFile(ARTICLES, LETTER)),
      ]);

      expect(contracts.map(({ findings }) => findings)).toEqual([
        [],
        [{ ...MISSING_ADDRESS_PROOF, certain: true }],
        [{ ...MISSING_ADDRESS_PROOF, certain: false }],
      ]);
    });
  });
});
