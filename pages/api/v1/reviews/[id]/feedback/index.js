import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import reviewFeedback from "#models/review-feedback.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.put(controller.canRequest("create:review_feedback"), putHandler);

export default router.handler(controller.errorHandlers);

// Whether the user agrees with an opinion of the bot; a new answer takes the place of the last one
async function putHandler(request, response) {
  const feedback = await reviewFeedback.give(
    request.query.id,
    request.body,
    request.context.user,
  );
  return response.status(200).json(feedback);
}
