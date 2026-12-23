import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import contract from "#models/contract.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:contract"), getHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const list = await contract.listLatest({
    user: request.context.user,
    city: single(request.query.city),
    development: single(request.query.development),
    status: single(request.query.status),
    signature: single(request.query.signature),
    integration: single(request.query.integration),
  });
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(list);
}

// "?status=a&status=b" keeps the first; a missing parameter takes the model's default
function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
