import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import authorization from "#models/authorization.js";
import passwordReset from "#models/password-reset.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.patch(controller.canRequest("update:password_reset"), patchHandler);

export default router.handler(controller.errorHandlers);

// The link of the email: sets the new password and ends every session of the account
async function patchHandler(request, response) {
  const used = await passwordReset.reset(
    request.query.token,
    request.body?.password,
  );

  return response
    .status(200)
    .json(
      authorization.filterOutput(
        request.context.user,
        "read:password_reset",
        used,
      ),
    );
}
