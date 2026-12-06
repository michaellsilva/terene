import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import signature from "#models/signature.js";

const router = createRouter();

router.get(getHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const sweep = await signature.findById(request.query.id);
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(sweep);
}
