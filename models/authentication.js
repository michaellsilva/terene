import {
  ForbiddenError,
  UnauthorizedError,
  ValidationError,
} from "#infra/errors.js";
import password from "#infra/password.js";
import rateLimit from "#models/rate-limit.js";
import user from "#models/user.js";

// Compared when the email is unknown, so that a wrong email takes as long as a wrong password and
// the answer time does not tell which emails have an account
let unknownUserHash = null;

// The address is where the attempt came from. A wrong email or password counts against the email and
// the address (models/rate-limit.js); past the limit even the right password is refused, so guessing
// stops there. An email without an account counts the same, so the limit does not tell it apart. The
// attempt counts before the password is checked, so attempts sent at once all count.
async function getAuthenticatedUser(email, providedPassword, { address } = {}) {
  const attempt = { email, address };
  const hits = await rateLimit.consume("login", attempt);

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

  // The right password does not count, and a typo or two before it does not stay counted either
  await rateLimit.clear("login", { email }, hits);

  return credentials.user;
}

// Changing the email or the password of one's own account asks for the current password too: a session
// alone, open on a computer left unlocked, is not enough to take the account
async function assertCurrentPassword(account, providedPassword, options) {
  await assertPasswordOf(account, providedPassword, {
    ...options,
    missing: {
      message: "Para mudar o email ou a senha, informe a senha atual.",
      action: "Envie a senha atual em current_password.",
    },
    wrong: {
      message: "A senha atual não confere.",
      action: "Confira a senha atual e tente de novo.",
    },
  });
}

// Activating a new account asks for the password chosen at sign-up: whoever signs up with someone else's
// email does not get the account when that person clicks the link
async function assertSignUpPassword(account, providedPassword, options) {
  await assertPasswordOf(account, providedPassword, {
    ...options,
    missing: {
      message: "Informe a senha que você escolheu no cadastro.",
      action: "Digite a senha da conta para ativá-la.",
    },
    wrong: {
      message: "A senha não confere com a do cadastro.",
      action: 'Confira a senha. Se esqueceu, use "Esqueci a senha" no login.',
    },
  });
}

// The password of an account the request already points to. A wrong one counts as a failed login of the
// email, under the same limit, and leaves any session as it was.
async function assertPasswordOf(
  account,
  providedPassword,
  { address, missing, wrong },
) {
  if (typeof providedPassword !== "string" || providedPassword === "") {
    throw new ValidationError(missing);
  }

  const hits = await rateLimit.consume("login", {
    email: account.email,
    address,
  });

  const credentials = await user.findCredentialsByEmail(account.email);
  const matches = await password.compare(
    providedPassword,
    credentials?.passwordHash ?? "",
  );

  if (!matches) {
    throw new ForbiddenError(wrong);
  }

  await rateLimit.clear("login", { email: account.email }, hits);
}

const authentication = {
  getAuthenticatedUser,
  assertCurrentPassword,
  assertSignUpPassword,
};

export default authentication;
