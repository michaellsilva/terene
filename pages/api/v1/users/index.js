import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import activation from "#models/activation.js";
import authorization from "#models/authorization.js";
import rateLimit from "#models/rate-limit.js";
import user from "#models/user.js";

const router = createRouter();

router.use(controller.injectAnonymousOrUser);
router.get(controller.canRequest("read:user:others"), getHandler);
router.post(controller.canRequest("create:user"), postHandler);

export default router.handler(controller.errorHandlers);

// Every account, with its email, cities and features, for the administrators' users page
async function getHandler(request, response) {
  const users = await user.findAll();
  response.setHeader("Cache-Control", "no-store");
  return response
    .status(200)
    .json(
      users.map((found) =>
        authorization.filterOutput(
          request.context.user,
          "read:user:others",
          found,
        ),
      ),
    );
}

// The account starts without access; the activation email carries the link that gives it. Every
// attempt counts against the email and the address, since each new account sends an email.
async function postHandler(request, response) {
  await rateLimit.consume("signup", {
    email: request.body?.email,
    address: controller.clientAddress(request),
  });

  const newUser = await user.create({
    username: request.body?.username,
    email: request.body?.email,
    password: request.body?.password,
  });
  await activation.sendTo(newUser);

  return response
    .status(201)
    .json(
      authorization.filterOutput(request.context.user, "read:user", newUser),
    );
}
