import { expect } from "@playwright/test";
import orchestrator from "#tests/orchestrator.js";

// What a person does on the login screen, once it is there
async function logIn(page, { email, password }) {
  await expect(page.getByRole("heading", { name: "Entrar" })).toBeVisible();
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Senha").fill(password);
  await page.getByRole("button", { name: "Entrar" }).click();
}

// The link of the email the person just got, as they click it. The email is deleted, so the next one
// is the newest.
async function openLinkInEmail(page, { to, subject }) {
  let email = null;

  await expect
    .poll(async () => {
      email = await orchestrator.getLastEmail();
      return email?.subject;
    })
    .toBe(subject);
  expect(email.to).toEqual([to]);
  await orchestrator.deleteAllEmails();

  const link = email.text.match(/^http:\/\/localhost:3000\/\S+$/m)[0];
  await page.goto(link);
  return link;
}

// What the person does with the page on the screen of a phone
async function onPhone(page, act) {
  const computer = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await act();
  await page.setViewportSize(computer);
}

// On a phone a wide table scrolls inside its own box, and the page itself never goes past the screen
async function expectToFitPhone(page) {
  await onPhone(page, async () => {
    const width = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    expect(width).toBe(390);
  });
}

const person = { logIn, openLinkInEmail, onPhone, expectToFitPhone };

export default person;
