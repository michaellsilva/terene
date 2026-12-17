import { formatDay } from "#components/format.js";
import { AlertIcon } from "#components/notice.js";
import styles from "../styles/contracts.module.css";

// Up to this many fields or items are named in the summary; past it, they are counted
const NAMED_MAX = 3;
// An item of the automatic reviewer's lists past this length is cut in the details
const ITEM_MAX_LENGTH = 60;
// A reviewer's description past this length is cut in the cell, whole in its tooltip
const DESCRIPTION_MAX_LENGTH = 110;
// Kept in capitals when a description written in capitals turns into a sentence
const ACRONYMS = new Set([
  "CPF",
  "CNPJ",
  "CEP",
  "RG",
  "CNH",
  "CTPS",
  "PIS",
  "FGTS",
  "IRPF",
  "ITBI",
  "PDF",
  "RNE",
  "UF",
  "QD",
  "LT",
]);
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

// What the chat says is still open. A reviewer's request gets a line of its own with what was asked
// ("Estado civil: Anexar certidão de nascimento"); the rest is one short line per kind ("Corrigir: nome
// e CEP", "Falta: 9 itens", "Falta assinar: comprador"), with the whole list a click away. Expanded, as
// on paper, where nothing opens, the whole list comes right below the lines. Without lastMessage, who
// wrote last is in a column of its own (LastMessage).
export default function PendencyCell({
  pendency,
  expanded = false,
  lastMessage = true,
}) {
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
            ? "Conferência automática: não falta nada"
            : "Nada em aberto no chat."}
        </span>
      ) : (
        <ul className={styles.pendencies}>
          {summary.lines.map((line, index) => (
            <li key={index} title={line.title}>
              <span className={styles.pendencyLabel}>{line.label}</span>{" "}
              {line.text}
            </li>
          ))}
        </ul>
      )}
      {summary.details.length > 0 &&
        (expanded ? (
          <Details details={summary.details} />
        ) : (
          <details className={styles.more}>
            <summary>ver itens</summary>
            <Details details={summary.details} />
          </details>
        ))}
      {lastMessage && pendency.last_message && (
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

// "Corretor, 02/12": who wrote last in the chat. The broker's stand out: it is the team's turn.
export function LastMessage({ pendency }) {
  const message = pendency.last_message;

  if (!message) {
    return null;
  }

  const text = `${capitalize(SENDERS[message.from] ?? SENDERS.other)}, ${formatDay(message.at)}`;

  return message.from === "broker" ? (
    text
  ) : (
    <span className={styles.muted}>{text}</span>
  );
}

// What the chat says is open, in one line: the first line of the summary and how many more. Null when
// the chat was never read.
export function pendencyLine(pendency) {
  if (!pendency || pendency.items === null) {
    return null;
  }

  const { lines } = summarize(pendency.items);

  if (lines.length === 0) {
    return pendency.automatic?.clear
      ? "Conferência automática: não falta nada"
      : "Nada em aberto no chat";
  }

  const first = [lines[0].label, lines[0].text].filter(Boolean).join(" ");
  return lines.length > 1 ? `${first} · +${lines.length - 1}` : first;
}

function Details({ details }) {
  return (
    <ul className={styles.pendencyDetails}>
      {details.map((detail, index) => (
        <li key={index} title={detail.title}>
          <span className={styles.pendencyLabel}>{detail.label}</span>{" "}
          {detail.text}
        </li>
      ))}
    </ul>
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
        description: item.description ? sentence(item.description) : null,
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

  if (fields.length > NAMED_MAX) {
    lines.push({ label: "Corrigir:", text: describeFields(fields) });
    details.push(
      ...fields.filter((field) => field.description).map(describedField),
      ...detailFields(fields.filter((field) => !field.description)),
    );
  } else if (fields.length > 0) {
    lines.push(
      ...fields.filter((field) => field.description).map(describedField),
    );

    const plain = fields.filter((field) => !field.description);

    if (plain.length > 0) {
      lines.push({ label: "Corrigir:", text: describeFields(plain) });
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

// "Estado civil: Anexar certidão de nascimento (em andamento)", cut when long, whole in the tooltip
function describedField(field) {
  const status = field.inProgress ? " (em andamento)" : "";
  const text = cut(field.description, DESCRIPTION_MAX_LENGTH);

  return {
    label: `${capitalize(field.name)}:`,
    text: `${text}${status}`,
    title:
      text === field.description ? undefined : `${field.description}${status}`,
  };
}

// Cut at the last space before the limit, so no word is left in half
function cut(text, max) {
  if (text.length <= max) {
    return text;
  }

  const head = text.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  const kept = space > max / 2 ? head.slice(0, space) : head;

  return `${kept.replace(/[\s,.;:]+$/, "")}…`;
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
    label: `${capitalize(group)}:`,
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

// A description written in capitals becomes a sentence, keeping acronyms like CPF: "ANEXAR CERTIDÃO DE
// NASCIMENTO" becomes "Anexar certidão de nascimento". One with lower case letters stays as written.
function sentence(text) {
  const clean = String(text).replace(/\s+/g, " ").trim();

  if (/\p{Ll}/u.test(clean.replace(/\[(?:nome|número|e-mail)\]/gu, ""))) {
    return capitalize(clean);
  }

  return capitalize(
    clean.replace(/[\p{L}]+/gu, (word) =>
      ACRONYMS.has(word) ? word : word.toLocaleLowerCase("pt-BR"),
    ),
  );
}

function capitalize(text) {
  return `${text.charAt(0).toLocaleUpperCase("pt-BR")}${text.slice(1)}`;
}

function joinNames(names) {
  return names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} e ${names.at(-1)}`;
}
