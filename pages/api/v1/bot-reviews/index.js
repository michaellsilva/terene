import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import botReview from "#models/bot-review.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
// The bot is for administrators while its opinions are measured against the reviewers
router.get(controller.canRequest("read:audit"), getHandler);
router.post(controller.canRequest("create:bot_review"), postHandler);

export default router.handler(controller.errorHandlers);

// The bot's queue and what it checked lately, of the cities the user sees, with the numbers of the page
async function getHandler(request, response) {
  const { user } = request.context;
  // The numbers come after the list: once nothing waits in it, they say so too
  const reviews = await botReview.listRecent(user);
  const summary = await botReview.summarize(user);
  response.setHeader("Cache-Control", "no-store");
  return response.status(200).json({ reviews, summary });
}

// Contracts on their way sent to the bot; the ones already waiting are not sent twice
async function postHandler(request, response) {
  const sent = await botReview.request(request.body, request.context.user);
  return response.status(sent.queued > 0 ? 201 : 200).json(sent);
}
