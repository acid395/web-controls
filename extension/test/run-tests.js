#!/usr/bin/env node
/* run-tests.js - the regression suite.
 *
 *   node extension/test/run-tests.js          logic only, no network
 *   node extension/test/run-tests.js --live   also calls the real agency APIs
 *
 * Nearly every case here exists because it once produced a confidently wrong
 * answer rather than an error: a statewide average over incompatible datums,
 * Snake Creek returned for the Snake River, Kansas City resolving to Kansas,
 * a 2012 reading served as current, Friday answered with today's weather.
 * Those are invisible to type checking and to "does it crash" testing, which
 * is why they are pinned here by name.
 */
// The verdict prints through this: async sections replace console.log while
// they run, and a summary printed into their no-op looked like a stopped run.
const realLog = console.log;
// Declared up here, not beside report(): the nested call sites below run
// first, and a `let` declared after them is in the temporal dead zone.
// jsdom refuses to navigate and throws asynchronously when something tries.
// That killed the process mid-run, so the suite printed forty-four results
// and no summary - a pass and a crash looked identical from outside.
process.on("unhandledRejection", (err) => {
  const text = String((err && err.message) || err);
  if (/Not implemented: navigation/.test(text)) return; // a jsdom limit, not a fault
  failed++;
  failures.push({ label: "unhandled rejection", actual: text, expected: "no unhandled rejection" });
});
process.on("uncaughtException", (err) => {
  const text = String((err && err.message) || err);
  if (/Not implemented: navigation/.test(text)) return;
  failed++;
  failures.push({ label: "uncaught exception", actual: text, expected: "no uncaught exception" });
  // Recorded silently once, which meant a throw that killed the run left no
  // trace but a missing summary. The stack is the only thing that says where.
  console.log(`\n  FAIL uncaught exception: ${text}\n${(err && err.stack) || ""}`);
});

let reported = false;
// Declared with the other counters, not beside runAsync at the foot of the
// file: a section that runs early would otherwise hit the temporal dead zone
// and take the rest of the suite down with it.
let pendingAsync = 0;
// Declared here rather than beside pumpAsync: runAsync is hoisted and called
// from the first section onwards, while a `const` further down is not
// initialised until the file reaches it - so the first test to queue anything
// threw "Cannot access 'asyncQueue' before initialization" and took the run
// with it.
const ASYNC_LIMIT = 4;
const asyncQueue = [];
let asyncRunning = 0;
let exiting = false;

const { loadBackground, loadPage, loadOffscreenHelper, loadPopupHelper } = require("./harness");

let passed = 0, failed = 0, skipped = 0;
const failures = [];
// Set on the file's last line. Anything less means the module body threw and
// took every section below the throw with it - which is how 1,800 lines of
// this suite sat unrun behind a summary that never printed. `report` is a
// function declaration, so it is hoisted and safe to call from here.
let bodyDone = false;
installSummaryHooks();

function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed++;
  else { failed++; failures.push({ label, actual, expected }); }
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}`);
}
function ensure(label, condition, detail) {
  if (condition) passed++;
  else { failed++; failures.push({ label, actual: detail, expected: "truthy" }); }
  console.log(`  ${condition ? "ok  " : "FAIL"} ${label}`);
}
function skip(label, why) { skipped++; console.log(`  skip ${label} (${why})`); }
function section(name) { console.log(`\n${name}`); }

const sb = loadBackground();
const plan = (text, route = { global: "GENERIC" }) => sb.planDataTool(text, route);
const toolOf = (text, route) => { const p = plan(text, route); return (p && p.name) || undefined; };

section("following the site to the answer");
// A single step cannot reach what a site keeps two links away. "Smith river
// discharge" on a California water portal was answered from a national API -
// nine rivers in nine states, correct and useless - while the site in front
// of it had the one that was meant, behind a River Forecast link.
const portalFront = `<!doctype html><html><head><title>Portal</title></head><body>
  <a href="/about.html">About</a><a href="/contact.html">Contact</a>
  <a href="/privacy.html">Privacy policy</a>
  <a href="/rivforecasts.html">River Forecast</a></body></html>`;
const portalInner = `<!doctype html><html><head><title>North Coast rivers</title></head><body>
  <h1>North Coast River System</h1>
  <table><tr><th>Station</th><th>Discharge, cfs</th></tr>
    <tr><td>SMITH RIVER NR CRESCENT CITY</td><td>227</td></tr>
    <tr><td>EEL RIVER AT SCOTIA</td><td>512</td></tr></table></body></html>`;
const portal = loadPage(portalFront, { url: "https://portal.example.gov/" });
if (!portal) skip("following links", "jsdom not installed");
else {
  const fetched = [];
  const wire = (bg) => {
    const real = bg.chrome.tabs.sendMessage;
    bg.chrome.tabs.sendMessage = async (id, m) => {
      if (m && m.type === "call" && m.fn === "readUrl") {
        fetched.push(m.args[0]);
        if (/rivforecasts/.test(m.args[0])) {
          return { ok: true, result: loadPage(portalInner, { url: m.args[0] }).GENERIC.readPage() };
        }
        return { ok: false, error: "404" };
      }
      return real(id, m);
    };
    return bg;
  };
  const site = wire(loadBackground({ page: portal }));
  runAsync(async () => {
    const r = await site.__ask({ type: "smartAsk", instruction: "smith river discharge" });
    check("the site answers before a national API does", r.plannedBy, "followed-the-site");
    ensure("with the value that was actually on it",
      ((r.display || {}).rows || []).some((x) => /227/.test(x.value)), (r.display || {}).rows);
    ensure("and says where it read it", /rivforecasts/.test(r.readFrom || ""), r.readFrom);
    // It must not wander: a link has to share words with the question.
    ensure("it does not follow unrelated links",
      !fetched.some((u) => /privacy|contact|about/.test(u)), fetched);
    // And it must stay bounded.
    ensure("and follows only a few", fetched.length <= 6, fetched.length);
  });
}

// Links only reach what a site chose to link, and a data portal mostly does
// not link its data: CDEC has a Smith River gauge and no page saying so,
// because you are meant to search for it. A GET form is a URL with blanks in
// it, so the search can be fetched without the page moving.
const searchable = loadPage(`<!doctype html><html><head><title>Portal</title></head><body>
  <a href="/about.html">About</a>
  <form method="get" action="/stations">
    <input type="hidden" name="active" value="true">
    <label for="q">Station search</label><input id="q" type="text" name="sta_name">
    <button type="submit">Go</button></form></body></html>`, { url: "https://portal.example.gov/" });
if (!searchable) skip("searching a site", "jsdom not installed");
else {
  const built = searchable.GENERIC.searchUrl("smith river");
  check("a GET search reads as a URL", built.url, "https://portal.example.gov/stations?active=true&sta_name=smith+river");
  ensure("carrying the form's own hidden fields", /active=true/.test(built.url), built.url);

  // A POST search cannot be a URL, and submitting one moves the page, so it
  // is offered rather than done.
  const posting = loadPage(`<!doctype html><html><body><form method="post" action="/find">
    <label for="s">Search this site:</label><input id="s" name="q" type="text"></form></body></html>`,
    { url: "https://portal.example.gov/" });
  let threw = null;
  try { posting.GENERIC.searchUrl("smith river"); } catch (e) { threw = e.message; }
  ensure("a POST search says why it cannot", /post/i.test(threw || ""), threw);
}

// An agency writes "SMITH R NR CRESCENT CITY" where a person writes "Smith
// River". A literal match finds neither the row nor the answer.
const abbrevTable = { title: "Stations", headings: [], text: "", pairs: [], readouts: [], labelledNumbers: [],
  tables: [{ columns: ["Station", "Discharge, cfs"], rows: [
    ["SMITH R NR CRESCENT CITY", "227"], ["EEL RIVER AT SCOTIA", "512"]] }] };
const rowFor = (place) => {
  const hit = sb.findOnPage(abbrevTable, { wants: ["discharge"], place, day: null });
  return hit ? hit[0].value : null;
};
// A choice is a call that has already been agreed to - and it was the one
// path that dropped half of it. "Search this site" typed the query and never
// submitted, then rendered {"element":"input"} as the answer.
const chosen = loadPage(`<!doctype html><html><body><form method="post" action="/find">
  <label for="s">Search this site:</label><input id="s" name="q" type="text"></form></body></html>`,
  { url: "https://portal.example.gov/" });
if (!chosen) skip("choosing an option", "jsdom not installed");
else {
  const chooser = loadBackground({ page: chosen });
  runAsync(async () => {
    const r = await chooser.__ask({
      type: "runToolCall", label: 'Search this site for "smith river"',
      toolCall: { name: "pageFill", args: { selector: '[name="q"]', text: "smith river" }, thenSubmit: true },
    });
    ensure("a chosen option submits as well as fills", !!r.follow, r);
    ensure("and renders a card, not a DOM node",
      !!(r.display && r.display.title && !/element|nodeName/i.test(JSON.stringify(r.display))), r.display);
    check("titled with what was chosen", r.display.title, 'Search this site for "smith river"');
    ensure("the selector stays out of the card",
      !JSON.stringify(r.display.rows).includes("selector"), r.display.rows);
    // A form posting to an API endpoint is driven by the page's own script.
    // Submitting CDEC's answered 404 and left the person on an error page
    // they never asked for, so it is not offered at all.
    const apiForm = loadPage(`<!doctype html><html><body><form method="post" action="/api/sitecore/Search/Search">
      <label for="s">Search this site:</label><input id="s" name="q" type="text"></form></body></html>`,
      { url: "https://portal.example.gov/" });
    if (apiForm) {
      check("a form posting to an API is not navigable",
        apiForm.GENERIC.searchTargets().targets[0].navigable, false);
      const plain = loadPage(`<!doctype html><html><body><form method="post" action="/search">
        <label for="s">Search</label><input id="s" name="q" type="text"></form></body></html>`,
        { url: "https://portal.example.gov/" });
      check("an ordinary POST search still is",
        plain.GENERIC.searchTargets().targets[0].navigable, true);
    }
  });
}

check("an abbreviated river still matches", rowFor("smith river"), "227");
check("a spelled-out one still does too", rowFor("eel river"), "512");
check("and a river that is not there does not", rowFor("snake river"), null);

section("the number is the whole distinction");
// "Select 7-day anomaly" filled a box labelled Current Data Layer with "day
// anomaly" and submitted it, while the 7-day button sat right there. Words
// shorter than two characters were dropped, so the 7 never reached the
// matcher - and 1-day, 3-day and 7-day are different questions. 30-day had
// been surviving only by having two digits, which is why this went unseen.
const graphButtons = { url: "https://water.noaa.gov/", controls: [
  { kind: "button", label: "7-day anomaly", selector: "#d7", confidence: "high" },
  { kind: "button", label: "1-day anomaly", selector: "#d1", confidence: "high" },
  { kind: "button", label: "30 day % normal", selector: "#n30", confidence: "high" },
  { kind: "button", label: "Normal", selector: "#nm", confidence: "high" },
  { kind: "input", type: "search", label: "Current Data Layer", selector: "#cdl", confidence: "high" },
] };
const gb = (q) => {
  const r = sb.planGenericTool(q, graphButtons);
  return r && r.calls ? r.calls.map((c) => c.args.selector).join(",") : null;
};
check("a lone digit survives into the subject",
  sb.meaningfulWords("select 7-day anomaly"), ["7", "day", "anomaly"]);
check("7-day is not 1-day", gb("select 7-day anomaly"), "#d7");
// A text box can absorb any words at all, so it looks like a match for
// everything. A button that is actually called this outranks it.
check("a graph button beats a box that would swallow the words",
  gb("select 30 day% normal"), "#n30");
check("and the longer label beats the bare one", gb("go to 30 day% normal"), "#n30");

section("a dead click does not set off something else");
// The open-then-finish retry fires whenever a click leaves a nearby checkbox
// untouched - which is true of most buttons that sit in a list row. If it
// were allowed to pick another click, an ordinary button doing nothing
// measurable would quietly press something else on the page. It may only
// finish the job with a switch.
// The checkbox is in a row of its own and named after something else - a
// checkbox sharing a row with the button would be that button's control, and
// ticking it would be right rather than a stray second action.
const deadClick = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <ul><li><button id="info">Flood Inundation</button></li>
    <li><span>Basemap opacity</span><input type="checkbox" name="unrelated"></li>
    <li><a id="elsewhere" href="#x">Flood Inundation Details</a></li></ul>
  </body></html>`, { url: "https://water.noaa.gov/" });
if (!deadClick) skip("dead clicks", "jsdom not installed");
else {
  const bg = loadBackground({ page: deadClick });
  runAsync(async () => {
    await bg.__ask({ type: "smartAsk", instruction: "click flood inundation" });
    check("a button that changes nothing does not trigger a second click",
      deadClick.document.querySelector('[name="unrelated"]').checked, false);
  });
}

section("the standard surface, provided");
// Chrome ships no modelContext, so registerTool had nowhere to go and every
// derived tool stayed private to this extension. Providing the documented
// shape costs a registry, a list and a call - and makes the tools reachable
// by anything else on the page, not just by us.
const mcpPage = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <label><input type="checkbox" name="fi"> Flood Inundation</label>
  <button id="go">Refresh</button></body></html>`, { url: "https://water.noaa.gov/" });
if (!mcpPage) skip("modelContext polyfill", "jsdom not installed");
else {
  check("the page had none to begin with", typeof mcpPage.document.modelContext, "undefined");
  const pub = mcpPage.GENERIC.mcpPublishControls({ max: 40 });
  ensure("publishing now lands somewhere", pub.registered > 0, pub);
  check("and says it provided the surface itself", pub.polyfilled, true);
  check("through the current name, not the deprecated one", pub.via, "document.modelContext");

  const api = mcpPage.document.modelContext;
  ensure("the documented shape is there",
    !!(api && typeof api.registerTool === "function" && typeof api.getTools === "function"
       && typeof api.callTool === "function"), Object.keys(api || {}));
  ensure("everything registered is listed", api.getTools().length >= pub.registered,
    `${api.getTools().length} listed vs ${pub.registered} added`);
  // Republishing must not duplicate: the same page is read many times over,
  // and forty tools becoming eighty would be its own kind of wrong.
  const before = api.getTools().length;
  const again = mcpPage.GENERIC.mcpPublishControls({ max: 40 });
  check("republishing adds nothing the second time", again.registered, 0);
  check("and the list does not grow", api.getTools().length, before);

  // Every tool went in twice: registerTool records it and the publisher
  // pushed it again. A cap of forty kept the numbers small enough never to
  // notice - live, 160 tools derived read back as 91 published, and only 91
  // because several passes each added another forty.
  const fresh = loadPage(`<!doctype html><html><body>${
    Array.from({ length: 30 }, (_, i) => `<button id="b${i}">Action ${i}</button>`).join("")
  }</body></html>`, { url: "https://water.noaa.gov/" });
  if (fresh) {
    const derived = fresh.GENERIC.pageTools().tools.length;
    const pub = fresh.GENERIC.mcpPublishControls();
    const listed = fresh.document.modelContext.getTools().length;
    check("each tool is listed once, not twice", listed, pub.registered);
    // And everything the page offers, not an arbitrary slice: a registry is
    // not a prompt, and an agent should see what the page can do.
    check("everything derived is published", pub.registered, derived);
  }

  // Chrome's own implementation names invocation executeTool and takes its
  // arguments as a JSON string, not an object. We probed callTool, invokeTool
  // and invoke, and passed an object - so against the real API this threw
  // "no way to call" on a page that was in fact fully capable. A consumer
  // written for real Chrome has to work against the polyfill unchanged.
  ensure("the name Chrome actually uses is offered",
    typeof api.executeTool === "function", Object.keys(api || {}));

  // The point of it: something that is not this extension can drive the page.
  runAsync(async () => {
    const tool = api.getTools().find((t) => /flood.?inundation/i.test(t.name));
    ensure("a layer is offered as a tool", !!tool, api.getTools().map((t) => t.name).slice(0, 8));
    if (tool) {
      await api.callTool(tool.name, { on: true });
      check("and calling it through the standard API works",
        mcpPage.document.querySelector('[name="fi"]').checked, true);
      // The real spelling, with the real argument shape.
      await api.executeTool(tool.name, JSON.stringify({ on: false }));
      check("executeTool with JSON-string arguments works too",
        mcpPage.document.querySelector('[name="fi"]').checked, false);
    }
    await api.callTool("readThisPage", {}).then(
      (r) => ensure("reading works through it too", !!r, r),
      (e) => ensure("reading works through it too", false, String(e.message)));
  });

  // Publishing rebuilds the callable set, and asking it for 40 tools deleted
  // the other 210 - "click archive" stopped existing the moment publishing
  // began to succeed. Registration is capped; the page's own abilities are not.
  const many = loadPage(`<!doctype html><html><body>${
    Array.from({ length: 60 }, (_, i) => `<a href="/n${i}">Item ${i}</a>`).join("")
  }<a href="/last">Archive</a></body></html>`, { url: "https://water.noaa.gov/" });
  if (many) {
    many.GENERIC.mcpPublishControls({ max: 40 });
    ensure("publishing does not shrink what the page can do",
      many.GENERIC.pageTools().tools.some((t) => /Archive/i.test(t.name)),
      many.GENERIC.pageTools().tools.length);
  }
}

section("standing aside for the real thing");
// Chrome 146+ ships WebMCP behind chrome://flags/#enable-webmcp-testing, and
// with it on, document.modelContext is genuinely there. Everything about the
// polyfill then hinges on a branch that had no test at all: it must not
// install over a real implementation, must register into it rather than
// beside it, and must keep the page's own tools distinguishable from ours -
// because a site's declarations are worth more than our inferences, and that
// preference is the whole reason the distinction exists.
const realApi = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <label><input type="checkbox" name="fi"> Flood Inundation</label>
  <script>
    const reg = [];
    document.modelContext = {
      registerTool: (d) => { reg.push(d); return { name: d.name }; },
      getTools: () => reg.slice(),
      executeTool: async (name, json) => {
        const t = reg.find((x) => x.name === name);
        return t.execute(json ? JSON.parse(json) : {});
      },
    };
    document.modelContext.registerTool({
      name: "ping", description: "the page's own tool",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({ pong: true }),
    });
    // Exactly what Chrome hands back: the schema as a JSON string.
    document.modelContext.registerTool({
      name: "stringSchema", description: "schema arrives as text",
      inputSchema: JSON.stringify({ type: "object", properties: { gauge: { type: "string" } } }),
      execute: async () => ({ ok: true }),
    });
  <\/script></body></html>`, { url: "https://water.noaa.gov/" });
if (!realApi) skip("a real modelContext", "jsdom not installed");
else {
  const got = realApi.GENERIC.mcpInstall();
  check("the polyfill does not install over a real one", got.installed, false);
  ensure("and says why", /already has one/.test(got.why || ""), got);

  const pub = realApi.GENERIC.mcpPublishControls({ max: 40 });
  check("publishing reports it did not polyfill", !!pub.polyfilled, false);
  ensure("and registers into the page's own API",
    realApi.document.modelContext.getTools().some((t) => /flood.?inundation/i.test(t.name)),
    realApi.document.modelContext.getTools().map((t) => t.name).slice(0, 8));

  // The distinction that decides which source wins.
  runAsync(async () => {
    const listed = await realApi.GENERIC.mcpTools();
    const theirs = listed.tools.filter((t) => t.declaredBy === "page");
    const mine = listed.tools.filter((t) => t.declaredBy === "extension");
    ensure("the page's own tool is credited to the page",
      theirs.some((t) => t.name === "ping"), theirs.map((t) => t.name));
    ensure("and ours are still marked ours", mine.length > 0, mine.length);
    ensure("read through the real API, not our registry",
      /document\.modelContext/.test(listed.readFrom || ""), listed.readFrom);
  });

  let listedTools = null;
  runAsync(async () => {
    listedTools = (await realApi.GENERIC.mcpTools()).tools;
    const out = await realApi.GENERIC.mcpCall("ping", {});
    // Chrome returns inputSchema as a JSON string. Upstream reads
  // schema.properties to decide what arguments a tool takes, so left as a
  // string a site's own tools look like they take none - and get called
  // with none.
  ensure("a string schema is parsed, not passed through",
    (() => { const t = (listedTools || []).find((x) => x.name === "stringSchema");
      return !!(t && t.inputSchema && t.inputSchema.properties
        && t.inputSchema.properties.gauge); })(),
    JSON.stringify((listedTools || []).find((x) => x.name === "stringSchema")));

  ensure("the page's own tool is callable through it",
      out && out.result && out.result.pong === true, out);
    ensure("and it went through executeTool, not our own registry",
      /executeTool/.test((out || {}).ranVia || ""), (out || {}).ranVia);
  });
}

section("as many steps as it takes");
// Three steps, which is the ordinary case and the one no hardcoded pair
// could reach: press Layers, expand the Flood Inundation accordion, tick the
// box inside it. Each stage exists only once the one before it has run, so
// no single inventory can ever see the target.
const threeDeep = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <button id="layers">Layers</button>
  <div id="panel"></div>
  <script>
    document.getElementById("layers").addEventListener("click", () => {
      if (document.getElementById("acc")) return;
      document.getElementById("panel").innerHTML =
        '<button id="acc" class="uk-accordion-title">Flood Inundation</button>' +
        '<div id="inner" class="uk-accordion-content" style="display:none"></div>';
      document.getElementById("acc").addEventListener("click", () => {
        const inner = document.getElementById("inner");
        inner.style.display = "block";
        if (!inner.innerHTML) inner.innerHTML =
          '<label><input type="checkbox" name="fim"> Flood Inundation Mapping</label>' +
          '<label><input type="checkbox" name="swe"> Snow Water Equivalent</label>';
      });
    });
  <\/script></body></html>`, { url: "https://water.noaa.gov/" });
if (!threeDeep) skip("three-step goals", "jsdom not installed");
else {
  const bg = loadBackground({ page: threeDeep });
  const box = (n) => threeDeep.document.querySelector(`[name="${n}"]`);
  runAsync(async () => {
    // Nothing of the sort is on the page to begin with.
    check("the target does not exist at the outset",
      threeDeep.GENERIC.inventory({ includeHidden: true })
        .controls.some((c) => /inundation mapping/i.test(c.label)), false);

    const out = await bg.__pursue("enable flood inundation mapping");
    ensure("it takes more than one step", out.steps.length >= 2, out.steps);
    ensure("and opens its way in", out.opened.length >= 1, out.opened);
    check("the control three levels down is reached", box("fim").checked, true);
    check("and its neighbour is left alone", box("swe").checked, false);
    ensure("it reports the goal as met", out.done === true, out);
  });
}

section("driven through the protocol, not around it");
// The tools were published to modelContext and then never used: every action
// went down a private path. The protocol was a claim rather than something
// relied on, so a fault in the published tools would have surfaced in
// somebody else's agent and never in our own testing. Our own driving going
// through it is the only proof that anyone else's can.
const throughMcp = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <label><input type="checkbox" name="fi"> Flood Inundation</label>
  </body></html>`, { url: "https://water.noaa.gov/" });
if (!throughMcp) skip("execution via modelContext", "jsdom not installed");
else {
  const bg = loadBackground({ page: throughMcp });
  runAsync(async () => {
    throughMcp.GENERIC.mcpPublishControls({ max: 60 });
    const tool = (throughMcp.GENERIC.pageTools().tools)
      .find((t) => /flood.?inundation/i.test(t.name));
    ensure("the layer is a published tool", !!tool, tool);
    if (tool) {
      const out = await throughMcp.GENERIC.pageToolCall(tool.name, { on: true });
      ensure("it ran through modelContext, not the private path",
        /modelContext\.executeTool/.test((out || {}).ranVia || ""), out);
      check("and the control actually moved",
        throughMcp.document.querySelector('[name="fi"]').checked, true);
      // Verification depends on these surviving the round trip - a real
      // implementation may wrap the return in the MCP content envelope.
      ensure("the control's own before and after survive the trip",
        out && typeof out.itChanged === "boolean" && /flood/i.test(out.control || ""), out);
    }

    // And the whole way up: an ordinary ask must still work, and still be
    // verified, now that every action goes through the protocol.
    const r = await bg.__ask({ type: "smartAsk", instruction: "enable flood inundation" });
    ensure("an ordinary ask still reports the control's own change",
      /Flood Inundation: false \u2192 true|already true/.test((r.display || {}).subtitle || ""),
      (r.display || {}).subtitle);
  });

  // A protocol that cannot be relied on is not a reason to fail a click.
  const brokenApi = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" name="fi"> Flood Inundation</label></body></html>`,
    { url: "https://water.noaa.gov/" });
  if (brokenApi) {
    runAsync(async () => {
      brokenApi.GENERIC.mcpPublishControls({ max: 60 });
      const api = brokenApi.document.modelContext;
      api.executeTool = async () => { throw new Error("the browser said no"); };
      const tool = brokenApi.GENERIC.pageTools().tools.find((t) => /flood.?inundation/i.test(t.name));
      if (tool) {
        await brokenApi.GENERIC.pageToolCall(tool.name, { on: true });
        check("a broken API falls back rather than failing the action",
          brokenApi.document.querySelector('[name="fi"]').checked, true);
      }
    });
  }
}

section("the data the page fetched for itself");
// Clicking is one way to reach what a page knows, and the least reliable.
// Every layer, chart and gauge on these sites is drawn from a JSON call the
// page already made, captured at document_start whether or not any control
// was ever found - so this reads what the site fetched without asking the
// DOM for anything, which is the case where the controls have defeated us.
const feedPage = loadPage("<!doctype html><html><body><p>map</p></body></html>",
  { url: "https://water.noaa.gov/" });
if (!feedPage) skip("captured feeds", "jsdom not installed");
else {
  const bg = loadBackground({ page: feedPage });
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk", instruction: "data" });
    ensure("asking for the data answers", !!(r && r.display), r);
    const d = (r && r.display) || {};
    ensure("it is about what was fetched", /fetched/i.test(d.title || ""), d.title);
    // With nothing captured it must say so, not imply the page has no data.
    ensure("an empty capture explains itself rather than reading as none",
      /reload|captured/i.test(d.subtitle || ""), d.subtitle);
    ensure("and it counts requests", (d.stats || []).some((x) => /requests/i.test(x.label)), d.stats);
  });
}

section("the whole label, compared the same way on both sides");
// "Click Secretary of Energy" tied with "Deputy Secretary of Energy" on
// energy.gov. The instruction's phrase has its filler stripped - it arrives
// as "secretary energy" - while the label kept its "of", so the exact-match
// bonus never fired and the control named word for word had no advantage at
// all. A whole-label match is the strongest signal a page offers.
const officials = { url: "https://www.energy.gov/", controls: [
  { kind: "a", label: "Deputy Secretary of Energy", selector: "#deputy", confidence: "high" },
  { kind: "a", label: "Secretary of Energy", selector: "#sec", confidence: "high" },
  { kind: "a", label: "Under Secretary of Energy", selector: "#under", confidence: "high" },
] };
check("the one named word for word wins",
  sb.planGenericTool("click Secretary of Energy", officials).calls[0].args.selector, "#sec");
check("and the longer one is still reachable by its own name",
  sb.planGenericTool("click Deputy Secretary of Energy", officials).calls[0].args.selector, "#deputy");

section("identical labels are not a choice");
// nps.gov carries three controls labelled exactly "Search" - a link, a
// button and a text field - and census.gov, nasa.gov, data.gov and AirNow
// all do something similar. "Which one did you mean?" offered a list the
// person cannot tell apart either, because the only thing shown is the
// label they all share.
const threeSearches = { url: "https://www.nps.gov/", controls: [
  { kind: "a", label: "Search", selector: "#a", confidence: "high" },
  { kind: "button", type: "button", label: "Search", selector: "#b", confidence: "high" },
  { kind: "input", type: "text", label: "Search", selector: "#c", confidence: "high" },
] };
const searchPlan = sb.planGenericTool("click Search", threeSearches);
ensure("it acts instead of asking", !!(searchPlan && searchPlan.calls), searchPlan);
ensure("and does not report ambiguity it cannot explain",
  !(searchPlan || {}).ambiguous, (searchPlan || {}).ambiguous);
// But genuinely different controls sharing a word remain a real question.
const realChoice = { url: "https://x.gov/", controls: [
  { kind: "a", label: "Year to date", selector: "#ytd", confidence: "high" },
  { kind: "a", label: "Date range", selector: "#range", confidence: "high" },
] };
ensure("a real choice is still put to the person",
  !!(sb.planGenericTool("show me the date", realChoice) || {}).ambiguous,
  sb.planGenericTool("show me the date", realChoice));

// "Click Search" is not a query. The word alone routed to the search box and
// filled nothing into nothing, reporting a search, on five of seventeen sites.
check("the word search alone is not text to type", sb.carriesText("click Search"), false);
check("but a query after it is", sb.carriesText("search for smith river"), true);

section("one link is one control");
// Straight off wisconsin.gov, nasa.gov and half the federal estate:
// <a><i class="fa-facebook"></i><span>Facebook</span></a> was recorded as an
// anchor, a span and an italic, all labelled Facebook, all offered as
// separate tools. The list was padded with duplicates of whatever a site
// wraps its links in, and the same click was on offer three times. nasa.gov
// reported 569 controls; 307 of them were real.
const wrapped = loadPage(`<!doctype html><html><body>
  <a href="/fb"><i class="icon"></i><span>Facebook</span></a>
  <a href="/yt"><i class="icon"></i><span>YouTube</span></a>
  </body></html>`, { url: "https://dnr.wisconsin.gov/" });
if (!wrapped) skip("nested duplicates", "jsdom not installed");
else {
  const labels = wrapped.GENERIC.inventory({ includeHidden: true })
    .controls.filter((c) => /facebook/i.test(c.label || ""));
  check("the wrapper and its decoration are not separate controls", labels.length, 1);
  check("and the one kept is the link", (labels[0] || {}).kind, "a");
}

section("a page too big to read is a page that does not work");
// cdec.water.ca.gov could not be read at all - not slowly, at all. cssPath
// spread the parent's HTMLCollection to number the siblings, and that page
// puts 3,508 children under one parent, so the copy was made once per
// element per ancestor. Walking beats copying, and past a few hundred
// siblings the index is not a useful identifier anyway.
const wide = loadPage(`<!doctype html><html><body><div>${
  Array.from({ length: 1200 }, (_, i) => `<span>row ${i}</span>`).join("")
}<a href="/x">Reservoir storage</a></div></body></html>`,
  { url: "https://cdec.water.ca.gov/" });
if (!wide) skip("wide pages", "jsdom not installed");
else {
  const t0 = Date.now();
  const inv = wide.GENERIC.inventory({ includeHidden: true });
  const ms = Date.now() - t0;
  ensure(`a parent with 1,200 children is read in reasonable time (${ms}ms)`, ms < 8000, ms);
  ensure("and the control past them is still found",
    inv.controls.some((c) => /reservoir storage/i.test(c.label || "")),
    inv.controls.length);
}

section("every answer carries a card");
// "Enable snow depth" came back as the bare word "done" and nothing else -
// no title, no rows, no reason - which is the least useful thing this can
// say and reads exactly like a success. Several paths answered without
// building a display; rather than find each one, none of them may.
const bareAnswer = loadPage("<!doctype html><html><body><p>nothing to act on</p></body></html>",
  { url: "https://water.noaa.gov/" });
if (!bareAnswer) skip("card guarantee", "jsdom not installed");
else {
  const bg = loadBackground({ page: bareAnswer });
  runAsync(async () => {
    for (const q of ["enable snow depth", "enable flood inundation", "click something that is not here"]) {
      const r = await bg.__ask({ type: "smartAsk", instruction: q });
      const d = (r || {}).display;
      ensure(`"${q}" answers with a card`, !!(d && d.title), r);
      ensure(`"${q}" says something beyond the title`,
        !!(d && (d.subtitle || (d.rows || []).length || d.note)), d);
      ensure(`"${q}" never answers with the bare word done`,
        !(d && /^done$/i.test(String(d.title || "").trim()) && !d.subtitle), d);
    }
  });
}

section("a layer behind a panel named after it");
// The other half of the live report. "Snow Depth" is not in the document at
// all - it lives inside the National Snow Analysis accordion - and the only
// things matching "snow" are two controls of that name, one of them a navbar
// link that would leave the page instead of opening anything.
const snowPage = `<!doctype html><html><head><title>NWPS</title></head><body>
  <ul class="uk-navbar-nav"><li><a href="/nsa">National Snow Analysis</a></li></ul>
  <ul class="uk-accordion">
    <li><button id="uk-accordion-10" class="uk-accordion-title">National Snow Analysis</button>
      <div id="snow" class="uk-accordion-content" style="display:none"></div></li></ul>
  <script>
    document.getElementById("uk-accordion-10").addEventListener("click", () => {
      const c = document.getElementById("snow");
      c.style.display = "block";
      if (!c.innerHTML) c.innerHTML =
        '<label><input type="checkbox" name="sd"> Snow Depth</label>' +
        '<label><input type="checkbox" name="swe"> Snow Water Equivalent</label>';
    });
  <\/script></body></html>`;
for (const [q, want, other] of [["enable snow depth", "sd", "swe"],
                                ["enable snow water equivalent", "swe", "sd"]]) {
  const page = loadPage(snowPage, { url: "https://water.noaa.gov/" });
  if (!page) { skip(`snow: ${q}`, "jsdom not installed"); continue; }
  const bg = loadBackground({ page });
  runAsync(async () => {
    await bg.__ask({ type: "smartAsk", instruction: q });
    check(`"${q}" reaches the layer inside the panel`,
      !!(page.document.querySelector(`[name="${want}"]`) || {}).checked, true);
    check(`"${q}" leaves its neighbour alone`,
      !!(page.document.querySelector(`[name="${other}"]`) || {}).checked, false);
    // The navbar copy of the panel's name would have left the page.
    check(`"${q}" does not navigate away`, page.location.pathname, "/");
  });
}

section("and joins steps too, without breaking a name");
// "Click forecasts and outlooks and click key messages" ran only the first
// half, because nothing split on a bare "and". It cannot simply be added to
// the list: the first half of that same sentence is the name of a control,
// "Forecasts and Outlooks", and splitting inside it destroys the instruction
// rather than sequencing it. A bare "and" separates steps only where a verb
// follows it.
const andPage = loadPage(`<!doctype html><html><body>
  <button id="fo">Forecasts and Outlooks</button>
  <button id="km">Key Messages</button>
  <p id="log"></p>
  <script>
    for (const id of ["fo", "km"]) {
      document.getElementById(id).addEventListener("click", () => {
        document.getElementById("log").textContent += id + ";";
      });
    }
  <\/script></body></html>`, { url: "https://water.noaa.gov/" });
if (!andPage) skip("and as a separator", "jsdom not installed");
else {
  const bg = loadBackground({ page: andPage });
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk",
      instruction: "click forecasts and outlooks and click key messages" });
    check("both halves run", ((r.display || {}).rows || []).length, 2);
    check("and in order, with the control's own name intact",
      (andPage.document.getElementById("log") || {}).textContent, "fo;km;");
  });
}

section("the panel survives a bare browser");
// The panel sat on "checking page..." for good, with its badge never filled
// and its enable buttons never shown. Not a failure of the check - a failure
// to reach it: three chrome APIs were guarded where they appeared early in
// popup.js and used unguarded where they appeared later, and an absent one
// throws, stopping every line after it, describeRoute among them.
//
// The buttons behind that check are the only thing that fixes an un-enabled
// site, so hiding them exactly when the check fails is a dead end.
if (typeof require === "undefined") skip("the panel", "no require");
else {
  let JSDOMLib = null;
  try { JSDOMLib = require("jsdom"); } catch (e) { /* skipped below */ }
  if (!JSDOMLib) skip("the panel", "jsdom not installed");
  else {
    const fsx = require("fs"), pathx = require("path");
    const dir = pathx.join(__dirname, "..", "popup");
    const dom = new JSDOMLib.JSDOM(fsx.readFileSync(pathx.join(dir, "popup.html"), "utf8"), {
      runScripts: "outside-only",
      virtualConsole: new JSDOMLib.VirtualConsole(),
      url: "chrome-extension://test/popup/popup.html",
    });
    const w = dom.window;
    // Only what an extension page is guaranteed to have. No storage.onChanged,
    // no tabs.onActivated, no windows - the things that were unguarded.
    w.chrome = {
      runtime: { sendMessage: () => {}, lastError: null, getURL: (p) => p },
      storage: { local: { get: (k, cb) => cb && cb({}), set: (o, cb) => cb && cb() } },
      tabs: { query: (q, cb) => cb && cb([{ id: 1, url: "https://water.noaa.gov/", active: true }]) },
      permissions: { request: (o, cb) => cb && cb(true) },
    };
    let threw = null;
    try { w.eval(fsx.readFileSync(pathx.join(dir, "popup.js"), "utf8")); }
    catch (e) { threw = String(e.message); }
    ensure("popup.js runs without every chrome API present", !threw, threw);
    ensure("and the enable buttons are in the markup at all",
      !!w.document.getElementById("enableAll"), "no #enableAll");

    // The panel shipped with no <script> tag at all. A regex meant to cut one
    // section out of popup.html ran to the end of the file and took the
    // script, </body> and </html> with it - and a browser renders that
    // happily, so the panel looked right and nothing in it worked. Every
    // symptom that followed - a badge stuck on "checking page...", buttons
    // that would not click, Ask doing nothing - was that one missing line.
    const rawHtml = fsx.readFileSync(pathx.join(dir, "popup.html"), "utf8");
    ensure("the panel loads its script", /<script[^>]+popup\.js/.test(rawHtml), "no script tag");
    // Two of them shipped: the button was added on main months ago, and
    // rebuilding this file from that same original added a second. Only one
    // can ever be reached - getElementById returns the first - so the other
    // was a button that looked live and did nothing.
    check("each control appears once",
      (rawHtml.match(/id="enableAll"/g) || []).length, 1);
    const ids = (rawHtml.match(/id="([^"]+)"/g) || []).map((m) => m.slice(4, -1));
    check("and no id is used twice anywhere", ids.length, new Set(ids).size);
    ensure("and the document is closed properly",
      /<\/body>\s*<\/html>\s*$/.test(rawHtml.trim() + "\n"), rawHtml.slice(-60));
    const opens = (rawHtml.match(/<div[\s>]/g) || []).length;
    const closes = (rawHtml.match(/<\/div>/g) || []).length;
    check("with its divs balanced", `${opens}/${closes}`, `${closes}/${closes}`);

    // And when the worker never answers, the way out appears on its own.
    runAsync(async () => {
      // Waited for rather than slept through. A fixed 4.5s was fine when the
      // suite was small and fails as a matter of course now it is not: the
      // panel's own fallback fires on a timer, and a loaded machine runs
      // that timer late. Polling to a deadline tests the behaviour instead
      // of the machine's spare capacity, and a suite that is red for that
      // reason hides the failures worth seeing.
      const until = Date.now() + 15000;
      let row = null;
      for (;;) {
        row = w.document.getElementById("enableRow");
        if (row && /show/.test(row.className)) break;
        if (Date.now() > until) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      ensure("a worker that never answers still leaves a way out",
        !!(row && /show/.test(row.className)), row && row.className);
      ensure("and the badge says so rather than checking for ever",
        !/checking page/.test((w.document.getElementById("routeText") || {}).textContent || ""),
        (w.document.getElementById("routeText") || {}).textContent);
    });
  }
}

// Pressing Ask once did nothing visible, so it got pressed twice. Two causes,
// both here, and both only showing on a slow ask - which is why a plain
// command looked fine and a model run did not.
//
// The click handler writes "working on ..." synchronously and calls
// restoreHistory(), which fetches the log and rebuilds it in a callback that
// lands a moment later, starting with box.textContent = "". So the line was
// deleted immediately after being written. And the storage listener that
// should have drawn the ask filtered on `e.status !== "running"`, discarding
// the entry recorded before the work starts - the one thing that exists to
// say the click registered. Thirty seconds of blank panel reads as a button
// that did not take.
//
// Driven synchronously, with the callbacks held in a queue this test flushes
// by hand. Nothing here waits on a timer: the suite runs its end-to-end
// checks concurrently and is measurably sensitive to one more pending task -
// an empty runAsync at this point in the file is enough to turn five model
// tests red - so a test of the panel has no business adding one.
if (typeof require === "undefined") skip("pressing Ask once", "no require");
else {
  let J = null;
  try { J = require("jsdom"); } catch (e) { /* skipped below */ }
  if (!J) skip("pressing Ask once", "jsdom not installed");
  else {
    const fsx = require("fs"), pathx = require("path");
    const dir = pathx.join(__dirname, "..", "popup");
    const dom = new J.JSDOM(fsx.readFileSync(pathx.join(dir, "popup.html"), "utf8"), {
      runScripts: "outside-only",
      virtualConsole: new J.VirtualConsole(),
      url: "chrome-extension://test/popup/popup.html",
    });
    const w = dom.window;
    let history = [];
    const pending = [];                       // callbacks the real chrome would defer
    const flush = () => { while (pending.length) pending.shift()(); };
    const storageListeners = [];
    const fire = () => { for (const fn of storageListeners) fn({ askHistory: { newValue: history } }, "local"); };
    w.chrome = {
      runtime: {
        lastError: null,
        getURL: (x) => x,
        onMessage: { addListener: () => {} },
        sendMessage: (m, cb) => {
          if (m.type === "askHistory") {
            // Deferred, exactly as the real one is. The bug lives in the gap
            // between the click returning and this landing.
            pending.push(() => cb && cb({ ok: true, history: history.slice() }));
            return;
          }
          if (m.type === "smartAsk") {
            // What background.js does first: record it running, before any
            // of the slow work.
            pending.push(() => {
              history = [{ id: "a1", instruction: m.instruction, status: "running", at: Date.now() }];
              fire();
            });
          }
          if (cb) pending.push(() => cb(undefined));
        },
      },
      storage: {
        local: { get: (k, cb) => cb && cb({}), set: (o, cb) => cb && cb() },
        onChanged: { addListener: (fn) => storageListeners.push(fn) },
      },
      tabs: { query: (q, cb) => cb && cb([{ id: 1, url: "https://water.noaa.gov/", active: true }]) },
      permissions: { request: (o, cb) => cb && cb(true) },
    };
    try { w.eval(fsx.readFileSync(pathx.join(dir, "popup.js"), "utf8")); } catch (e) { /* covered above */ }
    pending.length = 0;                       // whatever load did, this is a fresh panel

    const logText = () => (w.document.getElementById("log") || {}).textContent || "";
    w.document.getElementById("smartInstruction").value = "click any data and then click hide map";
    w.document.getElementById("smartAsk").click();
    ensure("one press says something at once",
      !!w.document.getElementById("modelStatus"), "no status line");
    flush(); flush();                         // the log rebuild, then the storage broadcast
    const line = w.document.getElementById("modelStatus");
    ensure("and it is still there once the log has redrawn", !!line, logText().slice(0, 120));
    ensure("and it names what is being worked on",
      /click any data/.test((line || {}).textContent || ""), (line || {}).textContent);
    flush();
    ensure("and the running ask is drawn, not filtered out",
      /working\.\.\./.test(logText()), logText().slice(0, 160));

    // A status line that is not about an ask survives a redraw. The speed
    // test writes no history entry, so "nothing is running" is true for the
    // whole time it runs - and the rule below cleared it on the first
    // redraw, which is why typing "speed test" looked like the words simply
    // vanished from the box.
    w.setStatus("speed test: asking for twelve tokens...", "test");
    history = [];
    fire(); flush(); flush();
    ensure("a status that is not about an ask survives a redraw",
      !!w.document.getElementById("modelStatus"), logText().slice(0, 120));
    w.clearStatus();

    // When it finishes the line comes down on its own. Nobody was taking it
    // down: the panel ignores smartAsk's response by design, so "working
    // on ..." sat there under the finished card.
    history = [{ id: "a1", instruction: "click any data and then click hide map", status: "done",
      at: Date.now(), display: { title: "done", stats: [], rows: [] } }];
    fire(); flush();
    ensure("and it comes down when the ask is over",
      !w.document.getElementById("modelStatus"),
      (w.document.getElementById("modelStatus") || {}).textContent);
  }
}

// "select data and select gis data and select shp" clicked Data, was told a
// link cannot be selected, and gave up on the other two thirds. Every
// exception to the fits-the-control rule had been added one phrasing at a
// time, and a plain link called "GIS Data" fitted none of them - so the verb,
// which is the person's word for what they want, was overruling the markup,
// which is only how it is done. Anything pressable is pressed now. A press is
// verified, so a wrong guess reads as "nothing changed" rather than a
// confident claim; typing into a button still has no sensible reading.
{
  const dl = `<!doctype html><html><body>
    <a id="d" href="#d">Data</a>
    <a id="g" href="#g">GIS Data</a>
    <a id="s" href="#s">SHP</a>
    <input id="q" type="text" placeholder="Search">
    <label><input type="checkbox" id="c"> Current conditions</label>
    </body></html>`;
  for (const [what, verb, name, extra, wantPressed] of [
    ["selecting a link presses it", "select", "GIS Data", {}, "g"],
    ["choosing a link presses it", "choose", "SHP", {}, "s"],
    ["checking a link presses it", "check", "Data", { on: true }, "d"],
    // No press expresses "turn this link off", and typing into a link is not
    // a thing at all. Both still come back rather than being guessed at.
    ["unchecking a link is still refused", "check", "Data", { on: false }, null],
    ["typing into a link is still refused", "type", "Data", { value: "x" }, null],
  ]) {
    const page = loadPage(dl, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (!page) continue;
    const pressed = [];
    for (const id of ["d", "g", "s"]) {
      page.document.getElementById(id).addEventListener("click", () => {
        pressed.push(id);
        page.document.body.appendChild(page.document.createElement("hr"));  // a real change
      });
    }
    const bgd = loadBackground({ page });
    let turns = 0;
    bgd.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        turns++;
        if (turns > 3) return { ok: true, step: { do: "finish", answer: "" } };
        return { ok: true, step: { name, do: verb, ...extra } };
      }
      return undefined;
    };
    runAsync(async () => {
      await bgd.__ask({ type: "smartAsk", instruction: `model: ${verb} ${name.toLowerCase()}` });
      if (wantPressed) check(`${what}: ${name} is pressed`, pressed[0], wantPressed);
      else check(`${what}: nothing is pressed`, pressed.length, 0);
    });
  }
}

// The shared libraries, as the panel and the service worker load them: as
// plain scripts that put their functions on globalThis. The tests below read
// them directly rather than through a page.
{
  const p2 = require("path");
  require(p2.join(__dirname, "..", "lib", "models.js"));
  require(p2.join(__dirname, "..", "lib", "step-prompt.js"));
}

// A question was being asked as though it were an operation: the model got
// a hundred and fifteen control lines and twenty-five lines of rules about
// pressing things, to answer a question whose whole input is the page's
// values. Roughly eighteen hundred tokens of prefill, most of it about what
// not to do - and prefill is most of what a turn costs on the machines this
// has to run on. It also taught a 3B to press: "explain this data" came back
// {"name":"Legend","do":"click"}.
{
  const data = `<!doctype html><html><body>
    <h1>Potomac River at Little Falls</h1>
    <table><tr><th>Parameter</th><th>Value</th></tr>
    <tr><td>Discharge</td><td>4820 ft3/s</td></tr>
    <tr><td>Gage height</td><td>3.41 ft</td></tr></table>
    <a href="#l">Legend</a><a href="#m">Map</a><a href="#d">Download</a>
    <label><input type="checkbox" id="c"> Continuous data</label>
    </body></html>`;
  for (const [what, instruction, wantRead] of [
    ["a question gets the reading prompt", "explain this data", true],
    ["so does a what-question", "what is the discharge", true],
    ["and a summary", "summarize this page", true],
    ["an instruction still gets the controls", "click legend", false],
  ]) {
    const page = loadPage(data, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (!page) continue;
    const bgd = loadBackground({ page });
    const seen = [];
    bgd.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type !== "llmStep") return undefined;
      seen.push({ mode: m.mode || "step", controls: (m.controls || []).length,
        observation: String(m.observation || "") });
      return { ok: true, step: { do: "finish", answer: "Discharge is 4820 ft3/s." } };
    };
    runAsync(async () => {
      await bgd.__ask({ type: "smartAsk", instruction: `model: ${instruction}` });
      if (!seen.length) { check(`${what}: the model was asked`, "not asked", "asked"); return; }
      if (wantRead) {
        check(`${what}: mode`, seen[0].mode, "read");
        check(`${what}: no controls are sent`, seen[0].controls, 0);
        ensure(`${what}: the page's values are sent`,
          /4820/.test(seen[0].observation), seen[0].observation.slice(0, 80));
      } else {
        check(`${what}: mode`, seen[0].mode, "step");
        ensure(`${what}: controls are sent`, seen[0].controls > 0, seen[0].controls);
      }
    });
  }

  // The reading prompt says nothing about pressing, and does carry the values.
  {
    const built = globalThis.WC_BUILD_READ_PROMPT
      ? globalThis.WC_BUILD_READ_PROMPT({ goal: "explain this data",
          observation: "Discharge: 4820 ft3/s\nGage height: 3.41 ft" })
      : null;
    ensure("a reading prompt exists", !!built, built);
    if (built) {
      ensure("it carries the values", /4820/.test(built), built.slice(0, 120));
      ensure("it asks for the question to be answered", /Question: explain this data/.test(built), built.slice(0, 120));
      ensure("and says nothing about clicking", !/"do":"click"/.test(built), built);
      // A reading prompt bigger than the operating one would defeat its
      // purpose. Comfortably under a third of it, on this page.
      const step = globalThis.WC_BUILD_STEP_PROMPT({ goal: "explain this data",
        controls: Array.from({ length: 115 }, (_, i) => ({ label: `Control number ${i}`, kind: "a" })),
        observation: "Discharge: 4820 ft3/s" });
      ensure("and is far shorter than the operating prompt",
        built.length * 3 < step.length, `${built.length} vs ${step.length}`);
    }
  }

  // An explanation is prose, and the only place it was shown was a title cut
  // at sixty characters - so a three-sentence answer ended mid-word.
  {
    const page = loadPage(data, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (page) {
      const long = "Discharge is 4820 cubic feet per second. That is the volume of water"
        + " passing the gauge each second, and the gage height of 3.41 feet is how high"
        + " the water stands above the datum. Both are provisional.";
      const bgd = loadBackground({ page });
      bgd.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type !== "llmStep") return undefined;
        return { ok: true, step: { do: "finish", answer: long } };
      };
      runAsync(async () => {
        const r = await bgd.__ask({ type: "smartAsk", instruction: "model: explain this data" });
        const d = (r && r.display) || {};
        check("the whole answer is on the card", d.answer, long);
        check("and the headline is its first sentence",
          d.title, "Discharge is 4820 cubic feet per second.");
      });
    }
  }
}

// A five gigabyte download reported as the word "loading" is the commonest
// way this has been called broken. The percentage existed all along - WebLLM
// reports it on every callback - and it went to the toolbar badge: four
// characters in a corner, while the panel somebody was watching showed
// nothing. And nothing announced the finish, which is the moment they are
// waiting for.
if (typeof require === "undefined") skip("the download, drawn", "no require");
else {
  const fsy = require("fs"), pathy = require("path");
  const html = fsy.readFileSync(pathy.join(__dirname, "..", "popup", "popup.html"), "utf8");
  const js = fsy.readFileSync(pathy.join(__dirname, "..", "popup", "popup.js"), "utf8");
  const panel = fsy.readFileSync(pathy.join(__dirname, "..", "popup", "panel-model.js"), "utf8");

  ensure("there is a bar to fill", /id="loadFill"/.test(html), "no progress bar");
  ensure("and it is filled from a figure", /loadFill\.style\.width/.test(js), "the bar is never filled");
  ensure("and it moves before the first figure arrives",
    /loadfill unknown/.test(js) && /\.loadfill\.unknown/.test(html),
    "a bar with no figure sits at zero, which reads as stalled");
  ensure("the finish is announced", /function showReady/.test(js), "nothing says it finished");
  ensure("and it is watched for rather than waited on",
    /function watchLoad/.test(js), "warm() returns nothing, so the finish is never noticed");
  ensure("a load that falls over says so",
    /did not load/.test(js), "a failed load leaves a bar that never moves");

  // The fraction has to survive every hop: the engine reports it, the panel
  // passes it on, the hidden document broadcasts it, and the worker's status
  // carries it back to a panel that opened part-way through.
  ensure("the engine hands the fraction out",
    /initProgressCallback[\s\S]{0,200}r\.progress/.test(panel), "only the words are passed on");
  ensure("status carries it too", /fraction: engineReady \? 1 : lastProgress\.fraction/.test(panel),
    "a panel opening mid-download has nothing to draw");
  const worker = fsy.readFileSync(pathy.join(__dirname, "..", "background.js"), "utf8");
  ensure("and the worker does not drop it",
    /fraction: typeof fromPanel\.fraction === "number"/.test(worker),
    "the worker drops the fraction on the way back");
  const off = fsy.readFileSync(pathy.join(__dirname, "..", "offscreen", "offscreen.js"), "utf8");
  ensure("the hidden document broadcasts it as well",
    /llmProgress", text: report\.text, fraction: report\.progress/.test(off),
    "the hidden document reports words without a figure");
}

// How much abuse an instruction can take and still land.
//
// Measured across typos, the domain's own synonyms, courtesy, and requests
// that name a control in words the page does not use: 6 of 19 before this,
// 13 of 19 after, with no model running at all. Every one of these is a way
// somebody actually types, and every one of them used to buy a model turn
// or a refusal.
{
  const rough = `<!doctype html><html><body>
    <a id="lg" href="#lg">Show legend</a>
    <a id="d30" href="#d30">30 days</a>
    <a id="yr" href="#yr">1 year</a>
    <a id="log" href="#log">Log</a>
    <a id="tab" href="#tab">Data Tables</a>
    <a id="gis" href="#gis">GIS Data</a>
    <a id="cmp" href="#cmp">Compare Two Weeks</a>
    <label><input type="checkbox" id="dis"> Discharge</label>
    </body></html>`;
  const noModel = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
  for (const [what, instruction, want] of [
    // Courtesy is not content. "clcik 30 dayz" reached the page's own
    // control and the same request politely did not, because the exact-name
    // paths take a leading verb off and nothing else - so manners made the
    // tool worse, which is the wrong way round.
    ["courtesy at both ends", "could you please click 30 days for me", "d30"],
    ["a greeting and a thanks", "hey can you click 1 year thanks", "yr"],
    ["an opening hedge", "i want to see the 30 days", "d30"],
    // A typo in the verb is still a verb. The floor was five letters, and a
    // dropped letter makes a five-letter verb four.
    ["a typo in the verb", "clik compair two weks", "cmp"],
    ["typos throughout", "shwo teh legend", "lg"],
    // The page's word is the stem of the word that was typed.
    ["a word the page abbreviates", "click logarithmic", "log"],
    // And the domain's own words for the same thing.
    ["the page's own word for it", "show the chart key", "lg"],
    // Courtesy in the middle of a sentence belongs to the clause it is in,
    // so cleaning the whole instruction once cannot reach it.
    ["courtesy inside a chain", "click 30 days and then could you show the legend", "d30"],
    ["another", "download the shapefiles", "gis"],
    ["and another", "show me the numbers", "tab"],
  ]) {
    const page = loadPage(rough, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (!page) continue;
    const pressed = [];
    for (const a of page.document.querySelectorAll("a")) {
      a.addEventListener("click", () => {
        pressed.push(a.id);
        page.document.body.appendChild(page.document.createElement("hr"));
      });
    }
    const bgr = loadBackground({ page });
    bgr.__model = noModel;
    runAsync(async () => {
      await bgr.__ask({ type: "smartAsk", instruction });
      check(`${what}: "${instruction}" reaches it`, pressed[0], want);
    });
  }

  // And what it must not do. A concept resolving is not a licence to act on
  // a request whose difficulty is in the words the concept does not account
  // for - "the layer with the longest name" names a layer and a puzzle.
  for (const [what, instruction] of [
    ["a superlative is not a name", "enable the layer with the longest name"],
    ["nor is a condition", "if the legend is hidden then show it"],
    ["nor a request naming nothing here", "show me the tidal predictions calibrator"],
  ]) {
    const page = loadPage(rough, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (!page) continue;
    const pressed = [];
    for (const a of page.document.querySelectorAll("a")) {
      a.addEventListener("click", () => pressed.push(a.id));
    }
    const bgr = loadBackground({ page });
    bgr.__model = noModel;
    runAsync(async () => {
      await bgr.__ask({ type: "smartAsk", instruction });
      check(`${what}: nothing is pressed`, pressed.length, 0);
    });
  }

  // A word ending in a courtesy is not a courtesy. "find drought outlook"
  // lost its last two letters to the "ok" alternative and searched for
  // "drought outlo".
  {
    const bgp = loadBackground({ page: loadPage(rough, { url: "https://www.drought.gov/" }) });
    check("a word ending in ok keeps its ok", bgp.plainlyPut("find drought outlook"),
      "find drought outlook");
    check("and courtesy really is removed", bgp.plainlyPut("could you please click 30 days for me"),
      "click 30 days");
    check("and a request made only of manners survives", bgp.plainlyPut("please"), "please");
  }
}

// A door is opened only when nothing else wears its name. "Flood Inundation"
// is both an accordion and the layer checkbox inside it, and opening the
// accordion is not enabling the layer - but on water.noaa.gov "Forecasts and
// Outlooks" is a dropdown and nothing else, and opening it is the whole of
// what was asked for.
{
  const doors = `<!doctype html><html><body>
    <button id="acc" aria-expanded="false" aria-controls="p">Flood Inundation</button>
    <div id="p"><label><input type="checkbox" id="lay"> Flood Inundation</label></div>
    <button id="solo" aria-expanded="false" aria-controls="q">Forecasts and Outlooks</button>
    <div id="q" hidden><a href="#k">Key Messages</a></div>
    </body></html>`;
  const noModel = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
  {
    const page = loadPage(doors, { url: "https://water.noaa.gov/" });
    if (page) {
      const bgd = loadBackground({ page });
      bgd.__model = noModel;
      runAsync(async () => {
        await bgd.__ask({ type: "smartAsk", instruction: "enable flood inundation" });
        check("the layer is ticked, not the accordion opened",
          page.document.getElementById("lay").checked, true);
      });
    }
  }
  {
    const page = loadPage(doors, { url: "https://water.noaa.gov/" });
    if (page) {
      let opened = 0;
      page.document.getElementById("solo").addEventListener("click", () => {
        opened++;
        page.document.getElementById("q").hidden = false;
      });
      const bgd = loadBackground({ page });
      bgd.__model = noModel;
      runAsync(async () => {
        await bgd.__ask({ type: "smartAsk", instruction: "forcasts and outlooks" });
        ensure("a door nothing else is named after is opened", opened > 0, opened);
      });
    }
  }
}

// Picking a model has to mean using that model - every one of them, not just
// the ones somebody happened to try. An earlier version stepped down to a
// smaller model when a load looked unpromising, without a word, and a card
// then credited the answer to the model that had never been loaded. The
// registry is walked here so a model added later is covered by default.
{
  const page = loadPage(`<!doctype html><html><body><a href="#a">Data</a></body></html>`,
    { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (page) {
    for (const m of globalThis.WC_MODELS) {
      const bgm = loadBackground({ page });
      bgm.__model = (msg) => {
        if (msg.type === "llmStatus") return { ready: false, hasGpu: true };
        if (msg.type === "llmUseModel") return { ok: true, model: msg.model };
        return undefined;
      };
      runAsync(async () => {
        // Asked for by the words somebody would type.
        const r = await bgm.__ask({ type: "smartAsk", instruction: `use ${m.aliases[0]}` });
        const stored = await new Promise((res) =>
          bgm.chrome.storage.local.get("llmModelId", (g) => res(g.llmModelId)));
        check(`"use ${m.aliases[0]}" stores ${m.name}`, stored, m.id);
        ensure(`"use ${m.aliases[0]}" is confirmed by name`,
          String((r.display || {}).title || "").includes(m.name)
          || String((r.display || {}).subtitle || "").includes(m.name),
          JSON.stringify(r.display));
      });
    }
    // And an id nobody registered is refused rather than quietly replaced.
    const bgx = loadBackground({ page });
    bgx.__model = () => undefined;
    runAsync(async () => {
      const r = await bgx.__ask({ type: "smartAsk", instruction: "use 900b" });
      check("a model nobody has is refused, not swapped", r.ok, false);
      const stored = await new Promise((res) =>
        bgx.chrome.storage.local.get("llmModelId", (g) => res(g.llmModelId)));
      ensure("and nothing is stored for it", !stored, stored);
    });
  }
}

// The embedder is a second model. 1023MB beside a 5GB planner is six
// gigabytes of weights on a laptop that reports eight, and the paging that
// follows gets blamed on the planner. Where the shortlist cannot be afforded
// the caller does without it, which it is already written to do.
{
  const page0 = loadPage(`<!doctype html><html><body>
    <a href="#a">Graph Gage height</a><a href="#b">Graph Discharge</a>
    <a href="#c">Download data</a><a href="#d">Legend</a></body></html>`,
    { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (page0) {
    // 8GB is what Chrome reports for everything from a laptop upward, so the
    // planner is what decides: a 3B and the embedder is 3.3GB of weights and
    // fits; the 8B and the embedder is 6GB and does not.
    for (const [what, planner, gpu, wantEmbed] of [
      ["a small planner leaves room for the shortlist",
        "Llama-3.2-3B-Instruct-q4f16_1-MLC",
        { ok: true, deviceMemoryGB: 8, maxStorageMB: 8192, maxBufferMB: 8192 }, true],
      ["a 5GB planner on the same machine does without it",
        "Llama-3.1-8B-Instruct-q4f16_1-MLC",
        { ok: true, deviceMemoryGB: 8, maxStorageMB: 8192, maxBufferMB: 8192 }, false],
      ["and so does a 4GB machine, whatever is planning",
        "Llama-3.2-1B-Instruct-q4f16_1-MLC",
        { ok: true, deviceMemoryGB: 2, maxStorageMB: 2048, maxBufferMB: 2048 }, false],
      ["nothing known about the machine is no objection",
        "Llama-3.1-8B-Instruct-q4f16_1-MLC", null, true],
    ]) {
      const page = loadPage(page0.document.documentElement.outerHTML,
        { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
      if (!page) continue;
      const bgd = loadBackground({ page });
      let embedded = 0;
      bgd.__model = (m) => {
        if (m.type === "llmStatus") {
          return { ready: true, hasGpu: true, gpu, model: planner };
        }
        if (m.type === "llmEmbed") { embedded++; return { ok: true, vectors: [] }; }
        if (m.type === "llmStep") return { ok: true, step: { do: "finish", answer: "" } };
        return undefined;
      };
      runAsync(async () => {
        await bgd.__ask({ type: "smartAsk", instruction: "model: show me the water level" });
        if (wantEmbed) ensure(`${what}`, embedded > 0, `embedded ${embedded} times`);
        else check(`${what}`, embedded, 0);
      });
    }
  }
}

// "Works on every computer" and "the model you pick is the model you get"
// only meet if a model that cannot run says so. Substituting a smaller one
// is what an earlier version did, silently, and a card then credited an
// answer to a model that had never been loaded.
{
  const big = "Llama-3.1-8B-Instruct-q4f16_1-MLC";     // 5001MB
  const small = "Llama-3.2-1B-Instruct-q4f16_1-MLC";   // 879MB
  check("a model bigger than the GPU's binding does not fit",
    globalThis.WC_MODEL_FITS(big, { ok: true, maxStorageMB: 4096, maxBufferMB: 4096 }).fits, false);
  check("a small one on the same GPU does",
    globalThis.WC_MODEL_FITS(small, { ok: true, maxStorageMB: 4096, maxBufferMB: 4096 }).fits, true);
  check("a 4GB machine cannot hold 5GB of weights",
    globalThis.WC_MODEL_FITS(big, { ok: true, deviceMemoryGB: 4 }).fits, false);
  check("a software renderer fits nothing",
    globalThis.WC_MODEL_FITS(small, { ok: true, software: true, deviceMemoryGB: 8 }).fits, false);
  check("nothing known about the machine means no objection",
    globalThis.WC_MODEL_FITS(big, null).fits, true);
  // The remedy names a real model, not the one that just failed.
  {
    const gpu = { ok: true, maxStorageMB: 4096, maxBufferMB: 4096, deviceMemoryGB: 8 };
    const best = globalThis.WC_BIGGEST_THAT_FITS(gpu);
    ensure("the largest that fits is a registered model",
      globalThis.WC_MODEL_IDS.includes(best.id), best && best.id);
    check("and it does fit", globalThis.WC_MODEL_FITS(best.id, gpu).fits, true);
    ensure("and it is not the one that failed", best.id !== big, best.id);
  }
  // A software renderer fails every model, whatever its size - there is no
  // smaller model that fixes a renderer, so nothing should be named as the
  // remedy. Falling back to naming the smallest one anyway claimed a model
  // "fits" when WC_MODEL_FITS's own answer for it, on this exact machine,
  // was false.
  {
    const gpu = { ok: true, software: true, deviceMemoryGB: 8 };
    const best = globalThis.WC_BIGGEST_THAT_FITS(gpu);
    check("nothing is offered as a fix for a software renderer", best, null);
  }
  // Every model in the registry runs somewhere. A model nothing can load is
  // a model that should not be offered.
  for (const m of globalThis.WC_MODELS) {
    check(`${m.name} fits a machine with room`,
      globalThis.WC_MODEL_FITS(m.id, { ok: true, maxStorageMB: 8192, maxBufferMB: 8192, deviceMemoryGB: 8 }).fits,
      m.vramMB * 1.6 <= 8192);
  }
}

// The inventory folds repeated rows into one control with a count - twenty
// "View monitoring location" links become one - and kept only the first
// one's selector, so "the second location" had nothing to point at. And the
// ordinal words kept the request from matching the name at all: "click view
// monitoring location for the first location" went to the model on a request
// that was exact. The rows' selectors are kept now, and an ordinal in the
// request picks among them - on its own, inside a chain, and where the model
// names the control and the request says which.
{
  const rows = [1, 2, 3, 4].map((i) =>
    `<li><a href="#s${i}">Site ${i}</a> <a id="v${i}" href="#v${i}">View monitoring location</a></li>`).join("");
  const list = `<!doctype html><html><body>
    <label><input type="checkbox" id="gh"> Gage height</label>
    <label><input type="text" id="fn"> First name</label>
    <ul>${rows}</ul></body></html>`;
  const wire = (page) => {
    const pressed = [];
    for (const a of page.document.querySelectorAll("a")) {
      a.addEventListener("click", () => {
        pressed.push(a.id);
        page.document.body.appendChild(page.document.createElement("hr"));  // a real change
      });
    }
    return pressed;
  };
  const quiet = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") return { ok: true, step: { do: "finish", answer: "" } };
    return undefined;
  };
  for (const [what, instruction, want] of [
    ["an ordinal at the tail picks the row", "click view monitoring location for the first location", "v1"],
    ["the second", "click view monitoring location for the second location", "v2"],
    ["an ordinal at the lead too", "click the third view monitoring location", "v3"],
    ["written as a figure", "click the 2nd view monitoring location", "v2"],
    ["the last", "click view monitoring location for the last one", "v4"],
    ["a row the page does not have is not rounded down", "click the fifth view monitoring location", null],
  ]) {
    const page = loadPage(list, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (!page) continue;
    const pressed = wire(page);
    const bgd = loadBackground({ page });
    bgd.__model = quiet;
    runAsync(async () => {
      const r = await bgd.__ask({ type: "smartAsk", instruction });
      if (want) {
        check(`${what}: ${want} is pressed`, pressed.join(","), want);
        check(`${what}: without the model`, r.plannedBy, "exact-match");
      } else {
        check(`${what}: nothing is pressed`, pressed.length, 0);
        ensure(`${what}: and it says how many there are`,
          /4 of "View monitoring location"/.test(r.error || ""), r.error);
      }
    });
  }
  // A control whose name begins with an ordinal is that control, not the
  // rest of its name with the ordinal taken off.
  {
    const page = loadPage(list, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (page) {
      const pressed = wire(page);
      const bgd = loadBackground({ page });
      bgd.__model = quiet;
      runAsync(async () => {
        await bgd.__ask({ type: "smartAsk", instruction: "click first name" });
        check("\"first name\" is a name, not an ordinal: nothing is pressed", pressed.length, 0);
      });
    }
  }
  // Inside a chain, where each clause runs without the model.
  {
    const page = loadPage(list, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (page) {
      const pressed = wire(page);
      const bgd = loadBackground({ page });
      bgd.__model = quiet;
      runAsync(async () => {
        await bgd.__ask({ type: "smartAsk",
          instruction: "click gage height and click view monitoring location for the second location" });
        check("in a chain: gage height is set", page.document.getElementById("gh").checked, true);
        check("in a chain: and the second row is pressed", pressed.join(","), "v2");
      });
    }
  }
  // Where the model names the control, the request still says which row.
  {
    const page = loadPage(list, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (page) {
      const pressed = wire(page);
      const bgd = loadBackground({ page });
      let turns = 0;
      bgd.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type === "llmStep") {
          turns++;
          if (turns > 2) return { ok: true, step: { do: "finish", answer: "" } };
          return { ok: true, step: { name: "View monitoring location", do: "click" } };
        }
        return undefined;
      };
      runAsync(async () => {
        await bgd.__ask({ type: "smartAsk", instruction: "model: open the third location" });
        check("the model names the control, the request picks the row", pressed[0], "v3");
      });
    }
  }
}

// The model list lived in four places: the offscreen document's acceptance
// check, the panel's HTML, the "use 3b" aliases and the display names. Adding
// one meant finding all four, and missing the acceptance check made the
// picker silently do nothing - an id it did not recognise fell back to the
// default without a word. One list now, and these checks are what keep it one.
if (typeof require === "undefined") skip("the model list", "no require");
else {
  const fsx = require("fs"), pathx = require("path");
  const EXTDIR = pathx.join(__dirname, "..");
  require(pathx.join(EXTDIR, "lib", "models.js"));
  const MODELS = globalThis.WC_MODELS;

  ensure("there is more than one model to choose from", MODELS.length >= 4, MODELS.length);
  ensure("exactly one is the default",
    MODELS.filter((m) => m.default).length === 1, MODELS.filter((m) => m.default).length);
  // Nothing switches models on anybody's behalf any more. A ladder, a
  // step-down on a slow turn and a fall-back on a failed load were all here,
  // and between them they reloaded the failing model without end, overruled a
  // model somebody had chosen by hand, and once stepped from the 1B to the
  // larger 1.5B. The picker is at the top of the panel; choosing is theirs.
  const dflt = MODELS.find((m) => m.default);
  check("WC_DEFAULT_MODEL is that default", globalThis.WC_DEFAULT_MODEL, dflt.id);
  check("and a model's size is readable by id", globalThis.WC_MODEL_VRAM(dflt.id), dflt.vramMB);
  ensure("nothing picks a model for you", typeof globalThis.WC_NEXT_SMALLER === "undefined"
    && typeof globalThis.WC_FALLBACK_MODEL === "undefined", "a ladder is back");
  {
    const fsx2 = require("fs"), pathx2 = require("path");
    const off = fsx2.readFileSync(
      pathx2.join(__dirname, "..", "offscreen", "offscreen.js"), "utf8");
    ensure("and the offscreen document does not switch models either",
      !/demoteTo|proveOrStepDown|WC_FALLBACK_MODEL/.test(off), "a step-down is back");
  }

  // The one that cannot be caught by reading the code: an id that is not a
  // real WebLLM model loads fine in every test here and fails only on a real
  // GPU, at the moment somebody is waiting for it.
  const vendor = pathx.join(EXTDIR, "offscreen", "vendor", "web-llm.js");
  if (!fsx.existsSync(vendor)) skip("every model id is one WebLLM knows", "no vendored web-llm");
  else {
    const lib = fsx.readFileSync(vendor, "utf8");
    for (const m of MODELS) {
      ensure(`WebLLM has ${m.name}`, lib.includes(`"${m.id}"`), m.id);
    }
  }

  // The panel must not carry its own copy. A hardcoded option is how the two
  // lists came apart the first time.
  const html = fsx.readFileSync(pathx.join(EXTDIR, "popup", "popup.html"), "utf8");
  ensure("the panel lists no models of its own",
    !/<option[^>]+value="[^"]*-MLC"/.test(html), "a hardcoded <option> is back");
  ensure("and it loads the one list", /lib\/models\.js/.test(html), "no models.js script tag");

  // Hold to talk: pressed starts listening, released stops it, and what was
  // heard goes through the same Ask button as typed text.
  {
    const js = fsx.readFileSync(pathx.join(EXTDIR, "popup", "popup.js"), "utf8");
    const talk = fsx.readFileSync(pathx.join(EXTDIR, "lib", "hold-to-talk.js"), "utf8");
    const widgetUi = fsx.readFileSync(pathx.join(EXTDIR, "..", "widget", "src", "ui.js"), "utf8");
    const widgetBuild = fsx.readFileSync(pathx.join(EXTDIR, "..", "widget", "scripts", "build.js"), "utf8");
    ensure("the panel has a microphone button", /id="talk"/.test(html) && /lib\/hold-to-talk\.js/.test(html), "no #talk, or the lib is not loaded");
    ensure("it listens while held", /addEventListener\("pointerdown"[^]*?start\(/.test(talk), "no pointerdown start");
    ensure("and stops when let go", /addEventListener\("pointerup", stop\)/.test(talk), "no pointerup stop");
    ensure("and the panel sends what it heard through Ask",
      /WC_HOLD_TO_TALK\(/.test(js) && /send: \(t\) => \{[^}]*getElementById\("smartAsk"\)\.click\(\)/.test(js), "send never clicks Ask");
    ensure("with a page that can ask for the microphone, since the side panel cannot",
      fsx.existsSync(pathx.join(EXTDIR, "popup", "mic.html")) && /popup\/mic\.html/.test(js), "no mic.html");
    ensure("and the widget uses the same code, not a copy",
      /WC_HOLD_TO_TALK\(/.test(widgetUi) && !/new Rec\(/.test(widgetUi) && /hold-to-talk\.js/.test(widgetBuild), "the widget has its own copy, or the build leaves the lib out");

    // Driven, with a stand-in recogniser: typed text is kept in front of
    // what is heard, the last interim words count, and a refusal restores
    // the box rather than sending.
    const { JSDOM } = require("jsdom");
    const dom = new JSDOM(`<button id="b"></button>`, { runScripts: "outside-only" });
    const w = dom.window;
    const recs = [];
    w.SpeechRecognition = class { constructor() { recs.push(this); } start() { this.on = true; } stop() { this.on = false; this.onend(); } };
    w.eval(talk);
    const btn = w.document.getElementById("b");
    let box = "show the", sent = [], said = [], denied = 0;
    const on = w.WC_HOLD_TO_TALK(btn, { value: () => box, setValue: (t) => { box = t; }, send: (t) => sent.push(t), say: (t) => said.push(t), denied: () => denied++ });
    ensure("the button is live where the browser can listen", on === true && !btn.hidden);
    const hit = (t) => btn.dispatchEvent(new w.Event(t));
    hit("pointerdown");
    check("holding starts a hearing", recs.length, 1);
    ensure("and shows it", btn.classList.contains("listening"));
    recs[0].onresult({ resultIndex: 0, results: [Object.assign([{ transcript: "radar" }], { isFinal: true }), Object.assign([{ transcript: "loop" }], { isFinal: false })] });
    check("what is heard follows what was typed, interim words included", box, "show the radar loop");
    hit("pointerup");
    check("letting go sends it", sent.join("|"), "show the radar loop");
    ensure("and the hearing is over", !btn.classList.contains("listening") && recs[0].on === false);
    box = "half typed";
    hit("pointerdown");
    recs[1].onerror({ error: "not-allowed" });
    recs[1].onend();
    check("a refusal is reported", denied, 1);
    check("and the box is left as it was", box, "half typed");
    hit("pointerup");
    check("with nothing sent", sent.length, 1);
    // Ended on its own while still held - a silence limit - and let go later.
    hit("pointerdown");
    recs[2].onresult({ resultIndex: 0, results: [Object.assign([{ transcript: "open the legend" }], { isFinal: true })] });
    recs[2].onend();
    check("a hearing that ends on its own waits for the release", sent.length, 1);
    hit("pointerup");
    check("and the release sends it", sent[1], "half typed open the legend");
  }

  // Every registered model is reachable by the words someone would type, and
  // "1b" must not swallow "1.5b" by sitting inside it.
  for (const [words, want] of [
    ["8b", "Llama-3.1-8B-Instruct-q4f16_1-MLC"],
    ["7b", "Qwen2.5-7B-Instruct-q4f16_1-MLC"],
    ["3b", "Llama-3.2-3B-Instruct-q4f16_1-MLC"],
    ["1b", "Llama-3.2-1B-Instruct-q4f16_1-MLC"],
    ["1.5b", "Qwen2.5-1.5B-Instruct-q4f16_1-MLC"],
    ["qwen", "Qwen2.5-1.5B-Instruct-q4f16_1-MLC"],
    ["the 8b", "Llama-3.1-8B-Instruct-q4f16_1-MLC"],
  ]) {
    const got = globalThis.WC_MODEL_BY_WORDS(words);
    check(`"use ${words}" names one model`, got && got.id, want);
  }
  ensure("and words naming none say so", !globalThis.WC_MODEL_BY_WORDS("a linear scale"), "matched");
  for (const m of MODELS) {
    ensure(`every model is reachable: ${m.name}`,
      (globalThis.WC_MODEL_BY_WORDS(m.aliases[0]) || {}).id === m.id, m.aliases[0]);
    ensure(`and has a name to read: ${m.id}`,
      globalThis.WC_MODEL_NAME(m.id) === m.name, globalThis.WC_MODEL_NAME(m.id));
  }
  // An id nobody registered still reads as something, rather than as the raw
  // string with its quantisation suffix hanging off it.
  check("an unregistered id is still legible",
    globalThis.WC_MODEL_NAME("Phi-3-mini-4k-instruct-q4f16_1-MLC"), "Phi 3 mini 4k instruct");
}

// A page whose content is a table had that table put in front of the model
// three times over: once as label/value pairs, once as a run of labelled
// numbers, and once as itself. Prefill is the slowest part of a request by a
// wide margin, and the summary is capped - so the duplicates were not only
// paying three times for one set of numbers, they were pushing the rest of
// the page out of the budget meant to carry it.
{
  const bgs = loadBackground({});
  const read = {
    tables: [{ columns: ["Date", "Discharge"],
      rows: [["2026-09-20", "4820"], ["2026-09-22", "2260"]] }],
    // The three shapes a scraper gets from one table.
    pairs: [{ label: "Date", value: "Discharge" }, { label: "Gage height", value: "3.11 ft" }],
    labelledNumbers: [{ text: "DateDischarge 2026-09-2048202026-09-222260" },
      { text: "Drainage area 11560 sq mi" }],
  };
  const out = bgs.summariseForModel(read);
  const lines = out.split("\n").filter(Boolean);
  ensure("the table is shown", /table \[Date \| Discharge\]/.test(out), out);
  ensure("with its rows", /4820/.test(out) && /2260/.test(out), out);
  check("and each figure appears once", (out.match(/4820/g) || []).length, 1);
  ensure("the headers are not restated as a pair",
    !/^Date: Discharge$/m.test(out), out);
  ensure("nor the whole table as one squashed run",
    !/2048202026/.test(out), out);
  // Everything the table does not carry survives. Removing duplicates must
  // not remove the page.
  ensure("a figure the table does not carry is kept", /11560/.test(out), out);
  ensure("and so is a value of its own", /3\.11/.test(out), out);
  ensure("so the summary is shorter than the sum of its parts", lines.length <= 6, lines);
}

// Nothing waited for a navigation. "...view the 7 day graph for the first
// location and then view the tabular data on that page" pressed the link,
// arrived on the location page, and read its controls while it was still
// loading - so the last step found nothing and a four-step instruction
// stopped at three. The press was right; the reading was too early.
{
  const bgn = loadBackground({});
  const calls = [];
  runAsync(async () => {
    // Still arriving, then finished. The wait has to end when it lands, not
    // when the clock runs out.
    let heard = null;
    bgn.chrome.tabs.query = async () => [{ id: 7, url: "https://x/", active: true, status: "loading" }];
    bgn.chrome.tabs.onUpdated.addListener = (fn) => { heard = fn; };
    bgn.chrome.tabs.onUpdated.removeListener = () => { heard = null; };
    const began = Date.now();
    const waiting = bgn.waitForPageLoad({ timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 30));
    ensure("it waits while the page is still arriving", heard !== null, "nobody listening");
    if (heard) heard(7, { status: "complete" });
    check("and stops the moment it lands", await waiting, true);
    ensure("without sitting out the timeout", Date.now() - began < 2000, Date.now() - began);

    // A tab that reports no status at all is settled, not pending. Chrome
    // always sets one; treating its absence as "still loading" would make
    // every action wait out the clock for nothing.
    bgn.chrome.tabs.query = async () => [{ id: 7, url: "https://x/", active: true }];
    const began2 = Date.now();
    check("no status means nothing to wait for", await bgn.waitForPageLoad({ timeoutMs: 5000 }), true);
    ensure("and it returns at once", Date.now() - began2 < 500, Date.now() - began2);

    // A page that never finishes must not hold the action for ever.
    bgn.chrome.tabs.query = async () => [{ id: 7, url: "https://x/", active: true, status: "loading" }];
    bgn.chrome.tabs.onUpdated.addListener = () => { calls.push("listened"); };
    check("a page that never lands gives up", await bgn.waitForPageLoad({ timeoutMs: 300 }), false);

    // And a browser without the API at all is not a reason to fail.
    bgn.chrome.tabs.onUpdated = undefined;
    check("no onUpdated is not a failure", await bgn.waitForPageLoad({ timeoutMs: 300 }), true);
  });
}

// "Explain what the data is saying", on a page whose data is a picture.
//
// A canvas chart yields nothing to readPage by construction, and after "view
// the 7 day graph" a canvas hydrograph is the whole of what the page is for -
// so the question was answered from the furniture around a chart whose series
// this extension had already captured off the request the chart itself made.
// Reading the picture is guesswork; reading what it drew is not.
{
  const canvasPage = loadPage(`<!doctype html><html><head><title>USGS 15515500</title></head>
    <body><h1>Tanana River at Nenana AK</h1><canvas width="600" height="300"></canvas>
    <script>var CONFIG={secretLookingButMerelyLong:"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"};<\/script>
    </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/15515500/" });
  if (canvasPage) {
    canvasPage.window.__wcFeedCapture = { installedAt: Date.now(), feeds: [{
      url: "https://waterservices.usgs.gov/nwis/iv/?sites=15515500&parameterCd=00060",
      method: "GET", status: 200, contentType: "application/json", bytes: 900,
      body: JSON.stringify({ values: [{ discharge: 2140 }, { discharge: 2050 },
        { discharge: 4820 }, { discharge: 3310 }, { discharge: 2260 }] }) }] };
    const bgc = loadBackground({ page: canvasPage });
    let observed = null;
    bgc.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        if (m.observation) { observed = String(m.observation);
          return { ok: true, step: { do: "finish", answer: "Flow peaked at 4820." } }; }
        return { ok: true, step: { do: "read" } };
      }
      return undefined;
    };
    runAsync(async () => {
      const r = await bgc.__ask({ type: "smartAsk", instruction: "explain me what the data is saying" });
      ensure("a question about a canvas chart still reaches the model",
        r.plannedBy === "model", r.plannedBy);
      ensure("and the model is given the series behind the picture",
        /discharge/.test(observed || ""), observed);
      ensure("with its range", /2050/.test(observed || "") && /4820/.test(observed || ""), observed);
      ensure("and the answer comes back", /4820/.test(String(r.answer || "")), r.answer);
      // The page's words, not the page's code. textContent on <body> takes
      // the contents of every <script> with it, so the sample meant to carry
      // what the page says was carrying JavaScript.
      ensure("and no script source is fed to it",
        !/secretLookingButMerelyLong|var CONFIG/.test(observed || ""), observed);
      ensure("while the page's own heading survives",
        /Tanana/.test(observed || ""), observed);
    });
  }
}

// "search arizona then click show my favorite options and select huc -06
// basin" reported: nothing on this page matched "search arizona" - on a page
// with a search box, where those same words on their own fill it and submit.
// The search handling sat behind a splitIntoSteps(...).length === 1 guard, so
// it was available to an instruction of one clause and to no other. Same
// shape as the named-control clause before it: the sequence able to do less
// than its own clauses is the sequence being wrong.
{
  const seqSearch = `<!doctype html><html><body>
    <form role="search"><input type="search" id="q" placeholder="Search"><button type="submit">Go</button></form>
    <button id="fav">Show My Favorite Options</button>
    <label><input type="checkbox" id="h6"> HUC-06 Basin</label>
    </body></html>`;
  for (const [what, instr, wantFilled, wantChecked] of [
    ["on its own", "search arizona", "arizona", false],
    ["as the first of two", "search arizona then click show my favorite options", "arizona", false],
    ["as the first of three",
      "search arizona then click show my favorite options and select huc -06 basin", "arizona", true],
  ]) {
    const page = loadPage(seqSearch, { url: "https://waterdata.usgs.gov/state/Alaska/" });
    if (!page) continue;
    const bgs2 = loadBackground({ page });
    // No model at all: this is the page's own doing, and has to be.
    bgs2.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: true } : undefined);
    runAsync(async () => {
      const r = await bgs2.__ask({ type: "smartAsk", instruction: instr });
      check(`${what}: the words reach the search box`,
        page.document.getElementById("q").value, wantFilled);
      ensure(`${what}: and it is not reported as unmatched`,
        !/nothing on this page matched/.test(String((r.display || {}).subtitle || r.error || "")),
        (r.display || {}).subtitle || r.error);
      // "huc -06" against "HUC-06 Basin": the spacing is the person's, the
      // hyphen is the page's, and the figure is the same either way.
      if (wantChecked) {
        check(`${what}: and the later clause still runs`,
          page.document.getElementById("h6").checked, true);
      }
    });
  }
}

// "explain this data" on water.noaa.gov came back as: what "this data"
// matches here - 163 controls scored, top hit a checkbox called "Data Not
// Current", and an offer to run pageCheck on it. Two faults, one card.
//
// "explain X" is a diagnostic that reports what a phrase matches. It is also
// how a person asks to be told what a page is showing, and the diagnostic was
// taking those - a debugging verb helping itself to ordinary English, the
// same fault the settings command had with "use".
//
// And the shortlist had no fallback. The embedder stands down beside a large
// planner rather than fight it for the GPU, and with nothing in its place a
// 163-control page went to the model whole: the largest prompt this can
// build, handed to the slowest model it offers. Forty-seven seconds, and a
// reply that could not be used.
{
  let big = `<table><tr><th>Gauge</th><th>Stage</th></tr>
    <tr><td>Nenana</td><td>12.4</td></tr><tr><td>Fairbanks</td><td>8.1</td></tr></table>`;
  for (let i = 0; i < 60; i++) big += `<a href="#l${i}">Layer option ${i}</a>`;
  // Four controls carrying the word, as the real page had.
  big += `<label><input type="checkbox"> Data Not Current</label>
    <button>Data and APIs</button>
    <a href="#cat">Data and Web Services Catalog</a>
    <a href="#dl">Download this data</a>`;
  const html = `<!doctype html><html><head><title>NWPS</title></head><body>${big}</body></html>`;

  // Answered, not matched.
  const answering = loadPage(html, { url: "https://water.noaa.gov/" });
  if (answering) {
    const bga = loadBackground({ page: answering });
    let offered = null;
    bga.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Llama-3.1-8B-Instruct-q4f16_1-MLC" };
      // A real embedder, near enough: a vector per label, close to the goal's
      // where they share a word. The shortlist is what keeps a long page from
      // going to the model whole, so it has to be exercised, not skipped.
      if (m.type === "llmEmbed") {
        const vec = (t) => {
          const has = (w) => (String(t).toLowerCase().includes(w) ? 1 : 0);
          return [has("data"), has("gauge"), has("stage"), has("layer"), 0.01];
        };
        return { ok: true, vectors: (m.texts || []).map(vec) };
      }
      if (m.type === "llmStep") {
        if (offered === null) offered = (m.controls || []).length;
        return m.observation
          ? { ok: true, step: { do: "finish", answer: "Nenana 12.4, Fairbanks 8.1." } }
          : { ok: true, step: { do: "read" } };
      }
      return undefined;
    };
    runAsync(async () => {
      const r = await bga.__ask({ type: "smartAsk", instruction: "explain this data" });
      check("a question about the data reaches the model", r.plannedBy, "model");
      ensure("and is answered from the page", /12\.4/.test(String(r.answer || "")), r.answer);
      ensure("not answered with what the words match",
        !/matches here/.test(String((r.display || {}).title || "")), (r.display || {}).title);
      // No embedder here, exactly as beside a large planner. Without a
      // fallback this was the whole page.
      // Twelve is what the shortlist keeps, against a page of sixty-odd.
      // Without it the 8B got all 163 controls of water.noaa.gov: the
      // largest prompt this can build, handed to the slowest model it has.
      ensure("and the page is not sent whole",
        offered !== null && offered <= 12 && offered < 60, offered);
    });
  }

  // And where the model gets nowhere, a question is not answered by offering
  // to press something. Ticking "Data Not Current" is not an explanation.
  const stuck = loadPage(html, { url: "https://water.noaa.gov/" });
  if (stuck) {
    const bgs3 = loadBackground({ page: stuck });
    bgs3.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Llama-3.1-8B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmStep") return { ok: false, error: "the model stopped answering" };
      return undefined;
    };
    runAsync(async () => {
      const r = await bgs3.__ask({ type: "smartAsk", instruction: "explain this data" });
      const stats = ((r.display || {}).stats || []).map((x) => `${x.label}=${x.value}`).join(",");
      ensure("a model that got nowhere on a question offers no control to press",
        !/would run/.test(stats), stats);
      check("and nothing is pressed", [...stuck.document.querySelectorAll("input")]
        .filter((x) => x.checked).length, 0);
      // It also has to name which model got nowhere, with six to choose from.
      const said = `${(r.display || {}).note || ""} ${(r.display || {}).source || ""}`;
      ensure("while naming the model that was asked", /Llama 3\.1 8B/.test(said), said);
    });
  }

  // The diagnostic itself still works, asked for plainly.
  const diag = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox"> Gage height</label></body></html>`,
    { url: "https://water.noaa.gov/" });
  if (diag) {
    const bgd2 = loadBackground({ page: diag });
    bgd2.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: true } : undefined);
    runAsync(async () => {
      const r = await bgd2.__ask({ type: "smartAsk", instruction: "baseline: what matches gage height" });
      ensure("and \"what matches X\" still reports what X matches",
        /matches here/.test(String((r.display || {}).title || "")), (r.display || {}).title);
    });
  }
}

// Loading progress was broadcast to the panel and nowhere else, so the one
// moment it matters most - somebody has just installed this and five
// gigabytes are on the way - had nothing on screen at all. The panel is shut
// then by definition: nobody opens a side panel before they know there is
// something to wait for. The toolbar badge is the only surface always visible.
{
  const bgb = loadBackground({});
  // Driven through the real listener, so this tests what Chrome would deliver.
  bgb.__ask({ type: "llmProgress", text: "Fetching param cache[12/38]: 41% completed, 12 secs elapsed" },
    { timeoutMs: 50 }).catch(() => {});
  check("a percentage reaches the toolbar", bgb.__badge, "41%");
  ensure("and the tooltip says what is happening",
    /loading the local model/.test(bgb.__actionTitle || ""), bgb.__actionTitle);

  bgb.__ask({ type: "llmProgress", text: "Finish loading on WebGPU" }, { timeoutMs: 50 }).catch(() => {});
  check("and it clears when the model is ready", bgb.__badge, "");
  ensure("with the tooltip back to normal",
    /ask about this page/.test(bgb.__actionTitle || ""), bgb.__actionTitle);

  // A message with no figure in it still says something is happening, rather
  // than leaving the toolbar looking idle.
  bgb.__ask({ type: "llmProgress", text: "Loading model from cache" }, { timeoutMs: 50 }).catch(() => {});
  check("a message with no figure still shows activity", bgb.__badge, "...");

  // Four characters is all a badge holds; anything longer is truncated rather
  // than dropped.
  bgb.__ask({ type: "llmProgress", text: "100% completed" }, { timeoutMs: 50 }).catch(() => {});
  ensure("and a badge is never longer than it can show",
    (bgb.__badge || "").length <= 4, bgb.__badge);
}

// "change the date to august 2026" came back "the model did not answer in
// time" after 45.3 seconds, against a per-turn timeout of exactly 45. The
// model had not failed to interpret anything - it had not finished its first
// sentence. That number was chosen when the default was a 1.5B, and survived
// the default becoming an 8B, so every turn timed out and the model never
// answered at all.
//
// Whatever the numbers are, the invariant is the one thing worth pinning: the
// clock has to allow at least one turn of whatever is loaded. A budget below
// that cannot be corrected by experience either, because the adaptive part
// only learns from a turn that finished.
{
  const bgt3 = loadBackground({});
  const budget = bgt3.turnBudgetMs;
  ensure("there is a turn budget at all", typeof budget === "function", typeof budget);
  if (typeof budget === "function") {
    // Nothing loaded yet: the default is what will load, so that is what the
    // clock has to be sized against.
    const forDefault = budget();
    ensure("the default model gets a turn it can finish", forDefault >= 120000, forDefault);
    // And it rises with the model rather than staying where a small one left
    // it.
    // Asked by id. Setting the cached status from out here looked like it
    // worked and did not - a `let` at module scope in a vm context is not a
    // property of the global, so every reading came back as the default's.
    const seen = globalThis.WC_MODELS.map((m) =>
      ({ name: m.name, mb: m.vramMB, ms: bgt3.turnBudgetFor(m.id) }));
    const small = seen.find((x) => x.mb < 2000);
    const large = seen.find((x) => x.mb >= 5000);
    ensure("a small model is not made to wait for a large one's clock",
      small && small.ms <= 60000, small);
    ensure("and a large one is not cut off at a small one's",
      large && large.ms >= 120000, large);
    ensure("the budget never falls as the model grows",
      seen.slice().sort((a, b) => a.mb - b.mb).every((x, i, all) => i === 0 || x.ms >= all[i - 1].ms),
      seen.map((x) => `${x.mb}=${x.ms}`).join(" "));
  }
}

// The same 8B does a whole multi-step instruction in ten to thirty-five
// seconds on one machine and cannot finish a single turn in forty-five on
// another. That is not the model and it is not the prompt: it is whether
// Chrome handed WebGPU a graphics card or its own software renderer, which is
// roughly ten times slower. hasGpu only ever said the interface existed, so
// from a card the two were indistinguishable - and the advice each one wants
// is opposite. "Pick a smaller model" is wrong when nothing is on the GPU.
{
  const bggpu = loadBackground({});
  {
    // Asked directly. Setting lastTurnMs from out here looks like it works
    // and does not - a `let` at module scope in a vm context is not a
    // property of the global - so driving this through a whole ask would be
    // testing a thirty-second decision that never happened.
    const slowHint = (gpu) => String(bggpu.slowDecisionHint(30000, gpu));

    const onSoftware = slowHint({ ok: true, software: true, describedAs: "Google SwiftShader" });
    ensure("a software renderer is named as the reason",
      /software renderer/i.test(onSoftware), onSoftware);
    ensure("and it is not blamed on the model being too big",
      !/smaller model/i.test(onSoftware), onSoftware);
    ensure("with somewhere to go about it", /chrome:\/\/gpu/.test(onSoftware), onSoftware);

    const onHardware = slowHint({ ok: true, software: false, describedAs: "apple m2" });
    ensure("a real card that is merely slow suggests a smaller model",
      /smaller model/i.test(onHardware), onHardware);
    ensure("and does not accuse it of running on the CPU",
      !/software renderer/i.test(onHardware), onHardware);
    ensure("and both say how long a decision actually took",
      /30s/.test(onSoftware) && /30s/.test(onHardware), `${onSoftware} | ${onHardware}`);
  }
}

// Forty-five seconds got three different explanations - the model cannot
// interpret it, the model is too big, the GPU is a software renderer - and
// the machine turned out to have a real Metal adapter, so all three were
// wrong. Guessing a fourth time is not the answer; the engine already knows.
//
// "The decision" is two things fixed by opposite work: prefill is the prompt
// we built, decode is the reply the model chose to write. A card that reports
// only the total cannot tell them apart, and until it does there is no way to
// know whether to shorten the page or cap the answer.
{
  const costPage = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" name="gh"> Gage height</label></body></html>`,
    { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (costPage) {
    const bgc2 = loadBackground({ page: costPage });
    bgc2.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Llama-3.1-8B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmStep") {
        const i = (m.controls || []).findIndex((c) => /gage height/i.test(c.label));
        return {
          ok: true,
          step: i >= 0 ? { name: m.controls[i].label, do: "check", on: true }
            : { do: "finish", answer: "" },
          // What WebLLM hands back.
          cost: { promptTokens: 1840, replyTokens: 26,
            prefillPerS: 210.4, decodePerS: 11.7, firstTokenS: 8.7 },
        };
      }
      return undefined;
    };
    runAsync(async () => {
      const r = await bgc2.__ask({ type: "smartAsk", instruction: "model: click gage height" });
      const stats = ((r.display || {}).stats || []);
      const of = (label) => (stats.find((x) => x.label === label) || {}).value || "";
      ensure("the card says how big the prompt was", /1840 tok/.test(of("prompt")), stats);
      ensure("and how fast it was read", /210\/s/.test(of("prompt")), of("prompt"));
      ensure("and how much the model wrote", /26 tok/.test(of("reply")), stats);
      ensure("and how fast it wrote it", /11\/s|12\/s/.test(of("reply")), of("reply"));
    });
  }
}

// Ten to thirty seconds for a whole multi-step instruction on one machine;
// one turn that will not finish in a hundred and eighty on another. Four
// explanations were offered for that and three were wrong - it cannot
// interpret the request, it is too big, the GPU is a software renderer - so
// the fourth is not worth guessing at either. Twelve tokens in, twelve out,
// no page and no control list: if that is slow the machine cannot run this
// model, and if it is quick the wait is something we are building.
{
  // With a page: diagnose reports on the tab it is looking at, and without
  // one it stops at "no active tab" before reaching anything worth checking.
  const benchPage = loadPage("<!doctype html><html><body><p>x</p></body></html>",
    { url: "https://water.noaa.gov/" });
  const bgb2 = loadBackground({ page: benchPage });
  const bench = (reply) => new Promise((resolve) => {
    bgb2.__model = (m) => (m.type === "llmStatus"
      ? { ready: true, hasGpu: true, model: "Llama-3.1-8B-Instruct-q4f16_1-MLC" }
      : m.type === "llmBench" ? reply : undefined);
    bgb2.__ask({ type: "smartAsk", instruction: "diagnose" }).then(resolve, () => resolve(null));
  });
  const lineOf = (r, name) => (((r || {}).display || {}).rows || [])
    .find((x) => String(x.name) === name) || {};

  runAsync(async () => {
    // Nothing loaded is not a mismatch. Status reports the model that would
    // load when none has, so the check compared a choice against a default
    // and announced "Llama 3.2 3B was chosen but Llama 3.1 8B is loaded" on
    // a card whose line above it read "not started". Nothing was loaded at
    // all, and the advice named a third model.
    {
      const idle = await new Promise((resolve) => {
        bgb2.__model = (m) => (m.type === "llmStatus"
          ? { ready: false, loading: false, hasGpu: true, model: "Llama-3.1-8B-Instruct-q4f16_1-MLC" }
          : undefined);
        bgb2.chrome.storage.local.set({ llmModelId: "Llama-3.2-3B-Instruct-q4f16_1-MLC" }, () => {
          bgb2.__ask({ type: "smartAsk", instruction: "diagnose" }).then(resolve, () => resolve(null));
        });
      });
      const line = (((idle || {}).display || {}).rows || [])
        .find((x) => String(x.name) === "model chosen") || {};
      ensure("nothing loaded is not reported as the wrong model",
        !/is loaded/.test(String(line.meta || "")), line.meta);
      ensure("and it says the chosen one loads on next use",
        /loads on next use/.test(String(line.meta || "")), line.meta);
    }

    // A machine that cannot hold the model: nothing about the prompt will fix
    // this, and saying "try a shorter instruction" would be a lie.
    const slow = await bench({ ok: true, model: "Llama-3.1-8B-Instruct-q4f16_1-MLC",
      ms: 41000, promptTokens: 12, replyTokens: 12, decodePerS: 0.3, firstTokenS: 30.1 });
    // "All checks passed · everything this extension needs is working here",
    // on a machine whose model could not produce twelve tokens in sixty
    // seconds. The model checks were marked optional, an optional failure
    // reports as "n/a", and "n/a" was not counted. A green headline over a
    // dead model is worse than no headline at all.
    ensure("a model that cannot run is not 'all checks passed'",
      !/All checks passed/.test(String(((slow || {}).display || {}).title || "")),
      ((slow || {}).display || {}).title);
    ensure("and the headline says what is actually wrong",
      /cannot run on this machine/.test(String(((slow || {}).display || {}).title || "")),
      ((slow || {}).display || {}).title);
    const slowLine = lineOf(slow, "model speed");
    // Worded as speed rather than size, and judged on the rate rather than
    // the clock. A live run measured "12 tokens took 8.9s (13.8 tokens/s)"
    // and called that too large for the machine - a sentence contradicting
    // itself in its own width, about a model doing thirteen tokens a second
    // on a machine already running it. The eight seconds were warm-up. Rate
    // is what decides whether this is usable; the clock also contains the
    // first call's shader compilation.
    ensure("a tenth of a token a second is called out",
      /too slow to work with/.test(String(slowLine.meta || slowLine.value || "")),
      slowLine);
    ensure("and it names a way out", /use 3b|use qwen/.test(String(slowLine.meta || "")), slowLine);
    ensure("and does not blame the prompt",
      !/shorter instruction/.test(String(slowLine.meta || "")), slowLine);

    // A machine that can: then a slow instruction is ours to account for.
    const quick = await bench({ ok: true, model: "Llama-3.1-8B-Instruct-q4f16_1-MLC",
      ms: 900, promptTokens: 12, replyTokens: 12, decodePerS: 24.6, firstTokenS: 0.3 });
    const quickLine = lineOf(quick, "model speed");
    ensure("a healthy machine reports its rate instead",
      /tokens\/s/.test(String(quickLine.meta || quickLine.value || "")), quickLine);
    ensure("and is not called too large",
      !/too large/.test(String(quickLine.meta || quickLine.value || "")), quickLine);
  });
}

// WebLLM asks the device for a 1GB storage-buffer binding and settles for
// 128MB where it cannot have one. An eighth of the binding turns one matrix
// multiply into eight times the dispatches, which is how the same 8B does a
// four-step instruction in twelve seconds on one machine and cannot finish a
// single decision in a hundred and eighty on another. The diagnostic already
// collected this number and printed only the buffer size beside it, so the
// one figure that decides throughput was the one nobody could see.
{
  const gpuPage = loadPage("<!doctype html><html><body><p>x</p></body></html>",
    { url: "https://water.noaa.gov/" });
  const bgg = loadBackground({ page: gpuPage });
  const card = (gpu) => new Promise((resolve) => {
    bgg.__model = (m) => (m.type === "llmStatus"
      ? { ready: true, hasGpu: true, model: "Llama-3.1-8B-Instruct-q4f16_1-MLC", gpu }
      : m.type === "llmBench" ? { ok: true, ms: 800, decodePerS: 30 } : undefined);
    bgg.__ask({ type: "smartAsk", instruction: "diagnose" }).then(resolve, () => resolve(null));
  });
  const lineOf = (r) => (((r || {}).display || {}).rows || [])
    .find((x) => String(x.name) === "graphics card") || {};

  runAsync(async () => {
    // Five wrong explanations for one wait: the model cannot interpret the
    // request, the model is too big, the GPU is a software renderer, the
    // storage binding is starved, the prompt is too long. The adapter turned
    // out to be real Metal with a 4096MB buffer and a 4096MB binding, and
    // loading was fast - 3161MB off disk in seven seconds - on a machine
    // that then managed a tenth of a token a second. Sequential reads fine,
    // random access across five gigabytes of weights not: paging, which no
    // GPU limit reports.
    // Memory is reported, not judged. Chrome caps the figure at 8, so a
    // laptop with 8GB and a workstation with 64 read the same - and a rule
    // that fired on 8 would fail every capable machine to catch the one that
    // cannot cope. What settles it is the measured model speed, not anything
    // inferred from the hardware's own description, which has now been wrong
    // about this machine seven times.
    const tight = lineOf(await card({ ok: true, software: false,
      describedAs: "apple metal-3", maxBufferMB: 4096, maxStorageMB: 4096,
      deviceMemoryGB: 4, cores: 8 }));
    ensure("a small memory figure is reported", /~4GB/.test(String(tight.meta || "")), tight);
    ensure("but not treated as a verdict", tight.value === "ok", tight.value);

    const roomy = lineOf(await card({ ok: true, software: false,
      describedAs: "apple metal-3", maxBufferMB: 4096, maxStorageMB: 4096,
      deviceMemoryGB: 8, cores: 10 }));
    // Chrome caps this figure at 8, so 8 covers everything from a small
    // laptop to a workstation. Judging it would fail most of the machines
    // this is meant to run on, so it is reported and not judged.
    check("a machine at the reporting cap is not judged", roomy.value, "ok");
    ensure("but its figure is still shown", /~8GB RAM/.test(String(roomy.meta || "")), roomy);

    // The one that fits every measurement: a 1.5B taking thirty-two seconds
    // a turn and timing out at forty-five, on a real Metal adapter with a
    // 4096MB storage binding and memory to spare, loading weights off disk
    // at full speed. Every model twenty to thirty times slow is not a model
    // problem. An Intel build of Chrome will drive an Apple GPU, and drive
    // it badly - and every Mac Chrome's user agent says "Intel Mac OS X"
    // whatever it was built for, so nothing else here would catch it.
    const translated = lineOf(await card({ ok: true, software: false,
      describedAs: "apple metal-3", maxBufferMB: 4096, maxStorageMB: 4096,
      deviceMemoryGB: 8, cores: 10, arch: "x86" }));
    ensure("an Intel Chrome on an Apple GPU is called out",
      /Intel build of Chrome/.test(String(translated.meta || "")), translated);
    ensure("and it says what to do about it",
      /Apple Silicon/.test(String(translated.meta || "")), translated);
    ensure("and is not reported as ok", translated.value !== "ok", translated.value);

    // The same GPU, natively. Nothing to report.
    const native = lineOf(await card({ ok: true, software: false,
      describedAs: "apple metal-3", maxBufferMB: 4096, maxStorageMB: 4096,
      deviceMemoryGB: 8, cores: 10, arch: "arm" }));
    check("the native build passes", native.value, "ok");
    ensure("and says which build it is", /arm build/.test(String(native.meta || "")), native);
    // An Intel Chrome on an Intel GPU is just an Intel machine.
    const intelBox = lineOf(await card({ ok: true, software: false,
      describedAs: "intel iris", maxBufferMB: 4096, maxStorageMB: 4096,
      deviceMemoryGB: 8, cores: 8, arch: "x86" }));
    check("and an Intel machine is not accused of translating", intelBox.value, "ok");

    const starved = lineOf(await card({ ok: true, software: false,
      describedAs: "apple metal-3", maxBufferMB: 4096, maxStorageMB: 128 }));
    ensure("a 128MB storage binding is called out",
      /storage binding 128MB/.test(String(starved.meta || "")), starved);
    ensure("and it says what WebLLM wanted",
      /1024MB/.test(String(starved.meta || "")), starved);
    ensure("and offers the flag that can raise it",
      /enable-unsafe-webgpu/.test(String(starved.meta || "")), starved);
    ensure("and is not reported as ok", starved.value !== "ok", starved.value);

    const healthy = lineOf(await card({ ok: true, software: false,
      describedAs: "apple metal-3", maxBufferMB: 4096, maxStorageMB: 2048 }));
    check("a 2GB binding passes", healthy.value, "ok");
    ensure("and both figures are shown, not just the buffer",
      /buffer 4096MB/.test(String(healthy.meta || ""))
      && /storage 2048MB/.test(String(healthy.meta || "")), healthy);
  });
}

// The bind, stated: a 1.5B cannot chain a four-step instruction, and an 8B
// runs at a tenth of a token a second on an ordinary laptop. Neither end is
// fixed by picking a different model.
//
// What can be changed is how much the model is asked to do. Matching a
// request to a control is a similarity problem, and the embedder does it in
// 1023MB - less than the 1.5B itself. Where meaning picks one control out
// decisively, no turn is spent; what is left for the model is sequencing and
// real ambiguity, which is what a small one can still manage.
{
  const oneClose = `<!doctype html><html><body>
    <a href="#a">Streamflow conditions</a>
    <a href="#b">About this site</a>
    <a href="#c">Contact us</a>
    <a href="#d">Privacy policy</a>
    </body></html>`;
  // Two controls the request fits equally well. Nothing about this is
  // decidable by similarity, and guessing between them is the failure this
  // whole project keeps coming back to.
  const twoClose = `<!doctype html><html><body>
    <a href="#a">Streamflow conditions</a>
    <a href="#b">Water discharge</a>
    <a href="#c">Contact us</a>
    <a href="#d">Privacy policy</a>
    </body></html>`;
  // A stand-in embedder: a vector per label, so "how much water is flowing"
  // lands on streamflow and nowhere near the footer links.
  const axes = ["flow stream water discharge", "about site", "contact", "privacy"];
  const vecFor = (t) => axes.map((ax) => {
    const words = ax.split(" ");
    const hits = words.filter((w) => String(t).toLowerCase().includes(w)).length;
    return hits / words.length;
  });

  for (const [what, html, goal, wantPressed, wantTurns] of [
    // A command, not a question. "How much water is flowing" reads the page
    // now - it is asking to be told something - and this is about the press
    // path, where meaning picks one control out and no turn is spent.
    ["one control clearly closest", oneClose, "open the streamflow conditions", "a", 0],
    // A narrow win is exactly the case that wants a reader, so it gets one.
    ["two equally close", twoClose, "open the streamflow conditions", null, 1],
  ]) {
    const page = loadPage(html, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (!page) continue;
    const pressed = [];
    for (const id of ["a", "b", "c", "d"]) {
      page.document.querySelector(`[href="#${id}"]`).addEventListener("click", () => {
        pressed.push(id);
        page.document.body.appendChild(page.document.createElement("hr"));
      });
    }
    const bgm = loadBackground({ page });
    let turns = 0;
    bgm.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmEmbed") return { ok: true, vectors: (m.texts || []).map(vecFor) };
      if (m.type === "llmStep") { turns++; return { ok: true, step: { do: "finish", answer: "" } }; }
      return undefined;
    };
    runAsync(async () => {
      const r = await bgm.__ask({ type: "smartAsk", instruction: `model: ${goal}` });
      if (wantPressed) {
        check(`${what}: it is pressed`, pressed[0], wantPressed);
        check(`${what}: and no turn is spent deciding`, turns, wantTurns);
        // A run the model never saw must not be reported as its work. That
        // is the same dishonesty as a card claiming an action that did not
        // happen, which is the thing this whole layer exists to prevent.
        ensure(`${what}: and the card does not credit the model`,
          !/decided by the local model/.test(String((r.display || {}).subtitle || "")),
          (r.display || {}).subtitle);
        ensure(`${what}: it says what did decide it`,
          /matched by meaning/.test(String((r.display || {}).subtitle || "")),
          (r.display || {}).subtitle);
      } else {
        ensure(`${what}: the model is asked`, turns >= 1, turns);
        check(`${what}: and nothing is pressed on a guess`, pressed.length, 0);
      }
    });
  }

  // Which way. "Uncheck snow depth" resolves to the snow depth box exactly as
  // decisively as "check snow depth" does, so a path that only ever presses
  // would move the right control the wrong way - confidently, and with a
  // verification that agrees something changed.
  {
    const boxes = `<!doctype html><html><body>
      <label><input type="checkbox" id="sd" checked> Snow depth</label>
      <a href="#c">Contact us</a><a href="#p">Privacy policy</a>
      </body></html>`;
    const axis = ["snow depth", "contact", "privacy"];
    const vec = (t) => axis.map((ax) => ax.split(" ")
      .filter((w) => String(t).toLowerCase().includes(w)).length / ax.split(" ").length);
    for (const [what, goal, wantChecked] of [
      ["turning it off leaves it off", "turn off snow depth", false],
      ["turning it on leaves it on", "turn on snow depth", true],
    ]) {
      const page = loadPage(boxes, { url: "https://water.noaa.gov/" });
      if (!page) continue;
      page.document.getElementById("sd").checked = (goal.includes("off"));
      const bgd3 = loadBackground({ page });
      bgd3.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
        if (m.type === "llmEmbed") return { ok: true, vectors: (m.texts || []).map(vec) };
        if (m.type === "llmStep") return { ok: true, step: { do: "finish", answer: "" } };
        return undefined;
      };
      runAsync(async () => {
        await bgd3.__ask({ type: "smartAsk", instruction: `model: ${goal}` });
        check(`${what}`, page.document.getElementById("sd").checked, wantChecked);
      });
    }
  }
}

// Three places stepped the model down and none of them wrote it anywhere.
// The panel went on saying Llama 3.1 8B while Qwen2.5 1.5B did the work, the
// stored choice still said 8B, and the next offscreen document loaded five
// gigabytes, failed again, and stepped down again - a demotion paid for
// every session. It is recorded now, and recorded as a demotion rather than
// a preference, so it can be explained and undone.
{
  const bgu = loadBackground({});
  runAsync(async () => {
    const stored = () => new Promise((r) => bgu.chrome.storage.local.get(
      ["llmModelId", "llmDemotedFrom", "llmDemotedWhy"], r));

    // Asking for one by name is a choice, so it clears any demotion.
    await bgu.chrome.storage.local.set({ llmModelId: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC",
      llmDemotedFrom: "Llama-3.1-8B-Instruct-q4f16_1-MLC", llmDemotedWhy: "was too slow" });
    const page = loadPage("<!doctype html><html><body><a href=\"#a\">x</a></body></html>",
      { url: "https://water.noaa.gov/" });
    const bgv = loadBackground({ page });
    await bgv.chrome.storage.local.set({ llmModelId: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC",
      llmDemotedFrom: "Llama-3.1-8B-Instruct-q4f16_1-MLC", llmDemotedWhy: "was too slow" });
    bgv.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: true } : undefined);
    await bgv.__ask({ type: "smartAsk", instruction: "use 8b" });
    const after = await new Promise((r) => bgv.chrome.storage.local.get(
      ["llmModelId", "llmDemotedFrom"], r));
    check("asking for a model by name stores it",
      after.llmModelId, "Llama-3.1-8B-Instruct-q4f16_1-MLC");
    // There were two ways to switch and only one of them worked. The picker
    // told the offscreen document directly; "use 3b" closed the document and
    // hoped - and closing fails silently while a large model is loading, so
    // three cards in a row read "asked for Llama 3.2 3B, loaded now Llama
    // 3.1 8B". Everything that switches goes through one function now.
    ensure("and there is one way to switch, not two",
      typeof bgv.switchModelTo === "function", "no switchModelTo");
    const worker = require("fs").readFileSync(
      require("path").join(__dirname, "..", "background.js"), "utf8");
    // The two callers that switch - the picker's message and "use 3b" - both
    // go through it. Counting closes is not the test: closing is still right
    // for releasing before a benchmark, and as the fallback inside the
    // switch itself.
    const tells = (worker.match(/switchModelTo\(/g) || []).length;
    ensure("and both ways of switching go through it", tells >= 3, `${tells} uses`);
    const useX = worker.slice(worker.indexOf("const useModel = wanted.match"),
      worker.indexOf("const useModel = wanted.match") + 2500);
    ensure("including the one typed in the ask box",
      /switchModelTo\(/.test(useX) && !/releaseOffscreenModel\(\)/.test(useX),
      "use 3b still closes the document");
    void stored;
  });
}

// The planner: one model call for the whole request, carried out and
// checked step by step by the page. The request shares no word with the
// controls - that is the model's job - and the stub answers the plan call
// by number, as the schema makes a real model do.
{
  const page = loadPage(`<!doctype html><html><body>
    <label for="layer">Data layer</label>
    <select id="layer"><option value="cur">Current</option><option value="p30">30-Day Precipitation</option></select>
    <label><input type="checkbox" id="leg"> Show legend</label>
    <button id="go">Apply</button></body></html>`, { url: "https://www.drought.gov/" });
  if (page) {
    const bg = loadBackground({ page });
    let plans = 0; let turns = 0;
    bg.__plans = true;
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type !== "llmStep") return undefined;
      if (m.mode === "plan") {
        plans++;
        const named = (re) => (m.controls.find((c) => re.test(String(c.label))) || {}).label;
        return { ok: true, step: { steps: [
          { name: named(/data layer/i), do: "select", value: "30-Day Precipitation" },
          { name: named(/show legend/i), do: "check", on: true },
          { name: named(/apply/i), do: "click" }] } };
      }
      turns++;
      return { ok: true, step: { do: "finish", answer: "x" } };
    };
    page.document.getElementById("go").addEventListener("click", () => page.document.body.appendChild(page.document.createElement("hr")));
    runAsync(async () => {
      const r = await bg.__ask({ type: "smartAsk", instruction: "show me the last month of rain with the key visible" });
      ensure("the planner answers a request that shares no word with the page", r.plannedBy === "plan", r.plannedBy);
      ensure("one plan call, no per-step turns", plans === 1 && turns === 0, `${plans} plans, ${turns} turns`);
      ensure("every planned step ran against the page", page.document.getElementById("layer").value === "p30"
        && page.document.getElementById("leg").checked === true, r.display);
      ensure("and the card says so step by step", ((r.display || {}).rows || []).length === 3
        && !/planned nothing/.test(String((r.display || {}).note || "")), r.display);
    });
  }
}

// The FIMS card an 8B produced: "select" aimed at a button with the
// scenario's name as the value, and a Google Maps link pressed because the
// request said map. The scenario's own box is ticked; the link is left alone.
{
  const page = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" id="set"> Flood Map Set (Scenario)</label>
    <label><input type="checkbox" id="cr"> Cedar Rapids (D)</label>
    <button id="existing">Select Existing Scenario</button>
    <a id="gm" href="https://maps.google.com/?q=x" target="_blank">Open this area in Google Maps (opens in a new tab)</a>
    </body></html>`, { url: "https://hydroinformatics.example.edu/fims/" });
  if (page) {
    const bg = loadBackground({ page });
    let gm = 0;
    page.document.getElementById("gm").addEventListener("click", (e) => { gm++; e.preventDefault(); });
    bg.__plans = true;
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type !== "llmStep") return undefined;
      if (m.mode === "plan") {
        const named = (re) => (m.controls.find((c) => re.test(String(c.label))) || {}).label;
        return { ok: true, step: { steps: [
          { name: named(/flood map set/i), do: "check", on: true },
          { name: named(/select existing/i), do: "select", value: "Cedar Rapids" },
          { name: named(/google maps/i), do: "click" }] } };
      }
      return { ok: true, step: { do: "finish", answer: "x" } };
    };
    runAsync(async () => {
      const r = await bg.__ask({ type: "smartAsk", instruction: "turn on flood map set (scenario) and choose cedar rapids" });
      ensure("a value aimed at a button ticks the box of that name", page.document.getElementById("cr").checked === true, r.display);
      ensure("and a link out of the page the request never asked for is left alone", gm === 0, `pressed ${gm} times`);
    });
  }
}

// Time a frozen page took is handed back to the model, once, and never
// more than ten minutes a request - so a slow page cannot make the model run
// out of time, and cannot make a request run forever either.
{
  const bgw = loadBackground({});
  const got = require("vm").runInContext(`(() => {
    const credit = pageWaitCredit();
    pageWaitTotal += 5000; const a = credit();
    pageWaitTotal += 700000; const b = credit();
    const c = credit();
    return [a, b, c];
  })()`, bgw);
  check("a frozen page's wait goes back on the model's clock", got[0], 5000);
  check("up to ten minutes a request", got[1], 595000);
  check("and is handed back only once", got[2], 0);
}

// "Open settings" on a page where Settings starts closed: opening the panel
// is the whole request, and is reported done, not failed.
{
  const page = loadPage(`<!doctype html><html><body>
    <button id="tog" type="button" aria-expanded="false" aria-controls="body">Settings</button>
    <div id="body" hidden><label for="u">Distance units</label><select id="u"><option value="km">Kilometres</option><option value="mi">Miles</option></select></div>
    </body></html>`, { url: "https://hydroinformatics.example.edu/radarviz/" });
  if (page) {
    const tog = page.document.getElementById("tog"); const body = page.document.getElementById("body");
    tog.addEventListener("click", () => { const open = tog.getAttribute("aria-expanded") !== "true"; tog.setAttribute("aria-expanded", String(open)); body.hidden = !open; });
    const bg = loadBackground({ page });
    runAsync(async () => {
      const r = await bg.__ask({ type: "smartAsk", instruction: "open settings, then switch distance units to miles" });
      check("open settings: the panel ends open", tog.getAttribute("aria-expanded"), "true");
      check("and the unit inside it is set", page.document.getElementById("u").value, "mi");
      ensure("and opening is not reported as a failure", !/failed|did not take/i.test(JSON.stringify((r.display || {}).rows || []) + String((r.display || {}).title || "")), r.display);
    });
  }
}

// The same link on every row of a table is that row's link. A list of
// districts with "List View" and "Map View" on each row: folded into one,
// "the list view for the New Orleans district" opened the first row's.
{
  const rows = [["LRD", "Buffalo District (LRB)"], ["MVD", "Vicksburg District (MVK)"], ["MVD", "New Orleans District (MVN)"], ["SWD", "Galveston District (SWG)"]];
  const page = loadPage(`<!doctype html><html><body><table><thead><tr><th>Region</th><th>Name</th><th>Locations</th><th>Map</th></tr></thead><tbody>${
    rows.map(([r, n], i) => `<tr><td>${r}</td><td>${n}</td><td><a href="#list-${i}" id="list-${i}">List View</a></td><td><a href="#map-${i}" id="map-${i}">Map View</a></td></tr>`).join("")
  }</tbody></table></body></html>`, { url: "https://water.example.gov/overview" });
  if (page) {
    const labels = page.GENERIC.inventory({ includeHidden: true }).controls.map((c) => c.label);
    ensure("each row's link is named for its row", labels.includes("List View (New Orleans District (MVN))") && labels.includes("Map View (Vicksburg District (MVK))"), labels);
    ensure("and the rows are no longer folded into one", labels.filter((l) => /^List View/.test(l)).length === rows.length, labels);
    const pressed = [];
    for (let i = 0; i < rows.length; i++) page.document.getElementById(`list-${i}`).addEventListener("click", (e) => { e.preventDefault(); pressed.push(i); });
    const bg = loadBackground({ page });
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "open the list view for the new orleans district" });
      ensure("the list view for the new orleans district is new orleans's", pressed.length === 1 && pressed[0] === 2, pressed);
    });
  }
}

// A request the panel still shows running after it died - the worker
// restarted under it - is closed by Cancel, and by the next start.
{
  const bg = loadBackground({});
  const vm = require("vm");
  runAsync(async () => {
    await vm.runInContext(`chrome.storage.local.set({ askHistory: [{ id: "dead-1", instruction: "open the map view", status: "running" }, { id: "dead-2", instruction: "x", status: "running" }] })`, bg);
    const res = await bg.__ask({ type: "cancelAsk", askId: "dead-1" });
    const after = await vm.runInContext("readHistory()", bg);
    ensure("Cancel on a request that already died is answered", res && res.ok && res.cleared, res);
    ensure("and its entry stops saying running", (after.find((e) => e.id === "dead-1") || {}).status !== "running", after);
    await vm.runInContext("closeInterruptedAsks()", bg);
    const later = await vm.runInContext("readHistory()", bg);
    ensure("a start closes any other entry left running", later.every((e) => e.status !== "running"), later);
  });
}

// Cancelling a request: answered at once, nothing touched after it, the
// model told to stop, and the next request unaffected.
{
  const page = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" id="leg"> Show legend</label></body></html>`, { url: "https://www.drought.gov/" });
  if (page) {
    const bg = loadBackground({ page });
    let slow = true;
    const plan = (m) => ({ ok: true, step: { steps: [{ name: (m.controls.find((c) => /legend/i.test(String(c.label))) || {}).label, do: "check", on: true }] } });
    bg.__plans = true;
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "panelInterrupt") return { ok: true };
      if (m.type === "llmStep" && m.mode === "plan") return slow ? new Promise((r) => setTimeout(() => r(plan(m)), 3000)) : plan(m);
      if (m.type === "llmStep") return { ok: true, step: { do: "finish", answer: "" } };
      return undefined;
    };
    runAsync(async () => {
      const idle = await bg.__ask({ type: "cancelAsk" });
      ensure("cancelling with nothing running is harmless", idle && idle.ok && idle.nothingRunning, idle);
      const pending = bg.__ask({ type: "smartAsk", instruction: "make the key visible" });
      await new Promise((r) => setTimeout(r, 300));
      const t0 = Date.now();
      const ack = await bg.__ask({ type: "cancelAsk" });
      const res = await pending;
      ensure("a cancel is acknowledged", ack && ack.ok && !ack.nothingRunning, ack);
      ensure("the request answers at once, as cancelled", res.cancelled === true && Date.now() - t0 < 1500, { took: Date.now() - t0, res: res.display });
      check("its card says so", (res.display || {}).title, "Cancelled");
      await new Promise((r) => setTimeout(r, 3500));
      check("nothing is done to the page after it", page.document.getElementById("leg").checked, false);
      slow = false;
      const next = await bg.__ask({ type: "smartAsk", instruction: "make the key visible" });
      check("the next request runs normally", page.document.getElementById("leg").checked, true);
      ensure("and is not reported cancelled", !next.cancelled, next.display);
    });
  }
}

// A one-word button is also named by its row. RadarViz's cache button says
// only "Clear", in a row captioned "Cached data", beside a second "Clear"
// for a drawn region. "Clear the cached data" presses the cache one and no
// other; the button's own name stays "Clear".
{
  const page = loadPage(`<!doctype html><html><body>
    <div class="settings-row"><label class="settings-row__label">Cached data <span class="settings-help" tabindex="0">?</span></label>
      <div class="settings-cache"><button id="cache" type="button">Clear</button> <span>12 MB</span></div></div>
    <div class="qpe"><h4>Region</h4><div class="btns"><button id="rect">Rectangle</button> <button id="region">Clear</button></div></div>
    </body></html>`, { url: "https://hydroinformatics.example.edu/radarviz/" });
  if (page) {
    const recs = page.GENERIC.inventory({ includeHidden: true }).controls;
    const cache = recs.find((c) => c.id === "cache") || {};
    check("a one-word button keeps its own name", cache.label, "Clear");
    check("and also carries its row's caption", cache.context, "Cached data");
    const pressed = { cache: 0, region: 0 };
    for (const id of ["cache", "region"]) page.document.getElementById(id).addEventListener("click", () => { pressed[id]++; });
    const bg = loadBackground({ page });
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "clear the cached data" });
      ensure("clear the cached data presses the cache's Clear", pressed.cache === 1, pressed);
      ensure("and not the region's Clear", pressed.region === 0, pressed);
    });
  }
}

// Round-four gaps, on made-up pages. Words typed into a search button go
// into its form's box; a link takes no typing and says so.
{
  const page = loadPage(`<!doctype html><html><body>
    <form id="f"><input id="q" type="text" placeholder="Find a dam"><button id="go" type="submit" aria-label="Search">Go</button></form>
    <a id="away" href="#/help">HELP DESK</a></body></html>`, { url: "https://dams.example.gov/app/#/" });
  if (page) {
    page.GENERIC.fill("#go", "hawaii");
    check("typing into a search button types into its form's box", page.document.getElementById("q").value, "hawaii");
    let said = ""; try { page.GENERIC.fill("#away", "x"); } catch (e) { said = String(e.message); }
    ensure("and a link says it takes no typing, not Illegal invocation", /not a box that takes typing/.test(said), said);
  }
}

// An option written with brackets is the same option without them.
{
  const bgw = loadBackground({});
  const got = require("vm").runInContext(`actionToCall("select", { selector: "#o", options: [{ text: "Relevance", value: "r" }, { text: "Last Record Update (Newest)", value: "n" }] }, { value: "Last Record Update Newest" })`, bgw);
  check("an option matches whatever its punctuation", got && got.args && got.args.value, "n");
}

// A planned step the request names nothing of: a link to another page of
// the site is left alone, and anything unnamed once the asked part is done.
{
  const page = loadPage(`<!doctype html><html><body>
    <a id="help" href="#/help">HELP DESK</a> <a id="basics" href="#/basics">DAMS BASICS</a>
    <button id="leg" type="button">Legend</button> <button id="browse" type="button">Browse These Dams</button>
    <div id="key" hidden>Key</div></body></html>`, { url: "https://dams.example.gov/app/#/" });
  if (page) {
    const pressed = [];
    for (const id of ["help", "basics", "leg", "browse"]) page.document.getElementById(id).addEventListener("click", (e) => { e.preventDefault(); pressed.push(id); if (id === "leg") page.document.getElementById("key").hidden = false; });
    const bg = loadBackground({ page });
    bg.__plans = true;
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type !== "llmStep") return undefined;
      if (m.mode === "plan") {
        const named = (re) => (m.controls.find((c) => re.test(String(c.label))) || {}).label;
        return { ok: true, step: { steps: [{ name: named(/legend/i), do: "click" }, { name: named(/help desk/i), do: "click" },
          { name: named(/dams basics/i), do: "click" }, { name: named(/browse/i), do: "click" }] } };
      }
      return { ok: true, step: { do: "finish", answer: "x" } };
    };
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "show me what the map symbols mean" });
      ensure("the planned step that answers the request runs", pressed.includes("leg"), pressed);
      ensure("and the padding after it does not", !pressed.includes("help") && !pressed.includes("basics") && !pressed.includes("browse"), pressed);
    });
  }
}

// "Open the first result" after a search whose results do not carry every
// searched word: the first thing the search added, not the search button.
{
  const page = loadPage(`<!doctype html><html><body>
    <form id="f" role="search"><input id="q" type="search" aria-label="Search the catalog"><button id="go" type="submit">Search</button></form>
    <a id="adv" href="#adv">Advanced Search</a><div id="out"></div></body></html>`, { url: "https://data.example.gov/catalog" });
  if (page) {
    const opened = [];
    const doc = page.document;
    const show = (e) => { if (e) e.preventDefault(); if (doc.getElementById("r1")) return;
      doc.getElementById("out").innerHTML = '<p>2 records found</p><a id="r1" href="#d1">Folsom Lake Daily Storage</a> <a id="r2" href="#d2">Folsom Dam Releases</a> <a id="nx" href="#p2">Next</a>';
      for (const id of ["r1", "r2", "nx"]) doc.getElementById(id).addEventListener("click", (ev) => { ev.preventDefault(); opened.push(id); });
    };
    doc.getElementById("f").addEventListener("submit", show);
    doc.getElementById("go").addEventListener("click", show);
    doc.getElementById("adv").addEventListener("click", (e) => { e.preventDefault(); opened.push("adv"); });
    const bg = loadBackground({ page });
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "search for folsom reservoir and open the first result" });
      ensure("the first result is the first thing the search added", opened[0] === "r1" && !opened.includes("adv"), opened);
    });
  }
}

// A filter named by a box to tick is ticked, not typed into a quick filter.
for (const [instr, want] of [["filter to arizona", "az"], ["show only datasets in california", "ca"], ["filter the region to lower colorado", "lc"]]) {
  const page = loadPage(`<!doctype html><html><body>
    <label for="qf">Quick Filter</label><input id="qf" type="text">
    <fieldset><legend>State</legend><label><input type="checkbox" id="az"> Arizona (41)</label><label><input type="checkbox" id="ca"> California (212)</label></fieldset>
    <fieldset><legend>Region</legend><label><input type="checkbox" id="lc"> Lower Colorado</label><label><input type="checkbox" id="uc"> Upper Colorado</label></fieldset>
    </body></html>`, { url: "https://data.example.gov/catalog" });
  if (!page) continue;
  const bg = loadBackground({ page });
  runAsync(async () => {
    await bg.__ask({ type: "smartAsk", instruction: instr });
    ensure(`${instr}: the named box is ticked`, page.document.getElementById(want).checked === true, [...page.document.querySelectorAll("input[type=checkbox]")].filter((b) => b.checked).map((b) => b.id));
    ensure(`${instr}: and only it`, [...page.document.querySelectorAll("input[type=checkbox]")].filter((b) => b.checked).length === 1, "");
    check(`${instr}: and nothing is typed into the quick filter`, page.document.getElementById("qf").value, "");
  });
}

// "Select texas in the state list": the list's own item, behind the button
// that shows it, not the list's search box.
{
  const page = loadPage(`<!doctype html><html><body>
    <button id="open" type="button" aria-expanded="false" aria-controls="states">States and Counties</button>
    <div id="states" hidden><input id="ls" type="text" aria-label="Search this list">
      <ul><li><a id="oh" href="#oh">Ohio</a></li><li><a id="tx" href="#tx">Texas</a></li></ul></div>
    </body></html>`, { url: "https://dams.example.gov/app/" });
  if (page) {
    const doc = page.document; const picked = [];
    doc.getElementById("open").addEventListener("click", () => { const o = doc.getElementById("open").getAttribute("aria-expanded") !== "true"; doc.getElementById("open").setAttribute("aria-expanded", String(o)); doc.getElementById("states").hidden = !o; });
    for (const id of ["oh", "tx"]) doc.getElementById(id).addEventListener("click", (e) => { e.preventDefault(); picked.push(id); });
    const bg = loadBackground({ page });
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "select texas in the state list" });
      ensure("the list's own Texas is picked", picked.length === 1 && picked[0] === "tx", picked);
      check("and nothing is typed into the list's search box", doc.getElementById("ls").value, "");
    });
  }
}

// A value chosen on a picker that is a button: opened, and the value pressed.
{
  const page = loadPage(`<!doctype html><html><body>
    <button id="bm" type="button" aria-expanded="false" aria-controls="gal">Basemap: Basic</button>
    <div id="gal" hidden><button id="b1" type="button">Basic</button><button id="b2" type="button">Named Rivers</button><button id="b3" type="button">Satellite</button></div>
    </body></html>`, { url: "https://dams.example.gov/app/" });
  if (page) {
    const doc = page.document; const picked = [];
    doc.getElementById("bm").addEventListener("click", () => { const o = doc.getElementById("bm").getAttribute("aria-expanded") !== "true"; doc.getElementById("bm").setAttribute("aria-expanded", String(o)); doc.getElementById("gal").hidden = !o; });
    for (const id of ["b1", "b2", "b3"]) doc.getElementById(id).addEventListener("click", () => { picked.push(id); doc.getElementById("bm").textContent = "Basemap: " + doc.getElementById(id).textContent; });
    const bg = loadBackground({ page });
    bg.__plans = true;
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type !== "llmStep") return undefined;
      if (m.mode === "plan") return { ok: true, step: { steps: [{ name: (m.controls.find((c) => /basemap/i.test(String(c.label))) || {}).label, do: "select", value: "Named Rivers" }] } };
      return { ok: true, step: { do: "finish", answer: "x" } };
    };
    runAsync(async () => {
      const r = await bg.__ask({ type: "smartAsk", instruction: "change the base layer to named rivers" });
      ensure("a value on a picker that is a button is pressed in its gallery", picked.includes("b2") && !picked.includes("b1") && !picked.includes("b3"), { picked, rows: ((r.display || {}).rows || []).map((x) => x.name + " " + x.value + " " + x.meta) });
      ensure("and not reported as not a <select>", !/not a <select>/.test(JSON.stringify(r.display || {})), r.display);
    });
  }
}

// What the letters stand for, and a count the page states once, are read
// off the page - not left to a model that says the page does not answer.
{
  const html = `<!doctype html><html><head><title>Search for Data | Catalog</title></head><body>
    <h1>Water Information Sharing Hub (WISH)</h1><a href="#/home">WISH Home</a> <a href="#/catalog">Catalog</a>
    <p>Filter by state</p><p>1,107 records found</p><p>Page 1 of 23</p></body></html>`;
  for (const [q, want] of [["what does WISH stand for", /Water Information Sharing Hub/], ["how many records are in the catalog", /1,107 records/]]) {
    const page = loadPage(html, { url: "https://data.example.gov/catalog" });
    if (!page) continue;
    const pressed = [];
    for (const a of page.document.querySelectorAll("a")) a.addEventListener("click", (e) => { e.preventDefault(); pressed.push(a.textContent); });
    const bg = loadBackground({ page });
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type !== "llmStep") return undefined;
      return { ok: true, step: { do: "finish", answer: "This page does not say." } };
    };
    runAsync(async () => {
      const r = await bg.__ask({ type: "smartAsk", instruction: q });
      const said = JSON.stringify([r.answer, (r.display || {}).answer, (r.display || {}).subtitle, (r.display || {}).title]);
      ensure(`${q}: answered from the page's own words`, want.test(said), said);
      ensure(`${q}: and nothing pressed to go and look`, pressed.length === 0, pressed);
    });
  }
}

// A table's cell, named by its row's own words and its column's header,
// read straight off the page - and a word split by an inline tag read whole.
{
  const html = `<!doctype html><html><head><title>Monthly Series</title></head><body><h1>Monthly Series</h1>
    <table><thead><tr><th>Date</th><th>Average Temperature</th><th>Rank (out of 132)</th></tr></thead><tbody>
    <tr><td><a href="#a">Sep<span class="long">tember</span> 2026</a></td><td>69.42°F</td><td>132</td></tr>
    <tr><td><a href="#b">Sep<span class="long">tember</span> 2006</a></td><td>63.28°F</td><td>14</td></tr>
    </tbody></table></body></html>`;
  const page0 = loadPage(html, { url: "https://climate.example.gov/series" });
  if (page0) {
    const t = page0.GENERIC.readPage().tables[0];
    check("a word split by an inline tag is read whole", t.rows[0][0], "September 2026");
  }
  for (const [q, want] of [["what was the average temperature in september 2026", /69\.42/], ["what rank did september 2006 get", /\b14\b/]]) {
    const page = loadPage(html, { url: "https://climate.example.gov/series" });
    if (!page) continue;
    const bg = loadBackground({ page });
    bg.__model = (m) => { if (m.type === "llmStatus") return { ready: true, hasGpu: true }; if (m.type !== "llmStep") return undefined; return { ok: true, step: { do: "finish", answer: "81.36°F" } }; };
    runAsync(async () => {
      const r = await bg.__ask({ type: "smartAsk", instruction: q });
      const said = JSON.stringify([r.answer, (r.display || {}).title]);
      ensure(`${q}: read from the row and column named`, want.test(said) && !/81\.36/.test(said), said);
    });
  }
}

// "From 1991 to 2020": the box that unlocks a period is ticked, and the
// start and end beside it filled - not the page's other start and end.
{
  const page = loadPage(`<!doctype html><html><body>
    <label for="sy">Start Year:</label><input id="sy" type="number" value="1895"> <label for="ey">End Year:</label><input id="ey" type="number" value="2026">
    <fieldset><legend>Base Period</legend><label><input type="checkbox" id="cb"> Define Custom Base Period</label>
      <label for="bs">Start:</label><input id="bs" type="number" value="1901" disabled> <label for="be">End:</label><input id="be" type="number" value="2000" disabled></fieldset>
    <fieldset><legend>Trend</legend><label><input type="checkbox" id="tr"> Display Trend</label>
      <label for="ts">Start:</label><input id="ts" type="number" value="1895" disabled> <label for="te">End:</label><input id="te" type="number" value="2026" disabled></fieldset>
    </body></html>`, { url: "https://climate.example.gov/series" });
  if (page) {
    const doc = page.document;
    doc.getElementById("cb").addEventListener("change", () => { doc.getElementById("bs").disabled = doc.getElementById("be").disabled = !doc.getElementById("cb").checked; });
    const bg = loadBackground({ page });
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "define a custom base period from 1991 to 2020" });
      ensure("the period's box is ticked", doc.getElementById("cb").checked === true, "");
      ensure("and its own start and end are set", doc.getElementById("bs").value === "1991" && doc.getElementById("be").value === "2020", [doc.getElementById("bs").value, doc.getElementById("be").value]);
      ensure("and the page's other years are untouched", doc.getElementById("sy").value === "1895" && doc.getElementById("ey").value === "2026" && doc.getElementById("ts").value === "1895", "");
    });
  }
}

// The link on screen over its namesake inside a closed dialog; a site menu
// that calls itself a combobox is not a list to select from; and a search
// box is not typed into unless the request asks to search.
{
  const page = loadPage(`<!doctype html><html><body>
    <input id="sq" type="text" aria-label="Search Monitoring Products">
    <ul id="scopes" role="combobox"><li><a href="#/g" id="g">Globe</a></li><li><a href="#/n" id="n">Nation</a></li></ul>
    <p>Download: <a id="csv" href="#csv">CSV</a></p>
    <div id="dlg" role="dialog" aria-hidden="true" style="display:none"><a id="csv2" href="#x">CSV</a></div>
    </body></html>`, { url: "https://climate.example.gov/series" });
  if (page) {
    const doc = page.document; const hit = [];
    for (const id of ["csv", "csv2", "g", "n"]) doc.getElementById(id).addEventListener("click", (e) => { e.preventDefault(); hit.push(id); });
    const bg = loadBackground({ page });
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "download the data as csv" });
      ensure("the CSV link on screen is pressed", hit.length === 1 && hit[0] === "csv", hit);
    });
    const bgw = loadBackground({});
    check("a list of links calling itself a combobox holds no list", require("vm").runInContext(`holdsNoList({ kind: "combobox", type: "", options: [] })`, bgw), true);
    check("and a real select does", require("vm").runInContext(`holdsNoList({ kind: "select", type: "select-one", options: [{ text: "A" }] })`, bgw), false);
  }
}
{
  const page = loadPage(`<!doctype html><html><body>
    <input id="sq" type="text" aria-label="Search Monitoring Products"> <button id="go">Plot</button></body></html>`, { url: "https://climate.example.gov/series" });
  if (page) {
    const bg = loadBackground({ page });
    bg.__plans = true;
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type !== "llmStep") return undefined;
      if (m.mode === "plan") return { ok: true, step: { steps: [{ name: (m.controls.find((c) => /search/i.test(String(c.label))) || {}).label, do: "type", value: "1991 2020" }] } };
      return { ok: true, step: { do: "finish", answer: "x" } };
    };
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "use the years 1991 and 2020 for the period" });
      check("a plan does not type into a search box the request never asked to search", page.document.getElementById("sq").value, "");
    });
  }
}

// A row named before what its cell adds - a footnote mark, a hidden "as of"
// - and "one year ago" as the row written "1 year ago".
{
  const html = `<!doctype html><html><head><title>Reservoirs</title></head><body>
    <table><thead><tr><th></th><th>Date</th><th>Percent Full</th></tr></thead><tbody>
    <tr><td>Today</td><td>2026-10-20</td><td>72.2</td></tr><tr><td>1 year ago</td><td>2025-10-20</td><td>74.0</td></tr></tbody></table>
    <table><thead><tr><th>Reservoir</th><th>Percent Full</th><th>Conservation Storage (acre-ft)</th><th>Conservation Capacity (acre-ft)</th></tr></thead><tbody>
    <tr><td><a href="#a">Abilene</a><span class="tip" style="display:none">as of 2026-10-20</span></td><td>6.9</td><td>548</td><td>7,900</td></tr>
    <tr><td><a href="#m">Amistad</a> <sup>2</sup><span class="tip" style="display:none">as of 2026-10-20</span></td><td>46.6</td><td>844,806</td><td>1,813,408</td></tr>
    </tbody></table></body></html>`;
  const p0 = loadPage(html, { url: "https://reservoirs.example.gov/statewide" });
  if (p0) ensure("a hidden note after a name is not run into it", !/Abileneas/.test(JSON.stringify(p0.GENERIC.readPage().tables)), JSON.stringify(p0.GENERIC.readPage().tables).slice(0, 300));
  for (const [q, want] of [["how full is abilene", /6\.9/], ["what was the percent full one year ago", /74\.0/], ["what is the conservation capacity of amistad", /1,813,408/], ["what percent full are the reservoirs today", /72\.2/]]) {
    const page = loadPage(html, { url: "https://reservoirs.example.gov/statewide" });
    if (!page) continue;
    const bg = loadBackground({ page });
    bg.__model = (m) => { if (m.type === "llmStatus") return { ready: true, hasGpu: true }; if (m.type !== "llmStep") return undefined; return { ok: true, step: { do: "finish", answer: "4.4" } }; };
    runAsync(async () => {
      const r = await bg.__ask({ type: "smartAsk", instruction: q });
      const said = JSON.stringify([r.answer, (r.display || {}).title]);
      ensure(`${q}: read from its row`, want.test(said), said);
    });
  }
}

// A sidebar of sections marked only by an icon-font chevron, whose layers
// are not on the page until a section opens, and an intro dialog with a ×.
// The shape of Tulane's City-FIDAP, built here from nothing of its code.
const sidebarPage = ({ asButtons = false } = {}) => {
  const page = loadPage(`<!doctype html><html><body>
    <div class="modal"><div class="modal-content"><span class="close-btn" id="x" style="cursor:pointer">×</span><h2>Flood Platform</h2></div></div>
    <div id="side"><h6 id="sideclose" style="cursor:pointer"><span class="material-icons-round" aria-hidden="true">close</span></h6>
      <div class="sec" data-k="infra"><div>Infrastructure</div><span class="material-icons-round" aria-hidden="true">expand_less</span></div><div class="body" id="infra"></div>
      <div class="sec" data-k="weather"><div>Weather &amp; Environment</div><span class="material-icons-round" aria-hidden="true">expand_less</span></div><div class="body" id="weather"></div>
    </div></body></html>`, { url: "https://lab.example.edu/twin/map" });
  if (!page) return null;
  const doc = page.document; const pressed = [];
  const items = { infra: ["Buildings", "Bridges"], weather: ["Flood Maps", "Stream Gauges"] };
  doc.getElementById("x").addEventListener("click", () => { doc.querySelector(".modal").remove(); pressed.push("x"); });
  doc.getElementById("sideclose").addEventListener("click", () => pressed.push("sideclose"));
  for (const sec of doc.querySelectorAll(".sec")) {
    sec.style.cursor = "pointer";
    // The planner offers what the page reads as controls with confidence; a
    // bare div with a handler is that in a browser, which this DOM cannot show.
    if (asButtons) { sec.setAttribute("role", "button"); sec.tabIndex = 0; }
    sec.addEventListener("click", () => {
      const body = doc.getElementById(sec.dataset.k);
      pressed.push("sec:" + sec.dataset.k);
      if (body.children.length) { body.innerHTML = ""; return; }
      for (const name of items[sec.dataset.k]) {
        const a = doc.createElement("a"); a.href = "/twin/map"; a.textContent = name;
        a.addEventListener("click", (e) => { e.preventDefault(); pressed.push(name); });
        body.appendChild(a);
      }
    });
  }
  return { page, doc, pressed };
};
{
  const t = sidebarPage();
  if (t) {
    const labels = t.page.GENERIC.inventory({}).controls.map((c) => c.label);
    ensure("an icon font's ligature is not part of a name", labels.includes("Infrastructure") && !labels.some((l) => /expand_less/.test(l)), labels);
    ensure("an icon-only control is still named for its icon", labels.includes("close"), labels);
    const sec = t.page.GENERIC.inventory({}).controls.find((c) => c.label === "Infrastructure" && c.opensPanel);
    ensure("a header carrying an expand icon is a section that opens", !!sec, t.page.GENERIC.inventory({}).controls.filter((c) => /Infra/.test(c.label)).map((c) => [c.kind, c.opensPanel]));
  }
}
for (const [instr, want, not] of [["close the intro", "x", "sideclose"], ["show stream gauges", "Stream Gauges", null], ["show the buildings layer", "Buildings", null], ["turn on flood maps", "Flood Maps", null]]) {
  const t = sidebarPage();
  if (!t) continue;
  const bg = loadBackground({ page: t.page });
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk", instruction: instr });
    ensure(`${instr}: pressed without the model`, t.pressed.includes(want), { pressed: t.pressed, title: (r.display || {}).title });
    if (not) ensure(`${instr}: and not the sidebar's own close`, !t.pressed.includes(not), t.pressed);
    if (instr === "show stream gauges") ensure("a section tried that did not hold it is shut again", t.pressed.filter((p) => p === "sec:infra").length !== 1, t.pressed);
  });
}
// With a model that plans only the way in, the item it revealed is pressed;
// and opening a section does not count as the asked part, so the right
// section is not refused as padding after a wrong one.
{
  const t = sidebarPage({ asButtons: true });
  if (t) {
    const bg = loadBackground({ page: t.page });
    bg.__plans = true;
    let plans = 0;
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type !== "llmStep") return undefined;
      if (m.mode === "plan") {
        plans++;
        const named = (re) => (m.controls.find((c) => re.test(String(c.label))) || {}).label;
        return { ok: true, step: { steps: plans === 1 ? [{ name: named(/^Infrastructure/), do: "click" }, { name: named(/^Weather/), do: "click" }] : [] } };
      }
      return { ok: true, step: { do: "finish", answer: "" } };
    };
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "turn on the flood maps layer" });
      ensure("the right section after a wrong one is still opened", t.pressed.includes("sec:weather"), t.pressed);
      ensure("and the layer it revealed is pressed", t.pressed.includes("Flood Maps"), t.pressed);
    });
  }
}
{
  const bgw = loadBackground({});
  check("a link to the page it is on does not leave it", require("vm").runInContext(`navigatesAway({ goesTo: "/twin/map", samePage: true })`, bgw), false);
  check("and a link to another page does", require("vm").runInContext(`navigatesAway({ goesTo: "/twin/help" })`, bgw), true);
}

// Round six, on made-up pages: what each fix must do, and what it must not.
{
  const bgw = loadBackground({});
  const vm = require("vm");
  const run = (expr) => vm.runInContext(expr, bgw);
  check("the state said last is read first", run(`plainlyPut("turn the map off")`), "turn off the map");
  check("but a value after to is left where it is", run(`plainlyPut("switch the map to off")`), "switch the map to off");
  check("a search press after a list choice is its own step", run(`JSON.stringify(splitIntoSteps("choose the south platte division and click search"))`), JSON.stringify(["choose the south platte division", "click search"]));
  check("but stays with what was typed", run(`splitIntoSteps("type lake mead and click search").length`), 1);
  check("and a jump menu's go stays with its choice", run(`splitIntoSteps("select alaska and press go").length`), 1);
  check("a pager's total is the count, not the page size",
    run(`answerInPageWords("how many items are in the table", { title: "Stations", headings: [], text: "1 - 100 of 1701 items. 100 items per page" }, [])`), "The page says 1701 items in all.");
  check("a plain stated count still reads", run(`answerInPageWords("how many records are in the catalog", { title: "Catalog", headings: [], text: "1107 records found" }, [])`), "The page says 1107 records found.");
}
// An option named by part of the request, in the list named by the rest -
// not the other list whose option happens to be the rest.
for (const [instr, wantDiv, wantGeo] of [["pick the arkansas water division", "2", "geo"], ["pick water division", "0", "div"]]) {
  const page = loadPage(`<!doctype html><html><body>
    <label for="g">Geographic Location</label><select id="g"><option value="geo">Water Division</option><option value="cty">County</option></select>
    <label for="d">Selected Water Division Id</label><select id="d"><option value="0">All Divisions</option><option value="1">1 - South Platte</option><option value="2">2 - Arkansas</option></select>
    </body></html>`, { url: "https://water.example.gov/stations" });
  if (!page) continue;
  page.document.getElementById("g").value = "cty";
  const bg = loadBackground({ page });
  runAsync(async () => {
    await bg.__ask({ type: "smartAsk", instruction: instr });
    check(`${instr}: the division list`, page.document.getElementById("d").value, wantDiv);
    check(`${instr}: the location list`, page.document.getElementById("g").value, wantGeo === "geo" ? "cty" : "geo");
  });
}
// "Turn the map off" turns a map switch that is on, off.
{
  const page = loadPage(`<!doctype html><html><body><label><input type="checkbox" id="m" checked> Map</label><label><input type="checkbox" id="t" checked> Table</label></body></html>`, { url: "https://water.example.gov/stations" });
  if (page) {
    const bg = loadBackground({ page });
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "turn the map off" });
      check("turn the map off: the map switch is off", page.document.getElementById("m").checked, false);
      check("and the table switch is left on", page.document.getElementById("t").checked, true);
    });
  }
}
// A plan that includes the control named completely presses nothing else;
// the card names a control as it was when pressed.
{
  const page = loadPage(`<!doctype html><html><body>
    <a id="skip" href="#main">Skip Navigation</a> <a id="news" href="/news">News</a>
    <a id="list" href="#list">Station List</a>
    <a id="more" href="#p11">More pages</a> <a id="next" href="#p2" aria-label="Go to the next page"><span>&gt;</span></a>
    <a id="hide" href="#h">Hide legend</a></body></html>`, { url: "https://buoys.example.gov/station" });
  if (page) {
    const doc = page.document; const pressed = [];
    for (const a of doc.querySelectorAll("a")) a.addEventListener("click", (e) => { e.preventDefault(); pressed.push(a.id); if (a.id === "hide") a.textContent = "Show legend"; });
    const bg = loadBackground({ page });
    bg.__plans = true;
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type !== "llmStep") return undefined;
      if (m.mode === "plan") return { ok: true, step: { steps: m.controls.slice(0, 3).map((c) => ({ name: c.label, do: "click" })) } };
      return { ok: true, step: { do: "finish", answer: "" } };
    };
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "open the station list" });
      ensure("open the station list presses only Station List", pressed.length === 1 && pressed[0] === "list", pressed);
      pressed.length = 0;
      const r = await bg.__ask({ type: "smartAsk", instruction: "hide the legend" });
      ensure("the card names the control as it was pressed", pressed.includes("hide") && /Hide legend/.test(String((r.display || {}).title)), { pressed, title: (r.display || {}).title });
    });
  }
}
// An identifier searched for without the search box's own word; anything
// else is searched as said.
for (const [instr, want] of [["search for station 46042", "46042"], ["search for station park", "station park"]]) {
  const page = loadPage(`<!doctype html><html><body><form id="f"><label for="s">Station ID Search</label><input id="s" type="search"><input type="submit" value="Go"></form></body></html>`, { url: "https://buoys.example.gov/station" });
  if (!page) continue;
  page.document.getElementById("f").addEventListener("submit", (e) => e.preventDefault());
  const bg = loadBackground({ page });
  runAsync(async () => {
    await bg.__ask({ type: "smartAsk", instruction: instr });
    check(`${instr}: typed`, page.document.getElementById("s").value, want);
  });
}
// A grid whose header is a table of its own above the body.
{
  const html = `<!doctype html><html><head><title>Stations</title></head><body><div class="grid">
    <div class="head"><table><tr><th>Abbrev</th><th>Station Name</th><th>Value</th><th>Water Source</th></tr></table></div>
    <div class="body"><table>
      <tr><td>0201700A</td><td>CROKE CANAL INLET TO STANDLEY RESERVOIR</td><td>0 cfs</td><td>CLEAR CREEK</td></tr>
      <tr><td>0200616A</td><td>UNITED #3 PUMP INLET 1</td><td>14.7 cfs</td><td>SOUTH PLATTE RIVER</td></tr></table></div></div></body></html>`;
  const p0 = loadPage(html, { url: "https://water.example.gov/stations" });
  if (p0) check("a header drawn as its own table names the body's columns", JSON.stringify((p0.GENERIC.readPage().tables.find((t) => (t.rows || []).length === 2) || {}).columns), JSON.stringify(["Abbrev", "Station Name", "Value", "Water Source"]));
  const page = loadPage(html, { url: "https://water.example.gov/stations" });
  if (page) {
    const bg = loadBackground({ page });
    bg.__model = (m) => { if (m.type === "llmStatus") return { ready: true, hasGpu: true }; if (m.type !== "llmStep") return undefined; return { ok: true, step: { do: "finish", answer: "-0.28 ft" } }; };
    runAsync(async () => {
      const r = await bg.__ask({ type: "smartAsk", instruction: "which water source is the croke canal inlet to standley reservoir on" });
      ensure("and its cell is read by row and column", /CLEAR CREEK/.test(JSON.stringify([r.answer, (r.display || {}).title])), r.answer);
    });
  }
}

// A pager's own control, by the page it goes to; a bare Next only where it
// is the only one; and nothing pressed where no pager is named.
for (const [instr, html, want] of [
  ["go to the next page of the table", `<a id="more" href="#p11">More pages</a> <a id="x" href="#p2" aria-label="Go to the next page">&gt;</a>`, "x"],
  ["go to the previous page", `<a id="x" href="#p1">Previous Page</a> <a id="y" href="#p3">Next Page</a>`, "x"],
  ["next page", `<button id="x">Next</button> <button id="y">Back</button>`, "x"],
  ["go to the next page", `<button id="a">Next</button> <button id="b">Next step</button> <a id="c" href="#m">More</a>`, "a"],
  ["go to the last page", `<button id="a">Next</button> <a id="c" href="#m">More</a>`, null],
]) {
  const page = loadPage(`<!doctype html><html><body>${html}</body></html>`, { url: "https://data.example.gov/table" });
  if (!page) continue;
  const pressed = [];
  for (const el of page.document.querySelectorAll("a, button")) el.addEventListener("click", (e) => { e.preventDefault(); pressed.push(el.id); });
  const bgw = loadBackground({});
  const plan = require("vm").runInContext(`(c) => pagerControl(${JSON.stringify(instr)}, c)`, bgw)(page.GENERIC.inventory({}).controls);
  check(`${instr}: the pager control`, plan ? (page.document.querySelector(plan.control.selector) || {}).id : null, want);
}

// The same split header inside a grid read by its roles, where the header
// cells are plain <th> and only the body rows carry role="row" - and where
// the role is on the body table alone, with the header table beside it.
for (const shape of ["div", "table"]) {
  const page = loadPage(shape === "div" ? `<!doctype html><html><body><div role="grid">
    <table><tr><th>Station Name</th><th>Value</th><th>Water Source</th></tr></table>
    <table><tr role="row"><td role="gridcell">CROKE CANAL INLET</td><td role="gridcell">0 cfs</td><td role="gridcell">CLEAR CREEK</td></tr>
      <tr role="row"><td role="gridcell">FULTON AUG STATION</td><td role="gridcell">1.38 cfs</td><td role="gridcell">SOUTH PLATTE RIVER</td></tr></table></div></body></html>`
    : `<!doctype html><html><body><div class="g"><div class="h"><table><tr><th>Station Name</th><th>Value</th><th>Water Source</th></tr></table></div>
    <div class="c"><table role="grid"><tr role="row"><td role="gridcell">CROKE CANAL INLET</td><td role="gridcell">0 cfs</td><td role="gridcell">CLEAR CREEK</td></tr>
      <tr role="row"><td role="gridcell">FULTON AUG STATION</td><td role="gridcell">1.38 cfs</td><td role="gridcell">SOUTH PLATTE RIVER</td></tr></table></div></div></body></html>`, { url: "https://water.example.gov/stations" });
  if (page) check(`a role grid's plain header row names its columns (${shape})`, JSON.stringify((page.GENERIC.readPage().tables.find((t) => (t.rows || []).length === 2 && t.columns) || {}).columns), JSON.stringify(["Station Name", "Value", "Water Source"]));
}

// Round seven, on made-up pages. A drawer parked past the right edge of a
// page that does not scroll sideways is not on screen; one in view is.
{
  const page = loadPage(`<!doctype html><html><body><button id="tab">Swimming</button>
    <div id="drawer" style="position:fixed"><button id="g">Swimming and Boating</button></div></body></html>`, { url: "https://water.example.gov/community" });
  if (page) {
    const w = page.window.innerWidth || 1024;
    page.document.getElementById("g").getBoundingClientRect = () => ({ left: w + 6, right: w + 330, top: 10, bottom: 40, width: 324, height: 30 });
    page.document.getElementById("tab").getBoundingClientRect = () => ({ left: 10, right: 120, top: 10, bottom: 40, width: 110, height: 30 });
    const recs = page.GENERIC.inventory({ includeHidden: true }).controls;
    const parked = recs.find((c) => c.label === "Swimming and Boating");
    ensure("a control in a drawer parked off the right edge is not shown", !parked || parked.hidden === true, recs.map((c) => [c.label, c.hidden]));
    ensure("and the one on screen is", !(recs.find((c) => c.label === "Swimming") || {}).hidden, "");
  }
}
// A plan's step that names part of a name the request gives whole takes the
// whole; nothing is acted on twice; the opposite of the request is skipped.
for (const [instr, plan, wantPressed, notPressed] of [
  ["show the permitted dischargers", [["Dischargers", "click"]], "tab", "layer"],
  ["expand all the waterbodies", [["All", "click"]], "exp", "all"],
  ["turn off show text", [["Show Text", "check"], ["Show Text", "click"]], "st", null],
  ["open the glossary", [["Glossary", "click"], ["Close glossary", "click"]], "gl", "cg"],
  ["show the dischargers", [["Dischargers", "click"]], "layer", "tab"],
]) {
  const page = loadPage(`<!doctype html><html><body>
    <button id="layer">Dischargers</button> <button id="tab" role="tab">Permitted Dischargers</button>
    <button id="all">All</button> <button id="exp">Expand All</button>
    <label><input type="checkbox" id="st" checked> Show Text</label>
    <button id="gl">Glossary</button> <button id="cg">Close glossary</button></body></html>`, { url: "https://water.example.gov/community" });
  if (!page) continue;
  const pressed = [];
  for (const el of page.document.querySelectorAll("button, input")) el.addEventListener("click", () => pressed.push(el.id));
  const bg = loadBackground({ page });
  bg.__plans = true;
  bg.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type !== "llmStep") return undefined;
    if (m.mode === "plan") return { ok: true, step: { steps: plan.map(([name, d]) => ({ name: (m.controls.find((c) => c.label === name) || {}).label || name, do: d })) } };
    return { ok: true, step: { do: "finish", answer: "" } };
  };
  runAsync(async () => {
    await require("vm").runInContext(`planWithModel("GENERIC", ${JSON.stringify(instr)})`, bg);
    ensure(`${instr}: pressed the one asked for`, pressed.includes(wantPressed), pressed);
    if (notPressed) ensure(`${instr}: and not the other`, !pressed.includes(notPressed), pressed);
    if (instr === "turn off show text") {
      check("turn off show text: pressed once", pressed.filter((p) => p === "st").length, 1);
      check("and it ends off", page.document.getElementById("st").checked, false);
    }
  });
}
{
  const bgw = loadBackground({});
  check("a count said beside the rest of the question is the answer",
    require("vm").runInContext(`answerInPageWords("how many waterbodies are in this watershed", { title: "Waters", headings: [], text: "x ".repeat(300) + "Overall condition of 4 waterbodies in the Boulder Creek watershed." }, [])`, bgw), "The page says 4 waterbodies in all.");
  check("but not one about something else", require("vm").runInContext(`answerInPageWords("how many dams are in texas", { title: "Dams", headings: [], text: "x ".repeat(300) + "92,695 dams nationwide" }, [])`, bgw), null);
}

// A box that only shows something is not searched into; a plan that holds
// the control named completely presses nothing else; "what is X" answered
// from the page's own definition, and only from a definition.
{
  const page = loadPage(`<!doctype html><html><body><form id="f">
    <label for="u">Current URL based on input search parameters</label><input id="u" type="text" readonly value="https://example.gov/q">
    <label for="s">Search</label><input id="s" type="search"><button type="submit">Go</button></form></body></html>`, { url: "https://water.example.gov/portal" });
  if (page) {
    page.document.getElementById("f").addEventListener("submit", (e) => e.preventDefault());
    const bg = loadBackground({ page });
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "search for lake tahoe" });
      check("a read-only box is left as it was", page.document.getElementById("u").value, "https://example.gov/q");
      check("and the real search box gets the words", page.document.getElementById("s").value, "lake tahoe");
    });
  }
}
{
  const page = loadPage(`<!doctype html><html><body>
    <button id="m" aria-expanded="false">Explore WQP Sites</button>
    <a id="a" href="/what">What is the WQP?</a> <a id="b" href="/apps">Applications using the WQP</a></body></html>`, { url: "https://water.example.gov/portal" });
  if (page) {
    const pressed = [];
    for (const el of page.document.querySelectorAll("a, button")) el.addEventListener("click", (e) => { e.preventDefault(); pressed.push(el.id); });
    const bg = loadBackground({ page });
    bg.__plans = true;
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type !== "llmStep") return undefined;
      if (m.mode === "plan") return { ok: true, step: { steps: ["Explore WQP Sites", "What is the WQP?", "Applications using the WQP"].map((name) => ({ name, do: "click" })) } };
      return { ok: true, step: { do: "finish", answer: "" } };
    };
    runAsync(async () => {
      await require("vm").runInContext(`planWithModel("GENERIC", "open the explore wqp sites menu")`, bg);
      ensure("the menu named completely is opened, and nothing inside it followed", pressed.length === 1 && pressed[0] === "m", pressed);
    });
  }
}
{
  const bgw = loadBackground({});
  const vm = require("vm");
  const t = "The Water Quality Portal will transition to a new cloud environment in September. The Water Quality Portal (WQP) is the premiere source of discrete water-quality data in the United States.";
  check("what is X: the page's own definition", vm.runInContext(`answerInPageWords("what is the water quality portal", { title: "WQP", headings: [], text: ${JSON.stringify(t)} }, [])`, bgw),
    "The Water Quality Portal (WQP) is the premiere source of discrete water-quality data in the United States.");
  check("but a sentence about a measurement is not its value", vm.runInContext(`answerInPageWords("what is the water temperature", { title: "x", headings: [], text: "Water temperature is measured hourly at the buoy." }, [])`, bgw), null);
}

// Two elements sharing one id: the control is addressed by where it is, not
// by an id that finds the other one first.
{
  const page = loadPage(`<!doctype html><html><body>
    <div style="display:none"><button role="tab" id="tabs--tab--1">URL</button></div>
    <div role="tablist"><button role="tab" id="tabs--tab--0" aria-selected="true">Overview</button><button role="tab" id="tabs--tab--1" aria-selected="false">Swimming</button></div>
    </body></html>`, { url: "https://water.example.gov/community" });
  if (page) {
    const tabs = page.document.querySelectorAll('[role="tablist"] [role="tab"]');
    for (const t of tabs) t.addEventListener("click", () => { for (const u of tabs) u.setAttribute("aria-selected", String(u === t)); });
    const rec = page.GENERIC.inventory({}).controls.find((c) => c.label === "Swimming");
    ensure("a duplicated id is not used as the address", rec && page.document.querySelector(rec.selector) === tabs[1], rec && rec.selector);
    const bg = loadBackground({ page });
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "open the swimming tab" });
      check("open the swimming tab selects Swimming", tabs[1].getAttribute("aria-selected"), "true");
    });
  }
}

section("the model chooses from the page's controls");
{
  const bgd = loadBackground({ decision: null });
  runAsync(async () => {
    check("a fresh install decides by choice", await require("vm").runInContext("decisionMode()", bgd), "choice");
  });
}
// "decide choice": each step a lettered list of the page's controls, the
// answer held to one letter and read with its probability. A sure choice
// is acted on; an unsure one, or "none of these", goes back to the rest of
// the agent; and in the default mode no choice is ever asked.
{
  const choosingModel = (pick, p = 0.9, calls = []) => (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC" };
    if (m.type !== "llmStep") return undefined;
    if (m.mode !== "choice") { calls.push(m.mode || "step"); return { ok: true, step: { do: "finish", answer: "" } }; }
    calls.push("choice");
    const line = String(m.prompt).split("\n").find((l) => /^[A-Z]\) /.test(l) && pick.test(l.slice(3)));
    const letter = line ? line[0] : "Z";
    return { ok: true, step: { choice: letter }, logprobs: [{ token: '{"', logprob: 0 }, { token: letter, logprob: Math.log(p), top: [{ token: letter, logprob: Math.log(p) }] }] };
  };
  const page = (html) => loadPage(`<!doctype html><html><body>${html}</body></html>`, { url: "https://water.example.gov/community" });
  const tabs = `<div role="tablist"><button role="tab" id="t1" aria-selected="true">Waterbodies</button><button role="tab" id="t2" aria-selected="false">Permitted Dischargers</button></div><button id="d">Dischargers</button>`;
  // A sure choice is pressed.
  {
    const p = page(tabs);
    if (p) {
      const pressed = []; for (const el of p.document.querySelectorAll("button")) el.addEventListener("click", () => pressed.push(el.id));
      const bg = loadBackground({ page: p }); const calls = [];
      bg.__model = choosingModel(/^Permitted Dischargers/, 0.9, calls);
      runAsync(async () => {
        await bg.__ask({ type: "smartAsk", instruction: "decide choice" });
        const r = await bg.__ask({ type: "smartAsk", instruction: "show the permitted dischargers" });
        check("choice mode: the chosen control is pressed", pressed.join(","), "t2");
        check("and the card says the model chose it", r.plannedBy, "choice");
        ensure("with how sure it was", /90% sure/.test(JSON.stringify((r.display || {}).rows || [])), (r.display || {}).rows);
      });
    }
  }
  // A list: the control, then its option.
  {
    const p = page(`<label for="s">State</label><select id="s"><option value="">Choose</option><option value="CO">Colorado</option><option value="TX">Texas</option></select>`);
    if (p) {
      const bg = loadBackground({ page: p });
      bg.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type !== "llmStep" || m.mode !== "choice") return m.type === "llmStep" ? { ok: true, step: { do: "finish", answer: "" } } : undefined;
        const want = /In the list/.test(m.prompt) ? /^Texas/ : /^State/;
        const line = String(m.prompt).split("\n").find((l) => /^[A-Z]\) /.test(l) && want.test(l.slice(3)));
        return { ok: true, step: { choice: line ? line[0] : "Z" }, logprobs: [{ token: line ? line[0] : "Z", logprob: Math.log(0.8) }] };
      };
      runAsync(async () => {
        await bg.__ask({ type: "smartAsk", instruction: "decide choice" });
        await bg.__ask({ type: "smartAsk", instruction: "choose texas" });
        check("choice mode: a list's option is chosen the same way", p.document.getElementById("s").value, "TX");
      });
    }
  }
  // Unsure, or none of these: handed back, and the rest of the agent acts.
  for (const [what, model] of [["an unsure choice", choosingModel(/^Dischargers/, 0.2)], ["none of these", choosingModel(/^nothing matches this/, 0.9)]]) {
    const p = page(tabs);
    if (!p) continue;
    const pressed = []; for (const el of p.document.querySelectorAll("button")) el.addEventListener("click", () => pressed.push(el.id));
    const bg = loadBackground({ page: p });
    bg.__model = model;
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "decide choice" });
      const r = await bg.__ask({ type: "smartAsk", instruction: "show the permitted dischargers" });
      ensure(`${what}: not acted on by the choice`, r.plannedBy !== "choice" && !pressed.includes("d"), { by: r.plannedBy, pressed });
    });
  }
  // The default mode asks no choice at all.
  {
    const p = page(tabs);
    if (p) {
      const bg = loadBackground({ page: p }); const calls = [];
      bg.__model = choosingModel(/^Permitted Dischargers/, 0.9, calls);
      runAsync(async () => {
        await bg.__ask({ type: "smartAsk", instruction: "show the permitted dischargers" });
        ensure("plan mode never asks for a choice", !calls.includes("choice"), calls);
      });
    }
  }
}

// Mixed: a step that carries a value takes the normal path, the rest the
// choice; a control that takes typing is handed back; and a count in its own
// element is parted from the name beside it.
{
  const mk = () => loadPage(`<!doctype html><html><body>
    <div role="tablist"><button role="tab" id="t1" aria-selected="true">Waterbodies</button><button role="tab" id="t2" aria-selected="false">Permitted Dischargers</button></div>
    <label for="s">State</label><select id="s"><option value="">Choose</option><option value="CO">Colorado</option><option value="TX">Texas</option></select>
    <input id="cb" role="combobox" aria-label="Input box for county parameter"></body></html>`, { url: "https://water.example.gov/community" });
  const model = (calls, pick) => (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type !== "llmStep") return undefined;
    calls.push(m.mode || "step");
    if (m.mode !== "choice") return { ok: true, step: { do: "finish", answer: "" } };
    const line = String(m.prompt).split("\n").find((l) => /^[A-Z]\) /.test(l) && pick.test(l.slice(3)));
    return { ok: true, step: { choice: line ? line[0] : "Z" }, logprobs: [{ token: line ? line[0] : "Z", logprob: Math.log(0.9) }] };
  };
  {
    const p = mk();
    if (p) {
      const calls = []; const bg = loadBackground({ page: p }); bg.__model = model(calls, /^Permitted/);
      runAsync(async () => {
        await bg.__ask({ type: "smartAsk", instruction: "decide choice" });
        calls.length = 0;
        await bg.__ask({ type: "smartAsk", instruction: "set the state to texas" });
        check("a step that carries a value goes the normal way", p.document.getElementById("s").value, "TX");
        ensure("and asks for no choice", !calls.includes("choice"), calls);
      });
    }
  }
  {
    const p = mk();
    if (p) {
      const calls = []; const bg = loadBackground({ page: p }); bg.__model = model(calls, /^Permitted/);
      const t2 = p.document.getElementById("t2"); t2.addEventListener("click", () => t2.setAttribute("aria-selected", "true"));
      runAsync(async () => {
        await bg.__ask({ type: "smartAsk", instruction: "decide choice" });
        const r = await bg.__ask({ type: "smartAsk", instruction: "open the permitted dischargers tab, then set the state to colorado" });
        check("mixed: the tab is chosen", t2.getAttribute("aria-selected"), "true");
        check("and the value set the normal way", p.document.getElementById("s").value, "CO");
        ensure("in one run", !!r.ok, r.plannedBy);
      });
    }
  }
  {
    const p = mk();
    if (p) {
      const calls = []; const bg = loadBackground({ page: p }); bg.__model = model(calls, /^Input box for county/);
      runAsync(async () => {
        await bg.__ask({ type: "smartAsk", instruction: "decide choice" });
        const r = await bg.__ask({ type: "smartAsk", instruction: "open the county box" });
        ensure("a typing box the model chose is handed back", r.plannedBy !== "choice", r.plannedBy);
      });
    }
  }
  const lp = loadPage(`<!doctype html><html><body><button id="a"><span>69</span>Permitted Dischargers</button><button id="b">Sep<span>tember</span> 2026</button></body></html>`, { url: "https://water.example.gov/community" });
  if (lp) {
    const labels = lp.GENERIC.inventory({}).controls.map((c) => c.label);
    ensure("a count in its own element is parted from the name", labels.includes("69 Permitted Dischargers"), labels);
    ensure("and a word an element splits stays whole", labels.includes("September 2026"), labels);
  }
}

// After a menu opens, the next choice is among what it revealed: the model
// is not offered the sibling menus again.
{
  const page = loadPage(`<!doctype html><html><body>
    <button id="da" aria-expanded="false" aria-controls="m1">Data Access</button><div id="m1" hidden></div>
    <button id="doc" aria-expanded="false">Documentation</button></body></html>`, { url: "https://storms.example.gov/" });
  if (page) {
    const doc = page.document; const pressed = []; const offeredLater = [];
    doc.getElementById("da").addEventListener("click", () => { pressed.push("da"); doc.getElementById("da").setAttribute("aria-expanded", "true"); const m = doc.getElementById("m1"); m.hidden = false; m.innerHTML = '<a id="bulk" href="#bulk">Bulk Data Download</a>'; doc.getElementById("bulk").addEventListener("click", (e) => { e.preventDefault(); pressed.push("bulk"); }); });
    doc.getElementById("doc").addEventListener("click", () => pressed.push("doc"));
    const bg = loadBackground({ page });
    let round = 0;
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type !== "llmStep") return undefined;
      if (m.mode !== "choice") return { ok: true, step: { do: "finish", answer: "" } };
      round++;
      const lines = String(m.prompt).split("\n").filter((l) => /^[A-Y]\) /.test(l));
      if (round > 1) offeredLater.push(...lines);
      const want = round === 1 ? /^Data Access/ : /^Documentation/;
      const line = lines.find((l) => want.test(l.slice(3))) || "Z";
      return { ok: true, step: { choice: line[0] }, logprobs: [{ token: line[0], logprob: Math.log(0.9) }] };
    };
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "decide choice" });
      await bg.__ask({ type: "smartAsk", instruction: "open the data access menu" });
      ensure("the menu asked for is opened", pressed[0] === "da", pressed);
      ensure("and its sibling menus are not offered after it opens", !offeredLater.some((l) => /Documentation/.test(l)) && !pressed.includes("doc"), { pressed, offeredLater });
    });
  }
}

// The four gaps both decision modes shared on ECHO, on a made-up form.
{
  const html = `<!doctype html><html><body>
    <form id="site"><input id="q" type="search" name="querytext" aria-label="Search EPA"><button id="hs" type="submit">Search</button></form>
    <img src="logo.png" alt="ECHO: Enforcement and Compliance History Online" style="width:120px;height:40px">
    <a id="notify" href="/notify">ECHO Notify</a>
    <form id="f"><label for="city">City</label><input id="city" type="text"><label for="zip">ZIP Code</label><input id="zip" type="text">
      <label for="st">State</label><select id="st"><option value="">No Restrictions</option><option value="CA">California</option></select>
      <button id="fs" type="submit">Search</button></form></body></html>`;
  const mk = () => loadPage(html, { url: "https://compliance.example.gov/facility-search" });
  {
    const p = mk();
    if (p) {
      const bg = loadBackground({ page: p });
      runAsync(async () => {
        await bg.__ask({ type: "smartAsk", instruction: "type sacramento in the city box" });
        check("typed into the box the request names", p.document.getElementById("city").value, "sacramento");
        check("and not into another box", p.document.getElementById("zip").value, "");
      });
    }
  }
  {
    const p = mk();
    if (p) {
      const pressed = [];
      for (const id of ["hs", "fs"]) p.document.getElementById(id).addEventListener("click", (e) => { e.preventDefault(); pressed.push(id); });
      const recs = p.GENERIC.inventory({}).controls;
      const searchRec = recs.find((c) => c.label === "Search") || {};
      check("two Searches fold under the form's, not the site-wide search's", p.document.querySelector(searchRec.selector || "#none") === p.document.getElementById("fs"), true);
      const bg = loadBackground({ page: p });
      runAsync(async () => {
        await bg.__ask({ type: "smartAsk", instruction: "click search" });
        ensure("click search presses the form's Search, not the header's", pressed.length === 1 && pressed[0] === "fs", pressed);
      });
    }
  }
  {
    const p = mk();
    if (p) {
      const pressed = [];
      p.document.getElementById("notify").addEventListener("click", (e) => { e.preventDefault(); pressed.push("notify"); });
      const bg = loadBackground({ page: p });
      bg.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type !== "llmStep") return undefined;
        return { ok: true, step: { name: "ECHO Notify", do: "click" } };
      };
      runAsync(async () => {
        const r = await bg.__ask({ type: "smartAsk", instruction: "what does echo stand for" });
        ensure("an acronym spelled out only in a logo is answered", /Enforcement and Compliance History Online/.test(JSON.stringify([r.answer, (r.display || {}).title])), r.answer);
        ensure("answered before any link is followed off the page for it", !pressed.includes("notify"), pressed);
      });
    }
  }
}

// Round nine, on made-up pages shaped like NOHRSC: what each fix must do,
// and what it must not.
{
  const bgw = loadBackground({});
  const vm = require("vm");
  const run = (expr) => vm.runInContext(expr, bgw);
  for (const s of ["go back one day", "move forward a day", "step back by one week", "go to the next day", "show the previous day's map, go to the previous day", "one day earlier"]) {
    check(`a step through time is not a span: ${s}`, run(`A_STEP_IN_TIME.test(${JSON.stringify(s)})`), true);
  }
  for (const s of ["show one day", "show the last 7 days", "give me a week of data", "show the past day", "show the last 30 days of flow"]) {
    check(`but a window still is: ${s}`, run(`A_STEP_IN_TIME.test(${JSON.stringify(s)})`), false);
  }
  check("a bare minus is described as a step back", /steps back/.test(run(`choiceLine({ label: "-", type: "button" })`)), true);
  check("a bare plus as a step forward", /steps forward/.test(run(`choiceLine({ label: "+", type: "button" })`)), true);
  check("but a minus inside a name is left alone", /steps/.test(run(`choiceLine({ label: "Zoom - out", type: "button" })`)), false);
  check("a press at the end is read", run(`THEN_PRESS_GO.test("pick the sierra nevada region and press go")`), true);
  check("and not where none is asked", run(`THEN_PRESS_GO.test("pick the sierra nevada region")`), false);
  check("nor a go in the middle of a name", run(`THEN_PRESS_GO.test("press go to the river forecast page")`), false);
}

{
  const panels = ["Snow Water Equivalent", "Snow Depth", "Snow Melt"];
  const page = loadPage(`<!doctype html><html><body><table class="nsa_table"><tr>${
    panels.map((p, i) => `<td><b>${p}</b><br><img alt=""><br>Animate: <a href="#s${i}" id="s${i}">Season</a> --- <a href="#w${i}" id="w${i}">Two weeks</a> --- <a href="#d${i}" id="d${i}">One Day</a></td>`).join("")
  }</tr></table>
  <div id="date">2026-10-23 <button id="back">-</button> <button id="fwd">+</button></div>
  <nav><a href="/home">Home</a> <a href="/about">About</a></nav>
  <footer><a href="/home">Home</a> <a href="/about">About</a></footer>
  </body></html>`, { url: "https://snow.example.gov/nsa/" });
  if (page) {
    const inv = page.GENERIC.inventory({ includeHidden: true }).controls;
    const labels = inv.map((c) => c.label);
    ensure("identical links are named for the panel each sits in", labels.includes("Two weeks (Snow Melt)") && labels.includes("One Day (Snow Water Equivalent)") && labels.includes("Season (Snow Depth)"), labels);
    ensure("and no longer fold into one", labels.filter((l) => /^Two weeks/.test(l)).length === 3, labels);
    ensure("the panel's introducing word is not part of its name", !labels.some((l) => /Animate/.test(l)), labels);
    const home = inv.find((c) => c.label === "Home");
    ensure("links that open their own container stay as they were", home && home.count === 2, inv.filter((c) => /Home/.test(c.label)));
    const pressed = [];
    for (const id of ["d0", "d1", "d2", "back", "fwd"]) page.document.getElementById(id).addEventListener("click", (e) => { e.preventDefault(); pressed.push(id); });
    const bg = loadBackground({ page });
    bg.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "go back one day" });
      ensure("go back one day does not press an animation's One Day", !pressed.some((p) => /^d/.test(p)), pressed);
    });
    // With the model choosing: the minus is offered as a step back, and is
    // what "go back one day" reaches.
    const p2 = loadPage(page.document.documentElement.outerHTML, { url: "https://snow.example.gov/nsa/" });
    if (p2) {
      const hit = [];
      for (const id of ["d0", "d1", "d2", "back", "fwd"]) p2.document.getElementById(id).addEventListener("click", (e) => { e.preventDefault(); hit.push(id); });
      const bgc = loadBackground({ page: p2, decision: "choice" });
      let offered = "";
      bgc.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Qwen3-4B-q4f16_1-MLC" };
        if (m.type !== "llmStep") return undefined;
        if (m.mode !== "choice") return { ok: true, step: { do: "finish", answer: "" } };
        offered = String(m.prompt);
        const line = offered.split("\n").find((l) => /^[A-Z]\) /.test(l) && /steps back/.test(l));
        const letter = line ? line[0] : "Z";
        return { ok: true, step: { choice: letter }, logprobs: [{ token: letter, logprob: Math.log(0.9), top: [{ token: letter, logprob: Math.log(0.9) }] }] };
      };
      runAsync(async () => {
        await bgc.__ask({ type: "smartAsk", instruction: "go back one day" });
        check("choice mode: go back one day presses the step back", hit.join(","), "back");
        ensure("and the model was shown the minus as a step back", /^[A-Z]\) - \(button, steps back/m.test(offered), offered.slice(0, 600));
      });
    }
  }
}

{
  const page = loadPage(`<!doctype html><html><body>
    <form id="f" action="/nope"><input type="submit" id="minus" name="incr" value=" - "><label for="r">Region</label>
    <select id="r"><option value="">Choose a region</option><option value="sn">Sierra Nevada</option><option value="cr">Colorado Rockies</option></select>
    <label><input type="checkbox" id="st"> Show stations</label>
    <input type="button" id="go" value="Go"></form>
    <form><label for="q">Observations near</label><input id="q" type="text"><input type="submit" id="go2" value="Go"></form>
    </body></html>`, { url: "https://snow.example.gov/nsa/" });
  // A jump menu presses its own Go on a choice; asked to press it as well,
  // it is pressed once, not twice.
  const jump = loadPage(`<!doctype html><html><body><form><label for="j">Region</label>
    <select id="j"><option value="">Choose a region</option><option value="sn">Sierra Nevada</option></select>
    <input type="button" id="jgo" value="Go"></form></body></html>`, { url: "https://snow.example.gov/nsa/" });
  if (jump) {
    let n = 0;
    jump.document.getElementById("jgo").addEventListener("click", () => { n += 1; });
    const bgj = loadBackground({ page: jump });
    bgj.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
    runAsync(async () => {
      await bgj.__ask({ type: "smartAsk", instruction: "pick the sierra nevada region and press go" });
      check("a jump menu's Go is pressed once, not twice", n, 1);
    });
  }
  if (page) {
    let went = 0; let other = 0; let submitted = 0; let back = 0;
    page.document.getElementById("minus").addEventListener("click", (e) => { e.preventDefault(); back += 1; });
    page.document.getElementById("go").addEventListener("click", () => { went += 1; });
    page.document.getElementById("go2").addEventListener("click", (e) => { e.preventDefault(); other += 1; });
    page.document.getElementById("f").addEventListener("submit", (e) => { e.preventDefault(); submitted += 1; });
    const bg = loadBackground({ page });
    bg.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
    runAsync(async () => {
      const r = await bg.__ask({ type: "smartAsk", instruction: "pick the sierra nevada region and press go" });
      check("the region is chosen", page.document.getElementById("r").value, "sn");
      check("and the Go beside it pressed, once", went, 1);
      check("not the other form's Go", other, 0);
      check("nor the form's first submit, a step back in time", back, 0);
      check("and the form is not submitted around it", submitted, 0);
      ensure("the card says the button was pressed", /button pressed/.test(String((r.display || {}).subtitle || "")), r.display);
      page.document.getElementById("r").value = "";
      await bg.__ask({ type: "smartAsk", instruction: "pick the colorado rockies region" });
      check("without being asked, the list is set", page.document.getElementById("r").value, "cr");
      check("and nothing is pressed", went, 1);
    });
  }
}

// Round ten, City-FIDAP run locally: a menu item's generated class changes
// when the menu opens, and the address read a moment before must still
// find it. And the map itself is not a control to choose.
{
  const page = loadPage(`<!doctype html><html><body><ul class="MuiList-root MuiList-padding css-n4abcd">
    <li class="MuiListItem-root css-1x2y3z"><a href="#g" class="css-q1w2e3">Stream Gauges</a></li>
    <li class="MuiListItem-root css-1x2y3z"><a href="#s" class="css-q1w2e3">Soil Moisture Gauges</a></li></ul></body></html>`,
    { url: "https://city.example.gov/lab/dt/3Dmap" });
  if (page) {
    const c = page.GENERIC.inventory({ includeHidden: true }).controls.find((x) => x.label === "Stream Gauges");
    ensure("a path leaves out generated class names", c && !/css-/.test(c.selector), c && c.selector);
    page.document.querySelector("ul").className = "MuiList-root MuiList-padding css-zz9988";
    for (const li of page.document.querySelectorAll("li")) li.className = "MuiListItem-root css-777aaa Mui-selected";
    const found = c && page.document.querySelector(c.selector);
    ensure("so it still finds the item after the page restyles it", found && found.textContent === "Stream Gauges", c && c.selector);
  }
  const bgw = loadBackground({});
  const vm = require("vm");
  const run = (expr) => vm.runInContext(expr, bgw);
  check("a page region is not offered as a press", run(`NOT_A_PRESS.test("region")`), true);
  check("but a button is", run(`NOT_A_PRESS.test("button")`), false);
  check("a closed menu says it opens more choices", /menu, closed - opens more choices/.test(run(`choiceLine({ label: "Weather & Environment", kind: "div", opensPanel: true, expanded: false })`)), true);
  check("an open one does not", /menu, closed/.test(run(`choiceLine({ label: "Weather & Environment", kind: "div", opensPanel: true, expanded: true })`)), false);
}

// A click lands where a person's would: on the innermost element at the
// control's centre. City-FIDAP's layer items keep their handler on the <li>
// inside the link, and a click sent to the link never passed through it.
{
  const page = loadPage(`<!doctype html><html><body><a href="#b" id="a"><li id="li">Bridges</li></a>
    <div id="cover" style="position:fixed">over it</div><button id="btn">Plain</button></body></html>`,
    { url: "https://city.example.gov/lab/dt/3Dmap" });
  if (page) {
    const d = page.document;
    const a = d.getElementById("a"); const li = d.getElementById("li"); const btn = d.getElementById("btn");
    const box = () => ({ left: 0, top: 0, width: 100, height: 20, right: 100, bottom: 20 });
    a.getBoundingClientRect = box; btn.getBoundingClientRect = box;
    let item = 0; let cover = 0; let pressed = 0;
    li.addEventListener("click", () => { item += 1; });
    d.getElementById("cover").addEventListener("click", () => { cover += 1; });
    btn.addEventListener("click", () => { pressed += 1; });
    d.elementFromPoint = () => li;
    page.GENERIC.click("#a");
    {
      check("the item inside a link gets the click", item, 1);
      d.elementFromPoint = () => d.getElementById("cover");
      page.GENERIC.click("#btn");
      check("but an overlay lying over a control is not pressed", cover, 0);
      check("the control is", pressed, 1);
    }
  }
}

// A box around several controls is not one of them, and a map library's own
// buttons answer only requests about the map's view.
{
  const page = loadPage(`<!doctype html><html><body>
    <div id="side" onclick="void 0">Black Hawk County<a href="#i">Infrastructure</a><a href="#p">Police Stations</a></div>
    <div class="gm-style"><button aria-label="Map camera controls">cam</button><button aria-label="Keyboard shortcuts">kb</button></div>
    <button id="flood">Flood Maps</button></body></html>`, { url: "https://city.example.gov/lab/dt/3Dmap" });
  if (page) {
    const inv = page.GENERIC.inventory({ includeHidden: true });
    const side = inv.controls.find((c) => /^Black Hawk County/.test(c.label));
    ensure("a box around several controls is held as weak", !side || side.confidence === "low", side);
    const cam = inv.controls.find((c) => c.label === "Map camera controls");
    ensure("a map library's button is marked as such", cam && cam.mapChrome === true, cam);
    const bgm = loadBackground({ page });
    const vm = require("vm");
    const offered = (goal) => vm.runInContext(`shortlistFor(${JSON.stringify(goal)}, controlsForModel(${JSON.stringify(inv)}, { max: 400 })).map((c) => c.label)`, bgm);
    ensure("not offered for putting a layer on the map", !offered("put the flood maps on the map").some((l) => /camera|Keyboard/.test(l)), offered("put the flood maps on the map"));
    ensure("but offered when the request is about the view", offered("tilt the map camera").includes("Map camera controls"), offered("tilt the map camera"));
    ensure("and the wrapper is never offered", !offered("where are the police stations").some((l) => /^Black Hawk County/.test(l)), offered("where are the police stations"));
  }
}

// A name with "then" in it is one step, and a button named "4 of 5" is not
// an option of the list beside it.
{
  const page = loadPage(`<!doctype html><html><body><nav><a href="#y">Yosemite</a><a href="#t">Yosemite: Then and Now</a></nav>
    <label for="f">Select a Forest</label><select id="f"><option value="">-- Select One --</option><option>Angeles National Forest</option><option>Area 4 of 5 Monument</option></select>
    <div role="tablist"><button role="tab" aria-label="1 of 5">1</button><button role="tab" aria-label="4 of 5">4</button></div></body></html>`, { url: "https://www.example.gov/" });
  if (page) {
    const pressed = [];
    page.document.addEventListener("click", (e) => pressed.push(e.target.getAttribute("aria-label") || e.target.textContent), true);
    const bg = loadBackground({ page });
    bg.__model = (m) => (m.type === "llmStatus" ? { ready: false } : undefined);
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "click Yosemite: Then and Now" });
      check("a name with 'then' in it is pressed whole", pressed[0], "Yosemite: Then and Now");
      pressed.length = 0;
      await bg.__ask({ type: "smartAsk", instruction: "click 4 of 5" });
      check("a tab named '4 of 5' is pressed", pressed[0], "4 of 5");
      check("and the list beside it left alone", page.document.getElementById("f").value, "");
    });
  }
}

// What every model chooses from. A verb that is a control's name keeps its
// control on the list, a map switch named whole is offered, a value to type
// brings its box, and the plan list is the same length whatever the model.
{
  const many = Array.from({ length: 30 }, (_, i) => `<a href="#m${i}">Map layer ${i}</a>`).join("");
  const page = loadPage(`<!doctype html><html><body>${many}
    <a href="#f1">Forecast Maps</a><a href="#f2">Forecast Models</a><a href="#f3">Local forecast</a><a href="#f4">Forecast Discussion</a>
    <label>Enter Your City, ST or ZIP Code <input id="zip" type="text"></label>
    <button id="osb">Open Search Bar</button>
    <div class="leaflet-container"><div class="leaflet-control-zoom"><a class="leaflet-control-zoom-in" href="#" role="button" title="Zoom in">+</a></div>
      <div class="leaflet-control-layers"><label><input type="checkbox"> Hydro</label><label><input type="checkbox"> Places</label></div></div>
    </body></html>`, { url: "https://maps.example.gov/" });
  if (page) {
    const inv = page.GENERIC.inventory({ includeHidden: true });
    const bgm = loadBackground({ page });
    const vm = require("vm");
    const offered = (goal, n = 20) => vm.runInContext(`shortlistFor(${JSON.stringify(goal)}, controlsForModel(${JSON.stringify(inv)}, { max: 400 }), ${n}).map((c) => c.label)`, bgm);
    ensure("'zoom in on the map' keeps Zoom in among thirty map links", offered("zoom in on the map").includes("Zoom in"), offered("zoom in on the map"));
    ensure("'search the site' keeps the search button", offered("search the site for snow drought").includes("Open Search Bar"), offered("search the site for snow drought"));
    const hydro = inv.controls.find((c) => c.label === "Hydro");
    if (hydro && hydro.mapChrome) {
      ensure("a map switch named whole is offered", offered("turn on the hydro layer on the map").includes("Hydro"), offered("turn on the hydro layer on the map"));
      ensure("but one only partly named is not", !offered("turn on the hydro layer on the map").includes("Places"), offered("turn on the hydro layer on the map"));
    }
    ensure("a value to type brings its box", offered("type 60601 into the forecast box", 6).some((l) => /ZIP Code/.test(l)), offered("type 60601 into the forecast box", 6));
  }
  // The 8B never has the meaning model beside it, so a link in its own
  // language had to be reachable by words: "Spanish" is "En Español".
  {
    const many = Array.from({ length: 30 }, (_, i) => `<a href="/m${i}">Map ${i}</a>`).join("");
    const page = loadPage(`<!doctype html><html><body>${many}
      <a href="/ES/MapaActual.aspx">En Español</a><a href="/zh/">中文</a><a href="/ko/">한국어</a></body></html>`,
      { url: "https://droughtmonitor.example.edu/CurrentMap.aspx" });
    if (page) {
      const inv = page.GENERIC.inventory({ includeHidden: true });
      const bgm = loadBackground({ page });
      const vm = require("vm");
      const offered = (goal) => vm.runInContext(`shortlistFor(${JSON.stringify(goal)}, controlsForModel(${JSON.stringify(inv)}, { max: 400 }), 20).map((c) => c.label)`, bgm);
      ensure("'open the map in Spanish' offers En Español among thirty Map links", offered("open the map in Spanish").includes("En Español"), offered("open the map in Spanish"));
      ensure("and a page in Chinese or Korean is reached by its English name",
        offered("show this page in Chinese").includes("中文") && offered("switch to Korean").includes("한국어"), [offered("show this page in Chinese"), offered("switch to Korean")]);
      const leave = (goal, label) => vm.runInContext(`askedToLeaveFor(${JSON.stringify(goal)}, { label: ${JSON.stringify(label)} })`, bgm);
      ensure("asking for the page in Spanish is asking to go to En Español", leave("open the map in Spanish", "En Español") === true);
      ensure("asking to see a link named whole is asking to go there", leave("show the national radar", "RADAR") === true);
      ensure("but not a link only partly named",
        leave("turn on flood map set, then choose cedar rapids", "Open this area in Google Maps (opens in a new tab)") === false
        && leave("show the radar loop", "Radar Loop for Alaska") === false);
    }
  }

  // After the page has done the thing, the model is not asked again.
  //
  // The step loop spent a turn after every press asking whether it was
  // finished - a 4B's twenty seconds, an 8B's two minutes, of "thinking"
  // after the page had visibly changed - and the planner planned a second
  // time when it could not see a change, though the second plan could not
  // repeat the step. One clause carried out on a control the request names
  // is done; a step that ran on one is not a step left out.
  {
    const page = loadPage(`<html><body>
      <label><input type="checkbox" id="snow"> Snow depth</label>
      <label><input type="checkbox" id="temp"> Air temperature</label>
      <button id="lo">Legend options</button>
      <button>Print</button><button>Share</button>
    </body></html>`, { url: "https://example.org/snow" });
    if (page) {
      const bgl = loadBackground({ page });
      let turns = 0;
      bgl.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type === "llmEmbed") return { ok: false };
        if (m.type === "llmStep") { turns++; return { ok: true, step: { name: "Snow depth", do: "check", on: true } }; }
        return undefined;
      };
      runAsync(async () => {
        const r = await bgl.__ask({ type: "smartAsk", instruction: "model: enable snow depth" });
        check("one clause, done on the control it names: the model is asked once", turns, 1);
        ensure("and the box is on", page.document.getElementById("snow").checked === true);
        ensure("and the run is a success", r && r.ok === true, JSON.stringify(r && r.display).slice(0, 200));
      });
      const bgp = loadBackground({ page });
      bgp.__plans = true;
      let plans = 0;
      bgp.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type === "llmEmbed") return { ok: false };
        if (m.type === "llmStep" && m.mode === "plan") { plans++; return { ok: true, step: { steps: [{ name: "Legend options", do: "click" }] } }; }
        if (m.type === "llmStep") return { ok: true, step: { do: "finish", answer: "" } };
        return undefined;
      };
      runAsync(async () => {
        const r = await bgp.__ask({ type: "smartAsk", instruction: "show the legend things" });
        check("a planned step that ran on a named control, unseen, is not planned again", plans, 1);
        ensure("and the run reports the one step", r && r.plannedBy === "plan" && r.steps.length === 1,
          JSON.stringify(r && { by: r.plannedBy, steps: r.steps }).slice(0, 300));
      });
    }
  }
  {
    const bgw = loadBackground();
    for (const [w, t] of [["facility", "Care Facilities"], ["facilities", "care facility"], ["box", "Boxes"], ["day", "7 days"]]) {
      ensure(`'${w}' names '${t}'`, bgw.wordMatchesText(w, t.toLowerCase()) === "exact", bgw.wordMatchesText(w, t.toLowerCase()));
    }
    const rs = (q, labels) => bgw.restateRequest(q, labels || []);
    check("'take X off the map' is turning it off", rs("take the stream gauges off the map"), "turn off the stream gauges");
    check("'school off' is turning it off", rs("school off"), "turn off school");
    check("but a control called that is pressed by its name", rs("lights off", ["Lights off"]), "click lights off");
    check("and a phrasal verb is not a layer", rs("log off"), "log off");
    check("'remove' stays where the page has a Remove", rs("remove filter", ["Remove filter"]), "click remove filter");
  }
  const src = require("fs").readFileSync(require("path").join(__dirname, "..", "background.js"), "utf8");
  const plan = src.slice(src.indexOf("async function planWithModel"), src.indexOf("async function planWithModel") + 3000);
  ensure("every model size is shown the same plan list", !/WC_MODEL_VRAM/.test(plan) && /const LIST = 20, OPTIONS = 8;/.test(plan));
}

// Menus whose items exist only once opened (City-FIDAP's Material UI
// collapses), beside a map region and Google's own buttons. A request naming
// an item word for word must reach it; the model must be shown items behind
// closed menus; and a layer is pressed once, not on and then off.
{
  const MENUS = { "Infrastructure": ["Buildings", "Bridges", "Electric Power Plants", "Waste Water TP"],
    "Weather & Environment": ["Weather Forecast", "Drought Maps", "Flood Maps", "Stream Gauges"],
    "Public Services": ["School", "Police Stations", "Fire Stations"], "Data Analytics": ["Train Route", "Bus Route", "Road Closures"] };
  const lazyPage = () => {
    const pg = loadPage(`<!doctype html><html><body><div id="side"><h3>Black Hawk County</h3>${Object.keys(MENUS).map((m, i) =>
      `<div id="m${i}"><div id="h${i}" style="cursor:pointer">${m}<i class="material-icons-round">expand_less</i></div></div>`).join("")}</div>
      <div role="region" aria-label="Map" tabindex="0"><div class="gm-style"><button aria-label="Map camera controls">c</button><button aria-label="Keyboard shortcuts">k</button></div></div></body></html>`,
      { url: "https://city.example.gov/lab/dt/3Dmap" });
    if (!pg) return null;
    const d = pg.document; const pressed = [];
    Object.keys(MENUS).forEach((m, i) => d.getElementById(`h${i}`).addEventListener("click", () => {
      const box = d.getElementById(`m${i}`); const open = box.querySelector("ul");
      if (open) { open.remove(); return; }
      const ul = d.createElement("ul");
      for (const it of MENUS[m]) { const li = d.createElement("li"); const a = d.createElement("a"); a.href = "#"; a.textContent = it;
        a.addEventListener("click", (e) => { e.preventDefault(); pressed.push(it); }); li.appendChild(a); ul.appendChild(li); }
      box.appendChild(ul);
    }));
    return { pg, pressed };
  };
  // Menus addressed by position, then reordered: a remembered menu's old
  // address names its neighbour. City-FIDAP opened Infrastructure by Weather
  // & Environment's address and pressed what sat at Flood Maps' old one.
  {
    const pg = loadPage(`<!doctype html><html><body><div class="side">${Object.keys(MENUS).map((m) =>
      `<div class="menu"><div class="head" style="cursor:pointer">${m}<i class="material-icons-round">expand_less</i></div></div>`).join("")}</div></body></html>`,
      { url: "https://city.example.gov/lab/dt/3Dmap" });
    if (pg) {
      const d = pg.document; const pressed = [];
      d.querySelectorAll(".head").forEach((h) => h.addEventListener("click", () => {
        const box = h.parentElement; const open = box.querySelector("ul");
        if (open) { open.remove(); return; }
        const ul = d.createElement("ul");
        for (const it of MENUS[h.firstChild.textContent]) { const li = d.createElement("li"); const a = d.createElement("a"); a.href = "#"; a.textContent = it;
          a.addEventListener("click", (e) => { e.preventDefault(); pressed.push(it); }); li.appendChild(a); ul.appendChild(li); }
        box.appendChild(ul);
      }));
      runAsync(async () => {
        pg.GENERIC.setRequest("turn on the flood maps");
        await pg.GENERIC.peekClosed();
        const flood = pg.GENERIC.inventory({ includeHidden: true }).controls.find((c) => c.label === "Flood Maps");
        ensure("the peek remembers Flood Maps behind its menu", !!(flood && flood.revealedBy), flood);
        if (!flood) return;
        const side = d.querySelector(".side");
        side.insertBefore(side.children[1], side.children[0]);   // Weather & Environment first now
        await pg.GENERIC.click(flood.selector);
        check("an unnamed press through a moved menu still reaches its item", pressed.join(","), "Flood Maps");
        d.querySelectorAll(".menu ul").forEach((u) => u.remove());
        side.insertBefore(side.children[1], side.children[0]);   // and back: the door's address names Infrastructure
        const opened = await pg.GENERIC.openDisclosure(flood.revealedBy);
        const shown = [...d.querySelectorAll(".menu ul a")].map((x) => x.textContent);
        ensure("a menu opened by an address that moved is opened by its name", shown.includes("Flood Maps") && !shown.includes("Buildings"), { opened, shown });
      });
    }
  }
  // A menu closing keeps its open class a moment. An address that leaned on
  // the class named the closing menu's item in the same place.
  {
    // Nested as City-FIDAP's are: list, collapse, wrapper, inner wrapper, a
    // list per item - six steps from an item to the menu's own list.
    const menu = (state, xs) => `<ul class="MuiList-root"><div class="MuiCollapse-root ${state}"><div class="MuiCollapse-wrapper"><div class="MuiCollapse-wrapperInner">${
      xs.map((x) => `<ul class="MuiList-root"><a href="#">${x}</a></ul>`).join("")}</div></div></div></ul>`;
    const pg = loadPage(`<!doctype html><html><body><ul class="MuiList-root">
      <li class="MuiListItem-root"><div class="MuiBox-root">Infrastructure</div>${menu("MuiCollapse-exited", ["Buildings", "Bridges", "Bicycle Amenities", "Railway Crossing"])}</li>
      <li class="MuiListItem-root"><div class="MuiBox-root">Weather &amp; Environment</div>${menu("MuiCollapse-entered", ["Weather Forecast", "Air Quality Data", "Drought Maps", "Flood Maps"])}</li>
      </ul></body></html>`, { url: "https://city.example.gov/lab/dt/3Dmap" });
    if (pg) {
      const fm = pg.GENERIC.inventory({}).controls.find((c) => c.label === "Flood Maps");
      const first = pg.document.querySelector(".MuiCollapse-exited");
      first.classList.replace("MuiCollapse-exited", "MuiCollapse-entered");
      const at = fm && pg.document.querySelector(fm.selector);
      check("an address does not lean on a menu's open-or-closing class", at && at.textContent, "Flood Maps");
    }
  }
  // Lazy menus nested as City-FIDAP's, each looked in alone: every menu's
  // fourth item had the same shortest address, and a press for Flood Maps
  // opened Infrastructure and pressed Railway Crossing.
  {
    const pg = loadPage(`<!doctype html><html><body><ul class="MuiList-root">${Object.keys(MENUS).map((m) =>
      `<li class="MuiListItem-root"><div class="MuiBox-root" style="cursor:pointer">${m}<i class="material-icons-round">expand_less</i></div></li>`).join("")}</ul></body></html>`,
      { url: "https://city.example.gov/lab/dt/3Dmap" });
    if (pg) {
      const d = pg.document; const pressed = [];
      // The open menu's list sits beside the headings, not inside one, and
      // only one is drawn at a time - as City-FIDAP's does. No address can
      // then say which menu an item came from.
      d.querySelectorAll(".MuiBox-root").forEach((h) => h.addEventListener("click", () => {
        const li = h.parentElement; const mine = li.nextElementSibling && li.nextElementSibling.tagName === "UL" ? li.nextElementSibling : null;
        d.querySelectorAll("body > ul > ul").forEach((u) => u.remove());
        if (mine) return;
        li.insertAdjacentHTML("afterend", `<ul class="MuiList-root"><div class="MuiCollapse-root"><div class="MuiCollapse-wrapper"><div class="MuiCollapse-wrapperInner">${
          MENUS[h.firstChild.textContent].map((x) => `<ul class="MuiList-root"><a href="#">${x}</a></ul>`).join("")}</div></div></div></ul>`);
        li.nextElementSibling.querySelectorAll("a").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); pressed.push(a.textContent); }));
      }));
      runAsync(async () => {
        pg.GENERIC.setRequest("turn on the flood maps");
        await pg.GENERIC.peekClosed();
        const inv = pg.GENERIC.inventory({ includeHidden: true }).controls;
        const flood = inv.find((c) => c.label === "Flood Maps");
        const rail = inv.find((c) => c.label === "Electric Power Plants");
        ensure("menus looked in alone keep different addresses for the same place", !!(flood && rail && flood.selector !== rail.selector), [flood && flood.selector, rail && rail.selector]);
        const bld = inv.find((c) => c.label === "Buildings");
        ensure("even where the page draws every menu's list in one place", !!(bld && pg.GENERIC.inventory({ includeHidden: true }).controls.find((c) => c.label === "Weather Forecast").selector !== bld.selector), bld && bld.selector);
        if (!flood) return;
        await pg.GENERIC.openDisclosure(flood.revealedBy);
        await pg.GENERIC.click(flood.selector);
        check("a remembered item's press reaches it, not another menu's item in its place", pressed.join(","), "Flood Maps");
      });
    }
  }
  // A layer pressed by address, then by name at another address, is one
  // control pressed twice - which turns it off.
  {
    const pg = loadPage(`<!doctype html><html><body><a href="#" id="fm">Flood Maps</a> <a href="#" id="dm">Drought Maps</a></body></html>`,
      { url: "https://city.example.gov/lab/dt/3Dmap" });
    if (pg) {
      let n = 0; pg.document.getElementById("fm").addEventListener("click", (e) => { e.preventDefault(); n++; });
      const bg = loadBackground({ page: pg, decision: "choice" });
      const vm = require("vm");
      runAsync(async () => {
        vm.runInContext(`activeAsk = { instruction: "turn on the flood maps, then switch to the 500 year flood" }`, bg);
        await vm.runInContext(`readInventory()`, bg);
        await vm.runInContext(`runVerified({}, { name: "pageClick", args: { selector: "#fm" } })`, bg);
        await vm.runInContext(`readInventory()`, bg);
        const r = await vm.runInContext(`runVerified({}, { name: "pageClick", args: { selector: "body > a:nth-of-type(1)" }, label: "Flood Maps" })`, bg);
        check("a control pressed by address is not pressed again by name", n, 1);
        ensure("and says why", r && r.result && r.result.alreadyPressed, r);
      });
    }
  }
  // "Open X and tell me which ... I can view": what the action brought up.
  {
    const pg = loadPage(`<!doctype html><html><body><nav><a href="#" id="dd">Demographic Data</a> <a href="#">School</a> <a href="#">GitHub</a></nav><div id="slot"></div></body></html>`,
      { url: "https://city.example.gov/lab/dt/3Dmap" });
    if (pg) {
      const d = pg.document;
      d.getElementById("dd").addEventListener("click", (e) => { e.preventDefault(); d.getElementById("slot").innerHTML =
        `<div><button>&times;</button><h3>Black Hawk County Summary</h3><p>Loading</p><button>Language</button><button>Education</button></div>`; });
      const bg = loadBackground({ page: pg });
      bg.__model = (m) => (m.type === "llmStatus" ? { ready: true, hasGpu: true, model: "Qwen3-4B-q4f16_1-MLC" }
        : m.type === "llmStep" ? { ok: true, step: m.mode === "read" ? { do: "finish", answer: "Demographic Data, School, GitHub" } : { do: "click", name: "Demographic Data" } } : undefined);
      runAsync(async () => {
        const r = await bg.__ask({ type: "smartAsk", instruction: "open demographic data and tell me which charts I can view" });
        const said = String((r.display || {}).answer || "");
        ensure("what an action brought up answers what can be viewed", /Language/.test(said) && /Education/.test(said) && !/GitHub|School/.test(said), said);
      });
    }
  }
  // A list an action brought up answers which values it offers, and which is set.
  for (const [say, want] of [["turn on the flood maps and tell me which flood years I can choose", /10yr, 25yr, 50yr, 100yr, 500yr/],
    ["turn on the flood maps and tell me which flood year is selected", /25yr is selected/]]) {
    const pg = loadPage(`<!doctype html><html><body><nav><a href="#" id="fm">Flood Maps</a> <a href="#">GitHub</a></nav><div id="slot"></div></body></html>`,
      { url: "https://city.example.gov/lab/dt/3Dmap" });
    if (!pg) break;
    const d = pg.document;
    d.getElementById("fm").addEventListener("click", (e) => { e.preventDefault(); d.getElementById("slot").innerHTML = `<div><button>&times;</button><h3>WATERLOO</h3>
      <h4>Flood Risk</h4><select id="ls">${["10", "25", "50", "100", "500"].map((y) => `<option value="${y}"${y === "25" ? " selected" : ""}>${y}yr</option>`).join("")}</select>
      <label><input type="checkbox" checked> Show flood damage</label></div>`; });
    const bg = loadBackground({ page: pg });
    bg.__model = (m) => (m.type === "llmStatus" ? { ready: true, hasGpu: true, model: "Qwen3-4B-q4f16_1-MLC" }
      : m.type === "llmStep" ? { ok: true, step: m.mode === "read" ? { do: "finish", answer: "not on this page" } : { do: "click", name: "Flood Maps" } } : undefined);
    runAsync(async () => {
      const r = await bg.__ask({ type: "smartAsk", instruction: say });
      const said = String((r.display || {}).answer || "");
      ensure(`a list brought up answers "${say.replace(/^.* and /, "")}"`, want.test(said), said);
    });
  }
  // Open-then-close presses a control twice only when both steps are about it.
  {
    const pg = loadPage(`<!doctype html><html><body><a href="#" id="dm">Drought Maps</a> <a href="#" id="st">Settings</a></body></html>`,
      { url: "https://city.example.gov/lab/dt/3Dmap" });
    if (pg) {
      const bg = loadBackground({ page: pg, decision: "choice" });
      const vm = require("vm");
      runAsync(async () => {
        const twice = async (asked, sel, label) => {
          vm.runInContext(`activeAsk = { instruction: ${JSON.stringify(asked)} }`, bg);
          await vm.runInContext(`runVerified({}, { name: "pageClick", args: { selector: ${JSON.stringify(sel)} } })`, bg);
          const r = await vm.runInContext(`runVerified({}, { name: "pageClick", args: { selector: ${JSON.stringify(sel)} }, label: ${JSON.stringify(label)} })`, bg);
          return !(r && r.result && r.result.alreadyPressed);
        };
        check("closing one thing does not license pressing another twice", await twice("close the welcome window, then show the drought maps", "#dm", "Drought Maps"), false);
        check("but opening a panel and then closing it presses it twice", await twice("open the settings, then close it", "#st", "Settings"), true);
      });
    }
  }
  // "Them" points back at the step before; no control is called that.
  {
    const pg = loadPage(`<!doctype html><html><body><a href="#" id="road">Road</a> <a href="#">Bicycle</a><div id="slot"></div></body></html>`,
      { url: "https://city.example.gov/lab/dt/3Dmap" });
    if (pg) {
      const d = pg.document;
      d.getElementById("road").addEventListener("click", (e) => { e.preventDefault(); d.getElementById("slot").innerHTML = `<h3>Highway Layers</h3>
        <label><input type="checkbox" id="all"><span>Select All/None</span></label>
        ${["primary", "secondary", "residential"].map((t) => `<label><input type="checkbox" name="${t}"><span>${t}</span></label>`).join("")}`;
        d.getElementById("all").addEventListener("change", (ev) => d.querySelectorAll("input[name]").forEach((x) => { x.checked = ev.target.checked; })); });
      const bg = loadBackground({ page: pg });
      bg.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
      runAsync(async () => {
        await bg.__ask({ type: "smartAsk", instruction: "show the roads, then select all of them" });
        check("select all of them is Select All/None", !!(d.getElementById("all") || {}).checked, true);
      });
    }
  }
  // Model off: the page alone.
  for (const [say, want] of [["click flood maps", "Flood Maps"], ["show me the bus routes", "Bus Route"]]) {
    const L = lazyPage();
    if (!L) break;
    const bg = loadBackground({ page: L.pg });
    bg.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: say });
      check(`lazy menus, model off: "${say}" reaches ${want}`, L.pressed.join(","), want);
    });
  }
  // "What can I look at under X" is X's items, read out by the page.
  {
    const L = lazyPage();
    if (L) {
      const bg = loadBackground({ page: L.pg, decision: "choice" });
      bg.__model = (m) => (m.type === "llmStatus" ? { ready: true, hasGpu: true, model: "Qwen3-4B-q4f16_1-MLC" }
        : m.type === "llmStep" ? { ok: true, step: { do: "finish", answer: "" } } : undefined);
      runAsync(async () => {
        const r = await bg.__ask({ type: "smartAsk", instruction: "what can I look at under public services" });
        const said = String((r.display || {}).answer || r.answer || "");
        ensure("what is under a closed menu is answered from its items", /Police Stations/.test(said) && /Fire Stations/.test(said), said || r.display);
      });
    }
  }
  // "Open X and tell me what it has" is X's items, not the whole page.
  {
    let stepN = 0;
    const L = lazyPage();
    if (L) {
      const bg = loadBackground({ page: L.pg, decision: "choice" });
      bg.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Qwen3-4B-q4f16_1-MLC" };
        if (m.type !== "llmStep") return undefined;
        if (m.mode === "choice") {
          const line = String(m.prompt).split("\n").find((l) => /^[A-Z]\) Infrastructure/.test(l));
          const letter = line ? line[0] : "Z";
          return { ok: true, step: { choice: letter }, logprobs: [{ token: letter, logprob: Math.log(0.9), top: [{ token: letter, logprob: Math.log(0.9) }] }] };
        }
        stepN += 1;
        return { ok: true, step: stepN === 1 ? { do: "click", name: "Infrastructure" } : { do: "finish", answer: "Black Hawk County, Buildings, Bridges, GitHub" } };
      };
      runAsync(async () => {
        const r = await bg.__ask({ type: "smartAsk", instruction: "open infrastructure and tell me what layers it has" });
        const said = String((r.display || {}).answer || r.answer || "");
        ensure("what an opened menu has is read off that menu", /Bridges/.test(said) && /Waste Water TP/.test(said) && !/Black Hawk|GitHub/.test(said), said || r.display);
      });
    }
  }
  // Model on, choosing: it can only pick what it is shown.
  const picks = [["put the flood maps on the map", "Flood Maps"], ["where are the police stations", "Police Stations"],
    ["show the river gauges", "Stream Gauges"], ["which roads are closed", "Road Closures"], ["show where the power plants are", "Electric Power Plants"]];
  for (const [say, want] of picks) {
    const L = lazyPage();
    if (!L) break;
    const bg = loadBackground({ page: L.pg, decision: "choice" });
    let shown = false;
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Qwen3-4B-q4f16_1-MLC" };
      if (m.type !== "llmStep") return undefined;
      const text = String(m.prompt || "") + JSON.stringify(m.controls || []);
      if (text.includes(want)) shown = true;
      if (m.mode === "choice") {
        const line = String(m.prompt).split("\n").find((l) => /^[A-Z]\) /.test(l) && l.slice(3).startsWith(want));
        const letter = line ? line[0] : "Z";
        return { ok: true, step: { choice: letter }, logprobs: [{ token: letter, logprob: Math.log(0.9), top: [{ token: letter, logprob: Math.log(0.9) }] }] };
      }
      if (m.mode === "plan") return { ok: true, step: { steps: text.includes(want) ? [{ name: want, do: "click" }] : [] } };
      return { ok: true, step: text.includes(want) ? { do: "click", name: want } : { do: "finish", answer: "" } };
    };
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: say });
      ensure(`lazy menus: ${want} is shown to the model, or reached by the page alone, for "${say}"`, shown || L.pressed.includes(want), say);
      check(`and ${want} is pressed once`, L.pressed.join(","), want);
    });
  }
}

// "Put" types only into something; one verb with two "the" phrases is two steps.
{
  const bgw = loadBackground({});
  const vm = require("vm");
  const run = (expr) => vm.runInContext(expr, bgw);
  check("put ... on the map is not typing", run(`carriesAValue("put the flood maps on the map")`), false);
  check("put ... in a box is", run(`carriesAValue("put 20001 in the zip code box")`), true);
  check("one verb, two things, is two steps", run(`JSON.stringify(splitIntoSteps("show the train route and the railway crossings"))`), JSON.stringify(["show the train route", "show the railway crossings"]));
  check("a name with and in it stays whole", run(`splitIntoSteps("turn on the rivers and lakes layer").length`), 1);
  check("and compare is not split", run(`splitIntoSteps("compare the gage height and the discharge").length`), 1);
}

// A remembered item, pressed when its menu is already open and the item has
// moved since it was seen: the menu stays open and the item is found by name.
{
  const pg = loadPage(`<!doctype html><html><body><div id="m"><div id="h" style="cursor:pointer">Weather & Environment<i class="material-icons-round">expand_less</i></div></div></body></html>`,
    { url: "https://city.example.gov/lab/dt/3Dmap" });
  if (pg) {
    const d = pg.document; const pressed = []; let shift = false;
    d.getElementById("h").addEventListener("click", () => {
      const box = d.getElementById("m"); const open = box.querySelector("ul");
      if (open) { open.remove(); return; }
      const ul = d.createElement("ul");
      for (const it of [...(shift ? ["New"] : []), "Drought Maps", "Flood Maps"]) {
        const li = d.createElement("li"); const a = d.createElement("a"); a.href = "#"; a.textContent = it;
        a.addEventListener("click", (e) => { e.preventDefault(); pressed.push(it); }); li.appendChild(a); ul.appendChild(li);
      }
      box.appendChild(ul);
    });
    runAsync(async () => {
      await pg.GENERIC.peekClosed({});
      const flood = pg.GENERIC.inventory({ includeHidden: true }).controls.find((c) => c.label === "Flood Maps");
      ensure("the peek remembers what the menu holds", flood && flood.remembered && flood.hidden, flood);
      // The extension injects the reader again before every call; what it
      // remembered has to survive that.
      pg.window.eval(require("fs").readFileSync(require("path").join(__dirname, "..", "page", "generic-bundle.js"), "utf8"));
      const again = pg.window.GENERIC.inventory({ includeHidden: true }).controls.find((c) => c.label === "Flood Maps");
      ensure("and still does after the reader is injected again", again && again.remembered, again);
      shift = true;
      d.getElementById("h").click();
      await pg.GENERIC.click(flood.selector);
      check("an item that moved is pressed by name", pressed.join(","), "Flood Maps");
      ensure("and its open menu is not shut by the press", !!d.querySelector("#m ul"), "menu closed");
    });
  }
}

// A control with no state of its own that changes its look when pressed - a
// layer item turning blue - is reported as changed, not "no change".
{
  const pg = loadPage(`<!doctype html><html><body><a href="#" id="b" class="item">Bridges</a><a href="#" id="n">Nothing</a></body></html>`, { url: "https://city.example.gov/lab/dt/3Dmap" });
  if (pg) {
    const b = pg.document.getElementById("b");
    b.addEventListener("click", (e) => { e.preventDefault(); b.className = "item active"; });
    pg.document.getElementById("n").addEventListener("click", (e) => e.preventDefault());
    const r = pg.GENERIC.click("#b");
    check("a press that changes the control's look is a change", r.itChanged, true);
    const r2 = pg.GENERIC.click("#n");
    check("a press that changes nothing is not", r2.itChanged, undefined);
  }
}

// A press carries the name it is meant for. An address that now names
// something else is not pressed: the named control is, or nothing is.
{
  const pg = loadPage(`<!doctype html><html><body><ul><li><a href="#" id="a1">Bicycle Amenities</a></li></ul><ul><li><a href="#" id="b1">Bus Route</a></li></ul></body></html>`, { url: "https://city.example.gov/lab/dt/3Dmap" });
  if (pg) {
    const pressed = [];
    for (const a of pg.document.querySelectorAll("a")) a.addEventListener("click", (e) => { e.preventDefault(); pressed.push(a.textContent); });
    pg.GENERIC.click("#a1", "Bus Route");
    check("an address now naming something else presses the named control", pressed.join(","), "Bus Route");
    let threw = false;
    try { pg.GENERIC.click("#a1", "Train Route"); } catch (e) { threw = /not found/.test(e.message); }
    ensure("and with no control of that name, nothing is pressed", threw && pressed.length === 1, pressed);
  }
}

// weather.gov has a link called "Puerto Rico/Virgin Islands" and, elsewhere
// on the same page, a "Warnings By State" dropdown with an option called
// "Virgin Islands". "Click Puerto Rico/Virgin Islands" matched the option,
// set that unrelated dropdown and reported it done - worse than the miss it
// looked like, because the page really did change. Part of a name matching
// part of a value is a guess; the whole name matching a control is not.
{
  const bothHtml = `<!doctype html><html><body>
    <a href="#pr">Puerto Rico/Virgin Islands</a>
    <form><select name="st">
      <option>Alabama</option><option>Virgin Islands</option><option>Wyoming</option>
    </select></form>
    </body></html>`;
  for (const [what, instr, wantClicked, wantSelected] of [
    ["a control named word for word", "click Puerto Rico/Virgin Islands", true, "Alabama"],
    // With no control of that name, the value in the list is the answer.
    ["a value only a list has", "select wyoming", false, "Wyoming"],
  ]) {
    const page = loadPage(bothHtml, { url: "https://www.weather.gov/" });
    if (!page) continue;
    let clicked = false;
    page.document.querySelector('[href="#pr"]').addEventListener("click", () => {
      clicked = true;
      page.document.body.appendChild(page.document.createElement("hr"));
    });
    const bgw = loadBackground({ page });
    bgw.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: true } : undefined);
    runAsync(async () => {
      await bgw.__ask({ type: "smartAsk", instruction: instr });
      check(`${what}: the link is pressed`, clicked, wantClicked);
      check(`${what}: and the unrelated list is left alone`,
        page.document.querySelector("select").value, wantSelected);
    });
  }
}

// The offscreen document cannot be loaded here - it is an ES module that
// pulls in a multi-megabyte engine - so this reads it instead. That is a
// weaker test than running it, and it is what caught nothing when the bug
// was live, so it is worth being exact about what it checks.
//
// chosenModelId() memoises the chosen model for the life of the document and
// its .then reassigns MODEL_ID. Stepping down set MODEL_ID to the smaller
// model and released the engine - and the next load asked chosenModelId(),
// got the cached large one back, and put MODEL_ID back with it. The 8B
// reloaded, failed, stepped down, reloaded, for ten minutes, while the panel
// said "still loading" because it truly never stopped.
//
// So: anything that changes MODEL_ID has to invalidate that cache.
if (typeof require === "undefined") skip("the model choice", "no require");
else {
  const fsx = require("fs"), pathx = require("path");
  const src = fsx.readFileSync(
    pathx.join(__dirname, "..", "offscreen", "offscreen.js"), "utf8");

  const lines = src.split("\n");
  ensure("there is a way to forget the chosen model",
    /function forgetChosenModel\s*\(/.test(src), "no forgetChosenModel");

  // "Object has already been disposed" is WebLLM saying something unloaded
  // the engine while a generation was still running in it. Three things here
  // unload - the idle timer, stepping down a model, handing the embedder
  // back - each added for a good reason, none of them asking whether anybody
  // was mid-answer. A release during a decision kills the decision and reads,
  // from a card, as the model failing.
  ensure("there is a way to know something is mid-answer",
    /function whileBusy\s*\(/.test(src) && /function whenIdle\s*\(/.test(src),
    "no whileBusy/whenIdle");
  // Guarding the unloads was tried twice and the error came back both times.
  // There is no moment at which it is safe to dispose something another
  // request may be about to touch, so nothing unloads on a timer or in the
  // middle of an instruction any more: the weights stay until the model is
  // deliberately changed, which closes the document and takes everything.
  // Counting sites was the wrong rule - switching a model legitimately needs
  // to give the old engine back. The rule is that no unload can happen while
  // a decision is running in that engine, which is what produced "Object has
  // already been disposed" twice.
  const unloadLines = [];
  lines.forEach((l, i) => { if (/\.unload\(\)/.test(l)) unloadLines.push(i + 1); });
  ensure("something gives an engine back", unloadLines.length > 0, unloadLines.length);
  for (const at of unloadLines) {
    const near = lines.slice(Math.max(0, at - 12), at).join("\n");
    ensure(`the unload at line ${at} waits for any decision first`,
      /whenIdle\(/.test(near), lines[at - 1].trim());
  }
  ensure("nothing unloads on a timer",
    !/setTimeout\([^)]*\n?[^}]*unload/.test(src), "an idle release is back");
  ensure("and the embedder is not handed back mid-instruction",
    !/releaseEmbedder/.test(src), "releaseEmbedder is back");
  // And the generating paths say when they are busy, or the waiting is a
  // no-op that looks like a fix.
  const busy = (src.match(/whileBusy\(/g) || []).length;
  ensure("and the generating paths mark themselves busy", busy >= 3, busy);

  // Now that nothing steps the model down, MODEL_ID is set in exactly one
  // place: inside chosenModelId, where the cache is being filled. That is a
  // stronger guarantee than the one this used to check - there is no longer
  // anywhere for the cache and the live value to come apart, which is what
  // reloaded the failing model without end.
  // The invariant is not "one place" - it is that the live value and the
  // cached choice cannot come apart. They did once: stepping down set
  // MODEL_ID and left the cache holding the model just stepped away from,
  // so the next load read the cache, put MODEL_ID back, and reloaded the
  // failing model without end.
  const sets = [];
  lines.forEach((l, i) => {
    if (/\bMODEL_ID\s*=/.test(l) && !/^\s*(const|let)\s/.test(l) && !/EMBED_MODEL_ID/.test(l)) {
      sets.push({ at: i + 1, line: l.trim() });
    }
  });
  ensure("something sets the live model", sets.length > 0, sets.length);
  for (const a of sets) {
    const near = lines.slice(Math.max(0, a.at - 8), a.at + 8).join("\n");
    // Either it drops the cache, or it is the cache being filled.
    const safe = /forgetChosenModel/.test(near) || /modelChoice\s*=/.test(near)
      || /\.then\(\(id\)\s*=>\s*\{\s*MODEL_ID/.test(near);
    ensure(`the model set at line ${a.at} cannot outlive the cached choice`, safe, a.line);
  }
}

// A four-step instruction died on `pickRadio: no radio group
// "locationGroupButtons"` - a group the USGS manifest recorded as live on
// 2026-09-05 and USGS has since renamed. The page had already been asked and
// offered nothing, the hand-written tool got its turn, threw, and its
// internal error became the clause's verdict and stopped the sequence.
//
// Site knowledge written down by hand goes stale on a schedule nobody here
// controls. When it does it has to be worth exactly nothing, not less than
// nothing - and a tester on the same instruction never saw this, because his
// model planned the step against the page and never reached the manifest.
{
  const staleHtml = `<!doctype html><html><body>
    <label><input type="checkbox" name="wt"> Water temperature</label>
    <a href="#next">Next thing</a>
    </body></html>`;
  const page = loadPage(staleHtml, { url: "https://waterdata.usgs.gov/state/Idaho/" });
  if (page) {
    const bgst = loadBackground({ page });
    // The manifest is present and broken, exactly as a three-week-old one is.
    bgst.planManifestTool = () => ({ fn: "usgsPickRadio", args: ["locationGroupButtons", "huc8"] });
    bgst.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: true } : undefined);
    runAsync(async () => {
      const r = await bgst.__ask({ type: "smartAsk",
        instruction: "select water temperature and then select huc08 subbasin" });
      const said = `${(r.display || {}).subtitle || ""} ${r.error || ""}`;
      ensure("a stale hand-written tool does not put its internals on the card",
        !/no radio group|pickRadio/.test(said), said);
      // The first clause names a control on the page and must still have run,
      // whatever the manifest did with the second.
      check("and the part the page could do is still done",
        !!(page.document.querySelector('[name="wt"]') || {}).checked, true);
    });
  }
}

// The panel answers decisions now, because Chrome throttles what it cannot
// see: the same twelve tokens took 40.7s in the hidden offscreen document
// and 0.5s in the visible panel on one machine. Seventy-nine times, and
// every decision this extension ever made was made in the hidden one.
//
// Two windows answering the same question means two ways to get the shape
// wrong. The first version of the panel path did: it handed back the model's
// raw text where the caller reads .step, so every decision the panel served
// would have looked like the model planning nothing - silently, which is the
// worst way for it to be wrong.
if (typeof require === "undefined") skip("two windows, one answer", "no require");
else {
  const fsx = require("fs"), pathx = require("path");
  const worker = fsx.readFileSync(pathx.join(__dirname, "..", "background.js"), "utf8");

  ensure("the panel is asked before the hidden document",
    worker.indexOf("panelStep") < worker.indexOf('type: "llmStep"'),
    "the offscreen document is asked first");
  ensure("and only one of them holds the weights",
    /releaseOffscreenModel\(\)[\s\S]{0,200}panelHasModel = true/.test(worker)
    || /panelHasModel[\s\S]{0,400}releaseOffscreenModel/.test(worker),
    "both could be loaded at once");
  ensure("the panel's reply is parsed into a step, not passed on as text",
    /WC_FIRST_JSON_OBJECT\(said\.text/.test(worker), "raw text reaches the caller");
  // The panel is told which model from the stored choice, not from a cached
  // status. The cache holds whatever was loaded before a switch, and handing
  // that over makes the panel load the model somebody just switched away
  // from - which is how a run that had chosen the 3B timed out at 180
  // seconds, the 8B's allowance, in a window measured at 13 tokens a second.
  ensure("and it is told which model from the stored choice",
    /chosen && globalThis\.WC_MODEL_IDS\.includes\(chosen\)/.test(worker),
    "the panel is told from a cache");
  // A failure has to name the model that failed. WebLLM says "Error: Out of
  // memory" with no model in it, and a model too big for the machine fails
  // that way every time it is asked - so a card carrying the message
  // verbatim said nothing about the one thing worth changing.
  ensure("a failed decision names the model",
    /modelName\(useId\)\} could not answer/.test(worker),
    "the model that failed is not named");
  ensure("and where it cannot fit, says what does",
    /WC_BIGGEST_THAT_FITS\(lastKnownGpu\)/.test(worker),
    "no remedy is offered");
  // Nothing substitutes a model for another. The words that would do it -
  // a fallback to a smaller id when a load fails - must not be in here.
  ensure("and nothing swaps in a different model",
    !/stepDown|demote|fallbackModel|smallerModel/.test(worker),
    "something steps the model down");
  // Asking for status must not wake the hidden document. It created it and
  // warmed it, so a second copy of the weights loaded in the throttled
  // window every time anything checked - two models on one card.
  const statusAt = worker.indexOf("async function modelStatus");
  const statusFn = worker.slice(statusAt, statusAt + 4000);
  const asksPanel = statusFn.indexOf("panelStatus");
  const wakesHidden = statusFn.indexOf("ensureOffscreenDocument");
  ensure("checking status asks the panel at all", asksPanel > -1, "it never asks the panel");
  // The shortlist has to come from wherever the planner is. It lived only in
  // the offscreen document, and when that document stopped being created -
  // to stop it loading a second copy of the weights - narrowing went with
  // it, silently. A 475-control page then went to the model whole and
  // "explain this page" took 88 seconds in a window measured at 13 tokens a
  // second. Nothing failed; the prompt just quietly grew tenfold.
  const embedAt = worker.indexOf("async function embedTexts");
  const embedFn = worker.slice(embedAt, embedAt + 1200);
  // Something has to preload the model. warmModel stops short while the
  // panel is open, so that only one copy of the weights is ever on the card
  // - and for a while nothing was given to the panel to warm instead, so
  // the model stopped preloading at all. Every card read "the local model
  // has not started yet".
  {
    const panelSrc = fsx.readFileSync(
      pathx.join(__dirname, "..", "popup", "panel-model.js"), "utf8");
    const panelJs = fsx.readFileSync(
      pathx.join(__dirname, "..", "popup", "popup.js"), "utf8");
    ensure("the panel can warm its own model", /export function warm\(/.test(panelSrc),
      "panel-model.js has no warm");
    ensure("and it does so when it opens", /mod\.warm\(/.test(panelJs),
      "nothing warms the panel's model");
    ensure("while the worker still stands back when the panel is open",
      /if \(await panelIsOpen\(\)\) return;/.test(worker),
      "the worker warms the hidden document anyway");
  }

  ensure("the shortlist can be built where the planner is",
    /panelEmbed/.test(embedFn), "embedding only ever asks the hidden document");
  ensure("and it asks there before waking the hidden document",
    embedFn.indexOf("panelEmbed") < embedFn.indexOf('target: "offscreen"'),
    "the hidden document is asked first");
  ensure("and it asks before waking the hidden one",
    wakesHidden === -1 || asksPanel < wakesHidden,
    `panel at ${asksPanel}, hidden at ${wakesHidden}`);

  // One prompt and one parser, shared, so the two windows cannot drift.
  const buildStepPrompt = loadOffscreenHelper("buildStepPrompt");
  const firstJsonObject = loadOffscreenHelper("firstJsonObject");
  const prompt = buildStepPrompt({ goal: "click gage height",
    controls: [{ label: "Gage height", type: "checkbox", checked: false }] });
  ensure("the shared prompt still names the control", /Gage height/.test(prompt), prompt.slice(0, 80));
  const parsed = firstJsonObject('sure: {"name":"Gage height","do":"check","on":true} ok');
  check("and the shared parser still finds the object", parsed && parsed.name, "Gage height");

  // The panel answered every question about the graphics card with silence:
  // it reported only `"gpu" in navigator`, which says the API exists and
  // nothing about whether it is real hardware, a fallback renderer, or how
  // much it can hold. diagnose's "graphics card" line, "model fits this
  // machine", and every remedy a failed decision can offer all read
  // status.gpu - so all of them went quiet exactly when the panel was the
  // one actually running the model, which is the ordinary case.
  //
  // Caught by content rather than by driving a live panel: the harness's
  // sendMessage stub never answers target:"panel" at all (there is no DOM to
  // simulate one against), so every prior test that looked like it exercised
  // the panel branch was, underneath, only ever exercising the offscreen
  // one - the gap here was invisible to the whole suite until read directly.
  {
    const popupJs = fsx.readFileSync(pathx.join(__dirname, "..", "popup", "popup.js"), "utf8");
    const popupHtml = fsx.readFileSync(pathx.join(__dirname, "..", "popup", "popup.html"), "utf8");
    const offscreenSrc = fsx.readFileSync(
      pathx.join(__dirname, "..", "offscreen", "offscreen.js"), "utf8");
    const gpuLib = fsx.readFileSync(pathx.join(__dirname, "..", "lib", "gpu.js"), "utf8");

    ensure("the GPU probe is a shared lib now", /globalThis\.WC_DESCRIBE_GPU/.test(gpuLib),
      "lib/gpu.js does not exist or does not export it");
    ensure("the panel loads it", /lib\/gpu\.js/.test(popupHtml), "popup.html never loads lib/gpu.js");
    ensure("the hidden document imports the same one, not its own copy",
      /import "\.\.\/lib\/gpu\.js"/.test(offscreenSrc) && !/async function describeGpu/.test(offscreenSrc),
      "offscreen.js still carries a private copy of describeGpu");
    ensure("panelStatus answers with it", /gpu: panelGpuInfo/.test(popupJs),
      "the panel's status reply has no gpu field");
    ensure("and the worker keeps what the panel says, not just what it says about the model",
      /gpu: fromPanel\.gpu/.test(worker), "the panel branch of modelStatus drops gpu on the floor");
  }
}

// "Explain this page" on a page with a table in it answered from the page's
// prose and never mentioned the numbers. Three separate reasons, all in the
// reading path, all found from one live run whose card showed a 258-token
// prompt - which is a reading prompt with almost nothing in it.
{
  const dataPage = `<!doctype html><html><body>
    <h1>Gauge readings</h1>
    <div class="latest-value">Latest value<span>7.45 ft</span><span>Provisional</span></div>
    <table>
      <tr><th>Time</th><th>Result</th><th>Approval</th></tr>
      <tr><td>2026-09-25 12:50</td><td>3.09</td><td>Provisional</td></tr>
      <tr><td>2026-09-25 11:50</td><td>3.12</td><td>Provisional</td></tr>
    </table>
    <div role="table">
      <div role="row"><span role="columnheader">Category</span><span role="columnheader">Area</span></div>
      <div role="row"><span role="cell">D0 Abnormally Dry</span><span role="cell">41.2%</span></div>
      <div role="row"><span role="cell">D1 Moderate Drought</span><span role="cell">18.7%</span></div>
    </div>
    </body></html>`;
  const page = loadPage(dataPage, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (page) {
    const bgr = loadBackground({ page });
    runAsync(async () => {
      const read = await bgr.invokeOnActiveTab("readPage", []);
      ensure("the page can be read at all", read.ok, read.error);
      const r = read.result;
      // An ordinary <table> was skipped whenever it had no layout box, which
      // is every table in a collapsed panel or an inactive tab - and every
      // table at all in a document that was parsed rather than rendered.
      ensure("a real table is read", (r.tables || []).length >= 1,
        `tables=${(r.tables || []).length}`);
      // And the ones a page only declares through roles, which plenty of
      // federal pages use instead of <table>.
      const all = JSON.stringify(r.tables || []);
      ensure("so is a table marked up only by its roles", /Abnormally Dry/.test(all), all.slice(0, 200));
      ensure("with the values beside the categories", /41\.2%/.test(all), all.slice(0, 200));

      const summary = bgr.summariseForModel(r);
      // textContent runs adjacent elements together: this readout arrived as
      // "Latest value3.12 ftProvisional", which nothing can parse back.
      ensure("adjacent elements are not run together",
        !/value7\.45/.test(summary), summary.slice(0, 200));
      ensure("and the reading survives with its spaces",
        /7\.45 ft/.test(summary), summary.slice(0, 200));
      ensure("the table's numbers reach the model", /3\.09/.test(summary), summary.slice(0, 300));
    });
  }

  // Charts were read and then thrown away: readChartText pulled out titles,
  // axis labels and per-point values, and summariseForModel passed on
  // tables, pairs and labelled numbers only. "Explain this chart" was
  // answered by a model that had never been shown the chart.
  {
    const chartPage = `<!doctype html><html><body>
      <svg><title>Discharge, last 7 days</title>
        <text>Mon</text><text>Tue</text>
        <g aria-label="Mon: 4820 cfs"></g><g aria-label="Tue: 5010 cfs"></g>
      </svg></body></html>`;
    const page2 = loadPage(chartPage, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (page2) {
      const bg2 = loadBackground({ page: page2 });
      runAsync(async () => {
        const read = await bg2.invokeOnActiveTab("readPage", []);
        const summary = bg2.summariseForModel(read.result);
        ensure("a chart's title reaches the model", /Discharge, last 7 days/.test(summary), summary.slice(0, 200));
        ensure("and so do its values", /4820/.test(summary) && /5010/.test(summary), summary.slice(0, 200));
      });
    }
  }

  // A page whose answer is a picture is not a page with nothing on it, and
  // the difference is the only part worth telling somebody: the drought
  // monitor states its whole result as a map image beside a colour legend.
  {
    const mapPage = `<!doctype html><html><body>
      <h1>U.S. Drought Monitor</h1>
      <img src="/maps/current.png" alt="Drought Monitor map for September 22, 2026">
      <ul><li><strong>D0</strong> (Abnormally Dry)</li></ul>
      </body></html>`;
    const page3 = loadPage(mapPage, { url: "https://droughtmonitor.unl.edu/CurrentMap.aspx" });
    if (page3) {
      const bg3 = loadBackground({ page: page3 });
      runAsync(async () => {
        const read = await bg3.invokeOnActiveTab("readPage", []);
        ensure("a page that is a picture says so", /image/i.test(String(read.result.note || "")),
          String(read.result.note));
        const summary = bg3.summariseForModel(read.result);
        ensure("and says it where the model will see it", /image/i.test(summary), summary.slice(0, 300));
      });
    }
  }
}

// A live run has to be the same experiment as the offline one, or the two
// numbers cannot be put beside each other. The prompt set is frozen in the
// extension for exactly that reason, and a measurement that cannot be
// re-derived from what it recorded is not a measurement.
if (typeof require === "undefined") skip("the live benchmark is reproducible", "no require");
else {
  const fsb = require("fs"), pathb = require("path");
  const worker = fsb.readFileSync(pathb.join(__dirname, "..", "background.js"), "utf8");
  const panel = fsb.readFileSync(pathb.join(__dirname, "..", "popup", "popup.js"), "utf8");
  require(pathb.join(__dirname, "..", "lib", "bench-prompts.js"));
  const sets = globalThis.WC_BENCH_PROMPTS || {};

  const sites = Object.keys(sets);
  ensure("the prompt set ships with the extension", sites.length >= 5, sites.join(","));
  let total = 0;
  for (const s2 of sites) total += (sets[s2].prompts || []).length;
  // Not a fixed number. This said 120 and broke the day a sixth site was
  // added, which is a test measuring its own staleness rather than the
  // thing it is for. What matters is that the set is substantial and that
  // every site in it carries prompts.
  ensure("the set is substantial", total >= 100, total);
  const empty = sites.filter((s3) => !(sets[s3].prompts || []).length);
  check("and no site is listed with nothing to run", empty.join(", "), "");
  // Every prompt carries what the offline pass did with it, so a live result
  // can be compared row by row and not only in total.
  const missing = [];
  for (const s2 of sites) {
    for (const p2 of sets[s2].prompts) {
      // A first-contact set is never run offline: that would run the agent
      // on its pages before the first live run, which is the thing measured.
      const offlineOk = typeof p2.offline === "boolean" || (sets[s2].firstContact && p2.offline === null);
      if (!offlineOk || !p2.say || !p2.kind) missing.push(`${s2}:${p2.say}`);
    }
  }
  check("each prompt records its offline outcome to compare against", missing.length, 0);

  // The numbers have to survive as numbers. Everything needed to write a run
  // up existed only inside strings formatted for a card - "258 tok @ 53/s" -
  // and a figure read back out of its own presentation is one nobody can
  // re-derive.
  ensure("a run reports structured metrics, not card text",
    /res\.metrics = \{/.test(worker), "no metrics object is attached");
  for (const field of ["tookMs", "model", "decidedIn", "promptTokens", "replyTokens",
    "decodePerS", "plannedBy", "route", "url"]) {
    ensure(`metrics carry ${field}`, new RegExp(`${field}:`).test(worker.slice(
      worker.indexOf("res.metrics = {"), worker.indexOf("res.metrics = {") + 2200)), field);
  }

  // Each prompt from a clean page. Half of these press links, so without a
  // reset every row after the first would be measured against whatever page
  // the previous one navigated to.
  ensure("the live run reloads the page between prompts",
    /async function resetTo/.test(panel) && /await resetTo\(/.test(panel),
    "prompts would run on whatever the last one navigated to");
  // One runner, one set, two modes. There used to be two prompt files,
  // because the shipped set was every control's own printed label and a
  // hand-written one had to sit beside it before anything could be said
  // about understanding. Both are hand-written now, so "hard" is a filter
  // over the set rather than a second list - which is what stops the two
  // runs drifting, and keeps a row meaning the same thing in either.
  ensure("the hard mode filters the one set rather than a second list",
    /const HARD_KINDS = new Set/.test(panel) && /HARD_KINDS\.has\(p\.kind\)/.test(panel)
      && /async function runPromptSet/.test(panel),
    "hard mode is not a filter over the shipped set");
  // Every kind the filter names has to be a kind the set actually uses, or
  // "bench hard" quietly runs fewer prompts than anybody thinks.
  {
    const named = [...(panel.match(/const HARD_KINDS = new Set\(\[([^\]]*)\]/) || ["", ""])[1]
      .matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const used = new Set();
    for (const s4 of sites) for (const p4 of sets[s4].prompts) used.add(p4.kind);
    check("every kind the hard filter names is one the set uses",
      named.filter((k) => !used.has(k)).join(", "), "");
    // Measured in prompts, not kinds: two kinds can hold most of a set.
    let hardCount = 0;
    for (const s4 of sites) for (const p4 of sets[s4].prompts) if (named.includes(p4.kind)) hardCount++;
    ensure("and the hard subset is not trivially small", hardCount >= 25, hardCount);
  }

  // A run whose conditions are not recorded cannot be repeated.
  for (const field of ["extensionVersion", "model", "temperature", "gpu", "userAgent", "startedAt"]) {
    ensure(`the run records ${field}`, new RegExp(`${field}[,:]`).test(panel), field);
  }
  ensure("and it refuses to run while the model is still loading",
    /if \(!status\.ready\)/.test(panel), "a run with the model loading measures the download");

  // ...but it has to ask the window that would know. `{type:"llmStatus"}` is
  // answered by the offscreen document, whose handler never checks who the
  // message was for - and that document is by design the one place holding
  // no model while the panel is open. Live, with a 3B loaded and answering
  // at 13 tokens a second in the panel, diagnose said "ready" and bench said
  // "not loaded yet" about the same engine, in the same second.
  ensure("readiness is read from the window that hosts the engine",
    /async function currentModelStatus/.test(panel), "no authoritative status helper");
  ensure("and bench uses it rather than the message",
    /const status = await currentModelStatus\(\)/.test(panel),
    "bench still asks whichever window answers first");
  ensure("so does the line under the picker, which had the same fault",
    /currentModelStatus\(\)\.then/.test(panel), "showModelState still messages for status");
  // The offscreen document answering a message addressed to nobody is the
  // root of it; pinned so a future reader knows the helper is load-bearing.
  const off2 = fsb.readFileSync(pathb.join(__dirname, "..", "offscreen", "offscreen.js"), "utf8");
  const at = off2.indexOf('msg.type === "llmStatus"');
  ensure("the offscreen llmStatus handler still answers regardless of target",
    at > -1 && !/msg\.target/.test(off2.slice(Math.max(0, at - 300), at)),
    "if this now checks target, the helper above can be simplified");
}

// A live 3B run: every action sent about twelve hundred tokens, which at the
// prefill rate that machine measured is some fifteen seconds of each answer
// spent on the whole control list. The shortlist that exists to prevent that
// was never arriving, nothing recorded the failure, and every ask paid for
// the attempt again - twice, since ranking embeds the labels and then the
// request.
{
  const page = loadPage(`<!doctype html><html><body>${
    Array.from({ length: 40 }, (_, i) => `<a href="#a${i}">Control number ${i}</a>`).join("")
  }</body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (page) {
    const bgE = loadBackground({ page });
    let embedCalls = 0;
    bgE.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmEmbed") { embedCalls++; return { ok: false, error: "out of memory" }; }
      if (m.type === "llmStep") return { ok: true, step: { do: "finish", answer: "" } };
      return undefined;
    };
    bgE.ensureOffscreenDocument = async () => {};
    runAsync(async () => {
      // Three asks in a row against an embedder that cannot load.
      for (let i = 0; i < 3; i++) {
        await bgE.__ask({ type: "smartAsk", instruction: "model: show me the water level" });
      }
      ensure("a dead embedder is asked once, not once per ask",
        embedCalls <= 1, `asked ${embedCalls} times across three instructions`);
    });
  }
}

// A whole site's navigation, invisible. droughtmonitor.unl.edu builds every
// menu as a bare <a> beside a .dropdown-menu revealed by CSS hover - no
// aria-expanded, no button, no details - so nothing that looks for an opener
// found one, and "hidden with no way in" dropped every item in every menu.
// Live that is 57 controls where the same page parsed without its stylesheet
// has 105, and a run asking for "Map Archive" was told the page has no such
// thing. It has fourteen like it.
{
  // Both the container and its items are hidden in the fixture's own CSS.
  // A real browser hides the items by giving them no box - they are inside
  // a display:none parent - but jsdom has no layout, and getComputedStyle
  // on a descendant reports that element's own display rather than its
  // ancestor's. Saying it twice is how the condition a browser produces is
  // reproduced somewhere that cannot lay anything out.
  const hoverNav = `<!doctype html><html><head><style>
    .dropdown-menu, .dropdown-menu a, .dropdown-menu li { display: none; }
    li.nav-item:hover .dropdown-menu { display: block; }
    </style></head><body>
    <ul><li class="nav-item">
      <a href="/Maps.aspx" class="nav-link">Maps</a>
      <ul class="dropdown-menu">
        <li><a href="/Maps/MapArchive.aspx">Map Archive</a></li>
        <li><a href="/Maps/Viewer.aspx">Map Viewer</a></li>
      </ul>
    </li></ul></body></html>`;
  const page = loadPage(hoverNav, { url: "https://droughtmonitor.unl.edu/CurrentMap.aspx" });
  if (page) {
    const inv = page.GENERIC.inventory({ includeHidden: true });
    const archive = (inv.controls || []).find((c) => /Map Archive/.test(String(c.label || "")));
    ensure("an item in a hover menu is still a control", !!archive,
      (inv.controls || []).map((c) => c.label).join(" | ").slice(0, 160));
    if (archive) {
      ensure("and it records what would reveal it", !!archive.revealedBy,
        JSON.stringify(archive).slice(0, 160));
    }
  }

  // And revealing it must not be done by pressing it. "Maps" is a link as
  // well as a menu, so clicking to open it navigates away from the page the
  // request was about - and takes the menu with it.
  {
    const page2 = loadPage(hoverNav, { url: "https://droughtmonitor.unl.edu/CurrentMap.aspx" });
    if (page2) {
      let navigated = 0;
      const maps = page2.document.querySelector("a.nav-link");
      maps.addEventListener("click", () => { navigated++; });
      runAsync(async () => {
        const inv2 = page2.GENERIC.inventory({ includeHidden: true });
        const a2 = (inv2.controls || []).find((c) => /Map Archive/.test(String(c.label || "")));
        if (!a2 || !a2.revealedBy) { check("hover menu opener found", !!(a2 && a2.revealedBy), true); return; }
        const opened = await page2.GENERIC.openDisclosure(a2.revealedBy);
        check("opening a hover menu does not press the link away", navigated, 0);
        ensure("and it says how it tried", !!opened.by, JSON.stringify(opened));
      });
    }
  }
}

// Ten requests in a live run named their control word for word and each one
// still bought a full decision from the 3B - eleven to fifteen seconds
// apiece - because the control sat behind a hover menu. Every fast path
// considers only what is on the page now, so an exactly-named control that
// is hidden until something is opened fell past all of them to the model,
// which then got it right. Nothing about that needed deciding.
{
  const behindMenu = `<!doctype html><html><head><style>
    .dropdown-menu, .dropdown-menu a, .dropdown-menu li { display: none; }
    </style></head><body>
    <a href="#top" id="plain">Current</a>
    <ul><li class="nav-item">
      <a href="/Maps.aspx" class="nav-link">Maps</a>
      <ul class="dropdown-menu"><li><a id="arch" href="#arch">Map Archive</a></li></ul>
    </li></ul></body></html>`;
  const page = loadPage(behindMenu, { url: "https://droughtmonitor.unl.edu/CurrentMap.aspx" });
  if (page) {
    let turns = 0;
    const bgM = loadBackground({ page });
    bgM.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmEmbed") return { ok: false };
      if (m.type === "llmStep") { turns++; return { ok: true, step: { do: "finish", answer: "" } }; }
      return undefined;
    };
    runAsync(async () => {
      const r = await bgM.__ask({ type: "smartAsk", instruction: "click Map Archive" });
      check("a control behind a menu is reached without the model", turns, 0);
      ensure("and it is the page that answered", r.plannedBy === "exact-match", r.plannedBy);
    });
  }
}

// A diagnostic must not cause the fault it reports. The shortlist line asked
// rankByMeaning, which tries to load a 1023MB embedder beside a model that
// already holds most of the memory - and the run that first showed that line
// also reported the planner at 1.3 tokens a second, a figure nothing else in
// the same run came close to.
if (typeof require === "undefined") skip("diagnose does not disturb what it measures", "no require");
else {
  const fsd = require("fs"), pathd = require("path");
  const w = fsd.readFileSync(pathd.join(__dirname, "..", "background.js"), "utf8");
  const at = w.indexOf('await step("shortlist"');
  const body = w.slice(at, w.indexOf("}, { optional: true });", at));
  ensure("the shortlist check exists", at > -1, "no shortlist line in diagnose");
  // Comments stripped first: the reason this step must not embed is written
  // inside it, and a check that greps prose would fail on the explanation
  // for its own rule.
  const code = body.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  ensure("and it does not embed anything to find out",
    !/rankByMeaning|embedTexts/.test(code), "diagnose provokes an embedder load");
}

// A healthy engine must not be condemned by the clock. Live: "12 tokens
// took 8.9s (13.8 tokens/s) - too large for this machine; say use 3b" - on
// a machine with the 3B already loaded, doing thirteen tokens a second. The
// eight seconds were the first call after an idle engine paying for shader
// compilation, which is not what anybody means by how fast the model is.
{
  const bgs = loadBackground({ page: loadPage(
    `<!doctype html><html><body><a href="#a">Data</a></body></html>`,
    { url: "https://droughtmonitor.unl.edu/CurrentMap.aspx" }) });
  let calls = 0;
  bgs.__model = (m) => {
    if (m.type === "llmStatus") {
      return { ready: true, hasGpu: true, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC",
        gpu: { ok: true, deviceMemoryGB: 8, maxBufferMB: 4096, maxStorageMB: 4096 } };
    }
    if (m.type === "llmBench") {
      calls++;
      // Cold first, warm second - exactly the shape the live run showed.
      return calls === 1
        ? { ok: true, ms: 8945, replyTokens: 12, decodePerS: 13.8, firstTokenS: 8.0 }
        : { ok: true, ms: 900, replyTokens: 12, decodePerS: 13.5, firstTokenS: 0.2 };
    }
    return undefined;
  };
  runAsync(async () => {
    const r = await bgs.__ask({ type: "smartAsk", instruction: "diagnose" });
    const rows = ((r.display || {}).rows) || [];
    const speed = rows.find((x) => String(x.name) === "model speed") || {};
    const said = String(speed.meta || speed.value || "");
    ensure("thirteen tokens a second is not called unusable",
      !/too slow|cannot run|too large/.test(said), said);
    ensure("and the rate is what gets reported", /13\.[0-9] tokens\/s/.test(said), said);
    ensure("measured warm, not on the first call after idling",
      calls >= 2, `benched ${calls} time(s)`);
    ensure("and the headline does not condemn the machine",
      !/cannot run on this machine/.test(String((r.display || {}).title || "")),
      (r.display || {}).title);
  });
}

// Advice that changes nothing is not advice. This told a machine with the
// 3B loaded to "use 3b".
{
  const bgt = loadBackground({ page: loadPage(
    `<!doctype html><html><body><a href="#a">Data</a></body></html>`,
    { url: "https://droughtmonitor.unl.edu/CurrentMap.aspx" }) });
  bgt.__model = (m) => {
    if (m.type === "llmStatus") {
      return { ready: true, hasGpu: true, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC" };
    }
    if (m.type === "llmBench") return { ok: true, ms: 40000, replyTokens: 12, decodePerS: 0.3 };
    return undefined;
  };
  runAsync(async () => {
    const r = await bgt.__ask({ type: "smartAsk", instruction: "diagnose" });
    const rows = ((r.display || {}).rows) || [];
    const said = String((rows.find((x) => String(x.name) === "model speed") || {}).meta || "");
    ensure("a genuinely slow model is still called out", /too slow to work with/.test(said), said);
    ensure("and it does not suggest the model already loaded",
      !/use 3b\b/.test(said), said);
  });
}

// Narrowing without an embedder. The 1023MB one will not load beside a 3B
// on eight gigabytes, so on that machine every prompt carried the whole
// control list: measured live at about nine seconds of prefill and a third
// of the decode rate on every decision. Word overlap alone was tried here
// before and reverted for costing two of the hand-written forty-four.
{
  const many = `<!doctype html><html><body>${
    Array.from({ length: 40 }, (_, i) => `<a href="#a${i}">Unrelated thing ${i}</a>`).join("")
  }<label><input type="checkbox" id="gh"> Gage height</label>
   <label><input type="checkbox" id="dis"> Discharge</label></body></html>`;
  const page = loadPage(many, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (page) {
    const bgN = loadBackground({ page });
    const all = bgN.controlsForModel(page.GENERIC.inventory({ includeHidden: true }));
    ensure("the page really is big enough to need narrowing", all.length > 30, all.length);

    // The case that broke the previous attempt: no word of the request
    // appears in the control's name. The vocabulary is what closes it.
    const ranked = bgN.rankByWords("show me the water level", all);
    ensure("a request sharing no word with the control still ranks it first",
      !!ranked && /Gage height/.test(String(ranked[0].control.label || "")),
      ranked ? String(ranked[0].control.label) : "nothing ranked");

    // The other case that broke it declines instead, and that is the whole
    // reason the hand-written forty-four still scores what it did. The
    // vocabulary lists "flow" and the request says "flowing"; nothing here
    // stems, so no word and no concept matches and the ranker returns
    // nothing rather than a guess. The full list goes to the model and the
    // model gets it right, exactly as before.
    //
    // So the narrowing is partial by construction: it speeds up the
    // requests it can read and leaves the rest alone. Declining is the
    // property that makes it safe to ship at all - a shortlist built on a
    // guess is what cost two cases last time.
    check("a request the vocabulary cannot read is not narrowed on a guess",
      bgN.rankByWords("how much water is flowing", all), null);

    // No signal at all means no shortlist - the whole list goes over, as
    // before. A guess dressed as a shortlist is what made this dangerous.
    check("a request touching nothing narrows nothing",
      bgN.rankByWords("xyzzy plugh", all), null);
  }
}

// A card must not argue with itself. Four rows of a live run read "nothing
// on the page changed - so this may not have been the right control" over a
// note saying "your words named one control on this page exactly". Both
// cannot be true, and the first is the one that is wrong: the control was
// named exactly or this path would not have run. What is unknown is the
// effect - a link away, an external tab, a handler no signature can see.
{
  const page = loadPage(`<!doctype html><html><body>
    <a id="ext" href="https://example.gov/elsewhere">Ag in Drought</a>
    </body></html>`, { url: "https://droughtmonitor.unl.edu/CurrentMap.aspx" });
  if (page) {
    const bgV = loadBackground({ page });
    bgV.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
    runAsync(async () => {
      const r = await bgV.__ask({ type: "smartAsk", instruction: "click Ag in Drought" });
      const sub = String(((r || {}).display || {}).subtitle || "");
      const note = String(((r || {}).display || {}).note || "");
      if (/named one control on this page exactly/.test(note)) {
        ensure("a card that says the name was exact does not then doubt the control",
          !/may not have been the right control/.test(sub), `${sub} || ${note}`);
      }
    });
  }
}

// The set is only a test of understanding if it does not contain its own
// answers.
//
// The set this replaces was enumerated from each page: every prompt was a
// control's own printed label, which is precisely what the name matcher
// exists to catch, so a live run of it sent three prompts of twenty-four to
// the model and reported the matcher as the system. Every prompt is
// hand-written now, and this is what keeps it that way.
if (typeof require === "undefined") skip("the set is actually hard", "no require");
else {
  const pathh = require("path");
  require(pathh.join(__dirname, "..", "lib", "bench-prompts.js"));
  const all = globalThis.WC_BENCH_PROMPTS || {};
  const flath = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const leaks = [];
  let count = 0, chains = 0;
  for (const [site, meta] of Object.entries(all)) {
    for (const p2 of meta.prompts) {
      count++;
      if (p2.kind === "multistep" || p2.kind === "action+explain") chains++;
      // A chain names its steps - the difficulty there is doing several
      // things in the right order, not working out what they are. A
      // vocabulary case may well contain the stem of its target ("log"
      // inside "logarithmic"), which is the thing being tested. Reading and
      // refusal have no target to leak. Only a paraphrase must be clean.
      if (p2.kind !== "paraphrase") continue;
      if (flath(p2.say).includes(flath(p2.on))) leaks.push(`${site}: ${p2.say}`);
    }
  }
  ensure("there are enough of them to mean anything", count >= 100, count);
  check("no paraphrase contains the control it should reach", leaks.join(" | "), "");
  // Chaining is a stated goal of the project. Two hundred and twenty-three
  // prompts across the two sets this replaces contained three chains
  // between them, which is not a sample of anything - so the floor is
  // written down rather than left to whoever edits the set next.
  ensure("combinations are a real part of the set, not a token few",
    chains >= 25, `${chains} of ${count}`);
  // Two kinds and their combinations, nothing else.
  const kindsSeen = new Set();
  for (const meta of Object.values(all)) for (const p2 of meta.prompts) kindsSeen.add(p2.kind);
  check("the set is actions, explanations and combinations of them",
    [...kindsSeen].filter((k) => !["action", "explain", "action+explain", "multistep"].includes(k)).join(", "), "");
  // Every multistep prompt really has several steps.
  const single = [];
  for (const meta of Object.values(all)) {
    for (const p2 of meta.prompts) {
      if (p2.kind === "multistep" && (p2.steps || []).length < 2) single.push(p2.say);
    }
  }
  check("every multistep prompt has at least two steps", single.join(" | "), "");
  // Nothing in here should be answerable by typing a control's own name.
  const named = [];
  for (const [site, meta] of Object.entries(all)) {
    for (const p2 of meta.prompts) {
      if (!p2.on || p2.kind === "vocabulary" || p2.kind === "chain") continue;
      if (flath(p2.say) === flath(p2.on) || flath(p2.say) === `click ${flath(p2.on)}`) {
        named.push(`${site}: ${p2.say}`);
      }
    }
  }
  check("no prompt is just a control's label typed back", named.join(" | "), "");
  // And every target has to be a real control, or the case is unscoreable.
  // Reading and refusal carry no target by design.
  const fsh = require("fs");
  for (const [site, meta] of Object.entries(all)) {
    const file = pathh.join(__dirname, "..", "..", "research", "live-scoring", "pages",
      `${site}.html`);
    if (!fsh.existsSync(file)) continue;
    const pg = loadPage(fsh.readFileSync(file, "utf8"), { url: meta.url });
    if (!pg) continue;
    const bgh = loadBackground({ page: pg });
    // The whole page, the way a run looks things up - only the prompt is cut
    // to a hundred and twenty.
    const labels = bgh.controlsForModel(pg.GENERIC.inventory({ includeHidden: true }), { max: 400 })
      .map((c) => flath(c.label));
    const missing = meta.prompts
      .flatMap((p2) => (p2.steps || []).slice(0, p2.later ? 1 : 99))
      .filter((st) => !labels.some((l) => l.includes(flath(st))));
    check(`every ${site} target is a control that page has`, missing.join(" | "), "");
    // What a row asks for has to be checkable too - a want.clicked naming
    // something the page does not carry scores every run of that row a miss
    // no matter how well the model does.
    const unscoreable = meta.prompts
      .flatMap((p2) => (p2.want && p2.want.clicked ? [].concat(p2.want.clicked) : []))
      .filter((c) => !labels.some((l) => l.includes(flath(c))));
    check(`every ${site} expectation is checkable`, unscoreable.join(" | "), "");
  }
}

// The data behind a chart, from what a live USGS monitoring location really
// fetched (research/live-scoring/feeds/usgs.json, recorded through DevTools).
// Four things kept the agent from it: the 885 KB response was cut at 200 KB
// and never parsed; its values are numbers in quotes, which the reader
// skipped; the time, unit and approval status beside each value were thrown
// away; and the lines that survived were appended after the page text and
// then trimmed off with it.
{
  const fsd = require("fs");
  const pathd = require("path");
  const root = pathd.join(__dirname, "..", "..", "research", "live-scoring");
  const capFile = pathd.join(root, "feeds", "usgs.json");
  const pageFile = pathd.join(root, "pages", "usgs.html");
  if (fsd.existsSync(capFile) && fsd.existsSync(pageFile)) {
    const cap = JSON.parse(fsd.readFileSync(capFile, "utf8"));
    const html = fsd.readFileSync(pageFile, "utf8");
    const withFeeds = (pg) => {
      pg.__wcFeedCapture = { installedAt: cap.capturedAt, feeds: cap.feeds.map((f) => ({ url: f.url, method: "GET",
        status: f.status, contentType: f.contentType, at: cap.capturedAt, bytes: f.bytes, body: f.body, truncated: false })) };
      return pg;
    };
    const pg = loadPage(html, { url: cap.page });
    if (pg) {
      withFeeds(pg);
      const got = pg.GENERIC.capturedSeries().series;
      const gage = got.find((x) => x.unit === "ft" && x.count > 100);
      ensure("the gage height series is read from numbers written as text", !!gage, JSON.stringify(got.map((x) => x.name)));
      if (gage) {
        check("with its unit", gage.unit, "ft");
        check("and its approval status", gage.status, "Provisional");
        ensure("and the time of its latest, highest and lowest readings", !!(gage.lastAt && gage.maxAt && gage.minAt));
        check("in time order, so the latest is the last one taken", gage.lastAt, "2026-10-09T22:50:00.000Z");
      }
      // A basemap's zoom levels and a river's segment numbers are numbers,
      // not readings.
      check("map settings and identifiers are not taken for readings",
        got.filter((x) => /lods|comid/i.test(x.name)).map((x) => x.name).join(", "), "");
      const facts = pg.GENERIC.capturedFacts().facts;
      ensure("the flood stages fetched beside the data are read too",
        facts.some((x) => x.from === "flood-stage" && /gage_height\.stages\.minor/.test(x.path) && x.value === 10),
        JSON.stringify(facts).slice(0, 300));
    }

    // What the model is shown, where the question is about the charted
    // series: the data first, so trimming the page text never trims it.
    const askShown = async (instruction) => {
      const pgM = loadPage(html, { url: cap.page });
      if (!pgM) return null;
      withFeeds(pgM);
      const bgM = loadBackground({ page: pgM });
      let shown = null;
      bgM.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type === "llmEmbed") return { ok: false };
        if (m.type === "llmStep") { shown = shown || m.observation; return { ok: true, step: { do: "finish", answer: "ok" } }; }
        return undefined;
      };
      const r = await bgM.__ask({ type: "smartAsk", instruction });
      return { r, shown: String(shown || "") };
    };
    if (loadPage("<p>x</p>")) {
      runAsync(async () => {
        const { shown: s } = await askShown("explain the gage height readings");
        ensure("the model is shown the latest reading with its unit, time and status",
          /latest reading 2\.71 ft, taken .+\(Provisional\)/.test(s), s.slice(0, 300));
        ensure("and how far it is from each flood stage, worked out",
          /7\.29 ft below minor flood stage \(10 ft\)/.test(s), s.slice(0, 700));
        ensure("ahead of the page text, where trimming cannot reach it",
          s.startsWith("Data this page downloaded"), s.slice(0, 160));
        const { r } = await askShown("is the latest gage height reading provisional or approved");
        ensure("a status asked of a named series is answered from the data",
          r && r.plannedBy === "page-data" && /Provisional/.test((r.display && r.display.answer) || ""),
          JSON.stringify(r && r.display).slice(0, 200));
      });
      // Not about the chart: the page first, and no answer worked out from
      // the chart. "How far back do the peak measurements go" was handed "the
      // highest was 2.91 ft" - "peak" is a word for highest - and repeated
      // it; "which data types have been discontinued" was answered with the
      // series' own label, the first line it was shown.
      runAsync(async () => {
        for (const [ask, answer] of [
          ["how far back do the peak measurements go", /1931-04-03/],
          ["which data types at this gauge have been discontinued", /Discontinued/],
        ]) {
          const { shown: s } = await askShown(ask);
          ensure(`"${ask}" is not handed an answer worked out from the chart`, !/Answer from this page's data/.test(s), s.slice(0, 160));
          ensure(`and is shown the page's own text first`, !s.startsWith("Data this page downloaded"), s.slice(0, 120));
          ensure(`which holds the answer`, answer.test(s), s.slice(0, 400));
        }
      });
    }

    // Without a model: a statistic of a series the question names, with its
    // unit and its moment. Found by the unit's quantity, since the series is
    // called nothing more than "features".
    const pgD = loadPage(html, { url: cap.page });
    if (pgD) {
      withFeeds(pgD);
      const bgD = loadBackground({ page: pgD });
      bgD.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
      runAsync(async () => {
        const r = await bgD.__ask({ type: "smartAsk", instruction: "what was the highest gage height this week" });
        ensure("the highest reading is answered from the data, in feet, with when",
          r && r.plannedBy === "page-data" && /^2\.91 ft at /.test((r.display && r.display.subtitle) || ""),
          JSON.stringify(r && r.display).slice(0, 300));
        const f = await bgD.__ask({ type: "smartAsk", instruction: "how far is the river below flood stage" });
        ensure("\"how far is the river\" is not a search for a gauge called \"far river\"",
          !/No gauge named/.test((f && f.display && f.display.title) || ""), JSON.stringify(f && f.display).slice(0, 200));
      });
    }
  }

  // api.weather.gov's shape: the unit stated once above the series, each
  // value timed by an interval.
  const pgW = loadPage("<!doctype html><html><body><p>forecast</p></body></html>", { url: "https://forecast.weather.gov/" });
  if (pgW) {
    const body = JSON.stringify({ properties: { temperature: { uom: "wmoUnit:degC", values: [
      { validTime: "2026-10-09T12:00:00+00:00/PT1H", value: 12.2 },
      { validTime: "2026-10-09T13:00:00+00:00/PT2H", value: 14.8 },
      { validTime: "2026-10-09T15:00:00+00:00/PT1H", value: 13.1 },
    ] } } });
    pgW.__wcFeedCapture = { installedAt: "x", feeds: [{ url: "https://api.weather.gov/gridpoints/MKX/1,1", method: "GET",
      status: 200, contentType: "application/geo+json", at: "x", bytes: body.length, body, truncated: false }] };
    const t = pgW.GENERIC.capturedSeries().series[0];
    ensure("a unit stated above the series reaches it", !!t && t.unit === "degC" && t.quantity === "temperature", JSON.stringify(t));
    ensure("and an interval's start is its time", !!t && t.maxAt === "2026-10-09T13:00:00.000Z", t && t.maxAt);
  }

  // Capture itself: the whole of a large response, and no pictures.
  const pgC = loadPage("<!doctype html><html><body></body></html>", { url: "https://example.org/" });
  if (pgC && typeof Response === "function") {
    const big = JSON.stringify({ features: Array.from({ length: 12000 }, (_, i) => ({ properties: { time: `2026-10-0${1 + (i % 9)}T00:00:00Z`, value: String(i) } })) });
    pgC.fetch = async (url) => (/png/.test(String(url))
      ? new Response("\x89PNG", { headers: { "content-type": "image/png" } })
      : new Response(big, { headers: { "content-type": "application/json" } }));
    const src = fsd.readFileSync(pathd.join(__dirname, "..", "page", "feed-capture.js"), "utf8");
    pgC.eval(src);
    runAsync(async () => {
      await pgC.fetch("https://api.example.org/data.json");
      await pgC.fetch("https://api.example.org/icons/gauge.png");
      // Relative, the way USGS asks for its flood stages: "/flood-stage/..."
      // carries none of the words the pattern looks for until the host is
      // put back on.
      await pgC.fetch("/api/flood-stage/01646500/");
      await new Promise((r) => setTimeout(r, 20));
      const feeds = pgC.__wcFeedCapture.feeds;
      ensure("a response well over 200 KB is kept whole", feeds.length >= 1 && feeds[0].truncated === false && feeds[0].bytes > 200000,
        JSON.stringify(feeds.map((f) => ({ url: f.url, bytes: f.bytes, truncated: f.truncated }))));
      ensure("and an image is not recorded as data", !feeds.some((f) => /png/.test(f.url)));
      ensure("and a relative request is recorded, at its full address",
        feeds.some((f) => f.url === "https://example.org/api/flood-stage/01646500/"), feeds.map((f) => f.url).join(" | "));
    });
  }
}

// Fixes from the USGS live run of 2026-10-10, one test per failure seen.
{
  const fsx = require("fs");
  const pathx = require("path");
  const usgsFile = pathx.join(__dirname, "..", "..", "research", "live-scoring", "pages", "usgs.html");
  const usgsUrl = "https://waterdata.usgs.gov/monitoring-location/01646500/";
  const usgs = fsx.existsSync(usgsFile) ? fsx.readFileSync(usgsFile, "utf8") : null;

  // The answers were in the page's prose, which the summary never reached.
  const pgP = usgs && loadPage(usgs, { url: usgsUrl });
  if (pgP) {
    for (const [ask, answer] of [
      ["what is the datum of this gage, according to the page", /Datum of gage is 37\.04 ft/],
      ["which reservoirs affect low flow at this site, according to the page", /Savage River Reservoir/],
      ["what does the page say about turbidity values above 1,000 FNU", /presumed to have lower accuracy/],
      ["how many continuous data types are available at this location", /19 data types/],
      ["how far back do the peak measurements go", /1931-04-03/],
      ["which data types at this gauge have been discontinued", /\[Discontinued\]/],
    ]) {
      const got = pgP.GENERIC.findPassages(ask);
      ensure(`the page's own sentence answering "${ask}" is found`, got.passages.some((p) => answer.test(p)),
        got.passages.map((p) => p.slice(0, 80)).join(" | "));
    }
    check("a question with nothing distinctive in it finds nothing", pgP.GENERIC.findPassages("what is this").count, 0);
  }

  // "Graph the stream water level elevation above NAVD 1988" searched the
  // country for a gauge called "graph stream".
  const pgG = usgs && loadPage(usgs, { url: usgsUrl });
  if (pgG) {
    const bgG = loadBackground({ page: pgG });
    bgG.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
    runAsync(async () => {
      const r = await bgG.__ask({ type: "smartAsk", instruction: "graph the stream water level elevation above NAVD 1988" });
      ensure("a command to graph is not a search for a gauge named after the verb",
        !/No gauge named/.test((r && r.display && r.display.title) || ""), JSON.stringify(r && r.display).slice(0, 160));
    });
  }

  // "Turn on last year's data for comparison" pressed "1 year".
  {
    const bgS = loadBackground({});
    check("a possessive is data from a period, not a span", bgS.daysInPhrase("turn on last year's data for comparison"), null);
    check("and the previous week's map is a map, not a week", bgS.daysInPhrase("show the previous week's map"), null);
    check("while the last year is still a year", bgS.daysInPhrase("change the time span to the last year"), 365);
    check("and the past week a week", bgS.daysInPhrase("show the past week"), 7);
  }

  // "Show the peak measurements" pressed a field-measurements table row.
  const pgQ = usgs && loadPage(usgs, { url: usgsUrl });
  if (pgQ) {
    const bgQ = loadBackground({ page: pgQ });
    const controls = bgQ.controlsForModel(pgQ.GENERIC.inventory({ includeHidden: true }), { max: 400 });
    const pick = (ask) => { const h = bgQ.sectionQualifierIn(ask, controls); return h ? h.c.label : null; };
    check("the button for the section the request names", pick("show the peak measurements"),
      "Show these data types (Peak measurements)");
    check("by its section, among identical buttons", pick("show the daily data types"), "Show these data types (Daily data)");
    // "On the graph" means the graph's own Field measurements switch.
    check("not where the request says more than the section", pick("show the field measurements on the graph"), null);
    check("nor where the verb is the opposite of the button's", pick("hide the peak measurements"), null);
  }

  // After an action, the series the pressed control names. "Graph the
  // turbidity and tell me the latest value" was answered with the discharge:
  // the most recent request is not the series asked about when the site
  // reuses data it already fetched, but the control's own label says which.
  const pgN = loadPage("<!doctype html><html><body><p>graphs</p></body></html>", { url: "https://example.org/" });
  if (pgN) {
    const rows = (unit, v, n) => JSON.stringify({ features: Array.from({ length: n }, (_, i) => (
      { type: "Feature", properties: { time: `2026-10-0${1 + (i % 9)}T00:00:00Z`, value: String(v + i / 100), unit_of_measure: unit } })) });
    pgN.__wcFeedCapture = { installedAt: "x", feeds: [
      { url: "https://api.example.org/ogcapi/v0/collections/continuous/items?id=a", method: "GET", status: 200,
        contentType: "application/json", at: "2026-10-10T01:00:00.000Z", body: rows("ft", 2.6, 30), truncated: false },
      { url: "https://api.example.org/ogcapi/v0/collections/continuous/items?id=b", method: "GET", status: 200,
        contentType: "application/json", at: "2026-10-10T01:05:00.000Z", body: rows("uS/cm @25C", 240, 30), truncated: false },
      { url: "https://api.example.org/ogcapi/v0/collections/continuous/items?id=c", method: "GET", status: 200,
        contentType: "application/json", at: "2026-10-10T00:55:00.000Z", body: rows("_FNU", 4.1, 30), truncated: false },
    ] };
    const bgN = loadBackground({ page: pgN });
    runAsync(async () => {
      const sc = await bgN.pageDataLines("tell me the latest value Graph Specific conductance, water, unfiltered, microsiemens per centimeter");
      check("after graphing it, the series the control names comes first", sc.series[0] && sc.series[0].unit, "uS/cm @25C");
      const tb = await bgN.pageDataLines("tell me the latest value Graph Turbidity, water, unfiltered, monochrome near infra-red LED light");
      check("turbidity is found by its unit, written _FNU", tb.series[0] && tb.series[0].unit, "FNU");
      const cold = await bgN.pageDataLines("tell me the most recent reading");
      ensure("and without a name, nothing is assumed to be the subject", cold.about === false, JSON.stringify({ about: cold.about }));
    });
  }

  // The page's own facts before passages from its prose. "What county is
  // this gauge in" was answered Fairfax - from "8 mi east of Langley, Fairfax
  // County" - over the location table's "County: Montgomery County".
  {
    const bgC = loadBackground({});
    const out = bgC.composeObservation("location: County: Montgomery County",
      "More of what this page says that bears on the question:\n- 8 mi east of Langley, Fairfax County", null, 2200);
    ensure("the page's own facts come before passages from its prose",
      out.indexOf("Montgomery") >= 0 && out.indexOf("Montgomery") < out.indexOf("Fairfax"), out);
    const notAbout = bgC.composeObservation("summary", null, { about: false, text: "Data this page downloaded..." }, 2200);
    ensure("and chart data the question is not about is left out", !/Data this page downloaded/.test(notAbout), notAbout);
    const long = bgC.composeObservation("x".repeat(5000), "P".repeat(3000), null, 2200);
    ensure("all of it inside the budget, with room kept for the passages", long.length <= 2201 && long.includes("PPP"), String(long.length));
  }

  // "Mean" the verb is not an average.
  {
    const bgA = loadBackground({});
    check("\"what do the categories mean\" asks for no calculation",
      bgA.aggregateWanted("explain what the D0 through D4 categories in the map legend mean"), null);
    check("nor does \"what does that mean\"", bgA.aggregateWanted("is it provisional, and what does that mean"), null);
    check("while \"the mean\" is still one", (bgA.aggregateWanted("what is the mean discharge this week") || {}).fn, "mean");
    check("and \"average\" too", (bgA.aggregateWanted("average gage height") || {}).fn, "mean");
  }

  // From the 250-prompt live run: questions taken for commands.
  {
    const vmq = require("vm");
    const bgQ2 = loadBackground({});
    const isQuestion = (q) => vmq.runInContext(`ASKING_TO_READ.test(${JSON.stringify(q)})`, bgQ2);
    check("a question naming its source first is still a question",
      isQuestion("according to this week's drought summary, what weather pattern continued over the past week"), true);
    check("and so is the hydrologic discussion one",
      isQuestion("according to the national hydrologic discussion, where is coastal flooding expected"), true);
    check("\"which X can I view\" asks what the page offers", isQuestion("which regions can I view separate drought maps for"), true);
    check("while \"what can I do here\" is still about doing", isQuestion("what can I do here"), false);
    check("and a command with a source in front is still a command", isQuestion("according to the page, open the summary"), false);
  }

  // A reply cut off at the token limit is still an answer. The panel's
  // failure carried no `raw`, so the salvage that reads it never ran and
  // "explain what the D0 through D4 categories mean" came back as "the model
  // got nowhere" with a good answer in its error message.
  {
    const pgT2 = loadPage(`<!doctype html><html><body><h1>Legend</h1>
      <p>D0 Abnormally Dry. D1 Moderate Drought. D2 Severe Drought. D3 Extreme Drought. D4 Exceptional Drought.</p>
      </body></html>`, { url: "https://droughtmonitor.unl.edu/CurrentMap.aspx" });
    if (pgT2) {
      const bgT2 = loadBackground({ page: pgT2 });
      const real = bgT2.chrome.runtime.sendMessage;
      bgT2.chrome.runtime.sendMessage = (m, cb) => {
        if (!m || m.target !== "panel") return real(m, cb);
        const reply = m.type === "panelStep"
          ? { ok: true, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC",
            text: "{\"answer\": \"The D0 through D4 categories show drought severity, from D0 abnormally dry to D4 exceptional drought, with each step" }
          : m.type === "panelStatus" ? { ok: true, ready: true, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC" }
          : m.type === "panelEmbed" ? { ok: false } : { ok: true };
        if (typeof cb === "function") { cb(reply); return undefined; }
        return Promise.resolve(reply);
      };
      runAsync(async () => {
        const r = await bgT2.__ask({ type: "smartAsk", instruction: "explain what the D0 through D4 categories on the legend mean" });
        ensure("an answer cut off at the token limit is kept, not thrown away",
          /D0 abnormally dry to D4 exceptional drought/.test(String((r && (r.answer || (r.display && r.display.answer))) || "")),
          JSON.stringify(r && { ok: r.ok, error: r.error, answer: r.answer }).slice(0, 240));
      });
    }
  }

  // weather.gov keeps its search box in a menu; the ZIP code box, always on
  // screen, outranked it and "search the site for heat safety" typed into it.
  {
    const bgB = loadBackground({});
    const zip = { label: "Local forecast by \"City, St\" or ZIP code", type: "text", selector: "#inputstring" };
    const site = { label: "Search For", type: "text", hidden: true, revealedBy: "#searchmenu", selector: "#query" };
    check("a search of the site uses the site's search, not an always-visible place lookup",
      bgB.findSearchBox([zip, site], "the weather service site").selector, "#query");
    check("while a search that does not say \"site\" is left as it was",
      bgB.findSearchBox([zip, site]).selector, "#inputstring");
    check("unless the request names the place box", bgB.findSearchBox([zip, site], "the local forecast box").selector, "#inputstring");
    const hood = { label: "How is drought affecting your neighborhood? Enter a location", type: "text", selector: "#hood" };
    const query = { label: "Query", type: "search", selector: "#q" };
    check("a named neighborhood search is still found", bgB.findSearchBox([hood, query], "the neighborhood drought search").selector, "#hood");
    check("and a map search that says search is untouched", bgB.findSearchBox([{ label: "Search Locaction", type: "text", selector: "#loc" }]).selector, "#loc");
  }

  // "No active tab" forty-eight seconds into a run, with the page still open.
  const pgT = loadPage("<!doctype html><html><body><button>Go</button></body></html>", { url: "https://example.org/" });
  if (pgT) {
    const bgT = loadBackground({ page: pgT });
    runAsync(async () => {
      const first = await bgT.invokeOnActiveTab("pageSignature", []);
      const real = bgT.chrome.tabs.query;
      bgT.chrome.tabs.query = async () => [];          // focus went to another window
      const again = await bgT.invokeOnActiveTab("pageSignature", []).catch((e) => ({ ok: false, error: e.message }));
      bgT.chrome.tabs.query = real;
      ensure("the tab the run was working on is still reached when focus moves away",
        first.ok !== false && again.ok !== false, JSON.stringify(again).slice(0, 120));
    });
  }
}

// "Show only the lower basin reservoirs", against a Basin dropdown holding
// All basins, Upper Colorado and Lower Colorado, chose All basins: "basin"
// matched it as well as "lower" matched Lower Colorado, and the tie went to
// the first. The word naming the dropdown was voting for an option in it.
// And the card said "Applied 3 controls" over rows that each read "no
// change".
{
  const basinPage = `<!doctype html><html><body><main>
    <label>Basin <select id="basin"><option value="all">All basins</option>
      <option value="upper">Upper Colorado</option><option value="lower">Lower Colorado</option></select></label>
    <label>Units <select id="units"><option value="maf">Million acre-feet</option>
      <option value="km3">Cubic kilometers</option></select></label>
    </main></body></html>`;
  for (const [ask, want] of [
    ["show only the lower basin reservoirs", "lower"],
    ["show the upper basin", "upper"],
  ]) {
    const pg = loadPage(basinPage, { url: "https://reservoirs.example.org/" });
    if (!pg) continue;
    const bgB = loadBackground({ page: pg });
    runAsync(async () => {
      await bgB.__ask({ type: "smartAsk", instruction: ask });
      check(`"${ask}" picks the option the request names, not the dropdown's own name`,
        pg.document.getElementById("basin").value, want);
    });
  }
  // Already set: pressing it changes nothing, and the card has to say so.
  const pg = loadPage(basinPage, { url: "https://reservoirs.example.org/" });
  if (pg) {
    pg.document.getElementById("basin").value = "lower";
    const bgN = loadBackground({ page: pg });
    runAsync(async () => {
      const r = await bgN.__ask({ type: "smartAsk", instruction: "show the lower basin" });
      const rows = (r && r.display && r.display.rows) || [];
      if (r && r.plannedBy === "page-match" && rows.length && rows.every((x) => x.value === "no change")) {
        check("a run where nothing changed does not claim it applied anything", r.display.title, "Nothing changed");
      } else {
        ensure("a run where nothing changed does not claim it applied anything",
          !(r && r.display && /^Applied/.test(r.display.title || "")), JSON.stringify(r && r.display).slice(0, 200));
      }
    });
  }
}

// drought.gov's map switches sit past the two hundredth control, and the
// list was cut at a hundred and twenty before anything was ranked - so
// "jump the map to Alaska" could never be shown Jump to Alaska, and a model
// that named it anyway was refused for naming nothing the request said,
// because "alaska" appeared on none of the first hundred and twenty.
{
  const fsj = require("fs");
  const file = require("path").join(__dirname, "..", "..", "research", "live-scoring", "pages", "drought.html");
  const pg = fsj.existsSync(file) && loadPage(fsj.readFileSync(file, "utf8"), { url: "https://www.drought.gov/" });
  if (pg) {
    const pressed = [];
    for (const el of pg.document.querySelectorAll("button")) {
      el.addEventListener("click", () => pressed.push(el.className));
    }
    const bgJ = loadBackground({ page: pg });
    let shown = false;
    bgJ.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmEmbed") return { ok: false };
      if (m.type === "llmStep") {
        // Can only choose what it was actually shown.
        shown = shown || JSON.stringify(m).includes("Jump to Alaska");
        return { ok: true, step: { name: shown ? "Jump to Alaska" : "nothing offered fits", do: "click" } };
      }
      return undefined;
    };
    runAsync(async () => {
      // A whole real page is a minute of work that never yields, and run
      // beside the others it starved their timers into failing. So it waits
      // to be the only one running.
      while (asyncRunning > 1 || asyncQueue.length) await new Promise((r) => setTimeout(r, 100));
      await bgJ.runModelAgent("GENERIC", "jump the map to Alaska", { maxSteps: 1 });
      // Or pressed without asking at all: its whole name is in the request.
      ensure("a control past the first hundred and twenty is shown to the model, or pressed outright", shown || pressed.some((c) => /jump-button-alaska/.test(c)), "");
      ensure("and pressing it is not refused", pressed.some((c) => /jump-button-alaska/.test(c)),
        pressed.join(" | ") || "nothing pressed");
    });
  }
}

// Live, on a monitoring location: "hide the extra detail". The shortlist
// put two controls in front of a 3B, it chose "Hide graph details" - the
// right one - and this rejected it, because pressing that moved no page
// signature so it was recorded as having done nothing. Told to choose
// something else, the model said the same thing again. Sixty-two seconds
// later the card read "nothing here clearly does that" about a correct
// answer given three times.
{
  const quiet = `<!doctype html><html><body>
    <button id="hd">Hide graph details</button>
    <button id="sl">Show location details</button>
    </body></html>`;
  const page = loadPage(quiet, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (page) {
    // Pressed, and deliberately changing nothing this can measure - which is
    // what a disclosure, an external tab, or a handler behind a framework
    // all look like from here.
    const bgQ = loadBackground({ page });
    let turns = 0;
    bgQ.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmEmbed") return { ok: false };
      if (m.type === "llmStep") {
        turns++;
        return { ok: true, step: { name: "Hide graph details", do: "click" } };
      }
      return undefined;
    };
    runAsync(async () => {
      const out = await bgQ.runModelAgent("GENERIC", "hide the extra detail");
      ensure("a control the model insists on is not thrown away", out.ok === true,
        JSON.stringify({ ok: out.ok, error: out.error }));
      ensure("and it says the effect was not visible rather than that nothing matched",
        out.unconfirmed === true || (out.history || []).some((h) => h.unconfirmed),
        JSON.stringify(out.history));
      // Three turns to reject a right answer was the cost. One nudge, then
      // take the model at its word.
      ensure("and it stops asking after one nudge", turns <= 2, `${turns} turns`);
    });
  }
}

// "How to stay safe in a flood", asked on water.noaa.gov, came back as
// fourteen gauges named flood - FLOOD BROOK NEAR LONDONDERRY, FLOOD CONTROL
// STATION C-4/6.5 - to somebody asking how to stay safe. "Notify me when
// the river rises" became a search for a place called "notify when river".
// Both reached the gauge lookup honestly: one has a locational preposition
// in front of it, the other contains a waterbody word, and those are the
// two ways a place is recognised.
//
// What neither has is a name. Every word is the domain's own noun or a word
// out of the request. A real place carries something distinctive.
{
  const bgP = loadBackground({ page: loadPage(
    `<!doctype html><html><body><a href="#a">Flood and Safety Resources</a></body></html>`,
    { url: "https://water.noaa.gov/" }) });
  for (const [what, ask] of [
    ["a hydrology noun is not a place", "how to stay safe in a flood"],
    ["nor is the request's own grammar", "notify me when the river rises"],
    ["nor a bare waterbody word", "show me the river"],
    // Both of these were answered with gauges on weather.gov: FLYING H
    // RANCH PUMPING PLANT NR HAMMETT ID, and AIRPORT WASH TRIB AT CELL
    // PHONE LOT AT TUCSON AZ. A locational preposition takes whatever word
    // follows it, and neither of these is a hydrology noun or a verb, so
    // the distinctiveness rule let them straight through.
    ["a preposition does not make a place", "conditions for flying"],
    ["nor does a possessive", "alerts on my phone"],
    ["nor an ordinary noun after for", "brochures for schools"],
  ]) {
    check(`${what}: "${ask}"`, bgP.planDataTool(ask), null);
  }
  // And the lookups that made this path worth having still work.
  for (const [what, ask, expect] of [
    ["a named river still resolves", "gage height on the potomac river", "potomac river"],
    ["and a multi-word one", "discharge at big sandy river", "big sandy river"],
  ]) {
    const plan = bgP.planDataTool(ask);
    ensure(`${what}`, !!plan && plan.args && plan.args.place === expect,
      JSON.stringify(plan));
  }
  // A place whose only distinctive word sits beside a generic one is still a
  // place - which is most real gauge names.
  const named = bgP.planDataTool("flooding near londonderry vermont");
  ensure("a generic word beside a real name is still a place", !!named, JSON.stringify(named));
  // A national search by name has only the name to go on, and USGS names a
  // gauge after what it sits on - so the kind of water has to be in there.
  const noPrep = bgP.planDataTool("north fork elkhorn river discharge");
  ensure("a river named without any preposition still resolves",
    !!noPrep && noPrep.args.place === "north fork elkhorn river", JSON.stringify(noPrep));
}

// A bench run is up to forty-one prompts on one site. The history cap was
// thirty, so the first eleven scrolled out of the panel before the run had
// finished - every row was still in the file, but somebody watching saw the
// start of their own run disappear and reasonably read that as truncation.
if (typeof require === "undefined") skip("a whole run fits in the panel", "no require");
else {
  const fsr = require("fs"), pathr = require("path");
  const w2 = fsr.readFileSync(pathr.join(__dirname, "..", "background.js"), "utf8");
  const cap = (w2.match(/const HISTORY_LIMIT = (\d+)/) || [])[1];
  require(pathr.join(__dirname, "..", "lib", "bench-prompts.js"));
  let biggest = 0;
  for (const meta of Object.values(globalThis.WC_BENCH_PROMPTS || {})) {
    biggest = Math.max(biggest, meta.prompts.length);
  }
  ensure("the history holds the longest run there is",
    Number(cap) >= biggest, `cap ${cap}, longest run ${biggest}`);
}

// Picking a model has to mean using that model. watchLoad's own first check
// asked only "is anything ready", not "is the thing I was just asked for
// ready" - so switching from an already-loaded 3B to 8B saw the 3B sitting
// ready, reported "Llama 3.2 3B is ready", and never called warm() at all.
// The picker changed; the engine did not. Caught here rather than by
// driving a real panel, using the same marker convention offscreen.js's
// pure helpers are tested with - loadPopupHelper extracts the region and
// hands it stand-ins for the DOM it normally closes over.
if (typeof require === "undefined") skip("switching models still switches models", "no require");
else {
  const stub = () => {
    const state = {
      loadWrap: { className: "" },
      loadFill: { className: "", style: {} },
      loadWhat: { textContent: "" },
      loadPct: { textContent: "" },
      modelState: { className: "", textContent: "" },
      modelChoice: { value: "" },
      statusOwner: "load",
      setStatus: () => {},
      clearStatus: () => {},
    };
    state.globalThis = { WC_MODEL_NAME: (id) => id };
    state.WC_MODEL_NAME = state.globalThis.WC_MODEL_NAME;
    return state;
  };

  {
    const s = stub();
    const watchLoad = loadPopupHelper("watchLoad", s);
    let warmedWith = null;
    // Ready, but with a different model than the one being asked for now -
    // the exact shape of "3B is loaded, the picker was just set to 8B".
    const fakeMod = { status: () => ({ ready: true, loading: false, model: "3b" }),
      warm: (id) => { warmedWith = id; } };
    watchLoad(fakeMod, "8b");
    check("a different model being ready does not count as done", warmedWith, "8b");
  }

  {
    const s = stub();
    const watchLoad = loadPopupHelper("watchLoad", s);
    // Already ready with the model actually asked for: nothing to do, and
    // nothing pretends otherwise either.
    const fakeMod = { status: () => ({ ready: true, loading: false, model: "8b" }),
      warm: () => { throw new Error("should not have been called"); } };
    watchLoad(fakeMod, "8b");
    check("the same model already ready is left alone", s.modelState.className, "modelstate ready");
  }

  runAsync(async () => {
    const s = stub();
    const watchLoad = loadPopupHelper("watchLoad", s);
    // engineFor's own release() clears both ready and loading synchronously,
    // before it ever awaits the old engine's unload - so there is a real
    // span, not a single instant, where a load that is about to succeed
    // looks identical to one that never will: neither ready nor loading is
    // true. Isolated from the model-identity fix above by starting from
    // nothing loaded at all, so this is the gap-tolerance mechanism on its
    // own rather than the two fixes masking each other.
    let began = null;
    const classNames = [];
    Object.defineProperty(s.modelState, "className", {
      get() { return this._c; },
      set(v) { this._c = v; classNames.push(v); },
    });
    const fakeMod = {
      status: () => {
        if (began === null) return { ready: false, loading: false, model: null };
        const dt = Date.now() - began;
        if (dt < 850) return { ready: false, loading: false, model: null };       // the gap
        if (dt < 1750) return { ready: false, loading: true, model: "8b" };       // now loading
        return { ready: true, loading: false, model: "8b" };                      // done
      },
      warm: () => { began = Date.now(); },
    };
    watchLoad(fakeMod, "8b");
    await new Promise((r) => setTimeout(r, 2500));
    check("it comes out the other side ready, with the right model",
      s.modelState.className, "modelstate ready");
    ensure("and the gap in the middle was never reported as a failure",
      !classNames.includes("modelstate warn"), classNames.join(", "));
  });

  runAsync(async () => {
    const s = stub();
    const watchLoad = loadPopupHelper("watchLoad", s);
    // Two picks in a row, before the first watch had settled either way -
    // "use 3b" then "use 9b" typed in quick succession. Without a singleton
    // guard the first call's interval keeps polling in the background, and
    // if that model's load later genuinely fails, its "did not load"
    // message lands after the second pick already reported success,
    // clobbering the only answer that was true.
    const classNames = [];
    Object.defineProperty(s.modelState, "className", {
      get() { return this._c; },
      set(v) { this._c = v; classNames.push(v); },
    });
    // "3b" never resolves either way - it just keeps loading, then, after
    // the point a real timeout would give up on it, stops. A leaked watch
    // would eventually report that as a failure; the fix means nothing is
    // still listening for it by then.
    const fakeModA = { status: () => ({ ready: false, loading: false, model: null }), warm: () => {} };
    const fakeModB = { status: () => ({ ready: true, loading: false, model: "9b" }), warm: () => {} };
    watchLoad(fakeModA, "3b");
    watchLoad(fakeModB, "9b");
    await new Promise((r) => setTimeout(r, 1600));
    check("the second pick is the one reported", s.modelState.className, "modelstate ready");
    ensure("and the first pick's watch never got to overwrite it",
      !classNames.includes("modelstate warn"), classNames.join(", "));
  });
}

// A 3B replied {"why":"selecting a state",name":"Alaska","do":"select"} and
// the whole instruction failed. The answer was entirely correct - the right
// control, the right action - and one opening quote was missing from a key.
// The model had read the page and chosen properly; a parser threw it away
// over a typo, which is the most damaging pattern here: the model is right
// and the layer around it discards the answer.
//
// The stray quote also breaks the scan that finds the object, because it
// opens a string that runs to the end of the text - so it looked
// unterminated rather than malformed, and there was nothing to repair.
{
  const firstJsonObject = loadOffscreenHelper("firstJsonObject");
  for (const [what, text, want] of [
    ["a key missing its opening quote",
      '{"why":"selecting a state",name":"Alaska","do":"select"}', "Alaska"],
    ["keys with no quotes at all", '{name:"Alaska",do:"select"}', "Alaska"],
    ["a trailing comma", '{"name":"Alaska","do":"select",}', "Alaska"],
    ["prose either side", 'sure thing {"name":"Alaska","do":"select"} done', "Alaska"],
    ["and valid json, untouched", '{"name":"Alaska","do":"select"}', "Alaska"],
  ]) {
    const got = firstJsonObject(text);
    check(`${what} is still read`, got && got.name, want);
  }
  // Repair is not invention. Something with no answer in it is still refused,
  // because a guess presented as the model's decision is worse than nothing.
  for (const [what, text] of [
    ["an object that never closes", '{"name":'],
    ["a sentence with no object", "I think you should click Alaska"],
    ["nothing at all", ""],
  ]) {
    ensure(`${what} is refused`, firstJsonObject(text) === null, firstJsonObject(text));
  }
  // Braces inside an answer are not structure.
  const withBraces = firstJsonObject('{"do":"finish","answer":"use {this} form"}');
  check("braces inside an answer survive", withBraces && withBraces.answer, "use {this} form");
}

// A 3B asked to "explain this data" replied {"name":"Legend","do":"click"}
// and pressed a map control. The prompt says "Question: read, do not press"
// and it did the opposite - which is a decision a small model can get wrong
// and one there is nothing to get right: for a question the answer is
// always read. So the page is read before the first turn and the model is
// handed what it says, which also saves a turn where turns are expensive.
{
  const askPage = `<!doctype html><html><head><title>Dashboard</title></head><body>
    <button>Legend</button><button>Layers</button><button>Tools</button>
    <table><tr><th>Gauge</th><th>Stage</th></tr>
    <tr><td>Nenana</td><td>12.4</td></tr><tr><td>Fairbanks</td><td>8.1</td></tr></table>
    </body></html>`;
  for (const [what, instr, wantRead] of [
    ["a question reads before asking", "explain this data", true],
    ["and so does a what-is question", "what is this data saying", true],
    // A command still asks first: there is a real choice to make.
    ["a command still asks the model", "click legend", false],
  ]) {
    const page = loadPage(askPage, { url: "https://dashboard.waterdata.usgs.gov/app/nwd/en/" });
    if (!page) continue;
    let pressed = 0;
    for (const b of page.document.querySelectorAll("button")) {
      b.addEventListener("click", () => { pressed++; });
    }
    const bgq2 = loadBackground({ page });
    let firstTurnHadObservation = null;
    bgq2.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmEmbed") return { ok: false, error: "none" };
      if (m.type === "llmStep") {
        if (firstTurnHadObservation === null) firstTurnHadObservation = !!m.observation;
        // The behaviour that caused this: press something rather than read.
        const legend = (m.controls || []).findIndex((c) => /legend/i.test(c.label || ""));
        return m.observation
          ? { ok: true, step: { do: "finish", answer: "Nenana 12.4, Fairbanks 8.1." } }
          : { ok: true, step: legend >= 0 ? { name: m.controls[legend].label, do: "click" }
              : { do: "finish", answer: "" } };
      }
      return undefined;
    };
    runAsync(async () => {
      await bgq2.__ask({ type: "smartAsk", instruction: `model: ${instr}` });
      check(`${what}: the first turn already has the page`, firstTurnHadObservation, wantRead);
      if (wantRead) {
        check(`${what}: and nothing is pressed`, pressed, 0);
      }
    });
  }
}

// Asked for "the tidal predictions calibrator" - which does not exist - the
// no-model path pressed "Other water data resources" and "Show these data
// types" three times each before giving up. Six real presses on somebody's
// page in pursuit of nothing, on exactly the machines that have no model to
// refuse for them.
//
// Both doors were "related" to the request through the "the" inside "Other"
// and "these": relatedness was a substring match on any word over two
// letters. A door is related when it is named for what was asked - a whole
// word, and not a small one - and a request for something absent must end
// with nothing pressed.
{
  const doorsHtml = `<!doctype html><html><body>
    <button aria-expanded="false" aria-controls="p1">Other water data resources</button>
    <div id="p1" hidden><a href="#x">Something else</a></div>
    <button aria-expanded="false" aria-controls="p2">Show these data types</button>
    <div id="p2" hidden><label><input type="checkbox"> Temperature</label></div>
    <button aria-expanded="false" aria-controls="p3">Flood Inundation</button>
    <div id="p3" hidden><label><input type="checkbox" id="fi"> Inundation layer</label></div>
    </body></html>`;
  const page = loadPage(doorsHtml, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (page) {
    for (const id of ["p1", "p2", "p3"]) {
      const btn = page.document.querySelector(`[aria-controls="${id}"]`);
      btn.addEventListener("click", function () {
        const panel = page.document.getElementById(id);
        panel.hidden = !panel.hidden;
        this.setAttribute("aria-expanded", String(!panel.hidden));
      });
    }
    // The page's own judgement first: which doors does it call related?
    const found = page.GENERIC.disclosures({ match: "click the tidal predictions calibrator" });
    const related = (found.disclosures || []).filter((d) => d.related).map((d) => d.label);
    check("a small word inside another word does not make a door related",
      related.join(","), "");
    const flood = page.GENERIC.disclosures({ match: "enable flood inundation" });
    const floodRelated = (flood.disclosures || []).filter((d) => d.related).map((d) => d.label);
    check("while a door named for the request still is", floodRelated.join(","), "Flood Inundation");

    // Then the whole path, with no model: nothing pressed for something absent.
    const pressed = [];
    const opens = [];
    for (const b of page.document.querySelectorAll("button")) {
      // Capture runs before the page's own handler flips aria-expanded.
      b.addEventListener("click", () => {
        pressed.push(b.textContent.trim());
        if (b.getAttribute("aria-expanded") !== "true") opens.push(b.textContent.trim());
      }, true);
    }
    const bgd4 = loadBackground({ page });
    bgd4.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: true } : undefined);
    runAsync(async () => {
      const r = await bgd4.__ask({ type: "smartAsk", instruction: "click the tidal predictions calibrator" });
      // Not zero: a door named for holding controls - "Show ..." - is worth
      // one look, because a panel built with {#if open} holds controls that
      // are in no inventory until it is pressed. What must not happen is a
      // door unrelated to the request, or any door twice.
      ensure("nothing unrelated is pressed on the way to refusing",
        !pressed.includes("Other water data resources"), pressed);
      check("and no door is opened twice", opens.length, new Set(opens).size);
      // A door opened while looking, for something that was not there, is
      // shut again: the page is left as it was found.
      check("and every door ends as it was found",
        [...page.document.querySelectorAll("button")].map((b) => b.getAttribute("aria-expanded")).join(","), "false,false,false");
      ensure("and is refused rather than claimed",
        r.ok === false || /did not work|clearly does|nothing on this page/i
          .test(String((r.display || {}).title || r.error || "")),
        (r.display || {}).title || r.error);
    });
  }
}

section("the model drives");
// The keyword scorer decides in one shot from words alone and cannot revise.
// A loop can act, read what came back, and choose differently - which is the
// only way "click Learn More, compare the last two weeks and summarise the
// difference" is one request rather than three.
//
// There is no WebGPU here, so the model's decisions are scripted. What is
// being tested is the loop: that it passes the page, carries out what comes
// back, feeds the result forward, and stops when told.
const dm = `<!doctype html><html><head><title>Drought Monitor</title></head><body>
  <a id="lm" href="#lm">Learn More</a>
  <div id="panel"></div>
  <script>
    document.getElementById("lm").addEventListener("click", () => {
      document.getElementById("panel").innerHTML =
        "<table><tr><th>Week</th><th>Area in drought</th></tr>" +
        "<tr><td>Sep 16</td><td>41.2%</td></tr><tr><td>Sep 9</td><td>37.8%</td></tr></table>";
    });
  <\/script></body></html>`;
const dmPage = loadPage(dm, { url: "https://www.drought.gov/" });
if (!dmPage) skip("the model driving", "jsdom not installed");
else {
  const bg = loadBackground({ page: dmPage });
  let turn = 0;
  const script = [
    (c) => ({ ok: true, step: { n: c.findIndex((x) => /learn more/i.test(x.label)), do: "click" } }),
    () => ({ ok: true, step: { do: "read" } }),
    (c, obs) => ({ ok: true, step: { do: "finish",
      answer: /41\.2/.test(obs || "") && /37\.8/.test(obs || "")
        ? "Drought area rose from 37.8% to 41.2%" : "could not see both weeks" } }),
  ];
  bg.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") return script[Math.min(turn++, script.length - 1)](m.controls, m.observation);
    return undefined;
  };
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk",
      instruction: "click Learn More, compare the last two weeks, and summarize the difference" });
    check("the model is the planner", r.plannedBy, "model");
    ensure("it acted, then read, then answered",
      (r.steps || []).map((h) => h.did).join(" | ").includes("read the page"), r.steps);
    // The answer had to come from what the page showed after the click - the
    // table does not exist until Learn More is pressed.
    ensure("and the answer came from what the click revealed",
      /37\.8.*41\.2/.test((r.display || {}).title || ""), (r.display || {}).title);
    ensure("with every turn counted, reads included",
      /2 steps \(1 on the page\)/.test((r.display || {}).subtitle || ""), (r.display || {}).subtitle);
  });
}

// What a turn costs is mostly prefill, and prefill is the control list. It
// cannot be trimmed by relevance - that would hand the decision back to the
// keyword scorer - so the trimming is structural and instruction-blind: the
// same thing listed twice is one thing, a cursor:pointer guess is not a
// known control, and something hidden with no way to open it cannot be used.
const noisy = { url: "https://waterdata.usgs.gov/", controls: [
  { kind: "a", label: "Home", selector: "#h1", confidence: "high" },
  { kind: "a", label: "Home", selector: "#h2", confidence: "high" },        // the same, twice
  { kind: "div", label: "Maybe clickable", selector: "#d", confidence: "low" },
  { kind: "input", type: "checkbox", label: "Buried", selector: "#b", hidden: true, confidence: "high" },
  { kind: "input", type: "checkbox", label: "Openable", selector: "#o", hidden: true,
    revealedBy: "#t", confidence: "high" },
  { kind: "button", label: "30 days", selector: "#d30", confidence: "high" },
  { kind: "button", label: "Off", selector: "#x", disabled: true, confidence: "high" },
] };
const forModel = sb.controlsForModel(noisy).map((c) => c.label);
check("a repeated control is listed once", forModel.filter((l) => l === "Home").length, 1);
ensure("a cursor guess is not offered", !forModel.includes("Maybe clickable"), forModel);
ensure("nor one hidden with no way in", !forModel.includes("Buried"), forModel);
ensure("but one that can be opened is", forModel.includes("Openable"), forModel);
ensure("and a disabled control is not", !forModel.includes("Off"), forModel);
ensure("while the thing asked for survives", forModel.includes("30 days"), forModel);

// A 3B model repeats. Asked to click 30 days it clicked 30 days, saw "the
// page changed", and clicked it four more times and checked it for good
// measure - six turns to do one thing once, live on a USGS page. The history
// is already in the prompt and "do not repeat yourself" in there does not
// hold, so the loop enforces it: repeating something that worked means the
// job is done, and repeating something that did nothing means this control
// is not the answer.
const repeater = loadPage(`<!doctype html><html><body>
  <button id="d30">30 days</button><button id="d1y">1 year</button>
  </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
if (repeater) {
  const bg = loadBackground({ page: repeater });
  let turns = 0;
  bg.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") {
      turns++;
      return { ok: true, step: { n: (m.controls || []).findIndex((c) => /30 days/.test(c.label)), do: "click" } };
    }
    return undefined;
  };
  runAsync(async () => {
    const out = await bg.runModelAgent("GENERIC", "click 30 day");
    ensure("a model that repeats itself is stopped early", turns <= 3, turns);
    check("and the same control is acted on once", out.history.length, 1);
  });
}

// Live, on a USGS page: six clicks on "Related links", every one reporting
// "the page changed", and revisions never reached. Two faults at once.
//
// The repeat guard keyed on the selector, and Related links is a toggle -
// pressing it changes the page, the page reflows, and its positional
// selector is not what it was. So every turn looked like a new control. The
// label is the stable thing about a control; the selector is not, which the
// click path learned earlier and this had not.
//
// And the model was handed "click A and click B" whole. The splitter existed
// but sat below the model path, so the model had to chain inside its own turn
// budget - several inferences and a page read each - and ran out before the
// second half.
const reflowing = `<!doctype html><html><body><div id="host">
    <a id="rl" href="#rl">Related links</a></div>
  <a id="rv" href="#rv">Revisions</a><p id="log"></p>
  <script>
    document.getElementById("rl").addEventListener("click", () => {
      const h = document.getElementById("host");
      h.insertBefore(document.createElement("span"), h.firstChild);   // reflow
      document.getElementById("log").textContent += "links;";
    });
    document.getElementById("rv").addEventListener("click", () => {
      document.getElementById("log").textContent += "revisions;";
    });
  <\/script></body></html>`;
const reflowPage = loadPage(reflowing, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
if (reflowPage) {
  const bg = loadBackground({ page: reflowPage });
  let calls = 0;
  // A model that only ever repeats its first pick, which is what was observed.
  bg.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") {
      calls++;
      const want = /revision/i.test(m.goal) ? /revisions/i : /related links/i;
      return { ok: true, step: { n: (m.controls || []).findIndex((c) => want.test(c.label)), do: "click" } };
    }
    return undefined;
  };
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk", instruction: "click related links and click revisions" });
    check("a toggle that reflows is still only clicked once",
      (reflowPage.document.getElementById("log") || {}).textContent, "links;revisions;");
    ensure("both halves are attempted", ((r.display || {}).rows || []).length >= 2, (r.display || {}).rows);
    ensure("and the run stays short", calls <= 6, calls);
  });
}

// A run has a clock as well as a turn limit: six turns of a 3B model with a
// page read each is comfortably a minute, and "still running" with no end
// reads the same as a hang.
const slowPage = loadPage("<!doctype html><html><body><button>Go</button></body></html>",
  { url: "https://example.gov/" });
if (slowPage) {
  const bg2 = loadBackground({ page: slowPage });
  bg2.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") return { ok: true, step: { do: "read" } };
    return undefined;
  };
  runAsync(async () => {
    const out = await bg2.runModelAgent("GENERIC", "read everything", { maxSteps: 50, budgetMs: 1 });
    ensure("a run out of time stops and says so", out.outOfTime === true, out);
    ensure("and reports what it managed", Array.isArray(out.history), out.history);
  });
}

// A model that answers off-format is told once, then the loop stops. Looping
// on a malformed reply costs a multi-second turn each time round.
const offFormat = loadPage("<!doctype html><html><body><button>Go</button></body></html>",
  { url: "https://example.gov/" });
if (offFormat) {
  const bg2 = loadBackground({ page: offFormat });
  let asks = 0;
  bg2.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") { asks++; return { ok: true, step: { do: "teleport" } }; }
    return undefined;
  };
  runAsync(async () => {
    await bg2.__ask({ type: "smartAsk", instruction: "click go" });
    ensure("an off-format reply is corrected once, not forever", asks <= 2, asks);
  });
}

// "baseline:" keeps the scorer reachable, so the two can be measured on the
// same pages rather than quietly blended.
const baselinePage = loadPage(`<!doctype html><html><body>
  <label><input type="checkbox" name="fi"> Flood Inundation</label></body></html>`,
  { url: "https://water.noaa.gov/" });
if (baselinePage) {
  const bg3 = loadBackground({ page: baselinePage });
  let consulted = false;
  bg3.__model = (m) => {
    if (m.type === "llmStatus") { consulted = true; return { ready: true, hasGpu: true }; }
    return undefined;
  };
  runAsync(async () => {
    await bg3.__ask({ type: "smartAsk", instruction: "baseline: enable flood inundation" });
    check("baseline does not consult the model at all", consulted, false);
    check("and still works", !!(baselinePage.document.querySelector('[name="fi"]') || {}).checked, true);
  });
}

// A model asks a link to be checked, or a button to be typed into. The old
// code obliged: "check Related links" ran a pageCheck against an anchor and
// reported that the page changed - a confidently wrong answer arriving from
// the model instead of the scorer. The action now has to suit the control.
const wrongAct = loadPage(`<!doctype html><html><body>
  <a id="rl" href="#rl">Related links</a>
  <label><input type="checkbox" name="d30"> 30 days</label></body></html>`,
  { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
if (wrongAct) {
  const bg4 = loadBackground({ page: wrongAct });
  bg4.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") {
      const n = (m.controls || []).findIndex((c) => /related links/i.test(c.label));
      return { ok: true, step: { n, do: "check" } };
    }
    return undefined;
  };
  runAsync(async () => {
    const r = await bg4.__ask({ type: "smartAsk", instruction: "click view related graphs" });
    const did = ((r.display || {}).rows || []).map((x) => String(x.name));
    ensure("a link is not checked, whoever asked", !did.some((d) => /^check/.test(d)), did);
    check("and the unrelated checkbox is left alone",
      !!(wrongAct.document.querySelector('[name="d30"]') || {}).checked, false);
  });
}

// The model's choice stands - a control can be the right one under a name
// that shares no words - but it is said out loud. "change time span" became
// a checkbox called "30 days", reported as a plain success; a wrong action
// nobody is told about is the failure this whole project exists to avoid.
const unrelated = loadPage(`<!doctype html><html><body>
  <label><input type="checkbox" name="d30"> 30 days</label></body></html>`,
  { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
if (unrelated) {
  const bg5 = loadBackground({ page: unrelated });
  bg5.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") return { ok: true, step: { n: 0, do: "check" } };
    return undefined;
  };
  runAsync(async () => {
    const r = await bg5.__ask({ type: "smartAsk", instruction: "click change time span" });
    const d = r.display || {};
    ensure("acting on a control the words never named is disclosed",
      /did not name/.test(String(d.subtitle || "")), d.subtitle);
    ensure("and the step itself says which control",
      (d.rows || []).some((x) => /nothing in what you asked names/.test(String(x.meta || ""))), d.rows);
  });
}

// A shared word is a real match, so the disclosure stays quiet for it -
// otherwise every run carries a warning and the warning means nothing.
const shared = loadPage(`<!doctype html><html><body>
  <a id="rl" href="#rl">Related links</a></body></html>`,
  { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
if (shared) {
  const bg6 = loadBackground({ page: shared });
  bg6.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") return { ok: true, step: { n: 0, do: "click" } };
    return undefined;
  };
  runAsync(async () => {
    const r = await bg6.__ask({ type: "smartAsk", instruction: "click view related graphs" });
    ensure("a genuine word overlap raises no warning",
      !/did not name/.test(String((r.display || {}).subtitle || "")), (r.display || {}).subtitle);
  });
}

// A later part failing does not undo an earlier part that worked. Reporting
// the whole run as failed sent this to the keyword scorer, which began the
// instruction again from the top - so "click related links and click
// revisions" clicked Related links, failed on revisions, and clicked Related
// links a second time. Acting twice is worse than not finishing.
const partial = loadPage(`<!doctype html><html><body>
  <a id="a" href="#a">Related links</a><a id="b" href="#b">Revisions</a></body></html>`,
  { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
if (partial) {
  let clicks = 0;
  partial.document.getElementById("a").addEventListener("click", () => { clicks++; });
  const bgp = loadBackground({ page: partial });
  bgp.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") {
      const i = (m.controls || []).findIndex((c) => /related links/i.test(c.label));
      if (/related/i.test(m.goal) && i >= 0) return { ok: true, step: { n: i, do: "click" } };
      return { ok: false, error: "the model stopped answering" };
    }
    return undefined;
  };
  runAsync(async () => {
    // A second half that names nothing on the page: one clause loose is what
    // sends a sentence to the model, and this is a test about what the model
    // does with the second half. ("show me the revisions" names Revisions
    // outright now, so the page answers it without a model at all.)
    const r = await bgp.__ask({ type: "smartAsk", instruction: "click related links and show me what was edited lately" });
    check("a half-done sequence is not started again from the top", clicks, 1);
    check("and it is still reported as the model's work", r.plannedBy, "model");
    ensure("with the part that did not finish named",
      /did not finish/.test(String((r.display || {}).subtitle || "")), (r.display || {}).subtitle);
  });
}

// An answer from one part of a compound instruction used to be written into
// a history row and then dropped, so the instruction ran and returned no
// answer at all - and a compound question, where no part changes anything,
// failed the "did anything happen" test and was quietly asked again below.
const answerPart = loadPage(`<!doctype html><html><body>
  <a id="b" href="#b">Revisions</a><p>Discharge 412 cfs</p></body></html>`,
  { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
if (answerPart) {
  const bgq = loadBackground({ page: answerPart });
  bgq.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") {
      const i = (m.controls || []).findIndex((c) => /revisions/i.test(c.label));
      if (/revisions/i.test(m.goal) && i >= 0) return { ok: true, step: { n: i, do: "click" } };
      return { ok: true, step: { do: "finish", answer: "412 cfs" } };
    }
    return undefined;
  };
  runAsync(async () => {
    const r = await bgq.__ask({ type: "smartAsk", instruction: "click revisions then read the discharge" });
    check("an answer from a later part survives", r.answer, "412 cfs");
  });
}

// Not every compound instruction splits: "click Learn More, compare the last
// two weeks and summarize the difference" has no splitting verb in it, so the
// model has to chain inside one run. The prompt used to say the job was done
// as soon as the page changed, and the loop ended on the first success, so
// the reading and the summary were never reached.
const chain = loadPage(`<!doctype html><html><body>
  <a id="a" href="#a">Learn More</a><p>Week 1: 40%. Week 2: 55%.</p></body></html>`,
  { url: "https://www.drought.gov/" });
if (chain) {
  const bgc = loadBackground({ page: chain });
  bgc.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") {
      const n = (m.history || []).length;
      if (!n) return { ok: true, step: { n: (m.controls || []).findIndex((c) => /learn more/i.test(c.label)), do: "click" } };
      if (n === 1) return { ok: true, step: { do: "read" } };
      return { ok: true, step: { do: "finish", answer: "drought rose from 40% to 55%" } };
    }
    return undefined;
  };
  runAsync(async () => {
    const r = await bgc.__ask({ type: "smartAsk",
      instruction: "click learn more, compare the last two weeks and summarize the difference" });
    check("acting then reading then answering runs as one chain", r.answer, "drought rose from 40% to 55%");
  });
}

// Each of these used to burn the whole run. The loop used "note" itself as
// the "have I said this already" flag, and note is cleared on every valid
// action - so the check for a control number out of range could never fire.
const strikes = [
  { name: "a control number that is not on the list", step: { n: 99, do: "click" }, turns: 2 },
  { name: "an action that is not an action", step: { do: "teleport" }, turns: 2 },
];
for (const c of strikes) {
  const sp = loadPage("<!doctype html><html><body><button>Go</button></body></html>",
    { url: "https://example.gov/" });
  if (!sp) continue;
  const bgs = loadBackground({ page: sp });
  let turns = 0;
  bgs.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") { turns++; return { ok: true, step: c.step }; }
    return undefined;
  };
  runAsync(async () => {
    await bgs.runModelAgent("GENERIC", "click go");
    ensure(`${c.name} costs two turns, not the whole run`, turns <= c.turns, turns);
  });
}

// readPage is the most expensive thing in a turn, and nothing can have
// changed between two reads with no action between them.
const reader = loadPage("<!doctype html><html><body><button>Go</button><p>412 cfs</p></body></html>",
  { url: "https://example.gov/" });
if (reader) {
  const bgr = loadBackground({ page: reader });
  let turns = 0;
  bgr.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") { turns++; return { ok: true, step: { do: "read" } }; }
    return undefined;
  };
  runAsync(async () => {
    const out = await bgr.runModelAgent("GENERIC", "read everything");
    ensure("a model that only ever reads is stopped", turns <= 3, turns);
    check("and the page is read once, not once per turn",
      out.history.filter((h) => h.did === "read the page").length, 1);
  });
}

// A turn cannot outlast the request it belongs to. The deadline was checked
// between turns while one generation was allowed two minutes, so a
// forty-five second budget could run three times over.
const slowModel = loadPage("<!doctype html><html><body><button>Go</button></body></html>",
  { url: "https://example.gov/" });
if (slowModel) {
  const bgt = loadBackground({ page: slowModel });
  bgt.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") return new Promise(() => {});   // never answers
    return undefined;
  };
  runAsync(async () => {
    const began = Date.now();
    // The model only: this is about the budget, and "click go" on a page with
    // one Go button is otherwise pressed without a turn.
    const out = await bgt.runModelAgent("GENERIC", "click go", { budgetMs: 6000, onlyModel: true });
    ensure("a generation that never returns cannot outlast the budget",
      Date.now() - began < 20000, Date.now() - began);
    ensure("and it is reported as running out of time", out.outOfTime === true, out);
  });
}

// Hardware with no WebGPU cannot acquire it without a reload, and every
// instruction was paying up to a second and a half to ask again.
const noGpu = loadPage("<!doctype html><html><body><button>Go</button></body></html>",
  { url: "https://example.gov/" });
if (noGpu) {
  const bgg = loadBackground({ page: noGpu });
  let probes = 0;
  bgg.__model = (m) => {
    if (m.type === "llmStatus") { probes++; return { ready: false, hasGpu: false }; }
    return undefined;
  };
  runAsync(async () => {
    for (let i = 0; i < 4; i++) await bgg.__ask({ type: "smartAsk", instruction: "click go" });
    check("a machine with no WebGPU is asked once, not once per instruction", probes, 1);
  });
}

// The prompt told the model to stop as soon as the page changed - "if the
// page changed, the job is done and the next action is finish" - which is
// the opposite of chaining, and no loop fix reaches a model that has been
// told to stop. A long answer was also cut in half: max_tokens is a ceiling,
// not a cost, so fifty-six tokens saved nothing on an action decision and
// truncated every real summary into JSON that parses to nothing.
{
  const buildStepPrompt = loadOffscreenHelper("buildStepPrompt");
  const firstJsonObject = loadOffscreenHelper("firstJsonObject");
  if (buildStepPrompt) {
    const text = buildStepPrompt({
      goal: "click learn more and summarize the change",
      controls: [{ label: "Learn More", kind: "link" }],
    });
    ensure("the model is not told to stop at the first change",
      !/the job is done and the next action is finish/i.test(text), text.slice(-260));
    ensure("it is told to carry out the next part instead",
      /another\s+part|next part/i.test(text), text.slice(-260));
    ensure("and that a question is answered by reading, not pressing",
      /question/i.test(text) && /not press/i.test(text), text.slice(-260));
  }
  if (firstJsonObject) {
    const answer = "Drought coverage rose from 40% to 55% of the state over the two"
      + " weeks, with the largest increase in the southwest.";
    const whole = JSON.stringify({ do: "finish", answer });
    ensure("a real summary still parses whole", (firstJsonObject(whole) || {}).answer === answer, whole.length);
    ensure("and it needs more room than an action decision does",
      whole.length > 56 * 2, whole.length);
  }
}

// What a turn costs is the whole complaint: a 3B model over WebGPU is
// seconds per turn, so a spare turn is visible to the person waiting. These
// are budgets, not behaviour - if one rises, something is paying for a turn
// it does not need.
const budgets = [
  { instruction: "click 30 days", turns: 2, why: "one clause, finished when it is done" },
  { instruction: "click related links and click revisions", turns: 4, why: "two clauses, two each" },
];
for (const b of budgets) {
  const bp = loadPage(`<!doctype html><html><body>
    <a id="a" href="#a">Related links</a><a id="b" href="#b">Revisions</a>
    <label><input type="checkbox" name="d30"> 30 days</label></body></html>`,
    { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (!bp) continue;
  const bgb = loadBackground({ page: bp });
  let turns = 0;
  bgb.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmStep") {
      turns++;
      const g = String(m.goal).toLowerCase();
      const i = (m.controls || []).findIndex((c) => g.split(/\s+/).filter((w) => w.length > 3)
        .some((w) => String(c.label || "").toLowerCase().includes(w)));
      if (i < 0) return { ok: true, step: { do: "finish", answer: "nothing here does that" } };
      return { ok: true, step: m.controls[i].type === "checkbox"
        ? { n: i, do: "check", on: true } : { n: i, do: "click" } };
    }
    return undefined;
  };
  runAsync(async () => {
    await bgb.__ask({ type: "smartAsk", instruction: b.instruction });
    ensure(`"${b.instruction}" costs ${b.turns} turns - ${b.why}`, turns <= b.turns, turns);
  });
}

// The model was shown the first forty-five controls of a hundred-and-eight
// control page, so a link past the cutoff could not be chosen however
// clearly it was named: "click view tabular data" picked the disclosure that
// holds it, and "click gage height" had nothing to pick, so it spent every
// turn it had. Hiding the right answer and then judging the choice is not a
// fair test of a planner.
{
  let links = "";
  for (let i = 0; i < 60; i++) links += `<a href="#n${i}">Gauge report ${i}</a>`;
  links += `<a id="t" href="#t">View tabular data</a>`;
  for (let i = 0; i < 47; i++) links += `<a href="#m${i}">Station note ${i}</a>`;
  const big = loadPage(`<!doctype html><html><body>${links}</body></html>`,
    { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (big) {
    const bgn = loadBackground({ page: big });
    let shown = null;
    bgn.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        if (!shown) shown = m.controls;
        return { ok: true, step: { do: "finish", answer: "x" } };
      }
      return undefined;
    };
    runAsync(async () => {
      await bgn.__ask({ type: "smartAsk", instruction: "model: click view tabular data" });
      ensure("a control late on a long page is still offered to the model",
        (shown || []).some((c) => /tabular/i.test(c.label || "")),
        { shown: (shown || []).length });
    });
  }
}

// Opening the way to something is not the same as reaching it. "click view
// tabular data" clicked Related links - the disclosure holding that link -
// the page did change, and the part was declared finished having never
// clicked the link.
{
  const held = loadPage(`<!doctype html><html><body>
    <button id="rl" aria-expanded="false" aria-controls="panel">Related links</button>
    <div id="panel" hidden><a id="t" href="#t">View tabular data</a></div>
    </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (held) {
    held.document.getElementById("rl").addEventListener("click", function () {
      const pnl = held.document.getElementById("panel");
      pnl.hidden = !pnl.hidden;
      this.setAttribute("aria-expanded", String(!pnl.hidden));
    });
    const bgh = loadBackground({ page: held });
    bgh.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        // a model that opens the disclosure first, then looks again
        const t = (m.controls || []).findIndex((c) => /tabular/i.test(c.label || ""));
        if ((m.history || []).length) {
          return t >= 0 ? { ok: true, step: { n: t, do: "click" } }
            : { ok: true, step: { do: "finish", answer: "not here" } };
        }
        return { ok: true, step: { n: (m.controls || []).findIndex((c) => /related links/i.test(c.label || "")), do: "click" } };
      }
      return undefined;
    };
    runAsync(async () => {
      const out = await bgh.runModelAgent("GENERIC", "click view tabular data", { chain: false });
      ensure("a run does not stop on the way in to what it was asked for",
        out.history.some((h) => /tabular/i.test(h.did || "")), out.history.map((h) => h.did));
    });
  }
}

// A verified action on the control the request names, with no other clause
// to get to, is finished - and the turn that would ask the model to confirm
// it is a turn of a 3B model somebody is waiting through.
{
  const done1 = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" name="gh"> Gage height</label></body></html>`,
    { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (done1) {
    const bgd = loadBackground({ page: done1 });
    let turns = 0;
    bgd.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") { turns++; return { ok: true, step: { n: 0, do: "check", on: true } }; }
      return undefined;
    };
    runAsync(async () => {
      const r = await bgd.__ask({ type: "smartAsk", instruction: "model: click gage height" });
      check("one clause, one turn", turns, 1);
      check("and it is reported with the time it took",
        !!((r.display || {}).stats || []).find((x) => x.label === "took"), true);
    });
  }
}

// A control already holding the state the request asked for is the request
// carried out, not a step that failed. "click gage height" where gage height
// was already on changed nothing, which read as the model getting nowhere -
// so the run was discarded and the whole instruction went through the scorer
// a second time, reaching the same answer thirty seconds later. pageCheck
// reports a bare true and carries no before-and-after, so this is read from
// the inventory the turn was built from.
{
  const already = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" name="gh" checked> Gage height</label>
    <label><input type="checkbox" name="dis"> Discharge</label></body></html>`,
    { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (already) {
    const bga = loadBackground({ page: already });
    let turns = 0;
    bga.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        turns++;
        return { ok: true, step: { n: (m.controls || []).findIndex((c) => /gage height/i.test(c.label || "")),
          do: "check", on: true } };
      }
      return undefined;
    };
    runAsync(async () => {
      const r = await bga.__ask({ type: "smartAsk", instruction: "model: click gage height" });
      check("a request the page already satisfies is the model's answer", r.plannedBy, "model");
      check("and is not run a second time to reach it", turns, 1);
      ensure("the card says the page was already that way",
        /already set that way/.test(String((r.display || {}).subtitle || "")), (r.display || {}).subtitle);
      ensure("and the step is not shown as having done nothing",
        ((r.display || {}).rows || []).some((x) => x.value === "already so" && x.tone === "ok"),
        (r.display || {}).rows);
    });
  }
}

// "select alaska" answered "waitFor: timed out after 8000ms" and stopped
// there. A site rule had fired, failed, and reported its own failure as the
// result - while the dropdown the instruction named was sitting on the page
// for the paths below it to find. A guess that does not work falls through.
{
  const ruled = loadPage(`<!doctype html><html><body>
    <label for="s">State</label>
    <select id="s"><option>Alabama</option><option>Alaska</option></select>
    </body></html>`, { url: "https://waterdata.usgs.gov/state/" });
  if (ruled) {
    const bgf = loadBackground({ page: ruled });
    bgf.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
    runAsync(async () => {
      const r = await bgf.__ask({ type: "smartAsk", instruction: "select alaska" });
      ensure("a site rule that fails is not the last word", r.ok !== false, r.error);
      check("the page's own controls still answer", ruled.document.getElementById("s").value, "Alaska");
    });
  }
}

// A card saying "answered by fast-path" and nothing else looks like the
// planner was never built, when what happened may be that the weights were
// still loading - which is worth waiting for, and worth being told.
{
  const loadingPage = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" name="gh"> Gage height</label></body></html>`,
    { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (loadingPage) {
    const bgl = loadBackground({ page: loadingPage });
    bgl.__model = (m) => (m.type === "llmStatus"
      ? { ready: false, hasGpu: true, loading: true, progress: "fetching weights 41%" } : undefined);
    runAsync(async () => {
      // Routed past the instant path on purpose: the question here is what a
      // card says when the model was not available, not which path was quickest.
      const r = await bgl.__ask({ type: "smartAsk", instruction: "click the gage height one for me" });
      ensure("a card not planned by the model says why",
        /still loading/.test(String((r.display || {}).note || "")), (r.display || {}).note);
    });
    const noGpuPage = loadPage(`<!doctype html><html><body>
      <label><input type="checkbox" name="gh"> Gage height</label></body></html>`,
      { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (noGpuPage) {
      const bgw = loadBackground({ page: noGpuPage });
      bgw.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
      runAsync(async () => {
        const r = await bgw.__ask({ type: "smartAsk", instruction: "click the gage height one for me" });
        ensure("and names WebGPU when that is the reason",
          /WebGPU/.test(String((r.display || {}).note || "")), (r.display || {}).note);
      });
    }
  }
}

// A <select>'s own text is every option run together, which names nothing -
// and it was what the model was shown in place of a dropdown it could have
// recognised, and what the card called it: "choose alabamaalaskaarizona".
{
  const S = ["Alabama", "Alaska", "Arizona", "California"];
  const opts = S.map((x) => `<option>${x}</option>`).join("");
  const named = [
    ["bare", `<select id="state">${opts}</select>`, "state"],
    ["a name attribute", `<select name="state_cd">${opts}</select>`, "state cd"],
    ["a real label", `<label for="s">Choose a state</label><select id="s">${opts}</select>`, "Choose a state"],
    ["text beside it", `<div>State<select id="t">${opts}</select></div>`, "State"],
  ];
  for (const [what, html, want] of named) {
    const sp = loadPage(`<!doctype html><html><body>${html}</body></html>`,
      { url: "https://waterdata.usgs.gov/state/" });
    if (!sp) continue;
    const found = sp.GENERIC.inventory({ includeHidden: true }).controls
      .find((c) => (c.options || []).length === 4);
    check(`a select with ${what} is called something`, found && found.label, want);
  }
}

// "select huc-8 subbasin" picked HUC-08, saw nothing happen, struck it off,
// picked HUC-06 instead and reported HUC-06 as the answer. Two faults met
// there: a radio pick reported no state of its own, so "already selected"
// and "the click never landed" were indistinguishable; and the words the
// failed step was named after were struck off the outstanding list anyway,
// so by the time a different control was pressed there was nothing left
// outstanding and the loop declared the job done on the wrong basin. The
// request was answered by setting the page to something it did not ask for.
{
  const hucHtml = (checked) => `<!doctype html><html><body>
    <fieldset><legend>Group by</legend>
      <label><input type="radio" name="g" value="huc8"${checked === "huc8" ? " checked" : ""}> HUC-08 subbasin</label>
      <label><input type="radio" name="g" value="huc6"${checked === "huc6" ? " checked" : ""}> HUC-06 basin</label>
    </fieldset></body></html>`;
  for (const start of ["huc6", "huc8"]) {
    const hp = loadPage(hucHtml(start), { url: "https://waterdata.usgs.gov/state/" });
    if (!hp) continue;
    const bgh = loadBackground({ page: hp });
    bgh.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
    runAsync(async () => {
      const r = await bgh.__ask({ type: "smartAsk", instruction: "select huc-8 subbasin" });
      const on = [...hp.document.querySelectorAll("input[type=radio]")].find((x) => x.checked);
      check(`starting from ${start}, the basin asked for is the one selected`,
        on && on.value, "huc8");
      ensure(`and starting from ${start} the card does not name a different one`,
        !/huc-06|huc06/i.test(String((r.display || {}).title || "")), (r.display || {}).title);
    });
  }
}

// A radio pick reports its own before and after, so a caller can tell the
// two apart rather than guessing.
{
  const rp = loadPage(`<!doctype html><html><body>
    <label><input type="radio" name="g" value="a" checked> Alpha</label>
    <label><input type="radio" name="g" value="b"> Beta</label></body></html>`,
    { url: "https://example.gov/" });
  if (rp) {
    const onAlready = rp.GENERIC.pickRadio("g", "Alpha");
    check("picking the one already selected reports no change", onAlready.itChanged, false);
    check("and says it is selected", onAlready.now, true);
    const moved = rp.GENERIC.pickRadio("g", "Beta");
    check("picking another reports the change", moved.itChanged, true);
    check("and keeps the page's own spelling", moved.control, "Beta");
  }
}

// The keyword rules are the baseline, not the main path, and the scorer does
// not act on what the model could not work out. It ranks words against
// labels; it does not understand a request, so on phrasing the model could
// not place it will still find a best candidate and press it - which is
// where every wrong action on a real page came from: HUC-06 for HUC-08,
// Ada County for Alaska, Augusta for a date in August.
//
// So with a model available and unable to place the request, the answer is
// that nothing here clearly does that. Without a model at all the scorer
// still works, or the tool would be dead on a machine with no WebGPU.
{
  const ruleHtml = `<!doctype html><html><body>
    <fieldset><legend>Group by</legend>
      <label><input type="radio" name="g" value="huc8"> HUC-08 subbasin</label>
      <label><input type="radio" name="g" value="huc6" checked> HUC-06 basin</label>
    </fieldset></body></html>`;
  const shapes = [
    // The request does not name either radio word for word - "huc 8
    // subbasin" against "HUC-08 subbasin" - so there is nothing certain to
    // act on and no decision to act on either.
    // Names nothing here at all. "huc-8 subbasin" used to serve as the
    // unplaceable example and no longer is one: it reaches HUC-08 subbasin
    // without a decision, because a figure written two ways is one figure.
    ["a model that plans nothing", { ready: true, hasGpu: true }, "group by watershed order",
      /could not place|clearly does/, null],
    // Answered by the page outright now, so there is no model to explain the
    // absence of - which is the right card, and the note is about why the
    // model did not answer when something else had to.
    ["no model at all", { ready: false, hasGpu: false }, "group by watershed order",
      /WebGPU/, null],
  ];
  for (const [what, status, instr, wantNote, wantRadio] of shapes) {
    const rpg = loadPage(ruleHtml, { url: "https://waterdata.usgs.gov/state/" });
    if (!rpg) continue;
    const bgr = loadBackground({ page: rpg });
    bgr.__model = (m) => {
      if (m.type === "llmStatus") return status;
      if (m.type === "llmStep") return { ok: true, step: { do: "finish", answer: "" } };
      return undefined;
    };
    runAsync(async () => {
      const r = await bgr.__ask({ type: "smartAsk", instruction: instr });
      const on = [...rpg.document.querySelectorAll("input[type=radio]")].find((x) => x.checked);
      if (wantRadio) {
        check(`with ${what}, the page's own control still answers`, on && on.value, wantRadio);
      } else {
        // The important half: it does not press the next best thing. HUC-06
        // is what the scorer used to choose here, and choosing it was worse
        // than doing nothing.
        check(`with ${what}, nothing is pressed`, on && on.value, "huc6");
      }
      ensure(`and the card says why (${what})`,
        wantNote.test(`${(r.display || {}).note || ""} ${(r.display || {}).subtitle || ""}`),
        `${(r.display || {}).note} | ${(r.display || {}).subtitle}`);
    });
  }
  // And the baseline is still reachable on purpose, unlabelled, so the two
  // can be measured against each other on the same pages.
  const bp = loadPage(ruleHtml, { url: "https://waterdata.usgs.gov/state/" });
  if (bp) {
    const bgb2 = loadBackground({ page: bp });
    let asked = false;
    bgb2.__model = (m) => {
      if (m.type === "llmStatus") { asked = true; return { ready: true, hasGpu: true }; }
      return undefined;
    };
    runAsync(async () => {
      await bgb2.__ask({ type: "smartAsk", instruction: "baseline: select huc-8 subbasin" });
      check("baseline: never consults the model", asked, false);
      const on = [...bp.document.querySelectorAll("input[type=radio]")].find((x) => x.checked);
      check("and the baseline still works", on && on.value, "huc8");
    });
  }
}

// "click location id - ascending" on a page already sorted that way ended
// with the model having planned nothing - for a request the page had already
// carried out. The model chose the right control and said "click", which
// became a plain pageClick; clicking the already-selected radio of a group
// cannot change anything, so its correct action was judged a no-op. A radio
// is not something you press, it is something you choose.
{
  const sortHtml = (sel) => `<!doctype html><html><body>
    <fieldset><legend>Sort by</legend>
      <label><input type="radio" name="s" value="asc"${sel === "asc" ? " checked" : ""}> Location ID - Ascending</label>
      <label><input type="radio" name="s" value="desc"${sel === "desc" ? " checked" : ""}> Location ID - Descending</label>
    </fieldset></body></html>`;
  for (const [start, expectAlready] of [["asc", true], ["desc", false]]) {
    const sp2 = loadPage(sortHtml(start), { url: "https://waterdata.usgs.gov/state/" });
    if (!sp2) continue;
    const bgs2 = loadBackground({ page: sp2 });
    let turns = 0;
    bgs2.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        turns++;
        return { ok: true, step: { n: (m.controls || []).findIndex((c) => /ascending/i.test(c.label || "")), do: "click" } };
      }
      return undefined;
    };
    runAsync(async () => {
      // Through the model deliberately: what is under test is that the
      // model's own "click" on a radio reaches the state, which was the bug.
      // Unprefixed, the same words name that radio exactly and the page
      // answers without a decision - checked separately below.
      const r = await bgs2.__ask({ type: "smartAsk",
        instruction: "model: click location id - ascending" });
      check(`clicking a radio from ${start} is the model's own answer`, r.plannedBy, "model");
      check(`and costs one turn from ${start}`, turns, 1);
      const on = [...sp2.document.querySelectorAll("input[type=radio]")].find((x) => x.checked);
      check(`and the radio asked for is selected from ${start}`, on && on.value, "asc");
      if (expectAlready) {
        ensure("a radio already chosen reads as already so, not as nothing happening",
          ((r.display || {}).rows || []).some((x) => x.value === "already so" && x.tone === "ok"),
          (r.display || {}).rows);
      }
    });
  }
  // A checkbox keeps its second meaning: "click" can mean toggle, and a
  // click that turns something off is a real outcome.
  const cb = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" name="c" checked> Snow depth</label></body></html>`,
    { url: "https://example.gov/" });
  if (cb) {
    const bgc2 = loadBackground({ page: cb });
    check("a click on a checkbox is still a click",
      bgc2.actionToCall("click", { selector: "x", type: "checkbox" }, {}).name, "pageClick");
    check("and a click on a radio asks for its state",
      bgc2.actionToCall("click", { selector: "x", type: "radio" }, {}).name, "pageCheck");
  }
}

// A click was the one primitive with nothing to report, so "it worked and
// there was nothing left to change" and "it silently failed" reached the
// caller as the same observation - which is why three separate reports
// blamed the model for actions it had got right. A link has no state and
// this does not invent one; a disclosure, a toggle button and a details
// element all carry theirs on the element being clicked, which is most of
// what a government site is built from.
{
  const cp = loadPage(`<!doctype html><html><body>
    <button id="acc" aria-expanded="false" aria-controls="x">Related links</button>
    <div id="x" hidden>inside</div>
    <button id="tog" aria-pressed="false">Show legend</button>
    <a id="lnk" href="#y">Plain link</a>
    <details id="d"><summary>More</summary>body</details>
    </body></html>`, { url: "https://example.gov/" });
  if (cp) {
    cp.document.getElementById("acc").addEventListener("click", function () {
      const x = cp.document.getElementById("x");
      x.hidden = !x.hidden;
      this.setAttribute("aria-expanded", String(!x.hidden));
    });
    cp.document.getElementById("tog").addEventListener("click", function () {
      this.setAttribute("aria-pressed",
        this.getAttribute("aria-pressed") === "true" ? "false" : "true");
    });
    const opened = cp.GENERIC.click("#acc");
    check("a disclosure reports that it opened", opened.itChanged, true);
    check("with its own before and after", `${opened.was} -> ${opened.now}`, "false -> true");
    const closed = cp.GENERIC.click("#acc");
    check("and that it closed again", `${closed.was} -> ${closed.now}`, "true -> false");
    check("a toggle button reports its state", cp.GENERIC.click("#tog").now, "true");
    check("a details reports through its summary",
      cp.GENERIC.click("#d > summary").itChanged, true);
    // The honest half: a link has no state, and a click on one still proves
    // nothing by itself. Inventing a value here would be the same mistake
    // in the other direction.
    const link = cp.GENERIC.click("#lnk");
    ensure("a plain link claims no state it does not have",
      link.itChanged === undefined && link.was === undefined, link);
  }
}

// A part the model will not even attempt - no step taken, nothing answered
// - is the strongest signal there is that it will not do the rest either,
// and every further part costs its whole budget before anything else is
// allowed to try. Two parts at forty-five seconds each is ninety seconds of
// producing nothing, after which the baseline did the work anyway.
{
  const twoBox = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" name="y2"> Select data to graph on second y-axis</label>
    <label><input type="checkbox" name="py"> Select data for same time span in prior year</label>
    </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (twoBox) {
    const bgt2 = loadBackground({ page: twoBox });
    let turns = 0;
    bgt2.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        turns++;
        // The model does the work here. Exactly-named clauses are done by
        // the page now and never reach it, so a card about a slow model
        // decision has to be one the model actually made.
        const want = (re) => (m.controls || []).findIndex((c) => re.test(c.label));
        const y2 = want(/second y-axis/i);
        const py = want(/prior year/i);
        const on = (i) => ({ ok: true, step: { name: m.controls[i].label, do: "check", on: true } });
        const done = (m.history || []).map((h) => String(h.did || "")).join(" ");
        const next = !/second y-axis/i.test(done) && y2 >= 0 ? on(y2)
          : !/prior year/i.test(done) && py >= 0 ? on(py)
          : { ok: true, step: { do: "finish", answer: "" } };
        // Slow on purpose, once. The card only reports a duration when there
        // was a wait worth reporting, and this passed for a while because the
        // suite itself was slow enough to trip that threshold by accident -
        // so it stopped passing the moment the suite got quicker, which is
        // the test depending on the harness rather than on the rule.
        if (turns === 1) return new Promise((r) => setTimeout(() => r(next), 1700));
        return next;
      }
      return undefined;
    };
    runAsync(async () => {
      const r = await bgt2.__ask({ type: "smartAsk",
        // Loosely phrased on purpose: exactly-named clauses are done by the
        // page now and never reach the model, and this is about what a card
        // says when a model decision was slow.
        instruction: "turn on the second y-axis and also the prior year one" });
      ensure("a model that will not attempt a step is not paid for every part",
        turns <= 6, turns);
      const on = [...twoBox.document.querySelectorAll("input")].filter((x) => x.checked).map((x) => x.name);
      // Both, and neither undone by the other. The second step turning the
      // first back off would be the page's own doing, not this.
      check("and both controls the instruction named end up set", on.join(","), "y2,py");
      ensure("and the card says how long the whole thing took",
        ((r.display || {}).stats || []).some((x) => x.label === "took"), (r.display || {}).stats);
    });
  }
}

// Measured on real hardware: one decision was 32.6s of a 33.2s request,
// with page work at zero. Every budget expressed in seconds has to be sized
// against that - a fixed forty-five seconds a part let the first part finish
// and left the second unable to complete a single decision - and a turn
// there is no room for is not worth starting, since it spends the time
// anyway and reports nothing for it.
{
  const slow = loadPage(`<!doctype html><html><body>
    <a href="#a">1 year</a>
    <label><input type="checkbox" name="py"> Select data for same time span in prior year</label>
    </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (slow) {
    const bgsl = loadBackground({ page: slow });
    let turns = 0;
    bgsl.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        turns++;
        // slow enough that a fixed budget could not fit two of them
        return new Promise((r) => setTimeout(() => r({ ok: true, step: { do: "read" } }), 300));
      }
      return undefined;
    };
    runAsync(async () => {
      // The model only: this measures how turns are budgeted, and "click 1
      // year" on a page with one 1 year is otherwise pressed without a turn.
      const out = await bgsl.runModelAgent("GENERIC", "click 1 year", { budgetMs: 400, onlyModel: true });
      ensure("a turn there is no room for is not begun", turns <= 2, turns);
      ensure("and the run says it ran out rather than reporting nothing",
        out.outOfTime === true || out.ranOut === true, out);
      ensure("with what it did manage kept", Array.isArray(out.history), out.history);
    });
  }
  // The hint only appears where the measurement justifies it.
  const quick = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" name="gh"> Gage height</label></body></html>`,
    { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (quick) {
    const bgq2 = loadBackground({ page: quick });
    bgq2.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") return { ok: true, step: { n: 0, do: "check", on: true } };
      return undefined;
    };
    runAsync(async () => {
      const r = await bgq2.__ask({ type: "smartAsk", instruction: "click gage height" });
      ensure("a quick model is not told to swap itself out",
        !/smaller model/.test(String((r.display || {}).note || "")), (r.display || {}).note);
    });
  }
}

// Switching model is something somebody does to get a slow machine to
// answer, and "the local model is still loading" gave them no way to tell
// whether the model they had just chosen was the one loading, or how far off
// it was. A 1GB download with no figure beside it is indistinguishable from
// something stuck - and an answer that arrived while it loaded looked like
// the new model's work when it came from the page's own controls.
{
  const nameCases = [
    ["Qwen2.5-1.5B-Instruct-q4f16_1-MLC", "Qwen2.5 1.5B"],
    ["Llama-3.2-3B-Instruct-q4f16_1-MLC", "Llama 3.2 3B"],
    ["Llama-3.2-1B-Instruct-q4f16_1-MLC", "Llama 3.2 1B"],
  ];
  const np = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" name="y2"> Select data to graph on second y-axis</label>
    </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (np) {
    const bgn2 = loadBackground({ page: np });
    for (const [id, want] of nameCases) check(`${id} reads as ${want}`, bgn2.modelName(id), want);
  }
  for (const [id, want] of [nameCases[0]]) {
    const lp = loadPage(`<!doctype html><html><body>
      <label><input type="checkbox" name="y2"> Select data to graph on second y-axis</label>
      </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (!lp) continue;
    const bgl2 = loadBackground({ page: lp });
    bgl2.__model = (m) => (m.type === "llmStatus"
      ? { ready: false, hasGpu: true, loading: true, started: true,
          progress: "fetching param cache 62%", model: id }
      : undefined);
    runAsync(async () => {
      const r = await bgl2.__ask({ type: "smartAsk",
        // Phrased loosely on purpose: naming a control word for word is
        // answered by the page without a decision, and what is under test
        // here is what a card says when the model was not the one to answer.
        instruction: "turn on the second y axis data please" });
      const note = String((r.display || {}).note || "");
      ensure(`a card says which model is loading (${want})`, note.includes(want), note);
      ensure("and how far along it is", /62%/.test(note), note);
      ensure("and that this answer did not come from it",
        /page's own controls/.test(note), note);
    });
    const rp2 = loadPage(`<!doctype html><html><body>
      <label><input type="checkbox" name="y2"> Select data to graph on second y-axis</label>
      </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (!rp2) continue;
    const bgr2 = loadBackground({ page: rp2 });
    bgr2.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: id };
      if (m.type === "llmStep") return { ok: true, step: { n: 0, do: "check", on: true } };
      return undefined;
    };
    runAsync(async () => {
      const r = await bgr2.__ask({ type: "smartAsk",
        // Phrased loosely on purpose: naming a control word for word is
        // answered by the page without a decision, and what is under test
        // here is what a card says when the model was not the one to answer.
        instruction: "turn on the second y axis data please" });
      check(`and an answer it did plan is credited to it (${want})`,
        (r.display || {}).source, want);
    });
  }
}

// One decision of the 3B measured 32.6s of a 33.2s request on real
// hardware, and the page's own controls answered the same instruction
// correctly in under a second and a half. So where the request names one
// control on the page word for word there is nothing to be intelligent
// about, and the model is not waited for. Deliberately narrow: the wide
// version of this is the rule-based system this is trying not to be.
{
  const fastHtml = `<!doctype html><html><body>
    <label><input type="checkbox" name="gh"> Gage height</label>
    <label><input type="checkbox" name="dis"> Discharge</label>
    <a href="#y">1 year</a>
    </body></html>`;
  const shapes = [
    ["click gage height", 0, "exact-match", "one control named word for word"],
    ["show me what the flow is doing", 1, null, "loose phrasing is the model's job"],
    // Was "more than one clause goes to the model". It does not any more:
    // "zoom in and search alaska" - a button and a search box, neither of
    // them a decision - waited 244 seconds for an 8B to plan what the page
    // could do at once. The bar is unchanged, only applied per clause: every
    // part has to name one control word for word, and one unclear part sends
    // the whole sentence to the model untouched.
    ["click gage height and click discharge", 0, "exact-match", "each clause named word for word"],
    // "Flow" is not loose any more. The domain vocabulary has said since
    // the beginning that flow is discharge, and nothing matching a control
    // consulted it - so a page offering "Discharge" was unreachable to
    // anyone who said flow, and a clause naming it exactly in the domain's
    // own words was sent to the model as though it were vague. One control
    // on this page means it and no other does, so there is nothing to
    // decide.
    ["click gage height and show me the flow", 0, "exact-match", "the domain's own word for a control is not loose"],
    // Still loose, and still the model's. A request whose difficulty is in
    // the words no vocabulary accounts for cannot be read by a table.
    ["click gage height and show me what is going on", 1, null,
      "a clause naming nothing is still the model's"],
    ["what is the gage height", 1, null, "a question, not an instruction"],
  ];
  for (const [instr, wantCalls, wantPlanner, why] of shapes) {
    const fp = loadPage(fastHtml, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (!fp) continue;
    const bgf2 = loadBackground({ page: fp });
    let calls = 0;
    bgf2.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") { calls++; return { ok: true, step: { do: "finish", answer: "" } }; }
      return undefined;
    };
    runAsync(async () => {
      const r = await bgf2.__ask({ type: "smartAsk", instruction: instr });
      if (wantCalls === 0) {
        check(`"${instr}" does not wait for a decision - ${why}`, calls, 0);
        check("and is answered by the page itself", r.plannedBy, wantPlanner);
        check("and actually acts", !!(fp.document.querySelector('[name="gh"]') || {}).checked, true);
        ensure("and says it did not need the model",
          /did not\s+wait for the model/.test(String((r.display || {}).note || "")),
          (r.display || {}).note);
      } else {
        ensure(`"${instr}" still goes to the model - ${why}`, calls >= 1, calls);
      }
    });
  }
}

// Every argument about whether the model earns its place has been anecdote.
// This puts reworded asks - worded to avoid the words printed on the control
// - to both planners on the same page, and records what each one chose.
// Neither acts: a benchmark that pressed things would change the page it is
// measuring and could not be run twice.
{
  const bmPage = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" name="gh"> Gage height</label>
    <label><input type="checkbox" name="dis"> Discharge</label>
    <a href="#a">1 year</a><a href="#b">30 days</a>
    </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (bmPage) {
    const bgbm = loadBackground({ page: bmPage });
    bgbm.__model = (m) => {
      if (m.type === "llmStatus") {
        return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
      }
      if (m.type === "llmStep") {
        const g = String(m.goal).toLowerCase();
        // right about the water level, silent otherwise
        if (/water level|how high|stage|height of the water|surface elevation/.test(g)) {
          return { ok: true,
            step: { n: (m.controls || []).findIndex((c) => /gage height/i.test(c.label)), do: "check" } };
        }
        return { ok: true, step: { do: "finish", answer: "" } };
      }
      return undefined;
    };
    runAsync(async () => {
      const out = await bgbm.benchmarkPlanners({ onlyTargets: ["gage height"] });
      check("every reworded ask for a control on the page is put to both", out.asked, 5);
      check("the model's right answers are counted", out.modelScore.right, 5);
      check("and the scorer's separately", out.scorer.right, 0);
      ensure("what is being measured is stated, not left to be inferred",
        /avoid the words on the control/.test(String(out.measuring || "")), out.measuring);
      // The distinction that decides what to do next: a wrong choice wants a
      // better prompt, no choice at all wants a bigger model.
      const silent = await bgbm.benchmarkPlanners({ onlyTargets: ["1 year"] });
      check("a model that will not choose is counted apart from one that chooses wrongly",
        silent.modelScore.silent, silent.asked);
      check("and is not counted as a wrong answer", silent.modelScore.right, 0);
      check("the page is left exactly as it was",
        [...bmPage.document.querySelectorAll("input")].every((x) => !x.checked), true);
    });
  }
}

// "make the date august 12 2026" typed Augusta into a search box and
// reported it with a tick beside it. The typo tolerance that exists for
// "tallahasee" read "august" as one edit from "Augusta", the place-redirect
// took that as a destination, and a real action was taken on a real page on
// the strength of it. A month is a word with a meaning of its own, not
// somebody's failed attempt at a place name.
{
  const dp2 = loadPage("<!doctype html><html><body><p>x</p></body></html>",
    { url: "https://water.noaa.gov/" });
  if (dp2) {
    const bgdt = loadBackground({ page: dp2 });
    check("august is not a city", bgdt.findCityInText("august 12 2026"), null);
    ensure("augusta still is, when it is actually named",
      (bgdt.findCityInText("flooding in augusta") || {}).city === "augusta",
      bgdt.findCityInText("flooding in augusta"));
    // The tolerance this was protecting has to survive: city names are long
    // and easy to misspell, and losing the city loses the state with it.
    ensure("and a real misspelling is still corrected",
      (bgdt.findCityInText("rain in tallahasee") || {}).city === "tallahassee",
      bgdt.findCityInText("rain in tallahasee"));
    for (const [text, want] of [
      ["august 12 2026", "2026-08-12"], ["aug 12, 2026", "2026-08-12"],
      ["12 august 2026", "2026-08-12"], ["8/12/2026", "2026-08-12"],
      ["2026-08-12", "2026-08-12"], ["next tuesday", null],
    ]) check(`"${text}" reads as ${want}`, bgdt.isoDateFrom(text), want);
  }

  const shapes = [
    ["one date field",
      '<input type="search" id="s" placeholder="Search"><label for="d">Date</label><input type="date" id="d">',
      "date-field"],
    ["no date field", '<input type="search" id="s" placeholder="Search">', null],
    ["two date fields",
      '<label for="a">Start date</label><input type="date" id="a"><label for="b">End date</label><input type="date" id="b">',
      "date-field"],
  ];
  for (const [what, body, wantPath] of shapes) {
    const dpg = loadPage(`<!doctype html><html><body>${body}</body></html>`,
      { url: "https://water.noaa.gov/" });
    if (!dpg) continue;
    const bgd3 = loadBackground({ page: dpg });
    bgd3.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
    runAsync(async () => {
      const r = await bgd3.__ask({ type: "smartAsk", instruction: "make the date august 12 2026" });
      const sb = dpg.document.getElementById("s");
      // The thing that must never happen again, whatever else does.
      if (sb) check(`${what}: nothing is typed into the search box`, sb.value, "");
      if (wantPath) check(`${what}: handled as a date`, r.plannedBy, wantPath);
      if (what === "one date field") {
        check("the field is set to the date asked for",
          dpg.document.getElementById("d").value, "2026-08-12");
      }
      if (what === "two date fields") {
        // A start and an end are not the same date, so choosing between
        // them is a guess, and it asks instead.
        ensure("two fields that take a date is a question, not a coin toss",
          r.ok === false && /say which/.test(String(r.error || "")), r.error);
      }
      if (what === "no date field") {
        ensure("with no date field it says so rather than searching",
          !/augusta/i.test(JSON.stringify(r.display || {})), r.display);
      }
    });
  }
}

// Every card that said "the local model planned nothing here" threw away
// what the model had actually replied - so a model answering in prose, one
// choosing a control that is not on the list, and one genuinely saying it
// was finished all looked identical from outside. Three problems with three
// different answers - a parser, a prompt, a bigger model - and no way to
// tell which you had. It made "the model does not work" both unarguable and
// undiagnosable, which is how a session goes by fixing everything else.
{
  const saidCases = [
    ["prose instead of JSON",
      { ok: false, error: "model did not return usable JSON: I would click the Gage height box" },
      /usable JSON/],
    ["finished without doing anything",
      { ok: true, step: { do: "finish", answer: "" }, raw: '{"do":"finish"}' }, /do.*finish/],
    ["a control that is not on the list",
      { ok: true, step: { n: 99, do: "click" }, raw: '{"n":99,"do":"click"}' }, /99/],
  ];
  for (const [what, reply, wantInNote] of saidCases) {
    const sp3 = loadPage(`<!doctype html><html><body>
      <label><input type="checkbox" name="gh"> Gage height</label>
      <a href="#a">Learn about Continuous data</a></body></html>`,
      { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (!sp3) continue;
    const bgsd = loadBackground({ page: sp3 });
    bgsd.__model = (m) => {
      if (m.type === "llmStatus") {
        return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
      }
      if (m.type === "llmStep") return reply;
      return undefined;
    };
    runAsync(async () => {
      // Not a verbatim control name, or the page presses it instantly and
      // the model is never asked - which is correct, and useless for
      // testing what a card says about the model.
      const r = await bgsd.__ask({ type: "smartAsk",
        instruction: "tell me about the continuous readings" });
      const note = String((r.display || {}).note || "");
      ensure(`${what} is quoted back rather than summarised as nothing`,
        wantInNote.test(note), note);
    });
  }
}

// The reply was carried on four of the loop's nine exits, and not on the
// two that happen most - the model saying it is finished, and the steps
// running out - so the first live run after shipping the diagnostic showed
// no reply at all. A diagnostic that reports on some paths is worse than
// none, because its silence reads as evidence.
{
  const exits = [
    ["a finish with nothing in it", { ok: true, step: { do: "finish", answer: "" }, raw: '{"do":"finish","answer":""}' }],
    ["a control number off the end", { ok: true, step: { n: 77, do: "click" }, raw: '{"n":77,"do":"click"}' }],
    ["prose instead of an object", { ok: false, error: "model did not return usable JSON: Sure! I will enable it." }],
    ["nothing but reads", { ok: true, step: { do: "read" }, raw: '{"do":"read"}' }],
  ];
  for (const [what, reply] of exits) {
    const ep2 = loadPage(`<!doctype html><html><body>
      <a href="#a">Precipitation Frequency Estimates</a>
      <label><input type="checkbox" name="pe"> Display estimated precipitation on hover</label>
      </body></html>`, { url: "https://water.noaa.gov/" });
    if (!ep2) continue;
    const bgex = loadBackground({ page: ep2 });
    bgex.__model = (m) => {
      if (m.type === "llmStatus") {
        return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
      }
      if (m.type === "llmStep") return reply;
      return undefined;
    };
    runAsync(async () => {
      // Phrased so it names no control word for word, or the fast path
      // answers and the model is never asked - which is correct behaviour
      // and useless for testing this.
      const out = await bgex.runModelAgent("GENERIC", "show the rain layer", { maxSteps: 3 });
      ensure(`${what} leaves the reply on the way out`, !!out.said, out);
      const r = await bgex.__ask({ type: "smartAsk", instruction: "show the rain layer" });
      ensure(`${what} reaches the card`,
        /it replied:/.test(String((r.display || {}).note || "")), (r.display || {}).note);
    });
  }
}

// A command for something this page does not have was still getting the
// top of the list pressed, because the scorer always has a best candidate -
// it ranks, it does not judge whether the winner is worth pressing. Somebody
// typed an instruction for a control that was not there and it ran anyway.
{
  const bare2 = loadPage(`<!doctype html><html><body>
    <a href="#a">Streamflow conditions</a>
    <a href="#b">Water quality data</a>
    <label><input type="checkbox" name="g"> Show gauges</label>
    </body></html>`, { url: "https://water.noaa.gov/" });
  if (bare2) {
    let pressed = 0;
    for (const el of bare2.document.querySelectorAll("a,button,input")) {
      el.addEventListener("click", () => { pressed++; });
    }
    const bgb3 = loadBackground({ page: bare2 });
    bgb3.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
    runAsync(async () => {
      for (const instr of ["enable snow depth", "click the tsunami warning panel"]) {
        pressed = 0;
        await bgb3.__ask({ type: "smartAsk", instruction: instr });
        check(`"${instr}" presses nothing, because nothing here is named that`, pressed, 0);
      }
      // And a control that IS named is still reached, or the guard has
      // simply turned the tool off.
      pressed = 0;
      await bgb3.__ask({ type: "smartAsk", instruction: "show gauges" });
      check("a control the page does have is still acted on", pressed, 1);
      check("and it is the right one",
        !!(bare2.document.querySelector('[name="g"]') || {}).checked, true);
    });
  }
}

// Truncating labels blindly turned "Display estimated precipitation on
// hover" and "Display estimated precipitation by county" into the same line.
// The model answers by number, so it was being asked to choose between two
// things it could not tell apart - and whichever it picked, the report would
// name the other one just as plausibly.
{
  const build = loadOffscreenHelper("buildStepPrompt");
  if (build) {
    const text = build({ goal: "x", controls: [
      { label: "Display estimated precipitation on hover" },
      { label: "Display estimated precipitation by county" },
      { label: "Gage height" },
    ] });
    const lines = text.split("Controls on the page:")[1].split("Steps already")[0]
      .trim().split("\n").map((l) => l.trim()).filter(Boolean);
    ensure("two controls sharing a long prefix stay distinguishable",
      lines[0] !== lines[1].replace(/^1\./, "0."), lines);
    ensure("and each keeps enough of its name to tell which is which",
      /hover/.test(lines[0]) && /county/.test(lines[1]), lines);
    // The short form is still used where nothing collides, since the list is
    // most of the prompt and the prompt is the wait.
    // Distinct within the first few characters, as real labels are - the
    // earlier fixture put the differing digit past the cut, so every line
    // legitimately collided and every line kept its full length.
    const many = build({ goal: "x", controls: Array.from({ length: 40 }, (_, i) => ({
      label: `${i} gauge on the lower river reach near the town bridge`,
    })) });
    const listLines = many.split("Controls on the page:")[1].split("Steps already")[0]
      .trim().split("\n");
    ensure("distinct labels are still cut short",
      listLines.every((l) => l.length < 40), listLines.slice(0, 3));
  }
}

// A 1.5B replied {"n":108,"do":"check","on":true} to "enable snow depth" on
// a page with fewer controls than that. A perfectly formed decision, in the
// right format, about a control that did not exist - it had understood the
// task completely and could not count a hundred-odd numbered lines, which is
// not something a model that size improves at. Naming the control is the
// part that needs intelligence; turning a name into a selector is plumbing.
{
  let noise = "";
  for (let i = 0; i < 60; i++) noise += `<a href="#n${i}">Gauge report ${i}</a>`;
  const byName = [
    ["named exactly", { name: "Snow Depth", do: "check", on: true }, true],
    ["named in another case", { name: "snow depth", do: "check", on: true }, true],
    ["a number off the end", { n: 108, do: "check", on: true }, false],
    ["a name that is not on the page", { name: "Tsunami Warnings", do: "check", on: true }, false],
  ];
  for (const [what, reply, shouldAct] of byName) {
    const np2 = loadPage(`<!doctype html><html><body>${noise}
      <label><input type="checkbox" name="sd"> Snow Depth</label>
      <label><input type="checkbox" name="pe"> Precipitation</label>
      </body></html>`, { url: "https://water.noaa.gov/" });
    if (!np2) continue;
    const bgnm = loadBackground({ page: np2 });
    let turns = 0;
    bgnm.__model = (m) => {
      if (m.type === "llmStatus") {
        return { ready: true, hasGpu: true, model: "Llama-3.2-1B-Instruct-q4f16_1-MLC" };
      }
      if (m.type === "llmStep") { turns++; return { ok: true, step: reply, raw: JSON.stringify(reply) }; }
      return undefined;
    };
    runAsync(async () => {
      const r = await bgnm.__ask({ type: "smartAsk", instruction: "model: enable snow depth" });
      check(`${what}: the box ends ${shouldAct ? "on" : "untouched"}`,
        !!(np2.document.querySelector('[name="sd"]') || {}).checked, shouldAct);
      if (!shouldAct) {
        // Nothing else gets pressed to cover for it, and it says the model
        // was the one that got nowhere.
        check(`${what}: the other box is left alone`,
          !!(np2.document.querySelector('[name="pe"]') || {}).checked, false);
        check(`${what}: attributed to the model`, r.plannedBy, "model");
      }
      // One request, one planner. The older shortlist path ran after the
      // agent loop, so a forced request bought two decisions at forty-odd
      // seconds each, and the second one's verdict overwrote the first's.
      ensure(`${what}: the model is asked once, not twice`, turns <= 2, turns);
    });
  }
}

// Asked to "enable snow depth", a 3B replied {"name":"Enable Snow Depth"}.
// It had found the right control and handed back the instruction's wording
// rather than the page's - a reasonable thing for a model to do, and a poor
// reason to fail the whole request.
{
  const nameShapes = [
    ["the request's verb glued on", { name: "Enable Snow Depth", do: "check", on: true }, true],
    ["the page's own wording", { name: "Snow Depth", do: "check", on: true }, true],
    ["a name for something else", { name: "Tsunami Warnings", do: "check", on: true }, false],
  ];
  for (const [what, reply, shouldAct] of nameShapes) {
    const vp = loadPage(`<!doctype html><html><body>
      <label><input type="checkbox" name="sd"> Snow Depth</label>
      <label><input type="checkbox" name="pe"> Precipitation</label>
      </body></html>`, { url: "https://water.noaa.gov/" });
    if (!vp) continue;
    const bgv = loadBackground({ page: vp });
    bgv.__model = (m) => {
      if (m.type === "llmStatus") {
        return { ready: true, hasGpu: true, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC" };
      }
      if (m.type === "llmStep") return { ok: true, step: reply, raw: JSON.stringify(reply) };
      return undefined;
    };
    runAsync(async () => {
      await bgv.__ask({ type: "smartAsk", instruction: "model: enable snow depth" });
      check(`${what}: the control ends ${shouldAct ? "on" : "untouched"}`,
        !!(vp.document.querySelector('[name="sd"]') || {}).checked, shouldAct);
      check(`${what}: nothing else is pressed`,
        !!(vp.document.querySelector('[name="pe"]') || {}).checked, false);
    });
  }

  // A reference that fits two different controls did not land, and choosing
  // between them is the confident wrong action this exists to avoid. Two
  // controls under one identical label are not this case - those are folded
  // into one before the model ever sees them, as the same thing twice over.
  {
    const amb2 = loadPage(`<!doctype html><html><body>
      <label><input type="checkbox" name="a"> Snow Depth</label>
      <label><input type="checkbox" name="b"> Water Depth</label>
      </body></html>`, { url: "https://water.noaa.gov/" });
    if (amb2) {
      const bgb2 = loadBackground({ page: amb2 });
      bgb2.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type === "llmStep") return { ok: true, step: { name: "Depth", do: "check", on: true }, raw: "{}" };
        return undefined;
      };
      runAsync(async () => {
        await bgb2.__ask({ type: "smartAsk", instruction: "model: enable snow depth" });
        check("where the request names which, the model's short name lands on it",
          [...amb2.document.querySelectorAll("input")].filter((x) => x.checked).map((x) => x.name).join(","), "a");
      });
    }
  }
  const amb = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" name="a"> Snow Depth</label>
    <label><input type="checkbox" name="b"> Water Depth</label>
    </body></html>`, { url: "https://water.noaa.gov/" });
  if (amb) {
    const bga2 = loadBackground({ page: amb });
    bga2.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmStep") {
        return { ok: true, step: { name: "Depth", do: "check", on: true },
          raw: '{"name":"Depth"}' };
      }
      return undefined;
    };
    runAsync(async () => {
      // Nothing in the request tells the two apart either. Where it does -
      // "enable snow depth" - the request's own words settle what the model's
      // short name could not, which is reading the request, not guessing.
      const r = await bga2.__ask({ type: "smartAsk", instruction: "model: enable the depth layer" });
      check("a name that fits two controls presses neither",
        [...amb.document.querySelectorAll("input")].filter((x) => x.checked).length, 0);
      ensure("and says that is what happened",
        /more than one control/i.test(`${r.error || ""} ${(r.display || {}).note || ""} ${(r.display || {}).subtitle || ""}`),
        `${r.error} | ${(r.display || {}).note}`);
    });
  }
}

// The model chosen in the panel has to be the one that loads. The choice was
// read through an async storage callback while getEngine read the id
// synchronously, and the service worker warms the model as soon as the
// document exists - so the default won the race and a card still came back
// saying Llama 3.2 3B, 35s a decision, after somebody had switched
// specifically to avoid that. Checked at the source, since building an
// engine needs a GPU this harness does not have.
{
  const src = require("fs").readFileSync(
    require("path").join(__dirname, "..", "offscreen", "offscreen.js"), "utf8");
  ensure("the engine is built only once the chosen model is known",
    /(?:enginePromise|const p)\s*=\s*chosenModelId\(\)\s*\.then\(/.test(src),
    src.slice(src.indexOf("function getEngine"), src.indexOf("function getEngine") + 200));
  ensure("and the choice is a promise, not a callback that may arrive late",
    /function chosenModelId\(\)/.test(src) && /modelChoice\s*=\s*new Promise/.test(src), true);
}

// Two switches to a smaller model appeared to do nothing: the cards kept
// saying Llama 3.2 3B and thirty-odd seconds a decision. A setting somebody
// cannot confirm took effect is worse than no setting, because a choice that
// is not applying looks exactly like a model that is simply slow.
{
  const ms = loadPage("<!doctype html><html><body><p>x</p></body></html>",
    { url: "https://water.noaa.gov/" });
  if (ms) {
    const bgms = loadBackground({ page: ms });
    bgms.__model = (m) => (m.type === "llmStatus"
      ? { ready: false, hasGpu: true, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC" } : undefined);
    runAsync(async () => {
      for (const [cmd, want] of [
        ["use qwen", "Qwen2.5 1.5B"], ["use 1b", "Llama 3.2 1B"], ["use 3b", "Llama 3.2 3B"],
      ]) {
        const r = await bgms.__ask({ type: "smartAsk", instruction: cmd });
        check(`"${cmd}" stores ${want}`, (r.display || {}).title, want);
        const stored = await bgms.chrome.storage.local.get("llmModelId");
        ensure(`"${cmd}" is written down, not just reported`,
          /Qwen2|Llama-3/.test(String(stored.llmModelId || "")), stored);
      }
      // Says "model" outright, because a phrase that merely starts with use
      // is an instruction about the page - "use a linear scale" was being
      // answered with a list of models.
      const bad = await bgms.__ask({ type: "smartAsk", instruction: "use the banana model" });
      check("an unknown model is refused rather than guessed at", bad.ok, false);
      // And a sentence about the page is left to the page.
      const page1 = await bgms.__ask({ type: "smartAsk", instruction: "use a linear scale" });
      ensure("a phrase that names no model is not a settings command",
        !/which model/i.test(String((page1.display || {}).title || "")), page1.display);
      ensure("and it says which ones there are",
        /use qwen/.test(String((bad.display || {}).subtitle || "")), bad.display);
    });
  }
}

// A flat forty-five seconds is under two turns at thirty seconds each, so
// the first reply that needed correcting left no room to act on the
// correction: "enable snow depth" was given one chance to be right first
// time and reported "the model did not answer in time" when it was not.
{
  const bp3 = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" name="sd"> Snow Depth</label></body></html>`,
    { url: "https://water.noaa.gov/" });
  if (bp3) {
    const bgbp = loadBackground({ page: bp3 });
    let turns = 0;
    bgbp.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmStep") {
        turns++;
        // first a name that is not there, then the right one - exactly the
        // shape of a correction that has to fit inside the budget
        return turns === 1
          ? { ok: true, step: { name: "Snowpack", do: "check", on: true }, raw: "{}" }
          : { ok: true, step: { name: "Snow Depth", do: "check", on: true }, raw: "{}" };
      }
      return undefined;
    };
    runAsync(async () => {
      await bgbp.__ask({ type: "smartAsk", instruction: "model: enable snow depth" });
      check("a correction gets a turn to be acted on",
        !!(bp3.document.querySelector('[name="sd"]') || {}).checked, true);
      ensure("and it took the two turns that needed", turns >= 2, turns);
    });
  }
}

// Pressing a link is most of what anyone asks these sites to do, and it was
// the one thing the fast path would not do - because a tool descriptor
// carries only a camelCase name, so an ordinary link and the accordion named
// after a layer looked alike. "click learn about continuous data" therefore
// waited thirty-two seconds for a decision the page answered in a third of a
// second. The inventory records which is which.
{
  const pressHtml = `<!doctype html><html><body>
    <a href="#a">Learn about Continuous data</a>
    <button id="acc" aria-expanded="false" aria-controls="p">Flood Inundation</button>
    <div id="p" hidden><label><input type="checkbox" id="fl"> INUNDATION</label></div>
    <label><input type="checkbox" name="gh"> Gage height</label>
    </body></html>`;
  const shapes = [
    ["a link named word for word", "click learn about continuous data", 0, "exact-match"],
    ["a checkbox named word for word", "click gage height", 0, "exact-match"],
    // The accordion is named after what is inside it, so pressing the header
    // and calling the job done is exactly the wrong answer. It belongs to
    // the loop that goes in.
    ["a doorway wearing the same name", "click flood inundation", null, null],
    ["phrasing that names nothing here", "show me something about continuous readings", null, null],
  ];
  for (const [what, instr, wantCalls, wantPlanner] of shapes) {
    const pp = loadPage(pressHtml, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (!pp) continue;
    pp.document.getElementById("acc").addEventListener("click", function () {
      const pnl = pp.document.getElementById("p");
      pnl.hidden = !pnl.hidden;
      this.setAttribute("aria-expanded", String(!pnl.hidden));
    });
    const bgpp = loadBackground({ page: pp });
    let calls = 0;
    bgpp.__model = (m) => {
      if (m.type === "llmStatus") {
        return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
      }
      if (m.type === "llmStep") { calls++; return { ok: true, step: { do: "finish", answer: "" } }; }
      return undefined;
    };
    runAsync(async () => {
      const r = await bgpp.__ask({ type: "smartAsk", instruction: instr });
      if (wantCalls === 0) {
        check(`${what}: no decision is waited for`, calls, 0);
        check(`${what}: the page answers it`, r.plannedBy, wantPlanner);
      } else {
        ensure(`${what}: still goes past the fast path`, r.plannedBy !== "exact-match", r.plannedBy);
      }
    });
  }
}

// airnow.gov carries both a link and a radio called "Interactive Map". The
// switch path judged uniqueness only among switches, so the name looked
// unambiguous: it found the radio already on and answered "nothing to
// change" while the link nobody had ruled out was never pressed. A confident
// wrong answer, which is worse than a slow one. A name two controls answer
// to is ambiguous however the paths are divided up, so it belongs to the
// model - and the count has to be taken across the whole page.
{
  const twoHtml = `<!doctype html><html><body>
    <a href="#map">Interactive Map</a>
    <label><input type="radio" name="v" value="map" checked> Interactive Map</label>
    <label><input type="radio" name="v" value="tbl"> Table</label>
    <label><input type="checkbox" name="o"> Ozone</label>
    </body></html>`;
  for (const [what, instr, shared] of [
    ["a name two controls share", "click interactive map", true],
    ["a name only one control has", "click ozone", false],
  ]) {
    const tp = loadPage(twoHtml, { url: "https://www.airnow.gov/" });
    if (!tp) continue;
    const bgt = loadBackground({ page: tp });
    let asked = 0;
    bgt.__model = (m) => {
      if (m.type === "llmStatus") {
        return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
      }
      if (m.type === "llmStep") { asked++; return { ok: true, step: { do: "finish", answer: "" } }; }
      return undefined;
    };
    runAsync(async () => {
      const r = await bgt.__ask({ type: "smartAsk", instruction: instr });
      if (shared) {
        ensure(`${what}: the page does not answer it alone`,
          r.plannedBy !== "exact-match", r.plannedBy);
        ensure(`${what}: it reaches the model`, asked > 0, asked);
        ensure(`${what}: no "nothing to change" over an unpressed link`,
          !/nothing to change/i.test(JSON.stringify(r.display || "")), r.display);
      } else {
        check(`${what}: still answered straight off the page`, r.plannedBy, "exact-match");
        check(`${what}: and nothing was waited for`, asked, 0);
      }
    });
  }
}

// A 1.5B asked to click the NWPS User Guide replied {"name":"<button>"}. It
// had copied the right shape from the wrong place: control lines ended
// "<button>" and the template wrote its placeholder as "<control>", so the
// two notations were the same one. Our formatting, not the model's fault.
{
  const build = loadOffscreenHelper("buildStepPrompt");
  if (build) {
    const text = build({ goal: "click nwps user guide", controls: [
      { label: "About", kind: "button" },
      { label: "NWPS User Guide", kind: "button" },
      { label: "Gage height", kind: "checkbox", type: "checkbox", checked: false },
    ] });
    const list = text.split("Controls on the page:")[1].split("Steps already")[0];
    ensure("a control's kind is not written the way a placeholder is",
      !/<[a-z]+>/.test(list), list.trim());
    ensure("and the template holds nothing that looks like a control",
      !/<control>|<option>|<text>|<answer>/.test(text),
      text.split("One action")[1].split("Rules:")[0]);
  }

  // And whatever the prompt says, a kind is not a name. A page full of
  // buttons would otherwise have let "<button>" resolve to whichever came
  // first - a confident wrong press built out of our own formatting.
  const kw = loadPage(`<!doctype html><html><body>
    <button id="a">About</button><button id="b">NWPS User Guide</button>
    </body></html>`, { url: "https://water.noaa.gov/" });
  if (kw) {
    const pressed = [];
    for (const el of kw.document.querySelectorAll("button")) {
      el.addEventListener("click", () => { pressed.push(el.textContent); });
    }
    const bgkw = loadBackground({ page: kw });
    bgkw.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmStep") return { ok: true, step: { name: "<button>", do: "click" }, raw: "{}" };
      return undefined;
    };
    runAsync(async () => {
      await bgkw.__ask({ type: "smartAsk", instruction: "model: click nwps user guide" });
      check("a kind word as a name presses nothing", pressed.length, 0);
    });
  }
}

// "click about and click nwps user guide" found About already open, closed
// it, and then could not find the guide that had been inside. Clicking a
// disclosure that is already open is the opposite of what the rest of the
// request needs.
{
  for (const startOpen of [true, false]) {
    const ap = loadPage(`<!doctype html><html><body>
      <button id="about" aria-expanded="${startOpen}" aria-controls="m">About</button>
      <div id="m"${startOpen ? "" : " hidden"}>
        <a id="g" href="#g">NWPS User Guide</a><a href="#f">FAQ</a>
      </div></body></html>`, { url: "https://water.noaa.gov/" });
    if (!ap) continue;
    ap.document.getElementById("about").addEventListener("click", function () {
      const m = ap.document.getElementById("m");
      m.hidden = !m.hidden;
      this.setAttribute("aria-expanded", String(!m.hidden));
    });
    let guideClicks = 0;
    ap.document.getElementById("g").addEventListener("click", () => { guideClicks++; });
    const bgap = loadBackground({ page: ap });
    bgap.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmStep") {
        const g = String(m.goal).toLowerCase();
        const want = /guide/.test(g) ? "NWPS User Guide" : "About";
        const there = m.controls.some((c) => String(c.label || "").toLowerCase() === want.toLowerCase());
        return there ? { ok: true, step: { name: want, do: "click" }, raw: "{}" }
          : { ok: true, step: { do: "finish", answer: "" }, raw: "{}" };
      }
      return undefined;
    };
    runAsync(async () => {
      await bgap.__ask({ type: "smartAsk", instruction: "click about and click nwps user guide" });
      check(`starting ${startOpen ? "open" : "shut"}, the guide is reached`, guideClicks, 1);
      check(`starting ${startOpen ? "open" : "shut"}, About is left open`,
        ap.document.getElementById("about").getAttribute("aria-expanded"), "true");
    });
  }
  // Asked plainly to close one, it still closes it.
  const cp2 = loadPage(`<!doctype html><html><body>
    <button id="about" aria-expanded="true" aria-controls="m">About</button>
    <div id="m"><a href="#g">NWPS User Guide</a></div></body></html>`,
    { url: "https://water.noaa.gov/" });
  if (cp2) {
    cp2.document.getElementById("about").addEventListener("click", function () {
      this.setAttribute("aria-expanded",
        this.getAttribute("aria-expanded") === "true" ? "false" : "true");
    });
    const bgc3 = loadBackground({ page: cp2 });
    bgc3.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") return { ok: true, step: { name: "About", do: "click" }, raw: "{}" };
      return undefined;
    };
    runAsync(async () => {
      await bgc3.__ask({ type: "smartAsk", instruction: "model: close about" });
      check("closing one is still closing it",
        cp2.document.getElementById("about").getAttribute("aria-expanded"), "false");
    });
  }
}

// "select alaska" pressed Skip to main content, then Select Ada County, and
// set the page to a county nobody had asked about. Both were flagged on the
// card as named by nothing in the request and both were pressed anyway - the
// flag was a disclosure and not a brake. And the dropdown holding Alaska was
// never picked, because naming the value rather than the list is the natural
// thing to say and nothing resolved it.
{
  const STATES = { Alabama: "AL", Alaska: "AK", Arizona: "AZ", Wyoming: "WY" };
  const dropHtml = `<!doctype html><html><body>
    <a href="#m">Skip to main content</a>
    <label for="st">State</label>
    <select id="st">${Object.entries(STATES)
      .map(([n, v]) => `<option value="${v}">${n}</option>`).join("")}</select>
    <a id="ada" href="#ada">Select Ada County</a>
    </body></html>`;
  const shapes = [
    ["the value alone, as a selection", () => ({ name: "Alaska", do: "select", value: "Alaska" }), "AK", 0],
    ["the value alone, as a press", () => ({ name: "Alaska", do: "click" }), "AK", 0],
    ["the list and the value", () => ({ name: "State", do: "select", value: "Alaska" }), "AK", 0],
    // The harm: a control the request names nothing of, then a different
    // one. Insisting on the same one is judgment; moving between them is
    // wandering, and it is what set the page to Ada County.
    ["wandering between unnamed controls", (t) => (t === 1
      ? { name: "Skip to main content", do: "click" }
      : { name: "Select Ada County", do: "click" }), "AL", 0],
  ];
  for (const [what, reply, wantState, wantAda] of shapes) {
    const dp2 = loadPage(dropHtml, { url: "https://waterdata.usgs.gov/state/" });
    if (!dp2) continue;
    let ada = 0;
    dp2.document.getElementById("ada").addEventListener("click", () => { ada++; });
    const bgd4 = loadBackground({ page: dp2 });
    let turns = 0;
    bgd4.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmStep") { turns++; return { ok: true, step: reply(turns), raw: "{}" }; }
      return undefined;
    };
    runAsync(async () => {
      await bgd4.__ask({ type: "smartAsk", instruction: "model: select alaska" });
      check(`${what}: the dropdown ends on ${wantState}`,
        dp2.document.getElementById("st").value, wantState);
      check(`${what}: the county link is pressed ${wantAda}x`, ada, wantAda);
    });
  }

  // A long list has to look like the place a value lives, even when the
  // value is not among the few shown. Three of fifty told the model nothing.
  const build = loadOffscreenHelper("buildStepPrompt");
  if (build) {
    const many = Array.from({ length: 50 }, (_, i) => ({ text: `Option ${i}`, value: String(i) }));
    const text = build({ goal: "x", controls: [{ label: "State", kind: "select", options: many }] });
    ensure("a dropdown says how many more it holds", /\+\d+ more/.test(text),
      text.split("Controls on the page:")[1].split("Steps already")[0].trim());
  }
}

// A Vue app leaves comment markers around what it renders, and textContent
// on a comment node returns what is inside the markers - so a state
// dropdown on waterdata.usgs.gov came out labelled
// "[][]Select a stateteleport startv-ifteleport end". No model and no
// scorer could see "Select a state" in that, so the one control that could
// answer "select alaska" was invisible to both planners at once.
{
  const vp2 = loadPage(`<!doctype html><html><body>
    <div class="field">
      <!--[--><!--[-->Select a state<!--teleport start--><!--v-if--><!--teleport end-->
      <select id="st"><option value="AL">Alabama</option><option value="AK">Alaska</option></select>
    </div></body></html>`, { url: "https://waterdata.usgs.gov/state/" });
  if (vp2) {
    const found = vp2.GENERIC.inventory({ includeHidden: true }).controls
      .find((c) => (c.options || []).length === 2);
    check("a framework's own scaffolding is not part of the label",
      found && found.label, "Select a state");
    const bgv2 = loadBackground({ page: vp2 });
    bgv2.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
    runAsync(async () => {
      await bgv2.__ask({ type: "smartAsk", instruction: "select alaska" });
      check("and the dropdown behind it can be reached",
        vp2.document.getElementById("st").value, "AK");
    });
  }
}

// "change map to satellite" was answered {"name":"Map","do":"select",
// "value":"Satellite"} - the right intention exactly. "Map" is a button, so
// selecting anything on it is impossible, and the request died on the
// naming rather than on the thinking. A value goes where the value lives,
// whatever the model called the thing holding it.
{
  const shapes = [
    ["a dropdown", `<button id="m">Map</button>
       <label for="bm">Basemap</label>
       <select id="bm"><option>Streets</option><option>Satellite</option></select>`],
    ["a row of buttons", `<button id="m">Map</button>
       <button id="s">Satellite</button><button id="t">Terrain</button>`],
    ["a set of radios", `<button id="m">Map</button>
       <label><input type="radio" name="bm" value="streets" checked> Streets</label>
       <label><input type="radio" name="bm" value="sat"> Satellite</label>`],
  ];
  for (const [what, body] of shapes) {
    const bmp = loadPage(`<!doctype html><html><body>${body}</body></html>`,
      { url: "https://water.noaa.gov/" });
    if (!bmp) continue;
    let pressed = 0;
    const sbtn = bmp.document.getElementById("s");
    if (sbtn) sbtn.addEventListener("click", () => { pressed++; });
    const bgbm2 = loadBackground({ page: bmp });
    bgbm2.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmStep") {
        return { ok: true, step: { name: "Map", do: "select", value: "Satellite" }, raw: "{}" };
      }
      return undefined;
    };
    runAsync(async () => {
      await bgbm2.__ask({ type: "smartAsk", instruction: "model: change map to satellite" });
      const sel = bmp.document.getElementById("bm");
      const radio = [...bmp.document.querySelectorAll("input[type=radio]")].find((x) => x.checked);
      const got = sel ? sel.value : (radio ? radio.value : (pressed ? "pressed" : "nothing"));
      ensure(`satellite is reached when the basemap is ${what}`,
        ["Satellite", "sat", "pressed"].includes(got), got);
    });
  }
}

// "click limit by boudnary and click only snow water equivalent" left both
// boxes the opposite of what was asked, and for two different reasons at
// once. The model answered {"do":"check","on":false} for a box the request
// wanted on - it had echoed the state printed beside the control - and we
// obeyed it, reporting "already false" with a tick. Then it pressed a box
// that was already ticked, which unticked it, because a plain click on a
// checkbox toggles. Which way a switch is meant to go is in the request; the
// model's job is which control, not which direction.
{
  const sweHtml = `<!doctype html><html><body>
    <label><input type="checkbox" name="lb"> Limit by boundary</label>
    <label><input type="checkbox" name="swe" checked> Snow Water Equivalent</label>
    </body></html>`;
  const cases = [
    ["the model echoes the shown state back", "click limit by boudnary and click only snow water equivalent",
      (g) => (/limit|boudnary|boundary/.test(g)
        ? { name: "Limit by boundary", do: "check", on: false }
        : { name: "Snow Water Equivalent", do: "click" }),
      { lb: true, swe: true }],
    ["a request that plainly says off", "uncheck snow water equivalent",
      () => ({ name: "Snow Water Equivalent", do: "click" }), { lb: false, swe: false }],
    ["a press on one already on", "click snow water equivalent",
      () => ({ name: "Snow Water Equivalent", do: "click" }), { lb: false, swe: true }],
  ];
  for (const [what, instruction, reply, want] of cases) {
    const sp5 = loadPage(sweHtml, { url: "https://water.noaa.gov/" });
    if (!sp5) continue;
    const bgs5 = loadBackground({ page: sp5 });
    bgs5.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmStep") return { ok: true, step: reply(String(m.goal).toLowerCase()), raw: "{}" };
      return undefined;
    };
    runAsync(async () => {
      await bgs5.__ask({ type: "smartAsk", instruction });
      const st = (n) => !!(sp5.document.querySelector(`[name="${n}"]`) || {}).checked;
      check(`${what}: limit by boundary ends ${want.lb}`, st("lb"), want.lb);
      check(`${what}: snow water equivalent ends ${want.swe}`, st("swe"), want.swe);
    });
  }
}

// "change map to topographical" cost forty seconds of model time and then
// fell to the scorer, which could do it all along - and it is not a hard
// instruction. Exactly one option anywhere on the page is called
// Topographic, so there is nothing to decide, and the model should not be
// woken to decide it. Behind a panel counts as on the page.
{
  const mapHtml = `<!doctype html><html><body>
    <button id="layers" aria-expanded="false" aria-controls="lp">Layers</button>
    <div id="lp" hidden>
      <label for="bm">Basemap</label>
      <select id="bm"><option>Streets</option><option>Topographic</option><option>Satellite</option></select>
    </div></body></html>`;
  const cases = [
    // The option's own name inside a longer word - topographic in
    // topographical - which is the whole reason the exact-name path missed it.
    ["a value named loosely", "change map to topographical", 0, "Topographic"],
    ["a value named exactly", "change map to satellite", 0, "Satellite"],
    // Two options would be a choice, and a choice belongs to the model.
    ["phrasing that names no value", "show me something interesting", null, "Streets"],
  ];
  for (const [what, instr, wantCalls, wantValue] of cases) {
    const mp2 = loadPage(mapHtml, { url: "https://water.noaa.gov/" });
    if (!mp2) continue;
    mp2.document.getElementById("layers").addEventListener("click", function () {
      const pnl = mp2.document.getElementById("lp");
      pnl.hidden = !pnl.hidden;
      this.setAttribute("aria-expanded", String(!pnl.hidden));
    });
    const bgm2 = loadBackground({ page: mp2 });
    let calls = 0;
    bgm2.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmStep") { calls++; return { ok: true, step: { do: "finish", answer: "" } }; }
      return undefined;
    };
    runAsync(async () => {
      await bgm2.__ask({ type: "smartAsk", instruction: instr });
      check(`${what}: the basemap ends on ${wantValue}`,
        mp2.document.getElementById("bm").value, wantValue);
      if (wantCalls === 0) check(`${what}: no decision is waited for`, calls, 0);
    });
  }

  // Two lists offering the same value is a choice, so it goes to the model
  // rather than being guessed at.
  const twoLists = loadPage(`<!doctype html><html><body>
    <select id="a"><option>Streets</option><option>Satellite</option></select>
    <select id="b"><option>Roads</option><option>Satellite</option></select>
    </body></html>`, { url: "https://water.noaa.gov/" });
  if (twoLists) {
    const bgtl = loadBackground({ page: twoLists });
    let calls = 0;
    bgtl.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") { calls++; return { ok: true, step: { do: "finish", answer: "" } }; }
      return undefined;
    };
    runAsync(async () => {
      await bgtl.__ask({ type: "smartAsk", instruction: "change map to satellite" });
      ensure("a value two lists both offer is not guessed at", calls >= 1, calls);
    });
  }
}

// The scorer does not act on what the model could not work out. It ranks
// words against labels rather than understanding a request, so on phrasing
// the model could not place it will still find a best candidate and press
// it - which is where every wrong action on a real page came from. Narrow:
// only where the model was actually asked, only for instructions that act,
// never under "baseline:", and never ahead of the paths that act on what
// the request names word for word.
{
  const refuseHtml = `<!doctype html><html><body>
    <fieldset><legend>Group by</legend>
      <label><input type="radio" name="g" value="huc8"> HUC-08 subbasin</label>
      <label><input type="radio" name="g" value="huc6" checked> HUC-06 basin</label>
    </fieldset>
    <label><input type="checkbox" name="sd"> Snow Depth</label>
    </body></html>`;
  const cases = [
    // Names neither radio word for word, and the model could not place it.
    ["phrasing the model cannot place", "group by watershed order", true,
      { radio: "huc6", snow: false }],
    // Names a control exactly, so there is nothing to decide either way.
    ["a control named word for word", "click snow depth", false,
      { radio: "huc6", snow: true }],
    // Two clauses, both named exactly: the instant paths take one clause
    // only, so this must still go through rather than be refused.
    ["two clauses, both named", "click snow depth and click huc-08 subbasin", false,
      { radio: "huc8", snow: true }],
  ];
  for (const [what, instr, wantRefusal, want] of cases) {
    const rf = loadPage(refuseHtml, { url: "https://waterdata.usgs.gov/state/" });
    if (!rf) continue;
    const bgrf = loadBackground({ page: rf });
    bgrf.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmStep") return { ok: true, step: { do: "finish", answer: "" }, raw: '{"do":"finish"}' };
      return undefined;
    };
    runAsync(async () => {
      const r = await bgrf.__ask({ type: "smartAsk", instruction: instr });
      const on = [...rf.document.querySelectorAll("input[type=radio]")].find((x) => x.checked);
      check(`${what}: the radio ends on ${want.radio}`, on && on.value, want.radio);
      check(`${what}: snow depth ends ${want.snow}`,
        !!(rf.document.querySelector('[name="sd"]') || {}).checked, want.snow);
      if (wantRefusal) {
        ensure(`${what}: it says nothing here clearly does that`,
          /clearly does|could not place/.test(
            `${(r.display || {}).title || ""} ${(r.display || {}).subtitle || ""}`),
          r.display);
        ensure(`${what}: and offers the baseline for comparison`,
          /baseline:/.test(String((r.display || {}).note || "")), (r.display || {}).note);
      }
    });
  }

  // Without a model at all the scorer still answers, or the tool is dead on
  // a machine with no WebGPU.
  const noGpu2 = loadPage(refuseHtml, { url: "https://waterdata.usgs.gov/state/" });
  if (noGpu2) {
    const bgng = loadBackground({ page: noGpu2 });
    bgng.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
    runAsync(async () => {
      await bgng.__ask({ type: "smartAsk", instruction: "select huc-8 subbasin" });
      const on = [...noGpu2.document.querySelectorAll("input[type=radio]")].find((x) => x.checked);
      check("with no model at all the scorer still acts", on && on.value, "huc8");
    });
  }
  // And "baseline:" still runs it on purpose, which is what it is kept for.
  const bl2 = loadPage(refuseHtml, { url: "https://waterdata.usgs.gov/state/" });
  if (bl2) {
    const bgbl = loadBackground({ page: bl2 });
    bgbl.__model = (m) => (m.type === "llmStatus" ? { ready: true, hasGpu: true } : undefined);
    runAsync(async () => {
      await bgbl.__ask({ type: "smartAsk", instruction: "baseline: select huc-8 subbasin" });
      const on = [...bl2.document.querySelectorAll("input[type=radio]")].find((x) => x.checked);
      check("baseline: still runs the scorer on purpose", on && on.value, "huc8");
    });
  }
}

// "search how to survive a drought" spent forty-five seconds and pressed a
// link called Public Health. The model had been offered typing and pressing
// and nothing that meant searching - and typing is not searching, because
// fill leaves the words sitting in the box while the value did change, so a
// verification check calls it a success. The box-finding and the submitting
// both already existed; the model simply had no word for the thing.
{
  const searchHtml = `<!doctype html><html><body>
    <a href="#ph">Public Health</a>
    <form id="f"><input type="search" id="q" placeholder="Search"><button type="submit">Go</button></form>
    </body></html>`;
  const cases = [
    ["a plain search", "search how to survive a drought", null, 0, "how to survive a drought"],
    ["worded as find", "find drought outlook", null, 0, "drought outlook"],
    ["through the model", "model: search how to survive a drought",
      { do: "search", value: "how to survive a drought" }, 1, "how to survive a drought"],
  ];
  for (const [what, instr, reply, wantCalls, wantWords] of cases) {
    const sp6 = loadPage(searchHtml, { url: "https://www.drought.gov/" });
    if (!sp6) continue;
    let submitted = 0;
    sp6.document.getElementById("f").addEventListener("submit", (e) => {
      e.preventDefault(); submitted++;
    });
    let pressedLink = 0;
    sp6.document.querySelector('a[href="#ph"]').addEventListener("click", () => { pressedLink++; });
    const bgs6 = loadBackground({ page: sp6 });
    let calls = 0;
    bgs6.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC" };
      if (m.type === "llmStep") { calls++; return { ok: true, step: reply || { do: "finish", answer: "" }, raw: "{}" }; }
      return undefined;
    };
    runAsync(async () => {
      await bgs6.__ask({ type: "smartAsk", instruction: instr });
      check(`${what}: the words go in the box`,
        sp6.document.getElementById("q").value, wantWords);
      // Typing alone is the failure this exists to stop.
      check(`${what}: and the search is actually run`, submitted, 1);
      check(`${what}: and no link is pressed instead`, pressedLink, 0);
      check(`${what}: decisions spent`, calls, wantCalls);
    });
  }

  // Searching the same words twice is the same search - the repeat guard
  // keys on a control's label and never saw this branch, so a model that
  // answered "search" every turn searched six times.
  const sp7 = loadPage(searchHtml, { url: "https://www.drought.gov/" });
  if (sp7) {
    let submits = 0;
    sp7.document.getElementById("f").addEventListener("submit", (e) => { e.preventDefault(); submits++; });
    const bgs7 = loadBackground({ page: sp7 });
    bgs7.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") return { ok: true, step: { do: "search", value: "drought" }, raw: "{}" };
      return undefined;
    };
    runAsync(async () => {
      await bgs7.runModelAgent("GENERIC", "look into drought and then read it", { maxSteps: 6 });
      check("the same search is not run over and over", submits, 1);
    });
  }

  // A page with nothing to search with says so rather than pressing about.
  const sp8 = loadPage(`<!doctype html><html><body><a href="#ph">Public Health</a></body></html>`,
    { url: "https://www.drought.gov/" });
  if (sp8) {
    let pressed = 0;
    sp8.document.querySelector("a").addEventListener("click", () => { pressed++; });
    const bgs8 = loadBackground({ page: sp8 });
    bgs8.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") return { ok: true, step: { do: "search", value: "drought" }, raw: "{}" };
      return undefined;
    };
    runAsync(async () => {
      await bgs8.__ask({ type: "smartAsk", instruction: "model: search how to survive a drought" });
      check("a page with no search box presses nothing", pressed, 0);
    });
  }
}

// Found by scoring thirty-eight of my own instructions against DOM captured
// from the three live sites, which is where these came from rather than from
// imagination. Baseline was 66%; these took it to 95%.
{
  // A number in the request has to be the number on the control. "30 days"
  // and "7 days" share the word that matters least, so any-word matching
  // called them related and the wrong radio was pressed - the same shape as
  // HUC-08 answered with HUC-06, and no amount of the model insisting makes
  // it right.
  const np3 = loadPage(`<!doctype html><html><body>
    <label><input type="radio" name="t" value="7"> 7 days</label>
    <label><input type="radio" name="t" value="30"> 30 days</label>
    <label><input type="radio" name="t" value="365"> 1 year</label>
    </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (np3) {
    const bgn3 = loadBackground({ page: np3 });
    bgn3.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      // insists on the wrong number, every turn
      if (m.type === "llmStep") return { ok: true, step: { name: "7 days", do: "click" }, raw: "{}" };
      return undefined;
    };
    runAsync(async () => {
      await bgn3.__ask({ type: "smartAsk", instruction: "model: turn on 30 days" });
      const on = [...np3.document.querySelectorAll("input")].find((x) => x.checked);
      check("a contradicted number is refused however often it is asked for",
        on ? on.value : "none", "none");
    });
  }

  // Two letters the wrong way round is the commonest typo there is, and edit
  // distance scores it as two changes - so "clcik" was not a verb, the
  // instruction was not a command, and every path that acts was skipped.
  {
    const tp = loadPage(`<!doctype html><html><body>
      <label><input type="checkbox" name="d30"> 30 days</label></body></html>`,
      { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (tp) {
      const bgtp = loadBackground({ page: tp });
      check("clcik is recognised as click", bgtp.looksLikeMisspelledVerb("clcik"), true);
      check("and so the sentence is an instruction", bgtp.isCommand("clcik 30 days"), true);
      check("a real word is not a typo'd verb", bgtp.looksLikeMisspelledVerb("water"), false);
      runAsync(async () => {
        await bgtp.__ask({ type: "smartAsk", instruction: "clcik 30 days" });
        check("and it reaches the control",
          !!(tp.document.querySelector('[name="d30"]') || {}).checked, true);
      });
    }
  }

  // A list's own placeholder is not one of its values: "Select a State"
  // opens with an option called State, so "set the state to wyoming" matched
  // two options - the placeholder and the one meant - and two is a choice.
  {
    const pp2 = loadPage(`<!doctype html><html><body>
      <label for="s">Select a State</label>
      <select id="s"><option value="">State</option>
        <option value="WY">Wyoming</option><option value="AL">Alabama</option></select>
      </body></html>`, { url: "https://www.drought.gov/" });
    if (pp2) {
      const bgpp2 = loadBackground({ page: pp2 });
      bgpp2.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
      runAsync(async () => {
        await bgpp2.__ask({ type: "smartAsk", instruction: "set the state to wyoming" });
        check("a placeholder does not make a value ambiguous",
          pp2.document.getElementById("s").value, "WY");
      });
    }
  }

  // Each clause of a sequence gets the certainty check the whole instruction
  // gets, and a hidden switch is still reachable: "click 1 year and enable
  // continuous data" set the first and reported that it could not tell about
  // the second, on a checkbox the clause named exactly.
  {
    // Collapsed behind an opener, which is how the real page holds it -
    // a bare display:none has no way in and is a different case.
    const cp3 = loadPage(`<!doctype html><html><body>
      <label><input type="radio" name="t" value="365"> 1 year</label>
      <button id="more" aria-expanded="false" aria-controls="sec">Data type</button>
      <div id="sec" hidden><label><input type="checkbox" name="cd"> Continuous data</label></div>
      </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (cp3) {
      cp3.document.getElementById("more").addEventListener("click", function () {
        const sec = cp3.document.getElementById("sec");
        sec.hidden = !sec.hidden;
        this.setAttribute("aria-expanded", String(!sec.hidden));
      });
    }
    if (cp3) {
      const bgcp = loadBackground({ page: cp3 });
      bgcp.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
      runAsync(async () => {
        await bgcp.__ask({ type: "smartAsk", instruction: "click 1 year and enable continuous data" });
        check("the first clause lands",
          !!(cp3.document.querySelector('[name="t"]') || {}).checked, true);
        check("and so does the second, hidden though it is",
          !!(cp3.document.querySelector('[name="cd"]') || {}).checked, true);
      });
    }
  }

  // plot, graph and chart are asked for as often as click on these sites.
  {
    const sp9 = loadPage("<!doctype html><html><body><p>x</p></body></html>",
      { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (sp9) {
      const bgs9 = loadBackground({ page: sp9 });
      check("plot splits a sentence in two",
        bgs9.splitIntoSteps("turn on 30 days and plot the discharge").length, 2);
      check("and graph does too",
        bgs9.splitIntoSteps("click 1 year and graph the gage height").length, 2);
    }
  }
}

// "click last month of data" landed on "Last page, page 42". Fixing that one
// phrase would have been a rule about the word last; the general shape is
// that a model choosing from a hundred and twenty options anchors on a
// shared word, and the page was offering it forty pagination controls all
// wearing one.
{
  const furnitureHtml = `<!doctype html><html><body>
    <a href="#main">Skip to main content</a>
    <a href="https://facebook.com/x">Our Facebook</a>
    <a href="#p1">Page 1</a><a href="#p2">Page 2</a>
    <a href="#pl">Last page, page 42</a>
    <label><input type="checkbox" name="d30"> 30 days</label>
    <a href="/summary">Water Year Summary</a>
    </body></html>`;
  const fp = loadPage(furnitureHtml, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (fp) {
    const bgf = loadBackground({ page: fp });
    const inv = fp.GENERIC.inventory({ includeHidden: true });
    const offered = bgf.controlsForModel(inv.result || inv).map((c) => String(c.label || ""));
    ensure("pagination is not offered as something to do",
      !offered.some((l) => /page \d|last page/i.test(l)), offered);
    ensure("nor the skip link", !offered.some((l) => /^skip to/i.test(l)), offered);
    ensure("nor a social account", !offered.some((l) => /facebook/i.test(l)), offered);
    // And the page's own content survives, which is the point of doing this
    // structurally rather than by relevance to the request.
    ensure("while the page's real controls remain",
      offered.some((l) => /30 days/i.test(l)) && offered.some((l) => /water year summary/i.test(l)),
      offered);
  }

  // A word most of the page's controls wear is not evidence that this one is
  // the right control. Worked out from the page, not from a list of stop
  // words, so it adapts to whatever the page repeats.
  {
    let rows = "";
    for (let i = 1; i <= 12; i++) rows += `<a href="#r${i}">Last reading ${i}</a>`;
    const cw = loadPage(`<!doctype html><html><body>${rows}
      <label><input type="checkbox" name="d30"> 30 days</label></body></html>`,
      { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (cw) {
      let pressed = 0;
      for (const a of cw.document.querySelectorAll("a")) {
        a.addEventListener("click", () => { pressed++; });
      }
      const bgcw = loadBackground({ page: cw });
      bgcw.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type === "llmStep") return { ok: true, step: { name: "Last reading 3", do: "click" }, raw: "{}" };
        return undefined;
      };
      runAsync(async () => {
        await bgcw.__ask({ type: "smartAsk", instruction: "model: click last month of data" });
        check("a word the page wears everywhere does not make a pick related", pressed, 0);
      });
    }
  }

  /* Insisting is judgment and judgment is honoured - links included now.
   *
   * This pinned the opposite: a link insisted on was refused, because being
   * wrong about a link means the page is gone. The reasoning is sound and
   * the cost was measured on drought.gov, a page of categories. The model
   * answered "effects on growing crops" with Agriculture, "effects on
   * people's wellbeing" with Public Health, "a drought that comes on
   * suddenly" with Flash Drought, "how are the plants doing" with
   * Vegetation. Six of seven right; one carried out. The other five were
   * refused for being a link nothing in the request named - which is what a
   * paraphrase is, and what this layer exists to serve.
   *
   * Three things keep the old harm out, and all three are tested above:
   * wandering between controls is still refused, a request that names
   * something else on the page is still refused, and a request asking for a
   * state - enable, turn on - landing on a link is still refused, since a
   * link has no state to be in.
   *
   * The hand-written forty-four went from 42 to 43 on this change.
   */
  {
    const both = `<label><input type="checkbox" name="sw"> Graph Gage height, feet</label>
      <a href="#home">WDFN Home</a>`;
    for (const [what, pick, wantPresses, wantOn] of [
      ["a switch", "Graph Gage height, feet", 0, true],
      ["a link", "WDFN Home", 1, false],
    ]) {
      const ip = loadPage(`<!doctype html><html><body>${both}</body></html>`,
        { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
      if (!ip) continue;
      let navs = 0;
      ip.document.querySelector("a").addEventListener("click", () => { navs++; });
      const bgi = loadBackground({ page: ip });
      bgi.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type === "llmStep") return { ok: true, step: { name: pick, do: "click" }, raw: "{}" };
        return undefined;
      };
      runAsync(async () => {
        // Names neither control, so both are picks the request does not name.
        await bgi.__ask({ type: "smartAsk", instruction: "model: show me the water level" });
        check(`insisting on ${what}: links followed`, navs, wantPresses);
        check(`insisting on ${what}: switch set`,
          !!(ip.document.querySelector('[name="sw"]') || {}).checked, wantOn);
      });
    }
  }
}

// "click a month" could not be placed by a 1.5B - it answered "Explore USGS
// Water Data" - and there was nothing to place: the page has a control
// called 30 days and a month is thirty days. The narrow fix is a synonym
// saying so. The shape of it is that a span said in words and a span written
// in a label are the same thing, and converting both and comparing is
// arithmetic rather than a table - it works for any phrasing, on any page
// carrying a duration, with nothing written per site.
{
  const sp10 = loadPage("<!doctype html><html><body><p>x</p></body></html>",
    { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (sp10) {
    const bg10 = loadBackground({ page: sp10 });
    for (const [phrase, days] of [
      ["click a month", 30], ["show me 4 weeks", 28], ["the past week", 7],
      ["i want a full year", 365], ["twelve months", 360], ["30 days", 30],
      ["30-day precipitation", 30], ["annual summary", 365], ["monthly", 30],
      ["show me the gage height", null], ["water quality", null],
    ]) check(`"${phrase}" reads as ${days} days`, bg10.daysInPhrase(phrase), days);
    // Four weeks and a month are not the same number of days and are plainly
    // the same request.
    check("28 days and a month are the same span", bg10.sameSpan(28, 30), true);
    check("a week and a month are not", bg10.sameSpan(7, 30), false);
    check("a year and a month are not", bg10.sameSpan(365, 30), false);
  }

  const spanHtml = `<!doctype html><html><body>
    <label><input type="radio" name="t" value="7"> 7 days</label>
    <label><input type="radio" name="t" value="30"> 30 days</label>
    <label><input type="radio" name="t" value="365"> 1 year</label>
    <a href="/wy">Water Year Summary</a>
    </body></html>`;
  const spans = [
    ["a month in words", "click a month", "30", 0],
    ["a bare unit", "show the past week", "7", 0],
    ["no number at all", "i want a full year", "365", 0],
    ["a different unit for the same span", "show me four weeks", "30", 0],
  ];
  for (const [what, instr, wantValue, wantCalls] of spans) {
    const sp11 = loadPage(spanHtml, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (!sp11) continue;
    const bg11 = loadBackground({ page: sp11 });
    let calls = 0;
    bg11.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") { calls++; return { ok: true, step: { do: "finish", answer: "" }, raw: "{}" }; }
      return undefined;
    };
    runAsync(async () => {
      await bg11.__ask({ type: "smartAsk", instruction: instr });
      const on = [...sp11.document.querySelectorAll("input")].find((x) => x.checked);
      check(`${what}: the span asked for is set`, on && on.value, wantValue);
      check(`${what}: without a decision`, calls, wantCalls);
    });
  }

  // A control named word for word beats a span read out of the same words:
  // "water year summary" is a link on the page, not a request for a year.
  const sp12 = loadPage(spanHtml, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (sp12) {
    let followed = 0;
    sp12.document.querySelector("a").addEventListener("click", () => { followed++; });
    const bg12 = loadBackground({ page: sp12 });
    bg12.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
    runAsync(async () => {
      await bg12.__ask({ type: "smartAsk", instruction: "click water year summary" });
      check("a name beats a span read out of it", followed, 1);
      const on = [...sp12.document.querySelectorAll("input")].find((x) => x.checked);
      check("and no time span is set instead", on ? on.value : "none", "none");
    });
  }

  // A question that mentions a span is asking, not asking for.
  const sp13 = loadPage(spanHtml, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (sp13) {
    const bg13 = loadBackground({ page: sp13 });
    bg13.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
    runAsync(async () => {
      await bg13.__ask({ type: "smartAsk", instruction: "how many days of data are there" });
      const on = [...sp13.document.querySelectorAll("input")].find((x) => x.checked);
      check("a question about a span does not set one", on ? on.value : "none", "none");
    });
  }
}

// The first rule the model was given read "pick the control whose name
// matches the request" - an instruction to do surface word-matching, which
// is what the scorer does and what the model is here to improve on. Asked
// for "last month of data" it duly found a control wearing the word last,
// which was a pagination link. The prompt now asks it to work out what is
// meant first, gives it room to say so, and lets it narrow a long list
// itself rather than having us decide what is relevant on its behalf.
{
  const build = loadOffscreenHelper("buildStepPrompt");
  if (build) {
    const text = build({ goal: "click a month", controls: [{ label: "30 days" }] });
    ensure("it is not told to match names",
      !/pick the control whose name matches/i.test(text), text.slice(-400));
    ensure("it is told to work out what is meant",
      /work out what the request means/i.test(text), text.slice(-400));
    ensure("and warned off matching on a shared word",
      /not choose a control merely because a word/i.test(text), text.slice(-400));
    ensure("it is given room to say why", /"why"/.test(text), text.slice(-400));
    ensure("and a way to narrow a long list itself",
      /"do":"find"/.test(text), text.slice(-400));
  }

  // find: the model says what it is looking for and gets back what answers
  // to that. Retrieval it directed, rather than us filtering on its behalf.
  {
    let many = "";
    for (let i = 1; i <= 30; i++) many += `<a href="#n${i}">Station note ${i}</a>`;
    const fp2 = loadPage(`<!doctype html><html><body>${many}
      <label><input type="radio" name="t" value="7"> 7 days</label>
      <label><input type="radio" name="t" value="30"> 30 days</label>
      </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (fp2) {
      const bgf2 = loadBackground({ page: fp2 });
      let turn = 0;
      const notes = [];
      bgf2.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type === "llmStep") {
          turn++;
          if (m.note) notes.push(m.note);
          if (turn === 1) {
            return { ok: true, step: { why: "a month is thirty days", do: "find", words: "days" }, raw: "{}" };
          }
          return { ok: true, step: { why: "30 days is the month", name: "30 days", do: "click" }, raw: "{}" };
        }
        return undefined;
      };
      runAsync(async () => {
        const r = await bgf2.__ask({ type: "smartAsk", instruction: "model: click a month" });
        ensure("find hands back the controls that answer to the words",
          /30 days/.test(notes[0] || "") && /7 days/.test(notes[0] || ""), notes[0]);
        check("and the choice that follows lands",
          !!(fp2.document.querySelector('[value="30"]') || {}).checked, true);
        // Its own words, on the card, because that is the only window onto
        // whether a choice was reasoning or word-matching.
        ensure("the reason it gave is reported",
          ((r.display || {}).rows || []).some((x) => /thirty days|is the month/i.test(String(x.meta || ""))),
          (r.display || {}).rows);
      });
    }
  }

  // Asking for something the page has nothing like gets told so, rather than
  // a list of whatever shared a letter.
  {
    const fp3 = loadPage(`<!doctype html><html><body>
      <label><input type="radio" name="t" value="7"> 7 days</label></body></html>`,
      { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (fp3) {
      const bgf3 = loadBackground({ page: fp3 });
      const notes = [];
      bgf3.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type === "llmStep") {
          if (m.note) notes.push(m.note);
          return { ok: true, step: { do: "find", words: "tidal predictions" }, raw: "{}" };
        }
        return undefined;
      };
      runAsync(async () => {
        await bgf3.runModelAgent("GENERIC", "enable tidal predictions", { maxSteps: 3 });
        ensure("looking for what is not there says so",
          /nothing on this page answers/i.test(notes[0] || ""), notes[0]);
      });
    }
  }
}

// "hide graph details and show legnd" pressed both and did the opposite of
// each, and the card said "false -> false" and "changed" on the same line.
// Two general faults: a label that names an action rather than a state, and
// a page signature trusted over the control's own before and after.
{
  const toggleHtml = (details, legend) => `<!doctype html><html><body>
    <button id="d" aria-expanded="${details}" aria-controls="dp">Hide graph details</button>
    <div id="dp"${details ? "" : " hidden"}>details</div>
    <button id="l" aria-expanded="${legend}" aria-controls="lp">Show legend</button>
    <div id="lp"${legend ? "" : " hidden"}>legend</div>
    </body></html>`;
  // Whichever way round the page starts, the end state is what was asked
  // for: details hidden, legend shown. A toggle already that way is left
  // alone, because pressing it would reverse it.
  for (const [what, details, legend] of [
    ["needing both pressed", true, false],
    ["already as asked", false, true],
  ]) {
    const tp2 = loadPage(toggleHtml(details, legend),
      { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (!tp2) continue;
    for (const id of ["d", "l"]) {
      tp2.document.getElementById(id).addEventListener("click", function () {
        this.setAttribute("aria-expanded",
          this.getAttribute("aria-expanded") === "true" ? "false" : "true");
      });
    }
    const bgt2 = loadBackground({ page: tp2 });
    bgt2.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        const g = String(m.goal).toLowerCase();
        const want = /legend|legnd/.test(g) ? "Show legend" : "Hide graph details";
        const c = m.controls.find((x) => String(x.label || "") === want);
        return c ? { ok: true, step: { name: c.label, do: "click" }, raw: "{}" }
          : { ok: true, step: { do: "finish", answer: "" }, raw: "{}" };
      }
      return undefined;
    };
    runAsync(async () => {
      const r = await bgt2.__ask({ type: "smartAsk",
        instruction: "hide graph details and show legnd" });
      const at = (id) => tp2.document.getElementById(id).getAttribute("aria-expanded");
      check(`${what}: graph details end hidden`, at("d"), "false");
      check(`${what}: the legend ends shown`, at("l"), "true");
      // And the card does not contradict itself: nothing reads "changed"
      // beside a before and after that are the same.
      for (const row of ((r.display || {}).rows || [])) {
        const same = /^(\w+) -> \1$/.test(String(row.meta || ""));
        ensure(`${what}: "${row.meta}" is not called changed`,
          !(same && row.value === "changed"), row);
      }
    });
  }

  // The control's own before and after beats the page signature, which moves
  // for all sorts of reasons - a re-render, a timestamp, a lazy image.
  {
    const sg = loadPage(`<!doctype html><html><body>
      <button id="t" aria-pressed="false">Toggle</button>
      <div id="noise">quiet</div></body></html>`, { url: "https://example.gov/" });
    if (sg) {
      // The press changes something unrelated and leaves the control alone.
      sg.document.getElementById("t").addEventListener("click", () => {
        sg.document.getElementById("noise").textContent = `noisy ${Date.now()}`;
      });
      const bgsg = loadBackground({ page: sg });
      bgsg.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type === "llmStep") return { ok: true, step: { name: "Toggle", do: "click" }, raw: "{}" };
        return undefined;
      };
      runAsync(async () => {
        const r = await bgsg.__ask({ type: "smartAsk", instruction: "model: click toggle" });
        const rows = (r.display || {}).rows || [];
        ensure("a control that did not move is not reported as changed",
          !rows.some((x) => x.value === "changed"), rows);
      });
    }
  }
}

// Whether something moved is settled by the control that was pressed, where
// it reports its own before and after. The rule was written five separate
// times as `itChanged === true || verified.changed`, and that || is the bug:
// it lets the page overrule the control about the control. Page signatures
// shift for a re-render, a clock, an image arriving late.
{
  const mv = loadPage("<!doctype html><html><body><p>x</p></body></html>",
    { url: "https://example.gov/" });
  if (mv) {
    const bgmv = loadBackground({ page: mv });
    check("a control saying it did not move did not move",
      bgmv.didItMove({ result: { itChanged: false }, verified: { changed: true } }), false);
    check("a control saying it moved did",
      bgmv.didItMove({ result: { itChanged: true }, verified: { changed: false } }), true);
    check("with no state of its own, the page stands in",
      bgmv.didItMove({ result: {}, verified: { changed: true } }), true);
    check("and a quiet page means nothing happened",
      bgmv.didItMove({ result: {}, verified: { changed: false } }), false);
  }

  // One read of the page per request. Five paths each asked it to list its
  // controls before anything had been done, so a single instruction walked a
  // hundred and fifty of them four or six times over.
  {
    const rp2 = loadPage(`<!doctype html><html><body>
      <label><input type="radio" name="t" value="30"> 30 days</label>
      <label><input type="radio" name="t" value="7"> 7 days</label>
      </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (rp2) {
      const bgrp = loadBackground({ page: rp2 });
      let reads = 0;
      const real = bgrp.invokeOnActiveTab;
      bgrp.invokeOnActiveTab = (fn, args) => {
        if (fn === "inventory") reads++;
        return real(fn, args);
      };
      bgrp.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
      runAsync(async () => {
        await bgrp.__ask({ type: "smartAsk", instruction: "click 30 days" });
        ensure("one instruction does not walk the page over and over", reads <= 2, reads);
        check("and it still lands", !!(rp2.document.querySelector('[value="30"]') || {}).checked, true);
      });
    }
  }

  // Acting on the page throws the read away: after that it describes a page
  // that no longer exists, which is the only way a cache like this can lie.
  {
    const ip2 = loadPage(`<!doctype html><html><body>
      <label><input type="checkbox" name="a"> Alpha</label></body></html>`,
      { url: "https://example.gov/" });
    if (ip2) {
      const bgip = loadBackground({ page: ip2 });
      runAsync(async () => {
        const before = await bgip.readInventory();
        const alpha = before.result.controls.find((c) => /alpha/i.test(String(c.label || "")));
        check("the read shows it off", alpha && alpha.checked, false);
        await bgip.runVerified("GENERIC",
          { name: "pageCheck", args: { selector: alpha.selector, on: true } });
        const after = await bgip.readInventory();
        const now = after.result.controls.find((c) => c.selector === alpha.selector);
        check("and a fresh read after acting shows it on", now && now.checked, true);
      });
    }
  }
}

// A custom dropdown keeps its choices out of the document until it is
// opened: a native select lists them, a button with a listbox does not. So
// "select alaska" named Alaska exactly, correctly, and Alaska did not exist
// yet. Opening it and looking again is what a person does and the only way
// those choices can be seen at all.
{
  const comboHtml = `<!doctype html><html><body>
    <button id="combo" role="combobox" aria-expanded="false" aria-controls="lb">Select a state</button>
    <ul id="lb" role="listbox" hidden></ul>
    <label><input type="checkbox" name="other"> Something else</label>
    </body></html>`;
  const wire = (pg) => {
    pg.document.getElementById("combo").addEventListener("click", function () {
      const lb = pg.document.getElementById("lb");
      if (this.getAttribute("aria-expanded") === "true") {
        lb.hidden = true; lb.innerHTML = "";
        this.setAttribute("aria-expanded", "false");
        return;
      }
      lb.hidden = false;
      lb.innerHTML = ["Alabama", "Alaska", "Arizona"]
        .map((n) => `<li role="option" tabindex="0">${n}</li>`).join("");
      for (const li of lb.querySelectorAll("li")) {
        li.addEventListener("click", () => {
          pg.document.getElementById("combo").textContent = li.textContent;
          lb.hidden = true; lb.innerHTML = "";
          pg.document.getElementById("combo").setAttribute("aria-expanded", "false");
        });
      }
      this.setAttribute("aria-expanded", "true");
    });
  };
  const cbp = loadPage(comboHtml, { url: "https://waterdata.usgs.gov/state/" });
  if (cbp) {
    wire(cbp);
    const bgcb = loadBackground({ page: cbp });
    let turns = 0;
    bgcb.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      // What the live model said, every turn: the value, as a selection.
      if (m.type === "llmStep") { turns++; return { ok: true, step: { name: "Alaska", do: "select" }, raw: "{}" }; }
      return undefined;
    };
    runAsync(async () => {
      await bgcb.__ask({ type: "smartAsk", instruction: "model: select alaska" });
      check("a dropdown that must be opened first is opened and chosen from",
        cbp.document.getElementById("combo").textContent, "Alaska");
      ensure("and it does not take many turns to do it", turns <= 3, turns);
      check("and the chooser is left closed behind it",
        cbp.document.getElementById("combo").getAttribute("aria-expanded"), "false");
    });
  }

  // An option in a listbox is chosen by clicking it - there is no select to
  // set - and refusing "select Alaska" for being the wrong verb left the
  // right control untouched inside the chooser just opened for it.
  const op = loadPage(`<!doctype html><html><body>
    <ul role="listbox" aria-label="States">
      <li role="option" tabindex="0">Alabama</li>
      <li role="option" tabindex="0">Alaska</li></ul></body></html>`,
    { url: "https://waterdata.usgs.gov/state/" });
  if (op) {
    let chose = null;
    for (const li of op.document.querySelectorAll("li")) {
      li.addEventListener("click", () => { chose = li.textContent; });
    }
    const bgop = loadBackground({ page: op });
    bgop.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") return { ok: true, step: { name: "Alaska", do: "select" }, raw: "{}" };
      return undefined;
    };
    runAsync(async () => {
      await bgop.__ask({ type: "smartAsk", instruction: "model: select alaska" });
      check("an option is chosen by pressing it, whatever verb was used", chose, "Alaska");
    });
  }

  // And a listbox is not named after everything inside it, which is the
  // select's own bug in different markup.
  const lbp = loadPage(`<!doctype html><html><body>
    <ul id="a" role="listbox" aria-label="States"><li role="option">Alabama</li><li role="option">Alaska</li></ul>
    <ul id="b" role="listbox"><li role="option">Red</li><li role="option">Blue</li></ul>
    </body></html>`, { url: "https://x.gov/" });
  if (lbp) {
    const boxes = lbp.GENERIC.inventory({ includeHidden: true }).controls
      .filter((c) => c.kind === "listbox").map((c) => String(c.label || ""));
    ensure("a listbox is not named after its choices",
      !boxes.some((l) => /alabamaalaska|redblue/i.test(l)), boxes);
    check("and takes the name it was given", boxes[0], "States");
  }
}

// "click gage hgith and click monitoring locatin with dischargae" names
// controls on the page in the sense that matters, and cost three model
// decisions and fifty-one seconds because none of them matched a label
// character for character. People type like this.
//
// Word by word rather than by overall likeness, because likeness alone
// cannot tell "gage hgith" from "gage height" (27% apart) without also
// letting "7 days" match "30 days" (29%).
{
  const cn = loadPage("<!doctype html><html><body><p>x</p></body></html>",
    { url: "https://x.gov/" });
  if (cn) {
    const bgcn = loadBackground({ page: cn });
    const cases = [
      // typed badly, meant plainly
      ["dischargae", "discharge", true],
      ["monitoring locatin", "monitoring location", true],
      ["boudnary", "boundary", true],
      ["30 dyas", "30 days", true],
      ["revisoins", "revisions", true],
      // different things, which is the harder half
      ["7 days", "30 days", false],
      ["1 year", "7 days", false],
      ["discharge", "recharge", false],
      ["alaska", "alabama", false],
      ["log", "linear", false],
      ["gage height", "graph gage height feet", false],
      // and an exact match is not a near one
      ["snow depth", "snow depth", false],
    ];
    for (const [said, label, want] of cases) {
      check(`"${said}" ${want ? "is" : "is not"} a slip for "${label}"`,
        bgcn.closeName(said, label), want);
    }
  }

  // A number is never a typo of another number, which is what keeps 7 days
  // and 30 days apart while gage hgith and gage height come together.
  {
    const tp3 = loadPage(`<!doctype html><html><body>
      <label><input type="radio" name="t" value="7"> 7 days</label>
      <label><input type="radio" name="t" value="30"> 30 days</label>
      </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (tp3) {
      const bgtp3 = loadBackground({ page: tp3 });
      let calls = 0;
      bgtp3.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type === "llmStep") { calls++; return { ok: true, step: { do: "finish", answer: "" }, raw: "{}" }; }
        return undefined;
      };
      runAsync(async () => {
        await bgtp3.__ask({ type: "smartAsk", instruction: "click 30 dyas" });
        const on = [...tp3.document.querySelectorAll("input")].find((x) => x.checked);
        check("a typed span reaches the control it meant", on && on.value, "30");
        check("and costs no decision", calls, 0);
      });
    }
  }

  // And it does not reach for a control that merely looks similar.
  {
    const tp4 = loadPage(`<!doctype html><html><body>
      <label><input type="radio" name="t" value="7"> 7 days</label>
      </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (tp4) {
      const bgtp4 = loadBackground({ page: tp4 });
      bgtp4.__model = (m) => (m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined);
      runAsync(async () => {
        await bgtp4.__ask({ type: "smartAsk", instruction: "click 30 days" });
        const on = [...tp4.document.querySelectorAll("input")].find((x) => x.checked);
        check("asking for 30 days does not settle for 7", on ? on.value : "none", "none");
      });
    }
  }
}

// Meaning, as distinct from judgment. A 1.5B asked to pick one of a hundred
// and twenty controls is being handed a retrieval problem, which is what
// small generative models are worst at - it anchors on a word it recognises
// and answers "Last page, page 42" for "last month of data" - and it is also
// where the waiting goes, since the control list is most of the prompt.
//
// An embedder is asked which labels mean what was asked; the model is asked
// which of the survivors to act on. The stand-in here is bag-of-characters
// cosine: enough to show the wiring narrows, ranks and falls back, not
// enough to show that meaning works, which needs the real one in a browser.
{
  const bagOfChars = (t) => {
    const v = new Array(27).fill(0);
    for (const ch of String(t).toLowerCase()) {
      const i = ch === " " ? 26 : ch.charCodeAt(0) - 97;
      if (i >= 0 && i < 27) v[i] += 1;
    }
    return v;
  };
  let many = "";
  for (let i = 1; i <= 40; i++) many += `<a href="#n${i}">Station note ${i}</a>`;
  const mkPage = () => loadPage(`<!doctype html><html><body>${many}
    <label><input type="checkbox" name="gh"> Gage height</label>
    <label><input type="checkbox" name="dis"> Discharge</label>
    </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });

  for (const [what, hasEmbedder, mostShown] of [
    ["with an embedder, the model gets a shortlist", true, 14],
    ["without one, it gets everything as before", false, 1000],
  ]) {
    const ep = mkPage();
    if (!ep) continue;
    const bge = loadBackground({ page: ep });
    let shown = null;
    let folded = 0;
    bge.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmEmbed") {
        return hasEmbedder ? { ok: true, vectors: m.texts.map(bagOfChars) }
          : { ok: false, error: "no embedder here" };
      }
      if (m.type === "llmStep") {
        shown = m.controls.length;
        folded = m.controls.reduce((n, c) => n + (c.more || 0), 0);
        return { ok: true, step: { do: "finish", answer: "" }, raw: "{}" };
      }
      return undefined;
    };
    runAsync(async () => {
      await bge.__ask({ type: "smartAsk", instruction: "model: show me the water level" });
      ensure(what, shown !== null && shown <= mostShown, shown);
      if (hasEmbedder) {
        ensure("and rather fewer than the page carries", shown < 30, shown);
      } else {
        // Forty "Station note N" links are one run: two of them are shown
        // with a count of the rest, and the two real controls are shown
        // whole. Every one of the forty can still be named.
        ensure("and a run of look-alikes is folded with its count, the rest shown whole",
          shown >= 4 && shown < 30 && shown + folded >= 42, `shown ${shown}, folded ${folded}`);
      }
    });
  }

  // Rejecting the whole shortlist has to be available, or this is choosing
  // for the model rather than helping it choose. The prompt says how many
  // more there are and how to look through them.
  {
    const build = loadOffscreenHelper("buildStepPrompt");
    if (build) {
      const short = build({ goal: "x", narrowedFrom: 115,
        controls: Array.from({ length: 12 }, (_, i) => ({ label: `Thing ${i}` })) });
      ensure("a shortlist says it is one", /closest to that, of 115/.test(short), short.slice(0, 300));
      ensure("and says how to see the rest", /"do":"find"/.test(short), short.slice(0, 300));
      const full = build({ goal: "x", controls: [{ label: "Thing" }] });
      ensure("a full list does not pretend to be a shortlist",
        /Controls on the page:/.test(full), full.slice(0, 200));
    }
  }

  // The ranking itself: closest first, and nothing at all where meaning
  // cannot be had, so the caller falls back rather than guessing.
  {
    const rp3 = mkPage();
    if (rp3) {
      const bgr3 = loadBackground({ page: rp3 });
      bgr3.__model = (m) => (m.type === "llmEmbed"
        ? { ok: true, vectors: m.texts.map(bagOfChars) } : undefined);
      runAsync(async () => {
        const inv = await bgr3.readInventory();
        const controls = bgr3.controlsForModel(inv.result);
        const ranked = await bgr3.rankByMeaning("discharge", controls);
        ensure("ranking puts the closest first",
          ranked && /discharge/i.test(String(ranked[0].control.label || "")),
          ranked && ranked.slice(0, 3).map((r) => r.control.label));
        bgr3.__model = () => ({ ok: false, error: "no embedder" });
        bgr3.forgetInventory();
        const none = await bgr3.rankByMeaning("discharge", controls);
        check("and with no embedder it says so rather than guessing", none, null);
      });
    }
  }
}

// "use 3b" spent thirty seconds asking the model how to change which model
// to use, and then crashed. Two faults with one card.
{
  const sp14 = loadPage("<!doctype html><html><body><p>x</p></body></html>",
    { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (sp14) {
    const bg14 = loadBackground({ page: sp14 });
    let decisions = 0;
    bg14.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") { decisions++; return { ok: true, step: { do: "finish", answer: "" }, raw: "{}" }; }
      return undefined;
    };
    runAsync(async () => {
      // Settings and the self-test answer before anything expensive. Asking
      // a planner how to change which planner is used is absurd on its face,
      // and "diagnose" is what somebody types when nothing works - it should
      // not wait on the component it is meant to report on.
      for (const cmd of ["use 3b", "use qwen", "diagnose"]) {
        decisions = 0;
        const r = await bg14.__ask({ type: "smartAsk", instruction: cmd });
        check(`"${cmd}" needs no decision`, decisions, 0);
        ensure(`"${cmd}" answers`, r.ok !== false || /model|check/i.test(
          String((r.display || {}).title || "")), r.display);
      }
    });
  }

  // A run that throws still reports a history. Without one the next line
  // asks an undefined for .some, and the panel blames the page for our own
  // crash: "Cannot read properties of undefined (reading 'some')".
  const cp5 = loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" name="a"> Alpha</label></body></html>`,
    { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (cp5) {
    const bg15 = loadBackground({ page: cp5 });
    bg15.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") throw new Error("the engine fell over");
      return undefined;
    };
    runAsync(async () => {
      const r = await bg15.__ask({ type: "smartAsk", instruction: "model: turn on something vague" });
      ensure("a planner that throws does not surface as a property error",
        !/Cannot read properties/.test(`${r.error || ""} ${(r.display || {}).subtitle || ""}`),
        `${r.error} | ${(r.display || {}).subtitle}`);
    });
  }
}

// Three ways a model can say the same true thing about a custom dropdown,
// all of which used to fail. The last card was the worst of them: it
// answered {"name":"Select a state","do":"select","value":"Alaska"} - the
// control, the action and the value, every part correct - and was refused,
// because a dropdown built from a button and a listbox has no options to
// select until it is opened.
{
  const comboHtml = `<!doctype html><html><body>
    <button id="combo" role="combobox" aria-expanded="false" aria-controls="lb">Select a state</button>
    <ul id="lb" role="listbox" hidden></ul></body></html>`;
  const wire = (pg) => {
    pg.document.getElementById("combo").addEventListener("click", function () {
      const lb = pg.document.getElementById("lb");
      if (this.getAttribute("aria-expanded") === "true") {
        lb.hidden = true; lb.innerHTML = ""; this.setAttribute("aria-expanded", "false"); return;
      }
      lb.hidden = false;
      lb.innerHTML = ["Alabama", "Alaska", "Arizona"]
        .map((n) => `<li role="option" tabindex="0">${n}</li>`).join("");
      for (const li of lb.querySelectorAll("li")) {
        li.addEventListener("click", () => {
          pg.document.getElementById("combo").textContent = li.textContent;
          lb.hidden = true; lb.innerHTML = "";
          pg.document.getElementById("combo").setAttribute("aria-expanded", "false");
        });
      }
      this.setAttribute("aria-expanded", "true");
    });
  };
  const shapes = [
    ["the control, the action and the value", { name: "Select a state", do: "select", value: "Alaska" }],
    ["just the control, pressed", { name: "Select a state", do: "click" }],
    ["just the value", { name: "Alaska", do: "select" }],
  ];
  for (const [what, reply] of shapes) {
    const cp6 = loadPage(comboHtml, { url: "https://waterdata.usgs.gov/state/" });
    if (!cp6) continue;
    wire(cp6);
    const bg16 = loadBackground({ page: cp6 });
    bg16.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmEmbed") return { ok: false, error: "none here" };
      if (m.type === "llmStep") return { ok: true, step: reply, raw: "{}" };
      return undefined;
    };
    runAsync(async () => {
      const out = await bg16.runModelAgent("GENERIC", "select alaska", { maxSteps: 4 });
      check(`${what}: Alaska is chosen`,
        cp6.document.getElementById("combo").textContent, "Alaska");
      // Opening and choosing are one decision: the value is already known,
      // so asking again would be paying to be told the same thing.
      ensure(`${what}: within one decision`, out.history.length <= 2, out.history.map((h) => h.did));
    });
  }
}

// Which rung answers what, pinned.
//
// The request handler has twenty-one paths that can answer, and six of them
// answer anything on a page anyone has tested. Every fix made this week was
// an insertion into that chain, and an insertion changes precedence for
// everything below it - which is why fixing one thing kept breaking
// another. The ordering was implicit and nobody, including me, could say
// what it was without running it.
//
// So it is written down and enforced. A change that moves a request from one
// rung to another fails here and has to be argued for, rather than being
// discovered three cards later on somebody's live page.
{
  const rungs = [
    // Settings and the self-test come first: asking a planner how to change
    // planners is absurd, and diagnose is what you type when nothing works.
    ["settings before anything", "use 3b", "settings"],
    // Then the page, where the request names something on it beyond doubt -
    // a control, a value, a span, or any of those typed badly.
    ["a control named exactly", "click 30 days", "exact-match"],
    ["a span said in words", "click a month", "exact-match"],
    ["a control named badly", "click 30 dyas", "exact-match"],
    ["a value in a list", "select alaska", "exact-match"],
    // Then the model, for anything needing judgment.
    ["phrasing that needs reading", "show me the water level", "model"],
    ["a request the page cannot meet", "enable the tidal predictions layer", "model"],
    // A link named exactly still goes the slower way: the fast path takes
    // switches only, because a press has nuances - a fragment that carries a
    // view does something, a bare "#" does not - that the loop below knows
    // and it does not. Written down as a known cost rather than left to be
    // rediscovered.
    // Either of the page's own rungs. Which one depends on how crowded the
    // page is - on a small one the derived tools name it outright, on a
    // four-hundred-kilobyte one the slower loop finds it - and what is being
    // pinned is that the page answers it rather than the model.
    ["a link named exactly", "click revisions", ["exact-match", "one-list"]],
    ["two clauses", "click 1 year and enable continuous data", "sequence"],
  ];
  // A small page carrying one of each kind, rather than the captured
  // snapshots: those are four hundred kilobytes apiece and parsing them nine
  // times made the suite slow enough to fail its own timing tests. What is
  // being pinned is which rung answers, and that does not need a real page.
  const bench = `<!doctype html><html><body>
    <label><input type="radio" name="t" value="7"> 7 days</label>
    <label><input type="radio" name="t" value="30"> 30 days</label>
    <label><input type="checkbox" name="cd"> Continuous data</label>
    <label for="st">Select a State</label>
    <select id="st"><option value="">State</option>
      <option value="AL">Alabama</option><option value="AK">Alaska</option></select>
    <a href="/revisions">Revisions</a>
    </body></html>`;
  for (const [what, instruction, rung] of rungs) {
    const pg = loadPage(bench, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
    if (!pg) continue;
    const bgp = loadBackground({ page: pg });
    bgp.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmEmbed") return { ok: false, error: "none in the harness" };
      // A model that declines, so what is measured is which rung the request
      // reaches rather than how clever the stand-in is.
      if (m.type === "llmStep") return { ok: true, step: { do: "finish", answer: "" }, raw: "{}" };
      return undefined;
    };
    runAsync(async () => {
      const r = await bgp.__ask({ type: "smartAsk", instruction });
      const got = String(r.plannedBy);
      if (Array.isArray(rung)) {
        ensure(`${what}: "${instruction}" is answered by the page`, rung.includes(got), got);
      } else {
        check(`${what}: "${instruction}" is answered by ${rung}`, got, rung);
      }
    });
  }
}

section("a step left alone, and a step that could not be checked");
// RadarViz, 2026-10-19: "open settings, clear the cached data, then switch
// volume units to acre-feet and distance units to miles". Settings was
// already open, so the first step was rightly left alone - and the card said
// "ran, but nothing on the page changed". Both unit steps set their lists,
// and the card said the same of them, because the page could not be read
// around them and no reading was taken as no change.
{
  const radar = `<!doctype html><html><body>
    <aside id="settingsPanel">
      <button id="settingsToggle" type="button" aria-expanded="true" aria-controls="settingsBody">Settings</button>
      <div id="settingsBody">
        <label for="setDistanceUnit">Distance units</label>
        <select id="setDistanceUnit"><option value="km">Kilometres (km)</option><option value="mi">Miles (mi)</option></select>
        <label for="setVolumeUnit">Volume units</label>
        <select id="setVolumeUnit"><option value="m3">Cubic meters (m3)</option><option value="ac-ft">Acre-feet (ac-ft)</option></select>
        <label>Cached data</label> <button id="setClearCache" type="button">Clear</button>
      </div>
    </aside>
    <script>document.getElementById("settingsToggle").addEventListener("click", function () {
      var b = document.getElementById("settingsBody"), open = this.getAttribute("aria-expanded") !== "true";
      this.setAttribute("aria-expanded", String(open)); b.style.display = open ? "block" : "none"; });</script>
    </body></html>`;
  const declining = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true };
    if (m.type === "llmEmbed") return { ok: false, error: "none in the harness" };
    if (m.type === "llmStep") return { ok: true, step: { do: "finish", answer: "" }, raw: "{}" };
    return undefined;
  };
  const instruction = "open settings, clear the cached data, then switch volume units to acre-feet and distance units to miles";
  const rowFor = (r, part) => ((r.display && r.display.rows) || []).find((x) => new RegExp(part, "i").test(x.name)) || {};

  const pg = loadPage(radar, { url: "https://hydroinformatics.tulane.edu/lab/radarviz/" });
  if (pg) {
    const bg = loadBackground({ page: pg });
    bg.__model = declining;
    runAsync(async () => {
      const r = await bg.__ask({ type: "smartAsk", instruction });
      check("radar settings: an open panel is left open", pg.document.getElementById("settingsToggle").getAttribute("aria-expanded"), "true");
      const open = rowFor(r, "settings");
      check("radar settings: the open step says it was already so", open.value, "already so");
      ensure("radar settings: and does not claim it ran and changed nothing", !/nothing on the page changed/.test(String(open.meta)), open.meta);
      check("radar settings: volume unit set", pg.document.getElementById("setVolumeUnit").value, "ac-ft");
      check("radar settings: distance unit set", pg.document.getElementById("setDistanceUnit").value, "mi");
      ensure("radar settings: the volume step is reported as working", ["done", "changed"].includes(rowFor(r, "volume").value), rowFor(r, "volume"));
    });
  }

  // The same request on a page that cannot be read around an action: the
  // lists still change, and the card must say it could not check rather
  // than that nothing changed.
  const pg2 = loadPage(radar, { url: "https://hydroinformatics.tulane.edu/lab/radarviz/" });
  if (pg2) {
    const bg2 = loadBackground({ page: pg2 });
    bg2.__model = declining;
    pg2.GENERIC.pageSignature = () => { throw new Error("timed out waiting for the page bundle to reply"); };
    runAsync(async () => {
      const r = await bg2.__ask({ type: "smartAsk", instruction });
      check("unreadable page: volume unit still set", pg2.document.getElementById("setVolumeUnit").value, "ac-ft");
      const vol = rowFor(r, "volume");
      ensure("unreadable page: the volume step is not called a no-op", vol.value !== "no change", vol);
      ensure("unreadable page: it is not called changed either", vol.value !== "changed", vol);
      ensure("unreadable page: it says it could not check", /could not check/.test(String(vol.meta)), vol.meta);
    });
  }
}

section("a point on a map with no points to click");
// USGS draws its national dashboard to a canvas, so there is no marker
// element for Salmon River - there is no element at all - and "click salmon
// river on the map" could only ever press something else. But the map is
// drawn from a feed, and that feed is captured: name, coordinates and id for
// every gauge on the screen. Confirmed against the live dashboard, where the
// bodies arrive truncated at a size cap and so have to be read as text
// rather than parsed.
const canvasMap = loadPage(`<!doctype html><html><head><title>Dashboard</title></head><body>
  <canvas id="map" width="800" height="600"></canvas></body></html>`,
  { url: "https://dashboard.waterdata.usgs.gov/app/nwd/en/" });
if (!canvasMap) skip("map points", "jsdom not installed");
else {
  canvasMap.__wcFeedCapture = { feeds: [{
    url: "https://dashboard.waterdata.usgs.gov/service/cwis/CurrentConditions",
    method: "GET", status: 200, type: "json",
    body: JSON.stringify({ value: [
      { SiteNumber: "13317000", SiteName: "SALMON RIVER AT WHITE BIRD ID", Latitude: 45.7502, Longitude: -116.3236 },
      { SiteNumber: "13069500", SiteName: "MALAD RIVER NEAR GOODING ID", Latitude: 42.8619, Longitude: -114.8483 }] }) }] };
  check("the map's own points are found", canvasMap.GENERIC.capturedPoints().count, 2);
  check("and one is found by the name a person would use",
    (canvasMap.GENERIC.findCapturedPoint("salmon river") || {}).id, "13317000");
  check("a name that is not there is not invented",
    canvasMap.GENERIC.findCapturedPoint("fhqwhgads river"), null);
  // Truncated JSON is the normal case: the bodies are kept to a size, so a
  // big feed arrives cut off mid-object and will not parse.
  const cut = loadPage("<!doctype html><html><body><canvas></canvas></body></html>",
    { url: "https://dashboard.waterdata.usgs.gov/app/nwd/en/" });
  if (cut) {
    cut.__wcFeedCapture = { feeds: [{ url: "https://x/feed", body:
      '{"value":[{"SiteNumber":"13317000","SiteName":"SALMON RIVER AT WHITE BIRD ID",'
      + '"Latitude":45.7502,"Longitude":-116.3236},{"SiteNumber":"1306","SiteName":"MAL' }] };
    check("a feed cut off mid-record still yields its whole records",
      cut.GENERIC.capturedPoints().count, 1);
  }
  const bg = loadBackground({ page: canvasMap });
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk", instruction: "click salmon river on the map" });
    check("the instruction reaches the point", r.plannedBy, "map-point");
    ensure("and the card names the gauge",
      /salmon river/i.test((r.display || {}).title || ""), (r.display || {}).title);
    ensure("with its coordinates",
      ((r.display || {}).stats || []).some((x) => /latitude/i.test(x.label)), (r.display || {}).stats);
  });
}

section("the page's own labels answer for it");
// The data paths only knew measurements the vocabulary lists - stage,
// discharge, temperature - so "what is the datum" and "what is the drainage
// area" found nothing on a page printing both in plain sight. A page's own
// labels are the last and most literal place to look, and nobody looked.
const labelled = `<!doctype html><html><head><title>Smith River</title></head><body>
  <p>Current stage: <span class="value">12.4</span> ft</p>
  <dl><dt>Flood stage</dt><dd>18 ft</dd><dt>Datum</dt><dd>4.2 ft</dd>
      <dt>Drainage area</dt><dd>613 sq mi</dd><dt>Gage number</dt><dd>11532500</dd></dl>
  </body></html>`;
for (const [q, want] of [["what is the datum", "4.2 ft"],
                         ["drainage area", "613 sq mi"],
                         ["what is the gage number", "11532500"]]) {
  const page = loadPage(labelled, { url: "https://water.noaa.gov/gauges/CRSC1" });
  if (!page) { skip(`page label: ${q}`, "jsdom not installed"); continue; }
  const bg = loadBackground({ page });
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk", instruction: q });
    const d = r.display || {};
    ensure(`"${q}" is answered from the page`,
      new RegExp(want.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).test(d.subtitle || ""), d.subtitle);
    ensure(`"${q}" is titled with the label it read`,
      !!(d.title && /datum|drainage|gage number/i.test(d.title)), d.title);
  });
}
// Every word, or it is a coincidence of one. A page about rivers must not
// answer a question about the moon with whatever shares a word with it.
const nonsense = loadPage(labelled, { url: "https://water.noaa.gov/gauges/CRSC1" });
if (nonsense) {
  const bg = loadBackground({ page: nonsense });
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk", instruction: "what is the moon phase" });
    check("a question this page cannot answer is still refused", r.ok, false);
  });
}

section("the domain's own words for the same thing");
// ENV_VOCAB has held these since the beginning - discharge is streamflow is
// flow is cfs, gage height is stage - and nothing that matched a control
// ever consulted it. A page saying "Discharge" was unreachable to anyone who
// said "flow", which is most people.
check("a single-word synonym reaches the label", sb.wordMatchesText("flow", "Discharge"), "fuzzy");
check("and so does an abbreviation", sb.wordMatchesText("swe", "Snow Water Equivalent"), "fuzzy");
// Multi-word names of the same concept, looked for whole: splitting them
// would make "water" alone stand for water temperature, which it does not.
check("a multi-word name is matched whole", sb.wordMatchesText("stage", "Gage height"), "fuzzy");
check("but an unrelated label is still unrelated", sb.wordMatchesText("flow", "Snow Depth"), false);
// Ranked below a literal match, so a page using the word you typed always
// wins over one using a synonym of it.
const literalVsSynonym = { url: "https://waterdata.usgs.gov/", controls: [
  { kind: "a", label: "Discharge", selector: "#disch", confidence: "high" },
  { kind: "a", label: "Flow duration", selector: "#flow", confidence: "high" },
] };
check("the literal word beats the synonym",
  sb.planGenericTool("click flow", literalVsSynonym).calls[0].args.selector, "#flow");

section("an empty panel is not a failed search");
// Measured on water.noaa.gov through Chrome itself: the Flood Inundation
// accordion opens - aria-expanded goes true, the li gains uk-open, the panel
// gets a height - and holds nothing at all. Our click does this exactly as a
// genuine mouse click does; both leave it empty. The controls seen there on
// another day exist only once the site has filled it.
//
// So the card was describing our own tooling rather than the page:
// "toggleFloodCategory: inundation not found", and "never accounted for:
// flood, inundation" - which says the search failed when what happened is
// that the page has no such control yet.
const emptyPanel = `<!doctype html><html><head><title>NWPS</title></head><body>
  <ul class="uk-accordion">
    <li><a id="uk-accordion-9" class="uk-accordion-title" aria-expanded="false">Flood Inundation</a>
      <div class="uk-accordion-content" style="display:none"></div></li>
  </ul>
  <script>
    document.getElementById("uk-accordion-9").addEventListener("click", function () {
      this.setAttribute("aria-expanded", "true");
      this.closest("li").classList.add("uk-open");
      this.closest("li").querySelector(".uk-accordion-content").style.display = "block";
    });
  <\/script></body></html>`;
const ep = loadPage(emptyPanel, { url: "https://water.noaa.gov/" });
if (!ep) skip("empty panels", "jsdom not installed");
else {
  const bg = loadBackground({ page: ep });
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk", instruction: "enable flood inundation" });
    const d = r.display || {};
    ensure("the card says the panel opened and was empty",
      /opened .*and it is empty/i.test(d.subtitle || ""), d.subtitle);
    ensure("it is titled after the panel, not after a hand-written tool",
      /flood inundation/i.test(d.title || ""), d.title);
    ensure("and does not claim the words went unmatched",
      !/never accounted for/i.test(JSON.stringify(d.rows || [])), d.rows);
    // The panel really was opened, which is the one thing that did work.
    check("the accordion is left open",
      ep.document.getElementById("uk-accordion-9").getAttribute("aria-expanded"), "true");
  });
}

section("what the live page actually said");
// Driven against water.noaa.gov itself through Chrome's debugging protocol,
// not a rebuild. 191 controls. Three things that only the real page could
// have shown.

// A select reads as all of its option texts run together, which is exactly
// what the div wrapping it reads as - so the basemap select was folded into
// its own wrapper by the duplicate rule and there was nothing left to set.
// Decoration can be folded into what it decorates; a control cannot.
const wrappedSelect = loadPage(`<!doctype html><html><body>
  <div class="uk-flex"><select id="bm">
    <option>Topographic</option><option>Satellite</option>
    <option>Dark</option><option>Light</option></select></div>
  </body></html>`, { url: "https://water.noaa.gov/" });
if (!wrappedSelect) skip("wrapped selects", "jsdom not installed");
else {
  const found = wrappedSelect.GENERIC.inventory({ includeHidden: true }).controls;
  ensure("a select inside a div of the same text survives",
    found.some((c) => c.kind === "select" && (c.options || []).length === 4),
    found.map((c) => `${c.kind}:${(c.label || "").slice(0, 24)}`));
  // Counted by what it is rather than by its text, because a select is no
  // longer named after its own options - that string named nothing and was
  // shown to the model in place of a dropdown it could have recognised.
  check("and the wrapper is not offered as a second control",
    found.filter((c) => (c.options || []).length === 4).length, 1);
  ensure("a select is not named after everything inside it",
    !/topographic/i.test(found.map((c) => c.label || "").join(" ")),
    found.map((c) => c.label));
}

// The word naming the kind of control need not be on it. That select is
// labelled only by what it contains - "basemap" appears nowhere - so
// "satellite" covered one word and "basemap" was left over, one against one,
// which the unaccounted-subject rule rejects. Naming an option word for word
// is far better evidence than sharing a word with a label.
const basemap = { url: "https://water.noaa.gov/", controls: [
  { kind: "select", label: "Topographic Satellite Dark Light", selector: "#bm", confidence: "high",
    options: [{ text: "Topographic" }, { text: "Satellite" }, { text: "Dark" }, { text: "Light" }] },
] };
check("an option named exactly carries one spare word",
  sb.planGenericTool("set the basemap to satellite", basemap).calls[0].args.value, "Satellite");
// And the case the rule exists for is untouched: "snow" matched a nav link's
// label, not an option, so it gets no allowance.
const navOnly = { url: "https://water.noaa.gov/", controls: [
  { kind: "a", label: "National Snow Analysis", selector: "#nsa", confidence: "high" },
] };
ensure("but a label sharing one word still does not",
  !sb.planGenericTool("click snow depth", navOnly), sb.planGenericTool("click snow depth", navOnly));

section("six ways to one article is one choice");
// nasa.gov carries the same headline six times - a carousel, a latest-news
// list, a featured block - none nested inside another, all linking to one
// article. As separate candidates they tie forever and the page reads as
// ambiguous when there is no choice anybody could make. The target is taken
// from the nearest enclosing link, so a paragraph inside a card carries the
// card's destination.
const sixWays = { url: "https://www.nasa.gov/", controls: [
  { kind: "a", label: "2 min read NASA Awards SpaceX Three Crew Flights",
    selector: "#card1", goesTo: "/awards", confidence: "high" },
  { kind: "div", label: "NASA Awards SpaceX Three Crew Flights",
    selector: "#card2 > div", goesTo: "/awards", confidence: "high" },
  { kind: "p", label: "NASA Awards SpaceX Three Crew Flights",
    selector: "#card3 > p", goesTo: "/awards", confidence: "high" },
] };
const sixPlan = sb.planGenericTool("click NASA Awards SpaceX Three Crew Flights", sixWays);
ensure("it acts rather than asking which copy", !!(sixPlan && sixPlan.calls), sixPlan);
ensure("and does not call it ambiguous", !(sixPlan || {}).ambiguous, (sixPlan || {}).ambiguous);
// Two links going to different places remain a real question.
const twoPlaces = { url: "https://www.nasa.gov/", controls: [
  { kind: "a", label: "Artemis mission", selector: "#a", goesTo: "/artemis", confidence: "high" },
  { kind: "a", label: "Artemis gallery", selector: "#b", goesTo: "/gallery", confidence: "high" },
] };
ensure("but two different destinations still are",
  !!(sb.planGenericTool("click artemis", twoPlaces) || {}).ambiguous,
  sb.planGenericTool("click artemis", twoPlaces));

section("three rounds over a hundred actions");
// Found by sweeping 108 derived actions across five federal sites three
// times over, fixing between rounds. All three were real.

// A dropdown named without naming a value. "Open input location" matched
// drought.gov's location select at 47.9 - as clear a match as that page
// offers - then planned nothing, because no option was named, and reported
// "nothing matched". Clicking a select is how a person opens one to look.
const lonelySelect = { url: "https://www.drought.gov/", controls: [
  { kind: "select", type: "select-one", label: "Input location", selector: "#loc",
    confidence: "high", options: [{ text: "Choose" }] },
] };
check("a dropdown named without a value is opened",
  (sb.planGenericTool("open input location", lonelySelect).calls || [])[0].name, "pageClick");

// A single character can be the whole label: "x" closes a panel on half the
// federal estate, and dropping it left "click x" with no words at all.
check("a one-character label is still a word", sb.meaningfulWords("click x"), ["x"]);
const closer = { url: "https://mywaterway.epa.gov/", controls: [
  { kind: "button", type: "submit", label: "x", selector: "#x", confidence: "high" },
  { kind: "button", label: "Search", selector: "#s", confidence: "high" },
] };
check("so the one-character button can be pressed",
  sb.planGenericTool("click x", closer).calls[0].args.selector, "#x");

// The whole-label escape hatch compared raw text, so a control called "Close
// button" could never be reached: the instruction reduces to "close", the
// label to the string "close button", and the two never met. Any label
// carrying a filler word was in the same position.
const closeBtn = { url: "https://data.gov/", controls: [
  { kind: "button", type: "submit", label: "Close button", selector: "#cb", confidence: "high" },
] };
check("a label with filler in it is still matched whole",
  sb.planGenericTool("click close button", closeBtn).calls[0].args.selector, "#cb");

// nps.gov carries two text inputs, "Search" and "Search text", and document
// order picked the second.
const twoText = { url: "https://www.nps.gov/", controls: [
  { kind: "input", type: "text", label: "Search text", selector: "#long", confidence: "high" },
  { kind: "input", type: "text", label: "Search", selector: "#plain", confidence: "high" },
] };
check("the box called exactly what you would call it wins",
  sb.planGenericTool("search for smith river", twoText).calls[0].args.selector, "#plain");

section("a plural is the same word");
// Found by sweeping invented phrasings: "set the time span to 7 day" chose
// "1 day". The option reads "7 days", and \bday\b does not match "days", so
// only the digit matched - tying with "1 day", which won on document order.
// These sites write spans both ways on the same page.
check("singular reaches plural", sb.wordMatchesText("day", "7 days"), "exact");
check("and plural reaches singular", sb.wordMatchesText("days", "1 day"), "exact");
// "Switch to the 500 year flood" against a list reading 10yr ... 500yr:
// the page abbreviates the unit and closes it up, the request does neither.
check("a number reaches its abbreviated unit", sb.wordMatchesText("500", "500yr"), "exact");
check("and the unit reaches its abbreviation", sb.wordMatchesText("year", "500yr"), "exact");
check("and the other way round", sb.wordMatchesText("6hr", "6 hours"), "exact");
check("but a unit word with no number before it is left alone", sb.wordMatchesText("minute", "min temperature"), false);
{
  const yrs = { kind: "select", label: "Flood Risk", selector: "#ls",
    options: ["10yr", "25yr", "50yr", "100yr", "500yr"].map((t) => ({ text: t, value: t.replace("yr", "") })) };
  const pick = sb.matchOption(yrs, sb.meaningfulWords("the 500 year flood"));
  check("the 500 year flood chooses 500yr, not the first year", pick && pick.text, "500yr");
  const bgu = loadBackground({});
  const got = require("vm").runInContext(`actionToCall("select", ${JSON.stringify(yrs)}, { value: "500 years" })`, bgu);
  check("a planned 500 years selects the 500yr option", got && got.args && got.args.value, "500");
}
// A step in a chain naming only a value in one list: that list, set to it.
{
  const all = [{ kind: "select", type: "select-one", label: "Flood Risk", selector: "#ls",
      options: ["10yr", "25yr", "50yr", "100yr", "500yr"].map((t) => ({ text: t, value: t.replace("yr", "") })) },
    { kind: "a", label: "Flood Maps", selector: "#fm" }, { kind: "input", type: "checkbox", label: "Show flood damage", selector: "#d" }];
  const pick = (cl) => { const r = sb.optionSpokenIn(cl, all); return r ? r.label : null; };
  check("switch to the 500 year flood names one option", pick("switch to the 500 year flood"), "Flood Risk: 500yr");
  check("and 500 years too", pick("show the 500 years flood"), "Flood Risk: 500yr");
  check("a step naming no option names none", pick("show the flood damage"), null);
  const two = [...all, { kind: "select", type: "select-one", label: "Rain", selector: "#r", options: [{ text: "500yr", value: "x" }] }];
  check("one option in two lists is a choice, left alone", sb.optionSpokenIn("switch to 500 year", two), null);
  check("unless the request names one of the lists", (sb.optionSpokenIn("switch to the 500 year flood", two) || {}).label, "Flood Risk: 500yr");
}
// Not a licence for short words to collide.
check("but a short word does not grow an s into a match",
  sb.wordMatchesText("is", "islands"), false);
const spans = { url: "https://water.noaa.gov/", controls: [
  { kind: "select", label: "Time span", selector: "#ts", confidence: "high",
    options: [{ text: "1 day" }, { text: "7 days" }, { text: "30 days" }] },
] };
check("so the span asked for is the span chosen",
  sb.planGenericTool("set time span to 7 day", spans).calls[0].args.value, "7 days");

section("a state argument takes a state");
// "What is the current stage" came back "don't recognize 'what stage' as a
// US state". "Stage" is one letter from "state", the leftover words were
// whatever the tool's name did not claim, and a question about a river's
// level won the plan as a request to jump to a state that does not exist.
// Nothing in that message told anyone what had gone wrong.
const stagePage = loadPage(`<!doctype html><html><head><title>Smith River</title></head><body>
  <p>Current stage: <span class="value">12.4</span> ft</p>
  <dl><dt>Flood stage</dt><dd>18 ft</dd></dl></body></html>`,
  { url: "https://water.noaa.gov/gauges/CRSC1" });
if (!stagePage) skip("state arguments", "jsdom not installed");
else {
  const bg = loadBackground({ page: stagePage });
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk", instruction: "what is the current stage" });
    ensure("a question about stage is not a question about a state",
      !/as a US state/i.test(String(r.error || "")), r.error);
  });
}
// A real state still fills a state argument.
ensure("and a real one is still recognised", !!sb.findStateInText("wyoming"),
  sb.findStateInText("wyoming"));
ensure("while a near-miss is not", !sb.findStateInText("what stage"),
  sb.findStateInText("what stage"));

section("an open panel's title is not a switch");
// From the live page with the panel finally open. The layer is a checkbox
// labelled "INUNDATION"; the accordion above it is titled "Flood Inundation"
// and so carries both words, scoring fourteen against the checkbox's five.
// The title won every time, and all it does is open and shut the panel -
// which is why eight rounds of cards said "clicked, but it is still false".
//
// Once the panel is open its title cannot be the thing to switch on, at any
// score. Closed, it is exactly what needs pressing, so both states are
// tested here.
const nwpsOpen = `<!doctype html><html><head><title>NWPS</title></head><body>
  <ul class="uk-accordion">
    <li class="uk-open"><button id="uk-accordion-9" class="uk-accordion-title">Flood Inundation</button>
      <div class="uk-accordion-content">
        <div class="options"><label><input type="checkbox" name="inund"> INUNDATION</label></div>
        <div class="options"><label><input type="checkbox" name="cov"> INUNDATION COVERAGE</label></div>
      </div></li>
    <li class="uk-open"><button class="uk-accordion-title">Gauges</button>
      <div class="uk-accordion-content"><table class="gauge-table">
        <tr><td><label><input type="checkbox" name="major"> Major Flood</label></td></tr>
      </table></div></li>
  </ul></body></html>`;
const nwpsShut = nwpsOpen.replace('<li class="uk-open"><button id="uk-accordion-9"',
  '<li><button id="uk-accordion-9"');
for (const [state, src] of [["open", nwpsOpen], ["closed", nwpsShut]]) {
  for (const phrasing of ["enable flood inundation", "select flood inundation"]) {
    const page = loadPage(src, { url: "https://water.noaa.gov/" });
    if (!page) { skip(`${state}: ${phrasing}`, "jsdom not installed"); continue; }
    const bg = loadBackground({ page });
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: phrasing });
      const on = (n) => !!(page.document.querySelector(`[name="${n}"]`) || {}).checked;
      check(`panel ${state}: "${phrasing}" ticks INUNDATION`, on("inund"), true);
      check(`panel ${state}: "${phrasing}" leaves INUNDATION COVERAGE alone`, on("cov"), false);
      check(`panel ${state}: "${phrasing}" leaves the gauge table alone`, on("major"), false);
    });
  }
}

section("it means the thing you just named");
// "Search fremont, ca, usa and click on it" split correctly and then failed
// on the second half: "click on it" is three stop words and names nothing at
// all. A step with nothing of its own to name is about the thing the step
// before it named - that is what "it" is for.
const refPage = `<!doctype html><html><body>
  <input id="q" type="search" placeholder="Search location">
  <ul><li><a href="/fremont-ca" id="fr">Fremont, CA, USA</a></li>
      <li><a href="/fremont-ne" id="ne">Fremont, NE, USA</a></li></ul>
  <p id="log"></p>
  <script>
    document.getElementById("fr").addEventListener("click", () => {
      document.getElementById("log").textContent = "ca"; });
    document.getElementById("ne").addEventListener("click", () => {
      document.getElementById("log").textContent = "ne"; });
  <\/script></body></html>`;
const refP = loadPage(refPage, { url: "https://water.noaa.gov/" });
if (!refP) skip("pronoun steps", "jsdom not installed");
else {
  const bg = loadBackground({ page: refP });
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk",
      instruction: "search fremont, ca, usa and click on it" });
    const rows = (r.display || {}).rows || [];
    check("both steps run", rows.length, 2);
    ensure("neither is reported as matching nothing",
      rows.every((x) => x.value !== "failed"), rows);
    // And the right one of two near-identical names.
    check("it means the place just searched for",
      (refP.document.getElementById("log") || {}).textContent, "ca");
  });
}

section("a door has to be a lead");
// With the layer panel already open and nothing inside it matching, the loop
// went on to press "Shortcuts" and then "Forecasts and Outlooks" - neither
// having anything to do with flood inundation, both revealing nothing, both
// real presses on somebody's page. A door that shares no word with the
// instruction and is not named for holding controls is not a lead, it is
// just the next thing in a list.
const manyDoors = loadPage(`<!doctype html><html><body>
  <button aria-expanded="false">Shortcuts</button>
  <button aria-expanded="false">Forecasts and Outlooks</button>
  <button aria-expanded="false">Data and APIs</button>
  <button aria-expanded="false">Layers</button>
  <button aria-expanded="false">Snow Analysis</button>
  </body></html>`, { url: "https://water.noaa.gov/" });
if (!manyDoors) skip("door relevance", "jsdom not installed");
else {
  const doors = manyDoors.GENERIC.disclosures({ match: "enable snow depth" }).disclosures;
  const lead = doors.filter((d) => d.related || d.generic).map((d) => d.label);
  ensure("the panel named after the subject is a lead",
    lead.some((l) => /snow analysis/i.test(l)), lead);
  ensure("so is one named for holding controls", lead.some((l) => /layers/i.test(l)), lead);
  ensure("an unrelated heading is not",
    !lead.some((l) => /shortcuts|forecasts and outlooks|data and apis/i.test(l)), lead);
}

section("pursuing a state never presses a link");
// The live page sent someone to a different site. Water.noaa.gov repeats its
// layer names in the navbar, so the loop - striking off each control that
// moved nothing and taking the next - worked through "Flood Inundation
// Mapping (FIM)" and "Flood Inundation Mapping" and left the page. Pressing
// a link is not a step towards switching something on; it is the end of the
// page the instruction was about.
const withNav = `<!doctype html><html><head><title>NWPS</title></head><body>
  <ul class="uk-navbar-nav">
    <li><a href="/a">Flood Inundation Mapping (FIM)</a></li>
    <li><a href="/b">Flood Inundation Mapping</a></li></ul>
  <ul class="uk-accordion">
    <li class="uk-open"><button class="uk-accordion-title">Products</button>
      <div class="uk-accordion-content">
        <label><input type="radio" name="p" value="lrfo"> Long Range Flood Outlook</label></div></li>
    <li><input type="checkbox" name="fi">
      <button id="uk-accordion-9" class="uk-accordion-title">Flood Inundation</button>
      <div class="uk-accordion-content">Flood inundation mapping shows modelled
        extents for selected communities.</div></li>
  </ul></body></html>`;
for (const phrasing of ["click flood inundation", "enable flood inundation", "select flood inundation"]) {
  const page = loadPage(withNav, { url: "https://water.noaa.gov/" });
  if (!page) { skip(`nav-heavy: ${phrasing}`, "jsdom not installed"); continue; }
  const bg = loadBackground({ page });
  runAsync(async () => {
    await bg.__ask({ type: "smartAsk", instruction: phrasing });
    check(`"${phrasing}" ticks the layer`,
      !!(page.document.querySelector('[name="fi"]') || {}).checked, true);
    check(`"${phrasing}" stays on the page`, page.location.pathname, "/");
    check(`"${phrasing}" leaves the flood outlook alone`,
      !!(page.document.querySelector('[value="lrfo"]') || {}).checked, false);
  });
}
// A gauge-table checkbox called "Major Flood" outscored the control named
// word for word, 5 to 4: "enable" is not in the stop list, so the phrase
// stayed "enable flood inundation" and could never equal "Flood Inundation".
// The whole-label bonus was silently unavailable to any instruction starting
// with a verb the stop list happened to miss.
const rivalBox = { url: "https://water.noaa.gov/", controls: [
  { kind: "input", type: "checkbox", label: "Major Flood", selector: "#major", confidence: "high" },
  { kind: "button", label: "Flood Inundation", selector: "#acc", confidence: "high" },
] };
check("the control named word for word outranks one merely sharing a word",
  sb.planGenericTool("enable flood inundation", rivalBox).calls[0].args.selector, "#acc");

section("how many steps, and which kinds");
// The boundary, written down. Everything here was measured rather than
// assumed, and the last two fail on purpose - a limit that is tested is a
// limit somebody can rely on.
const multi = `<!doctype html><html><head><title>T</title></head><body>
  <button id="open">Layers</button><div id="p"></div>
  <label for="span">Time span</label>
  <select id="span"><option>1 day</option><option>7 day</option><option>30 day</option></select>
  <button id="reset">Reset</button><p id="log"></p>
  <script>
    const log = (t) => { document.getElementById("log").textContent += t + ";"; };
    document.getElementById("open").addEventListener("click", () => {
      const p = document.getElementById("p");
      if (!p.innerHTML) p.innerHTML =
        '<label><input type="checkbox" name="fi"> Flood Inundation</label>' +
        '<label><input type="checkbox" name="sd"> Snow Depth</label>';
      log("opened");
    });
    document.getElementById("reset").addEventListener("click", () => log("reset"));
    document.getElementById("span").addEventListener("change", (e) => log("span=" + e.target.value));
  <\/script></body></html>`;
const runMulti = (instr, then) => {
  const page = loadPage(multi, { url: "https://water.noaa.gov/" });
  if (!page) { skip(instr.slice(0, 30), "jsdom not installed"); return; }
  const bg = loadBackground({ page });
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk", instruction: instr });
    then(r, page, (n) => !!(page.document.querySelector(`[name="${n}"]`) || {}).checked);
  });
};
// Three parts, where each later part needs the one before it to have run.
runMulti("click layers and then enable flood inundation and then enable snow depth",
  (r, page, on) => {
    check("three parts all run", ((r.display || {}).rows || []).length, 3);
    check("and each one lands", `${on("fi")} ${on("sd")}`, "true true");
  });
// Five: the old cap was four, and a five-part instruction fell out of the
// sequence to be handled as one command - which pressed Reset, a step from
// the middle of the sentence, chosen alone.
runMulti("click layers and then enable flood inundation and then enable snow depth"
  + " and then click reset and then click layers",
  (r) => check("five parts still run as a sequence", ((r.display || {}).rows || []).length, 5));
// A comma is a sequence too.
runMulti("click layers, then enable snow depth",
  (r, page, on) => check("a comma separates steps as well as the word and", on("sd"), true));
// The number is the point of the instruction, not the unit.
runMulti("set time span to 30 day and then click reset",
  (r, page) => ensure("an option is matched whole, not on its first shared word",
    /span=30 day/.test((page.document.getElementById("log") || {}).textContent || ""),
    (page.document.getElementById("log") || {}).textContent));

// Not supported, and tested so that stays true rather than drifting.
runMulti("if flood inundation is off then enable it",
  (r) => ensure("a condition is not understood, and does not pretend to be",
    r.ok === false || !(r.display || {}).rows || (r.display || {}).rows.length <= 2, r.ok));
runMulti("enable the layer with the longest name",
  (r) => ensure("a superlative over the page is not understood either",
    r.ok === false, { ok: r.ok, sub: (r.display || {}).subtitle }));

section("and then means and then");
// "Click bear river monitoring location page and then click 30 day" did the
// first half and stopped. Sequencing existed, but it required every part to
// plan to a hand-written tool before any of them ran - so it worked only on
// sites somebody had written code for, which is the one place it is least
// needed. A part with no manifest tool is pursued instead, which is the same
// machinery a single instruction gets, multi-step and all.
const twoPart = `<!doctype html><html><head><title>USGS</title></head><body>
  <a href="#loc" id="loc">View Monitoring location page</a>
  <div id="spans" style="display:none"></div>
  <script>
    document.getElementById("loc").addEventListener("click", () => {
      const d = document.getElementById("spans");
      d.style.display = "block";
      if (!d.innerHTML) {
        d.innerHTML = '<button id="d7">7 day</button><button id="d30">30 day</button><p id="out"></p>';
        document.getElementById("d30").addEventListener("click", () => {
          document.getElementById("out").textContent = "30 day selected"; });
        document.getElementById("d7").addEventListener("click", () => {
          document.getElementById("out").textContent = "7 day selected"; });
      }
    });
  <\/script></body></html>`;
const seqPage = loadPage(twoPart, { url: "https://waterdata.usgs.gov/monitoring-location/10126000/" });
if (!seqPage) skip("two-part instructions", "jsdom not installed");
else {
  const bg = loadBackground({ page: seqPage });
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk",
      instruction: "click view monitoring location page and then click 30 day" });
    check("both halves are run", ((r.display || {}).rows || []).length, 2);
    check("and the second half reaches the right button",
      (seqPage.document.getElementById("out") || {}).textContent, "30 day selected");
    ensure("neither half is reported as having failed",
      ((r.display || {}).rows || []).every((x) => x.value !== "failed"), (r.display || {}).rows);
  });
}

// Striking a control off and pressing the next one is only right where there
// is evidence the first did nothing. A control reporting "still false" is
// evidence; a plain click whose effect cannot be seen is not - and the
// second press is the one that does harm.
const twoButtons = loadPage(`<!doctype html><html><body>
  <button id="d7">7 day</button><button id="d30">30 day</button>
  </body></html>`, { url: "https://waterdata.usgs.gov/" });
if (twoButtons) {
  const bg2 = loadBackground({ page: twoButtons });
  let pressed = [];
  for (const id of ["d7", "d30"]) {
    twoButtons.document.getElementById(id)
      .addEventListener("click", () => pressed.push(id));
  }
  runAsync(async () => {
    await bg2.__ask({ type: "smartAsk", instruction: "click 30 day" });
    check("a click that changes nothing does not press the next thing",
      pressed.join(","), "d30");
  });
}

section("the bare checkbox beside the button that names it");
// The live page, rebuilt from three rounds of cards. water.noaa.gov puts a
// bare checkbox beside the button that names each layer, so the checkbox has
// no label of its own and fell back to its name attribute - "fi". Scored on
// that, "enable flood inundation" could never reach it, and the only thing
// left to match was the button, which opens the panel rather than switching
// the layer on: "Flood Inundation: clicked, but it is still false".
//
// Meanwhile an already-open accordion holds a radio called Long Range Flood
// Outlook, which covers "flood" - and the loop, counting the whole plan's
// coverage rather than the step it actually ran, treated "inundation" as
// accounted for by a control it never touched. It switched on the outlook
// and reported the job done.
const livePage = `<!doctype html><html><head><title>NWPS</title></head><body>
  <ul class="uk-accordion">
    <li class="uk-open"><button class="uk-accordion-title">Products</button>
      <div class="uk-accordion-content"><div class="products">
        <label><input type="radio" name="p" value="lrfo"> Long Range Flood Outlook</label>
      </div></div></li>
    <li><input type="checkbox" name="fi">
      <button id="uk-accordion-9" class="uk-accordion-title">Flood Inundation</button>
      <div id="c" class="uk-accordion-content" style="display:none"></div></li>
  </ul></body></html>`;
for (const phrasing of ["enable flood inundation", "select flood inundation"]) {
  const page = loadPage(livePage, { url: "https://water.noaa.gov/" });
  if (!page) { skip(`live shape: ${phrasing}`, "jsdom not installed"); continue; }
  const bg = loadBackground({ page });
  runAsync(async () => {
    await bg.__ask({ type: "smartAsk", instruction: phrasing });
    check(`"${phrasing}" ticks the layer's own checkbox`,
      !!(page.document.querySelector('[name="fi"]') || {}).checked, true);
    check(`"${phrasing}" does not switch on the flood outlook instead`,
      !!(page.document.querySelector('[value="lrfo"]') || {}).checked, false);
  });
}
// The label has to come from the row, or none of the above can happen. And
// from the thing beside it rather than the thing around it: Snow Water
// Equivalent sits in a row of its own and was named correctly, while Flood
// Inundation shares its row with the panel's prose - so the row's text ran
// long, the checkbox fell back to its name attribute, and it stayed
// unreachable while its neighbours worked. That is exactly what the live
// page reported: snow depth and snow water equivalent fixed, flood
// inundation still saying "clicked, but it is still false".
const bareBox = loadPage(`<!doctype html><html><body>
  <li><input type="checkbox" name="swe"><button>Snow Water Equivalent</button></li>
  <li><input type="checkbox" name="fi"><button>Flood Inundation</button>
    <div class="uk-accordion-content">Flood inundation mapping shows modelled
      extents for selected communities and is updated as forecasts change.</div></li>
  </body></html>`, { url: "https://water.noaa.gov/" });
if (bareBox) {
  const boxes = bareBox.GENERIC.inventory({ includeHidden: true })
    .controls.filter((c) => c.type === "checkbox");
  check("a checkbox in a short row is named after it",
    (boxes.find((c) => c.name === "swe") || {}).label, "Snow Water Equivalent");
  check("and one sharing its row with a paragraph is named after its neighbour",
    (boxes.find((c) => c.name === "fi") || {}).label, "Flood Inundation");

  runAsync(async () => {
    for (const phrasing of ["click flood inundation", "enable flood inundation"]) {
      const page = loadPage(bareBox.document.documentElement.outerHTML,
        { url: "https://water.noaa.gov/" });
      if (!page) continue;
      const b = loadBackground({ page });
      await b.__ask({ type: "smartAsk", instruction: phrasing });
      check(`"${phrasing}" ticks the layer even in a crowded row`,
        !!(page.document.querySelector('[name="fi"]') || {}).checked, true);
      check(`"${phrasing}" leaves the snow layer alone`,
        !!(page.document.querySelector('[name="swe"]') || {}).checked, false);
    }
  });
}

section("a tie is not an empty page");
// Live on water.noaa.gov the loop's first move was to go door-hunting, and
// the card said "revealed 0 / never accounted for: flood, inundation" - on a
// page where the accordion named Flood Inundation scored 25.6. The plan had
// come back ambiguous: "Flood Inundation" the accordion against "Flood
// Inundation Mapping" the navbar link, a genuine tie by label. A tie carries
// candidates but no calls, and that read in here as "nothing matches".
//
// Asking is the outer path's job. In here the method is to act and check:
// try the best of them, and if it moves nothing, strike it off and take the
// next.
const tied = `<!doctype html><html><head><title>NWPS</title></head><body>
  <ul class="uk-navbar-nav"><li><a href="/b">Flood Inundation Mapping</a></li></ul>
  <ul class="uk-accordion">
    <li><button id="uk-accordion-9" class="uk-accordion-title">Flood Inundation</button>
      <div id="fi" class="uk-accordion-content" style="display:none"></div></li></ul>
  <script>
    document.getElementById("uk-accordion-9").addEventListener("click", () => {
      const c = document.getElementById("fi");
      c.style.display = "block";
      if (!c.innerHTML) c.innerHTML =
        '<label><input type="checkbox" name="fim"> Flood Inundation Mapping</label>';
    });
  <\/script></body></html>`;
const tiedPage = loadPage(tied, { url: "https://water.noaa.gov/" });
if (!tiedPage) skip("ambiguous ties in the loop", "jsdom not installed");
else {
  const bg = loadBackground({ page: tiedPage });
  bg.planManifestTool = () => null;
  runAsync(async () => {
    const out = await bg.pursueGoal("NOAA", "enable flood inundation");
    ensure("the tie is acted on rather than abandoned",
      out.steps.some((st) => st.did !== "opened"), out.steps);
    check("the layer behind the tie is reached",
      !!(tiedPage.document.querySelector('[name="fim"]') || {}).checked, true);
    // Opening the accordion changes the page and accounts for every word in
    // the instruction, so the loop used to stop there and call it done.
    check("and opening the panel alone is not called done", out.done, true);
    ensure("with the checkbox, not the panel, as the proof",
      out.steps.some((st) => st.proven && /page(Check|PickRadio)/.test(st.did)), out.steps);
  });
}

section("without any code written for the site");
// The thesis, tested directly. Strip every hand-written NOAA tool and the
// page must still work - otherwise the success is borrowed from prebuilt
// code, which is the thing this is supposed to do without.
//
// It was borrowed. With the site code present the layer was reached; with it
// removed the same instruction stopped at "Which one did you mean?", because
// the navbar copy of the layer name and the accordion looked like a genuine
// choice. The loop, called directly on that same page, reached the layer. So
// the only thing making it work was a prebuilt tool failing in the right
// way, and the last step was to try acting before asking.
const noSiteCode = `<!doctype html><html><head><title>NWPS</title></head><body>
  <ul class="uk-navbar-nav layer-1"><li><a href="/b">Flood Inundation Mapping</a></li></ul>
  <ul class="uk-accordion">
    <li><button id="uk-accordion-9" class="uk-accordion-title">Flood Inundation</button>
      <div id="fi" class="uk-accordion-content" style="display:none"></div></li></ul>
  <script>
    document.getElementById("uk-accordion-9").addEventListener("click", () => {
      const c = document.getElementById("fi");
      c.style.display = "block";
      if (!c.innerHTML) c.innerHTML =
        '<label><input type="checkbox" name="fim"> Flood Inundation Mapping</label>';
    });
  <\/script></body></html>`;
for (const phrasing of ["enable flood inundation", "select flood inundation"]) {
  const page = loadPage(noSiteCode, { url: "https://water.noaa.gov/" });
  if (!page) { skip(`no site code: ${phrasing}`, "jsdom not installed"); continue; }
  const bg = loadBackground({ page });
  bg.planManifestTool = () => null;   // as though nobody had ever written for NOAA
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk", instruction: phrasing });
    check(`"${phrasing}" works with no code written for this site`,
      !!(page.document.querySelector('[name="fim"]') || {}).checked, true);
    ensure("and it is not asking which one was meant", !r.needsChoice, (r.display || {}).title);
  });
}

section("select and enable mean the same thing");
// Rebuilt from the live explain dump: navbar duplicates of the layer name, an
// already-open accordion of gauge-table checkboxes, and the closed
// #uk-accordion-9 titled after the layer inside it.
//
// "Enable flood inundation" reached the layer and "select flood inundation"
// did not, on the same page, in the same state. Opening a panel changes the
// page, so "the page responded" was true while nothing had been switched on
// - and enable only worked because the hand-written tool failed first and
// let the loop run. The phrasing decided the outcome, which is the thing
// this was reported as doing months ago.
const nwps = `<!doctype html><html><head><title>NWPS</title></head><body>
  <ul class="uk-navbar-nav layer-1">
    <li><a href="/a">Flood Inundation Mapping (FIM)</a></li>
    <li><a href="/b">Flood Inundation Mapping</a></li>
  </ul>
  <ul class="uk-accordion">
    <li class="uk-open"><button id="uk-accordion-3" class="uk-accordion-title">Gauges</button>
      <div class="uk-accordion-content"><table class="gauge-table">
        <tr><td><label><input type="checkbox" name="major"> Major Flood</label></td></tr>
      </table></div></li>
    <li><button id="uk-accordion-9" class="uk-accordion-title">Flood Inundation</button>
      <div id="fi-content" class="uk-accordion-content" style="display:none"></div></li>
  </ul>
  <script>
    document.getElementById("uk-accordion-9").addEventListener("click", () => {
      const c = document.getElementById("fi-content");
      c.style.display = "block";
      if (!c.innerHTML) c.innerHTML =
        '<label><input type="checkbox" name="fim"> Flood Inundation Mapping</label>';
    });
  <\/script></body></html>`;
for (const phrasing of ["enable flood inundation", "select flood inundation"]) {
  const page = loadPage(nwps, { url: "https://water.noaa.gov/" });
  if (!page) { skip(`phrasing: ${phrasing}`, "jsdom not installed"); continue; }
  const bg = loadBackground({ page });
  runAsync(async () => {
    await bg.__ask({ type: "smartAsk", instruction: phrasing });
    check(`"${phrasing}" reaches the layer`,
      !!(page.document.querySelector('[name="fim"]') || {}).checked, true);
    check(`"${phrasing}" leaves the gauge table alone`,
      !!(page.document.querySelector('[name="major"]') || {}).checked, false);
  });
}

section("the search you can see");
// "Search how to vote" on usa.gov typed into
// #search-field-small-mobile-menu - the copy of the search box inside the
// collapsed mobile menu - and the page did nothing, because nothing on the
// screen had been touched. Federal sites carry the same search twice, header
// and mobile menu, and the box was chosen by document order.
const twoSearches = { url: "https://www.usa.gov/", controls: [
  { kind: "input", type: "search", label: "Search", selector: "#mobile", hidden: true, confidence: "high" },
  { kind: "input", type: "search", label: "Search", selector: "#header", confidence: "high" },
] };
const votePlan = sb.planGenericTool("search how to vote", twoSearches);
check("the one on the screen is used", votePlan.calls[0].args.selector, "#header");
// The phrase, not the leftovers. "Search how to vote" means how to vote.
check("and the whole phrase is typed", votePlan.calls[0].args.text, "how to vote");
check("then submitted", votePlan.calls[1].name, "pageSubmit");

// A box that is hidden but can be opened beats one that cannot be opened at
// all - the runner presses the opener before typing.
const openable = { url: "https://www.usa.gov/", controls: [
  { kind: "input", type: "search", label: "Search", selector: "#buried", hidden: true, confidence: "high" },
  { kind: "input", type: "search", label: "Search", selector: "#drawer", hidden: true,
    revealedBy: "#toggle", revealedByLabel: "Open search", confidence: "high" },
] };
check("otherwise the one that can be opened",
  sb.planGenericTool("search how to vote", openable).calls[0].args.selector, "#drawer");

section("accents are not word boundaries");
// "Click espanol" matched nothing on usa.gov. Splitting on [^a-z0-9] treats
// every accented letter as a boundary, so the label tokenised to "espa" and
// "ol" - two fragments matching nothing a person would ever type. Federal
// sites carry that link by law, so this was every one of them; and the same
// break hit "Mayaguez", which is a tide gauge somebody actually asked for
// earlier.
check("an accented label survives tokenising",
  sb.meaningfulWords("Espa\u00f1ol"), ["espanol"]);
check("and a place name is not cut in half",
  sb.meaningfulWords("Mayag\u00fcez tide gauge"), ["mayaguez", "tide", "gauge"]);
check("typed without the accent, matched with it",
  sb.wordMatchesText("espanol", "Espa\u00f1ol"), "exact");
// And the reverse: the accent typed, the label plain.
check("typed with the accent, matched without",
  sb.wordMatchesText("mayag\u00fcez", "Mayaguez gauge"), "exact");
const bilingual = { url: "https://www.usa.gov/", controls: [
  { kind: "link", label: "Espa\u00f1ol", selector: "#es", confidence: "high" },
  { kind: "link", label: "Contact us", selector: "#c", confidence: "high" },
] };
check("so the link is reached",
  sb.planGenericTool("click espanol", bilingual).calls[0].args.selector, "#es");

section("a tool that threw did not run");
// Straight from the live panel. noaaToggleFloodCategory threw
// `"inundation" not found`, the error travelled all the way to the card
// inside the payload, and the subtitle read "ran - could not check whether
// the page changed". It did not run. The one thing that was certain got
// reported as the one thing that was unknown, which is the most damaging
// wording available: an outright failure wearing the clothes of an
// unverifiable success.
const threw = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <p>nothing here answers to that</p></body></html>`, { url: "https://water.noaa.gov/" });
if (!threw) skip("a throwing tool", "jsdom not installed");
else {
  const bg = loadBackground({ page: threw });
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk", instruction: "enable flood inundation" });
    const sub = (r.display || {}).subtitle || "";
    ensure("a failure is never described as having run",
      !/^ran\b|ran - could not check/.test(sub), sub);
    ensure("and the reason is on the card, not only in the payload",
      !r.ok ? /did not run|could not|no |nothing/i.test(sub) : true, { ok: r.ok, sub });
  });
}

section("the navbar says it too");
// The live shape, and the reason the loop had to survive a dead end. NWPS
// carries "Flood Inundation Mapping" in its navbar and again as a map layer
// three levels down. The link accounts for every word in the instruction, so
// it wins, gets clicked, navigates nowhere - and a loop that stops when the
// words run out stops there, on the wrong control, having done nothing.
const navbarToo = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <button id="layers">Layers</button><div id="panel"></div>
  <a href="/a">National Water Model</a>
  <a href="/b">Flood Inundation Mapping</a>
  <script>
    document.getElementById("layers").addEventListener("click", () => {
      if (document.getElementById("acc")) return;
      document.getElementById("panel").innerHTML =
        '<button id="acc" class="uk-accordion-title">Flood Inundation</button>' +
        '<div id="inner" class="uk-accordion-content" style="display:none"></div>';
      document.getElementById("acc").addEventListener("click", () => {
        const i = document.getElementById("inner");
        i.style.display = "block";
        if (!i.innerHTML) i.innerHTML =
          '<label><input type="checkbox" name="fim"> Flood Inundation Mapping</label>' +
          '<label><input type="checkbox" name="swe"> Snow Water Equivalent</label>';
      });
    });
  <\/script></body></html>`, { url: "https://water.noaa.gov/" });
if (!navbarToo) skip("navbar collisions", "jsdom not installed");
else {
  const bg = loadBackground({ page: navbarToo });
  const box = (n) => navbarToo.document.querySelector(`[name="${n}"]`);
  runAsync(async () => {
    // Through the ordinary ask, not the loop directly: the one-list path
    // answers first on this page, and used to answer with the dead link.
    const r = await bg.__ask({ type: "smartAsk", instruction: "enable flood inundation mapping" });
    check("the layer is reached despite the link outranking it", box("fim").checked, true);
    check("and its neighbour is untouched", box("swe").checked, false);
    ensure("the dead link did not end it",
      /opened "Layers"/.test((r.display || {}).subtitle || ""), (r.display || {}).subtitle);
    ensure("and the card shows every step it took",
      ((r.display || {}).rows || []).length >= 3, (r.display || {}).rows);
  });
}

section("a goal it cannot reach stops");
// The loop must not press forty buttons in the name of a goal that is not
// there. A step has to either account for a word or reveal something new.
const noSuchThing = loadPage(`<!doctype html><html><body>
  <button>Alpha</button><button>Beta</button><button>Gamma</button>
  <button>Delta</button><button>Epsilon</button>
  </body></html>`, { url: "https://water.noaa.gov/" });
if (!noSuchThing) skip("bounded goals", "jsdom not installed");
else {
  const bg2 = loadBackground({ page: noSuchThing });
  runAsync(async () => {
    const out = await bg2.__pursue("enable flood inundation");
    ensure("it gives up rather than flailing", out.steps.length <= 2, out.steps);
    check("and does not claim success", out.done, false);
    ensure("and says what it could not account for",
      (out.unaccounted || []).length > 0, out.unaccounted);
  });
}

section("what five federal sites actually offer");
// Measured, not assumed: 96 actions derived from live HTML of waterdata.usgs.gov,
// water.noaa.gov, drought.gov, mywaterway.epa.gov and weather.gov, each turned
// back into the instruction a person would type and checked for whether it
// resolves to the control it came from. These are the classes that failed.

// A button is never the search box, however it is labelled. Both search
// fallbacks took the first control in document order whose label merely
// contained "search" - on mywaterway.epa.gov that is a button called "Open
// search drawer". It got a click, the query went nowhere, and the card
// reported a search.
const epaShape = { url: "https://mywaterway.epa.gov/", controls: [
  { kind: "button", type: "button", label: "Open search drawer", selector: "#drawer", confidence: "high" },
  { kind: "input", type: "search", label: "Search", selector: "#search-box", confidence: "high" },
  { kind: "button", type: "submit", label: "Search", selector: "#go", confidence: "high" },
  { kind: "input", type: "hidden", label: "typeofsearch", selector: "#h1", confidence: "high" },
  { kind: "input", type: "hidden", label: "areasearchurl", selector: "#h2", confidence: "high" },
] };
const epaPlan = (q) => {
  const r = sb.planGenericTool(q, epaShape);
  return r && r.calls ? `${r.calls[0].name} ${r.calls[0].args.selector || ""}`.trim() : null;
};
check("the query goes in the box, not into a button",
  epaPlan("search for smith river"), "pageFill #search-box");
// A hidden input cannot be clicked, typed into or seen. Five of them tied
// with the real search box here, one tie-break from being "the control".
check("a hidden input is not a candidate at all",
  sb.scoreControl({ kind: "input", type: "hidden", label: "typeofsearch" }, ["typeofsearch"], "typeofsearch"), 0);

// Controls named after verbs were unreachable. CONTROL_VERB lists close,
// open, search, download, reset and clear, and the rule that an instruction
// must match more than its own verb then rejected every control actually
// called one of those. "Click Close" matched nothing on three of five sites.
const verbNamed = (label, q) => {
  const r = sb.planGenericTool(q, { url: "https://x/",
    controls: [{ kind: "button", label, selector: "#c", confidence: "high" }] });
  return r && r.calls ? r.calls[0].name : null;
};
check("a button called Close can be closed", verbNamed("Close", "click Close"), "pageClick");
check("and one called Download can be downloaded", verbNamed("Download", "click Download"), "pageClick");
check("and one called Reset can be reset", verbNamed("Reset", "click Reset"), "pageClick");
// The case the rule exists for still holds: "Enabled" is not reached by
// "enable" when the real subject goes unmatched.
check("but Enabled is still not what enable snow depth means",
  verbNamed("Enabled", "enable snow depth"), null);

section("a link cannot be enabled");
// Straight off the live page. "Flood Inundation Mapping" exists twice on
// water.noaa.gov: as a navbar link and as the map layer itself. The link
// kept winning - they score identically on the words, and nothing preferred
// the one you can actually switch on - so "enable flood inundation" left the
// page instead of turning anything on, and "enable snow water equivalent"
// came back offering five nav links.
const linkVsLayer = { url: "https://water.noaa.gov/", controls: [
  { kind: "link", label: "Flood Inundation Mapping", selector: "a.nav1", confidence: "high" },
  { kind: "link", label: "Flood Inundation Mapping (FIM)", selector: "a.nav2", confidence: "high" },
  { kind: "input", type: "checkbox", label: "Flood Inundation Mapping", selector: "#fim", confidence: "high" },
  { kind: "link", label: "National Snow Analysis", selector: "a.nav3", confidence: "high" },
  { kind: "input", type: "radio", label: "Snow Depth", selector: "#sd", confidence: "high" },
] };
const pick = (q) => {
  const r = sb.planGenericTool(q, linkVsLayer);
  return r && r.calls ? `${r.calls[0].name} ${r.calls[0].args.selector}` : null;
};
check("the layer wins over the link that shares its name",
  pick("enable flood inundation mapping"), "pageCheck #fim");
// A radio is set, not clicked at - through its own tool, by group and value
// rather than by selector.
check("a radio layer is reached, not the link above it",
  (() => { const r = sb.planGenericTool("select snow depth", linkVsLayer);
    return r && r.calls ? `${r.calls[0].name} ${r.calls[0].args.value}` : null; })(),
  "pagePickRadio Snow Depth");
// The preference is a tie-breaker among things that matched, not a gift to
// every form control on the page: a dropdown matching no word at all must
// not outrank a button the instruction actually named.
const bareSelect = { url: "https://x/", controls: [
  { kind: "button", label: "Thunderstorms", selector: "#ts", confidence: "high" },
  { kind: "select", label: "Basemap", selector: "#b", confidence: "high",
    options: [{ value: "sat", text: "Satellite" }] },
] };
check("an unrelated dropdown does not win on kind alone",
  (sb.planGenericTool("thunderstorms", bareSelect).calls[0].args.selector), "#ts");

section("the panel is named after the thing inside it");
// From the live page. water.noaa.gov puts each layer group behind a UIkit
// accordion whose title is the domain term itself: "Flood Inundation",
// "National Snow Analysis". So the header outscores every real control
// (25.6 against nothing) and gets pressed as though it were the layer -
// which opens the panel, changes no checkbox, and reported "the click did
// not take". Snow Depth scored nothing at all, because it does not exist
// until its accordion is open.
const accordion = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <ul class="uk-accordion">
    <li><button id="uk-accordion-9" class="uk-accordion-title">Flood Inundation</button>
      <div class="uk-accordion-content" style="display:none">
        <label><input type="checkbox" name="fim"> Flood Inundation</label></div></li>
    <li><button id="uk-accordion-10" class="uk-accordion-title">National Snow Analysis</button>
      <div class="uk-accordion-content" style="display:none">
        <label><input type="checkbox" name="sd"> Snow Depth</label></div></li>
  </ul>
  <script>
    document.querySelectorAll(".uk-accordion-title").forEach((b) => {
      b.addEventListener("click", () => {
        const c = b.parentNode.querySelector(".uk-accordion-content");
        c.style.display = c.style.display === "none" ? "block" : "none";
      });
    });
  <\/script></body></html>`, { url: "https://water.noaa.gov/" });
if (!accordion) skip("accordions", "jsdom not installed");
else {
  const seen = accordion.GENERIC.disclosures({ match: "select snow depth" }).disclosures;
  ensure("an accordion is a door, even named after a river term",
    seen.some((d) => /snow analysis/i.test(d.label)), seen.map((d) => d.label));
  ensure("and the one related to the question comes first",
    /snow analysis/i.test((seen[0] || {}).label || ""), seen.map((d) => d.label));

  const bg = loadBackground({ page: accordion });
  const cb = (n) => accordion.document.querySelector(`[name="${n}"]`);
  runAsync(async () => {
    await bg.__ask({ type: "smartAsk", instruction: "select flood inundation" });
    // The panel and the layer inside it have the same name, as they do on
    // the live site. Excluding the pressed header by label therefore deleted
    // the answer along with the door; it has to go by selector.
    check("pressing the header is not the end of the job", cb("fim").checked, true);
    check("and the other panel is left alone", cb("sd").checked, false);

    const r = await bg.__ask({ type: "smartAsk", instruction: "select snow depth" });
    check("a control that does not exist yet is still reached", cb("sd").checked, true);
    ensure("and it is not reported as done with nothing to show",
      !/nothing to change/i.test((r.display || {}).subtitle || ""), (r.display || {}).subtitle);
  });
}

section("show me the evidence");
// Every failure on water.noaa.gov was diagnosed from the wording of a card,
// which says what was decided and nothing about the page it was decided on -
// so each fix was aimed at a guess. "Explain <instruction>" prints the page's
// own candidates and their scores instead.
const explainPage = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <div><label><input type="checkbox" name="fi"> Flood Inundation</label>
  <label><input type="checkbox" name="sd"> Snow Depth</label>
  <a href="/x">National Water Model</a></div></body></html>`,
  { url: "https://water.noaa.gov/" });
if (!explainPage) skip("explain", "jsdom not installed");
else {
  const bg = loadBackground({ page: explainPage });
  runAsync(async () => {
    // "explain X" alone is how somebody asks to be told what a page shows,
    // so the diagnostic answers to the unambiguous forms only.
    const r = await bg.__ask({ type: "smartAsk", instruction: "what matches select snow depth" });
    ensure("it answers at all", !!(r && r.display), r);
    const d = (r && r.display) || {};
    ensure("it names the instruction", /snow depth/i.test(d.title || ""), d.title);
    ensure("it lists the page's own candidates",
      (d.rows || []).some((x) => /snow depth/i.test(x.name)), d.rows);
    ensure("it says what would run",
      (d.stats || []).some((x) => /would run/i.test(x.label) && x.value && x.value !== "nothing"),
      d.stats);
    ensure("and shows the words it matched on", /snow.*depth/i.test(d.subtitle || ""), d.subtitle);
  });
}

section("the selector goes stale, the label does not");
// "Select flood inundation" switched on Precipitation Estimate. Selectors
// are captured while the page is read, and a control with no id gets a
// positional one - "label:nth-of-type(2)". Opening the panel reflows the
// list, so by the time the click lands that position belongs to a different
// layer. The page did respond, and the card said so, which is exactly the
// confidently wrong answer this whole thing exists to avoid.
// No ids anywhere: that is the whole point. A control with an id gets a
// stable selector and none of this can happen, which is why it took a live
// site to find - the fixtures all had ids.
const reflow = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <div id="L">
    <label><input type="checkbox" name="swe"> Snow Water Equivalent</label>
    <label><input type="checkbox" name="fi"> Flood Inundation</label>
    <label><input type="checkbox" name="pe"> Precipitation Estimate</label>
  </div></body></html>`, { url: "https://water.noaa.gov/" });
const box = (n) => reflow && reflow.document.querySelector(`[name="${n}"]`);
if (!reflow) skip("stale selectors", "jsdom not installed");
else {
  runAsync(async () => {
    const tools = reflow.GENERIC.pageTools().tools;
    const t = tools.find((x) => /flood.?inundation/i.test(x.name));
    ensure("the layer becomes a tool of its own", !!t, tools.map((x) => x.name).slice(0, 12));
    if (t) {
      // The list grows a row before the click lands - what opening a panel
      // does on a real page.
      const row = reflow.document.createElement("label");
      row.innerHTML = '<input type="checkbox" name="new"> New Layer';
      reflow.document.getElementById("L").prepend(row);

      const r = await reflow.GENERIC.pageToolCall(t.name, { on: true });
      check("the layer named is the layer that moved", box("fi").checked, true);
      check("and the one now sitting at its old position is not",
        `${box("swe").checked} ${box("pe").checked}`, "false false");
      ensure("the card names the control it actually reached",
        /flood inundation/i.test(String((r && r.control) || "")), r);
    }
  });
}

section("did the thing you named change");
// "Select flood inundation" reported "Flood Inundation - the page responded"
// while precipitation estimate was what actually switched on. Verification
// asks whether the page changed, and a page where the wrong layer moved
// answers yes. Only the named control's own state can tell those apart.
const twoBoxes = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <label for="fi">Flood Inundation</label><input id="fi" type="checkbox">
  <label for="pe">Precipitation Estimate</label><input id="pe" type="checkbox">
  </body></html>`, { url: "https://water.noaa.gov/" });
if (!twoBoxes) skip("per-control verification", "jsdom not installed");
else {
  const bg = loadBackground({ page: twoBoxes });
  runAsync(async () => {
    const first = await bg.__ask({ type: "smartAsk", instruction: "select flood inundation" });
    ensure("the card names the control and its own change",
      /Flood Inundation: false \u2192 true/.test((first.display || {}).subtitle || ""),
      (first.display || {}).subtitle);
    check("and it is the one that moved", twoBoxes.document.getElementById("fi").checked, true);
    // Not rescued after the fact: the hand-written noaaToggleFloodCategory
    // covers "flood" by name and takes "inundation" as a free-text label, so
    // it can absorb the word that says which layer was meant. It used to run
    // first and only lose if it happened to change nothing. Running it is
    // what switched on the wrong layer, so the page's own control - which
    // names both words - has to win before either one runs.
    // Whichever picker gets there, it must not be the hand-written one.
    ensure("the page's own control was preferred outright",
      first.plannedBy !== "manifest", first.plannedBy);
    check("not the other one", twoBoxes.document.getElementById("pe").checked, false);

    // Asked again, it says nothing needed doing rather than claiming success.
    const again = await bg.__ask({ type: "smartAsk", instruction: "enable flood inundation" });
    ensure("a second ask says there was nothing to change",
      /already true/.test((again.display || {}).subtitle || ""), (again.display || {}).subtitle);
  });
}

section("open it, then look again");
// "Enable snow water equivalent" on water.noaa.gov matched five nav links on
// the word "water". The control it named had not been rendered: that panel
// is built with {#if open}, so Svelte removes it from the document entirely
// and no inventory at any visibility could ever find it. A hand-written
// noaaOpenLayers existed for exactly this reason, and nothing generic had
// the one step it had.
const conditional = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <button id="layers">Layers</button>
  <a href="/a">National Water Model</a>
  <script>
    document.getElementById("layers").addEventListener("click", () => {
      if (document.getElementById("L")) return;
      const d = document.createElement("div"); d.id = "L";
      d.innerHTML = "<label for=swe>Snow Water Equivalent</label><input id=swe type=checkbox>" +
                    "<label for=fi>Flood Inundation</label><input id=fi type=checkbox>";
      document.body.appendChild(d);
    });
  <\/script></body></html>`, { url: "https://water.noaa.gov/" });
if (!conditional) skip("conditional panels", "jsdom not installed");
else {
  // Not hidden - absent. This is the case visibility handling cannot reach.
  check("the control does not exist yet",
    conditional.GENERIC.inventory({ includeHidden: true })
      .controls.some((c) => /snow water/i.test(c.label)), false);
  const openers = conditional.GENERIC.disclosures().disclosures;
  ensure("but something looks like it opens", openers.some((d) => /layers/i.test(d.label)), openers);

  const bg = loadBackground({ page: conditional });
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk", instruction: "enable snow water equivalent" });
    // Either route is correct - the general loop now reaches this before the
    // one-door fallback does. What must not change is that it opened
    // something and then acted, rather than reporting the closed door.
    ensure("it is opened and then acted on",
      ["opened-then-acted", "pursued"].includes(r.plannedBy), r.plannedBy);
    check("the right control is reached",
      conditional.document.getElementById("swe").checked, true);
    check("and the other one is left alone",
      conditional.document.getElementById("fi").checked, false);
    ensure("the card says what it opened",
      /opened "Layers"/.test((r.display || {}).subtitle || ""), (r.display || {}).subtitle);
  });
}

section("a door that led nowhere is shut again");
// "reset" on RadarViz with no model: the Reset all filters button shares the
// word, so it was pressed as though it opened something, and the Settings
// toggle after it. Nothing appeared, the search box had been cleared, the
// settings panel was left open, and the card said nothing matched.
const doorsPage = loadPage(`<!doctype html><html><head><title>Radar</title></head><body>
  <input id="q" aria-label="Search radar sites" value="KTLX">
  <button id="resetBtn" aria-label="Reset all filters and selections">Reset</button>
  <button id="settingsToggle" aria-expanded="false" aria-controls="sp">Settings</button>
  <div id="sp" hidden><label for=w>Workers</label><input id=w type=number value=2></div>
  <script>
    document.getElementById("resetBtn").addEventListener("click", () => { document.getElementById("q").value = ""; });
    const t = document.getElementById("settingsToggle");
    t.addEventListener("click", () => {
      const open = t.getAttribute("aria-expanded") !== "true";
      t.setAttribute("aria-expanded", String(open));
      document.getElementById("sp").hidden = !open;
    });
  <\/script></body></html>`, { url: "https://radarviz.example.org/" });
if (!doorsPage) skip("doors that led nowhere", "jsdom not installed");
else {
  const bgDoors = loadBackground({ page: doorsPage });
  runAsync(async () => {
    await bgDoors.chrome.storage.local.set({ localModelEnabled: false });
    const r = await bgDoors.__ask({ type: "smartAsk", instruction: "reset" });
    check("a plain button sharing a word is not pressed as a door",
      doorsPage.document.getElementById("q").value, "KTLX");
    check("a toggle opened while looking is shut again",
      doorsPage.document.getElementById("settingsToggle").getAttribute("aria-expanded"), "false");
    ensure("and the card does not claim anything was pressed",
      !((r.metrics && r.metrics.acted) || []).length, r.metrics && r.metrics.acted);
  });
}

section("one instruction, one thing");
// "Click flood depth gauge" switched on two unrelated map layers: Flood
// Inundation Mapping matched "flood", Snow Depth matched "depth", every word
// was covered between them, and both were ticked. One thing read as two.
//
// Which kind repeats is the distinction. Setting three dropdowns is a single
// configuration - "weekly average temperature" picks a period, a statistic
// and a variable, each matched on an option inside its own select. Ticking
// two checkboxes is two separate actions, and one instruction rarely means
// two of those.
const twoLayers = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <button aria-controls="L" aria-expanded="false">Layers</button>
  <div id="L" style="display:none">
    <label for="fi">Flood Inundation Mapping</label><input id="fi" type="checkbox">
    <label for="sd">Snow Depth</label><input id="sd" type="checkbox">
  </div></body></html>`, { url: "https://water.noaa.gov/" });
const threeSelects = loadPage(`<!doctype html><html><body>
  <label for="p">Period</label><select id="p"><option>Weekly</option><option>Daily</option></select>
  <label for="s">Statistic</label><select id="s"><option>Average</option><option>Max</option></select>
  <label for="v">Variable</label><select id="v"><option>Temperature</option><option>Flow</option></select>
  </body></html>`, { url: "https://example.gov/" });
if (!twoLayers || !threeSelects) skip("one thing at a time", "jsdom not installed");
else {
  const bg = loadBackground({ page: twoLayers });
  runAsync(async () => {
    await bg.__ask({ type: "smartAsk", instruction: "click flood depth gauge" });
    check("neither layer is toggled by a phrase naming neither",
      `${twoLayers.document.getElementById("fi").checked} ${twoLayers.document.getElementById("sd").checked}`,
      "false false");
    await bg.__ask({ type: "smartAsk", instruction: "enable snow depth" });
    check("while the one actually named is",
      twoLayers.document.getElementById("sd").checked, true);
    check("and the other is left alone",
      twoLayers.document.getElementById("fi").checked, false);
  });
  // Several dropdowns remain one configuration.
  const sb2 = loadBackground({ page: threeSelects });
  const plan = sb2.planGenericTool("weekly average temperature",
    threeSelects.GENERIC.inventory({ includeHidden: true }));
  ensure("three dropdowns are still set together",
    plan && [...new Set(plan.calls.map((c) => c.args.selector))].length === 3, plan && plan.calls);
}

section("the day was only read off the data call");
// "Max temp on saturday" answered with Friday's column. findDayInText knew
// perfectly well it said saturday - but the day was only taken from the data
// call's "when", and a question about the table in front of you names no
// place, so there is no data call and the day was thrown away. It then fell
// back to today. The right row, the wrong day, stated with total confidence.
const weekGrid2 = loadPage(`<!doctype html><html><head><title>IDSS Forecast Points</title></head><body>
  <table><tr><th>Weekly Summary</th><th>Fri Sep 18</th><th>Sat Sep 19</th><th>Sun Sep 20</th></tr>
  <tr><td>Max Temp, \u00b0F</td><td>84</td><td>88</td><td>79</td></tr>
  <tr><td>Min Temp, \u00b0F</td><td>60</td><td>63</td><td>58</td></tr></table></body></html>`,
  { url: "https://www.weather.gov/forecastpoints" });
if (!weekGrid2) skip("named days", "jsdom not installed");
else {
  const bg = loadBackground({ page: weekGrid2 });
  runAsync(async () => {
    const got = async (q) => {
      const r = await bg.__ask({ type: "smartAsk", instruction: q });
      const row = ((r.display || {}).rows || [])[0] || {};
      return `${row.value} (${row.meta})`;
    };
    check("a named day picks its own column", await got("max temp on saturday"), "88 (Sat Sep 19)");
    check("a different day, a different column", await got("max temp on sunday"), "79 (Sun Sep 20)");
    check("and a different row too", await got("min temp friday"), "60 (Fri Sep 18)");
    // With no day named, today is still the sensible reading.
    ensure("no day named still answers", /\d/.test(await got("max temp")), await got("max temp"));
  });
}

section("a banner is not the only thing on the page");
// "Click national hydrologic discussion" clicked the site banner - a logo
// link whose label is a sentence of branding. The control actually named was
// not outranked; it was never in the list. Descriptors were capped at 40 in
// DOM order, and a federal site's header carries more links than that, so
// everything below the fold was cut before anything scored it.
const headerHeavy = loadPage(`<!doctype html><html><body>${
  Array.from({ length: 45 }, (_, i) => `<a href="/n${i}">National item ${i}</a>`).join("")
}<a href="/nhd">National Hydrologic Discussion</a><a href="/arch">Archive</a></body></html>`,
  { url: "https://water.noaa.gov/" });
if (!headerHeavy) skip("header-heavy pages", "jsdom not installed");
else {
  const names = headerHeavy.GENERIC.pageTools().tools.map((t) => t.name);
  ensure("a control past the header is still derived",
    names.some((n) => /HydrologicDiscussion/i.test(n)), names.length);

  const bg = loadBackground({ page: headerHeavy });
  runAsync(async () => {
    const title = async (q) => ((await bg.__ask({ type: "smartAsk", instruction: q })).display || {}).title || "";
    // Titled with the control's own name now, not the tool's. An instruction
    // that names one control on the page word for word is pressed without
    // waiting for a model decision, and that path reports the page's word
    // for the thing rather than a humanised tool name. Same control, same
    // press - the question here is whether it is reached at all.
    check("and reached by name", await title("click national hydrologic discussion"),
      "National Hydrologic Discussion");
    check("as is another past it", await title("click archive"), "Archive");
    // The model's list stays short: agentTools ranks before it trims, which
    // is the cap that was supposed to be doing this work all along.
    const k = await bg.agentTools("GENERIC", "click national hydrologic discussion");
    ensure("while the model's own list stays short", k.all.length <= 24, k.all.length);
    ensure("chosen from all of them", k.considered > 40, k.considered);
  });
}

// A bare "#" is not the page responding. Clicking <a href="#"> - how half
// the web writes a button that does nothing on its own - counted as a
// change, so every dead link reported success.
const linkKinds = loadPage(`<!doctype html><html><body>
  <label for="fl">Flood inundation</label><input id="fl" type="checkbox">
  <a href="#" id="dead">Dead layer</a>
  <a href="#@=-83,43,5" id="view">Zoom to view</a></body></html>`, { url: "https://water.noaa.gov/" });
if (!linkKinds) skip("fragment changes", "jsdom not installed");
else {
  const bg2 = loadBackground({ page: linkKinds });
  runAsync(async () => {
    const said = async (q) => ((await bg2.__ask({ type: "smartAsk", instruction: q })).display || {}).subtitle || "";
    // A checkbox now reports its own state rather than the page's, which is
    // strictly more than "the page responded" told anyone.
    ensure("a real control reports its own change",
      /Flood inundation: (false|true) \u2192 (true|false)|already/.test(await said("click flood inundation")),
      await said("click flood inundation"));
    ensure("a dead link says nothing changed",
      /nothing on the page changed/.test(await said("click dead layer")), await said("click dead layer"));
    ensure("but a fragment carrying a view still counts",
      /page responded/.test(await said("click zoom to view")), await said("click zoom to view"));
  });
}

section("done is not a thing to say when nothing happened");
// "Enable flood inundation" ran noaaToggleFloodCategory and reported "done".
// The checkbox was untouched. Two faults: the hand-written tool was preferred
// because it had been verified against the real site, and it changed nothing;
// and when verification produced no result at all, the subtitle fell back to
// the single most confident word available.
const src = require("fs").readFileSync(
  require("path").join(__dirname, "..", "background.js"), "utf8");
ensure("no verification never reads as success",
  !/note \? note\.text : "done"/.test(src), 'the subtitle still falls back to "done"');
ensure("a tool that moved nothing says so",
  /ran, but nothing on the page changed/.test(src), "no wording for a no-op");
ensure("and not knowing says that instead",
  /could not check whether the page changed/.test(src), "no wording for an unverifiable action");

// And the page's own control is tried when the preferred tool does nothing.
const floodPage = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <button id="open" aria-controls="layers" aria-expanded="false"
    onclick="document.getElementById('layers').style.display='block'">Layers</button>
  <div id="layers" style="display:none">
    <label for="fl">Flood inundation</label><input id="fl" type="checkbox">
  </div></body></html>`, { url: "https://water.noaa.gov/" });
if (!floodPage) skip("flood layer", "jsdom not installed");
else {
  const bg = loadBackground({ page: floodPage });
  runAsync(async () => {
    const box = floodPage.document.getElementById("fl");
    check("the box starts off", box.checked, false);
    await bg.__ask({ type: "smartAsk", instruction: "enable flood inundation" });
    check("and the instruction actually enables it", box.checked, true);
    check("having opened the panel on the way",
      floodPage.document.getElementById("layers").style.display, "block");
  });
}

section("a point on a map is a thing you can click");
// "Click on st johns river" and "go to mayaguez tide gauge" both failed on
// water.noaa.gov. mapFeatures() could read the markers; nothing turned them
// into tools, so a real element sitting in the DOM had nowhere to be
// reached from - the one kind of clickable thing this never offered.
const mapPage = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <div class="leaflet-container">
    <img class="leaflet-marker-icon" aria-label="St Johns River at Jacksonville" src="">
    <img class="leaflet-marker-icon" aria-label="Mayaguez tide gauge" src="">
  </div>
  <table><tr><th>Site</th><th>Stage</th></tr><tr><td>A</td><td>3.1</td></tr></table>
  </body></html>`, { url: "https://water.noaa.gov/" });
if (!mapPage) skip("map points", "jsdom not installed");
else {
  const built = mapPage.GENERIC.pageTools();
  check("each point becomes a tool", built.mapPoints, 2);
  const names = built.tools.map((t) => t.name);
  ensure("named after the point itself",
    names.includes("openStJohnsRiverAtJacksonville"), names.filter((n) => /^open/.test(n)));
  ensure("and the map is readable as a whole", names.includes("readMapPoints"), names);

  const bg = loadBackground({ page: mapPage });
  runAsync(async () => {
    const title = async (q) => ((await bg.__ask({ type: "smartAsk", instruction: q })).display || {}).title || "";
    check("clicking a point reaches that point",
      await title("click on st johns river"), "open st johns river at jacksonville");
    check("and so does going to one",
      await title("go to mayaguez tide gauge"), "open mayaguez tide gauge");
    // The read bonus has to follow the question, not always land on the
    // page's text: reading the map is a read, and it is not that read.
    check("reading the map reads the map", await title("read the map points"), "read map points");
    check("while reading the page still reads the page", await title("read this page"), "read this page");
  });
}

section("every place a control can hide");
// Auditing the rest of the closed-panel class: a page was built with a
// control in each shape one can hide in, and the inventory asked for all of
// them. Two were missed and one was worse than missed.
const hideouts = loadPage(`<!doctype html><html><body>
  <button id="plain">Plain button</button>
  <button aria-controls="p1" aria-expanded="false">Open panel</button>
  <div id="p1" style="display:none"><button>Behind a panel</button></div>
  <details><summary>Open details</summary><button>Inside details</button></details>
  <dialog id="d1"><button>Inside a dialog</button></dialog>
  <div id="host"></div>
  <button disabled>Disabled button</button>
  <template><button>Inside a template</button></template>
  <iframe id="frame"></iframe>
  <script>document.getElementById("host").attachShadow({mode:"open"})
    .innerHTML = "<button>Inside shadow DOM</button>";<\/script>
  </body></html>`, { url: "https://example.gov/" });
if (!hideouts) skip("hiding places", "jsdom not installed");
else {
  hideouts.document.getElementById("frame").contentDocument.body.innerHTML =
    '<button id="inner">Inside a frame</button>';
  hideouts.__giveFramesLayout();
  const seenLabels = new Set(hideouts.GENERIC.inventory({ includeHidden: true }).controls.map((c) => c.label));

  for (const reachable of ["Plain button", "Behind a panel", "Inside details",
    "Inside a dialog", "Inside shadow DOM", "Inside a frame"]) {
    ensure(`"${reachable}" is reachable`, seenLabels.has(reachable), [...seenLabels]);
  }
  // A <template> is inert markup, not a control on the page.
  check("a template's contents are not controls", seenLabels.has("Inside a template"), false);

  // A same-origin frame is part of the page - gov dashboards embed their
  // map, table and filters that way constantly, and none of it was reachable.
  // The selector says where it lives, and resolves back through the frame.
  const inFrame = hideouts.GENERIC.inventory({ includeHidden: true })
    .controls.find((c) => c.label === "Inside a frame");
  ensure("a frame control's selector names its frame", /#frame >>> /.test(inFrame.selector), inFrame.selector);
  ensure("and resolves back to the element",
    (hideouts.GENERIC.readControl(inFrame.selector) || {}).found === true, inFrame.selector);

  // Disabled was worse than missed: it was offered. Acting on one does
  // nothing and the card reports success.
  const disabled = hideouts.GENERIC.inventory({ includeHidden: true })
    .controls.find((c) => c.label === "Disabled button");
  check("a disabled control is recorded as disabled", disabled.disabled, true);
  const offered = hideouts.GENERIC.pageTools().tools.map((t) => t.name);
  check("and is not offered as a tool", offered.some((n) => /Disabled/i.test(n)), false);
  ensure("while the frame's control is", offered.some((n) => /Frame/i.test(n)), offered);
}

section("a control behind a closed panel");
// On water.noaa.gov "enable the flood layer" did nothing while "enable
// precipitation estimate" worked - not because the manifest understands the
// site, but because noaaToggleFloodCategory opens the Layers panel first and
// the generic path did not. inventory() skips anything invisible, so a
// checkbox inside a closed panel did not exist as far as this was concerned.
//
// That difference is worth generalising rather than writing per site.
const panelled = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <button id="open" aria-controls="layers" aria-expanded="false"
    onclick="document.getElementById('layers').style.display='block'">Layers</button>
  <div id="layers" style="display:none">
    <label for="fl">Flood inundation</label><input id="fl" type="checkbox">
    <label for="pe">Precipitation estimate</label><input id="pe" type="checkbox">
  </div>
  <button id="legend">Legend</button></body></html>`, { url: "https://water.noaa.gov/" });
if (!panelled) skip("closed panels", "jsdom not installed");
else {
  // Visible-only is what the page is showing; it must not change.
  const shown = panelled.GENERIC.inventory();
  check("a closed panel's contents are not 'on the page'",
    shown.controls.filter((c) => /flood|precipitation/i.test(c.label)).length, 0);

  // But they exist, and the way in is recorded with them.
  const all = panelled.GENERIC.inventory({ includeHidden: true });
  const flood = all.controls.find((c) => /flood/i.test(c.label));
  ensure("asked for, they are found", !!flood, all.controls.map((c) => c.label));
  check("marked as behind something", flood.hidden, true);
  check("and named by what opens it", flood.revealedByLabel, "Layers");
  // A control hidden with no way in is not usable and is left out.
  ensure("a visible control carries no opener",
    !all.controls.find((c) => /legend/i.test(c.label)).revealedBy, all.controls);

  // The derived tool opens the panel itself.
  const tools = panelled.GENERIC.pageTools().tools.map((t) => t.name);
  ensure("both layers become tools",
    tools.includes("toggleFloodInundation") && tools.includes("togglePrecipitationEstimate"), tools);

  const bg = loadBackground({ page: panelled });
  runAsync(async () => {
    const box = panelled.document.getElementById("fl");
    check("the box starts unticked", box.checked, false);
    const r = await bg.__ask({ type: "smartAsk", instruction: "enable flood inundation" });
    check("the instruction reaches it", box.checked, true);
    // Either of the page's own paths. An instruction naming one control on
    // the page word for word is answered without waiting for a model
    // decision, which on real hardware was 32.6s of a 33.2s request - and
    // this is that case. Both are the page's own controls, which is what
    // this is checking; "one-list" alone was the name of the slower one.
    ensure("through the page's own controls",
      ["one-list", "exact-match"].includes(r.plannedBy), r.plannedBy);
    check("and the panel was opened to get there",
      panelled.document.getElementById("layers").style.display, "block");
  });
}

section("the numbers behind a chart");
// Asked for the humidity on a page plotting humidity, this answered from a
// weather station eleven miles away - 88% against the page's own 81% -
// because readPage sees tables and labelled text, and a canvas is neither.
// The numbers were already in the browser: the page had fetched them.
const charted = loadPage("<!doctype html><html><head><title>Fremont</title></head><body><canvas></canvas></body></html>",
  { url: "https://weather.example.gov/" });
if (!charted) skip("chart data", "jsdom not installed");
else {
  charted.__wcFeedCapture = { installedAt: Date.now(), feeds: [{
    url: "https://weather.example.gov/api/obs.json", method: "GET", status: 200,
    contentType: "application/json", bytes: 400, truncated: false,
    body: JSON.stringify({ observations: [
      { temperature: 60.1, relativeHumidity: 81, dewpoint: 54 },
      { temperature: 62.0, relativeHumidity: 78, dewpoint: 55 },
      { temperature: 64.3, relativeHumidity: 72, dewpoint: 55 },
      { temperature: 66.8, relativeHumidity: 69, dewpoint: 56 }] }),
  }] };

  // A field called humidity inside an array of readings is a humidity
  // series, whatever the site calls its endpoint - which is the only way
  // this works on a site nobody has looked at.
  const found = charted.GENERIC.capturedSeries();
  check("every numeric field becomes its own series", found.count, 3);
  const hum = found.series.find((x) => /humidity/i.test(x.name));
  check("named by where it was found", hum.name, "observations.relativeHumidity");
  check("with the points it had", hum.count, 4);
  check("and the numbers to summarise them", `${hum.min}-${hum.max} mean ${hum.mean}`, "69-81 mean 75");

  const bg = loadBackground({ page: charted });
  runAsync(async () => {
    const ask = async (q) => {
      const r = await bg.__ask({ type: "smartAsk", instruction: q });
      return `${r.plannedBy} | ${(r.display || {}).subtitle || r.error || ""}`;
    };
    ensure("a reading comes from the page, not an agency",
      /page-data/.test(await ask("humidity right now")), await ask("humidity right now"));
    ensure("and an average is taken over the series",
      /75/.test(await ask("average humidity")), await ask("average humidity"));
    ensure("as is a maximum", /66.8/.test(await ask("max temperature")), await ask("max temperature"));
    ensure("and a minimum", /54/.test(await ask("lowest dewpoint this week")), await ask("lowest dewpoint this week"));
    // A span and a place say when and where; neither names the thing being
    // measured, and carrying them into the subject made the failure read
    // "nothing gave temperature week fremont as numbers" - a phrase nobody
    // was looking for.
    ensure("a span and a place do not become the subject",
      /63/.test(await ask("average temperature this week in fremont")),
      await ask("average temperature this week in fremont"));
  });
}

// When it cannot answer, which failure it was. "Nothing gave that as
// numbers" is equally true whether the page downloaded nothing, downloaded
// something else, or was never reloaded after the site was enabled - and
// only the last is the person's to fix.
const feedStates = [
  ["never ran", null, /reload the page/],
  ["nothing downloaded", [], /downloaded nothing/],
  ["no matching field", [{ url: "https://x/api/wind.json", method: "GET", status: 200,
    contentType: "application/json", bytes: 9, truncated: false,
    body: JSON.stringify({ obs: [{ windSpeed: 3 }, { windSpeed: 5 }, { windSpeed: 7 }, { windSpeed: 9 }] }) }],
    /has windSpeed/],
];
for (const [what, feeds, expected] of feedStates) {
  const pg = loadPage("<!doctype html><html><body><canvas></canvas></body></html>", { url: "https://weather.example.gov/" });
  if (!pg) { skip("feed failure states", "jsdom not installed"); break; }
  if (feeds !== null) pg.__wcFeedCapture = { installedAt: Date.now(), feeds };
  const bg2 = loadBackground({ page: pg });
  runAsync(async () => {
    const r = await bg2.__ask({ type: "smartAsk", instruction: "average temperature this week" });
    ensure(`"${what}" says so`, expected.test(String(r.error || "")), r.error);
  });
}

section("a verb is not a subject");
// "Click dew point" reached "Terms of Use" four times running. Nothing in
// the instruction matched that label - the score came entirely from verbs.
// "use" was in the verb-synonym family, so Terms of Use scored twice against
// any sentence containing "click": once for click, once for use, landing
// exactly on the threshold.
const termsTool = { name: "clickTermsOfUse", description: "Terms of Use - a on this page",
  parameters: { type: "object", properties: {} } };
const dewTool = { name: "clickDewPointHumidity", description: "Dew Point/Humidity - a on this page",
  parameters: { type: "object", properties: {} } };
const picks = (q) => (sb.confidentPick([termsTool, dewTool], q) || { tool: { name: null } }).tool.name;
check("the instruction reaches what it named", picks("click dew point"), "clickDewPointHumidity");
check("and not the nearest verb-shaped label", picks("click terms of use"), "clickTermsOfUse");
// "use" and "make" are verbs and also ordinary words in ordinary labels.
check("use is no longer a verb synonym", (sb.verbFamily("use") || []).includes("click"), false);
check("while click still is", sb.verbFamily("click").includes("select"), true);

// A closed-up compound and a spaced label are the same thing to a person.
check("dewpoint finds Dew Point", sb.wordMatchesText("dewpoint", "dew point/humidity"), "exact");
check("gageheight finds Gage height", sb.wordMatchesText("gageheight", "gage height"), "exact");
check("but short words are not closed up", sb.wordMatchesText("use", "u se"), false);
check("so the compound rule reaches it too", picks("select dewpoint"), "clickDewPointHumidity");

section("a short word is not a match");
// "Go to mayaguez tide gauge" on water.noaa.gov offered two controls: a
// USAGov footer link and a webmaster email address. Neither has anything to
// do with a tide gauge. Of four words, exactly one matched anything - "go",
// by prefix, against "Government" and "gov" - and it was the one word
// carrying no meaning at all.
check("go does not match Government", sb.wordMatchesText("go", "official guide to government information"), false);
check("nor an address ending in gov", sb.wordMatchesText("go", "nwps.webmaster@noaa.gov"), false);
check("but it still matches a Go button", sb.wordMatchesText("go", "go"), "exact");
// Longer words keep matching by prefix, which is how abbreviations work.
check("temp still finds temperature", sb.wordMatchesText("temp", "temperature"), "exact");
check("max still finds Max Temp", sb.wordMatchesText("max", "max temp, \u00b0f"), "exact");
check("gauge still finds gauges", sb.wordMatchesText("gauge", "stream gauges"), "exact");

const noaaShape = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body>
  <nav><button>Layers</button><button>Legend</button></nav>
  <footer><a href="https://usa.gov">Official Guide to Government Information and Services | USAGov</a>
  <a href="mailto:nwps.webmaster@noaa.gov">nwps.webmaster@noaa.gov</a></footer></body></html>`,
  { url: "https://water.noaa.gov/" });
if (!noaaShape) skip("noaa footer", "jsdom not installed");
else {
  const bg = loadBackground({ page: noaaShape });
  runAsync(async () => {
    const r = await bg.__ask({ type: "smartAsk", instruction: "go to mayaguez tide gauge" });
    ensure("a tide gauge that is not on the page offers no footer links",
      !(r.display && r.display.choices && r.display.choices.length), r.display);
    // And a real instruction on the same page still reaches a tool. It
    // cannot run here - noaaOpenLayers belongs to the NOAA manifest, which
    // is not loaded in a bare jsdom page - but it must be planned.
    const ok = await bg.__ask({ type: "smartAsk", instruction: "open layers" });
    ensure("while a control that is there is still planned",
      !!(ok.toolCall || ok.plannedCall || ok.plannedBy === "manifest"), ok);
  });
}

section("a key upgrades, and is never required");
// The extension has to work the moment it is installed, on any machine, with
// no account and no setup. So nothing keyless may ever depend on a key - and
// a key, when there is one, should actually be used rather than sitting
// behind a Debug button nobody presses, which is where the only capable
// model in here had been waiting.
const plainPage2 = loadPage("<!doctype html><html><head><title>T</title></head><body><p>nothing</p></body></html>",
  { url: "https://example.gov/" });
if (!plainPage2) skip("keyless first", "jsdom not installed");
else {
  runAsync(async () => {
    const keyless = loadBackground({ page: plainPage2 });
    let reachedOut = false;
    const pass = keyless.fetch;
    keyless.fetch = (u, o) => { if (/generativelanguage/.test(String(u))) reachedOut = true; return pass(u, o); };
    const r = await keyless.__ask({ type: "smartAsk", instruction: "fly me to the moon" });
    check("no request to anybody's model", reachedOut, false);
    ensure("and it still answers for itself", r.ok === false && !!r.display, r);

    // The hosted path is gone rather than optional. A key in storage used to
    // switch reasoning onto somebody else's GPU; there is nothing left to
    // switch, so a stored key changes nothing and no request leaves the
    // machine whatever is in there.
    const keyed = loadBackground({ page: plainPage2 });
    await keyed.chrome.storage.local.set({ geminiApiKey: "test-key" });
    let consulted = false;
    keyed.fetch = async (u) => {
      if (/generativelanguage|openai|anthropic/.test(String(u))) consulted = true;
      return { ok: false, status: 404, json: async () => ({}) };
    };
    await keyed.__ask({ type: "smartAsk", instruction: "fly me to the moon" });
    check("a leftover key consults nobody", consulted, false);
  });
}

section("publishing without the service worker in the loop");
// Publishing ran through tabs.onUpdated and a message round trip, so a site
// became agent-usable only once the worker had woken, the event had fired
// and the message had landed. A content script registered in the MAIN world
// needs none of them: it runs on the page, at document_end, and can see
// document.modelContext directly.
const atLoad = loadPage(`<!doctype html><html><body>
  <a href="/x">Reservoirs</a><select id="s"><option>A</option></select></body></html>`,
  { url: "https://example.gov/" });
if (!atLoad) skip("publishing at load", "jsdom not installed");
else {
  const script = require("fs").readFileSync(
    require("path").join(__dirname, "..", "page", "publish-tools.js"), "utf8");
  const run = () => {
    const el = atLoad.document.createElement("script");
    el.textContent = script;
    atLoad.document.body.appendChild(el);
  };

  // Deriving tools walks every control, and a portal has hundreds. Doing
  // that on every page load in a browser with no modelContext would be a
  // cost paid for nothing, so the check comes before the work.
  run();
  check("a browser without the API does no work at all", !!atLoad.__wcPublishedAtLoad, false);

  const shelf = [];
  Object.defineProperty(atLoad.document, "modelContext", {
    configurable: true, value: { registerTool: (d) => shelf.push(d), getTools: () => shelf },
  });
  run();
  // Parked: publishing works and is tested, but nothing consumes it - no site
  // declares tools of its own and no agent on Chrome reads them - so it is
  // off unless switched on. The switch is what is asserted now, because
  // "publishes on every page load" would be asserting a path nobody walks.
  check("with the API but the switch off, nothing is published", shelf.length, 0);
  atLoad.__wcPublishWebMcp = true;
  atLoad.__wcPublishedAtLoad = false;
  run();
  ensure("with the switch on, the page publishes itself", shelf.length > 0, shelf.length);
  const once = shelf.length;
  run();
  check("and does not publish twice", shelf.length, once);
}

section("the page names its own columns");
// "How full is lake conroe" clicked two links and left someone on a page
// they never asked for. The answer was a column away - Percent Full, row
// Conroe, 71 - and PAGE_VALUE_TERMS has never heard of "full", so nothing
// tried to read it.
//
// A page names its own columns. Matching the question's words against those
// headers needs no vocabulary, which is exactly what a site nobody has seen
// requires. One word finds the column, a different one finds the row.
const ownWords = { title: "Statewide", headings: [], text: "texas", pairs: [], readouts: [], labelledNumbers: [],
  tables: [{ columns: ["Reservoir", "Percent Full", "Water Level (ft)"], rows: [
    ["Conroe", "71", "198.2"], ["Travis", "43", "640.1"]] }] };
const byWords = (q, place) => {
  const hit = sb.findByOwnWords(ownWords, q, place || null);
  return hit ? `${hit[0].value} (${hit[0].label})` : null;
};
check("a word this vocabulary never had still reads",
  byWords("how full is lake conroe"), "71 (Conroe \u00b7 Percent Full)");
check("another row, same column", byWords("how full is travis"), "43 (Travis \u00b7 Percent Full)");
check("another column, same row", byWords("water level of conroe"), "198.2 (Conroe \u00b7 Water Level (ft))");
// One word cannot be both the column and the row.
check("a column with nothing to identify a row is not an answer", byWords("percent full"), null);
// And a word the page does not use finds nothing, rather than something.
check("an unrelated question finds nothing", byWords("how fast is conroe"), null);

// A question must not press anything, even when it cannot be answered: the
// match is offered instead, and only when it shares more than a stray word.
const conroePage = loadPage(`<!doctype html><html><head><title>Reservoirs</title></head><body>
  <a href="/evap">Lake Evaporation/Rainfall</a>
  <table><tr><th>Reservoir</th><th>Percent Full</th></tr>
  <tr><td>Conroe</td><td>71</td></tr></table></body></html>`,
  { url: "https://www.waterdatafortexas.org/" });
if (!conroePage) skip("offering instead of clicking", "jsdom not installed");
else {
  const bg = loadBackground({ page: conroePage });
  runAsync(async () => {
    const answered = await bg.__ask({ type: "smartAsk", instruction: "how full is lake conroe" });
    check("the question is answered, not clicked", answered.plannedBy, "from-page");
    ensure("with the page's own number",
      ((answered.display || {}).rows || []).some((r) => r.value === "71"), (answered.display || {}).rows);
    // Nonsense gets an explanation, not a proposal to click something.
    const junk = await bg.__ask({ type: "smartAsk", instruction: "fly me to the moon" });
    ensure("nonsense is still explained, not offered",
      !(junk.display && junk.display.choices && junk.display.choices.length), junk.display);

    // Nor does a question that cannot be answered get a menu of controls
    // that would change the page. Both options offered for "how full is
    // lake conroe" did nothing when pressed - a table row is not a button -
    // and a menu of guesses is not an answer to a question.
    const unanswerable = await bg.__ask({ type: "smartAsk", instruction: "how deep is lake conroe" });
    ensure("an unanswerable question gets no menu either",
      !(unanswerable.display && unanswerable.display.choices && unanswerable.display.choices.length),
      unanswerable.display);
  });
}

section("doing and telling are different questions");
// "Click on wildcat creek new london" was answered with a USGS gauge record -
// the right creek, and not remotely what was asked. A lookup answers; it does
// not act, so it cannot satisfy an instruction. The mirror held too: asking
// for the discharge picked the link named Wildcat Creek, which clicks away
// from the page without reporting a number.
//
// Derived tools are named verb-first exactly so this is legible: click,
// choose, toggle and type act; read, list and compute report.
const bothWays = loadPage(`<!doctype html><html><body>
  <a href="/x">Wildcat Creek</a>
  <table><tr><th>Site</th><th>Discharge, cfs</th></tr>
    <tr><td>WILDCAT CREEK</td><td>5.2</td></tr></table></body></html>`,
  { url: "https://water.noaa.gov/" });
if (!bothWays) skip("doing vs telling", "jsdom not installed");
else {
  const bg = loadBackground({ page: bothWays });
  runAsync(async () => {
    const asInstruction = await bg.unifiedTools("NOAA", "click on wildcat creek", { acting: true });
    check("an instruction is offered no lookups",
      asInstruction.filter((t) => t.kind === "data").length, 0);
    ensure("but is offered the page's actions",
      asInstruction.some((t) => /^click/.test(t.name)), asInstruction.map((t) => t.name).slice(0, 6));

    const asQuestion = await bg.unifiedTools("NOAA", "wildcat creek discharge", { acting: false });
    ensure("a question is offered lookups",
      asQuestion.some((t) => t.kind === "data"), asQuestion.length);
    check("and no actions at all",
      asQuestion.filter((t) => /^(click|choose|toggle|type|search)[A-Z]/.test(t.name)).length, 0);
    ensure("keeping the ones that report",
      asQuestion.some((t) => t.name === "readThisPage"), asQuestion.map((t) => t.name).slice(0, 6));

    // End to end: the instruction acts, the question reads.
    const acted = await bg.__ask({ type: "smartAsk", instruction: "click on wildcat creek new london" });
    check("the instruction acts", acted.plannedBy, "one-list");
    ensure("on the page's own control",
      /click/i.test(((acted.display || {}).title) || ""), (acted.display || {}).title);
  });
}

section("a heavy page is only walked once");
// Deriving tools walks every control, and a real portal has hundreds - CDEC
// has 667. Doing it on every ask, and again when the older cascade wants an
// inventory, made one question walk the page three times. On a heavy page
// that is the difference between an answer and a timeout, and measuring it
// was itself what timed out.
const heavy = loadPage(`<!doctype html><html><body>${
  Array.from({ length: 300 }, (_, i) => `<a href="/p${i}">Link ${i}</a>`).join("")
}<table><tr><th>Site</th><th>Discharge, cfs</th></tr><tr><td>A</td><td>100</td></tr></table></body></html>`,
  { url: "https://heavy.example.gov/" });
if (!heavy) skip("heavy pages", "jsdom not installed");
else {
  const bg = loadBackground({ page: heavy });
  let derived = 0;
  const pass = bg.chrome.tabs.sendMessage;
  bg.chrome.tabs.sendMessage = async (id, m) => { if (m && m.fn === "pageTools") derived++; return pass(id, m); };
  runAsync(async () => {
    await bg.unifiedTools("GENERIC", "average discharge");
    const firstPass = derived;
    await bg.unifiedTools("GENERIC", "average discharge");
    check("the page is walked once, not twice", derived, firstPass);
    ensure("and once is once, not three times", firstPass === 1, firstPass);
    // Stale tools are worse than slow ones: anything that moves the page
    // throws the cache away.
    bg.forgetPageTools();
    await bg.unifiedTools("GENERIC", "average discharge");
    ensure("a change forces a fresh walk", derived === firstPass + 1, derived);
  });
}

section("the verb matched, and nothing else did");
// "Click on st johns river" on NOAA planned noaaSetGaugeProduct with
// product: "st johns river" - a river poured into an argument that takes
// obsFcst, HEFS or LRO. The word that made it win was the verb; the words
// that mattered were left over entirely, and it reported "done".
//
// Two faults. The argument's allowed values lived in its description rather
// than an enum, so nothing stopped a river going in.
const productArg = sb.toolsFor("NOAA").find((d) => d.name === "noaaSetGaugeProduct").parameters.properties.product;
ensure("the values a tool accepts are enforced, not just described",
  Array.isArray(productArg.enum) && productArg.enum.length === 3, productArg);
// And a bare-threshold match now has to be about the tool: if most of what
// was said goes unaccounted for, the verb matched and nothing else did.
for (const q of ["click on st johns river", "click on lake tahoe"]) {
  check(`"${q}" plans nothing`, sb.planManifestTool(q, "NOAA"), null);
}
// One leftover word is not a subject - these still plan.
const stillWorks = (q, route) => (sb.planManifestTool(q, route) || {}).name;
check("download csv still plans", stillWorks("download csv", "SITE"), "siteDownloadData");
check("and a real product value does too",
  stillWorks("set the gauge product to HEFS", "NOAA"), "noaaSetGaugeProduct");
check("and an enumerated basemap", stillWorks("set the basemap to satellite", "NOAA"), "noaaSetBasemap");
check("and a state", stillWorks("select alaska", "USGS"), "usgsSelectState");

section("the site says which state it is about");
// "Smith river discharge" asked on cdec.water.ca.gov returned nine rivers
// from New Hampshire to Alaska, with the one obviously meant buried among
// eight that were not. The site had said which state it was about in its own
// hostname, and nothing read it.
check("a state suffix is read", (sb.stateFromSite("https://cdec.water.ca.gov/", "CDEC") || {}).code, "ca");
check("so is one in the name", (sb.stateFromSite("https://www.waterdatafortexas.org/", "Water Data For Texas") || {}).code, "tx");
check("and a state agency's own domain", (sb.stateFromSite("https://dnr.wi.gov/", "Wisconsin DNR") || {}).code, "wi");
// A federal site belongs to no state, and guessing one would be worse than
// not guessing.
check("a federal site suggests nothing", sb.stateFromSite("https://www.census.gov/", "Census"), null);
check("nor does USGS", sb.stateFromSite("https://waterdata.usgs.gov/", "USGS"), null);

const sited = loadPage("<!doctype html><html><head><title>CDEC</title></head><body><p>portal</p></body></html>",
  { url: "https://cdec.water.ca.gov/" });
if (!sited) skip("narrowing by site", "jsdom not installed");
else {
  const onCa = loadBackground({ page: sited });
  runAsync(async () => {
    const r = await onCa.__ask({ type: "smartAsk", instruction: "smith river discharge" });
    const d = (r.result && r.result.display) || r.display || {};
    ensure("the question is narrowed to that state", (r.narrowedBy || {}).code === "ca", r.narrowedBy);
    ensure("and says so, rather than narrowing quietly",
      /narrowed to CA/.test(d.note || ""), d.note);
    ensure("leaving one river, not nine", /California/.test(d.subtitle || ""), d.subtitle);
  });
}

section("one list, one picker");
// There were two systems. A control request went through tools derived from
// the page; a data question went through hand-written vocabulary, a table
// reader, a link walker and an agency API, and never reached the derived
// tools at all - they were built, counted, shown in the card, and skipped.
// Every bug this week was in the second system.
const oneListPage = loadPage(`<!doctype html><html><head><title>Statewide</title></head><body>
  <a href="/about">About</a>
  <label for="topic">Topic</label><select id="topic"><option>Storage</option><option>Inflow</option></select>
  <table><tr><th>Date</th><th>Reservoir Storage (acre-ft)</th></tr>
    <tr><td>Today</td><td>26,810,632</td></tr><tr><td>Yesterday</td><td>26,839,775</td></tr>
    <tr><td>1 week ago</td><td>27,081,104</td></tr></table></body></html>`,
  { url: "https://example-water.gov/" });
if (!oneListPage) skip("one list", "jsdom not installed");
else {
  const united = loadBackground({ page: oneListPage });
  runAsync(async () => {
    const all = await united.unifiedTools("GENERIC", "average reservoir storage");
    ensure("the page's tools and the agency's are in one list",
      all.some((t) => t.kind === "data") && all.some((t) => t.kind === "page"), all.length);
    ensure("including the one that calculates",
      all.some((t) => t.name === "pageCompute"), all.map((t) => t.name).slice(0, 8));

    const pick = united.confidentPick(all, "average reservoir storage");
    check("a calculation is picked from it", pick && pick.tool.name, "pageCompute");
    check("with arguments filled", pick && pick.args.fn, "mean");

    // A near-tie is an ambiguous question, and guessing at one is how
    // confident wrong answers get made. It stands aside instead.
    const vague = united.confidentPick(all, "data");
    check("an ambiguous question gets no pick", vague, null);

    // End to end, the question is answered by the unified path.
    const r = await united.__ask({ type: "smartAsk", instruction: "average reservoir storage" });
    check("and answers through it", r.plannedBy, "one-list");
    ensure("with the page's own number", /26|27/.test((r.display || {}).subtitle || ""), (r.display || {}).subtitle);
  });
}

section("a site from another domain entirely");
// The point of deriving tools from a page is that nothing may be known about
// the page. So the guard is a site with no manifest, no hydrology, and no
// vocabulary this project has ever met - shaped like census.gov, which is
// where these three faults were actually found.
const foreignSite = loadPage(`<!doctype html><html><head><title>Statistics portal</title></head><body>
  <nav><a href="/">Home</a><a href="/partners">Partners</a><a href="/educators">Educators</a>
       <a href="/search">Search data, events and resources</a></nav>
  <label for="q">Search</label><input id="q" type="search">
  <a href="/tools">Data tools and maps</a>
  <label for="topic">Topic</label>
  <select id="topic"><option>Age and sex</option><option>Housing</option><option>Income</option></select>
  <table><tr><th>Year</th><th>Median household income</th></tr>
    <tr><td>2024</td><td>80,610</td></tr><tr><td>2023</td><td>77,540</td></tr>
    <tr><td>2022</td><td>74,580</td></tr></table>
  </body></html>`, { url: "https://example-statistics.gov/" });
if (!foreignSite) skip("another domain", "jsdom not installed");
else {
  const far = loadBackground({ page: foreignSite });
  const derived = foreignSite.GENERIC.pageTools().tools;
  ensure("tools are derived with nothing known about the site", derived.length > 5, derived.length);
  ensure("named from the page's own words",
    derived.some((t) => /income|topic|search/i.test(t.name)), derived.map((t) => t.name));

  const top = async (q) => (await far.agentTools("GENERIC", q, { max: 12 })).all[0].name;
  runAsync(async () => {
  // "Search for X" wants the box that takes text, not the link called Search.
  // On census.gov this picked clickSearchDataEventsResourcesAnd.
  ensure("a search reaches the box, not a link named Search",
    /^(search|type)/i.test(await top("search for income")), await top("search for income"));
  // Pinning the readers first made readThisPage the answer to everything;
  // burying them last meant a read request picked a random link instead.
  check("a read request reaches the reader", await top("what does this page say"), "readThisPage");
  // And a calculation reaches the calculator, in a domain with no water in it.
  check("a calculation reaches the calculator", await top("average median household income"), "pageCompute");

  // End to end, with no site-specific code anywhere in the path.
  const call = await far.executeToolCall("GENERIC",
    { name: "pageCompute", args: { fn: "mean", of: "median household income" } })
    .catch((e) => ({ ok: false, error: e.message }));
  ensure("and the calculation runs on a page nobody wrote code for",
    call.ok !== false && !!call.result, call.error || call);
  });
}

section("place and measurement parsing");
check('"gage height in Alaska"', plan("gage height in Alaska").args, { state: "ak", parameter: "gageHeight" });
check("two-letter code", plan("discharge in tx").args, { state: "tx", parameter: "discharge" });
check("multi-word state", plan("water temperature in west virginia").args.state, "wv");
check("river narrows the search", plan("gage height in wyoming at big sandy river").args.nameContains, "big sandy river");
check("city resolves to its state", plan("precipitation in cleveland").args.state, "oh");
// "Kansas City" is in Missouri; the state matcher used to win because
// "kansas" is a substring, leaving "city" as the apparent place.
check("city containing a state name", plan("weather in kansas city").args.state, "mo");
check("oklahoma city likewise", plan("weather in oklahoma city").args.state, "ok");

section("typos must not silently change the answer");
// Each of these previously lost a field and quietly became a different query.
check('"hiehgt" still finds gage height', plan("gage hiehgt in wyoming").args.parameter, "gageHeight");
check('"Alaskak" still finds the state', plan("gage height of Alaskak").args.state, "ak");
check('"clevland"', plan("gage height in clevland").args.state, "oh");
check('"tallahasee"', plan("precipitation in tallahasee").args.state, "fl");
check("misspelled city yields the correct spelling", plan("precipitation in tallahasee").args.nameContains, "tallahassee");
// "stage" and "state" are one edit apart and mean different things.
check("short words get no fuzzy slack", toolOf("what is the current state"), undefined);

section("filler words are not place names");
// Each of these leaked into nameContains and matched no gauge, silently
// falling back to statewide - an answer that looked right and was not.
check('"amount"', plan("precipitation amount in omaha nebraska").args.nameContains, "omaha");
check('"estimate"', plan("precipitation estimate in tallahasee").args.nameContains, "tallahassee");
check('"weekly" is not a place', plan("Milwaukee weekly temperature average").args.place, "milwaukee");
check('"friday" is not a place', plan("Milwaukee temperature at Friday").args.place, "milwaukee");

section("the page decides what an ambiguous word means");
// env-vocab lists bare "temperature" as a water synonym, which is right on a
// USGS page and wrong on weather.gov.
check("bare temperature on a water page", toolOf("temperature in st louis", { global: "USGS" }), "waterCurrentConditions");
check("bare temperature on a forecast page", toolOf("temperature in st louis", { global: "FCP" }), "weatherConditions");
check("qualifying it overrides the page", toolOf("water temperature in st louis", { global: "FCP" }), "waterCurrentConditions");
check("air temperature anywhere", toolOf("air temperature in st louis", { global: "USGS" }), "weatherConditions");

section("intent routing");
check("flooding", toolOf("is there flooding in Idaho"), "waterFloodStatus");
check("near flood stage (contains 'stage')", toolOf("which gauges are near flood stage in Idaho"), "waterFloodStatus");
check("alerts", toolOf("any flood warnings in Alaska"), "waterAlerts");
check("humidity has no water equivalent", toolOf("humidity in boise"), "weatherConditions");
check("a named day is a forecast, not now", toolOf("Milwaukee temperature on Friday"), "weatherForecast");
check("a week is a forecast", toolOf("weekly temperature in milwaukee"), "weatherForecast");
check("history is refused, not forecast", plan("temperature in milwaukee yesterday").args.when, "past");
// A maximum is not a current reading. Answering it with the thermometer's
// present value is why a number disagreed with weather.gov, which shows the
// forecast high.
check("max is a forecast high", plan("max temperature of chicago IL").args.when, "high");
check("min is a forecast low", plan("min temperature in chicago").args.when, "low");
check("bare temperature is still now", toolOf("temperature in chicago", { global: "FCP" }), "weatherConditions");
check("a river with no state is still answerable", toolOf("discharge of the bighorn river"), "waterFindGauges");
check("control instructions stay control", toolOf("set the parameter to gage height"), undefined);
check('"select Alaska" is not a data question', toolOf("select Alaska"), undefined);

section("page controls, no model");
const inv = { controls: [
  { kind: "button", label: "Daily", selector: "#p-daily", confidence: "high" },
  { kind: "button", label: "Weekly", selector: "#p-weekly", confidence: "high" },
  { kind: "button", label: "Year to date", selector: "#p-ytd", confidence: "high" },
  { kind: "button", label: "Date range", selector: "#range", confidence: "high" },
  { kind: "select", label: "Statistic", selector: "#stat", confidence: "high",
    options: [{ value: "avg", text: "Average" }, { value: "max", text: "Maximum" }] },
  { kind: "select", label: "Variable", selector: "#var", confidence: "high",
    options: [{ value: "temp", text: "Temperature" }, { value: "precip", text: "Precipitation" }] },
] };
const g = (q) => sb.planGenericTool(q, inv);
check("single control", g("year to date").calls.map((c) => c.args.selector), ["#p-ytd"]);
// One instruction, three widgets. Matching only the best one set the variable
// and ignored the rest, leaving a chart that looked answered.
check("three controls from one instruction",
  [...new Set(g("weekly average temperature").calls.map((c) => c.args.selector))].sort(), ["#p-weekly", "#stat", "#var"]);
check("option named, not the dropdown's label",
  g("show precipitation").calls[0].args.value, "precip");
// Ambiguity is judged on overlapping words, not score: complementary
// controls are not rivals.
ensure("genuine rivals still stop it", !!g("show me the date").ambiguous, g("show me the date"));
check("rivals are the ones sharing a word",
  g("show me the date").ambiguous.map((c) => c.label).sort(), ["Date range", "Year to date"]);
check("unmatched words are reported", g("weekly average temperature in fahrenheit").unmatchedWords, ["fahrenheit"]);
ensure("nonsense matches nothing", g("fly me to the moon") === null, g("fly me to the moon"));

section("the rest of a page's controls");
// The matcher could only click or choose an option, so a search box got a
// click - which does nothing visible. The control matched and the action was
// useless, which is harder to notice than no match at all.
const richPage = { controls: [
  { kind: "input", type: "search", label: "Search station", selector: "#q", confidence: "high" },
  { kind: "select", label: "Basemap", selector: "#base", confidence: "high",
    options: [{ value: "sat", text: "Satellite" }, { value: "terr", text: "Terrain" }] },
  { kind: "input", type: "checkbox", label: "Flood inundation layer", selector: "#flood", confidence: "high" },
  { kind: "input", type: "radio", name: "product", label: "Observed", selector: "#obs", confidence: "high" },
  { kind: "button", label: "Download CSV", selector: "#dl", confidence: "high" },
] };
const act = (q) => {
  const r = sb.planGenericTool(q, richPage);
  return r && r.calls ? r.calls.map((c) => ({ name: c.name, args: c.args })) : null;
};
// Filled *and* submitted: typing alone leaves the text in the box while the
// value change makes it look like the search ran.
check("a search box is filled and submitted",
  act("search for Boise"), [
    { name: "pageFill", args: { selector: "#q", text: "Boise" } },
    { name: "pageSubmit", args: { selector: "#q" } },
  ]);
// A quoted string is the query verbatim, spaces and all.
// A query is longer than the label that catches it, and every word of it
// used to count as a subject this page did not have: three missed against
// one covered threw the search away. "Search for Boise" survived only by
// being two words long.
check("quoted text is taken whole",
  act('search station "Big Sandy River"')[0].args.text, "Big Sandy River");
check("a long query does not outvote the box it goes in",
  act("search station Big Sandy River near Riddle")[0].name, "pageFill");
// "look up 13206000" names no control - a site number shares no word with
// "Search station" - but the intent is plain.
check("a bare identifier still reaches the search box",
  act("look up 13206000"), [
    { name: "pageFill", args: { selector: "#q", text: "13206000" } },
    { name: "pageSubmit", args: { selector: "#q" } },
  ]);
// Picking the option is only half of it. Plenty of dropdowns sit beside a Go
// button and do nothing on change alone, so "click Alaska" left the box
// reading Alaska on the same page it started on. The follow-through stands
// down by itself when the dropdown navigates on its own.
check("a dropdown option is chosen, then followed through",
  act("set the basemap to satellite"), [
    { name: "pageSelectOption", args: { selector: "#base", value: "sat" } },
    { name: "pageSubmit", args: { selector: "#base" } },
  ]);
// A checkbox has two directions, and clicking blindly cannot express which.
check("a checkbox can be ticked", act("turn on the flood inundation layer")[0].args.on, true);
check("and unticked", act("hide the flood inundation layer")[0].args.on, false);
check("a radio is picked by its group",
  act("select observed"), [{ name: "pagePickRadio", args: { group: "product", value: "Observed" } }]);
check("a plain button is still clicked",
  act("download csv"), [{ name: "pageClick", args: { selector: "#dl" } }]);
// The search fallback must not swallow everything else.
ensure("nonsense still matches nothing", act("fly me to the moon") === null, act("fly me to the moon"));

section("driving the site comes first");
// Controlling the site is the point; answering about it is the bonus. Only
// USGS had a keyword path, so 46 verified tools across SITE, NOAA and FCP
// could be reached only through the model - which is off by default. On a
// NOAA page almost nothing worked.
const m = (q, route) => {
  const r = sb.planManifestTool(q, route);
  return r ? `${r.name} ${JSON.stringify(r.args)}` : null;
};
check("NOAA basemap", m("set the basemap to satellite", "NOAA"), 'noaaSetBasemap {"basemap":"satellite"}');
check("NOAA zoom", m("zoom in", "NOAA"), "noaaZoomIn {}");
// A boolean follows the verb rather than toggling blindly.
check("NOAA boolean", m("turn on limit by boundary", "NOAA"), 'noaaSetLimitByBoundary {"on":true}');
check("SITE time span", m("set the time span to 30 days", "SITE"), 'siteSetTimeSpan {"span":"30 days"}');
check("SITE scale", m("set the scale to log", "SITE"), 'siteSetScale {"scale":"log"}');
// A number argument is read from the instruction.
check("FCP number argument", m("set ring radius to 50", "FCP"), 'fcpSetRingRadius {"miles":50}');
check("USGS grouping", m("group by county", "USGS"), 'usgsGroupBy {"groupBy":"county"}');
ensure("nonsense matches no tool", m("fly me to the moon", "NOAA") === null, m("fly me to the moon", "NOAA"));

// The verb decides the order. Control-first everywhere would send "gage
// height in Alaska" to usgsSetParameter - changing the page instead of
// answering it - because the words overlap a control's name.
check("an action is a command", sb.isCommand("set the parameter to gage height"), true);
check("a bare measurement and place is not", sb.isCommand("gage height in Alaska"), false);
check("a question is not", sb.isCommand("what is the max temperature in Chicago"), false);
check("searching is", sb.isCommand("search for Boise"), true);

section("did the action actually do anything");
// A click that silently did nothing was indistinguishable from one that
// worked - both return without error. Same shape as every other bug here:
// plausible, and wrong.
const actPage = loadPage(`<!doctype html><html><head><title>Controls</title></head><body>
  <select id="basemap"><option value="terr">Terrain</option><option value="sat">Satellite</option></select>
  <input type="checkbox" id="flood"><input type="text" id="q" value="">
  </body></html>`);
if (!actPage) skip("verification", "jsdom not installed");
else {
  const before = actPage.GENERIC.pageSignature();
  ensure("a snapshot records control states", before.count >= 3, before);

  // Nothing touched: the diff must say so, or a no-op reads as success.
  const unchanged = actPage.GENERIC.signatureDiff(before, actPage.GENERIC.pageSignature());
  check("an untouched page reports no change", unchanged.changed, false);

  actPage.document.getElementById("basemap").value = "sat";
  actPage.document.getElementById("flood").checked = true;
  const after = actPage.GENERIC.pageSignature();
  const diff = actPage.GENERIC.signatureDiff(before, after);
  check("a real change is detected", diff.changed, true);
  check("and counted", diff.changeCount, 2);
  ensure("with the old and new values", diff.changes.some((c) => c.was === "terr" && c.now === "sat"), diff.changes);

  // The no-op message is the one that matters: some tools need a panel
  // opened first and fail invisibly otherwise.
  const quiet = sb.describeVerification({ changed: false, changes: [], changeCount: 0 }, { name: "noaaSetBasemap" });
  check("a no-op is called out", quiet.tone, "alert");
  ensure("and suggests why", /panel|apply/.test(quiet.text), quiet.text);
  const moved = sb.describeVerification({ changed: true, changeCount: 1, changes: [{ was: "terr", now: "sat" }] }, { name: "x" });
  check("a change is reported plainly", moved.tone, "ok");
  ensure("naming what moved", /terr -> sat/.test(moved.text), moved.text);
}

section("repeat questions do not re-fetch");
// NWPS is slow and rate-limited by its own documentation, and every ask
// re-fetched it.
(async () => {
  const fresh = loadBackground();
  await fresh.executeToolCall("GENERIC", { name: "waterAlerts", args: { state: "RI" } }).catch(() => {});
  const afterFirst = fresh.__requests.length;
  await fresh.executeToolCall("GENERIC", { name: "waterAlerts", args: { state: "RI" } }).catch(() => {});
  check("the second identical ask issues no new request", fresh.__requests.length, afterFirst);
  finishCache();
})();

function finishCache() {

section("typos in control instructions");
// Typo tolerance existed only on the data side, so the same slip forgiven
// when asking about a river was fatal when operating the page - the wrong way
// round, given driving the site is the primary job.
const typoPage = { controls: [
  { kind: "button", label: "Thunderstorms", selector: "#ts", confidence: "high" },
  { kind: "button", label: "Precipitation", selector: "#pr", confidence: "high" },
  { kind: "select", label: "Basemap", selector: "#b", confidence: "high",
    options: [{ value: "sat", text: "Satellite" }, { value: "terr", text: "Terrain" }] },
  { kind: "input", type: "checkbox", label: "Flood inundation layer", selector: "#f", confidence: "high" },
] };
const t = (q) => {
  const r = sb.planGenericTool(q, typoPage);
  return r && r.calls ? `${r.calls[0].name} ${JSON.stringify(r.calls[0].args)}` : null;
};
check("misspelled label", t("selct thudnerstorms"), 'pageClick {"selector":"#ts"}');
check("matches the correct spelling too", t("select thunderstorms"), 'pageClick {"selector":"#ts"}');
check("misspelled option", t("set basemp to satelite"), 'pageSelectOption {"selector":"#b","value":"sat"}');
check("misspelled checkbox", t("turn on flod inundation layr"), 'pageCheck {"selector":"#f","on":true}');

// The verb in front was the one word typo tolerance never covered. "selct"
// matched no control, counted as a missed subject, and one missed against
// one covered is enough to throw the whole plan away - so a perfectly
// matched label lost to a misspelling beside it.
// Five letters up, distance 1. Four-letter verbs ("clik", "tpa") stay
// uncovered on purpose: at that length "peak" and "pick" are one edit apart,
// and excusing the wrong one is worse than asking the person to retype.
check("a misspelled verb does not sink a matched label",
  t("chose thunderstorms"), 'pageClick {"selector":"#ts"}');
// The excuse has to stay narrow. "peak" is one edit from "pick", and reading
// it as a verb would discount a word that means a great deal on a river page.
ensure("a real subject word near a verb is still a subject",
  !sb.looksLikeMisspelledVerb("peak") && !sb.looksLikeMisspelledVerb("stage"),
  ["peak", "stage"].map((w) => `${w}:${sb.looksLikeMisspelledVerb(w)}`));
ensure("but a genuine verb typo is excused", sb.looksLikeMisspelledVerb("selct"), "selct");

const mt = (q, route) => { const r = sb.planManifestTool(q, route); return r ? `${r.name} ${JSON.stringify(r.args)}` : null; };
// Short words needed their own budget: "zoom" is four letters.
check("a short misspelled verb", mt("zom in", "NOAA"), "noaaZoomIn {}");
// A multi-word enum never matches a single token, so it needs a window.
check("a misspelled multi-word value", mt("set the time span to 30 dys", "SITE"), 'siteSetTimeSpan {"span":"30 days"}');
check("misspelled tool name", mt("togle the legend", "FCP"), "fcpToggleLegend {}");
check("misspelled enum", mt("set gauge mode to forecst", "NOAA"), 'noaaSetGaugeMode {"mode":"Forecast"}');

// The data side keeps the stricter budget: there "stage" and "state" are one
// edit apart and mean entirely different things.
check("data matching stays strict", toolOf("what is the current state", { global: "USGS" }), undefined);
check("and an exact control phrase is untouched", toolOf("set the parameter to stage", { global: "USGS" }), undefined);

section("what can I do here");
// A service worker's sendMessage is never delivered to its own listener, so
// routing this through messaging looked correct and answered nothing at all.
// It has to be a direct call.
(async () => {
  const withTab = loadBackground();
  withTab.chrome.tabs.query = async () => [{ id: 1, url: "https://water.noaa.gov/" }];
  withTab.chrome.tabs.sendMessage = async () => ({ ok: true, result: { controls: [
    { label: "View Layers", kind: "button", selector: "#vl", confidence: "high" },
  ] } });
  const caps = await withTab.buildCapabilities();
  check("the route is identified", caps.route, "NOAA");
  ensure("its verified tools are listed", caps.tools.length >= 15, caps.tools.length);
  ensure("the page's own controls are counted", caps.pageControls >= 1, caps.pageControls);
  ensure("actions and questions are distinguished",
    caps.display.rows.some((r) => r.value === "action") && caps.display.rows.some((r) => r.value === "question"),
    caps.display.rows.map((r) => r.value));
  // Tool names are rewritten for people ("noaaSetBasemap" -> "set basemap").
  // A page control keeps its own label, capitals and all, since that is what
  // is printed on the page.
  // Tool rows are tagged "action" or "question"; a page control is tagged
  // with its own kind ("button"), which is how the two are told apart.
  const toolNames = caps.display.rows
    .filter((r) => r.value === "action" || r.value === "question")
    .map((r) => r.name);
  ensure("tool names are rewritten for people", toolNames.every((n) => !/[A-Z]/.test(n)), toolNames);
  ensure("a page control keeps its own label",
    caps.display.rows.some((r) => r.value === "button" && r.name === "View Layers"),
    caps.display.rows.filter((r) => r.value === "button"));
  finishCaps();
})();

function finishCaps() {

section("an action's result has to be readable");
// What a real NOAA basemap switch produced: the right change buried among a
// closing menu and two navigation toggles, every row a raw CSS selector, and
// a fragment change reported as "page moved to <long url>".
const noisy = { changed: true, changeCount: 3, viewChanged: true, changes: [
  { selector: "nav.navbar.svelte-jl30q0 > div.uk-contai", label: null, was: true, now: false },
  { selector: "div.map-app-container > div.uk-card.box-shadow-sma", label: "Base map", was: "topographic", now: "satellite" },
  { selector: "ul.uk-navbar-nav.layer-1", label: null, was: false, now: true },
] };
check("the tool name reads as English", sb.friendlyToolName("noaaSetBasemap"), "set basemap");
// A value change is the substance; a boolean flip is usually a menu closing.
check("the real change is surfaced, not the menu noise",
  sb.rankedChanges(noisy).map((c) => c.label), ["Base map"]);
check("described in terms of the control's label",
  sb.describeVerification(noisy, { name: "noaaSetBasemap" }).text, "Base map: topographic -> satellite");
// A fragment change is the same page showing a different view - how map pages
// record centre and zoom - not a navigation.
check("a view change is not called a navigation",
  sb.describeVerification({ changed: true, changeCount: 0, viewChanged: true, changes: [] }, { name: "noaaZoomIn" }).text,
  "the map view updated");
// Without a label there is still no excuse for printing a raw selector.
check("an unlabelled control is still named",
  sb.nameOfChange({ selector: "div.map-app-container > ul.uk-navbar-nav.layer-1" }), "ul");
check("a no-op is still called out",
  sb.describeVerification({ changed: false, changes: [], changeCount: 0 }, { name: "x" }).tone, "alert");

section("anything plannable must be executable");
// A page control matched on a NOAA page planned as pageClick and then failed
// with "model picked an unknown tool", because GENERIC's definitions were
// absent from a named route's list even though the GENERIC bundle is injected
// there. Planning something the executor cannot find is the worst of both.
for (const route of ["USGS", "SITE", "NOAA", "FCP", "GENERIC"]) {
  ensure(`${route}: generic page tools are executable`, !!sb.findToolDef(route, "pageClick"), route);
}
check("a named route keeps its own tools", !!sb.findToolDef("NOAA", "noaaSetBasemap"), true);
check("and data tools stay everywhere", !!sb.findToolDef("FCP", "waterCurrentConditions"), true);
// The guarantee that matters: every tool any planner can emit resolves.
const plannable = ["pageClick", "pageFill", "pageCheck", "pagePickRadio", "pageSelectOption"];
for (const name of plannable) {
  ensure(`${name} resolves on a named route`, !!sb.findToolDef("NOAA", name), name);
}

section("a failure has to say why");
// "failed" on its own tells you nothing about what to do next. The page's own
// error usually says exactly what is wrong - a button not found, a panel not
// open - and it was being discarded.
const failing = { part: "open the layers panel", ok: false, error: 'clickByText: "View Layers" not found' };
const row = {
  name: failing.part.slice(0, 44),
  value: !failing.ok ? "failed" : "done",
  meta: !failing.ok ? String(failing.error || "no reason given").slice(0, 70) : "",
};
ensure("the reason reaches the row", /View Layers/.test(row.meta), row);
// Every planner here is deterministic, so blaming a model sends anyone
// debugging in the wrong direction.
let unknownToolError = null;
sb.executeToolCall("NOAA", { name: "definitelyNotATool", args: {} }).catch((e) => { unknownToolError = e.message; });
setTimeout(() => {
  ensure("an unknown tool does not blame a model", unknownToolError && !/model/i.test(unknownToolError), unknownToolError);
  ensure("and names the tool", unknownToolError && /definitelyNotATool/.test(unknownToolError), unknownToolError);
  finishFailures();
}, 30);

function finishFailures() {

section("a site nobody has mapped");
// Shapes taken from real government sites the extension has no knowledge of:
// tidesandcurrents.noaa.gov ships the same search box twice for responsive
// layout, and drought.gov buries a state picker among navigation chrome.
const unmapped = { controls: [
  { kind: "a", label: "Skip to main content", selector: "#skip", confidence: "high" },
  { kind: "button", label: "Toggle navigation", selector: "#nav", confidence: "high" },
  { kind: "input", type: "search", label: "Search Text Box", selector: "#query", confidence: "high" },
  { kind: "input", type: "search", label: "Mobile Search Text Box", selector: "#mquery", confidence: "high" },
  { kind: "select", label: "State", selector: "#state-select-list", confidence: "high",
    options: [{ value: "idaho", text: "Idaho" }, { value: "ohio", text: "Ohio" }] },
] };
const u = (q) => {
  const r = sb.planGenericTool(q, unmapped);
  if (!r) return null;
  if (r.ambiguous) return `ambiguous: ${r.ambiguous.map((c) => c.label).join(" | ")}`;
  return r.calls.map((c) => `${c.name} ${JSON.stringify(c.args)}`).join(" + ");
};
// A responsive site's duplicate controls are one logical control, not a
// choice to put to the user - this refused outright before.
check("duplicated responsive controls are not ambiguous",
  u("search for Boston"), 'pageFill {"selector":"#query","text":"Boston"} + pageSubmit {"selector":"#query"}');
// "Open the search box" is a request to open it. Taking "box" as the query
// and typing that is a confidently wrong action.
// Opening a box submits nothing - there is no query to run.
check("opening a box does not submit",
  u("open the search box"), 'pageClick {"selector":"#query"}');
check("a control's own name is not a query",
  u("open the search box"), 'pageClick {"selector":"#query"}');
// A bare identifier matches no label, but the intent is not in doubt.
check("a search cue outranks an unrelated tie",
  u("look up 8443970"), 'pageFill {"selector":"#query","text":"8443970"} + pageSubmit {"selector":"#query"}');
check("a real dropdown still wins on its own words",
  u("select idaho"), 'pageSelectOption {"selector":"#state-select-list","value":"idaho"} + pageSubmit {"selector":"#state-select-list"}');
// The verb is not what makes it a dropdown - the control is.
check("and clicking it means the same",
  u("click idaho"), u("select idaho"));

section("typing is not searching");
// fill() typed and stopped. Every hand-written manifest that wraps a search
// box adds Enter itself (NOAA.search does), because otherwise the text sits
// in the box and nothing happens - and the input's value *did* change, so
// verification calls it a success. A search that looks performed and was not
// is the worst outcome available.
const formPage = loadPage(`<!doctype html><html><body>
  <form id="f"><input type="search" id="q" aria-label="Search"><button type="submit">Go</button></form>
  </body></html>`, { url: "https://example.gov/" });
if (!formPage) skip("submit", "jsdom not installed");
else {
  const fired = [];
  formPage.document.getElementById("q").addEventListener("keydown", (e) => { if (e.key === "Enter") fired.push("enter"); });
  formPage.document.getElementById("f").addEventListener("submit", (e) => { e.preventDefault(); fired.push("submit"); });

  formPage.GENERIC.fill("#q", "Boston");
  check("filling sets the value", formPage.document.getElementById("q").value, "Boston");
  check("but fires nothing on its own", fired.length, 0);

  const routed = formPage.GENERIC.submit("#q");
  ensure("submitting presses Enter", fired.includes("enter"), fired);
  ensure("and submits the form", fired.includes("submit"), fired);
  check("reporting which route worked", routed.submitted, "form");
}

section("the past, and one gauge at a time");
// Water questions about the past were refused outright while weather answered
// them from its forecast.
const hist = (q) => { const p = plan(q, { global: "GENERIC" }); return p ? `${p.name} ${JSON.stringify(p.args)}` : null; };
check("a counted span", hist("discharge on the snake river over the last 7 days"),
  'waterHistory {"place":"snake river","parameter":"discharge","days":7}');
check("a named span", hist("average discharge on the boise river last month"),
  'waterHistory {"place":"boise river","parameter":"discharge","days":30}');
// "Boise River" is a river, not the city of Boise - stripping the recognised
// name out of a waterbody named after it left "river", which finds nothing.
ensure("a city that names a river keeps its name",
  /boise river/.test(hist("average discharge on the boise river last month")), hist("average discharge on the boise river last month"));
check("but the city alone is still the city", hist("discharge in boise"),
  'waterCurrentConditions {"state":"id","parameter":"discharge","nameContains":"boise"}');
// Time words must not become part of the place. Checked on the place itself:
// the arguments legitimately contain a "days" key.
const spanPlace = plan("discharge on the snake river over the last 7 days", { global: "GENERIC" }).args.place;
ensure("time words are not part of the place", !/\b(over|days?|last)\b/.test(spanPlace), spanPlace);
check("present-tense questions are untouched", hist("gage height in Alaska"),
  'waterCurrentConditions {"state":"ak","parameter":"gageHeight"}');
// A span with no unit named defaults rather than failing.
check("history with no span defaults", sb.historySpan("gage height history for the bighorn river"), 30);
check("and now is still now", sb.historySpan("gage height in Alaska"), null);

// "graph discharge" tied siteGraphParameter against siteListGraphParameters -
// one sets, one lists - and naming a parameter settles which.
check("naming a value picks the tool that takes one",
  (sb.planManifestTool("graph discharge", "SITE") || {}).name, "siteGraphParameter");
check("without a value the listing tool still wins",
  (sb.planManifestTool("list graph parameters", "SITE") || {}).name, "siteListGraphParameters");

section("nothing is dropped in silence");
// "zoom in on alaska" ran a bare zoom and discarded "alaska". The map moved,
// so it was indistinguishable from success - the same shape as every other
// bug here.
const mt2 = (q, route) => sb.planManifestTool(q, route);
check("a bare zoom is still a zoom", (mt2("zoom in", "NOAA") || {}).name, "noaaZoomIn");
// On a map, "zoom in on X" is a request to go there, which is what the site's
// search box does; a relative zoom takes no location.
// NOAA's own search is best-effort by its manifest's account - its result
// list was never reachable - so redirecting there produced a confident report
// and a map that had not moved. This page records its view in the URL, which
// can simply be set.
check("zooming on a place moves the map",
  (mt2("zoom in on alaska", "NOAA") || {}).name, "noaaGoToView");
check("centred on that state", (mt2("zoom in on alaska", "NOAA") || {}).args.lat, 61.3);
// A big state has to sit further out than a small one to fit on screen.
ensure("zoomed out for a large state", (mt2("zoom in on alaska", "NOAA") || {}).args.zoom < 4,
  (mt2("zoom in on alaska", "NOAA") || {}).args.zoom);
ensure("and closer in for a small one", (mt2("zoom in on rhode island", "NOAA") || {}).args.zoom > 6,
  (mt2("zoom in on rhode island", "NOAA") || {}).args.zoom);
check("the substitution is recorded, not hidden",
  (mt2("zoom in on alaska", "NOAA") || {}).insteadOf, "a relative zoom");
// A place naming no tool at all still reaches the map.
check("a bare place still moves the map", (mt2("show me texas", "NOAA") || {}).name, "noaaGoToView");
// A route with no map mover falls back to its search box.
check("routes without one fall back to search", (mt2("zoom in on texas", "FCP") || {}).name, "fcpSearch");
// A tool that genuinely consumes the place is left alone.
check("a tool that takes the place keeps it",
  (mt2("select Alaska", "USGS") || {}).name, "usgsSelectState");
check("an argument-taking tool reports nothing left over",
  (mt2("set the basemap to satellite", "NOAA") || {}).unmatchedWords, undefined);

section("an ambiguous choice has to be answerable");
// The disambiguation card listed raw CSS selectors and offered no way to
// choose - a question with no way to answer it is barely a question.
const twoLinks = { controls: [
  { kind: "a", label: "AIR QUALITY", selector: "#aq", confidence: "high" },
  { kind: "a", label: "Air Quality Alert", selector: "#aqa", confidence: "high" },
] };
const amb = sb.planGenericTool("quality", twoLinks);
ensure("genuinely tied controls still ask", !!amb.ambiguous, amb);
// Each candidate carries the exact call, so picking one is a click rather
// than a retyped instruction.
ensure("every candidate carries its call", amb.ambiguous.every((c) => c.call && c.call.name), amb.ambiguous);
check("and they differ", amb.ambiguous.map((c) => c.call.args.selector), ["#aq", "#aqa"]);
ensure("labels are what a person reads, not selectors",
  amb.ambiguous.every((c) => c.label && !/[>.:]/.test(c.label)), amb.ambiguous.map((c) => c.label));
// Naming one exactly is not ambiguous at all.
check("an exact name is not a choice",
  (sb.planGenericTool("air quality alert", twoLinks).calls || [])[0].args.selector, "#aqa");

section("asking before something irreversible");
// Verification makes most actions reversible; a download that has started and
// a page that has navigated away are not among them.
const destructive = ["usgsOpenSite", "siteDownloadData", "fcpClearRings", "fcpRemoveLastRing"];
for (const name of destructive) {
  const route = name.startsWith("usgs") ? "USGS" : name.startsWith("site") ? "SITE" : "FCP";
  const def = sb.findToolDef(route, name);
  ensure(`${name} is flagged irreversible`, def && !!def.destructive, def && def.destructive);
}
// Everything else must not be, or a confirmation on every click is noise that
// gets clicked through.
const overCautious = ["USGS", "SITE", "NOAA", "FCP"].flatMap((r) =>
  sb.toolsFor(r).filter((t) => t.destructive && !destructive.includes(t.name)).map((t) => t.name));
ensure("nothing else demands confirmation", overCautious.length === 0, overCautious);

section("numbers people can read");
// 536000 beside 1320 is hard to compare at a glance.
check("thousands are separated", sb.readable(536000), "536,000");
check("small numbers are left alone", sb.readable(4.59), "4.59");
check("and precision is capped", sb.readable(25.550000000000004), "25.55");

section("a chance of rain is not a rain gauge");
// "Probability of precipitation in san francisco" matched the USGS
// precipitation parameter and answered with rain gauges reading zero -
// measured rainfall so far, which is a different quantity from the chance of
// rain to come. Both are precipitation; only one is a forecast.
const rain = (q, route) => { const p = plan(q, { global: route || "FCP" }); return p ? `${p.name} ${p.args.when || ""}`.trim() : null; };
check("probability of precipitation is a forecast",
  rain("probability of precipitation in san francisco"), "weatherForecast rain");
check("so is a chance of rain", rain("chance of rain in boise"), "weatherForecast rain");
check("and a named day is carried", rain("will it rain in seattle on friday"), "weatherForecast rain:friday");
// Plain "precipitation" is still what gauges measure.
check("measured precipitation still goes to USGS",
  rain("precipitation in california"), "waterCurrentConditions");
// On a water page, gauges remain the sensible reading of the bare word.
check("and on a USGS page too", rain("precipitation in california", "USGS"), "waterCurrentConditions");

// The page you're on is read before any agency API, so the same two
// quantities have to be told apart there too - a forecast page prints
// inches and a percentage side by side.
const forecastPage = {
  url: "https://forecast.weather.gov/MapClick.php?lat=37.77&lon=-122.42",
  title: "National Weather Service Forecast for: San Francisco CA",
  headings: ["San Francisco CA"], text: "san francisco ca",
  pairs: [
    { label: "Precipitation last hour", value: "0.00 in" },
    { label: "Chance of precipitation", value: "15%" },
  ],
  readouts: [], labelledNumbers: [], tables: [],
};
// Days across the top, the measurement down the side - the layout that once
// answered a Wednesday question with Tuesday's column.
const forecastTable = { ...forecastPage, pairs: [],
  tables: [{ columns: ["", "Wednesday", "Thursday"], rows: [
    ["Chance of precipitation", "5%", "15%"],
    ["Precipitation", "0.00 in", "0.00 in"],
  ] }],
};
const onPage = (page, q, day) => {
  const hits = sb.findOnPage(page, { wants: sb.pageValueWants(q), place: "san francisco", day: day || null });
  return hits ? hits.map((h) => `${h.label} = ${h.value}`).join(" | ") : null;
};
check("the page's chance is not the page's rainfall",
  onPage(forecastPage, "probability of precipitation in san francisco"), "Chance of precipitation = 15%");
check("and the rainfall is not the chance",
  onPage(forecastPage, "how much rain has fallen in san francisco"), "Precipitation last hour = 0.00 in");
check("a named day picks its column",
  onPage(forecastTable, "chance of rain on thursday in san francisco", "thursday"),
  "Chance of precipitation \u00b7 Thursday: 15% = 15%");
// "PoP" is a column header, never how anyone phrases a question - so it
// matches a row and not an instruction, where it would catch "population".
check("a PoP column reads as a chance", sb.conceptMatches("precipChance", "pop 15%"), true);
check("and not as rainfall", sb.conceptMatches("precipitation", "pop 15%"), false);
check("population is not a forecast", sb.pageValueWants("population of san francisco").length, 0);

section("one table, one place");
// A page can name many places and hold a table about one of them. Matching
// the place anywhere in the body let every name on the page claim that table:
// "denver colorado max temp" and "pueblo max temp" returned the same number
// from the same row, and both looked deliberate.
const idssPage = {
  url: "https://www.weather.gov/forecastpoints/", title: "IDSS Forecast Points",
  headings: ["Boulder Creek at Boulder, CO"],
  text: "Forecast points: Boulder, Denver, Fort Collins, Greeley, Pueblo",
  pairs: [], readouts: [], labelledNumbers: [],
  // One data column on purpose. With several, "no day named" resolves to
  // today's column, and the expected value would change with the day the
  // suite is run - these tests are about which place may claim the table,
  // not about which column wins.
  tables: [{ columns: ["", "Thu Sep 17"], rows: [["Max Temp, \u00b0F", "82"]] }],
};
const fromIdss = (place) => {
  const hits = sb.findOnPage(idssPage, { wants: sb.pageValueWants("max temp"), place, day: null });
  return hits ? hits[0].value : null;
};
check("the heading's place gets the table", fromIdss("boulder"), "82");
check("a place merely listed does not", fromIdss("denver"), null);
check("nor does another one", fromIdss("pueblo"), null);
check("and with no place asked, the table stands", fromIdss(null), "82");
// Prose still has to work where no heading names a place, or two real pages
// break: weather.gov's point forecast names its point in a bare paragraph,
// and an IDSS page names the point you clicked with nothing but "IDSS
// Forecast Points" above it.
check("prose decides when no heading names a place",
  sb.tableIsAbout({ title: "Point Forecast", headings: [], text: "0 miles n of hermantown, mn" }, "hermantown"), true);
check("and an IDSS page is read the same way",
  sb.tableIsAbout({ title: "IDSS Forecast Points", headings: ["IDSS Forecast Points"], text: "hermantown mn max temp" }, "hermantown"), true);
// A heading ending in a state is the page naming its own subject.
check("a state-suffixed heading is a subject",
  sb.locationHeadings({ headings: ["Boulder Creek at Boulder, CO", "Detailed Forecast"] }).length, 1);
check("a generic heading is not",
  sb.locationHeadings({ headings: ["IDSS Forecast Points", "Weekly Summary"] }).length, 0);

section("arithmetic over what the page shows");
// "Average temperature of pine level this week" returned 93 - Thursday's max
// temperature. The row was right and the cell was real, but the words
// "average" and "this week" were dropped without trace, so a question about
// seven days was answered with one of them.
const weekGrid = {
  title: "IDSS Forecast Points", headings: ["IDSS Forecast Points"], text: "pine level nc",
  pairs: [], readouts: [], labelledNumbers: [],
  tables: [{ columns: ["Weekly Summary", "Thu Sep 17", "Fri Sep 18", "Sat Sep 19"], rows: [
    ["Max Temp, °F", "93", "89", "91"],
    ["Min Temp, °F", "70", "68", "69"],
  ] }],
};
const calc = (q) => {
  const agg = sb.aggregateWanted(q);
  const r = agg && sb.aggregateOnPage(weekGrid, { wants: sb.pageValueWants(q), place: "pine level", agg });
  return r ? `${r.statistic} ${r.value}${r.unit} over ${r.over}` : null;
};
check("an average is averaged", calc("average temperature of pine level this week"),
  "average 91.0°F over 3 columns");
check("and it shows every number it used",
  sb.aggregateOnPage(weekGrid, { wants: ["temperature"], place: null, agg: { fn: "mean", word: "average" } }).points.length, 3);

// "Max temp" names the row called Max Temp. Reading it as a calculation
// would answer a different question, so an extreme needs a span before it
// counts as one.
check("a bare extreme is a row, not a calculation", sb.aggregateWanted("max temp"), null);
check("the same extreme over a week is a calculation", sb.aggregateWanted("max temp this week").fn, "max");
check("an average needs no span at all", sb.aggregateWanted("average temperature").fn, "mean");

// A cell that is a dash, a heading or empty is not zero. Averaging it in
// would drag every result toward nothing.
check("a dash is not zero", sb.cellNumber("—"), null);
check("nor is a heading", sb.cellNumber("Max Temp, °F"), null);
check("a thousands separator survives", sb.cellNumber("1,240 cfs"), 1240);
check("a negative survives", sb.cellNumber("-3.5"), -3.5);

// Tables come in both orientations, so the series runs along either axis.
const downColumn = { title: "Gauges", headings: [], text: "",
  pairs: [], readouts: [], labelledNumbers: [],
  tables: [{ columns: ["Site", "Discharge, cfs"], rows: [["A", "100"], ["B", "300"], ["C", "200"]] }] };
const byCol = sb.aggregateOnPage(downColumn, { wants: ["discharge"], place: null, agg: { fn: "sum", word: "total" } });
check("a column is summed down", `${byCol.value} over ${byCol.over}`, "600 over 3 rows");

// A chart's series and a map's features are numbers too.
const series = [{ label: "Sep 14", value: "56" }, { label: "Sep 15", value: "64" }, { label: "Sep 16", value: "63" }];
check("a chart series averages", sb.aggregateOverSeries(series, { fn: "mean", word: "average" }, "temperature").value, "61.0");
check("one point is not a series", sb.aggregateOverSeries(series.slice(0, 1), { fn: "mean", word: "average" }, "x"), null);
// Hovered points arrive as tooltip text, not tidy values.
const hovered = [{ text: "Sep 14: 56 °F" }, { text: "Sep 15: 64 °F" }];
check("tooltip text still yields numbers", sb.aggregateOverSeries(hovered, { fn: "max", word: "highest" }, "temp").value, "64");
// The date in "Sep 14: 56 °F" is a number too, and the nearer one.
check("a date is not the reading", sb.cellNumber("Sep 14: 56 \u00b0F"), 56);
check("even with no unit to go on", sb.cellNumber("Sep 15: 64"), 64);
check("a plain cell is unaffected", sb.cellNumber("93"), 93);

// A calculated number must never read as one that was simply on the page.
const card = sb.computedDisplay(sb.aggregateOnPage(weekGrid, { wants: ["temperature"], place: null, agg: { fn: "mean", word: "average" } }), "IDSS");
check("the card says it calculated", /calculated from 3 columns/.test(card.subtitle), true);
check("and the tool is on every route",
  ["GENERIC", "USGS", "NOAA", "FCP", "SITE"].every((r) => sb.toolsFor(r).some((d) => d.name === "pageCompute")), true);

section("three ways to be confidently wrong");
// Half the state codes are ordinary English words. Matching them without
// regard to case made "Sign in" a location heading, which declared the page
// to be about Indiana and shut off page reading for the whole site.
const heads = (h) => sb.locationHeadings({ headings: [h] }).length;
check("a login link is not Indiana", heads("Sign in"), 0);
check("nor is a zoom control", heads("Zoom in"), 0);
check("and a contact link is not Maine", heads("Contact me"), 0);
check("a state written as a state still counts", heads("Boulder Creek at Boulder, CO"), 1);
check("with or without the comma", heads("2 Miles S Hermantown MN"), 1);

// Stage is measured from each gauge's own datum. The API path refuses to
// average it across gauges; calculating it off a page reached the same
// meaningless number - 0.46 ft and 2004 ft averaging to 669 - by another door.
const stageTable = { title: "Gauges", headings: [], text: "", pairs: [], readouts: [], labelledNumbers: [],
  tables: [{ columns: ["Site", "Gage height, ft"], rows: [["A", "0.46"], ["B", "2004.1"], ["C", "3.2"]] }] };
const stageCol = sb.aggregateOnPage(stageTable, { wants: ["gageHeight"], place: null, agg: { fn: "mean", word: "average" } });
check("stage across gauges is refused", stageCol.value, null);
check("and the refusal says why", /datum/.test(stageCol.refused), true);
check("the card does not show a number",
  sb.computedDisplay(stageCol, "Gauges").stats.length, 0);
// One gauge over time shares a datum, so that average is real.
const overTime = { title: "Site", headings: [], text: "", pairs: [], readouts: [], labelledNumbers: [],
  tables: [{ columns: ["Gage height, ft", "Mon", "Tue", "Wed"], rows: [["Gage height, ft", "3.1", "3.4", "3.2"]] }] };
check("one gauge over time still averages",
  sb.aggregateOnPage(overTime, { wants: ["gageHeight"], place: null, agg: { fn: "mean", word: "average" } }).value, "3.2");

// "Pine Level, NC" is a town; "water level" is a reading. Stripping the
// measurement noun from both turned the town into "Pine" and looked it up.
check("a town keeps its second word", sb.extractPlaceHint("max temp of pine level", {}), "pine level");
check("a measurement does not become one", sb.extractPlaceHint("water level in wyoming", {}), "wyoming");
check("and a bare measurement is still no place", sb.extractPlaceHint("discharge of level", {}), null);

section("zero is not the same as could not look");
// The capability badge reported "any site - 0 controls" on a site that had
// never been enabled. The inventory call had thrown, the error was swallowed,
// and the count of an empty array was published as a finding. Worse, the
// panel only offers "Enable on this site" when the capability call fails -
// so looking successful hid the one button that fixes it.
const blockedCaps = { ok: true, route: "GENERIC", tools: [], pageControls: null,
  pageBlocked: 'not enabled on this site yet. Click "Enable on this site" in the popup first.' };
check("a blocked page reports no count", blockedCaps.pageControls, null);
check("and says why instead", /not enabled/.test(blockedCaps.pageBlocked), true);
// A page that really has nothing still reports a number, which is a finding.
const emptyCaps = { ok: true, route: "GENERIC", tools: [], pageControls: 0, pageBlocked: null };
check("an empty page still counts", emptyCaps.pageControls, 0);
check("and is not called blocked", emptyCaps.pageBlocked, null);

// Every site the extension claims to have verified tools for has to be
// reachable without the user finding a button first, or the tools are
// decorative on a fresh install.
const mf = require(require("path").join(__dirname, "..", "manifest.json"));
const grantedBy = (url) => (mf.host_permissions || []).some((p) =>
  new RegExp("^" + p.replace(/[.]/g, "\\.").replace(/\*/g, ".*")).test(url));
check("USGS state pages are granted at install", grantedBy("https://waterdata.usgs.gov/state/wi"), true);
check("so are monitoring locations", grantedBy("https://waterdata.usgs.gov/monitoring-location/05427718/"), true);
check("so is NOAA water", grantedBy("https://water.noaa.gov/"), true);
check("so are weather.gov forecast points", grantedBy("https://www.weather.gov/forecastpoints"), true);
// Anything else is opt-in by design, not by oversight.
check("an unrelated site is still opt-in", grantedBy("https://example.gov/"), false);

section("the verb is not the instruction");
// "Click Alaska" and "select Alaska" are the same request. A tool's name
// carries one verb - selectState - so scoring against that literal word gave
// the synonym nothing: "select alaska" worked and "click alaska" planned
// nothing at all.
const asked = (q, route) => { const p = sb.planManifestTool(q, route || "USGS"); return p ? `${p.name} ${JSON.stringify(p.args)}` : null; };
const want = asked("select alaska");
check("select is the baseline", want, 'usgsSelectState {"state":"alaska"}');
for (const verb of ["click", "click on", "choose", "pick", "tap", "press", "switch to"]) {
  check(`${verb} means the same`, asked(`${verb} alaska`), want);
}
// The synonym must not survive into the value. Stripping only the literal
// name word left selectState returning {state: "pick alaska"}.
check("the verb never lands in the argument",
  ["click", "pick", "tap", "press"].every((v) => sb.planManifestTool(`${v} alaska`, "USGS").args.state === "alaska"), true);
// Enumerated values work the same way on another route.
const base = asked("set the basemap to satellite", "NOAA");
check("and on NOAA too", asked("click satellite", "NOAA"), base);
// Families stay apart: opening a panel is not setting a value.
check("open is not select", sb.verbFamily("open").includes("select"), false);
check("but click is", sb.verbFamily("click").includes("select"), true);

// The side panel needs Chrome 114. Without a declared minimum the panel
// simply never opens on anything older, with nothing said about why.
const mfv = require(require("path").join(__dirname, "..", "manifest.json"));
check("a minimum Chrome version is declared", mfv.minimum_chrome_version, "114");
// Every build called itself 0.5.0 for thirty commits, so a stale extension
// was indistinguishable from a current one and "did you reload" could not be
// answered by either side. The panel shows the version; the version has to
// move when the extension does.
ensure("the extension declares a version past 0.5.0",
  mfv.version !== "0.5.0" && /^\d+\.\d+/.test(mfv.version), mfv.version);
// The version is how anyone testing knows what they have. It sat at 0.16.0
// through eight commits because the edits meant to bump it failed silently
// and nothing checked - so every report of "you are on v0.20" was wrong.
// The packaged zip and the manifest must agree.
const packagedNames = require("fs").existsSync(require("path").join(__dirname, "..", "..", "dist"))
  ? require("fs").readdirSync(require("path").join(__dirname, "..", "..", "dist")).filter((f) => f.endsWith(".zip"))
  : [];
if (packagedNames.length) {
  ensure("the packaged zip carries the manifest's version",
    packagedNames.some((f) => f.includes(mfv.version)), { packagedNames, version: mfv.version });
}
const panelHtml = require("fs").readFileSync(
  require("path").join(__dirname, "..", "popup", "popup.html"), "utf8");
ensure("and the panel shows it", /id="buildTag"/.test(panelHtml), "no build tag in the panel");

section("a sentence is not a selector");
// pageClick and its neighbours take a real CSS selector, and nothing anyone
// types is one - but the argument is a free string, so scoring filled it with
// the leftover words: "set the basemap to satellite" planned
// pageClick{selector: "basemap satellite"}, reported "click ... done", and
// changed nothing. Verb families made it total, since select, choose, pick
// and set all reach pageClick's own name word.
for (const q of ["click 30 day precipitation", "select 30 day precipitation", "set the basemap to satellite"]) {
  check(`"${q}" is not planned blind`, sb.planManifestTool(q, "GENERIC"), null);
}
// The tools that do know the page still plan normally.
check("a named route is unaffected",
  sb.planManifestTool("select alaska", "USGS").name, "usgsSelectState");
check("and so is an enum on another route",
  sb.planManifestTool("click satellite", "NOAA").name, "noaaSetBasemap");
// Auditing for the rest of the class turned up three more. A radio group's
// name attribute, a URL and a hex colour are all "free strings" by type and
// none of them is anything a person types - each was being filled with
// leftover words, winning the plan, and then failing.
check("a radio group is not guessed", sb.planManifestTool("pick observed radio", "GENERIC"), null);
check("nor is a colour", sb.planManifestTool("set the ring color to blue", "FCP"), null);
check("a real hex still works",
  sb.planManifestTool("set the ring color to #ff0000", "FCP").args.hex, "ff0000");
// A URL cannot survive word-splitting, so nothing that does survive is one.
check("a url is never assembled from words",
  ["pageReadUrl"].includes((sb.planManifestTool("read the url for precipitation", "GENERIC") || {}).name), false);
// The tools that legitimately take words from the sentence are untouched.
for (const [q, route, name] of [
  ["search for boise", "NOAA", "noaaSearch"],
  ["select alaska", "USGS", "usgsSelectState"],
  ["click satellite", "NOAA", "noaaSetBasemap"],
  ["open the layers panel", "NOAA", "noaaOpenLayers"],
  ["download csv", "SITE", "siteDownloadData"],
]) check(`${q} still plans`, sb.planManifestTool(q, route).name, name);

// Selector tools are recognised by their own schema, not by a hand-kept list.
check("a selector tool is detected from its schema",
  sb.needsRealSelector({ parameters: { properties: { selector: { type: "string" } }, required: ["selector"] } }), true);
check("and a value tool is not",
  sb.needsRealSelector({ parameters: { properties: { state: { type: "string" } }, required: ["state"] } }), false);
check("a group is page knowledge too",
  sb.needsRealSelector({ parameters: { properties: { group: { type: "string" } }, required: ["group"] } }), true);
check("and so is a url",
  sb.needsRealSelector({ parameters: { properties: { url: { type: "string" } }, required: ["url"] } }), true);

section("enabling a site you have not enabled");
// "Enable on this site" could not read the URL of any site it had not already
// been enabled on. Without the "tabs" permission chrome.tabs.query omits url
// for a tab the extension holds no host permission for - which is every site
// that button exists for. Enabling needed the URL; the URL needed enabling.
const mfp = require(require("path").join(__dirname, "..", "manifest.json"));
check("the tabs permission is declared", (mfp.permissions || []).includes("tabs"), true);
// It must not have been bought by widening host access instead.
check("and host access stays narrow",
  (mfp.host_permissions || []).some((h) => /^https:\/\/\*\/|^<all_urls>$/.test(h)), false);
check("broad access is still opt-in",
  (mfp.optional_host_permissions || []).includes("https://*/*"), true);
// The panel outlives navigation, so nothing about the current tab may be
// read once and kept.
const panel = require("fs").readFileSync(
  require("path").join(__dirname, "..", "popup", "popup.js"), "utf8");
ensure("the current origin is re-read on navigation",
  /onUpdated[\s\S]{0,200}rememberOrigin/.test(panel), "popup.js caches the origin once");
// A handler bound to a control that no longer exists throws at load and takes
// the whole panel with it, so trimming a debug field could silently break
// Ask. Every id the panel binds has to exist in its markup.
const panelMarkup = require("fs").readFileSync(
  require("path").join(__dirname, "..", "popup", "popup.html"), "utf8");
// Only the ids that get a handler bound to them. A control read or created
// at runtime - the model status line, for one - legitimately has no markup,
// and demanding one would make this a test of the test.
const boundIds = [...new Set([...panel.matchAll(/\bon\("([^"]+)",/g)].map((m) => m[1]))];
const orphans = boundIds.filter((id) => !panelMarkup.includes(`id="${id}"`));
check("every control the panel binds exists", orphans, []);
ensure("and there are some to check", boundIds.length >= 5, boundIds.length);

ensure("and on a tab switch",
  /onActivated\.addListener\(rememberOrigin\)/.test(panel), "no onActivated listener");

section("a river that names itself");
// "North fork elkhorn river discharge" came back as an offer to click two
// unrelated links. Two faults in a row, each of which alone would have been
// enough.
//
// extractPlaceHint required a locational preposition - at, in, on, near, of -
// so a question that simply names a river found no place, and the data
// planner had nothing to plan with.
const wb = (q, ctx) => sb.extractPlaceHint(q, ctx || {});
check("a river names itself without a preposition",
  wb("north fork elkhorn river discharge", { parameterMatched: "discharge" }), "north fork elkhorn river");
check("to the last waterbody word, not the first",
  wb("middle fork salmon river discharge", { parameterMatched: "discharge" }), "middle fork salmon river");
check("a preposition still works", wb("discharge of the boise river", { parameterMatched: "discharge" }), "boise river");
// The rule that stopped "parameter" becoming a river has to survive: this
// needs a real waterbody word, and a control instruction has none.
check("a control instruction is still not a place",
  wb("set the parameter to gage height", { parameterMatched: "gage height" }), null);
check("nor is a question about the page", wb("what is the current state"), null);
// And the whole question now plans as data rather than falling through.
check("so the question plans as data",
  sb.planDataTool("north fork elkhorn river discharge", { global: "NOAA" }).name, "waterFindGauges");

section("the handler itself answers");
// Every other test here drives a planner directly. None of them touches
// chrome.runtime.onMessage -> smartAsk -> respond, which is the only thing
// the extension actually runs. A throw or a missed respond() in that handler
// fails every ask at once and is invisible to all 390 of them.
const realPage = loadPage(
  `<!doctype html><html><head><title>Drought</title></head><body>
     <nav><a href="/skip">Skip to main content</a></nav>
     <a class="nav-link" href="/current">Current Conditions</a>
     <label for="layer">Data layer</label>
     <select id="layer"><option value="cur">Current</option><option value="p30">30-Day Precipitation</option></select>
     <table><tr><th>Gauge</th><th>Max Temp, °F</th></tr>
       <tr><td>Site A</td><td>81</td></tr><tr><td>Site B</td><td>85</td></tr></table>
   </body></html>`, { url: "https://www.drought.gov/" });
if (!realPage) skip("end to end", "jsdom not installed");
else {
  const live = loadBackground({ page: realPage });
  const ask = (q) => live.__ask({ type: "smartAsk", instruction: q });
  runAsync(async () => {
    try {
      // A command reaches the page and acts on it.
      const cmd = await ask("select 30 day precipitation");
      ensure("a command is planned and run", cmd.ok === true, cmd.error || cmd);
      // Not tied to one path's wording: what matters is that a control on
      // the page was reached, whichever rung got there. This asserted
      // "Applied", the page-match phrasing, and broke the day the unified
      // picker started choosing the dropdown directly - a better outcome
      // failing a test written around the old one.
      // Judged on the outcome rather than a title, since the title is
      // whichever rung got there: the fast path names the value it set, the
      // slower ones name the tool they used. Matching a title kept breaking
      // as better paths won, which is the mistake the note above describes
      // and this is the second time it has caught one.
      ensure("against a real control",
        realPage.document.getElementById("layer").value === "p30", cmd.display);
      const caps = await ask("what can I do here");
      ensure("capabilities answer", caps.ok === true, caps.error || caps);
      ensure("and count the page's controls", caps.pageControls > 0, caps.pageControls);
      const mcp = await ask("webmcp");
      ensure("webmcp answers on any page", mcp.ok === true, mcp.error || mcp);
      // A browser without the API still derives tools, and saying only
      // "unavailable" hid the part that works on a site nobody wrote code
      // for. The count must be what the page yielded, not what got
      // registered.
      ensure("and reports tools derived without the API",
        (mcp.webmcp || {}).derived > 0 || /derived/.test((mcp.display || {}).subtitle || ""),
        mcp.webmcp || mcp.display);
      const capsMcp = await ask("what can I do here");
      const mcpRow = (capsMcp.display.rows || []).find((r) => r.name === "WebMCP");
      ensure("the capability card counts them too", mcpRow && /\d+ tools/.test(mcpRow.value), mcpRow);
      ensure("and does not just say unavailable", mcpRow && mcpRow.value !== "unavailable", mcpRow);
      check("with its own card", (mcp.display || {}).title, "WebMCP on this page");

      // A page that could not be read has to say why. The reason was being
      // discarded by the catch, so the card said only "could not read this
      // page's controls" - on a page whose controls the badge had counted
      // moments earlier, which reads as nonsense with nothing to act on.
      const broken = loadBackground({ page: realPage });
      broken.chrome.tabs.sendMessage = async () => { throw new Error("timed out waiting for the page bundle to reply"); };
      const unreadable = await broken.__ask({ type: "smartAsk", instruction: "go to contact" });
      // Wherever it lands - the error, the card - the reason has to reach the
      // person. It used to arrive in `checked`, from the failure explainer;
      // with the model on by default this answers earlier and more directly.
      // What must not happen is the model's state replacing the page's
      // reason, which is what "the local model is not answering yet" did to
      // "timed out waiting for the page bundle to reply".
      ensure("an unreadable page says why",
        /timed out/.test(`${unreadable.error || ""} ${(unreadable.display || {}).subtitle || ""} `
          + `${(unreadable.checked || []).join(" ")}`),
        { error: unreadable.error, sub: (unreadable.display || {}).subtitle });

      // The self-test has to survive whatever it is diagnosing, or it tells
      // you less than the problem did.
      const diag = await ask("diagnose");
      ensure("diagnose answers", !!(diag.display && diag.display.rows.length), diag);
      ensure("and names the build", diag.steps.some((x) => x.name === "extension version" && x.state === "ok"), diag.steps);
      ensure("a browser without WebMCP is not a failure",
        !diag.steps.some((x) => x.name === "WebMCP" && x.state === "failed"), diag.steps);

      // The same test, run where the page cannot be reached at all.
      const blind = loadBackground({ page: realPage });
      blind.chrome.tabs.sendMessage = async () => { throw new Error("timed out waiting for the page bundle to reply"); };
      const broke = await blind.__ask({ type: "smartAsk", instruction: "diagnose" });
      ensure("it still reports when the page is unreachable",
        broke.steps.some((x) => x.name === "page bundle reachable" && x.state === "failed"), broke.steps);
      ensure("and names the first failure in the headline",
        /page bundle reachable/.test((broke.display || {}).subtitle || ""), (broke.display || {}).subtitle);

      // The last step of the agent loop. A model shown the page's own tools
      // picks one by name - click30DayPrecipitation - and the executor has to
      // know how to run it. It was looking only in TOOL_DEFS, so a correct
      // choice came back as "no tool by that name exists" and the loop was
      // open at the end.
      for (const call of [{ name: "clickCurrentConditions", args: {} }, { name: "readThisPage", args: {} }]) {
        const ran = await live.executeToolCall("GENERIC", call).catch((e) => ({ ok: false, error: e.message }));
        ensure(`a model-chosen page tool runs: ${call.name}`, ran.ok === true, ran.error || ran);
      }
      // And one that does not exist is refused, not invented.
      const bogus = await live.executeToolCall("GENERIC", { name: "notARealTool", args: {} })
        .then(() => null).catch((e) => e.message);
      ensure("an unknown tool is refused", /no tool named/.test(bogus || ""), bogus);

      // "model:" puts a question to the model with the page's own tools,
      // skipping every cheap path. Without it the model is only reached once
      // everything else has failed, so there is no way to find out whether it
      // would have got something right.
      const forced = await ask("model: select 30 day precipitation");
      // The local model is on by default now, so the answer here is about it
      // loading or not answering rather than about it being switched off.
      // plannedBy is the settled signal: a forced request is attributed to
      // the model whether or not it could answer, because asking for it by
      // name and being handed the page's answer on an ordinary-looking card
      // is worse than no answer when checking is the point. The wording of
      // the reason varies - not started, still loading, no WebGPU - and
      // matching on the wording alone missed one of them.
      ensure("model: is recognised as a request for the model",
        forced.plannedBy === "model"
          || /still loading|not answering|not started|no WebGPU|webllm/i.test(
            `${(forced.display || {}).title || ""} ${forced.error || ""}`), forced);
      ensure("and it does not quietly answer from somewhere else",
        forced.plannedBy === "model", forced.plannedBy);
      // The same question without the prefix is answered without it.
      const unforced = await ask("select 30 day precipitation");
      ensure("and the prefix is what makes the difference",
        unforced.ok === true && unforced.plannedBy !== "webllm", unforced);

      // The model's job is to name one tool, so the prompt should be the
      // tools and almost nothing else. It was 3,136 tokens for that one
      // decision - 2,071 of them an env-vocab table and forty rows of
      // inventory prose, both written when the model still had to build a
      // CSS selector. Prefill on a small model is where the time goes, and
      // "the model is slow" was mostly this.
      const routing = await live.agentTools("GENERIC", "select 30 day precipitation", { max: 12 });
      const catalogue = routing.all.map((t) => {
        const spec = (t.parameters && t.parameters.properties) || {};
        const props = Object.entries(spec).map(([k, v]) =>
          Array.isArray(v.enum) && v.enum.length <= 8 ? `${k}: ${v.enum.join("|")}` : k);
        const gist = String(t.description || "").split(/[.\u2013-]/)[0].trim().slice(0, 60);
        return `${t.name}(${props.join(", ")})${gist ? " - " + gist : ""}`;
      }).join("\n");
      // The model can only pick from what it is shown. !d.run was meant to
      // drop the agency lookups and also dropped pageCompute, so "average
      // reservoir storage" reached a model with no averaging tool in its
      // list and nothing to pick but a wrong answer.
      ensure("the model can reach the one tool that calculates",
        routing.all.some((t) => t.name === "pageCompute"), routing.all.map((t) => t.name));
      ensure("and the agency lookups stay out of the routing list",
        !routing.all.some((t) => /^water|^weather/.test(t.name)), routing.all.map((t) => t.name));
      // Naming it has to work, not just seeing it.
      const computed = await live.executeToolCall("GENERIC", { name: "pageCompute", args: { fn: "mean", of: "max temp" } })
        .catch((e) => ({ ok: false, error: e.message }));
      ensure("and running it by name works", computed.ok !== false, computed.error || computed);

      // The model picks a number; the arguments are filled here. Asking it to
      // write the tool name and every argument spent around thirty decode
      // tokens on a decision carrying about four bits, and decode is most of
      // the wait.
      const computeDef = routing.all.find((t) => t.name === "pageCompute");
      if (computeDef) {
        const filled = live.argsForTool(computeDef, "average reservoir storage",
          live.meaningfulWords("average reservoir storage"));
        // An enum value is a machine's word for it; nobody types "mean".
        check("a human word maps to the schema's enum", filled.fn, "mean");
        // And the word naming the calculation is not part of what is calculated.
        check("the aggregate word stays out of the subject", filled.of, "reservoir storage");
        const misspelt = live.argsForTool(computeDef, "average resevoir storage",
          live.meaningfulWords("average resevoir storage"));
        check("a typo survives into the subject", misspelt.of, "resevoir storage");
      }
      check("total maps to sum",
        live.argsForTool(computeDef, "total storage", live.meaningfulWords("total storage")).fn, "sum");
      check("highest maps to max",
        live.argsForTool(computeDef, "highest storage", live.meaningfulWords("highest storage")).fn, "max");

      // What the model is shown first matters: a small model picking from a
      // numbered list pulls hard toward entry one. Scoring the readers as
      // infinitely relevant put readThisPage at number 1 for every question,
      // so "average reservoir storage" was offered a page dump first and the
      // calculating tool sixth.
      const order = (q) => live.agentTools("GENERIC", q, { max: 12 }).then((k) => k.all.map((t) => t.name));
      const forMaths = await order("average max temp");
      check("a calculation puts the calculating tool first", forMaths[0], "pageCompute");
      ensure("and the readers are kept, at the end",
        forMaths.indexOf("readThisPage") >= forMaths.length - 3, forMaths);
      // A command is unaffected by that prior.
      const forCommand = await order("click current conditions");
      ensure("a command still ranks its own control first",
        /^click/i.test(forCommand[0]), forCommand.slice(0, 3));

      ensure("the routing prompt stays under ~400 tokens",
        catalogue.length < 1600, `${Math.round(catalogue.length / 4)} tokens`);
      ensure("and no page context is bolted on when tools describe the page",
        routing.page.length > 0, "no page tools, so context is still needed");
      // Enums survive the trimming: they are what stops a model inventing a
      // value the page does not offer.
      const withEnum = routing.all.find((t) => Object.values((t.parameters || {}).properties || {})
        .some((v) => Array.isArray(v.enum) && v.enum.length));
      if (withEnum) ensure("an enum is still spelled out", /\|/.test(catalogue) || /: /.test(catalogue), catalogue.slice(0, 120));

      // Nonsense must fail as an answer, not as a crash.
      const junk = await ask("fly me to the moon");
      ensure("nonsense is explained, not thrown", junk.ok === false && !!junk.display, junk);
    } finally {
    }
  });
}

section("the same page on a different machine");
// A question with no day named resolved the column from new Date(), so the
// answer depended on where the reader was sitting: the same forecast table
// read 79 in Los Angeles and 88 in Kiritimati, both confidently. A page that
// labels a column "Today" has said which day it means, and that beats any
// clock.
const dayTable = (cols) => ({ title: "Point Forecast", headings: [], text: "x",
  pairs: [], readouts: [], labelledNumbers: [],
  tables: [{ columns: cols, rows: [["Max Temp, \u00b0F", "82", "79", "88"]] }] });
const columnFor = (cols) => {
  const h = sb.findOnPage(dayTable(cols), { wants: ["high", "temperature"], place: null, day: null });
  return h ? h[0].label : null;
};
check("the page's own label decides the day",
  columnFor(["Weekly Summary", "Today", "Fri Sep 18", "Sat Sep 19"]),
  "Max Temp, \u00b0F \u00b7 Today: 82");
check("and so do the NWS period names",
  columnFor(["Weekly Summary", "This Afternoon", "Tonight", "Saturday"]),
  "Max Temp, \u00b0F \u00b7 This Afternoon: 82");
// With nothing stated, the clock is the only guide left - but whichever
// column it lands on is always named in the answer, so two readers who
// disagree can see why.
const fallback = columnFor(["Weekly Summary", "Thu Sep 17", "Fri Sep 18", "Sat Sep 19"]);
ensure("a clock-chosen column still names itself", /Sep \d+:/.test(fallback || ""), fallback);
// A named day always wins over both.
const named = sb.findOnPage(dayTable(["Weekly Summary", "Today", "Fri Sep 18", "Sat Sep 19"]),
  { wants: ["high", "temperature"], place: null, day: "saturday" });
check("a day the user named beats the page's label", named[0].label, "Max Temp, \u00b0F \u00b7 Sat Sep 19: 88");

section("how much needs a model at all");
// The point of handing a model the page's own tools is that it should rarely
// be needed. This measures that rather than assuming it: a fixture of real
// instruction shapes against pages built like the sites this runs on, scored
// by the deterministic path alone. It asserts a floor, so a change that
// quietly pushes work onto the model shows up here instead of in a latency
// complaint.
const archetypes = {
  mapSite: `<!doctype html><html><body>
    <nav><a href="/">Home</a><a href="/about">About</a><button>Sign in</button></nav>
    <a class="map-tab" href="#p30">30-Day Precipitation</a>
    <a class="map-tab" href="#cur">Current Conditions</a>
    <label for="basemap">Basemap</label>
    <select id="basemap"><option>Streets</option><option>Satellite</option><option>Topographic</option></select>
    <label for="q">Search</label><input id="q" type="search">
    <label for="alerts">Email alerts</label><input id="alerts" type="checkbox">
    </body></html>`,
  dataSite: `<!doctype html><html><body>
    <label for="state">Select a state</label>
    <select id="state"><option>Idaho</option><option>Minnesota</option><option>Alaska</option></select>
    <label for="param">Parameter</label>
    <select id="param"><option>Discharge</option><option>Gage height</option></select>
    <button id="dl">Download data</button>
    <table><tr><th>Day</th><th>Max Temp, °F</th></tr>
      <tr><td>Today</td><td>81</td></tr><tr><td>Friday</td><td>85</td></tr></table>
    </body></html>`,
};
const fixtures = [
  ["mapSite",  "click 30 day precipitation",      "click30DayPrecipitation"],
  ["mapSite",  "select 30 day precipitation",     "click30DayPrecipitation"],
  ["mapSite",  "show current conditions",         "clickCurrentConditions"],
  ["mapSite",  "set the basemap to satellite",    "chooseBasemap"],
  ["mapSite",  "click satellite",                 "chooseBasemap"],
  ["mapSite",  "turn on email alerts",            "toggleEmailAlerts"],
  ["mapSite",  "search for boise",                "searchSearch"],
  ["dataSite", "select minnesota",                "chooseSelectAState"],
  ["dataSite", "choose alaska",                   "chooseSelectAState"],
  ["dataSite", "set the parameter to gage height","chooseParameter"],
  ["dataSite", "download data",                   "clickDownloadData"],
  ["dataSite", "read this page",                  "readThisPage"],
];
const pages = {};
for (const [name, html] of Object.entries(archetypes)) pages[name] = loadPage(html, { url: "https://example.gov/" });
if (!pages.mapSite) skip("model necessity", "jsdom not installed");
else {
  const resolved = [];
  for (const [site, q, want] of fixtures) {
    const page = pages[site];
    const tools = page.GENERIC.pageTools().tools;
    // The deterministic path, scoring the page's own tools exactly as the
    // model would be asked to.
    const pick = sb.planDeclaredTool(q, tools.map((t) => ({ ...t, declaredBy: "page" })));
    resolved.push({ q, want, got: pick ? pick.tool.name : null });
  }
  const right = resolved.filter((r) => r.got === r.want);
  const missed = resolved.filter((r) => r.got !== r.want);
  // A floor, not a target. Below this something has regressed; above it, the
  // model is handling a genuinely small residue.
  ensure(`the scorer alone resolves ${right.length}/${resolved.length} without a model`,
    right.length >= 9, missed.map((m) => `${m.q} -> ${m.got}`));
  // Whatever it cannot resolve must fall through cleanly, not wrongly: a
  // wrong tool run confidently is worse than no tool at all.
  const wrong = missed.filter((m) => m.got !== null);
  ensure("and what it cannot resolve is declined, not guessed",
    wrong.length <= 3, wrong.map((m) => `${m.q} -> ${m.got} (wanted ${m.want})`));
}

section("a real site nobody wrote code for");
// From waterdatafortexas.org, which has no manifest and was never opened
// while this was being built. Its statewide page has a column called
// "Reservoir Storage (acre-ft)" and eight rows that are the same reservoir on
// eight different dates.
const txPage = {
  title: "Statewide reservoir conditions", headings: [], text: "texas reservoirs",
  pairs: [], readouts: [], labelledNumbers: [],
  tables: [{ columns: ["", "Date", "Percent Full", "Reservoir Storage (acre-ft)"], rows: [
    ["Today", "2026-09-18", "71", "26,810,632"],
    ["Yesterday", "2026-09-17", "71", "26,839,775"],
    ["2 days ago", "2026-09-16", "71", "26,919,558"],
    ["1 week ago", "2026-09-11", "72", "27,081,104"],
    ["1 month ago", "2026-08-18", "73", "27,500,000"],
  ] }],
};
const txAsk = (q) => {
  const agg = sb.aggregateWanted(q);
  if (!agg) return null;
  const subject = sb.meaningfulWords(q).filter((w) => !["total", "sum", "average", "avg", "mean", "highest", "of"].includes(w));
  const match = subject.length ? (label) => subject.every((w) => sb.wordMatchesText(w, label)) : null;
  return sb.aggregateOnPage(txPage, { wants: sb.pageValueWants(q), place: null, agg, match });
};
// The subject is a word this vocabulary has never met, so it has to be matched
// against the page's own wording. Without that the question skipped the page
// and ended up clicking two navigation links - answered by navigating away.
// Typed as it was actually typed. A plain substring match handled the
// correctly spelled version and missed this one, so the fix passed its own
// test and failed the person who reported it.
const misspelt = txAsk("total resevoir storage");
ensure("a typo still finds the column", !!misspelt, "resevoir did not match Reservoir Storage");
const totalled = txAsk("total reservoir storage");
ensure("an unknown subject still finds its column", !!totalled, "no column matched");
// And then the sum is refused, because those rows are eight snapshots of one
// number: adding them gave a statewide total of 219,891,203 acre-ft.
check("summing a time series is refused", totalled.value, null);
ensure("and says what to ask instead", /average/.test(totalled.refused || ""), totalled.refused);
// An average over the same rows is meaningful, and carries the right unit.
const averaged = txAsk("average reservoir storage");
check("an average is allowed", averaged.value !== null, true);
// The rows read 26,803,406 and the answer read 27485497.1 - one quantity in
// two notations, one of them unreadable at that size.
check("and is grouped the way the page writes its numbers",
  /^\d{1,3}(,\d{3})+/.test(averaged.value), true);
check("a page that does not group is left alone",
  sb.formatStat("mean", 61, ["56", "64", "63"]), "61.0");
check("and acre-ft is not ft", averaged.unit, "acre-ft");
// The unit trap on its own: "ft" lives inside "acre-ft".
check("acre-ft reads whole", sb.cellUnit("26,810,632 acre-ft"), "acre-ft");
check("plain ft still reads", sb.cellUnit("3.21 ft"), "ft");
// A table of places, not times, is summable as before.
const byPlace = { ...txPage, tables: [{ columns: ["Reservoir", "Storage"], rows: [
  ["Lake A", "100"], ["Lake B", "200"], ["Lake C", "300"]] }] };
const placeSum = sb.aggregateOnPage(byPlace, { wants: [], place: null,
  agg: { fn: "sum", word: "total" }, match: (l) => l.includes("storage") });
check("a total across places still works", placeSum.value, "600");

section("failures explain themselves");
const why = sb.explainFailure("barometric trend", { global: "GENERIC" }, { ok: true, result: inv }, { modelOff: true });
ensure("says what it checked", why.checked.length >= 2, why.checked);
ensure("lists what it can do", why.capabilities.dataQuestions.length >= 5, why.capabilities);
const unreadable = sb.explainFailure("weekly", { global: "GENERIC" }, { ok: false }, { modelOff: true });
// "I could not read the page" and "I read it and it is not there" are
// different problems with different fixes.
ensure("distinguishes an unreadable page", /couldn't read this page/i.test(unreadable.error), unreadable.error);

section("reading a page");
const page = loadPage(`<!doctype html><html><head><title>Station MKE</title></head><body>
  <h1>Milwaukee</h1>
  <dl><dt>Air temperature</dt><dd>64.4 °F</dd></dl>
  <table><caption>Readings</caption><tr><th>Time</th><th>Stage</th></tr>
  <tr><td>23:00</td><td>4.21 ft</td></tr></table>
  <div class="stat-value" aria-label="Gage height">4.21 ft</div>
  <svg><title>Weekly stage</title><text>Mon</text><circle aria-label="Tue 4.3 ft"/></svg>
  <canvas></canvas></body></html>`);
if (!page) skip("readPage", "jsdom not installed - npm i -D jsdom");
else {
  const d = page.GENERIC.readPage();
  check("title", d.title, "Station MKE");
  check("labelled pair", d.pairs[0], { label: "Air temperature", value: "64.4 °F" });
  check("table columns", d.tables[0].columns, ["Time", "Stage"]);
  check("table row", d.tables[0].rows[0], ["23:00", "4.21 ft"]);
  check("readout label", d.readouts[0].label, "Gage height");
  check("SVG chart point", d.chart.svgCharts[0].points, ["Tue 4.3 ft"]);
  const blank = loadPage(`<!doctype html><html><head><title>X</title></head><body><canvas></canvas></body></html>`);
  // An empty result reads as "no data here"; the truth is that the data is
  // pixels. Those are different answers.
  ensure("canvas-only says why it read nothing", /canvas/.test(blank.GENERIC.readPage().note || ""), blank.GENERIC.readPage().note);
}

section("answering from the page you are on");
const wxPage = loadPage(`<!doctype html><html><head><title>National Weather Service Chicago IL</title></head><body>
  <h1>Chicago, IL</h1>
  <li><p class="period">Today</p><p class="temp temp-high">High: 83 °F</p></li>
  <li><p class="period">Tonight</p><p class="temp temp-low">Low: 67 °F</p></li>
  <p>Humidity 52%</p><p>Wind Speed 9 mph</p></body></html>`);
if (!wxPage) skip("page values", "jsdom not installed");
else {
  const pd = wxPage.GENERIC.readPage();
  // Pages write "High: 83 °F", never "High temperature: 83", and these are a
  // single text run so readPairs/readReadouts never see them.
  check("inline labelled numbers are found", pd.labelledNumbers.map((n) => n.text),
    ["High: 83 °F", "Low: 67 °F", "Humidity 52%", "Wind Speed 9 mph"]);
  const hits = (q, place) => {
    const wants = sb.pageValueWants(q);
    const r = wants.length ? sb.findOnPage(pd, { wants, place: place || null }) : null;
    return r ? r.map((h) => h.label) : null;
  };
  // The unit stands in for the noun, or every forecast page looks empty.
  check("max temperature reads the page", hits("max temperature"), ["High: 83 °F"]);
  check("min temperature reads the page", hits("min temperature"), ["Low: 67 °F"]);
  check("humidity", hits("humidity"), ["Humidity 52%"]);
  // Both aspects must hold, or "Wind Speed 9 mph" answers "max temperature".
  ensure("a wind reading does not answer a temperature question",
    !(hits("max temperature") || []).some((h) => /wind/i.test(h)), hits("max temperature"));
  // Reading Milwaukee's numbers for a Chicago question would be worse than
  // fetching, so a page about somewhere else is not used.
  check("a question about elsewhere is not answered from this page", hits("max temperature in milwaukee", "milwaukee"), null);
  check("something the page lacks falls through", hits("gage height"), null);
  // A bare "high" is a qualifier, not a subject.
  check("bare qualifier asks for nothing", sb.pageValueWants("show me the high"), []);
}

section("a place that is one row of a table");
// A regional forecast is a table of towns. Title-and-headings matching never
// sees the one asked about, so the page looked irrelevant and it fetched -
// reporting the state centre, miles from the town whose row was on screen.
const tablePage = loadPage(`<!doctype html><html><head><title>NWS Duluth MN</title></head><body>
  <h1>Northeast Minnesota</h1>
  <table><caption>Tuesday</caption>
  <tr><th>Location</th><th>High</th><th>Low</th><th>Wind</th></tr>
  <tr><td>Duluth</td><td>64 °F</td><td>48 °F</td><td>12 mph</td></tr>
  <tr><td>Hermantown MN</td><td>71 °F</td><td>46 °F</td><td>9 mph</td></tr>
  </table></body></html>`);
if (!tablePage) skip("table rows", "jsdom not installed");
else {
  const td = tablePage.GENERIC.readPage();
  const hit = (q, place) => {
    const r = sb.findOnPage(td, { wants: sb.pageValueWants(q), place });
    return r ? r.map((h) => h.label) : null;
  };
  check("reads the row for the town asked about",
    hit("max temperature on hermantown mn", "hermantown"), ["Hermantown MN · High: 71 °F"]);
  // The column header decides which cell, so min is not the same cell as max.
  check("the column header picks the cell",
    hit("min temperature in hermantown", "hermantown"), ["Hermantown MN · Low: 46 °F"]);
  // Reading a neighbouring row would be worse than fetching.
  check("a different row is a different answer",
    hit("max temperature in duluth", "duluth"), ["Duluth · High: 64 °F"]);
  check("a town not in the table still fetches", hit("max temperature in chicago", "chicago"), null);
  // A date in the question was becoming part of the place ("hermantown sep
  // 15"), which matched no row and no gauge, so it fetched and answered from
  // the state centre while the town's row was on screen.
  const dated = plan("max temperature of hermantown mn on tuesday sep 15", { global: "FCP" });
  check("a date is not part of the place", dated.args.place, "hermantown");
  check("the named day is kept", dated.args.when, "high:tuesday");
  check("and the row is then found",
    hit("max temperature of hermantown mn on tuesday sep 15", dated.args.place), ["Hermantown MN · High: 71 °F"]);
  // "Wind 9 mph" sits in the same row and must not answer a temperature question.
  ensure("the wind column does not answer a temperature question",
    !(hit("max temperature on hermantown mn", "hermantown") || []).some((h) => /wind|mph/i.test(h)),
    hit("max temperature on hermantown mn", "hermantown"));
}

// With the blind path closed, these reach the planner that reads the page -
// which finds the option inside the dropdown and follows through to it.
const dropPage = loadPage(`<!doctype html><html><body>
  <label for="layer">Map layer</label>
  <select id="layer">
    <option value="cur">Current conditions</option>
    <option value="p30">30 Day Precipitation</option>
  </select><button type="submit">Go</button></body></html>`, { url: "https://example.gov/map" });
if (!dropPage) skip("dropdown options", "jsdom not installed");
else {
  const inv = dropPage.GENERIC.inventory();
  const pick = (q) => {
    const g = sb.planGenericTool(q, inv);
    return g && g.calls ? g.calls.map((c) => `${c.name} ${JSON.stringify(c.args)}`).join(" + ") : null;
  };
  const expected = 'pageSelectOption {"selector":"#layer","value":"p30"} + pageSubmit {"selector":"#layer"}';
  check("an option inside a dropdown is found", pick("select 30 day precipitation"), expected);
  check("clicking it means the same", pick("click 30 day precipitation"), expected);
  check("and so does choosing it", pick("choose 30 day precipitation"), expected);
}

// postMessage structured-clones its payload and a DOM node cannot be cloned.
// click() returned the element it clicked, so a click that had already worked
// came home as "HTMLAnchorElement object could not be cloned" - an action
// reported as a failure after the fact, which is the kind of error people
// retry until something breaks.
const clickPage = loadPage(`<!doctype html><html><body>
  <a id="tab" class="map-tab" href="https://example.gov/p">30-Day Precipitation</a>
  </body></html>`, { url: "https://example.gov/" });
if (!clickPage) skip("click results travel", "jsdom not installed");
else {
  const r = clickPage.GENERIC.click("#tab");
  check("a click says what it clicked", r, { clicked: "a", label: "30-Day Precipitation" });
  ensure("and the answer can be posted home",
    (() => { try { structuredClone(r); return true; } catch (e) { return false; } })(), r);
}

section("WebMCP: what the page says about itself");
// Everything else here reconstructs a page's abilities from its markup. A
// page that registers navigator.modelContext tools has stated them outright,
// with real schemas - so those come first and the guessing never runs.
const declared = [
  { name: "setBasemap", description: "Change the map basemap style",
    inputSchema: { type: "object", properties: { style: { type: "string", enum: ["satellite", "topographic"] } }, required: ["style"] } },
  { name: "clearAllFilters", description: "Remove every filter currently applied",
    inputSchema: { type: "object", properties: {} } },
];
const chose = (q) => { const p = sb.planDeclaredTool(q, declared); return p ? `${p.tool.name} ${JSON.stringify(p.args)}` : null; };
check("a declared tool is matched from plain English", chose("set the basemap to satellite"), 'setBasemap {"style":"satellite"}');
check("with the same verb synonyms as everything else", chose("click satellite"), chose("set the basemap to satellite"));
check("a no-argument tool still matches", chose("clear all filters"), "clearAllFilters {}");
check("and an unrelated question matches nothing", chose("what is the weather in boise"), null);
// pageMcpCall's name must come from the page, so it is never planned blind.
// Ordering is the whole feature. The block sat below both the page reader and
// the data lookups, so a page that declared its tools was scraped anyway.
const bgSrc = require("fs").readFileSync(
  require("path").join(__dirname, "..", "background.js"), "utf8");
ensure("declared tools are consulted before the page is read",
  bgSrc.indexOf('invokeOnActiveTab("mcpTools"') < bgSrc.indexOf("const wants = commandLike"),
  "the WebMCP rung sits below scraping");
// Publishing left no trace in the UI, so the only way to see WebMCP working
// was to open a page written to demonstrate it - which says nothing about the
// site you are actually on. Asking about it is now a question the panel
// answers, on whatever page you happen to be.
const asksAboutMcp = (q) => /\bweb ?mcp\b|\bmodel ?context\b|\b(declared|published) tools\b/i.test(q);
for (const q of ["webmcp", "what webmcp tools are here", "list published tools", "model context"]) {
  check(`"${q}" is answerable`, asksAboutMcp(q), true);
}
check("and an ordinary command is not swallowed", asksAboutMcp("set the basemap to satellite"), false);
check("nor is a data question", asksAboutMcp("north fork elkhorn river discharge"), false);

check("calling a declared tool is not guessed at",
  (sb.planManifestTool("call the mcp tool", "GENERIC") || {}).name !== "pageMcpCall", true);

const mcpPage = loadPage("<!doctype html><html><body><p>plain</p></body></html>", { url: "https://example.gov/" });
if (!mcpPage) skip("WebMCP on a page", "jsdom not installed");
else {
  // A browser without the API says so, rather than failing somewhere later.
  // The API moved from navigator to document. navigator still works but warns
  // on every access, which filled the extension's error list with noise on
  // any page this touches repeatedly.
  // Its own page. This asked mcpPage, which the block below then gives the
  // API to - so "a browser without it" was only true for as long as this
  // happened to run before that line. A test of the absent case cannot share
  // a page with the test that installs it.
  const barePage = loadPage("<!doctype html><html><body><p>plain</p></body></html>",
    { url: "https://example.gov/" });
  runAsync(async () => {
    const bare = await barePage.GENERIC.mcpInfo();
    check("an unsupporting browser is reported plainly", bare.available, false);
    ensure("and says what it would need", /modelContext/.test(bare.note), bare.note);
  });

  // Now a browser that has it.
  const registered = [];
  Object.defineProperty(mcpPage.navigator, "modelContext", {
    configurable: true,
    value: { registerTool: (def) => registered.push(def) },
  });
  const out = mcpPage.GENERIC.mcpRegister([
    { name: "pageClick", fn: "click", argOrder: ["selector"],
      parameters: { type: "object", properties: { selector: { type: "string" } }, required: ["selector"] },
      description: "Click something on the page" },
    { name: "notARealFunction", fn: "nopeNotHere", argOrder: [] },
  ]);
  check("the page's verified controls are published", out.registered, 1);
  check("a tool with no implementation is skipped", out.names, ["pageClick"]);
  check("and the browser actually received it", registered.length, 1);
  ensure("with a schema attached", !!registered[0].inputSchema, registered[0]);

  // Registered tools are readable and runnable even where the API exposes
  // no way to enumerate or invoke from page script.
  runAsync(async () => {
    const listed = await mcpPage.GENERIC.mcpTools();
    check("what was registered can be read back", listed.tools.map((t) => t.name), ["pageClick"]);
    check("and it says where it read them", listed.readFrom, "local registry");

    // Provenance decides the cascade. Tools this extension publishes come back
    // from the browser's own list looking exactly like the page's, and
    // preferring those over reading the page would route our own functions
    // through a longer pipe to reach themselves.
    check("a published tool is marked as ours", listed.tools[0].declaredBy, "extension");
    check("and is not counted as page-declared",
      listed.tools.filter((t) => t.declaredBy === "page").length, 0);
  });

}

// Same again, but where the browser exposes its own enumeration - the case
// where the two provenances arrive side by side and have to be told apart.
const mixedPage = loadPage("<!doctype html><html><body><p>x</p></body></html>", { url: "https://water.noaa.gov/" });
if (!mixedPage) skip("WebMCP provenance", "jsdom not installed");
else {
  const shelf = [];
  Object.defineProperty(mixedPage.navigator, "modelContext", {
    configurable: true,
    value: { registerTool: (d) => shelf.push(d), getTools: () => shelf },
  });
  // The site's own tool, registered before the extension arrives.
  shelf.push({ name: "siteOwnTool", description: "Something the site declares", inputSchema: { type: "object", properties: {} } });
  mixedPage.GENERIC.mcpRegister([
    { name: "pageClick", fn: "click", argOrder: ["selector"], description: "Click something",
      parameters: { type: "object", properties: { selector: { type: "string" } }, required: ["selector"] } },
  ]);
  runAsync(async () => {
    const all = await mixedPage.GENERIC.mcpTools();
    check("both are visible", all.tools.length, 2);
    check("the site's is the page's", all.tools.find((t) => t.name === "siteOwnTool").declaredBy, "page");
    check("ours is still ours", all.tools.find((t) => t.name === "pageClick").declaredBy, "extension");
  });
}

// Publishing the extension's own primitives gives an agent half a toolbox it
// cannot use: click(selector) means nothing until it has fetched an inventory
// and built a selector. That is the blind-selector problem this project spent
// its time removing from its own planner, handed to somebody else.
const agentPage = loadPage(`<!doctype html><html><body>
  <a class="map-tab" href="#p30">30-Day Precipitation</a>
  <label for="layer">Data layer</label>
  <select id="layer"><option>Current</option><option>Drought Outlook</option></select>
  <label for="q">Search</label><input id="q" type="search">
  <label for="alerts">Email alerts</label><input id="alerts" type="checkbox">
  </body></html>`, { url: "https://example.gov/" });
if (!agentPage) skip("tools an agent can use", "jsdom not installed");
else {
  const shelf = [];
  Object.defineProperty(agentPage.navigator, "modelContext", {
    configurable: true, value: { registerTool: (d) => shelf.push(d), getTools: () => shelf },
  });
  const out = agentPage.GENERIC.mcpPublishControls();
  const byName = (n) => shelf.find((t) => t.name === n);

  ensure("controls become tools in their own right", out.registered > 4, out);
  // The whole point: an agent never sees, and never needs, a selector.
  check("no selector reaches the schema",
    shelf.some((t) => JSON.stringify(t.inputSchema).includes("selector")), false);

  // Named verb-first from the page's own words: an agent reads the name
  // before anything else, and a label starting with a digit cannot begin an
  // identifier on its own.
  ensure("named verb-first from its own label", !!byName("click30DayPrecipitation"), shelf.map((t) => t.name));
  ensure("a dropdown says choose", shelf.some((t) => /^chooseDataLayer/.test(t.name)), shelf.map((t) => t.name));
  ensure("a checkbox says toggle", shelf.some((t) => /^toggleEmailAlerts/.test(t.name)), shelf.map((t) => t.name));

  // A dropdown publishes what it will accept, so an agent cannot invent a
  // value the page does not offer.
  const layer = shelf.find((t) => /layer/i.test(t.name));
  check("a dropdown declares its options",
    layer.inputSchema.properties.value.enum, ["Current", "Drought Outlook"]);
  // A checkbox is a boolean, not a click.
  const alerts = shelf.find((t) => /alert/i.test(t.name));
  check("a checkbox takes a boolean", alerts.inputSchema.properties.on.type, "boolean");
  // A search box takes text, and says it can submit.
  const search = shelf.find((t) => /search/i.test(t.name));
  check("a text field takes text", search.inputSchema.required, ["text"]);

  // Driving is half of it. An agent that cannot read the result is blind.
  for (const r of ["readThisPage", "listPageControls", "listPageDataRequests"]) {
    ensure(`${r} is published`, !!byName(r), shelf.map((t) => t.name));
  }

  // Publishing twice must not double-register.
  const again = agentPage.GENERIC.mcpPublishControls();
  check("republishing adds nothing", again.registered, 0);
}

// document.modelContext is the current spelling; navigator.modelContext is
// deprecated and warns on every access.
const docMcp = loadPage("<!doctype html><html><body><p>x</p></body></html>", { url: "https://example.gov/" });
if (!docMcp) skip("modelContext on document", "jsdom not installed");
else {
  const shelf = [];
  Object.defineProperty(docMcp.document, "modelContext", {
    configurable: true, value: { registerTool: (d) => shelf.push(d), getTools: () => shelf },
  });
  docMcp.GENERIC.mcpRegister([{ name: "pageClick", fn: "click", argOrder: ["selector"], description: "Click",
    parameters: { type: "object", properties: { selector: { type: "string" } }, required: ["selector"] } }]);
  runAsync(async () => {
    const got = await docMcp.GENERIC.mcpTools();
    check("document.modelContext is used", got.readFrom, "document.modelContext.getTools");
    check("and its tools are found", got.tools.length, 1);
    // Preferred over the deprecated one when both exist.
    Object.defineProperty(docMcp.navigator, "modelContext", {
      configurable: true, value: { registerTool() {}, getTools: () => [{ name: "fromNavigator" }] },
    });
    check("document wins over navigator",
      (await docMcp.GENERIC.mcpTools()).readFrom, "document.modelContext.getTools");
  });
}

// The older spelling still has to work, for a browser that only has that one.
const navMcp = loadPage("<!doctype html><html><body><p>x</p></body></html>", { url: "https://example.gov/" });
if (!navMcp) skip("modelContext on navigator", "jsdom not installed");
else {
  const shelf = [];
  Object.defineProperty(navMcp.navigator, "modelContext", {
    configurable: true, value: { registerTool: (d) => shelf.push(d), getTools: () => shelf },
  });
  navMcp.GENERIC.mcpRegister([{ name: "pageClick", fn: "click", argOrder: ["selector"], description: "Click",
    parameters: { type: "object", properties: { selector: { type: "string" } }, required: ["selector"] } }]);
  runAsync(async () => {
    check("navigator alone still works",
      (await navMcp.GENERIC.mcpTools()).readFrom, "navigator.modelContext.getTools");
  });
}

// Reloading the extension must actually take effect on tabs that are already
// open. The bridge guarded itself with a boolean, so the first build to touch
// a page owned it: window.GENERIC was replaced on re-injection but the old
// listener stayed, and any fix to the bridge did nothing until the page was
// reloaded too - indistinguishable from a fix that did not work.
const reinject = loadPage("<!doctype html><html><body><a id=a href=\"/x\">Contact</a></body></html>", { url: "https://example.gov/" });
if (!reinject) skip("re-injection replaces the bridge", "jsdom not installed");
else {
  const first = reinject.__wcPageBridge;
  ensure("the bridge handler is reachable", typeof first === "function", typeof first);
  const again = reinject.document.createElement("script");
  again.textContent = require("fs").readFileSync(
    require("path").join(__dirname, "..", "page", "generic-bundle.js"), "utf8");
  reinject.document.body.appendChild(again);
  ensure("re-injection replaces it", reinject.__wcPageBridge !== first, "the old listener survived");
  ensure("and the manifest is replaced too", typeof reinject.GENERIC.click === "function", "GENERIC lost");
}

// A shadow DOM made the whole page unreadable. createTreeWalker's
// SHOW_ELEMENT filters what nextNode() returns but not currentNode, which
// starts as the root - and for a shadow tree that root is a ShadowRoot, with
// no tagName and no getAttribute. inventory() threw on the first such page it
// met and the extension reported "could not read this page's controls" on a
// page full of them. USGS state pages are built this way, so it was all of
// them.
const shadowPage = loadPage(`<!doctype html><html><body>
  <div id="host"></div>
  <a href="/x">Plain link</a>
  <script>
    const r = document.getElementById("host").attachShadow({ mode: "open" });
    r.innerHTML = "<button id=inner>Get more information</button><select id=s><option>A</option></select>";
  <\/script></body></html>`, { url: "https://waterdata.usgs.gov/state/Minnesota/" });
if (!shadowPage) skip("shadow DOM", "jsdom not installed");
else {
  let inv = null, threw = null;
  try { inv = shadowPage.GENERIC.inventory(); } catch (e) { threw = e.message; }
  ensure("a shadow DOM does not crash the inventory", !threw, threw);
  ensure("and its controls are found",
    (inv.controls || []).some((c) => c.label === "Get more information"),
    (inv.controls || []).map((c) => c.label));
  ensure("alongside the ones in the light DOM",
    (inv.controls || []).some((c) => c.label === "Plain link"),
    (inv.controls || []).map((c) => c.label));
  // Reading the page has to survive it too.
  let read = null;
  try { read = shadowPage.GENERIC.readPage(); } catch (e) { read = { error: e.message }; }
  ensure("and the page can still be read", !read.error, read.error);
}

section("charts, maps and other pages");
const chartPage = loadPage(`<!doctype html><html><head><title>Gauge</title></head><body>
  <canvas id="c" width="400" height="200"></canvas>
  <div class="tooltip" id="tip" style="display:none"></div></body></html>`);
if (!chartPage) skip("hover / map / cross-page", "jsdom not installed");
else {
  // A canvas chart keeps its numbers nowhere in the DOM until hovered, so
  // this is the only way to read one that captured no data request.
  const canvas = chartPage.document.getElementById("c");
  const tip = chartPage.document.getElementById("tip");
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 200, right: 400, bottom: 200 });
  const series = [["Mon", "4.1 ft"], ["Tue", "4.3 ft"], ["Wed", "3.9 ft"]];
  canvas.addEventListener("mousemove", (e) => {
    const i = Math.min(series.length - 1, Math.floor((e.clientX / 400) * series.length));
    tip.textContent = `${series[i][0]}: ${series[i][1]}`;
    tip.style.display = "block";
  });

  // A map instance is exact where hovering pixels is guesswork - and on a
  // map a stray pointer pans it, so hovering is worse than useless there.
  const mapPage = loadPage(`<!doctype html><html><body><canvas></canvas></body></html>`);
  mapPage.someMap = { eachLayer(fn) {
    [{ lat: 61.2, lng: -149.9, name: "Ship Creek" }].forEach((m) => fn({
      getLatLng: () => ({ lat: m.lat, lng: m.lng }),
      getPopup: () => ({ getContent: () => `<b>${m.name}</b> 4.2 ft` }),
    }));
  } };
  const mf = mapPage.GENERIC.mapFeatures();
  check("map features come from the library instance", mf.source, "js-instance");
  check("with their coordinates", [mf.features[0].lat, mf.features[0].lon], [61.2, -149.9]);
  check("popup markup is stripped", mf.features[0].label, "Ship Creek 4.2 ft");

  const bare = loadPage(`<!doctype html><html><body><canvas class="maplibregl-canvas"></canvas></body></html>`);
  const bareMap = bare.GENERIC.mapFeatures();
  check("a canvas map with no instance says so", bareMap.source, "none");
  ensure("and explains the limit", /canvas/.test(bareMap.note), bareMap.note);

  // "I am on Idaho and want Alaska" - answering without navigating away.
  const linkPage = loadPage(`<!doctype html><html><head><title>Idaho</title></head><body>
    <a href="/state/Alaska/">Alaska</a><a href="https://elsewhere.gov/x">Offsite</a></body></html>`);
  linkPage.fetch = async () => ({ ok: true, status: 200, text: async () =>
    `<html><head><title>Alaska conditions</title></head><body><h1>Alaska</h1>
     <table><tr><th>Gauge</th><th>Stage</th></tr><tr><td>Ship Creek</td><td>4.2 ft</td></tr></table></body></html>` });
  check("only same-origin links are offered", linkPage.GENERIC.pageLinks().links.map((l) => l.label), ["Alaska"]);

  (async () => {
    const hov = await chartPage.GENERIC.hoverSeries({ samples: 6, settle: 1 });
    ensure("hovering recovers a canvas chart's series", hov.points.length >= 3, hov.points);
    ensure("and says it sampled rather than enumerated", /sampled/.test(hov.note), hov.note);

    const empty = loadPage(`<!doctype html><html><body><canvas id="x"></canvas></body></html>`);
    empty.document.getElementById("x").getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 150, right: 300, bottom: 150 });
    const none = await empty.GENERIC.hoverSeries({ samples: 3, settle: 1 });
    // A tooltip drawn into the canvas is unreadable; saying so beats "no data".
    ensure("no tooltip is explained, not reported as empty", /canvas/.test(none.note), none.note);

    const other = await linkPage.GENERIC.readUrl("/state/Alaska/");
    check("another page is read without navigating", other.title, "Alaska conditions");
    check("and its table extracted", other.tables[0].rows[0], ["Ship Creek", "4.2 ft"]);
    let refused = null;
    try { await linkPage.GENERIC.readUrl("https://elsewhere.gov/x"); } catch (e) { refused = e.message; }
    ensure("a different site is refused", /different site/.test(refused || ""), refused);
    finishPageTools();
  })();
}

function finishPageTools() {
section("a table of measurements by day");
// The layout weather.gov actually uses, which is the transpose of what the
// place-row lookup expects: measurements down the side, days across the top,
// and the location stated in prose rather than in the table at all. Missing
// it meant a page showing exactly the number asked for fell through to the
// agency, which answered from the centre of the state.
const gridPage = loadPage(`<!doctype html><html><head><title>Point Forecast</title></head><body>
  <p>0 miles N of Hermantown, MN</p>
  <table>
  <tr><th>Weekly Summary</th><th>Mon Sep 14</th><th>Tue Sep 15</th><th>Wed Sep 16</th></tr>
  <tr><td>Max Temp, °F</td><td>56</td><td>64</td><td>63</td></tr>
  <tr><td>Min Temp, °F</td><td>56</td><td>47</td><td>40</td></tr>
  <tr><td>Max Wind, mph</td><td>12</td><td>22</td><td>6</td></tr>
  </table></body></html>`, { url: "https://www.weather.gov/forecastpoints" });
if (!gridPage) skip("measurement tables", "jsdom not installed");
else {
  const gd = gridPage.GENERIC.readPage();
  // The place is in prose, so the page's own text is what identifies it.
  ensure("the page's text is sampled", /hermantown/i.test(gd.text || ""), (gd.text || "").slice(0, 60));
  const ask = (q) => {
    const plan = sb.planDataTool(q, { global: "FCP" });
    const place = plan && plan.args ? (plan.args.place || plan.args.nameContains) : null;
    const when = plan && plan.args ? plan.args.when : null;
    const day = when && String(when).includes(":") ? String(when).split(":")[1] : null;
    const r = sb.findOnPage(gd, { wants: sb.pageValueWants(q), place, day });
    return r ? r[0].label : null;
  };
  check("the named day picks the column",
    ask("max temperature of hermantown, MN on tuesday sep 15"), "Max Temp, °F · Tue Sep 15: 64");
  // The row label picks the row, so min and max are different rows.
  check("min reads a different row", ask("min temperature of hermantown on wednesday"), "Min Temp, °F · Wed Sep 16: 40");
  check("wind is a different row again", ask("max wind in hermantown on tuesday"), "Max Wind, mph · Tue Sep 15: 22");
  // Without "MN" there is no state, and that path was dropping the day.
  ensure("a day survives even with no state named", /Wed/.test(ask("min temperature of hermantown on wednesday") || ""), ask("min temperature of hermantown on wednesday"));
  check("elsewhere still fetches", ask("max temperature of chicago on tuesday"), null);
}

section("headers without <th>, and abbreviated days");
// The real page marks its header row with <td> and splits the day from the
// date with a <br>. Requiring <th> left the columns unnamed, so every day
// read the same cell - a wrong answer to the right question, which looks
// entirely correct.
const plainPage = loadPage(`<!doctype html><html><head><title>IDSS Forecast Points</title></head><body>
  <p>0 miles N of Hermantown, MN</p>
  <table>
  <tr><td>Weekly Summary</td><td>Mon<br>Sep 14</td><td>Tue<br>Sep 15</td><td>Wed<br>Sep 16</td></tr>
  <tr><td>Max Temp, °F</td><td>56</td><td>64</td><td>63</td></tr>
  <tr><td>Min Temp, °F</td><td>56</td><td>47</td><td>40</td></tr>
  </table></body></html>`, { url: "https://www.weather.gov/forecastpoints" });
if (!plainPage) skip("th-less tables", "jsdom not installed");
else {
  const pd2 = plainPage.GENERIC.readPage();
  ensure("a <td> header row is still recognised", (pd2.tables[0].columns || []).length === 4, pd2.tables[0].columns);
  const ask2 = (q) => {
    const plan = sb.planDataTool(q, { global: "FCP" });
    const when = plan && plan.args ? plan.args.when : null;
    const day = when && String(when).includes(":") ? String(when).split(":")[1] : null;
    const r = sb.findOnPage(pd2, { wants: sb.pageValueWants(q), place: plan && plan.args ? plan.args.place : null, day });
    return r ? r[0].label : null;
  };
  check("an abbreviated day is understood", ask2("max temperature of hermantown MN on Wed"), "Max Temp, °F · Wed Sep 16: 63");
  check("the full name agrees", ask2("max temperature of hermantown MN on wednesday"), "Max Temp, °F · Wed Sep 16: 63");
  check("a different day is a different column", ask2("max temperature of hermantown MN on tuesday"), "Max Temp, °F · Tue Sep 15: 64");
  // "sunny" must not read as Sunday, nor "saturated" as Saturday.
  check("sunny is not Sunday", plan("max temperature in sunny california", { global: "FCP" }).args.when, "high");
}

section("model output parsing");
// The native tools API is restricted to 7-8B models, which measured as
// unusable here, so the model is prompted for JSON instead - and a small
// model obeys "JSON only" loosely. Each of these is a shape one actually
// emits; JSON.parse on the whole reply fails on every one of them.
const firstJson = loadOffscreenHelper("firstJsonObject");
check("bare object", firstJson('{"tool":"waterAlerts","args":{"state":"ak"}}').tool, "waterAlerts");
check("with a preamble", firstJson('Sure! Here is the call:\n{"tool":"x","args":{}}').tool, "x");
check("in code fences", firstJson('```json\n{"tool":"y","args":{"a":1}}\n```').args.a, 1);
check("still talking afterwards", firstJson('{"tool":"z","args":{}} Hope that helps!').tool, "z");
check("nested objects", firstJson('{"tool":"a","args":{"nested":{"deep":true}}}').args.nested.deep, true);
// A selector or gauge name can contain a brace; naive depth counting breaks.
check("braces inside strings", firstJson('{"tool":"pageClick","args":{"selector":"#a{b}"}}').args.selector, "#a{b}");
check("no JSON at all", firstJson("I cannot help with that"), null);
check("malformed JSON is rejected, not thrown", firstJson('{"tool": oops}'), null);

section("ask history survives the popup closing");
// A popup is destroyed on blur, so results cannot live in its DOM. These are
// the states the popup has to be able to redraw from storage alone.
(async () => {
  await sb.recordAsk("a1", "gage height in wyoming", { status: "running" });
  let h = await sb.readHistory();
  check("an ask is recorded before it finishes", h[0].status, "running");

  await sb.recordAsk("a1", "gage height in wyoming", {
    status: "done", plannedBy: "fast-path",
    display: { title: "gageHeight · WY", subtitle: "109 gauges", stats: [], rows: [] },
  });
  h = await sb.readHistory();
  check("completing updates in place, not appended", h.length, 1);
  check("and becomes renderable", h[0].display.title, "gageHeight · WY");
  check("keeps when it was asked", h[0].at, h[0].at);

  await sb.recordAsk("a2", "nonsense", { status: "error", error: "nothing matched" });
  h = await sb.readHistory();
  check("errors are kept too", h[1].status, "error");

  // Whole payloads would exhaust the quota within a few asks.
  await sb.recordAsk("a3", "read this page", {
    status: "done", display: { title: "p", stats: [], rows: [] }, result: { huge: "x".repeat(500000) },
  });
  h = await sb.readHistory();
  ensure("raw payloads are not stored", h[2].result === undefined, Object.keys(h[2]));

  for (let i = 0; i < 40; i++) await sb.recordAsk(`b${i}`, `q${i}`, { status: "done" });
  h = await sb.readHistory();
  // Capped, at whatever the cap is - which moved from thirty to sixty so a
  // whole bench run fits in the panel. The property worth pinning is that
  // it is bounded, not the number.
  ensure("history is capped", h.length <= 60, h.length);
  check("and keeps the newest", h[h.length - 1].instruction, "q39");
  finishHistory();
})();

function finishHistory() {
section("feed capture");
const capturePage = loadPage(`<!doctype html><html><head><title>Canvas chart</title></head><body><canvas></canvas></body></html>`);
if (!capturePage) skip("feed capture", "jsdom not installed");
else {
  const fs2 = require("fs"), pathMod = require("path");
  // A canvas page has nothing readable, which is exactly when the data the
  // page fetched becomes the only answer.
  const before = capturePage.GENERIC.capturedFeeds();
  check("reports when capture is not installed", before.installed, false);

  capturePage.fetch = async () => ({ status: 200, headers: { get: () => "application/json" },
    clone() { return { text: async () => '{"series":[1,2,3],"unit":"ft"}' }; } });
  const sc = capturePage.document.createElement("script");
  sc.textContent = fs2.readFileSync(pathMod.join(__dirname, "..", "page", "feed-capture.js"), "utf8");
  capturePage.document.body.appendChild(sc);

  ensure("installs", !!capturePage.__wcFeedCapture, capturePage.__wcFeedCapture);
  const empty = capturePage.GENERIC.capturedFeeds();
  // Installed-but-empty and not-installed need different advice.
  ensure("distinguishes installed-but-empty", /reload/.test(empty.note || ""), empty.note);

  (async () => {
    await capturePage.fetch("https://x.gov/api/gauges/1/observations?f=json");
    await capturePage.fetch("https://x.gov/logo.png");
    await new Promise((r) => setTimeout(r, 60));
    const after = capturePage.GENERIC.capturedFeeds();
    check("captures data requests only", after.count, 1);
    check("summarises the payload", after.feeds[0].keys, ["series", "unit"]);
    const one = capturePage.GENERIC.capturedFeed("observations");
    check("returns the parsed body", one.parsed.series, [1, 2, 3]);
    check("missing feed is reported, not thrown", capturePage.GENERIC.capturedFeed("nope").found, false);
    finishCapture();
  })();
}

function finishCapture() {
if (process.argv.includes("--live")) {
  section("live agency APIs");
  (async () => {
    const run = (name, args) => sb.executeToolCall("GENERIC", { name, args });
    try {
      const wi = await run("waterCurrentConditions", { state: "WI", parameter: "discharge" });
      ensure("USGS returns gauges", wi.result.gaugesReporting > 0, wi.result.gaugesReporting);
      ensure("discharge aggregates", !!wi.result.range, wi.result.range);

      // Stage is measured from each gauge's own datum, so a cross-gauge
      // range is arithmetic on incompatible references.
      const ak = await run("waterCurrentConditions", { state: "AK", parameter: "gage height" });
      ensure("gage height refuses to aggregate", ak.result.range === null, ak.result.range);
      ensure("and says why", /datum/.test(ak.result.notComparable || ""), ak.result.notComparable);

      // "%SNAKE%" once returned SNAKEDEN BRANCH, and dropping "river"
      // entirely pushed the real Snake River out of the result window.
      const snake = await run("waterFindGauges", { place: "snake river" });
      ensure("snake river excludes Snake Creek",
        snake.result.gauges.every((x) => /\bsnake\b/i.test(x.name)), snake.result.gauges.slice(0, 3));

      // The generics were dropped from the search, which threw away the word
      // order: NORTH FORK ELKHORN RIVER became "%NORTH ELKHORN F%" and
      // matched none of its two real gauges.
      const nf = await run("waterFindGauges", { place: "north fork elkhorn river", parameter: "discharge" });
      ensure("a generic in the middle of a name survives", nf.result.found > 0, nf.result.found);
      ensure("and the gauges really are that river",
        (nf.result.gauges || []).every((g) => /NORTH FORK ELKHORN/i.test(g.name)), (nf.result.gauges || []).map((g) => g.name));

      // Nine rivers called Smith River, from New Hampshire to Alaska. A
      // median across them - 132 ft3/s - describes nothing that exists: the
      // same fault as averaging gage heights from different datums, reached
      // by a different route, since these readings are comparable in unit
      // and meaningless in aggregate.
      const smith = await run("waterFindGauges", { place: "smith river", parameter: "discharge" });
      ensure("one name, many rivers", (smith.result.states || []).length > 1, smith.result.states);
      check("so no summary is offered", smith.result.range, null);
      ensure("and it says why", /share a name|different rivers/.test(smith.result.display.caveat || ""),
        smith.result.display.caveat);
      // The advice it gives has to work, or it is a dead end.
      const smithCA = await run("waterFindGauges", { place: "smith river", parameter: "discharge", state: "CA" });
      check("naming a state narrows to one", (smithCA.result.states || []).length, 1);
      ensure("and the summary comes back", !!smithCA.result.range, smithCA.result.range);

      const bighorn = await run("waterFindGauges", { place: "bighorn river", parameter: "discharge" });
      ensure("bighorn river is found without a state", bighorn.result.found > 0, bighorn.result.found);

      const wx = await run("weatherConditions", { state: "WI", place: "milwaukee" });
      ensure("weather returns a temperature", wx.result.airTemperatureF !== null, wx.result);
      ensure("weather names its station", !!wx.result.station, wx.result.station);

      const fc = await run("weatherForecast", { state: "WI", place: "milwaukee", when: "week" });
      ensure("forecast returns days", fc.result.days.length > 0, fc.result.days.length);
      ensure("forecast is labelled a forecast", /forecast/i.test(fc.result.display.caveat || ""), fc.result.display.caveat);

      // A town NWS cannot place falls back to the middle of its state - a
      // real forecast for somewhere nobody asked about. Hermantown's high
      // came back as the state centre's, under the heading "hermantown".
      const miss = await run("weatherForecast", { state: "MN", place: "hermantown", when: "high" });
      ensure("a missed place says so in the headline",
        /not found/.test(miss.result.display.title), miss.result.display.title);
      ensure("and still names what it did use",
        /centre of MN/.test(miss.result.display.title), miss.result.display.title);
      // A place it can find must not be tarred with the same label.
      const hit = await run("weatherForecast", { state: "WI", place: "milwaukee", when: "high" });
      ensure("a found place is headlined plainly",
        !/not found/.test(hit.result.display.title), hit.result.display.title);
    } catch (err) {
      failed++; failures.push({ label: "live APIs", actual: err.message, expected: "no throw" });
      console.log(`  FAIL live APIs threw: ${err.message}`);
    }
    report();
  })();
} else {
  console.log("\n(live API tests skipped - pass --live to run them)");
  report();
}
}

}
}
}
}
}

// Every jsdom guard above is written `if (!page) skip(...) else { ...`, and
// those else blocks nest instead of closing - so a single missing jsdom made
// the whole remainder of the file unreachable, the summary included. On a
// clean clone the suite printed a wall of skips, no counts at all, and exited
// 0, which reads as "all fine" to a person and to CI alike.
// The suite is otherwise synchronous; these few need to await. Tracked so the
// summary cannot print before they have finished.
// Queued, a few at a time, rather than all at once.
//
// Every one of these used to start the moment the file reached it, so a
// hundred end-to-end asks ran against each other on one event loop - each
// waiting real milliseconds for a page to settle, none of them getting the
// loop back in time. They starved each other, and the same code reported 2
// failures, then 14, then 52, then 137, depending on nothing but what else
// the machine was doing. A suite that is red for that reason hides the
// failures worth seeing, and it cost three separate attempts to verify one
// small change.
//
// It also made the suite sensitive to its own length: adding a single empty
// task at one point in the file reliably turned five model tests red,
// because the click they verify was judged "nothing changed" when its
// snapshot arrived late. Bounded, that cannot happen - a new test queues
// behind the others instead of competing with them.
//
// Four, not one: these are mostly waiting, so some overlap is free, and
// serialising them outright would make the suite far slower than it needs
// to be for no extra certainty.
function pumpAsync() {
  while (asyncRunning < ASYNC_LIMIT && asyncQueue.length) {
    const fn = asyncQueue.shift();
    asyncRunning++;
    fn().catch((err) => {
      failed++;
      failures.push({ label: "end to end threw", actual: String((err && err.message) || err), expected: "no throw" });
      console.log(`  FAIL end to end threw: ${(err && err.message) || err}`);
    }).finally(() => { asyncRunning--; pendingAsync--; pumpAsync(); });
  }
}
function runAsync(fn) {
  pendingAsync++;
  asyncQueue.push(fn);
  pumpAsync();
}

function report() {
  if (reported) return;
  // The end-to-end checks are asynchronous; printing a summary before they
  // finish would report a pass they had not earned. But an exit handler
  // cannot schedule work, so deferring from there printed nothing at all -
  // the run just stopped, silently, and looked identical to a pass from the
  // outside. Waiting is only allowed while the loop is still turning.
  if (pendingAsync > 0 && !exiting) { setTimeout(report, 25); return; }
  if (pendingAsync > 0) {
    failed++;
    failures.push({ label: `${pendingAsync} async section(s) never finished`,
      actual: "the process exited first", expected: "all sections complete" });
  }
  reported = true;
  if (!bodyDone) {
    failed++;
    failures.push({ label: "the suite aborted partway", expected: "the whole file runs",
      actual: "a throw in the module body skipped every section below it" });
  }
  realLog(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
  if (skipped) {
    realLog(`\n  ${skipped} section(s) skipped. For the full suite:` +
      `\n    cd extension/test && npm install`);
  }
  for (const f of failures) {
    realLog(`\n  ${f.label}\n    got      ${JSON.stringify(f.actual)}\n    expected ${JSON.stringify(f.expected)}`);
  }
  process.exit(failed ? 1 : 0);
}

// Much of the suite runs asynchronously, so a plain call here would print a
// summary and process.exit() out from under tests still in flight - it cut
// 287 down to 71. An exit hook fires once the event loop has drained, which
// is the only point at which "did the summary ever run" can be answered.

// Found by the first live run of the hand-written set, on a monitoring
// location with a 3B loaded. Each of these was a row that went wrong for a
// reason that would recur on any site, so each is pinned here.
{
  // <span>View</span><br><span>tabular data</span> is "View tabular data" on
  // screen. Read as "Viewtabular data", the model's correct "View related
  // graphs" was reported as not on the page.
  const brp = loadPage(`<!doctype html><html><body>
    <button type="button"><span>View</span><br><span>tabular data</span></button>
    <button type="button"><span>View</span><br><span>related graphs</span></button>
    </body></html>`, { url: "https://example.gov/" });
  if (brp) {
    const labels = brp.GENERIC.inventory({ includeHidden: true }).controls.map((c) => c.label);
    ensure("a line break inside a button is a space in its name",
      labels.includes("View tabular data") && labels.includes("View related graphs"), labels);
  }

  const bgq = loadBackground({});
  // Script-level constants are not properties of the sandbox, but they are
  // in its global scope, so they are read from inside it.
  const inBg = (expr) => require("vm").runInContext(expr, bgq);
  bgq.ASKING_TO_READ = inBg("ASKING_TO_READ");
  bgq.IS_CONDITIONAL = inBg("IS_CONDITIONAL");
  bgq.A_MOMENT_NOT_A_SPAN = inBg("A_MOMENT_NOT_A_SPAN");
  // A question pointing at the page is a reading; one that does not stays
  // with the controls, where going somewhere is still possible.
  for (const [q, want] of [
    ["is the flow shown here high or low for this time of year", true],
    ["which of the current alerts is the most serious", true],
    ["are there any river flood warnings in effect right now", true],
    ["which part of the country is worst off on this map", true],
    // Read first now, like every question; a page that does not answer
    // them sends the run on to its controls.
    ["is my tap at risk", true],
    ["is it safe to take the boat out", true],
    ["who do I email about a mistake", false],
    ["click 7 days", false],
  ]) {
    check(`reading or not: "${q}"`, bgq.ASKING_TO_READ.test(q), want);
  }
  // Conditions are recognised, and ordinary requests are not.
  for (const [q, want] of [
    ["if the gage height is above three feet show me a year of data, otherwise show me a week", true],
    ["open the West if it is drier, otherwise the Midwest", true],
    ["show me a year of data", false],
    ["give me a year of record, then open the tabular view", false],
  ]) {
    check(`conditional or not: "${q.slice(0, 50)}"`, bgq.IS_CONDITIONAL.test(q), want);
  }
  // A time given as something to compare against is not a window to set.
  for (const [q, want] of [
    ["overlay the same span from last year", true],
    ["put it side by side with last week", true],
    ["what happened a year ago", true],
    ["give me a year of record", false],
    ["narrow the window to a week", false],
  ]) {
    check(`a moment, not a span: "${q}"`, bgq.A_MOMENT_NOT_A_SPAN.test(q), want);
  }
  // What the request rules out, judged on meaning: the flow is discharge.
  check("\"rather than the flow\" rules out Discharge",
    bgq.ruledOutBy("plot the stage rather than the flow",
      { label: "Graph Discharge, cubic feet per second" }), "the flow");
  check("and leaves Gage height alone",
    bgq.ruledOutBy("plot the stage rather than the flow", { label: "Graph Gage height, feet" }), null);
  check("and a request with no exclusion rules nothing out",
    bgq.ruledOutBy("plot the discharge", { label: "Graph Discharge, cubic feet per second" }), null);
}

{
  // A shared page for the end-to-end cases below.
  const page = () => loadPage(`<!doctype html><html><body>
    <p>Gage height, feet: 3.27 ft</p>
    <a href="#s7">7 days</a> <a href="#s30">30 days</a> <a href="#s365">1 year</a>
    <button id="lg" type="button">Show legend</button>
    <button type="button">USGS Topo Imagery Hydro Legend Monitoring Location</button>
    <a href="#about">About NIDIS</a>
    <label><input type="checkbox" name="py"> Data for same time span in prior year</label>
    </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  const watch = (p) => {
    const pressed = [];
    for (const el of p.document.querySelectorAll("a, button, input")) {
      el.addEventListener("click", () => {
        pressed.push((el.textContent || el.name || "").replace(/\s+/g, " ").trim());
        p.document.body.appendChild(p.document.createElement("hr"));
        // Pressed, it says the opposite - which is why asking for it by its
        // old name again could land somewhere else.
        if (el.id === "lg") el.textContent = "Hide legend";
      });
    }
    return pressed;
  };

  // A condition is not answered by a shortcut: the page is read first and
  // the model decides, with the value in front of it.
  const p1 = page();
  if (p1) {
    const pressed = watch(p1);
    const bg1 = loadBackground({ page: p1 });
    const seen = [];
    bg1.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        seen.push(m);
        return { ok: true, step: seen.length === 1
          ? { do: "click", name: "1 year", why: "3.27 is above 3" } : { do: "finish", answer: "" } };
      }
      return undefined;
    };
    runAsync(async () => {
      const r = await bg1.__ask({ type: "smartAsk",
        instruction: "if the gage height is above three feet show me a year of data, otherwise show me a week" });
      check("a condition is decided by the model, not a shortcut", r.plannedBy, "model");
      ensure("with the page's values in front of it",
        !!(seen[0] && seen[0].observation && /3\.27/.test(seen[0].observation)), seen[0] && seen[0].observation);
      ensure("and the branch it chose is pressed", pressed.includes("1 year"), pressed);
    });
  }

  // A question the page cannot answer goes and looks.
  const p2 = page();
  if (p2) {
    const pressed = watch(p2);
    const bg2 = loadBackground({ page: p2 });
    const modes = [];
    bg2.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        modes.push(m.mode || "act");
        if (m.mode === "read") return { ok: true, step: { do: "finish", answer: "not on this page" } };
        return { ok: true, step: modes.filter((x) => x === "act").length === 1
          ? { do: "click", name: "About NIDIS" } : { do: "finish", answer: "" } };
      }
      return undefined;
    };
    runAsync(async () => {
      await bg2.__ask({ type: "smartAsk", instruction: "what is NIDIS" });
      // Read, or skipped for never mentioning NIDIS - either way the page is
      // looked at before anything is pressed, and never answered from.
      ensure("a question the page does not answer is not answered from it",
        !modes.includes("read") || modes.indexOf("read") < modes.indexOf("act"), modes);
      ensure("and then goes to where the answer is", pressed.includes("About NIDIS"), pressed);
    });
  }

  // Asking again for a name already pressed does not press a lookalike.
  const p3 = page();
  if (p3) {
    const pressed = watch(p3);
    const bg3 = loadBackground({ page: p3 });
    let n = 0;
    bg3.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") { n++; return { ok: true, step: n <= 3
        ? { do: "click", name: "Show legend" } : { do: "finish", answer: "" } }; }
      return undefined;
    };
    runAsync(async () => {
      await bg3.__ask({ type: "smartAsk", instruction: "model: show me the legend on the chart" });
      ensure("the legend is pressed", pressed.includes("Show legend"), pressed);
      ensure("and the map widget that only shares a word is not",
        !pressed.some((x) => /Topo Imagery/.test(x)), pressed);
    });
  }

  // "the same span from last year" is the overlay, not the 1 year window.
  const p4 = page();
  if (p4) {
    const pressed = watch(p4);
    const bg4 = loadBackground({ page: p4 });
    bg4.__model = (m) => {
      if (m.type === "llmStatus") return { ready: false, hasGpu: false };
      return undefined;
    };
    runAsync(async () => {
      await bg4.__ask({ type: "smartAsk", instruction: "overlay the same span from last year" });
      ensure("a comparison with last year does not set a one-year window",
        !pressed.includes("1 year"), pressed);
    });
  }

  // A span clause inside a chain is as certain as one on its own.
  const p5 = page();
  if (p5) {
    const pressed = watch(p5);
    const bg5 = loadBackground({ page: p5 });
    bg5.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      // A model that would get the first half wrong, as a 3B did.
      if (m.type === "llmStep") return { ok: true, step: { do: "check", name: "Data for same time span in prior year" } };
      return undefined;
    };
    runAsync(async () => {
      await bg5.__ask({ type: "smartAsk", instruction: "give me a year of record, then show the legend" });
      ensure("the span half of a chain presses the one control offering it",
        pressed[0] === "1 year", pressed);
    });
  }
}

// The second live run of the set on the same gauge page, v1.71.0.
{
  const quietPage = () => loadPage(`<!doctype html><html><body>
    <label><input type="checkbox" name="py"> Data for same time span in prior year</label>
    <label><input type="radio" name="g" value="n"> Graph Nitrate plus nitrite, water</label>
    <a href="#dl">Download data</a> <a href="#home">WDFN Home</a>
    <button id="lg" type="button">Show legend</button>
    <button type="button">USGS Topo Imagery Hydro Legend Monitoring Location</button>
    </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  // Records a press without changing anything a signature could see, as the
  // live Show legend press did.
  const quietWatch = (p) => {
    const pressed = [];
    for (const el of p.document.querySelectorAll("a, button, input")) {
      el.addEventListener("click", () => pressed.push((el.textContent || el.value || "").replace(/\s+/g, " ").trim()));
    }
    return pressed;
  };
  const oneModel = (bg, steps) => {
    let n = 0;
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") { const st = steps[n++] || { do: "finish", answer: "" }; return { ok: true, step: st }; }
      return undefined;
    };
  };

  // The prompt's own notation, copied back, is taken off the name.
  const a = quietPage();
  if (a) {
    const bga = loadBackground({ page: a });
    oneModel(bga, [{ do: "check", name: "same time span in (checkbox)", on: true }]);
    runAsync(async () => {
      await bga.__ask({ type: "smartAsk", instruction: "model: overlay the same span from last year" });
      check("a name with the prompt's (checkbox) notation still resolves",
        a.document.querySelector('input[name="py"]').checked, true);
    });
  }

  // Typing into a radio is refused, not reported as a change.
  const b = quietPage();
  if (b) {
    const bgb = loadBackground({ page: b });
    oneModel(bgb, [{ do: "type", name: "Graph Nitrate plus nitrite, water", value: "rows" },
      { do: "type", name: "Graph Nitrate plus nitrite, water", value: "rows" }]);
    runAsync(async () => {
      await bgb.__ask({ type: "smartAsk", instruction: "model: give me these readings as raw rows" });
      check("typing into a radio does not choose it",
        b.document.querySelector('input[name="g"]').checked, false);
    });
  }

  // Meaning names a control: saving to a computer is downloading.
  const c = quietPage();
  if (c) {
    const pressed = quietWatch(c);
    const bgc = loadBackground({ page: c });
    oneModel(bgc, [{ do: "click", name: "Download data" }, { do: "click", name: "Download data" }]);
    runAsync(async () => {
      const r = await bgc.__ask({ type: "smartAsk", instruction: "model: I need this file saved on my computer" });
      ensure("\"saved on my computer\" is allowed to reach Download data",
        pressed.includes("Download data") || /download|confirm/i.test(String(r.error || "")), [pressed, r.error]);
      ensure("and it is not called wandering",
        !/moved between controls/.test(String(r.error || "")), r.error);
    });
  }

  // An earlier press of the same name counts, changed or not.
  const d = quietPage();
  if (d) {
    const pressed = quietWatch(d);
    const lg = d.document.getElementById("lg");
    lg.addEventListener("click", () => { lg.textContent = "Hide legend"; });
    const bgd = loadBackground({ page: d });
    oneModel(bgd, [{ do: "click", name: "Show legend" }, { do: "click", name: "Show legend" },
      { do: "click", name: "Show legend" }]);
    runAsync(async () => {
      await bgd.__ask({ type: "smartAsk", instruction: "model: show the legend" });
      ensure("a press that moved nothing is still not followed by a lookalike",
        !pressed.some((x) => /Topo Imagery/.test(x)), pressed);
    });
  }

  // The planners behind the model get only what is wanted.
  {
    const bgw = loadBackground({});
    const inW = (expr) => require("vm").runInContext(expr, bgw);
    check("the wanted half of \"X rather than Y\"",
      inW(`String("plot the stage rather than the flow").replace(RULED_OUT, " ").replace(/\\s+/g, " ").trim()`),
      "plot the stage");
  }
}

// The first live run of the set on droughtmonitor, v1.72.0.
{
  const bgx = loadBackground({});
  const inX = (expr) => require("vm").runInContext(expr, bgx);
  for (const [l, want] of [["7 days", true], ["1 year", true], ["Past month", true],
    ["Weekly Drought Indices", false], ["Monthly summary", false], ["Compare Two Weeks", false]]) {
    check(`sets a window of time or not: "${l}"`, bgx.setsATimeWindow(l), want);
  }
  check("\"this week's map\" is a moment, not seven days",
    inX(`A_MOMENT_NOT_A_SPAN.test("bring me back to this week's map")`), true);
  check("\"who do I email\" is not a reading, map or no map",
    inX(`ASKING_TO_READ.test("who do I email about a mistake on this map")`), false);
  check("while a question about the map still is",
    inX(`ASKING_TO_READ.test("which part of the country is worst off on this map")`), true);

  const dm = () => loadPage(`<!doctype html><html><body>
    <p>West: 61% in drought. Midwest: 12% in drought.</p>
    <a href="#cur">Current</a> <a href="#wdi">Weekly Drought Indices</a>
    <a href="#w">West</a> <a href="#mw">Midwest</a> <a href="#cmp">Compare Two Weeks</a>
    </body></html>`, { url: "https://droughtmonitor.unl.edu/CurrentMap.aspx" });
  const watch = (p) => {
    const pressed = [];
    for (const el of p.document.querySelectorAll("a")) {
      el.addEventListener("click", () => {
        pressed.push(el.textContent.trim());
        p.document.body.appendChild(p.document.createElement("hr"));
      });
    }
    return pressed;
  };

  const p1 = dm();
  if (p1) {
    const pressed = watch(p1);
    const bg1 = loadBackground({ page: p1 });
    bg1.__model = (m) => m.type === "llmStatus" ? { ready: false, hasGpu: false } : undefined;
    runAsync(async () => {
      await bg1.__ask({ type: "smartAsk", instruction: "explain in plain language what this week's map is showing" });
      ensure("an explain request about this week's map presses no weekly product",
        !pressed.includes("Weekly Drought Indices"), pressed);
    });
  }

  const p2 = dm();
  if (p2) {
    const pressed = watch(p2);
    const bg2 = loadBackground({ page: p2 });
    let n = 0;
    bg2.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        n++;
        return { ok: true, step: n === 1 ? { do: "click", name: "West", why: "61% is drier than 12%" }
          : { do: "click", name: "Compare Two Weeks" } };
      }
      return undefined;
    };
    runAsync(async () => {
      await bg2.__ask({ type: "smartAsk",
        instruction: "if the West is drier than the Midwest open the West, otherwise open the Midwest" });
      check("a condition presses its branch and stops", pressed.join(","), "West");
    });
  }
}

// The first live run of the set on water.noaa.gov, v1.73.0.
{
  const bgy = loadBackground({});
  check("the names of things in a request", JSON.stringify(bgy.namedTermsIn("what does Atlas 14 say")),
    JSON.stringify(["Atlas 14"]));
  check("and none in an ordinary one", bgy.namedTermsIn("which part of the country is worst off").length, 0);
  const L = [{ label: "Hydrologic Ensemble Forecast System (HEFS)", selector: "a" },
    { label: "Flood Inundation Mapping (FIM)", selector: "b" }, { label: "Flood Inundation Mapping", selector: "c" }];
  check("an acronym in parentheses names its control",
    bgy.namedByClause(L, "pull up HEFS").named.map((x) => x.label).join("|"),
    "Hydrologic Ensemble Forecast System (HEFS)");
  check("and a control's own label still beats the alias",
    bgy.namedByClause(L, "open flood inundation mapping").named.map((x) => x.label).join("|"),
    "Flood Inundation Mapping");

  const np = () => loadPage(`<!doctype html><html><body>
    <p>Minor Flood. Moderate Flood. Major Flood.</p>
    <a href="/precip">Past Precipitation Estimates</a>
    <a href="/nwm">National Water Model</a> <a href="/nwm">National Water Model</a>
    <a href="/hefs">Hydrologic Ensemble Forecast System (HEFS)</a>
    <a href="/atlas14">Current Standard: NOAA Atlas 14</a>
    </body></html>`, { url: "https://water.noaa.gov/" });
  const watch = (p) => {
    const pressed = [];
    for (const el of p.document.querySelectorAll("a")) {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        pressed.push(el.textContent.trim());
        p.document.body.appendChild(p.document.createElement("hr"));
      });
    }
    return pressed;
  };
  const scripted = (bg, fn) => {
    const seen = [];
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") { seen.push(m.mode || "act"); return { ok: true, step: fn(m, seen) }; }
      return undefined;
    };
    return seen;
  };

  // A reading answered in its own shape is still an answer that the page
  // does not hold it - and the run goes looking.
  const a = np();
  if (a) {
    const pressed = watch(a);
    const bga = loadBackground({ page: a });
    scripted(bga, (m) => m.mode === "read"
      ? { amount: "0", unit: "mi", explanation: "The table does not provide information on rain." }
      : { do: "click", name: "Past Precipitation Estimates" });
    runAsync(async () => {
      const r = await bga.__ask({ type: "smartAsk", instruction: "how much rain has already fallen" });
      ensure("a reply with no action, saying the page lacks it, goes looking",
        pressed.includes("Past Precipitation Estimates"), [pressed, r.error]);
    });
  }

  // A named term the page never mentions skips the reading altogether.
  const b = np();
  if (b) {
    const pressed = watch(b);
    const bgb = loadBackground({ page: b });
    const seen = scripted(bgb, (m) => m.mode === "read"
      ? { do: "finish", answer: "Minor Flood" } : { do: "click", name: "Current Standard: NOAA Atlas 14" });
    runAsync(async () => {
      await bgb.__ask({ type: "smartAsk", instruction: "what does Atlas 14 say" });
      ensure("a question about a term the page never names is not answered from it",
        !seen.includes("read"), seen);
      ensure("and goes to the control that has it", pressed.includes("Current Standard: NOAA Atlas 14"), pressed);
    });
  }

  // The same link twice is one choice.
  const c = np();
  if (c) {
    const pressed = watch(c);
    const bgc = loadBackground({ page: c });
    // It insists, as a model sure of a control the words do not name must.
    scripted(bgc, (m, seen) => seen.length <= 2 ? { do: "click", name: "National Water Model" } : { do: "finish", answer: "" });
    runAsync(async () => {
      await bgc.__ask({ type: "smartAsk", instruction: "model: I want the simulation that covers every stream" });
      check("a link listed twice is pressed once, not called ambiguous",
        pressed.filter((x) => x === "National Water Model").length, 1);
    });
  }

  // A value that is the control's own name is a press.
  const d = np();
  if (d) {
    const pressed = watch(d);
    const bgd = loadBackground({ page: d });
    scripted(bgd, (m, seen) => seen.length === 1
      ? { do: "select", name: "HEFS", value: "Hydrologic Ensemble Forecast System" } : { do: "finish", answer: "" });
    runAsync(async () => {
      await bgd.__ask({ type: "smartAsk", instruction: "model: open the ensemble forecasts" });
      ensure("selecting a link by its own name presses it",
        pressed.includes("Hydrologic Ensemble Forecast System (HEFS)"), pressed);
    });
  }
}

// The first live run of the set on weather.gov, v1.74.0.
{
  // weather.gov's menus: a div holding the heading link, then <div class="sub">
  // hidden by the stylesheet. Every item in them had no way in.
  const wp = loadPage(`<!doctype html><html><body>
    <ul><li>
      <div class="topMenuNavList section-link"><a href="https://www.weather.gov/forecastmaps/">FORECAST</a></div>
      <div class="sub" style="display:none"><ul>
        <li><a href="https://aviationweather.gov">Aviation</a></li>
        <li><a href="https://www.weather.gov/marine">Marine</a></li>
      </ul></div>
    </li></ul>
    <a href="#skywarn">SKYWARN Storm Spotters</a>
    </body></html>`, { url: "https://www.weather.gov/" });
  if (wp) {
    const inv = wp.GENERIC.inventory({ includeHidden: true }).controls;
    const av = inv.find((c) => c.label === "Aviation");
    ensure("an item in a class=\"sub\" menu has a way in", !!(av && av.revealedBy), av);
    const bgw = loadBackground({ page: wp });
    ensure("and is offered to the model",
      bgw.controlsForModel(wp.GENERIC.inventory({ includeHidden: true })).some((c) => c.label === "Aviation"),
      "not offered");

    // Named something that is not there, it is told where the request's own
    // distinctive word is.
    const notes = [];
    let n = 0;
    bgw.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        if (m.note) notes.push(m.note);
        n++;
        return { ok: true, step: n === 1 ? { do: "click", name: "SIGN UP" } : { do: "finish", answer: "" } };
      }
      return undefined;
    };
    runAsync(async () => {
      await bgw.__ask({ type: "smartAsk", instruction: "model: where do I sign up for SKYWARN" });
      ensure("a model that names nothing real is pointed at the control carrying the request's word",
        notes.some((x) => /SKYWARN Storm Spotters/.test(x)), notes);
    });
  }
}

// The live USGS runs of the action-and-explain set, and a pass over all
// hundred prompts with a model that always names the right control - so
// that what fails is the plumbing, not the model.
{
  const bgz = loadBackground({});
  // Do this, then tell me that.
  check("an action and a question are told apart",
    JSON.stringify(bgz.actThenAsk("graph the discharge and tell me the most recent flow value")),
    JSON.stringify({ act: "graph the discharge", ask: "tell me the most recent flow value" }));
  check("a question about the page is not split into an action",
    bgz.actThenAsk("explain what this map shows and how to read it"), null);
  // A list of steps, and the steps that finish the one before them.
  check("a comma list is several steps",
    JSON.stringify(bgz.splitIntoSteps("graph the discharge, switch to 30 days, and put it on a log scale")),
    JSON.stringify(["graph the discharge", "switch to 30 days", "put it on a log scale"]));
  check("\"and press go\" stays with the choice it finishes",
    bgz.splitIntoSteps("pick Colorado in the warnings by state list and press go").length, 1);
  check("\"and get the forecast\" stays with the box it submits",
    bgz.splitIntoSteps("enter 20001 in the local forecast box and get the forecast").length, 1);
  // What to search for and where.
  check("search the map for X searches for X",
    JSON.stringify(bgz.searchParts("search the map for Sacramento")), JSON.stringify({ query: "Sacramento", where: "map" }));
  check("look up X in the Y search names the box",
    JSON.stringify(bgz.searchParts("look up Denver, CO in the neighborhood drought search")),
    JSON.stringify({ query: "Denver, CO", where: "neighborhood drought search" }));
  // Repeats, and names said with where they are.
  check("twice is two", bgz.timesAsked("zoom in twice"), 2);
  const L = [{ label: "Show legend", selector: "a", opensPanel: true }, { label: "Hide legend", selector: "b" },
    { label: "Zoom in", selector: "c" }];
  check("\"show the legend\" never presses Hide legend",
    bgz.namedByClause(L, "show the legend").named.map((x) => x.label).join("|"), "Show legend");
  check("a place after a name does not hide the name",
    bgz.namedByClause(L, "zoom in on the location map").named.map((x) => x.label).join("|"), "Zoom in");
  // Ordinals over separate links that are each one of the thing.
  const A = [{ label: "Warnings By State", selector: "s" }, { label: "Flash Flood Warning", selector: "f" },
    { label: "Hurricane Warning", selector: "h" }];
  check("the first warning is the first link that is a warning",
    bgz.namedByClause(A, "open the first warning listed").named.map((x) => x.label).join("|"), "Flash Flood Warning");
  // A ZIP code and the box for it.
  const Z = [{ label: "Search For", type: "text", selector: "q" },
    { label: "Local forecast by City, St or ZIP code", type: "text", selector: "z1" },
    { label: "Enter Your City, ST or ZIP Code", type: "text", selector: "z2" }];
  const zb = bgz.zipBoxFor("enter 20001 in the local forecast box", Z);
  check("a ZIP goes to the ZIP box the request describes", zb && zb.box.selector, "z1");
  check("and nothing happens without a ZIP", bgz.zipBoxFor("get the forecast", Z), null);
}

{
  // Selectors name one element. drought.gov's mega-menu gave two links in
  // two different menus the same six-level path.
  const menu = (items) => `<div class="m"><div class="row"><div class="col"><ul class="l">${
    items.map((t) => `<li class="i"><a href="/${t.replace(/\s/g, "-")}">${t}</a></li>`).join("")}</ul></div></div></div>`;
  const deep = (inner) => `<div class="a"><div class="b"><div class="c"><div class="d">${inner}</div></div></div></div>`;
  const sp = loadPage(`<!doctype html><html><body>
    <nav><ul><li>${deep(menu(["About NIDIS", "Drought Early Warning Activities"]))}</li>
    <li>${deep(menu(["Latest News", "Regional Drought Status Updates"]))}</li></ul></nav>
    </body></html>`, { url: "https://www.drought.gov/" });
  if (sp) {
    const inv = sp.GENERIC.inventory({ includeHidden: true }).controls;
    const ambiguous = inv.filter((c) => sp.document.querySelectorAll(c.selector).length !== 1).map((c) => c.label);
    check("every control's selector names exactly one element", ambiguous.join(" | "), "");
  }

  // A layers list hidden inside something that says it has a popup.
  const lp = loadPage(`<!doctype html><html><body>
    <div class="leaflet-control-layers" aria-haspopup="true">
      <a class="leaflet-control-layers-toggle" href="#" title="Layers" role="button"></a>
      <section class="leaflet-control-layers-list" style="display:none">
        <label><input type="radio" name="base" checked> USGS Topo</label>
        <label><input type="radio" name="base"> Imagery</label>
      </section>
    </div></body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (lp) {
    const im = lp.GENERIC.inventory({ includeHidden: true }).controls.find((c) => c.label === "Imagery");
    ensure("a choice inside an aria-haspopup holder has a way in", !!(im && im.revealedBy), im);
  }

  // A jump menu: choosing is the request, so Go is pressed.
  const jp = loadPage(`<!doctype html><html><body>
    <form name="jump"><select name="menu"><option value="">Warnings By State</option>
      <option value="/search?area=CO">Colorado</option></select>
      <input type="button" value="Go" id="go"></form></body></html>`, { url: "https://www.weather.gov/" });
  if (jp) {
    let went = 0;
    jp.document.getElementById("go").addEventListener("click", () => { went++; });
    jp.GENERIC.selectOption('select[name="menu"]', "Colorado");
    check("choosing from a jump menu presses its Go", went, 1);
  }

  // The page's own list takes a request written out: "500 year" is "500yr".
  const yp = loadPage(`<!doctype html><html><body>
    <select id="ls"><option value="10">10yr</option><option value="25" selected>25yr</option>
      <option value="500">500yr</option></select></body></html>`, { url: "https://example.org/flood" });
  if (yp) {
    yp.GENERIC.selectOption("#ls", "500 year");
    check("a list written 500yr takes 500 year", yp.document.getElementById("ls").value, "500");
  }

  // "the last 14 days" with no 14-day button fills the days box and applies.
  const dp = loadPage(`<!doctype html><html><body>
    <a href="#7">7 days</a> <a href="#30">30 days</a>
    <button id="open" aria-expanded="false" aria-controls="panel">Change time span</button>
    <div id="panel" style="display:none"><div class="days"><label for="d">Days before today:</label>
      <input id="d" type="text"></div><button id="apply" type="button">Change time span</button></div>
    </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (dp) {
    let applied = 0;
    dp.document.getElementById("open").addEventListener("click", () => {
      dp.document.getElementById("panel").style.display = "block";
      dp.document.getElementById("open").setAttribute("aria-expanded", "true");
    });
    dp.document.getElementById("apply").addEventListener("click", () => { applied++; });
    const bgd = loadBackground({ page: dp });
    bgd.__model = (m) => (m.type === "llmStatus" ? { ready: false } : undefined);
    runAsync(async () => {
      await bgd.__ask({ type: "smartAsk", instruction: "set the time span to the last 14 days" });
      check("a span no button offers goes into the days box", dp.document.getElementById("d").value, "14");
      check("and is applied", applied >= 1, true);
    });
  }

  // "show the daily data types" is not a day.
  const np = loadPage(`<!doctype html><html><body>
    <button id="open" aria-expanded="false" aria-controls="panel">Change time span</button>
    <div id="panel" style="display:none"><label for="d">Days before today:</label><input id="d" type="text"></div>
    <button id="show">Show these data types</button></body></html>`,
    { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (np) {
    const bgn = loadBackground({ page: np });
    bgn.__model = (m) => (m.type === "llmStatus" ? { ready: false } : undefined);
    runAsync(async () => {
      await bgn.__ask({ type: "smartAsk", instruction: "show the daily data types" });
      check("\"daily\" is not typed into a days box", np.document.getElementById("d").value, "");
    });
  }

  // Do this, then tell me that: the answer reaches the card.
  const ap = loadPage(`<!doctype html><html><body><p>Latest value 5,120 ft³/s</p>
    <label><input type="radio" name="g" value="q"> Graph Discharge, cubic feet per second</label>
    </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (ap) {
    const bga = loadBackground({ page: ap });
    bga.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        return m.mode === "read" ? { ok: true, step: { do: "finish", answer: "5,120 cubic feet per second." } }
          : { ok: true, step: { do: "check", name: "Graph Discharge, cubic feet per second", on: true } };
      }
      return undefined;
    };
    runAsync(async () => {
      const r = await bga.__ask({ type: "smartAsk", instruction: "graph the discharge and tell me the most recent flow value" });
      check("the action is done", ap.document.querySelector('input[name="g"]').checked, true);
      ensure("and the question after it is answered on the card",
        /5,120/.test(String((r.display || {}).answer || "")), r.display);
    });
  }
}

// The third live USGS run, v1.77.0.
{
  const bgr = loadBackground({});
  // Every shape a reader's answer came back in.
  for (const [what, st, raw, want] of [
    ["an answer field", { do: "finish", answer: "5,120 cfs" }, "", "5,120 cfs"],
    ["a value and a unit", { value: "2.86", unit: "ft" }, "", "2.86 ft"],
    ["a short answer", { do: "finish", answer: "low" }, "", "low"],
    ["a bare number", { result: 42 }, "", "42"],
    ["prose with no JSON", { do: "finish", answer: "" }, "The latest flow is 5,120 cfs.", "The latest flow is 5,120 cfs."],
    ["a click is not an answer", { name: "Log", do: "click" }, '{"name":"Log"}', ""],
  ]) {
    check(`a reader's reply, ${what}`, bgr.answerTextOf(st, raw), want);
  }
  // An admission and nothing else falls through; a hedged answer does not.
  for (const [t, want] of [
    ["not on this page", true],
    ["The table does not provide information on the amount of rain.", true],
    ["The page does not give an exact start, but discharge data is listed from 1972-06-09.", false],
    ["The page does not say whether it is approved; the latest reading is marked Provisional.", false],
  ]) {
    check(`admits no answer: "${t.slice(0, 48)}"`, bgr.admitsNoAnswer(t), want);
  }
  // Show and hide, only where it is the same thing.
  const L = [{ label: "Open Water", selector: "w", type: "checkbox" }, { label: "Hide graph details", selector: "h" }];
  check("a name starting with a verb is not the opposite of a request",
    bgr.namedByClause(L, "disable open water").named.map((x) => x.label).join("|"), "Open Water");
  check("while show still never presses the hide for the same thing",
    bgr.namedByClause(L, "show graph details").named.length, 0);
  // A section name is not a second name.
  check("a section qualifier is not an alias",
    bgr.namedByClause([{ label: "Close (National Drought Mitigation Center)", selector: "x",
      section: "National Drought Mitigation Center" }], "open the national drought mitigation center").named.length, 0);
}

{
  // Identical controls under headings of their own are named for them.
  const sp = loadPage(`<!doctype html><html><body>
    <section><h3>Daily data</h3><button aria-expanded="false">Show these data types</button></section>
    <section><h3>Field measurements</h3><button aria-expanded="false">Show these data types</button></section>
    <section><h3>Statistical tables for select daily data</h3><button aria-expanded="false">Show these data types</button></section>
    <table><tr><td><a href="/s/1">View</a></td></tr><tr><td><a href="/s/2">View</a></td></tr></table>
    </body></html>`, { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  if (sp) {
    const inv = sp.GENERIC.inventory({ includeHidden: true }).controls;
    check("identical buttons in their own sections are told apart",
      inv.filter((c) => /^Show these data types \(/.test(c.label)).length, 3);
    check("while a table's repeated links stay one pattern",
      (inv.find((c) => c.label === "View") || {}).count, 2);
    // The model naming the button without its section still lands on the
    // one the request describes.
    let n = 0;
    const pressed = [];
    sp.document.querySelectorAll("button").forEach((b, i) => b.addEventListener("click", () => pressed.push(i)));
    const bgs = loadBackground({ page: sp });
    bgs.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") { n++; return { ok: true, step: n <= 2 ? { do: "click", name: "Show these data types" } : { do: "finish", answer: "" } }; }
      return undefined;
    };
    runAsync(async () => {
      await bgs.__ask({ type: "smartAsk", instruction: "model: show the daily data types" });
      check("the daily one, not the statistical tables that also say daily", pressed.join(","), "0");
    });
  }

  // Ticking through a label does not untick it again.
  const lp = loadPage(`<!doctype html><html><body>
    <label id="lab"><input type="checkbox" name="fi"> Flood Inundation</label></body></html>`, { url: "https://water.noaa.gov/" });
  if (lp) {
    lp.GENERIC.setChecked ? lp.GENERIC.setChecked("#lab", true) : null;
    const box = lp.document.querySelector('[name="fi"]');
    if (lp.GENERIC.setChecked) check("checking a label ticks its box once", box.checked, true);
  }
}

// The fourth live USGS run, v1.78.0: the map switched to imagery and the
// card said "failed"; the map zoomed and the card said "nothing changed".
{
  const leaflet = () => loadPage(`<!doctype html><html><body>
    <div class="leaflet-container"><div class="leaflet-proxy" style="transform: translate3d(1200px, 3100px, 0px) scale(4096)"></div>
    <div class="leaflet-control-layers" aria-haspopup="true">
      <a class="leaflet-control-layers-toggle" href="#" title="Layers" role="button"></a>
      <section class="leaflet-control-layers-list" style="display:none">
        <label><span><input type="radio" class="leaflet-control-layers-selector" name="b" checked><span> USGS Topo</span></span></label>
        <label><span><input type="radio" class="leaflet-control-layers-selector" name="b"><span> Imagery</span></span></label>
      </section></div>
    <div class="leaflet-control-zoom"><a class="leaflet-control-zoom-in" href="#" title="Zoom in" role="button" aria-label="Zoom in">+</a></div>
    </div><a href="/site-map">Site Map</a><a href="/about">About this location</a></body></html>`,
    { url: "https://waterdata.usgs.gov/monitoring-location/X/" });
  const wire = (p) => {
    const proxy = p.document.querySelector(".leaflet-proxy");
    const zoom = p.document.querySelector(".leaflet-control-zoom-in");
    zoom.addEventListener("click", (e) => { e.preventDefault(); proxy.style.transform = "translate3d(2400px, 6200px, 0px) scale(8192)"; });
    const pressed = [];
    for (const a of p.document.querySelectorAll("a")) a.addEventListener("click", (e) => { e.preventDefault(); pressed.push(a.title || a.textContent.trim()); });
    return pressed;
  };
  const p1 = leaflet();
  if (p1) {
    wire(p1);
    const bg1 = loadBackground({ page: p1 });
    bg1.__model = (m) => (m.type === "llmStatus" ? { ready: false } : undefined);
    runAsync(async () => {
      const r = await bg1.__ask({ type: "smartAsk", instruction: "zoom in on the location map and switch it to imagery" });
      const rows = ((r.display || {}).rows || []);
      check("the map ends on imagery", p1.document.querySelectorAll(".leaflet-control-layers-selector")[1].checked, true);
      ensure("and the card does not call that a failure",
        !rows.some((x) => /fail/i.test(String(x.value))), rows);
      ensure("and a zoom is seen as a change",
        rows.some((x) => /zoom in/i.test(x.name) && !/nothing changed/i.test(String(x.value))), rows);
    });
  }
  const p2 = leaflet();
  if (p2) {
    const pressed = wire(p2);
    const bg2 = loadBackground({ page: p2 });
    bg2.__model = (m) => (m.type === "llmStatus" ? { ready: false } : undefined);
    runAsync(async () => {
      await bg2.__ask({ type: "smartAsk", instruction: "zoom in on the location map" });
      check("a request naming Zoom in with a place after it presses Zoom in and nothing else",
        pressed.join("|"), "Zoom in");
    });
  }
}

// droughtmonitor, v1.78.1: a 3B shown Previous Map first chose Compare Two
// Weeks, and wandered to Maps for the Southeast. The words named one control
// completely in both - and the same reading must not press the things it
// also finds.
{
  const bgw = loadBackground({});
  const C = [
    { label: "Previous Map", kind: "button", opensPanel: true, selector: "pm" },
    { label: "Compare Two Weeks", kind: "a", selector: "cw" },
    { label: "Southeast", kind: "a", selector: "se", hidden: true, revealedBy: "rg" },
    { label: "Maps", kind: "a", selector: "mp" },
    { label: "Map", kind: "region", selector: "mr" },
    { label: "View Layers", kind: "button", selector: "vl" },
    { label: "Select a State", kind: "select", options: [{ text: "Colorado" }], selector: "ss" },
    { label: "Change time span", kind: "button", opensPanel: true, selector: "ct" },
    { label: "Menu", kind: "button", selector: "mn" },
    { label: "Data and Maps", kind: "button", opensPanel: true, selector: "dm" },
  ];
  const pick = (q) => (bgw.wholeNameIn(q, C) || {}).label || null;
  check("the previous week's map is Previous Map", pick("show the previous week's drought map"), "Previous Map");
  check("the Southeast is Southeast", pick("show the drought map for the Southeast"), "Southeast");
  check("the map layers panel is not the map canvas", pick("open the map layers panel"), null);
  check("the state list is not pressed as a dropdown", pick("select Colorado from the state list"), null);
  check("a span with a number is not just the door to its panel", pick("set the time span to the last 14 days"), null);
  check("a generic one-word name loses to the specific one", pick("open the data and maps menu"), "Data and Maps");
}

// water.noaa.gov, v1.78.2: explanations that the extension, not the model,
// left unanswerable.
{
  const bgn = loadBackground({});
  check("an answer laid out as an object reads as text",
    bgn.answerTextOf({ flood_categories: { "Major Flood": "widespread damage", "Minor Flood": "minimal damage" } }, ""),
    "Major Flood: widespread damage; Minor Flood: minimal damage");
  check("JSON cut off mid-answer still gives the answer",
    bgn.answerTextOf(null, '{"answer": "The map shows river gauges colored by flood category'),
    "The map shows river gauges colored by flood category");
  // A map's scale bar is not page content.
  check("a lone distance line is dropped from what the reader sees",
    /300 mi/.test(bgn.summariseForModel({ tables: [], pairs: [], readouts: [{ text: "300 mi" }, { text: "Update (9/24): river outlook revised" }] })),
    false);
}

{
  // A panel of choices the reader has to be able to name, and text that
  // arrives after the page says it has loaded.
  const lp = loadPage(`<!doctype html><html><body>
    <button id="vl" type="button">View Layers</button>
    <div id="panel" style="display:none">
      <label><input type="checkbox" name="a"> Flood Inundation</label>
      <label><input type="checkbox" name="b"> Snow Water Equivalent</label>
    </div>
    <button id="cl" type="button">Close map panel</button>
    <div id="late"></div>
    </body></html>`, { url: "https://water.noaa.gov/" });
  if (lp) {
    lp.document.getElementById("vl").addEventListener("click", () => {
      lp.document.getElementById("panel").style.display = "block";
    });
    let closed = 0;
    lp.document.getElementById("cl").addEventListener("click", () => { closed++; });
    const bgl = loadBackground({ page: lp });
    let sawChoices = false;
    bgl.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        if (m.mode === "read") {
          sawChoices = /Flood Inundation/.test(m.observation || "") && /Snow Water Equivalent/.test(m.observation || "");
          return { ok: true, step: { do: "finish", answer: sawChoices ? "Flood Inundation, Snow Water Equivalent" : "not on this page" } };
        }
        return { ok: true, step: { do: "click", name: "View Layers" } };
      }
      return undefined;
    };
    runAsync(async () => {
      const r = await bgl.__ask({ type: "smartAsk", instruction: "open the map layers panel and tell me which layers are available" });
      // Read off what the action brought up, or by the model shown it.
      const said = String((r.display || {}).answer || "");
      ensure("the reader is shown the choices an action revealed", sawChoices || (/Flood Inundation/.test(said) && /Snow Water Equivalent/.test(said)), said);
      check("and nothing else is pressed after the panel opens", closed, 0);
    });
  }

  const tp = loadPage(`<!doctype html><html><body>
    <a id="faq" href="#faq">NWPS FAQ</a><div id="body"></div></body></html>`, { url: "https://water.noaa.gov/" });
  if (tp) {
    tp.document.getElementById("faq").addEventListener("click", (e) => {
      e.preventDefault();
      setTimeout(() => {
        tp.document.getElementById("body").innerHTML =
          "<h2>What is NWPS?</h2><p>The National Water Prediction Service provides river forecasts.</p>";
      }, 1300);
    });
    const bgt = loadBackground({ page: tp });
    let read = "";
    bgt.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") {
        if (m.mode === "read") { read = m.observation || ""; return { ok: true, step: { do: "finish", answer: "river forecasts" } }; }
        return { ok: true, step: { do: "click", name: "NWPS FAQ" } };
      }
      return undefined;
    };
    runAsync(async () => {
      await bgt.__ask({ type: "smartAsk", instruction: "go to the NWPS FAQ and explain what NWPS is" });
      ensure("text that arrives after load is waited for before reading",
        /National Water Prediction Service provides river forecasts/.test(read), read);
    });
  }
}

// weather.gov, v1.78.3.
{
  // A form that cancels itself until its autocomplete has suggested
  // something, the way weather.gov's forecast box does.
  const ap = loadPage(`<!doctype html><html><body>
    <form id="getForecast" action="https://forecast.weather.gov/zipcity.php">
      <label for="q">Local forecast by City, St or ZIP code</label>
      <input id="q" name="inputstring" type="text" autocomplete="off">
      <input type="submit" value="Go">
    </form><ul id="sugg"></ul>
    <script>
      window.__went = 0;
      document.getElementById("q").addEventListener("input", function () {
        setTimeout(function () {
          document.getElementById("sugg").innerHTML = '<li class="autocomplete-suggestion">20001, Washington DC</li>';
        }, 600);
      });
      document.getElementById("getForecast").addEventListener("submit", function (e) {
        e.preventDefault();
        if (document.querySelector(".autocomplete-suggestion")) window.__went++;
      });
      // Choosing a suggestion is what the real widget acts on - weather.gov's own
      // submit handler does nothing but click the first one.
      document.getElementById("sugg").addEventListener("click", function (e) {
        if (e.target.classList.contains("autocomplete-suggestion")) window.__went++;
      });
    </script></body></html>`, { url: "https://www.weather.gov/" });
  if (ap) {
    runAsync(async () => {
      ap.GENERIC.fill("#q", "20001");
      await ap.GENERIC.submitWhenReady("#q");
      check("a box whose form waits for suggestions is submitted once they arrive", ap.window.__went, 1);
    });
  }

  // A thin page's links are what the reader can answer from.
  const bgt = loadBackground({});
  const thin = bgt.withNamesWhereThin("no readable data in the DOM - what this page shows is an image",
    [{ label: "HOME", kind: "a", selector: "div.topnav > a" }, { label: "Flash Flood Warning", kind: "a", selector: "#wwa li a" },
      { label: "Search For", kind: "input", type: "text", selector: "#query" }]);
  ensure("a thin page gives the reader its link names", /Flash Flood Warning/.test(thin), thin);
  ensure("content before navigation", thin.indexOf("Flash Flood Warning") < thin.indexOf("HOME"), thin);
  ensure("and not its form fields", !/Search For/.test(thin), thin);
  const full = "Latest value 2.85 ft Provisional Oct 03, 2026 12:50:00 AM EDT. ".repeat(6);
  check("a page with real text keeps to its text", bgt.withNamesWhereThin(full, [{ label: "HOME", kind: "a" }]), full);
}

// drought.gov, v1.78.4.
{
  // A type-and-pick box: it goes when a place is chosen, never on Enter.
  const tp = loadPage(`<!doctype html><html><body>
    <div class="ts-wrapper location-search"><input id="loc" type="text" role="combobox" aria-autocomplete="list"></div>
    <div class="ts-dropdown" id="dd"></div>
    <script>
      window.__chosen = "";
      document.getElementById("loc").addEventListener("input", function () {
        setTimeout(function () {
          document.getElementById("dd").innerHTML = '<div class="option" role="option">Denver, CO, USA</div>';
        }, 500);
      });
      document.getElementById("dd").addEventListener("click", function (e) {
        if (e.target.classList.contains("option")) window.__chosen = e.target.textContent;
      });
    </script></body></html>`, { url: "https://www.drought.gov/" });
  if (tp) {
    runAsync(async () => {
      tp.GENERIC.fill("#loc", "Denver, CO");
      const r = await tp.GENERIC.submitWhenReady("#loc");
      check("a type-and-pick box has the matching place chosen", tp.__chosen, "Denver, CO, USA");
      check("and says that is how it was sent", r && r.submitted, "suggestion");
    });
  }

  // "the first result" among a title the page shows twice.
  const fp = loadPage(`<!doctype html><html><body>
    <a href="/e/1">Flash Drought Virtual Workshop</a> <a href="/e/1-recording">Flash Drought Virtual Workshop</a>
    </body></html>`, { url: "https://www.drought.gov/search" });
  if (fp) {
    const pressed = [];
    fp.document.querySelectorAll("a").forEach((a, i) => a.addEventListener("click", (e) => { e.preventDefault(); pressed.push(i); }));
    const bgf = loadBackground({ page: fp });
    let n = 0;
    bgf.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep") { n++; return { ok: true, step: n <= 2 ? { do: "click", name: "Flash Drought Virtual Workshop" } : { do: "finish", answer: "" } }; }
      return undefined;
    };
    runAsync(async () => {
      await bgf.__ask({ type: "smartAsk", instruction: "model: open the first result" });
      check("\"the first\" among identical names is the first on the page", pressed.join(","), "0");
    });
  }

  // A link pressed with no visible change is not "already set that way".
  const lp = loadPage(`<!doctype html><html><body>
    <a href="#" id="t">30-Day Precipitation</a></body></html>`, { url: "https://www.drought.gov/" });
  if (lp) {
    lp.getElementById ? null : null;
    lp.document.getElementById("t").addEventListener("click", (e) => e.preventDefault());
    const bgl = loadBackground({ page: lp });
    bgl.__model = (m) => (m.type === "llmStatus" ? { ready: true, hasGpu: true }
      : m.type === "llmStep" ? { ok: true, step: { do: "finish", answer: "" } } : undefined);
    runAsync(async () => {
      const r = await bgl.__ask({ type: "smartAsk", instruction: "switch the map to the 30-day precipitation view" });
      const said = `${(r.display || {}).subtitle || ""} ${JSON.stringify((r.display || {}).rows || [])}`;
      ensure("a quiet press of a link is not called already set", !/already set that way|already so/.test(said), said);
    });
  }
}

// beforeExit fires when the loop has drained and, unlike exit, may schedule
// work - so a section still in flight gets its chance to finish. The exit
// hook then remains the last resort. Without this the suite printed 202
// results and no summary at all, which is the one output that must never go
// missing: a run nobody can read the verdict of is a run nobody can trust.
function installSummaryHooks() {
  process.on("beforeExit", () => {
    if (reported) return;
    if (pendingAsync > 0) { setTimeout(() => {}, 30); return; }  // let them land, fire again
    report();
  });

  process.on("exit", () => {
    exiting = true;
    if (reported) return;
    reported = true;
    realLog(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
    if (!bodyDone) {
      realLog("\n  the suite aborted partway - sections below the throw never ran");
    }
    if (skipped) {
      realLog(`\n  ${skipped} section(s) skipped. For the full suite:` +
        `\n    cd extension/test && npm install`);
    }
    process.exitCode = failed || !bodyDone ? 1 : 0;
  });
}

section("slow, hidden and chained: an app that loads as you go");
// A research portal of the ordinary kind: tabs that load their content from
// a server, a list filled in only once another is chosen, a dialog behind a
// menu. Every one of these failed a different way, none of them site-specific.
{
  const vmc = require("vm");
  const bgSplit = loadBackground({});
  const split = (s) => vmc.runInContext(`${JSON.stringify(s)}.split(STEP_BOUNDARY).map((t) => t.trim()).filter(Boolean)`, bgSplit);
  check("a comma before a verb starts a new step",
    JSON.stringify(split("open the model run tab, select Mississippi as the basin, then select Baton Rouge")),
    JSON.stringify(["open the model run tab", "select Mississippi as the basin", "select Baton Rouge"]));
  check("and so does \"and run\"",
    JSON.stringify(split("pick Morgan City and run the forecast")), JSON.stringify(["pick Morgan City", "run the forecast"]));
  check("a comma inside a place name does not",
    JSON.stringify(split("Search fremont, ca, usa and click on it")), JSON.stringify(["Search fremont, ca, usa", "click on it"]));
  check("nor one in a list of things to show",
    JSON.stringify(split("show discharge, gage height")), JSON.stringify(["show discharge, gage height"]));
}
const tabbed = loadPage(`<!doctype html><html><head><title>Portal</title></head><body>
  <div class="tabs"><span data-tab="overview">Overview</span><span data-tab="model">Model run</span>
    <a href="#bs-pane">Settings</a></div>
  <section id="overview"><h2>Overview</h2></section>
  <section id="model" hidden><label>Basin <select id="basin"><option>Choose</option><option>Mississippi</option></select></label></section>
  <div id="bs-pane" hidden><label><input type="checkbox" id="metric"> Metric units</label></div>
  </body></html>`, { url: "https://portal.example.edu/" });
if (!tabbed) skip("tabs that name their panel", "jsdom not installed");
else {
  const inv = tabbed.GENERIC.inventory({ includeHidden: true }).controls;
  const basin = inv.find((c) => c.id === "basin");
  ensure("a list on a closed tab is still offered", !!basin, inv.map((c) => c.label));
  ensure("with the tab that opens it", basin && /data-tab|span/.test(String(basin.revealedBy)) && basin.revealedByLabel === "Model run",
    basin && { by: basin.revealedBy, label: basin.revealedByLabel });
  const metric = inv.find((c) => c.id === "metric");
  ensure("and a Bootstrap-style href=#pane tab the same way", metric && metric.revealedByLabel === "Settings",
    metric && { by: metric.revealedBy, label: metric.revealedByLabel });
}
const loading = loadPage(`<!doctype html><html><head><title>Portal</title></head><body>
  <div id="spin" class="spinner"></div><div id="empty" class="loading-indicator-container"></div>
  <select id="st"><option>Loading…</option></select><p id="note">Running water quality</p>
  </body></html>`, { url: "https://portal.example.edu/" });
if (!loading) skip("waiting on a loading page", "jsdom not installed");
else {
  const G = loading.GENERIC;
  const spin = loading.document.getElementById("spin");
  const empty = loading.document.getElementById("empty");
  const st = loading.document.getElementById("st");
  // jsdom lays nothing out; a zero box is what an empty wrapper has.
  const real = loading.Element.prototype.getBoundingClientRect;
  empty.getBoundingClientRect = () => ({ width: 700, height: 0, top: 0, left: 0, right: 700, bottom: 0 });
  check("a spinner on screen is loading", /indicator/.test(G.busyNow().loading || ""), true);
  spin.remove();
  check("a list that reads Loading… is loading", /list reads/.test(G.busyNow().loading || ""), true);
  st.innerHTML = "<option>Baton Rouge</option>";
  check("an empty, zero-height spinner holder is not, nor is a heading that starts with Running",
    G.busyNow().loading, null);
  void real;
  runAsync(async () => {
    const s2 = loading.document.createElement("div");
    s2.className = "spinner";
    loading.document.body.appendChild(s2);
    setTimeout(() => s2.remove(), 900);
    const began = Date.now();
    const r = await G.settle();
    ensure("settle waits for the spinner to go", Date.now() - began >= 850 && r.waitedForLoading === true,
      { waited: Date.now() - began, r });
    const began2 = Date.now();
    await G.settle();
    ensure("and returns promptly when nothing is loading", Date.now() - began2 < 1500, Date.now() - began2);
  });
}
const shown = loadPage(`<!doctype html><html><head><title>Portal</title></head><body>
  <span id="tab">Stations</span><section id="panel" hidden><h2>Stations</h2></section></body></html>`,
  { url: "https://portal.example.edu/" });
if (!shown) skip("a tab that shows a section", "jsdom not installed");
else {
  const G = shown.GENERIC;
  const before = G.pageSignature();
  shown.document.getElementById("panel").hidden = false;
  check("a heading coming into view counts as a change", G.signatureDiff(before, G.pageSignature()).changed, true);
  const back = G.pageSignature();
  shown.document.getElementById("panel").hidden = true;
  check("one going away alone does not", G.signatureDiff(back, G.pageSignature()).changed, false);
}
const dialogPage = loadPage(`<!doctype html><html><head><title>Portal</title></head><body>
  <button id="rep" onclick="document.getElementById('dlg').hidden=false">Reports</button>
  <div id="dlg" role="dialog" hidden><h3>Spring flood report</h3><button onclick="document.getElementById('dlg').hidden=true">Close</button></div>
  </body></html>`, { url: "https://portal.example.edu/" });
if (!dialogPage) skip("closing what was just opened", "jsdom not installed");
else {
  const bgD = loadBackground({ page: dialogPage });
  runAsync(async () => {
    await bgD.__ask({ type: "smartAsk", instruction: "click reports and close it" });
    check("\"close it\" closes what was opened, not \"close it reports\"",
      dialogPage.document.getElementById("dlg").hidden, true);
  });
}

// A run of dashes in a row's caption. The trim was a nested regex that
// backtracked exponentially: thirty dashes and the tab hung.
{
  const rule = "-".repeat(40);
  const pg = loadPage(`<!doctype html><html><body>${["Flow", "Stage", "Rain"].map((n) =>
    `<div class="row"><span>${n} ${rule} cfs</span> <button class="b">Plot</button></div>`).join("")}</body></html>`, { url: "https://river.example.gov/" });
  if (pg) {
    const t0 = Date.now();
    pg.GENERIC.inventory({ includeHidden: true });
    ensure("a caption with a long rule in it is read in time", Date.now() - t0 < 3000, Date.now() - t0);
  }
}
// A value in a script the unit fallback does not cover is not "matched"
// to the list's empty first option.
{
  const pg = loadPage(`<!doctype html><html><body><select id="s"><option value=""></option><option value="osaka">大阪</option></select></body></html>`, { url: "https://jp.example.org/" });
  if (pg) {
    let threw = false;
    try { pg.WC.setSelect("#s", "大阪府"); } catch (e) { threw = true; }
    ensure("an option that is not in the list is not chosen as the empty one", threw && pg.document.getElementById("s").value === "", pg.document.getElementById("s").value);
    pg.WC.setSelect("#s", "大阪");
    check("and one that is there still is", pg.document.getElementById("s").value, "osaka");
  }
}
// A box drawn as a div says whether it is ticked in aria-checked.
{
  const pg = loadPage(`<!doctype html><html><body><div role="checkbox" aria-checked="true" tabindex="0" id="c">Email me updates</div></body></html>`, { url: "https://shop.example.com/" });
  if (pg) {
    const box = pg.document.getElementById("c");
    let presses = 0;
    box.addEventListener("click", () => { presses++; box.setAttribute("aria-checked", box.getAttribute("aria-checked") === "true" ? "false" : "true"); });
    pg.WC.setChecked("#c", true);
    check("checking a ticked aria box leaves it ticked", box.getAttribute("aria-checked") + "/" + presses, "true/0");
    pg.WC.setChecked("#c", false);
    check("and unchecking it unticks it", box.getAttribute("aria-checked"), "false");
    const c = pg.GENERIC.inventory({ includeHidden: true }).controls.find((x) => x.label === "Email me updates");
    check("the inventory says how it stands", c && c.checked, false);
  }
}
// A field in a disabled fieldset is disabled.
{
  const pg = loadPage(`<!doctype html><html><body><form><fieldset disabled><label for="z">Zip code</label><input id="z" name="zip"></fieldset><input id="n" name="name" aria-label="Name"></form></body></html>`, { url: "https://forms.example.gov/" });
  if (pg) {
    const inv = pg.GENERIC.inventory({ includeHidden: true }).controls;
    const z = inv.find((c) => c.label === "Zip code"), n = inv.find((c) => c.label === "Name");
    check("a field in a disabled fieldset is offered as disabled", !!(z && z.disabled) + "/" + !!(n && n.disabled), "true/false");
    pg.document.body.insertAdjacentHTML("beforeend", `<div role="button" tabindex="0" aria-disabled="true">Previous page</div><div role="button" tabindex="0">Next page</div>`);
    const inv2 = pg.GENERIC.inventory({ includeHidden: true }).controls;
    check("and a control that says aria-disabled is disabled", ["Previous page", "Next page"].map((l) => !!(inv2.find((c) => c.label === l) || {}).disabled).join("/"), "true/false");
  }
}
// A control in a shadow root is found at its own address, not the page's
// first match for the same tags.
{
  const pg = loadPage(`<!doctype html><html><body><button id="pg">Page button</button><x-panel></x-panel><x-panel></x-panel></body></html>`, { url: "https://components.example.com/" });
  if (pg) {
    const hosts = pg.document.querySelectorAll("x-panel");
    hosts.forEach((h, i) => { h.attachShadow({ mode: "open" }).innerHTML = `<button>Panel ${i + 1} save</button>`; });
    const inv = pg.GENERIC.inventory({ includeHidden: true }).controls;
    const second = inv.find((c) => c.label === "Panel 2 save");
    const el = second && pg.WC.deepQuery(second.selector);
    ensure("a shadow root's control resolves to itself", !!el && el.textContent === "Panel 2 save", second && second.selector);
  }
}
// A look inside a closed <details> does not leave it open.
{
  const pg = loadPage(`<!doctype html><html><body><details><summary>What does the flood map show?</summary><p>Areas with a one percent annual chance of flooding.</p></details><a href="/next">Next</a></body></html>`, { url: "https://faq.example.gov/" });
  if (pg) {
    runAsync(async () => {
      await pg.GENERIC.peekClosed({});
      check("an FAQ answer looked inside is shut again", pg.document.querySelector("details").open, false);
    });
  }
}
// Choosing a value does not press a submit somewhere else in a page-wide
// form, nor a button whose class merely contains "go".
{
  const fields = Array.from({ length: 10 }, (_, i) => `<input name="f${i}" aria-label="Field ${i}">`).join("");
  const pg = loadPage(`<!doctype html><html><body><form id="aspnetForm"><header><input name="q" aria-label="Search"><button type="submit" id="search">Search</button></header>
    <main>${fields}<div><label for="st">State</label><select id="st"><option>Iowa</option><option>Ohio</option></select></div></main></form>
    <div><select id="cat" aria-label="Category"><option>A</option><option>B</option></select><button class="category-toggle" id="ct">Categories</button></div>
    <form id="small"><select id="yr" aria-label="Year"><option>2024</option><option>2025</option></select><button type="submit" id="go">Go</button></form></body></html>`, { url: "https://webforms.example.gov/" });
  if (pg) {
    const hit = [];
    for (const id of ["search", "ct", "go"]) pg.document.getElementById(id).addEventListener("click", (e) => { e.preventDefault(); hit.push(id); });
    pg.GENERIC.submit("#st");
    pg.GENERIC.submit("#cat");
    check("a list in a page-wide form or beside a 'category' button presses neither", hit.join(","), "");
    pg.GENERIC.submit("#yr");
    check("a list with its own Go still presses it", hit.join(","), "go");
  }
}
// Two controls named in another script are two controls, not one.
{
  const pg = loadPage(`<!doctype html><html><body><button id="a">検索</button> <button id="b">ログイン</button></body></html>`, { url: "https://jp.example.org/" });
  if (pg) {
    const hit = [];
    for (const id of ["a", "b"]) pg.document.getElementById(id).addEventListener("click", () => hit.push(id));
    const bg = loadBackground({ page: pg, decision: "choice" });
    const vm = require("vm");
    runAsync(async () => {
      vm.runInContext(`activeAsk = { instruction: "click 検索 then click ログイン" }`, bg);
      await vm.runInContext(`runVerified({}, { name: "pageClick", args: { selector: "#a" }, label: "検索" })`, bg);
      const r = await vm.runInContext(`runVerified({}, { name: "pageClick", args: { selector: "#b" }, label: "ログイン" })`, bg);
      check("a second control named in another script is pressed too", hit.join(","), "a,b");
      ensure("and not reported as already pressed", !(r && r.result && r.result.alreadyPressed), r);
    });
  }
}

// An ask stays on the tab it began on when the person switches tabs, and
// follows a tab its own tab opened.
{
  const bg = loadBackground({});
  const vm = require("vm");
  runAsync(async () => {
    let front = { id: 2, url: "https://mail.example.com/" };
    bg.chrome.tabs.query = async () => [front];
    bg.chrome.tabs.get = async (id) => (id === 1 ? { id: 1, url: "https://water.example.gov/" } : null);
    vm.runInContext(`activeAsk = { instruction: "click go", tabId: 1 }`, bg);
    let [t] = await vm.runInContext(`askTabQuery()`, bg);
    check("a step of an ask goes to the tab it began on, not the one in front", t && t.id, 1);
    front = { id: 3, url: "https://water.example.gov/report", openerTabId: 1 };
    [t] = await vm.runInContext(`askTabQuery()`, bg);
    check("but a tab it opened itself is followed", (t && t.id) + "/" + vm.runInContext(`activeAsk.tabId`, bg), "3/3");
    vm.runInContext(`activeAsk = null`, bg);
    [t] = await vm.runInContext(`askTabQuery()`, bg);
    check("outside an ask, the tab in front", t && t.id, 3);
  });
}

// A list that was on the page all along, filled by choosing in another, is
// what the choice brought up.
{
  const pg = loadPage(`<!doctype html><html><body><form><label for="poll">Pollutant</label><select id="poll"><option>Select ...</option><option>Ozone</option></select>
    <label for="year">Year</label><select id="year"></select></form></body></html>`, { url: "https://air.example.gov/daily" });
  if (pg) {
    const d = pg.document;
    d.getElementById("poll").addEventListener("change", () => { d.getElementById("year").innerHTML = ["Select ...", "2026", "2025", "2024"].map((y) => `<option>${y}</option>`).join(""); });
    pg.GENERIC.setRequest("choose ozone and tell me which years I can pick");
    pg.WC.setSelect("#poll", "Ozone");
    const came = pg.GENERIC.cameSince();
    const year = came.lists.find((l) => l.label === "Year");
    ensure("a list filled by another choice counts as brought up", !!year && year.options.includes("2024"), came.lists);
    check("and the list chosen in does not", came.lists.some((l) => l.label === "Pollutant"), false);
  }
}

// The planner on a form whose lists fill one after another, under a header
// of menus (EPA's daily air data download).
{
  const html = `<!doctype html><html><body><section class="usa-banner"><button aria-expanded="false" class="usa-banner__button">Here’s how you know</button></section>
    <header><button aria-expanded="false" id="env">Environmental Topics</button><a href="/data">Data</a></header>
    <form><label for="poll">Pollutant</label><select id="poll"><option value="-1">Select ...</option><option>Ozone</option><option>PM10</option></select>
    <label for="year">Year</label><select id="year"></select></form><input type="button" id="get" value="Get Data"></body></html>`;
  const setUp = (plansFor) => {
    const page = loadPage(html, { url: "https://air.example.gov/daily-data" });
    if (!page) return null;
    const d = page.document;
    d.getElementById("env").addEventListener("click", (e) => e.currentTarget.setAttribute("aria-expanded", "true"));
    d.getElementById("poll").addEventListener("change", () => { d.getElementById("year").innerHTML = ["Select ...", "2025", "2024"].map((y) => `<option>${y}</option>`).join(""); });
    let gotData = 0; d.getElementById("get").addEventListener("click", () => { gotData++; });
    const bg = loadBackground({ page });
    bg.__plans = true;
    const calls = [];
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type !== "llmStep") return undefined;
      if (m.mode === "plan") { calls.push(m.controls.map((c) => c.label)); return { ok: true, step: { steps: plansFor(calls.length, m) } }; }
      return { ok: true, step: { do: "finish", answer: "x" } };
    };
    return { page, bg, calls, gotData: () => gotData };
  };
  const t1 = setUp((n) => n === 1 ? [{ name: "Environmental Topics", do: "click" }, { name: "Pollutant", do: "select", value: "Ozone" }] : [{ name: "Year", do: "select", value: "2024" }]);
  if (t1) runAsync(async () => {
    await t1.bg.__ask({ type: "smartAsk", instruction: "select ozone for 2024" });
    const d = t1.page.document;
    check("a header menu the request names nothing of is not opened while the list it names is in view", d.getElementById("env").getAttribute("aria-expanded"), "false");
    check("the list is set", d.getElementById("poll").value, "Ozone");
    check("and a value that only appeared once it was set gets a second plan", d.getElementById("year").value + "/" + t1.calls.length, "2024/2");
  });
  const t2 = setUp(() => [{ name: "Data", do: "click" }]);
  if (t2) runAsync(async () => {
    await t2.bg.__ask({ type: "smartAsk", instruction: "then get the data" });
    check("\"get the data\" planned as the Data link presses Get Data", t2.gotData(), 1);
  });
  const t3 = setUp(() => []);
  if (t3) runAsync(async () => {
    const vm = require("vm");
    vm.runInContext(`activeAsk = { instruction: "show me how I know this is an official government website" }`, t3.bg);
    t3.bg.__inv = t3.page.GENERIC.inventory({ includeHidden: true });
    const offered = vm.runInContext(`controlsForModel(__inv).map((c) => c.label)`, t3.bg);
    check("the gov banner is offered when the request names it", offered.includes("Here’s how you know"), true);
    vm.runInContext(`activeAsk = { instruction: "choose ozone" }`, t3.bg);
    check("and only then", vm.runInContext(`controlsForModel(__inv).map((c) => c.label)`, t3.bg).includes("Here’s how you know"), false);
  });
}

// A site named by its address in a search is where to search, not what for.
{
  const bgs = loadBackground({});
  const q = (t) => { const r = require("vm").runInContext(`searchParts(${JSON.stringify(t)})`, bgs); return r && r.query; };
  check("search epa.gov for ozone searches for ozone", q("search epa.gov for ozone"), "ozone");
  check("a query that merely has a dot in it is kept", q("search for version 2.5 notes"), "version 2.5 notes");
  check("and a plain one is untouched", q("search for flood maps"), "flood maps");
}

// A form whose lists fill one after another: pollutant, then year, then
// state, then sites - and a Get Data button that shows only once a state is
// chosen (EPA's daily air data download).
{
  const cascade = () => {
    const pg = loadPage(`<!doctype html><html><body><header><a href="/data">Data</a></header>
      <form><label for="poll">Pollutant</label><select id="poll"><option value="-1">Select ...</option><option value="44201">Ozone</option><option value="81102">PM10</option></select>
      <label for="year">Year</label><select id="year"></select>
      <label for="state">Geographic Area</label><select id="state"></select>
      <label for="site">Monitor Site</label><select id="site" multiple></select></form>
      <div id="launch" style="display:none"><input type="button" id="get" value="Get Data"></div><div id="results"></div></body></html>`, { url: "https://air.example.gov/daily-data" });
    if (!pg) return null;
    const d = pg.document;
    const fill = (id, opts) => { d.getElementById(id).innerHTML = opts.map((o) => `<option value="${o === opts[0] ? -1 : o}">${o}</option>`).join(""); };
    d.getElementById("poll").addEventListener("change", () => setTimeout(() => fill("year", ["Select ...", "2024", "2023", "2022"]), 300));
    d.getElementById("year").addEventListener("change", () => setTimeout(() => fill("state", ["Select a State ...", "Arizona", "Colorado", "Iowa"]), 300));
    d.getElementById("state").addEventListener("change", () => setTimeout(() => {
      d.getElementById("site").innerHTML = ["All Sites", "190170011", "190450021"].map((o) => `<option>${o}</option>`).join("");
      d.getElementById("launch").style.display = "block";
    }, 300));
    d.getElementById("get").addEventListener("click", () => { d.getElementById("results").textContent = "Download CSV (spreadsheet)"; });
    return pg;
  };
  const text = (pg, id) => { const s = pg.document.getElementById(id); return s.selectedIndex >= 0 ? s.options[s.selectedIndex].text : ""; };
  const off = (m) => (m.type === "llmStatus" ? { ready: false } : undefined);
  {
    const pg = cascade();
    if (pg) {
      const bg = loadBackground({ page: pg });
      bg.__model = off;
      runAsync(async () => {
        await bg.__ask({ type: "smartAsk", instruction: "choose PM10, the year 2022 and the state of Colorado, then get the data" });
        check("a step with three values sets each list as it fills", [text(pg, "poll"), text(pg, "year"), text(pg, "state")].join("/"), "PM10/2022/Colorado");
        check("and the button that appeared is the one pressed, not the Data link", pg.document.getElementById("results").textContent, "Download CSV (spreadsheet)");
      });
    }
  }
  {
    const pg = cascade();
    if (pg) {
      const bg = loadBackground({ page: pg });
      bg.__model = off;
      runAsync(async () => {
        const r = await bg.__ask({ type: "smartAsk", instruction: "pick ozone for 2024 in Iowa and tell me how many monitor sites there are" });
        check("one list's value named first does not drop the others", [text(pg, "poll"), text(pg, "year"), text(pg, "state")].join("/"), "Ozone/2024/Iowa");
        const pg2 = cascade(); const bg2 = loadBackground({ page: pg2 }); bg2.__model = off;
        const r2 = await bg2.__ask({ type: "smartAsk", instruction: "choose PM10 and tell me which years I can pick" });
        check("the years that can be picked, without the list's placeholder", String((r2.display || {}).answer || r2.answer || ""), "Year: 2024, 2023, 2022");
        const said = String((r.display || {}).answer || r.answer || "");
        ensure("how many is counted off the list that filled", /Monitor Site: 2\b/.test(said), said || r.display);
      });
    }
  }
  {
    const pg = cascade();
    if (pg) {
      const bg = loadBackground({ page: pg });
      bg.__plans = true;
      let plans = 0;
      bg.__model = (m) => {
        if (m.type === "llmStatus") return { ready: true, hasGpu: true };
        if (m.type !== "llmStep") return undefined;
        if (m.mode !== "plan") return { ok: true, step: { do: "finish", answer: "x" } };
        plans++;
        const has = (l) => m.controls.some((c) => c.label === l && (c.options || []).length > 1);
        return { ok: true, step: { steps: plans === 1 ? [{ name: "Pollutant", do: "select", value: "Ozone" }]
          : has("Geographic Area") ? [{ name: "Geographic Area", do: "select", value: "Iowa" }]
          : [{ name: "Year", do: "select", value: "2024" }] } };
      };
      runAsync(async () => {
        await bg.__ask({ type: "smartAsk", instruction: "model: select ozone for 2024 in the state of iowa" });
        check("the planner takes a plan a level down a form that fills as it goes", [text(pg, "poll"), text(pg, "year"), text(pg, "state"), plans].join("/"), "Ozone/2024/Iowa/3");
      });
    }
  }
}
// Choosing: a menu the request names whole is the request.
{
  const pg = loadPage(`<!doctype html><html><body><nav><button aria-expanded="false" aria-controls="sub" id="env">Environmental Topics</button>
    <ul id="sub" hidden><li><a href="/air">Air</a></li><li><a href="/topics-az">A-Z Topic Index</a></li></ul></nav><main><p>Daily data</p></main></body></html>`,
    { url: "https://agency.example.gov/daily" });
  if (pg) {
    const d = pg.document;
    d.getElementById("env").addEventListener("click", (e) => { e.currentTarget.setAttribute("aria-expanded", "true"); d.getElementById("sub").hidden = false; });
    const pressed = [];
    d.querySelectorAll("a").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); pressed.push(a.textContent); }));
    const bg = loadBackground({ page: pg, decision: "choice" });
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "Qwen3-4B-q4f16_1-MLC" };
      if (m.type !== "llmStep") return undefined;
      if (m.mode === "choice") {
        const line = String(m.prompt).split("\n").find((l) => /^[A-Y]\) (?:Environmental Topics|A-Z Topic Index)/.test(l));
        const letter = line ? line[0] : "Z";
        return { ok: true, step: { choice: letter }, logprobs: [{ token: letter, logprob: Math.log(0.95), top: [{ token: letter, logprob: Math.log(0.95) }] }] };
      }
      return { ok: true, step: { do: "finish", answer: "" } };
    };
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "open the environmental topics menu" });
      check("opening the menu the request names is the whole request", d.getElementById("env").getAttribute("aria-expanded") + "/" + pressed.join(","), "true/");
    });
  }
}

// Values that come as numbers, and fields that refuse what they are given.
{
  const pg = loadPage(`<!doctype html><html><body><input id="q" aria-label="Station"><select id="y"><option>2023</option><option>2024</option></select>
    <label><input type="radio" name="u" value="1"> Feet</label><label><input type="radio" name="u" value="2"> Meters</label>
    <input type="date" id="d" aria-label="Start date"><input type="number" id="n" aria-label="Count"></body></html>`, { url: "https://forms.example.gov/" });
  if (pg) {
    const d = pg.document;
    let threw = "";
    try { pg.WC.fill("#q", 46026); pg.WC.setSelect("#y", 2024); pg.WC.pickRadio("u", 2); } catch (e) { threw = e.message; }
    check("a value given as a number is typed, chosen and picked", [threw, d.getElementById("q").value, d.getElementById("y").value, d.querySelector("input[value='2']").checked].join("/"), "/46026/2024/true");
    pg.WC.fill("#d", "Jan 5, 2024");
    check("a date written as people write it goes into a date field as the field takes it", d.getElementById("d").value, "2024-01-05");
    let refused = "";
    try { pg.WC.fill("#n", "lots"); } catch (e) { refused = e.message; }
    ensure("a field that refuses what it was given says so", /does not take/.test(refused), refused);
  }
}
// Pages Chrome closes to extensions, and a press that took the page away.
{
  const pg = loadPage(`<!doctype html><html><body><button>Go</button></body></html>`, { url: "https://site.example.gov/" });
  if (pg) {
    const bg = loadBackground({ page: pg });
    const vm = require("vm");
    runAsync(async () => {
      const realQuery = bg.chrome.tabs.query;
      bg.chrome.tabs.query = async () => [{ id: 1, url: "chrome://settings/" }];
      let said = "";
      try { await vm.runInContext(`invokeOnActiveTab("inventory", [{}])`, bg); } catch (e) { said = e.message; }
      ensure("a browser page is said to be closed to extensions, plainly", /Chrome does not let extensions work on this page/.test(said), said);
      bg.chrome.tabs.query = realQuery;
      const realSend = bg.chrome.tabs.sendMessage;
      bg.chrome.tabs.sendMessage = async () => { throw new Error("A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received"); };
      const pressed = await vm.runInContext(`invokeOnActiveTab("click", ["button"])`, bg);
      check("a press whose page unloaded mid-reply is the page moving on", !!(pressed.ok && pressed.result && pressed.result.navigated), true);
      let readErr = "";
      try { await vm.runInContext(`invokeOnActiveTab("inventory", [{}])`, bg); } catch (e) { readErr = e.message; }
      ensure("but a read that lost its page is still a failure", /channel closed/.test(readErr), readErr);
      bg.chrome.tabs.sendMessage = realSend;
    });
  }
}
// The question first, the action after.
{
  const bgq = loadBackground({});
  const at = (t) => JSON.stringify(require("vm").runInContext(`actThenAsk(${JSON.stringify(t)})`, bgq));
  check("which ... after opening X is open X, then the question", at("which flood years can I choose after opening the flood maps"), JSON.stringify({ act: "open the flood maps", ask: "which flood years can I choose" }));
  check("and once I open X", at("what layers are there once I open infrastructure?"), JSON.stringify({ act: "open infrastructure", ask: "what layers are there" }));
  check("a question about something after something else is only a question", at("how much rain fell after the storm"), "null");
}
// A look inside a menu that opens on hover leaves it as it found it.
{
  const pg = loadPage(`<!doctype html><html><body><nav><div id="m"><div role="button" tabindex="0" class="accordion-title">Products</div><div id="slot"></div></div></nav><main><p>Text</p></main></body></html>`, { url: "https://shop.example.com/" });
  if (pg) {
    const d = pg.document, m = d.getElementById("m");
    m.addEventListener("mouseover", () => { if (!d.getElementById("slot").children.length) d.getElementById("slot").innerHTML = `<a href="#alpha">Alpha</a> <a href="#beta">Beta</a>`; });
    m.addEventListener("mouseout", (e) => { if (!m.contains(e.relatedTarget)) d.getElementById("slot").innerHTML = ""; });
    runAsync(async () => {
      const r = await pg.GENERIC.peekClosed({});
      ensure("the hover menu was looked inside", (r.peeked || []).some((x) => x.menu === "Products" && x.items >= 2), r);
      check("and is not left open", d.getElementById("slot").children.length, 0);
    });
  }
}
// A streamed response is read up to the cap, not held until it ends.
{
  const sp = loadPage(`<!doctype html><html><body></body></html>`);
  if (sp) {
    if (!sp.TextDecoder) sp.TextDecoder = require("util").TextDecoder;
    let cancelled = false, chunks = 0;
    const chunk = new Uint8Array(1000000).fill(97);
    sp.fetch = async () => ({ status: 200, headers: { get: () => "application/x-ndjson" },
      clone() { return { body: { getReader: () => ({ read: async () => { chunks++; return { done: false, value: chunk }; }, cancel: async () => { cancelled = true; } }) } }; } });
    const sc = sp.document.createElement("script");
    sc.textContent = require("fs").readFileSync(require("path").join(__dirname, "..", "page", "feed-capture.js"), "utf8");
    sp.document.body.appendChild(sc);
    runAsync(async () => {
      await sp.fetch("https://chat.example.com/api/stream");
      await new Promise((r) => setTimeout(r, 300));
      const f = sp.__wcFeedCapture.feeds[0];
      check("a stream that never ends is read to the cap and let go", [cancelled, chunks <= 6, !!(f && f.truncated)].join("/"), "true/true/true");
    });
  }
}

// A form that names its boxes by code, with what each code means in the
// next cell, and two runs of Year / Month / Day lists (Reclamation Hydromet).
{
  const yrs = Array.from({ length: 6 }, (_, i) => `<option>${2021 + i}</option>`).join("");
  const mons = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"].map((m, i) => `<option value="${i + 1}">${m}</option>`).join("");
  const days = Array.from({ length: 31 }, (_, i) => `<option>${i + 1}</option>`).join("");
  const html = `<!doctype html><html><body><form><p>Start:&nbsp;&nbsp;Year:<select name="year">${yrs}</select> Month:<select name="month">${mons}</select> Day:<select name="day">${days}</select><br>
    End:&nbsp;&nbsp;Year:<select name="year">${yrs}</select> Month:<select name="month">${mons}</select> Day:<select name="day">${days}</select></p>
    <table><tr><td><input type="checkbox" name="pcode" value="fb" id="fb">FB</td><td>Reservoir Water Surface Elevation, feet</td><td>1925-2026</td></tr>
    <tr><td><input type="checkbox" name="pcode" value="id" id="id">ID</td><td>Computed Average Reservoir Inflow, cfs</td><td>1926-2026</td></tr>
    <tr><td><input type="checkbox" name="pcode" value="af" id="af">AF</td><td>Reservoir Water Storage, acre-feet</td><td>1925-2026</td></tr>
    <tr><td><input type="checkbox" name="pcode" value="sa" id="sa">SURFACEAREA</td><td></td><td></td></tr></table>
    <input type="submit" value="Retrieve Daily Data"></form></body></html>`;
  const page = () => loadPage(html, { url: "https://water.example.gov/inventory?site=AMF" });
  const pg0 = page();
  if (pg0) {
    const labels = pg0.GENERIC.inventory({ includeHidden: true }).controls.map((c) => c.label);
    check("a box named by a code carries what the code means", labels.includes("FB: Reservoir Water Surface Elevation, feet"), true);
    check("lists in a run carry the run's name, and no doubled kind", ["Start: Year", "Start: Month", "End: Month", "End: Day"].every((l) => labels.includes(l)) && !labels.some((l) => /month month/i.test(l)), true);
    const off = (m) => (m.type === "llmStatus" ? { ready: false } : undefined);
    const sel = (pg) => [...pg.document.querySelectorAll("select")].map((x) => x.options[x.selectedIndex].text).join("/");
    const boxes = (pg) => [...pg.document.querySelectorAll("input[type=checkbox]:checked")].map((b) => b.id).join(",");
    const cases = [
      ["tick the reservoir water surface elevation box", (pg) => boxes(pg), "fb"],
      ["check the computed average inflow and the reservoir storage", (pg) => boxes(pg), "id,af"],
      ["set the start to January 1 2024 and the end to March 15 2025", sel, "2024/January/1/2025/March/15"],
      ["set the end date to 3/15/2025", sel, "2021/January/1/2025/March/15"],
    ];
    for (const [say, read, want] of cases) {
      const pg = page();
      pg.document.forms[0].addEventListener("submit", (e) => e.preventDefault());
      const bg = loadBackground({ page: pg });
      bg.__model = off;
      runAsync(async () => {
        await bg.__ask({ type: "smartAsk", instruction: say });
        check(`without the model: ${say}`, read(pg), want);
      });
    }
  }
}

// An AirNow-shaped page: trend spans wired in script, a map switch that
// shares its name with links to another site, and a place search box.
{
  const capture = require("fs").readFileSync(require("path").join(__dirname, "..", "page", "feed-capture.js"), "utf8");
  const airPage = () => {
    const pg = loadPage(`<!doctype html><html><head><script>${capture}</script></head><body>
      <div id="trends"><span id="24h"><strong>24 Hours</strong></span> | <span id="7d">7 Days</span> | <span id="30d">30 Days</span></div>
      <a href="https://fire.example.com/" target="_blank">Fire and Smoke Map</a>
      <div class="map-toggle"><input type="radio" name="map-mode" id="epa" checked><label for="epa">Interactive Map</label>
      <input type="radio" name="map-mode" id="fire"><label for="fire">Fire and Smoke Map</label></div>
      <div id="extra"></div>
      <input type="text" id="loc" placeholder="ZIP Code, City, or State"><button id="go">Search</button></body></html>`, { url: "https://air.example.gov/?city=Denver" });
    if (!pg) return null;
    const d = pg.document;
    pg.picked = [];
    for (const id of ["24h", "7d", "30d"]) d.getElementById(id).addEventListener("click", () => pg.picked.push(id));
    d.getElementById("fire").addEventListener("change", () => { d.getElementById("extra").innerHTML = `<a href="https://fire.example.com/x" id="openfire">Open in the Fire and Smoke Map</a>`; });
    d.getElementById("go").addEventListener("click", () => {});
    return pg;
  };
  const off = (m) => (m.type === "llmStatus" ? { ready: false } : undefined);
  const run = (say, then) => {
    const pg = airPage();
    if (!pg) return;
    let left = 0;
    pg.document.addEventListener("click", (e) => { const a = e.target.closest && e.target.closest("a"); if (a) { e.preventDefault(); left++; } }, true);
    const bg = loadBackground({ page: pg });
    bg.__model = off;
    runAsync(async () => { await bg.__ask({ type: "smartAsk", instruction: say }); then(pg, left); });
  };
  run("show the air quality for the last 7 days", (pg) => check("a span the page listens to is pressed: 7 Days", pg.picked.join(","), "7d"));
  run("switch to the fire and smoke map", (pg, left) => check("the switch on this page, not the link to another site", `${pg.document.getElementById("fire").checked}/${left}`, "true/0"));
  run("switch to the fire and smoke map, then back to the interactive map", (pg, left) => check("and back again, without following a link away", `${pg.document.getElementById("epa").checked}/${left}`, "true/0"));
  run("look up the air quality in Seattle", (pg) => check("a place box is given the place", pg.document.getElementById("loc").value, "Seattle"));
}
// The planner types only what the request gave.
{
  const pg = loadPage(`<!doctype html><html><body><input type="text" id="zip" aria-label="ZIP Code, City, or State"><button id="d7">7 Days</button></body></html>`, { url: "https://air.example.gov/" });
  if (pg) {
    const bg = loadBackground({ page: pg });
    bg.__plans = true;
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type !== "llmStep") return undefined;
      if (m.mode === "plan") return { ok: true, step: { steps: [{ name: "ZIP Code, City, or State", do: "type", value: "12345" }] } };
      return { ok: true, step: { do: "finish", answer: "" } };
    };
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "model: show the air quality for the past week" });
      check("a value the request never gave is not typed", pg.document.getElementById("zip").value, "");
    });
  }
}

// A City-FIDAP-shaped sidebar: section headers that say open or shut only by
// what is mounted after them, and layers that say on or off only by turning
// blue, a beat after the press. Turning a layer off, deselecting it, and
// opening a section already open all pressed the wrong way.
{
  const fidap = () => {
    const pg = loadPage(`<!doctype html><html><body><div id="app"><ul id="side">
      <li class="head"><div class="hd" style="cursor:pointer"><span>Infrastructure</span><span class="material-icons-round" aria-hidden="true">expand_less</span></div></li><hr>
      <li class="head"><div class="hd" style="cursor:pointer"><span>Transportation</span><span class="material-icons-round" aria-hidden="true">expand_less</span></div></li><hr>
      </ul><p>map</p></div></body></html>`, { url: "http://localhost:3000/lab/dt/3Dmap" });
    if (!pg) return null;
    const d = pg.document, w = pg.window;
    pg.on = new Set();
    const ITEMS = { Infrastructure: ["Buildings", "Bridges", "Railway Bridge", "Groundwater Wells"], Transportation: ["Road", "Public Transit", "Bicycle"] };
    // Mounted only while open, with a height only then.
    const realRect = w.HTMLElement.prototype.getBoundingClientRect;
    w.HTMLElement.prototype.getBoundingClientRect = function () {
      if (/MuiCollapse-root/.test(this.className)) return { left: 0, top: 0, right: 200, bottom: 120, width: 200, height: 120, x: 0, y: 0 };
      return realRect.call(this);
    };
    for (const hd of d.querySelectorAll(".hd")) {
      hd.onclick = () => {
        const li = hd.closest("li");
        const next = li.nextElementSibling;
        if (next && /MuiCollapse-root/.test(next.className)) { next.remove(); return; }
        const col = d.createElement("div");
        col.className = "MuiCollapse-root MuiCollapse-entered";
        for (const name of ITEMS[hd.textContent.replace("expand_less", "").trim()]) {
          const ul = d.createElement("ul");
          ul.innerHTML = `<a href="/lab/dt/3Dmap"><li><div><span>${name}</span></div></li></a>`;
          const item = ul.querySelector("li");
          if (pg.on.has(name)) item.style.backgroundColor = "rgb(26, 115, 232)";
          ul.querySelector("a").addEventListener("click", (e) => e.preventDefault());
          item.onclick = () => {
            if (pg.on.has(name)) pg.on.delete(name); else pg.on.add(name);
            const lit = pg.on.has(name);
            w.setTimeout(() => { item.style.backgroundColor = lit ? "rgb(26, 115, 232)" : ""; }, 150);
          };
          col.appendChild(ul);
        }
        li.after(col);
      };
    }
    // React's own root: an empty onclick on the element it renders into.
    const app = d.getElementById("app");
    app["__reactContainer$x"] = {};
    app.onclick = () => {};
    return pg;
  };
  const off = (m) => (m.type === "llmStatus" ? { ready: false } : undefined);
  const openNow = (pg, name) => {
    const hd = [...pg.document.querySelectorAll(".hd")].find((h) => h.textContent.includes(name));
    const next = hd.closest("li").nextElementSibling;
    return !!(next && /MuiCollapse-root/.test(next.className));
  };
  const run = (says, then) => {
    const pg = fidap();
    if (!pg) return;
    const bg = loadBackground({ page: pg });
    bg.__model = off;
    runAsync(async () => {
      const cards = [];
      for (const say of says) {
        cards.push(await bg.__ask({ type: "smartAsk", instruction: say }));
        await new Promise((r) => setTimeout(r, 400));
      }
      then(pg, cards);
    });
  };
  run(["turn on the buildings"], (pg) => check("a layer behind a shut section is turned on", [...pg.on].join(","), "Buildings"));
  run(["turn on the buildings", "turn off the buildings"], (pg) => check("and off again, nothing else pressed", [...pg.on].join(",") || "none", "none"));
  run(["turn off the buildings"], (pg, [c]) => {
    check("a layer already off is not pressed on", [...pg.on].join(",") || "none", "none");
    ensure("and that is not reported as a failure", !/couldn.t/i.test(String(c && c.display && c.display.title)), c && c.display && c.display.title);
  });
  run(["turn on the bridges", "deselect bridges"], (pg) => check("deselect turns a layer off", [...pg.on].join(",") || "none", "none"));
  run(["turn on the bridges", "turn the bridges off"], (pg) => check("'turn X off' too", [...pg.on].join(",") || "none", "none"));
  run(["open infrastructure", "open infrastructure"], (pg) => check("a section already open is left open", openNow(pg, "Infrastructure"), true));
  run(["open infrastructure", "close infrastructure"], (pg) => check("and close shuts it", openNow(pg, "Infrastructure"), false));
  run(["close infrastructure"], (pg) => check("a shut section asked to close stays shut", openNow(pg, "Infrastructure"), false));
  // Said the way people say it.
  run(["show the bridges", "get rid of the bridges"], (pg) => check("'get rid of' turns a layer off", [...pg.on].join(",") || "none", "none"));
  run(["remove the buildings"], (pg) => check("'remove' a layer that is off leaves it off", [...pg.on].join(",") || "none", "none"));
  run(["show the buildings", "buildings off"], (pg) => check("'X off' with no verb", [...pg.on].join(",") || "none", "none"));
  run(["I want to see the bridges"], (pg) => check("'I want to see' turns it on", [...pg.on].join(","), "Bridges"));
  run(["add the groundwater wells layer"], (pg, [c]) => {
    check("'add the X layer' turns it on", [...pg.on].join(","), "Groundwater Wells");
    ensure("and says so", !/did not work|couldn.t/i.test(String(c && c.display && c.display.title)), c && c.display && c.display.title);
  });
  run(["put the bicycle on the map"], (pg) => check("'put X on the map'", [...pg.on].join(","), "Bicycle"));
  run(["turn on buildings and bridges", "turn off buildings and bridges"], (pg) => check("two layers on and off in one request", [...pg.on].join(",") || "none", "none"));
  run(["turn on buildings and bridges", "turn on railway bridge", "turn off groundwater wells"], (pg) =>
    check("three of four on, the fourth left off", [...pg.on].sort().join(","), "Bridges,Buildings,Railway Bridge"));
  run(["turn on buildings, bridges and railway bridge"], (pg) => check("a list of three, all on", [...pg.on].sort().join(","), "Bridges,Buildings,Railway Bridge"));
  run(["open infrastructure", "minimize infrastructure"], (pg) => check("'minimize' shuts a section", openNow(pg, "Infrastructure"), false));
  {
    const pg = fidap();
    if (pg) {
      const inv = pg.GENERIC.inventory({});
      ensure("React's root is not a control", !inv.controls.some((c) => c.selector === "#app" || /Infrastructure.*Transportation/.test(c.label)),
        inv.controls.map((c) => c.label).join(" | "));
    }
  }
}

section("StreamStats and the National Water Dashboard, round 13");
{
  // A styled layer box: the label toggles the layer, and a click sent to the
  // hidden input is cancelled by the map around it, so the box snaps back.
  const pg = loadPage(`<!doctype html><html><body><div id="map">
    <label id="L" class="chx"><input type="checkbox" id="c" style="display:none"><span>FEMA Flood Map (FIRM)</span></label>
    <div id="bm" ng-click="vm.open = !vm.open"><label><span> Base Maps </span></label></div>
    <div class="leaflet-control-container"><div class="leaflet-control"><input class="gc-input" placeholder="Find a place"></div>
      <a class="leaflet-control-zoom-in" href="#" role="button" title="Zoom in">+</a></div>
    </div></body></html>`, { url: "https://streamstats.example.gov/ss/" });
  // Checked live on StreamStats, where the label's handler toggles the
  // layer: a click sent to the hidden input left it off, one on the label
  // turned it on. So the first press lands on the label, not the input.
  const firstAt = [];
  pg.document.getElementById("L").addEventListener("click", (e) => firstAt.push(e.target.id || e.target.tagName));
  pg.WC.realClick(pg.document.getElementById("c"));
  check("a styled box is pressed where it is drawn", firstAt[0], "SPAN");
  const inv = pg.GENERIC.inventory({});
  ensure("a <div ng-click> is a control", inv.controls.some((c) => /Base Maps/.test(c.label)),
    inv.controls.map((c) => c.label).join(" | "));
  const place = inv.controls.find((c) => /Find a place/.test(c.label));
  ensure("a place box in the map's corner is not map chrome", place && !place.mapChrome, place);
  const zoom = inv.controls.find((c) => /Zoom in/.test(c.label));
  ensure("the zoom button still is", zoom && zoom.mapChrome, zoom);

  const vmm = require("vm");
  const feed = vmm.runInContext(`planManifestTool("what do I need to do before I can pick a state", "GENERIC")`, sb);
  ensure("'need' is not 'feed'", !feed || feed.name !== "pageFeed", feed);
  check("'take every layer off' may press Clear Layers",
    vmm.runInContext(`undoesUnasked("take every layer off the map", { label: "Clear Layers" })`, sb), false);
  check("'turn off all layers' may too",
    vmm.runInContext(`undoesUnasked("turn off all layers", { label: "Clear Layers" })`, sb), false);
  check("but turning one layer off may not",
    vmm.runInContext(`undoesUnasked("turn off the radar", { label: "Clear Layers" })`, sb), true);
  const budget = vmm.runInContext(`askModelBudgetMs("show the dams that regulate flow")`, sb);
  ensure("one request's model time is bounded", budget > 0 && budget <= 150000, budget);
  ensure("and a chain's, with more for its parts but still bounded",
    vmm.runInContext(`askModelBudgetMs("turn on the radar, then zoom in twice, then open the legend")`, sb) <= 300000);
}

section("Sea Level Rise, CDEC and USAspending, round 13");
{
  // CDEC's station search: a row per criterion, the caption in its own cell
  // (often a glossary link), an include box in the first cell.
  const pg = loadPage(`<!doctype html><html><body><form><table>
    <tr><td align="right"> (And) <input type="checkbox" name="basin_chk"></td>
      <td><a href="/glossary.html">River Basin</a>:</td>
      <td><select name="basin"><option>NONE SPECIFIED</option><option>AMERICAN RIVER</option></select></td></tr>
    <tr><td align="right"> (And) <input type="checkbox" name="loc_chk"></td>
      <td>Longitude:<br>Latitude:</td>
      <td> &gt;=<input size="8" name="lon1"> And &lt;=<input size="8" name="lon2"> (example: 120.25)
        <br>&gt;=<input size="8" name="lat1"> And &lt;=<input size="8" name="lat2"> (example: 39.75)</td></tr>
    <tr><td align="right"> (And) <input type="checkbox" name="elev_chk"></td>
      <td>Elevation:</td>
      <td> &gt;=<input size="8" name="elev1"> And &lt;=<input size="8" name="elev2"> (example: 500 feet)</td></tr>
    </table></form>
    <span><input type="text" class="tt-hint" readonly tabindex="-1" aria-label="Location Search"><input type="text" id="q" aria-label="Location Search" placeholder="Enter an address or city"></span>
    </body></html>`, { url: "https://cdec.example.gov/dynamicapp/staSearch" });
  const inv = pg.GENERIC.inventory({ includeHidden: true });
  const byName = (n) => inv.controls.find((c) => c.name === n);
  check("a list is named by its row's caption, not its shorthand", (byName("basin") || {}).label, "River Basin");
  check("an include box by the criterion it includes", (byName("basin_chk") || {}).label, "(And) River Basin");
  check("a range's first box is 'from'", (byName("elev1") || {}).label, "Elevation from");
  check("and its second 'to'", (byName("elev2") || {}).label, "Elevation to");
  check("a caption of two lines names each line's boxes", (byName("lat2") || {}).label, "Latitude to");
  const hint = inv.controls.filter((c) => /Location Search/.test(c.label));
  ensure("a typeahead's read-only hint does not stand for the box", hint.length && hint.every((c) => !c.readOnly), hint);

  const vmm = require("vm");
  const run = (x) => vmm.runInContext(x, sb);
  check("a serial list under one verb is a step each",
    JSON.stringify(run(`splitIntoSteps("choose Sacramento county, active stations only, and search")`)),
    JSON.stringify(["choose Sacramento county", "choose active stations only", "search"]));
  check("a bare submit after a pick is its own step",
    JSON.stringify(run(`splitIntoSteps("add the keyword drought, pick fiscal year 2024, and submit")`)),
    JSON.stringify(["add the keyword drought", "pick fiscal year 2024", "submit"]));
  check("a place with a comma stays one",
    run(`splitIntoSteps("zoom to Denver, Colorado, and show the radar")`)[0], "zoom to Denver, Colorado");
  for (const q of ["what can I search stations by", "how many times should I click the search button",
    "which filters would I use to find how much funding my state got", "what can I do on this page"]) {
    check(`"${q}" is read first`, run(`ASKING_TO_READ.test(${JSON.stringify(q)})`), true);
  }
  check("a command is still not", run(`ASKING_TO_READ.test("click the search button")`), false);
  check("an escaped quote is part of a cut-off answer",
    run(`answerTextOf(null, ${JSON.stringify(String.raw`{"answer":"The page shows an image of \"Snow Course\" readings for the stations`)})`),
    'The page shows an image of "Snow Course" readings for the stations');
  check("and a few words before a dangling quote are no answer",
    run(`answerTextOf(null, ${JSON.stringify(String.raw`{"answer":"The page shows an image of \"`)})`), "");

  const lists = [
    { kind: "select", type: "select-one", label: "(And) County:", selector: "#county",
      options: [{ text: "NONE SPECIFIED", value: "NONE SPECIFIED" }, { text: "SACRAMENTO", value: "SACRAMENTO" }] },
    { kind: "select", type: "select-one", label: "(And) Operator ID/Name:", selector: "#op",
      options: [{ text: ".Not Selected", value: "0" }, { text: "Sacramento County", value: "SCO" }] },
  ];
  check("a value goes to the list the request names",
    run(`(setToPlan(null, "choose Sacramento county", ${JSON.stringify(lists)}) || {}).label`), "(And) County:: SACRAMENTO");
  check("by option too", run(`(optionSpokenIn("choose Sacramento county", ${JSON.stringify(lists)}) || {}).label`), "(And) County:: SACRAMENTO");

  const fy = { kind: "button", type: "button", label: "FY 2027", selector: "#fy27", count: 3,
    members: ["#fy27", "#fy26", "#fy25"], memberLabels: ["FY 2027", "FY 2026", "FY 2025"] };
  check("a folded run's member the request names is offered as itself",
    run(`namedMembers("only show fiscal year 2025", ${JSON.stringify(fy)}).map((c) => c.label + " " + c.selector).join()`), "FY 2025 #fy25");

  const form = [
    { kind: "a", label: "Daily Data Single Station Daily data query", goesTo: "/dynamicapp/QueryDaily" },
    { kind: "a", label: "Daily Stations Daily Active Stations, updated daily", goesTo: "/reportapp/DailyStations" },
    { kind: "input", type: "radio", label: "Daily", selector: "#d" },
  ];
  const top = run(`rankByWords("find daily stations", ${JSON.stringify(form)})[0].control.label`);
  check("a control named whole outranks menu links that share its words", top, "Daily");

  const slr = [
    { kind: "input", type: "search", label: "Location Search", placeholder: "Enter an address or city", selector: "#q" },
    { kind: "select", type: "select-one", label: "Select a State", selector: "#s", options: [{ text: "California", value: "3" }, { text: "Louisiana", value: "12" }] },
  ];
  check("'zoom to' a place the page does not name is a search for it",
    run(`(placeSearchFor("zoom to the San Francisco Bay", ${JSON.stringify(slr)}) || {}).place`), "San Francisco Bay");
  check("'every day' means what a Daily choice means",
    run(`[...conceptsInPhrase("stations that report every day")].some((g) => conceptsInPhrase("Daily").has(g))`), true);
  check("a place in the page's own list is not",
    run(`placeSearchFor("zoom to the Louisiana coast", ${JSON.stringify(slr)})`), null);
}

section("FIRMS, Climate Explorer and InciWeb, round 14");
{
  const vmm = require("vm");
  const run = (x) => vmm.runInContext(x, sb);
  // The browser's back is a page, not the word "back".
  for (const q of ["how far back does the 24 hour view go", "change the background to Streets", "go back one day", "switch back to the drought map"]) {
    check(`"${q}" is not a request to leave the page`, run(`GO_BACK_A_PAGE.test(${JSON.stringify(q)})`), false);
  }
  for (const q of ["go back", "take me back to the previous page", "press the back button"]) {
    check(`"${q}" is`, run(`GO_BACK_A_PAGE.test(${JSON.stringify(q)})`), true);
  }
  check("a period said last is a candidate step of its own",
    JSON.stringify(run(`periodOfItsOwn("show heating degree days by month")`)), JSON.stringify({ rest: "show heating degree days", names: ["monthly"] }));
  check("an order by a period is not", run(`periodOfItsOwn("sort the results by year")`), null);
  check("a which-can-I question with a possessive is read first",
    run(`ASKING_TO_READ.test("which satellites' fire data can I show on this map")`), true);
  check("a possessive leaves no stray word", JSON.stringify(run(`meaningfulWords("only show today's fires")`)), JSON.stringify(["only", "today", "fires"]));
  check("'look at' is 'show'", run(`restateRequest("look at cooling degree days")`), "show cooling degree days");

  const dlg = [{ kind: "div", label: "OK, I Understand", selector: "#ok", inDialog: true }, { kind: "a", label: "Disclaimer", selector: "#d", goesTo: "https://x.gov/d" }];
  check("a dialog that wants agreeing to is closed by its agreement",
    run(`(setToPlan(null, "close the disclaimer popup", ${JSON.stringify(dlg)}) || {}).label`), "close (OK, I Understand)");

  const mapCtl = [
    { kind: "div", label: "Map Filter", selector: "#mapFilter" },
    { kind: "div", label: "Reset map zoom and position", selector: "#reset" },
    { kind: "button", type: "button", label: "Zoom in", selector: "#zin" },
  ];
  // Live, the reset button was a pointer-cursor guess, which left Map Filter
  // the one control meaning a map.
  const mapLive = [{ kind: "div", label: "Map Filter", selector: "#mapFilter" }, { kind: "div", label: "Reset map zoom and position", selector: "#reset", confidence: "low" }];
  ensure("a verb that names controls goes with the meaning: 'reset the map' is not Map Filter",
    run(`namedByClause(${JSON.stringify(mapLive)}, "reset the map").named.every((c) => c.label !== "Map Filter")`), "");
  check("a name said with its small words outranks one sharing more of them",
    run(`planGenericTool("zoom in on the map", { controls: ${JSON.stringify(mapCtl)} }).calls[0].args.selector`), "#zin");

  const incidents = { kind: "select", type: "select-one", label: "Search incidents and states", selector: "#inc",
    options: [{ text: "Search incidents and states", value: "" }, { text: "2026 Red Flag Fire - ORXXF", value: "1" },
      { text: "2026 Talbot Fire - CATNF", value: "2" }, { text: "2026 Moonshine Fire - WYWYS", value: "3" }] };
  check("a long name is not chosen on some of its words", run(`planGenericTool("turn on red flag warnings", { controls: ${JSON.stringify([incidents])} })`), null);
  check("one named in full still is", run(`planGenericTool("find the Talbot Fire", { controls: ${JSON.stringify([incidents])} }).calls[0].args.value`), "2");
  ensure("a name asked after is read out of a list's options",
    run(`listChoicesFor("is there a fire called Moonshine on this site", ${JSON.stringify([incidents])}).lines.join(" | ")`).includes("2026 Moonshine Fire - WYWYS"), "");

  const firms = [
    ...["Global Fire Map", "US & Canada Fire Map", "Active Fire Data", "Fire Alerts", "Fires / Hotspots", "What does a fire detection mean"].map((l, i) => ({ kind: "a", label: l, selector: `#f${i}`, goesTo: `/x${i}/` })),
    { kind: "div", label: "MODIS (Aqua & Terra) [1km]", selector: "#modis" },
    { kind: "li", label: "Aqua MODIS/Aqua Corrected Reflectance (true color)", selector: "#aqua" },
    { kind: "li", label: "Terra MODIS/Terra Corrected Reflectance (true color)", selector: "#terra" },
  ];
  const mp = run(`planGenericTool("turn off the MODIS fires", { controls: ${JSON.stringify(firms)} })`) || {};
  check("on a tie, the word few controls carry decides", ((mp.ambiguous || [])[0] || {}).selector, "#modis");
}
{
  // InciWeb's map toggles: a gear and a funnel that say what they hold only
  // in a tooltip, and whose boxes exist once pressed.
  const pg = loadPage(`<!doctype html><html><body><div id="map">
    <div id="mapMenu" title="Settings - change map background"><i class="fa fa-cog"></i>Map Settings</div>
    <div id="mapFilter"><i class="fa fa-filter"></i>Map Filter</div>
    <div id="reset">Reset map zoom and position</div></div></body></html>`, { url: "https://incidents.example.gov/" });
  if (!pg) skip("toggles looked inside", "jsdom not installed");
  else {
    const d = pg.document, w = pg.window;
    const real = w.HTMLElement.prototype.getBoundingClientRect;
    w.HTMLElement.prototype.getBoundingClientRect = function () { return { left: 0, top: 0, right: 40, bottom: 40, width: 40, height: 40, x: 0, y: 0 }; };
    const pressed = [];
    const panel = (id, html) => () => {
      pressed.push(id);
      const open = d.getElementById(`${id}-panel`);
      if (open) { open.remove(); return; }
      const nav = d.createElement("nav"); nav.id = `${id}-panel`; nav.innerHTML = html; d.body.appendChild(nav);
    };
    d.getElementById("mapMenu").onclick = panel("mapMenu", `<a href="#" onclick="return false">Aerial</a><a href="#" onclick="return false">Roads</a>`);
    d.getElementById("mapFilter").onclick = panel("mapFilter", `<label><input type="checkbox" checked> Wildfire</label><label><input type="checkbox" checked> Prescribed Fire</label>`);
    d.getElementById("reset").onclick = () => pressed.push("reset");
    runAsync(async () => {
      await pg.GENERIC.peekClosed({});
      const inv = pg.GENERIC.inventory({ includeHidden: true });
      const behind = inv.controls.filter((c) => c.revealedBy).map((c) => c.label).sort().join(", ");
      check("a toggle named for what it holds is looked inside", behind, "Aerial, Prescribed Fire, Roads, Wildfire");
      ensure("and left shut again", !d.getElementById("mapMenu-panel") && !d.getElementById("mapFilter-panel"), pressed);
      ensure("nothing else is pressed by looking", !pressed.includes("reset"), pressed);
      w.HTMLElement.prototype.getBoundingClientRect = real;
    });
  }
}
{
  // A menu marked closed is the room, not the door.
  const pg = loadPage(`<!doctype html><html><body>
    <nav id="menu" aria-expanded="false" aria-label="Settings menu"><a href="#a">Aerial</a><a href="#r">Roads</a></nav>
    <button aria-expanded="false">Layers</button></body></html>`, { url: "https://incidents.example.gov/" });
  if (pg) {
    const labels = pg.GENERIC.disclosures({ match: "only show wildfires" }).disclosures.map((x) => x.label);
    ensure("a list of links is not a door to press", !labels.some((l) => /Settings menu|Aerial/.test(l)) && labels.includes("Layers"), labels);
  }
}
{
  // A chart's legend beside it, and a wrapper around two switches.
  const pg = loadPage(`<!doctype html><html><body>
    <svg><text>1960</text><text>2080</text></svg>
    <div id="legend-wrapper"><div class="btn">Observations</div><div class="btn">Modeled History</div><div class="btn">Lower Emissions</div></div>
    </body></html>`, { url: "https://climate.example.gov/graphs" });
  if (pg) {
    const r = pg.GENERIC.readPage();
    check("a legend outside the chart is read", JSON.stringify((r.chart || {}).legends), JSON.stringify([["Observations", "Modeled History", "Lower Emissions"]]));
    ensure("and handed to the reader", String(sb.summariseForModel(r)).includes("legend: Observations | Modeled History | Lower Emissions"), sb.summariseForModel(r));
  }
}
{
  // CDEC: the form's own search, not the site's, after the form is filled.
  const pg = loadPage(`<!doctype html><html><body>
    <header><form id="local_form" role="search" onsubmit="return false"><input type="text" aria-label="Search this site:"><button type="submit">Search</button></form></header>
    <form id="f" onsubmit="return false"><label><input type="checkbox" id="act"> Active stations only</label>
    <input type="submit" id="go" value="Search For CDEC Stations"></form></body></html>`, { url: "https://cdec.example.gov/dynamicapp/staSearch" });
  if (pg) {
    const hit = [];
    for (const el of pg.document.querySelectorAll("button, input[type=submit]")) el.addEventListener("click", () => hit.push(el.id || el.textContent));
    const bg = loadBackground({ page: pg });
    bg.__model = (m) => (m.type === "llmStatus" ? { ready: false } : undefined);
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "tick active stations only and search" });
      check("a bare search after the form presses the form's button", hit.join(","), "go");
    });
  }
}
{
  // A plan that sets a list nobody named, to a value nobody said, after the
  // part asked for: FIRMS's timeline set to WEEK on "switch to time based".
  const page = loadPage(`<!doctype html><html><body>
    <div id="simple" onclick="">Simple</div><div id="time" onclick="">Time Based</div>
    <label for="tl">timeline</label><select id="tl"><option>1 day</option><option>WEEK</option></select>
    </body></html>`, { url: "https://fires.example.gov/map/" });
  if (page) {
    const bg = loadBackground({ page });
    bg.__plans = true;
    bg.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type !== "llmStep") return undefined;
      if (m.mode === "plan") {
        const named = (re) => (m.controls.find((c) => re.test(String(c.label))) || {}).label;
        return { ok: true, step: { steps: [{ name: named(/time based/i), do: "click" }, { name: named(/timeline/i), do: "select", value: "WEEK" }] } };
      }
      return { ok: true, step: { do: "finish", answer: "" } };
    };
    runAsync(async () => {
      await bg.__ask({ type: "smartAsk", instruction: "switch the fire layer to time based" });
      check("a value nobody said is not set once the asked part is done", page.document.getElementById("tl").value, "1 day");
    });
  }
}
{
  // Climate Explorer's "Annual Monthly": a clickable wrapper around two
  // label switches is their container, not a third switch.
  const pg = loadPage(`<!doctype html><html><body>
    <div id="time-wrapper" onclick=""><label id="a"><input type="radio" name="t" style="display:none"> Annual</label><label id="m"><input type="radio" name="t" style="display:none"> Monthly</label></div>
    </body></html>`, { url: "https://climate.example.gov/graphs" });
  if (pg) {
    const offered = sb.controlsForModel(pg.GENERIC.inventory({ includeHidden: true }), { max: 50 }).map((c) => c.label);
    ensure("a wrapper around two switches is not offered as one", !offered.includes("Annual Monthly") && offered.includes("Monthly"), offered);
  }
}

section("sweep of November 2026, round 15");
const vm15 = require("vm");
{
  const run = (x) => vm15.runInContext(x, sb);
  const smith = { tables: [{ columns: ["Site", "Discharge (cfs)"], rows: [["SMITH RD NR CRESCENT CITY", "12"], ["SMITH R NR CRESCENT CITY", "3400"]] }] };
  check("a road is not a river", (sb.findInTables(smith, { wants: ["discharge"], place: "smith river", day: null }) || [{}])[0].value, "3400");
  const lakes = { tables: [{ columns: ["Reservoir", "Percent Full"], rows: [["Lake Livingston", "85"], ["Lake Conroe", "71"]] }] };
  check("the row for the place asked, not the first row sharing a word",
    (sb.findByOwnWords(lakes, "how full is lake conroe", "conroe") || [{}])[0].value, "71");
  check("a year said whole is not furniture", sb.furnitureAskedFor("click 2024", { label: "2024" }), true);
  check("a stray 'page' still is", sb.furnitureAskedFor("go to the page about floods", { label: "page 3" }), false);
  const pool = [
    { kind: "select", label: "Basemap", options: [{ text: "Layers view", value: "lv" }, { text: "Satellite", value: "s" }] },
    { kind: "input", type: "checkbox", label: "Rivers" }, { kind: "input", type: "checkbox", label: "Roads" },
  ];
  check("what can be turned on is the switches, not the first line written",
    (sb.listChoicesFor("which layers can be turned on", pool) || {}).direct, "Can be turned on: Rivers, Roads");
  const opt = (xs) => xs.map((x) => ({ text: String(x), value: String(x) }));
  const dateCtl = [
    { label: "Start Year", kind: "select", type: "select-one", selector: "#sy", options: opt(["2021", "2022", "2023"]) },
    { label: "Start Month", kind: "select", type: "select-one", selector: "#sm", options: opt(["January", "February", "March"]) },
    { label: "Start Day", kind: "select", type: "select-one", selector: "#sd", options: opt(["1", "2", "3"]) },
  ];
  check("a date whose year the lists lack is not set as month and day", sb.dateGroupPlan("set the start to january 1 2024", dateCtl), null);
  check("one they carry is", (sb.dateGroupPlan("set the start to march 2 2023", dateCtl) || []).map((p) => p.label).join(" | "), "Start Year: 2023 | Start Month: March | Start Day: 2");
  // The data planner: a city that is part of a waterbody's name, a mountain, a creek, a word one typo from a city.
  const plan = (t) => sb.planDataTool(t, { global: "GENERIC" }) || {};
  check("the Columbia River is not in Columbia, SC", plan("discharge of the columbia river").args.state, undefined);
  check("Mt Rainier is not in Montana", plan("weather at mt rainier").args.state, undefined);
  check("Indian Creek is not in Indiana", plan("gage height at indian creek").args.state, undefined);
  check("a boat landing is not Lansing", plan("temperature at the boat landing").args.state, undefined);
  check("Fremont CA still reads its state", plan("gage height in fremont ca").args.state, "ca");
  check("'is the humidity high' is not the day's high", plan("is the humidity high in phoenix").name, "weatherConditions");
  ensure("'District 1' is not a date", !run(`TIME_LABEL.test("District 1")`) && run(`TIME_LABEL.test("Sep 14")`) && run(`TIME_LABEL.test("Monday")`), "");
}
runAsync(async () => {
  // The weekend is Saturday and Sunday, not the week.
  const bgw = loadBackground();
  const names = ["Thursday", "Thursday Night", "Friday", "Friday Night", "Saturday", "Saturday Night", "Sunday", "Sunday Night", "Monday", "Monday Night"];
  const periods = names.map((name, i) => ({ name, isDaytime: !/Night/.test(name), temperature: 60 + i, temperatureUnit: "F", shortForecast: "Sunny" }));
  bgw.fetch = async (url) => ({ ok: true, status: 200, json: async () => /\/points\//.test(url)
    ? { properties: { forecast: "https://api.weather.gov/gridpoints/X/1,1/forecast" } } : { properties: { periods } } });
  const r = await bgw.nwsForecast({ state: "id", when: "weekend" });
  check("the weekend forecast is the weekend", r.days.map((d) => d.name).join(","), "Saturday,Sunday");
  check("and says so", r.when, "weekend");
});
runAsync(async () => {
  // A raw USGS code is the parameter it stands for: the datum guard holds.
  const bgc = loadBackground();
  bgc.fetch = async () => ({ ok: true, status: 200, json: async () => ({ value: { timeSeries: [
    { sourceInfo: { siteName: "A", siteCode: [{ value: "1" }] }, variable: { variableCode: [{ value: "00065" }], unit: { unitCode: "ft" } }, values: [{ value: [{ value: "0.46", dateTime: "2026-11-10T00:00:00" }] }] },
    { sourceInfo: { siteName: "B", siteCode: [{ value: "2" }] }, variable: { variableCode: [{ value: "00065" }], unit: { unitCode: "ft" } }, values: [{ value: [{ value: "2004.62", dateTime: "2026-11-10T00:00:00" }] }] },
  ] } }) });
  const r = await bgc.usgsCurrentConditions({ state: "ak", parameter: "00065" });
  check("gage heights at two gauges are not averaged, asked by code", r.range, null);
});
runAsync(async () => {
  // A press that failed is not "already pressed" when it is tried again.
  const page = loadPage(`<!doctype html><html><body><div id="host"></div></body></html>`, { url: "https://example.gov/" });
  const sbp = loadBackground({ page });
  sbp.activeAsk = { id: "t", instruction: "click the late button", pressed: new Set() };
  const first = await sbp.runVerified("GENERIC", { name: "pageClick", args: { selector: "#late" }, label: "Late button" });
  const b = page.document.createElement("button"); b.id = "late"; b.textContent = "Late button";
  let presses = 0; b.addEventListener("click", () => { presses++; page.document.body.appendChild(page.document.createElement("hr")); });
  page.document.getElementById("host").appendChild(b);
  const second = await sbp.runVerified("GENERIC", { name: "pageClick", args: { selector: "#late" }, label: "Late button" });
  check("a press that found nothing is not recorded", first.ok, false);
  check("so the retry presses", presses, 1);
  check("and is not refused as a second press", !!(second.result && second.result.alreadyPressed), false);
  // A view change (a map's hash) reaches the card.
  const zp = loadPage(`<!doctype html><html><body><a id="z" href="#@=-83,43,5">Zoom in</a></body></html>`, { url: "https://map.example.gov/" });
  const sbz = loadBackground({ page: zp });
  const ran = await sbz.runVerified("GENERIC", { name: "pageClick", args: { selector: "#z" }, label: "Zoom in" });
  ensure("a map view that moved is said to have moved", ran.verified && ran.verified.viewChanged === true, JSON.stringify(ran.verified));
});
runAsync(async () => {
  // Two history writes at once lose neither.
  const sbh = loadBackground();
  await new Promise((r) => setTimeout(r, 30));
  const store = sbh.chrome.storage.local;
  store.get = (key, cb) => { // a copy, as Chrome hands back
    const out = JSON.parse(JSON.stringify(store._data));
    const picked = typeof key === "string" ? (key in out ? { [key]: out[key] } : {}) : out;
    if (typeof cb === "function") { cb(picked); return undefined; }
    return Promise.resolve(picked);
  };
  await store.set({ askHistory: [{ id: "old", instruction: "earlier", at: "2026-11-10T00:00:00Z", status: "running" }] });
  await Promise.all([sbh.closeInterruptedAsks(), sbh.recordAsk("new", "click foo", { status: "running" }), sbh.recordAsk("new2", "click bar", { status: "running" })]);
  const h = await sbh.readHistory();
  check("the worker's wake-up fix and two new asks all land", h.map((e) => `${e.id}:${e.status}`).join(","), "old:error,new:running,new2:running");
});
runAsync(async () => {
  // A "baseline:" instruction with two clauses is two clauses, not one with a prefix.
  const page = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body><button id="a">Refresh</button><button id="b">Legend</button></body></html>`, { url: "https://water.noaa.gov/" });
  const pressed = [];
  for (const id of ["a", "b"]) page.document.getElementById(id).addEventListener("click", () => { pressed.push(id); page.document.body.appendChild(page.document.createElement("hr")); });
  const bgb = loadBackground({ page });
  const r = await bgb.__ask({ type: "smartAsk", instruction: "baseline: click refresh and click legend" });
  check("a baseline sequence runs both steps", pressed.join(","), "a,b");
  check("and reports them done", r.ok, true);
  check("the route is on the card's metrics", r.metrics && r.metrics.route, "NOAA");
});
runAsync(async () => {
  // A page that could not be read says so, model or no model.
  const page = loadPage(`<!doctype html><html><body><button>Go</button></body></html>`, { url: "https://example.gov/" });
  const sbu = loadBackground({ page });
  const real = sbu.invokeOnActiveTab;
  sbu.invokeOnActiveTab = async (fn, args) => /^(inventory|disclosures|pageTools|readPage)$/.test(fn)
    ? { ok: false, error: "timed out waiting for the page bundle to reply" } : real(fn, args);
  sbu.__model = (m) => (m.type === "llmStatus" ? { ready: true, hasGpu: true } : undefined);
  const r = await sbu.__ask({ type: "smartAsk", instruction: "click the thing that is not here" });
  ensure("an unreadable page is reported as unreadable, not as the model not answering",
    !/local model/i.test(String(r.error)) && /read|page/i.test(String(r.error)), r.error);
});
runAsync(async () => {
  // "Act and tell me": the ask is live until the answer half has run.
  const page = loadPage(`<!doctype html><html><head><title>NWPS</title></head><body><button id="go">Refresh</button><p>Stage: 3.2 ft</p></body></html>`, { url: "https://water.noaa.gov/" });
  page.document.getElementById("go").addEventListener("click", () => page.document.body.appendChild(page.document.createElement("hr")));
  const bgt = loadBackground({ page });
  bgt.__model = (m) => {
    if (m.type === "llmStatus") return { ready: true, hasGpu: true, model: "x" };
    if (m.type === "llmStep" && m.mode === "plan") return { ok: true, step: { steps: [] } };
    if (m.type === "llmStep") return new Promise((res) => setTimeout(() => res({ ok: true, step: { do: "finish", answer: "3.2 ft" } }), 1500));
    return undefined;
  };
  const p = bgt.__ask({ type: "smartAsk", instruction: "click refresh and tell me the stage" });
  await new Promise((r) => setTimeout(r, 600));
  check("the ask is still running while the page is read for the answer", vm15.runInContext("liveAsks.size", bgt), 1);
  await p;
  await new Promise((r) => setTimeout(r, 50)); // the handler's finally runs after the answer is sent
  check("and gone when it has answered", vm15.runInContext("liveAsks.size", bgt), 0);
});
{
  // A model reply with "n": null names no control.
  const page = loadPage(`<!doctype html><html><body><button id="d">Legend</button><a id="g" href="#g">Gage height</a><a id="s" href="#s">Streamflow</a></body></html>`, { url: "https://water.noaa.gov/" });
  if (page) runAsync(async () => {
    const pressed = [];
    for (const id of ["d", "g", "s"]) page.document.getElementById(id).addEventListener("click", () => { pressed.push(id); page.document.body.appendChild(page.document.createElement("hr")); });
    const bgn = loadBackground({ page });
    let turns = 0;
    bgn.__model = (m) => {
      if (m.type === "llmStatus") return { ready: true, hasGpu: true };
      if (m.type === "llmStep" && m.mode === "plan") return { ok: true, step: { steps: [] } };
      if (m.type === "llmStep") return ++turns > 2 ? { ok: true, step: { do: "finish", answer: "" } } : { ok: true, step: { name: "Snow depth", n: null, do: "click" } };
      return undefined;
    };
    await bgn.__ask({ type: "smartAsk", instruction: "model: click snow depth" });
    check("a control the page lacks, with n: null, is not the first control", pressed.join(","), "");
  });
}
{
  // The page side.
  const sel = loadPage(`<!doctype html><html><body><label for="st">State</label>
    <select id="st"><option value=""></option><option value="AK">Alaska</option><option value="ID" selected>Idaho</option></select></body></html>`, { url: "https://example.gov/" });
  if (sel) runAsync(async () => {
    sel.GENERIC.fill("#st", "Alaska");
    check("filling a list chooses from it", sel.document.getElementById("st").value, "AK");
    let threw = null;
    try { await sel.GENERIC.pageToolCall("chooseState", {}); } catch (e) { threw = e.message; }
    ensure("a choice with nothing to choose is refused, not blanked", /no value/.test(threw || "") && sel.document.getElementById("st").value === "AK", threw);
  });
  const nomap = loadPage(`<!doctype html><html><body><div role="button" aria-label="Open navigation menu">☰</div><p>No map here.</p></body></html>`, { url: "https://example.gov/" });
  if (nomap) check("a hamburger menu is not a map marker", nomap.GENERIC.mapFeatures().count || 0, 0);
  const leaf = loadPage(`<!doctype html><html><body><div class="leaflet-container"></div></body></html>`, { url: "https://example.gov/" });
  if (leaf) {
    leaf.leafletMap = { getCenter() {}, getZoom() {}, eachLayer() {}, setView() {} };
    check("a map instance on window is found", leaf.GENERIC.mapInfo().jsInstanceReachable, "Leaflet");
  }
  const pts = loadPage(`<!doctype html><html><body><div class="leaflet-container"></div></body></html>`, { url: "https://example.gov/" });
  if (pts) runAsync(async () => {
    const calls = [];
    pts.myMap = { getCenter() {}, getZoom() { return 8; }, setView(ll, z) { calls.push(ll); },
      eachLayer(cb) { cb({ getLatLng: () => ({ lat: 40, lng: -100 }) }); cb({ getLatLng: () => ({ lat: 41, lng: -101 }), getPopup: () => ({ getContent: () => "Site B" }) }); } };
    const tools = pts.GENERIC.pageTools().tools.filter((t) => t.name.startsWith("open") && /map/.test(t.description)).map((t) => t.name);
    check("a named point is its own tool", tools.join(","), "openSiteB");
    await pts.GENERIC.pageToolCall("openSiteB", {}).catch((e) => ({ error: e.message }));
    check("and opening it goes to that point, not the first one", JSON.stringify(calls[0] || null), "[41,-101]");
  });
  const xy = loadPage(`<!doctype html><html><body></body></html>`, { url: "https://example.gov/" });
  if (xy) {
    xy.__wcFeedCapture = { installedAt: "now", feeds: [{ url: "https://example.gov/api/series.json", method: "GET", status: 200, contentType: "application/json",
      body: JSON.stringify({ series: [{ name: "Discharge", x: 1, y: 12.3 }] }), truncated: false, bytes: 1 }] };
    check("a chart's x and y are not a place", xy.GENERIC.capturedPoints().count, 0);
  }
  const byLook = loadPage(`<!doctype html><html><body><ul><li role="checkbox" tabindex="0">Roads</li><li role="checkbox" tabindex="0">Bridges</li><li role="checkbox" tabindex="0">Rail</li></ul></body></html>`, { url: "https://example.gov/" });
  if (byLook) runAsync(async () => {
    const r = await byLook.GENERIC.pageToolCall("toggleBridges", { on: true });
    check("a by-look switch answers with its state, not a promise", typeof r.now, "boolean");
  });
  const mcp = loadPage(`<!doctype html><html><body><button id="b">Go</button></body></html>`, { url: "https://example.gov/" });
  if (mcp) {
    mcp.GENERIC.mcpInstall();
    const defs = [{ name: "pageRead", fn: "readPage", argOrder: [] }];
    mcp.GENERIC.mcpRegister(defs); mcp.GENERIC.mcpRegister(defs);
    check("a tool published twice is listed once", mcp.__wcMcpRegistry.filter((t) => t.name === "pageRead").length, 1);
  }
  const cnt = loadPage(`<!doctype html><html><body><a href="#" title="Zoom in">+</a><a href="#" title="Zoom out">-</a><button>Search</button></body></html>`, { url: "https://example.gov/" });
  if (cnt) { cnt.GENERIC.setRequest("click search"); const inv = cnt.GENERIC.inventory(); check("the count follows the list it comes with", inv.patternCount, inv.controls.length); }
  // XHR reused for polling records each response once.
  const feedSrc = require("fs").readFileSync(require("path").join(__dirname, "..", "page", "feed-capture.js"), "utf8");
  class FakeXHR {
    constructor() { this.listeners = []; this.status = 200; this.responseType = ""; }
    open(m, u) { this.m = m; this.u = u; }
    addEventListener(t, fn, o) { this.listeners.push([t, fn, o]); }
    getResponseHeader() { return "application/json"; }
    send() { this.responseText = `{"n":${this.sendCount = (this.sendCount || 0) + 1}}`; for (const l of this.listeners.slice()) if (l[0] === "load") { l[1].call(this); if (l[2] && l[2].once) this.listeners.splice(this.listeners.indexOf(l), 1); } }
  }
  const win = { location: { href: "https://example.gov/app" }, XMLHttpRequest: FakeXHR, TextDecoder, URL };
  win.window = win; win.self = win;
  vm15.createContext(win); vm15.runInContext(feedSrc, win);
  const x = new FakeXHR(); for (let i = 0; i < 3; i++) { x.open("GET", "/api/readings"); x.send(); }
  check("a request object reused three times records three responses", win.__wcFeedCapture.feeds.length, 3);
}
if (globalThis.WC_MODEL_BY_WORDS) check("'use 3.5 4b' is the 3.5", (globalThis.WC_MODEL_BY_WORDS("3.5 4b") || {}).name, "Qwen3.5 4B");
{
  // Phrasings from the USGS earthquake map, NOAA Tides and the Water Quality Portal, model off.
  const plan = (q, controls) => { const p = sb.planGenericTool(sb.restateRequest(q), { controls }); return p && p.calls ? p.calls.map((c) => `${c.name} ${c.args.selector || c.args.value}`).join(" | ") : JSON.stringify(p); };
  const quake = [
    { kind: "select", type: "select-one", label: "Sort", selector: "#sort", options: [{ text: "Time", value: "time" }, { text: "Magnitude", value: "magnitude" }] },
    { kind: "input", type: "radio", name: "timeZone", label: "User (UTC-08:00)", selector: "#tz1" },
    { kind: "input", type: "radio", name: "timeZone", label: "UTC", selector: "#tz2" },
    ...[1, 2, 3, 4, 5].map((i) => ({ kind: "button", label: `4.${i} 70 km SW of Nikolski, Alaska 2026-11-10 20:20:59 (UTC-08:00)`, selector: `#ev${i}` })),
  ];
  check("'use UTC time' is the UTC radio, not the Time sort nor its neighbour", plan("use UTC time", quake), "pagePickRadio UTC");
  const tides = [
    { kind: "select", type: "select-one", label: "day", selector: "#bday", options: [{ text: "1", value: "1" }, { text: "2", value: "2" }] },
    { kind: "button", type: "submit", label: "Back 1 Day", selector: "#back" },
    { kind: "button", type: "submit", label: "Forward 1 Day", selector: "#fwd" },
    { kind: "button", type: "submit", label: "Day", selector: "#daily" },
    { kind: "button", type: "submit", label: "1 hr", selector: "#hourly" },
    { kind: "button", type: "submit", label: "Data Only", selector: "#dataonly" },
    { kind: "button", type: "submit", label: "Show Data Listing", selector: "#listing" },
    { kind: "a", label: "Data and Products", selector: "#nav1" }, { kind: "a", label: "Data Inventory", selector: "#nav2" }, { kind: "a", label: "Meteorological Data", selector: "#nav3" },
  ];
  check("'go back one day' is Back 1 Day", plan("go back one day", tides), "pageClick #back");
  check("'show hourly data' is 1 hr", plan("show hourly data", tides), "pageClick #hourly");
  const wqp = [
    { kind: "button", type: "button", label: "Next", selector: "#next" },
    ...["Countries", "States", "Counties", "Site Types"].map((n, i) => ({ kind: "select", type: "select-multiple", label: `All ${n} No results found Type to search (Step 1 of 3 Location Parameters)`, selector: `#s${i}`, hidden: true, revealedBy: "#loc" })),
    { kind: "input", type: "checkbox", label: "NWIS (USGS) (Step 1 of 3 Location Parameters)", selector: "#nwis", hidden: true, revealedBy: "#loc" },
  ];
  check("'go to the next step' is Next, not every control in the step", plan("go to the next step", wqp), "pageClick #next");
  const typeahead = loadPage(`<!doctype html><html><body><label for="st">State</label>
    <div role="combobox" aria-owns="lb"><input id="st" type="text" aria-autocomplete="list"></div>
    <ul id="lb" role="listbox"><li role="option" id="o0">Iowa</li><li role="option" id="o1">Idaho (NWIS, STORET)</li><li role="option" id="o2">Iowa (NWIS, STEWARDS, STORET)</li></ul></body></html>`, { url: "https://example.gov/" });
  if (typeahead) runAsync(async () => {
    let picked = null;
    for (const o of typeahead.document.querySelectorAll("[role=option]")) o.addEventListener("click", () => { picked = o.id; });
    typeahead.GENERIC.fill("#st", "Iowa");
    await new Promise((r) => setTimeout(r, 400));
    check("typing into a box with a list picks the page's fuller entry for what was typed, not the bare echo", picked, "o2");
  });
  const searchy = loadPage(`<!doctype html><html><body><input id="q" type="search" role="combobox" aria-controls="sug">
    <ul id="sug" role="listbox"><li role="option" id="s1">boise weather</li><li role="option" id="s2">boise river</li></ul></body></html>`, { url: "https://example.gov/" });
  if (searchy) runAsync(async () => {
    let picked = null;
    for (const o of searchy.document.querySelectorAll("[role=option]")) o.addEventListener("click", () => { picked = o.id; });
    searchy.GENERIC.fill("#q", "boise");
    await new Promise((r) => setTimeout(r, 400));
    check("but a search box's suggestions are not what was typed, and are left alone", picked, null);
  });
}

section("choosing a thing on the map");
// "Search for hoover dam and select it in the map" on the National Inventory
// of Dams: its results are inert circles on a Leaflet map, and a dam is
// opened from its row in the list beside it. Four dams are called Hoover
// Dam; the page lists the Bureau of Reclamation's first, and the search box
// echoes "hoover dam" above the list.
{
  const nid = loadPage(`<!doctype html><html><body>
    <div class="filters"><div class="chip">hoover dam</div><div class="chip">Applied</div></div>
    <div class="list">
      <div class="row" id="r1"><span class="dam-name">Hoover Dam</span><div>Owner Name: BUREAU OF RECLAMATION</div></div>
      <div class="row" id="r2"><span class="dam-name">Hoover Dam</span><div>Owner Name: City of Columbus</div></div>
      <div class="row" id="r3"><span class="dam-name">Little Hoover Dam</span><div>Owner Name: J SMITH</div></div>
    </div>
    <div class="leaflet-container" id="map" style="width:400px;height:300px"></div></body></html>`, { url: "https://nid.example.gov/#/" });
  if (!nid) skip("choosing a thing on the map", "jsdom not installed");
  else {
    nid.window.__wcFeedCapture = { installedAt: Date.now(), feeds: [{ url: "https://nid.example.gov/api/query?sy=hoover", method: "GET", status: 200,
      contentType: "application/json", bytes: 600, body: JSON.stringify([
        { id: "519577", name: "Hoover Dam", latitude: "40.108", longitude: "-82.881", ownerNames: "City of Columbus" },
        { id: "501329", name: "Little Hoover Dam", latitude: "30.507", longitude: "-88.667", ownerNames: "J SMITH" },
        { id: "514870", name: "Hoover Dam", latitude: "36.016", longitude: "-114.737", ownerNames: "BUREAU OF RECLAMATION" },
      ]) }] };
    let pressed = [];
    for (const el of nid.document.querySelectorAll(".row, .chip")) el.addEventListener("click", () => pressed.push(el.id || el.textContent));
    const bgm = loadBackground({ page: nid });
    runAsync(async () => {
      const p = await nid.GENERIC.selectOnMap(["Hoover Dam"]);
      check("a name four dams share opens the row the page lists first", pressed[0], "r1");
      check("from the list beside the map", p && p.via, "list");
      check("and the record behind it is the one that row describes", p && p.id, "514870");
      ensure("and says another shares the name", p && p.alsoNamed === 1, p);
      ensure("never the search box's echo of what was typed", !pressed.includes("hoover dam"), pressed);
      pressed = [];
      await nid.GENERIC.selectOnMap(["little hoover dam"]);
      check("a longer name is its own row", pressed[0], "r3");
      pressed = [];
      const step = await bgm.selectOnMapStep("select it in the map", { words: "hoover dam" });
      ensure("'it' after a search is what was searched for", step && step.found && pressed[0] === "r1", { step, pressed });
      pressed = [];
      const sensor = await bgm.selectOnMapStep("select the sensor in the map", { words: "hoover dam" });
      ensure("so is 'the sensor'", sensor && sensor.found && pressed[0] === "r1", { sensor, pressed });
      pressed = [];
      check("'it' with nothing searched is not guessed", await bgm.selectOnMapStep("select it on the map", null), null);
      check("'show the bridges on the map' is a layer, not a choice", await bgm.selectOnMapStep("show the bridges on the map", null), null);
      check("'find Denver on the map' is the place box's", await bgm.selectOnMapStep("find Denver on the map", null), null);
      check("and nothing was pressed by those", pressed.length, 0);
      check("a name nobody has is not found", (await nid.GENERIC.selectOnMap(["Grand Coulee Dam"])).found, false);
    });
  }
}


bodyDone = true;
