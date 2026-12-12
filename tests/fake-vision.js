import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

// Plays the part of the service of the model with vision (infra/vision.js), where ANTHROPIC_BASE_URL
// points in a test: one path, the one that takes a message. It answers what the test told it to say of
// each file, known by the SHA-256 of its bytes, and keeps what each request carried, for the test to
// see that the file went and nothing else did.
const OTHER = { documents: ["other"], unreadable: false };

async function start() {
  const state = {
    // One per request: { model, betas, effort, format, fallbacks, files: [{ type, mediaType, hash }],
    // texts: the system prompt and every text block }
    requests: [],
    answers: new Map(),
    // What is said of a file no answer was given for
    answer: OTHER,
  };

  const server = createServer((request, response) => {
    const chunks = [];

    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const { pathname } = new URL(request.url, "http://localhost");

      if (request.method !== "POST" || pathname !== "/v1/messages") {
        return send(response, 404, {
          type: "error",
          error: { type: "not_found_error", message: "Not found." },
        });
      }

      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const content = body.messages.flatMap((message) => message.content);
      const files = content
        .filter(({ type }) => type === "image" || type === "document")
        .map(({ type, source }) => ({
          type,
          mediaType: source.media_type,
          hash: hashOf(Buffer.from(source.data, "base64")),
        }));

      state.requests.push({
        model: body.model,
        betas: request.headers["anthropic-beta"] ?? null,
        effort: body.output_config?.effort ?? null,
        format: body.output_config?.format ?? null,
        fallbacks: body.fallbacks ?? null,
        files,
        texts: [
          body.system,
          ...content
            .filter(({ type }) => type === "text")
            .map(({ text }) => text),
        ],
      });

      const answer = state.answers.get(files[0]?.hash) ?? state.answer;

      if (answer.status) {
        return send(response, answer.status, {
          type: "error",
          error: { type: "api_error", message: "The service is down." },
        });
      }

      send(response, 200, {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: body.model,
        content: answer.refusal
          ? []
          : [{ type: "text", text: answer.text ?? JSON.stringify(answer) }],
        stop_reason: answer.refusal ? "refusal" : (answer.stop ?? "end_turn"),
        stop_sequence: null,
        usage: { input_tokens: 1000, output_tokens: 50 },
      });
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    // What the service says of the file with these bytes: { documents, unreadable }, { refusal: true },
    // { status: 500 }, { text: "..." } for an answer in another shape, { stop: "max_tokens" }
    answer(bytes, answer) {
      state.answers.set(hashOf(bytes), answer);
    },
    hashOf,
    reset() {
      state.requests.length = 0;
      state.answers.clear();
      state.answer = OTHER;
    },
    async close() {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    },
  };
}

function send(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

function hashOf(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

const fakeVision = { start };

export default fakeVision;
