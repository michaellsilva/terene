import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import user from "#models/user.js";

const router = createRouter();

router.use(controller.injectUser);
router.patch(controller.requireAdmin, patchHandler);

export default router.handler(controller.errorHandlers);

async function patchHandler(request, response) {
  const updatedUser = await user.updateRole(
    request.query.id,
    request.body?.role,
  );
  return response.status(200).json(updatedUser);
}
