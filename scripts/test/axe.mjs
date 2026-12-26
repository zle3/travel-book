// Accessibility scan for smoke.mjs: axe-core on the page as it is now (WCAG 2.0 to 2.2 A and AA, plus best practice).
// It finds the faults a program can find (contrast, labels, names, headings, landmarks); a keyboard and screen reader pass is still by hand.
import fs from "node:fs";
import { createRequire } from "node:module";

const RULES = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];

function axeSource() {
  try {
    return fs.readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
  } catch (e) {
    if (e.code !== "MODULE_NOT_FOUND") throw e;
    throw new Error("axe-core is not installed (a project made before this check): npm install --save-dev --save-exact axe-core@4.14.1");
  }
}
const source = axeSource();

/** One line per broken rule: "<rule> [<impact>] x<elements> (<first element>)". */
export async function axeProblems(page) {
  // Contrast is measured on what is painted: let running fades finish first.
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))));
  await page.addScriptTag({ content: source });
  const violations = await page.evaluate(async (runOnly) => (await window.axe.run(document, { runOnly })).violations
    .map((v) => ({ id: v.id, impact: v.impact, count: v.nodes.length, target: v.nodes[0].target.join(" ") })), RULES);
  return violations.map((v) => `${v.id} [${v.impact}] x${v.count} (${v.target})`);
}
