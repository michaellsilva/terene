import { UnauthorizedError } from "#infra/errors.js";
import password from "#infra/password.js";
import user from "#models/user.js";

// Compared when the email is unknown, so that a wrong email takes as long as a wrong password and
// the answer time does not tell which emails have an account
let unknownUserHash = null;

async function getAuthenticatedUser(email, providedPassword) {
  const credentials = await user.findCredentialsByEmail(email);
  unknownUserHash ??= await password.hash("not a real password");
  const matches = await password.compare(
    String(providedPassword ?? ""),
    credentials?.passwordHash ?? unknownUserHash,
  );

  if (!credentials || !matches) {
    throw new UnauthorizedError({
      message: "Email ou senha não conferem.",
      action: "Confira o email e a senha e tente de novo.",
    });
  }

  return credentials.user;
}

const authentication = {
  getAuthenticatedUser,
};

export default authentication;
