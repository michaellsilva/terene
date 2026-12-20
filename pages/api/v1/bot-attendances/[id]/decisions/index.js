import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import botAttendance from "#models/bot-attendance.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.post(
  controller.canRequest("read:audit"),
  controller.canRequest("create:contract_action"),
  postHandler,
);

export default router.handler(controller.errorHandlers);

// A person's decision on the attendance: the go-ahead for the step that waits for it (with the message
// as they left it), skipping it, checking the contract again, looking at the signatures again, giving
// the contract back to the queue or stopping the bot. Gives the attendance as it is after it.
async function postHandler(request, response) {
  const attendance = await botAttendance.decide(
    request.query.id,
    request.body,
    request.context.user,
  );
  return response.status(200).json(attendance);
}
