import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import distribution from "#models/distribution.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("create:contract_action"), getHandler);
router.post(controller.canRequest("create:contract_action"), postHandler);

export default router.handler(controller.errorHandlers);

// What the screen needs to propose a split (?city=Name&development=Name): the city's contracts awaiting
// review and who may receive them, with each one's contracts in review, limit and teams
async function getHandler(request, response) {
  const preview = await distribution.preview(
    {
      city: single(request.query.city),
      development: single(request.query.development),
    },
    request.context.user,
  );
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json(preview);
}

// Hands out the city's contracts awaiting review among the people chosen: { city, development, people }
async function postHandler(request, response) {
  const created = await distribution.request(
    request.body,
    request.context.user,
  );
  return response.status(201).json(created);
}

// "?city=a&city=b" keeps the first
function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
