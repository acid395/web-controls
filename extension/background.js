/* background.js - the service worker: the agent.
 *
 * - NAMED_MANIFESTS: hand-written manifests for USGS's state and site pages,
 *   water.noaa.gov and weather.gov/forecastpoints (page/*-bundle.js, generated
 *   by scripts/build-bundles.js). Every other site gets page/generic-bundle.js
 *   (window.GENERIC) once the user clicks "Enable on this site".
 * - invokeOnActiveTab(fn, args): checks the site is permitted, injects the
 *   bridge and the bundle, and calls fn on the page.
 * - Fast paths (planTool, planDataTool): keyword planners that need no model.
 * - Data tools: fetches from public USGS, NWS and NOAA APIs.
 * - The local model (WebLLM): runs in the side panel when it is open, else in
 *   an offscreen document, since a service worker has no WebGPU.
 * - smartAsk: fast paths first, the model only when they do not fit and it is
 *   loaded. Nothing here needs a key or sends a request off the machine except
 *   to the public agency APIs.
 */

// extension/lib/env-vocab.js is a generated copy of ../env-vocab.js (an
// extension can only load its own files), with window.ENV_VOCAB rewritten to
// globalThis.ENV_VOCAB since a service worker has no window.
importScripts("lib/models.js");
importScripts("lib/step-prompt.js");
importScripts("lib/env-vocab.js");

// Asks and results are logged to the service worker console. Tests silence
// this with __wcQuiet rather than by replacing console.log.
const debugLog = (...args) => { if (!globalThis.__wcQuiet) console.log(...args); };

const NAMED_MANIFESTS = [
  { test: /^https:\/\/waterdata\.usgs\.gov\/state\//, bundle: "page/usgs-bundle.js", global: "USGS" },
  { test: /^https:\/\/waterdata\.usgs\.gov\/monitoring-location\//, bundle: "page/site-bundle.js", global: "SITE" },
  { test: /^https:\/\/water\.noaa\.gov\//, bundle: "page/noaa-bundle.js", global: "NOAA" },
  { test: /^https:\/\/(www\.)?weather\.gov\/forecastpoints/, bundle: "page/forecastpoints-bundle.js", global: "FCP" },
];

const GENERIC_BUNDLE = "page/generic-bundle.js";
const FEED_CAPTURE = "page/feed-capture.js";
const FEED_CAPTURE_ID = "wc-feed-capture";
const PUBLISH_TOOLS = "page/publish-tools.js";
const PUBLISH_TOOLS_ID = "wc-publish-tools";

function routeFor(url) {
  return NAMED_MANIFESTS.find((r) => r.test.test(url || "")) || { bundle: GENERIC_BUNDLE, global: "GENERIC" };
}

const CLOSED_TO_EXTENSIONS = /^(?:chrome|chrome-extension|chrome-search|chrome-untrusted|devtools|edge|about|view-source):|^https:\/\/(?:chromewebstore\.google\.com|chrome\.google\.com\/webstore)(?:\/|$)/i;
function originPatternFor(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname}/*`;
  } catch (e) {
    return null;
  }
}

async function ensureInjected(tabId, bundle) {
  // The isolated-world relay first, then the page-world bundle. Re-injecting on
  // every call is safe: both files guard against duplicate listeners.
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content/bridge.js"],
  });
  // GENERIC always goes in beside a named manifest: the manifest covers what was
  // mapped, GENERIC everything else, and the bridge asks the named one first.
  // feed-capture goes first so it sees the bundles' requests; the page's startup
  // requests are caught by the document_start registration below.
  const files = bundle === GENERIC_BUNDLE
    ? [FEED_CAPTURE, bundle]
    : [FEED_CAPTURE, bundle, GENERIC_BUNDLE];
  await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    files,
  });
}

// Publishes this route's verified tools on the page through WebMCP
// (navigator.modelContext), so any agent can use the site. Best effort: without
// modelContext it publishes nothing and nothing depends on it.
async function publishTools(routeGlobal, tabId) {
  // A hand-written manifest's tools go first and own their names; the page's
  // own controls fill in the rest.
  const defs = (TOOL_DEFS[routeGlobal] || [])
    .filter((d) => !d.run && d.fn && !needsRealSelector(d))
    .map((d) => ({ name: d.name, fn: d.fn, argOrder: d.argOrder || [], description: d.description, parameters: d.parameters }));

  const call = (fn, args) => (tabId
    ? invokeOnTab(tabId, fn, args).catch(() => ({ ok: false }))
    : invokeOnActiveTab(fn, args).catch(() => ({ ok: false })));

  const manifest = defs.length ? await call("mcpRegister", [defs]) : { ok: true, result: { registered: 0, names: [] } };
  const page = PUBLISH_WEBMCP
    ? await call("mcpPublishControls", [{}])
    : { ok: true, result: { registered: 0, names: [], parked: true } };
  const a = (manifest.ok && manifest.result) || { registered: 0, names: [] };
  const b = (page.ok && page.result) || { registered: 0, names: [] };
  return {
    registered: (a.registered || 0) + (b.registered || 0),
    fromManifest: a.registered || 0,
    fromPage: b.registered || 0,
    names: [...(a.names || []), ...(b.names || [])],
  };
}

// Parked: publishing works and is tested, but nothing consumes it yet. Kept
// behind a flag so it is a one-line change when a consumer exists; the content
// script checks the same flag.
const PUBLISH_WEBMCP = false;

// Publishing happens on every page load of a granted origin, not only when the
// panel is open, or a site would only be agent-usable after a human opened it.
const PUBLISHED_RECENTLY = new Map();

// Idempotent but not free: one publish per page, however it is reached.
async function publishOnce(tabId, routeGlobal) {
  const [tab] = tabId ? [{ id: tabId }] : await askTabQuery();
  if (!tab || !tab.id) return;
  const full = await chrome.tabs.get(tab.id).catch(() => null);
  const url = full && full.url;
  if (!url) return;
  if (PUBLISHED_RECENTLY.get(tab.id) === url) return;
  PUBLISHED_RECENTLY.set(tab.id, url);
  await publishTools(routeGlobal, tab.id);
}
async function autoPublish(tabId, url) {
  if (!url || !/^https?:/.test(url)) return;
  const pattern = originPatternFor(url);
  if (!pattern) return;
  // Never prompts: an origin the user has not granted is left alone.
  const granted = await chrome.permissions.contains({ origins: [pattern] }).catch(() => false);
  if (!granted) return;
  const last = PUBLISHED_RECENTLY.get(tabId);
  if (last === url) return; // a SPA re-announcing the same page
  PUBLISHED_RECENTLY.set(tabId, url);
  try {
    const route = routeFor(url);
    await ensureInjected(tabId, route.bundle);
    const out = await publishTools(route.global, tabId);
    if (out.registered) debugLog(`[webmcp] published ${out.registered} tools on ${url}`);
  } catch (e) { /* a page that cannot be injected is not an error worth raising */ }
}

// Guarded: a listener on an API this browser lacks would throw at the top
// level and kill the worker. Only while publishing is on, so page loads do not
// wake the worker for a parked feature.
if (PUBLISH_WEBMCP && chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (info.status === "complete" && tab && tab.url) autoPublish(tabId, tab.url);
  });
}
if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => PUBLISHED_RECENTLY.delete(tabId));
}

// Charts request their data while the page loads, before anyone asks, so
// feed-capture is registered at document_start on enabled sites.
async function registerFeedCapture() {
  try {
    const granted = await chrome.permissions.getAll();
    const origins = (granted.origins || []).filter((o) => /^https?:/.test(o));
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [FEED_CAPTURE_ID] }).catch(() => []);
    if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: [FEED_CAPTURE_ID] });
    if (!origins.length) return;
    const drop = await chrome.scripting.getRegisteredContentScripts({ ids: [PUBLISH_TOOLS_ID] }).catch(() => []);
    if (drop.length) await chrome.scripting.unregisterContentScripts({ ids: [PUBLISH_TOOLS_ID] });
    const scripts = [{
      id: FEED_CAPTURE_ID,
      matches: origins,
      js: [FEED_CAPTURE],
      runAt: "document_start",
      world: "MAIN",
      allFrames: false,
    }, {
      // Publishing runs in the page at document_end, in the MAIN world, without the
      // worker; it returns at once where the browser has no modelContext.
      id: PUBLISH_TOOLS_ID,
      matches: origins,
      js: [GENERIC_BUNDLE, PUBLISH_TOOLS],
      runAt: "document_end",
      world: "MAIN",
      allFrames: false,
    }];
    // The 180 KB page bundle is not registered while publishing is parked; it is
    // injected when somebody asks.
    await chrome.scripting.registerContentScripts(PUBLISH_WEBMCP ? scripts : scripts.slice(0, 1));
  } catch (e) {
    // Optional: without it, capture still works for requests made after an ask.
    console.log("[feed-capture] could not register at document_start:", String((e && e.message) || e));
  }
}
// The toolbar icon opens the side panel, not a popup: a popup closes when it
// loses focus, while a panel stays beside the page for slow answers.
chrome.runtime.onInstalled.addListener(() => {
  if (!chrome.sidePanel) return;
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
    .catch((e) => console.log("[sidePanel]", String((e && e.message) || e)));
});

chrome.runtime.onStartup.addListener(registerFeedCapture);
chrome.runtime.onInstalled.addListener(registerFeedCapture);
chrome.permissions.onAdded.addListener(registerFeedCapture);
chrome.permissions.onRemoved.addListener(registerFeedCapture);

// Like invokeOnActiveTab, but for a given tab (publishing runs on page loads
// that may not be in front).
async function invokeOnTab(tabId, fn, args) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab || !tab.url) throw new Error("no such tab");
  const pattern = originPatternFor(tab.url);
  if (!pattern) throw new Error("can't determine this page's origin");
  const granted = await chrome.permissions.contains({ origins: [pattern] });
  if (!granted) throw new Error("not enabled on this site yet");
  const route = routeFor(tab.url);
  await ensureInjected(tabId, route.bundle);
  const result = await chrome.tabs.sendMessage(tabId, { type: "call", fn, args });
  return { ...result, calledOn: route.global };
}

// The tab the last call reached, used when there is no active tab (focus moved
// to another window mid-ask). Never another window's tab: acting on a
// different site is worse than failing.
let lastPageTabId = null;
/* The tab an ask works on: the one it began on, wherever the person goes
 * meanwhile. A tab it opens itself is followed; if its tab has closed, the tab
 * in front is used. Outside an ask, the tab in front.
 */
async function askTabQuery() {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  const pinned = activeAsk && activeAsk.tabId;
  if (!pinned || !active || active.id === pinned) return active ? [active] : [];
  if (active.openerTabId === pinned) { activeAsk.tabId = active.id; return [active]; }
  const tab = await chrome.tabs.get(pinned).catch(() => null);
  return [tab || active];
}
/* Cancelling: the request is answered "Cancelled" at once; the current press
 * finishes and nothing after it touches the page or the model. What was
 * already done stays done.
 */
let activeAsk = null;
const liveAsks = new Map();
function askCancelled() { return !!(activeAsk && activeAsk.cancelled); }
function whenAskCancelled() {
  const a = activeAsk;
  if (!a) return new Promise(() => {});
  if (a.cancelled) return Promise.resolve();
  return new Promise((r) => a.wakers.push(r));
}
const raceCancel = (p) => Promise.race([p, whenAskCancelled().then(() => ({ ok: false, error: "cancelled" }))]);
// Reads still work after a cancel (the panel describes the page); actions do not.
const READS_ONLY = /^(?:inventory|pageSignature|signatureDiff|readPage|readControl|busyNow|disclosures|capturedSeries|findPassages)$/;

async function invokeOnActiveTab(fn, args) {
  if (globalThis.__wcTrace) debugLog(`[page?] ${fn}`);
  if (askCancelled() && !READS_ONLY.test(String(fn || ""))) return { ok: false, error: "cancelled" };
  let [tab] = await askTabQuery();
  if ((!tab || !tab.id || !tab.url) && lastPageTabId !== null) {
    tab = await chrome.tabs.get(lastPageTabId).catch(() => null);
  }
  if (!tab || !tab.id || !tab.url) throw new Error("no active tab");
  lastPageTabId = tab.id;
  // Pages Chrome closes to every extension, refused with a plain message.
  if (CLOSED_TO_EXTENSIONS.test(tab.url)) {
    throw new Error("Chrome does not let extensions work on this page - browser pages, the Chrome Web Store and the PDF viewer are closed to them. Try it on a website.");
  }
  const pattern = originPatternFor(tab.url);
  if (!pattern) throw new Error("can't determine this page's origin");
  const granted = await chrome.permissions.contains({ origins: [pattern] });
  if (!granted) {
    throw new Error(`not enabled on this site yet. Click "Enable on this site" in the popup first.`);
  }
  const route = routeFor(tab.url);
  await ensureInjected(tab.id, route.bundle);
  const sentAt = Date.now();
  // The end kept: an address tells its items apart at its tail.
  if (globalThis.__wcTrace) { const a = JSON.stringify(args || []); debugLog(`[page] ${fn} ${a.length > 240 ? `${a.slice(0, 60)}...${a.slice(-180)}` : a}`); }
  let result;
  try {
    result = await chrome.tabs.sendMessage(tab.id, { type: "call", fn, args });
  } catch (e) {
    // The page went away before answering: an action that navigated, which is the
    // action working. A read that loses its page has read nothing.
    if (!READS_ONLY.test(String(fn || "")) && /message (?:channel|port) closed before a response/i.test(String((e && e.message) || e))) {
      debugLog(`[page] ${fn}: the page unloaded as it ran`);
      return { ok: true, result: { navigated: true, note: "the page moved on as this ran" }, calledOn: route.global };
    }
    throw e;
  }
  const tookMs = Date.now() - sentAt;
  if (tookMs > 2000) debugLog(`[page] ${fn} took ${tookMs}ms`);
  // Traces what an action reported alongside what it was asked.
  if (globalThis.__wcTrace && !READS_ONLY.test(String(fn || ""))) debugLog(`[page] ${fn} -> ${JSON.stringify(result && result.result !== undefined ? result.result : result).slice(0, 600)}`);
  return { ...result, calledOn: route.global }; // which manifest actually ran, for the popup log
}

// Keyword planner: instruction -> { fn, args } on the USGS manifest, or null.
// Ordered rules, first match wins.
const PLANNER_RULES = [
  { test: /gage height|gauge height|\bstage\b/i, fn: "setParameter", args: ["gage height"] },
  { test: /discharge|streamflow|\bflow\b/i, fn: "setParameter", args: ["discharge"] },
  { test: /water temp|\btemperature\b|\btemp\b/i, fn: "setParameter", args: ["water temperature"] },
  { test: /water level|groundwater/i, fn: "setParameter", args: ["water level"] },
  { test: /huc.?8/i, fn: "groupBy", args: ["huc8"] },
  { test: /huc.?6/i, fn: "groupBy", args: ["huc6"] },
  { test: /\bcounty\b/i, fn: "groupBy", args: ["county"] },
  { test: /hide.*map/i, fn: "setMap", args: [false] },
  { test: /show.*map/i, fn: "setMap", args: [true] },
  { test: /state|status|summary|current/i, fn: "getState", args: [] },
];

function planTool(instruction) {
  // "select Alaska": the state is the argument. Checked before the catch-all
  // getState rule; planDataTool has already claimed anything naming a
  // measurement, so a bare state here means navigation.
  if (/\b(?:select|switch|go|change|jump|view|show|open)\b/i.test(instruction)) {
    const target = findStateInText(instruction);
    if (target) return { fn: "selectState", args: [target.name] };
  }
  for (const rule of PLANNER_RULES) {
    if (rule.test.test(instruction)) return { fn: rule.fn, args: rule.args };
  }
  return null;
}

// planDataTool: answers "what's the gage height in Alaska" with no model.
// Naming both a state and a measurement marks a data question; control
// instructions rarely name both.
// PLACE_FILLER: words with no location in them, so what survives is the place.
// NAMEABLE_FILLER: filler that can also be part of a place name ("Pine
// Level"), kept when the word before it is not filler.
const NAMEABLE_FILLER = new Set(["level", "levels", "depth", "rate", "site", "station"]);

const PLACE_FILLER = new Set([
  "the", "a", "an", "at", "in", "on", "of", "for", "near", "around", "by",
  "and", "or", "is", "are", "was", "what", "whats", "how", "show", "me", "my",
  "tell", "give", "get", "find", "current", "currently", "latest", "now",
  "today", "average", "avg", "mean", "median", "high", "highest", "low",
  "lowest", "max", "maximum", "min", "minimum", "level", "levels", "reading",
  "readings", "value", "values", "data", "right", "please", "like", "would",
  "amount", "amounts", "total", "totals", "rate", "depth", "condition",
  "conditions", "status", "report", "much", "many", "there", "its",
  "estimate", "estimates", "estimated", "forecast", "observed", "recent",
  "measurement", "measurements", "gauge", "gage", "station", "site",
  "weather", "climate", "outside", "air", "currently", "conditions",
  "windy", "hot", "cold", "humid", "warm", "cool", "it", "is", "how",
  "temperature", "temp", "humidity", "wind", "pressure", "dewpoint",
  // Time and statistic words ("weekly" is not a place).
  "weekly", "daily", "monthly", "hourly", "yearly", "annual", "annually",
  "week", "weeks", "month", "months", "year", "years", "day", "days",
  "over", "during", "since", "ago", "night", "nights", "tonight", "tomorrow",
  "yesterday", "monday", "tuesday", "wednesday", "thursday", "friday",
  "saturday", "sunday", "weekend", "next", "this", "last", "past", "coming",
  // Dates, so "hermantown on tuesday sep 15" keeps only the town.
  "jan", "january", "feb", "february", "mar", "march", "apr", "april", "may",
  "jun", "june", "jul", "july", "aug", "august", "sep", "sept", "september",
  "oct", "october", "nov", "november", "dec", "december", "am", "pm",
  // "how far is the river below flood stage" names no river. Only these two:
  // the list is also used on table columns, where "full" is "Percent Full".
  "far", "close",
]);

// Whether a phrase names the kind of thing a gauge sits on: a national search
// by name has nothing else to go on.
function namesAWaterbodyKind(place) {
  const words = String(place || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.some((w) => WATERBODY_GENERICS.has(w));
}

function extractPlaceHint(instruction, { stateMatched, parameterMatched, cityMatched } = {}) {
  let t = (instruction || "").toLowerCase();
  // "Boise River" is a river, not the city: a recognised name followed by a
  // waterbody word stays in the place.
  const namesAWaterbody = (phrase) => phrase && new RegExp(
    "\\b" + String(phrase).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
    "\\s+(river|creek|lake|bay|slough|fork|bayou|reservoir|brook|run)\\b", "i").test(t);
  if (namesAWaterbody(cityMatched)) cityMatched = null;
  if (namesAWaterbody(stateMatched)) stateMatched = null;
  for (const phrase of [stateMatched, parameterMatched, cityMatched]) {
    if (!phrase) continue;
    t = t.replace(new RegExp(`\\b${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g"), " ");
  }
  // Only words after a locational preposition count as a place, so "set the
  // parameter to gage height" does not search for a river called "parameter".
  let tail = t.match(/\b(?:at|in|on|near|along|around|for|of)\s+(.+)$/);
  if (!tail) {
    // Or a phrase ending in a waterbody word, which names itself ("North Fork
    // Elkhorn River discharge" has no preposition).
    const named = Array.from(WATERBODY_GENERICS)
      .filter((w) => w.length > 3 && !["the", "near", "above", "below"].includes(w))
      .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    // Greedy to the last waterbody word: "north fork elkhorn river" is one name.
    const wb = t.match(new RegExp(`\\b([a-z0-9'\\- ]*\\b(?:${named.join("|")}))\\b`));
    if (!wb) return null;
    tail = [wb[0], wb[1]];
  }
  const raw = tail[1].split(/[^a-z0-9]+/).filter(Boolean);
  const words = raw.filter((w, i) => {
    if (w.length <= 1 || /^\d+$/.test(w)) return false;
    // A command is not part of a name ("graph the stream water level").
    if (verbFamily(w) || CONTROL_VERB.test(w) || /^(graph|plot|chart)$/.test(w)) return false;
    if (!PLACE_FILLER.has(w)) return true;
    // A measurement noun after an ordinary word is part of a name ("Pine Level,
    // NC"); after a measurement word it is a reading ("water level").
    return NAMEABLE_FILLER.has(w) && i > 0 && !PLACE_FILLER.has(raw[i - 1]);
  });
  if (!words.length) return null;
  /* A place has to look like a name: at least one word that is neither the
   * domain's own noun (flood, river, water) nor grammar. "how to stay safe in a
   * flood" is a question for the page, not a gauge search.
   */
  const GENERIC_WATER = new Set([...WATERBODY_GENERICS,
    "flood", "flooding", "water", "waters", "rain", "rainfall", "snow", "ice",
    "drought", "gauge", "gage", "river", "stream", "level", "levels", "stage"]);
  const distinctive = words.some((w) => !GENERIC_WATER.has(w)
    && !STOP_WORDS.has(w) && !verbFamily(w) && !CONTROL_VERB.test(w)
    && !/^(notify|tell|stay|safe|when|how|where|what|why|much|many|me|my|please)$/.test(w));
  if (!distinctive) return null;
  return words.join(" ");
}

// A bare "temperature" means water on a water route and air elsewhere; the
// route decides, not the word.
const WATER_ROUTES = new Set(["USGS", "SITE", "NOAA"]);

// How far back a question reaches, in days, or null if it is about now.
const HISTORY_UNIT_DAYS = { day: 1, week: 7, month: 30, year: 365 };

function historySpan(text) {
  const t = String(text || "");
  const counted = t.match(/\b(?:last|past|previous|over the last|over the past)\s+(\d+)\s*(day|week|month|year)s?\b/i)
    || t.match(/\b(\d+)[- ](day|week|month|year)s?\b/i);
  if (counted) return (Number(counted[1]) || 1) * (HISTORY_UNIT_DAYS[counted[2].toLowerCase()] || 1);
  const named = t.match(/\b(?:last|past|previous)\s+(week|month|year)\b/i);
  if (named) return HISTORY_UNIT_DAYS[named[1].toLowerCase()];
  if (/\bhistory\b|\bhistorical\b|\btrend\b|\bover time\b/i.test(t)) return 30;
  return null;
}

function planDataTool(instruction, route) {
  const text = instruction || "";
  const routeGlobal = (route && route.global) || "GENERIC";
  const bareTemperature = /\btemp(erature)?\b/i.test(text) && !/\bwater\s+temp/i.test(text) && !/\bair\s+temp/i.test(text);
  const wantsWeather = /\bhumidity\b|\bdew ?point\b|\bwind\b|\bbarometric\b|\bpressure\b|\bweather\b|\bair temp\w*\b|\bhow (?:hot|cold|windy|humid)\b/i.test(text)
    || /\bprobability of precip\w*\b|\bchance of (rain|precip\w*|showers|storms)\b|\bwill it (rain|snow)\b|\bforecast\b/i.test(text)
    || (bareTemperature && !WATER_ROUTES.has(routeGlobal));

  let city = findCityInText(text);
  // "the Columbia River" is not in Columbia, SC: a city that begins a
  // waterbody's name does not set the state.
  if (city) {
    const esc = String(city.matched).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${esc}\\s+(?:river|creek|lake|bay|slough|fork|bayou|reservoir|brook|run)\\b`, "i").test(text)) city = null;
  }
  const namedState = findStateInText(text);
  // When the city contains the state's name ("Kansas City"), the city wins;
  // otherwise an explicit state does ("omaha, iowa").
  const cityOverridesState = city && namedState && city.matched.includes(namedState.matched);
  const state = cityOverridesState
    ? { name: city.city, code: city.code, matched: city.matched }
    : namedState || (city && { name: city.city, code: city.code, matched: city.matched });
  if (!state) {
    // No state: these APIs are state-scoped, but USGS can say where its gauges
    // are, so a named river is still answerable.
    const parameter = findParameterInText(text);
    const place = extractPlaceHint(text, { parameterMatched: parameter && parameter.matched });
    if (!place) return null;
    /* With no state this searches every gauge in the country by name, so the
     * place must name a waterbody (river, creek, lake...): USGS names gauges after
     * what they sit on, and "for flying" or "on my phone" must not match.
     */

    // Checked here too: a river-only question returns from this branch.
    const pastHere = historySpan(text);
    if (pastHere && parameter) {
      return { name: "waterHistory", args: { place, parameter: parameter.canonical, days: pastHere } };
    }

    // A weather question about an unknown place stays a weather question
    // (weatherConditions resolves the place), and keeps its day.
    if (wantsWeather) {
      const when = forecastWhen(text);
      return when
        ? { name: "weatherForecast", args: { place, when } }
        : { name: "weatherConditions", args: { place } };
    }
    // Only the national search by gauge name needs a waterbody word; weather and
    // history lookups have other anchors.
    if (!namesAWaterbodyKind(place)) return null;
    return {
      name: "waterFindGauges",
      args: { place, ...(parameter ? { parameter: parameter.canonical } : {}) },
    };
  }

  // Flooding before parameters: "near flood stage" contains "stage". Always the
  // state code: a city-derived state carries the city's name.
  if (/\balerts?\b|\bwarnings?\b|\bwatch(es)?\b|\badvisor(y|ies)\b/i.test(text)) {
    return { name: "waterAlerts", args: { state: state.code, floodOnly: /flood/i.test(text) } };
  }
  if (/\bflood(ing|ed)?\b|\bhigh water\b/i.test(text)) {
    return { name: "waterFloodStatus", args: { state: state.code } };
  }

  // Weather before water: "air temperature" and "water temperature" share a
  // word, and humidity, wind and pressure have no water meaning. A bare
  // "temperature" follows the page: water on a water page, air elsewhere.
  if (wantsWeather) {
    // When a city supplied the state, the city wins over leftover words
    // ("weekly").
    const placeHint = extractPlaceHint(text, {
      stateMatched: state.matched,
      cityMatched: city && city.matched,
    });
    const place = (city && city.city) || placeHint;
    let when = forecastWhen(text);
    // "Is the humidity high" asks about humidity, not the day's high.
    if (/^(?:high|low)(?::|$)/.test(when || "") && /\bhumidity\b|\bdew ?point\b|\bwind\b|\bpressure\b/i.test(text)) when = findDayInText(text);
    return {
      name: when ? "weatherForecast" : "weatherConditions",
      args: { state: state.code, ...(place ? { place } : {}), ...(when ? { when } : {}) },
    };
  }

  const parameter = findParameterInText(text);
  if (!parameter) return null;

  // Strip the city as typed (possibly misspelled); with nothing else left, the
  // city's correct spelling is the filter, since gauge names use it.
  let place = extractPlaceHint(text, {
    stateMatched: state.matched,
    parameterMatched: parameter.matched,
    cityMatched: city && city.matched,
  });
  if (!place && city) place = city.city;

  const past = historySpan(text);
  if (past && place) {
    return { name: "waterHistory", args: { place, parameter: parameter.canonical, days: past } };
  }
  // A named river beats a city; falls back to statewide if no gauge matches.

  return {
    name: "waterCurrentConditions",
    args: {
      state: state.code,
      parameter: parameter.canonical,
      ...(place ? { nameContains: place } : {}),
    },
  };
}

// Tool definitions for the model, one set per route, in WebLLM's
// OpenAI-style function format. argOrder maps the model's named arguments to
// the positional array the page bridge expects.
const TOOL_DEFS = {
  USGS: [
    {
      name: "usgsSetParameter", fn: "setParameter", argOrder: ["parameter"],
      description: "Set which water parameter is shown on this USGS state map (discharge, gage height, water level, water temperature, or all).",
      parameters: { type: "object", properties: { parameter: { type: "string", description: "e.g. discharge, gage height, water temperature, water level, all" } }, required: ["parameter"] },
    },
    {
      name: "usgsGroupBy", fn: "groupBy", argOrder: ["groupBy"],
      description: "Group the map's stream sites by county, HUC-8 subbasin, or HUC-6 basin.",
      parameters: { type: "object", properties: { groupBy: { type: "string", enum: ["county", "huc8", "huc6"] } }, required: ["groupBy"] },
    },
    {
      name: "usgsSetRecency", fn: "setRecency", argOrder: ["recency"],
      description: "Filter sites to only those with data in the last 120 days, or show all years of historical data.",
      parameters: { type: "object", properties: { recency: { type: "string", enum: ["120 days", "all"] } }, required: ["recency"] },
    },
    {
      name: "usgsGetState", fn: "getState", argOrder: [],
      description: "Read the current parameter, grouping, sort order, recency filter, and map visibility on this page.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "usgsSelectState", fn: "selectState", argOrder: ["state"],
      description: "Switch this page to a different US state or territory, e.g. 'select Alaska' while viewing Idaho. Navigates the page to that state's stream gauges.",
      parameters: { type: "object", properties: { state: { type: "string", description: "state or territory name, e.g. Alaska" } }, required: ["state"] },
    },
    {
      name: "usgsListParameters", fn: "listParameters", argOrder: [],
      description: "List the water parameters this page can display, and which one is currently selected.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "usgsSortBy", fn: "sortBy", argOrder: ["order"],
      description: "Change the sort order of the site list.",
      parameters: { type: "object", properties: { order: { type: "string", enum: ["name-ascending", "name-descending", "id-ascending", "id-descending"] } }, required: ["order"] },
    },
    {
      name: "usgsSetMap", fn: "setMap", argOrder: ["visible"],
      description: "Show or hide the map on this page.",
      parameters: { type: "object", properties: { visible: { type: "boolean" } }, required: ["visible"] },
    },
    {
      name: "usgsSelectCounty", fn: "selectCounty", argOrder: ["county"],
      description: "Filter the page to a single county. Only works when the page is grouped by county (see usgsGroupBy).",
      parameters: { type: "object", properties: { county: { type: "string", description: "county name, e.g. Ada" } }, required: ["county"] },
    },
    {
      name: "usgsListDataTypes", fn: "listDataTypes", argOrder: [],
      description: "List the data-type filter checkboxes available on this page and which are checked.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "usgsToggleDataType", fn: "toggleDataType", argOrder: ["dataType", "on"],
      description: "Check or uncheck one data-type filter, by USGS parameter code or name.",
      parameters: { type: "object", properties: { dataType: { type: "string", description: "e.g. 00060 or discharge" }, on: { type: "boolean" } }, required: ["dataType"] },
    },
    {
      name: "usgsSetDataTypeMatch", fn: "setDataTypeMatch", argOrder: ["match"],
      description: "Require sites to have all of the selected data types, or at least one of them.",
      parameters: { type: "object", properties: { match: { type: "string", enum: ["all", "any"] } }, required: ["match"] },
    },
    {
      name: "usgsOpenSite", fn: "openSite", argOrder: ["siteId"], destructive: "leaves this page",
      description: "Navigate away from this page to one gauge's own monitoring-location page, by USGS site id.",
      parameters: { type: "object", properties: { siteId: { type: "string", description: "USGS site number, e.g. 13206000" } }, required: ["siteId"] },
    },
  ],
  SITE: [
    {
      name: "siteListGraphParameters", fn: "listGraphParameters", argOrder: [],
      description: "List the water parameters available to graph on this USGS monitoring-location page, and which one is currently selected.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "siteGraphParameter", fn: "graphParameter", argOrder: ["parameter"],
      description: "Switch the graph on this USGS monitoring-location page to a different water parameter.",
      parameters: { type: "object", properties: { parameter: { type: "string", description: "e.g. discharge, gage height, water temperature, specific conductance, dissolved oxygen, pH, turbidity, precipitation" } }, required: ["parameter"] },
    },
    {
      name: "siteSetTimeSpan", fn: "setTimeSpan", argOrder: ["span"],
      description: "Set the graph's time span to a quick preset.",
      parameters: { type: "object", properties: { span: { type: "string", enum: ["7 days", "30 days", "1 year"] } }, required: ["span"] },
    },
    {
      name: "siteSetScale", fn: "setScale", argOrder: ["scale"],
      description: "Set the graph's y-axis scale.",
      parameters: { type: "object", properties: { scale: { type: "string", enum: ["linear", "log"] } }, required: ["scale"] },
    },
    {
      name: "siteViewTabularData", fn: "viewTabularData", argOrder: [],
      description: "Switch this monitoring-location page to show the data as a table instead of a graph.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "siteViewRelatedGraphs", fn: "viewRelatedGraphs", argOrder: [],
      description: "Show related graphs for this monitoring location.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "siteExpandAllDataCollections", fn: "expandAllDataCollections", argOrder: [],
      description: "Expand every collapsed data-collection section on this page.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "siteSetDateRange", fn: "setDateRange", argOrder: ["start", "end"],
      description: "Set a custom start and end date for the graph. Opens the custom date-range panel itself.",
      parameters: { type: "object", properties: { start: { type: "string", description: "e.g. 2024-01-15" }, end: { type: "string", description: "optional end date, e.g. 2024-06-30" } }, required: ["start"] },
    },
    {
      name: "siteSetDaysBefore", fn: "setDaysBefore", argOrder: ["days"],
      description: "Set the graph to show the given number of days before today. Opens the custom date-range panel itself.",
      parameters: { type: "object", properties: { days: { type: "number" } }, required: ["days"] },
    },
    {
      name: "siteDownloadData", fn: "downloadData", argOrder: ["sets"], destructive: "starts a file download",
      description: "Download data from this monitoring location as a file. Opens the download dialog itself.",
      parameters: { type: "object", properties: { sets: { type: "array", items: { type: "string", enum: ["data", "location", "metadata"] }, description: "which data sets to include; defaults to ['data']" } } },
    },
  ],
  NOAA: [
    {
      name: "noaaMapNote", fn: "mapNote", argOrder: [],
      description: "Explain why individual map markers/gauges on this page can't be clicked directly (the map renders to a canvas, not clickable DOM elements). Call this before attempting to interact with a specific marker.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "noaaSearch", fn: "search", argOrder: ["query"],
      description: "Type a location into the search box and submit it. Whether a selectable result list appears afterward is unconfirmed - best-effort only.",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    },
    {
      name: "noaaGoToView", fn: "goToView", argOrder: ["lon", "lat", "zoom"],
      description: "Move the map to a longitude, latitude and zoom. Reliable where search is not, because this page records its map view in the URL.",
      parameters: {
        type: "object",
        properties: { lon: { type: "number" }, lat: { type: "number" }, zoom: { type: "number", description: "roughly 3 for a large state, 8 for a city" } },
        required: ["lon", "lat"],
      },
    },
    {
      name: "noaaMapView", fn: "mapView", argOrder: [],
      description: "Read where the map is currently centred and how far it is zoomed in.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "noaaGeolocate", fn: "geolocate", argOrder: [],
      description: "Center the map on the browser's current geolocation.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "noaaZoomIn", fn: "zoomIn", argOrder: [],
      description: "Zoom the map in one step.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "noaaZoomOut", fn: "zoomOut", argOrder: [],
      description: "Zoom the map out one step.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "noaaHome", fn: "home", argOrder: [],
      description: "Reset the map to its default home view.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "noaaOpenLayers", fn: "openLayers", argOrder: [],
      description: "Open the layers panel. Required before noaaSetBasemap or noaaListBasemaps will find anything.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "noaaCloseLayers", fn: "closeLayers", argOrder: [],
      description: "Close the layers panel.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "noaaListBasemaps", fn: "listBasemaps", argOrder: [],
      description: "List available basemap styles and which one is selected. Only works after noaaOpenLayers.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "noaaSetBasemap", fn: "setBasemap", argOrder: ["basemap"],
      description: "Set the map's basemap style. Only works after noaaOpenLayers has been called first.",
      parameters: { type: "object", properties: { basemap: { type: "string", enum: ["topographic", "satellite", "dark", "light"] } }, required: ["basemap"] },
    },
    {
      name: "noaaToggleSection", fn: "toggleSection", argOrder: ["name"],
      description: "Expand or collapse a section of the layers panel.",
      parameters: { type: "object", properties: { name: { type: "string", enum: ["river gauge", "hazards", "precipitation estimate", "national water model", "flood inundation", "national snow analysis", "administrative boundaries"] } }, required: ["name"] },
    },
    {
      name: "noaaSetGaugeProduct", fn: "setGaugeProduct", argOrder: ["product"],
      description: "Select which river gauge product is shown: observations+forecast, the ensemble forecast (HEFS), or the long-range outlook (LRO).",
      parameters: { type: "object", properties: { product: { type: "string", enum: ["obsFcst", "HEFS", "LRO"], description: "obsFcst, HEFS, or LRO" } }, required: ["product"] },
    },
    {
      name: "noaaSetGaugeMode", fn: "setGaugeMode", argOrder: ["mode"],
      description: "Switch the gauge display between observation and forecast mode.",
      parameters: { type: "object", properties: { mode: { type: "string", enum: ["Observation", "Forecast"] } }, required: ["mode"] },
    },
    {
      name: "noaaListFloodCategories", fn: "listFloodCategories", argOrder: [],
      description: "List flood-category filter checkboxes and which are checked.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "noaaToggleFloodCategory", fn: "toggleFloodCategory", argOrder: ["label", "on"],
      description: "Check or uncheck a flood-category filter, e.g. 'Minor Flood'.",
      parameters: { type: "object", properties: { label: { type: "string" }, on: { type: "boolean" } }, required: ["label"] },
    },
    {
      name: "noaaSetLimitByBoundary", fn: "setLimitByBoundary", argOrder: ["on"],
      description: "Toggle limiting displayed gauges by boundary.",
      parameters: { type: "object", properties: { on: { type: "boolean" } } },
    },
    {
      name: "noaaSetPartnerFimOnly", fn: "setPartnerFimOnly", argOrder: ["on"],
      description: "Toggle showing only partner flood-inundation-mapping gauges.",
      parameters: { type: "object", properties: { on: { type: "boolean" } } },
    },
  ],
  FCP: [
    {
      name: "fcpMapNote", fn: "mapNote", argOrder: [],
      description: "Explain why individual forecast-point pins on this page can't be clicked directly (OpenLayers renders them to a canvas/vector layer, not clickable DOM elements). Call this before attempting to interact with a specific pin.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "fcpSearch", fn: "search", argOrder: ["query"],
      description: "Type a location into the search box. Whether a selectable result list appears afterward is unconfirmed - best-effort only.",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    },
    {
      name: "fcpZoomIn", fn: "zoomIn", argOrder: [],
      description: "Zoom the map in one step.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "fcpZoomOut", fn: "zoomOut", argOrder: [],
      description: "Zoom the map out one step.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "fcpToggleFullscreen", fn: "toggleFullscreen", argOrder: [],
      description: "Toggle full-screen map display.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "fcpToggleAttributions", fn: "toggleAttributions", argOrder: [],
      description: "Toggle the map attributions display.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "fcpOpenLayers", fn: "openLayers", argOrder: [],
      description: "Open the layer switcher panel.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "fcpToggleOverview", fn: "toggleOverview", argOrder: [],
      description: "Toggle the small overview/locator map inset.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "fcpListBasemaps", fn: "listBasemaps", argOrder: [],
      description: "List available basemap styles and which one is selected.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "fcpSetBasemap", fn: "setBasemap", argOrder: ["basemap"],
      description: "Set the map's basemap style.",
      parameters: { type: "object", properties: { basemap: { type: "string", enum: ["community", "dark-gray", "human-geography", "imagery", "light-gray", "navigation", "newspaper", "oceans", "outdoor", "streets", "terrain", "topographic"] } }, required: ["basemap"] },
    },
    {
      name: "fcpOpenPlotOrderConfig", fn: "openPlotOrderConfig", argOrder: [],
      description: "Open the plot-order configuration panel. Only opens the panel, does not itself change any setting.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "fcpOpenPlotLookConfig", fn: "openPlotLookConfig", argOrder: [],
      description: "Open the plot-appearance configuration panel. Only opens the panel, does not itself change any setting.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "fcpOpenRingConfig", fn: "openRingConfig", argOrder: [],
      description: "Open the range-ring configuration panel.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "fcpSetRingRadius", fn: "setRingRadius", argOrder: ["miles"],
      description: "Set the range ring's radius in miles. Opens the ring config panel itself.",
      parameters: { type: "object", properties: { miles: { type: "number" } }, required: ["miles"] },
    },
    {
      name: "fcpSetRingColor", fn: "setRingColor", argOrder: ["hex"],
      description: "Set the range ring's color. Opens the ring config panel itself.",
      parameters: { type: "object", properties: { hex: { type: "string", pattern: "^#?[0-9a-f]{3,8}$", description: "e.g. #ff0000" } }, required: ["hex"] },
    },
    {
      name: "fcpAddRing", fn: "addRing", argOrder: [],
      description: "Add a range ring at the last clicked/searched location. Opens the ring config panel itself.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "fcpRemoveLastRing", fn: "removeLastRing", argOrder: [], destructive: "removes a range ring",
      description: "Remove the most recently added range ring.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "fcpClearRings", fn: "clearRings", argOrder: [], destructive: "removes every range ring",
      description: "Remove all range rings.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "fcpToggleLegend", fn: "toggleLegend", argOrder: [],
      description: "Toggle the map legend display.",
      parameters: { type: "object", properties: {} },
    },
  ],
  GENERIC: [
    {
      name: "pageCompute",
      description: "Calculate a statistic over numbers this page shows - the average, total, highest, lowest, median, count or spread of a table row or column, a chart's series, or a map's features. Use whenever the question asks for a calculation rather than a single reading, such as 'average temperature this week' or 'total rainfall across the gauges'. Lists the numbers it used so the result can be checked.",
      parameters: { type: "object", properties: {
        fn: { type: "string", enum: ["mean", "sum", "max", "min", "median", "count", "range"], description: "which calculation" },
        of: { type: "string", description: "what to calculate over, in the page's own words, e.g. 'temperature', 'discharge', 'gage height'" },
        source: { type: "string", enum: ["auto", "table", "chart", "map"], description: "where to read the numbers from; auto tries the table, then the chart, then the map" },
      }, required: ["fn", "of"] },
      run: ({ fn, of, source }) => pageComputeRun({ fn, of, source }),
    },
    {
      name: "pageToolCall", fn: "pageToolCall", argOrder: ["name", "args"], needsPageKnowledge: true,
      description: "Run one of this page's own tools by name, as listed for this page. No CSS selector is involved - the tool names the thing it acts on.",
      parameters: { type: "object", properties: {
        name: { type: "string", description: "the tool's name, exactly as listed for this page" },
        args: { type: "object", description: "arguments matching that tool's own schema" },
      }, required: ["name"] },
    },
    {
      name: "pageMcpTools", fn: "mcpTools", argOrder: [],
      description: "List the WebMCP tools this page declares about itself through navigator.modelContext. A page that publishes its own tools has stated what it can do, with real schemas, so these are more reliable than anything inferred from its markup.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "pageMcpCall", fn: "mcpCall", argOrder: ["name", "args"], needsPageKnowledge: true,
      description: "Run one of the WebMCP tools this page declares. Use the exact name from pageMcpTools.",
      parameters: { type: "object", properties: {
        name: { type: "string", description: "the tool's name, exactly as pageMcpTools reported it" },
        args: { type: "object", description: "arguments matching that tool's own inputSchema" },
      }, required: ["name"] },
    },
    {
      name: "pageMcpPublish", fn: "mcpRegister", argOrder: ["tools"], needsPageKnowledge: true,
      description: "Publish this page's verified controls as WebMCP tools, so any agent that speaks navigator.modelContext can drive the site - whether or not the site itself ever implements it.",
      parameters: { type: "object", properties: { tools: { type: "array", description: "tool definitions to register" } } },
    },
    {
      name: "pageHoverChart", fn: "hoverSeries", argOrder: ["selector"],
      description: "Read a chart's values by hovering across it, for charts that only reveal numbers in a tooltip. Slower and sampled; prefer pageFeeds when the underlying data request was captured.",
      parameters: { type: "object", properties: { selector: { type: "string", description: "optional CSS selector for the chart; the largest one is used otherwise" } } },
    },
    {
      name: "pageMapInfo", fn: "mapInfo", argOrder: [],
      description: "Report whether this page has a map, which library draws it, and whether it can be driven by script at all - answers 'can you click the map' before anything tries to.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "pageMapFeatures", fn: "mapFeatures", argOrder: [],
      description: "Read the markers and their data from a map on this page, using the map library's own instance where one is reachable. Reports plainly when the map is canvas-only and has nothing readable.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "pageReadUrl", fn: "readUrl", argOrder: ["url"],
      description: "Read another page of the same site without navigating to it - use to answer about a different state, gauge or location than the one currently open. Same-origin only, and reads server HTML, so a page that builds itself in JavaScript arrives empty.",
      parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    },
    {
      name: "pageLinks", fn: "pageLinks", argOrder: [],
      description: "List the links on this page, to find the URL of another page worth reading with pageReadUrl.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "pageFeeds", fn: "capturedFeeds", argOrder: [],
      description: "List the data requests this page made - the source behind a chart or map whose contents are drawn to a canvas and cannot be read from the page itself.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "pageFeed", fn: "capturedFeed", argOrder: ["match"],
      description: "Return one captured data response in full, by a fragment of its URL - use after pageFeeds to read the actual series behind a chart.",
      parameters: { type: "object", properties: { match: { type: "string", description: "part of the URL, e.g. observations" } }, required: ["match"] },
    },
    {
      name: "pageRead", fn: "readPage", argOrder: [],
      description: "Read the data shown on the current page - tables, labelled values, numeric readouts, and any SVG chart's labels. Use to answer questions about what this page says, as opposed to changing what it displays.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "pageInventory", fn: "inventory", argOrder: [],
      description: "List every interactive control on the current page with a CSS selector for each, so they can be acted on directly.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "pageClick", fn: "click", argOrder: ["selector", "expect"],
      description: "Click an element on the page by CSS selector, e.g. one returned by pageInventory.",
      parameters: { type: "object", properties: { selector: { type: "string" } }, required: ["selector"] },
    },
    {
      name: "pageWaitFor", fn: "waitForSelector", argOrder: ["selector"],
      description: "Wait for an element to appear, for use between an action that opens a panel and one that acts inside it. Waiting for the page to stop changing is not the same as waiting for a particular thing.",
      parameters: { type: "object", properties: { selector: { type: "string" } }, required: ["selector"] },
    },
    {
      name: "pageReadControl", fn: "readControl", argOrder: ["selector"],
      description: "Read one control's current state - its value, what is selected, whether it is checked, whether it is disabled. Answers 'what is set right now' for a single control.",
      parameters: { type: "object", properties: { selector: { type: "string" } }, required: ["selector"] },
    },
    {
      name: "pageUndo", fn: "restore", argOrder: ["changes"],
      description: "Put controls back to their previous values, using the change list a verified action recorded.",
      parameters: { type: "object", properties: { changes: { type: "array", description: "the `verified.changes` from an earlier action" } }, required: ["changes"] },
    },
    {
      name: "pageBack", fn: "goBack", argOrder: [],
      description: "Go back to the previous page, after an action navigated away.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "pageScrollTo", fn: "scrollToElement", argOrder: ["selector"],
      description: "Scroll a control into view, for reading something below the fold.",
      parameters: { type: "object", properties: { selector: { type: "string" } }, required: ["selector"] },
    },
    {
      // submitWhenReady waits for an autocomplete's suggestions, since some forms
      // refuse to submit without them.
      name: "pageSubmit", fn: "submitWhenReady", argOrder: ["selector", "named"],
      description: "Submit a field after filling it - presses Enter, or submits the surrounding form, or clicks its submit button. Typing alone leaves the text sitting in the box.",
      parameters: { type: "object", properties: { selector: { type: "string" }, named: { type: "string" } }, required: ["selector"] },
    },
    {
      name: "pageFill", fn: "fill", argOrder: ["selector", "text"],
      description: "Type text into an input or textarea on the page by CSS selector.",
      parameters: { type: "object", properties: { selector: { type: "string" }, text: { type: "string" } }, required: ["selector", "text"] },
    },
    {
      name: "pageCheck", fn: "check", argOrder: ["selector", "on", "expect"],
      description: "Tick or untick a checkbox by CSS selector - layer toggles, filters, 'show only ...' options.",
      parameters: { type: "object", properties: { selector: { type: "string" }, on: { type: "boolean", description: "true to tick, false to untick" } }, required: ["selector"] },
    },
    {
      name: "pagePickRadio", fn: "pickRadio", argOrder: ["group", "value"],
      description: "Choose one option from a radio group, by the group's name attribute and the option's value or visible label.",
      parameters: { type: "object", properties: { group: { type: "string", description: "the radios' shared name attribute; pass anything if they have none" }, value: { type: "string" } }, required: ["group", "value"] },
    },
    {
      name: "pageClickText", fn: "clickText", argOrder: ["text"],
      description: "Click a button or link by its visible text, when no selector is known.",
      parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    },
    {
      name: "pageSelectOption", fn: "selectOption", argOrder: ["selector", "value", "add"],
      description: "Choose an option in a <select> dropdown by CSS selector and the option's value or visible text.",
      parameters: { type: "object", properties: { selector: { type: "string" }, value: { type: "string" } }, required: ["selector", "value"] },
    },
  ],
};

/* ---------------------------------------------------------------------------
 * Data tools: answer with numbers from public agency APIs (USGS, NWS, NOAA),
 * fetched here, with no page involved, so they work from any page.
 */

// An agency being down is said by name, with the others still working.
// Responses are memoised briefly: NWPS is slow and rate-limited, and these are
// current conditions, so the memo is short.
const FETCH_CACHE = new Map();
const CACHE_TTL_MS = 120000;

function cacheGet(url) {
  const hit = FETCH_CACHE.get(url);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) { FETCH_CACHE.delete(url); return null; }
  return hit.value;
}

function cacheSet(url, value) {
  FETCH_CACHE.set(url, { at: Date.now(), value });
  // The worker is not long-lived, but an unbounded map is still wrong.
  if (FETCH_CACHE.size > 40) FETCH_CACHE.delete(FETCH_CACHE.keys().next().value);
}

async function fetchJson(url, service) {
  const cached = cacheGet(url);
  if (cached) return cached;
  let res;
  try {
    res = await fetch(url);
  } catch (e) {
    throw new Error(`couldn't reach ${service} - check the network connection`);
  }
  if (res.status >= 500) {
    throw new Error(`${service} is not responding right now (${res.status}). That's an outage at their end, not a problem with the question - other sources may still work.`);
  }
  if (res.status === 429) {
    throw new Error(`${service} is rate-limiting requests right now - wait a moment and ask again`);
  }
  if (!res.ok) throw new Error(`${service} rejected that request (${res.status})`);
  try {
    const body = await res.json();
    cacheSet(url, body);
    return body;
  } catch (e) {
    throw new Error(`${service} returned something that wasn't JSON - the service may be mid-outage`);
  }
}

const US_STATES = {
  alabama: "al", alaska: "ak", arizona: "az", arkansas: "ar", california: "ca",
  colorado: "co", connecticut: "ct", delaware: "de", florida: "fl", georgia: "ga",
  hawaii: "hi", idaho: "id", illinois: "il", indiana: "in", iowa: "ia",
  kansas: "ks", kentucky: "ky", louisiana: "la", maine: "me", maryland: "md",
  massachusetts: "ma", michigan: "mi", minnesota: "mn", mississippi: "ms",
  missouri: "mo", montana: "mt", nebraska: "ne", nevada: "nv",
  "new hampshire": "nh", "new jersey": "nj", "new mexico": "nm", "new york": "ny",
  "north carolina": "nc", "north dakota": "nd", ohio: "oh", oklahoma: "ok",
  oregon: "or", pennsylvania: "pa", "rhode island": "ri", "south carolina": "sc",
  "south dakota": "sd", tennessee: "tn", texas: "tx", utah: "ut", vermont: "vt",
  virginia: "va", washington: "wa", "west virginia": "wv", wisconsin: "wi",
  wyoming: "wy", "district of columbia": "dc", "puerto rico": "pr",
};

// ENV_VOCAB concept -> USGS parameter code (synonyms live in env-vocab.js).
const USGS_PARAM_CODES = {
  discharge: "00060", gageHeight: "00065", waterTemperature: "00010",
  specificConductance: "00095", dissolvedOxygen: "00300", pH: "00400",
  turbidity: "63680", precipitation: "00045", groundwaterLevel: "72019",
};

// Whether a cross-gauge min/median/max means anything. Gage height does not
// aggregate: each gauge has its own datum (Alaska reports 0.46 ft and 2004.62
// ft, both correct).
const AGGREGATABLE_PARAMS = {
  discharge: true, waterTemperature: true, precipitation: true,
  specificConductance: true, dissolvedOxygen: true, pH: true, turbidity: true,
  groundwaterLevel: true, // depth below land surface: a real common reference
  gageHeight: false,
};

function resolveStateCode(text) {
  const t = (text || "").trim().toLowerCase();
  if (US_STATES[t]) return US_STATES[t];
  if (/^[a-z]{2}$/.test(t) && Object.values(US_STATES).includes(t)) return t;
  return null;
}

// Finds a state name in free text, longest names first ("west virginia"
// before "virginia").
/* ---------------------------------------------------------------------------
 * Typo tolerance: optimal string alignment (Levenshtein plus adjacent
 * transpositions), since most typing errors are transpositions ("hiehgt").
 */
function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      // the transposition case: "hi" typed where "ih" was meant
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + cost);
      }
    }
  }
  return d[m][n];
}

// Under 6 characters must match exactly: "stage" and "state" are one edit apart.
function allowedTypos(phrase) {
  if (phrase.length < 6) return 0;
  return phrase.length >= 9 ? 2 : 1;
}

// Slides a phrase-length window of words across the text, so "gage height"
// matches "gage hiehgt". fuzzyMatchedText also returns the text it matched, so
// the caller can strip it.
function fuzzyMatchedText(text, phrase) {
  const allowed = allowedTypos(phrase);
  if (!allowed) return null;
  const tokens = (text || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const words = phrase.split(/\s+/);
  for (let i = 0; i + words.length <= tokens.length; i++) {
    const window = tokens.slice(i, i + words.length).join(" ");
    if (Math.abs(window.length - phrase.length) > allowed) continue;
    if (editDistance(window, phrase) <= allowed) return window;
  }
  return null;
}

function fuzzyPhraseInText(text, phrase) {
  return fuzzyMatchedText(text, phrase) !== null;
}

// City -> state, since these APIs are state-scoped, and the city doubles as a
// gauge-name filter. No coordinates: a wrong state is obvious, wrong
// coordinates are not. Names identical to a state are left out.
const US_CITIES = {
  "new york city": "ny", "los angeles": "ca", chicago: "il", houston: "tx", phoenix: "az",
  philadelphia: "pa", "san antonio": "tx", "san diego": "ca", dallas: "tx", "san jose": "ca",
  austin: "tx", jacksonville: "fl", "fort worth": "tx", columbus: "oh", charlotte: "nc",
  "san francisco": "ca", indianapolis: "in", seattle: "wa", denver: "co", "oklahoma city": "ok",
  nashville: "tn", "el paso": "tx", boston: "ma", portland: "or", "las vegas": "nv",
  detroit: "mi", memphis: "tn", louisville: "ky", baltimore: "md", milwaukee: "wi",
  albuquerque: "nm", tucson: "az", fresno: "ca", sacramento: "ca", "kansas city": "mo",
  mesa: "az", atlanta: "ga", omaha: "ne", "colorado springs": "co", raleigh: "nc",
  "virginia beach": "va", "long beach": "ca", miami: "fl", oakland: "ca", minneapolis: "mn",
  tulsa: "ok", bakersfield: "ca", wichita: "ks", arlington: "tx", aurora: "co",
  tampa: "fl", "new orleans": "la", cleveland: "oh", honolulu: "hi", anaheim: "ca",
  lexington: "ky", stockton: "ca", "corpus christi": "tx", henderson: "nv", riverside: "ca",
  "newark": "nj", "saint paul": "mn", "st paul": "mn", "santa ana": "ca", cincinnati: "oh",
  irvine: "ca", orlando: "fl", pittsburgh: "pa", "st louis": "mo", "saint louis": "mo",
  greensboro: "nc", "jersey city": "nj", anchorage: "ak", lincoln: "ne", plano: "tx",
  durham: "nc", buffalo: "ny", chandler: "az", chula: "ca", "chula vista": "ca",
  madison: "wi", lubbock: "tx", "st petersburg": "fl", reno: "nv", laredo: "tx",
  scottsdale: "az", "north las vegas": "nv", "baton rouge": "la", irving: "tx", chesapeake: "va",
  gilbert: "az", winston: "nc", "winston salem": "nc", fremont: "ca", "san bernardino": "ca",
  boise: "id", birmingham: "al", spokane: "wa", rochester: "ny", modesto: "ca",
  "des moines": "ia", "salt lake city": "ut", "little rock": "ar", tacoma: "wa", fontana: "ca",
  oxnard: "ca", "fayetteville": "nc", "moreno valley": "ca", huntsville: "al", yonkers: "ny",
  glendale: "az", amarillo: "tx", montgomery: "al", akron: "oh", "grand rapids": "mi",
  "sioux falls": "sd", columbia: "sc", augusta: "ga", mobile: "al", "knoxville": "tn",
  worcester: "ma", tempe: "az", "port st lucie": "fl", providence: "ri", "fort lauderdale": "fl",
  chattanooga: "tn", "santa clarita": "ca", "cape coral": "fl", ontario: "ca", dayton: "oh",
  "overland park": "ks", "santa rosa": "ca", "oceanside": "ca", "garden grove": "ca", elkgrove: "ca",
  jackson: "ms", "fort wayne": "in", "rancho cucamonga": "ca", "sioux city": "ia", shreveport: "la",
  tallahassee: "fl", "cedar rapids": "ia", "eugene": "or", salem: "or", peoria: "il",
  springfield: "mo", "fort collins": "co", lansing: "mi", "ann arbor": "mi", flint: "mi",
  toledo: "oh", "green bay": "wi", billings: "mt", missoula: "mt", "cheyenne": "wy",
  casper: "wy", fargo: "nd", bismarck: "nd", "rapid city": "sd", "great falls": "mt",
  "idaho falls": "id", pocatello: "id", "coeur d alene": "id", "twin falls": "id", nampa: "id",
  ogden: "ut", provo: "ut", "grand junction": "co", pueblo: "co", "santa fe": "nm",
  "las cruces": "nm", flagstaff: "az", yuma: "az", "sioux city": "ia", davenport: "ia",
  "iowa city": "ia", topeka: "ks", "kansas city ks": "ks", "st joseph": "mo", columbia_mo: "mo",
  fairbanks: "ak", juneau: "ak", "grand forks": "nd", duluth: "mn", rochester_mn: "mn",
  "eau claire": "wi", "la crosse": "wi", appleton: "wi", "traverse city": "mi", kalamazoo: "mi",
  "south bend": "in", evansville: "in", "terre haute": "in", bloomington: "in", muncie: "in",
  charleston: "sc", savannah: "ga", macon: "ga", "myrtle beach": "sc", asheville: "nc",
  wilmington: "nc", roanoke: "va", richmond: "va", norfolk: "va", "newport news": "va",
  "morgantown": "wv", huntington: "wv", frankfort: "ky", "bowling green": "ky", paducah: "ky",
  "baton": "la", lafayette: "la", "lake charles": "la", monroe: "la", biloxi: "ms",
  hattiesburg: "ms", tupelo: "ms", "fort smith": "ar", fayetteville_ar: "ar", jonesboro: "ar",
  "hot springs": "ar", "sioux": "ia", trenton: "nj", "atlantic city": "nj", camden: "nj",
  allentown: "pa", erie: "pa", scranton: "pa", harrisburg: "pa", "state college": "pa",
  bridgeport: "ct", "new haven": "ct", hartford: "ct", stamford: "ct", burlington: "vt",
  manchester: "nh", concord: "nh", portsmouth: "nh", portland_me: "me", bangor: "me",
  augusta_me: "me", albany: "ny", syracuse: "ny", binghamton: "ny", "niagara falls": "ny",
  "white plains": "ny", springfield_ma: "ma", cambridge: "ma", lowell: "ma", "new bedford": "ma",
};

// Real words that are one typo from a place: months and weekdays ("august" is
// not Augusta).
const NOT_A_PLACE = new Set([
  "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "today", "yesterday", "tomorrow",
  // "landing" is not Lansing, "riverine" is not Riverside, "indian" is not Indiana.
  "landing", "billing", "riverine", "settle", "province", "handler", "modest",
  "savanna", "montane", "indian", "indians", "florid",
]);

const MONTH_NUM = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8,
  september: 9, sep: 9, sept: 9, october: 10, oct: 10, november: 11, nov: 11,
  december: 12, dec: 12,
};

// The date a request asks for, as an input's yyyy-mm-dd value.
function isoDateFrom(text) {
  const t = String(text || "").toLowerCase();
  const iso = t.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const pad = (n) => String(n).padStart(2, "0");
  const named = t.match(/\b([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/);
  if (named && MONTH_NUM[named[1]]) {
    return `${named[3]}-${pad(MONTH_NUM[named[1]])}-${pad(named[2])}`;
  }
  const dayFirst = t.match(/\b(\d{1,2})\s+([a-z]{3,9})\.?,?\s+(\d{4})\b/);
  if (dayFirst && MONTH_NUM[dayFirst[2]]) {
    return `${dayFirst[3]}-${pad(MONTH_NUM[dayFirst[2]])}-${pad(dayFirst[1])}`;
  }
  const slashed = t.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
  if (slashed) {
    const y = slashed[3].length === 2 ? `20${slashed[3]}` : slashed[3];
    return `${y}-${pad(slashed[1])}-${pad(slashed[2])}`;
  }
  return null;
}

// Whether a request is about a date (month and day, or written out).
function looksLikeDate(text) {
  const t = String(text || "").toLowerCase();
  const month = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/.test(t);
  return (month && /\d/.test(t))
    || /\b\d{4}-\d{2}-\d{2}\b/.test(t)
    || /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/.test(t);
}

function findCityInText(text) {
  const t = (text || "").toLowerCase();
  // Longest first: "kansas city" must beat "kansas", "new york city" beat "new york".
  const names = Object.keys(US_CITIES)
    .filter((n) => !n.includes("_"))
    .sort((a, b) => b.length - a.length);
  for (const name of names) {
    if (new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(t)) {
      return { city: name, code: US_CITIES[name], matched: name };
    }
  }
  // Typo-tolerant city matching, but never on a date.
  if (looksLikeDate(t)) return null;
  for (const name of names) {
    const hit = fuzzyMatchedText(t, name);
    if (hit && !NOT_A_PLACE.has(String(hit).toLowerCase())) {
      return { city: name, code: US_CITIES[name], matched: hit, corrected: name };
    }
  }
  return null;
}

// Two-letter codes that are also English words count as a state only when
// capitalised ("in", "or").
const AMBIGUOUS_STATE_CODES = new Set(["in", "or", "me", "hi", "ok", "de", "la", "pa", "ma", "mo", "oh", "id", "co", "mt", "ne"]);

function findStateInText(text) {
  const raw = text || "";
  const lower = raw.toLowerCase();

  // Full names first, longest first so "west virginia" beats "virginia".
  const names = Object.keys(US_STATES).sort((a, b) => b.length - a.length);
  for (const name of names) {
    if (new RegExp(`\\b${name}\\b`).test(lower)) return { name, code: US_STATES[name], matched: name };
  }

  // Then two-letter codes ("fremont ca").
  const nameByCode = {};
  for (const [name, code] of Object.entries(US_STATES)) nameByCode[code] = name;
  for (const m of raw.matchAll(/\b([A-Za-z]{2})\b/g)) {
    const code = m[1].toLowerCase();
    if (!nameByCode[code]) continue;
    if (AMBIGUOUS_STATE_CODES.has(code) && m[1] !== m[1].toUpperCase()) continue;
    return { name: nameByCode[code], code, matched: m[1].toLowerCase() };
  }

  // Last resort: fuzzy, so "Alaskak" keeps its state.
  for (const name of names) {
    const hit = fuzzyMatchedText(lower, name);
    if (hit && !NOT_A_PLACE.has(hit)) return { name, code: US_STATES[name], matched: name, corrected: name };
  }
  return null;
}

// The parameter, from env-vocab's synonyms. Synonyms under 3 characters
// ("ft", "do") are skipped: they collide with ordinary words.
function findParameterInText(text) {
  if (typeof ENV_VOCAB === "undefined") return null;
  const t = (text || "").toLowerCase();
  const candidates = [];
  for (const [canonical, synonyms] of Object.entries(ENV_VOCAB.parameters)) {
    if (!USGS_PARAM_CODES[canonical]) continue;
    for (const s of synonyms) {
      if (s.length >= 3) candidates.push({ canonical, synonym: s });
    }
  }
  candidates.sort((a, b) => b.synonym.length - a.synonym.length);
  for (const c of candidates) {
    if (new RegExp(`\\b${c.synonym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(t)) {
      return { canonical: c.canonical, code: USGS_PARAM_CODES[c.canonical], matched: c.synonym };
    }
  }
  // Fuzzy only after every exact match failed.
  for (const c of candidates) {
    if (fuzzyPhraseInText(t, c.synonym)) {
      return { canonical: c.canonical, code: USGS_PARAM_CODES[c.canonical], matched: c.synonym, corrected: c.synonym };
    }
  }
  return null;
}

// NWPS has no usable state filter, so gauges are fetched by a generous
// bounding box and filtered by state afterwards.
const STATE_BBOX = {
  al: [-88.5, 30.1, -84.9, 35.1], ak: [-179.2, 51.0, -129.9, 71.6], az: [-114.9, 31.3, -109.0, 37.1],
  ar: [-94.7, 33.0, -89.6, 36.6], ca: [-124.5, 32.5, -114.1, 42.1], co: [-109.1, 36.9, -102.0, 41.1],
  ct: [-73.8, 40.9, -71.7, 42.1], de: [-75.8, 38.4, -75.0, 39.9], dc: [-77.2, 38.8, -76.9, 39.0],
  fl: [-87.7, 24.4, -79.9, 31.1], ga: [-85.7, 30.3, -80.8, 35.1], hi: [-160.3, 18.8, -154.7, 22.3],
  id: [-117.3, 41.9, -110.9, 49.1], il: [-91.6, 36.9, -87.4, 42.6], in: [-88.1, 37.7, -84.7, 41.8],
  ia: [-96.7, 40.3, -90.1, 43.6], ks: [-102.1, 36.9, -94.5, 40.1], ky: [-89.6, 36.4, -81.9, 39.2],
  la: [-94.1, 28.8, -88.8, 33.1], me: [-71.2, 42.9, -66.9, 47.5], md: [-79.5, 37.8, -75.0, 39.8],
  ma: [-73.6, 41.1, -69.8, 42.9], mi: [-90.5, 41.6, -82.3, 48.3], mn: [-97.3, 43.4, -89.4, 49.5],
  ms: [-91.7, 30.1, -88.0, 35.1], mo: [-95.9, 35.9, -89.0, 40.7], mt: [-116.1, 44.3, -104.0, 49.1],
  ne: [-104.1, 39.9, -95.2, 43.1], nv: [-120.1, 34.9, -114.0, 42.1], nh: [-72.6, 42.6, -70.5, 45.4],
  nj: [-75.6, 38.8, -73.8, 41.4], nm: [-109.1, 31.2, -102.9, 37.1], ny: [-79.8, 40.4, -71.8, 45.1],
  nc: [-84.4, 33.8, -75.4, 36.7], nd: [-104.1, 45.9, -96.5, 49.1], oh: [-84.9, 38.3, -80.5, 42.4],
  ok: [-103.1, 33.6, -94.4, 37.1], or: [-124.6, 41.9, -116.4, 46.3], pa: [-80.6, 39.7, -74.6, 42.6],
  ri: [-71.9, 41.1, -71.1, 42.1], sc: [-83.4, 32.0, -78.5, 35.3], sd: [-104.1, 42.4, -96.4, 46.0],
  tn: [-90.4, 34.9, -81.6, 36.7], tx: [-106.7, 25.8, -93.5, 36.6], ut: [-114.1, 36.9, -109.0, 42.1],
  vt: [-73.5, 42.7, -71.4, 45.1], va: [-83.7, 36.5, -75.2, 39.5], wa: [-124.9, 45.5, -116.9, 49.1],
  wv: [-82.7, 37.1, -77.7, 40.7], wi: [-92.9, 42.4, -86.8, 47.1], wy: [-111.1, 40.9, -104.0, 45.1],
  pr: [-67.3, 17.9, -65.2, 18.6],
};

// NWPS's own floodCategory values, worst first.
const FLOOD_RANK = { major: 5, moderate: 4, minor: 3, action: 2, no_flooding: 1, not_defined: 0 };
const FLOOD_LABEL = {
  major: "Major flood", moderate: "Moderate flood", minor: "Minor flood",
  action: "Action stage", no_flooding: "No flooding", not_defined: "No thresholds set",
};

// "3h ago" rather than a timestamp in the gauge's time zone.
function relativeAge(iso) {
  if (!iso) return "";
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (!Number.isFinite(mins)) return "";
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// One statewide call, summarised: a count, the range and a few named examples,
// since a state can have hundreds of gauges.
async function usgsCurrentConditions({ state, parameter, nameContains }) {
  const stateCode = resolveStateCode(state) || (findStateInText(state) || {}).code;
  if (!stateCode) throw new Error(`don't recognize "${state}" as a US state`);

  // Accepts a USGS code, an ENV_VOCAB canonical name, or text with a synonym.
  const byCode = Object.entries(USGS_PARAM_CODES).find(([, c]) => c === String(parameter || ""));
  const known = USGS_PARAM_CODES[parameter]
    ? { canonical: parameter, code: USGS_PARAM_CODES[parameter] }
    : byCode ? { canonical: byCode[0], code: byCode[1] }
    : findParameterInText(parameter) || {};
  const paramCode = /^\d{5}$/.test(parameter || "") ? parameter : known.code;
  if (!paramCode) {
    throw new Error(`don't recognize "${parameter}" as a water parameter. Try discharge, gage height, water temperature, ...`);
  }

  const url = "https://waterservices.usgs.gov/nwis/iv/?format=json" +
    `&stateCd=${stateCode}&parameterCd=${paramCode}&siteStatus=active`;
  const data = await fetchJson(url, "USGS Water Services");

  const series = (data && data.value && data.value.timeSeries) || [];
  let readings = series.map((ts) => {
    const point = ts.values && ts.values[0] && ts.values[0].value && ts.values[0].value[0];
    const value = point ? Number(point.value) : null;
    return {
      siteCode: ts.sourceInfo && ts.sourceInfo.siteCode && ts.sourceInfo.siteCode[0].value,
      name: (ts.sourceInfo && ts.sourceInfo.siteName) || "unknown",
      value,
      unit: (ts.variable && ts.variable.unit && ts.variable.unit.unitCode) || "",
      observedAt: point ? point.dateTime : null,
      // USGS reports missing data as -999999 rather than omitting the point
      valid: value !== null && Number.isFinite(value) && value > -999998,
    };
  }).filter((r) => r.valid);

  // USGS's active list includes gauges whose last reading is years old; those
  // are dropped and counted, not shown as current.
  const STALE_HOURS = 24;
  const isStale = (r) => r.observedAt && (Date.now() - new Date(r.observedAt).getTime()) > STALE_HOURS * 3600e3;
  const staleExcluded = readings.filter(isStale).length;
  readings = readings.filter((r) => !isStale(r));

  // A name filter that matches nothing falls back to the whole state: "no gauge
  // is named Cleveland" is not "no data".
  const filter = (nameContains || "").trim().toLowerCase();
  let filterMissed = false;
  if (filter) {
    const matched = readings.filter((r) => r.name.toLowerCase().includes(filter));
    if (matched.length) readings = matched;
    else filterMissed = true;
  }

  const values = readings.map((r) => r.value);
  const unit = (readings[0] && readings[0].unit) || "";
  const canAggregate = AGGREGATABLE_PARAMS[known.canonical] !== false;
  const notComparable = canAggregate
    ? null
    : "gage height is measured from each gauge's own datum (some local, some sea level), so readings are not comparable between gauges - only each gauge's own value is meaningful";
  return {
    parameter: known.canonical || paramCode,
    parameterCode: paramCode,
    state: stateCode.toUpperCase(),
    gaugesReporting: readings.length,
    staleExcluded: staleExcluded || undefined,
    unit,
    // No range at all when the parameter does not aggregate, so nothing
    // downstream can present one.
    range: values.length && canAggregate
      ? { min: Math.min(...values), median: median(values), max: Math.max(...values) }
      : null,
    notComparable: notComparable || undefined,
    examples: readings.slice(0, 5).map((r) => ({ name: r.name, siteCode: r.siteCode, value: r.value, observedAt: r.observedAt })),
    note: readings.length > 5
      ? `${readings.length} gauges report this - showing 5. Narrow with nameContains (e.g. a river name) for a specific one.`
      : undefined,
    source: "USGS Water Services (waterservices.usgs.gov), no API key required",
    // Each tool decides its own display, so the panel stays a generic renderer.
    display: {
      title: `${known.canonical || paramCode} · ${stateCode.toUpperCase()}`,
      subtitle: !readings.length
        ? "no gauges reporting this right now"
        : filterMissed
          ? `no gauge named "${nameContains}" · showing all ${readings.length} in ${stateCode.toUpperCase()}`
          : `${readings.length} gauge${readings.length === 1 ? "" : "s"} reporting${filter ? ` near ${nameContains}` : ""}`,
      stats: values.length && canAggregate ? [
        { label: "low", value: `${readable(Math.min(...values))} ${unit}` },
        { label: "median", value: `${readable(median(values))} ${unit}` },
        { label: "high", value: `${readable(Math.max(...values))} ${unit}` },
      ] : [],
      caveat: notComparable || undefined,
      rows: readings.slice(0, 5).map((r) => ({
        name: r.name,
        value: `${readable(r.value)} ${r.unit}`,
        meta: relativeAge(r.observedAt),
      })),
      note: [
        readings.length > 5 ? `+ ${readings.length - 5} more gauges` : null,
        staleExcluded ? `${staleExcluded} stale gauge${staleExcluded === 1 ? "" : "s"} excluded` : null,
      ].filter(Boolean).join(" · ") || undefined,
      source: "USGS Water Services",
    },
  };
}

// Gauges at or above action stage. NWPS carries each gauge's flood category,
// so one bounding-box sweep answers it.
async function nwpsFloodStatus({ state }) {
  const stateCode = resolveStateCode(state) || (findStateInText(state) || {}).code;
  if (!stateCode) throw new Error(`don't recognize "${state}" as a US state`);
  const box = STATE_BBOX[stateCode];
  if (!box) throw new Error(`no bounding box on file for ${stateCode.toUpperCase()}`);

  const [w, s, e, n] = box;
  const url = "https://api.water.noaa.gov/nwps/v1/gauges" +
    `?bbox.xmin=${w}&bbox.xmax=${e}&bbox.ymin=${s}&bbox.ymax=${n}&srid=EPSG_4326`;
  const data = await fetchJson(url, "NOAA's National Water Prediction Service");

  const gauges = ((data && data.gauges) || [])
    .filter((g) => g.state && String(g.state.abbreviation).toLowerCase() === stateCode)
    .map((g) => {
      const observed = (g.status && g.status.observed) || {};
      const forecast = (g.status && g.status.forecast) || {};
      const category = observed.floodCategory || "not_defined";
      const observedRank = FLOOD_RANK[category] || 0;
      const forecastRank = FLOOD_RANK[forecast.floodCategory] || 0;
      return {
        id: g.lid,
        name: g.name,
        stage: observed.primary != null ? Number(observed.primary) : null,
        unit: observed.primaryUnit || "",
        category,
        forecastCategory: forecast.floodCategory || null,
        observedAt: observed.validTime || null,
        observedRank,
        forecastRank,
        rank: Math.max(observedRank, forecastRank),
      };
    });

  // "Flooding" is action stage or worse, observed or forecast; observed sorts
  // first.
  const flooding = gauges
    .filter((g) => g.rank >= FLOOD_RANK.action)
    .sort((a, b) => b.rank - a.rank || b.observedRank - a.observedRank);
  const nowCount = flooding.filter((g) => g.observedRank >= FLOOD_RANK.action).length;
  const forecastOnly = flooding.length - nowCount;

  return {
    state: stateCode.toUpperCase(),
    gaugesChecked: gauges.length,
    atOrAboveActionStage: flooding.length,
    floodingNow: nowCount,
    forecastOnly,
    gauges: flooding.slice(0, 10).map((g) => ({
      name: g.name, id: g.id, stage: g.stage, unit: g.unit,
      observed: FLOOD_LABEL[g.category] || g.category,
      forecast: g.forecastCategory ? (FLOOD_LABEL[g.forecastCategory] || g.forecastCategory) : null,
      drivenBy: g.forecastRank > g.observedRank ? "forecast" : "observed",
    })),
    source: "NOAA National Water Prediction Service, no API key required",
    display: {
      title: `Flood status · ${stateCode.toUpperCase()}`,
      subtitle: flooding.length
        ? `${nowCount} flooding now, ${forecastOnly} forecast · of ${gauges.length} gauges`
        : `all ${gauges.length} gauges below action stage`,
      stats: [],
      rows: flooding.slice(0, 8).map((g) => {
        const observedLabel = FLOOD_LABEL[g.category] || g.category;
        const forecastLabel = g.forecastCategory ? (FLOOD_LABEL[g.forecastCategory] || g.forecastCategory) : null;
        // Says whether the observation or the forecast put the gauge on the list.
        const byForecast = g.forecastRank > g.observedRank;
        return {
          name: g.name,
          value: g.stage != null ? `${g.stage} ${g.unit}` : "—",
          meta: (byForecast ? `forecast ${forecastLabel} · now ${observedLabel}` : observedLabel) +
            (g.observedAt ? ` · ${relativeAge(g.observedAt)}` : ""),
          tone: g.rank >= FLOOD_RANK.moderate ? "alert" : "warn",
        };
      }),
      note: flooding.length > 8 ? `+ ${flooding.length - 8} more` : undefined,
      source: "NOAA NWPS",
    },
  };
}

// Active NWS alerts. Fast and simple - a plain state query, no bbox needed.
async function nwsAlerts({ state, floodOnly = true }) {
  const stateCode = resolveStateCode(state) || (findStateInText(state) || {}).code;
  if (!stateCode) throw new Error(`don't recognize "${state}" as a US state`);

  const data = await fetchJson(`https://api.weather.gov/alerts/active?area=${stateCode.toUpperCase()}`, "the National Weather Service");

  let alerts = ((data && data.features) || []).map((f) => f.properties || {});
  if (floodOnly) alerts = alerts.filter((p) => /flood/i.test(p.event || ""));

  const SEVERITY_TONE = { Extreme: "alert", Severe: "alert", Moderate: "warn", Minor: "ok" };
  return {
    state: stateCode.toUpperCase(),
    activeAlerts: alerts.length,
    filter: floodOnly ? "flood-related only" : "all active alerts",
    alerts: alerts.slice(0, 10).map((p) => ({
      event: p.event, severity: p.severity, urgency: p.urgency,
      area: p.areaDesc, headline: p.headline, effective: p.effective,
    })),
    source: "National Weather Service (api.weather.gov), no API key required",
    display: {
      title: `${floodOnly ? "Flood alerts" : "Active alerts"} · ${stateCode.toUpperCase()}`,
      subtitle: alerts.length ? `${alerts.length} active` : "none active right now",
      stats: [],
      rows: alerts.slice(0, 8).map((p) => ({
        name: p.event || "alert",
        value: p.severity || "",
        meta: (p.areaDesc || "").slice(0, 80),
        tone: SEVERITY_TONE[p.severity] || "warn",
      })),
      note: alerts.length > 8 ? `+ ${alerts.length - 8} more` : undefined,
      source: "NWS",
    },
  };
}

// Generic waterbody words, which USGS abbreviates unpredictably ("BIGHORN R
// AT NEIBER"); searching the distinctive words catches every spelling.
const WATERBODY_GENERICS = new Set([
  "river", "riv", "creek", "crk", "ck", "lake", "lk", "reservoir", "res",
  "fork", "branch", "brook", "bayou", "canal", "ditch", "run", "slough",
  "stream", "pond", "the", "at", "near", "nr", "above", "below", "abv", "bel",
]);

// Finds gauges USGS has named after a river, creek, lake or landmark, and
// their readings when a measurement is named. No state needed.
async function usgsFindGauges({ place, parameter, state }) {
  const tokens = (place || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !WATERBODY_GENERICS.has(w));
  if (!tokens.length) throw new Error(`"${place}" doesn't contain a name to search for`);

  // The pattern keeps the words in order, generics included, joined by
  // wildcards ("NORTH FORK ELKHORN RIVER" has its generic in the middle). Only a
  // trailing generic is cut to its first letter: "%SNAKE R%" matches "SNAKE
  // RIVER" and "SNAKE R" but not SNAKE CREEK. Both orders are tried for names
  // that lead with it ("LAKE TAHOE").
  const words = (place || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
  const last = words[words.length - 1];
  const trailingGeneric = WATERBODY_GENERICS.has(last) && last.length > 2 ? last : null;
  const body = (trailingGeneric ? words.slice(0, -1) : words).map((w) => w.toUpperCase());
  const forward = trailingGeneric
    ? `%${body.join("%")} ${trailingGeneric[0].toUpperCase()}%`
    : `%${body.join("%")}%`;
  // Some names put the generic first - "LAKE TAHOE", "FORK CREEK".
  const reversed = trailingGeneric ? `%${trailingGeneric.toUpperCase()} ${body.join("%")}%` : null;
  const patterns = reversed ? [forward, reversed] : [forward];

  // Only letters, digits and spaces survive, so nothing escapes the CQL strings.
  const cql = patterns.map((p) => `monitoring_location_name LIKE '${p}'`).join(" OR ");
  const url = "https://api.waterdata.usgs.gov/ogcapi/v0/collections/monitoring-locations/items" +
    `?filter=${encodeURIComponent(cql)}&limit=200&f=json`;
  const data = await fetchJson(url, "USGS monitoring-location search");

  const all = ((data && data.features) || []).map((f) => {
    const p = f.properties || {};
    return { id: p.monitoring_location_number, name: p.monitoring_location_name, state: p.state_name };
  }).filter((g) => g.id && g.name);

  // The wildcard matches inside words (SNAKEDEN), so results are narrowed to
  // whole-word matches here.
  const wholeWord = all.filter((g) =>
    tokens.every((t) => new RegExp(`\\b${t}\\b`, "i").test(g.name)));

  // USGS names a gauge after its waterbody first, so a name starting with the
  // term is the waterbody; a later mention is usually a landmark.
  const leading = wholeWord.filter((g) => new RegExp(`^\\s*${tokens[0]}\\b`, "i").test(g.name));
  let gauges = leading.length ? leading : wholeWord;

  // A named state must actually narrow the result.
  const wantState = state ? resolveStateCode(state) : null;
  if (wantState) {
    const inState = gauges.filter((g) => resolveStateCode(g.state || "") === wantState);
    if (inState.length) gauges = inState;
  }
  const states = [...new Set(gauges.map((g) => g.state).filter(Boolean))];
  if (!gauges.length) {
    // Every source is a US agency: a place outside the US is said to be outside
    // coverage, not misspelled.
    return {
      place, found: 0, coverage: "united states only",
      display: {
        title: `No gauge named "${place}"`,
        subtitle: "USGS has no monitoring location with that name",
        stats: [], rows: [],
        caveat: "USGS, NWS and NOAA cover the United States only - somewhere outside it will never be found here, however it is spelled",
        note: "if it is a US river, try its full name or add the state",
        source: "USGS monitoring locations",
      },
    };
  }

  const known = USGS_PARAM_CODES[parameter] ? { canonical: parameter, code: USGS_PARAM_CODES[parameter] }
    : findParameterInText(parameter || "") || {};
  if (!known.code) {
    return {
      place, found: gauges.length, states,
      gauges: gauges.slice(0, 10),
      display: {
        title: `${place} · ${gauges.length} gauge${gauges.length === 1 ? "" : "s"}`,
        subtitle: states.join(", "),
        stats: [],
        rows: gauges.slice(0, 8).map((g) => ({ name: g.name, value: g.state || "", meta: g.id })),
        note: gauges.length > 8 ? `+ ${gauges.length - 8} more` : undefined,
        source: "USGS monitoring locations",
      },
    };
  }

  // Ask those exact gauges for the measurement, by id - no state involved.
  const ids = gauges.slice(0, 60).map((g) => g.id).join(",");
  const ivUrl = "https://waterservices.usgs.gov/nwis/iv/?format=json" +
    `&sites=${ids}&parameterCd=${known.code}`;
  const ivRes = await fetch(ivUrl);
  const ivData = ivRes.ok ? await ivRes.json() : null;
  const series = (ivData && ivData.value && ivData.value.timeSeries) || [];

  const readings = series.map((ts) => {
    const point = ts.values && ts.values[0] && ts.values[0].value && ts.values[0].value[0];
    const value = point ? Number(point.value) : null;
    return {
      name: (ts.sourceInfo && ts.sourceInfo.siteName) || "unknown",
      siteCode: ts.sourceInfo && ts.sourceInfo.siteCode && ts.sourceInfo.siteCode[0].value,
      value, unit: (ts.variable && ts.variable.unit && ts.variable.unit.unitCode) || "",
      observedAt: point ? point.dateTime : null,
    };
  }).filter((r) => r.value !== null && Number.isFinite(r.value) && r.value > -999998);

  const canAggregate = AGGREGATABLE_PARAMS[known.canonical] !== false;
  const values = readings.map((r) => r.value);
  const unit = (readings[0] && readings[0].unit) || "";

  // Gauges in several states are different rivers ("Smith River" matches nine):
  // no summary across them.
  const oneRiver = states.length <= 1;
  const summarisable = canAggregate && oneRiver;

  return {
    place, parameter: known.canonical, parameterCode: known.code,
    found: gauges.length, states,
    reporting: readings.length,
    range: values.length && summarisable
      ? { min: Math.min(...values), median: median(values), max: Math.max(...values) } : null,
    notComparable: !oneRiver && values.length
      ? `these gauges are in ${states.length} different states, so they are different rivers that share a name - a low, median or high across them would describe nothing`
      : undefined,
    readings: readings.slice(0, 10),
    source: "USGS monitoring locations + Water Services, no API key required",
    display: {
      title: `${known.canonical} · ${place}`,
      // A gauge existing and a gauge measuring this are different things.
      subtitle: readings.length
        ? `${readings.length} of ${gauges.length} gauges reporting · ${states.join(", ")}`
        : `${gauges.length} gauge${gauges.length === 1 ? "" : "s"} found in ${states.join(", ")}, but none report ${known.canonical}`,
      stats: values.length && summarisable ? [
        { label: "low", value: `${readable(Math.min(...values))} ${unit}` },
        { label: "median", value: `${readable(median(values))} ${unit}` },
        { label: "high", value: `${readable(Math.max(...values))} ${unit}` },
      ] : [],
      caveat: !canAggregate
        ? "gage height is measured from each gauge's own datum, so readings are not comparable between gauges"
        : !oneRiver && values.length
          ? `${states.length} different rivers share this name, so no low, median or high is shown - name a state to get one`
          : undefined,
      rows: (readings.length ? readings.slice(0, 8) : gauges.slice(0, 8)).map((r) => ({
        name: r.name,
        value: r.value != null ? `${r.value} ${r.unit}` : (r.state || ""),
        meta: r.observedAt ? relativeAge(r.observedAt) : r.id,
      })),
      // Unrelated rivers can share a name; say so.
      note: !readings.length
        ? "try discharge or gage height, which more gauges report"
        : states.length > 2
          ? `${states.length} states have a waterbody by this name - add a state to narrow it`
          : undefined,
      source: "USGS",
    },
  };
}

// Weather comes from NWS stations, which need a coordinate: a USGS gauge named
// after the place within the resolved state, else the state's centre. The
// station used is always named, so an imprecise fix is visible.
async function nwsPointFor({ stateCode, place }) {
  if (place) {
    const stateName = Object.keys(US_STATES).find((n) => US_STATES[n] === stateCode);
    const tokens = place.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !WATERBODY_GENERICS.has(w));
    if (tokens.length && stateName) {
      const title = stateName.replace(/\b\w/g, (c) => c.toUpperCase());
      const cql = `state_name = '${title}' AND monitoring_location_name LIKE '%${tokens.join("%").toUpperCase()}%'`;
      const url = "https://api.waterdata.usgs.gov/ogcapi/v0/collections/monitoring-locations/items" +
        `?filter=${encodeURIComponent(cql)}&limit=5&f=json`;
      try {
        const res = await fetch(url);
        if (res.ok) {
          const d = await res.json();
          const feats = ((d && d.features) || []).filter((f) => f.geometry && f.geometry.coordinates);
          // Prefer a gauge whose name ends with the town ("... at Omaha, Nebr."); a
          // leading match is usually a creek sharing the name. The town must begin the
          // segment after "at" or a comma ("NORTH CHICAGO" is not Chicago).
          const town = new RegExp(`(?:\\bat\\s+|,\\s*)${tokens.join("\\s+")}\\b`, "i");
          const hit = feats.find((f) => town.test(f.properties.monitoring_location_name)) || feats[0];
          if (hit) {
            const [lon, lat] = hit.geometry.coordinates;
            return { lat, lon, basis: `near ${hit.properties.monitoring_location_name}` };
          }
        }
      } catch (e) { /* fall through to the state centre */ }
    }
  }
  const box = STATE_BBOX[stateCode];
  if (!box) throw new Error(`no location on file for ${stateCode.toUpperCase()}`);
  const [w, s, e, n] = box;
  return { lat: (s + n) / 2, lon: (w + e) / 2, basis: `centre of ${stateCode.toUpperCase()}` };
}

// A question about Friday or a week is about the forecast, not now. Returns
// what was asked for, or null for right now.
const FORECAST_DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

// Day abbreviations, as people and tables write them ("Wed Sep 16").
const DAY_ABBREVIATIONS = {
  mon: "monday", tue: "tuesday", tues: "tuesday", wed: "wednesday", weds: "wednesday",
  thu: "thursday", thur: "thursday", thurs: "thursday", fri: "friday",
  sat: "saturday", sun: "sunday",
};

function findDayInText(text) {
  const t = (text || "").toLowerCase();
  const full = FORECAST_DAYS.find((d) => new RegExp(`\\b${d}\\b`).test(t));
  if (full) return full;
  // Word boundaries keep "sun" out of "sunny".
  for (const [abbr, day] of Object.entries(DAY_ABBREVIATIONS)) {
    if (new RegExp(`\\b${abbr}\\b`).test(t)) return day;
  }
  return null;
}

function forecastWhen(text) {
  const t = (text || "").toLowerCase();
  // "Probability of precipitation" is a forecast, not a gauge reading.
  if (/\bprobability of precip\w*\b|\bchance of (rain|precip\w*|showers|storms)\b|\bwill it (rain|snow)\b|\bpop\b/.test(t)) {
    const namedDay = findDayInText(t);
    return namedDay ? `rain:${namedDay}` : "rain";
  }
  // A maximum or minimum is the forecast high or low (NWS's day or night
  // period), not the current reading, and may be for a named day.
  const namedDay = findDayInText(t);
  if (/\b(max|maximum|high|highest|hottest|warmest)\b/.test(t)) return namedDay ? `high:${namedDay}` : "high";
  if (/\b(min|minimum|low|lowest|coldest|coolest)\b/.test(t)) return namedDay ? `low:${namedDay}` : "low";
  if (/\b(this |next |coming )?week\b|\bweekly\b|\b7[- ]day\b|\bseven[- ]day\b/.test(t)) return "week";
  if (/\btomorrow\b/.test(t)) return "tomorrow";
  if (/\btonight\b/.test(t)) return "tonight";
  if (/\bweekend\b/.test(t)) return "weekend";
  const day = findDayInText(t);
  if (day) return day;
  if (/\bforecast\b|\bwill it\b|\bgoing to be\b/.test(t)) return "week";
  // "yesterday" and "last week" are history, which the forecast cannot answer.
  if (/\byesterday\b|\blast (week|month|night)\b|\bpast\b/.test(t)) return "past";
  return null;
}

async function nwsForecast({ state, place, when }) {
  if (when === "past") {
    throw new Error("NWS provides forecasts and current observations, not history - past conditions would need a different source");
  }
  const located = await resolveWeatherPoint({ state, place });
  const pRes = await fetch(`https://api.weather.gov/points/${located.lat.toFixed(4)},${located.lon.toFixed(4)}`,
    { headers: { Accept: "application/geo+json" } });
  if (!pRes.ok) throw new Error(`NWS returned ${pRes.status} for that location`);
  const forecastUrl = ((await pRes.json()).properties || {}).forecast;
  if (!forecastUrl) throw new Error("NWS has no forecast for that location");

  const fRes = await fetch(forecastUrl, { headers: { Accept: "application/geo+json" } });
  if (!fRes.ok) throw new Error(`NWS forecast returned ${fRes.status}`);
  const periods = (((await fRes.json()).properties) || {}).periods || [];
  if (!periods.length) throw new Error("NWS returned an empty forecast");

  // A place that was not found falls back to the state's centre, and the
  // headline says so.
  const missed = place && /^centre of /.test(located.basis || "");
  const label = missed ? `${place} not found · ${located.basis}`
    : place || located.stateCode.toUpperCase();
  const dayLike = (p) => p.name.toLowerCase();

  // The chance of rain, optionally for a named day.
  if (when === "rain" || /^rain:/.test(when)) {
    const day = when.split(":")[1];
    const wanted = day
      ? periods.filter((p) => p.name.toLowerCase().includes(day))
      : periods.slice(0, 4);
    if (!wanted.length) {
      throw new Error(`NWS's forecast reaches ${periods[periods.length - 1].name}, which doesn't include ${day}`);
    }
    const chance = (p) => {
      const v = p.probabilityOfPrecipitation && p.probabilityOfPrecipitation.value;
      return v == null ? 0 : v;
    };
    const peak = wanted.reduce((a, b) => (chance(b) > chance(a) ? b : a), wanted[0]);
    return {
      place: label, when: "chance of precipitation",
      periods: wanted.map((p) => ({ name: p.name, chance: chance(p), forecast: p.shortForecast })),
      locatedBy: located.basis,
      source: "National Weather Service forecast, no API key required",
      display: {
        title: `Chance of precipitation · ${label}`,
        subtitle: `${peak.name}: ${chance(peak)}% · forecast, not measured rainfall`,
        stats: [{ label: "peak", value: `${chance(peak)}%` }],
        rows: wanted.map((p) => ({ name: p.name, value: `${chance(p)}%`, meta: p.shortForecast })),
        note: located.basis,
        source: "NWS forecast",
      },
    };
  }

  // "high:tuesday" means Tuesday's daytime period.
  if (when === "high" || when === "low" || /^(high|low):/.test(when)) {
    const [kind, day] = when.split(":");
    const wantDaytime = kind === "high";
    const period = day
      ? periods.find((p) => p.name.toLowerCase().includes(day) && p.isDaytime === wantDaytime)
      : periods.find((p) => p.isDaytime === wantDaytime);
    if (!period && day) {
      throw new Error(`NWS's forecast reaches ${periods[periods.length - 1].name}, which doesn't include ${day}`);
    }
    if (!period) throw new Error(`NWS's forecast has no ${wantDaytime ? "daytime" : "night"} period left today`);
    return {
      place: label, when, periods: [{ name: period.name, temperature: period.temperature, unit: period.temperatureUnit, forecast: period.shortForecast }],
      locatedBy: located.basis,
      source: "National Weather Service forecast, no API key required",
      display: {
        title: `${wantDaytime ? "High" : "Low"} · ${label}`,
        subtitle: `${period.name} · forecast, not the current reading`,
        stats: [{ label: wantDaytime ? "high" : "low", value: `${period.temperature}°${period.temperatureUnit}` }],
        rows: [{ name: period.name, value: `${period.temperature}°${period.temperatureUnit}`, meta: period.shortForecast }],
        note: located.basis,
        source: "NWS forecast",
      },
    };
  }

  // A named day, tonight or tomorrow: the matching period, and its night.
  if (when !== "week" && when !== "weekend") {
    const wanted = periods.filter((p) => dayLike(p).includes(when));
    const hit = wanted.length ? wanted : periods.filter((p) => dayLike(p).startsWith(when));
    if (!hit.length) {
      throw new Error(`NWS's forecast only reaches ${periods[periods.length - 1].name} - "${when}" is outside it`);
    }
    return {
      place: label, when, periods: hit.map((p) => ({ name: p.name, temperature: p.temperature, unit: p.temperatureUnit, forecast: p.shortForecast, wind: p.windSpeed })),
      locatedBy: located.basis,
      source: "National Weather Service forecast, no API key required",
      display: {
        title: `Forecast · ${label}`,
        subtitle: hit.map((p) => p.name).join(" and "),
        stats: hit.slice(0, 3).map((p) => ({ label: p.name.split(" ")[p.name.split(" ").length - 1] === "Night" ? "low" : "high", value: `${p.temperature}°${p.temperatureUnit}` })),
        rows: hit.map((p) => ({ name: p.name, value: `${p.temperature}°${p.temperatureUnit}`, meta: p.shortForecast })),
        note: located.basis,
        source: "NWS forecast",
      },
    };
  }

  // A week: the daytime highs, labelled a forecast average.
  const days = when === "weekend"
    ? periods.filter((p) => p.isDaytime && /saturday|sunday/i.test(p.name))
    : periods.filter((p) => p.isDaytime).slice(0, 7);
  if (!days.length) throw new Error(`NWS's forecast reaches ${periods[periods.length - 1].name}, which doesn't include the weekend`);
  const temps = days.map((p) => p.temperature).filter((n) => Number.isFinite(n));
  const avg = temps.length ? Math.round(temps.reduce((a, b) => a + b, 0) / temps.length) : null;
  const unit = (days[0] && days[0].temperatureUnit) || "F";
  return {
    place: label, when: when === "weekend" ? "weekend" : "week",
    averageHigh: avg, high: temps.length ? Math.max(...temps) : null, low: temps.length ? Math.min(...temps) : null,
    days: days.map((p) => ({ name: p.name, temperature: p.temperature, forecast: p.shortForecast })),
    locatedBy: located.basis,
    source: "National Weather Service forecast, no API key required",
    display: {
      title: `Forecast week · ${label}`,
      subtitle: `${days.length}-day outlook · daytime highs`,
      stats: [
        { label: "avg high", value: `${avg}°${unit}` },
        { label: "warmest", value: `${Math.max(...temps)}°${unit}` },
        { label: "coolest", value: `${Math.min(...temps)}°${unit}` },
      ],
      rows: days.map((p) => ({ name: p.name, value: `${p.temperature}°${p.temperatureUnit}`, meta: p.shortForecast })),
      caveat: "this is the forecast for the coming week, not an average of past readings",
      note: located.basis,
      source: "NWS forecast",
    },
  };
}

const cToF = (c) => (c == null ? null : Math.round((c * 9 / 5 + 32) * 10) / 10);

// 536000 and 1320 are hard to compare at a glance; 536,000 and 1,320 are not.
function readable(n) {
  if (n == null || !Number.isFinite(Number(n))) return String(n);
  return Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

// Both weather tools resolve a state and a coordinate here.
async function resolveWeatherPoint({ state, place }) {
  let stateCode = resolveStateCode(state) || (findStateInText(state || "") || {}).code
    || (findCityInText(place || state || "") || {}).code;

  // No state and an unfamiliar place: ask USGS where anything by that name is.
  if (!stateCode && place) {
    const found = await usgsFindGauges({ place }).catch(() => null);
    const firstState = found && found.states && found.states[0];
    if (firstState) stateCode = US_STATES[firstState.toLowerCase()];
  }
  if (!stateCode) throw new Error(`don't recognize "${state || place}" as a US state or known place`);

  const point = await nwsPointFor({ stateCode, place });
  return { ...point, stateCode };
}

async function nwsConditions({ state, place }) {
  const located = await resolveWeatherPoint({ state, place });
  const stateCode = located.stateCode;
  const point = located;
  const pRes = await fetch(`https://api.weather.gov/points/${point.lat.toFixed(4)},${point.lon.toFixed(4)}`,
    { headers: { Accept: "application/geo+json" } });
  if (!pRes.ok) throw new Error(`NWS returned ${pRes.status} for that location`);
  const stationsUrl = ((await pRes.json()).properties || {}).observationStations;
  if (!stationsUrl) throw new Error("NWS has no observation stations for that location");

  const sRes = await fetch(stationsUrl, { headers: { Accept: "application/geo+json" } });
  const stations = sRes.ok ? (((await sRes.json()).features) || []) : [];
  if (!stations.length) throw new Error("no NWS observation stations near that location");

  // The nearest station is not always reporting, so walk a few.
  let obs = null, station = null;
  for (const st of stations.slice(0, 4)) {
    const id = st.properties && st.properties.stationIdentifier;
    if (!id) continue;
    const r = await fetch(`https://api.weather.gov/stations/${id}/observations/latest`,
      { headers: { Accept: "application/geo+json" } });
    if (!r.ok) continue;
    const body = await r.json();
    if (body && body.properties && body.properties.temperature && body.properties.temperature.value != null) {
      obs = body.properties;
      station = { id, name: st.properties.name };
      break;
    }
  }
  if (!obs) throw new Error("NWS stations near that location aren't reporting right now");

  const val = (k) => (obs[k] && obs[k].value != null ? obs[k].value : null);
  const tempC = val("temperature"), dewC = val("dewpoint");
  const humidity = val("relativeHumidity"), windKmh = val("windSpeed"), pressurePa = val("barometricPressure");
  const round = (n, d = 1) => (n == null ? null : Math.round(n * 10 ** d) / 10 ** d);

  const stats = [];
  if (tempC != null) stats.push({ label: "temp", value: `${cToF(tempC)}°F` });
  if (humidity != null) stats.push({ label: "humidity", value: `${round(humidity, 0)}%` });
  if (dewC != null) stats.push({ label: "dew pt", value: `${cToF(dewC)}°F` });

  const rows = [];
  if (obs.textDescription) rows.push({ name: "Conditions", value: obs.textDescription, meta: "" });
  if (tempC != null) rows.push({ name: "Air temperature", value: `${cToF(tempC)}°F / ${round(tempC)}°C`, meta: "" });
  if (humidity != null) rows.push({ name: "Relative humidity", value: `${round(humidity, 0)}%`, meta: "" });
  if (dewC != null) rows.push({ name: "Dew point", value: `${cToF(dewC)}°F / ${round(dewC)}°C`, meta: "" });
  if (windKmh != null) rows.push({ name: "Wind speed", value: `${round(windKmh * 0.621371)} mph`, meta: "" });
  if (pressurePa != null) rows.push({ name: "Pressure", value: `${round(pressurePa / 3386.39, 2)} inHg`, meta: "" });

  return {
    state: stateCode.toUpperCase(),
    place: place || undefined,
    station: station.name ? `${station.name} (${station.id})` : station.id,
    locatedBy: point.basis,
    observedAt: obs.timestamp,
    conditions: obs.textDescription,
    airTemperatureC: round(tempC), airTemperatureF: cToF(tempC),
    relativeHumidityPercent: round(humidity, 0),
    dewPointC: round(dewC), windSpeedMph: round(windKmh == null ? null : windKmh * 0.621371),
    pressureInHg: round(pressurePa == null ? null : pressurePa / 3386.39, 2),
    source: "National Weather Service (api.weather.gov), no API key required",
    display: {
      title: `Weather now · ${place || stateCode.toUpperCase()}`,
      // An observation at a named station, which can differ from weather.gov's
      // grid forecast for a city.
      subtitle: `observed at ${station.name || station.id} · ${relativeAge(obs.timestamp)}`,
      stats, rows,
      note: point.basis,
      source: "NWS",
    },
  };
}

// History for water: USGS daily values, one mean per day.
async function usgsTimeSeries({ site, place, parameter, days = 30 }) {
  const known = USGS_PARAM_CODES[parameter]
    ? { canonical: parameter, code: USGS_PARAM_CODES[parameter] }
    : findParameterInText(parameter || "") || {};
  if (!known.code) throw new Error(`don't recognize "${parameter}" as a water parameter`);

  let siteCode = /^\d{8,15}$/.test(String(site || "").trim()) ? String(site).trim() : null;
  let siteLabel = siteCode;
  // A name rather than a site number: find the gauge first.
  if (!siteCode && (place || site)) {
    const found = await usgsFindGauges({ place: place || site });
    const first = (found.gauges || [])[0];
    if (!first) throw new Error(`couldn't find a gauge for "${place || site}"`);
    siteCode = first.id;
    siteLabel = first.name;
  }
  if (!siteCode) throw new Error("name a gauge, by USGS site number or by river");

  const span = Math.max(1, Math.min(365, Math.round(Number(days) || 30)));
  const end = new Date();
  const start = new Date(end.getTime() - span * 86400000);
  const iso = (d) => d.toISOString().slice(0, 10);
  const url = "https://waterservices.usgs.gov/nwis/dv/?format=json" +
    `&sites=${siteCode}&parameterCd=${known.code}&statCd=00003&startDT=${iso(start)}&endDT=${iso(end)}`;

  const data = await fetchJson(url, "USGS Water Services");
  const ts = (data && data.value && data.value.timeSeries || [])[0];
  if (!ts) {
    return {
      site: siteCode, name: siteLabel, parameter: known.canonical, days: span, points: [],
      display: {
        title: `${known.canonical} history`,
        subtitle: `${siteLabel} reports no daily values for this parameter`,
        stats: [], rows: [],
        note: "not every gauge records every measurement - try discharge or gage height",
        source: "USGS daily values",
      },
    };
  }

  const points = ((ts.values && ts.values[0] && ts.values[0].value) || [])
    .map((p) => ({ date: String(p.dateTime).slice(0, 10), value: Number(p.value) }))
    .filter((p) => Number.isFinite(p.value) && p.value > -999998);
  const values = points.map((p) => p.value);
  const unit = (ts.variable && ts.variable.unit && ts.variable.unit.unitCode) || "";
  const mean = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  const round = (n) => (n == null ? null : Math.round(n * 100) / 100);

  // One gauge against itself over time is coherent, even for gage height.
  return {
    site: siteCode, name: ts.sourceInfo && ts.sourceInfo.siteName || siteLabel,
    parameter: known.canonical, unit, days: span,
    count: points.length,
    mean: round(mean), min: round(Math.min(...values)), max: round(Math.max(...values)),
    first: points[0], last: points[points.length - 1],
    points: points.slice(-60),
    source: "USGS daily values (daily means), no API key required",
    display: {
      title: `${known.canonical} · last ${span} days`,
      subtitle: `${ts.sourceInfo && ts.sourceInfo.siteName || siteLabel} · ${points.length} daily means`,
      stats: values.length ? [
        { label: "mean", value: `${round(mean)} ${unit}` },
        { label: "min", value: `${round(Math.min(...values))} ${unit}` },
        { label: "max", value: `${round(Math.max(...values))} ${unit}` },
      ] : [],
      rows: points.slice(-6).reverse().map((p) => ({ name: p.date, value: `${p.value} ${unit}`, meta: "" })),
      note: "daily means at one gauge - comparable over time, unlike readings across gauges",
      source: "USGS",
    },
  };
}

// One gauge's flood thresholds, category and paired USGS site.
async function nwpsGaugeDetail({ gauge }) {
  const id = String(gauge || "").trim().toUpperCase();
  if (!id) throw new Error("name a gauge, by its NWPS id (e.g. ACKI1)");
  const data = await fetchJson(`https://api.water.noaa.gov/nwps/v1/gauges/${encodeURIComponent(id)}`,
    "NOAA's National Water Prediction Service");

  const observed = (data.status && data.status.observed) || {};
  const forecast = (data.status && data.status.forecast) || {};
  const categories = (data.flood && data.flood.categories) || {};
  // NWPS writes -9999 for an undefined threshold.
  const thresholds = Object.entries(categories)
    .map(([name, c]) => ({ name, stage: c && c.stage }))
    .filter((t) => Number.isFinite(t.stage) && t.stage > -9000);

  return {
    gauge: id,
    name: data.name,
    state: data.state && data.state.abbreviation,
    usgsId: data.usgsId || null,
    observed: { stage: observed.primary, unit: observed.primaryUnit, category: FLOOD_LABEL[observed.floodCategory] || observed.floodCategory, at: observed.validTime },
    forecast: { stage: forecast.primary, category: FLOOD_LABEL[forecast.floodCategory] || forecast.floodCategory },
    floodThresholds: thresholds,
    source: "NOAA National Water Prediction Service, no API key required",
    display: {
      title: `${data.name || id}`,
      subtitle: [data.state && data.state.abbreviation, observed.primary != null ? `${observed.primary} ${observed.primaryUnit || ""}` : null,
        FLOOD_LABEL[observed.floodCategory] || observed.floodCategory].filter(Boolean).join(" · "),
      stats: thresholds.slice(0, 3).map((t) => ({ label: t.name, value: `${t.stage} ${observed.primaryUnit || "ft"}` })),
      rows: [
        observed.primary != null ? { name: "Observed now", value: `${observed.primary} ${observed.primaryUnit || ""}`, meta: observed.validTime ? relativeAge(observed.validTime) : "" } : null,
        forecast.primary != null ? { name: "Forecast", value: `${forecast.primary} ${observed.primaryUnit || ""}`, meta: FLOOD_LABEL[forecast.floodCategory] || "" } : null,
        data.usgsId ? { name: "USGS gauge", value: data.usgsId, meta: "same site in USGS data" } : null,
      ].filter(Boolean),
      note: thresholds.length ? "stats are this gauge's own flood thresholds" : "no flood thresholds defined for this gauge",
      source: "NOAA NWPS",
    },
  };
}

// Available on every route: a data question does not depend on the page.
const DATA_TOOLS = [
  {
    name: "waterCurrentConditions",
    run: usgsCurrentConditions,
    description: "Look up current water readings at USGS stream gauges in a US state, without navigating to or clicking anything on any page. Use this to ANSWER a question about water conditions (e.g. 'what is the gage height in Alaska', 'how high is the discharge in Idaho'), as opposed to changing what a page displays.",
    parameters: {
      type: "object",
      properties: {
        state: { type: "string", description: "US state name or two-letter code, e.g. Alaska or AK" },
        parameter: { type: "string", description: "which measurement: discharge, gage height, water temperature, specific conductance, dissolved oxygen, pH, turbidity, or precipitation" },
        nameContains: { type: "string", description: "optional filter on the gauge name, e.g. a river or town, to narrow a statewide answer to one place" },
      },
      required: ["state", "parameter"],
    },
  },
  {
    name: "weatherConditions",
    run: nwsConditions,
    description: "Current weather at the nearest National Weather Service station: air temperature, relative humidity, dew point, wind speed, barometric pressure and sky conditions. Use for weather questions - USGS measures water, not air.",
    parameters: {
      type: "object",
      properties: {
        state: { type: "string", description: "US state name or two-letter code" },
        place: { type: "string", description: "optional city or place to locate the nearest station" },
      },
      required: ["state"],
    },
  },
  {
    name: "weatherForecast",
    run: nwsForecast,
    description: "National Weather Service forecast for a coming day or the week ahead - use for questions naming a day ('temperature on Friday'), tomorrow, tonight, or a week. weatherConditions answers 'right now' instead.",
    parameters: {
      type: "object",
      properties: {
        state: { type: "string", description: "US state name or two-letter code" },
        place: { type: "string", description: "optional city or place" },
        when: { type: "string", description: "a weekday name, tonight, tomorrow, or week" },
      },
      required: ["when"],
    },
  },
  {
    name: "waterHistory",
    run: usgsTimeSeries,
    description: "Daily values at one gauge over a period - use for questions about the past week, month or year at a named river or USGS site number, such as average discharge last month.",
    parameters: {
      type: "object",
      properties: {
        place: { type: "string", description: "river or gauge name" },
        site: { type: "string", description: "USGS site number, if known" },
        parameter: { type: "string", description: "discharge, gage height, water temperature, ..." },
        days: { type: "number", description: "how many days back, up to 365; defaults to 30" },
      },
      required: ["parameter"],
    },
  },
  {
    name: "waterGaugeDetail",
    run: nwpsGaugeDetail,
    description: "One river gauge's full record: its flood thresholds, current and forecast stage, and the USGS site it pairs with. Use for 'how close to flooding is this gauge'.",
    parameters: {
      type: "object",
      properties: { gauge: { type: "string", description: "NWPS gauge id, e.g. ACKI1" } },
      required: ["gauge"],
    },
  },
  {
    name: "waterFindGauges",
    run: usgsFindGauges,
    description: "Find USGS gauges anywhere in the country by the name of a river, creek, lake or landmark, and optionally report a measurement at them. Use when a place is named but no state is - e.g. 'water temperature of the Bighorn River'.",
    parameters: {
      type: "object",
      properties: {
        place: { type: "string", description: "river, creek, lake or landmark name, e.g. Bighorn River" },
        parameter: { type: "string", description: "optional measurement: discharge, gage height, water temperature, ..." },
        state: { type: "string", description: "optional state, to pick between rivers that share a name - e.g. CA" },
      },
      required: ["place"],
    },
  },
  {
    name: "waterFloodStatus",
    run: nwpsFloodStatus,
    description: "Check which river gauges in a US state are at or above flood action stage, observed or forecast. Use for questions about flooding, high water, or whether rivers are near flood stage.",
    parameters: {
      type: "object",
      properties: { state: { type: "string", description: "US state name or two-letter code" } },
      required: ["state"],
    },
  },
  {
    name: "waterAlerts",
    run: nwsAlerts,
    description: "List active National Weather Service alerts for a US state - flood watches, warnings and advisories by default. Use for questions about warnings, watches, or advisories currently in effect.",
    parameters: {
      type: "object",
      properties: {
        state: { type: "string", description: "US state name or two-letter code" },
        floodOnly: { type: "boolean", description: "true (default) for flood-related alerts only; false for every active alert" },
      },
      required: ["state"],
    },
  },
];

/* ---------------------------------------------------------------------------
 * Model-free matching against a page's own controls: inventory() gives every
 * control a label and a selector, so "click year to date" can be matched
 * directly. It refuses to guess; ambiguous phrasing is left to the model.
 */
const STOP_WORDS = new Set([
  "the", "a", "an", "to", "on", "in", "of", "for", "and", "or", "is", "are",
  "please", "click", "press", "select", "choose", "set", "show", "switch",
  "change", "toggle", "open", "me", "my", "it", "this", "that", "button",
  "option", "tab", "give", "get", "want", "would", "like", "can", "you",
  // Pronouns pointing back to an earlier step, never a name.
  "them", "they", "these", "those",
]);

// Accents are folded before comparing, so "Español" matches.
function foldAccents(text) {
  try { return String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, ""); }
  catch (e) { return String(text || ""); }
}

/* A short unit after a number, written out: "500yr" matches "500 year".
 * Only after a number, so "min temperature" is untouched.
 */
const UNIT_SHORT = { yr: "year", yrs: "years", hr: "hour", hrs: "hours", wk: "week", wks: "weeks",
  mo: "month", mos: "months", mth: "month", mths: "months", min: "minute", mins: "minutes",
  sec: "second", secs: "seconds", dy: "day", dys: "days" };
const UNIT_AFTER_NUMBER = new RegExp(`(\\d)[\\s-]?(${Object.keys(UNIT_SHORT).join("|")})\\b`, "gi");
function spelledUnits(text) {
  return String(text || "").replace(UNIT_AFTER_NUMBER, (_, d, u) => `${d} ${UNIT_SHORT[u.toLowerCase()]}`);
}

/* The instruction with the conversation taken off: greetings, hedges and
 * "please" at either end. Repeated until nothing more comes off, since they
 * stack; the content is never touched.
 */
const COURTESY_LEAD = new RegExp("^\\s*(?:"
  + "hey|hi|hello|ok|okay|so|um|well|now|just|kindly|please|pls|plz|thanks"
  + "|could\\s+(?:you|u)|can\\s+(?:you|u)|would\\s+(?:you|u)|will\\s+(?:you|u)"
  + "|(?:i|id|i'd)\\s+(?:want|need|wanna|would\\s+like|like)(?:\\s+to)?"
  + "|(?:i|id|i'd)\\s+(?:want|need)\\s+(?:to\\s+)?see"
  + "|let(?:'|\u2019)?s|lets|help\\s+me|try\\s+to|go\\s+ahead\\s+and|for\\s+me"
  + ")\\b[\\s,:]*", "i");
// A separator before the tail, and no "ok": "outlook" must not lose "ok".
const COURTESY_TAIL = new RegExp("(?:^|[\\s,])+(?:"
  + "for\\s+me|please|pls|plz|thanks|thank\\s+you|thx|if\\s+(?:you\\s+)?can"
  + "|if\\s+possible|would\\s+you"
  + ")\\s*[.!?]*\\s*$", "i");
function plainlyPut(instruction) {
  let t = String(instruction || "").trim();
  // Bounded, in case the whole request is courtesy.
  for (let i = 0; i < 6; i++) {
    const before = t;
    t = t.replace(COURTESY_LEAD, "").replace(COURTESY_TAIL, "").trim();
    if (t === before || !t) break;
  }
  // "Turn the map off" becomes "turn off the map".
  t = t.replace(/^(\s*(?:please\s+)?(?:turn|switch))\s+((?:(?!\bto\b)[^,])+?)\s+(on|off)\s*$/i, "$1 $3 $2");
  // Nothing left: fall back to the original.
  return t || String(instruction || "").trim();
}

/* Everyday ways of asking for something on, off, open or shut, rewritten
 * plainly ("get rid of the bridges" -> "turn off the bridges").
 */
const SAID_PLAINLY = [
  [/^(?:get\s+rid\s+of|take\s+away|stop\s+showing|do\s+not\s+show|don'?t\s+show|no\s+more)\s+(.+)$/i, "turn off $1"],
  [/^take\s+(.+?)\s+off(?:\s+(?:of\s+)?(?:the\s+)?(?:map|screen|page|view))?$/i, "turn off $1"],
  [/^remove\s+(.+?)\s+from\s+(?:the\s+)?(?:map|screen|page|view)$/i, "turn off $1"],
  [/^(?:i\s+(?:want|would\s+like|'d\s+like|need|wanna)\s+(?:to\s+)?see|let\s+me\s+see|see|bring\s+up|pull\s+up|look\s+at|have\s+a\s+look\s+at)\s+(.+)$/i, "show $1"],
  [/^(?:put|add|place)\s+(.+?)\s+(?:on|to|onto)\s+(?:the\s+)?(?:map|screen|page|view)$/i, "turn on $1"],
  [/^show\s+(?:me\s+|us\s+)?where\s+(.+?)\s+(?:are|is)(?:\s+located)?$/i, "show $1"],
  [/^(?:minimi[sz]e|fold\s+up)\s+(.+)$/i, "collapse $1"],
  [/^(?:maximi[sz]e|unfold)\s+(.+)$/i, "expand $1"],
];
// A phrasal verb's own "on" or "off": "log off", "sign on", "drop off".
const PHRASAL_LEAD = /^(?:log|sign|drop|kick|back|take|put|set|carry|go|come|cut|pass|hold|write|lay|jump|hop|try|call|top|tip|bring|let|dim|cool|ease|level|pay|rip|round|sell|wear|work|play|show|turn|switch|check|move|get|keep|hang|head|start|log)\b/i;
// Which of these need the page's names: a bare "add" or "remove" is a layer
// only where the page has no Add or Remove control.
function needsNamesToRestate(text) {
  const t = plainlyPut(text);
  return /^(?:add|remove)\s/i.test(t) || /\s(?:on|off)$/i.test(t) || bareName(t);
}
// A bare control name ("buildings") is a press of it, where one is called that.
function bareName(t) {
  const words = String(t || "").trim().split(/\s+/);
  return words.length >= 1 && words.length <= 4 && !CONTROL_VERB.test(t) && !QUESTION_LED.test(t) && !/[?]/.test(t);
}
const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20, thirty: 30 };
function restateRequest(text, labels = []) {
  let t = plainlyPut(text);
  // "Back one day" names the button written "Back 1 Day".
  t = t.replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|thirty)\s+(day|days|hour|hours|hr|hrs|week|weeks|month|months|year|years|minute|minutes|min|second|seconds|step|steps|page|pages)\b/gi,
    (m, n, u) => `${NUMBER_WORDS[n.toLowerCase()]} ${u}`);
  for (const [re, to] of SAID_PLAINLY) if (re.test(t)) { t = t.replace(re, to); break; }
  const flatT = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const m = t.match(/^(add|remove)\s+(.+)$/i);
  if (m && !labels.some((l) => new RegExp(`\\b${m[1]}\\b`, "i").test(l))) t = `${/^add$/i.test(m[1]) ? "turn on" : "turn off"} ${m[2]}`;
  const st = t.match(/^((?:the\s+)?[a-z][a-z0-9&' -]{1,40}?)\s+(on|off)$/i);
  if (st && !CONTROL_VERB.test(st[1]) && !PHRASAL_LEAD.test(st[1]) && st[1].trim().split(/\s+/).length <= 5
    && !labels.some((l) => flatT(l) === flatT(t))) t = `turn ${st[2].toLowerCase()} ${st[1]}`;
  if (bareName(t) && flatT(t) && labels.some((l) => flatT(l) === flatT(t).replace(/^the\s+/, ""))) t = `click ${t}`;
  return t;
}

// "off" after turn or switch is part of the verb, like "on"; a setting called
// Off is still a name.
const OFF_PARTICLE = /\b(?:turn|turned|switch|switched|toggle|flip|shut)\b(?:\s+\S+){0,4}?\s+off\b/i;
function meaningfulWords(text) {
  const words = meaningfulWordsAll(text);
  return OFF_PARTICLE.test(String(text || "")) ? words.filter((w) => w !== "off") : words;
}
function meaningfulWordsAll(text) {
  return foldAccents(spelledUnits(text))
    .toLowerCase()
    // A possessive is the word ("today's" -> "today").
    .replace(/([a-z])['’]s\b/g, "$1")
    .split(/[^a-z0-9]+/)
    // Single characters are kept: a lone digit ("7-day") or letter ("x" closes a
    // panel). A transposed stop word ("teh") is still a stop word; only
    // transpositions, so "for" is not "far".
    .filter((w) => (w.length > 1 || /^[a-z0-9]$/.test(w))
      && !STOP_WORDS.has(w) && !transposedStopWord(w));
}

let TRANSPOSED_STOPS = null;
function transposedStopWord(word) {
  if (!TRANSPOSED_STOPS) {
    TRANSPOSED_STOPS = new Set();
    for (const stop of STOP_WORDS) {
      if (stop.length < 3) continue;
      for (let i = 0; i + 1 < stop.length; i++) {
        const swapped = stop.slice(0, i) + stop[i + 1] + stop[i] + stop.slice(i + 2);
        if (swapped !== stop && !STOP_WORDS.has(swapped)) TRANSPOSED_STOPS.add(swapped);
      }
    }
  }
  return TRANSPOSED_STOPS.has(String(word || "").toLowerCase());
}

// Naming an end state ("enable the layer") is done when the state holds,
// not when something is pressed.
const STATE_COMMAND = /\b(enable|disable|select|check|uncheck|tick|turn\s+(on|off)|switch\s+(on|off))\b/i;

// Asking to be told something, not for something to be done: these end in an
// answer, never a list of buttons.
/* Is this a question about what the page says? Explain, describe and "what
 * is" are; a yes/no or "which" question is when it points at what is in
 * front of it (shown here, this map, right now).
 */
// "Read this page" is a request to read, not a control to find.
const ASKING_TO_READ_PLAINLY =
  /^\s*(?:please\s+)?(?:explain|describe|summari[sz]e|interpret|tell\s+me|read\s+(?:me\s+)?(?:this|the|what)\b|what\s+(?:is|are|does|do)\b|how\s+(?:much|many)\b|why\b)/i;
// Also a question opening with a preposition ("At what gage height...").
const A_QUESTION =
  /^\s*(?:please\s+)?(?:(?:at|in|on|by|from|to|for|of|with|under|after|before|since|until|above|below)\s+(?:what|which|how|when|where|whom)\b|(?:is|are|was|were|does|do|did|has|have|which|what|how|where|when|who|why|can\s+you\s+tell)\b)/i;
// A request whose action depends on something it must first find out.
const IS_CONDITIONAL =
  /^\s*(?:only\s+)?(?:if|when(?:ever)?|unless)\b|\b(?:otherwise|or\s+else|unless|depending\s+on|if\s+(?:it|there|the|this|that)\b)/i;

// What a reader says when the page does not hold the answer: the sentence
// the read prompt asks for, and the ways a small model says it anyway.
const PAGE_DOES_NOT_SAY =
  /\b(?:not\s+on\s+this\s+page|(?:does|do)\s*n[o']t\s+(?:say|show|answer|mention|provide|include|contain)|(?:is|are)\s*n[o']t\s+(?:shown|mentioned|provided|given|available)|no\s+(?:information|data|values?)\s+(?:about|on|for)|cannot\s+(?:tell|be\s+determined|determine|answer)|can'?t\s+(?:tell|answer|determine)|not\s+enough\s+information)\b/i;
// "What should I do" asks to be taken somewhere (a Contact link), not read.
const ASKING_WHAT_I_DO = /\b(?:do|can|should|could|would|will|must)\s+i\b|\bi\s+(?:need|want|have)\s+to\b/i;
// Any question is read first, pointing at the page or not; a reading that
// finds no answer falls through to the controls.
/* Whether a reader's reply only admits it has no answer. A hedged answer ("the
 * page does not say exactly, but ... 1972") is still an answer.
 */
function admitsNoAnswer(text) {
  const t = String(text || "").trim();
  if (!t) return true;
  if (/^["'(\s]*not on this page\b/i.test(t)) return true;
  if (!PAGE_DOES_NOT_SAY.test(t)) return false;
  const carries = /\d/.test(t) || /\b(?:but|however|although|though|while|instead|only)\b|;/i.test(t) || t.length > 180;
  return !carries;
}

// "According to X, ..." is still a question about the page, not a press of X.
const NAMED_SOURCE = /^\s*(?:according\s+to|based\s+on|per)\s+[^,?]{1,80},\s*/i;
// "Which X can I see" and other which/what questions with an "I" ask what
// the page offers: read first, falling through to the controls if the reading
// finds nothing. "What can I do here" stays a request about doing.
const WHICH_CAN_I = /^\s*(?:please\s+)?(?:which|what)(?:\s+[\w'’-]+){0,3}?\s+(?:can|could|would|should|do)\s+i\b/i;
// A count or an amount is read ("how many times should I click search").
const HOW_MUCH = /^\s*(?:please\s+)?how\s+(?:many|much|often|long)\b/i;
const ASKING_TO_READ = {
  test: (s) => {
    const t = String(s || "").replace(NAMED_SOURCE, "");
    // Bare "what can I do here" is about this tool, and gets its card.
    if (/^\s*what\s+can\s+i\s+do(?:\s+here)?\s*\??\s*$/i.test(t)) return false;
    return (!ASKING_WHAT_I_DO.test(t) || WHICH_CAN_I.test(t) || HOW_MUCH.test(t))
      && (ASKING_TO_READ_PLAINLY.test(t) || A_QUESTION.test(t));
  },
};

// A name of two words or more, small ones included, said as it is written.
function saidWordForWord(label, said) {
  const flatOf = (t) => ` ${foldAccents(String(t || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  const own = flatOf(label);
  const n = own.trim().split(" ").length;
  // Said with its small words, or three or more words in order. Two plain words
  // are not enough ("flood inundation" is both a panel title and a layer).
  return n >= 2 && (n > meaningfulWords(String(label || "")).length || n >= 3) && flatOf(said).includes(own);
}
function scoreControl(control, words, phrase, opts = {}) {
  const label = foldAccents(control.label || "").toLowerCase();
  if (!label) return 0;
  // A hidden input cannot be clicked, typed into or seen.
  if (String(control.type || "").toLowerCase() === "hidden") return 0;
  let score = 0;
  if (phrase && label.includes(phrase)) score += 10 + phrase.length / 10;
  // A trailing "(Step 1 of 3 ...)" says where a control is, not what it is.
  const own = label.replace(/\s*\([^()]*\)\s*$/, "") || label;
  let ownHits = 0;
  for (const w of words) {
    const hit = wordMatchesText(w, own) || wordMatchesText(w, label);
    const inName = own === label || !!wordMatchesText(w, own);
    if (hit && inName) ownHits++;
    if (hit === "exact") score += inName ? 2 : 1;
    else if (hit === "fuzzy") score += inName ? 1.5 : 0.75; // below exact, never instead of it
  }
  // A one-word name that is itself in the request ("use UTC time" names the UTC
  // radio), when the rest of the request is the control's own group.
  const oneWord = own.trim();
  if (oneWord.length >= 3 && !/[\s]/.test(oneWord) && !CONTROL_VERB.test(oneWord) && words.includes(oneWord)) {
    const groupName = String(control.name || "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
    const others = words.filter((w) => w !== oneWord && !CONTROL_VERB.test(w) && !verbFamily(w) && !/^(?:use|go)$/.test(w));
    if (others.every((w) => wordMatchesText(w, groupName))) score += 4;
  }
  if (label === phrase) score += 10;
  // A name said word for word, small words included ("zoom in").
  if (opts.said && saidWordForWord(control.label, opts.said)) score += 10;
  // The domain's multi-word synonyms, as whole phrases ("water level" is "Gage
  // height"). Scored like a fuzzy hit, so the page's own word still wins.
  if (phrase) {
    const asked = conceptsInPhrase(phrase);
    if (asked.size) {
      const has = conceptsInPhrase(control.label || "");
      let shared = 0;
      for (const g of asked) if (has.has(g)) shared++;
      if (shared) score += 1.5 * shared;
    }
  }
  // Compared with filler stripped on both sides, so a label named word for word
  // registers as a whole-label match.
  if (phrase && meaningfulWords(control.label || "").join(" ") === phrase) score += 10;
  // The same with the verb taken off both sides ("enable flood inundation" vs
  // "Flood Inundation").
  const subjectOnly = (ws) => ws.filter((w) => !verbFamily(w) && !CONTROL_VERB.test(w)).join(" ");
  const askedFor = subjectOnly(words);
  if (askedFor && subjectOnly(meaningfulWords(control.label || "")) === askedFor) score += 10;
  // Options count too (a "Variable" dropdown holding "Precipitation"), scored
  // below a label hit.
  for (const o of control.options || []) {
    const text = String(o.text || o.value || "").toLowerCase();
    if (!text) continue;
    if (text === phrase) score += 8;
    else if (words.some((w) => wordMatchesText(w, text) === "exact")) score += 3;
    else if (words.some((w) => wordMatchesText(w, text))) score += 2.5;
  }
  // A low-confidence row is a cursor:pointer guess, not a known control.
  if (control.confidence === "low") score -= 1.5;

  // Between two controls of the same name, the visible one (sites carry their
  // search twice). A small penalty, smaller when something opens it, so it never
  // outweighs a real name match.
  if (score > 0 && control.hidden) score -= control.revealedBy ? 0.5 : 2;

  // An open panel's title is not something to switch on: disqualified when an
  // end state was asked for (water.noaa.gov's "Flood Inundation" accordion vs
  // its layer checkbox). Closed, it is exactly what needs pressing.
  if (opts.wantsState && control.opensPanel && control.expanded === true) return 0;

  // Something you can switch on beats a link of the same name (a navbar link vs
  // a map layer). Only among controls that matched a word.
  const kind = String(control.kind || "").toLowerCase();
  const type = String(control.type || "").toLowerCase();
  // Only for a control named by its own words, not by its step context.
  if (score > 0 && ownHits > 0 && (type === "checkbox" || type === "radio" || kind === "checkbox"
      || kind === "select" || (control.options && control.options.length))) {
    score += 3;
  }

  // Where the request carries text, a control that can hold text beats one that
  // cannot (a search box over its submit button).
  if (score > 0 && opts.wantsText) {
    if (TEXT_INPUT_KINDS.has(type) || kind === "textarea") score += 4;
    else if (kind === "button" || type === "submit" || type === "button") score -= 1;
  }
  return score;
}

// Typo tolerance for controls. Exact matches are tried first and score
// higher. A slightly larger budget than for data words: labels on one page
// collide less, and refusing "zom in" means nothing happens.
function controlTypoBudget(word) {
  if (word.length < 4) return 0;
  if (word.length < 6) return 1;
  return word.length >= 9 ? 2 : 1;
}

// Which concepts a word belongs to, from ENV_VOCAB, built once on first use.
let SYNONYM_INDEX = null;
let SYNONYM_PHRASES = null;
function synonymGroupsFor(word) {
  if (!SYNONYM_INDEX) {
    SYNONYM_INDEX = new Map();
    const add = (token, group) => {
      const t = String(token || "").toLowerCase().trim();
      // Single letters and two-letter codes belong to too much to be useful.
      if (t.length < 3) return;
      if (!SYNONYM_INDEX.has(t)) SYNONYM_INDEX.set(t, new Set());
      SYNONYM_INDEX.get(t).add(group);
    };
    try {
      const v = (typeof ENV_VOCAB !== "undefined" && ENV_VOCAB) || {};
      SYNONYM_PHRASES = new Map();
      // Both tables: what a gauge measures and what the page offers (legend, table,
      // download...).
      for (const [group, words] of Object.entries(v.conceptGroups || v.parameters || {})) {
        for (const phrase of words || []) {
          const t = String(phrase).toLowerCase().trim();
          // Multi-word synonyms are kept whole, or "water" alone would mean water
          // temperature.
          if (!/\s/.test(t)) add(t, group);
          else {
            if (!SYNONYM_PHRASES.has(group)) SYNONYM_PHRASES.set(group, []);
            SYNONYM_PHRASES.get(group).push(t);
          }
        }
      }
    } catch (e) { /* no vocabulary loaded; matching carries on without it */ }
  }
  return SYNONYM_INDEX.get(String(word || "").toLowerCase()) || new Set();
}

/* Which concepts a whole phrase names, single words and multi-word names
 * alike. Longest first; a matched phrase consumes its words.
 */
// Words of the request its named concepts do not cover. Framing words are not
// content ("where are the numbers" is the numbers).
const CONCEPT_FRAMING = new Set([
  "where", "what", "whats", "which", "how", "here", "there", "now", "today",
  "page", "site", "map", "chart", "graph", "data", "value", "values", "current",
]);
function leftOverOfConcepts(text, groups) {
  const covered = new Set();
  for (const g of groups) {
    for (const phrase of (SYNONYM_PHRASES && SYNONYM_PHRASES.get(g)) || []) {
      for (const w of String(phrase).split(/\s+/)) covered.add(w);
    }
  }
  return meaningfulWords(text).filter((w) => {
    if (covered.has(w) || CONCEPT_FRAMING.has(w)) return false;
    if (verbFamily(w) || CONTROL_VERB.test(w)) return false;
    return !synonymGroupsFor(w).size;
  });
}

// Built once: called for the request and every control's label.
let ALL_CONCEPT_PHRASES = null;
function allConceptPhrases() {
  if (!ALL_CONCEPT_PHRASES) {
    synonymGroupsFor("");                       // builds the indexes if needed
    const phrases = [];
    for (const [group, list] of (SYNONYM_PHRASES || new Map())) {
      for (const phrase of list) phrases.push({ group, phrase });
    }
    phrases.sort((a, b) => b.phrase.length - a.phrase.length);
    ALL_CONCEPT_PHRASES = phrases;
  }
  return ALL_CONCEPT_PHRASES;
}

function conceptsInPhrase(text) {
  const found = new Set();
  let flat = ` ${String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  if (flat.trim().length < 2) return found;
  for (const { group, phrase } of allConceptPhrases()) {
    if (flat.includes(` ${phrase} `)) {
      found.add(group);
      flat = flat.replace(` ${phrase} `, "  ");
    }
  }
  for (const w of flat.split(/\s+/)) {
    for (const g of synonymGroupsFor(w)) found.add(g);
  }
  return found;
}

const PERIOD_FORMS = [
  ["hour", "hours", "hr", "hrs", "hourly"], ["minute", "minutes", "min", "mins"], ["second", "seconds", "sec", "secs"],
  ["day", "days", "daily"], ["week", "weeks", "wk", "wks", "weekly"], ["month", "months", "mo", "mos", "monthly"],
  ["year", "years", "yr", "yrs", "yearly", "annual", "annually"],
];
function wordMatchesText(rawWord, rawText) {
  const word = foldAccents(spelledUnits(rawWord)).toLowerCase();
  const text = foldAccents(spelledUnits(rawText)).toLowerCase();
  if (!word || !text) return false;
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Short words match whole words only ("go" is not "Government").
  const boundary = word.length <= 3 ? "\\b" : "";
  if (new RegExp(`\\b${escaped}${boundary}`).test(text)) return "exact";

  // Plurals are the same word ("7 day" vs "7 days", "facility" vs "facilities").
  const others = [word.endsWith("s") ? word.slice(0, -1) : `${word}s`];
  // A period's forms are one word ("hourly" is "1 hr"). An abbreviation counts
  // only after a number ("min temperature" is a minimum).
  const family = PERIOD_FORMS.find((f) => f.includes(word));
  if (family) {
    for (const f of family) {
      if (f === word) continue;
      if (f.length <= 3 && f !== "day") { if (new RegExp(`\\d\\s*${f}s?\\b`).test(text)) return "exact"; continue; }
      others.push(f);
    }
  }
  if (/[^aeiou]y$/.test(word)) others.push(`${word.slice(0, -1)}ies`);
  if (/ies$/.test(word)) others.push(`${word.slice(0, -3)}y`);
  if (/(?:s|x|z|ch|sh)$/.test(word)) others.push(`${word}es`);
  if (/(?:s|x|z|ch|sh)es$/.test(word)) others.push(word.slice(0, -2));
  for (const other of others) {
    if (other.length <= 2) continue;
    const esc = other.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${esc}\\b`).test(text)) return "exact";
  }

  // Closed-up and spaced compounds match ("Dewpoint" vs "Dew Point"), for long
  // words only.
  if (word.length >= 5 && String(text).replace(/[^a-z0-9]+/g, "").includes(word.replace(/[^a-z0-9]+/g, ""))) {
    return "exact";
  }

  // A multi-word value needs a sliding window across the text.
  if (/\s/.test(word)) {
    const parts = word.split(/\s+/);
    const tokens = String(text).split(/[^a-z0-9]+/).filter(Boolean);
    for (let i = 0; i + parts.length <= tokens.length; i++) {
      const window = tokens.slice(i, i + parts.length).join(" ");
      const allowed = controlTypoBudget(word.length > window.length ? word : window);
      if (allowed && editDistance(window, word) <= allowed) return "fuzzy";
    }
    return false;
  }

  // ENV_VOCAB synonyms (flow is discharge, stage is gage height), ranked as a
  // fuzzy hit so the page's own word wins.
  const groups = synonymGroupsFor(word);
  if (groups.size) {
    for (const token of String(text).split(/[^a-z0-9]+/)) {
      if (!token || token === word) continue;
      for (const g of synonymGroupsFor(token)) if (groups.has(g)) return "fuzzy";
    }
    // And the concept's multi-word names ("swe" is snow water equivalent).
    const flat = String(text).replace(/[^a-z0-9]+/g, " ").trim();
    for (const g of groups) {
      for (const phrase of (SYNONYM_PHRASES && SYNONYM_PHRASES.get(g)) || []) {
        if (flat.includes(phrase)) return "fuzzy";
      }
    }
  }

  for (const token of String(text).split(/[^a-z0-9]+/)) {
    if (!token) continue;
    // The longer word sets the budget: "sat" vs "satellite" is not a typo.
    const allowed = controlTypoBudget(token.length > word.length ? token : word);
    if (!allowed) continue;
    if (Math.abs(token.length - word.length) > allowed) continue;
    if (editDistance(token, word) <= allowed) return "fuzzy";
  }
  return false;
}

// Which instruction words a control accounts for, so several controls can
// divide one instruction.
function wordsCoveredBy(control, words) {
  const label = foldAccents(control.label || "").toLowerCase();
  const optionText = [...(control.options || []), ...(control.childOptions || [])]
    .map((o) => foldAccents(o.text || o.value || "").toLowerCase()).join(" ");
  // Including the control's name attribute ("time" in "use UTC time" is the
  // timeZone group).
  const groupName = String(control.name || "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
  const hay = `${label} ${optionText} ${groupName}`;
  const hit = words.filter((w) => wordMatchesText(w, hay));
  // A control matched only by the verb has not been matched ("enable" vs
  // "Enabled").
  const subject = hit.filter((w) => !verbFamily(w) && !CONTROL_VERB.test(w));
  if (subject.length) return hit;

  // Unless the whole label is that word: "Close", "Search", "Reset" are button
  // names too. Compared word for word with filler dropped ("Close button").
  const bareWords = meaningfulWords(label);
  if (bareWords.length && bareWords.every((w) => hit.includes(w))) return hit;
  return [];
}

// Picks the option inside a <select> that the instruction named.
function matchOption(control, words) {
  const options = control.options || [];
  if (!options.length) return null;
  // Every option is scored and a whole match beats a partial one ("30 day"
  // must not pick "1 day" on the word "day").
  const phrase = words.join(" ");
  // A word that names the dropdown does not name an option ("lower basin" in a
  // Basin select picks Lower Colorado). The option texts come off the label
  // first.
  const ownName = (() => {
    let t = ` ${String(control.label || "").toLowerCase()} `;
    for (const o of options) {
      const ot = String(o.text || "").toLowerCase().trim();
      if (ot) t = t.split(ot).join(" ");
    }
    return t;
  })();
  const naming = new Set(words.filter((w) => wordMatchesText(w, ownName) === "exact"));
  let best = null, bestScore = 0;
  for (const o of options) {
    const text = String(o.text || o.value || "").toLowerCase();
    if (!text) continue;
    let score = 0;
    if (meaningfulWords(text).join(" ") === phrase) score += 10;
    for (const w of words) {
      if (naming.has(w)) continue;
      const hit = wordMatchesText(w, text);
      if (hit === "exact") score += 2;
      else if (hit) score += 1;   // fuzzy, below exact, never instead of it
    }
    if (score > bestScore) { best = o; bestScore = score; }
  }
  return bestScore > 0 ? best : null;
}

// What to do to a checkbox; with no verb, tick it.
const TURN_ON = /\b(turn on|enable|activate|show|tick|check|add|include|display|select)\b/i;
const TURN_OFF = /\b(turn off|disable|deactivate|hide|untick|uncheck|remove|exclude|clear|deselect|unselect)\b/i;

function checkboxIntent(instruction) {
  if (TURN_OFF.test(instruction)) return false;
  if (TURN_ON.test(instruction)) return true;
  return true;
}

// The text to type: a quoted string, else what follows a search cue, else the
// leftover words. CONTROL_NOUNS name the control, not its content ("open the
// search box").
const CONTROL_NOUNS = /\b(box|bar|field|input|form|textbox|text box|widget|control|panel)\b/gi;

function valueToType(instruction, control) {
  const quoted = (instruction || "").match(/["']([^"']{2,60})["']/);
  if (quoted) return quoted[1];

  const cue = (instruction || "").match(/\b(?:search(?:\s+for)?|look\s*up|find|type|enter|query)\b[:\s]+(.{2,60})$/i);
  if (cue) {
    const cleaned = cue[1]
      .replace(/\s+(in|into|on)\s+the\s+(search|box|field|bar).*$/i, "")
      .replace(CONTROL_NOUNS, " ")
      .replace(/\b(the|a|an)\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    // Nothing left but the control's own name: there is no query here.
    return cleaned.length >= 2 ? cleaned : null;
  }

  const label = (control.label || "").toLowerCase();
  const leftovers = meaningfulWords(instruction)
    .filter((w) => !label.includes(w) && !CONTROL_NOUNS.test(w));
  CONTROL_NOUNS.lastIndex = 0; // the /g flag makes .test stateful
  return leftovers.length ? leftovers.join(" ") : null;
}

const TEXT_INPUT_KINDS = new Set(["text", "search", "email", "url", "tel", "number", "textarea"]);

function toolCallFor(control, words, instruction = "") {
  const kind = String(control.kind || "").toLowerCase();
  const type = String(control.type || "").toLowerCase();

  // A custom segmented control: press the named child, not the container.
  if (control.childOptions && control.childOptions.length) {
    const pick = matchOption({ options: control.childOptions }, words);
    const chosen = pick && control.childOptions.find((o) => o.text === pick.text);
    if (chosen) return { name: "pageClick", args: { selector: chosen.selector } };
  }

  if (kind === "select" || (control.options && control.options.length)) {
    const option = matchOption(control, words);
    // A dropdown named with no value: click it open, as a person would.
    if (!option) {
      const named = words.some((w) => !verbFamily(w) && !CONTROL_VERB.test(w)
        && wordMatchesText(w, String(control.label || "").toLowerCase()));
      if (named) return { name: "pageClick", args: { selector: control.selector } };
    }
    if (!option) return null;
    // A select may need its form submitted too; submit() stands down when the
    // select navigates on its own.
    return { name: "pageSelectOption", args: { selector: control.selector, value: option.value || option.text }, thenSubmit: true };
  }

  // A text box is filled, not clicked.
  if (TEXT_INPUT_KINDS.has(type) || TEXT_INPUT_KINDS.has(kind)) {
    const value = valueToType(instruction, control);
    // "Open the search box" names no query: click it.
    if (!value) return { name: "pageClick", args: { selector: control.selector } };
    return { name: "pageFill", args: { selector: control.selector, text: value }, thenSubmit: true };
  }

  if (type === "checkbox" || kind === "checkbox") {
    return { name: "pageCheck", args: { selector: control.selector, on: checkboxIntent(instruction) } };
  }

  if (type === "radio" || kind === "radio") {
    return { name: "pagePickRadio", args: { group: control.name || control.label || "", value: control.label || control.value || "" } };
  }

  return { name: "pageClick", args: { selector: control.selector } };
}

// Desktop and mobile copies of one control tie; normalising the responsive
// qualifiers shows they are the same, and either will do.
const RESPONSIVE_QUALIFIERS = /\b(mobile|desktop|tablet|small|large|compact|mini|primary|secondary|top|bottom|header|footer|sr[- ]only|screen[- ]reader)\b/gi;

function normalizedLabel(control) {
  return String(control.label || "")
    .toLowerCase()
    .replace(RESPONSIVE_QUALIFIERS, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function sameControlRepeated(candidates) {
  const labels = candidates.map(normalizedLabel).filter(Boolean);
  return labels.length === candidates.length && new Set(labels).size === 1;
}

// Returns tool calls, a short list to choose from, or null. One instruction
// often means several controls ("weekly average temperature" is a period, a
// statistic and a variable): take the strongest match, strike the words it
// covers, and continue while the rest still describe something.
// carriesText: does the instruction carry text to put somewhere?
function carriesText(instruction) {
  const t = String(instruction || "");
  if (/["'“‘][^"'”’]{2,60}["'”’]/.test(t)) return true;
  return /\b(?:search(?:\s+for)?|look\s*up|find|type|enter|query)\b[:\s]+\S{2,}/i.test(t);
}

// A real text field, never a button labelled "search"; one that says
// "search" first.
function findSearchBox(controls, where = null) {
  // A box that only displays something is not a search box, whatever its label.
  controls = (controls || []).filter((c) => !c.readOnly);
  // The box the request named, where it named one.
  const whereWords = where ? meaningfulWords(where).filter((w) => w.length > 3
    && !/^(search|site|page|website|box|field|bar)$/.test(w)) : [];
  const typeOf = (c) => String(c.type || c.kind || "").toLowerCase();
  const textual = (c) => TEXT_INPUT_KINDS.has(typeOf(c)) || typeOf(c) === "textarea";
  const siteWide = !!where && /\b(?:site|website|web\s+site|portal)\b/i.test(where);

  // A visible box before a hidden one (the mobile-menu copy), and one that can
  // be opened before one that cannot.
  const rank = (c) => {
    let r = 0;
    if (!c.hidden) r += 4;                 // on the screen now
    else if (c.revealedBy) r += 2;         // openable, and the runner opens it
    if (/\bsearch\b/i.test(c.label || "")) r += 1;
    if (typeOf(c) === "search") r += 1;
    // A box called exactly "Search" beats "Search text".
    if (/^\s*search\s*$/i.test(c.label || "")) r += 1;
    // When the site's search was asked for, a ZIP or location box is not it.
    // A box the request names still wins.
    if (siteWide && !/\bsearch\b/i.test(c.label || "")
        && /\b(?:zip|city|address|location|forecast)\b/i.test(c.label || "")) r -= 3;
    for (const w of whereWords) if (wordMatchesText(w, String(c.label || "").toLowerCase()) === "exact") r += 5;
    return r;
  };
  // A hidden box counts only if it says search or the request named it.
  const plausible = (c) => !c.hidden
    || typeOf(c) === "search"
    || /\b(?:search|find|query|look\s*up|keyword)/i.test(`${c.label || ""} ${c.revealedByLabel || ""}`)
    || whereWords.some((w) => wordMatchesText(w, String(c.label || "").toLowerCase()) === "exact");
  const boxes = controls.filter((c) => textual(c) && plausible(c));
  if (!boxes.length) return null;
  return boxes.slice().sort((a, b) => rank(b) - rank(a))[0];
}

// Numbers compared as numbers ("huc-8" is "HUC-08").
function figuresAgree(asked, have) {
  if (!asked.length || !have.length) return true;
  const n = have.map(Number);
  return asked.map(Number).some((x) => n.includes(x));
}

// Text plus a search box: type it there and submit.
function searchBoxPlan(controls, allWords, instruction, phrase) {
  const box = carriesText(instruction) && findSearchBox(controls);
  const call = box && toolCallFor(box, allWords, instruction);
  if (!call) return null;
  const submitAfter = call.thenSubmit;
  delete call.thenSubmit;
  const calls = [call];
  const matched = [{ label: box.label, selector: box.selector, covered: allWords }];
  if (submitAfter) {
    calls.push({ name: "pageSubmit", args: { selector: box.selector } });
    matched.push({ label: `submit ${box.label || "search"}`, selector: box.selector, covered: [] });
  }
  return { calls, matched, unmatchedWords: [], phrase };
}

function planGenericTool(instruction, inventory) {
  const controls = (inventory && inventory.controls) || [];
  if (!controls.length) return null;
  // "Go to reports" is "open reports"; "go back" and "go forward" belong to
  // the browser.
  instruction = String(instruction || "")
    .replace(/^\s*(?:please\s+)?(?:go|navigate|head|jump)\s+(?!back\b|forward\b)(?:over\s+)?to\s+|^\s*(?:please\s+)?(?:take|bring)\s+me\s+to\s+|^\s*(?:please\s+)?visit\s+/i, "open ");

  const allWords = meaningfulWords(instruction);
  if (!allWords.length) return null;
  const wantsText = carriesText(instruction);
  const phrase = allWords.join(" ");

  const calls = [];
  const matched = [];
  const used = new Set();
  let remaining = [...allWords];

  // A number in the request must be the control's number: "30 days" never
  // settles for "7 days". A control with no number contradicts nothing.
  const askedFigures = String(instruction).match(/\b\d+\b/g) || [];
  const contradictsFigure = (c) => {
    if (!askedFigures.length) return false;
    const has = String(c.label || "").match(/\b\d+\b/g) || [];
    return has.length > 0 && !figuresAgree(askedFigures, has);
  };

  while (remaining.length) {
    const scored = controls
      .filter((c) => !used.has(c.selector) && !contradictsFigure(c))
      .map((c) => ({ control: c,
        score: scoreControl(c, remaining, remaining.join(" "),
          { wantsText, wantsState: STATE_COMMAND.test(instruction), said: remaining.length === allWords.length ? instruction : null }) }))
      .filter((x) => x.score > 0);
    // Level on score, the rarer word wins: a word half the page carries says less
    // than one few carry.
    const carrying = new Map(remaining.map((w) => { const n = controls.filter((c) => wordMatchesText(w, String(c.label || "").toLowerCase())).length; return [w, n >= 5 ? n : 0]; }));
    const rarity = (c) => Math.min(...wordsCoveredBy(c, remaining).map((w) => carrying.get(w) || 0), Infinity);
    scored.sort((a, b) => b.score - a.score || rarity(a.control) - rarity(b.control));
    // Several links to one page are one candidate; the best-scoring is kept.
    const byTarget = new Set();
    const ranked = scored.filter((x) => {
      const to = x.control.goesTo;
      if (!to) return true;
      if (byTarget.has(to)) return false;
      byTarget.add(to);
      return true;
    });
    scored.length = 0;
    scored.push(...ranked);
    if (!scored.length) break;

    const best = scored[0];
    // A near-tie is ambiguous only when both controls claim the same words;
    // controls covering different words are halves of one instruction.
    const sameWords = (a, b) => {
      const x = wordsCoveredBy(a, remaining).slice().sort().join(" ");
      const y = wordsCoveredBy(b, remaining).slice().sort().join(" ");
      return x === y;
    };
    const tied = scored.filter((x) => best.score - x.score < 2 && sameWords(x.control, best.control));
    // Not a choice to put to the user: several copies of one control, or several
    // controls with the same label. Act on the best.
    const oneLabel = tied.length > 1 && new Set(
      tied.map((x) => String(x.control.label || "").trim().toLowerCase()).filter(Boolean)).size === 1;
    // Nor a card and the paragraph inside it, nor several ways to one page.
    const sameTarget = tied.length > 1 && !!tied[0].control.goesTo
      && tied.every((x) => x.control.goesTo === tied[0].control.goesTo);
    const nested = tied.length > 1 && tied.every((x) => {
      const a = String(x.control.selector || "");
      const b = String(tied[0].control.selector || "");
      return a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `);
    });
    const duplicates = tied.length > 1
      && (sameControlRepeated(tied.map((x) => x.control)) || oneLabel || nested || sameTarget);
    // A label that is the request word for word beats one that merely contains it.
    const askedFlat = String(instruction || "").toLowerCase()
      .replace(/^\s*(?:please\s+)?(?:click|press|tap|select|choose|pick|set|toggle|enable|disable|check|tick|open|show|hide)\s+/i, "")
      .replace(/[^a-z0-9]+/g, " ").trim();
    const isWholeRequest = (c) => {
      const l = String(c.label || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      return !!l && (l === askedFlat || closeName(askedFlat, l));
    };
    const whole = tied.filter((x) => isWholeRequest(x.control));
    // Or the one on screen, when the rest are tucked away.
    const shown = tied.filter((x) => !x.control.hidden);
    const pick = tied.length > 1 && (whole.length === 1 ? whole[0] : shown.length === 1 ? shown[0] : null);
    if (pick) {
      // Not a tie after all. Put it at the front and let the normal path act.
      scored.splice(scored.indexOf(pick), 1);
      scored.unshift(pick);
      tied.length = 0;
      tied.push(pick);
      whole.length = 0;
      whole.push(pick);
    }
    const bestNow = scored[0];
    const runnerUpNow = scored[1];
    const rivals = !duplicates && runnerUpNow && whole.length !== 1
      && bestNow.score - runnerUpNow.score < 2 && sameWords(bestNow.control, runnerUpNow.control);
    if (rivals) {
      if (!calls.length) {
        // A tie on an instruction that says to search, with a box to type in, is a
        // search. The word "search" alone is not a query: "click Search" presses it.
        const typed = searchBoxPlan(controls, allWords, instruction, phrase);
        if (typed) return typed;
        return {
          // Each candidate carries the call it would make.
          ambiguous: scored
            .filter((x) => sameWords(x.control, best.control))
            .slice(0, 5)
            .map((x) => ({
              label: x.control.label, selector: x.control.selector, kind: x.control.kind,
              opensPanel: x.control.opensPanel || undefined,
              call: toolCallFor(x.control, allWords, instruction),
            }))
            .filter((c) => c.call),
        };
      }
      break; // some controls already settled; don't guess at the leftovers
    }

    const call = toolCallFor(best.control, remaining, instruction);
    if (!call) break;
    // A typed query is submitted, or the page does not change.
    const follow = call.thenSubmit ? { name: "pageSubmit", args: { selector: call.args.selector } } : null;
    delete call.thenSubmit;

    const covered = wordsCoveredBy(best.control, remaining);
    if (!covered.length) break;

    // One instruction should not toggle two controls of the same kind: a second
    // checkbox, radio, link or button means one thing was read as two. Several
    // dropdowns are one configuration and are allowed.
    const ONE_AT_A_TIME = new Set(["checkbox", "radio", "a", "link", "button"]);
    // A checkbox's kind is "input"; its type distinguishes it.
    const kindOf = (c) => String(c.type || c.kind || "").toLowerCase();
    const kind = kindOf(best.control);
    const sameKindAlready = matched.some((m) => m.kindKey === kind);
    const listsSeveral = /\band\b|,|\bthen\b/i.test(instruction);
    if (ONE_AT_A_TIME.has(kind) && sameKindAlready && !listsSeveral) break;

    calls.push(call);
    matched.push({ label: best.control.label, selector: best.control.selector, covered,
      kind: best.control.kind, kindKey: kindOf(best.control),
      // Named by one of its options rather than its label.
      viaOption: !!(best.control.options || best.control.childOptions)
        && /^page(SelectOption|Click)$/.test(call.name),
      optionWords: call.name === "pageSelectOption"
        ? meaningfulWords(String(((best.control.options || []).find((o) => String(o.value || o.text) === String(call.args.value)) || {}).text || "")).length : 0 });
    if (follow) {
      calls.push(follow);
      matched.push({ label: `submit ${best.control.label || "search"}`, selector: best.control.selector, covered: [] });
    }
    used.add(best.control.selector);
    remaining = remaining.filter((w) => !covered.includes(w));
    // Kind or place words after a name said whole ("zoom in on the map"), or
    // after the word that chose it ("show hourly data"), are accounted for.
    if (calls.length === 1 && remaining.every((w) => KIND_WORDS.has(w))
      && (saidWordForWord(best.control.label, instruction) || covered.some((w) => !KIND_WORDS.has(w)))) remaining = [];
  }

  // "look up 13206000" names no control but plainly asks to search.
  if (!calls.length) return searchBoxPlan(controls, allWords, instruction, phrase);
  // A plan that leaves the distinguishing word behind is not a plan: "click snow
  // depth" must not press "National Snow Analysis". Words typed into a box by
  // this plan count as accounted for.
  const typed = new Set(calls.flatMap((c) => c.name === "pageFill"
    ? meaningfulWords(String((c.args && c.args.text) || "")) : []));
  const missedSubject = remaining.filter((w) =>
    !verbFamily(w) && !CONTROL_VERB.test(w) && w.length > 2 && !typed.has(w)
    && !looksLikeMisspelledVerb(w));
  const coveredSubject = matched.reduce((n, m) => n + (m.covered || [])
    .filter((w) => !verbFamily(w) && !CONTROL_VERB.test(w)).length, 0);
  // One spare word is allowed where an option was named exactly ("set the
  // basemap to satellite").
  const namedAnOption = matched.some((m) => m.viaOption);
  if (missedSubject.length
      && missedSubject.length >= coveredSubject + (namedAnOption ? 1 : 0)) return null;
  // A long option chosen on some of its words is taken only with nothing of the
  // request left over.
  if (missedSubject.length && matched.some((m) => m.optionWords >= 3)) return null;

  return { calls, matched, unmatchedWords: remaining, phrase };
}

// Controls that scored something but not enough, to name in a failure.
function nearMissControls(instruction, inventory, limit = 8) {
  const controls = (inventory && inventory.controls) || [];
  const words = meaningfulWords(instruction);
  if (!words.length || !controls.length) return [];
  const phrase = words.join(" ");

  // Scored first, then anything sharing a word, so a failure shows whether the
  // control exists.
  const scored = controls
    .map((c) => ({ control: c, score: scoreControl(c, words, phrase) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  const shared = controls.filter((c) => {
    if (scored.some((x) => x.control === c)) return false;
    const label = String(c.label || "").toLowerCase();
    return words.some((w) => w.length > 2 && !verbFamily(w) && wordMatchesText(w, label));
  }).map((c) => ({ control: c, score: 0 }));

  return [...scored, ...shared]
    .slice(0, limit)
    .map((x) => ({
      label: x.control.label, selector: x.control.selector, kind: x.control.kind,
      hidden: x.control.hidden || undefined,
    }));
}

// Everything the extension can do on the open page, from the planners' own
// tables.
function capabilitiesFor(routeGlobal) {
  return {
    dataQuestions: DATA_TOOLS.map((t) => t.name),
    pageTools: (TOOL_DEFS[routeGlobal] || []).map((t) => t.name),
    route: routeGlobal,
  };
}

// answerFromPageLabels: what the page prints next to a label the question
// names ("what is the datum"), for things the vocabulary does not list.
function answerFromPageLabels(instruction, pageData) {
  if (!pageData) return null;
  const words = meaningfulWords(instruction)
    .filter((w) => !verbFamily(w) && !CONTROL_VERB.test(w) && w.length > 2
      && !/^(what|whats|which|how|the|is|are|of|on|at|for|this|page|value|show|tell)$/.test(w));
  if (!words.length) return null;

  const rows = [
    ...(pageData.pairs || []).map((p) => ({ label: p.label, value: p.value })),
    ...(pageData.readouts || []).map((r) => ({ label: r.label, value: r.text })),
    ...(pageData.labelledNumbers || []).map((n) => ({ label: n.text, value: n.text })),
  ].filter((r) => String(r.label || "").trim() && String(r.value || "").trim());

  const scored = rows.map((r) => {
    const label = String(r.label).toLowerCase();
    let n = 0;
    for (const w of words) {
      const hit = wordMatchesText(w, label);
      if (hit === "exact") n += 2; else if (hit) n += 1;
    }
    // The whole question, answered by one label.
    if (meaningfulWords(label).join(" ") === words.join(" ")) n += 6;
    return { r, n };
  }).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
  if (!scored.length) return null;

  // Every word the question named, or it is a coincidence of one word.
  const best = scored[0];
  const covered = words.filter((w) => wordMatchesText(w, String(best.r.label).toLowerCase()));
  if (covered.length < words.length) return null;
  return { hit: best.r, others: scored.slice(1, 4).map((x) => x.r) };
}

function explainFailure(instruction, route, inv, { modelOff }) {
  const parameter = findParameterInText(instruction);
  const state = findStateInText(instruction);
  const city = findCityInText(instruction);

  const understood = [];
  if (parameter) understood.push(`measurement: ${parameter.canonical}${parameter.corrected ? " (corrected)" : ""}`);
  if (state) understood.push(`state: ${state.name}`);
  if (city) understood.push(`city: ${city.city}`);

  const missing = [];
  if (parameter && !state && !city) missing.push("no state or city - these data sources are all state-scoped");
  if (!parameter && (state || city)) missing.push("no measurement named (discharge, gage height, water temperature, ...)");
  if (!parameter && !state && !city) missing.push("nothing recognizable as a place or a measurement");

  // A page that could not be read is a different failure from one that was
  // read and lacked the answer.
  const pageReadable = !!(inv && inv.ok);
  const controls = pageReadable ? (inv.result.controls || []) : [];
  const near = pageReadable ? nearMissControls(instruction, inv.result) : [];
  const caps = capabilitiesFor(route.global);

  const rows = [];
  if (near.length) {
    for (const c of near) rows.push({ name: c.label || "(unlabelled)", value: "closest match", meta: c.selector, tone: "warn" });
  } else if (pageReadable) {
    for (const c of controls.filter((c) => c.label && c.confidence !== "low").slice(0, 6)) {
      rows.push({ name: c.label, value: c.kind || "", meta: c.selector });
    }
  }

  const checked = [
    `data questions (${caps.dataQuestions.length} available)`,
    route.global !== "GENERIC" ? `${route.global} page tools (${caps.pageTools.length})` : null,
    pageReadable ? `${controls.length} controls on this page`
      // Says why the controls could not be read.
      : `could not read this page's controls${inv && inv.error ? ` - ${String(inv.error).slice(0, 70)}` : ""}`,
  ].filter(Boolean);

  return {
    ok: false,
    error: pageReadable
      ? `Couldn't find anything matching that. Checked ${checked.join(", ")}.`
      : `Couldn't read this page's controls, so only data questions were available - and that wasn't one. ${
          route.global === "GENERIC" ? 'If this is a new site, click "Enable on this site" first.' : ""
        }`.trim(),
    understood: understood.length ? understood : undefined,
    missing: missing.length ? missing : undefined,
    checked,
    nearMisses: near.length ? near : undefined,
    capabilities: caps,
    modelOff: modelOff || undefined,
    display: {
      title: "Couldn't do that",
      subtitle: understood.length
        ? `understood - ${understood.join(", ")}`
        : "nothing in that matched a place, a measurement, or a control on this page",
      stats: [],
      rows,
      note: near.length
        ? `${controls.length} controls on this page; these share a word with what you asked`
        : (missing.length ? missing[0] : undefined),
      source: pageReadable ? `${controls.length} controls scanned` : "page not readable",
      checked,
    },
  };
}

/* ---------------------------------------------------------------------------
 * Answering from the page in front of you. Data questions look at the page
 * first and fall back to the agency, but only when the page is plausibly about
 * the place asked about.
 */
// A unit can stand in for the noun ("High: 83 °F").
const PAGE_VALUE_TERMS = {
  high: { terms: ["high", "max", "maximum", "hottest", "warmest"] },
  low: { terms: ["low", "min", "minimum", "coldest", "coolest"] },
  temperature: { terms: ["temperature", "temp"], unit: /°\s?[cf]\b|\bdegrees\b/i },
  humidity: { terms: ["humidity", "humid"] },
  dewpoint: { terms: ["dew point", "dewpoint", "dew"] },
  wind: { terms: ["wind", "gust"], unit: /\bmph\b|\bkts?\b|\bkm\/h\b/i },
  pressure: { terms: ["pressure", "barometric", "inhg"] },
  // Rainfall and chance of rain both say "precipitation"; one must not answer
  // the other.
  precipChance: {
    terms: ["chance of precip", "chance of rain", "chance of showers", "chance of storms",
      "chance of snow", "probability of precip", "precipitation probability",
      "will it rain", "will it snow"],
    // A "PoP" column header, which no one types as a question.
    unit: /\bpop\b/,
  },
  precipitation: {
    terms: ["precipitation", "precip", "rain", "rainfall"],
    // Keeps the measured concept off the chance row, which also says "precip".
    exclude: /\bchance\b|\bprobabilit|\bpop\b/,
  },
  gageHeight: { terms: ["gage height", "gauge height", "stage"] },
  discharge: { terms: ["discharge", "streamflow", "flow", "cfs"] },
};

function conceptMatches(concept, text) {
  const def = PAGE_VALUE_TERMS[concept];
  if (!def) return false;
  if (def.exclude && def.exclude.test(text)) return false;
  if (def.terms.some((t) => text.includes(t))) return true;
  return def.unit ? def.unit.test(text) : false;
}

function pageValueCandidates(pageData) {
  const rows = [];
  for (const p of (pageData.pairs || [])) rows.push({ label: p.label, text: `${p.label} ${p.value}`, value: p.value });
  for (const r of (pageData.readouts || [])) rows.push({ label: r.label || r.text, text: `${r.label || ""} ${r.text}`, value: r.text });
  for (const n of (pageData.labelledNumbers || [])) rows.push({ label: n.text, text: n.text, value: n.text });
  return rows;
}

// Whether the page is about the place: title and headings only, since
// navigation mentions dozens of places.
function pageIsAbout(pageData, place) {
  if (!place) return true; // no place named: the page is the obvious subject
  const hay = [pageData.title || "", ...(pageData.headings || [])].join(" ").toLowerCase();
  return place.toLowerCase().split(/\s+/).every((w) => w.length < 3 || hay.includes(w));
}

/* ---------------------------------------------------------------------------
 * Arithmetic over numbers already read off the page (a table row, a chart
 * series, map features). Nothing here fetches or guesses what a number means.
 */
const STATS = {
  mean: (v) => v.reduce((a, b) => a + b, 0) / v.length,
  sum: (v) => v.reduce((a, b) => a + b, 0),
  max: (v) => Math.max(...v),
  min: (v) => Math.min(...v),
  count: (v) => v.length,
  range: (v) => Math.max(...v) - Math.min(...v),
  median: (v) => {
    const s = [...v].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  },
};

// A cell's number; a label, date or dash is not zero. Units longest first
// ("acre-ft" is not "ft").
const UNIT_RE = /(acre-?ft|°\s?[CF]|%|\b(?:ft|cfs|in|mph|kts?|cms)\b)/i;
function cellNumber(cell) {
  const t = String(cell == null ? "" : cell).trim();
  if (!t || /^[-–—.\s]*$/.test(t)) return null;
  // A number with a unit wins, then the number after the last colon, then the
  // first ("Sep 14: 56 °F" is 56).
  const withUnit = t.match(new RegExp(`(-?\\d[\\d,]*\\.?\\d*)\\s*${UNIT_RE.source}`, "i"));
  const afterColon = t.includes(":") ? t.slice(t.lastIndexOf(":") + 1).match(/-?\d[\d,]*\.?\d*/) : null;
  const m = withUnit ? [withUnit[1]] : afterColon || t.match(/-?\d[\d,]*\.?\d*/);
  if (!m) return null;
  const n = Number(String(m[0]).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

function cellUnit(cell) {
  const m = String(cell == null ? "" : cell).match(UNIT_RE);
  return m ? m[1].replace(/\s+/g, "") : "";
}

// Which calculation is asked for. "Average" and "total" alone; "max" and
// "min" only with a span ("max temp" alone names a row).
// ENUM_SYNONYMS: people's words for the schema's values.
const ENUM_SYNONYMS = {
  mean: ["average", "avg"],
  sum: ["total", "combined", "altogether"],
  max: ["highest", "maximum", "peak", "hottest", "warmest", "largest", "biggest"],
  min: ["lowest", "minimum", "coldest", "coolest", "smallest"],
  median: ["middle"],
  count: ["how many", "number of"],
  range: ["spread", "difference", "swing"],
};

const AGGREGATE_WORDS = new Set(["average", "avg", "mean", "total", "sum", "combined",
  "altogether", "median", "count", "spread", "highest", "hottest", "warmest", "max",
  "maximum", "peak", "lowest", "coldest", "coolest", "min", "minimum", "how", "many", "of"]);

const SPAN_CUE = /\b(this|next|the)\s+(week|month)\b|\bover the (week|month|period)\b|\ball (days?|week)\b|\beach day\b|\b\d+[- ]day\b|\bweekly\b|\bacross\b/;
function aggregateWanted(text) {
  const t = (text || "").toLowerCase();
  const span = SPAN_CUE.test(t);
  // "mean" the noun only ("what the categories mean" is not an average).
  const meanNoun = /\b(?:the|a|its|their)\s+mean\b|\bmean\s+(?:value|level|height|flow|discharge|temp|temperature|reading|stage|depth|of)\b/;
  if (/\b(average|avg)\b/.test(t) || meanNoun.test(t)) return { fn: "mean", word: "average" };
  if (/\b(total|sum|combined|altogether)\b/.test(t)) return { fn: "sum", word: "total" };
  if (/\b(median)\b/.test(t)) return { fn: "median", word: "median" };
  if (/\b(how many|count of|number of)\b/.test(t)) return { fn: "count", word: "count" };
  if (/\b(spread|difference between|swing)\b/.test(t)) return { fn: "range", word: "spread" };
  if (!span) return null;
  if (/\b(highest|hottest|warmest|max|maximum|peak)\b/.test(t)) return { fn: "max", word: "highest" };
  if (/\b(lowest|coldest|coolest|min|minimum)\b/.test(t)) return { fn: "min", word: "lowest" };
  return null;
}

// Rounded as the inputs were written; an average of integers gets a decimal.
function formatStat(fn, value, samples) {
  if (fn === "count") return String(value);
  // Thousands grouped as the page grouped them.
  const grouped = samples.some((x) => /\d,\d{3}/.test(String(x)));
  const decimals = Math.max(...samples.map((s) => {
    const m = String(s).match(/\.(\d+)/);
    return m ? m[1].length : 0;
  }), fn === "mean" ? 1 : 0);
  const fixed = value.toFixed(Math.min(decimals, 3));
  return grouped ? Number(fixed).toLocaleString("en-US", { maximumFractionDigits: Math.min(decimals, 3) }) : fixed;
}

function computeOver(fn, values) {
  const nums = values.map(cellNumber).filter((n) => n !== null);
  if (!nums.length) return null;
  return { value: STATS[fn](nums), used: nums.length, numbers: nums };
}

// Tables come in both orientations; either way the series is there.
// Gage height across sites does not aggregate (each has its own datum); along
// a row it is one site over time. Rows labelled by time are snapshots of one
// measurement: average or extreme, never sum.
const TIME_LABEL = /^(today|yesterday|tomorrow|now|current)\b|\b\d+\s*(day|week|month|year)s?\s*ago\b|^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(,\s*\d{4})?$|^(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/i;
function looksLikeTimeSeries(labels) {
  const named = labels.filter((l) => String(l).trim());
  if (named.length < 3) return false;
  const timeish = named.filter((l) => TIME_LABEL.test(String(l).trim()));
  return timeish.length >= Math.ceil(named.length * 0.6);
}

function datumBlocked(subject, orientation) {
  if (orientation !== "column") return false;
  return conceptMatches("gageHeight", String(subject).toLowerCase());
}

function aggregateOnPage(pageData, { wants, place, agg, match }) {
  // A known concept, or a plain word match against the page's own labels.
  const hits = match || ((label) => wants.every((c) => conceptMatches(c, label)));
  if (!agg || (!match && !wants.length)) return null;
  if (!tableIsAbout(pageData, place)) return null;

  for (const table of pageData.tables || []) {
    const columns = table.columns || [];

    // The measurement names a row: read across it.
    for (const row of table.rows || []) {
      const label = String(row[0] || "");
      if (!label || !hits(label.toLowerCase())) continue;
      const cells = row.slice(1);
      const got = computeOver(agg.fn, cells);
      if (!got || got.used < 2) continue;
      return {
        subject: label, statistic: agg.word, over: `${got.used} columns`,
        value: formatStat(agg.fn, got.value, cells), unit: cellUnit(label) || cellUnit(cells.find((c) => cellNumber(c) !== null)),
        points: cells.map((c, i) => ({ name: String(columns[i + 1] || `column ${i + 2}`), value: String(c) }))
          .filter((pt) => cellNumber(pt.value) !== null),
      };
    }

    // The measurement names a column: read down it.
    const col = columns.findIndex((c) => c && hits(String(c).toLowerCase()));
    if (col === -1) continue;
    const cells = (table.rows || []).map((r) => r[col]);
    const got = computeOver(agg.fn, cells);
    if (!got || got.used < 2) continue;
    if (agg.fn === "sum" && looksLikeTimeSeries((table.rows || []).map((r) => r[0]))) {
      return {
        subject: String(columns[col]), statistic: agg.word, over: `${got.used} rows`,
        value: null, unit: "",
        refused: "these rows are the same measurement at different times, so adding them together means nothing - ask for the average instead, or name the row you want",
        points: (table.rows || []).map((r) => ({ name: String(r[0] || "row"), value: String(r[col]) }))
          .filter((pt) => cellNumber(pt.value) !== null),
      };
    }
    if (datumBlocked(columns[col], "column") && agg.fn !== "count") {
      return {
        subject: String(columns[col]), statistic: agg.word, over: `${got.used} rows`,
        value: null, unit: "", refused: "each gauge measures stage from its own datum, so these cannot be combined",
        points: (table.rows || []).map((r) => ({ name: String(r[0] || "row"), value: String(r[col]) }))
          .filter((pt) => cellNumber(pt.value) !== null),
      };
    }
    return {
      subject: String(columns[col]), statistic: agg.word, over: `${got.used} rows`,
      value: formatStat(agg.fn, got.value, cells), unit: cellUnit(String(columns[col])) || cellUnit(cells.find((c) => cellNumber(c) !== null)),
      points: (table.rows || []).map((r) => ({ name: String(r[0] || "row"), value: String(r[col]) }))
        .filter((pt) => cellNumber(pt.value) !== null),
    };
  }
  return null;
}

// The same arithmetic over a chart series or map features.
function aggregateOverSeries(points, agg, subject) {
  if (!agg || !Array.isArray(points) || points.length < 2) return null;
  const cells = points.map((p) => (p && typeof p === "object" ? (p.value != null ? p.value : p.text) : p));
  const got = computeOver(agg.fn, cells);
  if (!got || got.used < 2) return null;
  return {
    subject: subject || "series", statistic: agg.word, over: `${got.used} points`,
    value: formatStat(agg.fn, got.value, cells), unit: cellUnit(cells.find((c) => cellNumber(c) !== null)),
    points: points.slice(0, 40).map((p, i) => ({
      name: String((p && (p.label || p.name || p.at)) || `point ${i + 1}`),
      value: String((p && (p.value != null ? p.value : p.text)) != null ? (p.value != null ? p.value : p.text) : p),
    })).filter((pt) => cellNumber(pt.value) !== null),
  };
}

// One card for all, so a calculated number never looks read.
function computedDisplay(result, pageTitle) {
  if (result.refused) {
    return {
      title: `${result.subject} cannot be combined`.slice(0, 70),
      subtitle: result.refused,
      stats: [],
      rows: result.points.slice(0, 12).map((pt) => ({ name: pt.name.slice(0, 40), value: pt.value.slice(0, 20), meta: "" })),
      note: (pageTitle || "").slice(0, 70),
      source: "read from this page, not combined",
    };
  }
  const unit = result.unit ? ` ${result.unit}` : "";
  return {
    title: `${result.statistic} ${result.subject}`.replace(/\s+/g, " ").slice(0, 70),
    subtitle: `${result.value}${unit} · calculated from ${result.over} on this page`,
    stats: [{ label: result.statistic, value: `${result.value}${unit}` }],
    rows: result.points.slice(0, 12).map((pt) => ({ name: pt.name.slice(0, 40), value: pt.value.slice(0, 20), meta: "" })),
    note: (pageTitle || "").slice(0, 70),
    source: "calculated from this page",
  };
}

const STAT_WORDS = { mean: "average", sum: "total", max: "highest", min: "lowest",
  median: "median", count: "count", range: "spread" };

// pageCompute: a table first (exact), then the page's captured data, then a
// chart (sampled by hover, approximate), then map features.
async function pageComputeRun({ fn, of, source = "auto" }) {
  if (!STATS[fn]) throw new Error(`no such calculation: ${fn}`);
  const agg = { fn, word: STAT_WORDS[fn] || fn };
  // Span and place words are not the subject being measured.
  const SPAN_WORD = /^(this|next|last|past|week|month|year|today|tonight|tomorrow|day|days|weekly|monthly)$/i;
  const subject = String(of || "").split(/\s+/)
    .filter((w) => w && !SPAN_WORD.test(w)).join(" ").trim();
  const wants = pageValueWants(subject);
  const word = subject.toLowerCase();
  // An unknown subject finds its row by the page's own words, per word and
  // fuzzily ("resevoir").
  const subjectWords = meaningfulWords(word).filter((w) => !AGGREGATE_WORDS.has(w));
  const match = wants.length ? null
    : (label) => subjectWords.length > 0 && subjectWords.every((w) => wordMatchesText(w, label));
  const tried = [];

  if (source === "auto" || source === "table") {
    const read = await invokeOnActiveTab("readPage", []).catch(() => ({ ok: false }));
    if (read.ok) {
      const r = aggregateOnPage(read.result, { wants, place: null, agg, match });
      if (r) return { ...r, source: "table", display: computedDisplay(r, read.result.title) };
    }
    tried.push("table");
  }

  // The page's downloaded data before its chart: exact rather than sampled.
  if (source === "auto" || source === "feed" || source === "chart") {
    const feeds = await invokeOnActiveTab("capturedSeries", [{}]).catch(() => ({ ok: false }));
    const series = (feeds.ok && feeds.result && feeds.result.series) || [];
    const subject = meaningfulWords(word).filter((w) => !AGGREGATE_WORDS.has(w) && w.length > 2);
    const named = series.find((sr) => subject.some((w) => wordMatchesText(w, seriesHaystack(sr))));
    if (named && named.values.length) {
      const got = computeOver(fn, named.values.map(String));
      if (got) {
        const r = {
          subject: named.name.split(".").pop(), statistic: agg.word,
          over: `${got.used} points`, value: formatStat(fn, got.value, named.values.map(String)), unit: "",
          points: named.values.slice(0, 12).map((v, i) => ({ name: `point ${i + 1}`, value: String(v) })),
        };
        const d = computedDisplay(r, named.from || "this page");
        d.caveat = `from the page's own request to ${named.from || "this site"}, not a reading of the chart`;
        return { ...r, source: "page data", display: d };
      }
    }
    // Says which failure it was; only "reload the page after enabling" is the
    // person's to fix.
    if (!series.length) {
      const installed = feeds.ok && feeds.result && feeds.result.installed;
      tried.push(installed
        ? "page data (this page has downloaded nothing since it loaded)"
        : "page data (capture was not running - reload the page and ask again)");
    } else {
      tried.push(`page data (has ${series.map((sr) => sr.name.split(".").pop()).slice(0, 6).join(", ")})`);
    }
  }

  if (source === "auto" || source === "chart") {
    const hov = await invokeOnActiveTab("hoverSeries", [{}]).catch(() => ({ ok: false }));
    const pts = hov.ok && hov.result && hov.result.points;
    if (pts && pts.length) {
      const r = aggregateOverSeries(pts, agg, subject || "chart");
      if (r) {
        const d = computedDisplay(r, "chart");
        d.subtitle += " · read by hovering, so sampled";
        return { ...r, source: "chart", approximate: true, display: d };
      }
    }
    tried.push("chart");
  }

  if (source === "auto" || source === "map") {
    const mf = await invokeOnActiveTab("mapFeatures", [{}]).catch(() => ({ ok: false }));
    const feats = mf.ok && mf.result && (mf.result.features || mf.result.markers);
    if (feats && feats.length) {
      // Map features: the subject is matched against the site's own property names.
      const pts = feats.map((f) => {
        const props = (f && f.properties) || {};
        const key = Object.keys(props).find((k) => word && k.toLowerCase().includes(word));
        const v = key ? props[key] : (f && f.label);
        return { label: (f && (f.label || f.name)) || "feature", value: v };
      });
      const r = aggregateOverSeries(pts, agg, subject || "map features");
      if (r) return { ...r, source: "map", display: computedDisplay(r, "map") };
    }
    tried.push("map");
  }

  throw new Error(`nothing on this page gave ${subject || "that"} as numbers to calculate over (tried ${tried.join(", ") || source})`);
}

// A heading ending in a state ("Boulder, CO") says what the page is about.
function locationHeadings(pageData) {
  return (pageData.headings || []).filter((h) => {
    // Case-sensitive: "Sign in" does not end in Indiana.
    const m = String(h).match(/,\s*([A-Z]{2})\b/) || String(h).match(/\b([A-Z]{2})\s*$/);
    return m && Object.prototype.hasOwnProperty.call(STATE_BBOX, m[1].toLowerCase());
  });
}

// Whether a table is about the place asked for. Title and headings settle it;
// body prose decides only when no heading names a location.
function tableIsAbout(pageData, place) {
  if (!place) return true;
  if (pageIsAbout(pageData, place)) return true;
  if (locationHeadings(pageData).length) return false;
  const text = (pageData.text || "").toLowerCase();
  return place.toLowerCase().split(/\s+/).every((w) => w.length < 3 || text.includes(w));
}

// A place can be one row of a table. Tables come in two orientations:
//   A. rows are places, columns are measurements (Location | High | Low)
//   B. rows are measurements, columns are days, the page itself being about
//      one place (Max Temp, °F | 56 | 64)
function findInTables(pageData, { wants, place, day }) {
  const inB = findMeasurementRows(pageData, { wants, place, day });
  if (inB) return inB;
  if (!place) return null;
  // Agencies abbreviate the generic word ("SMITH R NR CRESCENT CITY"): the
  // distinctive words must all be there, and a trailing generic may be shortened.
  const parts = place.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const distinctive = parts.filter((w) => !WATERBODY_GENERICS.has(w) && w.length > 1);
  const generic = parts.find((w) => WATERBODY_GENERICS.has(w) && w.length > 2);
  const matchesPlace = (cell) => {
    const text = String(cell).toLowerCase();
    if (!distinctive.length) return text.includes(place.toLowerCase());
    if (!distinctive.every((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(text))) return false;
    if (!generic) return true;
    // river, riv or r right after the name, so SMITH RD is not Smith River.
    return new RegExp(`\\b(?:${generic}|${generic.slice(0, 3)}|${generic[0]})\\b`).test(text);
  };
  for (const table of pageData.tables || []) {
    const columns = table.columns || [];
    for (const row of table.rows || []) {
      const rowIndex = row.findIndex((cell) => matchesPlace(cell));
      if (rowIndex === -1) continue;
      const hits = [];
      for (let i = 0; i < row.length; i++) {
        if (i === rowIndex) continue;
        const cell = String(row[i] || "");
        if (!/\d/.test(cell)) continue;
        // The column header as the label, else the cell ("High 67").
        const header = String(columns[i] || "").toLowerCase();
        const context = `${header} ${cell}`.toLowerCase();
        if (wants.every((concept) => conceptMatches(concept, context))) {
          hits.push({ label: `${row[rowIndex]} · ${columns[i] || "value"}: ${cell}`, value: cell, fromTable: true });
        }
      }
      if (hits.length) return hits.slice(0, 6);
    }
  }
  return null;
}

// Orientation B: the page's text must confirm the place.
function findMeasurementRows(pageData, { wants, place, day }) {
  if (!wants.length) return null;
  if (!tableIsAbout(pageData, place)) return null;

  for (const table of pageData.tables || []) {
    const columns = table.columns || [];
    for (const row of table.rows || []) {
      const label = String(row[0] || "").toLowerCase();
      if (!label || !wants.every((concept) => conceptMatches(concept, label))) continue;

      // A named day matches a header by its first three letters; otherwise today.
      let index = -1;
      if (day) {
        const abbr = day.slice(0, 3);
        index = columns.findIndex((c) => String(c).toLowerCase().includes(abbr));
      }
      // No day named: today, not the first column (often yesterday).
      if (index === -1) {
        // A column labelled "Today" beats the reader's clock.
        index = columns.findIndex((c) => /\btoday\b|\bthis afternoon\b|\btonight\b/i.test(String(c)));
      }
      if (index === -1) {
        // Else the reader's clock; the column used is always named in the answer.
        const today = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][new Date().getDay()];
        index = columns.findIndex((c) => String(c).toLowerCase().includes(today));
      }
      if (index === -1) index = row.findIndex((cell, i) => i > 0 && /\d/.test(String(cell)));
      if (index === -1 || !row[index]) continue;

      // "MonSep 14" from a <br>, made readable.
      const column = String(columns[index] || "").replace(/([a-z])([A-Z])/g, "$1 $2").trim() || "this column";
      return [{
        label: `${row[0]} · ${column}: ${row[index]}`,
        value: String(row[index]),
        fromTable: true,
      }];
    }
  }
  return null;
}

// When the vocabulary has never met the word ("how full is lake conroe"):
// match the question's words against the table's own headers.
function findByOwnWords(pageData, instruction, place) {
  const words = meaningfulWords(instruction)
    .filter((w) => w.length > 2 && !PLACE_FILLER.has(w));
  if (words.length < 2) return null;
  const placeWords = String(place || "").toLowerCase().split(/\s+/).filter(Boolean);

  // One word finds the column, a different one the row; the extracted place is
  // not used, since it is unreliable on such sentences.
  for (const table of pageData.tables || []) {
    const columns = table.columns || [];
    for (let col = 1; col < columns.length; col++) {
      const header = String(columns[col] || "").toLowerCase();
      if (!header) continue;
      const namesColumn = words.filter((w) => wordMatchesText(w, header));
      if (!namesColumn.length) continue;
      const rest = words.filter((w) => !namesColumn.includes(w));
      if (!rest.length) continue;

      // Where some row carries the named place, only those rows answer.
      const carriesPlace = (r) => placeWords.some((w) => w.length > 2 && wordMatchesText(w, String(r[0] || "").toLowerCase()));
      const placeRows = placeWords.length ? (table.rows || []).filter(carriesPlace) : [];
      for (const row of table.rows || []) {
        const label = String(row[0] || "");
        if (!label) continue;
        const lower = label.toLowerCase();
        if (!rest.some((w) => wordMatchesText(w, lower))) continue;
        if (placeRows.length && !placeRows.includes(row)) continue;
        if (cellNumber(row[col]) === null) continue;
        return [{ label: `${label} \u00b7 ${columns[col]}`, value: String(row[col]), fromTable: true }];
      }
    }
  }
  return null;
}

function findOnPage(pageData, { wants, place, day }) {
  // Tables first: they can answer about a place the page is not itself about.
  const inTable = findInTables(pageData, { wants, place, day });
  if (inTable) return inTable;
  if (!pageIsAbout(pageData, place)) return null;
  const known = wants.filter((w) => PAGE_VALUE_TERMS[w]);
  if (!known.length) return null;

  const hits = [];
  for (const row of pageValueCandidates(pageData)) {
    const text = (row.text || "").toLowerCase();
    if (!/\d/.test(text)) continue;
    // Every requested aspect must hold ("max temperature" is not "Max wind").
    if (known.every((concept) => conceptMatches(concept, text))) hits.push(row);
  }
  return hits.length ? hits.slice(0, 6) : null;
}

// Which aspects an instruction is asking for, in PAGE_VALUE_TERMS' vocabulary.
function pageValueWants(text) {
  const t = (text || "").toLowerCase();
  const wants = [];
  for (const [key, def] of Object.entries(PAGE_VALUE_TERMS)) {
    if (def.terms.some((term) => new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(t))) wants.push(key);
  }
  // A bare "high" or "max" with nothing else is a qualifier, not a subject.
  if (wants.length === 1 && (wants[0] === "high" || wants[0] === "low")) return [];
  // "Chance of rain" drops the rainfall want, or no row could match both.
  if (wants.includes("precipChance")) return wants.filter((w) => w !== "precipitation");
  return wants;
}

/* ---------------------------------------------------------------------------
 * Matching a hand-written manifest's tools without a model: each tool's name,
 * description and enum values are scored against the instruction. A matching
 * manifest tool beats GENERIC, since it was verified on the real site.
 */
function toolVocabulary(def) {
  // "noaaSetBasemap" -> "noaa set basemap"; the route prefix is noise.
  const fromName = def.name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()
    .replace(/^(usgs|site|noaa|fcp|page)\s+/, "");
  const enums = [];
  const props = (def.parameters && def.parameters.properties) || {};
  for (const spec of Object.values(props)) {
    if (Array.isArray(spec.enum)) enums.push(...spec.enum.map(String));
  }
  return { fromName, description: (def.description || "").toLowerCase(), enums };
}

// Verbs in families, so "click Alaska" reaches selectState. Families are not
// merged: "open the panel" and "set the basemap" differ.
const VERB_FAMILIES = [
  // Not "use" or "make": ordinary words in labels ("Terms of Use").
  ["select", "choose", "pick", "click", "tap", "press", "set", "switch", "change"],
  ["toggle", "turn", "enable", "disable", "check", "uncheck", "tick"],
  ["open", "expand", "show", "display", "reveal"],
  ["close", "collapse", "hide", "dismiss"],
  ["search", "find", "lookup", "query"],
  ["download", "export", "save"],
  ["zoom", "pan", "move", "centre", "center"],
];
function verbFamily(word) {
  return VERB_FAMILIES.find((f) => f.includes(word)) || null;
}

// A misspelt verb is excused (distance 1, five letters up), never matched.
// A transposition counts as one edit ("clcik").
function isTransposition(a, b) {
  if (a.length !== b.length) return false;
  const at = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) at.push(i);
  return at.length === 2 && at[1] === at[0] + 1
    && a[at[0]] === b[at[1]] && a[at[1]] === b[at[0]];
}

// Whether a request names a control, allowing for typing: word by word, same
// number of words, digits identical, other words within a letter or two
// ("gage hgith" yes, "7 days" vs "30 days" no).
function closeName(said, label) {
  const a = String(said || "").split(" ").filter(Boolean);
  const b = String(label || "").split(" ").filter(Boolean);
  if (!a.length || a.length !== b.length) return false;
  let slips = 0;
  let differed = false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    differed = true;
    // Figures compared as figures ("huc-8" is "HUC-08").
    if (/\d/.test(a[i]) || /\d/.test(b[i])) {
      if (/^\d+$/.test(a[i]) && /^\d+$/.test(b[i]) && Number(a[i]) === Number(b[i])) continue;
      // Differing figures that are equal still count as differing text.
      return false;
    }
    // The page's word may be the stem of the typed one ("Log" for
    // "logarithmic"), three characters up, single-word only.
    if (b[i].length >= 3 && a[i].startsWith(b[i]) && a.length === 1) {
      slips += 1;
      continue;
    }
    const room = Math.min(a[i].length, b[i].length) <= 4 ? 1 : 2;
    const d = editDistance(a[i], b[i]);
    if (d > room) return false;
    slips += d;
  }
  // More than three slips is a different phrase.
  return differed && slips <= 3;
}

function looksLikeMisspelledVerb(word) {
  // Four letters, not five: a dropped letter makes "click" "clik".
  if (!word || word.length < 4 || verbFamily(word)) return false;
  return VERB_FAMILIES.some((family) =>
    family.some((verb) => verb.length >= 5
      && ((Math.abs(verb.length - word.length) <= 1 && editDistance(verb, word) === 1)
        || isTransposition(verb, word))));
}

// A tool's name word against the instruction, any verb standing for its family.
function nameWordHit(word, text) {
  const family = verbFamily(word);
  if (!family) return wordMatchesText(word, text);
  for (const synonym of family) {
    const hit = wordMatchesText(synonym, text);
    if (hit) return hit;
  }
  return false;
}

// Tools that need a real CSS selector or radio group name are not planned from
// typed words; planGenericTool and the model reach them with real selectors.
function needsRealSelector(def) {
  const props = (def.parameters && def.parameters.properties) || {};
  const required = (def.parameters && def.parameters.required) || [];
  // A url too (punctuation is stripped before this runs), and tools that say
  // they need page knowledge.
  if (def.needsPageKnowledge) return true;
  return ["selector", "group", "url"].some((k) => Boolean(props[k]) && required.includes(k));
}

// A short word's near-miss counts only if it starts the same way ("need" is
// not "feed").
function shortFuzzyFair(w, text) {
  if (w.length > 4) return true;
  return String(text).toLowerCase().split(/[^a-z0-9]+/).some((t) => t && t[0] === w[0] && wordMatchesText(w, t));
}
function scoreManifestTool(def, words, instruction) {
  const { fromName, description, enums } = toolVocabulary(def);
  const text = instruction.toLowerCase();
  let score = 0;

  // The tool's own name is the strongest signal.
  const nameWords = fromName.split(/\s+/).filter((w) => w.length > 2);
  for (const w of nameWords) {
    const hit = nameWordHit(w, text);
    if (hit === "exact") score += 3;
    else if (hit === "fuzzy" && shortFuzzyFair(w, text)) score += 2.25;
  }
  const hits = (w) => { const h = nameWordHit(w, text); return h === "exact" || (h === "fuzzy" && shortFuzzyFair(w, text)); };
  if (nameWords.length && nameWords.every(hits)) score += 4;

  // An enum value said verbatim all but names the tool.
  for (const value of enums) {
    const v = value.toLowerCase();
    if (v.length <= 2) continue;
    const hit = wordMatchesText(v, text);
    if (hit === "exact") score += 5;
    else if (hit === "fuzzy") score += 4;
  }

  // Description words carry less weight: they are prose, and prose overlaps.
  for (const w of words) {
    if (w.length > 3 && wordMatchesText(w, description)) score += 1;
  }
  return score;
}

// Fills a tool's arguments from the instruction, by the schema.
function argsForTool(def, instruction, words) {
  const props = (def.parameters && def.parameters.properties) || {};
  const required = (def.parameters && def.parameters.required) || [];
  const text = instruction.toLowerCase();
  const args = {};

  for (const [key, spec] of Object.entries(props)) {
    if (Array.isArray(spec.enum)) {
      // Exact across all values before any near-miss.
      const exact = spec.enum.find((v) => wordMatchesText(String(v).toLowerCase(), text) === "exact");
      let hit = exact !== undefined ? exact
        : spec.enum.find((v) => wordMatchesText(String(v).toLowerCase(), text));
      // People's words for enum values ("average" for mean).
      if (hit === undefined) {
        hit = spec.enum.find((v) => (ENUM_SYNONYMS[String(v).toLowerCase()] || [])
          .some((word) => wordMatchesText(word, text)));
      }
      if (hit !== undefined) args[key] = hit;
      continue;
    }
    if (spec.type === "boolean") {
      args[key] = !TURN_OFF.test(instruction);
      continue;
    }
    if (spec.type === "number") {
      const n = text.match(/\b(\d+(?:\.\d+)?)\b/);
      if (n) args[key] = Number(n[1]);
      continue;
    }
    if (spec.type === "array") continue; // defaults are better than a guess
    // A free string: quoted text, else the words the tool's name does not cover.
    const quoted = instruction.match(/["']([^"']{2,60})["']/);
    if (quoted) { if (!spec.pattern || new RegExp(spec.pattern, "i").test(quoted[1])) args[key] = quoted[1]; continue; }
    // The tool's name words plus whatever stood in for them ("pick" for select).
    const nameWords = new Set(toolVocabulary(def).fromName.split(/\s+/));
    const standIns = new Set();
    for (const w of nameWords) for (const v of (verbFamily(w) || [])) standIns.add(v);
    // The calculation's word is not part of its subject ("average reservoir
    // storage" is mean of "reservoir storage").
    const leftover = words.filter((w) => !nameWords.has(w) && !standIns.has(w)
      && !(args.fn !== undefined && AGGREGATE_WORDS.has(w)));
    if (!leftover.length) continue;
    const value = leftover.join(" ");
    // Some free strings have a pattern (a url, a hex colour); leftover words that
    // do not fit it are not filled in.
    if (spec.pattern && !new RegExp(spec.pattern, "i").test(value)) continue;

    // A state argument takes a real state ("what stage" is not one).
    if (/state/i.test(key) && !findStateInText(value)) continue;
    args[key] = value;
  }

  // A required argument with nothing to fill it means this is the wrong tool.
  for (const key of required) if (args[key] === undefined) return null;
  return args;
}

// An instruction phrased as an action acts; only a question looks for data
// first. The verb decides: "set the parameter to gage height" acts, "gage
// height in Alaska" answers.
const CONTROL_VERB = /\b(click|press|select|deselect|unselect|choose|pick|set|change|switch|toggle|turn|enable|disable|activate|deactivate|open|close|expand|collapse|show|hide|display|search|look ?up|find|type|enter|download|zoom|group|sort|view|go to|navigate|apply|reset|clear|check|uncheck|tick|untick)\b/i;

/* "Do this and tell me that": the sentence is cut where the question starts,
 * the action runs, and the question is asked of the page it left. Only where
 * the first half is an action.
 */
const ACTS_FIRST = /^\s*(?:please\s+)?(?:click|press|tap|select|choose|pick|set|change|switch|toggle|turn|enable|disable|open|close|expand|collapse|show|hide|display|search|look\s*up|find|type|enter|zoom|view|go|navigate|graph|plot|chart|get|put|play|bring|pull|take|load|move|filter|sort|apply)\b/i;
const THEN_ASKS = /^(.+?\S)(?:\s*,\s*|\s+)(?:and\s+(?:then\s+)?|then\s+)((?:tell\s+me|explain|describe|summari[sz]e|say|list|report|give\s+me\s+(?:the\s+)?(?:value|number|reading|date|figure)|what|which|how|where|when|whether|is\s|are\s)\b.*)$/i;
// Or the question first and the action after ("which flood years can I choose
// after opening the flood maps").
const AFTER_DOING = { opening: "open", turning: "turn", choosing: "choose", selecting: "select", picking: "pick",
  clicking: "click", pressing: "press", showing: "show", setting: "set", switching: "switch", enabling: "enable",
  expanding: "expand", loading: "load", filtering: "filter" };
const ASKS_THEN_AFTER = new RegExp("^\\s*((?:what|which|how|where|when|is|are|does|do)\\b.+?)\\s*,?\\s+(?:after|once)\\s+(?:i\\s+|you\\s+|we\\s+)?("
  + [...Object.keys(AFTER_DOING), ...new Set(Object.values(AFTER_DOING))].join("|") + ")\\s+(.+?)\\s*[?.!]*\\s*$", "i");
function actThenAsk(instruction) {
  const q = String(instruction || "").match(ASKS_THEN_AFTER);
  if (q) return { act: `${AFTER_DOING[q[2].toLowerCase()] || q[2].toLowerCase()} ${q[3].trim()}`, ask: q[1].trim() };
  const m = String(instruction || "").match(THEN_ASKS);
  if (!m) return null;
  const act = m[1].trim(), ask = m[2].trim();
  if (!ACTS_FIRST.test(act) || ASKING_TO_READ.test(act)) return null;
  return { act, ask };
}

/* The second half: read what the action left and answer from it, keeping the
 * action's own card and steps.
 */
/* The answer in a reader's reply, whatever shape a small model gave it
 * ({"answer"}, {"value"}, {"explanation"}, a bare number). One reading for
 * every caller.
 */
const NOT_AN_ANSWER = /^(?:click|check|select|type|read|find|search|finish|true|false|null)$/i;
function answerTextOf(step, raw = "") {
  const s = step && typeof step === "object" ? step : {};
  const usable = (v) => (typeof v === "number" && Number.isFinite(v)) ? String(v)
    : (typeof v === "string" && v.trim() && !NOT_AN_ANSWER.test(v.trim())) ? v.trim()
    // An object of findings is an answer laid out as a table.
    : (v && typeof v === "object" && !Array.isArray(v)) ? Object.entries(v)
      .filter(([, x]) => typeof x === "string" || typeof x === "number")
      .map(([k, x]) => `${k}: ${x}`).join("; ")
    : Array.isArray(v) ? v.filter((x) => typeof x === "string" || typeof x === "number").join(", ")
    : "";
  for (const k of ["answer", "explanation", "summary", "response", "text", "result", "value", "reading"]) {
    const got = usable(s[k]);
    if (got) {
      // A value and its unit, written as two fields.
      return k === "value" || k === "amount" ? [got, usable(s.unit)].filter(Boolean).join(" ") : got;
    }
  }
  for (const [k, v] of Object.entries(s)) {
    if (/^(?:do|name|n|on|selector|control|label|target|why|reason|because|unit)$/i.test(k)) continue;
    const got = usable(v);
    if (got) return [got, k === "amount" ? usable(s.unit) : ""].filter(Boolean).join(" ");
  }
  // Prose without JSON is an answer, and so is JSON the parser gave up on.
  const text = String(raw || "").trim();
  if (text && !text.includes("{")) return text.slice(0, 600);
  if (text) {
    // An answer cut off before its quote closed; escapes stay part of the string.
    const unescape = (t) => String(t || "").replace(/\\(["\\/])/g, "$1").replace(/\\n/g, " ").replace(/\\$/, "").trim();
    const cut = text.match(/"(?:answer|explanation|summary|response|text)"\s*:\s*"((?:[^"\\]|\\.){8,}?)\\?$/i);
    // A few words and a dangling quote is not an answer, cut short or not.
    if (cut) { const t = unescape(cut[1]).replace(/\s*["\u201c]$/, ""); if (t.split(/\s+/).length >= 8) return t.slice(0, 600); }
    const pairs = [...text.matchAll(/"([^"]{1,80})"\s*:\s*(?:"((?:[^"\\]|\\.){1,300})"|(-?\d+(?:[.,]\d+)*))/g)]
      .filter((m) => !/^(?:do|name|n|on|why|reason)$/i.test(m[1]))
      .map((m) => (/^(?:answer|explanation|summary|response|text)$/i.test(m[1]) ? unescape(m[2] || m[3]) : `${m[1]}: ${unescape(m[2] || m[3])}`));
    if (pairs.length) return pairs.join("; ").slice(0, 600);
  }
  return usable(s.why) || usable(s.reason) || "";
}

/* On a page with almost no text (weather.gov's front page is an image and
 * links), the names of what is visible are added for the reader.
 */
function withNamesWhereThin(seen, controls) {
  const text = String(seen || "");
  const thin = !text || text === "nothing readable" || /no readable data in the DOM/.test(text) || text.length < 260;
  if (!thin) return seen;
  // The page's own content before its navigation.
  const inNav = (c) => /(?:^|[\s>.#])(?:nav|navbar|header|menu|topnav|topMenu|footer)[\w-]*/i.test(String(c.selector || ""));
  // Links and buttons - what a page lists - not its form fields.
  const listed = (c) => /^(a|link|button)$/i.test(String(c.kind || c.tag || "")) && !/^(text|search|checkbox|radio|submit)$/i.test(String(c.type || ""));
  const visible = (controls || []).filter((c) => !c.hidden && !c.revealedBy && c.label && String(c.label).length <= 60 && listed(c));
  const names = [...new Set([...visible.filter((c) => !inNav(c)), ...visible.filter(inNav)]
    .map((c) => String(c.label).trim()))]
    .slice(0, 40);
  if (!names.length) return seen;
  return [text && text !== "nothing readable" ? text : null,
    "named on the page:", ...names.map((n) => `  ${n}`)].filter(Boolean).join("\n");
}

async function answerAfterActing(res, ask) {
  const out = { ...res };
  // Paths that answer without a card get one here, so the answer is on it.
  const card = out.display ? { ...out.display } : {
    title: (() => { try { return friendlyToolName((res.toolCall && res.toolCall.name) || res.plannedBy || "Done"); }
      catch (e) { return "Done"; } })(),
    subtitle: "", stats: [], rows: [], note: "", source: "this page",
  };
  // A dropped question is said on the card, as a row.
  const note = (text) => {
    if (!card) return;
    card.note = card.note ? `${card.note} - ${text}` : text;
    card.rows = [...(card.rows || []), { name: "then read the page", value: "not answered",
      meta: text.replace(/^the action (?:ran|did not work)[;,]?\s*/i, "").slice(0, 90), tone: "warn" }];
  };
  if (res.ok === false) {
    if (card) out.display = card;
    note("the action did not work, so the question after it was not answered");
    return out;
  }
  // "Open X and tell me what it has": read the menu just opened, not the page.
  if (/\b(?:what|which)\b[^?]*\b(?:has|have|contains?|holds?|includes?|offers?|layers?|options?|items?|in\s+(?:it|there))\b/i.test(ask)) {
    const said = String((activeAsk && activeAsk.instruction) || ask);
    const got = await invokeOnActiveTab("menuNamedIn", [said]).catch(() => null);
    const m = got && got.ok && got.result;
    if (m && m.menu && m.items.length) {
      const answer = `${m.menu}: ${m.items.join(", ")}`;
      return { ...out, answer, display: { ...card, title: answer.slice(0, 60), answer, note: card.note ? `${card.note} - read off the menu it opened` : "read off the menu it opened" } };
    }
  }
  // "Open X and tell me which charts I can view": the panel's controls are the
  // answer.
  const AFTER_WHAT_CAN = /\b(?:what|which)\b[^?]{0,60}?\b(?:can\s+(?:i|you|we|one|be)\b|(?:i|you|we|one)\s+(?:can|could)\b|are\s+(?:there|available|offered|listed|shown)\b|is\s+available\b|options?\b|choices?\b)/i;
  const AFTER_WHICH_SET = /\b(?:what|which)\b[^?]{0,60}?\b(?:is|are)\s+(?:selected|chosen|set|picked|current(?:ly\s+\w+)?|active|showing|shown)\b/i;
  // "How many ... are there" after filling a list: its options, counted, less a
  // placeholder and an "All".
  const AFTER_HOW_MANY = /\bhow\s+many\b/i;
  if (AFTER_WHAT_CAN.test(ask) || AFTER_WHICH_SET.test(ask) || AFTER_HOW_MANY.test(ask)) {
    // What an action brings up can arrive after it returns.
    await Promise.race([invokeOnActiveTab("settle", [{ quietMs: 400, timeoutMs: 3000 }]).catch(() => null),
      new Promise((r) => setTimeout(r, 5000))]);
    const got = await invokeOnActiveTab("cameSince", []).catch(() => null);
    const came = got && got.ok && got.result;
    // A list the question is about, by its name or by its options' words.
    const qWords = meaningfulWords(ask).filter((w) => w.length > 2 && !CONTROL_VERB.test(w)
      && !/^(?:what|which|tell|can|could|selected|chosen|current|currently|available|options?|choices?|view|see)$/.test(w));
    const about = ((came && came.lists) || []).filter((l) => qWords.some((w) => wordMatchesText(w, l.label) || l.options.some((o) => wordMatchesText(w, o))));
    if (about.length === 1 && AFTER_HOW_MANY.test(ask) && !AFTER_WHICH_SET.test(ask)) {
      const l = about[0];
      const real = l.options.filter((o) => !/^(?:all\b|select\b|choose\b|--)/i.test(o) && o.trim());
      const answer = `${l.label}: ${real.length} (${real.slice(0, 12).join(", ")}${real.length > 12 ? ", ..." : ""})`;
      return { ...out, answer, display: { ...card, title: answer.slice(0, 60), answer, note: card.note ? `${card.note} - counted off the list it brought up` : "counted off the list it brought up" } };
    }
    if (about.length === 1 && !AFTER_HOW_MANY.test(ask)) {
      const l = about[0];
      const answer = AFTER_WHICH_SET.test(ask)
        ? (l.selected ? `${l.label}: ${l.selected} is selected` : null)
        : `${l.label}: ${l.options.filter((o) => !/^\s*(?:select|choose|pick|please)\b|^\s*-+\s*$/i.test(o)).join(", ")}`;
      if (answer) return { ...out, answer, display: { ...card, title: answer.slice(0, 60), answer, note: card.note ? `${card.note} - read off the list it brought up` : "read off the list it brought up" } };
    }
    if (AFTER_WHAT_CAN.test(ask) && came && came.controls && came.controls.length >= 2) {
      const answer = `${came.heading ? `${came.heading}: ` : ""}${came.controls.join(", ")}`;
      return { ...out, answer, display: { ...card, title: answer.slice(0, 60), answer, note: card.note ? `${card.note} - read off what it opened` : "read off what it opened" } };
    }
  }
  // A run that already answered is not asked again.
  if (String(res.answer || (res.display && res.display.answer) || "").trim()) return res;
  const status = await modelStatus().catch(() => null);
  if (!(status && status.ready)) {
    if (card) out.display = card;
    note("the action ran; answering the question needs the local model, which is not loaded");
    return out;
  }
  // Give the page time to draw what the action brought up.
  await waitForPageLoad();
  // A late navigation (a redirect, a jump menu's Go) is waited out first, or
  // the old page is read.
  await waitForNavigation(await currentTabUrl(), 1500);
  // Until the page stops changing, not a fixed pause: some content arrives after
  // the page says it has loaded.
  const readNow = async () => {
    forgetInventory();
    const r = await invokeOnActiveTab("readPage", []).catch(() => ({ ok: false }));
    return r.ok ? summariseForModel(r.result) : null;
  };
  await new Promise((r) => setTimeout(r, 700));
  let seen = await readNow();
  for (let tries = 0; tries < 4; tries++) {
    await new Promise((r) => setTimeout(r, 800));
    const again = await readNow();
    if (again === seen) break;
    seen = again;
  }
  try {
    const named = await invokeOnActiveTab("inventory", [{}]).catch(() => ({ ok: false }));
    seen = withNamesWhereThin(seen, controlsForModel((named.ok && named.result) || { controls: [] }));
  } catch (e) { /* the text alone, then */ }
  // What the action showed, by name: a panel's layers are checkboxes, not text.
  try {
    const inv = await invokeOnActiveTab("inventory", [{}]).catch(() => ({ ok: false }));
    const choices = ((inv.ok && inv.result && inv.result.controls) || [])
      .filter((c) => !c.hidden && (/^(checkbox|radio)$/i.test(String(c.type || ""))
        || /^(option|tab|menuitem|menuitemradio|menuitemcheckbox)$/i.test(String(c.kind || ""))))
      .map((c) => `${String(c.label || "").slice(0, 50)}${typeof c.checked === "boolean" ? (c.checked ? " (on)" : " (off)") : ""}`)
      .filter((t) => t.trim())
      .slice(0, 30);
    if (choices.length) {
      seen = [seen && seen !== "nothing readable" ? seen : null,
        "choices on the page now:", ...choices.map((c) => `  ${c}`)].filter(Boolean).join("\n");
    }
  } catch (e) { /* the page text is still there to answer from */ }
  // The data the action loaded, named by the control pressed, not the most
  // recent request (USGS reuses data it fetched earlier).
  const acted = [res.display && res.display.title,
    ...((res.history || res.steps || []).map((h) => h && h.label))].filter(Boolean).join(" ");
  const data = await pageDataLines(`${ask} ${acted}`);
  if (globalThis.__wcTrace) debugLog(`[read] data lines: ${JSON.stringify(data).slice(0, 400)}`);
  seen = composeObservation(seen, await passagesFor(ask), data, 2200);
  if (globalThis.__wcTrace) debugLog(`[read] observation: ${String(seen || "").replace(/\s+/g, " ").slice(0, 700)}`);
  const asked = await askModelForStep({ goal: ask, observation: String(seen || "nothing readable").slice(0, 2600),
    mode: "read" }).catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
  // A reply that would not parse still carries its words.
  const said = asked && !asked.timedOut
    ? answerTextOf(asked.ok !== false ? asked.step : null, asked.raw) : "";
  if (!asked || !said) {
    if (card) out.display = card;
    note("the action ran; the model gave no answer to the question");
    return out;
  }
  const notHere = admitsNoAnswer(said);
  out.answer = said;
  if (card) {
    card.answer = said;
    card.subtitle = said.slice(0, 140);
    card.rows = [...(card.rows || []), { name: "then read the page", value: notHere ? "it does not say" : "answered",
      meta: ask.slice(0, 60) }];
    out.display = card;
  }
  return out;
}

// A question is not a command for containing a verb: a leading wh-word makes
// it a question. "can you click search" is a polite command.
const QUESTION_LED = /^\s*(?:(?:up\s+to|as\s+of|in|at|on|for|by|from|since|until|during)\s+)?(?:what(?:'s)?|which|how|where|when|who|whose|why)\b/i;
function isCommand(instruction) {
  if (QUESTION_LED.test(instruction || "")) return false;
  if (CONTROL_VERB.test(instruction || "")) return true;
  // Asking for a filter is asking for something done.
  if (/^\s*(?:please\s+)?(?:filter|limit|narrow|restrict|only\s+show)\b/i.test(instruction || "")) return true;
  // "go" and "use" lead requests too ("go back one day", "use UTC time").
  if (/^\s*(?:please\s+)?(?:go|use)\b/i.test(instruction || "")) return true;
  // "Define a custom base period from 1991 to 2020" sets two boxes.
  if (RANGE_IN.test(instruction || "")) return true;
  // A verb with a typo is still a verb ("clcik 30 days").
  const first = String(instruction || "").trim().split(/\s+/)[0] || "";
  return looksLikeMisspelledVerb(first.toLowerCase());
}

// Words the chosen tool did not account for, so a dropped place is not
// mistaken for success.
function wordsLeftOver(def, args, words) {
  const consumed = new Set(toolVocabulary(def).fromName.split(/\s+/));
  for (const value of Object.values(args || {})) {
    for (const w of String(value).toLowerCase().split(/[^a-z0-9]+/)) if (w) consumed.add(w);
  }
  // A synonym standing in for the tool's verb is accounted for.
  return words.filter((w) => !consumed.has(w) && !CONTROL_VERB.test(w) && !verbFamily(w));
}

// A bounding box gives a centre and a zoom (tuned to NOAA's own URLs).
function viewForBox(box) {
  const [w, s, e, n] = box;
  const span = Math.max(Math.abs(e - w), Math.abs(n - s));
  const zoom = span > 30 ? 3 : span > 12 ? 4.5 : span > 6 ? 5.5 : span > 3 ? 6.5 : 7.5;
  return { lon: (w + e) / 2, lat: (s + n) / 2, zoom };
}

// On a map, "zoom in on Alaska" means go there. Moving the map directly is
// preferred to the site's search, which may not move it.
function redirectToPlace(instruction, routeGlobal, leftovers) {
  if (!leftovers.length) return null;
  const text = leftovers.join(" ");
  // A date is not a destination.
  if (looksLikeDate(instruction) || looksLikeDate(text)) return null;
  const state = findStateInText(text);
  const city = findCityInText(text);
  if (!state && !city) return null;

  const mover = (TOOL_DEFS[routeGlobal] || []).find((d) => !d.run && /goToView$/i.test(d.name));
  const box = state && STATE_BBOX[state.code];
  if (mover && box) {
    const view = viewForBox(box);
    return {
      name: mover.name,
      args: { lon: Math.round(view.lon * 1e4) / 1e4, lat: Math.round(view.lat * 1e4) / 1e4, zoom: view.zoom },
      insteadOf: "a relative zoom",
      movedTo: state.name,
    };
  }

  const search = (TOOL_DEFS[routeGlobal] || []).find((d) => !d.run && /search/i.test(d.name));
  if (!search) return null;
  const key = Object.keys((search.parameters && search.parameters.properties) || {})[0];
  if (!key) return null;
  const name = (state && state.name) || city.city;
  return { name: search.name, args: { [key]: name.replace(/\b\w/g, (c) => c.toUpperCase()) }, insteadOf: "a relative zoom" };
}

// Scores tools the page declared, with the manifest scorer.
function planDeclaredTool(instruction, tools) {
  const words = meaningfulWords(instruction);
  if (!words.length || !tools || !tools.length) return null;
  const defs = tools.map((t) => ({
    name: t.name, description: t.description, parameters: t.inputSchema, __tool: t,
  }));
  const scored = defs
    .map((def) => ({ def, score: scoreManifestTool(def, words, instruction) }))
    .filter((x) => x.score >= 4)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return null;
  const args = argsForTool(scored[0].def, instruction, words);
  if (args === null) return null;
  return { tool: scored[0].def.__tool, args };
}

function planManifestTool(instruction, routeGlobal) {
  const defs = (TOOL_DEFS[routeGlobal] || []).filter((d) => !d.run && !needsRealSelector(d));
  if (!defs.length) return null;
  const words = meaningfulWords(instruction);
  if (!words.length) return null;

  const scored = defs
    .map((def) => ({ def, score: scoreManifestTool(def, words, instruction) }))
    .filter((x) => x.score >= 4)          // a single description word is not enough
    .sort((a, b) => b.score - a.score);
  // A weak match must cover most of the instruction, or the match was only the
  // verb.
  if (scored.length && scored[0].score < 7) {
    const leftOver = wordsLeftOver(scored[0].def, argsForTool(scored[0].def, instruction, words) || {}, words);
    // More than half the words, and more than one, left over: not this tool.
    if (leftOver.length >= 2 && leftOver.length > words.length / 2) return null;
  }
  if (!scored.length) {
    // "show me Texas" on a map page: go there.
    return redirectToPlace(instruction, routeGlobal, words);
  }

  // In a near-tie, a tool that takes the value the instruction supplies wins;
  // tools whose arguments cannot be filled drop out.
  const tied = scored.filter((x) => scored[0].score - x.score < 2);
  const viable = tied
    .map((x) => ({ ...x, args: argsForTool(x.def, instruction, words) }))
    .filter((x) => x.args);
  if (!viable.length) return null;
  let chosen = viable[0];
  if (viable.length > 1) {
    const argCount = (x) => Object.keys(x.args).length;
    const most = Math.max(...viable.map(argCount));
    const takers = viable.filter((x) => argCount(x) === most);
    // Still tied: refuse rather than guess.
    if (takers.length > 1) return null;
    chosen = takers[0];
  }

  const leftovers = wordsLeftOver(chosen.def, chosen.args, words);
  const redirected = redirectToPlace(instruction, routeGlobal, leftovers);
  if (redirected) return redirected;
  return { name: chosen.def.name, args: chosen.args, unmatchedWords: leftovers.length ? leftovers : undefined };
}

/* ---------------------------------------------------------------------------
 * Did the action do anything? Snapshot the control states, act, let the page
 * settle, snapshot again, and report what moved. Never fails the action: if
 * snapshots are unavailable the result passes through.
 */
// One goal, as many steps as it takes: look at the page, plan the step toward
// the words not yet covered, run it, look again. A step must account for a
// word or reveal new controls (opening a panel counts), or the loop ends.
/* The model drives: look at the page, ask the model the next step, do it,
 * look again. Controls are numbered and chosen by number, since a small model
 * never types a name exactly. The keyword scorer stays behind "baseline:" so
 * the two can be compared.
 */
const AGENT_ACTIONS = new Set(
  ["click", "check", "select", "type", "search", "find", "read", "finish"]);

// Verbs a small model writes for the eight it was given, folded in.
const ACTION_SYNONYMS = new Map(Object.entries({
  choose: "select", pick: "select", set: "select",
  press: "click", tap: "click", open: "click", follow: "click", activate: "click",
  toggle: "check", enable: "check", tick: "check",
  enter: "type", fill: "type", input: "type",
  look: "read", view: "read", inspect: "read",
  answer: "finish", done: "finish", stop: "finish",
}));

// "Click A and click B" is two requests, run one at a time. A bare "and"
// separates only where a verb follows ("forecasts and outlooks" is a name).
const STEP_VERBS = "retrieve|fetch|query|click|press|tap|select|choose|pick|enable|disable|set|show|hide|open|close|search|find|look\\s*up|type|enter|toggle|turn|switch|go|zoom|download|read|plot|graph|chart|tick|untick|uncheck|check|put|change|make|play|view|display|expand|collapse|filter|sort|move|bring|pull|run|navigate|apply|load|reset|clear|remove|delete|build|start|stop|pause|discard|export|save|upload|add|rename|submit|cancel|confirm|refresh|reload|generate|compute|calculate|draw|activate|deactivate|rotate|tilt|pan|name";
// "and press go", "and hit enter", "and get the forecast" finish the step
// before them.
const THEN_PRESS_GO = /\b(?:and|then|,)\s+(?:then\s+)?(?:press|click|hit|tap)\s+(?:the\s+)?(?:go|submit|apply|update|search|enter|ok|view|show|plot)\b(?:\s+button)?\s*[.!]?\s*$/i;
const FINISHES_THE_STEP = "(?:press|click|hit|tap)\\s+(?:go|enter|submit|search)\\b|submit\\b|get\\s+(?:the\\s+)?(?:forecast|weather|results?)\\b";
const STEP_BOUNDARY = new RegExp(
  `\\s*(?:,\\s*then\\s+|\\s+then\\s+|\\s+and then\\s+)\\s*`
  + `|\\s*,\\s*(?:and\\s+)?(?!${FINISHES_THE_STEP})(?=(?:${STEP_VERBS})\\b)`
  + `|\\s+and\\s+(?!${FINISHES_THE_STEP})(?=(?:${STEP_VERBS})\\b)`
  // "X to A and Y to B" is two settings.
  + `|\\s+and\\s+(?=(?:the\\s+)?[a-z][a-z\\s-]{1,30}?\\s+to\\s+[a-z0-9.-])`
  // So is a comma before the next "Y to B".
  + `|\\s*,\\s*(?=(?:the\\s+)?[a-z][a-z\\s-]{1,30}?\\s+to\\s+[a-z0-9.-])`
  // "choose cedar rapids as the first scenario and des moines as the second"
  + `|\\s+and\\s+(?=[a-z0-9][a-z0-9\\s().-]{1,40}?\\s+as\\s+(?:the|a|an)\\s+[a-z0-9])`, "i");
function splitIntoSteps(instruction) {
  return String(instruction || "")
    // plot, graph and chart are step verbs too, and a comma followed by a verb
    // separates steps.
    .split(STEP_BOUNDARY)
    // Each clause loses its own courtesy words.
    .map((t) => plainlyPut(t.trim())).filter(Boolean)
    .flatMap(searchPressOfItsOwn)
    .flatMap(sharedVerbOfTwo)
    .flatMap((part, i, parts) => (parts.length > 1 ? sharedVerbList(part) : [part]));
}
/* A list under one verb ("choose X, Y, and search") is a step per item, where
 * each later item is more than one word ("Denver, Colorado" is a place).
 */
function sharedVerbList(part) {
  const m = String(part).match(/^\s*((?:please\s+)?(?:choose|select|pick|set|check|tick|turn\s+on|switch\s+on|enable|show|hide|turn\s+off|switch\s+off|uncheck|untick)(?:\s+me)?)\s+(.+)$/i);
  if (!m || !/,/.test(m[2])) return [part];
  const items = m[2].split(/\s*,\s*(?:and\s+)?/).map((x) => x.trim()).filter(Boolean);
  if (items.length < 2 || items.length > 6 || items.slice(1).some((x) => x.split(/\s+/).length < 2 || x.split(/\s+/).length > 6)) return [part];
  return items.map((x) => `${m[1]} ${x}`);
}
/* One showing or hiding verb with two "the ..." phrases is two steps; "the
 * rivers and lakes layer" stays whole.
 */
function sharedVerbOfTwo(part) {
  const m = String(part).match(/^\s*((?:please\s+)?(?:show|display|open|turn\s+on|switch\s+on|enable|add|hide|turn\s+off|switch\s+off|disable|remove|check|tick|uncheck|untick|select|choose|pick)(?:\s+me)?)\s+(the\s+[a-z][a-z' -]{1,40}?)\s*,?\s+and\s+(the\s+[a-z][a-z' -]{1,40}?)\s*$/i);
  return m ? [`${m[1]} ${m[2]}`, `${m[1]} ${m[3]}`] : [part];
}
// The same without "the", and as a list; the caller splits only where no
// control is called the whole phrase.
function sharedVerbLoose(part) {
  const m = String(part).match(/^\s*((?:please\s+)?(?:show|display|turn\s+on|switch\s+on|enable|add|hide|turn\s+off|switch\s+off|disable|remove|check|tick|uncheck|untick|select|deselect)(?:\s+me)?)\s+(.+?)\s*,?\s+and\s+((?:the\s+)?[a-z][a-z' -]{1,40}?)\s*$/i);
  if (!m) return null;
  const items = [...m[2].split(/\s*,\s*/), m[3]].map((x) => x.trim()).filter(Boolean);
  if (items.length > 8 || items.some((x) => !/^(?:the\s+)?[a-z][a-z' -]{1,40}$/i.test(x) || x.split(/\s+/).length > 5)) return null;
  return { parts: items.map((x) => `${m[1]} ${x}`), joined: `${m[2]} and ${m[3]}` };
}
/* A trailing period ("by month") is a step where the page has a control by
 * that name. Never for an order ("sort by year").
 */
const PERIOD_NAMES = { day: ["daily"], week: ["weekly"], month: ["monthly"], year: ["annual", "yearly", "annually"], hour: ["hourly"] };
function periodOfItsOwn(part) {
  const m = String(part).match(/^(.*\S)\s+(?:by|per|each|every)\s+(?:the\s+)?(day|week|month|year|hour)\s*$/i)
    || String(part).match(/^(.*\S)\s+(daily|weekly|monthly|yearly|annually|hourly)\s*$/i);
  if (!m || /^\s*(?:please\s+)?(?:sort|order|group|rank)\b/i.test(m[1])) return null;
  const unit = { daily: "day", weekly: "week", monthly: "month", yearly: "year", annually: "year", hourly: "hour" }[m[2].toLowerCase()] || m[2].toLowerCase();
  return { rest: m[1].trim(), names: PERIOD_NAMES[unit] };
}
// "and click search" after a list choice is a step of its own.
function searchPressOfItsOwn(part) {
  // A bare "submit" too: "pick fiscal year 2024, and submit" was one step.
  const m = String(part).match(/^(.*\S)\s*(?:,\s*(?:and\s+)?|\s+and\s+)((?:press|click|hit|tap)\s+(?:the\s+)?(?:search|submit)(?:\s+button)?|submit|apply(?:\s+(?:the\s+)?filters?)?)\s*(?:,\s*(?:and\s+)?(.+))?$/i);
  if (!m || /^\s*(?:please\s+)?(?:type|enter|fill|put|write|search|find|look\s*up|lookup|query)\b/i.test(m[1])) return [part];
  return [m[1].replace(/\s*,\s*$/, "").trim(), m[2].trim(), ...(m[3] ? [m[3].trim()] : [])];
}

// "the second location", "the last one": an ordinal picks a row of a pattern
// the inventory folded into one control. Leading or trailing; an ordinal
// before a figure ("the first 30 days") is a span.
const ORDINAL_WORDS = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7,
  eighth: 8, ninth: 9, tenth: 10, last: -1,
};
const ORD = "(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|\\d{1,2}(?:st|nd|rd|th))";
const ORDINAL_TAIL = new RegExp(
  `\\s+(?:for|of|on|in|at|from|under)\\s+the\\s+${ORD}(?!\\s+\\d)(?:\\s+[a-z']+){0,2}\\s*$`, "i");
const ORDINAL_LEAD = new RegExp(
  `^(\\s*(?:please\\s+)?(?:(?!the\\b)[a-z]+\\s+)?)(?:the\\s+)?${ORD}(?!\\s+\\d)\\s+`, "i");
function ordinalIn(text) {
  const t = String(text || "");
  let m = t.match(ORDINAL_TAIL);
  if (m) return { n: ordinalNumber(m[1]), word: m[1].toLowerCase(), rest: t.slice(0, m.index).trim() };
  m = t.match(ORDINAL_LEAD);
  if (m) {
    return { n: ordinalNumber(m[2]), word: m[2].toLowerCase(),
      rest: (m[1] + t.slice(m.index + m[0].length)).trim() };
  }
  return null;
}
function ordinalNumber(word) {
  const w = String(word).toLowerCase();
  if (ORDINAL_WORDS[w] !== undefined) return ORDINAL_WORDS[w];
  const n = parseInt(w, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// The control's nth member, or null; an unknown "last" is not guessed.
function nthOf(control, n) {
  if (!control || !n) return null;
  const members = control.members && control.members.length ? control.members : [control.selector];
  const total = Number(control.count) || members.length;
  if (n === -1) return members.length === total ? { ...control, selector: members[members.length - 1] } : null;
  return n <= members.length ? { ...control, selector: members[n - 1] } : null;
}

// The controls a clause names word for word, and the member it picks. Plain
// matching first ("first name" is a field). Compound leads first in
// CLAUSE_LEAD, so "set the time zone to UTC" loses all of "set ... to".
const CLAUSE_LEAD = /^\s*(?:please\s+)?(?:(?:switch|change|set)\s+(?:it|this|that|the\s+[a-z ]{1,30}?)\s+to|click|press|tap|select|choose|pick|set|toggle|enable|disable|turn\s+(?:on|off)|switch\s+(?:on|off)|check|tick|open|show|hide|pull\s+up|bring\s+up|go\s+to|take\s+me\s+to|(?:go\s+|switch\s+|change\s+)?back\s+to)\s+(?:me\s+)?/i;
// Other names a label gives itself: "... (HEFS)" is also HEFS.
function alsoCalled(label, control = null) {
  const t = String(label || "");
  // A section name we added to tell identical controls apart is not a name.
  if (control && control.section) {
    const own = t.replace(/\s*\([^()]*\)\s*$/, "");
    const flatOwn = own.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    return flatOwn ? [flatOwn] : [];
  }
  const flat = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const names = [];
  // Its tooltip, where the page gave one that differs from its text.
  if (control && control.hint) names.push(flat(control.hint));
  // A one-word button is also its action on its row ("clear cached data").
  if (control && control.context) names.push(flat(`${t} ${control.context}`));
  // A list number is not part of the name ("15 References").
  const unnumbered = flat(t).replace(/^\d+(?:\s\d+)*\s+(?=[a-z])/, "");
  if (unnumbered && unnumbered !== flat(t)) names.push(unnumbered);
  const m = t.match(/^(.*?)\s*\(([^()]{2,24})\)\s*$/);
  if (m) names.push(flat(m[1]), flat(m[2]));
  // Trailing tags come off ("Des Moines (M) (D)").
  const untagged = flat(t.replace(/(?:\s*\([^()]{1,24}\))+\s*$/, ""));
  if (untagged && untagged !== flat(t)) names.push(untagged);
  return names.filter((x) => x.length >= 2);
}

// A language's own name, read as its English one.
const LANGUAGE_OWN_NAMES = [
  [/\bespanol\b/, "spanish"], [/\bfrancais\b/, "french"], [/\bportugues\b/, "portuguese"],
  [/\bdeutsch\b/, "german"], [/\bitaliano\b/, "italian"], [/\btieng viet\b/, "vietnamese"],
  [/\bkreyol\b/, "creole"], [/\btagalog\b/, "tagalog"], [/\bpolski\b/, "polish"],
  [/中文|简体|繁體/, "chinese"], [/한국어/, "korean"], [/日本語/, "japanese"],
  [/русский/, "russian"], [/العربية/, "arabic"], [/हिन्दी/, "hindi"], [/فارسی/, "persian"],
];
function languageNamesFor(label, among = LANGUAGE_OWN_NAMES) {
  if (!among.length) return [];
  // Raw as well as folded: folding takes Hangul apart into its letters.
  const raw = String(label || "").toLowerCase();
  const t = foldAccents(raw);
  return among.filter(([re]) => re.test(t) || re.test(raw)).map(([, name]) => name);
}

function namedByClause(all, clause) {
  const flat = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  let exactly = false;
  let namedOtherwise = false;
  const match = (text) => {
    const whole = flat(text);
    // A misspelt leading verb comes off too.
    let lead = String(text).replace(CLAUSE_LEAD, "");
    if (lead === String(text)) {
      const first = lead.trim().split(/\s+/)[0] || "";
      if (first && looksLikeMisspelledVerb(first.toLowerCase())) {
        lead = lead.trim().slice(first.length).trim();
      }
    }
    // "the" comes off here, not in CLAUSE_LEAD, which phrase matching shares.
    const bare = flat(lead).replace(/^the\s+/, "");
    if (!bare && !whole) return [];
    // The sentence without articles ("show the legend" is "Show legend").
    const plainWhole = flat(String(text).replace(/\b(?:the|a|an|my|this|that)\b/gi, " "));
    // A request to show never presses a control that hides, and vice versa.
    const says = String(text).trim().toLowerCase();
    const wantsOpen = /^(?:please\s+)?(?:show|open|expand|display|turn\s+on|enable|reveal)\b/.test(says);
    const wantsShut = /^(?:please\s+)?(?:hide|close|collapse|turn\s+off|disable|dismiss)\b/.test(says);
    // Only where the rest is the same thing: a layer called "Open Water" is a
    // name, not the opposite of "disable".
    const requestRest = plainWhole.replace(/^(?:please\s+)?(?:show|open|expand|display|turn\s+on|enable|reveal|hide|close|collapse|turn\s+off|disable|dismiss)\s+/, "");
    const sameThing = (l) => l.replace(/^(?:hide|close|collapse|dismiss|show|open|expand|reveal)\s+/, "") === requestRest;
    const opposite = (l) => ((wantsOpen && /^(?:hide|close|collapse|dismiss)\b/.test(l))
      || (wantsShut && /^(?:show|open|expand|reveal)\b/.test(l))) && sameThing(l);
    let cutExactly = false;
    let named = all.filter((c) => {
      if (c.disabled || c.confidence === "low") return false;
      const l = flat(c.label);
      if (!l || opposite(l)) return false;
      return l === bare || l === whole || l === plainWhole || closeName(bare, l)
        || alsoCalled(c.label, c).some((a) => a === bare || a === whole || a === plainWhole);
    });
    // The control on this page, where a link elsewhere has the same name, unless
    // the request asks to go somewhere.
    if (named.length > 1 && !/\b(?:go|visit|navigate|take\s+me|website|site)\b/i.test(text)) {
      const here = named.filter((c) => !c.elsewhere && !leavesThePage(c));
      if (here.length && here.length < named.length) named = here;
    }
    // Where it is, said after what it is ("zoom in on the location map"): cut at
    // each on/in/at from the right, and take the rest only if exactly one control
    // is called it. Not at to/for, which carry values and ordinals.
    if (!named.length && !ordinalIn(text)) {
      const words = bare.split(" ");
      for (let i = words.length - 1; i > 0 && !named.length; i--) {
        if (!/^(?:on|in|at|within|inside)$/.test(words[i])) continue;
        const core = words.slice(0, i).join(" ").replace(/^the\s+/, "");
        if (!core) continue;
        // The cut-off part must be somewhere on the page ("zoom in on omaha" is not
        // just Zoom in).
        const tail = words.slice(i + 1).filter((w) => !/^(?:the|a|an|this|that|my)$/.test(w));
        const onPage = (w) => /^(?:map|maps|graph|chart|plot|page|table|panel|screen|sidebar|menu|toolbar|left|right|top|bottom|location|site|window|view)$/.test(w)
          || all.some((c) => ` ${flat(c.label)} `.includes(` ${w} `));
        if (!tail.length || !tail.every(onPage)) continue;
        const hits = all.filter((c) => !c.disabled && c.confidence !== "low"
          && (flat(c.label) === core || alsoCalled(c.label, c).includes(core)) && !opposite(flat(c.label)));
        if (hits.length === 1) { named = hits; cutExactly = true; }
      }
    }
    // The kind said after the name ("the stations tab" is Stations), where exactly
    // one control wears the rest.
    if (!named.length && !ordinalIn(text)) {
      const core = bare.replace(/\s+(?:tab|button|link|menu item|menu|option|checkbox|check box|toggle|dropdown|drop down|list|box|page|section|panel|pane|item|icon|uploader|upload|tool|widget|form|dialog|window|viewer|picker|selector|control|setting|settings|layer|view)$/, "")
        .replace(/^the\s+/, "");
      if (core && core !== bare) {
        const hits = all.filter((c) => !c.disabled && c.confidence !== "low"
          && (flat(c.label) === core || alsoCalled(c.label, c).includes(core)) && !opposite(flat(c.label)));
        if (hits.length === 1) { named = hits; cutExactly = true; }
      }
    }
    // A panel opener is skipped while anything else wears the name (opening the
    // accordion is not enabling the layer inside it); alone, opening it is the
    // request. A control's own label beats a name in parentheses.
    const ownName = named.filter((c) => { const l = flat(c.label); return l === bare || l === whole || l === plainWhole; });
    const byName = ownName.length ? ownName : named;
    const notDoors = byName.filter((c) => !c.opensPanel);
    // On screen beats behind something.
    const shown = notDoors.filter((c) => !c.hidden);
    const kept = shown.length ? shown : (notDoors.length ? notDoors : byName);
    // Whether the name was worn exactly (a later path handles that by comparing
    // labels) or reached another way, which only this path recognises.
    exactly = kept.some((c) => { const l = flat(c.label); return l === bare || l === whole; });
    namedOtherwise = !exactly && (cutExactly || kept.some((c) => {
      const l = flat(c.label);
      return l === plainWhole || alsoCalled(c.label, c).some((a) => a === bare || a === whole || a === plainWhole);
    }));
    return kept;
  };
  let plain = match(clause);
  // Two controls of one name, one in the site-wide search: the other one,
  // unless the request says site.
  if (plain.length > 1 && !/\b(?:site|website|whole\s+site)\b/i.test(clause)) {
    const own = plain.filter((c) => !c.inSiteSearch);
    if (own.length && own.length < plain.length) plain = own;
  }
  // Identical controls told apart only by their panels, and a request naming no
  // panel: the first.
  if (plain.length > 1 && plain.every((c) => c.section)) {
    const ownOf = (c) => flat(String(c.label).slice(0, Math.max(0, String(c.label).length - String(c.section).length - 3)));
    const saidWords = new Set(flat(clause).split(" "));
    const namesAPanel = plain.some((c) => flat(c.section).split(" ")
      .some((w) => w.length > 2 && !/^(?:the|and|for|of|page)$/.test(w) && saidWords.has(w) && !ownOf(c).split(" ").includes(w)));
    if (new Set(plain.map(ownOf)).size === 1 && !namesAPanel) plain = [plain[0]];
  }
  if (plain.length) {
    return { named: plain, n: null, word: null, how: exactly ? "exact" : namedOtherwise ? "named" : "close" };
  }
  const ord = ordinalIn(clause);
  if (ord && ord.rest && ord.n !== null) {
    const byOrd = match(ord.rest);
    if (byOrd.length) return { named: byOrd, n: ord.n, word: ord.word, how: "ordinal" };
    // "the first warning" among separate links that are each a warning: count the
    // controls wearing the noun, in page order.
    const noun = (meaningfulWords(String(ord.rest).replace(CLAUSE_LEAD, "")).find((w) => w.length > 3) || "")
      .replace(/s$/, "");
    if (noun) {
      const wearing = all.filter((c) => !c.disabled && c.confidence !== "low"
        // Ending in the noun: "Flash Flood Warning" is one, "Warnings By State" is not.
        && new RegExp(`\\b${noun}s?\\s*$`, "i").test(String(c.label || "").trim()));
      if (wearing.length >= 2) {
        const pick = ord.n === -1 ? wearing[wearing.length - 1] : wearing[ord.n - 1];
        if (pick) return { named: [pick], n: null, word: ord.word, how: "ordinal" };
      }
    }
  }
  // The page's own word for the thing asked for ("logarithmic" is "Log", "chart
  // key" is "Show legend"): exactly one control, or nothing.
  const said = String(clause).replace(CLAUSE_LEAD, "");
  const asked = conceptsInPhrase(said);
  // Only where the request is that concept and nothing else; leftover words
  // belong to the model.
  const spare = asked.size ? leftOverOfConcepts(said, asked) : ["x"];
  // "download" and "search" say what to do, not which thing, but still count as
  // accounted for.
  const ACTION_CONCEPTS = new Set(["download", "search"]);
  const wanted = new Set([...asked].filter((g) => !ACTION_CONCEPTS.has(g)));
  // A verb that is also a control's name goes with the meaning ("reset the map").
  const verbsNamed = meaningfulWords(said).filter((w) => NAMING_VERB.test(w) && !ACTION_CONCEPTS.has(w));
  if (wanted.size && !spare.length) {
    const byMeaning = all.filter((c) => {
      if (c.disabled || c.confidence === "low" || c.opensPanel) return false;
      if (!String(c.label || "").trim()) return false;
      if (verbsNamed.some((v) => !wordMatchesText(v, String(c.label).toLowerCase()))) return false;
      const has = conceptsInPhrase(c.label);
      if (!has.size) return false;
      // Every concept named, and no more.
      for (const g of wanted) if (!has.has(g)) return false;
      return true;
    });
    if (byMeaning.length === 1) {
      return { named: byMeaning, n: null, word: null, how: "concept" };
    }
  }
  return { named: [], n: null, word: null, how: null };
}

// Model status is cached for a few seconds. modelName: the display name for a
// model id, so a card says which model answered.
function modelName(id) {
  return globalThis.WC_MODEL_NAME(id);
}

// A card's headline: the first sentence of a long answer.
function headlineOf(text) {
  const t = String(text || "").trim().replace(/\s+/g, " ");
  const stop = t.search(/[.!?](\s|$)/);
  const first = stop > 0 ? t.slice(0, stop + 1) : t;
  return first.length <= 90 ? first : `${first.slice(0, 87)}...`;
}

// What someone would type to choose this model again.
function shortNameFor(id) {
  const m = (globalThis.WC_MODELS || []).find((x) => x.id === id);
  return m && m.aliases && m.aliases[0] ? m.aliases[0] : "qwen";
}

let lastTurnMs = 0;
let lastTurnCost = null;
let modelStatusCache = { at: 0, value: null };
let warmedOnce = false;
function rememberMachine(value) {
  if (value && value.gpu) lastKnownGpu = value.gpu;
  if (value && value.model) lastKnownPlanner = value.model;
  return value;
}

async function modelStatus({ maxAgeMs = 4000 } = {}) {
  if (modelStatusCache.value && Date.now() - modelStatusCache.at < maxAgeMs) {
    return modelStatusCache.value;
  }
  // Bounded, so a missing or loading document cannot hang the panel. The panel
  // is asked first; the hidden document is created only if the panel is not
  // there, so two copies of the model never compete for the GPU.
  try {
    const fromPanel = await chrome.runtime.sendMessage({ target: "panel", type: "panelStatus" });
    if (fromPanel && fromPanel.ok) {
      const value = {
        ready: !!fromPanel.ready,
        loading: !!fromPanel.loading,
        started: !!(fromPanel.ready || fromPanel.loading),
        hasGpu: fromPanel.hasGpu !== false,
        // Null when it holds nothing, never the default.
        model: fromPanel.model || null,
        // Progress, so a reopened panel can draw a bar.
        progress: fromPanel.progress || null,
        fraction: typeof fromPanel.fraction === "number" ? fromPanel.fraction : null,
        // The GPU this window runs on.
        gpu: fromPanel.gpu || null,
        where: "panel",
      };
      modelStatusCache = { at: Date.now(), value };
      return rememberMachine(value);
    }
  } catch (e) { /* no panel: the hidden document answers, below */ }

  try {
    await ensureOffscreenDocument();
    if (!warmedOnce) {
      warmedOnce = true;
      chrome.runtime.sendMessage({ target: "offscreen", type: "llmWarm" }).catch(() => {});
    }
  } catch (e) { /* no offscreen support; the scorer still answers */ }

  const value = await Promise.race([
    chrome.runtime.sendMessage({ target: "offscreen", type: "llmStatus" }).catch(() => null),
    // Six seconds: a busy GPU can be slow to reply, and losing the race read as
    // "no model".
    new Promise((r) => setTimeout(() => r(null), 6000)),
  ]);
  // Machine details are kept whatever the model status said.
  rememberMachine(value);
  // Only a definite answer is worth remembering. "Not loaded yet" changes.
  if (value && value.ready) modelStatusCache = { at: Date.now(), value };
  // No WebGPU cannot change without a reload: held for the session.
  else if (value && value.hasGpu === false) {
    modelStatusCache = { at: Date.now() + 86400000, value };
  }
  // A loading model is re-asked soon. Stored as an object, since the cache
  // check tests truthiness.
  else if (!value || !value.ready) {
    modelStatusCache = { at: Date.now() - 2500, value: value || { ready: false, absent: true } };
  }
  return value;
}

// Switches the loaded model through one path: tell the window holding it, and
// release the offscreen document only if that fails.
async function switchModelTo(id) {
  if (!id) return { ok: false, error: "no model named" };
  await chrome.storage.local.set({ llmModelId: id });
  modelStatusCache = { at: 0, value: null };
  try {
    await ensureOffscreenDocument();
    const said = await chrome.runtime.sendMessage(
      { target: "offscreen", type: "llmUseModel", model: id });
    if (said && said.ok) return { ok: true, model: said.model };
  } catch (e) { /* fall through to closing it */ }
  // Only if telling it did not work.
  await releaseOffscreenModel();
  return { ok: true, model: id };
}

/* The model is started by the first request that needs it, never ahead of
 * time, and waited on briefly: cached weights are ready in about ten seconds;
 * a first download is reported as such.
 */
async function startModelIfIdle({ waitMs = 20000 } = {}) {
  let st = await modelStatus({ maxAgeMs: 0 }).catch(() => null);
  if (!st || st.ready || st.hasGpu === false || !(await isLocalModelEnabled())) return st;
  // Only a load this call started is waited on.
  if (st.loading || st.started) return st;
  const chosen = await chrome.storage.local.get("llmModelId").then((g) => g.llmModelId).catch(() => null);
  const id = (chosen && globalThis.WC_MODEL_IDS && globalThis.WC_MODEL_IDS.includes(chosen)) ? chosen : WC_DEFAULT_MODEL;
  try {
    await Promise.resolve(chrome.runtime.sendMessage({ target: "panel", type: "panelWarm", model: id })).catch(() => null);
  } catch (e) { return st; }
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1000));
    st = await modelStatus({ maxAgeMs: 0 }).catch(() => null);
    if (!st || st.ready || st.error || (!st.loading && !st.started)) break;
  }
  return st;
}

async function releaseOffscreenModel() {
  modelStatusCache = { at: 0, value: null };
  warmedOnce = false;
  try {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    if (existing.length > 0) await chrome.offscreen.closeDocument();
  } catch (e) { /* nothing loaded; the next instruction creates it */ }
}

// Ranks the page's controls by meaning (embeddings), not shared words. A
// page's labels are embedded once and kept until it is acted on.
let meaningCache = { key: null, labels: null, vectors: null };
function forgetMeaning() { meaningCache = { key: null, labels: null, vectors: null }; }

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length && i < b.length; i++) {
    dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i];
  }
  return (na && nb) ? dot / Math.sqrt(na * nb) : 0;
}

/* Whether the embedder can load, remembered for the session so a machine
 * where it fails does not retry on every ask. A reload retries.
 */
let embedderFailedAt = 0;
const EMBEDDER_RETRY_MS = 10 * 60 * 1000;
function embedderIsOut() {
  return embedderFailedAt > 0 && Date.now() - embedderFailedAt < EMBEDDER_RETRY_MS;
}

async function embedTexts(texts) {
  if (embedderIsOut()) return null;
  // The panel first; the hidden document is not woken to ask.
  try {
    const fromPanel = await chrome.runtime.sendMessage(
      { target: "panel", type: "panelEmbed", texts });
    if (fromPanel && fromPanel.ok && fromPanel.vectors) return fromPanel.vectors;
    // The panel tried and failed: the hidden document would do no better.
    if (fromPanel && fromPanel.ok === false) {
      embedderFailedAt = Date.now();
      return null;
    }
  } catch (e) { /* no panel listening: the hidden document answers, below */ }
  await ensureOffscreenDocument();
  const res = await chrome.runtime.sendMessage({ target: "offscreen", type: "llmEmbed", texts })
    .catch(() => null);
  if (!res || !res.ok) { embedderFailedAt = Date.now(); return null; }
  return res.vectors;
}

// The controls a request most likely means, best first, or null without an
// embedder. Where one control is decisively closest (close in absolute terms
// and clear of the runner-up), the model is not asked at all.
const MEANING_SURE = 0.62;      // close enough to act on at all
const MEANING_CLEAR = 0.12;     // and this far ahead of the runner-up
async function decisiveByMeaning(goal, controls) {
  if (!controls || controls.length < 2) return null;
  const ranked = await rankByMeaning(goal, controls).catch(() => null);
  if (!ranked || ranked.length < 2) return null;
  const [first, second] = ranked;
  if (first.score < MEANING_SURE) return null;
  if (first.score - second.score < MEANING_CLEAR) return null;
  const c = first.control;
  if (!c || c.disabled || c.hidden || c.opensPanel) return null;
  if (TEXT_INPUT_KINDS.has(String(c.type || "").toLowerCase())) return null;
  return { control: c, score: first.score, clearBy: first.score - second.score };
}

// The embedder (1023 MB) is used only where there is room beside the planner;
// otherwise ranking returns nothing and the caller carries on.
const EMBEDDER_MB = 1023;
// Machine details from the last status call, read rather than asked for from
// inside a run.
let lastKnownGpu = null;
let lastKnownPlanner = null;
function roomForEmbedder() {
  const gpu = lastKnownGpu;
  if (!gpu || gpu.ok === false) return true;        // nothing known, no objection
  const both = (globalThis.WC_MODEL_VRAM(lastKnownPlanner || WC_DEFAULT_MODEL) || 0) + EMBEDDER_MB;
  const ram = (gpu.deviceMemoryGB || 0) * 1024;
  if (ram > 0 && both * 1.6 > ram) return false;
  const binding = Math.min(gpu.maxStorageMB || Infinity, gpu.maxBufferMB || Infinity);
  return !(Number.isFinite(binding) && binding > 0 && EMBEDDER_MB > binding);
}

/* A shortlist by words when there is no embedder: domain concepts count, it
 * keeps twenty-four, and only where some word touches a control. The prompt
 * calls it a shortlist and offers {"do":"find"} for the rest.
 */
function rankByWords(goal, controls) {
  const asked = conceptsInPhrase(goal);
  const words = meaningfulWords(goal)
    .filter((w) => !verbFamily(w) && !CONTROL_VERB.test(w) && w.length > 1);
  if (!words.length && !asked.size) return null;
  const scored = controls.map((c) => {
    const label = String(c.label || "");
    let score = 0;
    for (const w of words) {
      const hit = wordMatchesText(w, label);
      if (hit === "exact") score += 3;
      else if (hit) score += 2;
    }
    // The page's own word for the thing asked for.
    if (asked.size && label) {
      const has = conceptsInPhrase(label);
      for (const g of asked) if (has.has(g)) score += 3;
    }
    // An option counts for its list ("select alaska" means the state dropdown).
    for (const o of (c.options || []).slice(0, 40)) {
      const t = String(o.text || o.value || "");
      if (t && words.some((w) => wordMatchesText(w, t) === "exact")) { score += 2; break; }
    }
    // Named whole beats named in part.
    const own = meaningfulWords(label);
    if (score > 0 && own.length && own.length <= 4 && own.every((lw) => words.some((w) => wordMatchesText(w, lw) === "exact"))) score += 4;
    if (score > 0 && navigatesAway(c) && !GOES_SOMEWHERE.test(String(goal || ""))) score -= 2;
    return { control: c, score };
  }).sort((a, b) => b.score - a.score);
  return scored[0] && scored[0].score > 0 ? scored : null;
}

async function rankByMeaning(goal, controls) {
  const labels = controls.map((c) => String(c.label || "").slice(0, 80));
  if (!labels.length) return null;
  if (!roomForEmbedder()) return null;
  const key = labels.join("\u0000");
  if (meaningCache.key !== key) {
    const vectors = await embedTexts(labels);
    if (!vectors || vectors.length !== labels.length) return null;
    meaningCache = { key, labels, vectors };
  }
  const asked = await embedTexts([String(goal || "").slice(0, 200)]);
  if (!asked || !asked[0]) return null;
  return controls
    .map((c, i) => ({ control: c, score: cosine(asked[0], meaningCache.vectors[i]) }))
    .sort((a, b) => b.score - a.score);
}

// The panel first: Chrome throttles windows it cannot see (40.7 s in the
// offscreen document vs 0.5 s in the panel). Only one holds the weights.
let panelHasModel = false;
// Which window answered the last decision, and why, for the card.
let lastDecisionBy = null;
// Doors opened in this ask, shared by every path so none is pressed twice.
let doorsOpenedThisAsk = new Set();
// Pressed while looking, could not be shut again, and the ask failed: said on its card.
let doorsLeftThisAsk = [];
async function panelIsOpen() {
  try {
    const said = await chrome.runtime.sendMessage({ target: "panel", type: "panelPing" });
    if (said && said.ok) return true;
    lastDecisionBy = `panel answered but not ok: ${JSON.stringify(said).slice(0, 60)}`;
    return false;
  } catch (e) {
    lastDecisionBy = `no panel listening (${String((e && e.message) || e).slice(0, 50)})`;
    return false;
  }
}

async function askModelForStep(payload) {
  const askedAt = Date.now();
  const left = askModelTimeLeft();
  if (left < 4000) {
    debugLog("[model] this request's model time is spent - not asked");
    return { ok: false, timedOut: true, error: "the model did not answer in time" };
  }
  try {
    if (!Number.isFinite(left)) return await askModelForStepInner(payload);
    let timer = null;
    const out = await Promise.race([askModelForStepInner({ ...payload, timeCapMs: left }),
      new Promise((r) => { timer = setTimeout(() => r({ ok: false, timedOut: true, error: "the model did not answer in time" }), left); })]);
    clearTimeout(timer);
    return out;
  }
  finally { debugLog(`[model] ${(payload && payload.mode) || "step"} call took ${Date.now() - askedAt}ms`); }
}
async function askModelForStepInner(payload) {
  if (askCancelled()) return { ok: false, error: "cancelled" };
  // The prompt is built here so the panel and offscreen document get the same.
  // Questions get the reading prompt; everything else the operating prompt.
  const prompt = payload.mode === "choice" ? payload.prompt
    : payload.mode === "read"
    ? (globalThis.WC_BUILD_READ_PROMPT ? globalThis.WC_BUILD_READ_PROMPT(payload) : null)
    : payload.mode === "plan"
      ? (globalThis.WC_BUILD_PLAN_PROMPT ? globalThis.WC_BUILD_PLAN_PROMPT(payload) : null)
      : (globalThis.WC_BUILD_STEP_PROMPT ? globalThis.WC_BUILD_STEP_PROMPT(payload) : null);
  if (prompt && await panelIsOpen()) {
    if (!panelHasModel) {
      // Give the hidden copy back first, or the two of them share a card.
      await releaseOffscreenModel();
      panelHasModel = true;
    }
    try {
      // The stored choice, not a cached status, which may predate a switch.
      const chosen = await chrome.storage.local.get("llmModelId")
        .then((g) => g.llmModelId).catch(() => null);
      const useId = (chosen && globalThis.WC_MODEL_IDS.includes(chosen))
        ? chosen : WC_DEFAULT_MODEL;
      const said = await raceCancel(chrome.runtime.sendMessage({
        target: "panel", type: "panelStep", prompt, schema: payload.schema || null,
        logprobs: !!payload.logprobs, maxTokens: payload.maxTokens || null,
        model: useId,
        timeoutMs: Math.min(turnBudgetFor(useId), payload.timeCapMs || Infinity),
      }));
      if (said && said.ok) {
        // Parsed here: callers read .step.
        const parsed = globalThis.WC_FIRST_JSON_OBJECT(said.text || "");
        if (!parsed) {
          // With the raw text, so an answer cut off at the token limit can be salvaged.
          return { ok: false, cost: said.cost, raw: String(said.text || "").slice(0, 1200),
            error: `model did not return usable JSON: ${String(said.text || "").slice(0, 200)}` };
        }
        // Credit the model the answering window names.
        if (said.model) {
          modelStatusCache = { at: Date.now(),
            value: { ...(modelStatusCache.value || {}), ready: true, model: said.model } };
        }
        lastDecisionBy = "the panel";
        return { ok: true, step: parsed, cost: said.cost, ms: said.ms,
          raw: String(said.text || "").slice(0, 300), logprobs: said.logprobs || null };
      }
      if (said && said.error) {
        lastDecisionBy = `the panel, which failed: ${String(said.error).slice(0, 60)}`;
        // Which model failed, and whether it could ever fit this machine.
        const verdict = lastKnownGpu
          ? globalThis.WC_MODEL_FITS(useId, lastKnownGpu) : { fits: true };
        const remedy = verdict.fits ? "" : (() => {
          const best = globalThis.WC_BIGGEST_THAT_FITS(lastKnownGpu);
          return ` - ${verdict.why}`
            + (best && best.id !== useId
              ? `. Say "use ${best.aliases[0]}" for ${best.name}, the largest that fits` : "");
        })();
        return { ok: false,
          error: `${modelName(useId)} could not answer: ${String(said.error).slice(0, 120)}${remedy}` };
      }
    } catch (e) {
      lastDecisionBy = `the panel went away: ${String((e && e.message) || e).slice(0, 50)}`;
      panelHasModel = false;   // it closed mid-decision; fall back below
    }
  }
  if (panelHasModel) {
    // The panel is gone: it releases its model before the hidden one loads.
    await chrome.runtime.sendMessage({ target: "panel", type: "panelRelease" }).catch(() => {});
    panelHasModel = false;
  }
  await ensureOffscreenDocument();
  if (!lastDecisionBy) lastDecisionBy = "the hidden document";
  else lastDecisionBy += " - so the hidden document, which Chrome throttles";
  const res = await raceCancel(chrome.runtime.sendMessage({ target: "offscreen", type: "llmStep", ...payload }));
  if (!res) return { ok: false, error: "the model did not answer - it may still be loading" };
  return res;
}

// What the page can be told to do, in the order the model sees it. Hidden
// controls come with what opens them; disabled ones are left out. Pruning is
// structural and ignores the instruction: repeats are one control, guesses
// and unopenable hidden controls go. Site furniture (pagination, social
// links, skip links, cookie notices) is left out for what it is, not for what
// was asked.
// SPAN_DAYS: a phrase's span in days, so "a month", "4 weeks" and "30 days"
// compare by arithmetic, with nothing per site.
const SPAN_DAYS = { day: 1, week: 7, fortnight: 14, month: 30, quarter: 91, year: 365 };
const SPAN_WORD_NUM = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12,
};
function daysInPhrase(text) {
  const t = String(text || "").toLowerCase();
  // "30-day" and "30 day" alike, and a bare "annual" or "monthly".
  const m = t.match(/\b(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|twelve)[\s-]*(day|week|fortnight|month|quarter|year)s?\b/);
  if (m) {
    const n = /^\d+$/.test(m[1]) ? Number(m[1]) : SPAN_WORD_NUM[m[1]];
    if (n && SPAN_DAYS[m[2]]) return n * SPAN_DAYS[m[2]];
  }
  // A span with no number ("the past week") is one unit. Not a possessive:
  // "last year's data" is not a one-year span.
  const bare = t.match(/\b(?:the\s+)?(?:past|last|previous|this|full|whole|entire|coming|next)\s+(day|week|fortnight|month|quarter|year)\b(?!['’]s)/);
  if (bare) return SPAN_DAYS[bare[1]];
  if (/\bannual(ly)?\b|\byearly\b/.test(t)) return 365;
  if (/\bmonthly\b/.test(t)) return 30;
  if (/\bweekly\b/.test(t)) return 7;
  if (/\bdaily\b/.test(t)) return 1;
  return null;
}
// Within a tenth of each other is the same span.
function sameSpan(a, b) {
  if (!a || !b) return false;
  return Math.abs(a - b) <= Math.max(1, Math.round(Math.max(a, b) * 0.12));
}

// Furniture the request names (two words of it) is not furniture.
function furnitureAskedFor(goal, c) {
  const said = meaningfulWords(goal);
  const want = said.filter((w) => w.length > 2 && !CONTROL_VERB.test(w));
  const own = meaningfulWords(String(c.label || ""));
  // A short label said whole - "click 2024" on a row of year buttons.
  if (own.length && own.every((w) => said.includes(w))) return true;
  return own.filter((w) => w.length > 2 && want.includes(w)).length >= 2;
}

function isSiteFurniture(c) {
  // The control's own name, without the section we added.
  const whole = String(c.label || "");
  const own = c.section && whole.endsWith(` (${c.section})`) ? whole.slice(0, -(c.section.length + 3)) : whole;
  const label = own.toLowerCase();
  // goesTo is where the enclosing link points; there is no href field.
  const href = String(c.goesTo || c.href || "").toLowerCase();
  if (/^(skip to|here.s how you know)/.test(label)) return true;
  if (/facebook|twitter\.com|\bx\.com|instagram|youtube|linkedin|flickr|tumblr/.test(href)) {
    return true;
  }
  // Pagination reads the same on every site that has it.
  if (/^(first|last|next|previous|prev)\b.*\bpage\b/.test(label)) return true;
  if (/^page \d+$/.test(label) || /^\d+$/.test(label.trim())) return true;
  if (/^go to (the )?(first|last|next|previous) page$/.test(label)) return true;
  return false;
}

// The whole page is ranked and looked up (WHOLE_PAGE); only the prompt is cut
// (OFFER_MAX). Some sites put key controls past the two hundredth.
const OFFER_MAX = 120;
const WHOLE_PAGE = 400;

function controlsForModel(inv, { max = OFFER_MAX } = {}) {
  let all = (inv && inv.controls) || [];
  // A menu whose items are listed is not offered itself, unless the request
  // names it.
  const goal = String((activeAsk && activeAsk.instruction) || "");
  const doors = new Set(all.filter((c) => c.remembered && c.revealedBy).map((c) => c.revealedBy));
  if (doors.size) {
    const words = meaningfulWords(goal).filter((w) => !CONTROL_VERB.test(w));
    all = all.filter((c) => !doors.has(c.selector)
      || meaningfulWords(String(c.label || "")).some((w) => words.some((g) => wordMatchesText(g, w) === "exact")));
  }
  const seen = new Set();
  const kept = [];
  for (const c of all) {
    const label = String(c.label || "").trim();
    if (!label || c.disabled) continue;
    if (c.confidence === "low") continue;            // a pointer cursor, not a control
    if (c.hidden && !c.revealedBy) continue;         // hidden with no way in
    if (isSiteFurniture(c) && !furnitureAskedFor(goal, c)) continue;  // chrome, unless the request names it
    if (NOT_A_PRESS.test(String(c.kind || c.role || "").toLowerCase())) continue;  // a part of the page, not a press
    const key = `${c.kind}:${c.type || ""}:${label.toLowerCase()}`;
    if (seen.has(key)) continue;                     // the same thing twice over
    seen.add(key);
    kept.push(c);
    // A folded run's member the request names is offered as itself.
    for (const m of namedMembers(goal, c)) { if (kept.length < max) kept.push(m); }
    if (kept.length >= max) break;
  }
  return kept;
}
function namedMembers(goal, c) {
  const labels = c.memberLabels || [];
  if (!labels.length || !goal) return [];
  const g = ` ${String(goal).toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  const out = [];
  labels.forEach((l, i) => {
    if (i === 0 || !c.members || !c.members[i]) return;
    // What sets it apart from the one folded over it, said in the request.
    const own = String(l).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ");
    const head = String(labels[0]).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ");
    const apart = own.filter((w) => !head.includes(w) && (w.length > 2 || /\d/.test(w)));
    if (apart.length && apart.every((w) => g.includes(` ${w} `))) {
      out.push({ ...c, label: l, selector: c.members[i], count: 1, members: undefined, memberLabels: undefined });
    }
  });
  return out.slice(0, 3);
}

// Which kind of slow, since the advice is opposite: a slow GPU wants a
// smaller model, but Chrome's software renderer makes every model crawl.
function slowDecisionHint(ms, gpu) {
  const secs = Math.round(ms / 1000);
  if (gpu && gpu.software) {
    return `one decision takes about ${secs}s because this is not running on the`
      + ` graphics card - Chrome is using a software renderer${
        gpu.describedAs ? ` (${gpu.describedAs})` : ""}, which is roughly ten times slower.`
      + " Check chrome://gpu, and that hardware acceleration is on in Chrome's settings";
  }
  // Points at the picker where it is now.
  return `one decision takes about ${secs}s on this machine`
    + " - a smaller model, from the picker at the top of the panel, is two to four times quicker";
}

function turnBudgetFor(modelId) {
  const mb = (globalThis.WC_MODEL_VRAM && globalThis.WC_MODEL_VRAM(modelId)) || 0;
  return mb >= 5000 ? 180000 : mb >= 3000 ? 120000 : mb >= 2000 ? 90000 : 45000;
}

/* One model budget for the whole request, sized from what a turn has cost
 * here, plus some per further step; when spent, the request ends on what it
 * has.
 */
function askModelBudgetMs(instruction) {
  const parts = Math.max(1, splitIntoSteps(String(instruction || "")).length);
  const first = lastTurnMs ? Math.min(150000, Math.max(60000, lastTurnMs * 4)) : 150000;
  const more = Math.max(45000, lastTurnMs * 2);
  return Math.min(300000, first + (parts - 1) * more);
}
function askModelTimeLeft() {
  return activeAsk && activeAsk.modelBy ? activeAsk.modelBy - Date.now() : Infinity;
}
function turnBudgetMs() {
  return turnBudgetFor((modelStatusCache.value && modelStatusCache.value.model) || WC_DEFAULT_MODEL);
}

/* The lists a question is about, read out with their options, and the answer
 * when one list answers "what can be chosen". The best-matching list wins.
 */
const WHAT_CAN = /^\s*(?:what|which)\b[^?]{0,60}?\b(?:can\s+(?:be|i|you|we|one)\b|are\s+(?:available|offered|listed|there|possible|supported|provided)|is\s+available|options?|choices?|(?:are|is)\s+(?:in|under|inside|within|behind)\b)/i;
function listChoicesFor(goal, pool) {
  const qWords = meaningfulWords(goal).filter((w) => w.length > 3 && !/^(?:what|which|here|this|page|displayed|available|there|does|tell|show|shown|list|listed|options?|choices?)$/.test(w));
  const stem = (w) => w.replace(/(?:ies|es|s)$/, "");
  const lines = [];
  const listed = [];
  // A menu the reader looked inside is a list too.
  const menus = new Map();
  for (const c of pool) {
    if (!c.remembered || !c.revealedByLabel || !String(c.label || "").trim()) continue;
    if (!menus.has(c.revealedByLabel)) menus.set(c.revealedByLabel, []);
    menus.get(c.revealedByLabel).push({ text: String(c.label).trim(), value: String(c.label).trim() });
  }
  pool = [...pool, ...[...menus].map(([label, options]) => ({ label, options, fromMenu: true }))];
  for (const c of pool) {
    if (!(c.options || []).length || lines.length >= 6) continue;
    const lab = String(c.label || "").toLowerCase();
    const hits = qWords.filter((w) => wordMatchesText(w, lab) || lab.includes(stem(w))).length;
    if (!hits) continue;
    const opts = c.options.filter((o) => !placeholderOption(o)).map((o) => String(o.text || o.value).trim()).filter(Boolean);
    if (!opts.length) continue;
    lines.push(`${String(c.label).slice(0, 40)}: ${opts.slice(0, 12).join(", ")}${opts.length > 12 ? `, and ${opts.length - 12} more` : ""}`);
    listed.push({ line: lines[lines.length - 1], hits, opts, hidden: !!c.hidden });
  }
  // A name asked after among a list's options ("a fire called Moonshine"), only
  // for a word that picks out a few options.
  for (const c of pool) {
    if (c.fromMenu || (c.options || []).length < 2 || lines.length >= 6 || lines.some((l) => l.startsWith(`${String(c.label).slice(0, 40)}:`))) continue;
    const opts = c.options.filter((o) => !placeholderOption(o)).map((o) => String(o.text || o.value).trim()).filter(Boolean);
    const found = new Set();
    for (const w of qWords) {
      const m = opts.filter((o) => wordMatchesText(w, o.toLowerCase()) === "exact");
      if (m.length && m.length <= 3) m.forEach((o) => found.add(o));
    }
    if (found.size) lines.push(`${String(c.label).slice(0, 40)} includes: ${[...found].join(", ")}`);
  }
  // "What can be turned on here" is the switches, which no dropdown lists.
  if (!listed.length && /\b(?:turn(?:ed)?\s+on|enabled?|toggled?|switch(?:ed)?\s+on|activated?|checked)\b/i.test(goal)) {
    const names = pool.filter((x) => !x.hidden && /checkbox|switch/i.test(`${x.type || ""} ${x.kind || ""} ${x.role || ""}`))
      .map((x) => String(x.label || "").trim()).filter((l) => l && l.length <= 60);
    const uniq = [...new Set(names)];
    if (uniq.length) {
      lines.push(`Can be turned on: ${uniq.slice(0, 12).join(", ")}${uniq.length > 12 ? `, and ${uniq.length - 12} more` : ""}`);
      listed.push({ line: lines[lines.length - 1], hits: 1, opts: uniq, hidden: false });
    }
  }
  let direct = null;
  if (listed.length && WHAT_CAN.test(goal)) {
    const ranked = listed.slice().sort((x, y) => y.hits - x.hits || (x.hidden - y.hidden) || y.opts.length - x.opts.length);
    const top = ranked[0];
    const lesser = (o) => o.opts.every((v) => top.opts.includes(v)) || o.opts.length * 2 <= top.opts.length;
    if (ranked.slice(1).every((o) => o.hits < top.hits || lesser(o))) direct = top.line;
  }
  return { lines, direct };
}

/* The controls nearest a request, by words on their names, other names and
 * options: twenty lines rather than the whole page.
 */
// Only a request about the map's view gets a map library's own buttons.
const ABOUT_THE_MAP_VIEW = /\b(?:zoom|rotate|tilt|pan|camera|full\s*screen|fullscreen|scale|keyboard|shortcuts?|street\s*view|satellite|terrain|compass|north|map\s+type|move\s+(?:the\s+)?map|re-?cent(?:er|re))\b/i;
// Verbs that are also control names ("zoom", "search"), weighted above a
// shared noun.
const NAMING_VERB = /^(?:zoom|search|download|sort|group|reset|clear|apply|find)$/;
const GOES_SOMEWHERE = /\b(?:go|open|visit|navigate|take\s+me|follow|link|page|jump|switch\s+to)\b/i;
function shortlistFor(goal, controls, max = 20) {
  const all = meaningfulWords(goal);
  // Worked out once, not sixteen regexes against every control.
  const languagesAsked = LANGUAGE_OWN_NAMES.filter(([, name]) => all.includes(name));
  const words = all.filter((w) => !CONTROL_VERB.test(w));
  const verbs = all.filter((w) => NAMING_VERB.test(w));
  const typing = carriesAValue(goal);
  // The map library's own buttons only for a request about the view, or one
  // that names a button whole.
  if (!ABOUT_THE_MAP_VIEW.test(String(goal || ""))) {
    const named = (c) => { const own = meaningfulWords(String(c.label || "")); return own.length > 0 && own.every((lw) => words.some((w) => wordMatchesText(w, lw) === "exact")); };
    controls = controls.filter((c) => !c.mapChrome || named(c));
  }
  const scored = controls.map((c, i) => {
    const label = String(c.label || "").toLowerCase();
    let n = 0;
    for (const w of words) { const h = wordMatchesText(w, label); if (h === "exact") n += 2; else if (h) n += 1; }
    for (const w of verbs) if (wordMatchesText(w, label) === "exact") n += 3;
    // A value to type goes in a box.
    if (typing && takesTyping(c)) n += 1;
    if (!n && alsoCalled(c.label, c).some((a) => words.some((w) => wordMatchesText(w, a)))) n += 1;
    // A language's link wears its own name ("En Español" for Spanish).
    if (languagesAsked.length && languageNamesFor(c.label, languagesAsked).length) n += 5;
    const opts = c.options || [];
    if (opts.length && words.some((w) => opts.some((o) => wordMatchesText(w, String(o.text || o.value || "").toLowerCase()) === "exact"))) n += 3;
    if (c.hidden) n -= 0.5;
    // Named whole beats named in part.
    const own = meaningfulWords(label);
    if (n > 0 && own.length && own.length <= 4 && own.every((lw) => all.some((w) => wordMatchesText(w, lw) === "exact"))) n += 3;
    // A link to another page only when the request asks to go somewhere.
    if (n > 0 && navigatesAway(c) && !GOES_SOMEWHERE.test(String(goal || ""))) n -= 1;
    return { c, i, n };
  });
  const top = scored.filter((x) => x.n > 0).sort((a, b) => b.n - a.n || a.i - b.i).slice(0, max);
  // Padded with the page's form, not its navigation; a link leaving the page
  // only when the request's words reach it.
  const leaves = (c) => !!(c.goesTo && !/^#/.test(String(c.goesTo)));
  for (const x of scored) { if (top.length >= max) break; if (!top.includes(x) && !x.c.hidden && !leaves(x.c)) top.push(x); }
  return top.sort((a, b) => a.i - b.i).map((x) => x.c);
}

/* One model call plans the whole request; the page then runs and checks each
 * step, finding each control again (by selector, then name) since earlier
 * steps may have redrawn the page. Null where nothing was planned.
 */
/* A link leaving the page is pressed only when the request asks to go
 * somewhere and names where.
 */
// That is, another site or a new tab; links within the site are the model's
// call.
function leavesThePage(c) {
  return !!c.elsewhere || /\bopens?\s+in\s+(?:a\s+)?new\s+(?:tab|window)\b/i.test(String(c.label || ""));
}
function askedToLeaveFor(goal, c) {
  const want = meaningfulWords(goal).filter((w) => !CONTROL_VERB.test(w));
  // Without a page's "(opens in a new tab)" suffix, and with a language link
  // named by the language.
  const label = String(c.label || "").replace(/\s*\([^()]*\)\s*$/, "");
  const names = [...meaningfulWords(label), ...languageNamesFor(label)];
  if (GOES_SOMEWHERE.test(goal) && names.some((w) => want.includes(w))) return true;
  // Asking to see a link named whole is asking to go there.
  return /\b(?:show|see|view|display|bring\s+up|pull\s+up)\b/i.test(goal)
    && names.length > 0 && names.every((w) => want.includes(w));
}

// A control that undoes things (reset, clear, delete...) only when asked.
const UNDOES = /\b(?:reset|clear|delete|remove|erase|discard|cancel|log\s*out|sign\s*out)\b/i;
// "take every layer off" asks to clear, without the word.
const ASKS_TO_CLEAR = /\b(?:get\s+rid\s+of|start\s+(?:over|again)|wipe)\b|\b(?:all|every|everything)\b[^.?!]{0,40}\b(?:off|away|gone|hidden)\b|\b(?:turn|switch|take|hide|uncheck|untick|disable)\s+(?:off\s+|away\s+)?(?:all|every|everything)\b/i;
function undoesUnasked(goal, c) { return UNDOES.test(String(c.label || "")) && !UNDOES.test(goal) && !ASKS_TO_CLEAR.test(goal); }
// A link to another page of the site (a path or a #/route); #section stays.
function navigatesAway(c) {
  if (c.samePage) return false;
  const to = String(c.goesTo || "");
  return !!to && !/^javascript:/i.test(to) && !/^#(?![!/])/.test(to);
}
// Whether a request names anything of a control, by word or meaning. A close
// glyph (×) is "close".
const CLOSE_GLYPH = /^\s*(?:[\u00d7\u2715\u2716\u2717xX]|close|dismiss)\s*$/i;
const spokenLabel = (c) => (CLOSE_GLYPH.test(String(c.label || "")) ? "close" : String(c.label || ""));
function namesNothingOf(goal, c, value) {
  const label = `${spokenLabel(c)} ${value == null ? "" : String(value)}`.toLowerCase();
  const words = meaningfulWords(goal).filter((w) => w.length > 2 && !CONTROL_VERB.test(w) && !verbFamily(w));
  if (words.some((w) => wordMatchesText(w, label))) return false;
  const want = conceptsInPhrase(String(goal)); const has = conceptsInPhrase(label);
  return ![...want].some((g) => has.has(g));
}
// The placeholders in the plan prompt's examples, copied instead of filled in.
const PLACEHOLDER = /^\s*(?:OPTION|TEXT|WORDS|NAME|VALUE)\s*$/;

/* The control a request names completely: every word of its name is in the
 * request. The most complete name, and only one.
 */
// Words that say what kind of thing, not which: "the buildings layer".
const KIND_WORDS = new Set(["layer", "layers", "section", "sections", "panel", "tab", "page", "item", "option", "list", "overlay", "button", "link", "menu", "data", "map", "view", "step", "steps"]);
function wholeNamedAmong(goal, controls) {
  const g = String(goal).toLowerCase();
  // A condition or a puzzle is not a name.
  if (IS_CONDITIONAL.test(String(goal))) return null;
  const hits = [];
  for (const c of controls || []) {
    const kind = String(c.type || c.kind || "").toLowerCase();
    if (c.hidden || c.disabled || c.elsewhere || TEXT_INPUT_KINDS.has(kind) || LIST_TYPE.test(kind)) continue;
    const label = String(c.label || "").trim();
    if (!label || label.length > 60) continue;
    const words = meaningfulWords(label).filter((w) => w.length > 1);
    if (!words.length || words.length > 6 || !words.every((w) => wordMatchesText(w, g))) continue;
    hits.push({ c, n: words.length });
  }
  if (!hits.length) return null;
  const best = Math.max(...hits.map((h) => h.n));
  const top = hits.filter((h) => h.n === best).map((h) => h.c);
  if (new Set(top.map((c) => String(c.label).toLowerCase().trim())).size !== 1) return null;
  // Nothing asked beyond the name, a verb and what kind of thing it is.
  const own = meaningfulWords(String(top[0].label));
  const leftover = meaningfulWords(String(goal)).filter((w) => w.length > 1 && !CONTROL_VERB.test(w) && !verbFamily(w)
    && !KIND_WORDS.has(w) && !own.some((o) => wordMatchesText(w, o) || wordMatchesText(o, w)));
  if (leftover.length) return null;
  return top.find((c) => /^(?:a|link|button|checkbox|radio|switch|menuitem|tab|option)$/.test(String(c.kind || c.type || "").toLowerCase())) || top[0];
}
/* What a press revealed, and the one thing in it the request names: a
 * sidebar section that opens onto the layer asked for. Only a press that
 * stayed on the page and revealed a handful of controls.
 */
const controlKey = (c) => `${String(c.kind || "")}|${String(c.label || "").toLowerCase().trim()}`;
async function pressRevealedNamed(routeGlobal, goal, before, already = new Set()) {
  const was = new Set((before || []).filter((c) => !c.hidden).map(controlKey));
  forgetInventory();
  const inv = await invokeOnActiveTab("inventory", [{}]).catch(() => null);
  const now = ((inv && inv.ok && inv.result && inv.result.controls) || []).filter((c) => !c.hidden);
  const appeared = now.filter((c) => !was.has(controlKey(c)));
  if (!appeared.length || appeared.length > 40) return { appeared: appeared.length };
  const hit = wholeNamedAmong(goal, appeared);
  if (!hit || already.has(controlKey(hit))) return { appeared: appeared.length };
  const sw = /^(?:checkbox|radio|switch)$/.test(String(hit.type || hit.kind || "").toLowerCase());
  const ran = await runVerified(routeGlobal, sw ? { name: "pageCheck", args: { selector: hit.selector, on: true } }
    : { name: "pageClick", args: { selector: hit.selector } });
  forgetInventory();
  return { appeared: appeared.length, pressed: hit, ran };
}

/* Choice mode: the model picks one control from a lettered list, answering
 * with one letter. It cannot name a control that is not there, and the
 * letter's probability says how sure it is; an unsure choice is handed back.
 * "decide choice" / "decide plan" switch modes.
 */
const CHOICE_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXY".split("");
/* A step carrying a value to type or set goes to the rest of the agent;
 * choice only picks which control.
 */
function carriesAValue(part) {
  const t = String(part || "");
  if (/^\s*(?:please\s+)?(?:type|enter|fill(?:\s+in)?|write|input)\b/i.test(t)) return true;
  // "put" is typing only into something ("put 20001 in the zip box").
  if (/^\s*(?:please\s+)?put\b.*\b(?:in|into)\s+\S/i.test(t)) return true;
  if (SEARCH_CLAUSE.test(t) || RANGE_IN.test(t)) return true;
  const m = t.match(SET_TO);
  return !!(m && listWords(m[1]).filter((w) => !CONTROL_VERB.test(w) && !verbFamily(w)).length && listWords(m[2]).length);
}
// Takes typing: a text box or a searchable dropdown.
function takesTyping(c) {
  const kind = String(c.type || c.kind || "").toLowerCase();
  return TEXT_INPUT_KINDS.has(kind) || ((/^(?:combobox|listbox|input)$/.test(kind) || /\binput box\b/i.test(String(c.label || ""))) && !(c.options || []).length);
}
const CHOICE_SURE = 0.4;
// Choice is the default; "decide plan" brings back the planner.
async function decisionMode() {
  return chrome.storage.local.get("decisionMode").then((g) => g.decisionMode || "choice").catch(() => "choice");
}
// Page regions are not things to press.
const NOT_A_PRESS = /^(?:region|main|application|document|group|presentation|figure|article|section|navigation|banner|contentinfo|complementary|canvas|img|image)$/;
function choiceLine(c) {
  const kind = String(c.type || c.kind || "").toLowerCase();
  const what = /checkbox|switch/.test(kind) ? `switch, ${c.checked ? "on" : "off"}`
    : /radio/.test(kind) ? `option, ${c.checked ? "chosen" : "not chosen"}`
    : LIST_TYPE.test(kind) || (c.options || []).length ? "list"
    : TEXT_INPUT_KINDS.has(kind) ? "text box"
    : kind === "tab" ? "tab"
    // A closed menu says so.
    : c.opensPanel && !c.expanded ? "menu, closed - opens more choices"
    : kind === "a" || kind === "link" ? (c.goesTo && navigatesAway(c) ? "link to another page" : "link")
    : "button";
  const where = c.section ? `, in ${String(c.section).slice(0, 30)}` : c.hidden && c.revealedByLabel ? `, behind ${String(c.revealedByLabel).slice(0, 30)}` : "";
  // A bare arrow or sign is described ("steps back / previous").
  const bare = String(c.label || "").trim();
  const step = /^(?:-|\u2212|\u2013|<|\u2039|\u00ab|\u25c0|\u2190|<<)$/.test(bare) ? ", steps back / previous"
    : /^(?:\+|>|\u203a|\u00bb|\u25b6|\u2192|>>)$/.test(bare) ? ", steps forward / next" : "";
  return `${String(c.label).replace(/\s+/g, " ").slice(0, 70)} (${what}${step}${where})`;
}
async function askChoice(goal, lines, question, zMeans) {
  const letters = CHOICE_LETTERS.slice(0, lines.length);
  const allowed = [...letters, "Z"];
  const prompt = [
    "You operate a web page for a person.",
    `Their request: "${goal}"`,
    question,
    ...lines.map((l, i) => `${letters[i]}) ${l}`),
    `Z) ${zMeans}`,
    'Answer with JSON: {"choice": "<one letter>"}',
  ].join("\n");
  const schema = JSON.stringify({ type: "object", properties: { choice: { type: "string", enum: allowed } }, required: ["choice"] });
  const asked = await askModelForStep({ mode: "choice", prompt, schema, logprobs: true, maxTokens: 16 });
  if (!asked || !asked.ok || !asked.step) return { error: (asked && asked.error) || "no answer", cost: asked && asked.cost };
  const written = String(asked.step.choice || "").trim().toUpperCase();
  // The most likely allowed letter at temperature 1, whatever was sampled.
  const asLetter = (t) => { const m = String(t || "").match(/^[\s"']*([A-Z])[\s"']*$/); return m ? m[1] : null; };
  const at = (asked.logprobs || []).find((t) => asLetter(t.token));
  const dist = at ? [{ letter: asLetter(at.token), p: Math.exp(at.logprob) }, ...(at.top || []).map((x) => ({ letter: asLetter(x.token), p: Math.exp(x.logprob) }))]
    .filter((x) => x.letter && allowed.includes(x.letter)) : [];
  const byLetter = new Map();
  for (const d of dist) if (!byLetter.has(d.letter) || byLetter.get(d.letter) < d.p) byLetter.set(d.letter, d.p);
  const ranked = [...byLetter.entries()].map(([letter, p]) => ({ letter, p })).sort((a, b) => b.p - a.p);
  const letter = ranked.length ? ranked[0].letter : written;
  if (!allowed.includes(letter)) return { error: `answered "${letter}"`, cost: asked.cost };
  const p = ranked.length ? ranked[0].p : null;
  const runnersUp = ranked.slice(1, 3);
  return { letter, index: letters.indexOf(letter), p, runnersUp, cost: asked.cost, ms: asked.ms };
}
async function chooseAndAct(routeGlobal, goal, { rounds = 3 } = {}) {
  const began = Date.now();
  const history = [];
  let calls = 0;
  let cost = null;
  const pct = (p) => (p == null ? "?" : `${Math.round(p * 100)}%`);
  const wantsOff = /\b(?:uncheck|untick|turn\s+off|switch\s+off|disable|deselect|hide)\b/i.test(goal);
  // After a way in opened, choose among what it revealed.
  let revealedKeys = null;
  for (let round = 0; round < rounds; round++) {
    const inv = await invokeOnActiveTab("inventory", [{ includeHidden: true }]).catch(() => null);
    if (!inv || !inv.ok || !inv.result) break;
    const pressedLabels = new Set(history.filter((h) => h.label).map((h) => String(h.label).toLowerCase().trim()));
    const offered = shortlistFor(goal, controlsForModel(inv.result, { max: WHOLE_PAGE })
      .filter((c) => !c.disabled && String(c.label || "").trim() && String(c.label).length <= 100 && (!c.hidden || c.revealedBy)
        && !NOT_A_PRESS.test(String(c.kind || c.role || "").toLowerCase())
        && !pressedLabels.has(String(c.label).toLowerCase().trim())
        && (!revealedKeys || revealedKeys.has(controlKey(c)))), CHOICE_LETTERS.length);
    if (!offered.length) break;
    const done = history.filter((h) => h.ok && !h.skipped).map((h) => h.did).join("; ");
    const asked = await askChoice(goal, offered.map(choiceLine),
      round === 0 ? "Which one control on the page carries out the request?"
        : `Done so far: ${done}. Which control comes next, if the request is not finished yet?`,
      round === 0 ? "none of these" : "nothing more - the request is done");
    calls++;
    if (asked.cost) cost = asked.cost;
    // No usable first choice hands the request back; later, the run ends.
    if (asked.error) {
      if (round === 0) return null;
      history.push({ did: "asked the model to choose", ok: false, changed: false, outcome: `no usable choice: ${String(asked.error).slice(0, 60)}` });
      break;
    }
    if (asked.letter === "Z") {
      if (round === 0) return null;
      history.push({ did: "the model chose to stop", ok: true, changed: false, skipped: true, outcome: `the request is done (${pct(asked.p)} sure)` });
      break;
    }
    const target = offered[asked.index];
    const sureEnough = asked.p == null || asked.p >= CHOICE_SURE;
    if (!sureEnough) {
      if (round === 0) return null;
      history.push({ did: `"${String(target.label).slice(0, 40)}" left alone`, ok: true, changed: false, skipped: true, outcome: `the model was only ${pct(asked.p)} sure` });
      break;
    }
    // The two guards kept: no leaving the page, no undoing, unless asked.
    if ((leavesThePage(target) && !askedToLeaveFor(goal, target)) || undoesUnasked(goal, target)) {
      if (round === 0) return null;
      history.push({ did: `"${String(target.label).slice(0, 40)}" left alone`, ok: true, changed: false, skipped: true, outcome: "it would leave the page or undo what was set, which the request did not ask for" });
      break;
    }
    await revealFirst(target);
    const kind = String(target.type || target.kind || "").toLowerCase();
    let call;
    let picked = null;
    if ((target.options || []).length) {
      const opts = (target.options || []).filter((o) => !placeholderOption(o));
      const words = meaningfulWords(goal);
      const named = opts.filter((o) => words.some((w) => wordMatchesText(w, String(o.text || o.value || "").toLowerCase())));
      const shown = (named.length ? [...named, ...opts.filter((o) => !named.includes(o))] : opts).slice(0, CHOICE_LETTERS.length);
      const which = await askChoice(goal, shown.map((o) => String(o.text || o.value).slice(0, 70)),
        `In the list "${String(target.label).slice(0, 50)}", which option does the request want?`, "none of these");
      calls++;
      if (which.error || which.letter === "Z" || (which.p != null && which.p < CHOICE_SURE)) {
        if (round === 0) return null;
        break;
      }
      picked = { option: shown[which.index], p: which.p };
      call = { name: "pageSelectOption", args: { selector: target.selector, value: picked.option.value || picked.option.text } };
    } else if (/checkbox|radio|switch/.test(kind)) {
      call = { name: "pageCheck", args: { selector: target.selector, on: !wantsOff } };
    } else if (takesTyping(target)) {
      // What to type is not a choice among options; the rest of the agent has that.
      if (round === 0) return null;
      break;
    } else {
      call = { name: "pageClick", args: { selector: target.selector } };
    }
    const before = (inv.result.controls || []).filter((c) => !c.hidden).map(controlKey);
    call.label = String(target.label || "");
    const ran = await runVerified(routeGlobal, call);
    const r = (ran && ran.result) || {};
    const moved = typeof r.itChanged === "boolean" ? r.itChanged : didItMove(ran);
    const label = String(target.label).slice(0, 40);
    history.push({
      did: picked ? `select "${label}" ${String(picked.option.text || picked.option.value).slice(0, 30)}` : `${call.name === "pageCheck" ? "check" : "click"} "${label}"`,
      ok: !!ran && ran.ok !== false, changed: moved, label: target.label,
      outcome: ran && ran.ok === false ? `failed: ${String(ran.error || "").slice(0, 60)}`
        : `chosen by the model, ${pct(asked.p)} sure${picked ? `; option ${pct(picked.p)} sure` : ""}${asked.runnersUp.length ? ` (next: ${asked.runnersUp.map((x) => `${String((offered[CHOICE_LETTERS.indexOf(x.letter)] || {}).label || x.letter).slice(0, 24)} ${pct(x.p)}`).join(", ")})` : ""}`,
    });
    if (!ran || ran.ok === false) break;
    // Another choice only where the press put new controls on the page.
    forgetInventory();
    const after = await invokeOnActiveTab("inventory", [{}]).catch(() => null);
    const was = new Set(before);
    const newly = ((after && after.ok && after.result && after.result.controls) || []).filter((c) => !c.hidden && !was.has(controlKey(c)));
    const appeared = newly.length;
    // Only a way in (a section or menu) asks again; anything else is the request
    // carried out.
    if (!appeared || call.name !== "pageClick" || !target.opensPanel) break;
    // A menu the request names whole is the request too.
    if (wholeNamedAmong(goal, [target]) === target && splitIntoSteps(goal).length < 2) break;
    revealedKeys = new Set(newly.map(controlKey));
  }
  if (!history.length) return null;
  return { history, calls, tookMs: Date.now() - began, cost };
}
function choiceCard(routeGlobal, goal, out, model) {
  const acted = out.history.filter((h) => !h.skipped);
  const failed = out.history.filter((h) => !h.ok).length;
  return {
    ok: out.history.some((h) => h.ok && !h.skipped), plannedBy: "choice", steps: out.history,
    display: {
      title: acted.length ? String(acted[acted.length - 1].did).slice(0, 60) : "nothing chosen",
      subtitle: failed ? `${failed} of ${out.history.length} failed` : `${acted.length} step${acted.length === 1 ? "" : "s"}, each chosen by ${model}`,
      stats: [], rows: out.history.map((h) => ({ name: String(h.did).slice(0, 44), value: !h.ok ? "failed" : h.skipped ? "left alone" : h.changed ? "done" : "no change",
        meta: String(h.outcome || "").slice(0, 90), tone: !h.ok ? "alert" : h.changed ? "ok" : "warn" })),
      note: `${out.calls} choice${out.calls === 1 ? "" : "s"} by the model, ${Math.round(out.tookMs / 1000)}s`, source: routeGlobal,
    },
  };
}

/* Sections first, where the page has closed ones and the request names
 * nothing showing: the page looks through them one at a time.
 */
// A step's row says the state it left ("now on", "already off").
function pressedValue(st) {
  const named = /^(?:on|off|open|shut)$/;
  if (st.alreadySo && named.test(String(st.now))) return `already ${st.now}`;
  if (st.changed && named.test(String(st.now)) && st.was !== st.now) return `now ${st.now}`;
  return null;
}

// The card for a request reached by trying controls in turn.
function pursuedReply(chased, leads, source) {
  const acted = chased.steps.filter((st) => !/^(?:opened|closed)$/.test(st.did));
  const last = acted[acted.length - 1] || {};
  return {
    ok: true, plannedBy: "pursued", steps: chased.steps,
    display: {
      title: String(last.label || "Done").slice(0, 60),
      subtitle: [
        ...leads,
        (typeof last.now === "boolean" || /^(?:on|off|open|shut)$/.test(String(last.now))) && last.was !== last.now ? `${last.label}: ${last.was} \u2192 ${last.now}`
          : last.alreadySo && /^(?:on|off|open|shut)$/.test(String(last.now)) ? `${last.label} was already ${last.now}` : null,
      ].filter(Boolean).join(" \u00b7 "),
      stats: [{ label: "steps", value: String(chased.steps.length) }],
      rows: chased.steps.map((st) => ({
        name: String(st.label || st.did).slice(0, 50),
        value: st.did === "opened" ? (st.appeared > 0 && st.appeared !== true ? `revealed ${st.appeared}` : "opened") : st.did === "closed" ? "shut again, it did not hold it"
          : pressedValue(st) ? pressedValue(st) : st.changed ? "changed" : st.alreadySo ? "already so" : "no change",
        meta: st.did, tone: st.did === "opened" || st.changed || st.alreadySo ? "ok" : "warn",
      })),
      source,
    },
  };
}

async function sectionsFirst(routeGlobal, wanted) {
  if (!isCommand(wanted) || IS_CONDITIONAL.test(wanted)) return null;
  const inv = await readInventory();
  const showing = ((inv.ok && inv.result && inv.result.controls) || []).filter((c) => !c.hidden);
  if (wholeNamedAmong(wanted, showing)) return null;
  const doors = await invokeOnActiveTab("disclosures", [{ match: wanted }]).catch(() => ({ ok: false }));
  if (!((doors.ok && doors.result && doors.result.disclosures) || []).some((d) => d.section)) return null;
  const chased = await pursueGoal(routeGlobal, wanted).catch(() => null);
  if (!chased || !chased.done) return null;
  const acted = chased.steps.filter((st) => !/^(?:opened|closed)$/.test(st.did));
  const last = acted[acted.length - 1] || {};
  return {
    ok: true, plannedBy: "pursued", steps: chased.steps,
    display: {
      title: String(last.label || "Done").slice(0, 60),
      subtitle: [
        chased.opened.length ? `opened ${chased.opened.map((o) => `"${o}"`).join(", then ")} to reach it` : null,
        chased.unconfirmed ? "pressed - the page gave no sign it changed, so this could not be checked" : null,
      ].filter(Boolean).join(" \u00b7 ") || "done",
      stats: [{ label: "steps", value: String(chased.steps.length) }],
      rows: chased.steps.map((st) => ({
        name: String(st.label || st.did).slice(0, 50),
        value: st.did === "opened" ? "opened" : st.did === "closed" ? "shut again, it did not hold it" : pressedValue(st) ? pressedValue(st) : st.changed ? "changed" : st.alreadySo ? "already so" : "pressed, not confirmed",
        meta: st.did, tone: st.did === "opened" || st.changed || st.alreadySo ? "ok" : "warn",
      })),
      note: "the page's sections were looked through one at a time, so the model was not asked",
      source: routeGlobal,
    },
  };
}

async function planWithModel(routeGlobal, goal, { maxSteps = null } = {}) {
  const inv = await invokeOnActiveTab("inventory", [{ includeHidden: true }]).catch(() => null);
  if (!inv || !inv.ok || !inv.result) return null;
  // Every model sees the same list size: the needed control is in the top
  // twenty for 242 of the bench's 244 steps.
  const LIST = 20, OPTIONS = 8;
  let shortlist = shortlistFor(goal, controlsForModel(inv.result, { max: WHOLE_PAGE }).filter((c) => String(c.label || "").length <= 100), LIST);
  if (!shortlist.length) return null;
  const began = Date.now();
  const flat = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  let names = globalThis.WC_PLAN_NAMES(shortlist).map(flat);
  const listsHolding = (value) => shortlist.filter((c) => (c.options || []).some((o) => flat(o.text || o.value) === flat(value)));
  const history = [];
  const done = new Set();
  const multiTouched = new Set();
  // At most two plans; the second only when the first left part of the request
  // out, told what is done.
  const evident = splitIntoSteps(goal).length;
  // The bound holds over both plans together, not each.
  let budget = maxSteps || Math.min(12, evident * 3 + 1);
  let calls = 0;
  // A press that revealed controls, none of them named, earns a second plan.
  let revealedOnly = false;
  const pressedKeys = new Set();
  let cost = null;
  let rounds = 2;
  for (let round = 0; round < rounds; round++) {
  const changedBefore = history.filter((h) => h.ok && h.changed && !h.skipped).length;
  if (round) {
    // The bound counts what was done, not what was refused.
    budget = Math.max(budget, (maxSteps || Math.min(12, evident * 3 + 1)) - history.filter((h) => h.ok && !h.skipped).length);
    // The second plan sees what the first revealed.
    const again = await invokeOnActiveTab("inventory", [{ includeHidden: true }]).catch(() => null);
    if (again && again.ok && again.result) {
      shortlist = shortlistFor(goal, controlsForModel(again.result, { max: WHOLE_PAGE }).filter((c) => String(c.label || "").length <= 100), LIST);
      names = globalThis.WC_PLAN_NAMES(shortlist).map(flat);
    }
  }
  const asked = await askModelForStep({ mode: "plan", goal, controls: shortlist, history, optionsShown: OPTIONS, schema: globalThis.WC_PLAN_SCHEMA(shortlist) });
  calls++;
  if (asked && asked.cost) cost = asked.cost;
  const steps = asked && asked.ok && asked.step && Array.isArray(asked.step.steps) ? asked.step.steps : [];
  debugLog(`[plan] "${goal}": ${steps.length} step(s) over ${shortlist.length} controls in ${asked && asked.ms ? asked.ms : Date.now() - began}ms${round ? " (second plan)" : ""}${asked && asked.error ? ` - ${asked.error}` : ""}`);
  if (globalThis.__wcTrace) debugLog(`[plan] steps: ${JSON.stringify(steps).slice(0, 600)}`);
  if (!steps.length) break;
  // A plan no longer than the request (three steps a part, plus one). Where it
  // includes the control the request names completely, it needs nothing else.
  const namesWhole = steps.some((st) => { const c = shortlist[names.indexOf(flat(st.name))]; return c && wholeNamedAmong(goal, [c]) === c; });
  // One press per control per plan, unless the request asks again.
  const actedThisPlan = new Set();
  const repeatAsked = /\b(?:twice|again|two\s+times|\d+\s+times)\b/i.test(goal);
  const goalWordsP = meaningfulWords(goal);
  const wantsOpenP = /^(?:please\s+)?(?:show|open|expand|display|turn\s+on|enable|reveal|view)\b/i.test(goal);
  const wantsShutP = /^(?:please\s+)?(?:hide|close|collapse|turn\s+off|disable|dismiss)\b/i.test(goal);
  // When something the request names is in view, opening an unrelated menu is
  // not a way in to it. Only openers; other controls stay the model's call.
  const namedInView = shortlist.some((c) => !c.hidden && !c.disabled && (!namesNothingOf(goal, c, null)
    || (c.options || []).some((o) => goalWordsP.some((w) => w.length > 1 && wordMatchesText(w, String(o.text || o.value || "").toLowerCase()) === "exact"))));
  for (const st of steps) {
    if (budget-- <= 0) break;
    let act = String(st.do || "click").toLowerCase();
    if (st.value != null && PLACEHOLDER.test(String(st.value))) {
      history.push({ did: `${act} "${String(st.name || "").slice(0, 40)}"`, ok: false, changed: false, skipped: true, outcome: "the plan copied a placeholder instead of a value" });
      continue;
    }
    // The same step twice is once.
    const key = `${act}|${flat(st.name)}|${flat(st.value)}`;
    if (done.has(key)) continue;
    done.add(key);
    if (act === "search") {
      // A search only when the request asks to search.
      if (!/\b(?:search|look\s*up|find|query|lookup)\b/i.test(goal)) { history.push({ did: `search "${String(st.value || "").slice(0, 40)}"`, ok: false, changed: false, outcome: "the request did not ask to search" }); continue; }
      const searched = await searchClause(routeGlobal, `search for ${String(st.value || "").trim()}`).catch(() => null);
      history.push({ did: `search "${String(st.value || "").slice(0, 40)}"`, ok: !!searched, changed: !!searched,
        outcome: searched ? "searched" : "no search box for that here" });
      continue;
    }
    // Of controls sharing a name, one that stays on the page.
    const sameName = shortlist.filter((c, i) => names[i] === flat(st.name));
    let planned = (sameName.length > 1 ? (sameName.find((c) => !c.elsewhere && !leavesThePage(c)) || sameName[0]) : sameName[0])
      || shortlist[Number(st.n)] || null;
    // The fuller name the request says in full, small words included.
    if (planned && act === "click") {
      const rawWords = (t) => flat(t).split(" ").filter(Boolean);
      const goalRaw = new Set(rawWords(goal));
      const ownW = meaningfulWords(String(planned.label || ""));
      const ownRaw = rawWords(planned.label);
      const fuller = shortlist.filter((c) => c !== planned && !c.hidden && !c.disabled && !c.elsewhere && String(c.label || "").length <= 60)
        .filter((c) => {
          const w = meaningfulWords(String(c.label || "")), wr = rawWords(c.label);
          return (w.length > ownW.length || wr.length > ownRaw.length) && ownW.every((x) => w.includes(x))
            && wr.every((x) => goalRaw.has(x) || goalWordsP.some((g) => wordMatchesText(x, g) || wordMatchesText(g, x)));
        });
      if (ownW.length && fuller.length && new Set(fuller.map((c) => flat(c.label))).size === 1) planned = fuller[0];
    }
    // Repairs: a value that is an option of exactly one list goes to that list;
    // a check on something that is not a box is a press.
    if (act === "select" && !(planned && (planned.options || []).some((o) => flat(o.text || o.value) === flat(st.value)))) {
      const h = listsHolding(st.value); if (h.length === 1) planned = h[0];
    }
    // "Select X" on something that is not a list: the control named X.
    if (act === "select" && st.value && !(planned && (planned.options || []).length) && !listsHolding(st.value).length) {
      const base = (l) => flat(String(l || "").replace(/\s*\([^)]*\)\s*$/, ""));
      const own = shortlist.filter((c) => !c.hidden && base(c.label) === flat(st.value)
        && /checkbox|radio|switch|button|tab|option|^a$|link/.test(String(c.type || c.kind || "").toLowerCase()));
      if (own.length === 1) { planned = own[0]; act = /checkbox|radio|switch/.test(String(own[0].type || own[0].kind || "").toLowerCase()) ? "check" : "click"; }
    }
    if (act === "check" && planned && !/checkbox|radio|switch/.test(String(planned.type || planned.kind || "").toLowerCase())) act = "click";
    if (!planned) { history.push({ did: `${act} "${String(st.name || "").slice(0, 40)}"`, ok: false, changed: false, outcome: "not one of the controls offered" }); continue; }
    const now = await invokeOnActiveTab("inventory", [{ includeHidden: true }]).catch(() => null);
    const cs = (now && now.ok && now.result && now.result.controls) || [];
    const target = cs.find((c) => c.selector === planned.selector) || cs.find((c) => flat(c.label) === flat(planned.label)) || planned;
    await revealFirst(target);
    if (undoesUnasked(goal, target)) {
      history.push({ did: `"${String(target.label).slice(0, 40)}" left alone`, ok: true, changed: false, skipped: true,
        outcome: "it would undo what was set, and the request did not ask for that" });
      continue;
    }
    // Not the opposite of the request ("open the glossary" is not Close glossary).
    {
      const l = String(target.label || "").toLowerCase().trim();
      const rest = meaningfulWords(l.replace(/^(?:close|hide|collapse|dismiss|show|open|expand|reveal)\s+/, ""));
      // Unless the request says the name whole ("turn off show text").
      const namedWhole = ` ${flat(goal)} `.includes(` ${flat(l)} `);
      const opposite = !namedWhole && ((wantsOpenP && /^(?:close|hide|collapse|dismiss)\b/.test(l)) || (wantsShutP && /^(?:show|open|expand|reveal)\b/.test(l)))
        && rest.length && rest.every((x) => goalWordsP.includes(x));
      if (opposite) {
        history.push({ did: `click "${String(target.label).slice(0, 40)}"`, ok: true, changed: false, skipped: true,
          outcome: "left alone - it does the opposite of what was asked" });
        continue;
      }
    }
    const actedKey = String(target.selector || flat(target.label));
    if (actedThisPlan.has(actedKey) && !repeatAsked) {
      history.push({ did: `${act} "${String(target.label).slice(0, 40)}"`, ok: true, changed: false, skipped: true,
        outcome: "left alone - this plan had already acted on it" });
      continue;
    }
    actedThisPlan.add(actedKey);
    if (act === "click" && leavesThePage(target) && !askedToLeaveFor(goal, target)) {
      history.push({ did: `click "${String(target.label).slice(0, 40)}"`, ok: true, changed: false, skipped: true,
        outcome: "left alone - it leaves this page, and the request did not ask to go there" });
      continue;
    }
    // Padding: a link elsewhere on the site only when the request names something
    // of it; anything else unnamed only until the request's parts are done. A
    // step that ran counts as done even with no visible change. Opening a section
    // is a way in, not padding.
    const doneSoFar = history.filter((h) => h.ok && !h.skipped && !h.door).length;
    // With the named control in the plan, steps on anything not named completely
    // are extra, and so is a value nobody said once the parts are done.
    const valueUnsaid = (act === "select" || act === "type") && st.value != null && String(st.value).trim()
      && !flat(String(st.value)).split(" ").filter((v) => v.length > 1).some((v) => goalWordsP.some((g) => wordMatchesText(v, g) || wordMatchesText(g, v)));
    if ((namesNothingOf(goal, target, st.value) && (navigatesAway(target) || doneSoFar >= evident
          || (namedInView && !target.hidden && (target.expanded === false || target.sectionHead || target.opensPanel))))
        || (namesWhole && wholeNamedAmong(goal, [target]) !== target)
        || (valueUnsaid && doneSoFar >= evident)) {
      history.push({ did: `${act} "${String(target.label).slice(0, 40)}"`, ok: true, changed: false, skipped: true,
        outcome: "left alone - the request names nothing of it" });
      continue;
    }
    if (act === "select" && st.value != null && String(st.value).trim() && holdsNoList(target)) {
      const picked = await pickFromOpened(routeGlobal, target, String(st.value));
      const ok = !!(picked && picked.ran && picked.ran.ok !== false);
      history.push({ did: `select "${String(target.label).slice(0, 40)}" ${String(st.value).slice(0, 30)}`, ok, changed: ok && didItMove(picked.ran),
        outcome: ok ? `picked "${String(picked.label).slice(0, 40)}"` : `failed: no "${String(st.value).slice(0, 30)}" to pick there` });
      forgetInventory();
      continue;
    }
    // Only words the request gave are typed.
    if (act === "type" && st.value != null && String(st.value).trim()) {
      const said = meaningfulWords(String(st.value));
      if (said.length && !said.some((w) => goalWordsP.some((g) => wordMatchesText(w, g) || wordMatchesText(g, w)))) {
        history.push({ did: `type "${String(target.label).slice(0, 40)}"`, ok: true, changed: false, skipped: true,
          outcome: "left alone - the request gave nothing like that to type" });
        continue;
      }
    }
    // A site search box is typed into only when the request asks to search.
    if (act === "type" && /\bsearch\b/i.test(`${target.label || ""} ${target.type || ""}`) && !/\b(?:search|look\s*up|find|query|lookup)\b/i.test(goal)) {
      history.push({ did: `type "${String(target.label).slice(0, 40)}"`, ok: true, changed: false, skipped: true,
        outcome: "left alone - it is a search box, and the request did not ask to search" });
      continue;
    }
    // On or off is the request's to say, not the model's.
    const call = act === "check"
      ? actionToCall("check", target, { ...st, on: !/\b(?:uncheck|untick|turn\s+off|switch\s+off|disable|deselect|remove|clear|hide)\b/i.test(goal) })
      : actionToCall(act, target, st);
    // The second value chosen in one multi-select within a plan joins the first.
    if (call && call.name === "pageSelectOption" && /multiple/i.test(String(target.type || ""))) {
      if (multiTouched.has(target.selector)) call.args.add = true;
      multiTouched.add(target.selector);
    }
    const value = st.value != null && act !== "click" && act !== "check" ? ` ${String(st.value).slice(0, 30)}` : "";
    if (!call) { history.push({ did: `${act} "${String(target.label).slice(0, 40)}"${value}`, ok: false, changed: false, outcome: "that control cannot do that" }); continue; }
    const ran = await runVerified(routeGlobal, call);
    const r = (ran && ran.result) || {};
    const moved = typeof r.itChanged === "boolean" ? r.itChanged : didItMove(ran);
    history.push({ did: `${act} "${String(target.label).slice(0, 40)}"${value}`, ok: ran && ran.ok !== false, changed: moved,
      // Ran on a control the request names, with no change this can see.
      unseen: !!(ran && ran.ok !== false && !moved && !namesNothingOf(goal, target, st.value)) || undefined,
      outcome: ran && ran.ok === false ? `failed: ${String(ran.error || "").slice(0, 60)}`
        : typeof r.itChanged === "boolean" ? `${r.was} -> ${r.now}` : moved ? "the page changed" : "nothing visibly changed" });
    pressedKeys.add(controlKey(target));
    forgetInventory();
    if (act === "click" && ran && ran.ok !== false && !navigatesAway(target) && !target.elsewhere
        && wholeNamedAmong(goal, [target]) !== target) {
      const seen = await pressRevealedNamed(routeGlobal, goal, cs, pressedKeys);
      if (seen.appeared && seen.appeared <= 40) {
        history[history.length - 1].door = true;
        if (seen.pressed) {
          const okay = !!(seen.ran && seen.ran.ok !== false);
          pressedKeys.add(controlKey(seen.pressed));
          history.push({ did: `click "${String(seen.pressed.label).slice(0, 40)}"`, ok: okay, changed: okay && didItMove(seen.ran), named: true,
            outcome: okay ? "it appeared when the step before opened its section, and the request names it" : `failed: ${String((seen.ran && seen.ran.error) || "").slice(0, 60)}` });
          budget--;
        } else revealedOnly = true;
      }
    }
  }
  // A step on a named control that showed no visible change is not a step left
  // out; a second plan could only add padding.
  const short = history.filter((h) => h.ok && !h.skipped && !h.door && (h.changed || h.unseen)).length < evident;
  // Values the request gave that a list now offers (a form that fills its next
  // list once one is chosen).
  let leftListed = false;
  if (!(short || history.some((h) => !h.ok))) {
    const used = history.filter((h) => h.ok && !h.skipped).map((h) => h.did).join(" ").toLowerCase();
    const left = goalWordsP.filter((w) => !CONTROL_VERB.test(w) && !KIND_WORDS.has(w) && !wordMatchesText(w, used));
    // Waited for while a list fills from the server.
    for (const until = Date.now() + 6000; left.length && !leftListed && Date.now() < until;) {
      forgetInventory();
      const now = await invokeOnActiveTab("inventory", [{}]).catch(() => null);
      const cs = (now && now.ok && now.result && now.result.controls) || [];
      leftListed = cs.some((c) => !c.hidden && !c.disabled
        && (c.options || []).some((o) => !placeholderOption(o) && left.some((w) => wordMatchesText(w, String(o.text || o.value || "").toLowerCase()) === "exact")));
      const filling = cs.some((c) => !c.hidden && LIST_TYPE.test(String(c.type || c.kind || ""))
        && (c.disabled || !(c.options || []).some((o) => !placeholderOption(o))));
      if (leftListed || !filling) break;
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  if (!(short || leftListed || history.some((h) => !h.ok) || (revealedOnly && !history.some((h) => h.named)))) break;
  // A chain of dependent lists earns a plan per level, up to four.
  if (leftListed && round + 1 >= rounds && rounds < 4
      && history.filter((h) => h.ok && h.changed && !h.skipped).length > changedBefore) rounds++;
  revealedOnly = false;
  }
  // A plan that did nothing but be refused hands the request on.
  if (!history.length || history.every((h) => h.skipped)) return null;
  return { ok: true, history, planned: history.length, calls, shortlisted: shortlist.length, tookMs: Date.now() - began, cost };
}

async function runModelAgent(routeGlobal, goal, { maxSteps = 6, budgetMs = null, deadlineAt = null, chain = null, onlyModel = false } = {}) {
  if (budgetMs === null) budgetMs = turnBudgetMs();
  const history = [];
  let observation = null;
  let note = null;
  // Once a reading says the page cannot answer, the run may go and look.
  let readFellThrough = false;
  // Corrections cost a model turn, so one per run.
  let strikes = 0;
  const correct = (message) => { note = message; return ++strikes <= 1; };
  // What the model actually replied, kept for the card.
  let lastSaid = null;
  // Repeating a step that worked gets one nudge toward the next, only where
  // the request plausibly has a next part.
  const mayHaveMore = chain === null ? /,|\band\b|\bthen\b|\balso\b/i.test(goal) : chain;
  let nudged = false;
  // One question before pressing something the request names no part of; the
  // model's answer then stands.
  let queried = null;
  // Choosers already opened, so looking inside one is tried once.
  const openedChoosers = new Set();
  // Whether anything the request names has been done; opening the way to
  // something is not reaching it.
  const reachedIt = () => history.some((h) => (h.changed || h.satisfied) && !h.unrelated);
  // Stopping early with something done is not a failure (ok:false would make
  // the caller redo it).
  const giveUp = (why) => {
    const moved = history.some((h) => h.changed);
    return { ok: moved, error: moved ? null : why, history, steps: history.length,
      gaveUp: why, said: lastSaid };
  };
  // A wall-clock limit as well as a turn limit, sized from what a turn costs
  // here; what is done by then is reported.
  let deadline = deadlineAt
    || (Date.now() + Math.max(budgetMs, Math.round(lastTurnMs * 3) || 0));
  // A step that changed the page extends the deadline by a turn, never past
  // three budgets. A chain's part keeps the chain's deadline.
  let endBy = Date.now() + budgetMs * 3;
  const earnedMore = () => {
    if (deadlineAt) return;
    deadline = Math.min(endBy, Math.max(deadline, Date.now() + Math.max(lastTurnMs * 1.5, 15000)));
  };
  // Time spent waiting on a frozen page goes back on the clock, up to ten
  // minutes.
  const pageCredit = pageWaitCredit();
  const repayPageWait = () => { const add = pageCredit(); if (add) { deadline += add; endBy += add; } };
  // How long each part of a turn took, reported.
  const began = Date.now();

  // Fixed for the run.
  const goalWords = meaningfulWords(goal)
    .filter((w) => !verbFamily(w) && !CONTROL_VERB.test(w) && w.length > 2);

  let lastInv = null;
  for (let step = 0; step < maxSteps; step++) {
    repayPageWait();
    // The page is re-read only when it may have changed.
    if (Date.now() > deadline) {
      return { ok: true, answer: null, history, steps: history.length, ranOut: true,
        outOfTime: true, said: lastSaid };
    }
    // Which turn, and what it just did, for the panel.
    const secs = Math.round((Date.now() - began) / 1000);
    tellPanel({
      type: "agentProgress",
      text: history.length
        ? `step ${history.length + 1} of ${maxSteps}, ${secs}s - last: ${history[history.length - 1].did}`
        : `step 1 of ${maxSteps} - reading the page`,
    });

    const priorDidNothing = history.length
      && history[history.length - 1].did !== "read the page"
      && history[history.length - 1].changed === false;
    const readAt = Date.now();
    const inv = (lastInv && priorDidNothing)
      ? lastInv
      : await invokeOnActiveTab("inventory", [{ includeHidden: true }]).catch(() => ({ ok: false }));
    const readMs = Date.now() - readAt;
    if (!inv.ok) {
      return { ok: false, error: `could not read this page: ${inv.error || "no reason given"}`,
        history, said: lastSaid };
    }
    lastInv = inv;
    // The whole page for ranking and resolving names; the first OFFER_MAX for the
    // rest, which is cheaper.
    const wide = controlsForModel(inv.result, { max: WHOLE_PAGE });
    let controls = wide.slice(0, OFFER_MAX);

    // No time for another decision of the last one's cost: do not start one.
    if (lastTurnMs && history.length && deadline - Date.now() < lastTurnMs * 0.8) {
      return { ...giveUp("there was not time left for another decision"), outOfTime: true };
    }
    // Each turn races the run's own deadline. The model is given the controls
    // closest to the request plus a line saying how many more there are and that
    // "find" searches them, so it can reject the shortlist. Only with enough
    // controls, and only if the best match is not weak.
    let offered = controls;
    let narrowedFrom = 0;
    if (controls.length > 18) {
      const ranked = await rankByMeaning(goal, wide).catch(() => null);
      if (ranked && ranked.length && ranked[0].score > 0.3) {
        const keep = ranked.filter((r) => r.score > 0.2).slice(0, 12);
        if (keep.length >= 3) {
          offered = keep.map((r) => r.control);
          narrowedFrom = wide.length;
        }
      }
      // Meaning first, then words: without an embedder, the whole list costs a long
      // prompt on every decision.
      if (!narrowedFrom && controls.length > 30) {
        const byWord = rankByWords(goal, wide);
        if (byWord && byWord[0].score >= 3) {
          const keep = byWord.filter((r) => r.score > 0).slice(0, 24);
          if (keep.length >= 3 && keep.length < wide.length) {
            offered = keep.map((r) => r.control);
            narrowedFrom = wide.length;
          }
        }
      }
    }

    // Look-alikes folded: a run of controls of one shape (160 radar sites) keeps
    // the members sharing a word with the request and two examples, with a count.
    // The model can still name any; "find" lists them.
    if (offered.length > 30) {
      const gw = new Set(meaningfulWords(goal).filter((w) => w.length > 2));
      const groups = new Map();
      offered.forEach((c, i) => { const k = `${c.kind}:${shapeOfLabel(c.label)}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); });
      const drop = new Set();
      const moreAt = new Map();
      for (const idx of groups.values()) {
        // Only runs with a shape of their own (a code, a time, a figure).
        const shape = shapeOfLabel(offered[idx[0]].label);
        if (idx.length < 8 || !/[9\-:,.()/%]/.test(shape)) continue;
        const named = idx.filter((i) => meaningfulWords(offered[i].label).some((w) => gw.has(w)));
        const keep = new Set([...named.slice(0, 6), ...idx.slice(0, 2)]);
        let last = -1; let folded = 0;
        for (const i of idx) { if (keep.has(i)) last = i; else { drop.add(i); folded++; } }
        if (folded && last >= 0) moreAt.set(last, folded);
      }
      if (drop.size) {
        offered = offered.map((c, i) => (moreAt.has(i) ? { ...c, more: moreAt.get(i) } : c)).filter((c, i) => !drop.has(i));
        if (!narrowedFrom) narrowedFrom = wide.length;
      }
    }

    // A question is read before the first turn and the model is given the
    // reading; asking a small model whether to read only lets it get that wrong.
    // A condition is read first too, and keeps its controls.
    const conditionalGoal = IS_CONDITIONAL.test(goal);
    // "What can I look at under X" is answered by what the page lists there.
    const asksWhatIsOffered = WHAT_CAN.test(goal) && !conditionalGoal;
    if (!history.length && !observation && (ASKING_TO_READ.test(goal) || conditionalGoal || asksWhatIsOffered)) {
      const read = await invokeOnActiveTab("readPage", []).catch(() => ({ ok: false }));
      let seen = read.ok ? summariseForModel(read.result) : null;
      // Lists sharing a word with the question are read out with their options,
      // hidden ones included.
      if (ASKING_TO_READ.test(goal) || asksWhatIsOffered) {
        const { lines, direct } = listChoicesFor(goal, wide.length > controls.length ? wide : controls);
        if (lines.length) seen = `${seen && seen !== "nothing readable" ? seen + "\n" : ""}Choices on this page:\n${lines.join("\n")}`;
        // Where lists answer a what-can-be-chosen question, the page answers it and
        // the model is not asked; several matching lists are all the answer.
        if (lines.length && WHAT_CAN.test(goal) && !conditionalGoal) {
          history.push({ did: "read the page", outcome: direct ? "answered from the list it offers" : "answered from the lists it offers" });
          return { ok: true, answer: direct || lines.join("\n"), history, steps: history.length,
            tookMs: Date.now() - began, said: lastSaid, fromData: true, fromList: true };
        }
        const cellSaid = !conditionalGoal && read.ok && read.result ? answerFromTableCell(goal, read.result.tables) : null;
        if (cellSaid) {
          history.push({ did: "read the page", outcome: "answered from its table" });
          return { ok: true, answer: cellSaid, history, steps: history.length,
            tookMs: Date.now() - began, said: lastSaid, fromData: true, fromWords: true };
        }
        if (!conditionalGoal && (STANDS_FOR.test(goal) || HOW_MANY.test(goal) || WHAT_IS_DEF.test(goal)) && read.ok && read.result) {
          const got = await invokeOnActiveTab("findPassages", [goal]).catch(() => ({ ok: false }));
          const said = answerInPageWords(goal, read.result, (got.ok && got.result && got.result.passages) || []);
          if (said) {
            history.push({ did: "read the page", outcome: "answered from its own words" });
            return { ok: true, answer: said, history, steps: history.length,
              tookMs: Date.now() - began, said: lastSaid, fromData: true, fromWords: true };
          }
        }
      }
      // Said outright that a picture or map is not described by its text. "Read
      // this page" leads with the title, headings and text, then the controls.
      if (/^\s*(?:please\s+)?(?:read|describe|summari[sz]e|explain|interpret)\s+(?:me\s+)?(?:this|the)\s+(?:page|site|screen|app|tool|dashboard|map|chart|graph)\b|^\s*what\s+(?:is|does)\s+this\s+(?:page|site|map|chart|graph)\b/i.test(goal) && read.ok && read.result) {
        const r = read.result;
        // Look-alikes folded into one line with a count and examples.
        const shapeOf = (l) => l.replace(/[A-Z]/g, "A").replace(/[a-z]/g, "a").replace(/\d/g, "9").replace(/a{2,}/g, "a").replace(/A{2,}/g, "A").replace(/9+/g, "9");
        const groups = new Map();
        for (const c of controls) {
          if (c.hidden || !c.label || String(c.label).length > 50) continue;
          const l = String(c.label).trim();
          const g = groups.get(shapeOf(l)) || [];
          if (!g.includes(l)) g.push(l);
          groups.set(shapeOf(l), g);
        }
        const names = [];
        for (const g of groups.values()) {
          if (g.length >= 6) names.push(`${g.length} like "${g[0]}", "${g[1]}"`);
          else names.push(...g);
          if (names.length >= 30) break;
        }
        const lead = [
          r.title ? `Page: ${String(r.title).slice(0, 120)}` : null,
          (r.headings || []).length ? `Headings: ${r.headings.slice(0, 8).join(" | ")}` : null,
          r.text ? String(r.text).replace(/\s+/g, " ").slice(0, 700) : null,
          names.length ? `Controls on the page: ${names.join(", ")}` : null,
        ].filter(Boolean).join("\n");
        seen = seen && seen !== "nothing readable" ? `${lead}\n${seen}` : lead;
      }
      seen = withNamesWhereThin(seen, controls);
      const canvases = read.ok && read.result && read.result.chart ? (read.result.chart.canvasCount || 0) : 0;
      if (canvases && seen) {
        seen += `\nThis page also draws ${canvases === 1 ? "a map or chart" : canvases + " maps or charts"} on a canvas. Its pixels cannot be read; only the text, legends and downloaded data around it can.`;
      }
      const data = await pageDataLines(goal);
      seen = composeObservation(seen, await passagesFor(goal), data, 2200);
      // A figure already worked out from the page's data is the answer; small
      // models garble restating it.
      if (data.direct && ASKING_TO_READ.test(goal) && !conditionalGoal) {
        history.push({ did: "read the page", outcome: "answered from its data" });
        return { ok: true, answer: data.answer, history, steps: history.length,
          tookMs: Date.now() - began, said: lastSaid, fromData: true };
      }
      if (seen) {
        observation = String(seen).slice(0, 2200);
        history.push({ did: "read the page", outcome: "got its values" });
        // A question naming something the page never mentions (a capitalised term,
        // an acronym, a number) has its answer elsewhere.
        if (ASKING_TO_READ.test(goal) && !conditionalGoal) {
          const terms = namedTermsIn(goal);
          // Not counting a term that appears only as the name of a link elsewhere;
          // on-page buttons that are also table rows still count.
          let seenText = String(observation).toLowerCase();
          for (const c of controls) {
            const away = c.goesTo && !/^#|^javascript:/i.test(String(c.goesTo));
            const l = String(c.label || "").toLowerCase().trim();
            if (away && l.length >= 3) seenText = seenText.split(l).join(" ");
          }
          if (terms.length && !terms.some((t) => seenText.includes(t.toLowerCase()))) {
            readFellThrough = true;
            const absent = terms.join(", ");
            history.push({ did: "read the page", outcome: `it does not mention ${absent}` });
            note = `This page does not mention ${absent}. Choose the control that leads`
              + " to the page that does.";
          }
        }
        if (conditionalGoal && !ASKING_TO_READ.test(goal)) {
          note = "Decide the condition from the values the page shows, then act on the"
            + " branch that applies. Say the value you used in why.";
        }
      }
    }

    // Before spending a turn, on the first step only: is there anything to
    // decide? A search clause runs the page's own search box.
    if (!history.length && !note && !onlyModel && SEARCH_CLAUSE.test(goal) && !ASKING_TO_READ.test(goal)) {
      const did = await searchClause(routeGlobal, goal).catch(() => null);
      if (did) {
        history.push({ key: `search|${did.words.toLowerCase()}`, did: `searched for "${did.words.slice(0, 40)}"`,
          outcome: `in ${did.box.label || "the search box"}`, ok: true, changed: true, label: did.box.label,
          why: "the page has a search box" });
        return { ok: true, answer: null, history, steps: history.length,
          tookMs: Date.now() - began, said: null, withoutModel: true };
      }
    }
    // A ZIP code and the one box for it, in a clause of a chain as on its own.
    if (!history.length && !note && !onlyModel && !IS_CONDITIONAL.test(goal) && !ASKING_TO_READ.test(goal)) {
      const zipped = zipBoxFor(goal, controls);
      if (zipped) {
        const sent = await fillZipAndSend(routeGlobal, zipped.box, zipped.zip);
        if (sent && sent.ok !== false) {
          history.push({ key: `type|${String(zipped.box.label || "").toLowerCase()}`,
            did: `typed ${zipped.zip} into "${String(zipped.box.label).slice(0, 40)}" and submitted it`,
            outcome: "the page changed", ok: true, changed: true, label: zipped.box.label,
            why: "a ZIP code and the box that takes one" });
          return { ok: true, answer: null, history, steps: history.length,
            tookMs: Date.now() - began, said: null, withoutModel: true };
        }
      }
    }
    // A clause naming one control exactly is pressed.
    if (!history.length && !note && !onlyModel && !IS_CONDITIONAL.test(goal) && !ASKING_TO_READ.test(goal)) {
      const times = timesAsked(goal);
      const nm = namedByClause(controls, times > 1 ? String(goal).replace(REPEAT_TAIL, "").trim() : goal);
      const one = (nm.how === "exact" || nm.how === "named") && nm.named.length === 1 && nm.n === null
        ? nm.named[0] : null;
      // Not a toggle with a state of its own: the path below handles those.
      const hasState = one && (typeof one.expanded === "boolean"
        || /^(?:show|hide|expand|collapse|open|close)\b/i.test(String(one.label || "")));
      if (one && !hasState && !TEXT_INPUT_KINDS.has(String(one.type || "").toLowerCase())) {
        await revealFirst(one);
        const isSw = /^(checkbox|radio)$/.test(String(one.type || "").toLowerCase());
        let ran = null;
        for (let i = 0; i < (isSw ? 1 : times); i++) {
          ran = await runVerified(routeGlobal, isSw
            ? { name: "pageCheck", args: { selector: one.selector, on: !/\b(?:uncheck|untick|turn\s+off|disable|hide)\b/i.test(goal) } }
            : actionToCall("click", one, {}));
          if (!ran || ran.ok === false) break;
        }
        if (ran && ran.ok !== false) {
          const moved = didItMove(ran);
          history.push({
            key: `click|${String(one.label || "").toLowerCase()}`,
            did: times > 1 && !isSw ? `click "${one.label}" ${times} times` : `click "${one.label}"`,
            outcome: moved ? "the page changed" : isSw ? "it was already so" : "pressed, though nothing on the page visibly changed",
            ok: true, changed: moved, satisfied: !moved && isSw, unconfirmed: !moved && !isSw || undefined,
            label: one.label, why: "the words name this control",
          });
          return { ok: true, answer: null, history, steps: history.length,
            tookMs: Date.now() - began, said: null, withoutModel: true };
        }
      }
    }
    // Not under "model:", which promises the model decides everything.
    if (!history.length && !note && !onlyModel) {
      const span = soleSpanControl(goal, controls);
      if (span) {
        const isSw = /^(checkbox|radio)$/.test(String(span.type || "").toLowerCase());
        const ran = await runVerified(routeGlobal, isSw
          ? { name: "pageCheck", args: { selector: span.selector, on: true } }
          : actionToCall("click", span, {}));
        if (ran && ran.ok !== false) {
          const moved = didItMove(ran);
          history.push({
            key: `click|${String(span.label || "").toLowerCase()}`,
            did: `click "${span.label}"`,
            outcome: moved ? "the page changed" : isSw ? "it was already so" : "pressed, though nothing on the page visibly changed",
            ok: true, changed: moved, satisfied: !moved && isSw, unconfirmed: !moved && !isSw || undefined, label: span.label,
            why: `the one control here covering "${String(goal).slice(0, 40)}"`,
          });
          return { ok: true, answer: null, history, steps: history.length,
            tookMs: Date.now() - began, said: null, withoutModel: true };
        }
      }
    }
    if (!history.length && !note && !onlyModel && !IS_CONDITIONAL.test(goal) && !ASKING_TO_READ.test(goal)
        && !SEARCH_CLAUSE.test(goal)) {
      // The whole page, since a link may sit past the first OFFER_MAX.
      const wholeHere = wholeNameIn(goal, controls) || (wide.length > controls.length ? wholeNameIn(goal, wide) : null);
      const bySection = wholeHere ? null : sectionQualifierIn(goal, controls);
      let whole = wholeHere || (bySection && bySection.c);
      // A list's include switch is not what a value for that list asks for.
      if (whole && /^(?:checkbox|radio)$/.test(String(whole.type || "").toLowerCase())) {
        const spoken = optionSpokenIn(goal, wide);
        const listName = spoken ? String(spoken.control.label || "").toLowerCase() : "";
        const own = meaningfulWords(String(whole.label || "")).filter((w) => w.length > 2);
        if (spoken && own.length && own.every((w) => wordMatchesText(w, listName) === "exact")) whole = null;
      }
      if (whole) {
        await revealFirst(whole);
        const isSw = /^(checkbox|radio)$/.test(String(whole.type || "").toLowerCase());
        const ran = await runVerified(routeGlobal, isSw
          ? { name: "pageCheck", args: { selector: whole.selector, on: !/\b(?:uncheck|untick|turn\s+off|disable|hide)\b/i.test(goal) } }
          : actionToCall("click", whole, {}));
        if (ran && ran.ok !== false) {
          const moved = didItMove(ran);
          history.push({
            key: `click|${String(whole.label || "").toLowerCase()}`, did: `click "${whole.label}"`,
            outcome: moved ? "the page changed" : isSw ? "it was already so" : "pressed, though nothing on the page visibly changed",
            ok: true, changed: moved, satisfied: !moved && isSw, unconfirmed: !moved && !isSw || undefined,
            label: whole.label, why: bySection
              ? `the request names its section, "${bySection.section}"`
              : "every word of its name is in the request",
          });
          return { ok: true, answer: null, history, steps: history.length,
            tookMs: Date.now() - began, said: null, withoutModel: true };
        }
      }
    }
    if (!history.length && !note) {
      const sure = await decisiveByMeaning(goal, controls).catch(() => null);
      if (sure) {
        // Which way: "uncheck snow depth" must not tick it.
        const isSwitch = /^(checkbox|radio)$/.test(String(sure.control.type || "").toLowerCase());
        const wantsOff = /\b(uncheck|untick|turn\s+off|switch\s+off|disable|deselect|remove|clear|hide)\b/i
          .test(goal);
        const call = isSwitch
          ? { name: "pageCheck", args: { selector: sure.control.selector, on: !wantsOff } }
          : wantsOff ? null   // a link cannot be turned off; that wants a reader
          : actionToCall("click", sure.control, {});
        const ran = call ? await runVerified(routeGlobal, call) : null;
        const moved = ran ? didItMove(ran) : false;
        if (ran && ran.ok !== false && moved && !(ran.result && ran.result.opened === true)) {
          history.push({
            key: `click|${String(sure.control.label || "").toLowerCase()}`,
            did: `click "${sure.control.label}"`,
            outcome: "the page changed",
            ok: true, changed: true, satisfied: false,
            label: sure.control.label,
            why: `nothing else on the page is close to "${String(goal).slice(0, 40)}"`,
            byMeaning: Number(sure.score.toFixed(3)),
          });
          return { ok: true, answer: null, history, steps: history.length,
            tookMs: Date.now() - began, said: null, withoutModel: true };
        }
        // It did not take, or opened something: the model gets its turn.
      }
    }

    // Named whole and disabled: say so rather than press something else.
    if (!history.length && !ASKING_TO_READ.test(goal) && !IS_CONDITIONAL.test(goal)) {
      const asked = meaningfulWords(goal).filter((w) => !CONTROL_VERB.test(w) && !verbFamily(w) && !KIND_WORDS.has(w));
      const whole = (c) => { const own = meaningfulWords(String(c.label || "")).filter((w) => w.length > 2 && !CONTROL_VERB.test(w));
        return own.length >= 2 && own.length <= 6 && own.every((w) => asked.some((g) => wordMatchesText(g, w) === "exact")); };
      const greyed = ((inv.result && inv.result.controls) || []).filter((c) => c.disabled && !c.hidden && whole(c));
      if (greyed.length === 1 && !wide.some((c) => !c.disabled && whole(c))) {
        return giveUp(`"${greyed[0].label}" is greyed out on this page - it usually needs another choice made first`);
      }
    }
    const thoughtAt = Date.now();
    // A question whose page was read gets no controls in its prompt.
    const readingOnly = !!observation && ASKING_TO_READ.test(goal) && !readFellThrough;
    const asked = await Promise.race([
      askModelForStep(readingOnly ? {
        goal, observation, note, mode: "read",
      } : {
        goal,
        controls: offered.map((c) => ({
          label: c.label, kind: c.kind, type: c.type, checked: c.checked, options: c.options,
          // How many look-alikes were folded behind this one, for the prompt.
          more: c.more,
        })),
        history, observation, note, narrowedFrom,
      }),
      new Promise((r) => setTimeout(
        () => r({ ok: false, timedOut: true, error: "the model did not answer in time" }),
        Math.max(5000, deadline - Date.now()))),
    ]);
    if (asked.raw) lastSaid = String(asked.raw).slice(0, 200);
    // A reader's reply that would not parse may still hold an answer.
    if (!asked.ok && !asked.timedOut && readingOnly && asked.raw) {
      const salvaged = answerTextOf(null, asked.raw);
      if (salvaged) {
        asked.ok = true;
        asked.step = { do: "finish", answer: salvaged };
      }
    }
    if (!asked.ok) {
      // Out of time with something done is partial, not failed.
      if (asked.timedOut) return { ...giveUp("the model did not answer in time"), outOfTime: true };
      return { ok: false, error: asked.error, history, modelUnavailable: true,
        said: lastSaid || String(asked.error || "").slice(0, 200) };
    }

    const thoughtMs = Date.now() - thoughtAt;
    if (asked.ok) lastTurnMs = lastTurnMs ? Math.round(lastTurnMs * 0.4 + thoughtMs * 0.6) : thoughtMs;
    // Prefill and decode cost, kept for the card.
    if (asked.cost) lastTurnCost = asked.cost;
    const s = asked.step || {};
    // The model's stated reason, for the card.
    const why = String(s.why || s.reason || s.because || "").trim().slice(0, 90);
    let act = String(s.do || "").toLowerCase();
    if (!AGENT_ACTIONS.has(act) && ACTION_SYNONYMS.has(act)) act = ACTION_SYNONYMS.get(act);
    // A reader is shown no controls, so its reply is an answer or an admission,
    // never an action.
    if (readingOnly && (act !== "finish" || !String(s.answer || "").trim())) {
      // A click on a named control is not an answer, however it is phrased.
      const said = s.name && act === "click" ? "" : answerTextOf(s, asked.raw);
      if (said) {
        act = "finish";
        s.answer = String(said);
      }
    }
    // A reading that answered nothing, or said the page does not answer it.
    if (readingOnly && !readFellThrough && (act !== "finish" || !String(s.answer || "").trim() || admitsNoAnswer(s.answer))) {
      readFellThrough = true;
      history.push({ did: "read the page", outcome: "it does not answer this here" });
      note = "This page does not answer the question. Choose the control that leads to"
        + " the page that does.";
      continue;
    }
    if (!AGENT_ACTIONS.has(act)) {
      // One correction for an off-format reply, then the loop ends.
      if (!correct(`"${s.do}" is not one of the actions.`
        + " Use click, check, select, type, read or finish.")) {
        return giveUp(`the model kept asking for "${String(s.do).slice(0, 30)}", which is not an action here`);
      }
      continue;
    }
    note = null;

    if (act === "finish") {
      // Not "done" while the thing asked for is on screen and unpressed.
      if (!ASKING_TO_READ.test(goal) && !readingOnly) {
        const named = wholeNamedAmong(goal, controls);
        const touched = (l) => history.some((h) => String(h.label || "").toLowerCase().trim() === String(l).toLowerCase().trim()
          || String(h.did || "").toLowerCase().includes(`"${String(l).toLowerCase().trim().slice(0, 40)}`));
        if (named && history.length && !touched(named.label)) {
          history.push({ did: `"${String(named.label).slice(0, 40)}" not pressed`, ok: false, changed: false,
            outcome: "the request names it, it is on the page, and the run ended without it" });
        }
      }
      return { ok: true, answer: String(s.answer || "").slice(0, 600), history,
        steps: history.length, tookMs: Date.now() - began, said: lastSaid };
    }
    // "search" types into the page's box and submits; typing alone is not
    // searching.
    if (act === "search") {
      const box = findSearchBox(controls);
      if (!box) {
        if (!correct("This page has no search box. Act on a control, or finish.")) {
          return giveUp("this page has nothing to search with");
        }
        continue;
      }
      const words = String(s.value ?? s.query ?? s.text ?? "").trim();
      if (!words) {
        if (!correct('Say what to search for: {"do":"search","value":"..."}')) {
          return giveUp("the model asked to search for nothing");
        }
        continue;
      }
      // The same search twice is one search.
      if (history.some((h) => h.key === `search|${words.toLowerCase()}`)) {
        return { ok: true, answer: null, history, steps: history.length, repeated: true,
          tookMs: Date.now() - began, said: lastSaid };
      }
      await revealFirst(box);
      const filled = await runVerified(routeGlobal,
        { name: "pageFill", args: { selector: box.selector, text: words } });
      const sent = filled.ok === false ? filled
        : await runVerified(routeGlobal, { name: "pageSubmit", args: { selector: box.selector } });
      const went = !!(sent && sent.ok !== false);
      history.push({
        key: `search|${words.toLowerCase()}`,
        did: `searched for "${words.slice(0, 40)}"`,
        outcome: went ? `in ${box.label || "the search box"}` : `failed: ${String(sent.error || "").slice(0, 50)}`,
        ok: went, changed: went, label: box.label,
      });
      if (!went) return giveUp("the page's search would not run");
      // A single search clause that ran is done.
      if (!mayHaveMore) {
        return { ok: true, answer: null, history, steps: history.length,
          tookMs: Date.now() - began, said: lastSaid };
      }
      observation = null;
      continue;
    }

    // "find": the model narrows the list itself by saying what it is looking for.
    if (act === "find") {
      const words = String(s.words ?? s.value ?? s.query ?? "").toLowerCase()
        .split(/[^a-z0-9]+/).filter((w) => w.length > 2);
      const hits = words.length
        ? controls.filter((c) => {
          const l = String(c.label || "").toLowerCase();
          return words.some((w) => l.includes(w))
            || (c.options || []).some((o) => words.some(
              (w) => String(o.text || o.value).toLowerCase().includes(w)));
        }).slice(0, 12)
        : [];
      history.push({
        did: `looked for "${String(s.words ?? s.value ?? "").slice(0, 40)}"`,
        outcome: hits.length ? `${hits.length} on this page` : "nothing like it here",
        ok: true, changed: false,
      });
      note = hits.length
        ? `Controls matching that: ${hits.map((c) => `"${String(c.label).slice(0, 40)}"`).join(", ")}.`
          + " Name one of them, or look for something else."
        : "Nothing on this page answers to that. Try other words, or finish.";
      observation = null;
      continue;
    }

    if (act === "read") {
      // Two reads with no action between them are the same; refused.
      if ((history[history.length - 1] || {}).did === "read the page") {
        if (!correct("You already read the page and its values are above."
          + " Act on a control, or finish with an answer.")) {
          return giveUp("the model only ever wanted to read the page");
        }
        continue;
      }
      const read = await invokeOnActiveTab("readPage", []).catch(() => ({ ok: false }));
      let seen = read.ok ? summariseForModel(read.result) : "could not read the page";
      // A canvas chart yields no text, so the data it was drawn from (captured
      // from the page's own request) is read instead.
      const data = await pageDataLines(goal);
      seen = composeObservation(read.ok ? seen : null, read.ok ? await passagesFor(goal) : null, data, 2200);
      observation = seen;
      history.push({ did: "read the page",
        outcome: read.ok || data.text ? "got its values" : "failed" });
      continue;
    }

    // Controls are referred to by name, resolved here: exact first, then a
    // single unmistakable partial match, never a best of several.
    const flatLabel = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    // The instruction's verb comes off a returned name ("Enable Snow Depth").
    const NAMED_LEAD = /^(?:please\s+)?(?:click|press|tap|select|choose|pick|set|toggle|enable|disable|turn\s+(?:on|off)|switch\s+(?:on|off)|check|tick|open|show|display)\s+/;
    // A kind ("<button>") is not a name.
    const KIND_WORD = /^(button|link|a|checkbox|radio|select|option|input|textarea|control|name|text)$/;
    // The prompt's own notation, "(checkbox) off", comes off a returned name.
    const namedRaw = String(s.name || s.label || s.control || s.target || "")
      .replace(/\s*\((?:checkbox|radio|button|link|a|select|select-one|input|text|textbox|search|svg|option|combobox|listbox|menu|tab|switch|img|image|date|number|range|submit)\)(?:\s+(?:on|off|checked|unchecked|open|closed))?\s*$/i, "")
      .replace(/^[<\[(]+|[>\])]+$/g, "");
    const rawName = KIND_WORD.test(flatLabel(namedRaw)) ? "" : flatLabel(namedRaw);
    const wantedName = rawName.replace(NAMED_LEAD, "").trim() || rawName;
    // Written to be re-run after opening a chooser or panel without asking the
    // model again.
    const resolveIn = (list) => {
      let found = null;
      let many = null;
      if (wantedName) {
        for (const candidate of [rawName, wantedName]) {
          if (found || !candidate) continue;
          // The same link twice (same destination) is one choice.
          const oneDestination = (xs) => xs.length > 1
            && xs.every((c) => c.goesTo && c.goesTo === xs[0].goesTo);
          const preferShown = (xs) => xs.find((c) => !c.hidden) || xs[0];
          const exact = list.filter((c) => flatLabel(c.label) === candidate);
          if (exact.length === 1) { found = exact[0]; break; }
          if (oneDestination(exact)) { found = preferShown(exact); break; }
          // A label inside the name counts only when nothing wears the whole name.
          const holdsIt = list.filter((c) => { const l = flatLabel(c.label); return l && l.includes(candidate); });
          const part = holdsIt.length ? holdsIt : list.filter((c) => {
            const l = flatLabel(c.label);
            return l && l.length >= 4 && candidate.includes(l);
          });
          if (part.length === 1) { found = part[0]; break; }
          if (oneDestination(part)) { found = preferShown(part); break; }
          // Where the name fits several, the request's own distinguishing words pick
          // one: the candidate whose distinguishing words the request covers, with
          // fewest left over.
          let pool = part;
          if (part.length > 1 && goalWords.length) {
            const wordsOf = (c) => new Set(meaningfulWords(String(c.label || "")));
            const sets = part.map(wordsOf);
            const common = new Set([...sets[0]].filter((w) => sets.every((st) => st.has(w))));
            const asked = new Set(goalWords);
            const scored = part.map((c, i) => {
              const own = [...sets[i]].filter((w) => !common.has(w));
              const hit = own.filter((w) => asked.has(w)).length;
              return { c, n: hit - 0.01 * (own.length - hit) };
            });
            const best = Math.max(...scored.map((x) => x.n));
            if (best >= 1) pool = scored.filter((x) => x.n === best).map((x) => x.c);
            if (pool.length === 1) { found = pool[0]; break; }
          }
          // The plain one, where the rest add a qualifier (", [Discontinued]").
          const base = pool.filter((c) => {
            const l = flatLabel(c.label);
            return pool.every((o) => o === c || flatLabel(o.label).startsWith(l));
          });
          if (base.length === 1) { found = base[0]; break; }
          // "the first result": the first in page order.
          if (/\b(?:first|top)\b/i.test(goal) && pool.length > 1) { found = pool[0]; break; }
          // One on screen and the rest hidden: the one on screen.
          const shown = pool.filter((c) => !c.hidden);
          if (shown.length === 1) { found = shown[0]; break; }
          // Still several: recorded, not resolved.
          if (part.length > 1) many = part.slice(0, 4).map((c) => c.label);
        }
      }
      let opt = null;
      if (!found && wantedName) {
        const holders = list.filter((c) => (c.options || []).some(
          (o) => flatLabel(o.text || o.value) === wantedName));
        if (holders.length === 1) {
          found = holders[0];
          const hit = (found.options || []).find(
            (o) => flatLabel(o.text || o.value) === wantedName);
          opt = hit ? (hit.text || hit.value) : null;
        }
      }
      return { found, opt, many };
    };
    let first = resolveIn(controls);
    // Past the first hundred and twenty, where the shortlist can now reach.
    if (!first.found && !first.opt && wide.length > controls.length) {
      const further = resolveIn(wide);
      if (further.found) first = further;
    }
    let target = first.found;
    let several = first.many;
    // The model named a value ("Alaska") rather than its list: if exactly one
    // list holds it, select it there.
    let optionWanted = first.opt;
    let valueIsTheControl = false;
    // Or named a control that cannot hold the value: if exactly one list holds
    // it, or one control is called it, it goes there.
    const wantedValue = flatLabel(s.value);
    if (!optionWanted && wantedValue && (!target || !actionFits(act, target))) {
      const holders = controls.filter((c) => (c.options || []).some(
        (o) => flatLabel(o.text || o.value) === wantedValue));
      if (holders.length === 1) {
        target = holders[0];
        const hit = (target.options || []).find((o) => flatLabel(o.text || o.value) === wantedValue);
        optionWanted = hit ? (hit.text || hit.value) : null;
      } else {
        // A control called the value (basemaps are often buttons).
        const called = controls.filter((c) => flatLabel(c.label) === wantedValue);
        if (called.length === 1) { target = called[0]; valueIsTheControl = true; }
      }
      // The value is the control's own name: press it.
      if (target && !valueIsTheControl && !optionWanted) {
        const own = flatLabel(target.label);
        if (own && wantedValue.length >= 4 && (own.includes(wantedValue) || wantedValue.includes(own))) {
          valueIsTheControl = true;
        }
      }
    }
    // Nothing visible by that name: the page records what opens what, so the
    // door holding it is opened.
    if (!target && wantedName) {
      const everything = (inv.result && inv.result.controls) || [];
      const behind = everything.filter((c) => !c.disabled && c.revealedBy
        && (flatLabel(c.label) === wantedName
          || (c.options || []).some((o) => flatLabel(o.text || o.value) === wantedName)));
      if (behind.length === 1) {
        const door = behind[0];
        const opened = await invokeOnActiveTab("openDisclosure", [door.revealedBy])
          .catch(() => null);
        forgetPageTools();
        history.push({
          did: `opened "${String(door.revealedByLabel || "what holds it").slice(0, 40)}"`,
          outcome: opened && opened.ok ? `revealed ${(opened.result || {}).appeared || 0}` : "would not open",
          ok: !!(opened && opened.ok), changed: !!(opened && opened.ok), label: door.revealedByLabel,
        });
        // The next turn finds it in the open; no model call for the door.
        const afterDoor = await readInventory();
        if (afterDoor.ok) {
          controls = controlsForModel(afterDoor.result);
          lastInv = afterDoor;
          const again = resolveIn(controls);
          if (again.found) {
            target = again.found;
            optionWanted = again.opt;
            several = again.many;
          }
        }
        if (!target) {
          note = `"${String(s.name || "").slice(0, 40)}" was behind`
            + ` "${String(door.revealedByLabel || "a panel").slice(0, 40)}", which is now open.`
            + " Ask for it again.";
          lastInv = null;
          observation = null;
          continue;
        }
      }
    }
    // A closed custom dropdown may hold the answer (its choices are not in the
    // document until it opens): open it and look again.
    if (!target && wantedName) {
      // A chooser only, never any collapsed panel.
      const closed = controls.filter((c) => !openedChoosers.has(c.selector)
        && c.expanded === false
        && /^(combobox|listbox)$/.test(String(c.kind || "").toLowerCase()));
      if (closed.length && openedChoosers.size < 2) {
        const chooser = closed[0];
        openedChoosers.add(chooser.selector);
        // Through runVerified, like every other action.
        const opened = await runVerified(routeGlobal,
          { name: "pageClick", args: { selector: chooser.selector } }).catch(() => null);
        forgetPageTools();
        history.push({
          did: `opened "${String(chooser.label || "a chooser").slice(0, 40)}" to look inside`,
          outcome: opened && opened.ok !== false ? "open" : "would not open",
          ok: !!(opened && opened.ok !== false), changed: false, label: chooser.label,
        });
        // Look again without asking the model; only the page changed.
        const after = await readInventory();
        if (after.ok) {
          controls = controlsForModel(after.result);
          lastInv = after;
          const again = resolveIn(controls);
          if (again.found) {
            target = again.found;
            optionWanted = again.opt;
            several = again.many;
          }
        }
        if (!target) {
          note = `"${String(s.name || "").slice(0, 40)}" was not on the page, so`
            + ` "${String(chooser.label || "a chooser").slice(0, 40)}" was opened.`
            + " What it holds is on the list now - ask again.";
          lastInv = null;
          observation = null;
          continue;
        }
      }
    }
    // Number(null) and Number("") are 0, which quietly picked controls[0].
    if (!target && /^\d+$/.test(String(s.n ?? "").trim())) target = controls[Number(s.n)];
    if (!target) {
      const asked = wantedName ? `"${String(s.name || s.label || s.control).slice(0, 40)}"`
        : `control ${s.n}`;
      // Where the request's distinctive words are on the page, to point the model
      // there. Retrieval only, never a choice made for it.
      const carrying = (() => {
        const labels = controls.map((c) => String(c.label || "").toLowerCase());
        const rare = meaningfulWords(goal).filter((w) => w.length > 3 && !CONTROL_VERB.test(w)
          && (() => { const n = labels.filter((l) => wordMatchesText(w, l) === "exact").length;
            return n > 0 && n <= 3; })());
        return controls.filter((c) => rare.some(
          (w) => wordMatchesText(w, String(c.label || "").toLowerCase()) === "exact")).slice(0, 3);
      })();
      // Says whether nothing or several controls answer to the name.
      const why = several
        ? `More than one control answers to ${asked}: ${several.join(", ")}.`
          + " Name one of them exactly."
        : `There is no ${asked} on this page.`
          + (carrying.length
            ? ` The request's own words are on: ${carrying.map((c) => `"${String(c.label).slice(0, 50)}"`).join(", ")}.`
            : "")
          + " Reply with the name of one of the controls listed above, exactly as written.";
      if (!correct(why)) {
        return giveUp(several
          ? `the model asked for ${asked}, which names more than one control here`
          : `the model asked for ${asked}, which is not on this page`);
      }
      continue;
    }

    // Repeats are enforced here: repeating something that worked means done;
    // repeating something that did nothing means try the next. Keyed on the
    // label, since a toggle's selector changes as the page reflows.
    const label = String(target.label || "").trim().toLowerCase();
    // The model's verb, unless the reference settles it: a value in a list is
    // selected, a control wearing the value's name is pressed, an option in a
    // listbox is clicked, and an empty custom chooser is opened.
    const emptyChooser = /^(select|choose|pick)$/.test(act)
      && !(target.options || []).length
      && (String(target.kind || "").toLowerCase() === "combobox"
        || target.expanded === false || target.opensPanel);
    const ariaOption = String(target.kind || "").toLowerCase() === "option"
      && !/^(select|option)$/.test(String(target.tag || "").toLowerCase());
    const switchTarget = /^(checkbox|radio)$/.test(String(target.type || "").toLowerCase());
    // A switch accepts click, select and check, but not typing.
    if (!optionWanted && !valueIsTheControl && !(switchTarget && act !== "type") && !ariaOption
        && !emptyChooser && !actionFits(act, target)) {
      // Anything pressable is pressed rather than refused for the verb ("select GIS
      // Data" on a link). Safe because a press is verified. Typing into a button and
      // turning a link off are still refused.
      const pressInstead = /^(select|choose|pick)$/.test(act) ? !wantedValue
        : act === "check" ? s.on !== false
        : false;
      if (pressInstead && actionFits("click", target)) {
        act = "click";
      } else if (!correct(`"${String(target.label).slice(0, 40)}" is a ${target.type || target.kind}`
        + ` - it cannot be ${act}ed. Click it, or choose another control.`)) {
        return giveUp("the model kept asking controls to do things they cannot do");
      } else {
        continue;
      }
    }

    // Any action on a control that already moved, not just the same one.
    const repeatKey = `${act}|${label}`;
    // Asking again for a name already pressed is the same request, even if the
    // name now resolves elsewhere (Show legend became Hide legend). Pressed counts,
    // changed or not.
    const sameNameAgain = wantedName && history.find((h) => h.ok !== false
      && h.label && flatLabel(h.label) === wantedName && h.label !== target.label);
    const already = history.find((h) => h.key === repeatKey)
      || history.find((h) => h.label === target.label && (h.changed || h.satisfied))
      || sameNameAgain;
    if (already) {
      if (already.changed || already.satisfied || already === sameNameAgain) {
        // One nudge before ending, unless the request is done and has no second
        // half, or the only success so far was a way in.
        if (nudged || (reachedIt() && !mayHaveMore)) {
          return { ok: true, answer: null, history, steps: history.length, repeated: true,
            tookMs: Date.now() - began, said: lastSaid };
        }
        nudged = true;
        note = `"${String(target.label).slice(0, 40)}" is already done and it worked.`
          + " Do the next thing the request asks for, or finish with an answer.";
        continue;
      }
      /* Naming the same control again is insisting, and is honoured: a press that
       * moved nothing measurable (a disclosure, a new tab) may still be right.
       */
      // Honoured the second time; the press already in the history is marked
      // unconfirmed rather than recorded twice.
      already.ok = true;
      already.unconfirmed = true;
      already.outcome = "pressed, though nothing on the page visibly changed";
      return { ok: true, answer: null, history, steps: history.length,
        unconfirmed: true, tookMs: Date.now() - began, said: lastSaid };
    }

    // A toggle labelled with an action ("Show legend"): aria-expanded says which
    // way it is, and one already as asked is left alone.
    if (act === "click" && typeof target.expanded === "boolean") {
      const wantShown = /\b(show|open|expand|reveal|display|unhide)\b/i.test(goal)
        && !/\b(hide|close|collapse|shut|dismiss)\b/i.test(goal);
      const wantHidden = /\b(hide|close|collapse|shut|dismiss)\b/i.test(goal);
      const asked = wantShown ? true : wantHidden ? false : null;
      if (asked !== null && target.expanded === asked) {
        history.push({
          key: repeatKey,
          did: `"${String(target.label).slice(0, 40)}" was already ${asked ? "shown" : "hidden"}`,
          outcome: "left as it was", ok: true, changed: false, satisfied: true,
          label: target.label, why,
        });
        note = `"${String(target.label).slice(0, 40)}" is already`
          + ` ${asked ? "shown" : "hidden"}, so it was left alone.`
          + " Do the next part of the request, or finish.";
        observation = null;
        continue;
      }
    }

    // An open disclosure is not clicked shut unless the request asks to close it.
    if (act === "click" && target.opensPanel && target.expanded === true
        && !/\b(close|collapse|hide|shut|dismiss)\b/i.test(goal)) {
      history.push({
        key: repeatKey, did: `"${String(target.label).slice(0, 40)}" was already open`,
        outcome: "left open", ok: true, changed: false, satisfied: true, label: target.label,
      });
      note = `"${String(target.label).slice(0, 40)}" is already open, so it was left alone.`
        + " What it holds is on the list now - do the next part of the request.";
      observation = null;
      continue;
    }

    // A number in the request must be the control's number.
    const askedNums = String(goal).match(/\b\d+\b/g) || [];
    const labelNums = String(target.label || "").match(/\b\d+\b/g) || [];
    const numbersAgree = figuresAgree(askedNums, labelNums);
    // The model named a list and the request named the value: choose the value.
    if (!optionWanted && (target.options || []).length) {
      const saidFlat = flatLabel(goal);
      // Ignoring a "label" that is only the options run together, and bracketed
      // tags.
      const ownText = flatLabel((target.options || []).map((o) => o.text || o.value).join(" "));
      const realLabel = flatLabel(target.label) === ownText || ownText.startsWith(flatLabel(target.label).slice(0, 20))
        ? "" : flatLabel(target.label);
      const inWords = (target.options || []).filter((o) => {
        const t = flatLabel(String(o.text || o.value || "").replace(/\([^)]*\)/g, " "));
        return t && t.length >= 3 && String(o.value ?? "").trim()
          && !(realLabel && realLabel.includes(t))
          && new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(saidFlat);
      });
      if (inWords.length === 1) optionWanted = inWords[0].text || inWords[0].value;
    }
    // A word most controls wear is not evidence: the pick must answer to one of
    // the request's distinctive words (rare among this page's controls), measured
    // over the list the choice came from.
    const labelsHere = (controls.includes(target) ? controls : wide)
      .map((c) => String(c.label || "").toLowerCase());
    const spreadOf = (w) => labelsHere.filter((l) => wordMatchesText(w, l)).length;
    const tooCommon = Math.max(3, Math.round(labelsHere.length * 0.06));
    const telling = goalWords.filter((w) => {
      const n = spreadOf(w);
      return n > 0 && n <= tooCommon;
    });
    // No fallback to common words when the request has no distinctive one; the
    // question below handles that.
    const matchWords = telling;
    // Naming by meaning counts too ("saved on my computer" names Download).
    // "chart" is skipped: nearly every gauge-page control is a chart.
    const namesByMeaning = (() => {
      const skip = new Set(["chart"]);
      // Only what is wanted: "the stage rather than the flow" is not about flow.
      const wantedText = String(goal).replace(RULED_OUT, " ");
      const want = [...conceptsInPhrase(wantedText)].filter((g) => !skip.has(g));
      if (!want.length) return false;
      const has = conceptsInPhrase(String(target.label || ""));
      return want.some((g) => has.has(g));
    })();
    const namesIt = !!optionWanted
      || (numbersAgree && namesByMeaning)
      || (numbersAgree
        && matchWords.some((w) => wordMatchesText(w, String(target.label || "").toLowerCase())));
    // The request said what it does not want ("the stage rather than the flow").
    const ruledOut = ruledOutBy(goal, target);
    if (ruledOut) {
      if (!correct(`The request says not "${ruledOut}", and "${String(target.label).slice(0, 40)}"`
        + " is that. Choose the control for what it does ask for.")) {
        return giveUp(`the model kept choosing "${String(target.label).slice(0, 40)}", which the request rules out`);
      }
      continue;
    }
    // A contradicted number is refused outright, not questioned.
    if (!numbersAgree) {
      if (!correct(`"${String(target.label).slice(0, 40)}" does not match the number asked for`
        + ` (${askedNums.join(", ")}). Name the control carrying that number.`)) {
        return giveUp(`the model kept choosing a control numbered differently from the request`);
      }
      continue;
    }
    if (!namesIt && goalWords.length) {
      const asked40 = String(target.label).slice(0, 40);
      if (queried === null) {
        queried = label;
        // Point the model at where the request's rare words are.
        const wearingIt = controls.filter((c) => c !== target && matchWords.some((w) =>
          wordMatchesText(w, String(c.label || "").toLowerCase()) === "exact")).slice(0, 3);
        note = `Nothing in the request names "${asked40}".`
          + (wearingIt.length
            ? ` The request's own words are on: ${wearingIt.map((c) => `"${String(c.label).slice(0, 50)}"`).join(", ")}.`
            : "")
          + " If what you want is a value inside a list, name that value."
          + ` If "${asked40}" really is the one, ask for it again.`;
        continue;
      }
      // Insisting on the same control is honoured; moving to another unnamed one is
      // wandering, and ends the run.
      if (queried !== label) {
        return giveUp("the model moved between controls the request does not name");
      }
      // Insistence is honoured except where being wrong would leave the page: a
      // link (any link, including # and handlers) ends the work, while a checkbox
      // pressed in error can be undone.
      /* Except that on a portal the answer to a paraphrase is usually a link
       * ("effects on growing crops" is Agriculture), so an insisted link is followed
       * and the card says it followed a link the request did not name.
       */
      // Except where the request asked for a state, which a link cannot hold
      // (handled below, where link-ness is checked).
      /* And only where the request names nothing better: with "alaska" sitting in a
       * dropdown, an unrelated pick is a miss, not a paraphrase.
       */
      // A value in a list, or a span a control offers ("last month" is 30 days),
      // is the written answer; label word overlaps do not count, or word matching
      // would overrule the model's paraphrase.
      const askedDays = daysInPhrase(goal);
      const somethingMatches = controls.some((c) => {
        if (c === target) return false;
        if (askedDays && daysInPhrase(String(c.label || "")) === askedDays) return true;
        return (c.options || []).slice(0, 60).some((o) => {
          const t = String(o.text || o.value || "").toLowerCase().trim();
          return t && t.length >= 4 && goalWords.some((w) => w === t);
        });
      });
      // A way in (a disclosure) is not a wrong answer.
      const isDoor = !!target.opensPanel;
      if (somethingMatches && !isDoor) {
        return giveUp(`the model chose "${String(target.label).slice(0, 40)}", which the request`
          + " names nothing of, while something here does answer to it");
      }
      // The step already records `unrelated` and the card reports it.
    }

    // Naming an option is asking for it to be chosen, whatever the verb. The
    // request, not the model, decides which way a switch goes. Which row of a
    // folded control is also the request's to say; a row the page lacks is said
    // so.
    if (target.count > 1) {
      const ord = ordinalIn(goal);
      if (ord && ord.n !== null && ord.n !== 1) {
        const member = nthOf(target, ord.n);
        if (!member) {
          return giveUp(`this page has ${target.count} of "${String(target.label).slice(0, 40)}"`
            + ` and no ${ord.word}`);
        }
        target = member;
      }
    }
    const wantsOff = /\b(uncheck|untick|turn\s+off|switch\s+off|disable|deselect|remove|clear|hide)\b/i
      .test(goal);
    const isSwitch = /^(checkbox|radio)$/.test(String(target.type || "").toLowerCase());
    /* A link cannot be turned on: a state request (enable, turn on) landing on a
     * link has not found what was asked for, however the words line up.
     */
    // Only verbs that mean a state and nothing else; "select" and "check" on a
    // link are presses.
    const ONLY_A_STATE = /\b(enable|disable|tick|untick|uncheck|turn\s+(on|off)|switch\s+(on|off))\b/i;
    const goesAway = String(target.tag || target.kind || "").toLowerCase() === "a";
    if (goesAway && ONLY_A_STATE.test(goal) && !optionWanted) {
      return giveUp(`"${String(target.label).slice(0, 40)}" is a link, and nothing here can be`
        + " turned on the way the request asks");
    }
    if (undoesUnasked(goal, target)) {
      history.push({ did: `"${String(target.label).slice(0, 40)}" left alone`, outcome: "it would undo what was set, and the request did not ask for that" });
      note = `"${String(target.label).slice(0, 40)}" would undo what was already set, which the request did not ask for. Choose another control.`;
      if (!correct(note)) return giveUp("the model kept choosing a control that would undo the request");
      continue;
    }
    if (act === "click" && leavesThePage(target) && !askedToLeaveFor(goal, target)) {
      history.push({ did: `"${String(target.label).slice(0, 40)}" left alone`, outcome: "it leaves this page, and the request did not ask to go there" });
      note = `"${String(target.label).slice(0, 40)}" leaves this page, which the request did not ask for. Choose a control on this page.`;
      if (!correct(note)) return giveUp("the model kept choosing a link off this page");
      continue;
    }
    const call = (ariaOption || emptyChooser)
      ? actionToCall("click", target, s)
      : isSwitch && !optionWanted
      ? actionToCall("check", target, { ...s, on: !wantsOff })
      : optionWanted
      ? actionToCall("select", target, { ...s, value: optionWanted })
      // A control named after the value is pressed.
      : valueIsTheControl ? actionToCall(
        /^(checkbox|radio)$/.test(String(target.type || "").toLowerCase()) ? "check" : "click",
        target, s)
      : actionToCall(act, target, s);
    if (!call) {
      history.push({ did: `${act} ${target.label}`, outcome: "that control cannot do that" });
      continue;
    }
    // A value chosen on something that holds no list is picked where it shows.
    const ran = call.name === "pageSelectOption" && holdsNoList(target)
      ? await pickFromOpened(routeGlobal, target, String(call.args.value || "")).then((p) => (p && p.ran) || { ok: false, error: `no "${String(call.args.value || "").slice(0, 30)}" to pick there` })
      : await runVerified(routeGlobal, call);
    const r = (ran && ran.result) || {};
    // A control's own before and after settles whether it changed; the page
    // signature moves for unrelated reasons.
    const moved = typeof r.itChanged === "boolean"
      ? r.itChanged
      : !!(ran && ran.verified && ran.verified.changed);
    // Whether the control relates to the request, reported but not a veto.
    const shares = namesIt;
    // A control already in the requested state is the request carried out,
    // judged from the call (a radio click is a state call).
    const wantedState = call.name === "pageCheck" ? (call.args.on !== false)
      : call.name === "pageSelectOption" ? String(call.args.value || "") : null;
    // The state before comes from this turn's inventory.
    const stateBefore = call.name === "pageCheck" ? target.checked
      : call.name === "pageSelectOption" && typeof r.now !== "undefined" ? String(r.now)
      : undefined;
    const satisfied = !moved && ran.ok !== false && wantedState !== null
      && typeof stateBefore !== "undefined"
      && String(stateBefore) === String(wantedState);
    history.push({
      key: repeatKey,
      unrelated: goalWords.length && !shares ? String(target.label).slice(0, 40) : undefined,
      did: `${act} "${String(target.label).slice(0, 40)}"`,
      outcome: ran.ok === false ? `failed: ${String(ran.error || "").slice(0, 60)}`
        : satisfied ? `already ${wantedState}`
        : typeof r.itChanged === "boolean" ? `${r.was} -> ${r.now}`
        : moved ? "the page changed" : "nothing visibly changed",
      ok: ran.ok !== false, changed: moved, satisfied, label: target.label, why,
      readMs, thoughtMs, actedMs: Date.now() - thoughtAt - thoughtMs,
    });
    if (ran.ok !== false && (moved || satisfied)) earnedMore();
    if (call.name === "pageClick" && ran.ok !== false && moved && !navigatesAway(target) && !target.elsewhere
        && wholeNamedAmong(goal, [target]) !== target) {
      const seen = await pressRevealedNamed(routeGlobal, goal, wide,
        new Set(history.filter((h) => h.label).map((h) => controlKey({ kind: "", label: h.label })).concat([controlKey(target)])));
      if (seen.pressed) {
        const okay = !!(seen.ran && seen.ran.ok !== false);
        history.push({ key: `click|${String(seen.pressed.label).toLowerCase()}`, did: `click "${String(seen.pressed.label).slice(0, 40)}"`,
          outcome: okay ? "it appeared when the step before opened its section, and the request names it" : `failed: ${String((seen.ran && seen.ran.error) || "").slice(0, 60)}`,
          ok: okay, changed: okay && didItMove(seen.ran), label: seen.pressed.label, why: "named by the request, revealed by the step before" });
      }
    }
    // A condition has one branch; taking it is the whole request.
    if (conditionalGoal && ran.ok !== false && (moved || satisfied) && r.opened !== true) {
      return { ok: true, answer: null, history, steps: history.length,
        tookMs: Date.now() - began, said: lastSaid };
    }
    // Opening a chooser is half of choosing: pick the value the request names
    // (only one) from what opened.
    if (r.opened === true) {
      const after = await readInventory();
      if (after.ok) {
        const fresh = controlsForModel(after.result);
        // The value from the request or the model's own value field.
        const saidFlat = `${flatLabel(goal)} ${flatLabel(s.value || "")}`.trim();
        const inside = fresh.filter((c) => {
          if (controls.some((old) => old.selector === c.selector)) return false;
          const l = flatLabel(c.label);
          if (!l || l.length < 3) return false;
          return new RegExp(`\\b${l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(saidFlat);
        });
        if (inside.length === 1) {
          const pick = inside[0];
          const chose = await runVerified(routeGlobal,
            { name: "pageClick", args: { selector: pick.selector } });
          if (chose.ok !== false) {
            history.push({
              key: `click|${flatLabel(pick.label)}`,
              did: `chose "${String(pick.label).slice(0, 40)}"`,
              outcome: "from the list that opened", ok: true, changed: true,
              label: pick.label, why,
            });
            if (!mayHaveMore) {
              return { ok: true, answer: null, history, steps: history.length,
                tookMs: Date.now() - began, said: lastSaid };
            }
            lastInv = null;
            observation = null;
            continue;
          }
        }
      }
    }

    // One clause, done and confirmed by the page: no further turn. Likewise a
    // press of the named control with no measurable change.
    const lastStep = history[history.length - 1];
    const namedPress = lastStep && lastStep.ok !== false && !lastStep.unrelated && ran.ok !== false;
    if (!mayHaveMore && (moved || satisfied || namedPress) && !lastStep.unrelated) {
      // Done on an unmeasurable press: marked unconfirmed.
      const quiet = !moved && !satisfied;
      if (quiet) lastStep.unconfirmed = true;
      return { ok: true, answer: null, history, steps: history.length, unconfirmed: quiet || undefined,
        tookMs: Date.now() - began, said: lastSaid };
    }
    // The next turn reads the changed page fresh.
    observation = null;
  }
  return { ok: true, answer: null, history, steps: history.length, ranOut: true,
    tookMs: Date.now() - began, said: lastSaid };
}

// actionFits: can this control do that at all? Decided from the markup, not
// asked of the model (no checking a link, no typing into a button).
function actionFits(act, control) {
  const type = String(control.type || "").toLowerCase();
  const kind = String(control.kind || "").toLowerCase();
  const isBox = type === "checkbox" || type === "radio" || kind === "checkbox";
  const isSelect = kind === "select" || (control.options || []).length > 0;
  const isText = TEXT_INPUT_KINDS.has(type) || kind === "textarea";
  if (act === "check") return isBox;
  if (act === "select") return isSelect;
  if (act === "type") return isText;
  if (act === "click") return !isText;   // typing is what a text box is for
  return true;
}

// The call carries its control's name, so a stale selector can be found again.
function actionToCall(act, control, s) {
  const call = actionToCallBare(act, control, s);
  if (call && control && control.label) call.label = String(control.label);
  return call;
}
function actionToCallBare(act, control, s) {
  const sel = control.selector;
  if (act === "click") {
    // A radio is chosen, not clicked: asking for the state gets its before and
    // after. Radios only; a checkbox click may legitimately turn it off.
    if (String(control.type || "").toLowerCase() === "radio") {
      return { name: "pageCheck", args: { selector: sel, on: true } };
    }
    return { name: "pageClick", args: { selector: sel } };
  }
  if (act === "check") return { name: "pageCheck", args: { selector: sel, on: s.on !== false } };
  if (act === "type") return { name: "pageFill", args: { selector: sel, text: String(s.value ?? "") } };
  if (act === "select") {
    const options = control.options || [];
    // Punctuation aside ("Last Record Update (Newest)").
    const bare = (t) => spelledUnits(String(t ?? "")).toLowerCase().replace(/[^a-z0-9.]+/g, " ").replace(/\b(years|hours|weeks|months|minutes|seconds|days)\b/g, (u) => u.slice(0, -1)).trim();
    const want = bare(s.value);
    const hit = want ? (options.find((o) => bare(o.text || o.value) === want)
      || options.find((o) => bare(o.text || o.value).includes(want))) : null;
    return { name: "pageSelectOption",
      args: { selector: sel, value: hit ? (hit.value ?? hit.text) : String(s.value ?? "") } };
  }
  return null;
}

/* The data a page downloaded for its charts, as lines a reader can answer
 * from: each series with its unit, status and the times of its latest, high
 * and low readings; related facts (flood stages); the series the question
 * names first; placed before the page text so trimming never cuts it.
 */
const seriesHaystack = (sr) => [sr.name, sr.from, sr.unit, sr.quantity]
  .filter(Boolean).join(" ").toLowerCase();

// The page's clock, which is the visitor's: what the chart's axis shows.
function whenLocal(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return null;
  return d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric",
    minute: "2-digit", timeZoneName: "short" });
}

function seriesLine(sr) {
  const u = sr.unit ? ` ${sr.unit}` : "";
  const at = (iso) => (whenLocal(iso) ? ` at ${whenLocal(iso)}` : "");
  // A JSON container name is not a name: GeoJSON calls every series "features".
  const own = sr.name.split(".").pop();
  const label = [sr.from && sr.from !== "feed" ? sr.from : null,
    /^(features|properties|values?|data|items|records|results)$/i.test(own) ? null : own]
    .filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(" ") || "series";
  const what = [sr.quantity, sr.unit].filter(Boolean).join(", ");
  const parts = [
    // "taken", since that is how the time is asked about.
    `latest reading ${sr.last}${u}${sr.lastAt ? `, taken ${whenLocal(sr.lastAt)}` : ""}${sr.status ? ` (${sr.status})` : ""}`,
    `highest ${sr.max}${u}${at(sr.maxAt)}`,
    `lowest ${sr.min}${u}${at(sr.minAt)}`,
    `average ${sr.mean}${u}`,
  ];
  if (typeof sr.change === "number") {
    parts.push(`change ${sr.change > 0 ? "+" : ""}${sr.change}${u}${sr.firstAt ? ` since ${whenLocal(sr.firstAt)}` : ""}`);
  }
  return `${label}${what ? ` (${what})` : ""}, ${sr.count} readings: ${parts.join("; ")}`;
}

/* What the question asks of the data, answered here in a sentence (latest
 * reading, distance to flood stage...): small models pick the wrong statistic
 * or subtract badly. The model still gets the whole block.
 */
const DATA_ASKS = [
  ["stage", /\bflood(ing)?\b|\b(action|minor|moderate|major)\s+stage\b/i],
  ["status", /\b(provisional|approved|approval|reliable|verified|final|status)\b/i],
  ["max", /\b(highest|max(imum)?|peak(ed)?|crest(ed)?|top)\b/i],
  ["min", /\b(lowest|min(imum)?|bottom(ed)?)\b/i],
  ["change", /\b(chang\w*|rise|rose|risen|rising|fall|fell|fallen|falling|drop\w*|increas\w*|decreas\w*|trend\w*|differ\w*)\b/i],
  // "Mean" the noun, not the verb: "what does that mean" is not asking for an average.
  ["mean", /\b(average|typical)\b|\bthe\s+mean\b|\bmean\s+(value|level|height|flow|reading)\b/i],
  ["latest", /\b(latest|current(ly)?|now|most recent|last reading|right now|today|taken)\b/i],
];

function dataAnswerFor(goal, series, stageLines) {
  const asks = DATA_ASKS.filter(([, re]) => re.test(goal)).map(([k]) => k);
  if (!asks.length || !series.length) return null;
  const sr = series[0];
  const u = sr.unit ? ` ${sr.unit}` : "";
  const what = sr.quantity && /level|height/.test(sr.quantity) ? "the gage height" : "the reading";
  const when = (iso) => whenLocal(iso) || "an unrecorded time";
  const out = [];
  if (asks.includes("stage") && stageLines.length) {
    // The stage named; plain "flood stage" is minor, as NWS uses it.
    const named = /\b(action|minor|moderate|major)\b/i.exec(goal);
    const parts = stageLines[0].parts;
    const want = named ? named[1].toLowerCase() : /\bflood\s+stage\b/i.test(goal) ? "minor" : null;
    const pick = want ? parts.filter((p) => p.name.toLowerCase() === want) : parts;
    for (const p of (pick.length ? pick : parts)) {
      const label = p.name === "action" ? "Action stage" : `${p.name[0].toUpperCase()}${p.name.slice(1)} flood stage`;
      out.push(`${label} here is ${p.at}${u}; the latest reading, ${sr.last}${u}, is ${Math.abs(p.d)}${u} ${p.d >= 0 ? "below" : "above"} it.`);
    }
  }
  if (asks.includes("status") && sr.status) {
    out.push(`The latest reading, ${sr.last}${u} taken ${when(sr.lastAt)}, is ${sr.status}.`);
  }
  if (asks.includes("max")) out.push(`The highest was ${sr.max}${u}, at ${when(sr.maxAt)}.`);
  if (asks.includes("min")) out.push(`The lowest was ${sr.min}${u}, at ${when(sr.minAt)}.`);
  if (asks.includes("change") && typeof sr.change === "number") {
    const dir = sr.change > 0 ? "rose" : sr.change < 0 ? "fell" : "did not change";
    out.push(`Since ${when(sr.firstAt)}, ${what} ${dir}${sr.change ? ` by ${Math.abs(sr.change)}${u}` : ""}, from ${sr.first}${u} to ${sr.last}${u}.`);
  }
  if (asks.includes("mean")) out.push(`The average over ${sr.count} readings was ${sr.mean}${u}.`);
  if (asks.includes("latest") && !out.some((x) => x.startsWith("The latest reading"))) {
    out.push(`The latest reading is ${sr.last}${u}, taken ${when(sr.lastAt)}${sr.status ? ` (${sr.status})` : ""}.`);
  }
  return out.length ? out.join(" ") : null;
}

// Facts shaped <quantity>.stages.<name> = number, matched by unit.
function stageDistances(facts, series) {
  const groups = new Map();
  for (const x of facts) {
    const m = /^(.*?)\.?stages\.([a-z_]+)$/i.exec(x.path);
    if (m && typeof x.value === "number") {
      if (!groups.has(m[1])) groups.set(m[1], { stages: [], unit: null });
      groups.get(m[1]).stages.push({ name: m[2], at: x.value });
    }
  }
  for (const x of facts) {
    const m = /^(.*?)\.?units?$/i.exec(x.path);
    if (m && groups.has(m[1]) && typeof x.value === "string") groups.get(m[1]).unit = x.value;
  }
  const out = [];
  for (const [name, g] of groups) {
    if (!g.unit || !g.stages.length) continue;
    const sr = series.find((s) => s.unit && s.unit.toLowerCase() === g.unit.toLowerCase());
    if (!sr) continue;
    const round = (n) => Number(n.toFixed(2));
    const parts = g.stages.sort((a, b) => a.at - b.at)
      .map((st) => ({ name: st.name, at: st.at, d: round(st.at - sr.last) }));
    const said = parts.map((p) => {
      const label = p.name === "action" ? "action stage" : `${p.name} flood stage`;
      return `${Math.abs(p.d)} ${g.unit} ${p.d >= 0 ? "below" : "above"} ${label} (${p.at} ${g.unit})`;
    });
    out.push({ line: `- ${name.replace(/_/g, " ")} now ${sr.last} ${g.unit}: ${said.join(", ")}`, parts });
  }
  return out;
}

// The page's own sentences that bear on the question, since the general
// summary misses facts written in prose.
/* Two questions answered from the page's own words without a model: what an
 * acronym stands for (words whose initials it is), and a count the page
 * states once before the question's noun, when the rest of the question is
 * the page itself.
 */
const STANDS_FOR = /^\s*(?:please\s+)?(?:tell\s+me\s+)?what\s+(?:does|do|is)\s+(?:the\s+)?(?:acronym\s+|abbreviation\s+|name\s+)?["'\u201c]?([a-z][a-z0-9&]{1,11})["'\u201d]?\s+(?:stand\s+for|short\s+for|mean|abbreviate)\b/i;
// "What is X": a sentence opening with X that says what it is.
const WHAT_IS_DEF = /^\s*(?:please\s+)?(?:tell\s+me\s+)?what\s+(?:is|are)\s+(?:the\s+|a\s+|an\s+)?([a-z][a-z0-9&' -]{2,60}?)\s*\??\s*$/i;
function definitionIn(subject, text) {
  const words = String(subject).toLowerCase().split(/[^a-z0-9&']+/).filter(Boolean);
  if (!words.length || words.length > 8) return null;
  const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^(?:the\\s+)?${words.map(esc).join("\\s+")}(?:\\s*\\([^)]{1,20}\\))?\\s+(?:is|are)\\s+(?:a|an|the|one\\s+of)\\s+\\S`, "i");
  const sentences = String(text).split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter((x) => x.length >= 20 && x.length <= 400);
  const hits = [...new Set(sentences.filter((x) => re.test(x)))];
  return hits.length ? hits[0] : null;
}
const HOW_MANY = /^\s*(?:please\s+)?(?:tell\s+me\s+)?how\s+many\s+([a-z][a-z-]{2,30})\b(.*)$/i;
const SMALL_WORD = /^(?:of|and|the|for|on|in|to|a|an|&|at|by|de|du)$/i;
function expansionIn(acronym, text) {
  const A = String(acronym).toUpperCase();
  if (!/^[A-Z][A-Z0-9&]{1,10}$/.test(A) || A.length < 2) return null;
  const toks = String(text).split(/\s+/).filter(Boolean);
  const clean = (t) => t.replace(/^[("'\u201c\u2018\[]+|[)"'\u201d\u2019\],.:;!?]+$/g, "");
  const found = new Set();
  const letters = A.replace(/&/g, "").split("");
  const walk = (start, step) => {
    let i = step < 0 ? letters.length - 1 : 0, j = start; const used = [];
    while (i >= 0 && i < letters.length && j >= 0 && j < toks.length && used.length <= letters.length * 2 + 2) {
      const w = clean(toks[j]);
      if (/^[A-Z]/.test(w) && w[0] === letters[i]) { used.push(j); i += step; j += step; continue; }
      if (used.length && SMALL_WORD.test(w)) { j += step; continue; }
      if (!used.length && step > 0 && /^[-\u2013\u2014:=]$/.test(toks[j])) { j += step; continue; }
      break;
    }
    if (i >= 0 && i < letters.length) return null;
    const [a, b] = step < 0 ? [used[used.length - 1], used[0]] : [used[0], used[used.length - 1]];
    const words = toks.slice(a, b + 1).map(clean).join(" ");
    return words.split(" ").length >= 2 ? words : null;
  };
  toks.forEach((t, k) => {
    if (clean(t) !== A) return;
    const back = walk(k - 1, -1); if (back) found.add(back);
    const fwd = walk(k + 1, 1); if (fwd) found.add(fwd);
  });
  const distinct = [...new Map([...found].map((x) => [x.toLowerCase(), x])).values()];
  return distinct.length === 1 ? distinct[0] : null;
}
function answerInPageWords(goal, read, passages) {
  const r = read || {};
  const text = [...(r.headings || []), ...(r.imageText || []), String(r.text || ""), ...(passages || [])].join(" \n ").replace(/\s+/g, " ");
  const sf = String(goal).match(STANDS_FOR);
  if (sf) {
    const x = expansionIn(sf[1], text);
    return x ? `${sf[1].toUpperCase()} stands for ${x}.` : null;
  }
  const wd = String(goal).match(WHAT_IS_DEF);
  if (wd && !HOW_MANY.test(goal)) {
    const said = definitionIn(wd[1], text);
    if (said) return said;
  }
  const hm = String(goal).match(HOW_MANY);
  if (!hm) return null;
  const noun = hm[1].toLowerCase();
  const stem = noun.replace(/(?:ies)$/, "y").replace(/(?:sses|shes|ches|xes)$/, (m) => m.slice(0, -2)).replace(/s$/, "");
  if (stem.length < 3) return null;
  // The rest of the question has to be the page itself.
  const here = new Set(["are", "is", "were", "was", "there", "in", "on", "the", "this", "that", "these", "page", "site", "website", "here", "listed", "shown", "found", "match", "matching", "total", "all", "of", "showing", "displayed", "available", "returned", "results", "result", "currently", "now", "right", "does", "do", "have", "has", "it", "list", "table", "show", "contain", "contains", "include", "includes", "we", "i", "see", "can"]);
  const own = `${r.title || ""} ${(r.headings || []).join(" ")} ${String(r.text || "").slice(0, 400)}`.toLowerCase();
  const rest = String(hm[2] || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !here.has(w));
  // The rest of the question is the page itself, or said beside the count.
  const pageWide = rest.every((w) => wordMatchesText(w, own));
  const besideIt = (at) => rest.every((w) => wordMatchesText(w, text.slice(Math.max(0, at - 120), at + 160).toLowerCase()));
  const esc = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|[^\\d.,])(\\d{1,3}(?:,\\d{3})+|\\d+)\\s+(?:total\\s+|matching\\s+)?(${esc}(?:s|es)?|${noun})\\b((?:\\s+(?:found|listed|shown|total|available|matched|returned))?)`, "gi");
  // A pager's total: "1 - 100 of 1701 items" is 1701.
  const ofRe = new RegExp(`\\bof\\s+(\\d{1,3}(?:,\\d{3})+|\\d+)\\s+(?:total\\s+)?(${esc}(?:s|es)?|${noun})\\b`, "gi");
  const totals = [...text.matchAll(ofRe)].filter((t) => pageWide || besideIt(t.index));
  if (totals.length && new Set(totals.map((t) => t[1].replace(/,/g, ""))).size === 1) return `The page says ${totals[0][1]} ${totals[0][2]} in all.`;
  if (!pageWide && !rest.length) return null;
  const hits = []; let m;
  while ((m = re.exec(text))) {
    if (/^\s+per\s+(?:page|view)\b/i.test(text.slice(m.index + m[0].length))) continue;
    if (!pageWide && !besideIt(m.index)) continue;
    hits.push({ n: m[1].replace(/,/g, ""), said: `${m[1]} ${m[2]}${m[3] || ""}` });
  }
  const ns = new Set(hits.map((h) => h.n));
  return ns.size === 1 ? `The page says ${hits[0].said}.` : null;
}

/* A table cell: a row named by its own words and a column by its header. One
 * of each or nothing; ties go to the reader.
 */
const CELL_STOP = new Set(["the", "a", "an", "of", "in", "on", "for", "to", "at", "by", "and", "or", "out", "per", "what", "was", "is", "were", "did", "does", "get", "got", "value", "number"]);
function answerFromTableCell(goal, tables) {
  const flat = (t) => ` ${String(t || "").toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim()} `;
  // "One year ago" is the row written "1 year ago".
  const NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
  const q = flat(goal).replace(/ (one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve) /g, (m, w) => ` ${NUM[w]} `).replace(/ (one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve) /g, (m, w) => ` ${NUM[w]} `);
  const found = [];
  for (const table of tables || []) {
    const cols = (table.columns || []).map((c) => String(c || ""));
    if (cols.length < 2) continue;
    const rows = (table.rows || []).filter((r) => Array.isArray(r));
    // The row: a cell whose whole text is in the question, two words or one with
    // a number.
    const named = [];
    for (const r of rows) {
      r.forEach((cell, i) => {
        const f = flat(cell).trim();
        // A name: two words, or a word with a number in it.
        if (f.length >= 4 && (/\s/.test(f) || /\d/.test(f) && /[a-z]/.test(f)) && q.includes(` ${f} `)) {
          named.push({ r, i, len: f.length });
          return;
        }
        // A row's name in the first column, before footnotes and "as of ...".
        if (i !== 0) return;
        const ws = f.split(" ");
        for (let k = ws.length - 1; k >= 1; k--) {
          const lead = ws.slice(0, k).join(" ");
          if (k === 1 && (!/^[a-z]{4,}$/.test(lead) || CELL_STOP.has(lead))) continue;
          if (q.includes(` ${lead} `)) { named.push({ r, i, len: lead.length }); return; }
        }
        if (ws.length === 1 && /^[a-z]{4,}$/.test(f) && !CELL_STOP.has(f) && q.includes(` ${f} `)) named.push({ r, i, len: f.length });
      });
    }
    if (!named.length) continue;
    const longest = Math.max(...named.map((n) => n.len));
    const rowsNamed = [...new Set(named.filter((n) => n.len === longest).map((n) => n.r))];
    if (rowsNamed.length !== 1) continue;
    const keyAt = named.find((n) => n.r === rowsNamed[0] && n.len === longest).i;
    // The column: the header with most of its words in the question.
    const score = cols.map((c, i) => {
      if (i === keyAt) return 0;
      const ws = flat(String(c).replace(/\([^)]*\)/g, " ")).trim().split(" ").filter((w) => w.length > 1 && !CELL_STOP.has(w));
      return ws.filter((w) => wordMatchesText(w, q)).length;
    });
    const best = Math.max(0, ...score);
    if (!best || score.filter((x) => x === best).length !== 1) continue;
    const col = score.indexOf(best);
    const cell = String(rowsNamed[0][col] ?? "").trim();
    if (!cell) continue;
    found.push(`${String(rowsNamed[0][keyAt]).trim()}: ${cols[col].replace(/\s+/g, " ").trim()} ${cell}`);
  }
  return found.length === 1 ? found[0] : null;
}

async function passagesFor(question) {
  const got = await invokeOnActiveTab("findPassages", [question]).catch(() => ({ ok: false }));
  const passages = ((got.ok && got.result && got.result.passages) || []).filter(Boolean);
  if (!passages.length) return null;
  return ["More of what this page says that bears on the question:", ...passages.map((p) => `- ${p}`)].join("\n");
}

/* What a reader is shown, in order, in one budget: the chart data when the
 * question is about it, then the page's structured summary, then passages.
 */
function composeObservation(summary, passages, data, cap) {
  const body = summary && summary !== "nothing readable" ? String(summary) : null;
  // Also when the page has nothing else to read (a canvas chart).
  const head = data && data.text && (data.about || !body) ? data.text : null;
  let room = cap - (head ? head.length + 1 : 0);
  // The passages keep up to half of what is left, the summary the rest.
  const tail = passages ? passages.slice(0, Math.max(0, Math.min(passages.length, Math.floor(room / 2)))) : null;
  room -= tail ? tail.length + 1 : 0;
  const out = [head, body ? body.slice(0, Math.max(0, room)) : null, tail].filter(Boolean).join("\n");
  return out || summary;
}

async function pageDataLines(goal, { budget = 900 } = {}) {
  const [s, f] = await Promise.all([
    invokeOnActiveTab("capturedSeries", [{}]).catch(() => ({ ok: false })),
    invokeOnActiveTab("capturedFacts", [{}]).catch(() => ({ ok: false })),
  ]);
  const series = ((s.ok && s.result && s.result.series) || []).filter((x) => x && x.count >= 3);
  const facts = (f.ok && f.result && f.result.facts) || [];
  if (!series.length && !facts.length) return { text: null, series, facts };

  // The series the question names first, then the longest.
  const words = meaningfulWords(goal).filter((w) => w.length > 2);
  const score = (sr) => words.filter((w) => wordMatchesText(w, seriesHaystack(sr))).length;
  const ranked = series.map((sr) => ({ sr, n: score(sr) }))
    .sort((a, b) => b.n - a.n || b.sr.count - a.sr.count).map((x) => x.sr);

  const lines = ["Data this page downloaded for its charts (exact values, from its own requests):"];
  let used = lines[0].length;
  for (const sr of ranked) {
    const line = `- ${seriesLine(sr)}`;
    if (used + line.length > budget && lines.length > 1) break;
    lines.push(line);
    used += line.length;
  }
  const byFeed = new Map();
  for (const x of facts) {
    if (/(^|[._])(parameter_)?code$/i.test(x.path)) continue;   // a lookup key, not a fact
    if (!byFeed.has(x.from)) byFeed.set(x.from, []);
    byFeed.get(x.from).push(`${x.path} ${x.value}`);
  }
  // Distance from the latest reading to each stage, worked out here.
  const stages = stageDistances(facts, ranked);
  for (const { line } of stages) {
    if (used + line.length > budget) break;
    lines.push(line);
    used += line.length;
  }
  // The raw stages only where they were not already turned into distances.
  const summarised = stages.length
    ? new Set(facts.filter((x) => /\.stages\./.test(x.path)).map((x) => x.from)) : new Set();
  for (const [from, items] of byFeed) {
    if (summarised.has(from)) continue;
    const line = `- ${from}: ${items.join("; ")}`.slice(0, 320);
    if (used + line.length > budget) break;
    lines.push(line);
    used += line.length;
  }
  // Whether the data is what the question is about: it names a series, asks
  // about flood stage, or asks about "the data" or "the chart" outright.
  const named = !!(ranked.length && score(ranked[0]) > 0);
  const stageAsked = !!(stages.length && DATA_ASKS[0][1].test(goal));
  const theChart = /\bthe\s+(?:data|chart|graph|plot|hydrograph|readings|numbers|values|series|trend)\b/i.test(goal);
  const about = named || stageAsked || theChart;
  const answer = about ? dataAnswerFor(goal, ranked, stages) : null;
  if (answer) lines.unshift(`Answer from this page's data: ${answer}`);
  // Answered without a model only when the series or stages are named.
  const direct = !!answer && (named || stageAsked);
  return { text: lines.length > (answer ? 2 : 1) ? lines.join("\n") : null, series: ranked, facts, answer, direct, about };
}

// The page, short enough for a small model: values and table rows, not prose.
function summariseForModel(read) {
  if (!read) return "nothing readable";
  // The table first, and nothing it already says is said again.
  const nums = (t) => (String(t).match(/-?\d+(?:\.\d+)?/g) || []);
  const flat = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim();
  const tableLines = [];
  const inTable = new Set();
  const tableWords = new Set();
  // A table scraped as one run of text is caught by comparing without
  // separators.
  const squash = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  let tableSquashed = "";
  for (const t of (read.tables || []).slice(0, 2)) {
    tableLines.push(`table [${(t.columns || []).join(" | ")}]`);
    for (const c of t.columns || []) {
      if (flat(c)) tableWords.add(flat(c));
      tableSquashed += squash(c);
    }
    // Twelve rows, each cell cut to 56 characters.
    for (const row of (t.rows || []).slice(0, 12)) {
      tableLines.push(`  ${row.map((cell) => String(cell).slice(0, 56)).join(" | ")}`);
      for (const cell of row) {
        for (const n of nums(cell)) inTable.add(n);
        if (flat(cell)) tableWords.add(flat(cell));
        tableSquashed += squash(cell);
      }
    }
  }
  // A line is already said if every number in it is in the table.
  const saidAlready = (text) => {
    const ns = nums(text);
    if (ns.length > 0 && ns.every((n) => inTable.has(n))) return true;
    // A line with no numbers: already said if every word is the table's.
    const ws = flat(text).split(" ").filter(Boolean);
    if (ws.length > 0 && ws.every((w) => tableWords.has(w))) return true;
    const sq = squash(text);
    return sq.length > 8 && tableSquashed.includes(sq);
  };

  const bits = [...tableLines];
  for (const p of (read.pairs || []).slice(0, 14)) {
    const line = `${p.label}: ${p.value}`;
    if (!saidAlready(line)) bits.push(line);
  }
  // The page's readouts (values, readings, statistics).
  for (const r of (read.readouts || []).slice(0, 12)) {
    const line = r.label ? `${r.label}: ${r.text}` : String(r.text || "");
    if (line.trim() && !saidAlready(line)) bits.push(line.slice(0, 110));
  }
  for (const n of (read.labelledNumbers || []).slice(0, 10)) {
    // Judged whole, then cut.
    if (saidAlready(n.text)) continue;
    // Long enough for a whole reading with its date.
    bits.push(String(n.text).slice(0, 110));
  }
  /* What the charts say: axis labels, titles and per-point values from SVG
   * charts; a canvas chart is said to be unreadable.
   */
  const charts = (read.chart && read.chart.svgCharts) || [];
  for (const c of charts.slice(0, 2)) {
    const titles = (c.titles || []).filter(Boolean).slice(0, 3);
    if (titles.length) bits.push(`chart: ${titles.join("; ")}`.slice(0, 160));
    // The points carry the numbers; the axis labels say what they are of.
    const points = (c.points || []).filter(Boolean).slice(0, 12);
    if (points.length) bits.push(`chart points: ${points.join(" | ")}`.slice(0, 400));
    const labels = (c.labels || []).filter(Boolean).slice(0, 16);
    if (labels.length && !points.length) bits.push(`chart labels: ${labels.join(" | ")}`.slice(0, 300));
  }
  for (const items of ((read.chart && read.chart.legends) || []).slice(0, 2)) bits.push(`legend: ${items.join(" | ")}`.slice(0, 200));
  // The page's own text where it yielded nothing structured, judged before the
  // note is added.
  if (!bits.length && read.text) bits.push(String(read.text).slice(0, 400));

  // Said rather than left blank: a canvas or a map is not a page without data.
  if (read.note) bits.push(String(read.note).slice(0, 200));
  // A line that is only a distance (a map's scale bar) is dropped.
  const SCALE_ONLY = /^\s*\d[\d,.]*\s*(?:mi|km|m|ft|yd|nm|miles?|kilomet(?:er|re)s?|meters?|feet)\s*$/i;
  return bits.filter((b) => !SCALE_ONLY.test(String(b))).join("\n").slice(0, 2200);
}

async function pursueGoal(routeGlobal, instruction, { maxSteps = 4, avoid = [] } = {}) {
  const steps = [];
  // Controls a caller already tried, so a toggle is not pressed twice.
  const actedOn = new Set(avoid.filter(Boolean));
  // And by name, since a re-render changes the selector.
  const actedKeys = new Set();
  // Kind words ("layer") are not the subject.
  const subjectOf = (words) => words.filter((w) =>
    w.length > 2 && !verbFamily(w) && !CONTROL_VERB.test(w) && !/^(?:layers?|overlays?|button|checkbox)$/.test(w));

  let remaining = subjectOf(meaningfulWords(instruction));
  let deadEnds = 0;
  let emptyPanel = null;
  let openSection = null;
  let lookedElsewhere = false;
  const stateCommand = STATE_COMMAND.test(instruction);

  for (let step = 0; step < maxSteps; step++) {
    const inv = await readInventory();
    if (!inv.ok) break;
    const all = (inv.result && inv.result.controls) || [];
    // Candidates: no plain link (pressing one leaves the page, never switching
    // anything on), though a link with role=button or no destination is a
    // button; no container whose name is a paragraph.
    const controls = all.filter((c) => !actedOn.has(c.selector) && !actedKeys.has(controlKey(c))
      && String(c.label || "").length <= 100
      && !(stateCommand && c.tag === "a" && c.kind === "a" && (navigatesAway(c) || c.opensPanel))
      // A step through time is not a time window ("previous day" vs "One Day").
      && !(A_STEP_IN_TIME.test(instruction) && setsATimeWindow(String(c.label || "").replace(/\s*\([^()]*\)\s*$/, ""))));

    const plan = planGenericTool(instruction, { ...inv.result, controls });
    // A tie is not an empty plan: try the best, and if it moves nothing the next
    // pass strikes it off and takes the next.
    let call = plan && plan.calls && plan.calls[0];
    let ambiguousPick = null;
    if (!call && plan && plan.ambiguous && plan.ambiguous.length) {
      // Not a section header; sections are tried below, and shut again.
      ambiguousPick = plan.ambiguous.find((c) => c.call && !actedOn.has(c.selector)
        && (!c.opensPanel || wholeNamedAmong(instruction, [{ label: c.label, kind: "button" }]))) || null;
      if (ambiguousPick) call = ambiguousPick.call;
    }

    // A control the request names completely, showing now, is the answer even
    // with leftover words.
    if (!call) {
      const doorsHere = new Set(steps.filter((st) => st.did === "opened").map((st) => String(st.label || "").toLowerCase().trim()));
      const whole = wholeNamedAmong(instruction, controls.filter((c) => !c.hidden && !c.opensPanel
        && !doorsHere.has(String(c.label || "").toLowerCase().trim())));
      if (whole) {
        const sw = /^(?:checkbox|radio|switch)$/.test(String(whole.type || whole.kind || "").toLowerCase());
        call = sw ? { name: "pageCheck", args: { selector: whole.selector, on: !/\b(?:uncheck|untick|turn\s+off|switch\s+off|disable|hide)\b/i.test(instruction) } }
          : { name: "pageClick", args: { selector: whole.selector } };
        ambiguousPick = whole;
      }
    }
    if (!call) {
      // A section tried and found not to hold it is shut again, as it was.
      if (openSection) {
        await runVerified(routeGlobal, { name: "pageClick", args: { selector: openSection.selector } }).catch(() => null);
        forgetPageTools();
        steps.push({ did: "closed", label: openSection.label });
        openSection = null;
      }
      // Nothing matches: try a door named after what was asked for.
      const doors = await invokeOnActiveTab("disclosures", [{ match: instruction }])
        .catch(() => ({ ok: false }));
      // Only a door related to the request by whole words, or named for holding
      // controls ("Layers", "Filters"), since some panels do not exist until opened.
      const listed = (doors.ok && doors.result && doors.result.disclosures) || [];
      // Nor one already pressed by name this request.
      const flatD = (t) => String(t || "").toLowerCase().replace(/\s*\([^()]*\)\s*$/, "").replace(/[^a-z0-9]+/g, " ").trim();
      const pressedByName = (d) => !!(activeAsk && activeAsk.pressed && activeAsk.pressed.has(`l:${flatD(d.label)}`));
      const fresh = (d) => !actedOn.has(d.selector) && !doorsOpenedThisAsk.has(d.selector) && !pressedByName(d);
      // Then chevron sections one at a time; the one holding the name whole is
      // found first, looked into and shut again.
      const subjectNow = subjectOf(meaningfulWords(instruction));
      if (!lookedElsewhere && subjectNow.length && listed.some((d) => d.section && fresh(d))) {
        lookedElsewhere = true;
        const found = await invokeOnActiveTab("findInSections", [subjectNow.join(" ")]).catch(() => null);
        const path = (found && found.ok && found.result && found.result.path) || [];
        if (path.length) {
          // Left open by the look that found it.
          for (const p of path) {
            doorsOpenedThisAsk.add(p.selector);
            actedOn.add(p.selector);
            steps.push({ did: "opened", label: p.label, appeared: true });
          }
          forgetPageTools();
          continue;
        }
      }
      // One named for the request must say it opens something: a plain button
      // sharing a word is the action itself ("reset" pressed Reset all filters).
      const door = listed.find((d) => ((d.related && d.stated) || d.generic) && fresh(d)) || listed.find((d) => d.section && fresh(d));
      if (!door) break;
      // A section that held nothing is shut again. Each one tried earns a step, up
      // to eight.
      if (door.section && !door.generic) { openSection = door; maxSteps = Math.min(maxSteps + 1, 8); }
      actedOn.add(door.selector);
      doorsOpenedThisAsk.add(door.selector);
      const opened = await invokeOnActiveTab("openDisclosure", [door.selector]).catch(() => null);
      forgetPageTools();
      // A section the person had open is left open.
      if (opened && opened.ok && opened.result && opened.result.alreadyOpen && openSection === door) openSection = null;
      const appeared = (opened && opened.ok && opened.result.appeared) || 0;
      const pressed = !!(opened && opened.ok && opened.result && !opened.result.alreadyOpen && opened.result.by !== "hover");
      steps.push({ did: "opened", label: door.label, appeared, selector: door.selector, stated: !!door.stated, related: !!door.related, pressed });
      // The very panel asked for opened and is empty: said in those words.
      if (!appeared && door.related) emptyPanel = door.label;
      if (!opened || !opened.ok) break;
      // A door that adds no controls may still have worked; look again within the
      // budget.
      if (!appeared && step >= maxSteps - 2) break;
      continue;
    }

    const target = (plan && plan.matched && plan.matched[0]) || ambiguousPick || {};
    // A control is pressed only when named after some part of the request; the
    // scorer always ranks a winner, which is not the same as a match. Doors are
    // exempt.
    const subjectWords = subjectOf(meaningfulWords(instruction));
    if (subjectWords.length && target.label
        && namedCoverage(target.label, subjectWords) === 0) {
      break;
    }
    // A number in the request must be the control's number.
    const wantNums = String(instruction).match(/\b\d+\b/g) || [];
    const haveNums = String(target.label || "").match(/\b\d+\b/g) || [];
    if (!figuresAgree(wantNums, haveNums)) break;
    // A partial name in a section the search opened, where another shut section
    // may hold the name whole: looked for once.
    if (openSection && !lookedElsewhere && target.label && subjectWords.length
        && !wholeNamedAmong(instruction, [{ label: target.label, kind: "a" }])) {
      lookedElsewhere = true;
      const phrase = subjectWords.join(" ");
      const found = await invokeOnActiveTab("findInSections", [phrase, { skip: openSection.selector }]).catch(() => null);
      const there = found && found.ok && found.result;
      if (there && there.door) {
        await runVerified(routeGlobal, { name: "pageClick", args: { selector: openSection.selector } }).catch(() => null);
        steps.push({ did: "closed", label: openSection.label });
        openSection = null;
        const opened = await invokeOnActiveTab("openDisclosure", [there.door]).catch(() => null);
        forgetPageTools();
        doorsOpenedThisAsk.add(there.door);
        actedOn.add(there.door);
        steps.push({ did: "opened", label: there.label, appeared: (opened && opened.ok && opened.result.appeared) || 0 });
        continue;
      }
    }
    if (target.selector) actedOn.add(target.selector);
    if (target.label) actedKeys.add(controlKey(target));
    const ran = await runVerified(routeGlobal, call);
    openSection = null;
    forgetPageTools();
    const r = (ran && ran.result) || {};
    const moved = didItMove(ran);
    // Proof, not motion: a check, radio, dropdown or fill sets state by
    // construction; only a bare click needs the control's own before and after.
    const SETS_STATE = /^page(Check|PickRadio|SelectOption|Fill)$/.test(call.name);
    // A state-setting tool that reports no change found the page already as
    // asked: the request carried out, when the control's state is what was asked
    // for.
    const askedFor = call.args && (call.args.value !== undefined ? call.args.value
      : call.args.on !== undefined ? call.args.on : undefined);
    // Booleans for boxes, values for dropdowns and fields.
    const alreadySo = r.already === true || ran.ok !== false && SETS_STATE && r.itChanged === false
      && (r.now === true
        || (askedFor !== undefined && typeof r.now !== "undefined"
          && String(r.now) === String(askedFor)));
    const proven = r.itChanged === true ? true
      : alreadySo ? true
      : r.itChanged === false ? false
      : SETS_STATE ? moved
      : !stateCommand && moved;
    steps.push({
      did: call.name, label: r.control || target.label || "", ok: ran.ok !== false,
      changed: moved, proven, alreadySo, was: r.was, now: r.now,
    });
    if (ran.ok === false) break;
    // The control the request names completely, pressed: done, seen or not.
    const record = all.find((c) => c.selector === target.selector) || target;
    if (!proven && !r.itChanged && !record.opensPanel && target.label && wholeNamedAmong(instruction, [{ label: target.label, kind: "a" }])) break;

    // What is still unaccounted for: only what this step's control covers, and
    // only if the step worked.
    const coveredNow = new Set(proven
      ? (((plan && plan.matched && plan.matched[0] && plan.matched[0].covered)
        || (ambiguousPick ? subjectOf(meaningfulWords(ambiguousPick.label || "")) : [])) || [])
      : []);
    remaining = remaining.filter((w) => !coveredNow.has(w));

    // Opening a panel is progress, not completion.
    if (proven) { if (!remaining.length) break; continue; }
    if (moved) continue;   // it did something, just not the thing asked for

    // Strike a control off only with evidence it did nothing (its own state
    // unchanged); an unobservable click is not that evidence.
    if (r.itChanged !== false && !stateCommand) break;

    // It acted and nothing moved (often a nav link named after the thing): try
    // the next candidate, after one dead end at most.
    if (++deadEnds > 1) break;
  }

  const acted = steps.filter((st) => st.did !== "opened" && st.did !== "closed");
  if (openSection) {
    await runVerified(routeGlobal, { name: "pageClick", args: { selector: openSection.selector } }).catch(() => null);
    forgetPageTools();
    steps.push({ did: "closed", label: openSection.label });
  }
  // Nothing done: a door this run pressed only because its name is generic
  // ("Settings") is shut again where it says it opens, so a failed search
  // leaves the page as it was; one that does not say is named for the card.
  // A door named for the request may be the request ("open the legend").
  const lastPressed = acted[acted.length - 1];
  const finished = (!remaining.length && acted.some((st) => st.proven))
    || !!(lastPressed && lastPressed.ok && lastPressed.label && wholeNamedAmong(instruction, [{ label: lastPressed.label, kind: "a" }]));
  if (!finished) {
    for (const st of steps.filter((x) => x.did === "opened" && x.pressed && !x.related)) {
      if (steps.some((x) => x.did === "closed" && x.label === st.label)) continue;
      if (st.stated && st.selector) {
        await runVerified(routeGlobal, { name: "pageClick", args: { selector: st.selector } }).catch(() => null);
        forgetPageTools();
        steps.push({ did: "closed", label: st.label });
      } else doorsLeftThisAsk.push(st.label);
    }
  }
  // Pressed, named completely, unconfirmable (a canvas layer): reported as
  // unconfirmed, not as failed.
  const lastActed = acted[acted.length - 1];
  const behindDoor = steps.some((st) => st.did === "opened" && !steps.some((x) => x.did === "closed" && x.label === st.label));
  const unconfirmed = !!(behindDoor && lastActed && lastActed.ok && !lastActed.proven && lastActed.did === "pageClick"
    && !steps.some((st) => st.did === "opened" && String(st.label || "").toLowerCase().trim() === String(lastActed.label || "").toLowerCase().trim())
    && lastActed.label && wholeNamedAmong(instruction, [{ label: lastActed.label, kind: "a" }]));
  return {
    steps,
    unconfirmed,
    done: (!remaining.length && acted.some((st) => st.proven)) || unconfirmed,
    unaccounted: remaining,
    emptyPanel,
    // What was opened and left open: a section shut again was a look, not a way in.
    opened: steps.filter((st) => st.did === "opened" && !steps.some((x) => x.did === "closed" && x.label === st.label)).map((st) => st.label),
  };
}

// Did the pressed control move? Its own before and after settles it when it
// has one; the page signature stands in only otherwise.
function didItMove(ran) {
  const r = (ran && ran.result) || {};
  // Already as requested: the request is met.
  if (r.already) return true;
  if (typeof r.itChanged === "boolean") return r.itChanged;
  return !!(ran && ran.verified && ran.verified.changed);
}

// Whether didItMove had anything to go on (the page may not have been
// readable before or after).
function couldCheck(ran) {
  const r = (ran && ran.result) || {};
  return typeof r.itChanged === "boolean" || !!(ran && ran.verified);
}

// Waits for a loading page before acting. A tab with no status is settled.
async function waitForPageLoad({ timeoutMs = 10000 } = {}) {
  try {
    const [tab] = await askTabQuery();
    if (!tab || !tab.status || tab.status === "complete") return true;
    if (!(chrome.tabs && chrome.tabs.onUpdated && chrome.tabs.onUpdated.addListener)) return true;
    return await new Promise((resolve) => {
      let timer = null;
      const stop = (ok) => {
        try { chrome.tabs.onUpdated.removeListener(heard); } catch (e) { /* already gone */ }
        if (timer) clearTimeout(timer);
        resolve(ok);
      };
      const heard = (id, info) => { if (id === tab.id && info.status === "complete") stop(true); };
      chrome.tabs.onUpdated.addListener(heard);
      timer = setTimeout(() => stop(false), timeoutMs);
    });
  } catch (e) {
    return true;   // never let waiting be the thing that fails an action
  }
}

/* Waits out a navigation an action started late (a redirect after a geocode):
 * watches for the tab to leave fromUrl and waits for the new page.
 */
async function currentTabUrl() {
  try {
    const [tab] = await askTabQuery();
    return (tab && tab.url) || "";
  } catch (e) { return ""; }
}
async function waitForNavigation(fromUrl, timeoutMs = 4000) {
  const began = Date.now();
  while (Date.now() - began < timeoutMs) {
    try {
      const [tab] = await askTabQuery();
      if (!tab) return false;
      if (tab.status === "loading" || (fromUrl && tab.url && tab.url !== fromUrl)) {
        await waitForPageLoad({ timeoutMs: 12000 });
        forgetPageTools();
        return true;
      }
    } catch (e) { return false; }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

// Time spent waiting on a frozen page is handed back to the model's clock.
let pageWaitTotal = 0;
const PAGE_WAIT_GRACE_MS = 600000;   // at most ten minutes back per request
function pageWaitCredit() {
  let seen = pageWaitTotal; let given = 0;
  return () => {
    const owed = pageWaitTotal - seen; seen = pageWaitTotal;
    const add = Math.max(0, Math.min(owed, PAGE_WAIT_GRACE_MS - given));
    given += add;
    return add;
  };
}

// A control's name as a key, in any script, so 検索 and × are distinct.
function pressNameKey(name) {
  const raw = String(name || "").replace(/\s*\([^()]*\)\s*$/, "");
  return foldAccents(raw).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    || raw.replace(/\s+/g, " ").trim().toLowerCase();
}

async function runVerified(routeGlobal, toolCall) {
  if (askCancelled()) return { ok: false, error: "cancelled" };
  // Recorded only once the press went through.
  let pressKeys = null;
  // One press per control per request (a second press of a toggle undoes it),
  // unless the request asks twice.
  if (activeAsk && toolCall && /^page(?:Click|Check)$/.test(toolCall.name)) {
    const pressed = activeAsk.pressed || (activeAsk.pressed = new Set());
    // A press by address is also keyed by its name from the last read.
    const sel0 = (toolCall.args || {}).selector;
    const known = !toolCall.label && sel0 && pageRead && pageRead.ok
      ? ((pageRead.result && pageRead.result.controls) || []).find((c) => c.selector === sel0) : null;
    let name = toolCall.label || (known && known.label);
    if (!name && sel0) {
      const at = await invokeOnActiveTab("labelAt", [sel0]).catch(() => null);
      if (at && at.ok && at.result) name = at.result;
    }
    const keys = [`s:${sel0 || ""}`, pressNameKey(name) ? `l:${pressNameKey(name)}` : null].filter(Boolean);
    const asked = String(activeAsk.instruction || "");
    // Open-then-close of the same control is two presses; of different ones, not.
    const OPENS = /\b(?:open|show|expand|turn\s+on|switch\s+on|enable)\b/i;
    const CLOSES = /\b(?:close|hide|collapse|turn\s+off|switch\s+off|disable|shut)\b/i;
    const nameWords = name ? meaningfulWords(String(name).replace(/\s*\([^()]*\)\s*$/, "")).filter((w) => !CONTROL_VERB.test(w)) : [];
    const namesIt = (st) => {
      const w = meaningfulWords(st).filter((x) => !CONTROL_VERB.test(x));
      return !w.length || (nameWords.length > 0 && nameWords.every((x) => w.includes(x)));
    };
    const stepsAsked = splitIntoSteps(asked);
    const again = /\b(?:twice|again|two\s+times|\d+\s+times|three\s+times)\b/i.test(asked)
      || (stepsAsked.length < 2 && OPENS.test(asked) && CLOSES.test(asked))
      || (stepsAsked.some((st) => OPENS.test(st) && namesIt(st)) && stepsAsked.some((st) => CLOSES.test(st) && namesIt(st)));
    if (!again && keys.some((k) => pressed.has(k))) {
      return { ok: true, result: { alreadyPressed: true, note: "already pressed for this request - a second press would undo it" } };
    }
    pressKeys = keys;
  }
  forgetInventory();
  // The panel is told as the action happens.
  const acting = toolCall && toolCall.label ? `${friendlyToolName(toolCall.name)} "${String(toolCall.label).slice(0, 40)}"` : friendlyToolName(toolCall && toolCall.name);
  if (activeAsk) tellPanel({ type: "agentProgress", text: `carrying it out: ${acting}` });
  const before = await invokeOnActiveTab("pageSignature", []).catch(() => ({ ok: false }));
  // The name goes with the address, so the page refuses to press something
  // else that moved into its place.
  if (toolCall && toolCall.label && /^page(?:Click|Check)$/.test(toolCall.name) && !(toolCall.args || {}).expect) {
    toolCall = { ...toolCall, args: { ...toolCall.args, expect: String(toolCall.label).replace(/\s*\([^()]*\)\s*$/, "") } };
  }
  let result = await executeToolCall(routeGlobal, toolCall);
  // Found again by name when its address went stale: exactly one of that name,
  // or the failure stands.
  if (result.ok === false && toolCall && toolCall.label && /not found|no such control/i.test(String(result.error || ""))) {
    const want = pressNameKey(toolCall.label);
    const now = want ? await invokeOnActiveTab("inventory", [{}]).catch(() => null) : null;
    const same = ((now && now.ok && now.result && now.result.controls) || [])
      .filter((c) => !c.hidden && !c.disabled && pressNameKey(c.label) === want);
    if (same.length === 1 && same[0].selector !== (toolCall.args || {}).selector) {
      debugLog(`[verify] "${toolCall.label}" found again by name`);
      result = await executeToolCall(routeGlobal, { ...toolCall, args: { ...toolCall.args, selector: same[0].selector } });
    }
  }
  if (!before.ok || result.ok === false) return result;
  const waitFrom = Date.now();
  if (activeAsk) tellPanel({ type: "agentProgress", text: `done: ${acting} - waiting for the page to catch up` });

  // A navigation the press started is waited for before reading.
  await waitForPageLoad();

  // Actions are usually asynchronous, so the page is let settle, capped at
  // twenty seconds.
  const settleT = Date.now();
  const settled = await Promise.race([
    invokeOnActiveTab("settle", []).catch(() => ({ ok: false })),
    new Promise((r) => setTimeout(() => r({ ok: false, capped: true }), 20000)),
  ]);
  const sigT = Date.now();
  const after = await invokeOnActiveTab("pageSignature", []).catch(() => ({ ok: false }));
  pageWaitTotal += Date.now() - waitFrom;
  if (activeAsk) tellPanel({ type: "agentProgress", text: `done: ${acting} - the page has caught up, reading it` });
  debugLog(`[verify] ${toolCall && toolCall.name}: settle ${sigT - settleT}ms${settled.capped ? " (capped)" : ""}, signature ${Date.now() - sigT}ms`);
  if (!after.ok) return result;

  const diff = await invokeOnActiveTab("signatureDiff", [before.result, after.result]).catch(() => ({ ok: false }));
  if (!diff.ok) return result;

  if (diff.result.changed) forgetPageTools();
  // Navigated: everything cached is dropped here, once.
  if (diff.result.navigated) {
    await waitForPageLoad();
    forgetPageTools();
    forgetInventory();
    forgetMeaning();
  }
  if (pressKeys && result.ok !== false && activeAsk) pressKeys.forEach((k) => activeAsk.pressed.add(k));
  return {
    ...result,
    verified: {
      changed: diff.result.changed,
      changeCount: diff.result.changeCount,
      changes: diff.result.changes,
      navigated: diff.result.navigated,
      viewChanged: diff.result.viewChanged,
      waitedMs: settled.ok ? settled.result.waitedMs : undefined,
    },
  };
}

// A tool's name is for the model; a person reading the result wants English.
function friendlyToolName(name) {
  return String(name || "")
    .replace(/^(usgs|site|noaa|fcp|page)/, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase().trim();
}

// A value change is the substance; booleans flipping are usually panels and
// menus.
function rankedChanges(verified) {
  const changes = (verified && verified.changes) || [];
  const substantive = changes.filter((c) => c.was !== undefined && c.now !== undefined
    && typeof c.was !== "boolean" && typeof c.now !== "boolean");
  return (substantive.length ? substantive : changes).slice(0, 4);
}

// A label, or the tag, names what moved.
function nameOfChange(change) {
  if (change.label) return change.label;
  const selector = String(change.selector || "");
  const tail = selector.split(">").pop().trim();
  return tail.split(/[.:#[]/)[0] || tail.slice(0, 30) || "a control";
}

// Turns the diff into something worth reading, rather than a selector dump.
function describeVerification(verified, toolCall) {
  if (!verified) return undefined;
  const top = rankedChanges(verified)[0];
  if (top && top.was !== undefined && top.now !== undefined) {
    return { tone: "ok", text: `${nameOfChange(top)}: ${top.was} -> ${top.now}` };
  }
  // A fragment change is a map view change.
  if (verified.viewChanged) return { tone: "ok", text: "the map view updated" };
  if (verified.navigated) {
    return { tone: "ok", text: `moved to ${verified.navigated.to.replace(/^https?:\/\//, "").split("?")[0].slice(0, 50)}` };
  }
  if (!verified.changed) {
    // Said when nothing changed, with the tools that need a panel opened first.
    return {
      tone: "alert",
      text: `${toolCall.name} ran but nothing on the page changed - it may need a panel opened first, or the control may not apply here`,
    };
  }
  return { tone: "ok", text: `${verified.changeCount} thing${verified.changeCount === 1 ? "" : "s"} on the page changed` };
}

// GENERIC's tools are on every route, since its bundle is injected beside
// every named manifest.
function toolsFor(routeGlobal) {
  const named = TOOL_DEFS[routeGlobal] || [];
  const generic = routeGlobal === "GENERIC" ? [] : (TOOL_DEFS.GENERIC || []);
  return [...named, ...generic, ...DATA_TOOLS];
}

function findToolDef(route, name) {
  return toolsFor(route).find((d) => d.name === name);
}

// Runs a tool call: finds the manifest function behind the tool name,
// reorders the named arguments into the positional array, and invokes it.
async function executeToolCall(routeGlobal, toolCall) {
  if (askCancelled()) return { ok: false, error: "cancelled" };
  const def = findToolDef(routeGlobal, toolCall.name);
  // Not in TOOL_DEFS: a tool derived from the page's own controls.
  if (!def) {
    const viaPage = await invokeOnActiveTab("pageToolCall", [toolCall.name, toolCall.args || {}])
      .catch((err) => ({ ok: false, error: String((err && err.message) || err) }));
    if (viaPage.ok) return { ...viaPage, calledOn: "page tool" };
    // Not "the model picked": these planners are deterministic.
    throw new Error(`no tool named "${toolCall.name}" is available on this page${viaPage.error ? ` (${viaPage.error})` : ""}`);
  }
  // A data tool answers from an API and never touches the page.
  if (def.run) {
    return { ok: true, result: await def.run(toolCall.args || {}), calledOn: "DATA" };
  }
  const args = def.argOrder.map((key) => toolCall.args[key]);
  return invokeOnActiveTab(def.fn, args);
}

// The page's inventory as context for the model, so it never guesses a
// selector.
function formatInventoryContext({ url, controlCount, patternCount, controls }, { maxControls = 40 } = {}) {
  const ranked = [...controls].sort((a, b) =>
    a.confidence === b.confidence ? 0 : a.confidence === "high" ? -1 : 1);
  const shown = ranked.slice(0, maxControls);
  const omitted = controls.length - shown.length;
  const lines = shown.map((c, i) => {
    const opts = c.options ? ` options=[${c.options.map((o) => o.text || o.value).slice(0, 12).join(", ")}]` : "";
    const count = c.count > 1 ? ` (x${c.count})` : "";
    return `${i + 1}. [${c.confidence}] ${c.kind}${c.type ? ":" + c.type : ""} "${c.label}" selector="${c.selector}"${opts}${count}`;
  });
  return [
    `Page: ${url}`,
    `${controlCount} controls found, ${patternCount} distinct patterns` +
      (omitted > 0 ? `, showing top ${shown.length} (${omitted} lower-priority omitted)` : "") + ".",
    ...lines,
  ].join("\n");
}

async function buildGenericContext() {
  const inv = await invokeOnActiveTab("inventory", []);
  if (!inv.ok) return null; // don't fail the whole ask over a failed inventory call
  return formatInventoryContext(inv.result);
}

// ENV_VOCAB's synonyms as a preamble, computed once.
function envVocabPreamble() {
  if (typeof ENV_VOCAB === "undefined") return null;
  const paramLines = Object.entries(ENV_VOCAB.parameters).map(([c, syn]) => `${c}: ${syn.join(", ")}`);
  const durLines = Object.entries(ENV_VOCAB.durations).map(([iso, ph]) => `${iso}: ${ph.join(", ")}`);
  return ["Domain vocabulary (synonyms -> canonical concept/code):",
    "Parameters:", ...paramLines, "Durations:", ...durLines].join("\n");
}
const ENV_VOCAB_CONTEXT = envVocabPreamble();

// Context for the model: ENV_VOCAB, plus the page's own tools (named from its
// labels, enums from its options) and the manifest's verified tools. The
// generic selector primitives are left out: models choose between names well
// and build selectors badly.
/* ---------------------------------------------------------------------------
 * One list, one picker: the page's derived controls, the read and compute
 * tools, the route's verified tools and the agency lookups, ranked together
 * and picked once. Runs ahead of the older cascade and stands aside unless it
 * has a clear winner.
 */
// A site's state from its own address (cdec.water.ca.gov is California), only
// to narrow when no state was named, and always said.
function stateFromSite(url, title) {
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch (e) { return null; }

  // ca.gov, state.mn.us, dnr.wi.gov
  const suffix = host.match(/\.([a-z]{2})\.(gov|us)$/);
  if (suffix && STATE_BBOX[suffix[1]]) return { code: suffix[1], from: `${suffix[1]}.${suffix[2]}` };

  // waterdatafortexas.org, michigan.gov
  const hay = `${host} ${String(title || "").toLowerCase()}`;
  const named = findStateInText(hay.replace(/[^a-z ]+/g, " "));
  if (named && named.code) return { code: named.code, from: named.name || named.code };
  return null;
}

// Derived tools cached per page for a few seconds and dropped on any action.
const TOOLS_CACHE = new Map();
const TOOLS_TTL_MS = 8000;

// One read of the page per request, shared by every path, and dropped when
// the page is acted on and at the start of each request.
let pageRead = null;
function forgetInventory() { pageRead = null; forgetMeaning(); }
async function readInventory() {
  if (pageRead) return pageRead;
  // A read that failed at once is retried next time; one that failed slowly is
  // kept, so its timeout is not waited out again.
  const startedAt = Date.now();
  const read = await invokeOnActiveTab("inventory", [{ includeHidden: true }])
    .catch(() => ({ ok: false }));
  if ((read && read.ok) || Date.now() - startedAt > 3000) pageRead = read;
  return read;
}

function forgetPageTools(tabId) {
  forgetInventory();
  if (tabId === undefined) TOOLS_CACHE.clear();
  else TOOLS_CACHE.delete(tabId);
}

// A control behind a closed panel: open the panel first and re-read.
async function revealFirst(c) {
  if (!c || !c.hidden || !c.revealedBy) return;
  await invokeOnActiveTab("openDisclosure", [c.revealedBy]).catch(() => null);
  forgetPageTools();
}

async function cachedPageTools(tabId, url) {
  const hit = TOOLS_CACHE.get(tabId);
  if (hit && hit.url === url && Date.now() - hit.at < TOOLS_TTL_MS) return hit.tools;
  const got = await invokeOnActiveTab("pageTools", [{}]).catch(() => ({ ok: false }));
  const tools = (got.ok && got.result && got.result.tools) || [];
  TOOLS_CACHE.set(tabId, { url, at: Date.now(), tools });
  return tools;
}

async function unifiedTools(routeGlobal, instruction, { acting = false } = {}) {
  const fromPage = await agentTools(routeGlobal, instruction, { max: 40 });
  // An instruction is never answered by a lookup.
  const data = acting ? [] : DATA_TOOLS.map((d) => ({
    name: d.name, description: d.description, parameters: d.parameters, kind: "data",
  }));

  // A question is never answered by a press alone: click, choose, toggle and
  // type act; read, list and compute report.
  const acts = /^(click|choose|toggle|type|search)[A-Z]/;
  // A command does not end in a read ("road" is one letter from "read").
  const asksToRead = /\b(read|list|tell|say|says|summar\w+)\b/i.test(instruction);
  const fromThisPage = fromPage.all
    .map((t) => ({ ...t, kind: t.kind || "page" }))
    .filter((t) => acting || !acts.test(t.name))
    .filter((t) => !acting || asksToRead || !/^(?:read|list|page(?:Read|List))(?:[A-Z]|$)/.test(t.name));

  return [...fromThisPage, ...data];
}

// A pick worth acting on is clearly ahead. namedCoverage: how much of the
// request a tool covers by its own name, not by words poured into a free-text
// argument or its description.
function namedCoverage(nameish, words) {
  const text = String(nameish || "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  if (!text) return 0;
  return words.filter((w) => w.length > 2 && !verbFamily(w) && !CONTROL_VERB.test(w)
    && wordMatchesText(w, text)).length;
}

function confidentPick(tools, instruction) {
  const words = meaningfulWords(instruction);
  if (!words.length) return null;
  const asksForMaths = !!aggregateWanted(instruction);
  const asksToRead = /\b(read|say|says|what.s on|contents?|summar\w+)\b/i.test(instruction);
  const scored = tools
    .map((t) => {
      let score = scoreManifestTool(t, words, instruction);
      if (asksForMaths && t.name === "pageCompute") score += 12;
      if (asksToRead && /^(read|list)[A-Z]/.test(t.name)) {
        const named = words.some((w) => w.length > 3 && wordMatchesText(w, t.name.toLowerCase()));
        score += named ? 12 : (t.name === "readThisPage" ? 10 : 0);
      }
      return { t, score };
    })
    .sort((a, b) => b.score - a.score);
  const [best, next] = scored;
  if (!best || best.score < 6) return null;
  if (next && best.score - next.score < 2) return null;

  // Something other than the verb must match.
  const subject = words.filter((w) => !verbFamily(w) && !CONTROL_VERB.test(w));
  const vocab = toolVocabulary(best.t);
  const args = argsForTool(best.t, instruction, words);
  if (args === null) return null;

  const hits = subject.filter((w) =>
    wordMatchesText(w, vocab.fromName) || wordMatchesText(w, vocab.description)
    || vocab.enums.some((e) => wordMatchesText(w, String(e).toLowerCase())));
  if (subject.length && !hits.length) return null;

  // And nothing important may be dropped; a word carried into an argument
  // (pageCompute's subject) is not dropped.
  const inArgs = JSON.stringify(args || {}).toLowerCase();
  const dropped = subject.filter((w) => !hits.includes(w) && !wordMatchesText(w, inArgs));

  // Good enough means most of what was asked for, or most of what the tool is
  // called ("click on wildcat creek new london" names all of Wildcat Creek).
  const nameWords = vocab.fromName.split(/\s+/).filter((w) => w.length > 2 && !verbFamily(w));
  const nameCovered = nameWords.filter((w) => subject.some((q) => wordMatchesText(q, w))).length;
  const mostOfTheAsk = hits.length > dropped.length;
  const mostOfTheName = nameWords.length > 0 && nameCovered >= Math.ceil(nameWords.length * 0.6);
  if (dropped.length && !mostOfTheAsk && !mostOfTheName) return null;
  return { tool: best.t, args, score: best.score, runnerUp: next ? next.t.name : null };
}

async function agentTools(routeGlobal, instruction = "", { max = 24 } = {}) {
  // The data lookups are left out, but pageCompute (page arithmetic) stays in.
  const dataNames = new Set(DATA_TOOLS.map((d) => d.name));
  const verified = (TOOL_DEFS[routeGlobal] || [])
    .filter((d) => !dataNames.has(d.name) && !needsRealSelector(d));
  const [tab] = await askTabQuery().catch(() => [null]);
  const pageTools = tab && tab.id
    ? await cachedPageTools(tab.id, tab.url)
    : (((await invokeOnActiveTab("pageTools", [{}]).catch(() => ({ ok: false }))).result) || {}).tools || [];
  const combined = [
    ...verified.map((d) => ({ name: d.name, description: d.description, parameters: d.parameters })),
    ...pageTools.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema })),
  ];

  // Tool choice degrades as the list grows: rank by the scorer and keep the top
  // few, plus the readers.
  const words = meaningfulWords(instruction);
  // The readers compete on merit and are appended only if they missed the cut,
  // so they are reachable without being listed first (small models favour the
  // first entry).
  const always = new Set(["readThisPage", "listPageControls", "listPageDataRequests"]);
  // A calculation question wants the tool that calculates.
  const asksForMaths = !!aggregateWanted(instruction);
  // A request to look at the page wants a reader.
  const asksToRead = /\b(read|say|says|show(ing)?|what.s on|contents?|summar\w+)\b/i.test(instruction);
  const bonus = (t) => {
    if (asksForMaths && t.name === "pageCompute") return 12;
    // The read bonus goes to the reader the question is about.
    if (asksToRead && /^(read|list)[A-Z]/.test(t.name)) {
      const named = meaningfulWords(instruction)
        .some((w) => w.length > 3 && wordMatchesText(w, t.name.toLowerCase()));
      return named ? 12 : (t.name === "readThisPage" ? 10 : 0);
    }
    // "Search for X" wants the box that takes text, not a link named Search.
    if (/\b(search|find|look ?up)\b/i.test(instruction)
      && ((t.parameters || {}).properties || {}).text) return 8;
    return 0;
  };
  const ranked = words.length
    ? combined
        .map((t) => ({ t, score: scoreManifestTool(t, words, instruction) + bonus(t) }))
        .sort((a, b) => b.score - a.score)
        .map((x) => x.t)
    : combined;

  // Readers stay reachable even when they did not rank.
  const head = ranked.slice(0, max);
  const missing = combined.filter((t) => always.has(t.name) && !head.includes(t));
  return {
    verified, page: pageTools,
    all: [...head.slice(0, Math.max(1, max - missing.length)), ...missing],
    considered: combined.length,
  };
}

async function buildContext(routeGlobal) {
  const parts = [];
  if (ENV_VOCAB_CONTEXT) parts.push(ENV_VOCAB_CONTEXT);
  if (routeGlobal === "GENERIC") {
    const generic = await buildGenericContext();
    if (generic) parts.push(generic);
  }
  return parts.length ? parts.join("\n\n") : null;
}

const OFFSCREEN_URL = "offscreen/offscreen.html";
let creatingOffscreen = null; // avoids racing two createDocument calls at once

async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  if (existing.length > 0) return;

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }
  creatingOffscreen = chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ["WORKERS"], // closest existing justification; WebLLM does its
    // WebLLM works through WebGPU and a Worker; Chrome's offscreen reasons have
    // no WebGPU value, so WORKERS is the usual stand-in.
    justification: "Run the WebLLM model, which needs WebGPU, unavailable in a service worker.",
  });
  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

// The local model is on unless switched off.
async function isLocalModelEnabled() {
  const { localModelEnabled } = await chrome.storage.local.get("localModelEnabled");
  return localModelEnabled !== false;
}

// warmModel: loads the model in the offscreen document ahead of an ask, when
// the panel requests it. Never on browser start: the hidden document would
// hold gigabytes all day.
async function warmModel() {
  if (!(await isLocalModelEnabled())) return; // no download, no GPU, until asked for
  // Not while the panel is open: it hosts the model, and two copies would
  // share one GPU.
  if (await panelIsOpen()) return;
  try {
    await ensureOffscreenDocument();
    chrome.runtime.sendMessage({ target: "offscreen", type: "llmWarm" });
  } catch (e) { /* best effort - a real llmPing later will surface any real error */ }
}

// Download progress on the toolbar badge, the one surface always visible.
// Guarded: a badge error must never stop a model loading.
function showLoadingBadge(text) {
  try {
    if (!(chrome.action && chrome.action.setBadgeText)) return;
    chrome.action.setBadgeText({ text: String(text || "").slice(0, 4) });
    if (chrome.action.setBadgeBackgroundColor) {
      chrome.action.setBadgeBackgroundColor({ color: "#1f6feb" });
    }
  } catch (e) { /* the model matters more than the badge */ }
}
function setActionTitle(text) {
  try {
    if (chrome.action && chrome.action.setTitle) chrome.action.setTitle({ title: String(text).slice(0, 200) });
  } catch (e) { /* as above */ }
}

let badgeClearAt = null;
if (chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== "llmProgress") return;
    const text = String(msg.text || "");
    // The percentage from WebLLM's progress text.
    const pct = text.match(/(\d{1,3})\s*%/);
    if (pct) {
      showLoadingBadge(`${pct[1]}%`);
      setActionTitle(`web-controls - loading the local model, ${pct[1]}% done`);
    } else if (/finish|ready|completed loading/i.test(text)) {
      showLoadingBadge("");
      setActionTitle("web-controls - ask about this page");
    } else {
      showLoadingBadge("...");
      setActionTitle(`web-controls - ${text.slice(0, 120)}`);
    }
    // A stalled download does not leave a stale figure.
    if (badgeClearAt) clearTimeout(badgeClearAt);
    badgeClearAt = setTimeout(() => {
      modelStatus({ maxAgeMs: 0 }).then((st) => {
        if (st && st.ready) {
          showLoadingBadge("");
          setActionTitle("web-controls - ask about this page");
        }
      }).catch(() => {});
    }, 20000);
  });
}

// Chrome stops an idle MV3 service worker even mid-wait on a slow model
// call, so a trivial API is pinged while the call is pending.
function keepAlive() {
  const id = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  return () => clearInterval(id);
}

// Progress for the panel if it is open; with it shut the send fails quietly.
function tellPanel(message) {
  try { Promise.resolve(chrome.runtime.sendMessage(message)).catch(() => {}); }
  catch (e) { /* nobody listening */ }
}

/* ---------------------------------------------------------------------------
 * Ask history: results are written to storage as they complete, and the panel
 * renders from there, so an answer arriving while it is closed is waiting
 * when it reopens. An ask is recorded as running before its work starts.
 */
const HISTORY_KEY = "askHistory";
// Sixty, so a whole bench run fits.
const HISTORY_LIMIT = 60;

// An entry still marked running from before a worker restart is closed.
// Every write goes through one queue, since callers do not wait for each
// other.
let historyQueue = Promise.resolve();
function withHistory(fn) {
  const p = historyQueue.then(fn);
  historyQueue = p.catch(() => {});
  return p;
}

function closeInterruptedAsks() {
  return withHistory(async () => {
    try {
      const h = await readHistory();
      let changed = false;
      for (const e of h) {
        if (e.status !== "running") continue;
        e.status = "error";
        e.plannedBy = "interrupted";
        e.error = "interrupted";
        e.display = { title: "Interrupted", subtitle: "it stopped before finishing - ask again", stats: [], rows: [], source: "this page" };
        changed = true;
      }
      if (changed) await chrome.storage.local.set({ [HISTORY_KEY]: h });
    } catch (e) { /* history is a convenience */ }
  });
}
closeInterruptedAsks();

async function readHistory() {
  const got = await chrome.storage.local.get(HISTORY_KEY);
  return Array.isArray(got[HISTORY_KEY]) ? got[HISTORY_KEY] : [];
}

// Only the presentation and a short summary are kept, within storage quota.
function historyEntry(id, instruction, patch) {
  // Fields are listed, not spread, so raw payloads stay out.
  return {
    id, instruction, at: new Date().toISOString(),
    status: patch.status,
    plannedBy: patch.plannedBy,
    error: patch.error,
    hint: patch.hint,
    display: patch.display ? JSON.parse(JSON.stringify(patch.display)) : undefined,
  };
}

function recordAsk(id, instruction, patch) {
  return withHistory(async () => {
    try {
      const history = await readHistory();
      const existing = history.findIndex((h) => h.id === id);
      const entry = historyEntry(id, instruction, patch);
      if (existing !== -1) entry.at = history[existing].at; // keep when it was asked
      if (existing !== -1) history[existing] = entry;
      else history.push(entry);
      while (history.length > HISTORY_LIMIT) history.shift();
      await chrome.storage.local.set({ [HISTORY_KEY]: history });
    } catch (e) {
      // History is a convenience; never let it break the answer itself.
      console.log("[history] could not record:", String((e && e.message) || e));
    }
  });
}

/* ---------------------------------------------------------------------------
 * "What can I do here?" A plain function, since a service worker never
 * receives its own messages.
 */
// diagnose: runs the extension's real calls in order and reports each
// result. Never throws.
async function runDiagnostics() {
  const steps = [];
  // Three outcomes, not two: an optional feature missing is not a fault. Lines
  // are long enough to keep the advice at their end.
  const DIAG_LINE = 160;
  const step = async (name, fn, { optional = false } = {}) => {
    const t0 = Date.now();
    try {
      const value = await fn();
      steps.push({ name, state: "ok", value: String(value).slice(0, DIAG_LINE), ms: Date.now() - t0 });
    } catch (err) {
      steps.push({ name, state: optional ? "n/a" : "failed",
        value: String((err && err.message) || err).slice(0, DIAG_LINE), ms: Date.now() - t0 });
    }
  };

  // Nothing above the steps may throw, or the diagnostic fails to diagnose.
  const mf = (() => { try { return chrome.runtime.getManifest(); } catch (e) { return { version: "unknown" }; } })();
  const [tab] = await askTabQuery().catch(() => [null]);
  const url = (tab && tab.url) || "";

  await step("extension version", () => mf.version);
  await step("browser", () => ((typeof navigator !== "undefined" && navigator.userAgent) || "")
    .match(/Edg\/[\d.]+|Chrome\/[\d.]+/) || "unknown");
  await step("timezone", () => Intl.DateTimeFormat().resolvedOptions().timeZone);
  await step("this tab", () => url || "no URL - is a normal http/https page open?");
  await step("route", () => routeFor(url).global);
  await step("permission for this origin", async () => {
    const pattern = originPatternFor(url);
    if (!pattern) throw new Error("not an http(s) page, so nothing can run here");
    const ok = await chrome.permissions.contains({ origins: [pattern] });
    if (!ok) throw new Error(`not granted - click "Enable on this site"`);
    return pattern;
  });
  await step("page bundle reachable", async () => {
    const r = await invokeOnActiveTab("pageSignature", []);
    if (!r.ok) throw new Error(r.error || "the page did not answer");
    return "bridge answered";
  });
  await step("inventory", async () => {
    const r = await invokeOnActiveTab("inventory", []);
    if (!r.ok) throw new Error(r.error || "inventory failed");
    return `${r.result.controlCount} controls, ${r.result.patternCount} patterns`;
  });
  await step("read page", async () => {
    const r = await invokeOnActiveTab("readPage", []);
    if (!r.ok) throw new Error(r.error || "readPage failed");
    const d = r.result;
    return `${(d.tables || []).length} tables, ${(d.labelledNumbers || []).length} numbers`;
  });
  await step("WebMCP", async () => {
    // Publishing is parked, so no tool count is reported for it.
    if (!PUBLISH_WEBMCP) {
      const r = await invokeOnActiveTab("mcpTools", []).catch(() => ({ ok: false }));
      const theirs = ((r.ok && r.result && r.result.tools) || [])
        .filter((t) => t.declaredBy === "page").length;
      return `publishing parked · this site declares ${theirs}`;
    }
    const r = await invokeOnActiveTab("mcpTools", []);
    if (!r.ok) throw new Error(r.error || "could not check");
    if (!r.result.available) throw new Error("no modelContext API in this browser (expected outside Edge 147+)");
    return `${r.result.tools.length} tools · ${r.result.readFrom || "none readable"}`;
  }, { optional: true });
  // The planner itself.
  await step("local model", async () => {
    const st = await modelStatus({ maxAgeMs: 0 });
    if (!st) return "not answering - the offscreen document may not be up yet";
    if (!st.hasGpu) throw new Error("no WebGPU on this machine, so the model cannot run at all");
    if (st.ready) return `ready · ${st.model || "loaded"}`;
    if (st.loading) return `still loading · ${st.progress || "no progress reported yet"}`;
    return "not started - it loads on first use, or when this panel is opened";
  }, { optional: true });
  // The GPU adapter, and the model's speed on a tiny prompt, which tells a
  // slow machine from a long prompt.
  await step("model speed", async () => {
    const st = await modelStatus({ maxAgeMs: 0 });
    if (!st || !st.ready) return "not loaded yet - load it and run this again";
    // Measured where the model runs (the panel when open).
    const bench = async () => {
      if (await panelIsOpen()) {
        const said = await chrome.runtime.sendMessage({ target: "panel", type: "panelBench",
          model: st.model || WC_DEFAULT_MODEL }).catch(() => null);
        if (said) return said;
      }
      await ensureOffscreenDocument();
      return await chrome.runtime.sendMessage({ target: "offscreen", type: "llmBench" })
        .catch(() => null);
    };
    // Twice, and the second counts: the first pays for shader compilation.
    let r = await bench();
    if (r && r.ok) {
      const again = await bench();
      if (again && again.ok) r = again;
    }
    if (!r) throw new Error("nothing answered the benchmark");
    if (!r.ok) throw new Error(r.error || "the benchmark did not finish");
    const decode = r.decodePerS ? `${r.decodePerS.toFixed(1)} tokens/s` : "unmeasured";
    const first = r.firstTokenS != null ? `${r.firstTokenS.toFixed(1)}s to first token` : null;
    // Judged on decode rate, not total time, which includes warm-up.
    const TOO_SLOW = 3;
    if (r.decodePerS != null && r.decodePerS < TOO_SLOW) {
      // Suggests a smaller model only where one exists.
      const now = st.model || WC_DEFAULT_MODEL;
      const smaller = (globalThis.WC_MODELS || [])
        .filter((m) => m.vramMB < (globalThis.WC_MODEL_VRAM(now) || Infinity))
        .sort((a, b) => b.vramMB - a.vramMB)[0];
      throw new Error(`${decode} - too slow to work with`
        + (smaller ? `; try a smaller one, say "use ${smaller.aliases[0]}"`
          : "; this is already the smallest, so the graphics card is the limit"));
    }
    return [decode, first, `${(r.ms / 1000).toFixed(1)}s for twelve tokens`,
      r.where ? `in ${r.where}` : null].filter(Boolean).join(" \u00b7 ");
  }, { optional: true });

  await step("graphics card", async () => {
    const st = await modelStatus({ maxAgeMs: 0 });
    const gpu = st && st.gpu;
    if (!gpu) return "not reported yet - ask once and check again";
    if (!gpu.ok) throw new Error(gpu.why || "no usable WebGPU adapter");
    if (gpu.software) {
      throw new Error(
        `Chrome is using a software renderer${gpu.describedAs ? ` (${gpu.describedAs})` : ""}`
        + " - every model will be about ten times slower than on the graphics card."
        + " Check chrome://gpu and that hardware acceleration is enabled in Chrome's settings");
    }
    // WebLLM falls back to a 128 MB storage binding where 1 GB is unavailable,
    // making each matrix multiply eight times as many dispatches.
    if (gpu.maxStorageMB != null && gpu.maxStorageMB < 1024) {
      // Ninety characters, and the flag is the part that has to survive.
      throw new Error(`storage binding ${gpu.maxStorageMB}MB, WebLLM wants 1024MB`
        + " - try chrome://flags/#enable-unsafe-webgpu");
    }
    // An Intel build of Chrome on an Apple GPU runs every model twenty to thirty
    // times slower; the user agent cannot tell.
    if (gpu.arch === "x86" && /apple/i.test(String(gpu.describedAs || ""))) {
      throw new Error("an Intel build of Chrome on an Apple GPU, so it is running"
        + " translated and every model will be tens of times slower."
        + " Install the Apple Silicon (arm64) build of Chrome");
    }
    // Memory is reported, not judged: Chrome caps it at 8 GB, so the speed line
    // is what settles whether the model is usable.
    return [gpu.describedAs || "hardware adapter",
      gpu.maxBufferMB ? `buffer ${gpu.maxBufferMB}MB` : null,
      gpu.maxStorageMB ? `storage ${gpu.maxStorageMB}MB` : null,
      gpu.deviceMemoryGB ? `~${gpu.deviceMemoryGB}GB RAM` : null,
      gpu.cores ? `${gpu.cores} cores` : null,
      gpu.arch ? `${gpu.arch} build` : null]
      .filter(Boolean).join(" · ");
  }, { optional: true });
  // Which model was chosen, beside which is loaded.
  await step("model chosen", async () => {
    const { llmModelId } = await chrome.storage.local.get("llmModelId");
    // Named from the registry.
    if (!llmModelId) return `none set - using the default, ${modelName(WC_DEFAULT_MODEL)}`;
    const st = await modelStatus({ maxAgeMs: 0 });
    // A mismatch only against a model actually running.
    const running = st && (st.ready || st.loading) ? st.model : null;
    if (running && running !== llmModelId) {
      throw new Error(`${modelName(llmModelId)} was chosen but ${modelName(running)} is`
        + ` ${st.loading ? "loading" : "loaded"} - say "use ${shortNameFor(llmModelId)}" again`);
    }
    return `${modelName(llmModelId)}${running ? " · loaded"
      : st && st.loading ? " · loading" : " · loads on next use"}`;
  }, { optional: true });
  // Whether the chosen model can run on this machine. It reports and never
  // switches models.
  await step("model fits this machine", async () => {
    const st = await modelStatus({ maxAgeMs: 0 });
    const gpu = st && st.gpu;
    if (!gpu || gpu.ok === false) return "n/a - nothing known about the graphics card";
    const chosen = await chrome.storage.local.get("llmModelId")
      .then((g) => g.llmModelId).catch(() => null);
    const id = (chosen && WC_MODEL_IDS.includes(chosen)) ? chosen : WC_DEFAULT_MODEL;
    const verdict = globalThis.WC_MODEL_FITS(id, gpu);
    if (verdict.fits) return `${modelName(id)} fits`;
    const best = globalThis.WC_BIGGEST_THAT_FITS(gpu);
    throw new Error(`${modelName(id)} does not fit: ${verdict.why}.`
      + (best && best.id !== id
        ? ` ${best.name} is the largest that does - say "use ${best.aliases[0]}"` : ""));
  }, { optional: true });
  /* Whether the prompt is narrowed by the shortlist, which decides what a turn
   * costs.
   */
  await step("shortlist", async () => {
    if (embedderIsOut()) {
      throw new Error("the embedder is not loading, so every prompt carries the whole"
        + " control list - which is most of what a turn costs. Reload to retry it");
    }
    const inv = await invokeOnActiveTab("inventory", [{ includeHidden: true }]).catch(() => ({ ok: false }));
    const controls = inv.ok ? controlsForModel(inv.result) : [];
    if (controls.length <= 18) return `not needed - ${controls.length} controls on this page`;
    // Reported, never provoked: loading the embedder here would cause the
    // slowness it measures.
    if (!meaningCache.vectors) {
      return `${controls.length} controls, no shortlist yet - the whole list goes to the model`
        + " until the embedder has loaded once, which is most of what a turn costs";
    }
    return `narrowing ${controls.length} controls to the closest few`;
  }, { optional: true });

  await step("agency API", async () => {
    const res = await fetch("https://api.weather.gov/points/44.98,-93.26", { headers: { Accept: "application/geo+json" } });
    if (!res.ok) throw new Error(`NWS returned ${res.status}`);
    return "NWS reachable";
  });

  const failed = steps.filter((x) => x.state === "failed");
  // A failed model check is not "n/a", so the headline never says all is well
  // over a dead model.
  const unusable = steps.filter((x) => x.state === "n/a"
    && /^(model speed|graphics card|local model|model chosen)$/.test(x.name));
  const worst = failed[0] || unusable[0];
  return {
    ok: failed.length === 0 && unusable.length === 0,
    steps,
    display: {
      title: failed.length ? `${failed.length} of ${steps.length} checks failed`
        : unusable.length ? `the model cannot run on this machine`
        : "All checks passed",
      subtitle: worst
        ? `${worst.name} - ${worst.value}`
        : `v${mf.version} · everything this extension needs is working here`,
      stats: [],
      rows: steps.map((x) => ({
        name: x.name, value: x.state,
        meta: `${x.value}${x.ms > 200 ? ` · ${x.ms}ms` : ""}`,
        tone: x.state === "ok" ? "ok" : x.state === "n/a" ? "warn" : "alert",
      })),
      caveat: failed.length ? "copy this card and send it - the first failure is the one to fix" : undefined,
      source: "self-test",
    },
  };
}

/* ---------------------------------------------------------------------------
 * Following the site to the answer: look, move, look again. Linked pages are
 * read with readUrl (same-origin, no navigation), so nothing on screen is
 * disturbed. Bounded: shallow, each page once, and only links whose words
 * overlap the question.
 */
function scoreLink(label, words) {
  const text = String(label || "").toLowerCase();
  if (!text) return 0;
  let score = 0;
  for (const w of words) {
    if (w.length < 3) continue;
    const hit = wordMatchesText(w, text);
    if (hit === "exact") score += 3;
    else if (hit) score += 2;
  }
  // A page listing many of something is a likely route to one of them.
  if (/\b(list|index|all|stations?|gauges?|rivers?|reservoirs?|sites?|data|reports?|forecasts?)\b/.test(text)) score += 1;
  return score;
}

async function followToAnswer(instruction, { wants, agg, place, maxPages = 6, maxDepth = 2 }) {
  const words = meaningfulWords(instruction);
  if (!words.length) return null;

  const answerFrom = (pageData) => {
    if (agg) {
      const subject = words.filter((w) => !AGGREGATE_WORDS.has(w));
      const match = subject.length ? (label) => subject.every((w) => wordMatchesText(w, label)) : null;
      const computed = aggregateOnPage(pageData, { wants, place, agg, match });
      if (computed) return { kind: "calculated", computed };
    }
    if (wants.length) {
      const hits = findOnPage(pageData, { wants, place, day: null });
      if (hits) return { kind: "read", hits };
    }
    return null;
  };

  const seen = new Set();
  const trail = [];
  let fetches = 0;

  const walk = async (links, depth) => {
    if (depth > maxDepth) return null;
    const ranked = links
      .map((l) => ({ l, score: scoreLink(l.label, words) }))
      .filter((x) => x.score >= 3 && !seen.has(x.l.url))
      .sort((a, b) => b.score - a.score)
      .slice(0, depth === 1 ? 4 : 2);

    for (const { l } of ranked) {
      if (fetches >= maxPages) return null;
      seen.add(l.url);
      fetches++;
      const got = await invokeOnActiveTab("readUrl", [l.url]).catch(() => ({ ok: false }));
      if (!got.ok) { trail.push({ label: l.label, url: l.url, ok: false }); continue; }
      const answer = answerFrom(got.result);
      trail.push({ label: l.label, url: l.url, ok: true, answered: !!answer });
      if (answer) return { ...answer, from: l, trail: [...trail] };

      const deeper = (got.result.links || []).length
        ? got.result.links
        : ((await invokeOnActiveTab("pageLinks", [{}]).catch(() => ({ ok: false }))).result || {}).links || [];
      const below = await walk(deeper, depth + 1);
      if (below) return below;
    }
    return null;
  };

  const here = await invokeOnActiveTab("pageLinks", [{}]).catch(() => ({ ok: false }));
  const byLink = here.ok ? await walk(here.result.links || [], 1) : null;
  if (byLink) return byLink;

  // Then the site's own search: a GET form can be fetched without navigating.
  const subject = place || words.filter((w) => !AGGREGATE_WORDS.has(w)).join(" ");
  if (!subject) return null;
  const targets = await invokeOnActiveTab("searchTargets", []).catch(() => ({ ok: false }));
  const found = (targets.ok && targets.result && targets.result.targets) || [];
  if (!found.length) return null;

  const gettable = found.find((t) => t.method === "get");
  if (gettable) {
    const built = await invokeOnActiveTab("searchUrl", [subject, gettable]).catch(() => ({ ok: false }));
    if (built.ok && !seen.has(built.result.url)) {
      seen.add(built.result.url);
      const got = await invokeOnActiveTab("readUrl", [built.result.url]).catch(() => ({ ok: false }));
      if (got.ok) {
        const answer = answerFrom(got.result);
        trail.push({ label: `searched for "${subject}"`, url: built.result.url, ok: true, answered: !!answer });
        if (answer) {
          return { ...answer, from: { label: `search: ${subject}`, url: built.result.url }, trail: [...trail] };
        }
      }
    }
    return null;
  }

  // Only a POST search: not submitted, since that navigates and this is a
  // question, not an instruction.
  return null;
}

// Benchmark cases: reworded asks for controls these sites carry, phrased so
// the words are not the control's. Only cases whose target is on the open page
// run.
const PARAPHRASE_CASES = [
  { target: "gage height",
    asks: ["show me the water level", "how high is the river", "plot the stage",
      "i want the height of the water", "water surface elevation"] },
  { target: "discharge",
    asks: ["how much water is flowing", "show me the flow", "cubic feet per second",
      "streamflow please", "volume of water going past"] },
  { target: "1 year",
    asks: ["show me the last twelve months", "a year of data", "zoom out to annual",
      "the past 365 days", "one year back"] },
  { target: "30 days",
    asks: ["show me the last month", "about four weeks", "a month of readings",
      "the past thirty days", "recent month"] },
  { target: "7 days",
    asks: ["show me the last week", "a week of data", "the past seven days",
      "this week's readings", "one week back"] },
  { target: "revisions",
    asks: ["what has been corrected", "show me edits to the record",
      "changes made to this data", "amended values"] },
  { target: "flood inundation",
    asks: ["where would the water cover", "show the flooded area",
      "which land goes under water", "extent of flooding"] },
  { target: "precipitation estimate",
    asks: ["how much rain fell", "rainfall totals", "show me the rain",
      "estimated rain"] },
  { target: "snow depth",
    asks: ["how deep is the snow", "show me snow on the ground", "snowpack depth"] },
  { target: "related links",
    asks: ["what else is there about this", "other pages for this site",
      "more about this gauge"] },
];

// Benchmark planners choose; neither acts.
// SEARCH_CLAUSE: "search X" on the page's own search box, in a sequence as on
// its own.
const SEARCH_CLAUSE =
  /^\s*(?:please\s+)?(?:search|find|look\s*up|search\s+for)\s+(?:for\s+)?(.+?)\s*$/i;

// Can this clause be done without asking? Resolving only, nothing pressed:
// certain means a search, or words naming exactly one control.
/* What a request excludes ("X rather than Y"), by meaning as well as words,
 * unless the control is also what was asked for.
 */
const RULED_OUT = /\b(?:rather\s+than|instead\s+of|but\s+not|and\s+not|not\s+the)\s+(.+?)(?=[,.;!?]|\s+(?:and|then)\s|$)/i;
function ruledOutBy(goal, target) {
  const m = String(goal || "").match(RULED_OUT);
  if (!m) return null;
  const excluded = m[1].trim();
  const wantedPart = String(goal).replace(m[0], " ");
  const label = String((target && target.label) || "");
  if (!excluded || !label) return null;
  const generic = new Set(["chart"]);
  const minus = (set) => new Set([...set].filter((g) => !generic.has(g)));
  const labelC = minus(conceptsInPhrase(label));
  const outC = minus(conceptsInPhrase(excluded));
  const wantC = minus(conceptsInPhrase(wantedPart));
  const outWords = meaningfulWords(excluded).filter((w) => w.length > 2);
  const hitsOut = [...outC].some((g) => labelC.has(g))
    || outWords.some((w) => wordMatchesText(w, label.toLowerCase()) === "exact");
  if (!hitsOut) return null;
  const alsoWanted = [...wantC].some((g) => labelC.has(g))
    || meaningfulWords(wantedPart).filter((w) => w.length > 3 && !outWords.includes(w))
      .some((w) => wordMatchesText(w, label.toLowerCase()) === "exact" && !CONTROL_VERB.test(w));
  return alsoWanted ? null : excluded;
}

/* The names of things in a request: acronyms, mid-sentence capitals, and
 * words with digits.
 */
function namedTermsIn(text) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i].replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
    if (!w || w === "I") continue;
    const acronym = /^[A-Z]{2,}[0-9]*$/.test(w);
    const digit = /\d/.test(w);
    const capital = i > 0 && /^[A-Z][a-z]/.test(w);
    if (!(acronym || digit || capital)) continue;
    const next = (words[i + 1] || "").replace(/[^A-Za-z0-9]+$/g, "");
    if (capital && /^\d+$/.test(next)) { out.push(`${w} ${next}`); i++; continue; }
    out.push(w);
  }
  return out;
}

/* The one control whose whole name is in the request. Guarded: pressable
 * things only (no regions, lists, boxes or doors), a one-word name only where
 * rare on the page, the most complete name only, and exactly one.
 */
function wholeNameIn(clause, controls) {
  const asked = new Set(meaningfulWords(clause));
  if (!asked.size) return null;
  const labelsHere = (controls || []).map((c) => String(c.label || "").toLowerCase());
  // A door is the thing asked for, unless the request carries a value for the
  // panel behind it.
  const carriesValue = /\d/.test(String(clause));
  // A lone generic word ("menu") names nothing in particular.
  const GENERIC_ONE = /^(?:menu|menus|page|site|home|close|more|back|next|go|submit|ok|cancel|search|map|maps|data|list|view|panel|tab|link|button|here)$/;
  const pressable = (c) => {
    const kind = String(c.kind || "").toLowerCase();
    const type = String(c.type || "").toLowerCase();
    if (c.disabled || (c.opensPanel && carriesValue) || (c.options || []).length) return false;
    if (TEXT_INPUT_KINDS.has(type) || kind === "select" || kind === "textarea") return false;
    if (/^(region|div|span|section|main|nav|header|footer|form|th|td|table|li|ul|img|svg)$/.test(kind)) return false;
    if (c.hidden && !c.revealedBy) return false;
    return true;
  };
  const hits = [];
  // More to do after it: not settled here.
  const MORE_TO_DO = /\b(?:compare|summari[sz]e|explain|describe|tell|calculate|count|report|read|analy[sz]e|find|then|also)\b/i;
  for (const c of controls || []) {
    if (!pressable(c)) continue;
    // Toggles and open tabs are left to the paths that read state.
    if (/^(?:show|hide|expand|collapse|open|close)\b/i.test(String(c.label || "").trim())) continue;
    if (c.expanded === true) continue;
    const words = meaningfulWords(String(c.label || ""));
    if (!words.length || !words.every((w) => asked.has(w))) continue;
    const rest = String(clause).toLowerCase().split(/[^a-z0-9']+/).filter((w) => w && !words.includes(w));
    if (rest.some((w) => MORE_TO_DO.test(w))) continue;
    if (words.length === 1) {
      if (GENERIC_ONE.test(words[0])) continue;
      const wearing = labelsHere.filter((l) => wordMatchesText(words[0], l) === "exact").length;
      if (wearing > 2) continue;
    }
    hits.push({ c, n: words.length });
  }
  if (!hits.length) return null;
  const best = Math.max(...hits.map((h) => h.n));
  const top = hits.filter((h) => h.n === best);
  // The visible one over a hidden namesake.
  const shown = top.filter((h) => !h.c.hidden);
  return top.length === 1 ? top[0].c : shown.length === 1 ? shown[0].c : null;
}

/* The one of several identical buttons whose section the request names
 * ("Show these data types (Peak measurements)"), when the request's verb
 * matches the label's.
 */
function sectionQualifierIn(clause, controls) {
  const asked = new Set(meaningfulWords(clause));
  const verbs = String(clause).toLowerCase().split(/[^a-z]+/).filter((w) => verbFamily(w));
  if (!asked.size || !verbs.length) return null;
  const parsed = (controls || []).map((c) => {
    const m = /^(.*?)\s*\(([^()]{3,60})\)\s*$/.exec(String(c.label || "").trim());
    return m ? { c, generic: m[1].toLowerCase(), section: m[2] } : null;
  }).filter(Boolean);
  const hits = parsed.filter((p) => {
    // Siblings only: a label that merely ends in brackets is not one of a set.
    if (parsed.filter((q) => q.generic === p.generic).length < 2) return false;
    if (p.c.disabled || (p.c.hidden && !p.c.revealedBy)) return false;
    const labelVerb = verbFamily(p.generic.split(/\s+/)[0]);
    if (!labelVerb || !verbs.some((v) => verbFamily(v) === labelVerb)) return false;
    const words = meaningfulWords(p.section);
    if (!words.length || !words.every((w) => asked.has(w))) return false;
    // And nothing else ("on the graph" means a different control).
    const own = new Set([...words, ...meaningfulWords(p.generic)]);
    return [...asked].every((w) => own.has(w) || verbFamily(w));
  });
  return hits.length === 1 ? hits[0] : null;
}

/* The one control offering the span a clause asks for. Never for a question
 * or a condition.
 */
// Not a span: a point to compare against ("last year"), "this week's map",
// or a step through time ("back one day").
const A_STEP_IN_TIME =
  /\b(?:back|backward|backwards|forward|forwards|ahead|earlier|later)\s+(?:by\s+)?(?:a|an|one|1)\s+(?:day|week|month|year|hour)\b|\b(?:a|an|one|1)\s+(?:day|week|month|year|hour)\s+(?:back|backward|backwards|forward|forwards|ahead|earlier|later)\b|\b(?:go|step|move|jump|skip|advance)\s+(?:back\s+|forward\s+|ahead\s+)?(?:to\s+)?(?:the\s+)?(?:previous|next|prior|following)\s+(?:day|week|month|year|hour)\b|\b(?:next|following)\s+day\b/i;
// A request to go back or forward a page, not the word "back" inside one.
const GO_BACK_A_PAGE =
  /^\s*(?:please\s+)?(?:(?:go|take\s+me|navigate|head|get|step|move)\s+)?(?:back|forward)(?:\s+(?:a|one)\s+page)?(?:\s+to\s+(?:the\s+)?(?:previous|last|prior|next)\s+page)?\s*[.!]?\s*$|\b(?:go|take\s+me|navigate|head|return)\s+(?:back\s+)?to\s+(?:the\s+)?(?:previous|last|prior)\s+page\b|\b(?:browser'?s?\s+)?(?:back|forward)\s+button\b/i;
// The browser's back or forward for a request that did not ask to change page.
const backNotAsked = (tool, request) => /^page(?:Back|Forward)$/.test(String(tool))
  && (A_STEP_IN_TIME.test(request) || !GO_BACK_A_PAGE.test(request));
const A_MOMENT_NOT_A_SPAN =
  /\bthis\s+(?:week|month|year)(?:'s|s)?\b|\btoday'?s?\b|\blatest\b|\b(?:from|with|since|against|than|versus|vs\.?|to|as)\s+(?:the\s+)?(?:last|previous|prior)\s+(?:week|month|year)\b|\b(?:a|one|two|\d+)\s+(?:weeks?|months?|years?)\s+ago\b|\bthis\s+time\s+last\b|\bsame\s+(?:span|period|time|window|dates?)\b/i;

/* A control that sets a window of time (a number or past/last and a unit),
 * not one with a period in its name.
 */
function setsATimeWindow(label) {
  const t = String(label || "");
  if (/\b(?:daily|weekly|monthly|yearly|annual|annually|quarterly|seasonal)\b/i.test(t)
    && !/\d/.test(t)) return false;
  return /\d/.test(t) || /\b(?:past|last|previous|prior|one)\s+(?:day|week|month|year)s?\b/i.test(t);
}

// A request names a span only with a unit ("daily" is not one day).
const NAMES_A_UNIT = /\b(?:days?|weeks?|months?|years?|fortnight)\b/i;

function soleSpanControl(clause, controls) {
  const text = String(clause || "");
  if (!NAMES_A_UNIT.test(text)) return null;
  if (IS_CONDITIONAL.test(text) || ASKING_TO_READ.test(text) || /\?\s*$/.test(text)) return null;
  if (A_MOMENT_NOT_A_SPAN.test(text) || A_STEP_IN_TIME.test(text)) return null;
  const days = daysInPhrase(text);
  if (!days) return null;
  const spans = (controls || []).filter((c) => !c.disabled && c.confidence !== "low"
    && !c.opensPanel && setsATimeWindow(c.label)
    && sameSpan(days, daysInPhrase(String(c.label || ""))));
  return spans.length === 1 ? spans[0] : null;
}

/* A ZIP code and the box asking for one; two such boxes are told apart by the
 * request's words, and a tie goes to the model.
 */
function zipBoxFor(text, controls) {
  const zip = (String(text || "").match(/\b(\d{5})(?:-\d{4})?\b/) || [])[1];
  if (!zip) return null;
  const boxes = (controls || []).filter((c) => !c.disabled
    && TEXT_INPUT_KINDS.has(String(c.type || "").toLowerCase()) && /\bzip\b/i.test(String(c.label || "")));
  if (!boxes.length) return null;
  if (boxes.length === 1) return { box: boxes[0], zip };
  const words = meaningfulWords(text).filter((w) => w.length > 3 && !/^\d+$/.test(w));
  const scored = boxes.map((b) => ({ b, n: words.filter((w) =>
    wordMatchesText(w, String(b.label || "").toLowerCase()) === "exact").length + (b.hidden ? 0 : 0.5) }));
  const best = Math.max(...scored.map((x) => x.n));
  const top = scored.filter((x) => x.n === best);
  return top.length === 1 ? { box: top[0].b, zip } : null;
}

async function fillZipAndSend(routeGlobal, box, zip) {
  await revealFirst(box);
  const fromUrl = await currentTabUrl();
  const filled = await runVerified(routeGlobal, { name: "pageFill", args: { selector: box.selector, text: zip } });
  if (!filled || filled.ok === false) return filled || { ok: false, error: "could not type into the box" };
  const sent = await runVerified(routeGlobal, { name: "pageSubmit", args: { selector: box.selector } });
  if (sent && sent.ok !== false) await waitForNavigation(fromUrl, 6000);
  return sent || { ok: false, error: "could not submit the box" };
}

/* The button a step made usable (disabled or hidden before, usable after),
 * pressed as part of the step: when its words are all in the step, or it is
 * the only one that appeared and reads like a confirmation.
 */
const CONFIRMISH = /^\s*(?:select|apply|go|submit|ok|okay|confirm|load|run|next|continue|update|search|proceed|done|get)\b/i;
function usableButtons(inv) {
  return ((inv && inv.ok && inv.result && inv.result.controls) || [])
    .filter((c) => !c.hidden && !c.disabled && c.label
      && (/^(?:button|submit|a|link)$/i.test(String(c.kind || c.tag || "")) || /^submit$/i.test(String(c.type || ""))));
}
async function pressConfirmIfRevealed(routeGlobal, clause, before) {
  if (!before) return null;
  const after = await invokeOnActiveTab("inventory", [{ includeHidden: true }]).catch(() => null);
  const was = new Set(usableButtons(before).map((c) => c.selector));
  // Not a link away.
  const fresh = usableButtons(after).filter((c) => !was.has(c.selector) && !c.elsewhere && !leavesThePage(c));
  debugLog(`[chain] after "${clause}": ${fresh.length} button(s) became usable${fresh.length ? " - " + fresh.map((c) => c.label).slice(0, 4).join(" / ") : ""}`);
  if (!fresh.length) return null;
  const words = new Set(meaningfulWords(clause));
  const named = fresh.filter((c) => { const w = meaningfulWords(c.label); return w.length && w.every((x) => words.has(x)); });
  const pick = named.length === 1 ? named[0]
    : (fresh.length === 1 && CONFIRMISH.test(String(fresh[0].label)) ? fresh[0] : null);
  if (!pick) return null;
  const ran = await runVerified(routeGlobal, { name: "pageClick", args: { selector: pick.selector } });
  forgetPageTools();
  // Refused as a second press of the step's own control: nothing was done.
  if (ran && ran.result && ran.result.alreadyPressed) return null;
  return ran && ran.ok !== false ? pick : null;
}

/* An unnamed pick right after a search ("select the radar") is the result
 * the search turned up: exactly one such control.
 */
const UNNAMED_PICK = /^\s*(?:please\s+)?(?:select|click|choose|pick|open|press|tap|take)\s+(?:on\s+)?(?:the|that|this|its|it)?\s*(?:first\s+|top\s+|matching\s+|found\s+|only\s+)?(?:[a-z]+)?\s*$/i;
async function pickSearchResult(routeGlobal, clause, lastSearch) {
  if (!lastSearch || !lastSearch.words || !/^\s*(?:please\s+)?(?:select|click|choose|pick|open|press|tap|take)\b/i.test(clause)) return null;
  const want = meaningfulWords(lastSearch.words).filter((w) => w.length > 1);
  if (!want.length) return null;
  const inv = await invokeOnActiveTab("inventory", [{}]).catch(() => null);
  const all = (inv && inv.ok && inv.result && inv.result.controls) || [];
  const carries = all.filter((c) => !c.hidden && !c.disabled && c.label
    && !TEXT_INPUT_KINDS.has(String(c.type || c.kind || "").toLowerCase())
    && want.every((w) => wordMatchesText(w, String(c.label).toLowerCase())));
  // A named one too: every word that names something on the page must be on
  // the result.
  let hits = carries;
  // Nothing carries every word ("open the first result"): the results are what
  // the search added, less paging, sorting and search controls; the first in
  // page order is the first result.
  let relaxed = false;
  if (!carries.length && UNNAMED_PICK.test(clause) && lastSearch.before) {
    const was = new Set(lastSearch.before);
    const FURNITURE = /\b(?:search|filters?|sort|order|next|previous|prev|page|clear|reset|results?|show|hide|instructions?|help|sign\s*in|log\s*in|menu|close|skip|back|top)\b|^\s*(?:\d+|first|last|«|»|<|>)\s*$/i;
    const added = all.filter((c) => !c.hidden && !c.disabled && c.label && !was.has(String(c.label).toLowerCase().trim())
      && !TEXT_INPUT_KINDS.has(String(c.type || c.kind || "").toLowerCase())
      && !/^(?:select(?:-one|-multiple)?|checkbox|radio|combobox|listbox)$/i.test(String(c.type || c.kind || ""))
      && !FURNITURE.test(String(c.label)) && !c.elsewhere && String(c.label).trim().length > 3);
    const score = (c) => want.filter((w) => wordMatchesText(w, String(c.label).toLowerCase())).length;
    const best = Math.max(0, ...added.map(score));
    // Results carry some of the words, or are at least a run of links.
    const pool = best > 0 ? added.filter((c) => score(c) === best)
      : added.filter((c) => /^(?:a|link)$/i.test(String(c.kind || c.tag || ""))).length >= 3
        ? added.filter((c) => /^(?:a|link)$/i.test(String(c.kind || c.tag || ""))) : [];
    if (pool.length) { hits = [pool[0]]; relaxed = true; }
  }
  if (!relaxed && !UNNAMED_PICK.test(clause)) {
    const said = meaningfulWords(String(clause).replace(CLAUSE_LEAD, "")).filter((w) => w.length > 2 && !verbFamily(w) && !CONTROL_VERB.test(w));
    // Words no result carries say what kind of thing it is.
    const naming = said.filter((w) => carries.some((c) => wordMatchesText(w, String(c.label).toLowerCase())));
    if (!naming.length) return null;
    hits = carries.filter((c) => naming.every((w) => wordMatchesText(w, String(c.label).toLowerCase())));
  }
  // A row and the button in it are one result; the real control first.
  const byLabel = new Map();
  for (const h of hits) {
    const k = String(h.label).toLowerCase().replace(/\s+/g, " ").trim();
    const real = /^(?:button|submit|a|link|option|menuitem|tab)$/i.test(String(h.kind || h.tag || ""));
    if (!byLabel.has(k) || (real && !byLabel.get(k).real)) byLabel.set(k, { h, real });
  }
  const distinct = [...byLabel.values()].map((x) => x.h);
  debugLog(`[chain] "${clause}" after search "${lastSearch.words}": ${distinct.length} on screen carry it${distinct.length ? " - " + distinct.map((h) => h.label).slice(0, 3).join(" / ") : ""}`);
  if (distinct.length !== 1) return null;
  const ran = await runVerified(routeGlobal, { name: "pageClick", args: { selector: distinct[0].selector } });
  if (!ran || ran.ok === false) return null;
  return { control: distinct[0], ran };
}

/* "Set the year to 2023", "pick the first day listed": a list named by the
 * words before "to" and an option by the words after, without a model. One
 * list and one option, or nothing.
 */
const SET_TO = /^\s*(?:please\s+)?(?:set|switch|change|put|turn|make|adjust|move)?\s*(?:the\s+)?([a-z][a-z0-9\s()?.-]{1,40}?)\s+to\s+(.+?)\s*$/i;
const NTH_OF = /^\s*(?:please\s+)?(?:pick|select|choose|take)\s+(?:the\s+)?(first|last|top|bottom)\s+(?:available\s+|listed\s+)?([a-z][a-z0-9\s()?.-]{1,40}?)(?:\s+(?:listed|available|shown|option|in\s+the\s+list))?\s*$/i;
// A list's name words, verbs included ("Type" and "Name" are lists here).
const LIST_STOP = new Set(["the", "a", "an", "to", "of", "for", "in", "on", "at", "it", "its", "this", "that", "my", "and", "or"]);
const LIST_TYPE = /^(?:select(?:-one|-multiple)?|combobox|listbox)$/i;
const listWords = (s) => String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !LIST_STOP.has(w));
function selectsNamed(all, name) {
  const words = listWords(name);
  if (!words.length) return [];
  return all.filter((c) => !c.disabled && LIST_TYPE.test(String(c.type || c.kind || ""))
    && (c.options || []).length && words.every((w) => wordMatchesText(w, String(c.label || "").toLowerCase())));
}
function placeholderOption(o) {
  return !String(o.value ?? "").trim() || /^\s*(?:-+|select|choose|pick|please|none|--)/i.test(String(o.text || ""));
}
function optionNamed(control, value) {
  const want = String(value || "").toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim();
  if (!want) return null;
  const opts = (control.options || []).filter((o) => !placeholderOption(o));
  const flat = (o) => String(o.text || o.value || "").toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim();
  let hit = opts.filter((o) => flat(o) === want);
  if (!hit.length) hit = opts.filter((o) => { const f = flat(o); return f.startsWith(want + " ") || f.startsWith(want + " (") || new RegExp(`(?:^| )${want.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?: |$)`).test(f); });
  if (!hit.length) {
    const ws = want.split(" ").filter((w) => w.length > 1);
    if (ws.length) hit = opts.filter((o) => ws.every((w) => wordMatchesText(w, flat(o))));
  }
  return hit.length === 1 ? hit[0] : null;
}
/* The one switch or list item named outright by a value ("filter to
 * arizona" ticks Arizona, not a filter box). Names compared whole, less a
 * trailing "(12)"; duplicates told apart by the list the step names.
 */
const NAME_BASE = (l) => String(l || "").toLowerCase().replace(/\s*\([^)]*\)\s*$/, "").replace(/[^a-z0-9]+/g, " ").trim();
function soleNamed(all, value, listWordsSaid = []) {
  const want = NAME_BASE(value);
  if (!want || want.length < 2) return null;
  const kindOf = (c) => String(c.type || c.kind || "").toLowerCase();
  let hits = all.filter((c) => !c.disabled && (!c.hidden || c.revealedBy) && NAME_BASE(c.label) === want
    && !TEXT_INPUT_KINDS.has(kindOf(c)) && !LIST_TYPE.test(kindOf(c)) && !c.elsewhere);
  if (hits.length > 1 && listWordsSaid.length) {
    const near = hits.filter((c) => listWordsSaid.every((w) => wordMatchesText(w, `${c.section || ""} ${c.context || ""} ${c.revealedByLabel || ""}`.toLowerCase())));
    if (near.length) hits = near;
  }
  // A list item and the link inside it are one thing: the link.
  if (hits.length > 1) {
    const real = hits.filter((c) => /^(?:checkbox|radio|switch|button|a|link|option|menuitem|menuitemradio|tab)$/.test(kindOf(c)));
    if (real.length) hits = real;
  }
  if (hits.length > 1 && hits.every((c) => c.revealedBy && c.revealedBy === hits[0].revealedBy)) hits = [hits[0]];
  if (hits.length !== 1) return null;
  const c = hits[0];
  return { control: c, press: /^(?:checkbox|radio|switch)$/.test(kindOf(c)) ? "check" : "click", label: c.label };
}
/* A value chosen on something that is not a list (a gallery button, a list of
 * links): picked where it shows, or the control opened once and looked at
 * again.
 */
// Anything without options of its own, whatever role it claims.
function holdsNoList(c) {
  return !(c.options || []).length && !/^select/i.test(String(c.type || c.tag || ""));
}
async function pickFromOpened(routeGlobal, opener, value) {
  const look = async () => {
    forgetInventory();
    const inv = await invokeOnActiveTab("inventory", [{}]).catch(() => null);
    const all = ((inv && inv.ok && inv.result && inv.result.controls) || []).filter((c) => !c.hidden && c.selector !== opener.selector);
    const hit = soleNamed(all, value);
    if (hit) return hit;
    const ws = listWords(value);
    const kindOf = (c) => String(c.type || c.kind || "").toLowerCase();
    const near = ws.length ? all.filter((c) => !c.disabled && !TEXT_INPUT_KINDS.has(kindOf(c)) && !LIST_TYPE.test(kindOf(c)) && !c.elsewhere
      && ws.every((w) => wordMatchesText(w, String(c.label || "").toLowerCase()))) : [];
    return near.length === 1 ? { control: near[0], press: /^(?:checkbox|radio|switch)$/.test(kindOf(near[0])) ? "check" : "click", label: near[0].label } : null;
  };
  let hit = await look();
  if (!hit && opener.expanded !== true) {
    const opened = await runVerified(routeGlobal, { name: "pageClick", args: { selector: opener.selector } });
    if (!opened || opened.ok === false) return null;
    await new Promise((r) => setTimeout(r, 600));
    hit = await look();
  }
  if (!hit) return null;
  const ran = await runVerified(routeGlobal, hit.press === "check"
    ? { name: "pageCheck", args: { selector: hit.control.selector, on: true } }
    : { name: "pageClick", args: { selector: hit.control.selector } });
  return ran ? { ran, label: hit.label } : null;
}
const FILTER_TO = /^\s*(?:please\s+)?(?:show\s+only|only\s+show|filter(?:\s+(?:it|them|results|the\s+results|the\s+list))?\s+(?:to|by|for|on)|limit\s+(?:it\s+|them\s+|results\s+|the\s+results\s+)?to|narrow\s+(?:it\s+|them\s+|results\s+)?(?:down\s+)?to|restrict\s+(?:it\s+|results\s+)?to)\s+(.+?)\s*$/i;
const IN_LIST = /^\s*(?:please\s+)?(?:select|pick|choose|tick|check|click)\s+(?:the\s+)?(.+?)\s+(?:in|from|on|under)\s+(?:the\s+)?(.+?)\s+(?:list|menu|dropdown|drop-down|picker|panel|filters?|options)\s*$/i;
const AS_NTH = /^\s*(?:please\s+)?(?:(?:choose|select|pick|set|use|put|make)\s+)?(.+?)\s+(?:as|for)\s+(?:the\s+)?(first|second|third|fourth|last|1st|2nd|3rd|4th)(?:\s+(?:one|option|choice|[a-z][a-z0-9\s-]{0,30}))?\s*$/i;
/* "from 1991 to 2020": the rest of the step first (often a box unlocking the
 * fields), then the start and end boxes nearest the named control. With
 * nothing named, the only pair, or the one sharing a word with the step. No
 * guess between pairs.
 */
const RANGE_IN = /^(.*?)\s*\b(?:from|between)\s+(\d{4}(?:[-/]\d{1,2}){0,2})\s*(?:to|and|through|until|-|\u2013)\s*(\d{4}(?:[-/]\d{1,2}){0,2})\b\s*(.*)$/i;
const RANGE_START = /^\s*(?:start|from|begin|beginning|first)\b/i;
const RANGE_END = /^\s*(?:end|to|through|last|until)\b/i;
async function runRange(routeGlobal, { rest, from, to }) {
  let anchor = null;
  const restWords = meaningfulWords(rest).filter((w) => w.length > 2 && !CONTROL_VERB.test(w) && !verbFamily(w));
  if (restWords.length) {
    const plan = await certainClausePlan(routeGlobal, rest).catch(() => null);
    if (plan) {
      const already = await alreadyAsAsked(rest, plan.label).catch(() => null);
      if (!already && !(await plan.run().catch(() => null))) return null;
      anchor = plan.label;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  forgetInventory();
  const inv = await invokeOnActiveTab("inventory", [{}]).catch(() => null);
  const all = (inv && inv.ok && inv.result && inv.result.controls) || [];
  const boxes = all.map((c, i) => ({ c, i })).filter(({ c }) => !c.disabled && !c.hidden
    && /^(?:text|number|date|month|tel|search|select-one)$/i.test(String(c.type || "")));
  const pairs = [];
  boxes.forEach((b, k) => {
    if (!RANGE_START.test(String(b.c.label || ""))) return;
    const next = boxes.slice(k + 1).find((x) => RANGE_START.test(String(x.c.label || "")) || RANGE_END.test(String(x.c.label || "")));
    if (next && RANGE_END.test(String(next.c.label || ""))) pairs.push({ start: b, end: next });
  });
  if (!pairs.length) return null;
  let pick = null;
  const at = anchor ? all.findIndex((c) => String(c.label || "") === String(anchor)) : -1;
  debugLog(`[range] "${rest}" ${from}-${to}: anchor ${anchor || "none"} at ${at}; pairs ${pairs.map((p) => `${p.start.c.label}/${p.end.c.label}@${p.start.i}`).join(", ")}`);
  if (at >= 0) {
    // What unlocks a pair comes before it.
    const after = pairs.filter((p) => p.start.i > at);
    pick = after.length ? after[0] : pairs.filter((p) => p.end.i < at).pop() || null;
  } else if (pairs.length === 1 && !restWords.length) pick = pairs[0];
  else {
    const said = meaningfulWords(rest).filter((w) => w.length > 2);
    // Start/end words do not count toward naming a pair.
    const fits = pairs.filter((p) => said.filter((w) => !RANGE_START.test(w) && !RANGE_END.test(w))
      .some((w) => wordMatchesText(w, `${p.start.c.label} ${p.end.c.label}`.toLowerCase())));
    if (fits.length === 1) pick = fits[0];
  }
  if (!pick) return null;
  for (const [box, value] of [[pick.start.c, from], [pick.end.c, to]]) {
    let call = { name: "pageFill", args: { selector: box.selector, text: value } };
    if ((box.options || []).length) {
      const o = optionNamed(box, value);
      if (!o) return null;
      call = { name: "pageSelectOption", args: { selector: box.selector, value: o.value || o.text } };
    }
    const ran = await runVerified(routeGlobal, call);
    if (!ran || ran.ok === false) return null;
  }
  return { changed: true, label: `${pick.start.c.label} ${from}, ${pick.end.c.label} ${to}` };
}
// "Close the intro": the open dialog's close button, preferred over one
// elsewhere, and only one.
const DIALOG_NOUN = "(?:intro(?:duction)?|pop-?up|dialog(?:ue)?|modal|welcome(?:\\s+(?:screen|message|pop-?up|box))?|banner|splash(?:\\s+screen)?|overlay|notice|message|window|box|disclaimer|warning|info(?:rmation)?(?:\\s+box)?)";
// Two of them too: "close the disclaimer popup".
const CLOSE_DIALOG = new RegExp(`^\\s*(?:please\\s+)?(?:close|dismiss|exit|hide|get\\s+rid\\s+of|accept)\\s+(?:the\\s+|this\\s+|that\\s+)?${DIALOG_NOUN}(?:\\s+${DIALOG_NOUN})?\\s*$`, "i");
// A dialog that wants agreement closes with "OK, I Understand".
const ACKNOWLEDGE = /^\s*(?:ok(?:ay)?|got\s+it|i\s+understand|i\s+agree|agree|accept|continue|ok,?\s+i\s+(?:understand|agree|accept))\b[\s.!]*$/i;
// "Next page of the table": the pager's own next control, or a bare "Next"
// where it is the only one.
const PAGER_ASK = /^\s*(?:please\s+)?(?:(?:go|jump|skip|move|turn)\s+to\s+|show\s+|open\s+|click\s+|press\s+)?(?:the\s+)?(next|previous|prev|first|last)\s+page\b(?:\s+(?:of|in)\s+(?:the\s+)?(?:table|results|list|data|records|items|grid|rows|stations))?\s*$/i;
function pagerControl(clause, all) {
  const m = String(clause).match(PAGER_ASK);
  if (!m) return null;
  const word = m[1].toLowerCase() === "prev" ? "previous" : m[1].toLowerCase();
  const alt = word === "previous" ? "(?:previous|prev)" : word;
  const shown = all.filter((c) => !c.hidden && !c.disabled && !c.elsewhere);
  const flat = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const paged = shown.filter((c) => new RegExp(`^(?:go to )?(?:the )?${alt} page$`).test(flat(c.label)));
  const bare = shown.filter((c) => new RegExp(`^${alt}$`).test(flat(c.label)));
  const pick = paged.length ? paged : bare.length === 1 ? bare : [];
  // Top and bottom pagers are one pager.
  if (!pick.length || new Set(pick.map((c) => flat(c.label))).size !== 1) return null;
  return { control: pick[0], press: "click", label: pick[0].label };
}
// "Type X in the city box": the one box the request names.
const TYPE_INTO = /^\s*(?:please\s+)?(?:type|enter|put|write|fill\s+in)\s+["'\u201c]?(.+?)["'\u201d]?\s+(?:in|into)\s+(?:the\s+)?(.+?)(?:\s+(?:box|field|bar|input))?(?:\s*,?\s*(?:and|then)\s+(?:press|click|hit)\s+(go|enter|search|submit))?\s*$/i;
function typeIntoNamedBox(clause, all) {
  const m = String(clause).match(TYPE_INTO);
  if (!m) return null;
  const words = listWords(m[2]).filter((w) => !/^(?:box|field|bar|input|text)$/.test(w));
  if (!words.length) return null;
  const boxes = all.filter((c) => !c.disabled && !c.readOnly && (!c.hidden || c.revealedBy) && TEXT_INPUT_KINDS.has(String(c.type || c.kind || "").toLowerCase())
    && words.every((w) => wordMatchesText(w, String(c.label || "").toLowerCase())));
  if (boxes.length !== 1) return null;
  return { control: boxes[0], fill: m[1].trim(), submitAfter: !!m[3], label: `${boxes[0].label}: ${m[1].trim()}` };
}
function setToPlan(routeGlobal, clause, all) {
  const typed = typeIntoNamedBox(clause, all);
  if (typed) return typed;
  const pager = pagerControl(clause, all);
  if (pager) return pager;
  if (CLOSE_DIALOG.test(String(clause))) {
    const closers = all.filter((c) => !c.hidden && !c.disabled && CLOSE_GLYPH.test(String(c.label || "")));
    const inDlg = closers.filter((c) => c.inDialog);
    const agree = all.filter((c) => !c.hidden && !c.disabled && c.inDialog && ACKNOWLEDGE.test(String(c.label || "")));
    const pick = inDlg.length === 1 ? inDlg[0] : closers.length === 1 ? closers[0]
      : !inDlg.length && agree.length === 1 ? agree[0] : null;
    if (pick) return { control: pick, press: "click", label: `close (${pick.label})` };
  }
  const range = String(clause).match(RANGE_IN);
  const rangeable = (c) => /^(?:text|number|date|month|tel|search|select-one)$/i.test(String(c.type || ""));
  if (range && all.some((c) => rangeable(c) && RANGE_START.test(String(c.label || "")))) {
    const rest = `${range[1]} ${range[4]}`.trim();
    return { range: { rest, from: range[2], to: range[3] }, label: `${rest ? rest + ": " : ""}${range[2]} to ${range[3]}` };
  }
  // "X as the first scenario": the lists holding X, in page order.
  const asNth = String(clause).match(AS_NTH);
  if (asNth) {
    debugLog(`[chain] "${clause}": as-nth "${asNth[1]}" #${asNth[2]}; lists holding it: ${all.filter((c) => (c.options || []).length && optionNamed(c, asNth[1])).map((c) => `${c.label}${c.hidden ? " (hidden)" : ""}${c.disabled ? " (disabled)" : ""}`).join(" / ") || "none"}`);
    const n = { first: 0, "1st": 0, second: 1, "2nd": 1, third: 2, "3rd": 2, fourth: 3, "4th": 3 }[asNth[2].toLowerCase()];
    const holders = all.filter((c) => !c.disabled && !c.hidden && (c.options || []).length && optionNamed(c, asNth[1]));
    const pick = asNth[2].toLowerCase() === "last" ? holders[holders.length - 1] : holders[n];
    if (pick) { const o = optionNamed(pick, asNth[1]); return { control: pick, option: o, label: `${pick.label}: ${o.text || o.value}` }; }
    return null;
  }
  const inList = String(clause).match(IN_LIST);
  if (inList) {
    const lists = selectsNamed(all, inList[2]).map((c) => ({ c, o: optionNamed(c, inList[1]) })).filter((x) => x.o);
    if (lists.length === 1) return { control: lists[0].c, option: lists[0].o, label: `${lists[0].c.label}: ${lists[0].o.text || lists[0].o.value}` };
    const one = soleNamed(all, inList[1], listWords(inList[2]));
    if (one) return one;
  }
  // "Show only X": the one switch named whole; a link named X is not a switch.
  const only = String(clause).match(FILTER_TO);
  if (only) {
    const said = ` ${NAME_BASE(only[1])} `;
    const kindOf = (c) => String(c.type || c.kind || "").toLowerCase();
    const named = all.filter((c) => !c.disabled && (!c.hidden || c.revealedBy) && /^(?:checkbox|radio|switch)$/.test(kindOf(c))
      && NAME_BASE(c.label).length > 2 && said.includes(` ${NAME_BASE(c.label)} `));
    // The longest name wins where one sits inside another: "Lower Colorado" over "Colorado".
    const longest = named.filter((c) => !named.some((d) => d !== c && NAME_BASE(d.label).includes(NAME_BASE(c.label)) && NAME_BASE(d.label) !== NAME_BASE(c.label)));
    const byName = new Map(longest.map((c) => [NAME_BASE(c.label), c]));
    if (byName.size === 1 && longest.length === 1) return { control: longest[0], press: "check", label: longest[0].label };
  }
  const nth = String(clause).match(NTH_OF);
  if (nth) {
    const lists = selectsNamed(all, nth[2]);
    if (lists.length === 1) {
      const opts = (lists[0].options || []).filter((o) => !placeholderOption(o));
      const o = /^(?:first|top)$/i.test(nth[1]) ? opts[0] : opts[opts.length - 1];
      if (o) return { control: lists[0], option: o, label: `${lists[0].label}: ${o.text || o.value}` };
    }
    return null;
  }
  // "Sort the list by largest magnitude first" is the Sort list set to that.
  const by = String(clause).match(/^\s*(?:please\s+)?(?:sort|order|arrange)\s+(?:the\s+)?(?:list|results?|table|rows|them|it|entries)?\s*by\s+(.+?)\s*$/i);
  const m = by ? [null, "sort", by[1]] : String(clause).match(SET_TO);
  if (m) {
    const lists = selectsNamed(all, m[1]);
    const found = lists.map((c) => ({ c, o: optionNamed(c, m[2]) })).filter((x) => x.o);
    if (found.length === 1) return { control: found[0].c, option: found[0].o, label: `${found[0].c.label}: ${found[0].o.text || found[0].o.value}` };
    if (found.length > 1) return null;
    // A list drawn only when opened (Material, Select2): opened, and the value
    // looked for among what appears.
    const words = listWords(m[1]);
    const combos = all.filter((c) => !c.disabled && !(c.options || []).length
      && /^(?:combobox|listbox)$/i.test(String(c.kind || "")) && words.length
      && words.every((w) => wordMatchesText(w, String(c.label || "").toLowerCase())));
    if (combos.length === 1) return { control: combos[0], openThenPick: m[2], label: `${combos[0].label}: ${m[2]}` };
    // "Filter to arizona": tick the switch named Arizona.
    const tick = soleNamed(all.filter((c) => /^(?:checkbox|radio|switch)$/.test(String(c.type || c.kind || "").toLowerCase())), m[2], words);
    if (tick) return tick;
    // A box to type into: "set the start year to 1990".
    const boxes = all.filter((c) => !c.disabled && TEXT_INPUT_KINDS.has(String(c.type || c.kind || "").toLowerCase()) && words.length
      && words.every((w) => wordMatchesText(w, String(c.label || "").toLowerCase())));
    if (boxes.length === 1 && !/\s/.test(m[2].trim()) || (boxes.length === 1 && /^(?:number|text|search|tel|email|url)$/i.test(String(boxes[0].type || "")))) {
      return { control: boxes[0], fill: m[2].trim(), label: `${boxes[0].label}: ${m[2].trim()}` };
    }
  }
  // A value with no list named, in exactly one list on screen.
  const bare = String(clause).replace(CLAUSE_LEAD, "").replace(/^\s*(?:the|a|an)\s+/i, "").trim();
  // Unless a button or tab is called exactly that ("4 of 5").
  const flatB = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const pressNamed = bare && all.some((c) => !c.disabled && !(c.options || []).length && flatB(c.label) === flatB(bare));
  if (bare && bare.length >= 2 && !pressNamed && !/\s(?:to|as|for|in|on)\s/i.test(bare)) {
    const holders = all.filter((c) => !c.disabled && !c.hidden && (c.options || []).length && optionNamed(c, bare));
    // The option named by part of the phrase in the list named by the rest
    // ("the arkansas water division").
    const bw = listWords(bare);
    const byParts = [];
    for (const c of all) {
      if (c.disabled || c.hidden || !(c.options || []).length) continue;
      const lw = listWords(c.label);
      for (const o of c.options) {
        if (placeholderOption(o)) continue;
        const ow = listWords(o.text || o.value).filter((w) => /[a-z]/.test(w));
        if (!ow.length || !ow.every((w) => bw.includes(w))) continue;
        const rest = bw.filter((w) => !ow.includes(w));
        if (rest.length && rest.every((w) => lw.some((l) => wordMatchesText(w, l) || wordMatchesText(l, w)))) byParts.push({ c, o });
      }
    }
    // The list named by the rest beats a list holding the whole phrase.
    if (byParts.length === 1) return { control: byParts[0].c, option: byParts[0].o, label: `${byParts[0].c.label}: ${byParts[0].o.text || byParts[0].o.value}` };
    if (holders.length === 1) { const o = optionNamed(holders[0], bare); return { control: holders[0], option: o, label: `${holders[0].label}: ${o.text || o.value}` }; }
  }
  return null;
}

/* "Pick the first time listed" where the times are plain divs: the controls
 * the last step added, grouped by label shape; the group the noun fits, or
 * the only group; then its first or last.
 */
const shapeOfLabel = (l) => String(l || "").replace(/[A-Z]/g, "A").replace(/[a-z]/g, "a").replace(/\d/g, "9").replace(/a+/g, "a").replace(/A+/g, "A").replace(/9+/g, "9").slice(0, 40);
const ORDINAL_WORD = { first: 0, "1st": 0, top: 0, second: 1, "2nd": 1, third: 2, "3rd": 2, fourth: 3, "4th": 3, fifth: 4, "5th": 4 };
const NTH_LISTED = /^\s*(?:please\s+)?(?:pick|select|choose|take|click|open)\s+(?:the\s+)?(first|second|third|fourth|fifth|last|top|bottom|1st|2nd|3rd|4th|5th)\s+(?:available\s+|listed\s+)?([a-z][a-z0-9\s-]{0,40}?)(?:\s+(?:listed|available|shown|in\s+the\s+list|option|entry|item))?\s*$/i;
function looksLike(noun, label) {
  const n = String(noun || "").toLowerCase();
  if (/\btime|scan|hour|minute/.test(n)) return /\d{1,2}:\d{2}/.test(label);
  if (/\bdate|day\b/.test(n)) return /\d/.test(label);
  if (/\byear/.test(n)) return /\b(?:19|20)\d{2}\b/.test(label);
  return true;
}
async function pickNthOfList(routeGlobal, clause, before) {
  const m = String(clause).match(NTH_LISTED);
  if (!m) return null;
  const inv = await invokeOnActiveTab("inventory", [{}]).catch(() => null);
  const everything = (inv && inv.ok && inv.result && inv.result.controls) || [];
  // "First name" is a name, not an ordinal.
  const flatP = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const phrase = flatP(`${m[1]} ${m[2]}`);
  if (everything.some((c) => flatP(c.label).includes(phrase))) return null;
  const all = everything
    .filter((c) => !c.hidden && !c.disabled && c.label && !TEXT_INPUT_KINDS.has(String(c.type || c.kind || "").toLowerCase())
      && !LIST_TYPE.test(String(c.type || c.kind || "")));
  const was = new Set((((before && before.ok && before.result && before.result.controls) || [])).map((c) => c.selector));
  const groupsOf = (list) => {
    const g = new Map();
    for (const c of list) { const k = shapeOfLabel(c.label); if (!g.has(k)) g.set(k, []); g.get(k).push(c); }
    return [...g.values()].filter((x) => x.length >= 3);
  };
  let groups = groupsOf(all.filter((c) => !was.has(c.selector))).filter((g) => looksLike(m[2], g[0].label));
  if (!groups.length) groups = groupsOf(all).filter((g) => looksLike(m[2], g[0].label));
  if (groups.length !== 1) {
    // Several runs on screen: the one whose members say the noun, else the largest fresh one.
    const saying = groups.filter((g) => g.some((c) => wordMatchesText(String(m[2]).split(/\s+/)[0], String(c.label).toLowerCase())));
    if (saying.length === 1) groups = saying;
    else if (groups.length > 1) groups = [groups.sort((x, y) => y.length - x.length)[0]];
  }
  if (!groups.length) return null;
  const g = groups[0];
  // The noun must fit the run.
  const noun = flatP(m[2]).split(" ").filter((w) => w.length > 2);
  const inRun = noun.some((w) => g.some((c) => wordMatchesText(w, String(c.label).toLowerCase())));
  const elsewhere = noun.some((w) => everything.some((c) => !g.includes(c) && wordMatchesText(w, String(c.label).toLowerCase())));
  if (noun.length && !inRun && elsewhere && !looksLike(m[2], g[0].label) ) return null;
  if (noun.length && !inRun && elsewhere && !/\btime|scan|hour|minute|date|day|year|entry|item|result|row|one/.test(flatP(m[2]))) return null;
  const which = m[1].toLowerCase();
  const pick = /^(?:last|bottom)$/.test(which) ? g[g.length - 1] : g[ORDINAL_WORD[which] || 0];
  if (!pick) return null;
  debugLog(`[chain] "${clause}": ${g.length} look-alikes, taking "${pick.label}"`);
  const ran = await runVerified(routeGlobal, { name: "pageClick", args: { selector: pick.selector } });
  if (!ran || ran.ok === false) return null;
  return { control: pick, ran };
}

// A named list still filling from the server is given a few seconds.
async function awaitNamedListReady(clause, { waitMs = 8000 } = {}) {
  const words = listWords(String(clause).replace(CLAUSE_LEAD, ""));
  if (!words.length) return;
  const until = Date.now() + waitMs;
  for (;;) {
    const inv = await invokeOnActiveTab("inventory", [{ includeHidden: true }]).catch(() => null);
    const lists = ((inv && inv.ok && inv.result && inv.result.controls) || [])
      .filter((c) => !c.hidden && String(c.label || "").length <= 60 && !/--|\|/.test(String(c.label || "")) && LIST_TYPE.test(String(c.type || c.kind || ""))
        && words.some((w) => wordMatchesText(w, String(c.label || "").toLowerCase())));
    const pending = lists.filter((c) => c.disabled || !(c.options || []).some((o) => !placeholderOption(o)));
    if (!lists.length || !pending.length || Date.now() > until) {
      if (pending.length && lists.length) debugLog(`[chain] "${clause}": gave up waiting for ${pending.map((c) => c.label).join(" / ")}`);
      return;
    }
    forgetInventory();
    await new Promise((r) => setTimeout(r, 700));
  }
}

/* The one option in one visible list that the step names word for word,
 * where nothing on the page is named.
 */
function optionSpokenIn(clause, all) {
  const fold = (w) => (w.length > 3 ? w.replace(/s$/, "") : w);
  const said = new Set(meaningfulWords(clause).map(fold));
  const hits = [];
  for (const c of all) {
    if (c.disabled || c.hidden || !(c.options || []).length) continue;
    for (const o of c.options) {
      if (placeholderOption(o)) continue;
      const words = meaningfulWords(o.text || o.value).map(fold);
      if (!words.length || words.join("").length < 3 || words.every((w) => CONTROL_VERB.test(w))) continue;
      if (!words.every((w) => said.has(w))) continue;
      // Saying the list's name as well counts for it.
      const named = meaningfulWords(String(c.label || "")).map(fold)
        .filter((w) => w.length > 2 && said.has(w) && !words.includes(w)).length;
      hits.push({ c, o, n: words.length + named, named });
    }
  }
  if (!hits.length) return null;
  // The fullest name wins where one sits inside another; equals are left alone.
  const most = Math.max(...hits.map((h) => h.n));
  let top = hits.filter((h) => h.n === most);
  if (top.length > 1 && top.filter((h) => h.named).length === 1) top = top.filter((h) => h.named);
  if (top.length !== 1) return null;
  const { c, o } = top[0];
  return { control: c, option: o, label: `${c.label}: ${o.text || o.value}` };
}

/* A whole date against a run of Year/Month/Day lists: the run the clause
 * names, each list the date has a part for.
 */
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
function dateSaidIn(clause) {
  const t = String(clause || "").toLowerCase();
  const mon = (w) => MONTHS.findIndex((m) => m.startsWith(w.slice(0, 3)));
  let m = t.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (m) return { year: +m[1], month: +m[2], day: +m[3] };
  m = t.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (m) return { year: +m[3], month: +m[1], day: +m[2] };
  m = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/);
  if (m) return { year: +m[3], month: mon(m[1]) + 1, day: +m[2] };
  m = t.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+(\d{4})\b/);
  if (m) return { year: +m[3], month: mon(m[2]) + 1, day: +m[1] };
  m = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+(\d{4})\b/);
  if (m) return { year: +m[2], month: mon(m[1]) + 1 };
  return null;
}
function dateGroupPlan(clause, all) {
  const date = dateSaidIn(clause);
  if (!date) return null;
  const groups = new Map();
  for (const c of all) {
    if (c.hidden || c.disabled || !LIST_TYPE.test(String(c.type || c.kind || ""))) continue;
    const m = String(c.label || "").match(/^(.*?)[\s:]*\b(year|month|day)$/i);
    if (!m) continue;
    const key = m[1].trim().toLowerCase();
    if (!groups.has(key)) groups.set(key, {});
    groups.get(key)[m[2].toLowerCase()] = c;
  }
  const said = ` ${String(clause).toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  let runs = [...groups.entries()].filter(([, g]) => g.year && (g.month || g.day));
  if (runs.length > 1) runs = runs.filter(([k]) => k && k.split(/\s+/).every((w) => said.includes(` ${w} `)));
  if (runs.length !== 1) return null;
  const g = runs[0][1];
  const pick = (c, ok) => { const o = (c.options || []).find((x) => ok(String(x.text || "").trim().toLowerCase(), String(x.value ?? ""))); return o ? { control: c, option: o, label: `${c.label}: ${o.text || o.value}` } : null; };
  const parts = [
    g.year && pick(g.year, (t) => t === String(date.year)),
    date.month && g.month && pick(g.month, (t, v) => t === MONTHS[date.month - 1] || t === MONTHS[date.month - 1].slice(0, 3) || t === String(date.month) || v === String(date.month)),
    date.day && g.day && pick(g.day, (t) => t === String(date.day) || t === String(date.day).padStart(2, "0")),
  ];
  // Every part asked for must be on offer.
  const found = parts.filter(Boolean);
  const asked = [g.year, date.month && g.month, date.day && g.day].filter(Boolean).length;
  return found.length >= 2 && found.length === asked ? found : null;
}

async function runSetToPlan(routeGlobal, setTo) {
        if (setTo.range) return runRange(routeGlobal, setTo.range);
        await revealFirst(setTo.control);
        if (setTo.press) {
          const ran = await runVerified(routeGlobal, setTo.press === "check"
            ? { name: "pageCheck", args: { selector: setTo.control.selector, on: true } }
            : { name: "pageClick", args: { selector: setTo.control.selector } });
          if (!ran || ran.ok === false) return null;
          return couldCheck(ran) ? { changed: didItMove(ran) } : { changed: undefined, unconfirmed: true };
        }
        if (setTo.fill != null) {
          const ran = await runVerified(routeGlobal, { name: "pageFill", args: { selector: setTo.control.selector, text: setTo.fill } });
          if (!ran || ran.ok === false) return null;
          if (setTo.submitAfter) await runVerified(routeGlobal, { name: "pageSubmit", args: { selector: setTo.control.selector } }).catch(() => null);
          return { changed: true };
        }
        if (setTo.openThenPick) {
          const opened = await runVerified(routeGlobal, { name: "pageClick", args: { selector: setTo.control.selector } });
          if (!opened || opened.ok === false) return null;
          await new Promise((r) => setTimeout(r, 600));
          forgetInventory();
          const now = await invokeOnActiveTab("inventory", [{}]).catch(() => null);
          const shown = ((now && now.ok && now.result && now.result.controls) || []).filter((c) => !c.hidden
            && /^(?:option|menuitem|menuitemradio|listitem)$/i.test(String(c.kind || "")));
          const want = String(setTo.openThenPick).toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim().split(" ").filter((w) => w.length > 1);
          const hit = shown.filter((c) => want.every((w) => wordMatchesText(w, String(c.label).toLowerCase())));
          if (hit.length !== 1) return null;
          const picked = await runVerified(routeGlobal, { name: "pageClick", args: { selector: hit[0].selector } });
          if (!picked || picked.ok === false) return null;
          return { changed: true };
        }
        const ran = await runVerified(routeGlobal, { name: "pageSelectOption",
          args: { selector: setTo.control.selector, value: setTo.option.value || setTo.option.text } });
        if (!ran || ran.ok === false) return null;
        return couldCheck(ran) ? { changed: didItMove(ran) } : { changed: undefined, unconfirmed: true };
}

/* One step settled by the page where it can be: a search, its result, the
 * first/last of a run, a list or box with its value, a named control; then
 * the button that step made usable. Both chain loops use this. Null where the
 * page cannot settle it.
 */
// A panel or toggle already as the step asks is left alone.
async function alreadyAsAsked(clause, label) {
  const wantShown = /\b(?:show|open|expand|reveal|display|unhide)\b/i.test(clause) && !/\b(?:hide|close|collapse|shut|dismiss)\b/i.test(clause);
  const wantHidden = /\b(?:hide|close|collapse|shut|dismiss)\b/i.test(clause);
  if (!wantShown && !wantHidden) return null;
  const flatL = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const now = await readInventory();
  const c = ((now.ok && now.result && now.result.controls) || []).find((x) => flatL(x.label) === flatL(label));
  if (!c || typeof c.expanded !== "boolean" || c.expanded !== wantShown) return null;
  return wantShown ? "already open, so left as it was" : "already hidden, so left as it was";
}

/* "Select X on the map": its marker, its row beside the map, or the map moved
 * to it (selectOnMap). Only choosing verbs. "It" after a search is what was
 * searched for, tried after the words themselves.
 */
const ON_MAP_CLAUSE = /^\s*(?:please\s+)?(?:then\s+)?(?:select|click(?:\s+on)?|open(?:\s+up)?|choose|pick|press|tap|highlight)\s+(.{1,60}?)\s+(?:on|in)\s+(?:the|this)\s+map\s*$/i;
const REFERS_BACK = /^(?:it|that|this|that one|this one|the (?:one|same one|result|first result|top result|dam|site|station|gauge|gage|sensor|well|point|marker|pin|location|place|reservoir|lake|river|stream|feature|facility|building))$/i;
// alone: a one-clause request, where an unpressable point gets the map-point
// card instead.
async function selectOnMapStep(clause, lastSearch, { alone = false } = {}) {
  const m = String(clause || "").match(ON_MAP_CLAUSE);
  if (!m) return null;
  const said = m[1].trim();
  const searchedFor = lastSearch && lastSearch.words ? String(lastSearch.words).trim() : "";
  const back = REFERS_BACK.test(said);
  if (back && !searchedFor) return null;
  const names = back ? [said, searchedFor] : [said];
  // Results drawn by a search just run take a moment to arrive.
  for (let look = 0; look < (searchedFor ? 5 : 1); look++) {
    if (look) await new Promise((r) => setTimeout(r, 1500));
    const r = await invokeOnActiveTab("selectOnMap", [names]).catch(() => null);
    const p = r && r.ok && r.result;
    if (p && p.found) return alone && !p.pressed ? null : p;
  }
  return null;
}

async function resolveStep(routeGlobal, clause, { lastSearch = null, exact = true, lateLooks = 0, narrow = false } = {}) {
  // narrow: only what the single-instruction path lacks (the first of a run, a
  // list or box with its value), and no extra reads.
  const before = narrow ? null : await invokeOnActiveTab("inventory", [{ includeHidden: true }]).catch(() => null);
  const searched = narrow ? null : await searchClause(routeGlobal, clause).catch(() => null);
  if (searched) return { kind: "search", searched };
  const confirmAfter = async () => (narrow ? null : pressConfirmIfRevealed(routeGlobal, clause, before).catch(() => null));
  const done = (kind, label, changed, outcome, unconfirmed, confirmed) => ({
    kind, changed: changed || !!confirmed, unconfirmed: !!unconfirmed && !confirmed,
    did: confirmed ? `${label}, then ${confirmed.label}` : label, outcome, confirmed: !!confirmed,
  });
  const onMap = await selectOnMapStep(clause, lastSearch, { alone: narrow }).catch(() => null);
  if (onMap) {
    const others = onMap.alsoNamed > 0 ? ` (${onMap.alsoNamed} more share the name - this is the one the page lists first)` : "";
    const how = onMap.via === "list" ? "selected from the page's list beside the map"
      : onMap.via === "marker" ? "its marker on the map, pressed"
      : onMap.movedMap ? "the map moved to it - this map gives no way to press it"
      : "found in the map's data, but this map gives no way to select or move to it";
    const name = String(onMap.name || clause);
    const detail = String(onMap.detail || "").replace(name, "").trim();
    const label = `${name}${onMap.via === "list" && detail && onMap.alsoNamed > 0 ? ` - ${detail.slice(0, 80)}` : ""}`;
    return done("map", label, onMap.pressed ? !!onMap.changed : !!onMap.movedMap, `${how}${others}`, !!onMap.pressed && !onMap.changed, null);
  }
  const found = narrow ? null : await pickSearchResult(routeGlobal, clause, lastSearch).catch(() => null);
  if (found) return done("pick", found.control.label, true, "the one the search turned up", false, await confirmAfter());
  if (!narrow) await awaitNamedListReady(clause).catch(() => null);
  const nth = await pickNthOfList(routeGlobal, clause, before).catch(() => null);
  if (nth) return done("nth", nth.control.label, true, "the one the list shows", false, await confirmAfter());
  let sure = null;
  if (narrow) {
    const inv = await readInventory();
    const st = setToPlan(routeGlobal, clause, ((inv.ok && inv.result && inv.result.controls) || []));
    if (st) sure = { label: st.label, run: () => runSetToPlan(routeGlobal, st), soft: !!st.range };
  } else {
    sure = await certainClausePlan(routeGlobal, clause).catch(() => null);
  }
  const named = !!sure;
  debugLog(`[chain] "${clause}": certain plan ${sure ? "= " + sure.label : "none"}`);
  // Already as asked: left alone.
  if (sure && !narrow) {
    const already = await alreadyAsAsked(clause, sure.label);
    if (already) return done("already", sure.label || clause, false, already, false, null);
  }
  if (sure) {
    const did = await sure.run().catch(() => null);
    if (did) return done("plan", sure.label || clause, did.changed !== false, "named on the page exactly, so the model was not asked", !!did.unconfirmed, await confirmAfter());
    debugLog(`[chain] "${clause}": the certain plan did not run`);
  }
  if (exact) {
    const acted = await actOnExactlyNamedClause(routeGlobal, clause).catch(() => null);
    if (acted) return done("exact", acted.label || clause, acted.verified.changed !== false, "named on the page exactly", acted.unconfirmed, await confirmAfter());
  }
  // Named and nothing changed: usually already as asked, so settled. A range
  // with no pair to fill is not settled.
  if (named && !narrow && !sure.soft) return done("named", sure.label || clause, false, "named on the page; it was already as asked or did not respond", true, null);
  // A named control may still be arriving; looked for again only where nothing
  // was pressed.
  if (!named && lateLooks > 0) {
    // A server-filled list can take ten seconds; an ordinal waits longer for it.
    const ordinal = NTH_LISTED.test(String(clause));
    for (let look = 0; look < (ordinal ? Math.max(lateLooks, 8) : lateLooks) && !sure; look++) {
      await new Promise((r) => setTimeout(r, 1500));
      forgetInventory();
      if (ordinal) {
        const later = await pickNthOfList(routeGlobal, clause, before).catch(() => null);
        if (later) return done("nth", later.control.label, true, "the one the list shows once it had loaded", false, await confirmAfter());
      }
      sure = await certainClausePlan(routeGlobal, clause).catch(() => null);
    }
    if (sure) {
      const did = await sure.run().catch(() => null);
      if (did) return done("late", sure.label || clause, did.changed !== false, "named on the page once it had drawn it", !!did.unconfirmed, await confirmAfter());
    }
  }
  return null;
}

/* "Zoom to X" with no control or option named X is a place search, unless
 * the page names X itself.
 */
const GOTO_PLACE = /^\s*(?:please\s+)?(?:zoom|fly|pan|go|navigate|move|jump|take\s+me)\s+(?:in\s+)?to\s+(?:the\s+)?(.{2,60}?)\s*$/i;
function placeSearchFor(clause, all) {
  const m = String(clause || "").match(GOTO_PLACE);
  if (!m) return null;
  const place = m[1].replace(/\s+(?:on|in)\s+(?:the|this)\s+(?:map|page|site)\s*$/i, "").trim();
  if (/\b(?:page|tab|section|top|bottom|region|level|extent|home|start|menu|panel|layer|settings?|next|previous|step|result)\b/i.test(place)) return null;
  const box = (all || []).find((c) => !c.hidden && !c.readOnly && !c.disabled
    && (TEXT_INPUT_KINDS.has(String(c.type || c.kind || "").toLowerCase()))
    && /\b(?:location|address|city|place|town|zip|geocod\w*|go\s*to)\b/i.test(`${c.label || ""} ${c.placeholder || ""}`));
  if (!box) return null;
  if (optionSpokenIn(place, all) || wholeNameIn(place, (all || []).filter((c) => !c.hidden))) return null;
  return { box, place };
}

async function certainClausePlan(routeGlobal, clause) {
  {
    const inv0 = await readInventory();
    const goto = placeSearchFor(clause, (inv0.ok && inv0.result && inv0.result.controls) || []);
    if (goto) {
      return {
        label: `search "${goto.place.slice(0, 30)}"`,
        run: async () => {
          const did = await searchClause(routeGlobal, `search ${goto.box.label} for ${goto.place}`);
          return did ? { changed: true } : null;
        },
      };
    }
  }
  // A bare "search" or "submit" presses the page's own form, not the site
  // search.
  const bare = String(clause || "").match(/^\s*(?:and\s+|then\s+)?(?:(?:click|press|hit|tap)\s+)?(?:the\s+)?(search|submit)(?:\s+button)?\s*$/i);
  if (bare) {
    const binv = await readInventory();
    const all = (binv.ok && binv.result && binv.result.controls) || [];
    const own = all.filter((c) => !c.hidden && !c.disabled && !c.inSiteSearch
      && /^(?:button|submit)$/i.test(String(c.type || c.kind || "")) && new RegExp(`\\b${bare[1]}`, "i").test(String(c.label || "")));
    if (all.some((c) => c.inSiteSearch) && new Set(own.map((c) => String(c.label).toLowerCase())).size === 1) {
      return {
        label: own[0].label,
        run: async () => {
          const ran = await runVerified(routeGlobal, { name: "pageClick", args: { selector: own[0].selector } });
          return ran && ran.ok !== false ? { changed: didItMove(ran) } : null;
        },
      };
    }
  }
  const asSearch = String(clause || "").match(SEARCH_CLAUSE);
  if (asSearch && asSearch[1].trim()) {
    const sinv = await readInventory();
    const box = findSearchBox(((sinv.ok && sinv.result && sinv.result.controls) || []));
    if (box) {
      return {
        label: `search "${asSearch[1].trim().slice(0, 30)}"`,
        run: async () => {
          const did = await searchClause(routeGlobal, clause);
          return did ? { changed: true } : null;
        },
      };
    }
    return null;
  }

  const inv = await readInventory();
  const all = ((inv.ok && inv.result && inv.result.controls) || []);
  const setTo = setToPlan(routeGlobal, clause, all);
  if (setTo) return { label: setTo.label, run: () => runSetToPlan(routeGlobal, setTo), soft: !!setTo.range };
  const span = soleSpanControl(clause, all);

  if (span) {
    return {
      label: span.label,
      run: async () => {
        await revealFirst(span);
        const isSw = /^(checkbox|radio)$/.test(String(span.type || "").toLowerCase());
        const ran = await runVerified(routeGlobal, isSw
          ? { name: "pageCheck", args: { selector: span.selector, on: true } }
          : { name: "pageClick", args: { selector: span.selector } });
        if (!ran || ran.ok === false) return null;
        return couldCheck(ran) ? { changed: didItMove(ran) } : { changed: undefined, unconfirmed: true };
      },
    };
  }
  // One and only one, unless the clause says which row.
  const zipped = zipBoxFor(clause, all);
  if (zipped) {
    return {
      label: `${zipped.zip} into ${zipped.box.label}`,
      run: async () => {
        const sent = await fillZipAndSend(routeGlobal, zipped.box, zipped.zip);
        return sent && sent.ok !== false ? { changed: true } : null;
      },
    };
  }
  const dated = dateGroupPlan(clause, all);
  if (dated) {
    debugLog(`[chain] "${clause}": a date across ${dated.map((d) => d.label).join(", ")}`);
    return {
      label: dated.map((d) => d.label).join(", "),
      run: async () => {
        let changed = false;
        for (const d of dated) { const r = await runSetToPlan(routeGlobal, d); if (!r) return null; changed = changed || r.changed !== false; }
        return { changed };
      },
    };
  }
  // "zoom in twice" is Zoom in, twice.
  const times = timesAsked(clause);
  const core = times > 1 ? String(clause).replace(REPEAT_TAIL, "").trim() : clause;
  const { named, n } = namedByClause(all, core);
  debugLog(`[chain] "${clause}": named ${named.map((c) => c.label).slice(0, 3).join(" / ") || "nothing"}`);
  if (!named.length) {
    const spoken = optionSpokenIn(core, all);
    if (spoken) {
      debugLog(`[chain] "${clause}": names the option ${spoken.label}`);
      return { label: spoken.label, run: () => runSpokenOptions(routeGlobal, core, spoken) };
    }
  }
  if (named.length !== 1) return null;
  const only = n === null ? named[0] : nthOf(named[0], n);
  if (!only) return null;
  if (TEXT_INPUT_KINDS.has(String(only.type || "").toLowerCase())) return null;
  return {
    label: times > 1 ? `${only.label} x${times}` : only.label,
    run: async () => {
      let did = null;
      for (let i = 0; i < times; i++) {
        did = await actOnExactlyNamedClause(routeGlobal, core);
        if (!did) return null;
      }
      return { changed: did.verified ? did.verified.changed !== false : true };
    },
  };
}

/* Every value a step gives, each in its own list, as dependent lists fill.
 * A one-value step pays nothing for this.
 */
async function runSpokenOptions(routeGlobal, clause, spoken) {
  const first = await runSetToPlan(routeGlobal, spoken);
  if (!first) return first;
  await followSpokenOptions(routeGlobal, clause, [spoken.control.selector], [spoken.label]);
  return first;
}
// The values after the first, each set as its list fills. Returns the labels set.
async function followSpokenOptions(routeGlobal, clause, setSelectors, usedLabels) {
  const setLists = new Set(setSelectors);
  const used = [...usedLabels];
  const added = [];
  const unused = () => meaningfulWords(clause).filter((w) => !CONTROL_VERB.test(w) && !verbFamily(w) && !KIND_WORDS.has(w)
    && !used.some((u) => wordMatchesText(w, String(u).toLowerCase())));
  for (let k = 0; k < 3 && unused().length; k++) {
    let next = null;
    for (const until = Date.now() + 6000; !next && Date.now() < until;) {
      forgetInventory();
      const inv = await invokeOnActiveTab("inventory", [{}]).catch(() => null);
      const cs = ((inv && inv.ok && inv.result && inv.result.controls) || []).filter((c) => !setLists.has(c.selector));
      next = optionSpokenIn(clause, cs);
      const filling = cs.some((c) => !c.hidden && LIST_TYPE.test(String(c.type || c.kind || ""))
        && (c.disabled || !(c.options || []).some((o) => !placeholderOption(o))));
      if (!next && !filling) break;
      if (!next) await new Promise((r) => setTimeout(r, 700));
    }
    if (!next) break;
    debugLog(`[chain] "${clause}": and the option ${next.label}`);
    setLists.add(next.control.selector);
    used.push(next.label);
    if (!(await runSetToPlan(routeGlobal, next))) break;
    added.push(next.label);
  }
  return added;
}

const REPEAT_TAIL = /\s+(?:twice|thrice|(\d|two|three|four|five)\s+times)\s*$/i;
function timesAsked(clause) {
  const m = String(clause || "").match(REPEAT_TAIL);
  if (!m) return 1;
  const w = m[0].trim().toLowerCase();
  if (w.startsWith("twice")) return 2;
  if (w.startsWith("thrice")) return 3;
  const n = { two: 2, three: 3, four: 4, five: 5 }[m[1].toLowerCase()] || parseInt(m[1], 10);
  return Math.min(Math.max(n || 1, 1), 5);
}

/* What to search for, and where: "search the site for X" types X; the place
 * names the box.
 */
function searchParts(clause) {
  const asked = String(clause || "").match(SEARCH_CLAUSE);
  if (!asked) return null;
  let query = asked[1].trim();
  let where = null;
  const named = query.match(/^(?:the|this|our|that)\s+([a-z][a-z\s-]{0,40}?)\s+for\s+(.+)$/i);
  // A site address is where, not what ("search epa.gov for ozone").
  const site = query.match(/^((?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})\s+for\s+(.+)$/i);
  if (named) { where = named[1]; query = named[2]; }
  else if (site) query = site[2];
  else {
    const inside = query.match(/^(.+?)\s+(?:in|on|using|with|through)\s+(?:the|this)\s+([a-z][a-z\s-]{0,40}?(?:search|box|field|bar|lookup|tool|map|finder))$/i);
    if (inside) { query = inside[1]; where = inside[2]; }
  }
  query = query.trim().replace(/^["'\u201c]|["'\u201d]$/g, "").trim();
  return query ? { query, where } : null;
}

async function searchClause(routeGlobal, clause) {
  const parts = searchParts(clause);
  if (!parts) return null;
  const sinv = await readInventory();
  const all = (sinv.ok && sinv.result && sinv.result.controls) || [];
  let { query: words, where } = parts;
  // "on the map" is where, not what.
  words = String(words).replace(/\s+(?:on|in)\s+(?:the|this)\s+(?:map|page|site)\s*$/i, "").trim() || words;
  // "search radar sites for X": the words before "for" name the box.
  if (!where) {
    const m = words.match(/^([a-z][a-z\s-]{1,40}?)\s+for\s+(.+)$/i);
    const nameWords = m ? meaningfulWords(m[1]).filter((w) => !/^(?:search|site|page|website|box|field|bar)$/.test(w)) : [];
    if (nameWords.length && all.some((c) => (TEXT_INPUT_KINDS.has(String(c.type || c.kind || "").toLowerCase()))
        && nameWords.every((w) => wordMatchesText(w, String(c.label || "").toLowerCase())))) {
      where = m[1]; words = m[2].trim();
    }
  }
  // A request naming two or more of the page's choosers is filling a form, not
  // a search.
  const choosers = all.filter((c) => !c.hidden && /^(?:select|checkbox|radio)$/.test(String(c.type || c.kind || "").toLowerCase())
    && meaningfulWords(c.label).length && meaningfulWords(c.label).every((w) => w.length > 2 && wordMatchesText(w, String(clause).toLowerCase()) === "exact"));
  if (new Set(choosers.map((c) => String(c.label).toLowerCase())).size >= 2) return null;
  // The first word may name the field ("find station FOL").
  if (!where) {
    const qw = String(words).trim().split(/\s+/);
    const field = qw.length >= 2 && qw.length <= 4 && all.find((c) => !c.hidden && TEXT_INPUT_KINDS.has(String(c.type || c.kind || "").toLowerCase())
      && !/\bsearch\b/i.test(String(c.label || "")) && qw[0].length > 3
      && wordMatchesText(qw[0].toLowerCase(), String(c.label || "").toLowerCase()) === "exact");
    if (field) { where = field.label; words = qw.slice(1).join(" "); }
  }
  // What it is about, not what it is ("awards about wildfire" -> wildfire).
  words = String(words).replace(/^(?:\S+\s+){1,2}?(?:about|regarding|concerning|mentioning|related\s+to)\s+(\S.*)$/i, "$1").trim() || words;
  const box = findSearchBox(all, where);
  if (!box) return null;
  // A box for places takes just the place.
  if (/\b(?:location|city|zip|address|place|town|postal|where)\b/i.test(`${box.label || ""} ${box.placeholder || ""}`)) {
    const place = String(words).match(/^(?:the\s+)?[a-z][a-z ]{1,40}?\s+(?:in|for|near|around|at)\s+(.+)$/i);
    if (place && place[1].trim()) words = place[1].trim();
  }
  // The box's own word is not part of an identifier ("station 46042").
  {
    const own = meaningfulWords(String(box.label || ""));
    const qw = String(words).trim().split(/\s+/);
    let k = 0;
    while (k < qw.length - 1 && own.includes(qw[k].toLowerCase())) k++;
    const rest = qw.slice(k);
    if (k && rest.length <= 2 && /\d/.test(rest.join(" "))) words = rest.join(" ");
  }
  await revealFirst(box);
  const fromUrl = await currentTabUrl();
  const filled = await runVerified(routeGlobal,
    { name: "pageFill", args: { selector: box.selector, text: words } });
  if (filled.ok === false) return null;
  const sent = await runVerified(routeGlobal,
    { name: "pageSubmit", args: { selector: box.selector } });
  if (!sent || sent.ok === false) return null;
  // A search usually lands on a results page; wait for it.
  await waitForNavigation(fromUrl, 4000);
  return { ok: true, verified: { changed: true }, words, box, label: box.label,
    before: all.map((c) => String(c.label || "").toLowerCase().trim()) };
}

async function actOnExactlyNamedClause(routeGlobal, clause) {
  const inv = await readInventory();
  // Hidden is not out of reach: a control in a collapsed section is revealed.
  const { named, n } = namedByClause(((inv.ok && inv.result && inv.result.controls) || []), clause);
  if (named.length !== 1) return null;
  // "The second location" on a page with one is left for a path that can say so.
  const only = n === null ? named[0] : nthOf(named[0], n);
  if (!only) return null;
  const isSwitch = /^(checkbox|radio)$/.test(String(only.type || "").toLowerCase());
  // A list is chosen from, not pressed; pressing one proves nothing.
  if (!isSwitch && (String(only.kind || "").toLowerCase() === "select" || (only.options || []).length)) {
    return null;
  }
  if (!isSwitch) {
    // Presses too, not only switches; a door is dropped above, and a press that
    // only opened something is handed back below.
    if (TEXT_INPUT_KINDS.has(String(only.type || "").toLowerCase())) return null;
    await revealFirst(only);
    const press = await runVerified(routeGlobal,
      { name: "pageClick", args: { selector: only.selector } });
    if (press.ok === false) return null;
    // A press that only opened a panel is not the thing named inside it, unless
    // opening was asked for.
    if (press.result && press.result.opened === true) {
      if (/^\s*(?:please\s+)?(?:open|show|expand|reveal|display|unhide)\b/i.test(clause)) {
        return { ok: true, verified: { changed: true }, label: only.label };
      }
      return null;
    }
    const moved = didItMove(press);
    // Pressed either way; whether the page visibly moved only decides how it is
    // reported.
    return { ok: true, verified: { changed: moved }, label: only.label, unconfirmed: !moved };
  }
  await revealFirst(only);
  const wantsOff = /\b(uncheck|untick|turn\s+off|switch\s+off|disable|deselect|remove|clear|hide)\b/i
    .test(clause);
  const ran = await runVerified(routeGlobal,
    { name: "pageCheck", args: { selector: only.selector, on: !wantsOff } });
  if (ran.ok === false) return null;
  // Read the control's state back: fresh, then the control itself, then the
  // page. A step that visibly did the thing is not reported as failed.
  forgetInventory();
  const again = await readInventory();
  const now = ((again.ok && again.result && again.result.controls) || [])
    .find((c) => c.selector === only.selector);
  let ended = now ? now.checked === true : null;
  if (ended !== !wantsOff) {
    const direct = await invokeOnActiveTab("readControl", [only.selector]).catch(() => ({ ok: false }));
    const st = direct && direct.ok ? direct.result : null;
    if (st && st.found && typeof st.checked === "boolean") ended = st.checked;
  }
  if (ended === !wantsOff) {
    return { ok: true, verified: { changed: true }, label: only.label,
      alreadySo: only.checked === ended };
  }
  // The box reads otherwise, or cannot be read - but the page moved.
  if (didItMove(ran)) {
    return { ok: true, verified: { changed: true }, label: only.label, unconfirmed: true };
  }
  return null;
}

async function benchmarkPlanners({ onlyTargets = null } = {}) {
  const [tab] = await askTabQuery();
  if (!tab || !tab.url) throw new Error("no active tab");
  const route = routeFor(tab.url);
  const inv = await invokeOnActiveTab("inventory", [{ includeHidden: true }]);
  if (!inv.ok) throw new Error(`could not read this page: ${inv.error || "no reason given"}`);
  const controls = controlsForModel(inv.result);
  const flat = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

  // Only cases whose target is on this page.
  const present = PARAPHRASE_CASES
    .filter((c) => !onlyTargets || onlyTargets.includes(c.target))
    .map((c) => ({ ...c, on: controls.find((k) => flat(k.label).includes(flat(c.target))) }))
    .filter((c) => c.on);
  if (!present.length) {
    return { ok: true, cases: 0, note: "none of the benchmark's controls are on this page" };
  }

  const status = await modelStatus();
  const modelReady = !!(status && status.ready);
  const slim = controls.map((c) => ({
    label: c.label, kind: c.kind, type: c.type, checked: c.checked, options: c.options,
  }));

  const rows = [];
  for (const c of present) {
    const want = flat(c.on.label);
    for (const ask of c.asks) {
      // The scorer, planning only, through planGenericTool as it decides live;
      // its tie candidates count, since a tie is acted on.
      const t0 = Date.now();
      let scorerLabel = null;
      try {
        const plan = planGenericTool(ask, inv.result);
        const hit = (plan && plan.matched && plan.matched[0])
          || (plan && plan.ambiguous && plan.ambiguous[0]);
        if (hit) scorerLabel = String(hit.label || "");
        if (!scorerLabel) {
          const pick = confidentPick(await unifiedTools(route.global, ask, { acting: true }), ask);
          scorerLabel = pick ? String(pick.tool.label || pick.tool.name || "") : null;
        }
      } catch (e) { scorerLabel = null; }
      const scorerMs = Date.now() - t0;

      // The model, planning only: the decision it would make, without acting.
      let modelLabel = null;
      let modelMs = 0;
      let modelSaidNothing = true;
      if (modelReady) {
        const t1 = Date.now();
        try {
          const step = await askModelForStep({ goal: ask, controls: slim, history: [] });
          modelMs = Date.now() - t1;
          const n = step && step.ok && step.step ? Number(step.step.n) : NaN;
          if (Number.isInteger(n) && controls[n]) {
            modelLabel = String(controls[n].label || "");
            modelSaidNothing = false;
          } else if (step && step.ok && step.step && step.step.do === "finish") {
            modelSaidNothing = true;
          }
        } catch (e) { modelMs = Date.now() - t1; }
      }

      // "Chose wrong" and "would not choose" are counted apart.
      rows.push({
        ask, target: c.on.label,
        scorer: scorerLabel, scorerRight: !!scorerLabel && flat(scorerLabel).includes(want),
        scorerMs,
        model: modelLabel, modelRight: !!modelLabel && flat(modelLabel).includes(want),
        modelSaidNothing: modelReady ? modelSaidNothing : null, modelMs,
      });
    }
  }

  const asked = rows.length;
  const sum = (f) => rows.reduce((a, r) => a + (f(r) || 0), 0);
  const modelRows = rows.filter((r) => r.modelSaidNothing !== null);
  return {
    ok: true,
    // These asks avoid the control's words, so this measures whether the model
    // reaches what the scorer structurally cannot.
    measuring: "reworded asks that avoid the words on the control",
    page: tab.url, route: route.global, controls: controls.length, cases: present.length, asked,
    model: modelName(status && status.model), modelReady,
    scorer: {
      right: sum((r) => (r.scorerRight ? 1 : 0)),
      silent: sum((r) => (r.scorer ? 0 : 1)),
      medianMs: median(rows.map((r) => r.scorerMs)),
    },
    modelScore: modelReady ? {
      right: sum((r) => (r.modelRight ? 1 : 0)),
      silent: sum((r) => (r.modelSaidNothing ? 1 : 0)),
      medianMs: median(modelRows.map((r) => r.modelMs)),
    } : null,
    rows,
  };
}

function median(ns) {
  const a = ns.filter((n) => typeof n === "number").sort((x, y) => x - y);
  if (!a.length) return 0;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : Math.round((a[mid - 1] + a[mid]) / 2);
}

async function buildCapabilities() {
  const [tab] = await askTabQuery();
  if (!tab || !tab.url) throw new Error("no active tab");
  const route = routeFor(tab.url);

  // pageCompute stays on the list though it has a run().
  const dataNames = new Set(DATA_TOOLS.map((d) => d.name));
  const manifestTools = (TOOL_DEFS[route.global] || []).filter((d) => !d.run || !dataNames.has(d.name));
  // A failed inventory is reported as a failure, not "0 controls".
  const inv = await invokeOnActiveTab("inventory", [])
    .catch((err) => ({ ok: false, error: String((err && err.message) || err) }));

  // What agents can see of this page through WebMCP.
  const mcp = await invokeOnActiveTab("mcpTools", []).catch(() => ({ ok: false }));
  const mcpTools = (mcp.ok && mcp.result && mcp.result.tools) || [];
  const mcpMine = mcpTools.filter((t) => t.declaredBy === "extension");
  const mcpTheirs = mcpTools.filter((t) => t.declaredBy === "page");
  // Deriving tools needs no browser API, only publishing them does, so they
  // are listed regardless.
  const mcpDerived = await invokeOnActiveTab("pageTools", [{}]).catch(() => ({ ok: false }));
  const mcpOffered = (mcpDerived.ok && mcpDerived.result && mcpDerived.result.tools) || [];
  const blocked = inv.ok ? null : (inv.error || "this page could not be read");
  const controls = inv.ok ? (inv.result.controls || []).filter((c) => c.label && c.confidence !== "low") : [];

  // A description's first sentence as its summary.
  const firstSentence = (t) => String(t || "").split(/(?<=\.)\s/)[0];
  const friendly = friendlyToolName;

  return {
    ok: true,
    route: route.global,
    tools: manifestTools.map((t) => t.name),
    pageControls: blocked ? null : controls.length,
    pageBlocked: blocked,
    webmcp: {
      available: !!(mcp.ok && mcp.result && mcp.result.available),
      derived: mcpOffered.length,
      published: mcpMine.length,
      declaredByPage: mcpTheirs.length,
      readFrom: (mcp.ok && mcp.result && mcp.result.readFrom) || null,
      names: mcpMine.slice(0, 8).map((t) => t.name),
    },
    display: {
      title: "What you can do here",
      subtitle: blocked
        ? `this page has not been read: ${blocked}`
        : route.global === "GENERIC"
          ? `${controls.length} controls on this page, plus ${DATA_TOOLS.length} kinds of question`
          : `${manifestTools.length} verified tools for ${route.global}, plus ${controls.length} controls found on the page`,
      stats: [],
      rows: [
        // Agents first: it is the only place this is visible at all.
        ...(mcpOffered.length || mcpTools.length ? [{
          name: "WebMCP",
          value: `${mcpOffered.length || mcpTools.length} tools`,
          meta: mcpTheirs.length
            ? `${mcpTheirs.length} declared by this site, ${mcpOffered.length} derived from it`
            : mcp.ok && mcp.result && !mcp.result.available
              ? `derived from this page - this browser cannot publish them (no modelContext API), but a model is offered them`
              : `${mcpOffered.length} derived from this page, ${mcpMine.length} published for other agents`,
        }] : []),
        ...manifestTools.slice(0, 10).map((t) => ({
          name: friendly(t.name), value: "action", meta: firstSentence(t.description).slice(0, 70),
        })),
        ...controls.slice(0, 6).map((c) => ({
          name: c.label.slice(0, 40), value: c.kind || "control", meta: c.selector,
        })),
        ...DATA_TOOLS.slice(0, 4).map((t) => ({
          name: friendly(t.name), value: "question", meta: firstSentence(t.description).slice(0, 70),
        })),
      ],
      note: "ask in plain English - name a control to use it, or a place and a measurement to look it up",
      source: route.global,
    },
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target === "offscreen") return; // that message is for offscreen.js, not this listener

  if (msg.type === "invoke") {
    (async () => {
      try {
        sendResponse(await invokeOnActiveTab(msg.fn, msg.args));
      } catch (err) {
        sendResponse({ ok: false, error: String((err && err.message) || err) });
      }
    })();
    return true; // keep the channel open for the async response above
  }

  if (msg.type === "ask") {
    (async () => {
      const plan = planTool(msg.instruction || "");
      if (!plan) {
        sendResponse({ ok: false, error: "the stub planner didn't recognize that instruction (it only knows a handful of fixed phrases, see PLANNER_RULES)" });
        return;
      }
      try {
        const result = await invokeOnActiveTab(plan.fn, plan.args);
        sendResponse({ ...result, plannedCall: plan });
      } catch (err) {
        sendResponse({ ok: false, error: String((err && err.message) || err), plannedCall: plan });
      }
    })();
    return true;
  }

  if (msg.type === "benchmarkPlanners") {
    (async () => {
      try {
        const out = await benchmarkPlanners(msg.options || {});
        const s2 = out.scorer || {};
        const m2 = out.modelScore;
        const pct = (n) => (out.asked ? `${Math.round((n / out.asked) * 100)}%` : "-");
        sendResponse({
          ok: true, ...out,
          display: {
            title: out.asked ? `${out.asked} reworded asks on ${out.cases} controls` : "nothing to compare",
            subtitle: out.asked
              ? ["asks worded to avoid the control's own words",
                `keyword scorer ${pct(s2.right)} right`,
                m2 ? `${out.model} ${pct(m2.right)} right` : `${out.model || "the model"} was not ready`,
                m2 ? `${(m2.medianMs / 1000).toFixed(1)}s a decision vs ${s2.medianMs}ms` : null,
              ].filter(Boolean).join(" \u00b7 ")
              : String(out.note || ""),
            stats: [
              { label: "asks", value: String(out.asked || 0) },
              { label: "scorer", value: pct(s2.right) },
              ...(m2 ? [{ label: "model", value: pct(m2.right) }] : []),
              ...(m2 ? [{ label: "silent", value: pct(m2.silent) }] : []),
            ],
            // Every ask is listed, so the totals can be checked row by row.
            rows: (out.rows || []).map((r) => ({
              name: String(r.ask).slice(0, 44),
              value: `${r.scorerRight ? "S" : "-"}${r.modelSaidNothing === null ? "" : (r.modelRight ? "M" : (r.modelSaidNothing ? "\u2013" : "x"))}`,
              meta: [r.scorerRight ? null : `scorer: ${r.scorer || "nothing"}`,
                r.modelSaidNothing === null ? null
                  : r.modelRight ? null : `model: ${r.model || "nothing"}`,
              ].filter(Boolean).join(" | ") || `both found "${String(r.target).slice(0, 24)}"`,
              tone: r.modelRight && r.scorerRight ? "ok"
                : (r.modelRight || r.scorerRight) ? "warn" : "alert",
            })),
            source: out.route || "this page",
          },
        });
      } catch (err) {
        sendResponse({ ok: false, error: String((err && err.message) || err) });
      }
    })();
    return true;
  }

  // The offscreen half of the speed test (the panel runs the same prompt and
  // compares). llmRelease: free the GPU so something else can measure alone.
  if (msg.type === "llmRelease") {
    (async () => {
      await releaseOffscreenModel();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === "llmBenchOffscreen") {
    (async () => {
      try {
        await ensureOffscreenDocument();
        const r = await chrome.runtime.sendMessage({ target: "offscreen", type: "llmBench" });
        sendResponse(r || { ok: false, error: "the offscreen document did not answer" });
      } catch (err) {
        sendResponse({ ok: false, error: String((err && err.message) || err) });
      }
    })();
    return true;
  }

  if (msg.type === "llmSwitchModel") {
    (async () => {
      const want = await chrome.storage.local.get("llmModelId")
        .then((g) => g.llmModelId).catch(() => null);
      if (want) {
        const done = await switchModelTo(want);
        if (msg.warm) warmModel().catch(() => {});
        sendResponse({ ok: true, model: done.model });
        return;
      }
      await releaseOffscreenModel();
      // A newly chosen model starts loading now, not silently on the next ask.
      if (msg.warm) warmModel().catch(() => {});
      sendResponse({ ok: true, model: await chrome.storage.local.get("llmModelId")
        .then((g) => g.llmModelId || null).catch(() => null) });
    })();
    return true;
  }

  // Debug: run a hand-written tool call through the exact path a model's output
  // takes (name lookup, argument reordering, injection, the page bridge), with
  // no model involved.
  if (msg.type === "runToolCall") {
    (async () => {
      // Also reached from a confirmation button, so a destructive tool called this
      // way has been agreed to.
      const finish = (res) => {
        debugLog("[runToolCall]", msg.toolCall, "->", res);
        sendResponse(res);
      };
      try {
        const [tab] = await askTabQuery();
        if (!tab || !tab.url) throw new Error("no active tab");
        const route = routeFor(tab.url);
        const call = msg.toolCall || {};
        // thenSubmit is honoured here too.
        const after = call.thenSubmit ? { name: "pageSubmit", args: { selector: call.args.selector } } : null;
        const result = await runVerified(route.global, { name: call.name, args: call.args });
        const follow = after && result.ok !== false
          ? await runVerified(route.global, after).catch((e) => ({ ok: false, error: String(e.message || e) }))
          : null;

        // Rendered as a card, not a raw payload.
        const changed = (result.verified && result.verified.changed)
          || (follow && follow.verified && follow.verified.changed);
        const what = friendlyToolName(call.name);

        // An action that navigated to an error page (a 404) is noticed, with the way
        // back offered.
        let landedBadly = null;
        // Checked only when the page actually navigated.
        const navigated = follow && follow.verified && follow.verified.navigated;
        if (navigated) {
          const now = await invokeOnActiveTab("readPage", []).catch(() => ({ ok: false }));
          if (now.ok) {
            const headline = `${now.result.title || ""} ${(now.result.headings || [])[0] || ""}`.toLowerCase();
            if (/\b(not found|404|page can.?t be found|error)\b/.test(headline)) {
              landedBadly = (now.result.title || "an error page").slice(0, 60);
            }
          }
        }
        if (landedBadly) {
          finish({
            ok: false, toolCall: msg.toolCall, landedOn: landedBadly,
            error: `That left the page on "${landedBadly}".`,
            display: {
              title: "That went somewhere wrong",
              subtitle: `submitting it landed on "${landedBadly}" - this site's search is driven by its own script, not by the form`,
              stats: [], rows: [],
              choices: [{ label: "Go back", hint: "return to the page you were on",
                call: { name: "pageBack", args: {} } }],
              source: "this page",
            },
          });
          return;
        }
        finish({
          ...result, plannedBy: "hand-written", toolCall: msg.toolCall, follow: follow || undefined,
          display: {
            title: msg.label || what,
            subtitle: follow
              ? (follow.ok === false ? `${what}, but submitting failed: ${String(follow.error || "").slice(0, 60)}`
                : changed ? "done - the page responded" : "done, but nothing on the page changed")
              : changed ? "done - the page responded" : "done, but nothing on the page changed",
            stats: [],
            rows: Object.entries(call.args || {})
              .filter(([k]) => k !== "selector")
              .map(([k, v]) => ({ name: k, value: String(v).slice(0, 40), meta: "" })),
            caveat: changed ? undefined : "if the page needed a moment, ask again",
            source: "this page",
          },
        });
      } catch (err) {
        finish({ ok: false, error: String((err && err.message) || err), toolCall: msg.toolCall });
      }
    })();
    return true;
  }

  // Debug: what a model would be handed for this page (its tools and context).
  // Also "what can I do here?".
  if (msg.type === "capabilities") {
    (async () => {
      try {
        sendResponse(await buildCapabilities());
      } catch (err) {
        sendResponse({ ok: false, error: String((err && err.message) || err) });
      }
    })();
    return true;
  }

  if (msg.type === "askHistory") {
    (async () => { sendResponse({ ok: true, history: await readHistory() }); })();
    return true;
  }

  if (msg.type === "clearHistory") {
    (async () => {
      await chrome.storage.local.set({ [HISTORY_KEY]: [] });
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === "showContext") {
    (async () => {
      try {
        const [tab] = await askTabQuery();
        if (!tab || !tab.url) throw new Error("no active tab");
        const route = routeFor(tab.url);
        const context = await buildContext(route.global);
        sendResponse({
          ok: true,
          calledOn: route.global,
          tools: toolsFor(route.global).map((d) => d.name),
          context,
        });
      } catch (err) {
        sendResponse({ ok: false, error: String((err && err.message) || err) });
      }
    })();
    return true;
  }

  // cancelAsk: stop a running ask.
  if (msg.type === "cancelAsk") {
    // Without an id: whatever is still running, latest first.
    const a = msg.askId ? liveAsks.get(msg.askId)
      : (activeAsk && !activeAsk.done && !activeAsk.cancelled ? activeAsk
        : [...liveAsks.values()].reverse().find((x) => !x.done && !x.cancelled) || activeAsk);
    if (!a || a.done || a.cancelled) {
      // Nothing alive under that id (a worker restart): its entry is closed so the
      // panel stops waiting.
      if (msg.askId && !a) {
        readHistory().then((h) => {
          const e = h.find((x) => x.id === msg.askId);
          if (e && e.status === "running") {
            return recordAsk(msg.askId, e.instruction, { status: "error", plannedBy: "cancelled", error: "cancelled",
              display: { title: "Cancelled", subtitle: "it had already stopped running", stats: [], rows: [], source: "this page" } });
          }
          return null;
        }).catch(() => {}).finally(() => sendResponse({ ok: true, nothingRunning: true, cleared: true }));
        return true;
      }
      sendResponse({ ok: true, nothingRunning: true });
      return false;
    }
    a.cancelled = true;
    for (const wake of a.wakers.splice(0)) { try { wake(); } catch (e) { /* gone */ } }
    // The model stops too, so the next request does not queue behind it.
    try { const p = chrome.runtime.sendMessage({ target: "panel", type: "panelInterrupt" }); if (p && p.catch) p.catch(() => {}); } catch (e) { /* no panel */ }
    const cancelled = {
      ok: false, cancelled: true, plannedBy: "cancelled", error: "cancelled",
      display: { title: "Cancelled", subtitle: "stopped at your request - anything already done on the page stays as it is",
        stats: [], rows: [], source: "this page" },
    };
    try { a.respond(cancelled); }
    catch (e) {
      // Stopped before the request had set itself up: answered directly.
      a.done = true;
      recordAsk(a.id, a.instruction, { status: "error", plannedBy: "cancelled", display: cancelled.display, error: "cancelled" });
      try { a.sendResponse(cancelled); } catch (e2) { /* the caller is gone */ }
      tellPanel({ type: "agentProgress", done: true });
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "smartAsk") {
    (async () => {
      // The panel may close before a slow answer arrives, so every outcome is also
      // logged to the service worker console. The ask is recorded as running before
      // the work starts.
      lastDecisionBy = null;
      doorsOpenedThisAsk = new Set();
      doorsLeftThisAsk = [];
      const askId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      recordAsk(askId, msg.instruction, { status: "running" });
      const thisAsk = { id: askId, cancelled: false, done: false, wakers: [], instruction: String(msg.instruction || ""), sendResponse,
        respond: (r) => respond(r), modelBy: Date.now() + askModelBudgetMs(msg.instruction) };
      activeAsk = thisAsk;
      liveAsks.set(askId, thisAsk);
      const [startTab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
      if (startTab && startTab.id) thisAsk.tabId = startTab.id;
      // The page reader is told what is being asked. The whole sentence is what
      // the card shows; the paths below see the action half, and the question is
      // answered once it has responded.
      const askedAs = String(msg.instruction || "");
      const thenAsk = /^\s*(?:model|baseline):/i.test(askedAs) ? null : actThenAsk(askedAs);
      if (thenAsk) msg = { ...msg, instruction: thenAsk.act };
      // Restated plainly for the paths below; the card keeps the original words.
      if (!/^\s*(?:model|baseline):/i.test(askedAs)) {
        const said = String(msg.instruction || "");
        let labels = [];
        if (needsNamesToRestate(said)) {
          const inv = await invokeOnActiveTab("inventory", [{ includeHidden: true }]).catch(() => null);
          labels = ((inv && inv.ok && inv.result && inv.result.controls) || []).map((c) => String(c.label || ""));
        }
        const plain = restateRequest(said, labels);
        if (plain !== plainlyPut(said)) { debugLog(`[restate] "${said}" -> "${plain}"`); msg = { ...msg, instruction: plain }; }
      }
      await invokeOnActiveTab("setRequest", [String(msg.instruction || "")]).catch(() => null);
      forgetPageTools();

      // Every answer carries a card, whichever path produced it.
      let tab = null, route = null;
      const cardFor = (res) => {
        const inner = res.display || (res.result && res.result.display);
        if (inner) return inner;
        const r = res.result || {};
        let title = "Done";
        try {
          title = res.error ? "That did not work"
            : friendlyToolName((res.toolCall && res.toolCall.name) || res.plannedBy || "Done");
        } catch (e) { /* a card is not worth a crash */ }
        return {
          title: String(title).slice(0, 60),
          subtitle: res.error ? String(res.error).slice(0, 140)
            : res.modelReply ? String(res.modelReply).slice(0, 140)
            : typeof r.itChanged === "boolean"
              ? `${r.control}: ${r.was} \u2192 ${r.now}`
              : "it ran, but nothing here says what changed",
          stats: [], rows: [],
          note: res.plannedBy ? `answered by ${res.plannedBy}` : "",
          // Some paths answer before the route has been worked out.
          source: (route && route.global) || "this page",
        };
      };
      // Why the model did not answer, where it did not (e.g. still loading).
      let modelSkipped = null;
      // A site rule that fired and failed, mentioned when nothing else worked.
      let ruleTried = null;
      // What was planned, kept even when something else answered.
      let plannedTool = null;
      // Whether the model was asked at all.
      let modelTried = false;
      // Which model, and what it said.
      let modelUsed = null;
      let modelSaid = null;
      // Asked and never answered (timed out or unusable), as distinct from refusing.
      let modelNeverAnswered = false;
      // Why the run stopped, in its own words.
      let modelGaveUp = null;
      // Timing on every card.
      const askBegan = Date.now();
      let answeredAfter = false;
      // The "and tell me" half runs after respond(); the ask stays open until it
      // has (for cancel and keep-alive).
      let afterAnswer = null;
      const respond = (res) => {
        // After a cancel, later results are not shown over "Cancelled".
        if (thisAsk.cancelled && !res.cancelled) return;
        if (res.cancelled) answeredAfter = true;
        if (thenAsk && !answeredAfter) {
          answeredAfter = true;
          afterAnswer = answerAfterActing(res, thenAsk.ask)
            .then((merged) => respond(merged))
            .catch((e) => respond({ ...res,
              error: res.error || `the action ran; reading the page failed: ${(e && e.message) || e}` }));
          return;
        }
        if (plannedTool && !res.toolCall && !res.plannedCall) res.toolCall = plannedTool;
        const display = cardFor(res);
        // A slow-decision hint, when one decision cost more than 12 s.
        if (display && lastTurnMs > 12000 && res.plannedBy === "model") {
          const hint = slowDecisionHint(lastTurnMs,
            modelStatusCache.value && modelStatusCache.value.gpu);
          display.note = display.note ? `${display.note} - ${hint}` : hint;
        }
        // Prefill vs decode time, and which window decided.
        if (display && lastDecisionBy && (res.plannedBy === "model" || modelTried)) {
          display.stats = [...(display.stats || [])];
          display.stats.push({ label: "decided in", value: String(lastDecisionBy).slice(0, 70) });
        }
        if (display && lastTurnCost && res.plannedBy === "model") {
          const c = lastTurnCost;
          display.stats = [...(display.stats || [])];
          if (c.promptTokens != null) {
            display.stats.push({ label: "prompt", value: `${c.promptTokens} tok`
              + (c.prefillPerS ? ` @ ${Math.round(c.prefillPerS)}/s` : "") });
          }
          if (c.replyTokens != null) {
            display.stats.push({ label: "reply", value: `${c.replyTokens} tok`
              + (c.decodePerS ? ` @ ${Math.round(c.decodePerS)}/s` : "") });
          }
        }
        const took = Date.now() - askBegan;
        /* The card's facts as numbers (res.metrics), so results can be written up
         * without parsing display strings.
         */
        res.metrics = {
          instruction: askedAs,
          at: new Date().toISOString(),
          tookMs: took,
          ok: res.ok !== false,
          plannedBy: res.plannedBy || null,
          modelTried,
          model: modelUsed || null,
          decidedIn: lastDecisionBy || null,
          modelSaid: modelSaid ? String(modelSaid).slice(0, 300) : null,
          error: res.error ? String(res.error).slice(0, 200) : null,
          answer: (res.display && res.display.answer) ? String(res.display.answer).slice(0, 800) : null,
          turnMs: lastTurnMs || null,
          promptTokens: (lastTurnCost && lastTurnCost.promptTokens) ?? null,
          replyTokens: (lastTurnCost && lastTurnCost.replyTokens) ?? null,
          prefillPerS: (lastTurnCost && lastTurnCost.prefillPerS) ?? null,
          decodePerS: (lastTurnCost && lastTurnCost.decodePerS) ?? null,
          firstTokenS: (lastTurnCost && lastTurnCost.firstTokenS) ?? null,
          route: (route && route.global) || null,
          url: (tab && tab.url) || null,
          steps: Array.isArray(res.steps) ? res.steps.length : null,
          changed: !!(res.verified && res.verified.changed),
          // What was actually pressed, by name.
          acted: (() => {
            const names = [];
            for (const h of (Array.isArray(res.steps) ? res.steps : [])) {
              if (h && h.label && (h.ok !== false)) names.push(String(h.label).slice(0, 80));
            }
            const d = res.display || {};
            if (!d.answer && d.title && res.ok !== false) names.push(String(d.title).slice(0, 80));
            return [...new Set(names)];
          })(),
        };
        if (display && took > 1500) {
          display.stats = [...(display.stats || [])];
          if (!display.stats.some((x) => x.label === "took")) {
            display.stats.push({ label: "took", value: `${(took / 1000).toFixed(1)}s` });
          }
        }
        const why = [
          modelSkipped && !/^(?:model|plan)$/.test(res.plannedBy) && res.plannedBy !== "baseline" ? modelSkipped : null,
          // The model was asked and got nowhere, so the baseline answered: said so.
          !modelSkipped && modelTried && !/^(?:model|plan|choice|page-data)$/.test(res.plannedBy)
            ? `${modelUsed ? modelName(modelUsed) : "the local model"} planned nothing here,`
              + " so this is the keyword baseline"
              + (modelSaid ? ` - it replied: ${String(modelSaid).slice(0, 120)}` : "")
            : null,
          res.ok === false && ruleTried ? ruleTried : null,
        ].filter(Boolean).join(" - ");
        if (display && why) display.note = display.note ? `${display.note} - ${why}` : why;
        // The source line names the model that was asked.
        if (display && modelTried && modelUsed && !/^(?:model|plan|choice|page-data)$/.test(res.plannedBy)) {
          display.source = `${display.source || route.global} - asked ${modelName(modelUsed)}`;
        }
        debugLog(`[smartAsk] "${msg.instruction}" ->`, res);
        recordAsk(askId, askedAs, {
          status: res.ok === false ? "error" : "done",
          plannedBy: res.plannedBy,
          display,
          error: res.error,
          hint: res.hint,
        });
        thisAsk.done = true;
        sendResponse({ ...res, display });
        // The progress line is taken down by whoever put it up.
        tellPanel({ type: "agentProgress", done: true });
      };
      const stopKeepAlive = keepAlive();
      try {
        [tab] = await askTabQuery();
        if (!tab || !tab.url) throw new Error("no active tab");
        route = routeFor(tab.url);

        // "model: <instruction>" skips every cheap path and puts it to the model.
        const forceModel = /^\s*model:\s*/i.test(msg.instruction || "");
        // "baseline:" forces the keyword scorer, kept so the two can be compared on
        // the same pages.
        const forceBaseline = /^\s*baseline:\s*/i.test(msg.instruction || "");
        const wanted = plainlyPut(String(msg.instruction || "")
          .replace(/^\s*model:\s*/i, "").replace(/^\s*baseline:\s*/i, ""));
        // A condition must be read before anything is pressed, so no shortcut runs.
        const conditional = !forceBaseline && IS_CONDITIONAL.test(wanted);
        // What is wanted, without what is ruled out; the model still sees the whole
        // request.
        const wantedOnly = String(wanted).replace(RULED_OUT, " ").replace(/\s+/g, " ").trim() || wanted;

        // "decide choice" / "decide plan": which way the model is asked.
        const modeSet = String(wanted).match(/^\s*decide\s+(?:by\s+)?(choice|plan)\s*$/i);
        if (modeSet) {
          await chrome.storage.local.set({ decisionMode: modeSet[1].toLowerCase() }).catch(() => {});
          respond({ ok: true, plannedBy: "settings", display: { title: `decisions: ${modeSet[1].toLowerCase()}`, stats: [], rows: [], source: "settings",
            subtitle: modeSet[1].toLowerCase() === "choice" ? "the model chooses each step from the page's controls" : "the model plans, with the page's own rules first" } });
          return;
        }
        // The model plans where it can; everything below runs when it cannot, or
        // under "baseline:". A date and a field that takes one need no model.
        if (!forceBaseline && !forceModel && !conditional && !ASKING_TO_READ.test(wanted)
            && splitIntoSteps(wanted).length === 1 && /\b\d{5}\b/.test(wanted)) {
          const zinv = await readInventory();
          const zipped = zipBoxFor(wanted, (zinv.ok && zinv.result && zinv.result.controls) || []);
          if (zipped) {
            const sent = await fillZipAndSend(route.global, zipped.box, zipped.zip);
            if (sent && sent.ok !== false) {
              respond({
                ...sent, ok: true, plannedBy: "exact-match",
                toolCall: { name: "pageFill", args: { selector: zipped.box.selector, text: zipped.zip } },
                steps: [{ did: `typed ${zipped.zip} and submitted it`, ok: true, changed: true, label: zipped.box.label }],
                display: {
                  title: `${zipped.zip}`,
                  subtitle: `typed into "${String(zipped.box.label).slice(0, 50)}" and submitted`,
                  stats: [], rows: [], source: "this page",
                  note: "a ZIP code and a box that takes one, so this did not wait for the model",
                },
              });
              return;
            }
          }
        }
        const wantDate = looksLikeDate(wanted) ? isoDateFrom(wanted) : null;
        if (wantDate && !forceBaseline && !forceModel && !conditional) {
          const dinv = await readInventory();
          const fields = ((dinv.ok && dinv.result && dinv.result.controls) || [])
            .filter((c) => !c.disabled && !c.hidden
              && (String(c.type || "").toLowerCase() === "date" || c.dateLike));
          // Exactly one date field, or it is a guess.
          if (fields.length === 1) {
            const f = fields[0];
            const call = { name: "pageFill", args: { selector: f.selector, text: wantDate } };
            const ran = await runVerified(route.global, call);
            if (ran.ok !== false) {
              respond({
                ...ran, ok: true, plannedBy: "date-field", toolCall: call,
                display: {
                  title: String(f.label || "Date").slice(0, 60),
                  subtitle: `${f.label || "date"} set to ${wantDate}`,
                  stats: [], rows: [], source: "this page",
                },
              });
              return;
            }
          } else if (fields.length > 1) {
            respond({
              ok: false, plannedBy: "date-field",
              error: `this page has ${fields.length} fields that take a date - say which`,
              display: {
                title: "which date?",
                subtitle: `${fields.length} fields on this page take a date`,
                stats: [],
                rows: fields.slice(0, 6).map((f) => ({
                  name: String(f.label || "date").slice(0, 50), value: "", meta: "", tone: "warn",
                })),
                source: "this page",
              },
            });
            return;
          }
          // No date field: said so, rather than searching for a place.
        }

        // "diagnose" never waits on a planner.
        if (/^\s*(diagnose|diagnostics?|debug|self ?test|why (is it |isn.t it )?(not )?working)\b/i.test(wanted)) {
          respond(await runDiagnostics());
          return;
        }

        // "use qwen", "use 3b": stores the choice and says what is loaded now.
        const useModel = wanted.match(/^\s*use\s+(?:the\s+)?([a-z0-9. ]+?)\s*(?:model)?\s*$/i);
        if (useModel) {
          const picked = globalThis.WC_MODEL_BY_WORDS(useModel[1]);
          const pick = picked ? picked.id : null;
          // Only when a model is actually named ("use a linear scale" is about the page).
          if (!pick && !/\bmodel\b/i.test(wanted)) {
            // fall through to the paths that act on the page
          } else if (!pick) {
            respond({ ok: false, error: `no model called "${useModel[1]}"`,
              display: { title: "which model?",
                subtitle: `try: ${globalThis.WC_MODELS.map((m) => `use ${m.aliases[0]}`).join(", ")}`,
                stats: [], rows: [], source: "settings" } });
            return;
          } else {
          await switchModelTo(pick);
          const now = await modelStatus({ maxAgeMs: 0 });
          respond({ ok: true, plannedBy: "settings",
            display: {
              title: modelName(pick),
              subtitle: `stored - it loads on the next instruction`,
              stats: [], rows: [
                { name: "asked for", value: modelName(pick), meta: pick, tone: "ok" },
                { name: "loaded now", value: modelName(now && now.model), meta:
                  now && now.ready ? "ready" : (now && now.loading ? "loading" : "not started"),
                  tone: (now && now.model) === pick ? "ok" : "warn" },
              ],
              note: "ask again in a moment - the weights download once per model",
              source: "settings",
            } });
          return;
          }
        }

        // Instant where nothing needs judgment: one clause, an instruction, a pick
        // clearly ahead whose own name covers every subject word. Likewise a value
        // that exactly one option on the page is called, and "search X" with one
        // search box.
        let askedSearch = SEARCH_CLAUSE.test(String(wanted));
        let searchSaid = wanted;
        if (!askedSearch && !forceBaseline && !forceModel && !conditional && splitIntoSteps(wanted).length === 1) {
          const inv0 = await readInventory();
          const goto = placeSearchFor(wanted, (inv0.ok && inv0.result && inv0.result.controls) || []);
          if (goto) { searchSaid = `search ${goto.box.label} for ${goto.place}`; askedSearch = true; }
        }
        if (askedSearch && !forceBaseline && !forceModel && !conditional && splitIntoSteps(wanted).length === 1) {
          const did = await searchClause(route.global, searchSaid).catch(() => null);
          if (did) {
            respond({
              ok: true, plannedBy: "exact-match", verified: did.verified,
              toolCall: { name: "pageSubmit", args: { selector: did.box.selector } },
              display: {
                title: `searched for "${did.words.slice(0, 40)}"`,
                subtitle: `put into ${did.box.label || "this page's search"} and submitted`,
                stats: [], rows: [],
                note: "this page has a search box, so this did not wait for the model",
                source: "this page",
              },
            });
            return;
          }
        }
        // One clause settled by the page, through the same resolver as chain steps.
        if (!forceBaseline && !forceModel && !conditional && isCommand(wanted) && splitIntoSteps(wanted).length === 1) {
          const step = await resolveStep(route.global, wanted, { narrow: true, exact: false }).catch(() => null);
          // Only where the match covers the sentence; leftover words go to the model.
          const covered = new Set(meaningfulWords(String((step && step.did) || "")));
          const leftOver = step ? meaningfulWords(wanted).filter((w) => !covered.has(w) && !CONTROL_VERB.test(w) && w.length > 2) : [];
          const modelHere = leftOver.length >= 2 ? await modelStatus().catch(() => null) : null;
          if (step && step.kind !== "search" && !(modelHere && modelHere.ready)) {
            respond({ ok: true, plannedBy: "exact-match", display: {
              title: String(step.did || wanted).slice(0, 60),
              subtitle: step.unconfirmed ? "pressed, though nothing on the page visibly changed" : (step.outcome || "named on the page"),
              stats: [], rows: [], note: "so this did not wait for the model", source: "this page" } });
            return;
          }
        }

        // One named control: what a clause in a sequence can do, a one-clause
        // instruction can too (exact label, misspelling, stem, ordinal row). A bare
        // control name with no verb counts as an instruction; questions are excluded.
        const bareName = !ASKING_TO_READ.test(wanted) && !CONTROL_VERB.test(wanted);
        if (!forceBaseline && !forceModel && !conditional && (isCommand(wanted) || bareName)
            && splitIntoSteps(wanted).length === 1) {
          const rinv = await readInventory();
          const { named, n, word, how } = namedByClause(
            ((rinv.ok && rinv.result && rinv.result.controls) || []), wanted);
          if (named.length === 1 && n !== null && word && !nthOf(named[0], n)) {
            const label = String(named[0].label || "").slice(0, 40);
            const count = Number(named[0].count) || 1;
            respond({ ok: false, error: `this page has ${count} of "${label}" and no ${word}`,
              display: { title: `no ${word}`, subtitle: `this page has ${count} of "${label}"`,
                stats: [], rows: [], source: "this page" } });
            return;
          }
          // Only where the exact-name paths below would miss: a misspelling, a stem,
          // an ordinal, the page's own word, or a named control behind a menu.
          const onlyOne = named.length === 1 ? named[0] : null;
          const behindADoor = !!(onlyOne && onlyOne.hidden && onlyOne.revealedBy);
          const did = (onlyOne && how && (how !== "exact" || behindADoor))
            ? await actOnExactlyNamedClause(route.global, wanted).catch(() => null)
            : null;
          if (did) {
            respond({ ok: true, plannedBy: "exact-match",
              // The card uses the label as it was when pressed.
              display: {
                title: String((onlyOne && onlyOne.label) || did.label || wanted).slice(0, 60),
                subtitle: did.unconfirmed
                  ? `${(onlyOne && onlyOne.label) || did.label} pressed - the page did not visibly change`
                  : `${(onlyOne && onlyOne.label) || did.label} done`,
                stats: [], rows: [],
                note: "the request names this control word for word, so this did not wait for the model",
                source: "this page",
              } });
            return;
          }
        }

        // A whole date against Year/Month/Day lists.
        if (!forceBaseline && !forceModel && !conditional && isCommand(wanted) && splitIntoSteps(wanted).length === 1) {
          const dinv = await readInventory();
          const dated = dateGroupPlan(wanted, (dinv.ok && dinv.result && dinv.result.controls) || []);
          if (dated) {
            const rows = [];
            for (const d of dated) {
              const r = await runSetToPlan(route.global, d).catch(() => null);
              rows.push({ name: d.label, value: r ? "set" : "failed", tone: r ? "ok" : "warn" });
              if (!r) break;
            }
            if (rows.every((x) => x.value === "set")) {
              respond({ ok: true, plannedBy: "exact-match", display: {
                title: rows.map((x) => String(x.name).split(": ").pop()).join(" ").slice(0, 60),
                subtitle: rows.map((x) => x.name).join("; "), stats: [], rows,
                note: "a date said whole, set list by list, so this did not wait for the model", source: "this page",
              } });
              return;
            }
          }
        }

        let instantOption = null;
        if (!forceBaseline && !forceModel && !conditional && isCommand(wanted)
            && splitIntoSteps(wanted).length === 1) {
          const oinv = await readInventory();
          const flatO = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
          const said = flatO(wanted);
          // A control named word for word beats a value found inside a list.
          const LEAD_O = /^\s*(?:please\s+)?(?:click|press|tap|select|choose|pick|set|toggle|enable|disable|check|tick|open|show|hide)\s+/i;
          const bareO = flatO(String(wanted).replace(LEAD_O, ""));
          const namedExactly = ((oinv.ok && oinv.result && oinv.result.controls) || [])
            .some((c) => {
              if (c.disabled || c.hidden || c.confidence === "low") return false;
              const l = flatO(c.label);
              return !!l && (l === bareO || l === said);
            });
          const saidWords = said.split(" ").filter(Boolean);
          // A misspelled leading verb comes off.
          if (saidWords.length > 1 && looksLikeMisspelledVerb(saidWords[0])) saidWords.shift();
          const hits = [];
          for (const c of ((oinv.ok && oinv.result && oinv.result.controls) || [])) {
            if (c.disabled) continue;
            const ownLabel = flatO(c.label);
            for (const o of (c.options || [])) {
              const t = flatO(o.text || o.value);
              if (!t || t.length < 4) continue;
              // A list's placeholder is not one of its values.
              if (ownLabel.includes(t) || !String(o.value ?? "").trim()) continue;
              const spoken = said.includes(t)
                || (t.length >= 5 && saidWords.some((w) => w.startsWith(t)));
              if (spoken) hits.push({ control: c, option: o.text || o.value, text: t });
            }
          }
          const distinct = [...new Set(hits.map((h) => h.text))];
          if (distinct.length === 1) {
            const holders = [...new Set(hits.map((h) => h.control.selector))];
            // Only where the value is part of what was said, not all of it.
            const wholeThing = distinct[0] === bareO || distinct[0] === said;
            // Nor when a word of the request is a control's whole name.
            const namedByWord = ((oinv.ok && oinv.result && oinv.result.controls) || []).some((c) => {
              const l = flatO(c.label);
              // A switch or button of that one name, not the list's own label.
              const pressable = /^(?:radio|checkbox|button|submit)$/.test(String(c.type || c.kind || "").toLowerCase());
              return pressable && l && l !== distinct[0] && !/\s/.test(l) && l.length >= 3 && !CONTROL_VERB.test(l) && !c.disabled
                && c.selector !== hits[0].control.selector && saidWords.includes(l);
            });
            if (holders.length === 1 && (wholeThing || !namedExactly) && !namedByWord) instantOption = hits[0];
            // Not when the rest of the request names an option elsewhere.
            if (instantOption) {
              const used = new Set([...flatO(instantOption.option).split(" "), ...flatO(instantOption.control.label).split(" ")]);
              const left = saidWords.filter((w) => w.length > 2 && !used.has(w) && !CONTROL_VERB.test(w) && !/^(?:the|and|for|with|from|this|that|list|menu|option)$/.test(w));
              const elsewhere = ((oinv.ok && oinv.result && oinv.result.controls) || []).some((c) => c !== instantOption.control
                && (c.options || []).some((o) => left.some((w) => ` ${flatO(o.text || o.value)} `.includes(` ${w} `))));
              if (elsewhere) instantOption = null;
            }
          }
        }
        if (instantOption) {
          // Behind a panel: open the way in first.
          if (instantOption.control.hidden && instantOption.control.revealedBy) {
            await invokeOnActiveTab("openDisclosure", [instantOption.control.revealedBy])
              .catch(() => null);
            forgetPageTools();
          }
          const call = { name: "pageSelectOption",
            args: { selector: instantOption.control.selector, value: instantOption.option } };
          const ran = await runVerified(route.global, call);
          const rr = (ran && ran.result) || {};
          const moved = didItMove(ran);
          // Read the list back to confirm the value.
          const reread = await readInventory();
          const nowIs = ((reread.ok && reread.result && reread.result.controls) || [])
            .find((c) => c.selector === instantOption.control.selector);
          const holdsIt = nowIs && (nowIs.options || []).some(
            (o) => String(o.text || o.value) === String(instantOption.option) && o.selected);
          const settledOn = holdsIt
            || String(rr.now || "") === String(instantOption.option)
            || moved;
          // "and press go": the list's own button is pressed after it.
          let pressed = null;
          if (ran.ok !== false && settledOn && THEN_PRESS_GO.test(wanted)
              && !(ran.result && ran.result.navigated)) {
            // The button the request names, and only that one.
            const named = (String(wanted).match(THEN_PRESS_GO) || [""])[0]
              .replace(/^.*?\b(?:press|click|hit|tap)\s+(?:the\s+)?/i, "").replace(/\s+button\b.*$|[.!\s]+$/gi, "").trim();
            const sent = await runVerified(route.global,
              { name: "pageSubmit", args: { selector: instantOption.control.selector, named } }).catch(() => null);
            const how = sent && sent.result && sent.result.submitted;
            pressed = how === "button" || how === "change" ? how : null;
          }
          // The request's other values, in lists that fill once this one is set.
          const alsoSet = ran.ok !== false && settledOn && !pressed && !(ran.result && ran.result.navigated)
            ? await followSpokenOptions(route.global, wanted, [instantOption.control.selector],
              [`${instantOption.control.label || ""}: ${instantOption.option}`]).catch(() => [])
            : [];
          if (ran.ok !== false && settledOn) {
            respond({
              ...ran, ok: true, plannedBy: "exact-match", toolCall: call,
              display: {
                title: String(instantOption.option).slice(0, 60),
                subtitle: `${instantOption.control.label || "the list"} set to ${instantOption.option}`
                  + (alsoSet.length ? `; ${alsoSet.join("; ")}` : "")
                  + (pressed === "button" ? ", and its button pressed"
                    : THEN_PRESS_GO.test(wanted) && !pressed ? " - no button beside it to press" : ""),
                stats: [], rows: [],
                note: `one list on this page offers "${instantOption.option}", so this did not`
                  + " wait for the model",
                source: "this page",
              },
            });
            return;
          }
          // It did not take. The slower paths know other ways in.
        }

        let instant = null;
        if (!forceBaseline && !forceModel && !conditional && isCommand(wanted)
            && splitIntoSteps(wanted).length === 1) {
          const subject = meaningfulWords(wanted)
            .filter((w) => w.length > 2 && !verbFamily(w) && !CONTROL_VERB.test(w));
          if (subject.length) {
            const tools = await unifiedTools(route.global, wanted, { acting: true });
            // The strongest evidence: the request without its verb is the control's
            // name word for word. One match only.
            const pick = confidentPick(tools, wanted);
            // Only tools that set a state (toggle, choose...), which report their own
            // before and after. Keeps this away from doorways: an accordion named after
            // a layer belongs to the slower loop.
            const setsState = pick
              && /^(toggle|choose|select|set|pick|enable|disable|type|fill)[A-Z]/
                .test(String(pick.tool.name || ""));
            const fullyNamed = pick
              && namedCoverage(`${pick.tool.name} ${pick.tool.label || ""}`, subject)
                === subject.length;
            // Or a press, where the inventory says the control is not a doorway.
            let pressable = false;
            if (fullyNamed && !setsState && /^click/i.test(String(pick.tool.name || ""))) {
              const inv = await readInventory();
              const LEAD = /^\s*(?:please\s+)?(?:click|press|tap|open|show|view|go\s+to)\s+/i;
              const flat = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
              const whole = flat(wanted);
              const bare = flat(String(wanted).replace(LEAD, ""));
              // A verb with a typo in it is still a verb: "clcik 30 days".
              const firstOf = whole.split(" ")[0];
              const bareTypo = looksLikeMisspelledVerb(firstOf)
                ? whole.split(" ").slice(1).join(" ") : bare;
              const named = ((inv.ok && inv.result && inv.result.controls) || []).filter((c) => {
                if (c.disabled || c.hidden || c.confidence === "low") return false;
                const l = flat(c.label);
                return !!l && (l === bare || l === whole || l === bareTypo
                  || closeName(bare, l) || closeName(bareTypo, l));
              });
              // Exactly one, and not a way in to something else.
              pressable = named.length === 1 && !named[0].opensPanel;
            }
            if (fullyNamed && (setsState || pressable)) instant = pick;
          }
        }
        // Where the route's tool descriptors miss, the inventory is asked the same
        // question: is exactly one real control (not a way in) named this?
        if (!instant && !forceBaseline && !forceModel && !conditional && isCommand(wanted)
            && splitIntoSteps(wanted).length === 1) {
          const binv = await readInventory();
          const BLEAD = /^\s*(?:please\s+)?(?:click|press|tap|select|choose|pick|set|toggle|enable|disable|turn\s+(?:on|off)|switch\s+(?:on|off)|check|tick|open|show)\s+/i;
          const flatB = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
          const whole = flatB(wanted);
          const bare = flatB(String(wanted).replace(BLEAD, ""));
          // A verb with a typo in it is still a verb: "clcik 30 days".
          const firstWord = whole.split(" ")[0];
          const bareTyped = looksLikeMisspelledVerb(firstWord)
            ? whole.split(" ").slice(1).join(" ") : bare;
          // Switches only (a checkbox or radio settles it by its own state); presses
          // have nuances the path below handles. Uniqueness is judged across everything
          // the page offers, so a link and a radio with one name stay ambiguous.
          const answersTo = (c) => {
            if (c.disabled || c.hidden || c.confidence === "low" || c.opensPanel) return false;
            const l = flatB(c.label);
            return !!l && (l === bare || l === whole || l === bareTyped
              || closeName(bare, l) || closeName(bareTyped, l));
          };
          const everyMatch = ((binv.ok && binv.result && binv.result.controls) || [])
            .filter(answersTo);
          const named = everyMatch.filter(
            (c) => /^(checkbox|radio)$/.test(String(c.type || "").toLowerCase()));
          if (named.length === 1 && everyMatch.length === 1) {
            const only = named[0];
            const wantsOff = /\b(uncheck|untick|turn\s+off|switch\s+off|disable|deselect|remove|clear|hide)\b/i
              .test(wanted);
            const call = { name: "pageCheck", args: { selector: only.selector, on: !wantsOff } };
            const ran = await runVerified(route.global, call);
            const rr = (ran && ran.result) || {};
            const moved = didItMove(ran);
            const wasOn = only.checked === true;
            const settled = moved || wasOn === !wantsOff;
            if (ran.ok !== false && settled && rr.opened !== true) {
              respond({
                ...ran, ok: true, plannedBy: "exact-match", toolCall: call,
                display: {
                  title: String(only.label || "").slice(0, 60),
                  subtitle: moved ? `${only.label}: ${wasOn} \u2192 ${!wantsOff}`
                    : `${only.label} was already ${!wantsOff} - nothing to change`,
                  stats: [], rows: [{
                    name: String(only.label || "").slice(0, 50),
                    value: moved ? "changed" : "already so", meta: call.name, tone: "ok",
                  }],
                  note: "your words named one control on this page exactly, so this did not"
                    + " wait for the model",
                  source: "this page",
                },
              });
              return;
            }
          }
        }

        // A span asked for, and one control offering it ("a month" is "30 days"), on
        // any page. No verb needed ("i want a full year"); only a question is
        // excluded.
        const looksAsking = /^\s*(what|how|why|when|where|which|who|is|are|was|were|does|do|did|can|could|should|would)\b/i
          .test(wanted) || /\?\s*$/.test(wanted);
        // Requests to read are excluded too.
        const askedDays = (!forceBaseline && !forceModel && !conditional && !looksAsking
          && !ASKING_TO_READ.test(wanted) && !A_MOMENT_NOT_A_SPAN.test(wanted)
          && !A_STEP_IN_TIME.test(wanted)
          && NAMES_A_UNIT.test(wanted)
          && splitIntoSteps(wanted).length === 1) ? daysInPhrase(wanted) : null;
        if (askedDays) {
          const dinv2 = await readInventory();
          const spans = ((dinv2.ok && dinv2.result && dinv2.result.controls) || [])
            .filter((c) => !c.disabled && c.confidence !== "low" && !c.opensPanel
              && setsATimeWindow(c.label) && sameSpan(askedDays, daysInPhrase(c.label)));
          // No button offers the span but one box takes a number of days: fill it.
          // One such box only, and only where no button offers the span.
          if (!spans.length) {
            const boxes = ((dinv2.ok && dinv2.result && dinv2.result.controls) || [])
              .filter((c) => !c.disabled && TEXT_INPUT_KINDS.has(String(c.type || "").toLowerCase())
                && /\bdays?\b/i.test(String(c.label || "")) && !/\bdate\b/i.test(String(c.label || "")));
            if (boxes.length === 1) {
              const box = boxes[0];
              await revealFirst(box);
              const filled = await runVerified(route.global,
                { name: "pageFill", args: { selector: box.selector, text: String(askedDays) } });
              const sent = filled && filled.ok !== false
                ? await runVerified(route.global, { name: "pageSubmit", args: { selector: box.selector } })
                : filled;
              if (sent && sent.ok !== false) {
                respond({
                  ...sent, ok: true, plannedBy: "exact-match",
                  toolCall: { name: "pageFill", args: { selector: box.selector, text: String(askedDays) } },
                  steps: [{ did: `typed ${askedDays} into "${box.label}"`, ok: true, changed: true, label: box.label },
                    { did: "applied it", ok: true, changed: didItMove(sent), label: box.label }],
                  display: {
                    title: `${askedDays} days`,
                    subtitle: `typed ${askedDays} into "${String(box.label).replace(/:\s*$/, "")}" and applied it`,
                    stats: [], rows: [], source: "this page",
                    note: "no button here offers that span, and one box takes a number of days",
                  },
                });
                return;
              }
            }
          }
          // One only; two matching controls are a question for the model.
          if (spans.length === 1) {
            const only = spans[0];
            await revealFirst(only);
            const isSw = /^(checkbox|radio)$/.test(String(only.type || "").toLowerCase());
            const call = isSw
              ? { name: "pageCheck", args: { selector: only.selector, on: true } }
              : { name: "pageClick", args: { selector: only.selector } };
            const ran = await runVerified(route.global, call);
            const back = await readInventory();
            const now = ((back.ok && back.result && back.result.controls) || [])
              .find((c) => c.selector === only.selector);
            const settled = isSw ? (now && now.checked === true)
              : !!(ran && ran.ok !== false);
            if (settled) {
              respond({
                ...ran, ok: true, plannedBy: "exact-match", toolCall: call,
                display: {
                  title: String(only.label || "").slice(0, 60),
                  subtitle: `${only.label} is the ${askedDays === 1 ? "day" : `${askedDays} days`} asked for`,
                  stats: [], rows: [], source: "this page",
                  note: "one control on this page covers that span, so this did not wait"
                    + " for the model",
                },
              });
              return;
            }
          }
        }

        if (instant) {
          const ran = await runVerified(route.global, { name: instant.tool.name, args: instant.args });
          const r = (ran && ran.result) || {};
          // Reported, never guessed at.
          const moved = didItMove(ran);
          // Proof, or it does not answer: unproven hands on to the slower paths.
          // Asked to switch something on, only the control's own before and after is
          // proof; for a plain press, moving the page is the job.
          const ownState = r.itChanged === true
            || (r.itChanged === false && (r.now === true
              || (instant.args && instant.args.value !== undefined
                && String(r.now) === String(instant.args.value))));
          const stateAsked = STATE_COMMAND.test(wanted);
          // Opening a panel is never the answer here.
          const onlyOpened = r.opened === true;
          const proved = !onlyOpened && (stateAsked ? ownState : (ownState || moved));
          // Hand on only when the control's own state says it did not happen; an
          // unseen effect is not evidence, so that case reports and stops.
          const disproved = onlyOpened
            || (stateAsked && r.itChanged === false && !ownState);
          if (ran.ok !== false && !disproved) {
            respond({
              ...ran, ok: true, plannedBy: "exact-match",
              toolCall: { name: instant.tool.name, args: instant.args },
              display: {
                title: String(r.control || instant.tool.label || instant.tool.name).slice(0, 60),
                subtitle: [
                  typeof r.itChanged === "boolean"
                    ? (r.itChanged ? `${r.control}: ${r.was} \u2192 ${r.now}`
                      : `${r.control} was already ${r.now} - nothing to change`)
                    : moved ? "the page changed"
                    // The page signature was compared and did not move: "nothing changed".
                    : "nothing on the page changed",
                  // The doubt is about the effect, not the control, which the request named
                  // exactly.
                  proved ? null : "which a link away from here or an external"
                    + " tab would also look like",
                ].filter(Boolean).join(" \u00b7 "),
                stats: [],
                rows: [],
                note: "your words named one control on this page exactly, so this did not"
                  + " wait for the model",
                source: "this page",
              },
            });
            return;
          }
          // It could not run at all: the model gets its turn.
        }

        // Instant for compound instructions too: every clause is resolved first
        // (reading only), and if any is unclear the whole request goes to the model
        // untouched.
        if (!forceBaseline && !forceModel && !conditional && isCommand(wanted)) {
          const clauses = splitIntoSteps(wanted);
          if (clauses.length > 1 && clauses.length <= 6) {
            const certain = [];
            for (const clause of clauses) {
              const plan = await certainClausePlan(route.global, clause);
              if (!plan) { certain.length = 0; break; }
              certain.push({ clause, plan });
            }
            if (certain.length === clauses.length) {
              const rows = [];
              let anyFailed = false;
              for (const { clause, plan } of certain) {
                const already = await alreadyAsAsked(clause, plan.label).catch(() => null);
                if (already) {
                  rows.push({ name: plan.label || clause, value: "already so", meta: `${clause} - ${already}`, tone: "ok" });
                  continue;
                }
                const did = await plan.run().catch(() => null);
                if (!did) anyFailed = true;
                // A page that could not be read around the press is said so.
                rows.push({
                  name: plan.label || clause,
                  value: !did ? "failed" : did.unconfirmed ? "ran" : did.changed === false ? "nothing changed" : "done",
                  meta: did && did.unconfirmed ? `${clause} - could not check whether the page changed` : clause,
                  tone: !did ? "alert" : (did.unconfirmed || did.changed === false) ? "warn" : "ok",
                });
              }
              if (!anyFailed) {
                respond({
                  ok: true, plannedBy: "exact-match",
                  display: {
                    title: `${rows.length} steps, straight off the page`,
                    subtitle: rows.map((r) => r.name).join(" \u00b7 "),
                    stats: [], rows,
                    note: "every part of this named one control on the page exactly,"
                      + " so this did not wait for the model",
                    source: "this page",
                  },
                });
                return;
              }
              // Something did not take: report what ran and stop.
              respond({
                ok: false, plannedBy: "exact-match",
                error: "part of that did not take",
                display: {
                  title: "part of that did not take",
                  subtitle: rows.map((r) => `${r.name}: ${r.value}`).join(" \u00b7 "),
                  stats: [], rows, source: "this page",
                },
              });
              return;
            }
          }
        }

        if (!forceBaseline) {
          // Started here if nothing has started it: this request needs it.
          const status = (await startModelIfIdle().catch(() => null)) || await modelStatus();
          if (!status || !status.ready) {
            // Which model is loading, and how far along.
            const which = modelName(status && status.model);
            const enabled = await isLocalModelEnabled().catch(() => true);
            modelSkipped = !enabled ? "the local model is turned off"
              : !status ? "the local model is not answering"
              : status.hasGpu === false
                ? "this browser has no WebGPU, so the local model cannot run here"
              : status.loading || status.started
                ? `${which} is still loading${status.progress ? ` - ${status.progress}` : ""}`
                  + " - this answer came from the page's own controls"
              : `${which} has not started yet`;
            // Why it will not start, where the machine is the reason.
            const gpu = status && status.gpu;
            if (gpu && gpu.ok !== false && !(status && (status.loading || status.ready))) {
              const id = (status && status.model) || WC_DEFAULT_MODEL;
              const verdict = globalThis.WC_MODEL_FITS(id, gpu);
              if (!verdict.fits) {
                const best = globalThis.WC_BIGGEST_THAT_FITS(gpu);
                modelSkipped = `${modelName(id)} will not run here - ${verdict.why}`
                  + (best && best.id !== id
                    ? `. Say "use ${best.aliases[0]}" for ${best.name}, the largest that fits` : "");
              }
            }
          }
          // "model:" with no model ready says so rather than answering another way.
          if (forceModel && !(status && status.ready)) {
            respond({
              ok: false, plannedBy: "model",
              error: modelSkipped || "the local model is not ready",
              display: {
                title: "the model cannot answer yet",
                subtitle: String(modelSkipped || "it is not ready"),
                stats: [], rows: [],
                note: "drop the \"model:\" prefix to let the page's own controls answer instead",
                source: modelName(status && status.model),
              },
            });
            return;
          }
          if (status && status.ready) {
            modelTried = true;
            modelUsed = (status && status.model) || null;
            // The whole one-step request planned in one call; the page runs and checks
            // each step. A chain runs part by part below, each planned over the page as
            // it is then. Closed menus are peeked into once so their items are visible,
            // unless the request names something showing whole.
            {
              const shown = await readInventory();
              const showing = ((shown.ok && shown.result && shown.result.controls) || []).filter((c) => !c.hidden);
              // Or a request asking what something holds.
              if (!wholeNamedAmong(wanted, showing) || /\b(?:what|which)\b/i.test(askedAs)) {
                const peeked = await invokeOnActiveTab("peekClosed", [{}]).catch(() => null);
                const seen = (peeked && peeked.ok && peeked.result && peeked.result.peeked) || [];
                if (seen.length) {
                  forgetPageTools();
                  debugLog(`[peek] ${seen.map((x) => `${x.menu}: ${x.items}`).join("; ")}`);
                }
              }
            }
            if (!ASKING_TO_READ.test(wanted) && !QUESTION_LED.test(wanted) && splitIntoSteps(wanted).length <= 1) {
              const looked = await sectionsFirst(route.global, wanted).catch(() => null);
              if (looked) { respond(looked); return; }
              // Choice mode where the page could not settle it; unsure or no pick goes to
              // the planner.
              if (await decisionMode() === "choice" && !carriesAValue(wanted)) {
                const chosen = await chooseAndAct(route.global, wanted).catch((e) => { debugLog(`[choice] threw: ${String((e && e.message) || e)}`); return null; });
                if (chosen) { respond(choiceCard(route.global, wanted, chosen, modelName(modelUsed))); return; }
              }
              const plan = await planWithModel(route.global, wanted).catch((e) => { debugLog(`[plan] threw: ${String((e && e.message) || e)}`); return null; });
              if (plan) {
                const unchecked = plan.history.filter((h) => h.ok && !h.changed).length;
                const failed = plan.history.filter((h) => !h.ok).length;
                respond({
                  ok: plan.history.some((h) => h.ok), plannedBy: "plan", steps: plan.history,
                  display: {
                    title: `${plan.history.length} step${plan.history.length === 1 ? "" : "s"}, planned at once by ${modelName(modelUsed)}`,
                    subtitle: failed ? `${failed} of ${plan.history.length} failed`
                      : unchecked ? `ran in order - ${unchecked} of ${plan.history.length} changed nothing visible` : "done in order",
                    stats: [], rows: plan.history.map((h) => ({ name: h.did.slice(0, 44), value: !h.ok ? "failed" : h.changed ? "done" : "no change",
                      meta: String(h.outcome || "").slice(0, 70), tone: !h.ok ? "alert" : h.changed ? "ok" : "warn" })),
                    note: `${plan.calls === 1 ? "one plan" : `${plan.calls} plans`} over ${plan.shortlisted} controls, ${Math.round(plan.tookMs / 1000)}s`, source: route.global,
                  },
                });
                return;
              }
            }
            // One part at a time, each with its own turn budget.
            const parts = splitIntoSteps(wanted);
            let agent;
            // Up to fourteen parts.
            if (parts.length > 1 && parts.length <= 14) {
              // One clock for the whole instruction, scaled by parts and by what a turn
              // costs here, and capped.
              const perPart = Math.max(turnBudgetMs(), Math.round(lastTurnMs * 2.5) || 0);
              // The overall cap scales too.
              let together = Date.now() + Math.min(perPart * parts.length, Math.max(240000, perPart * 3));
              const chainCredit = pageWaitCredit();
              const all = [];
              const answers = [];
              const flags = {};
              let failed = null;
              let lastSearchInChain = null;
              for (const part of parts) {
                together += chainCredit();
                // A part that names one control on the page as it now is needs no decision,
                // checked when its turn comes.
                let beforeStep = null;
                if (!forceModel) {
                  const step = await resolveStep(route.global, part, { lastSearch: lastSearchInChain, exact: false, lateLooks: 2 });
                  if (step) {
                    if (step.kind === "search") {
                      lastSearchInChain = step.searched;
                      all.push({ did: `search "${String(step.searched.words).slice(0, 40)}"`, ok: true, changed: true,
                        outcome: "named on the page exactly, so the model was not asked" });
                      continue;
                    }
                    if (step.kind === "pick") lastSearchInChain = null;
                    // Ran but unread is not "changed"; already so is not a warning.
                    all.push({ did: step.did, ok: true,
                      changed: step.unconfirmed ? false : step.changed,
                      unconfirmed: !!step.unconfirmed,
                      satisfied: step.kind === "already",
                      outcome: step.unconfirmed ? "ran, but could not check whether the page changed" : step.outcome });
                    continue;
                  }
                  beforeStep = step === null ? await invokeOnActiveTab("inventory", [{ includeHidden: true }]).catch(() => null) : null;
                }
                // Each part: choice first in choice mode, then one planned call, then the
                // step loop only if the plan did nothing.
                const chosenPart = isCommand(part) && !carriesAValue(part) && await decisionMode() === "choice"
                  ? await chooseAndAct(route.global, part).catch(() => null) : null;
                const planned = chosenPart ? null : isCommand(part) ? await planWithModel(route.global, part, { maxSteps: 2 }).catch(() => null) : null;
                const one = chosenPart ? { ok: true, history: chosenPart.history, tookMs: chosenPart.tookMs }
                  : planned && planned.history.some((h) => h.ok && h.changed)
                  ? { ok: true, history: planned.history, tookMs: planned.tookMs }
                  : await runModelAgent(route.global, part, { maxSteps: 4, deadlineAt: together, chain: false, onlyModel: forceModel })
                    .catch((e) => ({ ok: false, error: String((e && e.message) || e), history: [] }));
                // A button the model's step made usable is its confirmation.
                if (!forceModel && (one.history || []).some((h) => h.changed || h.ok)) {
                  const confirmed = await pressConfirmIfRevealed(route.global, part, beforeStep).catch(() => null);
                  if (confirmed) (one.history || []).push({ did: `${confirmed.label}`, ok: true, changed: true, outcome: "pressed to confirm the step" });
                }
                for (const h of one.history || []) all.push(h);
                // Which part it was on when time ran out.
                if (one.outOfTime) { flags.outOfTime = true; flags.ranOutOn = part; }
                if ((one.history || []).some((h) => h.satisfied)) flags.satisfied = true;
                flags.tookMs = (flags.tookMs || 0) + (one.tookMs || 0);
                if (one.said) flags.said = one.said;
                if (one.ranOut) flags.ranOut = true;
                // Answers are carried, not flattened into history rows.
                if (one.answer) answers.push(one.answer);
                if (!one.ok) { failed = one.error || "the model got no further"; break; }
                // A part the model would not attempt at all ends the chain.
                if (!(one.history || []).length) {
                  failed = "the local model did not attempt this step";
                  break;
                }
              }
              // A later failure does not undo earlier parts: partial, and labelled so.
              const moved = all.some((h) => h.changed || h.satisfied) || answers.length > 0;
              agent = {
                ok: !failed || moved,
                error: failed && !moved ? failed : null,
                history: all, steps: all.length,
                answer: answers.length ? answers.join(" \u00b7 ") : null,
                parts: parts.length, stoppedAt: failed || null, ...flags,
              };
            } else {
              // A question needs fewer turns than an action.
              agent = await runModelAgent(route.global, wanted,
                { maxSteps: isCommand(wanted) ? 6 : 3, onlyModel: forceModel }).catch((e) => ({
                // history included, so a crash here is not reported as the page's.
                ok: false, error: String((e && e.message) || e), history: [] }));
            }
            // Counts as done: a step that found the page already as asked, or a press of
            // a named control with no visible change ("ran, nothing visibly changed").
            const didSomething = agent && (agent.history || []).some((h) => h.changed || h.satisfied
              || (h.ok !== false && !h.unrelated && h.did && !/^read |^opened /.test(h.did)));
            if (agent && agent.ok && (agent.answer || didSomething)) {
              const acted = agent.history.filter((h) => h.did !== "read the page");
              respond({
                ok: true, plannedBy: agent.fromData ? "page-data" : "model", steps: agent.history, answer: agent.answer || undefined,
                display: {
                  title: agent.answer
                    // The first sentence as the headline, the whole answer below.
                    ? headlineOf(agent.answer)
                    : String((acted[acted.length - 1] || {}).label || "Done").slice(0, 60),
                  answer: agent.answer ? String(agent.answer).slice(0, 1200) : undefined,
                  // Every turn counted, reads included.
                  subtitle: [
                    `${agent.history.length} step${agent.history.length === 1 ? "" : "s"}`
                      + ` (${acted.length} on the page), `
                      // Credit the model only for what it did.
                      + (agent.fromList
                        ? "read off the list this page offers, without asking the model"
                        : agent.fromWords
                        ? "read off the page's own text and tables, without asking the model"
                        : agent.fromData
                        ? "worked out from the data this page downloaded, without asking the model"
                        : agent.withoutModel
                        ? "matched by meaning, without asking the model"
                        : "decided by the local model"),
                    agent.history.some((h) => h.unrelated)
                      ? "some steps acted on controls your words did not name" : null,
                    // "Already set that way" is an answer.
                    acted.length && acted.every((h) => h.satisfied)
                      ? "the page was already set that way" : null,
                    agent.outOfTime
                      ? (agent.ranOutOn ? `ran out of time on "${String(agent.ranOutOn).slice(0, 40)}"`
                        : "ran out of time")
                      : agent.ranOut ? "stopped at the step limit" : null,
                    // A run that stopped part way says so.
                    agent.stoppedAt ? `did not finish: ${String(agent.stoppedAt).slice(0, 70)}`
                      : agent.gaveUp ? `stopped because ${String(agent.gaveUp).slice(0, 70)}` : null,
                  ].filter(Boolean).join(" \u00b7 "),
                  stats: [
                    { label: "steps", value: String(agent.history.length) },
                    // Where the time went.
                    ...(agent.tookMs ? [{ label: "took", value: `${(agent.tookMs / 1000).toFixed(1)}s` }] : []),
                    ...(agent.history.some((h) => h.thoughtMs)
                      ? [{ label: "model",
                          value: `${(agent.history.reduce((a, h) => a + (h.thoughtMs || 0), 0) / 1000).toFixed(1)}s` }]
                      : []),
                    ...(agent.history.some((h) => h.readMs)
                      ? [{ label: "page",
                          value: `${(agent.history.reduce((a, h) => a + (h.readMs || 0), 0) / 1000).toFixed(1)}s` }]
                      : []),
                  ],
                  rows: agent.history.map((h) => ({
                    name: String(h.did).slice(0, 50),
                    value: h.ok === false ? "failed"
                      : h.changed ? "changed" : h.satisfied ? "already so" : h.unconfirmed ? "ran" : "",
                    // The model's own reason first.
                    meta: [
                      h.why ? `"${h.why}"` : null,
                      h.unrelated ? `nothing in what you asked names "${h.unrelated}"` : null,
                      h.why ? null : String(h.outcome || "").slice(0, 60),
                    ].filter(Boolean).join(" \u00b7 ").slice(0, 110),
                    tone: h.ok === false ? "alert" : h.unrelated ? "warn"
                      : (h.changed || h.satisfied) ? "ok" : "warn",
                  })),
                  source: modelName(status && status.model),
                },
              });
              return;
            }
            // Kept for the card: an unusable reply is the evidence for what to change.
            modelSaid = (agent && agent.said) || null;
            modelGaveUp = (agent && (agent.gaveUp || agent.error)) || null;
            // A model asked and got nowhere does not hand the job to the scorer, but one
            // that never answered (timeout, empty reply) does: that is the machine
            // failing, not the model judging.
            if (agent && !(agent.history && agent.history.length)
                && (agent.outOfTime || agent.modelUnavailable || /did not answer in time|timed out|usable JSON|no reply|empty reply/i
                  .test(String(agent.error || agent.gaveUp || "")))) {
              modelNeverAnswered = true;
            }
          }
        }

        // The scorer does not act on what the model could not work out: ranking
        // words against labels always finds a candidate, which is where wrong actions
        // came from. Only where the model was asked, only for actions, never under
        // "baseline:". Unless the request names something on the page word for word.
        let namesSomethingExactly = false;
        if (modelTried && isCommand(wanted) && !forceBaseline) {
          const ninv = await readInventory();
          const NLEAD = /^\s*(?:please\s+)?(?:click|press|tap|select|choose|pick|set|toggle|enable|disable|turn\s+(?:on|off)|switch\s+(?:on|off)|check|tick|open|show)\s+/i;
          const flatN = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
          const labels = new Set(((ninv.ok && ninv.result && ninv.result.controls) || [])
            .filter((c) => !c.disabled).map((c) => flatN(c.label)).filter(Boolean));
          namesSomethingExactly = splitIntoSteps(wanted).some((part) => {
            const whole = flatN(part);
            const bare = flatN(String(part).replace(NLEAD, ""));
            return labels.has(whole) || labels.has(bare)
              || [...labels].some((l) => closeName(bare, l));
          });
        }
        if (modelTried && !modelNeverAnswered && isCommand(wanted) && !forceBaseline && !namesSomethingExactly) {
          respond({
            ok: false, plannedBy: "model",
            error: "nothing on this page clearly does that",
            display: {
              title: "nothing here clearly does that",
              subtitle: modelGaveUp
                || "the local model was asked and could not place this request"
                  + " against the controls on this page",
              stats: [], rows: [],
              note: [
                modelSaid ? `it replied: ${String(modelSaid).slice(0, 120)}` : null,
                "the keyword baseline could press its best guess, and used to -"
                  + " say \"baseline: " + String(wanted).slice(0, 40) + "\" to see what it would do",
              ].filter(Boolean).join(" \u00b7 "),
              source: "this page",
            },
          });
          return;
        }

        const dataCall = forceModel ? null : planDataTool(wantedOnly, route);

        // An action is not diverted into answering about the page; only a question
        // reaches the data paths first. "What can I do here" lists capabilities;
        // "what can I search by" is about the page.
        if (/\bwhat can you\b|^\s*what can i do(?:\s+here)?\s*\??\s*$|\bwhat( is|'s)? (possible|available|supported)\b|\bhelp\b|\bwhat do you do\b|\bcapabilities\b/i.test(wanted)) {
          respond(await buildCapabilities());
          return;
        }

        const commandLike = !forceModel && isCommand(wanted);
        // An end-state instruction, settled once here.
        const stateCommand = STATE_COMMAND.test(wanted);

        // Sequences split only where each half plans to something.
        if (commandLike) {
          // A bare "and" separates steps only where a verb follows ("Forecasts and
          // Outlooks" is a name). The model:/baseline: prefix is not a step.
          const asked = String(msg.instruction || "").replace(/^\s*(?:model|baseline):\s*/i, "");
          let parts = splitIntoSteps(asked);
          const loose = parts.length === 1 ? sharedVerbLoose(parts[0]) : null;
          const period = parts.length === 1 && !loose ? periodOfItsOwn(parts[0]) : null;
          if (loose || period || parts.length > 1) {
            const inv = await invokeOnActiveTab("inventory", [{ includeHidden: true }]).catch(() => null);
            const labels = ((inv && inv.ok && inv.result && inv.result.controls) || []).map((c) => c.label);
            const flatL = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\bthe\b/g, " ").replace(/\s+/g, " ").trim();
            // A verb plus one control's whole name is one step ("Yosemite: Then and Now").
            const rest = flatL(asked.replace(/^\s*(?:please\s+)?(?:click|press|tap|open|select|choose|pick|show|view|go\s+to)\s+(?:on\s+)?/i, ""));
            if (parts.length > 1 && rest && labels.some((l) => flatL(l) === rest)) parts = [asked];
            else if (loose && !labels.some((l) => flatL(l).includes(flatL(loose.joined)))) parts = loose.parts;
            else if (period) {
              // The page names the period itself, and nothing is called the whole phrase.
              const named = labels.find((l) => period.names.includes(flatL(l)));
              if (named && !labels.some((l) => flatL(l) === flatL(parts[0]))) parts = [period.rest, `show ${named}`];
            }
          }
          // Up to fourteen parts.
          if (parts.length > 1 && parts.length <= 14) {
            // "click on it" carries forward what the step before named.
            let carried = "";
            const resolved = parts.map((part) => {
              const own = meaningfulWords(part)
                .filter((w) => !verbFamily(w) && !CONTROL_VERB.test(w) && w.length > 2);
              if (own.length) { carried = own.join(" "); return part; }
              // Except closing something.
              if (/^\s*(?:close|dismiss|exit|cancel|hide)\b/i.test(part)) return part;
              return carried ? `${part} ${carried}` : part;
            });
            const plans = resolved.map((text, i) => ({
              part: parts[i],
              text,
              call: planManifestTool(text, route.global) || (route.global === "USGS" ? planTool(text) : null),
            }));
            // A part with no manifest tool is pursued like a single instruction.
            if (plans.length > 1) {
              const steps = [];
              let lastSearch = null;
              let lastClauseT = 0;
              for (const { part, text, call } of plans) {
                let result;
                // The page's own controls first, then the manifest; a search first.
                const clauseT = Date.now();
                if (steps.length) debugLog(`[chain] previous clause took ${Date.now() - (lastClauseT || clauseT)}ms`);
                lastClauseT = clauseT;
                const step = await resolveStep(route.global, text, { lastSearch, exact: true });
                if (step) {
                  if (step.kind === "search") { lastSearch = step.searched; steps.push({ part, ok: true, changed: true, unconfirmed: false }); continue; }
                  if (step.kind === "pick") lastSearch = null;
                  steps.push({ part, ok: true, changed: step.changed, unconfirmed: step.unconfirmed, did: step.did,
                    already: step.kind === "already", outcome: step.outcome });
                  continue;
                }
                // For the fallback below: what was usable before it acts.
                const beforeStep = await invokeOnActiveTab("inventory", [{ includeHidden: true }]).catch(() => null);
                const own = await pursueGoal(route.global, text).catch(() => null);
                const ownActed = ((own && own.steps) || [])
                  .filter((st) => !/^(?:opened|closed)$/.test(st.did) && st.ok);
                // The page's control acted (confirmed or not): the manifest gets no turn.
                if (own && own.done) {
                  result = { ok: true, verified: { changed: true } };
                } else if (ownActed.length) {
                  result = { ok: true, unconfirmed: true };
                }
                if (ownActed.length) {
                  const confirmed = await pressConfirmIfRevealed(route.global, text, beforeStep).catch(() => null);
                  if (confirmed) result = { ok: true, verified: { changed: true }, confirmed: confirmed.label };
                }
                if (!result && call) {
                  // Both call shapes reach the same executor.
                  result = call.name
                    ? await runVerified(route.global, call)
                    : await invokeOnActiveTab(call.fn, call.args);
                  // A failed hand-written tool does not end the sequence (manifests go stale
                  // as sites change): it is discarded and the clause judged as on an unmapped
                  // page.
                  if (result && result.ok === false) result = null;
                }
                if (!result) {
                  const chased = own;
                  const ran = ((chased && chased.steps) || [])
                    .filter((st) => !/^(?:opened|closed)$/.test(st.did) && st.ok);
                  // Done, unconfirmed, or failed (nothing found to press).
                  result = chased && chased.done ? { ok: true, verified: { changed: true } }
                    : ran.length ? { ok: true, unconfirmed: true }
                    : { ok: false, error: `nothing on this page matched "${text}"` };
                }
                const changed = result.verified ? result.verified.changed : undefined;
                steps.push({ part, ok: result.ok !== false, changed,
                  unconfirmed: !!result.unconfirmed, error: result.error });
                if (result.ok === false) break;
              }
              const failed = steps.find((st) => !st.ok);
              respond({
                ok: !failed, plannedBy: "sequence", steps,
                error: failed ? `"${failed.part}" failed: ${failed.error}` : undefined,
                display: {
                  title: `${steps.length} step${steps.length === 1 ? "" : "s"}`,
                  subtitle: failed
                    ? `stopped: ${String(failed.error || "the first step failed").slice(0, 80)}`
                    : steps.some((st) => st.unconfirmed)
                      // Says how many steps could not be checked.
                      ? `ran in order - ${steps.filter((st) => st.unconfirmed).length} of `
                        + `${steps.length} could not be checked`
                      : "done in order",
                  stats: [],
                  // The page's own error, not a bare "failed".
                  rows: steps.map((st) => ({
                    name: st.part.slice(0, 44),
                    // "already so", not "nothing changed".
                    value: !st.ok ? "failed"
                      : st.already ? "already so"
                      : st.unconfirmed ? "ran"
                      : st.changed === false ? "no change" : "done",
                    meta: !st.ok ? String(st.error || "no reason given").slice(0, 70)
                      : st.already ? String(st.outcome || "already as asked, so left as it was")
                      : st.unconfirmed ? "could not check whether the page changed"
                      : st.changed === false ? "ran, but nothing on the page changed" : "",
                    tone: !st.ok ? "alert" : st.already ? "ok" : (st.unconfirmed || st.changed === false) ? "warn" : "ok",
                  })),
                  source: route.global,
                },
              });
              return;
            }
          }
        }

        // Tools the page declared (WebMCP) rank above scraping, below the
        // hand-written manifests. Published once per page, not per ask.
        publishOnce(sender && sender.tab && sender.tab.id, route.global).catch(() => {});

        const mcp = await invokeOnActiveTab("mcpTools", []).catch(() => ({ ok: false }));

        // The self-test, before anything that could fail on its own.

        // "data": the page's captured feeds, read without touching the DOM.
        if (/^\s*(data|feeds?|what did (this|the) (page|site) (fetch|load|request))\b/i.test(wanted)) {
          const [feeds, series] = await Promise.all([
            invokeOnActiveTab("capturedFeeds", []).catch(() => ({ ok: false })),
            invokeOnActiveTab("capturedSeries", [{}]).catch(() => ({ ok: false })),
          ]);
          const got = (feeds.ok && feeds.result && feeds.result.feeds) || [];
          const nums = (series.ok && series.result && series.result.series) || [];
          respond({
            ok: true, plannedBy: "feeds", feeds: got, series: nums,
            display: {
              title: "what this page fetched for itself",
              subtitle: got.length
                ? `${got.length} data request${got.length === 1 ? "" : "s"} captured`
                  + (nums.length ? `, ${nums.length} with numbers in them` : "")
                : "nothing captured yet - feeds are recorded from a page's next load, so reload and ask again",
              stats: [
                { label: "requests", value: String(got.length) },
                { label: "with series", value: String(nums.length) },
              ],
              rows: got.slice(0, 20).map((f) => ({
                name: String(f.url || "").replace(/^https?:\/\//, "").slice(0, 62),
                value: f.count > 1 ? `x${f.count}` : "",
                meta: [f.method, f.status, f.type].filter(Boolean).join(" ").slice(0, 28),
                tone: "ok",
              })),
              note: nums.length
                ? `series available: ${nums.slice(0, 6).map((n) => n.label || n.key || "unnamed").join(", ")}`
                : "",
              source: route.global,
            },
          });
          return;
        }

        // A named point on a canvas map, from the feed the map was drawn from. Only
        // where the map is named.
        const onMap = wanted.match(/^\s*(?:click|open|show|find|go\s+to|select|zoom\s+to|point\s+at)?\s*(.{2,60}?)\s*(?:on|in)\s+(?:the|this)\s+map\s*$/i);
        // Finding a place, where the page has a box for it, uses that box.
        const placeBox = onMap && /^\s*(?:find|go\s+to|zoom\s+to|search\s+for)\b/i.test(wanted)
          && await invokeOnActiveTab("inventory", [{}]).then((r) => ((r.ok && r.result && r.result.controls) || [])
            .some((c) => !c.hidden && /^(?:search|text|)$/i.test(String(c.type || "")) && /^(?:input|searchbox|combobox)$/i.test(String(c.kind || ""))
              && /\b(?:place|address|location|city|geocod\w*|go\s+to)\b/i.test(`${c.label || ""} ${c.hint || ""}`))).catch(() => false);
        if (onMap && !placeBox) {
          const point = await invokeOnActiveTab("openCapturedPoint", [onMap[1].trim()])
            .catch(() => ({ ok: false }));
          const p = point.ok && point.result;
          if (p && p.found) {
            respond({
              ok: true, plannedBy: "map-point", point: p,
              display: {
                title: String(p.name).slice(0, 60),
                subtitle: [
                  p.movedMap ? "moved the map to it" : "this map is drawn to a canvas, so it cannot be pressed - here is the point",
                  `${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}`,
                ].join(" \u00b7 "),
                stats: [{ label: "latitude", value: String(p.lat.toFixed(4)) },
                  { label: "longitude", value: String(p.lon.toFixed(4) )},
                  ...(p.id ? [{ label: "id", value: String(p.id) }] : [])],
                rows: [], source: "this page's own map data",
              },
            });
            return;
          }
        }

        // Debug "why did X / what matches X" explains a phrase's match; a bare
        // "explain" goes to the page.
        const explainMatch = wanted.match(
          /^\s*(?:why did|what matches|explain\s+match|match)\s+(.+)$/i);
        if (explainMatch) {
          const q = explainMatch[1].trim();
          const words = meaningfulWords(q);
          const inv = await invokeOnActiveTab("inventory", [{ includeHidden: true }]);
          if (!inv.ok) {
            respond({ ok: false, error: `could not read this page's controls: ${inv.error || "no reason given"}` });
            return;
          }
          const controls = (inv.result && inv.result.controls) || [];
          const phrase = words.join(" ");
          const ranked = controls
            .map((c) => ({ c, score: scoreControl(c, words, phrase) }))
            .filter((x) => x.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, 10);
          const generic = planGenericTool(q, inv.result || { controls });
          const manifest = planManifestTool(q, route.global);
          respond({
            ok: true,
            display: {
              title: `what "${q}" matches here`,
              subtitle: [
                `words: ${words.join(", ") || "(none)"}`,
                `${controls.length} controls on the page, ${ranked.length} scored above zero`,
              ].join(" \u00b7 "),
              stats: [
                { label: "would run", value: generic && generic.calls
                  ? generic.calls.map((x) => x.name).join(" + ") : "nothing" },
                { label: "hand-written tool", value: manifest ? manifest.name : "none" },
              ],
              rows: ranked.length ? ranked.map(({ c, score }) => ({
                name: `${c.label || "(no label)"}`,
                value: String(score),
                meta: `${c.kind || "?"}${c.type ? ":" + c.type : ""} ${c.selector || ""}`.slice(0, 70),
                tone: "ok",
              })) : [{ name: "nothing on this page scored above zero", value: "", meta: "", tone: "warn" }],
              // Verbs are not missing subjects.
              note: (() => {
                const left = ((generic && generic.unmatchedWords) || [])
                  .filter((w) => !verbFamily(w) && !CONTROL_VERB.test(w));
                return left.length ? `unaccounted for: ${left.join(", ")}` : "";
              })(),
              source: route.global,
            },
          });
          return;
        }

        // Asking about WebMCP directly shows what this page declares and publishes.
        if (/\bweb ?mcp\b|\bmodel ?context\b|\b(declared|published) tools\b/i.test(wanted)) {
          const tools = (mcp.ok && mcp.result && mcp.result.tools) || [];
          const mine = tools.filter((t) => t.declaredBy === "extension");
          const theirs = tools.filter((t) => t.declaredBy === "page");
          const unavailable = mcp.ok && mcp.result && !mcp.result.available;
          // What an agent would be offered here, whether or not this browser can
          // register it.
          const derived = await invokeOnActiveTab("pageTools", [{}]).catch(() => ({ ok: false }));
          const offered = (derived.ok && derived.result && derived.result.tools) || [];
          respond({
            ok: true, plannedBy: "webmcp-status",
            webmcp: { published: mine.length, declaredByPage: theirs.length, readFrom: (mcp.result || {}).readFrom },
            tools: tools.map((t) => ({ name: t.name, declaredBy: t.declaredBy, description: t.description })),
            display: {
              title: "WebMCP on this page",
              subtitle: `${offered.length} tool${offered.length === 1 ? "" : "s"} derived from this page` +
                (unavailable
                  ? " · this browser cannot publish them (no modelContext API), but they are what a model is offered"
                  : ` · ${tools.length} registered${(mcp.result || {}).readFrom ? `, read from ${mcp.result.readFrom}` : ""}`),
              stats: [
                { label: "derived here", value: String(offered.length) },
                { label: "by this site", value: String(theirs.length) },
                { label: "published", value: String(mine.length) },
              ],
              rows: [
                ...theirs.map((t) => ({ name: t.name.slice(0, 40), value: "site", meta: String(t.description || "").slice(0, 70) })),
                ...offered.slice(0, 14).map((t) => ({
                  name: t.name.slice(0, 40),
                  value: mine.some((m) => m.name === t.name) ? "published" : "derived",
                  meta: String(t.description || "").slice(0, 70),
                })),
              ].slice(0, 16),
              caveat: theirs.length
                ? "this site declares its own tools, so they are used instead of reading the page"
                : "this site declares none of its own - these were derived from its controls, with no code written for this site",
              source: "WebMCP",
            },
          });
          return;
        }
        // Only the page's own declared tools; ours, published back, would be a
        // detour to the same functions.
        const pageDeclared = (mcp.ok && mcp.result && mcp.result.tools || [])
          .filter((t) => t.declaredBy === "page");
        if (pageDeclared.length) {
          const pick = planDeclaredTool(wanted, pageDeclared);
          if (pick) {
            const ran = await runVerified(route.global, {
              name: "pageMcpCall", args: { name: pick.tool.name, args: pick.args },
            });
            respond({
              ...ran, plannedBy: "declared-by-page", toolCall: pick.tool.name,
              display: {
                title: friendlyToolName(pick.tool.name),
                subtitle: `${pick.tool.description || "declared by this page"}`.slice(0, 90),
                stats: [],
                rows: Object.entries(pick.args || {}).map(([k, v]) => ({ name: k, value: String(v).slice(0, 30), meta: "" })),
                caveat: `this page declares its own tools (${mcp.result.readFrom}) - used instead of reading its markup`,
                source: "WebMCP",
              },
            });
            return;
          }
        }

        // One list, one picker, ahead of everything hand-written; it stands aside
        // unless it has a clear winner.
        if (!forceModel) {
          let one = confidentPick(
            await unifiedTools(route.global, wanted, { acting: commandLike }), wanted);
          // The browser's Back only for a request to go back a page ("back one day" and
          // "how far back" are not).
          if (one && backNotAsked(one.tool.name, wanted)) one = null;
          if (one) {
            if (globalThis.__wcTrace) debugLog(`[one-list] ${one.tool.name} (${one.tool.kind || "?"}) for "${wanted}" acting=${commandLike}`);
            let ran = await runVerified(route.global, { name: one.tool.name, args: one.args });

            // A click that changed nothing is usually a door (an accordion named after
            // the layer inside it).
            const rr = ran.result || {};
            // Nothing moved: let the general loop open its way in, adopted only when it
            // finishes the job. Asked to switch something on, only the control's own
            // before and after proves it. Already as asked is not a dead end.
            const deadEnd = !rr.already && (typeof rr.itChanged === "boolean" ? !rr.itChanged
              : (!!(ran.verified && ran.verified.changed === false) || stateCommand));
            // Only where an end state was asked for; "click 30 day" that did nothing is
            // not a reason to press something else.
            if (deadEnd && stateCommand && commandLike && !forceModel) {
              const chased = await pursueGoal(route.global, wanted,
                { avoid: [rr.at] }).catch(() => null);
              if (chased && chased.done) {
                respond(pursuedReply(chased, [
                  chased.opened.length
                    ? `opened ${chased.opened.map((o) => `"${o}"`).join(", then ")} to reach it`
                    : `${friendlyToolName(one.tool.name)} changed nothing, so it kept going`,
                ], route.global));
                return;
              }
            }
            if (rr.how === "click" && rr.itChanged === false) {
              const fresh = await readInventory();
              if (fresh.ok) {
                forgetPageTools();
                // Re-planned without the door, identified by its address, else its label.
                const openedAt = rr.at || "";
                const openedLabel = String(rr.control || "").trim().toLowerCase();
                const within = {
                  ...fresh.result,
                  controls: ((fresh.result && fresh.result.controls) || [])
                    // By selector where there is one: the panel and the layer share a name.
                    .filter((c) => (openedAt
                      ? c.selector !== openedAt
                      : String(c.label || "").trim().toLowerCase() !== openedLabel)),
                };
                const inside = planGenericTool(wantedOnly, within);
                const first = inside && inside.calls && inside.calls[0];
                // The retry may only be a switch (checkbox, radio, dropdown), never another
                // click.
                const next = first && /^page(Check|PickRadio|SelectOption)$/.test(first.name)
                  ? first : null;
                if (next) {
                  const after = await runVerified(route.global, next);
                  const r2 = after.result || {};
                  if (after.ok !== false
                      && (r2.itChanged === true || (after.verified && after.verified.changed))) {
                    ran = { ...after, openedFirst: rr.control };
                  }
                }
              }
            }
            const inner = ran.result && ran.result.display;
            if (ran.ok !== false) {
              respond({
                ...ran, plannedBy: "one-list", toolCall: { name: one.tool.name, args: one.args },
                runnerUp: one.runnerUp,
                display: inner || {
                  title: friendlyToolName(one.tool.name),
                  // The card says whether the named control moved, by its own state.
                  subtitle: (() => {
                    const r = ran.result || {};
                    if (r.wrongOne) {
                      return `asked for "${r.wrongOne}" but the page gave "${r.control}" - not acted on as named`;
                    }
                    if (r.already) return `${r.control} was already ${r.now} - nothing to change`;
                    if (typeof r.itChanged === "boolean") {
                      if (r.itChanged) return `${r.control}: ${r.was} \u2192 ${r.now}`;
                      // A click that did not take is not "already so".
                      return r.how === "click"
                        ? `${r.control}: clicked, but it is still ${r.now} - the click did not take`
                        : `${r.control} was already ${r.now} - nothing to change`;
                    }
                    return [
                      String(one.tool.description || "").split(/[.\u2013-]/)[0].slice(0, 60),
                      ran.verified
                        ? (ran.verified.changed ? "the page responded" : "but nothing on the page changed")
                        : "could not check whether the page changed",
                    ].filter(Boolean).join(" \u00b7 ");
                  })(),
                  stats: [],
                  rows: Object.entries(one.args || {})
                    .filter(([k]) => k !== "selector")
                    .map(([k, v]) => ({ name: k, value: String(v).slice(0, 40), meta: "" })),
                  source: one.tool.kind === "data" ? "public agency data" : "this page",
                },
              });
              return;
            }
          }
        }

        const wants = commandLike || forceModel ? [] : pageValueWants(wantedOnly);
        // An aggregate is a reason to read the page even for a word the vocabulary
        // does not know ("total reservoir storage").
        const wantsAgg = commandLike || forceModel ? null : aggregateWanted(wantedOnly);
        // Shared by the page read and the link walk below.
        const askedPlace = dataCall && dataCall.args
          ? (dataCall.args.place || dataCall.args.nameContains || null)
          : (extractPlaceHint(wanted, {}) || null);

        // Before giving up on reading, match the question's words against the page's
        // own column names.
        if (!commandLike && !forceModel && !pageValueWants(wantedOnly).length) {
          const read = await invokeOnActiveTab("readPage", []).catch(() => ({ ok: false }));
          const hits = read.ok ? findByOwnWords(read.result, wanted, askedPlace) : null;
          if (hits) {
            respond({
              ok: true, plannedBy: "from-page", readFrom: read.result.url, values: hits,
              display: {
                title: (read.result.title || "This page").slice(0, 70),
                subtitle: `read from the page you're on · matched this page's own wording`,
                stats: [],
                rows: hits.map((h) => ({
                  name: String(h.label).split(" · ")[0].slice(0, 40),
                  value: String(h.value).slice(0, 20),
                  meta: String(h.label).split(" · ").slice(1).join(" · "),
                })),
                source: "this page",
              },
            });
            return;
          }
        }

        if (wants.length || wantsAgg) {

          const read = await invokeOnActiveTab("readPage", []).catch(() => ({ ok: false }));
          if (read.ok) {
            // A calculation first.
            const agg = wantsAgg;
            // Without a known concept, the words after the aggregate verb are matched
            // against the page's labels.
            const subjectWords = agg && !wants.length
              ? meaningfulWords(wanted).filter((word) => !AGGREGATE_WORDS.has(word))
              : [];
            // With typo tolerance.
            const match = subjectWords.length
              ? (label) => subjectWords.every((word) => wordMatchesText(word, label))
              : null;
            const computed = agg && aggregateOnPage(read.result, { wants, place: askedPlace, agg, match });
            if (computed) {
              respond({
                ok: true, plannedBy: "calculated-from-page", readFrom: read.result.url,
                statistic: agg.fn, value: computed.value, over: computed.over, points: computed.points,
                display: computedDisplay(computed, read.result.title),
              });
              return;
            }
            // The day from "high:tuesday" decides the column even without a data call.
            const askedDay = (dataCall && dataCall.args && typeof dataCall.args.when === "string"
              && dataCall.args.when.includes(":")
              ? dataCall.args.when.split(":")[1]
              : null) || findDayInText(wanted) || null;
            const hits = findOnPage(read.result, { wants, place: askedPlace, day: askedDay });
            if (hits) {
              respond({
                ok: true, plannedBy: "from-page", readFrom: read.result.url, values: hits,
                display: {
                  title: (read.result.title || "This page").slice(0, 70),
                  subtitle: `read from the page you're on · ${wants.join(" + ")}`,
                  stats: [],
                  // A table hit carries its value; an inline run is one string.
                  rows: hits.map((h) => (h.fromTable
                    ? { name: String(h.label).split(" · ")[0].slice(0, 40), value: String(h.value).slice(0, 20),
                        meta: String(h.label).split(" · ").slice(1).join(" · ").replace(/:.*$/, "") }
                    : { name: String(h.label).slice(0, 60), value: "", meta: "" })),
                  note: hits.some((h) => h.fromTable)
                    ? "read from this page's table"
                    : "these are the page's own figures - name a place to fetch from the agency instead",
                  source: "this page",
                },
              });
              return;
            }
          }
        }
        // The site gets a turn before a national API: follow its links to the answer.
        if ((wants.length || wantsAgg) && !commandLike) {
          const followed = await followToAnswer(wanted, {
            wants, agg: wantsAgg, place: askedPlace,
          }).catch(() => null);
          if (followed) {
            const where = `${followed.from.label}`.slice(0, 60);
            const display = followed.kind === "calculated"
              ? computedDisplay(followed.computed, where)
              : {
                  title: where || "Found on this site",
                  subtitle: `${followed.hits.length} value${followed.hits.length === 1 ? "" : "s"} · followed ${followed.trail.length} link${followed.trail.length === 1 ? "" : "s"} from this page`,
                  stats: [],
                  rows: followed.hits.slice(0, 8).map((h) => ({
                    name: String(h.label).slice(0, 44),
                    value: String(h.value).slice(0, 20), meta: "",
                  })),
                  source: "followed from this site",
                };
            display.caveat = `read from ${followed.from.url}`;
            respond({
              ok: true, plannedBy: "followed-the-site",
              followed: followed.trail, readFrom: followed.from.url, display,
            });
            return;
          }
        }

        // The page's own downloaded data before anyone else's.
        if (!commandLike && !forceModel && (wants.length || wantsAgg)) {
          const feeds = await invokeOnActiveTab("capturedSeries", [{}]).catch(() => ({ ok: false }));
          const series = (feeds.ok && feeds.result && feeds.result.series) || [];
          if (series.length) {
            const subject = meaningfulWords(wanted).filter((w) => !AGGREGATE_WORDS.has(w) && w.length > 2);
            const named = series.find((sr) => subject.some((w) => wordMatchesText(w, seriesHaystack(sr))));
            if (named) {
              const stat = wantsAgg ? wantsAgg.fn : null;
              const value = stat === "mean" ? named.mean : stat === "max" ? named.max
                : stat === "min" ? named.min : stat === "sum" ? named.values.reduce((a, b) => a + b, 0)
                : stat === "count" ? named.count : named.last;
              // With its unit and time.
              const u = named.unit ? ` ${named.unit}` : "";
              const when = stat === "max" ? named.maxAt : stat === "min" ? named.minAt
                : stat === null ? named.lastAt : null;
              const whenText = whenLocal(when);
              respond({
                ok: true, plannedBy: "page-data", series: named.name, from: named.from,
                display: {
                  title: `${wantsAgg ? wantsAgg.word + " " : ""}${named.quantity || named.name.split(".").pop()}`.trim(),
                  subtitle: `${value}${u}${whenText ? ` at ${whenText}` : ""}${stat === null && named.status ? ` (${named.status})` : ""}`
                    + ` · ${wantsAgg ? `over ${named.count} points` : `latest of ${named.count} points`} the page itself downloaded`,
                  stats: [
                    { label: "latest", value: `${named.last}${u}` },
                    { label: "low", value: `${named.min}${u}` },
                    { label: "high", value: `${named.max}${u}` },
                    { label: "mean", value: `${named.mean}${u}` },
                  ],
                  rows: [],
                  caveat: `read from the page's own request to ${named.from || "this site"}, not from an agency`,
                  source: "this page's data",
                },
              });
              return;
            }
          }
        }

        if (dataCall && !commandLike) {
          // A state the site states about itself narrows the lookup when the question
          // did not name one, and is said.
          let usedHint = null;
          const call = { ...dataCall, args: { ...dataCall.args } };
          if (!call.args.state) {
            const [tab] = await askTabQuery().catch(() => [null]);
            const hint = tab && tab.url ? stateFromSite(tab.url, tab.title) : null;
            const def = findToolDef(route.global, call.name);
            const takesState = !!((def && def.parameters && def.parameters.properties) || {}).state;
            if (hint && takesState) {
              call.args.state = hint.code;
              usedHint = hint;
            }
          }
          let result = await executeToolCall(route.global, call);
          // If the hint found nothing, ask again without it.
          if (usedHint && result.result && result.result.found === 0) {
            result = await executeToolCall(route.global, dataCall);
            usedHint = null;
          }
          if (usedHint && result.result && result.result.display) {
            result.result.display.note = `narrowed to ${usedHint.code.toUpperCase()}, from this site (${usedHint.from})`;
          }
          respond({ ...result, plannedBy: "fast-path", toolCall: usedHint ? call : dataCall,
            narrowedBy: usedHint || undefined });
          return;
        }

        // The keyword rules are the baseline: they lead only under "baseline:" or
        // when the model could not plan at all. When the model was available and got
        // nowhere, the page's own controls answer instead.
        const rulesLead = forceBaseline || !!modelSkipped;
        if (route.global === "USGS" && rulesLead) {
          const fast = forceModel ? null : planTool(wantedOnly);
          if (fast) {
            const result = await invokeOnActiveTab(fast.fn, fast.args);
            // A rule that fired and failed is not an answer: fall through.
            if (result && result.ok !== false && !result.error) {
              respond({ ...result, plannedBy: "fast-path", plannedCall: fast });
              return;
            }
            ruleTried = `a rule for this site tried ${fast.fn} and it did not work`
              + `${result && result.error ? `: ${String(result.error).slice(0, 60)}` : ""}`;
          }
        }

        // Then the route's verified tools, preferred over GENERIC's guessing.
        let manifestCall = forceModel ? null : planManifestTool(wantedOnly, route.global);
        let cameFromPage = false;
        if (manifestCall) {
          // Unless the page's own control names more of the request; settled before
          // either runs.
          const askWords = meaningfulWords(wanted);
          const pageOwn = confidentPick(
            await unifiedTools(route.global, wanted, { acting: true }), wanted);
          // With the rules not leading, a confident page-derived pick wins outright.
          const pageWins = pageOwn && pageOwn.tool.name !== manifestCall.name
            && (!rulesLead
              || namedCoverage(`${pageOwn.tool.name} ${pageOwn.tool.label || ""}`, askWords)
                 > namedCoverage(manifestCall.name, askWords));
          if (pageWins) {
            manifestCall = { name: pageOwn.tool.name, args: pageOwn.args };
            cameFromPage = true;
          }
        }
        // Not the browser's back for "back one day" or "how far back".
        if (manifestCall && backNotAsked(manifestCall.name, wanted)) manifestCall = null;
        // Not a read for a command.
        if (manifestCall && isCommand(wanted) && /^page(?:Read|List)/.test(manifestCall.name)
            && !/\b(read|list|tell|say|says|summar\w+)\b/i.test(wanted)) manifestCall = null;
        if (manifestCall) {
          // An action that cannot be undone (a download, a navigation) asks first.
          const def = findToolDef(route.global, manifestCall.name);
          if (def && def.destructive && !msg.confirmed) {
            respond({
              ok: false, needsConfirm: true, toolCall: manifestCall,
              error: `That ${def.destructive}.`,
              display: {
                title: "Confirm first",
                subtitle: `${friendlyToolName(manifestCall.name)} ${def.destructive}`,
                stats: [], rows: [],
                choices: [{ label: `Yes, ${friendlyToolName(manifestCall.name)}`, hint: "", call: manifestCall, confirmed: true }],
                note: "ask again to change your mind - nothing has happened yet",
                source: route.global,
              },
            });
            return;
          }
          let result = await runVerified(route.global, manifestCall);
          let usedInstead = null;

          // A verified tool that changed nothing, could not be checked, or threw is not
          // a success: try what the page offers. Except a show/hide request that ran,
          // since a second press of a toggle undoes it.
          const togglesState = result.ok !== false && /^\s*(?:please\s+)?(?:hide|show|open|close|expand|collapse|reveal|unhide|shut)\b/i.test(wanted)
            && splitIntoSteps(wanted).length === 1;
          if (!togglesState && (result.ok === false || !result.verified || result.verified.changed === false)) {
            const second = confidentPick(
              await unifiedTools(route.global, wanted, { acting: true }), wanted);
            if (second && second.tool.name !== manifestCall.name) {
              const retry = await runVerified(route.global, { name: second.tool.name, args: second.args });
              if (retry.ok !== false && retry.verified && retry.verified.changed) {
                result = retry;
                usedInstead = second.tool.name;
              }
            }
          }

          // Still nothing: the loop that goes several levels down.
          let chased = null;
          if (!togglesState && (result.ok === false || !result.verified || result.verified.changed === false)
              && !usedInstead && commandLike && !forceModel) {
            chased = await pursueGoal(route.global, wanted).catch(() => null);
            if (chased && chased.done) {
              respond(pursuedReply(chased, [
                `${friendlyToolName(manifestCall.name)} could not do it, so this page's own controls were used`,
                chased.opened.length
                  ? `opened ${chased.opened.map((o) => `"${o}"`).join(", then ")}` : null,
              ], route.global));
              return;
            }
          }

          const note = describeVerification(result.verified, manifestCall);
          // Words the tool did not account for are said.
          const ignored = manifestCall.unmatchedWords;
          // A tool missing from this page's bundle, or a rule that timed out waiting,
          // is not an answer; let the page's controls try. Unless the attempt found an
          // empty panel, which is a real answer.
          const missingHere = result.ok === false
            && /is not a function on any manifest|waitFor: timed out/.test(String(result.error || ""))
            && !(chased && chased.emptyPanel);
          if (missingHere) {
            ruleTried = `${friendlyToolName(manifestCall.name)} is not on this page`;
            plannedTool = manifestCall;
          } else {
          respond({
            ...result, ok: result.ok !== false,
            plannedBy: cameFromPage ? "page" : "manifest", toolCall: manifestCall,
            display: {
              title: chased && chased.emptyPanel
                ? String(chased.emptyPanel).slice(0, 60)
                : friendlyToolName(usedInstead || manifestCall.name),
              // A substitution is stated, alongside the verification result.
              subtitle: [
                usedInstead ? `${friendlyToolName(manifestCall.name)} changed nothing, so this page's own control was used`
                  : manifestCall.movedTo ? `moved the map to ${manifestCall.movedTo}`
                  : manifestCall.insteadOf ? `searched instead of ${manifestCall.insteadOf}` : null,
                // Never "done" as a fallback: the control's own before and after where the
                // runner reports it.
                (() => {
                  const r = (result && result.result) || {};
                  if (r.wrongOne) {
                    return `asked for "${r.wrongOne}" but the page gave "${r.control}" - not acted on as named`;
                  }
                  if (typeof r.itChanged === "boolean") {
                    if (r.itChanged) return `${r.control}: ${r.was} \u2192 ${r.now}`;
                    return r.how === "click"
                      ? `${r.control}: clicked, but it is still ${r.now} - the click did not take`
                      : `${r.control} was already ${r.now} - nothing to change`;
                  }
                  // It did not run: say so. An empty panel is described as the page, not as
                  // our tooling's error.
                  if (chased && chased.emptyPanel) {
                    return `opened "${chased.emptyPanel}" and it is empty - this page has not `
                      + `put any controls in it yet`;
                  }
                  if (result.ok === false) {
                    return `did not run: ${String(result.error || "no reason given").slice(0, 90)}`;
                  }
                  return note ? note.text
                    : result.verified ? "ran, but nothing on the page changed"
                      : "ran - could not check whether the page changed";
                })(),
                ignored ? `ignored: ${ignored.join(", ")}` : null,
              ].filter(Boolean).join(" · "),
              stats: chased ? [{ label: "steps tried", value: String(chased.steps.length) }] : [],
              // What the loop tried.
              rows: (chased && chased.steps.length ? chased.steps.map((st) => ({
                name: String(st.label || st.did).slice(0, 50),
                value: st.did === "opened"
                  ? (st.appeared > 0 && st.appeared !== true ? `revealed ${st.appeared}` : "opened")
                  : pressedValue(st) ? pressedValue(st) : st.changed ? "changed" : st.alreadySo ? "already so" : "no change",
                meta: st.did,
                tone: st.did === "opened" || st.changed || st.alreadySo ? "ok" : "warn",
              })) : rankedChanges(result.verified).map((c) => ({
                name: nameOfChange(c),
                value: c.now === undefined ? "" : String(c.now).slice(0, 24),
                meta: c.was === undefined ? "" : `was ${String(c.was).slice(0, 24)}`,
                tone: "ok",
              }))).concat(chased && chased.unaccounted && chased.unaccounted.length
                && !(chased && chased.emptyPanel)
                ? [{ name: `never accounted for: ${chased.unaccounted.join(", ")}`,
                     value: "", meta: "", tone: "warn" }]
                : []),
              caveat: note && note.tone === "alert" ? note.text : undefined,
              source: route.global,
            },
          });
          return;
          }
        }

        // Any site, no model: match against the page's own controls. "What does this
        // page say", "summarise" and "explain" read the page.
        if (/\bread\b.*\b(page|this|site)\b|\bwhat('?s| is| does)\b.*\b(page|shown|displayed|say)\b|\bon (this|the) (page|screen)\b|\bsummari[sz]e\b|^\s*(?:please\s+)?explain\b.*\b(page|data|this|chart|graph|table|it)\b/i.test(wanted)) {
          const read = await invokeOnActiveTab("readPage", []).catch(() => ({ ok: false }));
          if (read.ok) {
            const d = read.result;
            const rows = [];
            for (const p of (d.pairs || []).slice(0, 8)) rows.push({ name: p.label, value: p.value, meta: "" });
            for (const r of (d.readouts || []).slice(0, Math.max(0, 8 - rows.length))) {
              rows.push({ name: r.label || r.text, value: r.unit ? `${r.value} ${r.unit}` : r.text, meta: "" });
            }
            const counts = [
              d.tables && d.tables.length ? `${d.tables.length} table${d.tables.length === 1 ? "" : "s"}` : null,
              d.pairs && d.pairs.length ? `${d.pairs.length} labelled values` : null,
              d.readouts && d.readouts.length ? `${d.readouts.length} readouts` : null,
              d.chart && d.chart.svgCharts.length ? `${d.chart.svgCharts.length} SVG chart${d.chart.svgCharts.length === 1 ? "" : "s"}` : null,
              d.chart && d.chart.canvasCount ? `${d.chart.canvasCount} canvas (unreadable)` : null,
            ].filter(Boolean);
            // A canvas with nothing readable: the captured feeds are the answer.
            let feeds = null;
            if (!rows.length && d.chart && d.chart.canvasCount) {
              const cap = await invokeOnActiveTab("capturedFeeds", []).catch(() => ({ ok: false }));
              if (cap.ok) feeds = cap.result;
            }
            if (feeds && feeds.count) {
              for (const f of feeds.feeds.slice(0, 8)) {
                rows.push({
                  name: f.url.replace(/^https?:\/\//, "").slice(0, 70),
                  value: `${f.status}`,
                  meta: [f.keys ? f.keys.join(", ") : null, f.bytes ? `${Math.round(f.bytes / 1024)}kB` : null].filter(Boolean).join(" · "),
                });
              }
            }
            respond({
              ok: true, plannedBy: "page-read", result: d, feeds: feeds || undefined,
              display: {
                title: d.title ? d.title.slice(0, 70) : "This page",
                subtitle: feeds && feeds.count
                  ? `chart is canvas - showing the ${feeds.count} data request${feeds.count === 1 ? "" : "s"} behind it`
                  : counts.length ? counts.join(" · ") : "no readable data found",
                stats: [], rows,
                caveat: feeds && !feeds.count ? feeds.note : d.note,
                note: d.headings && d.headings.length ? d.headings[0].slice(0, 60) : undefined,
                source: feeds && feeds.count ? "captured requests" : "live DOM",
              },
            });
            return;
          }
        }

        // A page that declares WebMCP tools has said what it can do; otherwise the
        // page's controls (GENERIC is on every route), hidden ones included. The
        // error reason is kept for the failure card.
        const inv = await invokeOnActiveTab("inventory", [{ includeHidden: true }])
          .catch((err) => ({ ok: false, error: String((err && err.message) || err) }));
        if (inv.ok) {
          const guess = forceModel ? null : planGenericTool(wantedOnly, inv.result);

          // A question never presses or offers to press; the page's own labels are
          // tried before giving up.
          if (!commandLike) {
            // A list the question is about answers it, model or no model.
            const { direct } = listChoicesFor(wanted, (inv.result && inv.result.controls) || []);
            if (direct) {
              respond({ ok: true, plannedBy: "page-data", answer: direct, display: {
                title: headlineOf(direct), answer: direct, subtitle: "read off the list this page offers, without asking the model",
                stats: [], rows: [], source: "this page" } });
              return;
            }
            const read = await invokeOnActiveTab("readPage", []).catch(() => ({ ok: false }));
            const found = read.ok ? answerFromPageLabels(wanted, read.result) : null;
            if (found) {
              respond({
                ok: true, plannedBy: "page-label", readFrom: read.result && read.result.url,
                display: {
                  title: String(found.hit.label).slice(0, 60),
                  subtitle: `${String(found.hit.value).slice(0, 60)} \u00b7 read from this page`,
                  stats: [{ label: String(found.hit.label).slice(0, 24),
                    value: String(found.hit.value).slice(0, 24) }],
                  rows: found.others.map((o) => ({
                    name: String(o.label).slice(0, 50), value: String(o.value).slice(0, 24),
                    meta: "also on this page", tone: "ok" })),
                  source: "this page",
                },
              });
              return;
            }
          }
          if (guess && guess.calls && !commandLike) {
            const why = explainFailure(wanted, route, inv, { modelOff: true });
            why.hint = "this page has controls with related names, but pressing one would change the page rather than answer - name the control if that is what you want";
            respond(why);
            return;
          }

          if (guess && guess.calls) {
            // Steps run in order, stopping at the first failure.
            const steps = [];
            for (const call of guess.calls) {
              const result = await runVerified(route.global, call);
              const own = (result && result.result) || {};
              steps.push({
                stateChanged: own.itChanged === true || own.already === true
                  || /^page(Check|PickRadio|SelectOption|Fill)$/.test(call.name),
                call, ok: result.ok !== false, result: result.result, error: result.error,
                // A step that changed nothing is reported; the control's own state first.
                changed: own.already ? false : couldCheck(result) ? didItMove(result) : undefined,
                already: own.already ? "already " + (own.now || "so") : undefined,
              });
              if (result.ok === false) break;
            }
            const failed = steps.find((st) => !st.ok);

            // Asked to switch something on with no state change seen: the loop finishes
            // it, and only its proven result is taken.
            const provedState = steps.some((st) => st.ok && st.stateChanged);
            if (!failed && !provedState && stateCommand && commandLike && !forceModel) {
              const chased = await pursueGoal(route.global, wanted,
                { avoid: guess.matched.map((m) => m.selector) }).catch(() => null);
              if (chased && chased.done) {
                respond(pursuedReply(chased, [
                  chased.opened.length
                    ? `opened ${chased.opened.map((o) => `"${o}"`).join(", then ")} to reach it`
                    : "the first match switched nothing on, so it kept going",
                ], route.global));
                return;
              }
            }
            // Counted by what changed, not what was pressed.
            const did = steps.filter((st) => st.ok && st.changed !== false).length;
            const settled = steps.filter((st) => st.ok && st.already).length;
            // The verb is not a word the page failed to match.
            const unmatched = guess.unmatchedWords.filter((w) => !CONTROL_VERB.test(w) && !verbFamily(w) && w !== "off");
            respond({
              ok: !failed,
              plannedBy: "page-match",
              steps,
              error: failed ? `"${failed.call.args.selector}" failed: ${failed.error}` : undefined,
              unmatchedWords: guess.unmatchedWords.length ? guess.unmatchedWords : undefined,
              display: {
                title: failed ? "Partly applied"
                  : did === 0 && settled ? "Already so"
                  : did === 0 ? "Nothing changed"
                  : did > 1 ? `Applied ${did} controls` : "Applied",
                subtitle: unmatched.length
                  ? `nothing on this page matched: ${unmatched.join(", ")}`
                  : guess.phrase,
                stats: [],
                rows: guess.matched.slice(0, steps.length).map((m, i) => {
                  const st = steps[i];
                  const noop = st && st.ok && st.changed === false && !st.already;
                  const was = st && st.result && typeof st.result.now === "string" && st.result.itChanged ? st.result.now : null;
                  return {
                    name: m.label || m.selector,
                    value: !st || !st.ok ? "failed" : st.already ? st.already : noop ? "no change" : was && /^(?:on|off|open|shut)$/.test(was) ? `now ${was}` : "done",
                    meta: st && !st.ok ? String(st.error || "no reason given").slice(0, 70) : m.covered.join(" "),
                    tone: !st || !st.ok ? "alert" : noop ? "warn" : "ok",
                  };
                }),
                source: "this page",
              },
            });
            return;
          }
          if (guess && guess.ambiguous) {
            // Two controls sharing a name are not always a real choice (a navbar link
            // and the layer itself): the loop tries, verifies and moves on, and only its
            // finished result is taken. What the search pressed and left is said on the
            // next card.
            let pressedLooking = [];
            if (commandLike && !forceModel) {
              const chased = await pursueGoal(route.global, wanted).catch(() => null);
              if (chased && !chased.done) {
                const shut = new Set(chased.steps.filter((st) => st.did === "closed").map((st) => st.label));
                pressedLooking = chased.steps.filter((st) => st.did !== "closed" && !shut.has(st.label) && (st.did === "opened" || st.changed)).map((st) => st.label).filter(Boolean);
              }
              if (chased && chased.done) {
                respond(pursuedReply(chased, [
                  chased.opened.length
                    ? `opened ${chased.opened.map((o) => `"${o}"`).join(", then ")} to reach it`
                    : "more than one control shared that name, so each was tried",
                  chased.unconfirmed ? "pressed - the page gave no sign it changed, so this could not be checked" : null,
                ], route.global));
                return;
              }
            }
            // A question is not a choice of buttons.
            if (ASKING_TO_READ.test(wanted)) {
              respond({
                ok: false,
                error: "I could not read an answer to that from this page.",
                display: {
                  title: "nothing here answers that",
                  subtitle: "this page was read, and nothing in it answers the question",
                  stats: [], rows: [],
                  note: "the model reads and explains; it could not this time."
                    + " Pressing one of this page's controls would not answer it either",
                  source: "this page",
                },
              });
              return;
            }
            respond({
              ok: false,
              needsChoice: true,
              error: "Several controls on this page could match that.",
              candidates: guess.ambiguous,
              display: {
                title: "Which one did you mean?",
                subtitle: `${guess.ambiguous.length} controls match - pick one`,
                stats: [], rows: [],
                note: pressedLooking.length ? `while looking it pressed ${pressedLooking.map((l) => `"${String(l).slice(0, 40)}"`).join(", ")}, which is still open` : undefined,
                // Choices as buttons.
                choices: guess.ambiguous.map((c) => ({
                  label: c.label || "(unlabelled)",
                  hint: c.kind || "",
                  call: c.call,
                })),
                source: "this page",
              },
            });
            return;
          }
        }

        // A command that matched no control but asks about something the agencies
        // know is answered, unless a control of that name sits behind a shut section.
        const behind = commandLike && dataCall && !forceModel
          ? await (async () => {
            const subject = meaningfulWords(wantedOnly).filter((w) => w.length > 2 && !verbFamily(w) && !CONTROL_VERB.test(w)
              && !/^(?:layers?|overlays?|button|checkbox)$/.test(w)).join(" ");
            const found = subject ? await invokeOnActiveTab("findInSections", [subject]).catch(() => null) : null;
            return !!(found && found.ok && found.result && found.result.door);
          })() : false;
        if (behind) forgetPageTools();
        if (commandLike && dataCall && !behind) {
          const result = await executeToolCall(route.global, dataCall);
          respond({ ...result, plannedBy: "fast-path", toolCall: dataCall, note: "no control matched, so this was answered from data" });
          return;
        }
        if (commandLike) {
          const pageWants = pageValueWants(wantedOnly);
          if (pageWants.length && inv.ok) {
            const readForValues = await invokeOnActiveTab("readPage", []).catch(() => ({ ok: false }));
            if (readForValues.ok) {
              const hits = findOnPage(readForValues.result, { wants: pageWants, place: null, day: null });
              if (hits) {
                respond({
                  ok: true, plannedBy: "from-page", values: hits,
                  display: {
                    title: (readForValues.result.title || "This page").slice(0, 70),
                    subtitle: "no control matched, so this was read from the page",
                    stats: [], rows: hits.map((h) => ({ name: String(h.label).slice(0, 60), value: "", meta: "" })),
                    source: "this page",
                  },
                });
                return;
              }
            }
          }
        }

        if (forceModel && !(await isLocalModelEnabled())) {
          // "model:" with the model off says so.
          respond({
            ok: false,
            error: 'The local model is off. Turn on "local model" in Debug tools, wait for it to finish loading, then ask again.',
            display: {
              title: "The model is switched off",
              subtitle: 'you asked for it by name with "model:", so nothing else was tried',
              stats: [], rows: [],
              note: "it is several gigabytes on first load and needs WebGPU",
              source: "model",
            },
          });
          return;
        }

        // Nothing single-step matched: pursue the goal for as many steps as it
        // takes (layers can sit three levels down). Only a finished run is reported.
        if (commandLike && !forceModel) {
          const chased = await pursueGoal(route.global, wanted).catch(() => null);
          if (chased && chased.done) {
            const acted = chased.steps.filter((st) => !/^(?:opened|closed)$/.test(st.did));
            const last = acted[acted.length - 1] || {};
            respond({
              ok: true, plannedBy: "pursued", steps: chased.steps,
              display: {
                title: String(last.label || "Done").slice(0, 60),
                subtitle: [
                  chased.opened.length
                    ? `opened ${chased.opened.map((o) => `"${o}"`).join(", then ")} to reach it`
                    : null,
                  typeof last.was === "boolean" || typeof last.now === "boolean"
                    ? `${last.label}: ${last.was} \u2192 ${last.now}`
                    : chased.unconfirmed ? "pressed - the page gave no sign it changed, so this could not be checked"
                    : "the page responded",
                ].filter(Boolean).join(" \u00b7 "),
                stats: [{ label: "steps", value: String(chased.steps.length) }],
                rows: chased.steps.map((st) => ({
                  name: String(st.label || st.did).slice(0, 50),
                  value: st.did === "opened" ? (st.appeared > 0 && st.appeared !== true ? `revealed ${st.appeared}` : "opened") : st.did === "closed" ? "shut again, it did not hold it"
                        : pressedValue(st) ? pressedValue(st) : st.changed ? "changed" : st.alreadySo ? "already so" : "no change",
                  meta: st.did,
                  tone: st.did === "opened" || st.changed || st.alreadySo ? "ok" : "warn",
                })),
                source: route.global,
              },
            });
            return;
          }
        }

        // Nothing matched: open what looks like it opens something and look again,
        // since a panel built with {#if open} does not exist until pressed.
        // Doors pressed that led nowhere: shut again where they say they open,
        // otherwise named on the card, since the page has changed.
        const leftPressed = doorsLeftThisAsk;
        if (!commandLike || forceModel) { /* only for instructions */ } else {
          const found = await invokeOnActiveTab("disclosures", [{ match: wanted }])
            .catch(() => ({ ok: false }));
          // Only doors named for the request or for holding controls. One named
          // for the request must say it opens something: a plain button sharing
          // a word is the action itself ("reset" pressed Reset all filters here,
          // and the card said nothing matched).
          const candidates = ((found.ok && found.result && found.result.disclosures) || [])
            .filter((d) => ((d.related && d.stated) || d.generic) && !doorsOpenedThisAsk.has(d.selector));
          const shutOrNote = async (d, opened) => {
            if (d.related || !opened || !opened.ok || !opened.result || opened.result.alreadyOpen || opened.result.by === "hover") return;
            if (d.stated) {
              await runVerified(route.global, { name: "pageClick", args: { selector: d.selector } }).catch(() => null);
              forgetPageTools();
            } else leftPressed.push(d.label);
          };
          for (const d of candidates.slice(0, 3)) {
            doorsOpenedThisAsk.add(d.selector);
            const opened = await invokeOnActiveTab("openDisclosure", [d.selector]).catch(() => null);
            if (!opened || !opened.ok || !opened.result.appeared) { await shutOrNote(d, opened); continue; }

            const fresh = await invokeOnActiveTab("inventory", [{ includeHidden: true }]).catch(() => ({ ok: false }));
            if (!fresh.ok) { await shutOrNote(d, opened); continue; }
            forgetPageTools();
            const retry = planGenericTool(wantedOnly, fresh.result);
            if (!retry || !retry.calls) { await shutOrNote(d, opened); continue; }

            const steps = [];
            for (const call of retry.calls) {
              const out = await runVerified(route.global, call);
              steps.push({ call, ok: out.ok !== false, changed: out.verified ? out.verified.changed : undefined });
              if (out.ok === false) break;
            }
            const failed = steps.find((st) => !st.ok);
            respond({
              ok: !failed, plannedBy: "opened-then-acted", openedFirst: opened.result.opened, steps,
              display: {
                title: retry.matched.map((m) => m.label).join(" + ").slice(0, 60) || "Done",
                subtitle: `opened "${opened.result.opened}" first - ${opened.result.appeared} more controls appeared`,
                stats: [],
                rows: retry.matched.slice(0, steps.length).map((m, i) => ({
                  name: m.label || m.selector, value: steps[i] && steps[i].ok
                    ? (steps[i].changed === false ? "no change" : "done") : "failed",
                  meta: (m.covered || []).join(" "),
                  tone: steps[i] && steps[i].ok ? (steps[i].changed === false ? "warn" : "ok") : "alert",
                })),
                source: "this page",
              },
            });
            return;
          }
        }

        if (!(await isLocalModelEnabled())) {
          // Everything cheap was tried: report what was understood and searched.
          const why = explainFailure(msg.instruction || "", route, inv, { modelOff: true });
          why.hint = "name a measurement and a place (\"gage height in Wyoming\"), or use a control's own wording from the list above"
          if (leftPressed.length && why.display) {
            why.steps = leftPressed.map((label) => ({ did: "opened", label, appeared: 0 }));
            why.display.rows = [...leftPressed.map((label) => ({ name: label, value: "pressed while looking", meta: "nothing new appeared", tone: "warn" })),
              ...(why.display.rows || [])];
          }

          respond(why);
          return;
        }

        // modelStatus handles a missing document.
        const status = await modelStatus({ maxAgeMs: 0 });
        // An unreadable page says so, whatever the model is doing.
        const pageUnreadable = inv && inv.ok === false;
        if (pageUnreadable) {
          respond(explainFailure(wanted, route, inv, { modelOff: true }));
          return;
        }
        if (!status || !status.ready) {
          respond({
            ok: false,
            stillLoading: true,
            error: !status
              ? "No quick match for that, and the local model is not answering yet - it loads in the background, so wait a moment and ask again."
              : status.hasGpu
                ? `No quick match for that, and the local model is still loading${status.progress ? ` (${status.progress})` : ""}. Wait and ask again.`
                : "No quick match for that, and this browser/machine has no WebGPU, so the local model can't load at all here.",
          });
          return;
        }

        // The model has had its turn through the agent loop; one request, one planner.
        if (modelTried) {
          respond({
            ok: false, plannedBy: "model",
            error: modelGaveUp || "the local model did not find a way to do that on this page",
            display: {
              title: "the model got nowhere",
              subtitle: modelGaveUp || "it was asked and did not reach a control that does this",
              stats: [], rows: [],
              note: modelSaid ? `it replied: ${String(modelSaid).slice(0, 140)}` : undefined,
              source: modelName((await modelStatus()) && (await modelStatus()).model),
            },
          });
          return;
        }
        const known = await agentTools(route.global, wanted, { max: 12 });
        // Kept only where there are no page tools to describe it.
        const context = known.page.length ? null : await buildContext(route.global);
        // The model picks from a numbered list (one token); argsForTool fills the
        // arguments and cannot invent values.
        const shortlist = known.all.map((t) => ({
          name: t.name,
          gist: String(t.description || "").split(/[.\u2013-]/)[0].trim().slice(0, 60),
        }));
        const picked = await chrome.runtime.sendMessage({
          target: "offscreen", type: "llmPick",
          instruction: wanted, tools: shortlist,
        });

        // The scorer's pick, for comparison (entry one of the shortlist).
        const scorerPick = known.all[0] ? known.all[0].name : null;

        let plan = null;
        if (picked && picked.ok && picked.index !== null && known.all[picked.index]) {
          const def = known.all[picked.index];
          const args = argsForTool(def, wanted, meaningfulWords(wanted)) || {};
          plan = { ok: true, toolCall: { name: def.name, args }, pickedIn: picked.ms,
            agreed: def.name === scorerPick, scorerPick };
        } else if (picked && picked.ok) {
          // The model said none of them fit, which is an answer.
          plan = { ok: true, toolCall: null, text: "none of this page's tools fit that" };
        } else {
          // Picking failed: the older JSON path.
          plan = await chrome.runtime.sendMessage({
            target: "offscreen", type: "llmPlanJson",
            instruction: wanted, tools: known.all, context,
          });
        }
        // A missing offscreen document resolves undefined.
        if (!plan) {
          respond({ ok: false, error: "the local model did not answer - it may still be loading" });
          return;
        }
        if (!plan.ok) { respond(plan); return; }
        if (!plan.toolCall) {
          respond({ ok: true, modelReply: plan.text, calledOn: route.global });
          return;
        }
        // A named tool must exist in TOOL_DEFS or among the page's tools.
        const isKnown = findToolDef(route.global, plan.toolCall.name)
          || known.page.some((t) => t.name === plan.toolCall.name);
        if (!isKnown) {
          respond({
            ok: false,
            error: `the model asked for "${plan.toolCall.name}", which isn't a tool here`,
            available: toolsFor(route.global).map((t) => t.name),
            modelOutput: plan.raw,
          });
          return;
        }
        const result = await executeToolCall(route.global, plan.toolCall);
        // The model's choice, the scorer's, and the time it cost.
        const chose = plan.toolCall ? plan.toolCall.name : "(none)";
        const note = plan.scorerPick === undefined ? undefined
          : plan.agreed
            ? `model and scorer both chose ${chose}${plan.pickedIn ? ` · ${plan.pickedIn}ms` : ""}`
            : `model chose ${chose}; without it, ${plan.scorerPick}${plan.pickedIn ? ` · ${plan.pickedIn}ms` : ""}`;
        const display = result.result && result.result.display
          ? { ...result.result.display, caveat: note || result.result.display.caveat }
          : result.display;
        respond({ ...result, plannedBy: plan.pickedIn ? "webllm-pick" : "webllm-json",
          toolCall: plan.toolCall, modelMs: plan.pickedIn,
          modelChose: chose, scorerWouldChoose: plan.scorerPick, agreed: plan.agreed,
          display });
      } catch (err) {
        // The stack, not only the message.
        debugLog("[smartAsk] threw", err && err.stack ? err.stack : err);
        respond({ ok: false, error: String((err && err.message) || err) });
      } finally {
        if (afterAnswer) await afterAnswer.catch(() => {});
        stopKeepAlive();
        // Its work has wound down: nothing left to stop.
        if (activeAsk === thisAsk) activeAsk = null;
        liveAsks.delete(thisAsk.id);
      }
    })();
    return true;
  }
});
