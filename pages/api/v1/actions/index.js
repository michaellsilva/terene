import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import actionLog from "#models/action-log.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:audit"), getHandler);

export default router.handler(controller.errorHandlers);

// What the Terene asked the source system to change in one day ("?day=2026-12-01", today without it), in
// the cities the user sees: the actions of the menu, the ones of a distribution and the bot's steps
async function getHandler(request, response) {
  const log = await actionLog.list({
    user: request.context.user,
    day: single(request.query.day),
    city: single(request.query.city),
    development: single(request.query.development),
    origin: single(request.query.origin),
    kind: single(request.query.kind),
    outcome: single(request.query.outcome),
  });
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(log);
}

// "?origin=a&origin=b" keeps the first; a missing parameter takes the model's default
function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
