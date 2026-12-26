// Race: the phone's Picks button is read as its name and then its count.
import { devices } from "playwright";

export default async function (page, base) {
  const { defaultBrowserType: _, ...phone } = devices["iPhone 13"];
  const ctx = await page.context().browser().newContext({ ...phone, reducedMotion: "reduce" });
  try {
    const p = await ctx.newPage();
    await p.route("**/api/**", (r) => r.fulfill({ status: 503, body: "{}" }));
    await p.goto(base + "/", { waitUntil: "load" });
    await p.locator("#bar").getByRole("button", { name: /^Picks\s*0$/ }).waitFor({ timeout: 5000 });
  } finally {
    await ctx.close();
  }
}
