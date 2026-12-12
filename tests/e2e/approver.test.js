import { expect, test } from "@playwright/test";
import authorization from "#models/authorization.js";
import person from "#tests/e2e/person.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const {
  STATUS,
  REQUEST,
  SIGNATURE,
  sourceContract,
  sourceProposal,
  signersOf,
} = fakeSource;

// Approved with a pendência: one the broker and the buyer signed, one the buyer did not. Approved: one
// never sent to be signed.
const CONTRACTS = [
  sourceContract(1, { review: { status: STATUS.approvedWithPending } }),
  sourceContract(2, { review: { status: STATUS.approvedWithPending } }),
  sourceContract(3, { review: { status: STATUS.approved } }),
];

const approver = {
  email: "aprovadora@example.com",
  password: "senha-da-aprovadora",
};

let source;
let worker;

test.beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  await orchestrator.createAuthenticatedUser({
    username: "aprovadora",
    ...approver,
    features: authorization.features.write,
  });

  source = await fakeSource.start();
  source.setContracts(CONTRACTS);
  source.setProposals([
    sourceProposal(1, [[101, REQUEST.open]]),
    sourceProposal(2, [[102, REQUEST.open]]),
    sourceProposal(3),
  ]);
  source.setSignatures(
    101,
    signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.signed }),
  );
  source.setSignatures(
    102,
    signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
  );

  // The writes on, against the fake source only, with a wait of 3 seconds for the signatures
  worker = await orchestrator.startWorker({
    env: {
      SOURCE_WRITES: "on",
      CONTRACT_ACTION_WAIT_SECONDS: "3",
      CONTRACT_ACTION_CHECK_SECONDS: "1",
    },
  });

  const reading = await orchestrator.requestReading();
  await orchestrator.waitForReading(reading.id);
  const sweep = await orchestrator.requestSignatureSweep();
  await orchestrator.waitForSignatureSweep(sweep.id);
});

test.afterAll(async () => {
  await orchestrator.stopWorker(worker);
  await source.close();
});

test.describe("A person who may change contracts in the source system", () => {
  test("Approves and sends to be signed, one contract at a time, after confirming", async ({
    page,
  }) => {
    await test.step("Opens the contracts approved with a pendência", async () => {
      await page.goto("/contratos?status=approved_with_pending&assinatura=all");
      await person.logIn(page, approver);

      await expect(
        page.getByRole("heading", { name: "Aprovado com pendência" }),
      ).toBeVisible();
      await expect(
        page.getByRole("columnheader", { name: "No sistema de origem" }),
      ).toBeVisible();
    });

    await test.step("Opens the confirmation and gives up: nothing changes", async () => {
      await page.getByRole("button", { name: "Aprovar: QD 01 LT 01" }).click();

      const dialog = page.getByRole("dialog", {
        name: "Aprovar QD 01 LT 01?",
      });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("em nome do usuário do Terene");

      await dialog.getByRole("button", { name: "Cancelar" }).click();

      await expect(dialog).toBeHidden();
      expect(source.state.writes).toEqual([]);
    });

    await test.step("Approves a contract the broker and the buyer signed", async () => {
      await page.getByRole("button", { name: "Aprovar: QD 01 LT 01" }).click();
      await page
        .getByRole("dialog", { name: "Aprovar QD 01 LT 01?" })
        .getByRole("button", { name: "Aprovar" })
        .click();

      await expect(
        page.getByText("QD 01 LT 01 foi aprovado no sistema de origem."),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Aprovar: QD 01 LT 01" }),
      ).toBeHidden();
      expect(source.state.writes).toEqual([
        { kind: "approve", codes: [1], byAdmin: true },
      ]);
    });

    await test.step("Waits for a signature that does not come, and leaves the contract as it was", async () => {
      await page.getByRole("button", { name: "Aprovar: QD 01 LT 02" }).click();
      await page
        .getByRole("dialog", { name: "Aprovar QD 01 LT 02?" })
        .getByRole("button", { name: "Aprovar" })
        .click();

      await expect(page.getByText("Esperando as assinaturas…")).toBeVisible();
      await expect(
        page.getByText(
          "QD 01 LT 02 não foi aprovado: o corretor e o comprador não assinaram em 10 minutos. O contrato ficou como estava.",
        ),
      ).toBeVisible();
      expect(source.state.writes).toHaveLength(1);
    });

    await test.step("Sends to be signed an approved contract never sent", async () => {
      await page.goto("/contratos?status=approved&assinatura=all");
      await expect(
        page.getByRole("heading", { name: /^Aprovado \d+ contratos?$/ }),
      ).toBeVisible();

      await page
        .getByRole("button", { name: "Coletar assinatura: QD 01 LT 03" })
        .click();
      const dialog = page.getByRole("dialog", {
        name: "Mandar QD 01 LT 03 para assinatura?",
      });
      await expect(dialog).toContainText("Os links vão por e-mail");
      await dialog.getByRole("button", { name: "Coletar assinatura" }).click();

      await expect(
        page.getByText("QD 01 LT 03 foi mandado para assinatura."),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Coletar assinatura: QD 01 LT 03" }),
      ).toBeHidden();
      expect(source.state.writes.at(-1)).toEqual({
        kind: "start-signing",
        sale: 3,
        document: 7003,
        signers: [1, 2],
      });
    });
  });
});
