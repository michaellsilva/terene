import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import cookies from "#infra/cookies.js";
import session from "#models/session.js";

const router = createRouter();

router.use(controller.injectUser);
router.delete(controller.requireUser, deleteHandler);

export default router.handler(controller.errorHandlers);

async function deleteHandler(request, response) {
  const expiredSession = await session.expire(
    request.cookies[cookies.names.session],
  );

  response.setHeader("Set-Cookie", cookies.clearSession());
  return response.status(200).json(expiredSession);
}
