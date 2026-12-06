import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import reviewSheet from "#models/review-sheet.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:sheet_sync"), getHandler);
router.post(controller.canRequest("create:sheet_sync"), postHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const syncs = await reviewSheet.findRecent();
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(syncs);
}

// Simulating is for every reviewer; writing uses the Google account of whoever authorized the app,
// so it needs "write:review_sheet"
async function postHandler(request, response) {
  if (request.body?.mode === "write") {
    controller.assertCan(request.context.user, "write:review_sheet");
  }

  const sync = await reviewSheet.request({
    mode: request.body?.mode,
    simulationId: request.body?.simulation_id,
  });
  return response.status(201).json(sync);
}
