/** Explorer controller: state, feed, filters, picks, peek, sheets and the glue between the map and the DOM. */
import { distanceM } from "../data/geo";
import { activeCount, defaultFilters, matches, toggleCats, toggleIn } from "../filters";
import type { AwardKind, Filters } from "../filters";
import { METROS, metroOf } from "../data/metros";
import { parseAwards } from "../data/michelin";
import type { AwardCode } from "../data/michelin";
import { cleanIds, decodePicks, picksText, shareUrl, cityOf } from "../picks";
import { QUICK } from "../quick";
import guidesIndex from "../../data/guides.json";
import { SF_BOX, inBox, resolveGuide } from "../guides";
import { SF_ZOOM_IN, cityHash, cityInView, hoodLabelsGeoJSON, hoodOf, hoodsGeoJSON, indexHoods, parseCityHash } from "../hoods";
import type { HoodsFile } from "../hoods";
import type { GuideData, ResolvedGuide, ResolvedItem } from "../guides";
import type { MapController, MichelinPoint } from "./map";
import { initSheet } from "./sheet";
import type { SheetCtl, Snap } from "./sheet";
import { $, $$, SF_VIEW, denseDismissed, dismissDense, esc, icon, isDesktop, loadFilters, loadPicks, loadSort, loadView, reducedMotion, saveFilters, savePicks, saveSort, saveView, setTheme, theme, toast } from "./store";
import type { Config, Place, Sort, View } from "./store";
import { AWARD_HEX, catOf, heartBtn, michelinPeekHtml, peekHtml, rowHtml, sheetHead, showsHeadHtml } from "./ui";

export interface App {
  cfg: Config; places: Place[]; byId: Map<string, Place>; filters: Filters; picks: string[]; shared: string[];
  user: { lng: number; lat: number; acc: number } | null; view: View; bounds: [number, number, number, number]; ctl: MapController | null;
  backendUp: boolean | null;
  focusPoint(lng: number, lat: number, zoom: number): void;
  focusPlace(p: Place): void;
  openSheet(id: string): void; closeSheet(): void; refresh(): void; showTab(t: "places" | "shows" | "picks"): void;
  addLive(places: Place[]): void; setBackend(up: boolean): void;
  /** Open San Francisco from a deep link: loads the neighborhoods, selects `hood` and flies there. (The layer otherwise shows by itself whenever the map is on San Francisco.) */
  /** Resolves once no San Francisco view change is pending (debounce timer or file load). For tests. */
  sfSettled(): Promise<void>;
  selectCity(opts?: { hood?: string | null; fit?: boolean }): Promise<void>;
  sheetPad(): { top?: number; bottom?: number; left?: number; right?: number };
}

const FEED_CHUNK = 40;
/** Non-critical notices (dense hint, offline pill) wait for the page to settle so they never compete with the first paint (LCP). */
let settled = false;
const settledP = new Promise<void>((r) => setTimeout(() => { settled = true; r(); }, 6000));
const whenSettled = (f: () => void): void => { if (settled) f(); else void settledP.then(f); };

