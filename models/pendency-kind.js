// What a contract with a pendência is waiting for, from what its chat says is still open: a fix in the
// registration or a document, only signatures, or nothing open at all (the card says pendência, the chat
// does not). No database here, so the screens and the images use it too.
const KINDS = [
  {
    id: "document",
    label: "Cadastro ou documento",
    hint: "corrigir e reenviar",
    color: "#c47913",
  },
  {
    id: "signature",
    label: "Só assinatura",
    hint: "colher assinaturas",
    color: "#e3c05a",
  },
  {
    id: "nothing",
    label: "Nada em aberto no chat",
    hint: "conferir o card",
    color: "#9ba6a2",
  },
  {
    id: "unread",
    label: "Chat não lido",
    hint: "esperando a leitura do chat",
    color: "#d5dad8",
  },
];

const byId = new Map(KINDS.map((kind) => [kind.id, kind]));

// items as models/pendency.js keeps them: null when the chat was never read
function classify(items) {
  if (items === null || items === undefined) {
    return "unread";
  }

  if (items.length === 0) {
    return "nothing";
  }

  return items.every((item) => item.kind === "signature")
    ? "signature"
    : "document";
}

// The oldest request still open: when the reviewer asked for it, or, for the automatic reviewer, when it
// last posted its state. Null when nothing is open.
function openSince(items) {
  const dates = (items ?? [])
    .map((item) => item.at)
    .filter(Boolean)
    .sort((first, second) => Date.parse(first) - Date.parse(second));

  return dates[0] ?? null;
}

// The newest request still open that is not for a signature, as a Date: a file sent after it came
// after everything the reviewers asked for. Null when nothing of the kind is open.
function lastAskedAt(items) {
  const times = (items ?? [])
    .filter((item) => item.kind !== "signature" && item.at)
    .map((item) => Date.parse(item.at))
    .filter(Number.isFinite);

  return times.length > 0 ? new Date(Math.max(...times)) : null;
}

const pendencyKind = {
  list: KINDS,
  find: (id) => byId.get(id),
  classify,
  openSince,
  lastAskedAt,
};

export default pendencyKind;
