import nextEnv from "@next/env";

// Loads the .env files the same way Next.js does, for code that runs outside Next (worker and scripts).
// Native ES module only: under Jest the default import of @next/env is undefined, and Jest loads .env.test itself.
nextEnv.loadEnvConfig(process.cwd(), process.env.NODE_ENV !== "production");
