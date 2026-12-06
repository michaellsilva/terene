import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import authorization from "#models/authorization.js";
import reading from "#models/reading.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:reading"), getHandler);
router.post(controller.canRequest("create:reading"), postHandler);

export default router.handler(controller.errorHandlers);

// Of the cities the user does not see, a reading shows only that they are there
async function getHandler(request, response) {
  const readings = await reading.findRecent();
  response.setHeader("Cache-Control", "no-store");
  return response
    .status(200)
    .json(
      readings.map((found) =>
        authorization.filterOutput(request.context.user, "read:reading", found),
      ),
    );
}

async function postHandler(request, response) {
  const newReading = await reading.request();
  return response
    .status(201)
    .json(
      authorization.filterOutput(
        request.context.user,
        "read:reading",
        newReading,
      ),
    );
}
