import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import contractAction from "#models/contract-action.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("create:contract_action"), getHandler);
router.post(controller.canRequest("create:contract_action"), postHandler);

export default router.handler(controller.errorHandlers);

// What a contract's menu needs (?source_code=1234): its status, signature and chat as the worker last
// read them, and who may receive it when it awaits review
async function getHandler(request, response) {
  const menu = await contractAction.menuOf(request.query, request.context.user);
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(menu);
}

// The same action already on its way for the contract comes back instead of a new one
async function postHandler(request, response) {
  const { action, created } = await contractAction.request(
    request.body,
    request.context.user,
  );
  return response.status(created ? 201 : 200).json(action);
}
