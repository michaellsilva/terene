// Whether what a registration says of a person or of a company is what its attached documents say: the
// name, the parents, the number and the dates printed on them. Only a word for each field leaves here,
// never a value:
// - "matches": a document shows the value;
// - "differs": a document that is this person's shows something else in its place;
// - "unread": neither could be told.
//
// The documents are photos read by a machine, so not finding a value says nothing, and most of what looks
// like another value is a letter read wrong. "differs" asks for much more than "matches": a page the
// words of the profile recognize, and a value too close to the registration's to be anything else (a
// letter, a digit, the day in the place of the month), made only of words the reader was sure of (the
// "sure" text of infra/documents.js). Only a CPF, which its own digits confirm, may be another one
// altogether. Even so it is something for a person to look at, not a verdict.
const STATES = { matches: "matches", differs: "differs", unread: "unread" };
// "name" is the person's own, or the company's; "parent" is the mother's or the father's; "number" any
// number of a document; "taxpayer" the CPF, whose last digits tell a number read wrong
const TYPES = ["name", "parent", "number", "taxpayer", "date", "email"];
const NAME_TYPES = new Set(["name", "parent"]);
const NUMBER_TYPES = new Set(["number", "taxpayer"]);

// Left out of a name: "Maria de Souza" and "Maria Souza" are the same person
const PARTICLES = new Set(["DE", "DA", "DO", "DAS", "DOS", "E"]);
const SAME_WORD = new Map([["LIMITADA", "LTDA"]]);
// What infra/documents.js writes in the place of a word it was not sure of
const UNSURE = "\uFFFD";
const MIN_DIGITS = 5;
// Enough digits to be found in the middle of a line, whatever separates them
const LONG_NUMBER = 7;
const MONTHS = "JAN FEV MAR ABR MAI JUN JUL AGO SET OUT NOV DEZ".split(" ");
const DATE =
  /(?<![\d/.-])(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?!\d)|(?<!\d)(\d{1,2})(?:\s+DE\s+|[/.\s-]+)(JAN|FEV|MAR|ABR|MAI|JUN|JUL|AGO|SET|OUT|NOV|DEZ)[A-Z]*(?:\s+DE\s+|[/.\s-]+)(\d{4})(?!\d)/g;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

// fields: { id, label, type, kinds, value }, the value as the registration has it. pages:
// { kind, known, text, sure }, with known saying the words of the page tell its kind, and not only the
// type somebody filed it under. others: the values of the other people of the registration, by type
// ({ names, numbers }): the mother's name one letter away from the client's is hers. Gives
// [{ id, label, state }], without the fields in blank: those are a finding already.
function compare(fields, pages, others = {}) {
  const filled = fields.filter(({ value }) => textOf(value).trim() !== "");
  const own = filled.find(({ type }) => type === "name");
  const known = {
    names: [
      ...filled.filter(({ type }) => NAME_TYPES.has(type)).map(valueOf),
      ...(others.names ?? []),
    ].map((name) => nameWords(name).join(" ")),
    numbers: [
      ...filled.filter(({ type }) => NUMBER_TYPES.has(type)).map(valueOf),
      ...(others.numbers ?? []),
    ].map(digitsOf),
  };

  return filled.map((field) => {
    const where = pages.filter(({ kind }) => field.kinds.includes(kind));
    // A page is this person's when it shows their name: a date or a number of another person's
    // document says nothing of theirs
    const theirs = where.filter(
      (page) => page.known && own && showsName(own.value, page.text),
    );

    return {
      id: field.id,
      label: field.label,
      state: where.some((page) => shows(field, page))
        ? STATES.matches
        : showsAnother(
              field,
              where.filter((page) => page.known),
              theirs,
              known,
            )
          ? STATES.differs
          : STATES.unread,
    };
  });
}

// Whether a page shows the value of the registration
function shows({ type, value }, { text }) {
  switch (type) {
    case "name":
    case "parent":
      return showsName(value, text);
    case "number":
    case "taxpayer":
      return showsNumber(value, text);
    case "date": {
      const wanted = dateOf(value);
      return wanted !== null && datesIn(text).includes(wanted);
    }
    case "email":
      return emailsIn(text).includes(textOf(value).trim().toLowerCase());
    default:
      return false;
  }
}

