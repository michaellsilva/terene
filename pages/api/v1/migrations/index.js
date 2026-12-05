import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import migrator from "#models/migrator.js";

const router = createRouter();

router.use(controller.injectUser);
router.get(controller.requireAdmin, getHandler);
router.post(controller.requireAdmin, postHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const pendingMigrations = await migrator.listPendingMigrations();
  return response.status(200).json(pendingMigrations);
}

async function postHandler(request, response) {
  const migratedMigrations = await migrator.runPendingMigrations();

  if (migratedMigrations.length > 0) {
    return response.status(201).json(migratedMigrations);
  }

  return response.status(200).json(migratedMigrations);
}
