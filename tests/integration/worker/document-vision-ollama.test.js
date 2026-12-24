import database from "#infra/database.js";
import fakeDocuments from "#tests/fake-documents.js";
import fakeSource from "#tests/fake-source.js";
import fakeOllama from "#tests/fake-ollama.js";
import orchestrator from "#tests/orchestrator.js";

const { FILE, sourceContract, sourcePerson } = fakeSource;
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
const MODEL = "qwen3.5:9b";

let source;
let ollama;
let worker;

function startWorker(env = {}) {
  return orchestrator.startWorker({
    env: {
      DOCUMENT_VISION: "on",
      DOCUMENT_VISION_PROVIDER: "ollama",
      OLLAMA_URL: ollama.url,
      ...env,
    },
  });
}

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  source = await fakeSource.start();
  ollama = await fakeOllama.start();
  worker = await startWorker();
});

afterAll(async () => {
  await orchestrator.stopWorker(worker);
  await ollama.close();
  await source.close();
});

beforeEach(async () => {
  source.reset();
  ollama.reset();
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

// What the audit says without any model: the proof of address may be in the unrecognized file
const UNSURE = {
  verdict: "unknown",
  findings: [{ ...MISSING_ADDRESS_PROOF, certain: false }],
};

describe("The audit of the registrations, with a model on this machine", () => {
  describe("A file the words of the profile do not recognize", () => {
    test("Is noted as maybe the missing document, and the finding stays", async () => {
      const letter = picture(LETTER);
      await readClientWith(letter);
      ollama.state.answer = {
        documents: ["address_proof"],
        unreadable: false,
      };

      await audit();

      const contract = await audited();
      expect(contract).toMatchObject(UNSURE);
      expect(contract.facts.documents_suggested).toEqual(["address_proof"]);
      expect(contract.facts).not.toHaveProperty("documents_seen");

      expect(ollama.state.requests).toHaveLength(1);
      const [request] = ollama.state.requests;
      expect(request).toMatchObject({
        model: MODEL,
        think: false,
        options: { temperature: 0, num_ctx: 16384, num_predict: 200 },
        format: { additionalProperties: false },
      });
      expect(request.images.map(ollama.hashOf)).toEqual([
        ollama.hashOf(letter),
      ]);
      expect(request.texts.join("\n")).not.toMatch(
        /Cliente|Fulano|vendedor|9000000000|57000000/,
      );
      // Kept under a name no model of a service outside has: read back, it is never taken for an
      // answer that counts
      expect(await kept()).toEqual([
        {
          file_hash: ollama.hashOf(letter),
          model: `ollama:${MODEL}`,
          kinds: ["address_proof"],
          settled: true,
        },
      ]);
    });

    test("Is something else for the model: the document is still not missing for sure", async () => {
      await readClientWith(picture(LETTER));

      await audit();
      await audit();

      const contract = await audited();
      expect(contract).toMatchObject(UNSURE);
      expect(contract.facts).not.toHaveProperty("documents_suggested");
      // The second run answered from the record
      expect(ollama.state.requests).toHaveLength(1);
    });

    test("Goes as one picture for each page when it is a PDF", async () => {
      await readClientWith(pdf([scanned(LETTER), scanned(LETTER)]));

      await audit();

      expect(ollama.state.requests).toHaveLength(2);

      for (const { images } of ollama.state.requests) {
        expect(images).toHaveLength(1);
        expect([...images[0].subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
      }
    });

    // The local model gets one picture for each page, and only of the pages the local reading reads
    test("Is not shown when it is a PDF of more than 6 pages", async () => {
      await readClientWith(
        pdf(
          Array.from({ length: 7 }, () =>
            Array.from({ length: 6 }, () => LETTER).flat(),
          ),
        ),
      );

      await audit();

      expect(await audited()).toMatchObject(UNSURE);
      expect(ollama.state.requests).toEqual([]);
    });

    test("Keeps nothing when the server fails, and the run goes on", async () => {
      await readClientWith(picture(LETTER));
      ollama.state.answer = { status: 500 };

      await audit();

      expect(await audited()).toMatchObject(UNSURE);
      expect(await kept()).toEqual([]);
    });
  });

  describe("A server that does not answer", () => {
    test("Is left alone after three files in a row, for the run to end", async () => {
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
      ollama.state.answer = { status: 500 };

      await audit();

      expect(await audited()).toMatchObject(UNSURE);
      expect(ollama.state.requests).toHaveLength(3);
    });
  });

  describe("A model the server does not say is on this machine", () => {
    test.each([
      [
        "a model of the cloud under another name",
        { remote_model: "big-model", remote_host: "https://ollama.example" },
      ],
      ["a model the server does not have", { status: 404 }],
    ])("Gets no file: %s", async (name, show) => {
      await readClientWith(picture(LETTER));
      ollama.state.show = show;

      await audit();

      expect(await audited()).toMatchObject(UNSURE);
      expect(ollama.state.paths).toEqual(["POST /api/show"]);
      expect(await kept()).toEqual([]);
    });
  });

  test("Asks nothing of the model when the words tell what every file is", async () => {
    await readClientWith(picture(BILL));

    await audit();

    expect(await audited()).toMatchObject({ verdict: "clear", findings: [] });
    expect(ollama.state.requests).toEqual([]);
  });

  describe.each([
    ["a server on another machine", { OLLAMA_URL: "http://192.0.2.1:11434" }],
    ["a model of Ollama's cloud", { DOCUMENT_VISION_MODEL: "gemma4:cloud" }],
    [
      "a model whose name does not fit in the record",
      { DOCUMENT_VISION_MODEL: "m".repeat(74) },
    ],
  ])("Told to use %s", (name, env) => {
    beforeAll(async () => {
      await orchestrator.stopWorker(worker);
      worker = await startWorker(env);
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
      worker = await startWorker();
    });

    test("Sends no file", async () => {
      await readClientWith(picture(LETTER));

      await audit();

      expect(await audited()).toMatchObject(UNSURE);
      expect(ollama.state.paths).toEqual([]);
    });
  });
});
