import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import authorization from "#models/authorization.js";
import reviewQueue from "#models/review-queue.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:contract_refresh"), getHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const refresh = await reviewQueue.findById(request.query.id);
  response.setHeader("Cache-Control", "no-store");
  return response
    .status(200)
    .json(
      authorization.filterOutput(
        request.context.user,
        "read:review_queue_refresh",
        refresh,
      ),
    );
}
