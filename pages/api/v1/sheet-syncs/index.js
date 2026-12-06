import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import reviewSheet from "#models/review-sheet.js";

const router = createRouter();

router.get(getHandler);
router.post(postHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const syncs = await reviewSheet.findRecent();
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(syncs);
}

async function postHandler(request, response) {
  const sync = await reviewSheet.request({
    mode: request.body?.mode,
    simulationId: request.body?.simulation_id,
  });
  return response.status(201).json(sync);
}
