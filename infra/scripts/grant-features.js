import "#infra/env.js";
import { parseArgs } from "node:util";
import authorization from "#models/authorization.js";
import user from "#models/user.js";

// Makes an activated user an administrator of the Terene, or takes it back. Run on the server:
//
// npm run users:grant -- <username>             gives every administrator feature
// npm run users:grant -- <username> --revoke    takes them away
// npm run users:grant -- <username> --feature write:review_sheet [--feature ...]
//
// The administrator features are in models/authorization.js (PRIVILEGED_FEATURES).

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    revoke: { type: "boolean", default: false },
    feature: { type: "string", multiple: true },
  },
});

try {
  await grant();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

async function grant() {
  const [username] = positionals;

  if (!username || positionals.length > 1) {
    throw new Error(
      "Informe um nome de usuário: npm run users:grant -- <username>",
    );
  }

  const features = options.feature ?? authorization.features.privileged;
  const unknown = features.filter(
    (feature) => !authorization.features.privileged.includes(feature),
  );

  if (unknown.length > 0) {
    throw new Error(
      `Permissão desconhecida: ${unknown.join(", ")}. Use uma destas: ${authorization.features.privileged.join(", ")}.`,
    );
  }

  const found = await user.findOneByUsername(username);

  if (!options.revoke && found.features.includes("read:activation_token")) {
    throw new Error(
      `${found.username} ainda não ativou a conta. Peça para clicar no link do email de ativação.`,
    );
  }

  const updated = options.revoke
    ? await user.removeFeatures(found.id, features)
    : await user.addFeatures(found.id, features);

  console.log(
    `${options.revoke ? "Retiradas de" : "Dadas a"} ${updated.username}: ${features.join(", ")}`,
  );
}
