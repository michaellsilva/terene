import nextJest from "next/jest.js";

// next/jest transforms the code with the Next.js compiler and loads .env.test
const createJestConfig = nextJest({
  dir: ".",
});

export default createJestConfig({
  testEnvironment: "node",
  testTimeout: 60_000,
  // Each worker talks to the database and servers of its lane: npm test runs three at a time
  setupFiles: ["<rootDir>/tests/lane-env.js"],
  // The bot's journeys run in a browser, with Playwright: npm run test:e2e
  testPathIgnorePatterns: ["<rootDir>/tests/e2e/"],
});