// Whether one of the pages shows, in the place of the value, another one read for sure
function showsAnother({ type, value }, pages, theirs, known) {
  switch (type) {
    case "name":
    case "parent":
      return pages.some(({ sure }) => showsMisspelling(value, sure, known));
    case "number":
      return theirs.some(({ sure }) =>
        numbersIn(sure).some(
          (number) =>
            number.length >= LONG_NUMBER &&
            number.length === digitsOf(value).length &&
            !known.numbers.includes(number) &&
            distance(number, digitsOf(value)) === 1,
        ),
      );
    case "taxpayer":
      return theirs.some(({ sure }) =>
        numbersIn(sure).some(
          (number) => isTaxpayer(number) && !known.numbers.includes(number),
        ),
      );
    case "date":
      return (
        dateOf(value) !== null &&
        theirs.some(({ sure }) =>
          datesIn(sure).some((date) => isMistyped(date, dateOf(value))),
        )
      );
    case "email":
      return pages.some(({ sure }) =>
        emailsIn(sure).some(
          (email) => distance(email, textOf(value).trim().toLowerCase()) <= 2,
        ),
      );
    default:
      return false;
  }
}

// The words of a name, one after the other, in the text. One word alone is not a name.
function showsName(name, text) {
  const wanted = nameWords(name);

  return (
    wanted.length > 1 &&
    ` ${nameWords(text).join(" ")} `.includes(` ${wanted.join(" ")} `)
  );
}

// The name with one of its words written another way ("Sousa" for "Souza") and all the others the same.
// A name of two words is too little to tell it from a relative's, and so is one somebody else in the
// registration has.
function showsMisspelling(name, text, { names }) {
  const wanted = nameWords(name);
  const words = nameWords(text);

  if (wanted.length < 3) {
    return false;
  }

  for (let start = 0; start + wanted.length <= words.length; start++) {
    const read = words.slice(start, start + wanted.length);
    const other = wanted.flatMap((word, index) =>
      word === read[index] ? [] : [[word, read[index]]],
    );

    if (
      other.length === 1 &&
      !read.includes(UNSURE) &&
      areAlike(...other[0]) &&
      !names.includes(read.join(" "))
    ) {
      return true;
    }
  }

  return false;
}

// Whether two words are the same but for the spelling: one letter in a word of four, two in a long one
function areAlike(first, second) {
  const shortest = Math.min(first.length, second.length);

  return shortest >= 4 && distance(first, second) <= (shortest >= 8 ? 2 : 1);
}

function showsNumber(value, text) {
  const wanted = digitsOf(value);

  if (wanted.length < MIN_DIGITS) {
    return false;
  }

  return (
    numbersIn(text).some(
      (number) => withoutZeros(number) === withoutZeros(wanted),
    ) ||
    (wanted.length >= LONG_NUMBER &&
      text.split("\n").some((line) => digitsOf(line).includes(wanted)))
  );
}

// Whether a date is another one with a digit changed, or with the day in the place of the month
function isMistyped(date, other) {
  const [year, month, day] = other.split("-");

  return (
    date === `${year}-${day}-${month}` ||
    distance(digitsOf(date), digitsOf(other)) === 1
  );
}

// The words of a text as a name is written, UNSURE among them
function nameWords(text) {
  return (plainOf(text).match(/[A-Z]+|\uFFFD/g) ?? [])
    .filter((word) => !PARTICLES.has(word))
    .map((word) => SAME_WORD.get(word) ?? word);
}

// The numbers of a text, each with its digits alone: "12.345.678-9" is "123456789"
function numbersIn(text) {
  return (textOf(text).match(/\d[\d./-]*/g) ?? []).map(digitsOf);
}

// The dates of a text that exist in the calendar, as "1990-02-01"
function datesIn(text) {
  return [...plainOf(text).matchAll(DATE)].flatMap((match) => {
    const [, day, month, year, namedDay, name, namedYear] = match;
    const date = name
      ? isoOf(namedYear, MONTHS.indexOf(name) + 1, namedDay)
      : isoOf(year, month, day);

    return date ?? [];
  });
}

// The date of a registration: "01/02/1990", or "1990-02-01", with or without the time after it
function dateOf(value) {
  const text = textOf(value).trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);

  return iso
    ? isoOf(iso[1], iso[2], iso[3])
    : (datesIn(text.slice(0, 10))[0] ?? null);
}

function isoOf(year, month, day) {
  const date = [
    String(year),
    String(month).padStart(2, "0"),
    String(day).padStart(2, "0"),
  ].join("-");
  const parsed = new Date(`${date}T00:00:00Z`);

  return !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === date
    ? date
    : null;
}

function emailsIn(text) {
  return textOf(text).toLowerCase().match(EMAIL) ?? [];
}

// Whether a number is a CPF, by its two check digits
function isTaxpayer(number) {
  if (!/^\d{11}$/.test(number) || /^(\d)\1+$/.test(number)) {
    return false;
  }

  return [9, 10].every((length) => {
    const sum = [...number.slice(0, length)].reduce(
      (total, digit, index) => total + Number(digit) * (length + 1 - index),
      0,
    );

    return ((sum * 10) % 11) % 10 === Number(number[length]);
  });
}

