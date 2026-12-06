import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import reviewSheet from "#models/review-sheet.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:sheet_sync"), getHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const sync = await reviewSheet.findById(request.query.id);
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(sync);
}
