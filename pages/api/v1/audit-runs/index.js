import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import audit from "#models/audit.js";
import authorization from "#models/authorization.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:audit"), getHandler);
router.post(controller.canRequest("create:audit_run"), postHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const runs = await audit.findRecent();
  response.setHeader("Cache-Control", "no-store");
  return response
    .status(200)
    .json(
      runs.map((run) =>
        authorization.filterOutput(request.context.user, "read:audit_run", run),
      ),
    );
}

// A run already queued or running comes back instead of a new one. "scope" in the body audits only the
// approved contracts or only the ones on their way.
async function postHandler(request, response) {
  const { run, created } = await audit.request({
    scope: request.body?.scope ?? null,
  });
  return response
    .status(created ? 201 : 200)
    .json(
      authorization.filterOutput(request.context.user, "read:audit_run", run),
    );
}
