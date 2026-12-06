import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import signature from "#models/signature.js";

const router = createRouter();

router.get(getHandler);
router.post(postHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const sweeps = await signature.findRecent();
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(sweeps);
}

// A sweep already queued or running comes back instead of a new one
async function postHandler(request, response) {
  const { sweep, created } = await signature.request();
  return response.status(created ? 201 : 200).json(sweep);
}
