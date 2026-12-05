import { createRouter } from "next-connect";
import controller from "#infra/controller.js";

const router = createRouter();

router.use(controller.injectUser);
router.get(controller.requireUser, getHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  // Personal data: no cache in the browser or along the way
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(request.context.user);
}
