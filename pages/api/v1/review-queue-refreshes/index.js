import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import authorization from "#models/authorization.js";
import reviewQueue from "#models/review-queue.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.post(controller.canRequest("create:contract_refresh"), postHandler);

export default router.handler(controller.errorHandlers);

// A refresh already on its way that covers the same cities comes back instead of a new one
async function postHandler(request, response) {
  const { user } = request.context;
  const { refresh, created } = await reviewQueue.request(request.body, user);

  return response
    .status(created ? 201 : 200)
    .json(
      authorization.filterOutput(user, "read:review_queue_refresh", refresh),
    );
}
