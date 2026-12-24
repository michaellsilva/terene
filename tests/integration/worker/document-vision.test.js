import database from "#infra/database.js";
import fakeDocuments from "#tests/fake-documents.js";
import fakeSource from "#tests/fake-source.js";
import fakeVision from "#tests/fake-vision.js";
import orchestrator from "#tests/orchestrator.js";

const { FILE, LINKED, sourceContract, sourcePerson } = fakeSource;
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
// A paper that is none of the documents the profile knows
const LETTER = [
  "Dear neighbour Fulano Secreto,",
  "the garden party is on Sunday.",
  "Bring the children and a cake.",
];
// A page of a PDF with enough text of its own for the local reading not to draw it
const LONG_LETTER = Array.from({ length: 6 }, () => LETTER).flat();
const MISSING_ADDRESS_PROOF = {
  kind: "missing_attachment",
  id: "address_proof",
  label: "Comprovante de endereço",
  kinds: ["address_proof"],
};
const MODEL = "claude-opus-5-5";

let source;
let vision;
let worker;

// A worker told to show a model the files its own reading cannot tell
function startWorkerWithVision() {
  return orchestrator.startWorker({
    env: {
      DOCUMENT_VISION: "on",
      ANTHROPIC_API_KEY: "key-of-the-test",
      ANTHROPIC_BASE_URL: vision.url,
    },
  });
}

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  source = await fakeSource.start();
  vision = await fakeVision.start();
  worker = await startWorkerWithVision();
});

afterAll(async () => {
  await orchestrator.stopWorker(worker);
  await vision.close();
  await source.close();
});

beforeEach(async () => {
  source.reset();
  vision.reset();
  await database.query(
    "TRUNCATE readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, document_kinds, bot_attendances, bot_attendance_steps;",
  );
});

async function audit() {
  const { id } = await orchestrator.requestAuditRun();
  const result = await orchestrator.waitForAuditRun(id);
  expect(result.status).toBe("done");
  return result;
}

