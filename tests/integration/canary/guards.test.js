// Canaries, to be removed before the merge: the CI has to refuse each one. ESLint refuses the variable
// nobody reads and the mock; Vitest refuses the test whose expect never runs
const unused = "nobody reads this";

describe("The guards of the lint and of the tests", () => {
  test("A mock", () => {
    const send = vi.fn();

    send("a message");

    expect(send).toHaveBeenCalledWith("a message");
  });

  test("An expect that never runs", () => {
    for (const item of []) {
      expect(item).toBeDefined();
    }
  });
});
