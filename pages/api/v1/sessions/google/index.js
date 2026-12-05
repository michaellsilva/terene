import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import cookies from "#infra/cookies.js";
import authentication from "#models/authentication.js";

const router = createRouter();

router.get(getHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const login = await authentication.startGoogleLogin();

  response.setHeader(
    "Set-Cookie",
    cookies.loginState(login.state, login.expiresIn),
  );
  return response.redirect(302, login.authorizationUrl.href);
}
