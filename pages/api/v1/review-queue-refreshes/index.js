import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import authorization from "#models/authorization.js";
import reviewQueue from "#models/review-queue.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.post(controller.canRequest("create:contract_refresh"), postHandler);

export default router.handler(controller.errorHandlers);

// { cities: [names], for_distribution }: without cities, of every one the account sees. A refresh already
// on its way that covers the same cities comes back instead of a new one. The one of a distribution, which
// reads more, is only for whoever may ask for a distribution.
async function postHandler(request, response) {
  const { user } = request.context;

  if (request.body?.for_distribution) {
    controller.assertCan(user, "create:contract_action");
  }

  const { refresh, created } = await reviewQueue.request(request.body, user);

  return response
    .status(created ? 201 : 200)
    .json(
      authorization.filterOutput(user, "read:review_queue_refresh", refresh),
    );
}
