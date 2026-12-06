import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import contractRefresh from "#models/contract-refresh.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.post(controller.canRequest("create:contract_refresh"), postHandler);

export default router.handler(controller.errorHandlers);

// A refresh already on its way for the same contract comes back instead of a new one
async function postHandler(request, response) {
  const { refresh, created } = await contractRefresh.request(
    request.body,
    request.context.user,
  );
  return response.status(created ? 201 : 200).json(refresh);
}
