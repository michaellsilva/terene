import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import { ForbiddenError, UnauthorizedError } from "#infra/errors.js";
import activation from "#models/activation.js";
import authentication from "#models/authentication.js";
import authorization from "#models/authorization.js";
import session from "#models/session.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.post(controller.canRequest("create:session"), postHandler);
router.delete(deleteHandler);

export default router.handler(controller.errorHandlers);

async function postHandler(request, response) {
  const authenticatedUser = await authentication.getAuthenticatedUser(
    request.body?.email,
    request.body?.password,
    { address: controller.clientAddress(request) },
  );

  // The right password proves the account is theirs, so a new link goes out
  if (activation.isPending(authenticatedUser)) {
    await activation.resendTo(authenticatedUser);
    throw new ForbiddenError({
      message: "Sua conta ainda não foi ativada.",
      action: "Enviamos um novo link de ativação para o seu email.",
    });
  }

  controller.assertCan(authenticatedUser, "create:session");

  const created = await session.create(authenticatedUser.id);
  controller.setSessionCookie(response, created.token);

  return response
    .status(201)
    .json(
      authorization.filterOutput(
        authenticatedUser,
        "read:session",
        created.session,
      ),
    );
}

// Logs out: the session ends here and its cookie leaves the browser
async function deleteHandler(request, response) {
  if (!request.context.session) {
    throw new UnauthorizedError({
      message: "Não há sessão para encerrar.",
      action: "Faça login primeiro.",
    });
  }

  const expired = await session.expire(request.context.session.id);
  controller.clearSessionCookie(response);

  return response
    .status(200)
    .json(
      authorization.filterOutput(request.context.user, "read:session", expired),
    );
}
