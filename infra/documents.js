import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { createScheduler, createWorker, OEM } from "tesseract.js";

// Reads the text of a document a client attached, a picture or a PDF, page by page, to tell which
// document it is. Everything happens in memory and on this machine: the file is never written to disk
// and never leaves for another service, and nothing of its text is logged. Only the worker loads this
// file: the pages of the app never do.
const require = createRequire(import.meta.url);
const PDF_HOME = dirname(require.resolve("pdfjs-dist/package.json"));
// The models come with the packages, so nothing is downloaded when a document is read: the Portuguese
// one reads the text, and the other one tells which way up a page is
const LANGUAGE = "por";
const LANGUAGE_HOME = join(
  dirname(require.resolve("@tesseract.js-data/por/package.json")),
  "4.0.0_best_int",
);
const ORIENTATION = "osd";
const ORIENTATION_HOME = join(
  dirname(require.resolve("@tesseract.js-data/osd/package.json")),
  "4.0.0",
);
// A file with more pages than this is read in part, and says so: its first pages, and its last ones
const MAX_PAGES = 6;
const LAST_PAGES = 2;
// 170 dots per inch: enough for the print of a certificate or of a bill
const PDF_SCALE = 170 / 72;
// A photo larger than this on a side is made smaller before it is read
const MAX_SIDE = 2600;
// A picture with more dots than this is not opened: unpacked, it would not fit in memory
const MAX_PIXELS = 80_000_000;
// A PDF page with this many letters in its own text needs no picture read
const ENOUGH_LETTERS = 300;
// A page read with less confidence than this, or with fewer letters, may be lying on its side
const LOW_CONFIDENCE = 60;
const FEW_LETTERS = 120;
// A word read in a picture with less confidence than this may be another word: what is told apart by a
// letter or a digit (infra/document-fields.js) does not count on it
const SURE_WORD = 85;
// Stands for each of those words in the "sure" text of a page
const UNSURE = "\uFFFD";
const PICTURES = new Set([
  OPS.paintImageXObject,
  OPS.paintImageXObjectRepeat,
  OPS.paintInlineImageXObject,
]);
// How sure the way up of a page has to be for the page not to be read the other ways
const SURE_WAY_UP = 2;
const FILE_TIMEOUT_MS = 90_000;
// The pages, and the ways up of a page that reads badly, read at the same time
const READERS = 3;

function loadPdf(bytes) {
  return getDocument({
    data: new Uint8Array(bytes),
    standardFontDataUrl: `${join(PDF_HOME, "standard_fonts")}/`,
    cMapUrl: `${join(PDF_HOME, "cmaps")}/`,
    cMapPacked: true,
    // The decoders of the pictures a scanner packs into a PDF
    wasmUrl: `${join(PDF_HOME, "wasm")}/`,
    iccUrl: `${join(PDF_HOME, "iccs")}/`,
    isEvalSupported: false,
    verbosity: 0,
  });
}

// A page of a PDF drawn on a canvas, no larger than maxSide on a side
async function drawPage(page, maxSide) {
  // A scanned page may say it is the size of a poster: its picture is no larger than a photo
  const { width, height } = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({
    scale: Math.min(PDF_SCALE, maxSide / Math.max(width, height)),
  });
  const canvas = createCanvas(
    Math.ceil(viewport.width),
    Math.ceil(viewport.height),
  );
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: context, viewport, canvas }).promise;

  return canvas;
}

// The pages of a PDF as JPEG pictures, for a model that only takes pictures (infra/vision.js)
async function pageImages(bytes, maxSide) {
  const loading = loadPdf(bytes);

  try {
    const pdf = await loading.promise;
    const images = [];

    for (
      let number = 1;
      number <= Math.min(pdf.numPages, MAX_PAGES);
      number++
    ) {
      const canvas = await drawPage(await pdf.getPage(number), maxSide);
      images.push(canvas.toBuffer("image/jpeg", 90));
    }

    return images;
  } finally {
    await loading.destroy();
  }
}

// How many pages a PDF has, or null for a file that does not open
async function pageCount(bytes) {
  const loading = loadPdf(bytes);

  try {
    return (await loading.promise).numPages;
  } catch {
    return null;
  } finally {
    await loading.destroy();
  }
}

