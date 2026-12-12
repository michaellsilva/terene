import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

// Plays the part of an Ollama server, where OLLAMA_URL points in a test: two paths, the one that tells
// about a model and the chat. It answers what the test set for every picture and keeps what each
// request carried.
const OTHER = { documents: ["other"], unreadable: false };
// What the server tells of a model whose weights are on the machine
const LOCAL = { capabilities: ["completion", "vision"] };

async function start() {
  const state = {
    // One per chat request
    requests: [],
    // Every request that arrived, as "POST /api/chat"
    paths: [],
    answer: OTHER,
    // What /api/show tells of the model: LOCAL, { remote_model, remote_host } for one of the cloud,
    // or { status: 404 } for one the server does not have
    show: LOCAL,
  };

  const server = createServer((request, response) => {
    const chunks = [];

    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      state.paths.push(`${request.method} ${request.url}`);

      if (request.method === "POST" && request.url === "/api/show") {
        return state.show.status
          ? send(response, state.show.status, { error: "model not found" })
          : send(response, 200, state.show);
      }

      if (request.method !== "POST" || request.url !== "/api/chat") {
        return send(response, 404, { error: "not found" });
      }

      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

      state.requests.push({
        model: body.model,
        think: body.think,
        format: body.format,
        options: body.options,
        images: body.messages
          .flatMap((message) => message.images ?? [])
          .map((image) => Buffer.from(image, "base64")),
        texts: body.messages.map((message) => message.content),
      });

      if (state.answer.status) {
        return send(response, state.answer.status, { error: "it is down" });
      }

      send(response, 200, {
        model: body.model,
        message: { role: "assistant", content: JSON.stringify(state.answer) },
        done: true,
        done_reason: "stop",
        prompt_eval_count: 1000,
        eval_count: 20,
      });
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    hashOf: (bytes) => createHash("sha256").update(bytes).digest("hex"),
    reset() {
      state.requests.length = 0;
      state.paths.length = 0;
      state.answer = OTHER;
      state.show = LOCAL;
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

const fakeOllama = { start };

export default fakeOllama;
