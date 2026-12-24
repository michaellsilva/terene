import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import audit from "#models/audit.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:audit"), getHandler);

export default router.handler(controller.errorHandlers);

// The contracts of the latest reading with what the audit found in each, of the cities the user sees: the
// ones approved today, or all of them with "period=all"
async function getHandler(request, response) {
  const list = await audit.listLatest({
    user: request.context.user,
    city: single(request.query.city),
    development: single(request.query.development),
    scope: single(request.query.scope),
    verdict: single(request.query.verdict),
    period: single(request.query.period),
  });
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(list);
}

// "?scope=a&scope=b" keeps the first; a missing parameter takes the model's default
function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