// The pages read of a file with this many: every one, or the first and the last ones of a long file
function pagesToRead(pageCount) {
  const count = Math.min(pageCount, MAX_PAGES);

  return Array.from({ length: count }, (_, index) =>
    pageCount > MAX_PAGES && index >= count - LAST_PAGES
      ? pageCount - count + index + 1
      : index + 1,
  );
}

// A reader for one run. read(bytes, { recognized, lacks }) gives { pages, complete, pageCount } or null
// when the file is not a picture or a PDF, or cannot be read. pages has { number, text, sure } of each
// page read: its text, and the same text with UNSURE in the place of each word that may have been read
// wrong. pageCount is how many the file has, and complete is false when it has more than were read.
// recognized(text), when given, says the text already tells what the page is: a page that reads badly
// is not turned and read again then. lacks(text), when given, says the text a PDF page has of its own
// does not have what is looked for: the pictures of the page are read too then.
function open() {
  let pool = null;

  // task is the reading of one file: once it is given up, it asks for nothing more
  async function work(task, kind, job, image) {
    if (task.givenUp) {
      throw new Error("The reading of the document was given up.");
    }

    pool ??= startPool();
    const { data } = await (
      await pool
    )[kind].addJob(
      job,
      image,
      ...(job === "recognize" ? [{}, { text: true, blocks: true }] : []),
    );

    return data;
  }

  // The quarter turns that put a picture upright, as far as its letters tell, and whether they tell it
  // for sure: a photo taken with the phone on its side reads as nothing until it is turned
  async function wayUpOf(task, picture) {
    try {
      const { orientation_degrees: degrees, orientation_confidence: margin } =
        await work(task, "orientation", "detect", picture);

      return Number.isInteger(degrees)
        ? { quarterTurns: (degrees / 90) % 4, sure: margin >= SURE_WAY_UP }
        : { quarterTurns: 0, sure: false };
    } catch {
      return { quarterTurns: 0, sure: false };
    }
  }

  async function recognize(task, picture) {
    const { text, confidence, blocks } = await work(
      task,
      "text",
      "recognize",
      picture,
    );

    return { text, sure: sureTextOf(blocks), confidence };
  }

  // The text of a picture, read the way up its letters point to. One that reads badly and tells
  // nothing is read the other ways at once, and the best reading stays: the three others when its way
  // up was a guess, and only upside down when it was not, as a card written in capitals alone is taken
  // for one the other way up. Gives { text, sure }.
  async function readPicture(task, canvas) {
    const asItIs = canvas.toBuffer("image/png");
    const wayUp = await wayUpOf(task, asItIs);
    const first = await recognize(
      task,
      wayUp.quarterTurns === 0
        ? asItIs
        : turn(canvas, wayUp.quarterTurns).toBuffer("image/png"),
    );

    if (task.recognized?.(first.text) || reads(first)) {
      return first;
    }

    const others = await Promise.all(
      (wayUp.sure ? [2] : [1, 2, 3]).map((more) =>
        recognize(
          task,
          turn(canvas, (wayUp.quarterTurns + more) % 4).toBuffer("image/png"),
        ),
      ),
    );

    return (
      others.find(({ text }) => task.recognized?.(text)) ??
      [first, ...others].reduce((best, read) =>
        score(read) > score(best) ? read : best,
      )
    );
  }

  async function readImage(task, bytes) {
    const image = await loadImage(bytes);

    if (image.width * image.height > MAX_PIXELS) {
      return null;
    }

    const scale = Math.min(1, MAX_SIDE / Math.max(image.width, image.height));
    const canvas = createCanvas(
      Math.max(1, Math.round(image.width * scale)),
      Math.max(1, Math.round(image.height * scale)),
    );
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);

    const { text, sure } = await readPicture(task, canvas);

    return {
      pages: [{ number: 1, text, sure }],
      complete: true,
      pageCount: 1,
    };
  }

  async function readPdf(task, bytes) {
    const loading = loadPdf(bytes);

    try {
      const pdf = await loading.promise;
      const pages = [];

      // One page at a time is drawn, and the pictures of the pages are read together
      for (const number of pagesToRead(pdf.numPages)) {
        const page = await pdf.getPage(number);
        const content = await page.getTextContent();
        const own = content.items.map((item) => item.str ?? "").join(" ");

        if (
          (letters(own) >= ENOUGH_LETTERS || task.recognized?.(own)) &&
          !(task.lacks?.(own) && (await hasPictures(page)))
        ) {
          pages.push({ number, text: own, sure: own });
          continue;
        }

        if (task.givenUp) {
          break;
        }

        const canvas = await drawPage(page, MAX_SIDE);

        const reading = readPicture(task, canvas).then(({ text, sure }) => ({
          number,
          text: `${own}\n${text}`,
          sure: `${own}\n${sure}`,
        }));
        // A page that fails while the next one is drawn is told below, with all of them
        reading.catch(() => {});
        pages.push(reading);
      }

      return {
        pages: await Promise.all(pages),
        complete: pdf.numPages <= MAX_PAGES,
        pageCount: pdf.numPages,
      };
    } finally {
      await loading.destroy();
    }
  }

  async function read(bytes, { recognized, lacks } = {}) {
    const kind = kindOf(bytes);

    if (kind === null) {
      return null;
    }

    const task = { recognized, lacks, givenUp: false };
    let timer;

    try {
      return await Promise.race([
        kind === "pdf" ? readPdf(task, bytes) : readImage(task, bytes),
        new Promise((resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("The document took too long to read.")),
            FILE_TIMEOUT_MS,
          );
        }),
      ]);
    } catch {
      // A broken file, or one that took too long: the reader starts over for the next one
      task.givenUp = true;
      await close();
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function close() {
    const starting = pool;
    pool = null;

    try {
      const { text, orientation } = await starting;
      await Promise.all([text.terminate(), orientation.terminate()]);
    } catch {
      // Nothing to stop
    }
  }

  return { read, close };
}

