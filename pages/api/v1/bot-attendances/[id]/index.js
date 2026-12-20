import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import botAttendance from "#models/bot-attendance.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:audit"), getHandler);

export default router.handler(controller.errorHandlers);

// One attendance of the bot, step by step, with what a person may decide on it
async function getHandler(request, response) {
  const attendance = await botAttendance.findById(
    request.query.id,
    request.context.user,
  );
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(attendance);
}
