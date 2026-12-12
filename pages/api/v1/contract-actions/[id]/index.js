import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import contractAction from "#models/contract-action.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("create:contract_action"), getHandler);

export default router.handler(controller.errorHandlers);

// Whoever may ask for an action follows it until it ends
async function getHandler(request, response) {
  const action = await contractAction.findById(
    request.query.id,
    request.context.user,
  );
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(action);
}
