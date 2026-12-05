import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import user from "#models/user.js";

const router = createRouter();

router.use(controller.injectUser);
router.get(controller.requireAdmin, getHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const users = await user.findAll();
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(users);
}
