// What a request of a reviewer is about, from the words of its description: the second address, the
// reference contacts, a proof of address, a certificate. The field the request was opened on does not
// tell ("Personal data › Name" gets requests for certificates, signatures and documents alike), so the
// description decides, and the field only when there is none. The nature says what is wrong: something
// is missing, is not valid (old, unreadable, of a kind not accepted) or differs from the document. No
// database here, so the screens use it too.

// The first subject whose pattern the text has wins: the ones that name a document or a part of the
// registration come before the general ones
const SUBJECTS = [
  {
    id: "signature",
    label: "Assinatura",
    pattern: /ASSINATUR|ASSINAR|ASSINOU|ASSINE/,
  },
  {
    id: "second_address",
    label: "Endereço secundário",
    pattern: /SECUNDARI|ALTERNATIV|2 ENDERECO|SEGUNDO ENDERECO|OUTRO ENDERECO/,
  },
  {
    id: "address_proof",
    label: "Comprovante de endereço",
    pattern:
      /COMPROVANTE|COMP\.? DE (END|RES)|CONTA DE (AGUA|ENERGIA|LUZ)|RESIDENCIA/,
  },
  {
    id: "civil_certificate",
    label: "Certidão e estado civil",
    pattern:
      /CERTID|AVERBA|DIVORC|OBITO|PACTO|UNIAO ESTAVEL|ESTADO CIVIL|CASAD|SOLTEIR|VIUV|REGIME/,
  },
  {
    id: "reference_contacts",
    label: "Contatos de referência",
    pattern: /REFERENC|RECADO|CONTATO/,
  },
  {
    id: "identity_document",
    label: "Documento de identidade",
    pattern:
      /\bRG\b|\bCNH\b|IDENTIDADE|IDENTIFICA|DOCUMENTO COM FOTO|CTPS|CARTEIRA|HABILITA|DOCUMENTOS? DOS? (SOCIO|REPRESENTANTE)/,
  },
  {
    id: "spouse",
    label: "Cônjuge",
    pattern: /CONJUG|ESPOS|MARIDO|COMPANHEIR/,
  },
  // That the articles of association give the partner the powers to buy in the company's name
  {
    id: "partner_powers",
    label: "Poderes do sócio",
    pattern:
      /\bPODERES?\b.*\b(EMPRESA|SOCIEDADE)\b|\bSOCIOS?\b(?![- ]?ECONOMIC).*\bPODERES?\b/,
  },
  // A company's articles of association, its amendments or the minutes of its meetings
  {
    id: "articles",
    label: "Contrato social",
    pattern:
      /CONTRATO SOCIAL|ESTATUTO SOCIAL|ALTERACAO CONTRATUAL|CONSOLIDACAO CONTRATUAL|\bATAS?\b/,
  },
  // Anything else of a company: a power of attorney, the tax registration card, the partners. The
  // form's "socio-economic" section is not a partner.
  {
    id: "company",
    label: "Pessoa jurídica",
    pattern: /SOCIO(?![- ]?ECONOMIC)|PROCURA|CNPJ|EMPRESA/,
  },
  {
    id: "values",
    label: "Valores e parcelas",
    pattern: /PARCEL|COMISS|VENCIMENTO|JUROS|ENTRADA|VALOR|PRECO|TABELA|SINAL/,
  },
  {
    id: "occupation",
    label: "Profissão e renda",
    pattern: /PROFISS|CARGO|RENDA|OCUPA/,
  },
  {
    id: "contact",
    label: "Telefone e e-mail",
    pattern: /TELEFONE|CELULAR|E-?MAIL|DDD|WHATS/,
  },
  {
    id: "validity",
    label: "Documento vencido ou ilegível",
    pattern:
      /VENCID|15 ANOS|5 ANOS|PRAZO|VALIDADE|DESATUALIZ|ATUALIZAD|ANTIG|LEGIVE|ILEGIV|NITID|RASGAD|CORTAD|FOTO|BORRAD|INTEIR|VERSO|FRENTE/,
  },
  {
    id: "attachment",
    label: "Anexo, sem dizer qual",
    pattern: /ANEX|DOCUMENTA|DOCUMENTO/,
  },
  {
    id: "address",
    label: "Endereço do cadastro",
    pattern:
      /\bCEP\b|BAIRRO|\bRUA\b|LOGRADOURO|COMPLEMENTO|ENDERECO|NUMERO DA CASA/,
  },
  { id: "name", label: "Nome", pattern: /NOME|SOBRENOME|GRAFIA|ABREVIA/ },
  {
    id: "birth",
    label: "Nascimento e naturalidade",
    pattern: /NASCIMENTO|NATURALIDADE|NACIONALIDADE|SEXO|\bMAE\b|\bPAI\b/,
  },
  // The description says something else, or is the value the field should have ("single")
  { id: "other", label: "Outros" },
  // A request without a description, on a field that says nothing
  { id: "unspecified", label: "Sem descrição" },
];

