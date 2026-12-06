import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import contractRefresh from "#models/contract-refresh.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:contract_refresh"), getHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const refresh = await contractRefresh.findById(
    request.query.id,
    request.context.user,
  );
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(refresh);
}
