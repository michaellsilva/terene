// What the audit says of one contract, from the marks the source client gives about the registration of
// its client (infra/source.js, readRegistration): the findings, and a verdict. The audit only reads and
// only tells: it never approves a contract and never writes to the external system. What has to be
// filled in and attached is in the source profile, outside the code; here are the words for each
// finding. No database, so the screens use it too.

// Goes up when a rule here changes: the contracts are audited again with the new rules
const VERSION = 2;

// The color is decoration next to the text, which always says the verdict in words
const VERDICTS = [
  {
    id: "findings",
    label: "Com achados",
    short: "Com achados",
    color: "#c47913",
  },
  {
    id: "clear",
    label: "Sem achados",
    short: "Sem achados",
    color: "#0b4a38",
  },
  {
    id: "unknown",
    label: "Não deu para dizer",
    short: "Sem resposta",
    color: "#9ba6a2",
  },
  {
    id: "unaudited",
    label: "Ainda não auditado",
    short: "Não auditado",
    color: "#d5dad8",
  },
];

// The screen splits the contracts in two: the approved ones, where a finding means the review let
// something through, and the ones still on their way
const SCOPES = [
  {
    id: "approved",
    label: "Aprovados",
    statuses: ["approved", "approved_with_pending"],
  },
  {
    id: "open",
    label: "Em andamento",
    statuses: [
      "awaiting",
      "in_review",
      "pending",
      "corrected",
      "reviewed_awaiting_broker",
      "approved_by_broker",
    ],
  },
];

const GROUPS = [
  { id: "registration", label: "Cadastro incompleto" },
  { id: "attachment", label: "Documento não anexado" },
];

// Why the audit could not tell, when it found nothing. "company" is of the audits from before a
// company's registration had rules of its own.
const UNKNOWN_REASONS = {
  not_found: "Cliente não encontrado no cadastro pelo nome do contrato",
  ambiguous: "Mais de um cliente com o mesmo nome",
  company: "Cliente pessoa jurídica: o cadastro não é auditado",
};

const verdictById = new Map(VERDICTS.map((verdict) => [verdict.id, verdict]));

// registration: what readRegistration answered. Gives { verdict, findings, facts }: the facts are the
// counts worth keeping next to the verdict, never a value of the registration.
function evaluate(registration) {
  const facts = { person: registration.person };

  if (registration.person !== "found") {
    return { verdict: "unknown", findings: [], facts };
  }

  // A company is audited by rules of its own: the profile says which fields and documents
  if (registration.company) {
    facts.company = true;
  }

  // The kind of document attached that shows what a field in blank lacks, when a model read it there
  const shownIn = (id, of) => {
    const shown = (registration.fillable ?? []).find(
      (field) => field.id === id && field.of === of && !field.corrects,
    );

    return shown && { document: shown.from };
  };
  const findings = [
    ...registration.blank.map(({ id, label }) => ({
      kind: "blank_field",
      id,
      label,
      ...shownIn(id, null),
    })),
    ...registration.coupleBlank.map(({ id, label }) => ({
      kind: "blank_field",
      id,
      label,
      ...shownIn(id, null),
    })),
  ];

  if (registration.invalidEmail) {
    findings.push({ kind: "invalid_email" });
  }

  if (registration.spouse && !registration.spouse.linked) {
    findings.push({ kind: "spouse_missing" });
  }

  for (const { id, label } of registration.spouse?.blank ?? []) {
    findings.push({
      kind: "blank_spouse_field",
      id,
      label,
      ...shownIn(id, "spouse"),
    });
  }

  if (registration.representative && !registration.representative.linked) {
    findings.push({ kind: "representative_missing" });
  }

  if (
    registration.secondAddress !== null &&
    registration.secondAddress !== "complete"
  ) {
    const lacks = registration.secondAddressLacks ?? [];

    findings.push({
      kind: "second_address",
      state: registration.secondAddress,
      // The fields in blank of an incomplete one, where the profile names them
      ...(lacks.length > 0 && { lacks }),
    });
  }

  if (
    registration.referenceContacts !== null &&
    registration.referenceContacts < registration.minimumReferences
  ) {
    findings.push({
      kind: "reference_contacts",
      count: registration.referenceContacts,
      minimum: registration.minimumReferences,
    });
  }

  for (const { id, label, kinds, certain } of registration.missingAttachments) {
    findings.push({ kind: "missing_attachment", id, label, kinds, certain });
  }

  // A field filled in that a document of the person prints another way, as a model that looks at the
  // document read it twice: the registration is the one to correct
  const corrected = (registration.fillable ?? []).filter(
    ({ corrects }) => corrects,
  );

  for (const { id, label, of, from } of corrected) {
    findings.push({
      kind: "different_field",
      id,
      label,
      ...(of && { of }),
      document: from,
    });
  }

  // What a document says in another way, by its text alone. A photo is read by a machine, letter by
  // letter, so it is something for a person to look at, never a certain finding. Said once: not where
  // the model already told the same field.
  const compared = mergeCompared(registration.compared ?? []);

  for (const { id, label, of, state } of compared) {
    if (
      state === "differs" &&
      !corrected.some(
        (field) => field.id === id && (field.of ?? null) === (of ?? null),
      )
    ) {
      findings.push({
        kind: "different_field",
        id,
        label,
        ...(of && { of }),
        certain: false,
      });
    }
  }

  Object.assign(facts, {
    outside_seller: registration.outsideSeller,
    attachments: registration.attachments,
    phones: registration.phones,
    reference_contacts: registration.referenceContacts,
  });

  // Only when the attachments were read, to tell what was missing by their types
  if (registration.documentsRead !== undefined) {
    facts.documents_read = registration.documentsRead;
    facts.documents_unread = registration.documentsUnread;

    // Only when a model looked at a file the local reading could not tell
    if (registration.documentsSeen > 0) {
      facts.documents_seen = registration.documentsSeen;
    }

    // A model in shadow: the missing documents it says are attached, which changes no finding
    if (registration.documentsSuggested?.length > 0) {
      facts.documents_suggested = registration.documentsSuggested;
    }
  }

  // The attachments a model read to tell which field in blank a document shows
  if (registration.documentsFilled > 0) {
    facts.documents_filled = registration.documentsFilled;
  }

  // How each field set against the documents came out, in a word: never its value
  if (compared.length > 0) {
    facts.compared = compared;
  }

  // The attachments sent under the type of another document. People pick any type for any document, so
  // it is said next to the audit and is not a finding.
  if (registration.misfiled?.length > 0) {
    facts.misfiled = registration.misfiled;
  }

  // Only when a reviewer's request was open: how many attachments were sent after the latest one
  if (registration.sentSince) {
    facts.sent_since = registration.sentSince;
  }

  // A document that may be attached under another type is something to look at, not a finding
  const certain = findings.filter(isCertain);

  return {
    verdict:
      certain.length > 0
        ? "findings"
        : findings.length > 0
          ? "unknown"
          : "clear",
    findings,
    facts,
  };
}

