import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import activation from "#models/activation.js";
import authorization from "#models/authorization.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.patch(controller.canRequest("read:activation_token"), patchHandler);

export default router.handler(controller.errorHandlers);

// The link of the activation email: with the password of the sign-up, uses the token and gives the
// account its features
async function patchHandler(request, response) {
  const token = await activation.activate(
    request.query.token_id,
    request.body?.password,
    { address: controller.clientAddress(request) },
  );

  return response
    .status(200)
    .json(
      authorization.filterOutput(
        request.context.user,
        "read:activation_token",
        token,
      ),
    );
}
