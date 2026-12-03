/* widget-test.js - the built widget, in a page, the way a site would load it.
 *
 *   node widget/test/widget-test.js      (after node widget/scripts/build.js)
 *
 * What is new here is the plumbing, not the agent: the agent is
 * background.js unchanged and has its own suite. So these check the joins -
 * that it mounts from a script tag, that the page the agent sees does not
 * include the widget, that an ask reaches the page and comes back as a
 * card, that the model is asked through the in-page host, that history
 * survives a reload.
 */
const fs = require("fs");
const path = require("path");
const { JSDOM, VirtualConsole, requestInterceptor } = require(path.join(__dirname, "..", "..", "extension", "test", "node_modules", "jsdom"));

const DIST = path.join(__dirname, "..", "dist", "web-controls-widget.js");
const built = fs.readFileSync(DIST, "utf8");
const PAGE_BUILT = fs.readFileSync(path.join(__dirname, "..", "dist", "web-controls-page.js"), "utf8");
const src = (f) => fs.readFileSync(path.join(__dirname, "..", "src", f), "utf8");
const SHIM_SRC = `${src("postable.js")}\n${src("chrome-shim.js")}`;

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}${detail ? `\n       ${detail}` : ""}`); }
};

const APP = `<!doctype html><html><head><title>Reservoir app</title></head><body>
  <nav><a href="/about">About</a></nav>
  <main>
    <h1>Lake Mead storage</h1>
    <div role="tablist">
      <button role="tab" aria-selected="true" id="t-sum">Summary</button>
      <button role="tab" aria-selected="false" id="t-rep">Monthly reports</button>
    </div>
    <label for="units">Units</label>
    <select id="units"><option>Acre-feet</option><option>Cubic meters</option></select>
    <label><input type="checkbox" id="avg"> Show 30-year average</label>
    <p>Storage is 9.1 million acre-feet, 35% of capacity, as of October 1.</p>
  </main>
