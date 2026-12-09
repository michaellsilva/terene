import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import review from "#models/review.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
// The bot's opinions are for administrators while they are being measured against the reviewers
router.get(controller.canRequest("read:audit"), getHandler);

export default router.handler(controller.errorHandlers);

// The contracts on their way with the review bot's opinion of each, of the cities the user sees
async function getHandler(request, response) {
  const list = await review.listLatest({
    user: request.context.user,
    city: single(request.query.city),
    development: single(request.query.development),
    verdict: single(request.query.verdict),
  });
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(list);
}

// "?verdict=a&verdict=b" keeps the first; a missing parameter takes the model's default
function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
