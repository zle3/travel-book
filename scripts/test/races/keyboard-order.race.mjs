// Race: with the keyboard, Picks comes before the long list of places, not after it.
import assert from "node:assert/strict";
import { devices } from "playwright";

export default async function (page, base) {
  const { defaultBrowserType: _, ...phone } = devices["iPhone 13"];
  for (const [name, options, picks] of [["desktop", { viewport: { width: 1280, height: 900 } }, "#topr [data-tab=picks]"], ["phone", phone, "#bar [data-tab=picks]"]]) {
    const ctx = await page.context().browser().newContext({ ...options, reducedMotion: "reduce" });
    try {
      const p = await ctx.newPage();
      await p.route("**/api/**", (r) => r.fulfill({ status: 503, body: "{}" }));
      await p.goto(base + "/", { waitUntil: "load" });
      await p.locator("#qr1 .chip").waitFor({ state: "attached" });   // drawn by the script, so the page reacts now
      const on = (sel) => p.evaluate((s) => document.activeElement?.matches(s) ?? false, sel);
      let presses = 0;
      while (presses < 20 && !(await on(picks))) { await p.keyboard.press("Tab"); presses++; }
      assert.ok(await on(picks), `${name}: Picks is reached within 20 Tab presses from the top`);
    } finally {
      await ctx.close();
    }
  }
}
