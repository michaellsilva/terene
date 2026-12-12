// What the model with vision costs, in US dollars per million tokens, as the provider charges them
// (December 2026, prompts under 100 thousand tokens). A model on this machine (Ollama) costs nothing; a
// model not in the list has no price, and the screen says so instead of guessing. No database here, so
// the screens use it too.
const MODELS = {
  "claude-haiku-5-5": { label: "Haiku 5.5", input: 0.1, output: 0.5 },
  "claude-sonnet-5-5": { label: "Sonnet 5.5", input: 2, output: 10 },
  "claude-opus-5-5": { label: "Opus 5.5", input: 4, output: 20 },
  "claude-fable-5-2": { label: "Fable 5.2", input: 8, output: 40 },
};
// infra/vision.js keeps a local model's answers under this prefix
const LOCAL = "ollama:";

// The cost of a count of tokens: { model, input_tokens, output_tokens } gives dollars, or null when the
// model has no price here
function costOf({ model, input_tokens: input = 0, output_tokens: output = 0 }) {
  if (String(model).startsWith(LOCAL)) {
    return 0;
  }

  const price = MODELS[model];

  return price ? (input * price.input + output * price.output) / 1e6 : null;
}

// "Haiku 5.5", "qwen3.5:9b (nesta máquina)", or the id itself for a model not in the list
function labelOf(model) {
  if (!model) {
    return null;
  }

  if (model.startsWith(LOCAL)) {
    return `${model.slice(LOCAL.length)} (nesta máquina)`;
  }

  return MODELS[model]?.label ?? model;
}

const visionCost = { costOf, labelOf };

export default visionCost;
