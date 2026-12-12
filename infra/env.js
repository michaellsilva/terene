import nextEnv from "@next/env";

// Loads the .env files the same way Next.js does, for code that runs outside Next: the worker, the
// scripts and the tests' vitest.config.js
nextEnv.loadEnvConfig(process.cwd(), process.env.NODE_ENV !== "production");
