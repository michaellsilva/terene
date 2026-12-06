import { formatDay } from "#components/format.js";
import { AlertIcon } from "#components/notice.js";
import styles from "../styles/contracts.module.css";

// Up to this many fields or items are named in the summary; past it, they are counted
const NAMED_MAX = 3;
// An item of the automatic reviewer's lists past this length is cut in the details
const ITEM_MAX_LENGTH = 60;
const SIGNERS = {
  buyer: ["comprador", "compradores"],
  broker: ["corretor", "corretores"],
  other: ["outro signatário", "outros signatários"],
};
// The people who review contracts write as attendant or as administrator
const SENDERS = {
  automatic: "conferência automática",
  reviewer: "conferência",
  admin: "conferência",
  broker: "corretor",
  other: "outro perfil",
};

// What the chat says is still open, one short line per kind ("Corrigir: nome e CEP", "Falta: 9 itens",
// "Falta assinar: comprador"), with the whole list a click away
export default function PendencyCell({ pendency }) {
  if (pendency.items === null) {
    return (
      <span className={styles.muted}>
        {pendency.error
          ? `Chat não lido: ${pendency.error}`
          : "Chat ainda não lido."}
      </span>
    );
  }

  const summary = summarize(pendency.items);

  return (
    <>
      {summary.lines.length === 0 ? (
        <span className={styles.muted}>
          {pendency.automatic?.clear
            ? "A conferência automática disse que não falta nada."
            : "Nada em aberto no chat."}
        </span>
      ) : (
        <ul className={styles.pendencies}>
          {summary.lines.map((line) => (
            <li key={line.label}>
              <span className={styles.pendencyLabel}>{line.label}</span>{" "}
              {line.text}
            </li>
          ))}
        </ul>
      )}
      {summary.details.length > 0 && (
        <details className={styles.more}>
          <summary>ver itens</summary>
          <ul className={styles.pendencyDetails}>
            {summary.details.map((detail) => (
              <li key={detail.label}>
                <span className={styles.pendencyLabel}>{detail.label}</span>{" "}
                {detail.text}
              </li>
            ))}
          </ul>
        </details>
      )}
      {pendency.last_message && (
        <span className={styles.checked}>
          {`Última mensagem: ${SENDERS[pendency.last_message.from] ?? SENDERS.other}, ${formatDay(pendency.last_message.at)}`}
        </span>
      )}
      {pendency.error && (
        <span className={styles.checkError}>
          <AlertIcon tone="warning" className={styles.checkErrorIcon} />A última
          leitura do chat falhou; vale o que foi visto antes.
        </span>
      )}
    </>
  );
}

function summarize(items) {
  const fields = [];
  const missing = new Map();
  const signers = new Map();

  for (const item of items) {
    if (item.kind === "request") {
      const parts = (item.field ?? "campo sem nome")
        .split("›")
        .map((part) => part.trim())
        .filter(Boolean);
      fields.push({
        group: parts.length > 1 ? tidy(parts.slice(0, -1).join(" › ")) : null,
        name: tidy(parts.at(-1)),
        inProgress: item.status === "in_progress",
      });
    } else if (item.kind === "fix") {
      fields.push({ group: null, name: shorten(item.text), inProgress: false });
    } else if (item.kind === "missing") {
      const text = shorten(item.text);
      missing.set(text.toLocaleLowerCase("pt-BR"), text);
    } else if (item.kind === "signature") {
      signers.set(item.role, (signers.get(item.role) ?? 0) + 1);
    }
  }

  const lines = [];
  const details = [];

  if (fields.length > 0) {
    lines.push({ label: "Corrigir:", text: describeFields(fields) });

    if (fields.length > NAMED_MAX) {
      details.push(...detailFields(fields));
    }
  }

  if (missing.size > 0) {
    const names = [...missing.values()];
    lines.push({
      label: "Falta:",
      text:
        names.length > NAMED_MAX ? `${names.length} itens` : joinNames(names),
    });

    if (names.length > NAMED_MAX) {
      details.push({ label: "Falta:", text: names.join("; ") });
    }
  }

  if (signers.size > 0) {
    lines.push({
      label: "Falta assinar:",
      text: joinNames(
        [...signers].map(([role, count]) => {
          const [singular, plural] = SIGNERS[role] ?? SIGNERS.other;
          return count === 1 ? singular : `${count} ${plural}`;
        }),
      ),
    });
  }

  return { lines, details };
}

// "nome e CEP"; past three, "11 campos de dados pessoais", and how many are already being worked on
function describeFields(fields) {
  const inProgress = fields.filter((field) => field.inProgress).length;

  if (fields.length <= NAMED_MAX) {
    return joinNames(
      fields.map((field) =>
        field.inProgress ? `${field.name} (em andamento)` : field.name,
      ),
    );
  }

  const groups = [...new Set(fields.map((field) => field.group ?? "outros"))];
  const text = `${fields.length} campos de ${joinNames(groups)}`;

  return inProgress > 0 ? `${text}, ${inProgress} em andamento` : text;
}

// One line per group: "Dados pessoais: sexo, nascimento, CPF…"
function detailFields(fields) {
  const groups = new Map();

  for (const field of fields) {
    const group = field.group ?? "outros";
    groups.set(group, [
      ...(groups.get(group) ?? []),
      field.inProgress ? `${field.name} (em andamento)` : field.name,
    ]);
  }

  return [...groups].map(([group, names]) => ({
    label: `${group.charAt(0).toLocaleUpperCase("pt-BR")}${group.slice(1)}:`,
    text: names.join(", "),
  }));
}

// "Documento de identidade (RG ou CNH)" becomes "documento de identidade"; a long item is cut
function shorten(text) {
  let short = String(text ?? "").split(" (")[0];
  const [head] = short.split(":");

  if (head !== short && head.trim().split(/\s+/).length >= 2) {
    short = head;
  }

  short = tidy(short.replace(/[\s.;,!]+$/, ""));

  return short.length > ITEM_MAX_LENGTH
    ? `${short.slice(0, ITEM_MAX_LENGTH - 1).trimEnd()}…`
    : short;
}

// Lower case, except acronyms like CPF and CEP: "Estado Civil" becomes "estado civil"
function tidy(text) {
  return String(text ?? "")
    .trim()
    .split(/(\s+)/)
    .map((word) =>
      /^[A-ZÀ-Ý]{2,}$/.test(word.replace(/[^\p{L}]/gu, ""))
        ? word
        : word.toLocaleLowerCase("pt-BR"),
    )
    .join("");
}

function joinNames(names) {
  return names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} e ${names.at(-1)}`;
}
