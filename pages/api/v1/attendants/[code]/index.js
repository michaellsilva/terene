import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import attendants from "#models/attendants.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.patch(controller.canRequest("update:attendant"), patchHandler);

export default router.handler(controller.errorHandlers);

// Marks an attendant as not reviewing, or as reviewing again: { reviewing }. No distribution gives a
// contract to whoever is not.
async function patchHandler(request, response) {
  const updated = await attendants.update(
    request.query.code,
    request.body,
    request.context.user,
  );
  return response.status(200).json(updated);
}
