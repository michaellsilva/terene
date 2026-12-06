import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import passwordReset from "#models/password-reset.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.post(controller.canRequest("create:password_reset"), postHandler);

export default router.handler(controller.errorHandlers);

// "Forgot my password": the same answer whether the email has an account or not
async function postHandler(request, response) {
  const requested = await passwordReset.request(
    { email: request.body?.email },
    { address: controller.clientAddress(request) },
  );

  return response.status(201).json(requested);
}
