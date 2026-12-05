import "#infra/env.js";
import { PgBoss } from "pg-boss";

const boss = new PgBoss(process.env.DATABASE_URL);

boss.on("error", (error) => {
  console.error("[worker] pg-boss error:", error);
});

await boss.start();
console.log("[worker] started");

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => stop(signal));
}

async function stop(signal) {
  console.log(`[worker] ${signal} received, stopping`);
  await boss.stop({ graceful: true, timeout: 30_000 });
  console.log("[worker] stopped");
}
