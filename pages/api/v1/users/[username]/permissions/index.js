import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import authorization from "#models/authorization.js";
import user from "#models/user.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.patch(controller.canRequest("update:user:permissions"), patchHandler);

export default router.handler(controller.errorHandlers);

// An administrator changes the cities an account sees, whether it may search the source system and
// whether it sees the attendants: { cities: ["10", "20"] or null for every city, search: true or false,
// reviewers: true or false }. It counts from the account's next request, since each request reads the
// account again.
async function patchHandler(request, response) {
  const updated = await user.updatePermissions(request.query.username, {
    cities: request.body?.cities,
    search: request.body?.search,
    reviewers: request.body?.reviewers,
  });

  return response
    .status(200)
    .json(
      authorization.filterOutput(
        request.context.user,
        "read:user:others",
        updated,
      ),
    );
}
