import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import workerPause from "#models/worker-pause.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
// Whoever sees the status page sees whether the worker is stopped; only an administrator presses it
router.get(controller.canRequest("read:reading"), getHandler);
router.post(controller.canRequest("update:worker"), postHandler);
router.delete(controller.canRequest("update:worker"), deleteHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(await workerPause.current());
}

// Stops the worker: what runs stops before its next request to the source system
async function postHandler(request, response) {
  return response
    .status(200)
    .json(await workerPause.pause(request.context.user));
}

// Turns it back on
async function deleteHandler(request, response) {
  return response
    .status(200)
    .json(await workerPause.resume(request.context.user));
}
