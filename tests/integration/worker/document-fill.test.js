import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import retry from "async-retry";
import { tmpdir } from "node:os";
import { join } from "node:path";
import database from "#infra/database.js";
import fakeDocuments from "#tests/fake-documents.js";
import fakeSource from "#tests/fake-source.js";
import fakeVision from "#tests/fake-vision.js";
import orchestrator from "#tests/orchestrator.js";

const {
  FILE,
  LINKED,
  PHONE,
  STATUS,
  approvedToday,
  sourceContract,
  sourcePerson,
  sourceProposal,
} = fakeSource;
const { picture, pdf } = fakeDocuments;
const CLIENT = "Joana Prado de Souza Lima";
const SPOUSE = "Marcos Vieira Lima";
const MOTHER = "Tereza Prado de Souza";
// The CPF of the spouse, the second person of the fake system, as a document prints it
const SPOUSE_CPF = "900.000.000-02";
// What the model reads in a document: the fields of a registration that it may show, in blank or filled
// in another way
const FILL = {
  name: "name",
  taxpayer: "document",
  holder: [
    {
      id: "name",
      label: "Nome",
      field: "name",
      reads: "name",
      kinds: ["identity", "birth_certificate", "marriage_certificate"],
      into: "Name",
    },
    {
      id: "mother_name",
      label: "Nome da mãe",
      field: "mother",
      reads: "mother_name",
      kinds: ["identity", "birth_certificate"],
      into: "Mother",
    },
    {
      id: "birth_date",
      label: "Nascimento",
      field: "born",
      reads: "birth_date",
      kinds: ["identity", "birth_certificate"],
      into: "Born",
    },
    {
      id: "identity_number",
      label: "RG",
      field: "idNumber",
      reads: "identity_number",
      kinds: ["identity"],
      into: "IdNumber",
    },
    {
      id: "identity_issuer",
      label: "Órgão expedidor",
      field: "idIssuer",
      reads: "identity_issuer",
      kinds: ["identity"],
      into: "IdIssuer",
    },
  ],
  spouse: [
    {
      id: "name",
      label: "Nome",
      field: "name",
      reads: "name",
      kinds: ["identity", "spouse_identity", "marriage_certificate"],
      into: "Name",
    },
    {
      id: "mother_name",
      label: "Nome da mãe",
      field: "mother",
      reads: "mother_name",
      kinds: ["identity", "spouse_identity", "marriage_certificate"],
      into: "Mother",
    },
    {
      id: "identity_number",
      label: "RG",
      field: "idNumber",
      reads: "identity_number",
      kinds: ["identity", "spouse_identity"],
      into: "IdNumber",
    },
  ],
};

let source;
let vision;
let worker;
let folder;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  source = await fakeSource.start();
  vision = await fakeVision.start();

  const profile = JSON.parse(
    await readFile(process.env.SOURCE_PROFILE, "utf8"),
  );
  profile.registration.detail.fill = FILL;
  folder = await mkdtemp(join(tmpdir(), "terene-profile-"));
  const path = join(folder, "profile.json");
  await writeFile(path, JSON.stringify(profile));
  worker = await orchestrator.startWorker({
    env: {
      SOURCE_PROFILE: path,
      // The bot writes, and its bell rings every second
      SOURCE_WRITES: "on",
      BOT_BELL_SECONDS: "1",
      BOT_REPLY_QUIET_MINUTES: "0",
      DOCUMENT_VISION: "on",
      ANTHROPIC_API_KEY: "key-of-the-test",
      ANTHROPIC_BASE_URL: vision.url,
    },
  });
});

afterAll(async () => {
  await orchestrator.stopWorker(worker);
  await vision.close();
  await source.close();
  await rm(folder, { recursive: true });
});

beforeEach(async () => {
  source.reset();
  vision.reset();
  await database.query(
    "TRUNCATE source_usage, readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, document_kinds, bot_attendances, bot_attendance_steps, bot_bell;",
  );
});

// A photo of a card, each one with bytes of its own. What it "prints" is what the test tells the model
// to read in it: the local reading takes no part in this.
function card(label, type = FILE.identity) {
  return { type, content: picture(["IDENTITY CARD", label]) };
}

// A photo of the certificate of a marriage, which prints no CPF
function certificate(label) {
  return {
    type: FILE.marriageCertificate,
    content: picture(["MARRIAGE CERTIFICATE", label]),
  };
}

// A married client and the spouse, each with what the test says of their registration; the files are
// the client's, next to the proof of address
function coupleOf(ofSpouse, files, ofClient = {}) {
  const spouse = sourcePerson(2, {
    name: SPOUSE,
    marital: "Married",
    regime: "Partial",
    files: [],
    ...ofSpouse,
  });
  const client = sourcePerson(1, {
    name: CLIENT,
    marital: "Married",
    regime: "Partial",
    linked: [{ document: spouse.document, role: LINKED.spouse }],
    files: [FILE.identity, FILE.addressProof, ...files],
    ...ofClient,
  });

  return [client, spouse];
}

// The audit of the one contract of the test, whose client is the first of the people
async function auditOf(people) {
  source.setContracts([approvedToday(1, { client: people[0].name })]);
  const { id: readingId } = await orchestrator.requestReading();
  expect((await orchestrator.waitForReading(readingId)).status).toBe("done");
  source.setPeople(people);

  const { id } = await orchestrator.requestAuditRun();
  expect((await orchestrator.waitForAuditRun(id)).status).toBe("done");

  const response = await fetch(
    `${orchestrator.origin}/api/v1/audits?verdict=all`,
    await orchestrator.asAdministrator(),
  );
  expect(response.status).toBe(200);
  const [contract] = (await response.json()).contracts;

  return contract;
}

function blankOf({ findings }) {
  return findings
    .filter(({ kind }) => kind.startsWith("blank_"))
    .map(({ kind, id, document }) => ({ kind, id, document }));
}

// The fields filled in that a document prints another way, in the order of their names
function differentOf({ findings }) {
  return findings
    .filter(({ kind }) => kind === "different_field")
    .map(({ id, of, document, certain }) => ({ id, of, document, certain }))
    .sort((first, second) => first.id.localeCompare(second.id, "en"));
}

// The requests that asked the model what a file prints about each person
function readings() {
  return vision.state.requests.filter(({ reads }) => reads);
}

