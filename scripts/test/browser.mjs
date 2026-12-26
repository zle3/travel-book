// Which Chromium the browser scripts start (smoke.mjs, races.mjs, scripts/assets/build-icons.mjs). In this order:
//   1. PW_CHROMIUM=/path (it must exist)
//   2. the browser that belongs to this project's own Playwright: another version can behave differently (a newer one, installed for
//      another project, once made race tests time out at random)
//   3. the newest one installed, so that a new worktree or project does not have to download one first
// The choice and its reason are printed. With none of them the script fails and says how to install one.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PROGRAMS = ["chrome-headless-shell", "headless_shell", "chrome", "Chromium.app/Contents/MacOS/Chromium", "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"];
/** The browser program in an installed folder (<folder>/<platform folder>/<program>), or undefined. */
function programIn(folder) {
  if (!fs.existsSync(folder)) return undefined;
  const platforms = fs.readdirSync(folder, { withFileTypes: true }).filter((e) => e.isDirectory());
  return platforms.flatMap((e) => PROGRAMS.map((p) => path.join(folder, e.name, p))).find((p) => fs.existsSync(p));
}

/** { file, why } for the browser to start. `own` is Playwright's own path (chromium.executablePath()): <folder of all browsers>/chromium-<number>/... */
export function pickChromium(own, override = process.env.PW_CHROMIUM) {
  if (override) {
    if (!fs.existsSync(override)) throw new Error(`PW_CHROMIUM=${override} does not exist`);
    return { file: override, why: "PW_CHROMIUM" };
  }
  const [, cache, number] = /^(.*)[\\/]chromium-(\d+)[\\/]/.exec(own) ?? [];
  if (cache) {
    const mine = programIn(path.join(cache, `chromium_headless_shell-${number}`)) ?? programIn(path.join(cache, `chromium-${number}`));
    if (mine) return { file: mine, why: `belongs to this project's Playwright (${number})` };
  }
  const installed = cache && fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => /^chromium(_headless_shell)?-\d+$/.test(d)) : [];
  const numberOf = (d) => Number(d.split("-").pop());
  // the newest first; of one number the headless shell first
  for (const d of installed.sort((a, b) => numberOf(b) - numberOf(a) || Number(b.includes("shell")) - Number(a.includes("shell")))) {
    const file = programIn(path.join(cache, d));
    if (file) return { file, why: `newest installed (${numberOf(d)}); this project's Playwright has ${number}, which is not installed: npx playwright install chromium` };
  }
  throw new Error(`no Chromium found${cache ? ` in ${cache}` : ""}: run npx playwright install chromium, or set PW_CHROMIUM=/path`);
}

/** For chromium.launch(): the path to start, after printing which browser it is and why. */
export function chromiumPath(chromium) {
  const { file, why } = pickChromium(chromium.executablePath());
  console.log(`browser: ${file.replace(os.homedir(), "~")} (${why})`);
  return file;
}
