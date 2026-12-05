import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import reading from "#models/reading.js";

const router = createRouter();

router.get(getHandler);
router.post(postHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const readings = await reading.findRecent();
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(readings);
}

async function postHandler(request, response) {
  const newReading = await reading.request();
  return response.status(201).json(newReading);
}
