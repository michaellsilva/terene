import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import authentication from "#models/authentication.js";
import authorization from "#models/authorization.js";
import session from "#models/session.js";
import user from "#models/user.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:user"), getHandler);
router.patch(controller.canRequest("update:user"), patchHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const found = await user.findOneByUsername(request.query.username);

  return response
    .status(200)
    .json(
      authorization.filterOutput(request.context.user, "read:user:self", found),
    );
}

// A user changes their own account; changing someone else's needs "update:user:others". The own email
// or password asks for the current password too (current_password). A new password logs the account
// out everywhere else: whoever knew the old one is out.
async function patchHandler(request, response) {
  const target = await user.findOneByUsername(request.query.username);
  controller.assertCan(request.context.user, "update:user", target);
  const own = request.context.user.id === target.id;

  if (
    own &&
    (request.body?.email !== undefined || request.body?.password !== undefined)
  ) {
    await authentication.assertCurrentPassword(
      request.context.user,
      request.body?.current_password,
      { address: controller.clientAddress(request) },
    );
  }

  const updated = await user.update(target.username, {
    username: request.body?.username,
    email: request.body?.email,
    password: request.body?.password,
  });

  if (request.body?.password !== undefined) {
    await session.expireAllOfUser(
      target.id,
      own ? request.context.session.id : null,
    );
  }

  return response
    .status(200)
    .json(
      authorization.filterOutput(
        request.context.user,
        "read:user:self",
        updated,
      ),
    );
}