// A company may have two representatives: one line for each field, with what most asks to be looked at
const COMPARED_STATES = ["differs", "unread", "matches"];

function mergeCompared(compared) {
  const fields = new Map();

  for (const { id, label, of, state } of compared) {
    const key = `${of ?? ""}:${id}`;
    const previous = fields.get(key);

    if (
      !previous ||
      COMPARED_STATES.indexOf(state) < COMPARED_STATES.indexOf(previous.state)
    ) {
      fields.set(key, { id, label, ...(of && { of }), state });
    }
  }

  return [...fields.values()];
}

function isCertain(finding) {
  return finding.certain !== false;
}

function groupOf(finding) {
  return finding.kind === "missing_attachment" ? "attachment" : "registration";
}

// What a reviewer would call the finding (models/pendency-subject.js), to set the audit next to what
// the reviewers ask for. Null for a finding the reviewers' requests have no subject for.
const SUBJECT_OF_ATTACHMENT = {
  address_proof: "address_proof",
  birth_certificate: "civil_certificate",
  marriage_certificate: "civil_certificate",
  annotation: "civil_certificate",
  identity: "identity_document",
  spouse_identity: "spouse",
  company: "articles",
};

function subjectOf(finding) {
  switch (finding.kind) {
    case "second_address":
      return "second_address";
    case "reference_contacts":
      return "reference_contacts";
    case "spouse_missing":
    case "blank_spouse_field":
      return "spouse";
    case "different_field":
      return finding.document && finding.of === "spouse" ? "spouse" : null;
    case "missing_attachment":
      return (
        (finding.kinds ?? [])
          .map((kind) => SUBJECT_OF_ATTACHMENT[kind])
          .find(Boolean) ?? null
      );
    default:
      return null;
  }
}

// The subjects the audit can speak of. On the ones about a document it only knows whether one is
// attached: a request about an old or unreadable document is beyond it. Of a company's articles it
// speaks only when the client is a company: a person's request that names them is about something
// else (the company the client works for).
const SUBJECTS = [
  { id: "second_address", document: false },
  { id: "reference_contacts", document: false },
  { id: "spouse", document: false },
  { id: "address_proof", document: true },
  { id: "civil_certificate", document: true },
  { id: "identity_document", document: true },
  { id: "articles", document: true, companyOnly: true },
];

// A request about a document that is attached but old, unreadable or different from the registration:
// the list of attachments does not tell, only reading the document
const BEYOND_THE_LIST = new Set(["invalid", "divergent"]);

// Whether the audit can tell if a request about this subject, of this nature, still stands. company:
// whether the client is a company (the audit's facts.company).
function speaksOf(subject, nature, { company = false } = {}) {
  const known = SUBJECTS.find(({ id }) => id === subject);

  return (
    Boolean(known) &&
    !(known.companyOnly && !company) &&
    !(known.document && BEYOND_THE_LIST.has(nature))
  );
}

// The same finding in two contracts has the same key, to count by
function keyOf(finding) {
  if (finding.kind === "second_address") {
    return `second_address:${finding.state}`;
  }

  return [finding.kind, finding.of, finding.id].filter(Boolean).join(":");
}