</body></html>`;

function page({ storage } = {}) {
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => { if (process.env.WC_DEBUG) console.error("jsdom:", e.message, e.detail && e.detail.stack ? e.detail.stack.split("\n").slice(0, 4).join("\n") : ""); });
  const dom = new JSDOM(APP, { url: "https://reservoirs.example.org/lake-mead", runScripts: "dangerously",
    pretendToBeVisual: true, virtualConsole });
  const w = dom.window;
  // jsdom lays nothing out. The same stub the extension's harness uses:
  // everything measures something, unless an ancestor hides it.
  w.Element.prototype.getBoundingClientRect = function () {
    for (let n = this; n && n.nodeType === 1; n = n.parentElement) {
      if ((n.style && n.style.display === "none") || n.hasAttribute("hidden")) {
        return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
      }
    }
    return { width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 };
  };
  if (storage) for (const [k, v] of Object.entries(storage)) w.localStorage.setItem(k, v);
  // The root is closed, which is the point - so the test keeps its own
  // handle on it, the one thing a page script could not do.
  const attach = w.Element.prototype.attachShadow;
  w.Element.prototype.attachShadow = function (init) {
    const root = attach.call(this, init);
    w.__widgetRoot = root;
    return root;
  };
  return w;
}

// Resolves once the document has finished parsing, which is when a tag
// that mounts itself does so.
async function load(w, data = {}) {
  const s = w.document.createElement("script");
  for (const [k, v] of Object.entries(data)) s.dataset[k] = v;
  s.textContent = built;
  w.document.body.appendChild(s);
  if (w.document.readyState === "loading") {
    await new Promise((r) => w.document.addEventListener("DOMContentLoaded", r, { once: true }));
  }
  await new Promise((r) => setTimeout(r, 0));
}

const ensure_ = (name, ok, detail) => check(name, !!ok, detail);
const flat = (t) => String(t || "").toLowerCase().replace(/\s+/g, " ").trim();

(async () => {
  console.log("mounting");
  {
    const w = page();
    await load(w, { title: "Ask the reservoir", suggestions: "show the monthly reports|what is the storage" });
    check("it mounts itself from its script tag", !!(w.WebControls && w.document.querySelector("[data-web-controls-widget]")));
    const host = w.document.querySelector("[data-web-controls-widget]");
    check("and its root is closed to the page", host && host.shadowRoot === null);
    const root = w.__widgetRoot;
    const launcher = root && root.querySelector(".launcher");
    check("a launcher button is drawn", !!launcher && launcher.getAttribute("aria-label") === "Open Ask the reservoir");
    launcher.click();
    await new Promise((r) => setTimeout(r, 50));
    check("clicking it opens the panel", !root.querySelector(".panel").hidden);
    check("and offers the site's suggestions", [...root.querySelectorAll(".ex")].map((b) => b.textContent)
      .join("|") === "show the monthly reports|what is the storage");
    // Hold to talk sits beside Ask, and is hidden where the browser cannot
    // listen - jsdom has no speech recognition, so here it is hidden.
    const mic = root.querySelector(".mic");
    check("a hold-to-talk button is drawn beside Ask", !!mic && mic.getAttribute("aria-label") === "Hold to talk");
    check("and hidden where the browser cannot listen", mic && mic.hidden === true);
    const inv = w.GENERIC.inventory();
    const labels = inv.controls.map((c) => flat(c.label));
    check("the agent sees the page's controls", labels.some((l) => l.includes("monthly reports")), labels.join(" | "));
    check("and none of the widget's", !labels.some((l) => /^(ask|load model|clear|open ask the reservoir)$/.test(l)),
      labels.join(" | "));
    check("a second mount returns the first", w.WebControls.mount() === w.WebControls.mount());
  }

  console.log("asking, with no model");
  {
    const w = page();
    await load(w);
    const wc = w.WebControls.mount();
    const pressed = [];
    w.document.getElementById("t-rep").addEventListener("click", () => pressed.push("reports"));
    const res = await wc.ask("show the monthly reports");
    check("a request the page names is carried out", pressed.includes("reports"), JSON.stringify(res).slice(0, 300));
    check("and comes back as a card", !!(res && (res.display || res.error)));
    const cards = w.__widgetRoot.querySelectorAll(".card");
    check("which the panel draws", cards.length >= 1 && !w.__widgetRoot.querySelector(".card.running"));
    const stored = JSON.parse(w.localStorage.getItem("web-controls") || "{}");
    const hist = Object.values(stored).find((v) => Array.isArray(v) && v.some((e) => e && e.instruction));
    check("the ask is kept in the page's storage", !!hist && hist.some((e) => e.instruction === "show the monthly reports"));

    // Reload: a new page, the same storage.
    const w2 = page({ storage: { "web-controls": w.localStorage.getItem("web-controls") } });
    await load(w2);
    const wc2 = w2.WebControls.mount();
    wc2.open();
    await new Promise((r) => setTimeout(r, 100));
    const echoes = [...w2.__widgetRoot.querySelectorAll(".echo, .past-q")].map((n) => n.textContent);
    check("and is still there after the page reloads", echoes.includes("show the monthly reports"), echoes.join(" | "));
  }

  // A page whose load event never comes - one hung image or tracker - is
  // still a page that can be used. Every ask on one waited out a ten-second
  // timeout for a "complete" nobody was going to announce.
  console.log("a page still loading its last image");
  {
    const w = page();
    await load(w);
    Object.defineProperty(w.document, "readyState", { configurable: true, get: () => "interactive" });
    const wc = w.WebControls.mount();
    const pressed = [];
    w.document.getElementById("t-rep").addEventListener("click", () => pressed.push("reports"));
    const began = Date.now();
    await wc.ask("show the monthly reports");
    const took = Date.now() - began;
    check("is acted on", pressed.includes("reports"));
    check("without waiting for the load event", took < 5000, `${took}ms`);
  }

  console.log("asking, with a model");
  {
    const w = page();
    // The same interface as the in-page host, its decisions scripted: the
    // model, asked to choose, picks the checkbox by name.
    const asked = [];
    const fakeHost = {
      ready: true,
      status() { return { ready: true, loading: false, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC",
        progress: null, fraction: 1, hasGpu: true, gpu: null, where: "a test" }; },
      async step(model, prompt) {
        asked.push({ model, prompt });
        return { text: JSON.stringify({ why: "the average line", name: "Show 30-year average", do: "check", on: true }),
          ms: 5, cost: {} };
      },
      async embed() { throw new Error("off"); },
      async release() {},
      load() {},
    };
    const s = w.document.createElement("script");
    s.dataset.manual = "";
    s.textContent = built;
    w.document.body.appendChild(s);
    const wc = w.WebControls.mount({ _modelHost: fakeHost, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC" });
    const res = await wc.ask("overlay the long-term normal on the chart");
    const box = w.document.getElementById("avg");
    check("the model is asked through the page's own host", asked.length >= 1, JSON.stringify(res).slice(0, 300));
    check("with the model the site chose", asked.every((a) => a.model === "Llama-3.2-3B-Instruct-q4f16_1-MLC"));
    check("its decision is carried out on the page", box.checked === true, JSON.stringify(res).slice(0, 400));
  }

  console.log("cancelling a request");
  {
    const w = page();
    let interrupted = 0;
    const decide = { text: JSON.stringify({ why: "the average line", name: "Show 30-year average", do: "check", on: true }), ms: 5, cost: {} };
    const slowHost = {
      status() { return { ready: true, loading: false, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC",
        progress: null, fraction: 1, hasGpu: true, gpu: null, where: "a test" }; },
      step: async () => { await new Promise((r) => setTimeout(r, 4000)); return decide; },
      interrupt() { interrupted++; },
      async embed() { throw new Error("off"); },
      async release() {},
      load() {},
    };
    const s = w.document.createElement("script");
    s.dataset.manual = "";
    s.textContent = built;
    w.document.body.appendChild(s);
    const wc = w.WebControls.mount({ _modelHost: slowHost });
    const pending = wc.ask("overlay the long-term normal on the chart");
    await new Promise((r) => setTimeout(r, 400));
    const t0 = Date.now();
    await wc.cancel();
    const res = await pending;
    const took = Date.now() - t0;
    check("a cancelled request answers at once", took < 1500, `${took}ms`);
    check("and says it was cancelled", !!(res && res.cancelled), JSON.stringify(res).slice(0, 200));
    await new Promise((r) => setTimeout(r, 4500));
    check("nothing is done to the page after it", w.document.getElementById("avg").checked === false);
    check("the model is told to stop", interrupted >= 1);
    // The stop square sits in the input box, where the send arrow was, and
    // pressing it is a cancel.
    slowHost.step = async () => { await new Promise((r) => setTimeout(r, 4000)); return decide; };
    const root = w.__widgetRoot;
    const pending2 = wc.ask("overlay the long-term normal on the chart");
    await new Promise((r) => setTimeout(r, 400));
    const stopBtn = root.querySelector(".compose .stop");
    const sendBtn = root.querySelector(".compose .send");
    check("while running, the input box shows a stop button", !!stopBtn && !stopBtn.hidden && sendBtn.hidden);
    check("and not one under the running card", !root.querySelector(".card .stop"));
    const t1 = Date.now();
    stopBtn.click();
    const res2 = await pending2;
    check("pressing it cancels at once", Date.now() - t1 < 1500 && !!(res2 && res2.cancelled), JSON.stringify(res2).slice(0, 200));
    check("and the send arrow comes back", stopBtn.hidden && !sendBtn.hidden);
    await new Promise((r) => setTimeout(r, 4500));
    slowHost.step = async () => decide;
    const next = await wc.ask("overlay the long-term normal on the chart");
    check("and the next request runs normally", w.document.getElementById("avg").checked === true, JSON.stringify(next).slice(0, 300));
  }

  console.log("a site the extension has a manifest for");
  {
    // water.noaa.gov, as captured for the extension's benchmarks. The
    // extension routes it to the hand-written NOAA manifest; so must this,
    // or the two are not being compared on the same agent.
    const html = fs.readFileSync(path.join(__dirname, "..", "..", "research", "live-scoring", "pages", "noaa.html"), "utf8");
    const virtualConsole = new VirtualConsole();
    virtualConsole.on("jsdomError", () => {});
    const w = new JSDOM(html, { url: "https://water.noaa.gov/", runScripts: "outside-only",
      pretendToBeVisual: true, virtualConsole }).window;
    w.Element.prototype.getBoundingClientRect = () => ({ width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 });
    check("nothing is loaded for it before it is needed", !w.NOAA);
    w.eval(built);
    const wc = w.WebControls.mount();
    await wc.ask("open the resources menu");
    check("the NOAA manifest is loaded once the agent reaches into the page",
      !!(w.NOAA && typeof w.NOAA.mapNote === "function"));
  }
  {
    // A page that has taken a built-in's name. NOAA's precipitation server
    // defines a global Map for its map widget, and the agent died at boot
    // on new Map(). The widget binds its own.
    const virtualConsole = new VirtualConsole();
    virtualConsole.on("jsdomError", () => {});
    const w = new JSDOM(`<!doctype html><html><body><button>Go</button></body></html>`, { url: "https://example.org/", runScripts: "outside-only",
      pretendToBeVisual: true, virtualConsole }).window;
    w.Map = function NotAMap() {}; w.Set = 42; w.Promise = null;
    w.eval(built);
    let mounted = null; let threw = "";
    try { mounted = w.WebControls.mount({ _modelHost: { status: () => ({ ready: false, loading: false, hasGpu: false }), async step() { throw new Error("off"); }, load() {}, embed: async () => { throw new Error("off"); }, release: async () => {} } }); } catch (e) { threw = String(e && e.message); }
    check("a page that redefines Map, Set and Promise still gets a working widget", !!mounted && typeof mounted.ask === "function", threw);
    if (mounted) { const r = await mounted.ask("click go"); check("and an ask on it comes back as a card", !!(r && r.display), JSON.stringify(r).slice(0, 120)); }
  }
  {
    // A page with an element whose id is a manifest's name, and its own
    // keyboard shortcuts. window.SITE is then that element, whose native
    // click() took the agent's click; and typing in the widget reached the
    // page's shortcuts.
    const virtualConsole = new VirtualConsole();
    virtualConsole.on("jsdomError", () => {});
    const w = new JSDOM(`<!doctype html><html><body><div id="SITE"></div><button id="go">Go</button></body></html>`, { url: "https://example.org/", runScripts: "outside-only",
      pretendToBeVisual: true, virtualConsole }).window;
    w.Element.prototype.getBoundingClientRect = () => ({ width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 });
    let pressed = 0, shortcuts = 0;
    w.document.getElementById("go").addEventListener("click", () => { pressed++; });
    w.document.addEventListener("keydown", () => { shortcuts++; });
    // And a global of the host's own under another manifest's name.
    w.NOAA = { inventory: () => ({ controls: [] }), pageToolCall: () => ({ ok: false, error: "the host's own" }) };
    w.eval(built);
    const mounted = w.WebControls.mount({ _modelHost: { status: () => ({ ready: false, loading: false, hasGpu: false }), async step() { throw new Error("off"); }, load() {}, embed: async () => { throw new Error("off"); }, release: async () => {} } });
    await mounted.ask("click go");
    check("a host global or element under a manifest's name does not take the agent's calls", pressed === 1, `pressed ${pressed}`);
    const host = w.document.querySelector("[data-web-controls-widget]");
    host.dispatchEvent(new w.KeyboardEvent("keydown", { key: "k", bubbles: true, composed: true }));
    check("a key typed in the widget does not reach the page's shortcuts", shortcuts === 0, `shortcuts ${shortcuts}`);
    // A Turbo-style visit swaps the body; the widget comes back.
    const fresh = w.document.createElement("body");
    fresh.innerHTML = "<p>next page</p>";
    w.document.documentElement.replaceChild(fresh, w.document.body);
    await new Promise((r) => setTimeout(r, 0));
    check("a swapped-out body does not take the widget with it", !!w.document.querySelector("[data-web-controls-widget]"));
    mounted.unmount ? mounted.unmount() : null;
  }

  console.log("routing");
  {
    const w = page();
    await load(w);
    w.WebControls.mount();
    w.history.pushState({}, "", "/lake-mead/reports");
    check("a client-side route change does not break the page", w.location.pathname === "/lake-mead/reports");
  }

  console.log("two requests at once");
  {
    // The second used to be dropped - after the input box had been cleared.
    const w = page();
    await load(w);
    const wc = w.WebControls.mount();
    const pressed = [];
    w.document.getElementById("t-rep").addEventListener("click", () => pressed.push("reports"));
    w.document.getElementById("t-sum").addEventListener("click", () => pressed.push("summary"));
    const [a, b] = await Promise.all([wc.ask("show the monthly reports"), wc.ask("show the summary")]);
    check("both are carried out, in order", pressed.join(",") === "reports,summary", pressed.join(","));
    check("and both come back", !!a && !!b);
    const root = w.__widgetRoot;
    check("and both are on screen, finished", root.querySelectorAll(".echo").length >= 2
      && !root.querySelector(".card.running"));
  }

  console.log("reopening mid-ask");
  {
    // Opening the panel redraws it. Mid-ask, that redraw used to empty the
    // log under the running card, so the answer went nowhere visible.
    const w = page();
    await load(w);
    const wc = w.WebControls.mount();
    wc.open();
    const pending = wc.ask("show the monthly reports");
    await new Promise((r) => setTimeout(r, 5));
    wc.close();
    wc.open();
    await pending;
    await new Promise((r) => setTimeout(r, 50));
    const root = w.__widgetRoot;
    check("the answer is still drawn", !root.querySelector(".card.running") && root.querySelectorAll(".log .card").length >= 1,
      root.querySelector(".log").textContent.slice(0, 200));
    // A static "Still running" card redrawn from the history is what the
    // lost answer looked like: something on screen, and not the answer.
    check("and is the answer, not a stale running card", !root.querySelector(".log").textContent.includes("Still running"),
      root.querySelector(".log").textContent.slice(0, 200));
    const echoes = [...root.querySelectorAll(".log > .echo")].map((n) => n.textContent);
    check("once", echoes.filter((t) => t === "show the monthly reports").length === 1, echoes.join(" | "));
  }

  console.log("unmounting");
  {
    const w = page();
    await load(w);
    const first = w.WebControls.mount();
    first.unmount();
    check("the panel is gone", !w.document.querySelector("[data-web-controls-widget]"));
    const second = w.WebControls.mount();
    check("and mounting again gives a new one", second !== first && !!w.document.querySelector("[data-web-controls-widget]"));
  }

  console.log("a site that turns the model off");
  {
    const w = page();
    await load(w, { useModel: "false" });
    w.WebControls.mount().open();
    check("offers no download", w.__widgetRoot.querySelector(".model").hidden === true);
  }

  console.log("a full storage quota");
  {
    // A refused write left the old value readable, so every ask after it
    // vanished from the history.
    const w = page();
    await load(w);
    const wc = w.WebControls.mount();
    await wc.ask("show the monthly reports");
    w.Storage.prototype.setItem = () => { throw new w.DOMException("full", "QuotaExceededError"); };
    await wc.ask("show the summary");
    wc.close();
    wc.open();
    await new Promise((r) => setTimeout(r, 50));
    const asked = [...w.__widgetRoot.querySelectorAll(".echo, .past-q")].map((n) => n.textContent);
    check("asks after the quota is hit are still in the history", asked.includes("show the summary"), asked.join(" | "));
  }

  console.log("the host app's console");
  {
    const w = page();
    const logged = [];
    w.console.log = (...a) => logged.push(a.join(" "));
    await load(w);
    await w.WebControls.mount().ask("show the monthly reports");
    check("loading and asking print nothing", logged.length === 0, logged.slice(0, 3).join(" | "));
  }

  console.log("the model host");
  {
    // From its source, with WebLLM faked: the real one needs WebGPU.
    const vm = require("vm");
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "model-host.js"), "utf8");
    const box = { URL, setTimeout, clearTimeout, location: { href: "https://example.org/" }, Worker: function () {},
      navigator: {}, globalThis: {} };
    vm.createContext(box);
    vm.runInContext(`${src}\nthis.createModelHost = createModelHost;`, box);
    const fakeApi = (calls, { workerLoad = "ok" } = {}) => ({
      CreateWebWorkerMLCEngine: async () => {
        calls.push("worker");
        if (workerLoad === "fail") throw new Error("out of memory");
        return { unload() {} };
      },
      CreateMLCEngine: async () => { calls.push("main"); return { unload() {} }; },
    });
    const waitFor = async (host) => { for (let i = 0; i < 50 && host.status().loading; i++) await new Promise((r) => setTimeout(r, 5)); };

    let calls = [];
    let host = box.createModelHost({ loadLib: async () => fakeApi(calls),
      makeWorker: () => { throw new Error("blocked by CSP"); } });
    host.load("m");
    await waitFor(host);
    check("a worker that cannot start falls back to the page", calls.join(",") === "main" && host.status().where === "the page",
      calls.join(","));

    calls = [];
    host = box.createModelHost({ loadLib: async () => fakeApi(calls, { workerLoad: "fail" }),
      makeWorker: () => ({ worker: { addEventListener() {}, terminate() {} } }) });
    host.load("m");
    await waitFor(host);
    check("a worker that started but failed to load does not download it all again",
      calls.join(",") === "worker" && /out of memory/.test(host.status().error || ""), `${calls.join(",")} ${host.status().error}`);

    // A page without crypto.randomUUID, as www.drought.gov turned out to
    // be: WebLLM labels its worker messages with it, and the model never
    // loaded there.
    const boxU = { URL, setTimeout, clearTimeout, location: { href: "https://example.org/" }, Worker: function () {},
      navigator: {}, crypto: { getRandomValues: (a) => require("crypto").getRandomValues(a) } };
    boxU.globalThis = boxU;
    vm.createContext(boxU);
    vm.runInContext(`${src}\nthis.createModelHost = createModelHost;`, boxU);
    boxU.createModelHost({ loadLib: async () => ({}), makeWorker: null });
    ensure_("a page without crypto.randomUUID is given one",
      typeof boxU.crypto.randomUUID === "function" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(boxU.crypto.randomUUID()));

    let interrupted = false;
    host = box.createModelHost({ loadLib: async () => ({
      CreateMLCEngine: async () => ({
        chat: { completions: { create: () => new Promise(() => {}) } },
        interruptGenerate() { interrupted = true; },
      }),
    }), useWorker: false });
    let err = null;
    try { await host.step("m", "hi", { timeoutMs: 30 }); } catch (e) { err = e; }
    check("a decision that times out is stopped, not left running", interrupted && /timed out/.test(String(err)));

    // Switching models while one is loading: the abandoned load must not
    // mark its successor ready, nor on failing wipe the successor's state.
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    {
      const made = [];
      const api = { CreateMLCEngine: async (id) => { made.push(id); await sleep(id === "A" ? 30 : 150); if (id === "A") throw new Error("A out of memory"); return { id, unload() {} }; } };
      const h = box.createModelHost({ loadLib: async () => api, useWorker: false });
      h.load("A"); await sleep(5); h.load("B");
      await sleep(60);
      const mid = h.status();
      check("a model abandoned mid-load does not speak for the next one", !mid.ready && mid.loading && mid.model === "B", JSON.stringify(mid));
      await waitFor(h);
      await h.step("B", "hi").catch(() => {});
      check("and the next one is built once", made.filter((m) => m === "B").length, 1);
    }
    {
      let attempts = 0;
      const h = box.createModelHost({ loadLib: async () => { if (++attempts === 1) throw new Error("Failed to fetch web-llm.js"); return { CreateMLCEngine: async (id) => ({ id, unload() {} }) }; }, useWorker: false });
      h.load("m"); await waitFor(h);
      h.load("m"); await waitFor(h);
      check("a failed library fetch can be tried again", h.status().ready, true);
    }
    {
      const engine = { chat: { completions: { create: async (req) => req.response_format
        ? (async function* () { throw new Error("grammar compile failed"); })()
        : (async function* () { yield { choices: [{ delta: { content: "fine" } }] }; })() } } };
      const h = box.createModelHost({ loadLib: async () => ({ CreateMLCEngine: async () => engine }), useWorker: false });
      const out = await h.step("m", "hi", { schema: { type: "object" } }).catch((e) => ({ text: `threw: ${e.message}` }));
      check("a schema the engine cannot compile is retried without it", out.text, "fine");
    }
  }

  console.log("results the page hands back");
  {
    // fill() returns the box it typed into. On an Angular page that box
    // carries __ngContext__, the app's whole object graph, and copying it key
    // by key froze the National Inventory of Dams' tab.
    const w = page();
    w.eval(`${SHIM_SRC}\nwindow.__mkShim = createChromeShim;`);
    const shim = w.__mkShim({ modelHost: { status: () => ({}) }, pageGlobals: () => ["T"] });
    const box = w.document.createElement("input");
    w.document.body.appendChild(box);
    const app = { name: "app" };
    app.self = app; app.view = [app, box]; box.__ngContext__ = app;
    w.T = { fill: () => box, nested: () => ({ el: box, deep: app }) };
    const r = await shim.chrome.tabs.sendMessage(1, { type: "call", fn: "fill", args: [] });
    check("an element handed back is described, not walked", r.ok && r.result && r.result.element, "input");
    const r2 = await shim.chrome.tabs.sendMessage(1, { type: "call", fn: "nested", args: [] });
    check("and an object that loops through one comes back, bounded", r2.ok && r2.result.el.element, "input");
    shim.dispose();
  }

  console.log("a page served through the mini browser's proxy");
  {
    // The proxy serves https://www.drought.gov/data-maps as
    // /www.drought.gov/data-maps on its own origin. The agent must still
    // route on drought.gov, or no site manifest ever matches.
    const dom = new JSDOM("<!doctype html><title>Drought</title>", { url: "http://localhost:8787/www.drought.gov/data-maps?view=1#top", runScripts: "outside-only" });
    const w = dom.window;
    w.eval(`${SHIM_SRC}\nwindow.__mkShim = createChromeShim;`);
    const shim = w.__mkShim({ modelHost: { status: () => ({}) }, pageGlobals: () => [], pageUrl: "https://www.drought.gov/" });
    check("the agent sees the site's own address", shim.pageHref(), "https://www.drought.gov/data-maps?view=1#top");
    const [tab] = await shim.chrome.tabs.query({});
    check("and the tab reports it", tab.url, "https://www.drought.gov/data-maps?view=1#top");
    w.history.pushState({}, "", "/www.drought.gov/by-sector");
    check("a client-side route keeps the mapping", shim.pageHref(), "https://www.drought.gov/by-sector");
    w.history.pushState({}, "", "/current-conditions");
    check("and a router that dropped the proxy's prefix still lands on the site", shim.pageHref(), "https://www.drought.gov/current-conditions");
    shim.dispose();
    const plain = w.__mkShim({ modelHost: { status: () => ({}) }, pageGlobals: () => [] });
    check("without pageUrl, the address is the page's own", plain.pageHref(), w.location.href);
    plain.dispose();
  }

  console.log("the mini browser: the agent around the frame");
  {
    // The parent is the address-bar page; the frame shows a site served by
    // the proxy from the site's own subdomain, with the proxy's shim first
    // in <head> (it reports where the frame is: the frame is another
    // origin, so nothing in it can be read from the parent) and
    // web-controls-page.js before </body>. The widget is mounted on the
    // frame, so the agent, the model and the history are in the parent and
    // a navigation in the frame does not end them.
    const SHELL = "http://localhost:8787";
    const SITE = "http://www--lakes--example.localhost:8787";
    const SHIM = fs.readFileSync(path.join(__dirname, "..", "..", "browser", "app", "proxy-shim.js"), "utf8");
    const framed = (body) => `<!doctype html><html><head><title>Lakes</title><script src="${SITE}/__wc/proxy-shim.js" data-me="${SHELL}" data-proxy="localhost:8787"></script></head><body>${body}
      <script>window.SLOW = { hang: () => new Promise(() => {}) };</script>
      <script src="${SITE}/__wc/web-controls-page.js"></script></body></html>`;
    const pages = {
      [`${SITE}/`]: framed(APP.replace(/^[\s\S]*<body>|<\/body>[\s\S]*$/g, "")),
      [`${SITE}/reports`]: framed(`<h1>Monthly reports</h1><label><input type="checkbox" id="wet"> Only wet months</label><p>Twelve reports.</p>`),
    };
    const serve = requestInterceptor((request) => {
      if (request.url === `${SITE}/__wc/web-controls-page.js`) return new Response(PAGE_BUILT, { headers: { "Content-Type": "text/javascript" } });
      if (request.url === `${SITE}/__wc/proxy-shim.js`) return new Response(SHIM, { headers: { "Content-Type": "text/javascript" } });
      if (pages[request.url]) return new Response(pages[request.url], { headers: { "Content-Type": "text/html" } });
      return new Response("not found", { status: 404 });
    });
    const virtualConsole = new VirtualConsole();
    virtualConsole.on("jsdomError", (e) => { if (process.env.WC_DEBUG) console.error("jsdom:", e.message); });
    const dom = new JSDOM(`<!doctype html><body><iframe id="frame"></iframe></body>`, { url: `${SHELL}/`, runScripts: "dangerously",
      pretendToBeVisual: true, resources: { interceptors: [serve] }, virtualConsole });
    const w = dom.window;
    const frame = w.document.getElementById("frame");
    const attach = w.Element.prototype.attachShadow;
    w.Element.prototype.attachShadow = function (init) { const root = attach.call(this, init); w.__widgetRoot = root; return root; };
    // jsdom lays nothing out, in the frame either: everything measures something.
    const measure = function () { return { width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 }; };
    const tick = (ms) => new Promise((r) => setTimeout(r, ms));
    const show = (url) => new Promise((r) => {
      const heard = () => {
        if (frame.contentWindow.location.href !== url) return;
        frame.removeEventListener("load", heard);
        frame.contentWindow.Element.prototype.getBoundingClientRect = measure;
        r();
      };
      frame.addEventListener("load", heard);
      frame.src = url;
    }).then(() => tick(50)); // the page's report arrives after its load

    const s = w.document.createElement("script");
    s.dataset.manual = "";
    s.textContent = built;
    w.document.body.appendChild(s);
    const asked = [];
    const decide = (name) => ({ text: JSON.stringify({ why: "asked", name, do: "check", on: true }), ms: 5, cost: {} });
    const host = {
      status: () => ({ ready: true, loading: false, model: "Llama-3.2-3B-Instruct-q4f16_1-MLC", progress: null, fraction: 1, hasGpu: true, gpu: null, where: "a test" }),
      step: async (model, prompt) => { asked.push(prompt); return decide(/wet/i.test(prompt) ? "Only wet months" : "Show 30-year average"); },
      async embed() { throw new Error("off"); }, async release() {}, load() {}, interrupt() {},
    };
    const wc = w.WebControls.mount({ frame, _modelHost: host, storageKey: "web-controls:browser" });
    check("mounted in the parent, not the frame", !!w.document.querySelector("[data-web-controls-widget]"));
    const early = await wc.ask("tick the average");
    check("with no site open, the panel says to open one", /open a site first/.test(early && early.error), JSON.stringify(early).slice(0, 200));
    // A second adapter on the same frame, to look at what the agent's sees.
    w.eval(`${src("frame-page.js")}\nwindow.__framePage = createFramePage;`);
    const fp = w.__framePage(frame);
    const seen = [];
    fp.watch(() => seen.push("loading"), () => seen.push("complete"));

    await show(`${SITE}/`);
    check("the framed page carries the shim, the manifests and the bridge, not the widget",
      frame.contentWindow.__wcProxyShim === true && frame.contentWindow.__wcPageInstalled === true && !!frame.contentWindow.GENERIC && !frame.contentWindow.WebControls);
    check("the page told the parent its real address", fp.href(), "https://www.lakes.example/");
    check("and that it loaded", seen.join(","), "loading,complete");
    const inv = await wc.inventory();
    check("inventory() reads the frame", !!(inv && inv.controls) && JSON.stringify(inv.controls).includes("30-year average"), JSON.stringify(inv).slice(0, 200));
    check("and names the page by its real address, not the proxy's", inv.url === "https://www.lakes.example/" && !JSON.stringify(inv).includes("localhost:8787"), String(inv.url));
    // What the agent is told and what it hands back, across the bridge: a
    // proxied address goes up real, and this site's real address comes down
    // as the page has it.
    frame.contentWindow.ECHO = { same: (u) => ({ isHere: u === `${SITE}/reports`, other: u, here: frame.contentWindow.location.href }) };
    const echo = await fp.call({ fn: "same", args: ["https://www.lakes.example/reports"] }, ["ECHO"]);
    check("the site's real address reaches the page as its proxied one", echo.ok && echo.result.isHere === true, JSON.stringify(echo));
    check("and the page's address reaches the agent real", echo.result.here, "https://www.lakes.example/");
    const other = await fp.call({ fn: "same", args: ["https://www.weather.gov/x"] }, ["ECHO"]);
    check("another site's address is passed as it is", other.result.other, "https://www.weather.gov/x");
    frame.contentWindow.ECHO.fail = () => { throw new Error(`no such page: ${frame.contentWindow.location.origin}/nope`); };
    const failed = await fp.call({ fn: "fail", args: [] }, ["ECHO"]);
    check("an error names the real address too", failed.error, "no such page: https://www.lakes.example/nope");
    const res = await wc.ask("overlay the long-term normal on the chart");
    check("an ask is carried out in the frame", frame.contentDocument.getElementById("avg").checked === true, JSON.stringify(res).slice(0, 300));
    const back = await fp.call({ fn: "goBack", args: [] }, ["GENERIC"]);
    check("go back on the first page opened stays put, and says so", back.ok && /nothing to go back to/.test(back.result.note) && fp.href() === "https://www.lakes.example/", JSON.stringify(back));

    // The frame moves to another page: the agent, its history and the
    // model are still here. A call the first page never answered because
    // it went away is told what the extension is told, and the agent reads
    // a navigating press as working.
    const hung = fp.call({ fn: "hang", args: [] }, ["SLOW"]).then(() => "answered", (e) => String(e.message));
    await show(`${SITE}/reports`);
    check("a call left waiting when the page goes away is a closed channel", /message channel closed/.test(await hung), await hung);
    check("the new page's address", fp.href(), "https://www.lakes.example/reports");
    check("and its navigation was announced as loading, then complete", seen.join(","), "loading,complete,loading,complete");
    check("after a second page there is somewhere to go back to", fp.canGoBack() === true);
    const res2 = await wc.ask("only the wet months");
    check("after a navigation the next ask works on the new page", frame.contentDocument.getElementById("wet").checked === true, JSON.stringify(res2).slice(0, 300));
    const hist = (JSON.parse(w.localStorage.getItem("web-controls:browser") || "{}").askHistory) || [];
    check("and the history holds both asks, across pages", hist.length >= 2 && hist.some((h) => /wet months/.test(h.instruction)) && hist.some((h) => /long-term/.test(h.instruction)), JSON.stringify(hist.map((h) => h.instruction)));
    // A route change: the page says where it is now, with no load.
    frame.contentWindow.history.pushState(null, "", "/reports?month=may");
    await tick(50);
    check("a route change is reported as the new address", fp.href(), "https://www.lakes.example/reports?month=may");
    check("and announced as a load, so the agent re-reads", seen.slice(-2).join(","), "loading,complete");
    fp.dispose();
    wc.unmount();
  }

  console.log("a model the widget's list does not know");
  {
    const w = page();
    const loads = [];
    const host = {
      status: () => ({ ready: false, loading: false, model: null, hasGpu: true, gpu: null }),
      load: (id) => loads.push(id),
      async step() { throw new Error("off"); }, async embed() { throw new Error("off"); }, async release() {},
    };
    const s = w.document.createElement("script");
    s.dataset.manual = "";
    s.textContent = built;
    w.document.body.appendChild(s);
    const wc = w.WebControls.mount({ _modelHost: host, model: "gemma-2-2b-it-q4f16_1-MLC" });
    const picker = w.__widgetRoot.querySelector("select");
    check("the site's own model id is in the picker", [...picker.options].some((o) => o.value === "gemma-2-2b-it-q4f16_1-MLC"));
    await wc.loadModel();
    check("and is what Load model loads", loads[0], "gemma-2-2b-it-q4f16_1-MLC");
    await wc.setModel("Llama-3.2-1B-Instruct-q4f16_1-MLC");
    check("setModel moves the picker too", picker.value, "Llama-3.2-1B-Instruct-q4f16_1-MLC");
  }

  console.log("the built widget's surface");
  {
    const w = page();
    w.eval(built);
    check("mount and the default model are offered", typeof w.WebControls.mount === "function" && typeof w.WebControls.defaultModel === "string");
    check("the page's half installs no widget", !/WebControls\s*=/.test(PAGE_BUILT) && /__wcPageInstalled/.test(PAGE_BUILT));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