// The audit of the one contract of the test
async function audited() {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/audits?verdict=all`,
    await orchestrator.asAdministrator(),
  );
  expect(response.status).toBe(200);
  const [contract] = (await response.json()).contracts;
  return contract;
}

// One contract whose client attached an identity card, a paper under the same type and a birth
// certificate: by the types, the proof of address is missing and the paper may be it
async function readClientWith(paper) {
  source.setContracts([sourceContract(1)]);
  const { id } = await orchestrator.requestReading();
  expect((await orchestrator.waitForReading(id)).status).toBe("done");
  source.setPeople([
    sourcePerson(1, {
      files: [
        { type: FILE.identity, content: picture(CARD) },
        { type: FILE.identity, content: paper },
        { type: FILE.birthCertificate, content: picture(BIRTH) },
      ],
    }),
  ]);
}

async function kept() {
  const { rows } = await database.query(
    "SELECT file_hash, model, kinds, settled FROM document_kinds ORDER BY created_at;",
  );
  return rows;
}

describe("The audit of the registrations, with a model that looks at the documents", () => {
  describe("A file the words of the profile do not recognize", () => {
    test("Goes to the model alone, and the document it shows is found", async () => {
      const letter = picture(LETTER);
      await readClientWith(letter);
      vision.answer(letter, {
        documents: ["address_proof"],
        unreadable: false,
      });

      await audit();

      const contract = await audited();
      expect(contract).toMatchObject({ verdict: "clear", findings: [] });
      expect(contract.facts).toMatchObject({ documents_seen: 1 });

      expect(vision.state.requests).toHaveLength(1);
      const [request] = vision.state.requests;
      expect(request).toMatchObject({
        model: MODEL,
        effort: "medium",
        fallbacks: "default",
        files: [
          {
            type: "image",
            mediaType: "image/png",
            hash: vision.hashOf(letter),
          },
        ],
      });
      expect(request.betas).toContain("server-side-fallback-2026-07-01");
      // The answer can only be kinds of document from a closed list
      expect(request.format).toMatchObject({
        type: "json_schema",
        schema: {
          additionalProperties: false,
          properties: {
            documents: { items: { type: "string" } },
            unreadable: { type: "boolean" },
          },
        },
      });
      // Nothing of the registration goes with the file
      expect(request.texts.join("\n")).not.toMatch(
        /Cliente|Fulano|vendedor|9000000000|57000000/,
      );
    });

    test("Is something else for the model: the document is missing for sure", async () => {
      const letter = picture(LETTER);
      await readClientWith(letter);
      vision.answer(letter, { documents: ["other"], unreadable: false });

      await audit();

      expect(await audited()).toMatchObject({
        verdict: "findings",
        findings: [{ ...MISSING_ADDRESS_PROOF, certain: true }],
      });
    });

    test("Is unreadable for the model too: the document stays to be looked for", async () => {
      const letter = picture(LETTER);
      await readClientWith(letter);
      vision.answer(letter, { documents: [], unreadable: true });

      await audit();

      const contract = await audited();
      expect(contract).toMatchObject({
        verdict: "unknown",
        findings: [{ ...MISSING_ADDRESS_PROOF, certain: false }],
      });
      expect(contract.facts).toMatchObject({ documents_seen: 1 });
    });

    test("Goes as a document when it is a PDF", async () => {
      const file = pdf([scanned(LETTER)]);
      await readClientWith(file);
      vision.answer(file, { documents: ["address_proof"], unreadable: false });

      await audit();

      expect(await audited()).toMatchObject({ verdict: "clear" });
      expect(vision.state.requests).toHaveLength(1);
      expect(vision.state.requests[0].files).toEqual([
        {
          type: "document",
          mediaType: "application/pdf",
          hash: vision.hashOf(file),
        },
      ]);
    });

    describe("With more pages than the local reading reads", () => {
      test("Goes to the model whole, and the document it shows is found", async () => {
        const file = pdf(Array.from({ length: 10 }, () => LONG_LETTER));
        await readClientWith(file);
        vision.answer(file, {
          documents: ["company", "address_proof"],
          unreadable: false,
        });

        await audit();

        expect(await audited()).toMatchObject({ verdict: "clear" });
        expect(vision.state.requests).toHaveLength(1);
        expect(vision.state.requests[0].files).toEqual([
          {
            type: "document",
            mediaType: "application/pdf",
            hash: vision.hashOf(file),
          },
        ]);
      });

      test("Is something else to its last page: the document is missing for sure", async () => {
        const file = pdf(Array.from({ length: 20 }, () => LONG_LETTER));
        await readClientWith(file);
        vision.answer(file, { documents: ["company"], unreadable: false });

        await audit();

        expect(await audited()).toMatchObject({
          verdict: "findings",
          findings: [{ ...MISSING_ADDRESS_PROOF, certain: true }],
        });
      });

      test("Stays on the machine when it has more than 20 pages", async () => {
        await readClientWith(
          pdf(Array.from({ length: 21 }, () => LONG_LETTER)),
        );

        await audit();

        expect(await audited()).toMatchObject({
          verdict: "unknown",
          findings: [{ ...MISSING_ADDRESS_PROOF, certain: false }],
        });
        expect(vision.state.requests).toEqual([]);
        expect(await kept()).toEqual([]);
      });
    });

    test("Goes once: the answer is kept, with nothing of the file but its hash", async () => {
      const letter = picture(LETTER);
      await readClientWith(letter);
      vision.answer(letter, { documents: [], unreadable: true });

      await audit();
      // A registration the audit could not tell is read again in every run
      await audit();

      expect(vision.state.requests).toHaveLength(1);
      expect(await kept()).toEqual([
        {
          file_hash: vision.hashOf(letter),
          model: MODEL,
          kinds: [],
          settled: false,
        },
      ]);
      expect((await audited()).verdict).toBe("unknown");
    });
  });

  test("Asks nothing of the model when the words tell what every file is", async () => {
    await readClientWith(picture(BILL));

    await audit();

    expect(await audited()).toMatchObject({ verdict: "clear", findings: [] });
    expect(vision.state.requests).toEqual([]);
    expect(await kept()).toEqual([]);
  });

  test("Asks nothing of the model when all that is missing is a document it cannot tell", async () => {
    source.setContracts([sourceContract(1)]);
    const { id } = await orchestrator.requestReading();
    expect((await orchestrator.waitForReading(id)).status).toBe("done");
    // The spouse has no document attached, and whose identity card a file is, the model does not say:
    // the letter stays on the machine
    const spouse = sourcePerson(60, {
      document: "80000000001",
      name: "Cônjuge 1",
      marital: "Married",
      regime: "Partial",
      files: [],
    });
    source.setPeople([
      sourcePerson(1, {
        marital: "Married",
        regime: "Partial",
        linked: [{ document: spouse.document, role: LINKED.spouse }],
        files: [
          { type: FILE.identity, content: picture(CARD) },
          { type: FILE.identity, content: picture(LETTER) },
          { type: FILE.addressProof, content: picture(BILL) },
          { type: FILE.marriageCertificate, content: picture(WEDDING) },
        ],
      }),
      spouse,
    ]);

    await audit();

    expect(await audited()).toMatchObject({
      verdict: "unknown",
      findings: [{ id: "spouse_identity", certain: false }],
    });
    expect(vision.state.requests).toEqual([]);
  });

  describe("When the model does not answer", () => {
    test("Leaves the service alone after three files in a row, for the run to end", async () => {
      source.setContracts([sourceContract(1)]);
      const { id } = await orchestrator.requestReading();
      expect((await orchestrator.waitForReading(id)).status).toBe("done");
      source.setPeople([
        sourcePerson(1, {
          files: [
            { type: FILE.identity, content: picture(CARD) },
            ...[1, 2, 3, 4, 5].map((page) => ({
              type: FILE.identity,
              content: picture([...LETTER, `Page ${page} of the letter`]),
            })),
            { type: FILE.birthCertificate, content: picture(BIRTH) },
          ],
        }),
      ]);
      vision.state.answer = { status: 500 };

      await audit();

      expect((await audited()).verdict).toBe("unknown");
      // Each file may be tried twice; the fourth and the fifth are not sent at all
      expect(
        new Set(vision.state.requests.map(({ files }) => files[0].hash)).size,
      ).toBe(3);
    });

    test("Goes on with the run when the service fails, and asks again in the next one", async () => {
      const letter = picture(LETTER);
      await readClientWith(letter);
      vision.answer(letter, { status: 500 });

      await audit();

      expect(await audited()).toMatchObject({
        verdict: "unknown",
        findings: [{ ...MISSING_ADDRESS_PROOF, certain: false }],
      });
      expect(vision.state.requests.length).toBeGreaterThan(0);
      expect(await kept()).toEqual([]);

      vision.answer(letter, {
        documents: ["address_proof"],
        unreadable: false,
      });
      await audit();

      expect(await audited()).toMatchObject({ verdict: "clear" });
      expect(await kept()).toHaveLength(1);
    });

    test("Leaves the document to be looked for when the model declines, and does not ask again", async () => {
      const letter = picture(LETTER);
      await readClientWith(letter);
      vision.answer(letter, { refusal: true });

      await audit();
      await audit();

      expect(await audited()).toMatchObject({
        verdict: "unknown",
        findings: [{ ...MISSING_ADDRESS_PROOF, certain: false }],
      });
      expect(vision.state.requests).toHaveLength(1);
    });

    test("Keeps nothing of an answer that is not kinds of document", async () => {
      const letter = picture(LETTER);
      await readClientWith(letter);
      vision.answer(letter, {
        text: "A letter to Fulano Secreto about a party.",
      });

      await audit();

      expect((await audited()).verdict).toBe("unknown");
      expect(await kept()).toEqual([]);
    });

    test("Asks again in the next run when the answer was cut short", async () => {
      const letter = picture(LETTER);
      await readClientWith(letter);
      vision.answer(letter, {
        documents: ["address_proof"],
        unreadable: false,
        stop: "max_tokens",
      });

      await audit();

      expect((await audited()).verdict).toBe("unknown");
      expect(await kept()).toEqual([]);
    });
  });

  describe("A worker told to use a provider it does not know", () => {
    beforeAll(async () => {
      await orchestrator.stopWorker(worker);
      // A slip of the hand in the name of the local provider, with the key of the service outside
      // at hand: the files must not go there
      worker = await orchestrator.startWorker({
        env: {
          DOCUMENT_VISION: "on",
          DOCUMENT_VISION_PROVIDER: "Ollama",
          ANTHROPIC_API_KEY: "key-of-the-test",
          ANTHROPIC_BASE_URL: vision.url,
        },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
      worker = await startWorkerWithVision();
    });

    test("Sends no file anywhere", async () => {
      await readClientWith(picture(LETTER));

      await audit();

      expect(await audited()).toMatchObject({
        verdict: "unknown",
        findings: [{ ...MISSING_ADDRESS_PROOF, certain: false }],
      });
      expect(vision.state.requests).toEqual([]);
    });
  });

  describe("A worker that was not told to use the model", () => {
    beforeAll(async () => {
      await orchestrator.stopWorker(worker);
      // The address and the key are there: only the switch is missing
      worker = await orchestrator.startWorker({
        env: {
          ANTHROPIC_API_KEY: "key-of-the-test",
          ANTHROPIC_BASE_URL: vision.url,
        },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
      worker = await startWorkerWithVision();
    });

    test("Sends no file anywhere", async () => {
      await readClientWith(picture(LETTER));

      await audit();

      const contract = await audited();
      expect(contract).toMatchObject({
        verdict: "unknown",
        findings: [{ ...MISSING_ADDRESS_PROOF, certain: false }],
      });
      expect(contract.facts).not.toHaveProperty("documents_seen");
      expect(vision.state.requests).toEqual([]);
    });
  });
});
