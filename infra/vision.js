import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { z } from "zod";
import database from "#infra/database.js";
import documents from "#infra/documents.js";

// A second look at an attached document, by a model with vision, for a file the local reading
// (infra/documents.js) could not tell: a photo that reads as nothing, a handwritten certificate.
//
// This is the one place where a file of a client leaves the machine, so it is off unless
// DOCUMENT_VISION is "on" in the worker's environment, and it sends as little as it can: the file
// alone, without the client's name or anything of the registration, and each file once. The model
// answers with kinds of document from a closed list, never with what is written in the file, and
// only that answer is kept, next to the SHA-256 of the file (the document_kinds table). Nothing of
// the file or of the answer is logged. Only the worker loads this file.
//
// With DOCUMENT_VISION_PROVIDER "ollama" the model is one served by Ollama on this machine, so no
// file leaves it. A small model is wrong more often, so its answers are only in shadow: they are kept
// and reported apart, and change no finding of the audit.
const MODEL = process.env.DOCUMENT_VISION_MODEL || "claude-opus-5-5";
// What the model can tell apart. Whose document it is, it cannot: a spouse's identity card is an
// identity card.
const KINDS = [
  "identity",
  "tax_id",
  "address_proof",
  "birth_certificate",
  "marriage_certificate",
  "annotation",
  "company",
  "other",
];
// A photo larger than this on a side is made smaller before it leaves: the model would do it anyway
const MAX_SIDE = 2576;
// A photo heavier than this is made smaller too: its base64 has to fit in the request
const MAX_IMAGE_BYTES = 7 * 1024 * 1024;
const MAX_PIXELS = 80_000_000;
const REQUEST_TIMEOUT_MS = 120_000;
const OLLAMA_URL = "http://127.0.0.1:11434";
const OLLAMA_MODEL = "qwen3.5:9b";
// The pictures and the instructions do not fit in the context Ollama gives by default on a small GPU
const OLLAMA_CONTEXT = 16_384;
const OLLAMA_MAX_SIDE = 2000;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const INSTRUCTIONS = `You are shown one file that a home buyer attached to a registration in Brazil: a photo or a PDF. Say which documents the file shows, using only these kinds:

- identity: an identity card, a driver's license, a work booklet, a passport or a professional council card, front or back.
- tax_id: a taxpayer card or a proof of taxpayer registration (CPF).
- address_proof: a utility bill, a phone, internet or card bill, a bank slip, a rental contract or a declaration of residence, and the back pages of those.
- birth_certificate: a birth certificate.
- marriage_certificate: a marriage certificate.
- annotation: a paper that records a divorce, a separation or a stable union: an annotation on a certificate, a court order, a deed.
- company: articles of association, a company registration or a power of attorney.
- other: any other paper or picture.

List every kind that appears in the file, once each. Set "unreadable" to true when a page, or a part of the file that may be a document, is too blurred, dark, cut or small for you to tell what it is.

Do not transcribe or describe anything written in the file: answer with the kinds only.`;
const QUESTION = "Which documents does this file show?";
// A small local model calls a card or a bill that prints the number a taxpayer card
const OLLAMA_NOTE =
  "A taxpayer number printed on another document, such as an identity card or a bill, is not tax_id.";
const ANSWER_FORMAT = {
  type: "json_schema",
  schema: {
    type: "object",
    properties: {
      documents: { type: "array", items: { type: "string", enum: KINDS } },
      unreadable: { type: "boolean" },
    },
    required: ["documents", "unreadable"],
    additionalProperties: false,
  },
};
const answerSchema = z.object({
  documents: z.array(z.enum(KINDS)),
  unreadable: z.boolean(),
});

const FIND = `
  SELECT kinds, settled FROM document_kinds WHERE file_hash = $1 AND model = $2;
`;
const KEEP = `
  INSERT INTO document_kinds (file_hash, model, kinds, settled)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (file_hash, model) DO NOTHING;
`;