// The finding in the words of the screen
function describe(finding) {
  switch (finding.kind) {
    case "blank_field":
      return `${finding.label} em branco${shownOf(finding)}`;
    case "blank_spouse_field":
      return `Cônjuge: ${lowerFirst(finding.label)} em branco${shownOf(finding)}`;
    case "invalid_email":
      return "E-mail fora do formato";
    case "spouse_missing":
      return "Cônjuge não vinculado ao cadastro";
    case "representative_missing":
      return "Representante legal não vinculado ao cadastro";
    case "second_address":
      return finding.lacks
        ? `${describeKind(finding)}: falta ${listOf(finding.lacks.map(lowerFirst))}`
        : describeKind(finding);
    case "reference_contacts":
      return describeReferences(finding);
    case "missing_attachment":
      return finding.certain === false
        ? `Conferir nos anexos: ${lowerFirst(finding.label)}`
        : `Falta anexar: ${lowerFirst(finding.label)}`;
    case "different_field":
      if (!finding.document) {
        return `Parece diferente no documento: ${nameOf(finding)}`;
      }

      return finding.of === "spouse"
        ? `Cônjuge: ${lowerFirst(finding.label)} diferente do documento anexado`
        : `${finding.label} diferente do documento anexado`;
    default:
      return "Achado desconhecido";
  }
}

// The words to count a finding by: the number of contacts each client has is left out, and so is what
// lacks in each one's second address
function describeKind(finding) {
  switch (finding.kind) {
    case "reference_contacts":
      return `Menos de ${finding.minimum} contatos de referência`;
    case "second_address":
      return {
        blank: "Endereço secundário em branco",
        partial: "Endereço secundário incompleto",
        same: "Endereço secundário igual ao principal",
      }[finding.state];
    default:
      return describe(finding);
  }
}

// A field of the client, or of the company's representative
function nameOf({ label, of }) {
  return of === "representative"
    ? `${lowerFirst(label)} do representante`
    : lowerFirst(label);
}

// The types an attachment is sent under, and what the documents read turned out to be
const PAPERS = {
  identity: "documento de identidade",
  tax_id: "CPF",
  address_proof: "comprovante de endereço",
  birth_certificate: "certidão de nascimento",
  marriage_certificate: "certidão de casamento",
  annotation: "averbação",
  spouse_identity: "documento do cônjuge",
  company: "documento da empresa",
};

// What the reading of the documents tells besides the findings, one sentence each: the fields they bear
// out, the ones nobody could tell and the attachments under the wrong type. Empty where no document was
// read.
function notesOf(facts) {
  const namesOf = (state) =>
    (facts?.compared ?? [])
      .filter((field) => field.state === state)
      .map(nameOf);
  const matches = namesOf("matches");
  const unread = namesOf("unread");

  return [
    ...(matches.length > 0
      ? [`Confere com os documentos: ${listOf(matches)}`]
      : []),
    ...(unread.length > 0
      ? [`Não deu para ler nos documentos: ${listOf(unread)}`]
      : []),
    ...(facts?.misfiled ?? []).map(
      ({ filed_as: filedAs, holds }) =>
        `Anexo com o tipo trocado: ${listOf(holds.map((kind) => PAPERS[kind]))}, guardado como ${PAPERS[filedAs]}`,
    ),
  ];
}

// "nome, RG e nascimento"
function listOf(items) {
  return new Intl.ListFormat("pt-BR", { type: "conjunction" }).format(items);
}

function describeReferences({ count, minimum }) {
  if (count === 0) {
    return `Nenhum contato de referência (mínimo ${minimum})`;
  }

  return `${count} contato${count === 1 ? "" : "s"} de referência (mínimo ${minimum})`;
}

// "Nome da mãe" in the middle of a sentence; "CEP" and "E-mail" stay as they are
// A field in blank that a document attached shows: said next to it, for who is going to fill it in
function shownOf(finding) {
  return finding.document ? " (está no documento anexado)" : "";
}

function lowerFirst(label) {
  return /^\p{Lu}\p{Ll}/u.test(label)
    ? label[0].toLowerCase() + label.slice(1)
    : label;
}

// Whether the registration was read after the contract was approved: a reading from before it does not
// say what the review let through
function readSinceApproval({ audited_at, approved_at }) {
  return (
    audited_at !== null &&
    approved_at !== null &&
    new Date(audited_at) >= new Date(approved_at)
  );
}

const auditRules = {
  version: VERSION,
  verdicts: VERDICTS,
  scopes: SCOPES,
  defaultScope: "approved",
  readSinceApproval,
  // The page opens on the contracts with something to fix
  defaultVerdict: "findings",
  allVerdicts: "all",
  groups: GROUPS,
  unknownReasons: UNKNOWN_REASONS,
  findVerdict: (id) => verdictById.get(id) ?? verdictById.get("unaudited"),
  evaluate,
  isCertain,
  groupOf,
  subjects: SUBJECTS,
  subjectOf,
  speaksOf,
  keyOf,
  describe,
  describeKind,
  notesOf,
};

export default auditRules;
