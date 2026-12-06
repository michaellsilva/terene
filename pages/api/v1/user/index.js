import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import authorization from "#models/authorization.js";
import session from "#models/session.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:session"), getHandler);

export default router.handler(controller.errorHandlers);

// The logged-in user. Each call pushes the session's end 30 days on.
async function getHandler(request, response) {
  await session.renew(request.context.session.id);
  controller.setSessionCookie(response, request.context.token);
  response.setHeader(
    "Cache-Control",
    "no-store, no-cache, max-age=0, must-revalidate",
  );

  return response
    .status(200)
    .json(
      authorization.filterOutput(
        request.context.user,
        "read:user:self",
        request.context.user,
      ),
    );
}
