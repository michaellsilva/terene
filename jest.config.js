import nextJest from "next/jest.js";

// next/jest transforms the code with the Next.js compiler and loads .env.test
const createJestConfig = nextJest({
  dir: ".",
});

export default createJestConfig({
  testEnvironment: "node",
  testTimeout: 60_000,
});
