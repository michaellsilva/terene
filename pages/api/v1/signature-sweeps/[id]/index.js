import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import authorization from "#models/authorization.js";
import signature from "#models/signature.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:signature_sweep"), getHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const sweep = await signature.findById(request.query.id);
  response.setHeader("Cache-Control", "no-store");
  return response
    .status(200)
    .json(
      authorization.filterOutput(
        request.context.user,
        "read:signature_sweep",
        sweep,
      ),
    );
}
