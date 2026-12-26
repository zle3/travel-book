// Race: opening Shows with the keyboard moves the focus into it, and it stays there when the listings arrive; Escape and the close button
// give it back to the Shows button.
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
      await p.goto(base + "/", { waitUntil: "load" });
      await p.locator("#qr1 .chip").waitFor({ state: "attached" });   // drawn by the script, so the page reacts now
      const on = (sel) => p.evaluate((s) => document.activeElement?.matches(s) ?? false, sel);

      await p.locator(button).focus(); await p.keyboard.press("Enter");
      assert.ok(await on("#shows, #shows *"), `${name}: the focus is in Shows`);
      await p.locator("#shows h2").waitFor();
      await p.keyboard.press("Tab");
      assert.ok(await on('#shows [data-r="bayarea"]'), `${name}: Tab reaches its first control`);
      await (await asked).fulfill({ json: { events: [] } });
      await p.locator("#shows .empty", { hasText: "No shows match" }).waitFor();
      assert.ok(await on('#shows [data-r="bayarea"]'), `${name}: the focus stays when the listings arrive`);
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
