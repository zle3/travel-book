// Race: when the script of the Shows page cannot be loaded, the page says so and can be closed, and weather and live data still load.
import assert from "node:assert/strict";

export default async function (page, base) {
  const ctx = await page.context().browser().newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  try {
    const p = await ctx.newPage();
    const asked = new Set();
    await p.route("**/api/**", (r) => { asked.add(new URL(r.request().url()).pathname); return r.fulfill({ status: 503, body: "{}" }); });
    let fail; const held = new Promise((r) => { fail = r; });
    await p.route("**/_astro/shows-ui*.js", async (r) => { await held; await r.abort(); });
    await p.goto(base + "/", { waitUntil: "load" });
    await p.locator("#qr1 .chip").waitFor({ state: "attached" });   // drawn by the script, so the page reacts now
    const on = (sel) => p.evaluate((s) => document.activeElement?.matches(s) ?? false, sel);
    const button = "#topr [data-tab=shows]";

    await p.locator(button).focus(); await p.keyboard.press("Enter");
    fail();
    await p.locator("#shows .empty", { hasText: "Couldn't load shows" }).waitFor();
    assert.ok(await on('#shows [aria-label="Close shows"]'), "the focus is on the close button");
    await p.keyboard.press("Enter");
    assert.ok(await on(button), "closing gives the focus back to the Shows button");
    assert.equal(await p.locator("#shows.on").count(), 0, "Shows is closed");
    for (const path of ["/api/weather", "/api/live"]) {
      for (let i = 0; i < 100 && !asked.has(path); i++) await p.waitForTimeout(50);
      assert.ok(asked.has(path), `${path} is still asked for`);
    }
  } finally {
    await ctx.close();
  }
}
