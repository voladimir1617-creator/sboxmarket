// @ts-check
// The site asks its questions in its own box (js/ask.js), not in the browser's
// confirm() and prompt() pop-ups. These press the box's real buttons.
const { expect } = require('@playwright/test');

/** The open yes/no question. */
const question = (page) => page.getByRole('alertdialog');

/** What the open question says, title and body on one line. */
async function questionText(page) {
  await expect(question(page)).toBeVisible();
  const parts = await question(page).locator('.ask-title, .ask-body').allInnerTexts();
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** Press the named button and wait for the box to go. Returns what it said. */
async function answer(page, buttonName) {
  const said = await questionText(page);
  await question(page).getByRole('button', { name: buttonName, exact: true }).click();
  await expect(question(page)).toHaveCount(0);
  return said;
}

/**
 * For specs that are about something else and only pass through a question:
 * press its confirming button as soon as it opens.
 */
const confirmAll = (pageOrContext) => pageOrContext.addInitScript(() => {
  new MutationObserver(() => {
    const yes = document.querySelector('dialog.ask[role="alertdialog"][open] .ask-confirm');
    if (yes && !yes.dataset.pressed) { yes.dataset.pressed = '1'; yes.click(); }
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] });
});

module.exports = { question, questionText, answer, confirmAll };
