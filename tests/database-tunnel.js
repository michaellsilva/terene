import { once } from "node:events";
import { connect, createServer } from "node:net";

// A port that leads to the tests' database, for a test to do to a process what a change of network does
// (a VPN that reconnects, for example): the connections open at that moment are never answered again, nor
// closed, and the ones opened after it work.
async function open() {
  const url = new URL(process.env.DATABASE_URL);
  const target = { host: url.hostname, port: Number(url.port) };
  const answered = new Map();
  const silent = new Set();

  const server = createServer((near) => {
    const far = connect(target);
    answered.set(near, far);

    near.pipe(far);
    far.pipe(near);
    // A side that breaks takes the other with it
    near.on("error", () => {});
    far.on("error", () => near.destroy());
    near.on("close", () => {
      answered.delete(near);
      silent.delete(near);
      far.destroy();
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  url.hostname = "127.0.0.1";
  url.port = String(server.address().port);

  return {
    url: url.href,

    // The connections open now are not answered from here on, and what they still send goes nowhere.
    // Returns how many they were.
    silence() {
      const lost = [...answered];

      for (const [near, far] of lost) {
        near.unpipe(far);
        far.unpipe(near);
        near.resume();
        far.destroy();
        answered.delete(near);
        silent.add(near);
      }

      return lost.length;
    },

    async close() {
      for (const near of [...answered.keys(), ...silent]) {
        near.destroy();
      }

      server.close();
      await once(server, "close");
    },
  };
}

const databaseTunnel = { open };

export default databaseTunnel;
