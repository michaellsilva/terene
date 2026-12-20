import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import botAttendance from "#models/bot-attendance.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:audit"), getHandler);
router.post(
  controller.canRequest("read:audit"),
  controller.canRequest("create:contract_action"),
  postHandler,
);

export default router.handler(controller.errorHandlers);

// The contract the bot is attending, if any, and the latest ones it attended, of the user's cities
async function getHandler(request, response) {
  const overview = await botAttendance.overview(request.context.user);
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(overview);
}

// Asks the bot to take a contract awaiting review. A second click on the same contract finds the first.
async function postHandler(request, response) {
  const { attendance, created } = await botAttendance.request(
    request.body,
    request.context.user,
  );
  return response.status(created ? 201 : 200).json(attendance);
}
