// Race: choosing a sort order with the keyboard, or closing the menu with Escape, returns to the sort button.
import assert from "node:assert/strict";
import { devices } from "playwright";

export default async function (page, base) {
  const { defaultBrowserType: _, ...phone } = devices["iPhone 13"];
  for (const [name, options] of [["desktop", { viewport: { width: 1280, height: 900 } }], ["phone", phone]]) {
    const ctx = await page.context().browser().newContext({ ...options, reducedMotion: "reduce" });
    try {
      const p = await ctx.newPage();
      await p.route("**/api/**", (r) => r.fulfill({ status: 503, body: "{}" }));
      await p.goto(base + "/", { waitUntil: "load" });
      await p.locator("#qr1 .chip").waitFor({ state: "attached" });   // drawn by the script, so the page reacts now
      const on = (sel) => p.evaluate((s) => document.activeElement?.matches(s) ?? false, sel);
      const sort = p.locator("[data-act=sort]");
      await sort.focus();
      for (const key of ["Enter", "Tab", "Tab"]) await p.keyboard.press(key);
      assert.ok(await on("[data-sort-key=mix]"), `${name}: Tab moves into the open menu`);
      await p.keyboard.press("Enter");
      assert.equal((await p.locator("[data-sort]").textContent())?.trim(), "Mix");
      assert.ok(await on("[data-act=sort]"), `${name}: choosing an order returns to the sort button`);
      for (const key of ["Enter", "Tab", "Escape"]) await p.keyboard.press(key);
      assert.ok(await on("[data-act=sort]"), `${name}: Escape returns to the sort button`);
      assert.equal(await sort.getAttribute("aria-expanded"), "false");
    } finally {
      await ctx.close();
    }
  }
}