// How many letters have to change, come in, go out or trade places with the next one
function distance(first, second) {
  const rows = [Array.from({ length: second.length + 1 }, (_, at) => at)];

  for (let row = 1; row <= first.length; row++) {
    rows.push([row]);

    for (let column = 1; column <= second.length; column++) {
      const same = first[row - 1] === second[column - 1];
      const traded =
        row > 1 &&
        column > 1 &&
        first[row - 1] === second[column - 2] &&
        first[row - 2] === second[column - 1];

      rows[row][column] = Math.min(
        rows[row - 1][column] + 1,
        rows[row][column - 1] + 1,
        rows[row - 1][column - 1] + (same ? 0 : 1),
        traded ? rows[row - 2][column - 2] + 1 : Infinity,
      );
    }
  }

  return rows[first.length][second.length];
}

// Whether two texts are the same person's name: the same words in the same order, whatever the accents,
// the capitals and the particles. One word alone is not a name.
function sameName(first, second) {
  const words = nameWords(first);

  return (
    words.length >= 2 &&
    !words.includes(UNSURE) &&
    words.join(" ") === nameWords(second).join(" ")
  );
}

// Whether two names may be one person's, one of them misspelt or changed by a marriage: the same first
// name, give or take a letter or two in a long one, and at least one other word in common
function resemblesName(first, second) {
  const [one, ...rest] = nameWords(first);
  const [other, ...others] = nameWords(second);

  if (one === undefined || other === undefined || one === UNSURE) {
    return false;
  }

  const shorter = Math.min(one.length, other.length);
  const slips = shorter >= LONG_FIRST_NAME ? 2 : shorter >= 4 ? 1 : 0;

  return (
    distance(one, other) <= slips &&
    rest.some((word) => word !== UNSURE && others.includes(word))
  );
}

// Whether two texts are the same number, by their digits: a CPF with or without its dots
function sameNumber(first, second) {
  return digitsOf(first) !== "" && digitsOf(first) === digitsOf(second);
}

// Whether a document prints, in the place of what a registration has in a field, something else, and not
// the same thing written another way. what: one of the fills; kept: the registration's value, as it
// came; printed: the document's, as filledValue gives it. The same thing: a number with the same digits,
// whatever the dots and the zeros in front; the issuer of a card with the same words, or with some of
// them ("SSP" is "SSP/AL"); a date on the same day; a name with the same words, whatever the accents and
// the particles. A document that prints only the beginning of what the registration has (a long name
// cut where the card ends, a number without its last digit) does not say the rest is wrong. A date
// the registration keeps in a way nobody here reads is left alone. Of the person's own name, "printed"
// is the one namesNow tells, and fewer words are another name (who divorces often goes back to a
// shorter one): only a last word cut in the middle is the card ending.
function printsAnother(what, kept, printed) {
  switch (what) {
    case "identity_number": {
      const has = withoutZeros(digitsOf(kept));
      const shows = withoutZeros(digitsOf(printed));

      return shows !== "" && !has.startsWith(shows);
    }
    case "identity_issuer": {
      const has = issuerWords(kept);
      const shows = issuerWords(printed);

      return (
        shows.length > 0 &&
        has.join("") !== shows.join("") &&
        !has.every((word) => shows.includes(word)) &&
        !shows.every((word) => has.includes(word))
      );
    }
    case "birth_date": {
      const has = dateOf(kept);
      const shows = dateOf(printed);

      return has !== null && shows !== null && has !== shows;
    }
    case "name": {
      const has = nameWords(kept);
      const shows = nameWords(printed);
      const last = shows.length - 1;
      const cut =
        last < has.length &&
        shows.slice(0, last).every((word, index) => word === has[index]) &&
        has[last] !== shows[last] &&
        has[last].startsWith(shows[last]);

      return shows.length >= 2 && has.join(" ") !== shows.join(" ") && !cut;
    }
    case "mother_name":
    case "father_name": {
      const has = nameWords(kept).join(" ");
      const shows = nameWords(printed);

      return shows.length >= 2 && !has.startsWith(shows.join(" "));
    }
    default:
      return false;
  }
}

// "SSP/AL" is "SSP" and "AL"
function issuerWords(text) {
  return plainOf(text).match(/[A-Z0-9]+/g) ?? [];
}