// A looker for one run, or null when the worker was not told to use one. look(bytes) gives
// { kinds, settled }: the kinds of document the file shows and whether the model could tell what all
// of it is; or null when the file is not a picture or a PDF, or the model did not answer. close()
// gives the count of the run: files asked about, files answered from the record, failures and tokens.
function open() {
  if (process.env.DOCUMENT_VISION !== "on") {
    return null;
  }

  if (process.env.DOCUMENT_VISION_PROVIDER === "ollama") {
    return openOllama();
  }

  let client;

  // The credential comes from the environment: an API key or a sign-in, never from the code. Without
  // one the run goes on as if nobody had asked for the model.
  try {
    client = new Anthropic({ maxRetries: 1, timeout: REQUEST_TIMEOUT_MS });
  } catch {
    console.error(
      "[worker] document vision: DOCUMENT_VISION is on, but there is no credential for the service",
    );

    return null;
  }

  const totals = {
    asked: 0,
    kept: 0,
    failed: 0,
    input_tokens: 0,
    output_tokens: 0,
  };

  async function look(bytes, { signal } = {}) {
    const format = formatOf(bytes);

    if (format === null) {
      return null;
    }

    const hash = createHash("sha256").update(bytes).digest("hex");
    const kept = await database.query({ text: FIND, values: [hash, MODEL] });

    if (kept.rows.length > 0) {
      totals.kept++;
      return kept.rows[0];
    }

    let response;

    try {
      response = await client.beta.messages.create(
        {
          model: MODEL,
          max_tokens: 16000,
          // A request the model declines is tried on the model the service picks for it
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          output_config: { effort: "medium", format: ANSWER_FORMAT },
          system: INSTRUCTIONS,
          messages: [
            {
              role: "user",
              content: [
                await blockOf(bytes, format),
                { type: "text", text: QUESTION },
              ],
            },
          ],
        },
        { signal },
      );
    } catch (error) {
      signal?.throwIfAborted();
      totals.failed++;
      // Which kind of failure, and nothing of the request
      console.error(
        `[worker] document vision: ${
          error instanceof Anthropic.APIError
            ? `the service answered ${error.status ?? "nothing"}`
            : `the file could not be sent (${error?.name ?? "error"})`
        }`,
      );

      return null;
    }

    totals.asked++;
    totals.input_tokens += response.usage?.input_tokens ?? 0;
    totals.output_tokens += response.usage?.output_tokens ?? 0;

    const seen = seenIn(response);

    if (seen === null) {
      totals.failed++;
      return null;
    }

    await database.query({
      text: KEEP,
      values: [hash, MODEL, JSON.stringify(seen.kinds), seen.settled],
    });

    return seen;
  }

  return { look, close: () => ({ ...totals }), kinds: KINDS };
}

