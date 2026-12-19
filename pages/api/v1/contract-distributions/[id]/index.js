import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import distribution from "#models/distribution.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("create:contract_action"), getHandler);

export default router.handler(controller.errorHandlers);

// Whoever may ask for a distribution follows it until its last contract is done
async function getHandler(request, response) {
  const found = await distribution.findById(
    request.query.id,
    request.context.user,
  );
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(found);
}