describe("The audit of the registrations, with a model that reads the documents", () => {
  test("Says which fields in blank a document of the client shows", async () => {
    const own = card("front");
    const client = sourcePerson(1, {
      name: CLIENT,
      mother: "",
      born: "",
      files: [own, FILE.addressProof, FILE.birthCertificate],
    });
    vision.read(own.content, [
      {
        name: CLIENT.toUpperCase(),
        taxpayer_number: "900.000.000-01",
        mother_name: MOTHER,
        birth_date: "1990-02-01",
      },
    ]);

    const contract = await auditOf([client]);

    expect(contract.verdict).toBe("findings");
    expect(blankOf(contract)).toEqual([
      { kind: "blank_field", id: "birth_date", document: "identity" },
      { kind: "blank_field", id: "mother_name", document: "identity" },
    ]);
    expect(contract.facts.documents_filled).toBe(1);

    // The card went alone, with nothing of the registration next to it
    expect(readings()).toHaveLength(1);
    expect(readings()[0].files).toEqual([
      {
        type: "image",
        mediaType: "image/png",
        hash: vision.hashOf(own.content),
      },
    ]);
    expect(readings()[0].texts.join(" ")).not.toContain("Joana");

    // What the model read is kept nowhere
    const kept = await database.query(
      "SELECT (SELECT count(*) FROM document_kinds)::int AS files, (SELECT string_agg(findings::text || facts::text, ' ') FROM contract_audits) AS audits;",
    );
    expect(kept.rows[0].files).toBe(0);
    expect(kept.rows[0].audits).not.toContain("Tereza");
    expect(kept.rows[0].audits).not.toContain("1990");
  });

  test("Takes nothing from a document of somebody else", async () => {
    const parent = card("the mother's");
    const namesake = card("another person's");
    const client = sourcePerson(1, {
      name: CLIENT,
      mother: "",
      files: [parent, namesake, FILE.addressProof, FILE.birthCertificate],
    });
    vision.read(parent.content, [
      { name: MOTHER, mother_name: "Ana Prado de Souza" },
    ]);
    // The same name with another CPF is another person
    vision.read(namesake.content, [
      {
        name: CLIENT,
        taxpayer_number: "111.222.333-44",
        mother_name: "Outra Mãe da Silva",
      },
    ]);

    const contract = await auditOf([client]);

    expect(blankOf(contract)).toEqual([
      { kind: "blank_field", id: "mother_name", document: undefined },
    ]);
    expect(contract.facts.documents_filled).toBe(2);
  });

  test("Leaves alone what two documents print in two ways, and what does not look like a name", async () => {
    const front = card("first");
    const other = card("second");
    const client = sourcePerson(1, {
      name: CLIENT,
      mother: "",
      born: "",
      files: [front, other, FILE.addressProof, FILE.birthCertificate],
    });
    vision.read(front.content, [
      { name: CLIENT, mother_name: MOTHER, birth_date: "02/01/1990" },
    ]);
    vision.read(other.content, [
      { name: CLIENT, mother_name: "Tereza Prado de Sousa", birth_date: "" },
    ]);

    const contract = await auditOf([client]);

    expect(blankOf(contract)).toEqual([
      { kind: "blank_field", id: "birth_date", document: undefined },
      { kind: "blank_field", id: "mother_name", document: undefined },
    ]);
  });

  test("Finds the fields of the spouse in the spouse's document, in either registration", async () => {
    const theirs = card("the spouse's", FILE.spouseIdentity);
    const spouse = sourcePerson(2, {
      name: SPOUSE,
      marital: "Married",
      regime: "Partial",
      mother: "",
      job: "",
      files: [],
    });
    const client = sourcePerson(1, {
      name: CLIENT,
      marital: "Married",
      regime: "Partial",
      linked: [{ document: spouse.document, role: LINKED.spouse }],
      files: [
        FILE.identity,
        FILE.addressProof,
        FILE.marriageCertificate,
        theirs,
      ],
    });
    vision.read(theirs.content, [
      { name: SPOUSE, mother_name: "Lúcia Vieira Lima" },
    ]);

    const contract = await auditOf([client, spouse]);

    // The job is on no document: it stays for the broker
    expect(blankOf(contract)).toEqual([
      { kind: "blank_spouse_field", id: "mother_name", document: "identity" },
      { kind: "blank_spouse_field", id: "job", document: undefined },
    ]);
    expect(readings()).toHaveLength(1);
  });

  test("Takes a document as the person's by its CPF, however the name is written", async () => {
    const theirs = card("the spouse's", FILE.spouseIdentity);
    // A letter of the spouse's first name is wrong in the registration
    const people = coupleOf({ name: "Marcus Vieira Lima", mother: "" }, [
      FILE.marriageCertificate,
      theirs,
    ]);
    vision.read(theirs.content, [
      {
        name: SPOUSE,
        taxpayer_number: SPOUSE_CPF,
        mother_name: "Lúcia Vieira Lima",
      },
    ]);

    const contract = await auditOf(people);

    expect(blankOf(contract)).toEqual([
      { kind: "blank_spouse_field", id: "mother_name", document: "identity" },
    ]);
    // Of who is married only the marriage certificate tells the name, and nobody read one
    expect(differentOf(contract)).toEqual([]);
  });

  test("Does not take by the CPF a document with the name of somebody else", async () => {
    const theirs = card("the spouse's", FILE.spouseIdentity);
    const people = coupleOf({ mother: "" }, [FILE.marriageCertificate, theirs]);
    // The CPF of the spouse, read next to another person
    vision.read(theirs.content, [
      {
        name: "Paulo Henrique Castro",
        taxpayer_number: SPOUSE_CPF,
        mother_name: "Lúcia Vieira Lima",
      },
    ]);

    const contract = await auditOf(people);

    expect(blankOf(contract)).toEqual([
      { kind: "blank_spouse_field", id: "mother_name", document: undefined },
    ]);
  });

  test("Says the name of who is married is not the one the marriage certificate gives", async () => {
    const theirs = card("the spouse's", FILE.spouseIdentity);
    const marriage = certificate("of the couple");
    // The registration has a letter wrong in the name the spouse took, and the card is from before
    const people = coupleOf({ name: "Marcus Vieira Lima Prado", mother: "" }, [
      marriage,
      theirs,
    ]);
    vision.read(theirs.content, [
      { name: SPOUSE, taxpayer_number: SPOUSE_CPF, issued_on: "2010-05-20" },
    ]);
    vision.read(marriage.content, [
      { kind: "marriage_certificate", name: CLIENT, married_name: CLIENT },
      {
        kind: "marriage_certificate",
        name: SPOUSE,
        married_name: "Marcos Vieira Lima Prado",
        mother_name: "Lúcia Vieira Lima",
      },
    ]);

    const contract = await auditOf(people);

    expect(differentOf(contract)).toEqual([
      { id: "name", of: "spouse", document: "marriage_certificate" },
    ]);
    // The certificate has no CPF: it is the spouse's by the name the card with the CPF prints
    expect(blankOf(contract)).toEqual([
      {
        kind: "blank_spouse_field",
        id: "mother_name",
        document: "marriage_certificate",
      },
    ]);
    // Each file read once more, to be sure
    expect(readings()).toHaveLength(4);

    const kept = await database.query(
      "SELECT string_agg(findings::text || facts::text, ' ') AS audits FROM contract_audits;",
    );
    expect(kept.rows[0].audits).not.toMatch(/marc[ou]s/i);

    const page = await fetch(
      `${orchestrator.origin}/bot/auditoria`,
      await orchestrator.asAdministrator(),
    );
    expect(await page.text()).toContain(
      "Cônjuge: nome diferente do documento anexado",
    );
  });

  test("Keeps the name a marriage gave when the card is from before it", async () => {
    const theirs = card("the spouse's", FILE.spouseIdentity);
    const marriage = certificate("of the couple");
    const people = coupleOf({ name: "Marcos Vieira Lima Prado" }, [
      marriage,
      theirs,
    ]);
    // The card prints the name the spouse had, and the certificate the one the registration has
    vision.read(theirs.content, [
      { name: SPOUSE, taxpayer_number: SPOUSE_CPF },
    ]);
    vision.read(marriage.content, [
      { kind: "marriage_certificate", name: CLIENT, married_name: CLIENT },
      {
        kind: "marriage_certificate",
        name: SPOUSE,
        married_name: "Marcos Vieira Lima Prado",
      },
    ]);

    const contract = await auditOf(people);

    expect(contract.verdict).toBe("clear");
    expect(differentOf(contract)).toEqual([]);
    expect(readings()).toHaveLength(2);
  });

  test("Says nothing of the name of who is married when the certificate does not tell it", async () => {
    const theirs = card("the spouse's", FILE.spouseIdentity);
    const marriage = certificate("of the couple");
    const people = coupleOf({ name: "Marcos Vieira Prado" }, [
      marriage,
      theirs,
    ]);
    // A card alone may be from before the marriage: it does not say the registration is wrong
    vision.read(theirs.content, [
      { name: SPOUSE, taxpayer_number: SPOUSE_CPF },
    ]);
    vision.read(marriage.content, [
      { kind: "marriage_certificate", name: CLIENT },
      { kind: "marriage_certificate", name: SPOUSE },
    ]);

    const contract = await auditOf(people);

    expect(contract.verdict).toBe("clear");
    expect(differentOf(contract)).toEqual([]);
  });

  // The audit of a divorced client with two cards of their own, each printing a name and the day it was
  // issued
  function auditOfDivorced(older, newer, marital = "Divorced") {
    const old = card("of the marriage");
    const recent = card("after the divorce");
    const client = sourcePerson(1, {
      name: CLIENT,
      marital,
      files: [old, recent, FILE.addressProof, FILE.marriageCertificate],
    });
    vision.read(old.content, [{ taxpayer_number: "900.000.000-01", ...older }]);
    vision.read(recent.content, [
      { taxpayer_number: "900.000.000-01", ...newer },
    ]);

    return auditOf([client]);
  }

  test("Follows the most recent card for the name of who is divorced", async () => {
    // The registration still has the name of the marriage, which the new card no longer prints
    const contract = await auditOfDivorced(
      { name: CLIENT, issued_on: "2015-03-10" },
      { name: "Joana Prado de Souza", issued_on: "2024-08-02" },
    );

    expect(differentOf(contract)).toEqual([
      { id: "name", document: "identity" },
    ]);
    expect(readings()).toHaveLength(4);
  });

  test("Says nothing of the name of who is divorced when the most recent card prints it", async () => {
    const contract = await auditOfDivorced(
      { name: "Joana Prado de Souza", issued_on: "2009-03-10" },
      { name: CLIENT, issued_on: "2024-08-02" },
    );

    expect(contract.verdict).toBe("clear");
    expect(differentOf(contract)).toEqual([]);
  });

  test("Says nothing of the name of who is divorced when a card does not tell when it was issued", async () => {
    const contract = await auditOfDivorced(
      { name: CLIENT },
      { name: "Joana Prado de Souza", issued_on: "2024-08-02" },
    );

    expect(contract.verdict).toBe("clear");
    expect(differentOf(contract)).toEqual([]);
  });

  test.each([
    ["is separated", "Separated"],
    ["lives in a stable union", "Stable union"],
  ])(
    "Follows the most recent card for the name of who %s",
    async (_, marital) => {
      const contract = await auditOfDivorced(
        { name: CLIENT, issued_on: "2015-03-10" },
        { name: "Joana Prado de Souza", issued_on: "2024-08-02" },
        marital,
      );

      expect(differentOf(contract)).toEqual([
        { id: "name", document: "identity" },
      ]);
    },
  );

  // The audit of a widowed client registered with the name the test gives, with a card from before the
  // marriage and the certificate of it, which tells the name the client uses since
  function auditOfWidowed(name) {
    const old = card("from before the marriage");
    const marriage = certificate("of the marriage");
    const client = sourcePerson(1, {
      name,
      marital: "Widowed",
      files: [old, FILE.addressProof, marriage],
    });
    vision.read(old.content, [
      { name: "Joana Prado de Souza", taxpayer_number: "900.000.000-01" },
    ]);
    vision.read(marriage.content, [
      {
        kind: "marriage_certificate",
        name: "Joana Prado de Souza",
        married_name: CLIENT,
      },
      { kind: "marriage_certificate", name: SPOUSE, married_name: SPOUSE },
    ]);

    return auditOf([client]);
  }

  test("Follows the marriage certificate for the name of who is widowed", async () => {
    // The registration has the name of the old card
    expect(differentOf(await auditOfWidowed("Joana Prado de Souza"))).toEqual([
      { id: "name", document: "marriage_certificate" },
    ]);
  });

  test("Keeps the name of the marriage of who is widowed, whatever the old card prints", async () => {
    expect(differentOf(await auditOfWidowed(CLIENT))).toEqual([]);
  });

  test("Says the name of who is single is not the one the card prints", async () => {
    const own = card("front");
    const client = sourcePerson(1, {
      name: "Joana Prado de Sousa Lima",
      files: [own, FILE.addressProof, FILE.birthCertificate],
    });
    vision.read(own.content, [
      { name: CLIENT, taxpayer_number: "900.000.000-01" },
    ]);

    expect(differentOf(await auditOf([client]))).toEqual([
      { id: "name", document: "identity" },
    ]);
  });

  test("Leaves alone a name of the client that the card cuts in the middle of a word", async () => {
    const own = card("front");
    const client = sourcePerson(1, {
      name: CLIENT,
      files: [own, FILE.addressProof, FILE.birthCertificate],
    });
    vision.read(own.content, [
      { name: "JOANA PRADO DE SOUZA LI", taxpayer_number: "900.000.000-01" },
    ]);

    const contract = await auditOf([client]);

    expect(contract.verdict).toBe("clear");
    expect(differentOf(contract)).toEqual([]);
  });

  test("Says which fields filled in a document of the client prints another way, read so twice", async () => {
    const own = card("front");
    const client = sourcePerson(1, {
      name: CLIENT,
      // A letter of the name, a digit of the number and the issuer are not what the card prints
      mother: "Tereza Prado de Sousa",
      idNumber: "123456",
      idIssuer: "SESP/AL",
      files: [own, FILE.addressProof, FILE.birthCertificate],
    });
    vision.read(own.content, [
      {
        name: CLIENT,
        taxpayer_number: "900.000.000-01",
        mother_name: MOTHER,
        birth_date: "1990-02-01",
        identity_number: "1234567",
        identity_issuer: "SSP/AL",
      },
    ]);

    const contract = await auditOf([client]);

    expect(contract.verdict).toBe("findings");
    expect(differentOf(contract)).toEqual([
      { id: "identity_issuer", document: "identity" },
      { id: "identity_number", document: "identity" },
      { id: "mother_name", document: "identity" },
    ]);
    expect(blankOf(contract)).toEqual([]);
    // The card was read once more, to be sure
    expect(readings()).toHaveLength(2);
    expect(contract.facts.documents_filled).toBe(1);

    // What the card says is kept nowhere
    const kept = await database.query(
      "SELECT string_agg(findings::text || facts::text, ' ') AS audits FROM contract_audits;",
    );
    expect(kept.rows[0].audits).not.toContain("Tereza");
    expect(kept.rows[0].audits).not.toContain("1234567");
    expect(kept.rows[0].audits).not.toContain("SSP");

    // The page says it in words
    const page = await fetch(
      `${orchestrator.origin}/bot/auditoria`,
      await orchestrator.asAdministrator(),
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Nome da mãe diferente do documento anexado");
    expect(html).toContain("RG diferente do documento anexado");
  });

  test("Does not call a registration wrong on one reading alone", async () => {
    const own = card("front");
    const client = sourcePerson(1, {
      name: CLIENT,
      mother: MOTHER,
      files: [own, FILE.addressProof, FILE.birthCertificate],
    });
    // A letter read wrong the first time, and right the second
    vision.read(
      own.content,
      [{ name: CLIENT, mother_name: "Tereza Prado de Sousa" }],
      [{ name: CLIENT, mother_name: MOTHER }],
    );

    const contract = await auditOf([client]);

    expect(contract.verdict).toBe("clear");
    expect(differentOf(contract)).toEqual([]);
    expect(readings()).toHaveLength(2);
  });

  test("Says nothing when a document prints the same thing written another way", async () => {
    const own = card("front");
    const client = sourcePerson(1, {
      name: CLIENT,
      mother: "TEREZA PRADO SOUZA",
      born: "01/02/1990",
      idNumber: "1.234.567",
      idIssuer: "SSP",
      files: [own, FILE.addressProof, FILE.birthCertificate],
    });
    vision.read(own.content, [
      {
        name: CLIENT,
        mother_name: "Tereza Prado de Souza",
        birth_date: "1990-02-01",
        identity_number: "01234567",
        identity_issuer: "SSP/AL",
      },
    ]);

    const contract = await auditOf([client]);

    expect(contract.verdict).toBe("clear");
    expect(differentOf(contract)).toEqual([]);
    // Nothing to be sure of: the card was read once
    expect(readings()).toHaveLength(1);
    expect(contract.facts.documents_filled).toBe(1);
  });

  test("Leaves alone a name the card cuts short and a number without its end", async () => {
    const own = card("front");
    const client = sourcePerson(1, {
      name: CLIENT,
      mother: "Tereza Prado de Souza Albuquerque",
      idNumber: "12345678",
      files: [own, FILE.addressProof, FILE.birthCertificate],
    });
    vision.read(own.content, [
      {
        name: CLIENT,
        mother_name: "TEREZA PRADO DE SOUZA ALBUQ",
        identity_number: "1234567",
      },
    ]);

    const contract = await auditOf([client]);

    expect(contract.verdict).toBe("clear");
    expect(differentOf(contract)).toEqual([]);
  });

  test("Leaves alone a parent's name read in the place of the client's own", async () => {
    const own = card("front");
    const client = sourcePerson(1, {
      name: CLIENT,
      mother: MOTHER,
      files: [own, FILE.addressProof, FILE.birthCertificate],
    });
    vision.read(own.content, [{ name: CLIENT, mother_name: CLIENT }]);

    const contract = await auditOf([client]);

    expect(contract.verdict).toBe("clear");
    expect(differentOf(contract)).toEqual([]);
  });

  test("Shows no file to the model when the client attached none it reads", async () => {
    const client = sourcePerson(1, {
      name: CLIENT,
      email: "",
      files: [FILE.identity, FILE.addressProof, FILE.birthCertificate],
    });

    const contract = await auditOf([client]);

    expect(blankOf(contract)).toEqual([
      { kind: "blank_field", id: "email", document: undefined },
    ]);
    expect(contract.facts.documents_filled).toBeUndefined();
    expect(readings()).toHaveLength(0);
  });

  test("Does not send a long PDF to be read: it is not a personal document", async () => {
    const long = {
      type: FILE.identity,
      content: pdf(
        Array.from({ length: 7 }, (_, page) => [
          "IDENTITY CARD",
          `Page ${page + 1}`,
        ]),
      ),
    };
    const client = sourcePerson(1, {
      name: CLIENT,
      mother: "",
      files: [long, FILE.addressProof, FILE.birthCertificate],
    });
    vision.read(long.content, [{ name: CLIENT, mother_name: MOTHER }]);

    const contract = await auditOf([client]);

    expect(blankOf(contract)).toEqual([
      { kind: "blank_field", id: "mother_name", document: undefined },
    ]);
    expect(readings()).toHaveLength(0);
  });

  test("Goes on without the model when it does not answer", async () => {
    const own = card("front");
    const client = sourcePerson(1, {
      name: CLIENT,
      mother: "",
      files: [own, FILE.addressProof, FILE.birthCertificate],
    });
    vision.read(own.content, { status: 500 });

    const contract = await auditOf([client]);

    expect(contract.verdict).toBe("findings");
    expect(blankOf(contract)).toEqual([
      { kind: "blank_field", id: "mother_name", document: undefined },
    ]);
    expect(contract.facts.documents_filled).toBeUndefined();
  });
});

// The bot attending a contract awaiting review of a married client whose spouse has no mother's name
// and no job in the registration, with the spouse's card attached to the client's. readings: what the
// model reads in that card, one for each time it is asked; ofSpouse: what else the spouse's registration
// says; married: what the model reads in the certificate of the marriage, when the test has one with
// something in it.
describe("The review bot, with a model that reads the documents", () => {
  const MOTHER_OF_SPOUSE = "Lúcia Vieira Lima";
  const WRONG_MOTHER = "Lucia Vieira Lins";
  let theirs;

  async function handOver(
    readings = [],
    ofSpouse = {},
    married = null,
    ofClient = {},
  ) {
    const marriage = married
      ? certificate("of the couple")
      : FILE.marriageCertificate;
    theirs = card("the spouse's", FILE.spouseIdentity);
    const spouse = sourcePerson(2, {
      name: SPOUSE,
      marital: "Married",
      regime: "Partial",
      mother: "",
      job: "",
      files: [],
      ...ofSpouse,
    });
    const client = sourcePerson(1, {
      name: CLIENT,
      marital: "Married",
      regime: "Partial",
      linked: [{ document: spouse.document, role: LINKED.spouse }],
      files: [FILE.identity, FILE.addressProof, marriage, theirs],
      ...ofClient,
    });

    if (married) {
      vision.read(marriage.content, married);
    }

    source.setContracts([
      sourceContract(1, {
        review: { status: STATUS.awaiting },
        client: CLIENT,
      }),
    ]);
    const { id: readingId } = await orchestrator.requestReading();
    expect((await orchestrator.waitForReading(readingId)).status).toBe("done");
    const sweep = await orchestrator.requestSignatureSweep();
    expect((await orchestrator.waitForSignatureSweep(sweep.id)).status).toBe(
      "done",
    );
    source.state.writes.length = 0;
    source.setProposals([sourceProposal(1)]);
    source.setPeople([client, spouse]);
    vision.read(
      theirs.content,
      ...(readings.length > 0
        ? readings
        : [[{ name: SPOUSE, mother_name: MOTHER_OF_SPOUSE }]]),
    );

    const response = await fetch(
      `${orchestrator.origin}/api/v1/bot-attendances`,
      await orchestrator.asWritingAdministrator({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source_code: 1 }),
      }),
    );
    expect(response.status).toBe(201);

    return (await response.json()).id;
  }

  async function find(id) {
    const response = await fetch(
      `${orchestrator.origin}/api/v1/bot-attendances/${id}`,
      await orchestrator.asWritingAdministrator(),
    );
    expect(response.status).toBe(200);
    return response.json();
  }

  const lastStep = (attendance) => attendance.steps.at(-1);
  const kindsOf = (attendance) =>
    attendance.steps.map(({ kind, status }) => [kind, status]);

  function until(id, reached, what) {
    return retry(
      async () => {
        const attendance = await find(id);

        if (!reached(attendance)) {
          throw new Error(
            `Waiting for ${what}: ${JSON.stringify(kindsOf(attendance))}`,
          );
        }

        return attendance;
      },
      { retries: 150, minTimeout: 200, factor: 1 },
    );
  }

  function waitingFor(id, kind) {
    return until(
      id,
      (attendance) =>
        lastStep(attendance)?.kind === kind &&
        lastStep(attendance).status === "waiting",
      `${kind} to wait for the go-ahead`,
    );
  }

  async function decide(id, decision, kind) {
    const attendance = await waitingFor(id, kind);
    const response = await fetch(
      `${orchestrator.origin}/api/v1/bot-attendances/${id}/decisions`,
      await orchestrator.asWritingAdministrator({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision, step_id: lastStep(attendance).id }),
      }),
    );
    const answer = await response.json();
    expect({ status: response.status, answer }).toMatchObject({ status: 200 });
  }

  const saves = () =>
    source.state.writes.filter(({ kind }) => kind === "person-save");
  const personOf = (name) =>
    structuredClone(source.state.people.find((person) => person.name === name));

  test("Fills in what the spouse's document shows, says so in the chat and asks the broker only for the rest", async () => {
    const id = await handOver();
    const clientBefore = personOf(CLIENT);
    const spouseBefore = personOf(SPOUSE);
    await decide(id, "go", "announce");

    // Which fields and from which document, and nothing of what the document says
    let attendance = await waitingFor(id, "fill");
    expect(attendance.steps.at(-2)).toMatchObject({
      kind: "review",
      result: {
        verdict: "pendency",
        fillable: [
          {
            id: "mother_name",
            label: "Nome da mãe",
            of: "spouse",
            document: "identity",
          },
        ],
      },
    });
    expect(JSON.stringify(attendance)).not.toMatch(/l[uú]cia/i);
    expect(saves()).toHaveLength(0);

    await decide(id, "go", "fill");
    attendance = await waitingFor(id, "notify_filled");
    expect(attendance.steps.at(-2)).toMatchObject({
      kind: "fill",
      status: "done",
      result: {
        filled: [
          {
            id: "mother_name",
            label: "Nome da mãe",
            of: "spouse",
            from: "identity",
          },
        ],
        // The model read the card twice for the save
        vision: { asked: 2 },
      },
    });
    expect(lastStep(attendance).text).toBe(
      "Preenchi no cadastro do cônjuge, pelo documento anexado: nome da mãe. Qualquer divergência, me avisa aqui.",
    );
    expect(JSON.stringify(attendance)).not.toMatch(/l[uú]cia/i);

    // One save, with the whole registration and the token of the form
    expect(saves()).toHaveLength(1);
    expect(saves()[0].token).toBe(source.state.formToken);
    expect(saves()[0].fields).toMatchObject({
      Document: clientBefore.document,
      Name: CLIENT,
      Born: "1990-02-01",
      "Addresses[1][Street]": "Rua Dois",
      "Phones[2][Type]": "Reference",
      "Linked[0][Document]": spouseBefore.document,
      "Linked[0][Role]": String(LINKED.spouse),
      "Linked[0][Mother]": MOTHER_OF_SPOUSE.toUpperCase(),
      "Linked[0][Job]": "",
      FromReview: "true",
    });
    // Nothing else changed in either registration
    expect(personOf(CLIENT)).toEqual(clientBefore);
    expect(personOf(SPOUSE)).toEqual({
      ...spouseBefore,
      mother: MOTHER_OF_SPOUSE.toUpperCase(),
    });

    await decide(id, "go", "notify_filled");
    attendance = await waitingFor(id, "ask_fix");
    expect(kindsOf(attendance)).toEqual([
      ["take", "done"],
      ["announce", "done"],
      ["review", "done"],
      ["fill", "done"],
      ["notify_filled", "done"],
      ["review", "done"],
      ["ask_fix", "waiting"],
    ]);
    expect(lastStep(attendance).text).toMatch(/profissão/);
    expect(lastStep(attendance).text).not.toMatch(/mãe/);
    expect(saves()).toHaveLength(1);
  });

  test("Sends the body the form of the source system sends: the client's phones with the spouse, nothing for a blank and for a code 0", async () => {
    const own = [{ type: PHONE.mobile, number: "82988880000" }];
    const id = await handOver([], { phones: own }, null, {
      origin: 0,
      phones: [
        { type: PHONE.mobile, number: "82999990000", extension: "Ramal 12" },
        { type: PHONE.reference, number: "82999990001" },
        { type: PHONE.reference, number: "82999990002" },
      ],
    });
    const clientBefore = personOf(CLIENT);
    await decide(id, "go", "announce");
    await decide(id, "go", "fill");
    const attendance = await waitingFor(id, "notify_filled");

    expect(attendance.steps.at(-2)).toMatchObject({
      kind: "fill",
      status: "done",
      result: { filled: [{ id: "mother_name", of: "spouse" }] },
    });
    expect(saves()).toHaveLength(1);
    const { fields } = saves()[0];
    expect(fields).toMatchObject({
      "Phones[0][Number]": "82999990000",
      "Phones[0][Extension]": "Ramal 12",
      "Phones[1][Number]": "82999990001",
      // The spouse goes with the client's phones, as the form sends them, not with their own
      "Linked[0][Phones][0][Number]": "82999990000",
      "Linked[0][Phones][0][Extension]": "Ramal 12",
      "Linked[0][Phones][2][Number]": "82999990002",
      // A code 0 is no choice: the form sends it as 0 in one value and as nothing in the other
      Origin: "0",
      OriginChosen: "",
    });
    // An extension in blank is left out of the body, not sent empty
    expect(fields).not.toHaveProperty(["Phones[1][Extension]"]);
    expect(fields).not.toHaveProperty(["Linked[0][Phones][1][Extension]"]);
    expect(
      Object.keys(fields).filter((name) =>
        name.startsWith("Linked[0][Phones]["),
      ),
    ).toHaveLength(7);
    // Nothing of that changed either registration
    expect(personOf(CLIENT)).toEqual(clientBefore);
    expect(personOf(SPOUSE).phones).toEqual(own);
  });

  test("Fills in nothing the model does not read the same way twice, and asks the broker", async () => {
    const once = [{ name: SPOUSE, mother_name: MOTHER_OF_SPOUSE }];
    const id = await handOver([
      once,
      once,
      [{ name: SPOUSE, mother_name: "Lúcia Vieira Lins" }],
    ]);
    await decide(id, "go", "announce");
    await decide(id, "go", "fill");

    const attendance = await waitingFor(id, "ask_fix");
    expect(attendance.steps.at(-2)).toMatchObject({
      kind: "fill",
      status: "done",
      result: { filled: [] },
    });
    expect(lastStep(attendance).text).toMatch(/mãe/);
    expect(saves()).toHaveLength(0);
    expect(personOf(SPOUSE).mother).toBe("");
  });

  test("Writes only the fields a person saw before the go-ahead, and shows the rest in the next check", async () => {
    // The check reads the card once and sees the mother's name; at the time of writing the model
    // reads a number too, twice the same
    const seen = [{ name: SPOUSE, mother_name: MOTHER_OF_SPOUSE }];
    const more = [{ ...seen[0], identity_number: "7654321" }];
    const id = await handOver([seen, more]);
    const spouseBefore = personOf(SPOUSE);
    await decide(id, "go", "announce");

    let attendance = await waitingFor(id, "fill");
    expect(attendance.steps.at(-2).result.fillable).toEqual([
      {
        id: "mother_name",
        label: "Nome da mãe",
        of: "spouse",
        document: "identity",
      },
    ]);

    await decide(id, "go", "fill");
    attendance = await waitingFor(id, "notify_filled");
    expect(attendance.steps.at(-2)).toMatchObject({
      kind: "fill",
      status: "done",
    });
    expect(attendance.steps.at(-2).result).toMatchObject({
      filled: [
        {
          id: "mother_name",
          label: "Nome da mãe",
          of: "spouse",
          from: "identity",
        },
      ],
      left: [
        {
          id: "identity_number",
          label: "RG",
          of: "spouse",
          from: "identity",
          corrects: true,
        },
      ],
    });
    expect(attendance.steps.at(-2).result.filled).toHaveLength(1);
    expect(lastStep(attendance).text).toBe(
      "Preenchi no cadastro do cônjuge, pelo documento anexado: nome da mãe. Qualquer divergência, me avisa aqui.",
    );
    expect(JSON.stringify(attendance)).not.toMatch(/7654321/);

    // One save, and the number stays as it was
    expect(saves()).toHaveLength(1);
    expect(saves()[0].fields).toMatchObject({
      "Linked[0][Mother]": MOTHER_OF_SPOUSE.toUpperCase(),
      "Linked[0][IdNumber]": spouseBefore.idNumber,
    });
    expect(personOf(SPOUSE)).toEqual({
      ...spouseBefore,
      mother: MOTHER_OF_SPOUSE.toUpperCase(),
    });

    // The next check shows the number, and it waits for a go-ahead of its own
    await decide(id, "go", "notify_filled");
    attendance = await waitingFor(id, "fill");
    expect(attendance.steps.at(-2)).toMatchObject({
      kind: "review",
      result: {
        fillable: [
          {
            id: "identity_number",
            label: "RG",
            of: "spouse",
            document: "identity",
            corrects: true,
          },
        ],
      },
    });
    expect(saves()).toHaveLength(1);
    expect(personOf(SPOUSE).idNumber).toBe(spouseBefore.idNumber);

    await decide(id, "go", "fill");
    attendance = await waitingFor(id, "notify_filled");
    expect(attendance.steps.at(-2).result).toMatchObject({
      filled: [{ id: "identity_number", of: "spouse", corrects: true }],
    });
    expect(attendance.steps.at(-2).result.left).toBeUndefined();
    expect(saves()).toHaveLength(2);
    expect(personOf(SPOUSE).idNumber).toBe("7654321");
  });

  test("Does not overwrite a field a person agreed to fill in while it was in blank", async () => {
    const id = await handOver();
    await decide(id, "go", "announce");
    await waitingFor(id, "fill");

    // Somebody fills it in another way between the check and the go-ahead
    source.state.people.find((person) => person.name === SPOUSE).mother =
      WRONG_MOTHER;
    await decide(id, "go", "fill");

    const attendance = await until(
      id,
      ({ steps }) =>
        steps.some(({ kind, status }) => kind === "fill" && status === "done"),
      "the filling to end",
    );
    expect(
      attendance.steps.find(({ kind }) => kind === "fill").result,
    ).toMatchObject({
      filled: [],
      left: [{ id: "mother_name", of: "spouse", corrects: true }],
    });
    expect(saves()).toHaveLength(0);
    expect(personOf(SPOUSE).mother).toBe(WRONG_MOTHER);
  });

  test("Corrects what the spouse's document prints another way, and says so in the chat", async () => {
    const id = await handOver([], { mother: WRONG_MOTHER });
    const clientBefore = personOf(CLIENT);
    const spouseBefore = personOf(SPOUSE);
    await decide(id, "go", "announce");

    // Which field is wrong, and nothing of what the document says
    let attendance = await waitingFor(id, "fill");
    expect(attendance.steps.at(-2)).toMatchObject({
      kind: "review",
      result: {
        verdict: "pendency",
        fillable: [
          {
            id: "mother_name",
            label: "Nome da mãe",
            of: "spouse",
            document: "identity",
            corrects: true,
          },
        ],
      },
    });
    expect(JSON.stringify(attendance)).not.toMatch(/l[uú]cia/i);
    expect(saves()).toHaveLength(0);

    await decide(id, "go", "fill");
    attendance = await waitingFor(id, "notify_filled");
    expect(attendance.steps.at(-2)).toMatchObject({
      kind: "fill",
      status: "done",
      result: {
        filled: [
          {
            id: "mother_name",
            label: "Nome da mãe",
            of: "spouse",
            from: "identity",
            corrects: true,
          },
        ],
        vision: { asked: 2 },
      },
    });
    expect(lastStep(attendance).text).toBe(
      "Corrigi no cadastro do cônjuge, pelo documento anexado: nome da mãe. Qualquer divergência, me avisa aqui.",
    );
    expect(JSON.stringify(attendance)).not.toMatch(/l[uú]cia/i);

    // One save, and only the mother's name is another
    expect(saves()).toHaveLength(1);
    expect(saves()[0].fields).toMatchObject({
      "Linked[0][Mother]": MOTHER_OF_SPOUSE.toUpperCase(),
      "Linked[0][IdNumber]": spouseBefore.idNumber,
    });
    expect(personOf(CLIENT)).toEqual(clientBefore);
    expect(personOf(SPOUSE)).toEqual({
      ...spouseBefore,
      mother: MOTHER_OF_SPOUSE.toUpperCase(),
    });

    // Checked again, the name is no longer something to fix
    await decide(id, "go", "notify_filled");
    attendance = await waitingFor(id, "ask_fix");
    expect(kindsOf(attendance).slice(2)).toEqual([
      ["review", "done"],
      ["fill", "done"],
      ["notify_filled", "done"],
      ["review", "done"],
      ["ask_fix", "waiting"],
    ]);
    expect(lastStep(attendance).text).toMatch(/profissão/);
    expect(lastStep(attendance).text).not.toMatch(/mãe/);
    expect(saves()).toHaveLength(1);
  });

  test("Corrects the name of the spouse by the marriage certificate, whatever the card prints", async () => {
    // The card, from before the marriage, is the spouse's by its CPF; the registration has a letter
    // wrong in the name the certificate gives
    const id = await handOver(
      [[{ name: SPOUSE, taxpayer_number: SPOUSE_CPF }]],
      { name: "Marcus Vieira Lima Prado", mother: MOTHER_OF_SPOUSE },
      [
        { kind: "marriage_certificate", name: CLIENT, married_name: CLIENT },
        {
          kind: "marriage_certificate",
          name: SPOUSE,
          married_name: "Marcos Vieira Lima Prado",
        },
      ],
    );
    await decide(id, "go", "announce");
    await decide(id, "go", "fill");

    let attendance = await waitingFor(id, "notify_filled");
    expect(attendance.steps.at(-2).result.filled).toEqual([
      {
        id: "name",
        label: "Nome",
        of: "spouse",
        from: "marriage_certificate",
        corrects: true,
      },
    ]);
    expect(lastStep(attendance).text).toBe(
      "Corrigi no cadastro do cônjuge, pelo documento anexado: nome. Qualquer divergência, me avisa aqui.",
    );
    expect(JSON.stringify(attendance)).not.toMatch(/marc[ou]s/i);
    expect(saves()).toHaveLength(1);
    expect(saves()[0].fields).toMatchObject({
      Name: CLIENT,
      "Linked[0][Name]": "MARCOS VIEIRA LIMA PRADO",
      "Linked[0][Mother]": MOTHER_OF_SPOUSE,
    });

    // Checked again, the name is right: only the job is left, for the broker
    await decide(id, "go", "notify_filled");
    attendance = await waitingFor(id, "ask_fix");
    expect(lastStep(attendance).text).toMatch(/profissão/);
    expect(lastStep(attendance).text).not.toMatch(/nome/i);
    expect(saves()).toHaveLength(1);
  });

  // A married client registered with the name from before the marriage: the certificate tells the one
  // the client uses since. Nothing of the spouse is left for a document to show.
  const MARRIED_CLIENT = "Joana Prado de Souza Vieira";
  const handOverRenamed = () =>
    handOver([], { mother: MOTHER_OF_SPOUSE }, [
      {
        kind: "marriage_certificate",
        name: CLIENT,
        married_name: MARRIED_CLIENT,
      },
      { kind: "marriage_certificate", name: SPOUSE, married_name: SPOUSE },
    ]);

  test("Corrects the name of the client and goes on, when the contract follows the registration", async () => {
    const id = await handOverRenamed();
    // The list of contracts of the source system shows the name the registration has
    source.state.onPersonSave = (saved) => {
      source.state.contracts[0].client = saved.name;
    };
    await decide(id, "go", "announce");
    await decide(id, "go", "fill");

    let attendance = await waitingFor(id, "notify_filled");
    expect(attendance.steps.at(-2).result.filled).toMatchObject([
      {
        id: "name",
        label: "Nome",
        from: "marriage_certificate",
        corrects: true,
      },
    ]);
    expect(lastStep(attendance).text).toBe(
      "Corrigi no cadastro do cliente, pelo documento anexado: nome. Qualquer divergência, me avisa aqui.",
    );
    expect(saves()).toHaveLength(1);
    expect(saves()[0].fields).toMatchObject({
      Name: MARRIED_CLIENT.toUpperCase(),
      "Linked[0][Name]": SPOUSE,
    });

    // The registration is found again, by the name the contract now shows
    await decide(id, "go", "notify_filled");
    attendance = await waitingFor(id, "ask_fix");
    expect(lastStep(attendance).text).toMatch(/profissão/);
    expect(lastStep(attendance).text).not.toMatch(/nome/i);
    expect(saves()).toHaveLength(1);
  });

  test("Stops for a person when the contract keeps the name the client had", async () => {
    const id = await handOverRenamed();
    await decide(id, "go", "announce");
    await decide(id, "go", "fill");
    await decide(id, "go", "notify_filled");

    // Nobody has the name of the contract any more: the bot does not tell, and asks the broker nothing
    const attendance = await until(
      id,
      (current) => current.hold === "review",
      "the bot to stop",
    );
    expect(kindsOf(attendance).slice(2)).toEqual([
      ["review", "done"],
      ["fill", "done"],
      ["notify_filled", "done"],
      ["review", "done"],
    ]);
    expect(saves()).toHaveLength(1);
  });

  test("Tells in the chat what it filled in and what it corrected", async () => {
    const id = await handOver([
      [
        {
          name: SPOUSE,
          mother_name: MOTHER_OF_SPOUSE,
          identity_number: "7654321",
        },
      ],
    ]);
    await decide(id, "go", "announce");
    await decide(id, "go", "fill");

    const attendance = await waitingFor(id, "notify_filled");
    expect(attendance.steps.at(-2).result.filled).toEqual([
      {
        id: "mother_name",
        label: "Nome da mãe",
        of: "spouse",
        from: "identity",
      },
      {
        id: "identity_number",
        label: "RG",
        of: "spouse",
        from: "identity",
        corrects: true,
      },
    ]);
    expect(lastStep(attendance).text).toBe(
      [
        "Ajustei o cadastro pelos documentos anexados:",
        "- preenchi do cônjuge: nome da mãe",
        "- corrigi do cônjuge: RG",
        "Qualquer divergência, me avisa aqui.",
      ].join("\n"),
    );
    expect(saves()).toHaveLength(1);
    expect(saves()[0].fields).toMatchObject({
      "Linked[0][Mother]": MOTHER_OF_SPOUSE.toUpperCase(),
      "Linked[0][IdNumber]": "7654321",
    });
  });

  test("Asks the broker for the correction when a person skips it", async () => {
    const id = await handOver([], { mother: WRONG_MOTHER });
    await decide(id, "go", "announce");
    await decide(id, "skip", "fill");

    const attendance = await waitingFor(id, "ask_fix");
    expect(lastStep(attendance).text).toContain(
      "corrigir nome da mãe do cônjuge, que está diferente do documento anexado",
    );
    expect(saves()).toHaveLength(0);
    expect(personOf(SPOUSE).mother).toBe(WRONG_MOTHER);
  });

  test("Stops for a person when a field it corrected is wrong again", async () => {
    const id = await handOver([], { mother: WRONG_MOTHER });
    await decide(id, "go", "announce");
    await decide(id, "go", "fill");
    await waitingFor(id, "notify_filled");
    // Somebody puts the name back as it was
    source.state.people.find(({ name }) => name === SPOUSE).mother =
      WRONG_MOTHER;
    await decide(id, "go", "notify_filled");

    const attendance = await until(
      id,
      (current) => current.hold === "fill_undone",
      "the bot to stop",
    );
    expect(kindsOf(attendance).slice(2)).toEqual([
      ["review", "done"],
      ["fill", "done"],
      ["notify_filled", "done"],
      ["review", "done"],
    ]);
    expect(attendance.options).toEqual(["review", "release", "stop"]);
    // Never a second save
    expect(saves()).toHaveLength(1);
    expect(personOf(SPOUSE).mother).toBe(WRONG_MOTHER);
  });

  test("Leaves everything to the broker when a person skips the filling", async () => {
    const id = await handOver();
    await decide(id, "go", "announce");
    await decide(id, "skip", "fill");

    const attendance = await waitingFor(id, "ask_fix");
    expect(kindsOf(attendance).slice(2)).toEqual([
      ["review", "done"],
      ["fill", "skipped"],
      ["ask_fix", "waiting"],
    ]);
    expect(lastStep(attendance).text).toMatch(/mãe/);
    expect(saves()).toHaveLength(0);
  });

  test("Stops for a person when the save changes something it was not asked to", async () => {
    const id = await handOver();
    // The source system drops the second address of a registration it saves
    source.state.onPersonSave = (person) => {
      person.other = { street: "", number: "", zip: "" };
    };
    await decide(id, "go", "announce");
    await decide(id, "go", "fill");

    const attendance = await until(
      id,
      (current) => current.hold === "fill_failed",
      "the bot to stop",
    );
    expect(lastStep(attendance)).toMatchObject({
      kind: "fill",
      status: "failed",
      result: { written: true },
      error: {
        message:
          "O cadastro foi gravado, mas 3 valores voltaram diferentes do que o bot mandou: Addresses[1][Street], Addresses[1][Number], Addresses[1][Zip].",
        action: "Confira o cadastro do cliente no sistema de origem.",
      },
    });
    expect(attendance.options).toEqual(["review", "release", "stop"]);
    // Never a second save
    expect(saves()).toHaveLength(1);
  });

  test("Writes nothing when the source system refuses the save", async () => {
    const id = await handOver();
    // The reason may quote the client: it is shown without the numbers
    source.state.personSaveAnswer = {
      message: "O CPF 123.456.789-09 já tem outro cadastro.",
    };
    await decide(id, "go", "announce");
    await decide(id, "go", "fill");

    const attendance = await until(
      id,
      (current) => current.hold === "fill_failed",
      "the bot to stop",
    );
    expect(lastStep(attendance).error.message).toBe(
      "O sistema de origem não gravou o cadastro do cliente: O CPF [número] já tem outro cadastro.",
    );
    expect(personOf(SPOUSE).mother).toBe("");
  });
});
