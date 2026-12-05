import { createRouter } from "next-connect";
import controller from "#infra/controller.js";
import cookies from "#infra/cookies.js";
import authentication from "#models/authentication.js";
import session from "#models/session.js";
import user from "#models/user.js";

const router = createRouter();

router.get(getHandler);

export default router.handler(controller.errorHandlers);

async function getHandler(request, response) {
  const identity = await authentication.finishGoogleLogin({
    callbackUrl: new URL(request.url, process.env.APP_URL),
    stateFromCookie: request.cookies[cookies.names.loginState],
  });

  const signedInUser = await user.upsertFromGoogle(identity);
  const newSession = await session.create(signedInUser.id);

  response.setHeader("Set-Cookie", [
    cookies.clearLoginState(),
    cookies.session(newSession.token, newSession.maxAge),
  ]);
  return response.redirect(302, "/");
}
