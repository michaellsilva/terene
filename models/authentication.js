import { UnauthorizedError } from "#infra/errors.js";
import password from "#infra/password.js";
import rateLimit from "#models/rate-limit.js";
import user from "#models/user.js";

// Compared when the email is unknown, so that a wrong email takes as long as a wrong password and
// the answer time does not tell which emails have an account
let unknownUserHash = null;

// The address is where the attempt came from. A wrong email or password counts against the email and
// the address (models/rate-limit.js); past the limit even the right password is refused, so guessing
// stops there. An email without an account counts the same, so the limit does not tell it apart.
async function getAuthenticatedUser(email, providedPassword, { address } = {}) {
  const attempt = { email, address };
  await rateLimit.assertAllowed("login", attempt);

  const credentials = await user.findCredentialsByEmail(email);
  unknownUserHash ??= await password.hash("not a real password");
  const matches = await password.compare(
    String(providedPassword ?? ""),
    credentials?.passwordHash ?? unknownUserHash,
  );

  if (!credentials || !matches) {
    await rateLimit.record("login", attempt);
    throw new UnauthorizedError({
      message: "Email ou senha não conferem.",
      action: "Confira o email e a senha e tente de novo.",
    });
  }

  // A typo or two before the right password does not stay counted against the person
  await rateLimit.clear("login", { email });

  return credentials.user;
}

const authentication = {
  getAuthenticatedUser,
};

export default authentication;
