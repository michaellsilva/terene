import { setTimeout as sleep } from "node:timers/promises";
import databaseTunnel from "#tests/database-tunnel.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const { sourceContract } = fakeSource;

// A little more than the time between two looks at the queues (QUEUE_POLLING_SECONDS in .env.test)
const BETWEEN_CUTS_MS = 600;

let source;
let tunnel;
let worker;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  source = await fakeSource.start();
  tunnel = await databaseTunnel.open();
  worker = await orchestrator.startWorker({
    env: {
      DATABASE_URL_UNPOOLED: tunnel.url,
      QUEUE_QUERY_TIMEOUT_SECONDS: "5",
    },
  });
});

afterAll(async () => {
  await orchestrator.stopWorker(worker);
  await tunnel.close();
  await source.close();
});

// Cuts what the queue has open, and what it opens instead, until it opens nothing more: every connection
// it may have is one that does not answer. Returns how many were lost.
async function loseEveryConnection() {
  let lost = 0;

  for (let cut = tunnel.silence(); cut > 0; cut = tunnel.silence()) {
    lost += cut;
    await sleep(BETWEEN_CUTS_MS);
  }

  return lost;
}

describe("Worker process", () => {
  describe("Connection of the queue to the database", () => {
    describe("When the network changes and the open connections are never answered again", () => {
      test("Opens others and goes on with the queue", async () => {
        source.setContracts([sourceContract(1), sourceContract(2)]);

        expect(await loseEveryConnection()).toBeGreaterThan(0);

        const { id } = await orchestrator.requestReading();
        const reading = await orchestrator.waitForReading(id);

        expect(reading.status).toBe("done");
        expect(reading.contract_count).toBe(2);
      });
    });
  });
});
