// Every page of the built site has its own title and description, short enough to show whole in a search result, and
// structured data (JSON-LD) that parses. Not checked: the 404 page and redirect pages.
import fs from "node:fs";
import path from "node:path";
const dist = path.resolve(process.argv[2] || "dist");
const MAX = { title: 65, description: 170 };
const decode = (s) => s.replace(/&(?:#\d+|#x[0-9a-f]+|[a-z]+\d*);/gi, "_"); // one character each, for the length
const seen = { title: new Map(), description: new Map() };
const problems = [];
let checked = 0;
for (const file of fs.readdirSync(dist, { recursive: true }).filter((f) => f.endsWith(".html")).sort()) {
  const html = fs.readFileSync(path.join(dist, file), "utf8");
  if (/^404(\.html|[\\/]index\.html)$/.test(file) || /<meta\b[^>]*http-equiv=["']?refresh/i.test(html)) continue;
  checked++;
  const head = html.split(/<\/head>/i)[0];
  const found = {
    title: /<title[^>]*>([^<]*)<\/title>/i.exec(head)?.[1].trim(),
    description: /<meta name="description" content="([^"]*)"/i.exec(head)?.[1].trim(),
  };
  for (const [kind, text] of Object.entries(found)) {
    if (!text) { problems.push(`${file}: no ${kind}`); continue; }
    const length = decode(text).length;
    if (length > MAX[kind]) problems.push(`${file}: ${kind} is ${length} characters (max ${MAX[kind]})`);
    if (seen[kind].has(text)) problems.push(`${file}: same ${kind} as ${seen[kind].get(text)}`);
    else seen[kind].set(text, file);
  }
  for (const m of html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { JSON.parse(m[1]); } catch { problems.push(`${file}: structured data does not parse`); }
  }
}
if (!checked) problems.push(`no pages found in ${dist}`);
if (problems.length) { console.error(problems.join("\n")); console.error(`\nseo: ${problems.length} problem(s) over ${checked} pages`); process.exit(1); }
console.log(`seo: OK (${checked} pages)`);