// The workers that read: some for the text, one for the way up of a page. What the engine has to say
// of a picture goes nowhere, to keep the log of the worker clean.
async function startPool() {
  const options = { cacheMethod: "none", gzip: true };
  const quiet = { debug_file: "/dev/null" };
  const [orientationWorker, ...textWorkers] = await Promise.all([
    createWorker(
      ORIENTATION,
      OEM.TESSERACT_ONLY,
      {
        ...options,
        langPath: ORIENTATION_HOME,
        legacyCore: true,
        legacyLang: true,
      },
      quiet,
    ),
    ...Array.from({ length: READERS }, () =>
      createWorker(
        LANGUAGE,
        OEM.LSTM_ONLY,
        { ...options, langPath: LANGUAGE_HOME },
        quiet,
      ),
    ),
  ]);
  const text = createScheduler();
  const orientation = createScheduler();

  for (const worker of textWorkers) {
    text.addWorker(worker);
  }

  orientation.addWorker(orientationWorker);

  return { text, orientation };
}

// By the first bytes of the file, not by its name
function kindOf(bytes) {
  if (
    bytes.length >= 5 &&
    bytes.subarray(0, 5).toString("latin1") === "%PDF-"
  ) {
    return "pdf";
  }

  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image";
  }

  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).toString("latin1") === "\x89PNG\r\n\x1a\n"
  ) {
    return "image";
  }

  return null;
}

function turn(canvas, quarterTurns) {
  if (quarterTurns === 0) {
    return canvas;
  }

  const sideways = quarterTurns % 2 === 1;
  const turned = createCanvas(
    sideways ? canvas.height : canvas.width,
    sideways ? canvas.width : canvas.height,
  );
  const context = turned.getContext("2d");
  context.translate(turned.width / 2, turned.height / 2);
  context.rotate((quarterTurns * Math.PI) / 2);
  context.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  return turned;
}

// Whether a page of a PDF has a picture on it: an app's digital card has the form as text and what is
// filled in as a picture
async function hasPictures(page) {
  const { fnArray } = await page.getOperatorList();

  return fnArray.some((operation) => PICTURES.has(operation));
}

// The text of a picture, line by line, without the words that may have been read wrong
function sureTextOf(blocks) {
  return (blocks ?? [])
    .flatMap(({ paragraphs }) => paragraphs)
    .flatMap(({ lines }) => lines)
    .map(({ words }) =>
      words
        .map(({ text, confidence }) =>
          confidence >= SURE_WORD ? text : UNSURE,
        )
        .join(" "),
    )
    .join("\n");
}

function letters(text) {
  return text.replace(/[^\p{L}]/gu, "").length;
}

function reads({ text, confidence }) {
  return confidence >= LOW_CONFIDENCE && letters(text) >= FEW_LETTERS;
}

function score({ text, confidence }) {
  return confidence * Math.min(letters(text), 2000);
}

const documents = { open, pageImages, pageCount, maxPages: MAX_PAGES };

export default documents;