// The first nature whose pattern the text has wins
const NATURES = [
  {
    id: "invalid",
    label: "Inválido",
    pattern:
      /VENCID|DESATUALIZ|ANTIG|ILEGIV|LEGIV|NITID|RASGAD|CORTAD|BORRAD|FORMATO|NAO ACEIT|NAO E PERMITID|NAO E ACEIT|INVALID|15 ANOS|5 ANOS|ATUALIZAD|ULTIMA ALTERACAO|CONSOLIDAD/,
  },
  {
    id: "divergent",
    label: "Divergente",
    pattern:
      /DIFERENTE|NAO E O MESMO|DIVERG|ERRAD|INCORRET|CORRIG|CONFORME|NAO CONFERE|NAO BATE|IGUAL|SEMELHANTE/,
  },
  {
    id: "missing",
    label: "Ausente",
    pattern:
      /FALTA|AUSEN|NAO TEM|SEM ANEXO|ANEXAR|INSERIR|ADICIONAR|\bADD\b|PRECISA|NENHUM|CADASTRAR|INCLUIR|COLOCAR/,
  },
  // Too short to tell: "certificate", "proof of address"
  { id: "unclear", label: "Não dá para dizer" },
];

const subjectsById = new Map(SUBJECTS.map((subject) => [subject.id, subject]));
const naturesById = new Map(NATURES.map((nature) => [nature.id, nature]));

// item: one of the items models/pendency.js keeps of a chat. Gives { subject, nature }, the ids.
function classify(item) {
  if (item.kind === "signature") {
    return { subject: "signature", nature: "missing" };
  }

  // The automatic reviewer's lists already say the nature: what is missing and what is to fix
  if (item.kind === "missing" || item.kind === "fix") {
    const text = normalize(item.text);

    return {
      subject: subjectOf(text) ?? "other",
      nature:
        item.kind === "missing" ? "missing" : (natureOf(text) ?? "divergent"),
    };
  }

  const description = normalize(item.description);

  if (description) {
    return {
      subject: subjectOf(description) ?? "other",
      nature: natureOf(description) ?? "unclear",
    };
  }

  return {
    subject: subjectOf(normalize(item.field)) ?? "unspecified",
    nature: "unclear",
  };
}

function subjectOf(text) {
  return SUBJECTS.find(({ pattern }) => pattern?.test(text))?.id ?? null;
}

function natureOf(text) {
  return NATURES.find(({ pattern }) => pattern?.test(text))?.id ?? null;
}

// In capitals and without accents, as the patterns are written; the masks of the description
// ("[nome]", "[número]") are left out
function normalize(text) {
  return String(text ?? "")
    .replace(/\[(?:nome|número|e-mail)\]/gu, " ")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

const pendencySubject = {
  list: SUBJECTS,
  natures: NATURES,
  find: (id) => subjectsById.get(id) ?? subjectsById.get("other"),
  findNature: (id) => naturesById.get(id) ?? naturesById.get("unclear"),
  classify,
};

export default pendencySubject;