// The same looker, asking a model on this machine, one picture at a time. It gives no list of the
// kinds it tells, and marks what it says as shadow.
function openOllama() {
  const model = process.env.DOCUMENT_VISION_MODEL || OLLAMA_MODEL;
  const address = URL.parse(process.env.OLLAMA_URL || OLLAMA_URL);

  // A file must not leave the machine: neither to another host nor through a model of Ollama's cloud
  if (!LOOPBACK.has(address?.hostname) || /cloud/i.test(model)) {
    console.error(
      "[worker] document vision: with Ollama, the server and the model have to be on this machine",
    );

    return null;
  }

  const totals = {
    asked: 0,
    kept: 0,
    failed: 0,
    input_tokens: 0,
    output_tokens: 0,
  };

  async function ask(picture, signal) {
    const response = await fetch(new URL("/api/chat", address), {
      method: "POST",
      redirect: "error",
      body: JSON.stringify({
        model,
        stream: false,
        think: false,
        format: ANSWER_FORMAT.schema,
        options: { temperature: 0, num_ctx: OLLAMA_CONTEXT },
        messages: [
          { role: "system", content: `${INSTRUCTIONS}\n\n${OLLAMA_NOTE}` },
          {
            role: "user",
            content: QUESTION,
            images: [picture.toString("base64")],
          },
        ],
      }),
      signal: AbortSignal.any([
        AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...(signal ? [signal] : []),
      ]),
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`the service answered ${response.status}`);
    }

    const data = await response.json();
    totals.input_tokens += data.prompt_eval_count ?? 0;
    totals.output_tokens += data.eval_count ?? 0;

    return data.done_reason === "stop"
      ? answerSchema.parse(JSON.parse(data.message.content))
      : null;
  }

  async function look(bytes, { signal } = {}) {
    const format = formatOf(bytes);

    if (format === null) {
      return null;
    }

    const hash = createHash("sha256").update(bytes).digest("hex");
    const kept = await database.query({ text: FIND, values: [hash, model] });

    if (kept.rows.length > 0) {
      totals.kept++;
      return { ...kept.rows[0], shadow: true };
    }

    const answers = [];

    try {
      const pictures =
        format === "application/pdf"
          ? await documents.pageImages(bytes, OLLAMA_MAX_SIDE)
          : [(await fit(bytes, format, OLLAMA_MAX_SIDE)).bytes];

      for (const picture of pictures) {
        const answer = await ask(picture, signal);

        if (answer === null) {
          totals.failed++;
          return null;
        }

        answers.push(answer);
      }
    } catch (error) {
      signal?.throwIfAborted();
      totals.failed++;
      // The name alone: a message may quote the answer
      console.error(
        `[worker] document vision: the file got no answer (${error?.name ?? "error"})`,
      );

      return null;
    }

    totals.asked++;

    const kinds = [...new Set(answers.flatMap((answer) => answer.documents))];
    const settled = answers.every(
      (answer) => !answer.unreadable && answer.documents.length > 0,
    );

    await database.query({
      text: KEEP,
      values: [hash, model, JSON.stringify(kinds), settled],
    });

    return { kinds, settled, shadow: true };
  }

  return { look, close: () => ({ ...totals }) };
}

// What an answer says: the kinds, and whether everything in the file was told. A request the model
// declined is settled as nothing told, so the file is not sent again; an answer cut short or in
// another shape is null, to be asked again in another run.
function seenIn(response) {
  if (response.stop_reason === "refusal") {
    return { kinds: [], settled: false };
  }

  if (response.stop_reason !== "end_turn") {
    return null;
  }

  const text = response.content.find((block) => block.type === "text")?.text;
  let answer;

  try {
    answer = answerSchema.parse(JSON.parse(text));
  } catch {
    return null;
  }

  return {
    kinds: [...new Set(answer.documents)],
    settled: !answer.unreadable && answer.documents.length > 0,
  };
}

// The file as the request carries it: a PDF as it is, a photo as it is or made smaller
async function blockOf(bytes, format) {
  if (format === "application/pdf") {
    return {
      type: "document",
      source: {
        type: "base64",
        media_type: "application/pdf",
        data: bytes.toString("base64"),
      },
    };
  }

  const picture = await fit(bytes, format);

  return {
    type: "image",
    source: {
      type: "base64",
      media_type: picture.format,
      data: picture.bytes.toString("base64"),
    },
  };
}

// A photo within the size the model reads: a larger or heavier one is drawn again, smaller, as a JPEG
async function fit(bytes, format, maxSide = MAX_SIDE) {
  const image = await loadImage(bytes);
  const side = Math.max(image.width, image.height);

  if (image.width * image.height > MAX_PIXELS) {
    throw new Error("The picture is too large to be opened.");
  }

  if (side <= maxSide && bytes.length <= MAX_IMAGE_BYTES) {
    return { bytes, format };
  }

  const scale = Math.min(1, maxSide / side);
  const canvas = createCanvas(
    Math.round(image.width * scale),
    Math.round(image.height * scale),
  );
  const context = canvas.getContext("2d");

  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);

  return { bytes: canvas.toBuffer("image/jpeg", 90), format: "image/jpeg" };
}

// By the first bytes of the file, not by its name: what the local reader opens too
function formatOf(bytes) {
  if (
    bytes.length >= 5 &&
    bytes.subarray(0, 5).toString("latin1") === "%PDF-"
  ) {
    return "application/pdf";
  }

  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }

  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).toString("latin1") === "\x89PNG\r\n\x1a\n"
  ) {
    return "image/png";
  }

  return null;
}

const vision = { open };

export default vision;
