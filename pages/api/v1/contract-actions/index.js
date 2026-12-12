import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import contractAction from "#models/contract-action.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.post(controller.canRequest("create:contract_action"), postHandler);

export default router.handler(controller.errorHandlers);

// The same action already on its way for the contract comes back instead of a new one
async function postHandler(request, response) {
  const { action, created } = await contractAction.request(
    request.body,
    request.context.user,
  );
  return response.status(created ? 201 : 200).json(action);
}
