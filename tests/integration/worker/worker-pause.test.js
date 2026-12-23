import retry from "async-retry";
import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const { STATUS, sourceContract } = fakeSource;
const STOPPED = {
  name: "SourceError",
  message:
    'O worker está parado: alguém clicou em "Parar o worker" na tela de status.',
  action:
    'Para o Terene voltar a ler o sistema de origem, clique em "Ligar o worker" na tela de status.',
};

let source;
let worker;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  source = await fakeSource.start();
});

afterAll(async () => {
  await source.close();
});

beforeEach(async () => {
  source.reset();
  await database.query(
    "TRUNCATE readings, contracts, contract_integrations, contract_status_changes, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, worker_pauses CASCADE;",
  );
});

afterEach(async () => {
  // A test that fails halfway leaves no stop behind for the next file of its lane
  await database.query("TRUNCATE worker_pauses;");

  if (worker) {
    await orchestrator.stopWorker(worker);
    worker = null;
  }
});

async function press(method) {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/worker-pause`,
    await orchestrator.asAdministrator({ method }),
  );
  expect(response.status).toBe(200);
  return response.json();
}

async function waitForLog(text) {
  await retry(() => {
    if (!worker.readOutput().includes(text)) {
      throw new Error(`No "${text}" in the worker's log yet`);
    }
  }, orchestrator.waitingFor(15));
}

function pending(id) {
  return sourceContract(id, { review: { status: STATUS.pending } });
}

describe("Worker process", () => {
  describe("The panic button of the status page", () => {
    test("Stops what is running at once, sends nothing more and goes on once turned back on", async () => {
      worker = await orchestrator.startWorker();
      const ids = [1, 2, 3, 4, 5, 6, 7, 8];
      source.setContracts(ids.map((id) => pending(id)));
      // Each chat takes longer than the worker takes to see the button (every 2 seconds)
      source.state.chatDelay = 1_000;

      const { id } = await orchestrator.requestReading();
      await retry(
        async () => {
          const { rows } = await database.query({
            text: "SELECT chat_read FROM readings WHERE id = $1;",
            values: [id],
          });

          if (rows[0].chat_read < 2) {
            throw new Error("The reading has not read two chats yet");
          }
        },
        { retries: 80, minTimeout: 100, factor: 1 },
      );

      await press("POST");
      await waitForLog(
        "[worker] stopped from the status page: nothing more goes to the source system",
      );

      const reading = await orchestrator.waitForReading(id);
      expect(reading.chat_read).toBeLessThan(8);
      expect(reading.chat_error).toEqual({
        name: "InterruptedError",
        message:
          "A leitura do chat dos contratos com pendência parou no meio porque o worker foi desligado ou parado.",
        action:
          "O que já foi lido ficou salvo. Clique em Ler agora para ler os chats de novo.",
      });

      // Nothing more reaches the source system: not the chats left, not a refresh, not the rounds
      const asked = source.state.chatRequests.length;
      const signIns = source.state.signIns;

      const refresh = await orchestrator.requestContractRefresh(1);
      const refused = await orchestrator.waitForContractRefresh(refresh.id);
      expect(refused).toMatchObject({ status: "failed", error: STOPPED });

      await orchestrator.sendLaunchRoundJob();
      await waitForLog("[worker] launch round skipped: the worker is stopped");
      await orchestrator.sendNightlyJob();
      await waitForLog(
        "[worker] nightly reading skipped: the worker is stopped",
      );
      await orchestrator.sendQueueRoundJob();
      await waitForLog(
        "[worker] review queue round skipped: the worker is stopped",
      );

      expect(source.state.chatRequests).toHaveLength(asked);
      expect(source.state.signIns).toBe(signIns);

      // Turned back on, the next job goes to the source system again
      await press("DELETE");
      await waitForLog("[worker] turned back on from the status page");

      const again = await orchestrator.requestContractRefresh(1);
      expect(await orchestrator.waitForContractRefresh(again.id)).toMatchObject(
        {
          status: "done",
        },
      );
      expect(source.state.signIns).toBeGreaterThan(signIns);
    });

    test("Starts stopped when the button was pressed while it was off", async () => {
      source.setContracts([pending(1)]);
      worker = await orchestrator.startWorker();
      const first = await orchestrator.requestReading();
      await orchestrator.waitForReading(first.id);
      await orchestrator.stopWorker(worker);

      await press("POST");
      const signIns = source.state.signIns;
      worker = await orchestrator.startWorker();

      const { id } = await orchestrator.requestReading();
      const reading = await orchestrator.waitForReading(id);

      expect(reading).toMatchObject({ status: "failed", error: STOPPED });
      expect(source.state.signIns).toBe(signIns);
    });
  });

  describe("The count of requests to the source system", () => {
    test("Is logged by kind, when there were any", async () => {
      worker = await orchestrator.startWorker({
        env: { SOURCE_USAGE_LOG_SECONDS: "1" },
      });
      source.setContracts([pending(1), pending(2)]);

      const { id } = await orchestrator.requestReading();
      await orchestrator.waitForReading(id);

      // The sum of every line: the two chats may be in different seconds of the log
      const total = (kind) =>
        worker
          .readOutput()
          .split("\n")
          .filter((line) =>
            line.startsWith("[worker] source system, last 1 s:"),
          )
          .reduce(
            (sum, line) =>
              sum +
              Number(line.match(new RegExp(`\\b${kind} (\\d+)`))?.[1] ?? 0),
            0,
          );

      await retry(() => {
        if (total("chat") < 2) {
          throw new Error("The two chats are not in the log yet");
        }
      }, orchestrator.waitingFor(15));

      expect(total("chat")).toBe(2);
      expect(total("sign_in")).toBeGreaterThan(0);
      expect(total("list")).toBeGreaterThan(0);
    });
  });
});