// What was read of a document, as a value fit for a field of a registration, or null when it does not
// look like one: a model that reads a photo may give a word of the form in the place of the value. what:
// "identity_number", "identity_issuer", "birth_date" (YYYY-MM-DD, of somebody of at least 16) or a
// name, the person's own ("name") or a parent's ("mother_name", "father_name").
const FILLED = {
  name: nameOf,
  identity_number: (text) =>
    /^[\dA-Z][\dA-Z ./-]{3,19}$/i.test(text) && digitsOf(text).length >= 4
      ? text.toUpperCase()
      : null,
  identity_issuer: (text) =>
    /^[A-Z][A-Z ./-]{1,19}$/i.test(text) ? text.toUpperCase() : null,
  birth_date: (text, today) => {
    const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text) ?? [];
    const date = isoOf(year, month, day);

    return date !== null &&
      date >= "1900-01-01" &&
      date <= isoOf(today.getFullYear() - MIN_AGE, 12, 31)
      ? date
      : null;
  },
  mother_name: nameOf,
  father_name: nameOf,
};
const MIN_AGE = 16;
const MAX_NAME = 100;
// A first name with this many letters is still the same with two of them wrong
const LONG_FIRST_NAME = 6;
// The fills that are the name of a parent
const PARENTS = ["mother_name", "father_name"];

// A name with a word of one letter was abbreviated where it is printed: it is not the whole of it
function nameOf(text) {
  const words = nameWords(text);

  return /^[\p{L}' -]+$/u.test(text) &&
    text.length <= MAX_NAME &&
    words.length >= 2 &&
    words.every((word) => word.length >= 2)
    ? text.toUpperCase()
    : null;
}

function filledValue(what, text, today = new Date()) {
  const clean = textOf(text).replace(/\s+/g, " ").trim();

  return clean === "" ? null : (FILLED[what]?.(clean, today) ?? null);
}

// The name a person's documents give them today, as [{ value, from }], "from" the kind of the document:
// one when the documents tell, none when they do not, more than one when they disagree. A marriage may
// change a name, and a document from before it prints the old one. So of who is married only the
// marriage certificate tells: the name it says the person uses since. The same of who is widowed, who
// keeps the name of the marriage. Of who is divorced the most recent identity document does, which
// takes every one of them to say when it was issued, unless they all print the same name. The same of
// who is separated, and of who lives in a stable union, which seldom changes a name but may come after
// a marriage that did. Of who is single every document does. Without a status nothing is told.
// documents: what the model read of the person, each with kind, name, married_name and issued_on;
// status: the marital status in the app's words.
function namesNow(documents, status, today = new Date()) {
  const told = (kind, read) =>
    documents
      .filter((document) => document.kind === kind)
      .map((document) => ({
        value: filledValue("name", document[read]),
        from: kind,
        issued: issuedOn(document.issued_on, today),
      }))
      .filter(({ value }) => value !== null);

  switch (status) {
    case "married":
    case "widowed":
      return distinctNames(told("marriage_certificate", "married_name"));
    case "divorced":
    case "separated":
    case "stable_union": {
      const cards = told("identity", "name");

      if (distinctNames(cards).length <= 1) {
        return distinctNames(cards);
      }

      if (cards.some(({ issued }) => issued === null)) {
        return [];
      }

      const latest = cards
        .map(({ issued }) => issued)
        .sort()
        .at(-1);

      return distinctNames(cards.filter(({ issued }) => issued === latest));
    }
    case "single":
      return distinctNames([
        ...told("identity", "name"),
        ...told("birth_certificate", "name"),
      ]);
    default:
      return [];
  }
}

// One of each name, whatever the accents and the particles, without the date
function distinctNames(names) {
  const seen = new Set();

  return names.flatMap(({ value, from }) => {
    const key = nameWords(value).join(" ");

    if (seen.has(key)) {
      return [];
    }

    seen.add(key);

    return { value, from };
  });
}

// The day a document says it was issued, as the model gives it ("2024-01-30"), or null when that is not
// a day up to today
function issuedOn(text, today) {
  const [, year, month, day] =
    /^(\d{4})-(\d{2})-(\d{2})$/.exec(textOf(text).trim()) ?? [];
  const date = isoOf(year, month, day);

  return date !== null &&
    date >= "1900-01-01" &&
    date <= today.toISOString().slice(0, 10)
    ? date
    : null;
}

// In capitals and without accents
function plainOf(text) {
  return textOf(text)
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toUpperCase();
}

function digitsOf(value) {
  return textOf(value).replace(/\D/g, "");
}

function withoutZeros(number) {
  return number.replace(/^0+/, "");
}

function textOf(value) {
  return String(value ?? "");
}

function valueOf({ value }) {
  return value;
}

const documentFields = {
  types: TYPES,
  states: STATES,
  fills: Object.keys(FILLED),
  compare,
  sameName,
  resemblesName,
  sameNumber,
  filledValue,
  printsAnother,
  namesNow,
  parents: PARENTS,
};

export default documentFields;