export async function start(): Promise<void> {
  const cfg = JSON.parse($("#tb-config").textContent ?? "{}") as Config;
  const root = document.documentElement;
  const mq = matchMedia("(min-width: 900px)");
  const syncDevice = () => { root.classList.toggle("desktop", mq.matches); root.classList.toggle("phone", !mq.matches); };
  mq.addEventListener("change", () => { syncDevice(); layoutSheet(); });

  const app: App = {
    cfg, places: [], byId: new Map(), filters: loadFilters(), picks: loadPicks(), shared: [], user: null,
    view: loadView() ?? SF_VIEW, bounds: [-180, -85, 180, 85], ctl: null, backendUp: null,
    focusPoint: () => {}, focusPlace: () => {}, openSheet: () => {}, closeSheet: () => {}, refresh: () => {}, showTab: () => {}, addLive: () => {}, setBackend: () => {}, selectCity: async () => {}, sfSettled: async () => {}, sheetPad: () => ({}),
  };
  let sort: Sort = loadSort();
  let sheetCtl: SheetCtl | null = null;
  let feedLimit = FEED_CHUNK;
  let ordered: { p: Place; d: number }[] = [];
  let selected: { kind: "place"; id: string } | { kind: "mich"; m: MichelinPoint } | null = null;
  let nearby: Place[] = [];
  let peekOpen = false;
  let stopPulse: (() => void) | null = null;
  let mapFailed = false;
  let guide: ResolvedGuide | null = null;
  const guides: ResolvedGuide[] = [];
  // San Francisco neighborhoods: shown automatically while the map is on San Francisco; the file is fetched the first time it comes into view.
  const HOODS_URL = "/data/hoods/sf.json";
  let sfView = false, sfTimer = 0, hood: string | null = null, hoodsOpen = false, hoodGeo: [GeoJSON.FeatureCollection, GeoJSON.FeatureCollection] | null = null;
  let hoodFile: HoodsFile | null = null, hoodIdx = new Map<string, string>(), hoodLoad: Promise<boolean> | null = null;
  const edition = cfg.manifest.currentEdition;
  const picked = (id: string) => app.picks.includes(id) || app.shared.includes(id);
  const hearted = () => new Set([...app.picks, ...app.shared]);

  // ---------- data
  const geo = (await fetch(cfg.manifest.places).then((r) => r.json())) as { features: { geometry: { coordinates: [number, number] }; properties: Record<string, unknown> }[] };
  app.places = geo.features.map((f) => { const p = f.properties as Record<string, unknown>; return { id: String(p.id), n: String(p.n), c: String(p.c), s: p.s === "m" ? "m" : "o", l: (p.l as string[]) ?? [], note: String(p.note ?? ""), addr: String(p.addr ?? ""), maps: String(p.maps ?? ""), x: f.geometry.coordinates[0], y: f.geometry.coordinates[1], mich: p.mich ? String(p.mich) : undefined, ex: p.ex ? 1 : undefined, br: p.br ? String(p.br) : undefined } as Place; });
  app.byId = new Map(app.places.map((p) => [p.id, p]));
  // Area guides: resolved against the saved places once; guide-only pins are registered by id so hearts and picks work on them.
  const guideFiles = import.meta.glob("../../data/guide-*.json", { eager: true, import: "default" }) as Record<string, GuideData>;
  for (const row of guidesIndex.guides) {
    const data = guideFiles[`../../data/${row.file}`];
    if (!data) continue;
    const g = resolveGuide(data, app.places);
    for (const x of g.extras) app.byId.set(x.id, x as Place);
    guides.push(g);
  }
  const guideFromHash = /(?:^|[#&])guide=([a-z0-9-]+)/.exec(location.hash)?.[1];
  const hash = location.hash;
  if (/picks=/.test(hash)) {
    app.shared = cleanIds(decodePicks(hash)).filter((id) => app.byId.has(id));
    history.replaceState(null, "", location.pathname + location.search);
  }

  // ---------- derived lists
  const ctx = { currentEdition: edition };
  const inHoodNow = (p: Place): boolean => !!hoodFile && hoodOf(p.id, p.x, p.y, hoodIdx, hoodFile.hoods) === hood;
  const hooding = (): boolean => sfView && !!hood && !!hoodFile;
  const filtered = (): Place[] => (guide ? (guide.places as Place[]) : app.places.filter((p) => matches(p, app.filters, ctx) && (!hooding() || inHoodNow(p))));
  const origin = (): { x: number; y: number } => (app.user ? { x: app.user.lng, y: app.user.lat } : { x: app.view.lng, y: app.view.lat });
  const inBounds = (p: Place) => p.x >= app.bounds[0] && p.x <= app.bounds[2] && p.y >= app.bounds[1] && p.y <= app.bounds[3];

  function recompute(): void {
    const o = origin();
    const list = filtered().filter((p) => (app.ctl && !hooding() ? inBounds(p) : true)).map((p) => ({ p, d: distanceM(o.x, o.y, p.x, p.y) }));
    list.sort((a, b) => a.d - b.d);
    if (sort === "az") list.sort((a, b) => a.p.n.localeCompare(b.p.n));
    else if (sort === "mix") { const m = list.filter((r) => r.p.s === "m"), t = list.filter((r) => r.p.s !== "m"); const out: typeof list = []; for (let i = 0; i < Math.max(m.length, t.length); i++) { if (m[i]) out.push(m[i]!); if (t[i]) out.push(t[i]!); } list.splice(0, list.length, ...out); }
    ordered = list;
  }

  // ---------- rendering
  const body = $("#listBody");
  function renderFeed(reset = true): void {
    if (guide) { renderChips(); topH(); return; } // the guide view paints itself (paintGuide), so a pan never resets its scroll
    if (reset) feedLimit = FEED_CHUNK;
    const slice = ordered.slice(0, feedLimit);
    const distOn = !!app.ctl || true;
    const focusedGuide = (document.activeElement as HTMLElement | null)?.closest?.<HTMLElement>(".gcard")?.dataset.guide; // a re-render (map moved) must not drop focus from a guide card
    const focusedHood = (document.activeElement as HTMLElement | null)?.closest?.<HTMLElement>("[data-fk]")?.dataset.fk;
    body.innerHTML = ((hooding() ? hoodHeadHtml() : "") + sfSectionHtml(!hooding())) + (slice.length
      ? slice.map((r) => rowHtml(cfg, r.p, distOn ? r.d : null, picked(r.p.id), edition, app.filters.mine && app.filters.other)).join("") + (ordered.length > feedLimit ? `<div class="endnote" id="feedEnd">Showing ${feedLimit} of ${ordered.length}. Keep scrolling for more.</div>` : `<div class="endnote">That is everything in view.</div>`) + `<div class="hid"></div>`
      : hooding() ? `<div class="empty"><b>No places here yet.</b>None of the places that match your filters are in ${esc(hoodName())}.<button class="btn" data-act="clearF" type="button">Clear filters</button></div><div class="hid"></div>` : `<div class="empty"><b>Nothing here with these filters.</b>Zoom out, move the map, or clear a filter.<button class="btn" data-act="clearF" type="button">Clear filters</button></div><div class="hid"></div>`);
    if (focusedHood) body.querySelector<HTMLElement>(`[data-fk="${CSS.escape(focusedHood)}"]`)?.focus({ preventScroll: true });
    if (focusedGuide) body.querySelector<HTMLElement>(`.gcard[data-guide="${focusedGuide}"]`)?.focus({ preventScroll: true });
    const cnt = $("[data-cnt]");
    // One phrase everywhere: "N places in this area" once the map knows the area; before that, no number to contradict it.
    cnt.textContent = hooding() ? `${ordered.length.toLocaleString()} ${ordered.length === 1 ? "place" : "places"} in ${hoodName()}` : app.ctl ? `${ordered.length.toLocaleString()} ${ordered.length === 1 ? "place" : "places"} in this area` : mapFailed ? `${ordered.length.toLocaleString()} places` : "Places in this area";
    // Nearest is the default and needs no caption; only the other orders say what they do.
    const hello = $("#hello");
    hello.hidden = sort === "near";
    hello.textContent = sort === "az" ? "Places in view, A to Z." : sort === "mix" ? "My lists and Other lists, taking turns." : "";
    $("[data-sort]").textContent = sort === "near" ? "Nearest" : sort === "mix" ? "Mix" : "A-Z";
    const io = $("#feedEnd");
    if (io && "IntersectionObserver" in window) new IntersectionObserver((es, ob) => { if (es[0]?.isIntersecting) { ob.disconnect(); feedLimit += FEED_CHUNK; renderFeed(false); } }, { root: body.closest(".sheet") === null ? null : body, rootMargin: "200px" }).observe(io);
    $$("[data-fcount]").forEach((b) => { const n = activeCount(app.filters); b.textContent = String(n); b.hidden = n === 0; });
    renderChips();
    denseHint();
    topH();
  }

  // ---------- guides: part of the San Francisco section while the map is on the city, and the guide view itself
  const guidesHere = (): ResolvedGuide[] => guides.filter((g) => g.city === "San Francisco");
  function guideHtml(g: ResolvedGuide): string {
    const row = (r: ResolvedItem) => rowHtml(cfg, { ...(r.place as Place), note: r.note || (r.place as Place).note }, r.fromAnchorM, picked(r.place.id), edition, false);
    const a = g.anchor;
    return `<div class="ghead"><button class="gback" data-act="guideBack" type="button">${icon("u-chev-l")}Back to places</button><h2 tabindex="-1">${esc(g.title)}</h2><p class="gsub">${esc(g.subtitle)}</p>${a ? `<p class="ganchor">${icon("u-pin")}<span>Around <b>${esc(a.place.n)}</b>${a.note ? `, ${esc(a.note)}` : ""}</span></p>` : ""}</div>${g.groups.map((gr) => `<h3 class="gh">${esc(gr.title)}</h3>${gr.items.map(row).join("")}`).join("")}<div class="hid"></div>`;
  }
  function paintGuide(): void {
    if (!guide) return;
    body.innerHTML = guideHtml(guide);
    body.scrollTop = 0;
    const n = guide.groups.reduce((t, gr) => t + gr.items.length, 0);
    $("[data-cnt]").textContent = `${n} places in ${guide.title}`;
    $("#hello").hidden = true;
    $("#sheet").classList.add("guiding");
  }
  function openGuide(id: string, focus = true): void {
    const g = guides.find((x) => x.id === id);
    if (!g) return;
    guide = g; selected = null; showPeek();
    history.replaceState(null, "", `${location.pathname}${location.search}#guide=${g.id}`);
    paintGuide(); renderChips(); topH(); pushMap();
    // The list was replaced under the visitor's finger: move focus to the new view's title (the count above is a polite live region, so it is announced).
    if (focus) $<HTMLElement>(".ghead h2", body).focus({ preventScroll: true });
    if (g.bounds) app.ctl?.fitBounds(g.bounds, sheetPad());
  }
  function closeGuide(): void {
    if (!guide) return;
    const id = guide.id;
    guide = null; selected = null; showPeek();
    $("#sheet").classList.remove("guiding");
    guide = null; syncCityHash();
    recompute(); renderFeed(); pushMap(); pushHoods();
    // Back to where they were: the card that opened the guide .
    body.querySelector<HTMLElement>(`.gcard[data-guide="${id}"]`)?.focus({ preventScroll: true });
  }

  // ---------- San Francisco neighborhoods
  const hoodName = (): string => hoodFile?.hoods.find((h) => h.s === hood)?.n ?? "";
  const plural = (n: number): string => `${n.toLocaleString()} ${n === 1 ? "place" : "places"}`;
  /** Places per neighborhood among those matching the current filters (the same set the feed shows once one is chosen). */
  function hoodCounts(): Map<string, number> {
    const m = new Map<string, number>();
    if (!hoodFile) return m;
    for (const p of app.places) {
      if (!matches(p, app.filters, ctx)) continue;
      const s = hoodOf(p.id, p.x, p.y, hoodIdx, hoodFile.hoods);
      if (s) m.set(s, (m.get(s) ?? 0) + 1);
    }
    return m;
  }
  /** One stable "San Francisco" section at the top of the feed while the city is in view: its title never changes; only the counts inside do. */
  function sfSectionHtml(withList: boolean): string {
    if (!sfView) return "";
    const cards = guidesHere().map((g) => `<button class="gcard" data-act="guide" data-guide="${esc(g.id)}" type="button"><span class="ico g-sights">${icon("u-map")}</span><span class="rtx"><span class="rn">${esc(g.title)}</span><span class="rm">${esc(g.subtitle)}</span></span><span class="go">${icon("u-chev-r")}</span></button>`).join("");
    let list = "";
    if (withList && hoodFile) {
      const counts = hoodCounts();
      const rows = hoodFile.hoods.map((h) => `<li><button class="hrow" data-act="hood" data-hood="${h.s}" data-fk="h:${h.s}" type="button"><span class="rn">${esc(h.n)}</span><span class="hc">${counts.get(h.s) ?? 0}<span class="vh"> places</span></span>${icon("u-chev-r")}</button></li>`).join("");
      list = `<h3 class="hsh"><button class="htog" data-act="hoodsToggle" data-fk="htog" aria-expanded="${hoodsOpen}" aria-controls="hlist" type="button">Neighborhoods<span class="hn2">${hoodFile.hoods.length}</span>${icon("u-chev-r")}</button></h3><ul class="hlist" id="hlist"${hoodsOpen ? "" : " hidden"}>${rows}</ul>`;
    }
    return `<section class="gsec sfsec" aria-label="San Francisco"><h2 class="gh">San Francisco</h2>${cards}${list}</section>`;
  }
  function hoodHeadHtml(): string {
    return `<div class="hhead"><h2 id="hoodTitle" data-fk="hoodtitle" tabindex="-1">${esc(hoodName())} · ${plural(ordered.length)}</h2><button class="ibtn hx" data-act="hoodClear" aria-label="Clear ${esc(hoodName())}, show all of San Francisco" type="button">${icon("u-close")}</button></div>`;
  }
  const syncCityHash = (): void => { if (!guide) history.replaceState(null, "", location.pathname + location.search + cityHash(!!hood, hood)); };
  /** Push the layer and the highlight to the map (also on map ready, when a deep link beat the map). */
  function pushHoods(): void {
    if (!app.ctl) return;
    if (sfView && hoodGeo) app.ctl.setHoods(hoodGeo[0], hoodGeo[1]); else app.ctl.setHoods(null);
    app.ctl.setHood(hooding() ? hood : null);
  }
  function fitHood(): void {
    if (!app.ctl || !hoodFile) return;
    const b = hooding() ? hoodFile.hoods.find((h) => h.s === hood)?.b : undefined;
    // Whole city: fly to a fixed city view (fitting the union would include the Farallon Islands far out at sea, and a tall sheet could zoom out past where the layer shows).
    if (b) app.ctl.fitBounds(b as [number, number, number, number], sheetPad()); else app.ctl.flyTo(-122.4394, 37.7600, 11.8, sheetPad());
  }
  /** The file is fetched the first time San Francisco comes into view and kept. */
  function loadHoods(): Promise<boolean> {
    return (hoodLoad ??= fetch(HOODS_URL).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))).then((f: HoodsFile) => { hoodFile = f; hoodIdx = indexHoods(f); hoodGeo = [hoodsGeoJSON(f.hoods), hoodLabelsGeoJSON(f.hoods)]; return true; }).catch(() => { hoodLoad = null; return false; }));
  }
  let pendingFit = false;
  /** Is the map showing San Francisco? Before the file is here, a bounding box stands in for the city shape. */
  const sfWant = (): boolean => {
    const { lng, lat, zoom } = app.view;
    return hoodFile ? cityInView(lng, lat, zoom, hoodFile.hoods, sfView) : zoom >= SF_ZOOM_IN && inBox(lng, lat, SF_BOX);
  };
  let sfBusy = 0;
  async function syncSf(): Promise<void> {
    sfBusy++;
    try {
      if (pendingFit) return;
      if (sfWant() && !hoodFile && !(await loadHoods())) return;
      const want = sfWant();
      if (want === sfView) return;
      sfView = want;
      if (!want) hood = null;
      syncCityHash(); pushHoods(); pushMap(); recompute(); renderFeed();
    } finally { sfBusy--; }
  }
  app.sfSettled = () => new Promise<void>((res) => { const t = (): void => { if (sfTimer || sfBusy) window.setTimeout(t, 20); else res(); }; t(); });
  /** Moves settle for 300 ms before the layer and section follow, so a pan along the border does not flicker them. */
  const syncSfSoon = (): void => { window.clearTimeout(sfTimer); sfTimer = window.setTimeout(() => { sfTimer = 0; void syncSf(); }, 300); };
  app.selectCity = async (opts = {}) => {
    if (!(await loadHoods()) || !hoodFile) { toast("Could not load the San Francisco neighborhoods"); return; }
    sfView = true;
    hood = opts.hood && hoodFile.hoods.some((h) => h.s === opts.hood) ? opts.hood : null;
    syncCityHash(); pushHoods(); pushMap(); recompute(); renderFeed();
    if (opts.fit) { if (app.ctl) fitHood(); else pendingFit = true; }
  };
  function selectHood(slug: string | null, focus: boolean, fromMap = false): void {
    const prev = hood;
    if (!sfView || !hoodFile || slug === hood || (slug && !hoodFile.hoods.some((h) => h.s === slug))) return;
    hood = slug; selected = null; showPeek();
    syncCityHash(); pushHoods(); pushMap(); recompute(); renderFeed(); fitHood();
    if (fromMap && !isDesktop() && sheetCtl?.current() === "peek") sheetCtl.snap("half");
    if (!focus) return;
    if (hood) { body.scrollTop = 0; $<HTMLElement>("#hoodTitle", body)?.focus({ preventScroll: true }); }
    else if (prev) body.querySelector<HTMLElement>(`[data-fk="h:${prev}"]`)?.focus();
  }

  function renderChips(): void {
    for (const q of QUICK) { const el = $<HTMLButtonElement>(`[data-chip="${q.id}"]`); el?.setAttribute("aria-pressed", String(q.cats.every((c) => app.filters.cats.includes(c)))); }
    const f = app.filters;
    const n = activeCount(f);
    // The clear button always has its slot (hidden when nothing is active), so toggling a chip never moves the row.
    $("#qr1").innerHTML = `<button class="chip clr" data-act="clearF" aria-label="${n ? `Clear ${n} active filters` : "No filters to clear"}" type="button"${n ? "" : " disabled"}>${icon("u-close")}</button><div class="srcseg" role="group" aria-label="Sources"><button data-act="src" data-src="mine" aria-pressed="${f.mine}" type="button">${icon("u-pin")}My lists</button><button data-act="src" data-src="other" aria-pressed="${f.other}" type="button">${icon("c-other")}Other lists</button><button data-act="src" data-src="mich" data-michelin aria-pressed="${f.michelinLayer}" type="button">${icon("u-award")}Michelin</button></div>${cfg.manifest.hasBeen ? `<button class="chip q-been" data-act="been" aria-pressed="${f.hideBeen}" type="button">${icon("u-eye-off")}Hide been</button>` : ""}`;
    for (const k of ["star", "bib"] as AwardKind[]) $("#qr2").querySelector(`[data-mich="${k}"]`)?.setAttribute("aria-pressed", String(f.mich.includes(k)));
  }
  // Michelin chips live at the end of the scrolling row.
  $("#qr2").insertAdjacentHTML("beforeend", `<button class="chip g-mich" data-act="mich" data-mich="star" aria-pressed="false" type="button"><span class="ico sm ringico" style="--rc:var(--michelin)">${icon("u-award")}</span>Stars</button><button class="chip g-mich" data-act="mich" data-mich="bib" aria-pressed="false" type="button"><span class="ico sm ringico" style="--rc:var(--aw-bib)">${icon("u-award")}</span>Bib Gourmand</button>`);

  // ---------- notices: one slot, one at a time. Offline comes first and gives way after a few seconds; the dense hint waits behind it.
  type Notice = "offline" | "dense";
  const NOTICES: Notice[] = ["offline", "dense"];
  const NOTICE_MS = 8000;
  const wants: Record<Notice, boolean> = { offline: false, dense: false };
  const retired = new Set<Notice>();
  let noticeNow: Notice | null = null, noticeTimer = 0;
  function syncNotices(): void {
    const next = NOTICES.find((n) => wants[n] && !retired.has(n)) ?? null;
    if (next === noticeNow) return;
    noticeNow = next;
    for (const n of NOTICES) $(`#${n}`).classList.toggle("on", n === next);
    window.clearTimeout(noticeTimer);
    if (next === "offline") noticeTimer = window.setTimeout(() => { retired.add("offline"); syncNotices(); }, NOTICE_MS);
  }
  const retire = (n: Notice): void => { retired.add(n); syncNotices(); };
  /** The dense hint is a nudge after the visitor pans or zooms, never on first load. */
  let userMoved = false;
  function denseHint(): void {
    wants.dense = userMoved && !denseDismissed() && app.view.zoom < 14 && app.view.zoom > 9 && ordered.length > 250;
    syncNotices();
  }

  function pushMap(): void {
    if (!app.ctl) return;
    app.ctl.setPlaces(filtered(), hearted());
    app.ctl.setMichelin(app.filters.michelinLayer, app.filters.mich, !app.filters.anyYear, edition);
  }
  function pills(): void {
    const n = app.picks.length;
    $$("[data-picks-pill]").forEach((p) => { if (p.textContent !== String(n)) { p.textContent = String(n); p.classList.toggle("on", n > 0); const c = p.closest(".counter") ?? p; c.classList.remove("bump"); void (c as HTMLElement).offsetWidth; c.classList.add("bump"); } });
  }
  app.refresh = () => { saveFilters(app.filters); recompute(); renderFeed(); pushMap(); pills(); };

  // ---------- layout: sheet, panel padding
  const sheet = $("#sheet");
  function sheetPad(): { top?: number; bottom?: number; left?: number; right?: number } {
    if (isDesktop()) return { left: 440 };
    return { bottom: sheetCtl && sheetCtl.current() !== "full" ? Math.min(sheetCtl.visible(), innerHeight * 0.5) : 0, top: 130 };
  }
  app.sheetPad = sheetPad;
  function layoutSheet(): void {
    if (isDesktop()) { sheet.style.transform = ""; sheet.classList.remove("full"); root.classList.remove("fullmode"); app.ctl?.setPad(sheetPad()); return; }
    sheetCtl ??= initSheet(sheet, { handles: [$("#grab"), $(".shead", sheet), $(".crow", sheet), $("#hello")], list: $("#listBody") }, (s: Snap) => { $$("[data-seg]").forEach((b) => b.setAttribute("aria-pressed", String((b.dataset.seg === "list") === (s === "full")))); app.ctl?.setPad(sheetPad()); });
    sheetCtl.snap(sheetCtl.current(), false);
  }
  const topH = () => { const t = $("#top"); const h = Math.round(t.getBoundingClientRect().height); document.documentElement.style.setProperty("--topH", `${h}px`); };

  // ---------- peek
  const peek = $("#peek"), track = $("#pkTrack");
  function showPeek(): void {
    if (!selected) { peek.classList.remove("on"); peek.setAttribute("aria-hidden", "true"); app.ctl?.select(null); return; }
    if (selected.kind === "place") {
      const p = app.byId.get(selected.id)!;
      const o = origin();
      const idx = nearby.findIndex((x) => x.id === p.id);
      track.innerHTML = peekHtml(cfg, p, distanceM(o.x, o.y, p.x, p.y), picked(p.id), edition, idx, nearby.length, peekOpen);
      app.ctl?.select(p.id);
    }
    peek.classList.add("on"); peek.setAttribute("aria-hidden", "false");
  }
  function setNearby(p: Place): void {
    nearby = filtered().map((q) => ({ q, d: distanceM(p.x, p.y, q.x, q.y) })).sort((a, b) => a.d - b.d).slice(0, 8).map((r) => r.q);
    if (!nearby.some((q) => q.id === p.id)) nearby.unshift(p);
    else { nearby = [p, ...nearby.filter((q) => q.id !== p.id)]; }
  }
  app.focusPlace = (p) => {
    selected = { kind: "place", id: p.id }; peekOpen = false; setNearby(p); showPeek();
    sheetCtl?.snap("peek");
    app.ctl?.flyTo(p.x, p.y, Math.max(app.view.zoom, 15), sheetPad());
  };
  app.focusPoint = (lng, lat, zoom) => app.ctl?.flyTo(lng, lat, zoom, sheetPad());
  async function showMichelin(m: MichelinPoint): Promise<void> {
    selected = { kind: "mich", m }; sheetCtl?.snap("peek");
    track.innerHTML = michelinPeekHtml(m.name || "Michelin restaurant", null, "", "", "");
    peek.classList.add("on"); peek.setAttribute("aria-hidden", "false");
    app.ctl?.flyTo(m.x, m.y, Math.max(app.view.zoom, 13.5), sheetPad());
    try {
      const d = (await fetch(`/michelin/d/${m.id.slice(0, 2)}.json`).then((r) => r.json())) as Record<string, { n: string; c: string; k: string; a: string; u: string }>;
      const r = d[m.id];
      if (r && selected?.kind === "mich" && selected.m.id === m.id) {
        const best = parseAwards(r.a).reduce<AwardCode | null>((a, b) => (!a || ({ S3: 6, S2: 5, S1: 4, B: 3, G: 2, L: 1 } as Record<string, number>)[b.code]! > ({ S3: 6, S2: 5, S1: 4, B: 3, G: 2, L: 1 } as Record<string, number>)[a]! ? b.code : a), null);
        track.innerHTML = michelinPeekHtml(r.n, best, [r.c, r.k].filter(Boolean).join(", "), r.a, r.u);
      }
    } catch { /* details are optional */ }
  }
  function closePeek(): void { selected = null; showPeek(); }
  window.addEventListener("tb:michelin", (e) => void showMichelin((e as CustomEvent<MichelinPoint>).detail));

  // ---------- modal sheets
  let openId: string | null = null, opener: HTMLElement | null = null;
  const msheets = ["filtersSheet", "picksSheet", "legendSheet", "weatherSheet"];
  app.openSheet = (id: string) => {
    if (openId) closeSheetNow(false);
    opener = document.activeElement as HTMLElement | null;
    openId = id;
    renderSheet(id);
    const el = $(`#${id}`);
    el.classList.add("on"); el.setAttribute("aria-hidden", "false"); $("#scrim").classList.add("on");
    el.focus({ preventScroll: true });
  };
  function closeSheetNow(restore = true): void {
    if (!openId) return;
    const el = $(`#${openId}`);
    el.classList.remove("on"); el.setAttribute("aria-hidden", "true"); $("#scrim").classList.remove("on");
    openId = null;
    if (restore) opener?.focus?.({ preventScroll: true });
  }
  app.closeSheet = () => closeSheetNow();
  function renderSheet(id: string): void {
    if (id === "filtersSheet") $("#filtersHost").innerHTML = filtersHtml();
    else if (id === "picksSheet") $("#picksHost").innerHTML = picksHtml();
    else if (id === "legendSheet") $("#legendHost").innerHTML = legendHtml();
  }
  const rerenderOpen = () => { if (openId) { const sc = $(`#${openId} .fbody, #${openId} .pkbody`)?.scrollTop ?? 0; renderSheet(openId); const b = $(`#${openId} .fbody, #${openId} .pkbody`); if (b) b.scrollTop = sc; } };

  function filtersHtml(): string {
    const f = app.filters, g = cfg.categories.groups;
    const chip = (c: string, on: boolean, group: string, ic: string, label: string) => `<button class="chip" data-act="cat" data-cat="${c}" aria-pressed="${on}" type="button"><span class="ico sm g-${group}">${icon(ic)}</span>${esc(label)}</button>`;
    const groupsHtml = g.map((gr) => { const cs = cfg.categories.categories.filter((c) => c.group === gr.id); const all = cs.every((c) => f.cats.includes(c.id)); return `<div class="lgh"><span>${esc(gr.label)}</span><button class="link" data-act="grp" data-grp="${gr.id}" type="button">${all ? "Clear group" : "Select group"}</button></div><div class="cw">${cs.map((c) => chip(c.id, f.cats.includes(c.id), c.group, c.icon, c.label)).join("")}</div>`; }).join("");
    const lists = (src: "m" | "o") => cfg.manifest.lists.filter((l) => l.source === src).map((l) => { const cat = cfg.categories.categories.find((c) => c.id === l.id); return `<label class="lrow"><input type="checkbox" data-act="list" data-list="${l.id}" ${f.offLists.includes(l.id) ? "" : "checked"} /><span class="cb">${icon("u-check")}</span>${cat ? `<span class="g-${cat.group}">${icon(cat.icon, "k")}</span>` : `<span class="g-other">${icon("c-other", "k")}</span>`}<span class="nm">${esc(l.name)}</span><em>${l.count}</em></label>`; }).join("");
    const kinds: [AwardKind, string][] = [["star", "Stars"], ["bib", "Bib Gourmand"], ["green", "Green Star"], ["sel", "Selected"]];
    const regions: [string, string][] = [...METROS.map((m) => [m.id, m.name] as [string, string]), ["other", "Elsewhere"]];
    const n = filtered().length;
    return `${sheetHead("Filters", `<button class="link" data-act="clearF" type="button">Clear</button>`)}<div class="fbody">
<h3>Show</h3><div class="tri"><button data-act="src" data-src="mine" aria-pressed="${f.mine}" type="button">${icon("u-pin")}My lists</button><button data-act="src" data-src="other" aria-pressed="${f.other}" type="button">${icon("c-other")}Other lists</button><button data-act="src" data-src="mich" aria-pressed="${f.michelinLayer}" type="button">${icon("u-award")}Michelin</button></div>
<p class="hint">Michelin adds every Michelin restaurant worldwide (2022 to ${edition}) as its own layer on the map. Other lists: saved by other people.</p>
<h3>Michelin distinctions</h3><div class="cw">${kinds.map(([k, l]) => `<button class="chip g-mich" data-act="mich" data-mich="${k}" aria-pressed="${f.mich.includes(k)}" type="button"><span class="ico sm ringico" style="--rc:var(${AWARD_HEX[k]})">${icon("u-award")}</span>${l}</button>`).join("")}</div>
<label class="sw"><span class="nm">Any year (2022 to ${edition})<small class="hint2">Off: only the ${edition} edition</small></span><input type="checkbox" data-act="anyyear" ${f.anyYear ? "checked" : ""} /><span class="tg"></span></label>
<h3>Region</h3><div class="cw">${regions.map(([id, l]) => `<button class="chip" data-act="region" data-region="${id}" aria-pressed="${f.regions.includes(id)}" type="button">${esc(l)}</button>`).join("")}</div>
<h3>Categories</h3>${groupsHtml}
<h3>My lists</h3>${lists("m")}<h3>Other lists</h3>${lists("o")}
${cfg.manifest.hasBeen ? `<label class="sw"><span class="nm">Hide places I have been</span><input type="checkbox" data-act="been" ${f.hideBeen ? "checked" : ""} /><span class="tg"></span></label>` : ""}
<h3>Appearance</h3><label class="sw"><span class="nm">Light theme</span><input type="checkbox" data-act="theme" ${theme() === "light" ? "checked" : ""} /><span class="tg"></span></label></div>
<div class="ffoot"><button class="cta" data-act="closeSheet" type="button">Show ${n.toLocaleString()} places</button></div>`;
  }
  function picksHtml(): string {
    const mine = app.picks.map((id) => app.byId.get(id)).filter(Boolean) as Place[];
    const sh = app.shared.map((id) => app.byId.get(id)).filter((p): p is Place => !!p && !app.picks.includes(p.id));
    const row = (p: Place) => { const cat = catOf(cfg, p.c); return `<div class="pkrow" data-id="${esc(p.id)}"><button class="rmain" data-act="open" data-id="${esc(p.id)}" type="button"><span class="ico g-${cat.group}">${icon(cat.icon)}</span><span class="rtx"><span class="rn">${esc(p.n)}</span><span class="rm">${esc([cat.label, cityOf(p.addr)].filter(Boolean).join(" · "))}</span></span></button>${heartBtn(p, picked(p.id))}</div>`; };
    const empty = `<div class="pkempty"><span class="big">${icon("u-heart")}</span><b>No picks yet</b>Tap the heart on any place to keep it here. Picks stay in this browser until you send them.</div>`;
    return `${sheetHead(`Your picks${mine.length ? ` (${mine.length})` : ""}`)}<div class="pkbody">${sh.length ? `<h3 class="shared-h">Shared with you (${sh.length})</h3>${sh.map(row).join("")}<div class="pkfoot"><button class="btn" data-act="saveShared" type="button">${icon("u-heart")}Save these to my picks</button></div>` : ""}${mine.length ? mine.map(row).join("") : sh.length ? "" : empty}</div>${mine.length ? `<div class="pkfoot"><button class="cta" data-act="sharePicks" type="button">${icon("u-share")}Send me your picks</button><button class="btn" data-act="copyPicks" type="button">${icon("u-copy")}Copy as text</button></div>` : ""}`;
  }
  /** Sun/moon toggle for phones, where the top bar is full (the launcher sits there); desktop has its own at the top right. */
  const themeLabel = (t: "light" | "dark"): string => (t === "light" ? "Switch to dark theme" : "Switch to light theme");
  const themeBtnHtml = (): string => `<button class="ibtn themeb" data-act="theme" data-themebtn aria-label="${themeLabel(theme())}" type="button">${icon(theme() === "light" ? "u-moon" : "u-sun")}</button>`;
  function legendHtml(): string {
    const gs = cfg.categories.groups.map((g) => `<h3 class="lgh2">${esc(g.label)}</h3>${cfg.categories.categories.filter((c) => c.group === g.id).map((c) => `<div class="it"><span class="disc g-${g.id}">${icon(c.icon)}</span>${esc(c.label)}</div>`).join("")}`).join("");
    const aw = cfg.categories.awards.map((a) => `<div class="it"><span class="disc ring" style="--rc:var(${AWARD_HEX[a.id]})">${icon("u-award")}</span>${esc(a.label)}</div>`).join("");
    return `${sheetHead("Key", themeBtnHtml())}<div class="lg2"><h3 class="lgh2">Pins</h3><div class="it"><span class="disc g-other">${icon("u-heart")}</span>Hearted pins wear a rose heart</div><div class="it"><span class="disc dsm g-other">${icon("c-other")}</span>Dots when zoomed out, icons up close</div>${gs}<h3 class="lgh2">Michelin layer</h3>${aw}</div>`;
  }

  // ---------- picks
  function togglePick(id: string, btn?: HTMLElement): void {
    const was = app.picks.includes(id);
    if (!was && app.shared.includes(id)) app.shared = app.shared.filter((x) => x !== id);
    app.picks = was ? app.picks.filter((x) => x !== id) : [...app.picks, id];
    savePicks(app.picks);
    if (btn && !reducedMotion()) { btn.classList.remove("pop", "unpop"); void btn.offsetWidth; btn.classList.add(was ? "unpop" : "pop"); }
    $$(`[data-act="heart"][data-id="${CSS.escape(id)}"]`).forEach((b) => { b.setAttribute("aria-pressed", String(!was)); const p = app.byId.get(id); if (p) b.setAttribute("aria-label", `${was ? "Save" : "Remove"} ${p.n} ${was ? "to" : "from"} my picks`); if (b.classList.contains("hbtn")) b.lastChild && ((b.childNodes[1] as Text).textContent = was ? "Add to picks" : "In my picks"); });
    pills();
    app.ctl?.setPlaces(filtered(), hearted());
    if (openId === "picksSheet") window.setTimeout(rerenderOpen, reducedMotion() ? 0 : 260);
  }
  const link = () => shareUrl(location.origin, app.picks);
  const picksRows = () => app.picks.flatMap((id) => { const p = app.byId.get(id); return p ? [{ name: p.n, category: catOf(cfg, p.c).label, area: cityOf(p.addr), maps: p.maps }] : []; });

  // ---------- locate me (only on tap; the position stays in memory)
  function locate(): void {
    const btn = $("#locateBtn");
    if (app.user) { app.ctl?.flyTo(app.user.lng, app.user.lat, Math.max(app.view.zoom, 14.5), sheetPad()); return; }
    if (!("geolocation" in navigator)) { locCard("off", "Location is not available", "This browser cannot share a position. Search and panning still work."); return; }
    btn.classList.add("busy"); btn.setAttribute("aria-busy", "true");
    navigator.geolocation.getCurrentPosition((pos) => {
      btn.classList.remove("busy"); btn.removeAttribute("aria-busy"); btn.classList.add("on");
      app.user = { lng: pos.coords.longitude, lat: pos.coords.latitude, acc: pos.coords.accuracy };
      stopPulse?.(); stopPulse = app.ctl?.setUser(app.user.lng, app.user.lat, app.user.acc) ?? null;
      app.ctl?.flyTo(app.user.lng, app.user.lat, 14.5, sheetPad());
      sort = "near"; recompute(); renderFeed();
      toast("Sorted by distance from you");
    }, (err) => {
      btn.classList.remove("busy"); btn.removeAttribute("aria-busy");
      locCard("off", err.code === 1 ? "Location is off" : "Could not find you", err.code === 1 ? "No problem. Search a city or ZIP, or pan the map. Your browser's site settings can turn location on later." : "Try again in a moment, or search for a city or ZIP.");
    }, { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 });
  }
  function locCard(kind: "off", title: string, text: string): void {
    const c = $("#loccard");
    c.innerHTML = `<span class="lc-i ${kind}">${icon("u-locate")}</span><div class="lc-t"><b>${esc(title)}</b>${esc(text)}</div><button class="ibtn lc-x" data-act="locX" aria-label="Dismiss" type="button">${icon("u-close")}</button>`;
    c.classList.add("on");
  }

  // ---------- tabs
  let tab: "places" | "shows" | "picks" = "places", showsOpener: HTMLElement | null = null;
  app.showTab = (t) => {
    if (t === "picks") { app.openSheet("picksSheet"); return; }
    tab = t;
    const shows = $("#shows"), opening = t === "shows" && !shows.classList.contains("on"), leaving = t !== "shows" && shows.contains(document.activeElement);
    if (opening) showsOpener = document.activeElement as HTMLElement | null;
    shows.classList.toggle("on", t === "shows"); shows.setAttribute("aria-hidden", String(t !== "shows"));
    $$("#bar [data-tab]").forEach((b) => b.setAttribute("aria-current", String(b.dataset.tab === t)));
    if (t === "shows") window.dispatchEvent(new CustomEvent("tb:shows"));
    if (opening) ($("[data-tab=places]", shows) ?? shows).focus({ preventScroll: true });   // still empty right after the page load: the first draw moves it on
    else if (leaving) showsOpener?.focus({ preventScroll: true });   // the page is hidden now, with whatever had the focus
  };
  function showsFailed(): void {
    const shows = $("#shows"), focused = shows.contains(document.activeElement);
    shows.innerHTML = `${showsHeadHtml()}<div class="shows"><div class="empty" role="status"><b>Couldn't load shows.</b>Reload the page to try again.</div></div>`;
    if (focused) $("[data-tab=places]", shows).focus({ preventScroll: true });
  }
  app.addLive = (list) => {
    for (const p of list) { if (app.byId.has(p.id)) continue; app.places.push(p); app.byId.set(p.id, p); }
    app.refresh();
  };
  app.setBackend = (up) => {
    app.backendUp = up;
    if (up) retired.delete("offline");
    whenSettled(() => { wants.offline = app.backendUp === false; syncNotices(); });
    app.ctl?.setHome(up);
  };

  // ---------- events
  document.addEventListener("click", (e) => {
    const t = (e.target as Element).closest<HTMLElement>("[data-act]");
    if (!t) { if (!(e.target as Element).closest(".sortmenu, .sortb")) closeSort(); return; }
    const act = t.dataset.act!, id = t.dataset.id ?? "";
    switch (act) {
      case "hood": selectHood(t.dataset.hood ?? null, true); break;
      case "hoodClear": selectHood(null, true); break;
      case "hoodsToggle": hoodsOpen = !hoodsOpen; t.setAttribute("aria-expanded", String(hoodsOpen)); body.querySelector<HTMLElement>("#hlist")?.toggleAttribute("hidden", !hoodsOpen); break;
      case "guide": openGuide(t.dataset.guide ?? ""); break;
      case "guideBack": closeGuide(); break;
      case "open": { const p = app.byId.get(id); if (p) { if (openId) closeSheetNow(false); app.focusPlace(p); } break; }
      case "heart": togglePick(id, t); break;
      case "src": { const k = t.dataset.src; if (k === "mine") app.filters.mine = !app.filters.mine; else if (k === "other") app.filters.other = !app.filters.other; else app.filters.michelinLayer = !app.filters.michelinLayer; app.refresh(); rerenderOpen(); break; }
      case "quick": { const q = QUICK.find((x) => x.id === t.dataset.chip); if (q) { const on = q.cats.every((c) => app.filters.cats.includes(c)); app.filters.cats = on ? app.filters.cats.filter((c) => !q.cats.includes(c)) : [...new Set([...app.filters.cats, ...q.cats])]; app.refresh(); rerenderOpen(); } break; }
      case "cat": app.filters.cats = toggleCats(app.filters.cats, [t.dataset.cat!]); app.refresh(); rerenderOpen(); break;
      case "grp": { const ids = cfg.categories.categories.filter((c) => c.group === t.dataset.grp).map((c) => c.id); app.filters.cats = toggleCats(app.filters.cats, ids); app.refresh(); rerenderOpen(); break; }
      case "mich": app.filters.mich = toggleIn(app.filters.mich, t.dataset.mich as AwardKind); app.refresh(); rerenderOpen(); break;
      case "region": app.filters.regions = toggleIn(app.filters.regions, t.dataset.region!); app.refresh(); rerenderOpen(); break;
      case "been": app.filters.hideBeen = !app.filters.hideBeen; app.refresh(); rerenderOpen(); break;
      case "clearF": app.filters = defaultFilters(); app.refresh(); rerenderOpen(); break;
      case "openF": app.openSheet("filtersSheet"); break;
      case "key": app.openSheet("legendSheet"); break;
      case "weather": app.openSheet("weatherSheet"); break;
      case "closeSheet": closeSheetNow(); break;
      case "tab": app.showTab(t.dataset.tab as "places" | "shows" | "picks"); break;
      case "theme": { const next = theme() === "light" ? "dark" : "light"; setTheme(next); break; }
      case "locate": locate(); break;
      case "zoomIn": case "zoomOut": userMoved = true; if (act === "zoomIn") app.ctl?.map.zoomIn(); else app.ctl?.map.zoomOut(); break;
      case "locX": $("#loccard").classList.remove("on"); break;
      case "offX": retire("offline"); break;
      case "dense": sheetCtl?.snap("peek"); app.ctl?.map.zoomIn(); break;
      case "denseX": dismissDense(); wants.dense = false; retire("dense"); break;
      case "peekX": closePeek(); break;
      case "peekMore": peekOpen = !peekOpen; showPeek(); break;
      case "peekPrev": case "peekNext": { if (selected?.kind !== "place") break; const i = nearby.findIndex((q) => q.id === (selected as { id: string }).id) + (act === "peekNext" ? 1 : -1); const p = nearby[i]; if (p) { selected = { kind: "place", id: p.id }; showPeek(); app.ctl?.flyTo(p.x, p.y, Math.max(app.view.zoom, 15), sheetPad()); } break; }
      case "seg": sheetCtl?.snap(t.dataset.seg === "list" ? "full" : "half"); break;
      case "sort": { const m = $("#sortmenu"); const on = !m.classList.contains("on"); m.classList.toggle("on", on); t.setAttribute("aria-expanded", String(on)); if (on) m.innerHTML = ([["near", "Nearest"], ["mix", "Mix of my lists and others"], ["az", "A to Z"]] as [Sort, string][]).map(([k, l]) => `<button role="menuitemradio" aria-checked="${sort === k}" data-act="sortSet" data-sort-key="${k}" type="button">${l}${icon("u-check")}</button>`).join(""); break; }
      case "sortSet": sort = t.dataset.sortKey as Sort; saveSort(sort); closeSort(true); recompute(); renderFeed(); break;
      case "sharePicks": { const url = link(); const text = "My picks from Little Travel Book"; if (navigator.share) navigator.share({ title: text, text, url }).catch(() => {}); else navigator.clipboard?.writeText(url).then(() => toast("Link copied. Send it along."), () => toast("Could not copy the link")); break; }
      case "copyPicks": navigator.clipboard?.writeText(picksText(picksRows(), link())).then(() => toast("Copied as text"), () => toast("Could not copy")); break;
      case "saveShared": app.picks = cleanIds([...app.picks, ...app.shared]); app.shared = []; savePicks(app.picks); pills(); app.ctl?.setPlaces(filtered(), hearted()); rerenderOpen(); toast("Saved to your picks"); break;
      case "xq": { const q = $<HTMLInputElement>("#q"); q.value = ""; q.dispatchEvent(new Event("input")); q.focus(); break; }
    }
  });
  /** `back`: return focus to the button; the menu that had it is hidden now. Not after a tap elsewhere. */
  function closeSort(back = false): void {
    const button = $<HTMLElement>("[data-act=sort]");
    $("#sortmenu").classList.remove("on"); button.setAttribute("aria-expanded", "false");
    if (back) button.focus({ preventScroll: true });
  }
  document.addEventListener("change", (e) => {
    const t = e.target as HTMLInputElement; const act = t.dataset?.act;
    if (act === "list") { app.filters.offLists = t.checked ? app.filters.offLists.filter((x) => x !== t.dataset.list) : [...app.filters.offLists, t.dataset.list!]; app.refresh(); }
    else if (act === "anyyear") { app.filters.anyYear = t.checked; app.refresh(); }
    else if (act === "been") { app.filters.hideBeen = t.checked; app.refresh(); }
    else if (act === "theme") setTheme(t.checked ? "light" : "dark");
  });
  $("#scrim").addEventListener("click", () => closeSheetNow());
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (openId) { closeSheetNow(); return; }
      if ($("#sortmenu").classList.contains("on")) { closeSort(true); return; }
      if ($("#shows").classList.contains("on")) { app.showTab("places"); return; }
      if (selected) closePeek();
    }
    if (e.key === "Tab" && openId) { // keep focus inside the open sheet
      const els = $$<HTMLElement>("button, a[href], input, [tabindex='0']", $(`#${openId}`)).filter((x) => x.offsetParent !== null);
      if (!els.length) return;
      const first = els[0]!, last = els.at(-1)!;
      if (e.shiftKey && (document.activeElement === first || document.activeElement === $(`#${openId}`))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });
  $("#grab").addEventListener("keydown", (e) => { if ((e as KeyboardEvent).key === "Enter" || (e as KeyboardEvent).key === " ") { e.preventDefault(); const c = sheetCtl?.current(); sheetCtl?.snap(c === "peek" ? "half" : c === "half" ? "full" : "peek"); } });
  document.addEventListener("tb:theme", (e) => {
    const t = (e as CustomEvent<"light" | "dark">).detail;
    for (const b of $$("#themeBtn, [data-themebtn]")) { b.setAttribute("aria-label", themeLabel(t)); b.innerHTML = icon(t === "light" ? "u-moon" : "u-sun"); }
    app.ctl?.setTheme(t);
  });
  { const t = theme(); const b = $("#themeBtn"); b.setAttribute("aria-label", t === "light" ? "Switch to dark theme" : "Switch to light theme"); b.innerHTML = icon(t === "light" ? "u-moon" : "u-sun"); }

  // ---------- first paint: feed from the static shell, then the map
  syncDevice(); topH(); layoutSheet();
  addEventListener("resize", topH);
  recompute(); renderFeed(); pills();
  if (guideFromHash) openGuide(guideFromHash, false);
  else { const ch = parseCityHash(hash); if (ch.city) void app.selectCity({ hood: ch.hood, fit: true }); else void syncSf(); }
  if (app.shared.length) { toast(`${app.shared.length} picks shared with you. Open Picks to see them.`); }

  const mapEl = $("#map");
  const boot = async () => {
    try {
      const { createMap } = await import("./map");
      const ctl = await createMap(mapEl, cfg, app.view, theme(), {
        onMove: (v, b) => { app.view = v; app.bounds = b; saveView(v); recompute(); renderFeed(); syncSfSoon(); window.dispatchEvent(new CustomEvent("tb:move")); },
        onPlace: (id) => { const p = app.byId.get(id); if (p) { selected = { kind: "place", id }; peekOpen = false; setNearby(p); showPeek(); sheetCtl?.snap("peek"); } },
        onMichelin: (m) => void showMichelin(m),
        onHood: (slug) => selectHood(slug, true, true),
        onBackground: () => { if (selected) closePeek(); closeSort(); if (!isDesktop() && sheetCtl?.current() === "half") sheetCtl.snap("peek"); },
        onHomeFailing: () => app.setBackend(false),
        onUserMove: () => { userMoved = true; },
        onReady: () => { app.ctl!.setPad(sheetPad()); pushMap(); pushHoods(); if (pendingFit) { pendingFit = false; fitHood(); } else syncSfSoon(); if (guide?.bounds) app.ctl!.fitBounds(guide.bounds, sheetPad()); const b = app.ctl!.bounds(); app.bounds = b; recompute(); renderFeed(); window.dispatchEvent(new CustomEvent("tb:mapready")); },
      });
      app.ctl = ctl;
      window.dispatchEvent(new CustomEvent("tb:map"));
    } catch (err) {
      console.warn("map unavailable", err);
      mapFailed = true; renderFeed();
      $("#mapnote").hidden = false;
      sheetCtl?.snap("full", false);
    }
  };
  (window as unknown as { requestIdleCallback?: (f: () => void) => void }).requestIdleCallback ? (window as unknown as { requestIdleCallback: (f: () => void) => void }).requestIdleCallback(() => void boot()) : setTimeout(() => void boot(), 0);

  // Each part loads by itself: one that fails leaves the others working.
  const missing = (part: string) => (err: unknown): void => console.warn(`${part} unavailable`, err);
  await Promise.all([
    import("./search-ui").then((m) => m.initSearch(app)).catch(missing("search")),
    import("./weather-ui").then((m) => m.initWeather(app)).catch(missing("weather")),
    import("./shows-ui").then((m) => m.initShows(app)).catch((err) => { missing("shows")(err); showsFailed(); }),
    import("./live").then((m) => m.initLive(app)).catch(missing("live")),
  ]);
  if (location.search.includes("debug")) (window as unknown as { __tbApp: App }).__tbApp = app;
  document.fonts?.ready.then(topH).catch(() => {});
  window.dispatchEvent(new CustomEvent("tb:ready"));
}
void metroOf;
