import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import audit from "#models/audit.js";
import authorization from "#models/authorization.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:audit"), getHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const run = await audit.findById(request.query.id);
  response.setHeader("Cache-Control", "no-store");
  return response
    .status(200)
    .json(
      authorization.filterOutput(request.context.user, "read:audit_run", run),
    );
}
