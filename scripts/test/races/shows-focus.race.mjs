// Race: opening Shows with the keyboard moves the focus into it, also before its script has loaded, and it stays there when the listings
// arrive, with the place in the search text; Escape and the close button give it back to the Shows button.
import assert from "node:assert/strict";
import { devices } from "playwright";

export default async function (page, base) {
  const { defaultBrowserType: _, ...phone } = devices["iPhone 13"];
  for (const [name, options, button] of [["desktop", { viewport: { width: 1280, height: 900 } }, "#topr [data-tab=shows]"], ["phone", phone, "#bar [data-tab=shows]"]]) {
    const ctx = await page.context().browser().newContext({ ...options, reducedMotion: "reduce" });
    try {
      const p = await ctx.newPage();
      let answer; const asked = new Promise((r) => { answer = r; });
      await p.route("**/api/**", (r) => r.request().url().includes("/api/events") ? answer(r) : r.fulfill({ status: 503, body: "{}" }));
      let load; const held = new Promise((r) => { load = r; });
      await p.route("**/_astro/shows-ui*.js", async (r) => { await held; await r.continue(); });
      await p.goto(base + "/", { waitUntil: "load" });
      await p.locator("#qr1 .chip").waitFor({ state: "attached" });   // drawn by the script, so the page reacts now
      const on = (sel) => p.evaluate((s) => document.activeElement?.matches(s) ?? false, sel);

      await p.locator(button).focus(); await p.keyboard.press("Enter");
      assert.ok(await on("#shows"), `${name}: the focus is in Shows, still empty`);
      load();
      await p.locator("#shows h2").waitFor();
      assert.ok(await on('#shows [aria-label="Close shows"]'), `${name}: the focus moves on to the close button`);
      await p.keyboard.press("Tab");
      assert.ok(await on('#shows [data-r="bayarea"]'), `${name}: Tab reaches its first control`);
      await p.locator("#sq").focus();
      await p.keyboard.type("abcd"); await p.keyboard.press("ArrowLeft");
      await (await asked).fulfill({ json: { events: [] } });
      await p.locator("#shows .empty", { hasText: "No shows match" }).waitFor();
      assert.ok(await on("#sq"), `${name}: the focus stays when the listings arrive`);
      await p.keyboard.type("XY");
      assert.equal(await p.locator("#sq").inputValue(), "abcXYd", `${name}: typing goes on at the same place`);
      await p.keyboard.press("Escape");
      assert.ok(await on(button), `${name}: Escape gives the focus back to the Shows button`);
      await p.keyboard.press("Enter");
      assert.ok(await on('#shows [aria-label="Close shows"]'), `${name}: the focus is on the close button`);
      await p.keyboard.press("Enter");
      assert.ok(await on(button), `${name}: closing gives the focus back to the Shows button`);
    } finally {
      await ctx.close();
    }
  }
}
