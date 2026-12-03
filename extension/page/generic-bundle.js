/* ============================================================================
 * generic-controls.js - paste into the DevTools console on ANY page.
 *
 *   window.WC       generic DOM primitives, identical to the WC block in
 *                    every other file here. Keep them in sync.
 *   window.GENERIC  a manifest that needs no site-specific code at all: it
 *                    reads the live page and acts on it by selector, instead
 *                    of through named per-site functions like USGS.setParameter.
 *
 * This is the "no manifest yet" tier. web-controls.js / site-controls.js /
 * noaa-controls.js / forecastpoints-controls.js are all hand-written for one
 * specific page, which is what makes them reliable, and what makes them not
 * generalize. GENERIC trades some of that reliability for working on a page
 * nobody has looked at yet: instead of GENERIC.setParameter('discharge'), you
 * (or an LLM) call GENERIC.inventory() to see what's on the page, then
 * GENERIC.click(selector) / GENERIC.selectOption(selector, value) / etc.
 * against the exact selectors it just printed.
 *
 * After pasting, try:
 *   GENERIC.inventory()             // every control on the page, deduplicated
 *   GENERIC.mapInfo()               // is there a map, can it be driven
 *   GENERIC.click('#some-button')
 *   GENERIC.selectOption('#basemap-select', 'satellite')
 * ========================================================================== */
(() => {
  /* ---------- Layer 1: generic primitives ---------- */

  // querySelectorAll that also searches inside open shadow roots
  // A same-origin iframe is part of the page in every sense that matters:
  // government dashboards embed their map, their table and their filters
  // that way constantly, and none of it was reachable. Cross-origin frames
  // are a different document the browser will not open, and are skipped.
  const sameOriginDoc = (frame) => {
    try {
      const doc = frame.contentDocument;
      return doc && doc.documentElement ? doc : null;
    } catch (e) { return null; }   // cross-origin: not ours to read
  };

  const deepQueryAll = (sel, root = document) => {
    const out = [];
    const visit = (node) => {
      node.querySelectorAll(sel).forEach((el) => out.push(el));
      node.querySelectorAll("*").forEach((el) => el.shadowRoot && visit(el.shadowRoot));
      node.querySelectorAll("iframe, frame").forEach((f) => {
        const doc = sameOriginDoc(f);
        if (doc) visit(doc);
      });
    };
    visit(root);
    return out;
  };

  // A selector inside a frame cannot be queried from the top document, so it
  // is written as "<frame> >>> <inner>" and resolved by hopping in. The same
  // string therefore identifies a control wherever it lives.
  // A shadow root is hopped into the same way, from its host: an address
  // inside one is only unique inside it, and searched from the top it
  // found the page's own first match - a lone "button" in a component was
  // the page's first button.
  const FRAME_SEP = " >>> ";
  const deepQuery = (sel, root) => {
    if (typeof sel === "string" && sel.includes(FRAME_SEP)) {
      const [frameSel, ...rest] = sel.split(FRAME_SEP);
      const frame = deepQueryAll(frameSel, root)[0];
      const inner = frame && (/^i?frame$/i.test(frame.tagName) ? sameOriginDoc(frame) : frame.shadowRoot);
      return inner ? deepQuery(rest.join(FRAME_SEP), inner) : null;
    }
    return deepQueryAll(sel, root)[0] || null;
  };

  // Where an element lives, as a selector prefix.
  const framePrefixOf = (el) => {
    const root = el.getRootNode && el.getRootNode();
    if (root && root.nodeType === 11 && root.host) return framePrefixOf(root.host) + cssPath(root.host) + FRAME_SEP;
    const doc = el.ownerDocument;
    if (!doc || doc === document) return "";
    const frame = doc.defaultView && doc.defaultView.frameElement;
    if (!frame) return "";
    return cssPath(frame) + FRAME_SEP;
  };

  // Any value, not only a string: a model's JSON gives a year as 2024, and
  // (2024 || "").replace threw inside every list and radio match.
  const norm = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim().toLowerCase();
  // A unit written short after a number: 500yr, 6hr, 2wk. Kept in step
  // with spelledUnits in background.js.
  const UNIT_SHORT = { yr: "year", yrs: "years", hr: "hour", hrs: "hours", wk: "week", wks: "weeks",
    mo: "month", mos: "months", mth: "month", mths: "months", min: "minute", mins: "minutes",
    sec: "second", secs: "seconds", dy: "day", dys: "days" };
  const UNIT_AFTER_NUMBER = new RegExp(`(\\d)[\\s-]?(${Object.keys(UNIT_SHORT).join("|")})\\b`, "gi");
  let ariaIndex = null;
  // The page's menu button, found once per pass: undefined until looked for.
  let drawerToggle;
  let labelForIndex = null, labelForRoot = null;

  // Reads the text that identifies a control, original case, whitespace
  // collapsed. Same order every file uses, including inventory-controls.js's
  // label() function: aria-label, then aria-labelledby, then a <label>
  // association, then a wrapping <label>, then placeholder/title/name, then
  // plain text content. Keep this order the same everywhere.
  const rawLabelOf = (el) => {
    if (!el) return "";
    const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
    const aria = el.getAttribute("aria-label");
    if (aria) return clean(aria);
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const root = el.getRootNode();
      const txt = labelledBy
        .split(/\s+/)
        .map((id) => (root.getElementById ? root.getElementById(id) : document.getElementById(id)))
        .filter(Boolean)
        .map((n) => n.textContent)
        .join(" ");
      if (clean(txt)) return clean(txt);
    }
    // <input type="submit" value="Plot"> is called Plot. Nothing read the
    // value, so NCEI's one button on the page was listed with no name.
    if (/^(?:submit|button|reset)$/i.test(String(el.type || "")) && el.tagName === "INPUT" && clean(el.value)) return clean(el.value);
    if (/^image$/i.test(String(el.type || "")) && el.tagName === "INPUT" && clean(el.alt)) return clean(el.alt);
    if (el.labels && el.labels[0]) return clean(shortText(el.labels[0]));
    if (el.id) {
      // Indexed once per pass. This was a document scan for every control
      // carrying an id, which on a page of several hundred is several
      // hundred sweeps of the whole document to find one <label for>.
      const root = el.getRootNode();
      if (!labelForIndex || labelForRoot !== root) {
        labelForIndex = new Map();
        labelForRoot = root;
        const labels = (root.querySelectorAll ? root.querySelectorAll("label[for]") : []);
        for (const l of labels) {
          const target = l.getAttribute("for");
          if (target && !labelForIndex.has(target)) labelForIndex.set(target, l);
        }
      }
      const forLabel = labelForIndex.get(el.id);
      if (forLabel) return clean(shortText(forLabel));
    }
    const wrap = el.closest("label");
    if (wrap) return clean(shortText(wrap));
    // A <select>'s own text is every option run together - "AlabamaAlaska
    // ArizonaArkansasCalifornia..." - which is not a name for anything. It
    // was becoming the label, so the card for "select alaska" read "choose
    // alabamaalaskaarizona", and worse, the model was shown that string in
    // place of a dropdown it could have recognised. Its options are already
    // reported separately, so the name has to come from around it: the row
    // it sits in with its own text taken out, then the author's own
    // shorthand, and only then a generic word, which at least says what
    // kind of thing it is.
    // A listbox is a select built by hand, and it reads the same way: its
    // text is every choice run together, which names nothing. Same fix, and
    // it belongs beside the select's because it is the same mistake in
    // different markup - a container taking its children's words for its own.
    const role = (el.getAttribute && el.getAttribute("role")) || "";
    if (/^(listbox|menu|radiogroup|tablist)$/i.test(role)) {
      const near = clean(el.getAttribute("aria-label") || el.title || el.id || "");
      const around = clean(rowText(el));
      const own = clean(shortText(el));
      const outside = own && around.includes(own) ? clean(around.split(own).join(" ")) : around;
      return clean(near || outside)
        || role.toLowerCase().replace("listbox", "list of choices");
    }
    if ((el.tagName || "").toLowerCase() === "select") {
      // The joiners between lists are not part of any one's name: EPA's
      // county list was "Geographic Area -- or -- -- or --".
      let outside = clean(clean(rowText(el)).replace(/[-\u2013\u2014]+\s*(?:or|and)\s*[-\u2013\u2014]+/gi, " ").replace(/(?:^|\s)[-\u2013\u2014|:]+(?=\s|$)/g, " "));
      if (!/[a-z0-9]/i.test(outside.replace(/\b(?:or|and)\b/gi, ""))) outside = "";
      if (!outside || saysNothing(outside)) outside = tableRowLabel(el) || outside;
      // Three lists in one row - year, month, day under "Start Date:" - read
      // as three "Start Date:". What a list holds says which it is: its
      // placeholder first ("Select a County ..."), then its options' shape.
      if (el.parentElement && el.parentElement.querySelectorAll("select").length > 1) {
        const first = el.options && el.options[0] ? clean(el.options[0].text) : "";
        const said = first.match(/^(?:select|choose|pick)\s+(?:an?\s+|the\s+)?(.+?)\s*(?:\.{2,}|\u2026)?$/i);
        const placeholderName = said && said[1].length <= 40 ? said[1] : "";
        if (placeholderName) outside = outside && !outside.toLowerCase().includes(placeholderName.toLowerCase()) ? `${outside}: ${placeholderName}` : (outside || placeholderName);
        else if (outside) {
          // The kind of list, where its own word does not already say it:
          // "Month: [list]" was "Month month".
          const hint = optionShape(el);
          if (hint && !new RegExp(`\\b${hint}\\b`, "i").test(outside)) outside = `${outside} ${hint}`;
          // And the run it belongs to. "Start: Year: [list] Month: [list]
          // End: Year: [list] Month: [list]" named both month lists "Month",
          // and the model was shown one of them: "change the end month"
          // could not be done, and was not.
          const group = groupLeadOf(el);
          if (group && !outside.toLowerCase().startsWith(group.toLowerCase())) outside = `${group}: ${outside}`;
        }
      }
      const shorthand = clean(el.name || el.id || "")
        .replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim();
      return clean(el.placeholder || el.title || outside || headingAbove(el) || shorthand) || "dropdown";
    }
    // Its own words before its tooltip. Wikipedia's Talk tab carries
    // title="Discussion about the content page", and that was its name - so
    // "open the talk page" found no Talk. The tooltip is kept as another
    // name for it (see `hint` on the record), not as the name.
    const own = clean(shortText(el));
    if (/[a-z0-9]/i.test(own) && own.length <= 80) return own;
    // "(And)" beside a box, ">= And <=" between two: a row's words that
    // name nothing, so the table's caption for the row does.
    const around = rowText(el);
    const caption = saysNothing(around) ? tableRowLabel(el) : "";
    const inRow = caption ? (/^(?:checkbox|radio)$/i.test(el.type || "") && around ? `${around} ${caption}` : caption) : around;
    return clean(el.placeholder || el.title || (el.alt || "") || inRow
      || (/^(?:INPUT|TEXTAREA)$/.test(el.tagName) ? headingAbove(el) : "") || el.name || own || "")
      || iconName(el) || controlsName(el) || coversName(el) || besideName(el) || hrefName(el);
  };
  // The words beside a wordless button or link: a filter facet's icon
  // button sits next to the facet's title. The nearest short text among
  // its siblings, the way a bare input is named by the label beside it.
  const besideName = (el) => {
    try {
      if (!/^(?:A|BUTTON)$/.test(String(el.tagName).toUpperCase())) return "";
      for (const dir of ["previousElementSibling", "nextElementSibling"]) {
        let sib = el[dir];
        for (let seen = 0; sib && seen < 2; seen++, sib = sib[dir]) {
          if (/^(?:A|BUTTON|INPUT|SELECT|TEXTAREA)$/.test(String(sib.tagName).toUpperCase())) break;
          const t = String(shortText(sib) || "").replace(/\s+/g, " ").trim();
          if (t && t.length <= 50) return t;
        }
      }
      return "";
    } catch (e) { return ""; }
  };
  // An icon button that opens something is named by what it opens: a
  // button with aria-controls pointing at a dialog headed "Filters" is the
  // Filters button, whatever its icon.
  const controlsName = (el) => {
    try {
      const id = el.getAttribute("aria-controls");
      if (!id) return "";
      const target = el.getRootNode().getElementById ? el.getRootNode().getElementById(id) : document.getElementById(id);
      if (!target) return "";
      const head = target.getAttribute("aria-label") || target.getAttribute("title")
        || (target.querySelector("h1, h2, h3, h4, [role=heading], legend, summary") || {}).textContent || "";
      const t = String(head).replace(/\s+/g, " ").trim();
      return t ? t.slice(0, 60) : "";
    } catch (e) { return ""; }
  };
  // An empty link stretched over a card is the card: GBIF lays a full-size
  // <a> over each occurrence card, with the species name beside it.
  const coversName = (el) => {
    try {
      if (String(el.tagName).toUpperCase() !== "A") return "";
      const box = el.parentElement;
      if (!box) return "";
      const head = box.querySelector("h1, h2, h3, h4, h5, [role=heading], strong, b");
      const t = String((head && head.textContent) || shortText(box) || "").replace(/\s+/g, " ").trim();
      return t ? t.slice(0, 60) : "";
    } catch (e) { return ""; }
  };
  // A link with no words at all is named by where it goes: "/drought/maps"
  // is "drought maps". Last resort, and never for a bare "#".
  const hrefName = (el) => {
    try {
      if (String(el.tagName).toUpperCase() !== "A") return "";
      const href = el.getAttribute("href") || "";
      if (!href || /^(?:#|javascript:|mailto:|tel:)/i.test(href)) return "";
      const path = new URL(href, location.href).pathname.replace(/\/+$/, "");
      const last = path.split("/").filter(Boolean).pop() || new URL(href, location.href).hostname.replace(/^www\./, "");
      return last.replace(/\.[a-z0-9]{1,5}$/i, "").replace(/[-_+.]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().trim().slice(0, 40);
    } catch (e) { return ""; }
  };

  /* An icon with nothing else to go by is named by its picture.
   *
   * ifis.iowafloodcenter.org's whole menu is a column of images - no text, no
   * alt, no title - so the model was shown none of it and could not open the
   * flood maps however it was asked. The files say what they are:
   * img/icon2/flood.png, community.png, weather2.png. A person reads the
   * picture; this reads its name, which is the nearest thing to it.
   */
  const ICON_NOISE = /^(?:icons?|ic|img|image|images|btn|button|px|sprite|new|active|hover|default|normal|on|off|sm|md|lg|xl|white|black|dark|light|svg|png|fill|outline|outlined|round|rounded)$/;
  const nameFromFile = (src) => {
    const base = String(src || "").split(/[?#]/)[0].split("/").pop().replace(/\.[a-z0-9]+$/i, "");
    return base.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[^A-Za-z]+/)
      .map((w) => w.toLowerCase()).filter((w) => w.length > 1 && !ICON_NOISE.test(w))
      .join(" ").slice(0, 40);
  };
  const iconName = (el) => {
    try {
      const tag = String(el.tagName || "").toLowerCase();
      if (tag === "img" || tag === "input") return nameFromFile(el.getAttribute("src"));
      const imgs = el.querySelectorAll ? el.querySelectorAll("img") : [];
      if (imgs.length === 1) return nameFromFile(imgs[0].getAttribute("src"));
      const bg = getComputedStyle(el).backgroundImage || "";
      const m = bg.match(/url\(["']?([^"')]+)/);
      return m && !/^data:/.test(m[1]) ? nameFromFile(m[1]) : "";
    } catch (e) { return ""; }
  };

  // What the row this control sits in is called. water.noaa.gov puts a bare
  // checkbox beside the button that names the layer, so the checkbox has no
  // label of its own and fell back to its name attribute - "fi". Scored on
  // that, "enable flood inundation" could never reach it, and the only thing
  // left to match was the button, which opens the panel rather than
  // switching the layer on. Author shorthand is shorthand: the row's own
  // words are what a person would call it.
  //
  // Bounded hard. A row is a few words; anything longer is a container, and
  // a container's text is not a label.
  // "Start" of "Start: Year: [list] Month: [list] Day: [list]": walked back
  // past the lists before it to the text that opens the run - a word, a
  // colon, then the first list's own word. A line or a block ends the look.
  const groupLeadOf = (sel) => {
    for (let n = sel.previousSibling, lists = 0; n && lists < 4; n = n.previousSibling) {
      if (n.nodeType === 1) {
        if (/^(?:BR|P|DIV|TR|TD|TABLE|HR|LI|UL|FIELDSET)$/.test(n.tagName)) return "";
        if (n.tagName === "SELECT") lists++;
        continue;
      }
      if (n.nodeType !== 3) continue;
      const t = String(n.nodeValue || "").replace(/[\s\u00a0]+/g, " ").trim();
      const m = t.match(/^([A-Za-z][A-Za-z ]{0,20}?)\s*:\s*[A-Za-z][A-Za-z ]{0,20}:?$/);
      if (m) return m[1].trim();
    }
    return "";
  };
  const optionShape = (sel) => {
    const texts = [...sel.options].map((o) => String(o.text || "").trim()).filter(Boolean).slice(0, 40);
    if (texts.length < 3) return "";
    const nums = texts.filter((t) => /^\d+$/.test(t)).map(Number);
    if (nums.length === texts.length) {
      const lo = Math.min(...nums); const hi = Math.max(...nums);
      if (lo >= 1800 && hi <= 2200) return "year";
      if (lo >= 1 && hi <= 31 && texts.length >= 12) return "day";
      if (lo >= 0 && hi <= 23) return "hour";
      if (lo >= 0 && hi <= 59) return "minute";
    }
    if (texts.filter((t) => /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(t)).length >= 6) return "month";
    return "";
  };
  const GENERIC_ACTION = /^\s*(?:clear|reset|go|apply|submit|ok|save|update|delete|remove|load|run|view|show|hide|refresh|download|export|add|edit|search|start|stop|cancel|done|next|back|more|open|close|select|choose|browse|upload|copy|print|send|confirm)\s*$/i;
  // The nearest caption before a control, within its row: a sibling before
  // it, or before the box it sits in, that is words and not another control.
  const rowCaption = (el) => {
    try {
      for (let n = el, up = 0; n && up < 3; n = n.parentElement, up++) {
        let sib = n.previousElementSibling;
        for (let seen = 0; sib && seen < 2; seen++, sib = sib.previousElementSibling) {
          if (isControlish(sib) || (sib.querySelector && sib.querySelector("input, select, textarea, button"))) break;
          const t = String(shortText(sib, { skipControls: true }) || "").replace(/[?*:]+\s*$/, "").replace(/\s+/g, " ").trim();
          if (t && t.length <= 40 && /[a-z]/i.test(t)) return t;
        }
      }
    } catch (e) { /* exotic markup: no caption */ }
    return undefined;
  };
  /* A code in its own cell, and what the code means in the next. Reclamation's
   * Hydromet lists each parameter as a box and "FB" in one cell and
   * "Reservoir Water Surface Elevation, feet" in the next; named "FB" alone,
   * "tick the water surface elevation" had nothing to reach but SURFACEAREA,
   * on the one word they shared. The code is kept, so "fb" still names it.
   */
  const withRowDescription = (el, t) => {
    try {
      if (!/^[A-Za-z0-9_.-]{1,15}$/.test(t)) return t;
      const cell = el.closest && el.closest("td, th");
      if (!cell || cell.querySelectorAll("input, select, textarea").length > 1) return t;
      for (let c = cell.nextElementSibling; c; c = c.nextElementSibling) {
        if (c.querySelector("input, select, textarea, button, a[href]")) break;
        const d = String(c.textContent || "").replace(/\s+/g, " ").trim();
        if (d && /[a-z]{3}/i.test(d) && d.length <= 70) return `${t}: ${d}`;
        if (d) break;
      }
    } catch (e) { /* the code alone, then */ }
    return t;
  };
  /* A form laid out as a table: the caption in one cell, the control in the
   * next. CDEC's station search is a row per criterion - "(And) [box]" |
   * "River Basin:" | [list] - and the caption is often a link to the
   * glossary, which the row walk skips as a control. So the lists were named
   * by their author's shorthand - "basin", "hydro", "collect" - the include
   * boxes were all "(And)", and the elevation pair was "(example: 500 feet)".
   * The model could not choose a River Basin it was never shown.
   *
   * The nearest cell before it that holds no form control; a box in the
   * first cell takes the one after. A caption cell of several lines
   * ("Longitude:<br>Latitude:") is read line for line against the control's
   * own cell, and two boxes on one line are a range: "from" and "to".
   */
  const lineOf = (cell, el) => {
    let line = 0;
    for (const b of cell.querySelectorAll("br")) if (b.compareDocumentPosition(el) & 4) line++;
    return line;
  };
  const tableRowLabel = (el) => {
    try {
      const cell = el.closest && el.closest("td, th");
      if (!cell || !cell.parentElement || cell.parentElement.tagName !== "TR") return "";
      const box = /^(?:checkbox|radio)$/i.test(el.type || "");
      const captionOf = (c) => {
        if (!c || c.querySelector("input, select, textarea, button")) return null;
        const lines = c.innerHTML.split(/<br\s*\/?>/i).map((h) => {
          const d = c.ownerDocument.createElement("div"); d.innerHTML = h;
          return String(d.textContent || "").replace(/[\s ]+/g, " ").replace(/[:*]+\s*$/, "").trim();
        }).filter((t) => /[a-z]{2}/i.test(t));
        return lines.length && lines.every((t) => t.length <= 40) ? lines : null;
      };
      let lines = null;
      for (let c = cell.previousElementSibling; c && !lines; c = c.previousElementSibling) {
        if (c.querySelector("input, select, textarea, button")) break;
        lines = captionOf(c);
      }
      if (!lines && box) lines = captionOf(cell.nextElementSibling);
      if (!lines) return "";
      let name = lines.length > 1 ? (lines[lineOf(cell, el)] || "") : lines[0];
      if (!name) return "";
      // A range: two typing boxes on the same line of the same cell.
      if (el.tagName === "INPUT" && !box) {
        const mine = lineOf(cell, el);
        const pair = [...cell.querySelectorAll("input")]
          .filter((i) => !/^(?:checkbox|radio|hidden|submit|button|reset|image)$/i.test(i.type || "") && lineOf(cell, i) === mine);
        if (pair.length === 2) name = `${name} ${pair[0] === el ? "from" : "to"}`;
      }
      return name;
    } catch (e) { return ""; }
  };
  // Words that name nothing on their own: a joiner, a comparison, an example.
  const saysNothing = (t) => !/[a-z]{2}/i.test(String(t || "")
    .replace(/\([^)]*\)/g, " ").replace(/\b(?:and|or|example|e\.g)\b/gi, " "));
  const rowText = (el) => {
    if (!el || !/^(input|select|textarea)$/i.test(el.tagName || "")) return "";
    const clean = (t) => (t || "").replace(/\s+/g, " ").trim();

    // The thing beside it, before the thing around it. Snow Water Equivalent
    // sits in a row of its own and was named correctly from the row; Flood
    // Inundation sits in a row that also holds the panel's prose, so the
    // row's text ran past any sane limit and the checkbox fell back to its
    // name attribute - "fi" - and stayed unreachable while its neighbours
    // worked. The label is right next to it either way.
    // Bare words right beside it, with no element around them: EIA writes
    // "Show relative standard errors expressed as percent in parenthesis:
    // <input type=checkbox>", and the element walk below stepped over the
    // text to the "Terms and definitions" link. A checkbox's words usually
    // follow it, anything else's come first; a <br> or another control ends
    // the look. A long run is cut to its last sentence, the one that leads in.
    const box = /^(?:checkbox|radio)$/i.test(el.type || "");
    for (const dir of box ? ["nextSibling", "previousSibling"] : ["previousSibling", "nextSibling"]) {
      let n = el[dir];
      while (n && n.nodeType === 3 && !clean(n.nodeValue)) n = n[dir];
      if (!n || n.nodeType !== 3) continue;
      const t = clean(n.nodeValue).split(/(?<=[.!?])\s+/).pop().replace(/:$/, "");
      // A word, not a joiner: EPA's three area lists sit between "-- or --".
      if (t && t.length <= 80 && /[a-z]/i.test(t.replace(/\b(?:or|and)\b/gi, ""))) return box ? withRowDescription(el, t) : t;
    }
    for (const dir of ["previousElementSibling", "nextElementSibling"]) {
      let sib = el[dir];
      for (let seen = 0; sib && seen < 3; seen++, sib = sib[dir]) {
        // The next control along ends the row, whatever it is drawn as: NASS's
        // search box was "Search Clear", the two buttons beside it. A bare
        // checkbox is the exception - it has no words of its own, and the
        // button beside it (an accordion's title) is what it is called.
        if (isControlish(sib) && !box) break;
        const t = clean(shortText(sib, { skipControls: true }));
        if (t && t.length <= 60) return t;
      }
    }
    for (let n = el.parentElement, up = 0; n && up < 3; n = n.parentElement, up++) {
      const t = clean(shortText(n, { skipControls: true }));
      if (t && t.length <= 60) return t;
    }
    return "";
  };

  // The heading over a form that names nothing else: EIA's data-set list
  // sits under <h1>Change data set</h1> with no label, and was "topic select".
  const headingAbove = (el) => {
    for (let n = el.parentElement, up = 0; n && up < 3; n = n.parentElement, up++) {
      const before = [...n.querySelectorAll("h1, h2, h3, h4, h5, h6, legend, [role=heading]")]
        .filter((h) => h.compareDocumentPosition(el) & 4);
      const t = before.length ? shortText(before[before.length - 1]).replace(/\s+/g, " ").trim() : "";
      if (t && t.length <= 60) return t;
    }
    return "";
  };

  // A label is a few words. textContent on a container builds the whole
  // subtree's text - on a page like cdec.water.ca.gov that is most of the
  // document, rebuilt and whitespace-collapsed once per candidate control,
  // which is what turned reading that page into a hang rather than a pause.
  // Nothing downstream keeps more than 80 characters of it anyway.
  // A dropdown's options are not words beside anything. PRISM wraps each
  // year list in a <label> with the word "start", and the label read as
  // "2025 2024 2023 ... start"; a row holding three lists read as all three.
  const UNWORDED = /^(?:SELECT|SCRIPT|STYLE|TEMPLATE)$/;
  // An icon font's ligature is a word only to the font. <span
  // class="material-icons">expand_less</span> draws a chevron, and read as
  // text it named Tulane's sidebar "Infrastructureexpand_less".
  const ICON_FONT = ".material-icons, .material-icons-outlined, .material-icons-round, .material-icons-sharp, .material-icons-two-tone, [class*='material-symbols'], .MuiIcon-root, mat-icon, .mat-icon, .google-symbols";
  // A class-name test, not el.matches(ICON_FONT): this runs on every element
  // of every page read, and a selector match there doubled the cost.
  const ICON_CLASS = /(?:^|\s)(?:material-icons(?:-outlined|-round|-sharp|-two-tone)?|material-symbols[\w-]*|MuiIcon-root|mat-icon|google-symbols)(?:\s|$)/;
  const isIconGlyph = (el) => {
    try {
      const cls = typeof el.className === "string" ? el.className : (el.getAttribute && el.getAttribute("class")) || "";
      if ((cls && ICON_CLASS.test(cls)) || el.tagName === "MAT-ICON") return true;
      return el.getAttribute("aria-hidden") === "true" && !el.firstElementChild && /^[a-z]+(?:_[a-z]+)+$/.test(String(el.textContent || "").trim());
    } catch (e) { return false; }
  };
  // The glyphs that mean "this opens": a header carrying one is a door.
  const EXPAND_GLYPH = /^(?:expand_(?:more|less)|chevron_(?:right|left)|keyboard_arrow_(?:down|up|right)|arrow_drop_(?:down|up)|arrow_right)$/;
  const EXPAND_SVG = /Expand(?:More|Less)|ChevronRight|KeyboardArrow(?:Down|Up|Right)|ArrowDropDown|ArrowRight/;
  const hasExpandIcon = (el) => {
    try {
      for (const c of el.children || []) {
        if (isIconGlyph(c) && EXPAND_GLYPH.test(String(c.textContent || "").trim())) return true;
        if (/^svg$/i.test(c.tagName) && EXPAND_SVG.test(String(c.getAttribute("data-testid") || ""))) return true;
      }
    } catch (e) { /* detached */ }
    return false;
  };
  // Open or shut, for a header that says neither in its attributes. A
  // <details>, or an accordion's "uk-open", says so on the item. A Material
  // UI list header says nothing: what it opens is mounted right after it
  // and has height only while open. Read as always shut, "open
  // infrastructure" pressed an open section closed.
  const expandedOf = (el) => {
    const a = el.getAttribute && el.getAttribute("aria-expanded");
    if (a === "true") return true;
    if (a === "false") return false;
    const titleLike = /^summary$/i.test(el.tagName || "") || hasExpandIcon(el)
      || (el.children && el.children.length === 1 && hasExpandIcon(el.firstElementChild))
      || /accordion-title/i.test(String(el.className || ""))
      || /^uk-accordion-\d+$/.test(String(el.id || ""));
    if (!titleLike || !el.closest) return undefined;
    const holder = el.closest("li, details, .uk-accordion > *");
    if (!holder) return undefined;
    if (holder.open || (holder.classList && holder.classList.contains("uk-open"))) return true;
    const next = holder.nextElementSibling;
    if (next && next.tagName !== holder.tagName && /collapse/i.test(String(next.className || ""))) {
      try { return next.getBoundingClientRect().height > 4 && !!String(next.textContent || "").trim(); } catch (e) { return false; }
    }
    return false;
  };
  // On or off, for an item that shows it only by its look. A layer on
  // City-FIDAP is a link that turns blue when switched on; nothing in its
  // attributes changes. Among a run of like items, one drawn differently
  // from the rest - a filled background, a heavier weight - is the one
  // that is on, and one drawn like the rest is off. Undefined where there
  // is no run to compare against.
  const lookSig = (n) => {
    const parts = [];
    for (let x = n, d = 0; x && d < 4; x = x.firstElementChild, d++) {
      try { const cs = getComputedStyle(x); parts.push(cs.backgroundColor, cs.fontWeight, cs.borderLeftColor); } catch (e) { return ""; }
    }
    return parts.join("|");
  };
  // Built the same way, tag for tag. A sub-section header among layers -
  // Public Transit, with its own chevron - is drawn differently because it
  // is a different thing, not because it is on.
  const shapeOf = (n) => {
    const tags = [];
    for (let x = n, d = 0; x && d < 4; x = x.firstElementChild, d++) tags.push(x.tagName);
    return tags.join(">");
  };
  const litOf = (el) => {
    // Only what could be a switch: not a native button or field, and not a
    // link that leaves for another page - a nav list's links all look alike
    // and are none of them "off". City-FIDAP's layers link to the page
    // they are on.
    if (!el || /^(?:BUTTON|INPUT|SELECT|TEXTAREA|OPTION)$/.test(el.tagName)) return undefined;
    try {
      const a = el.closest && el.closest("a[href]");
      if (a) {
        const href = a.getAttribute("href") || "";
        const u = new URL(href, location.href);
        if (!/^(?:#|javascript:)/i.test(href) && !(u.origin === location.origin && u.pathname === location.pathname)) return undefined;
      }
    } catch (e) { return undefined; }
    try {
      for (let row = el, i = 0; row && row.parentElement && i < 4; row = row.parentElement, i++) {
        const shape = shapeOf(row);
        const sibs = [...row.parentElement.children].filter((x) => x.tagName === row.tagName && String(x.textContent || "").trim());
        const alike = sibs.filter((x) => shapeOf(x) === shape);
        const filled = (n) => { for (let x = n, d = 0; x && d < 4; x = x.firstElementChild, d++) { try { const bgc = getComputedStyle(x).backgroundColor; if (bgc && !/^(?:transparent|rgba\(0, 0, 0, 0\))$/.test(bgc)) return true; } catch (e) { return false; } } return false; };
        // Two alike - Road and Bicycle, either side of a sub-section - say
        // which is on only where exactly one of them is filled in.
        if (alike.length === 2 && sibs.length >= 3) {
          const f = alike.map(filled);
          if (f[0] !== f[1]) return filled(row);
          if (lookSig(alike[0]) === lookSig(alike[1])) return false;
          return undefined;
        }
        if (sibs.length >= 3 && alike.length < 3) return undefined;
        if (sibs.length < 3) continue;
        const sigs = sibs.filter((x) => shapeOf(x) === shape).map(lookSig);
        const counts = new Map();
        for (const g of sigs) counts.set(g, (counts.get(g) || 0) + 1);
        // Two looks, one of them filled in: the filled one is on, however
        // many share it. Read as "the usual look is off", two layers of four
        // switched on tied with the two left off, and both read as off -
        // so "turn off weather forecast and flood maps" pressed neither.
        if (counts.size === 2) {
          const reps = [...counts.keys()].map((g) => alike.find((x) => lookSig(x) === g));
          const f = reps.map(filled);
          if (f[0] !== f[1]) return filled(row);
        }
        const [common, many] = [...counts].sort((a, b) => b[1] - a[1])[0];
        if (many < 2 || many * 2 <= sigs.length) return undefined;
        return lookSig(row) !== common;
      }
    } catch (e) { /* detached */ }
    return undefined;
  };
  // The state the request asks a named thing to be left in: "turn off the
  // bridges" wants Bridges off, "open infrastructure" wants it open. Read
  // from the verb nearest before the name, or "on"/"off" right after it.
  // Null where the request does not name it or says no state - a plain
  // "click" is a press, whatever it leaves behind.
  const OFF_SAID = /\b(?:turn(?:ed)?\s+off|switch\s+off|deselect|unselect|uncheck|untick|disable|deactivate|hide|close|collapse|shut)\b/g;
  const ON_SAID = /\b(?:turn(?:ed)?\s+on|switch\s+on|select|check|tick|enable|activate|show|display|open|expand|reveal)\b/g;
  // A layer is not opened or closed, a section is not switched off: "close"
  // is said of a panel, and a link among links is not "already closed".
  const DOOR_WORDS = /^(?:close|collapse|shut|open|expand|reveal)$/;
  const askedStateFor = (label, { door = false } = {}) => {
    const req = currentRequestOf();
    const name = norm(label || "");
    if (!req || !name) return null;
    const text = norm(req);
    const at = text.indexOf(name);
    if (at < 0) return null;
    const after = text.slice(at + name.length, at + name.length + 14);
    if (/^\s*(?:layers?\s+)?off\b/.test(after)) return false;
    if (/^\s*(?:layers?\s+)?on\b/.test(after)) return true;
    const before = text.slice(Math.max(0, at - 48), at);
    const last = (re) => { let m, i = -1; re.lastIndex = 0; while ((m = re.exec(before))) if (door || !DOOR_WORDS.test(m[0])) i = m.index; return i; };
    const off = last(OFF_SAID), on = last(ON_SAID);
    if (off < 0 && on < 0) return null;
    // True for on, the later verb deciding.
    return on > off;
  };
  // Another control's words are not this one's. A bare <select> in a form
  // whose only text is a link beside it took the link's name for its own
  // once option text stopped counting, so "click Puerto Rico/Virgin Islands"
  // set the state list. A container's text, read for a control inside it,
  // leaves out what belongs to the other controls in it.
  const CONTROLISH = /^(?:A|BUTTON|INPUT|SELECT|TEXTAREA)$/;
  const CONTROL_ROLE = /^(?:button|link|tab|menuitem|option|checkbox|radio|switch)$/;
  const isControlish = (n) => CONTROLISH.test(String(n.tagName || "").toUpperCase())
    || CONTROL_ROLE.test(String((n.getAttribute && n.getAttribute("role")) || ""));
  const shortText = (el, { skipControls = false } = {}) => {
    if (!el) return "";
    let out = "";
    const glyphs = [];
    // A line break is a space. waterdata.usgs.gov writes its step buttons as
    // <span>View</span><br><span>tabular data</span>; concatenating the
    // children read that as "Viewtabular data", a word nobody types. A
    // model asked for "View related graphs" - exactly what the button says
    // on screen - and was told no such control existed, and "raw rows"
    // could never rank a control whose only word for table was fused onto
    // "View". Walked rather than read with textContent so a <br> nested
    // anywhere inside still separates what is either side of it.
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (out.length > 200) return;
        if (c.nodeType === 8) continue;
        if (c.nodeType === 3) { out += c.nodeValue || ""; continue; }
        if (c.nodeType !== 1) continue;
        if (String(c.tagName).toUpperCase() === "BR") { out += " "; continue; }
        // A picture's words are its alt, an icon's its <title>: a link that
        // holds only a logo is named for the logo, as a screen reader names it.
        const tag = String(c.tagName).toUpperCase();
        if (UNWORDED.test(tag) || (skipControls && isControlish(c))) continue;
        if (isIconGlyph(c)) { glyphs.push(String(c.textContent || "").trim()); continue; }
        // Only words: an alt-less picture adding blank space left the name
        // "non-empty", and the later fallbacks (the file's name) never ran.
        if (tag === "IMG") { const alt = String(c.getAttribute("alt") || "").trim(); if (alt) out += ` ${alt} `; continue; }
        if (tag === "SVG" || tag === "svg") { const t = c.querySelector && c.querySelector("title"); const said = String((t && t.textContent) || c.getAttribute("aria-label") || "").trim(); if (said) out += ` ${said} `; continue; }
        out += "\u0001"; walk(c); out += "\u0001";
      }
    };
    for (const node of el.childNodes) {
      // A comment is not text. textContent on a comment node returns what is
      // inside the markers, so a Vue app's scaffolding - <!--teleport
      // start-->, <!--v-if-->, <!--[--> - was being read as part of the
      // label beside it. A state dropdown on waterdata.usgs.gov came out as
      // "[][]Select a stateteleport startv-ifteleport end", which no model
      // and no scorer could recognise as "Select a state", so the one
      // control that could answer "select alaska" was invisible to both.
      if (node.nodeType === 8) continue;
      if (node.nodeType === 3) out += node.nodeValue || "";
      else if (node.nodeType === 1 && String(node.tagName).toUpperCase() === "BR") out += " ";
      else if (node.nodeType === 1 && isIconGlyph(node)) glyphs.push(String(node.textContent || "").trim());
      else if (node.nodeType === 1 && !UNWORDED.test(String(node.tagName).toUpperCase())
        && !(skipControls && isControlish(node))) { out += "\u0001"; walk(node); out += "\u0001"; }
      if (out.length > 200) break;
    }
    // A count in its own element beside a name is not part of the name:
    // "<span>69</span>Permitted Dischargers" read as "69Permitted Dischargers".
    // Only a figure against a letter is parted; a word an element splits,
    // "Sep<span>tember</span>", stays whole.
    out = out.replace(/(\d)\u0001+(?=[A-Za-z])/g, "$1 ").replace(/([A-Za-z])\u0001+(?=\d)/g, "$1 ").replace(/\u0001/g, "");
    // An icon-only button is still called what its icon says: "close".
    if (!out.trim() && glyphs.length) out = glyphs.join(" ").replace(/_/g, " ");
    return out.slice(0, 200);
  };
  // Matching form: lowercased and collapsed. Everything in this file that
  // compares labels (pickRadio, clickByText, ...) uses this, not rawLabelOf.
  const labelOf = (el) => norm(rawLabelOf(el));

  // React-safe value setter. Bypasses React's own tracking of the value.
  // The setter found on the element's own prototype chain, so a field from
  // another frame or a custom element with its own value is set its own way.
  const setNativeValue = (el, value) => {
    for (let p = Object.getPrototypeOf(el); p; p = Object.getPrototypeOf(p)) {
      const d = Object.getOwnPropertyDescriptor(p, "value");
      if (d && d.set) { d.set.call(el, value); return; }
    }
    el.value = value;
  };
  // Where typed words go. A model asked to search typed into the Search
  // button, and the input's value setter called on a button threw "Illegal
  // invocation". A button's words go into its form's one text box; anything
  // else that holds no text says so.
  const TYPED_INTO = "input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=reset]):not([type=image]):not([type=file]), textarea";
  const typingTarget = (el) => {
    if (el.matches && (el.matches(TYPED_INTO) || el.isContentEditable || el.tagName === "SELECT")) return el;
    const inside = el.querySelectorAll ? [...el.querySelectorAll(TYPED_INTO)].filter(isVisible) : [];
    if (inside.length === 1) return inside[0];
    // Only a button hands its words to a box beside it. A checkbox in the
    // same form is not asking for the form's search box to be filled.
    const isButton = el.tagName === "BUTTON" || el.getAttribute("role") === "button"
      || (el.tagName === "INPUT" && /^(?:button|submit|image)$/i.test(el.type || ""));
    const form = el.form || (el.closest && el.closest("form"));
    const holder = !isButton ? null : form || (el.parentElement && el.parentElement.parentElement);
    const boxes = holder ? [...holder.querySelectorAll(TYPED_INTO)].filter(isVisible) : [];
    if (boxes.length === 1) return boxes[0];
    throw new Error(`"${rawLabelOf(el).slice(0, 40) || el.tagName.toLowerCase()}" is not a box that takes typing`);
  };

  // Full pointer and mouse sequence, then a real click. React fires its own
  // onChange from that click's default action.
  const realClick = (elOrSel) => {
    pageTouched();
    let el = typeof elOrSel === "string" ? deepQuery(elOrSel) : elOrSel;
    if (!el) throw new Error(`realClick: not found: ${elOrSel}`);
    // A styled box is pressed where it is drawn: its label. StreamStats'
    // layers are <label ng-click=toggle><input hidden></label>, and a click
    // sent to the hidden input was cancelled by the map and the box snapped
    // back - after the label's handler had already switched the layer. The
    // fallback then pressed the label and switched it straight back off.
    if (el.tagName === "INPUT" && /^(?:checkbox|radio)$/i.test(el.type || "") && !isVisible(el)) {
      const label = (el.labels && el.labels[0]) || (el.closest && el.closest("label"));
      if (label && isVisible(label)) el = label;
    }
    // Guarded so a click is testable outside a real browser: jsdom has no
    // scrollIntoView, and without this every click threw there rather than
    // being exercised.
    if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", inline: "center" });
    // Where a person's click lands: the innermost element at the control's
    // centre, from which the events bubble up through the control. City-
    // FIDAP's layer items are <a><li onClick=...> - the handler on the item
    // inside the link - and a click sent to the link itself never passed
    // through it, so "Bridges" was pressed and nothing switched on. Only
    // something inside the control: an overlay lying over it is not pressed.
    let at = el;
    try {
      const r = el.getBoundingClientRect();
      const root = el.getRootNode && el.getRootNode();
      const finder = root && typeof root.elementFromPoint === "function" ? root : document;
      const hit = r.width > 0 && r.height > 0 && typeof finder.elementFromPoint === "function"
        ? finder.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
      if (hit && hit !== el && el.contains(hit)) at = hit;
    } catch (e) { /* the control itself, then */ }
    // Where the centre is covered or not yet in place - a section still
    // sliding open, its items clipped mid-animation - the press goes to the
    // words inside, so it still passes through a handler on an inner item.
    // Sent to the link itself, a layer opened and pressed at once was never
    // switched on.
    if (at === el) {
      let x = el;
      for (let d = 0; d < 6; d++) {
        const kids = [...(x.children || [])].filter((k) => String(k.textContent || "").trim());
        if (kids.length !== 1) break;
        x = kids[0];
      }
      if (x !== el && !/^(?:INPUT|SELECT|TEXTAREA|OPTION)$/.test(x.tagName)) at = x;
    }
    // The pointer arrives before it presses, as a mouse's does. Menus that
    // open on hover - ifis.iowafloodcenter.org's whole sidebar - never saw a
    // press without one, and opened for a person and not for this.
    at.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    at.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    at.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    at.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    at.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    at.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    if (typeof at.click === "function") at.click();
    else at.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    return el;
  };

  // A date as the field takes it. A date input holds only yyyy-mm-dd, and
  // "Jan 5 2024" or "1/5/2024" set it to nothing - reported as filled.
  const DATE_SHAPED = { date: (d) => d.slice(0, 10), month: (d) => d.slice(0, 7), "datetime-local": (d) => d.slice(0, 16) };
  const asFieldDate = (el, text) => {
    const shape = DATE_SHAPED[String(el.type || "").toLowerCase()];
    if (!shape || /^\d{4}-\d{2}(?:-\d{2})?(?:T\d{2}:\d{2})?$/.test(text.trim())) return text;
    const t = new Date(text);
    if (isNaN(t)) return text;
    const p2 = (n) => String(n).padStart(2, "0");
    return shape(`${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())}T${p2(t.getHours())}:${p2(t.getMinutes())}`);
  };
  const fill = (elOrSel, text) => {
    pageTouched();
    text = text == null ? "" : String(text);
    const el0 = typeof elOrSel === "string" ? deepQuery(elOrSel) : elOrSel;
    if (!el0) throw new Error(`fill: not found: ${elOrSel}`);
    const el = typingTarget(el0);
    // A list is chosen from, not typed into: setting .value to text no
    // option carries left it blank and reported success.
    if (el.tagName === "SELECT") { setSelect(el, text); return el; }
    el.focus();
    // A window without the OS's focus gets no focus events from focus():
    // a box that opens its list on focus stayed shut whenever another
    // window was in front. The events a focused window would have had.
    try {
      if (typeof document.hasFocus === "function" && !document.hasFocus()) {
        el.dispatchEvent(new FocusEvent("focus"));
        el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      }
    } catch (e) { /* then the page saw only the focus itself */ }
    if (el.isContentEditable && !el.matches(TYPED_INTO)) el.textContent = text;
    else {
      text = asFieldDate(el, text);
      setNativeValue(el, text);
      // A field that refuses what it was given empties itself; said, not
      // reported as typed.
      if (text.trim() && el.value === "" && el.tagName === "INPUT" && /^(?:number|date|month|week|time|datetime-local|email|url|color|range)$/i.test(el.type || "")) {
        throw new Error(`fill: a ${el.type} field does not take "${text.slice(0, 40)}"`);
      }
    }
    el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: text.slice(-1) || "a" }));
    el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: text.slice(-1) || "a" }));
    pickTypedOption(el, text);
    return el;
  };

  // A box that offers choices as it is typed into has not been set until
  // one is picked: "Iowa" typed into the Water Quality Portal's State box
  // left the form reading no state. Once the list shows the option that
  // says what was typed - the same words, the page's own parenthetical
  // aside - it is pressed. Only that option: a search box's suggestions
  // are not what was typed, and are left alone.
  const pickTypedOption = (el, text) => {
    const typed = norm(text);
    if (!typed) return;
    const listed = (node) => {
      if (!node || !node.closest) return null;
      // The list the box or one of its holders points at.
      for (let n = node, d = 0; n && n.nodeType === 1 && d < 5; n = n.parentElement, d++) {
        const ids = `${n.getAttribute("aria-controls") || ""} ${n.getAttribute("aria-owns") || ""}`.trim().split(/\s+/).filter(Boolean);
        const byId = ids.map((id) => document.getElementById(id)).find(Boolean);
        if (byId) return byId;
      }
      const owner = node.closest("[role=combobox]");
      if (!owner && !node.hasAttribute("aria-autocomplete")) return null;
      const near = (owner || node).closest("form, fieldset, div, li, td") || document;
      return near.querySelector("[role=listbox]") || null;
    };
    const list = listed(el);
    if (globalThis.__wcTrace) console.log("[typeahead]", list ? `list ${list.id || list.className}` : "no list", "for", typed);
    if (!list) return;
    const plainOf = (o) => norm(String(o.textContent || o.getAttribute("aria-label") || "").replace(/\s*\([^()]*\)\s*$/, ""));
    let tries = 0;
    const look = () => {
      if (!el.isConnected || norm(el.value) !== typed) return;
      const options = [...list.querySelectorAll("[role=option], li, option")].filter((o) => isVisible(o) && plainOf(o));
      // The page's own fuller entry over a bare echo of what was typed: a
      // list that offers "Iowa" above "Iowa (NWIS, STORET)" is offering to
      // make a new tag first, and the entry with more to say is the real one.
      const exact = options.filter((o) => plainOf(o) === typed)
        .sort((a, b) => String(b.textContent || "").trim().length - String(a.textContent || "").trim().length);
      const one = options.length === 1 && plainOf(options[0]).startsWith(typed) ? options : [];
      const pick = exact[0] || one[0];
      if (globalThis.__wcTrace) console.log("[typeahead] try", tries, options.length, "visible:", options.slice(0, 4).map(plainOf).join(" | "), pick ? `-> ${String(pick.textContent || "").trim().slice(0, 40)}` : "");
      if (pick) { realClick(pick); return; }
      // A list that opens on a press rather than on focus: pressed once,
      // and what was typed is offered to it again.
      if (!options.length && tries === 1) {
        try { realClick(el); el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text })); } catch (e) { /* then it stays shut */ }
      }
      if (++tries < 8) setTimeout(look, 150);
    };
    setTimeout(look, 150);
  };

  // The list whose Go a choice last pressed, and when.
  const setSelect = (elOrSel, valueOrText, add = false) => {
    pageTouched();
    const el = typeof elOrSel === "string" ? deepQuery(elOrSel) : elOrSel;
    if (!el || el.tagName !== "SELECT") throw new Error(`setSelect: not a <select>: ${elOrSel}`);
    if (valueOrText == null || !String(valueOrText).trim()) throw new Error(`setSelect: no value given for ${elOrSel}`);
    valueOrText = String(valueOrText);
    // Units spelled out on both sides as the last try: a request for the
    // "500 year" option names the one the page wrote "500yr".
    const plain = (t) => norm(String(t || "").replace(UNIT_AFTER_NUMBER, (_, d, u) => `${d} ${UNIT_SHORT[u.toLowerCase()]}`))
      .replace(/[^a-z0-9.]+/g, " ").replace(/\b(years|hours|weeks|months|minutes|seconds|days)\b/g, (u) => u.slice(0, -1)).trim();
    const opt = [...el.options].find(
      (o) => o.value === valueOrText || norm(o.text) === norm(valueOrText)
    // Words on both sides, or no match: text in a script these letters do
    // not cover plains to nothing, and nothing equalled the empty option.
    ) || (plain(valueOrText) ? [...el.options].find((o) => plain(o.text) === plain(valueOrText)) : null);
    if (!opt) throw new Error(`setSelect: no option "${valueOrText}" in [${[...el.options].map((o) => o.value)}]`);
    // A second choice in a multi-select joins the first - the ctrl-click a
    // person makes - rather than replacing it. Only when asked to add: the
    // first choice in a request replaces whatever the page had chosen.
    if (el.multiple && add) {
      opt.selected = true;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return opt.value;
    }
    setNativeValue(el, opt.value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    /* A jump menu: one list and a Go button, and nothing else in the form.
     *
     * weather.gov's "Warnings By State" is exactly this - choosing Texas does
     * nothing until Go is pressed, and Go reads the chosen option. Asked to
     * "show the warnings for Texas", Texas was chosen and the page sat there.
     * Where the list is the form's only field and its only button says go,
     * choosing is the whole request. A form with other fields is left alone:
     * there, choosing one value is not finishing the form.
     */
    const inline = String(el.getAttribute("onchange") || "");
    const holder = el.form || el.parentElement;
    if (holder && !/location|\.submit\(|href/i.test(inline)) {
      const fields = [...holder.querySelectorAll("select, textarea, input:not([type=button]):not([type=submit]):not([type=hidden]):not([type=image])")];
      const buttons = [...holder.querySelectorAll("button, input[type=button], input[type=submit]")];
      if (fields.length === 1 && buttons.length === 1
          && /^(go|apply|view|show|submit|ok|get)$/i.test(String(buttons[0].textContent || buttons[0].value || "").trim())) {
        realClick(buttons[0]);
        window.__wcJumpPressed = { el, at: Date.now() };
      }
    }
    return opt.value;
  };

  // Ticked or not. A box drawn as a <div role="checkbox"> has no .checked
  // at all - it says so in aria-checked - so reading .checked took every one
  // as unticked: "check" pressed a ticked box off, and "uncheck" never
  // pressed anything.
  // And an item that is on only by its look - a City-FIDAP layer - reads as
  // its look says, so "turn off the bridges" presses Bridges only while
  // it is on.
  const checkedOf = (el) => (el.tagName !== "INPUT" && el.hasAttribute && el.hasAttribute("aria-checked"))
    ? el.getAttribute("aria-checked") === "true"
    : (el.tagName === "INPUT" || typeof el.checked === "boolean") ? !!el.checked
    : expandedOf(el) !== undefined ? expandedOf(el) : !!litOf(el);
  const setChecked = (elOrSel, on = true) => {
    pageTouched();
    const el = typeof elOrSel === "string" ? deepQuery(elOrSel) : elOrSel;
    if (!el) throw new Error(`setChecked: not found: ${elOrSel}`);
    const byLook = el.tagName !== "INPUT" && typeof el.checked !== "boolean" && !(el.hasAttribute && el.hasAttribute("aria-checked"))
      && (expandedOf(el) !== undefined || litOf(el) !== undefined);
    if (byLook) {
      if (checkedOf(el) === !!on) return !!on;
      realClick(el);
      // Its look turns a beat after the press, once the page has done it.
      return (async () => {
        for (let t = 0; t < 12 && el.isConnected && checkedOf(el) !== !!on; t++) await new Promise((r) => setTimeout(r, 60));
        return checkedOf(el);
      })();
    }
    const hit = checkedOf(el) !== !!on ? realClick(el) : el;
    // Through its label, where pressing the box itself did not take - which
    // is what a person presses, and what some widgets listen to. Only for an
    // actual box: called on a <label>, which has no checked state of its
    // own, the first press ticked the box and this pressed the label again
    // and unticked it.
    const isBox = el.tagName === "INPUT" && /^(checkbox|radio)$/i.test(el.type || "");
    if (isBox && hit === el && !!el.checked !== !!on) {
      const label = (el.labels && el.labels[0]) || (el.closest && el.closest("label"));
      if (label) realClick(label);
    }
    return checkedOf(el);
  };

  // Picks a radio inside a name-group by value, then exact label, then
  // partial label. Falls back to checking every radio with no name
  // attribute at all if the named group is empty. Some frameworks (seen on
  // water.noaa.gov) render an exclusive set of radios without a shared
  // name, and handle the exclusivity themselves in JS instead of relying on
  // the browser's native grouping. In that fallback groupName is unused,
  // since there's no real group to search within, so pass anything.
  const pickRadio = (groupName, valueOrLabel) => {
    if (valueOrLabel != null) valueOrLabel = String(valueOrLabel);
    let radios = deepQueryAll(`input[type=radio][name="${CSS.escape(groupName)}"]`);
    if (!radios.length) radios = deepQueryAll("input[type=radio]:not([name])");
    if (!radios.length) throw new Error(`pickRadio: no radio group "${groupName}"`);
    const want = norm(valueOrLabel);
    const hit =
      radios.find((r) => r.value === valueOrLabel) ||
      radios.find((r) => labelOf(r) === want) ||
      radios.find((r) => labelOf(r).includes(want));
    if (!hit) throw new Error(`pickRadio: "${valueOrLabel}" not in [${radios.map((r) => r.value)}]`);
    // Its own before and after, not a bare value. Without them a caller
    // cannot tell "this was already the selected one" from "the click never
    // landed", and it has to guess - which is how "select huc-8 subbasin"
    // ended up selecting HUC-06: HUC-08 was already on, the pick reported
    // nothing, that read as a dead end, and the loop moved to the next
    // radio in the group and reported the wrong basin as the answer.
    const was = !!hit.checked;
    if (!was) realClick(hit);
    const now = !!hit.checked;
    // Reported as the page writes it. labelOf is the normalised form used
    // for comparing, and a card headed "huc-08 subbasin" is the page's own
    // control in somebody else's spelling.
    return { control: rawLabelOf(hit) || hit.value, value: hit.value, was, now, itChanged: was !== now };
  };

  // Clicks the first button, link, or role=button whose text or aria-label
  // matches. Strips all whitespace from both sides first, because some
  // sites split a label across several <span> tags with no space between
  // them, so it renders as e.g. "Customizefilters".
  const clickByText = (text, { tags = ["button", "a", "[role=button]", "summary"] } = {}) => {
    const squash = (s) => (s || "").replace(/\s+/g, "").toLowerCase();
    const t = squash(text);
    const el = deepQueryAll(tags.join(",")).find((e) => {
      const l = squash(e.getAttribute("aria-label") || e.textContent);
      return l === t || l.includes(t);
    });
    if (!el) throw new Error(`clickByText: "${text}" not found`);
    return realClick(el);
  };

  // Exact match, whitespace collapsed to single spaces. Use this when two
  // controls differ only by a space that clickByText's whitespace-stripping
  // would erase, for example "changetime span" (a panel toggle) versus
  // "change time span" (the apply button inside that panel).
  const clickExact = (text, { tags = ["button", "a", "[role=button]", "summary"] } = {}) => {
    const t = norm(text);
    const el = deepQueryAll(tags.join(",")).find(
      (e) => norm(e.textContent) === t || norm(e.getAttribute("aria-label")) === t
    );
    if (!el) throw new Error(`clickExact: "${text}" not found`);
    return realClick(el);
  };

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // Twenty seconds, not eight.
  //
  // This is how long a control is given to appear after something is
  // pressed, and eight seconds is a fast machine's answer. On a slow one the
  // same page, the same click and the same control produced "waitFor: timed
  // out after 8000ms" - a failure that exists only on slower hardware, which
  // is the whole class of bug this project has been chasing. Waiting longer
  // for something that is coming costs a slow machine nothing it was not
  // already spending; giving up early costs it the instruction.
  const waitFor = async (fnOrSel, { timeout = 20000, interval = 150 } = {}) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = typeof fnOrSel === "string" ? deepQuery(fnOrSel) : fnOrSel();
      if (v) return v;
      await wait(interval);
    }
    throw new Error(`waitFor: timed out after ${timeout}ms`);
  };

  const WC = {
    deepQuery, deepQueryAll, rawLabelOf, labelOf, norm,
    setNativeValue, realClick, fill, setSelect, setChecked, pickRadio, clickByText, clickExact,
    wait, waitFor,
  };

  /* ============================================================================
   * Layer 2: GENERIC - a manifest for a page nobody has mapped yet.
   *
   * inventory() is the same walk-and-dedupe logic as inventory-controls.js,
   * kept in sync with it, but returned as data instead of printed as a
   * table, and every row carries a selector so a caller (human or LLM) can
   * act on it immediately with the functions below.
   * ========================================================================== */

  // SHOW_ELEMENT filters what nextNode() returns, but not currentNode, which
  // starts as the root - and for a shadow tree that root is a ShadowRoot, not
  // an Element. Yielding it handed callers a node with no getAttribute and no
  // tagName, so inventory() threw on the first page with a shadow DOM it met:
  // "Cannot read properties of undefined (reading 'toLowerCase')", then
  // "el.getAttribute is not a function". The page was full of controls and
  // reported itself unreadable.
  //
  // USGS state pages are built this way, so this was every one of them.
  function* walk(root) {
    // The root's own document, not the top one: walking into a frame hands
    // this a node from another document, and a cross-document TreeWalker
    // yields nothing at all.
    const doc = root.ownerDocument || document;
    const tw = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let n = tw.currentNode;
    while (n) {
      if (n.nodeType === 1) yield n;
      if (n.shadowRoot) yield* walk(n.shadowRoot);
      if (n.tagName === "IFRAME" || n.tagName === "FRAME") {
        const doc = sameOriginDoc(n);
        if (doc) yield* walk(doc.documentElement);
      }
      n = tw.nextNode();
    }
  }

  // getComputedStyle is the most expensive thing this file does, and the
  // ancestor and sibling walks below ask for the same elements over and over.
  // Reset at the start of each pass, because opening a panel is precisely the
  // thing that changes the answers - a cache that outlived a pass would keep
  // reporting a revealed control as hidden.
  let visCache = null;
  const freshPass = () => { visCache = new WeakMap(); };
  // Anything that touches the page throws the cache away. Opening a panel is
  // the whole reason to ask again, and a cache that survived a click reported
  // every revealed control as still hidden - which is the opposite of what
  // the disclosure work is for. Speed inside a pass, never across an action.
  const pageTouched = () => { visCache = null; ariaIndex = null; labelForIndex = null; drawerToggle = undefined; };
  const isVisible = (el) => {
    if (!el) return false;
    if (visCache && visCache.has(el)) return visCache.get(el);
    const r = el.getBoundingClientRect();
    let out;
    if (!r.width && !r.height) out = false;
    // Parked off the page - Dojo keeps a real <input> at left:-10000px
    // behind every drawn button, and it was a second "Get Data" the model
    // could not tell from the first. Page coordinates, so something merely
    // scrolled past still counts as on the page.
    else if (r.right + window.scrollX < -500 || r.bottom + window.scrollY < -500) out = false;
    // Off the right edge of a page that does not scroll sideways: a drawer
    // parked out of view - EPA's glossary, 140 terms fixed just past the
    // window - which nobody can see or reach until it is opened.
    else if (r.left >= window.innerWidth && document.documentElement.scrollWidth <= window.innerWidth + 1) out = false;
    else {
      const s = getComputedStyle(el);
      out = s.visibility !== "hidden" && s.display !== "none" && s.opacity !== "0";
    }
    if (visCache) visCache.set(el, out);
    return out;
  };

  const reactProps = (el) => {
    const k = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
    return k ? el[k] : null;
  };
  // Misses Svelte (and some other frameworks): they compile a bound click
  // handler into a plain addEventListener call, which leaves neither an
  // onclick attribute nor a React-style prop marker on the element. Found
  // live on water.noaa.gov: a set of search-result rows were invisible to
  // both checks below. getEventListeners is a real fix for that specific
  // case, but it only exists in the DevTools console's own command-line API,
  // not in a page's own JS or a real extension's injected code, so it's used
  // when available and skipped otherwise rather than relied on.
  const hasJsHandler = (el) => {
    if (el.hasAttribute("onclick")) return true;
    // A handler a framework leaves written in the markup: AngularJS keeps
    // ng-click on the element, Alpine its @click. StreamStats' "Base Maps"
    // and "Exploration Tools" are <div ng-click> and were not controls.
    if (el.hasAttribute("ng-click") || el.hasAttribute("data-ng-click") || el.hasAttribute("x-on:click") || el.hasAttribute("@click")) return true;
    const p = reactProps(el);
    if (p && (p.onClick || p.onChange || p.onInput)) return true;
    // Assigned in script rather than written in the markup - el.onclick =
    // ..., or jQuery's .click()/.on(), which most older research and
    // government apps are built on. Neither leaves an attribute, so an image
    // that opens a whole menu was not a control at all. A hover-only handler
    // counts only on something with no words of its own - an icon - since
    // on text it is far more often a highlight than an action.
    // Not React's own root, though: React sets an empty onclick on the
    // element it renders into, and on City-FIDAP that made the whole app -
    // every word of the sidebar run together - a control the agent pressed.
    const reactRoot = () => Object.keys(el).some((k) => k.startsWith("__reactContainer"));
    if ((typeof el.onclick === "function" || typeof el.onmousedown === "function") && !reactRoot()) return true;
    // A press listener attached in script, noted as the page set it up
    // (feed-capture.js). Only on something the size of one control: a page
    // listens on its containers and <html> too, and those are not presses.
    try {
      const noted = window.__wcPressListened;
      if (noted && noted.has(el) && !/^(?:HTML|BODY|MAIN|FORM|TABLE|TBODY|UL|OL|NAV|SECTION|ARTICLE|HEADER|FOOTER)$/.test(el.tagName)) {
        const words = String(el.textContent || "").replace(/\s+/g, " ").trim();
        if (el.getElementsByTagName("*").length <= 6 && (words ? words.length <= 60 : !!el.querySelector("img, svg"))) return true;
      }
    } catch (e) { /* nothing noted */ }
    try {
      const jq = window.jQuery;
      const ev = jq && typeof jq._data === "function" ? jq._data(el, "events") : null;
      if (ev && (ev.click || ev.mousedown || ev.mouseup || ev.pointerdown || ev.touchstart)) return true;
      const hoverOnly = (ev && (ev.mouseover || ev.mouseenter)) || typeof el.onmouseover === "function";
      if (hoverOnly && !String(el.textContent || "").trim()
          && (/^(img|svg|i|span|div|a|li)$/i.test(el.tagName) || el.querySelector("img, svg"))) return true;
    } catch (e) { /* a page's own jQuery, broken or replaced */ }
    try {
      if (typeof getEventListeners === "function") {
        const ev = getEventListeners(el);
        if (ev && (ev.click || ev.pointerdown || ev.mousedown)) return true;
      }
    } catch (e) { /* not running in a console that provides it */ }
    return false;
  };
  // Weaker, framework-agnostic fallback that works everywhere, including a
  // real extension where getEventListeners isn't available at all: anything
  // styled to look clickable probably is, even if nothing above caught its
  // handler. Trades some false positives (decorative hover styles) for
  // catching handlers no attribute or prop inspection can see. Excludes SVG
  // graphics primitives: found live on water.noaa.gov that an icon's <svg>/
  // <path>/<line> inherit "pointer" from their already-captured clickable
  // parent button, so counting them too just duplicates that one real
  // control under three more entries instead of finding anything new.
  // tagName exists on Elements and on nothing else. Walking shadow roots and
  // parent chains turns up ShadowRoot and Document nodes, which have none, so
  // an unguarded tagOf(el) threw "Cannot read properties of
  // undefined (reading 'toLowerCase')" out of inventory() - and the whole
  // page then read as unreadable, on a page full of controls.
  const tagOf = (el) => String((el && el.tagName) || "").toLowerCase();

  const GRAPHIC_TAGS = new Set(["svg", "path", "line", "circle", "rect", "polygon", "polyline", "g", "ellipse", "use"]);
  const looksClickable = (el) => {
    if (GRAPHIC_TAGS.has(tagOf(el))) return false;
    try { return getComputedStyle(el).cursor === "pointer"; } catch (e) { return false; }
  };

  /* A path that names one element.
   *
   * Six levels was the whole of it, unique or not. drought.gov's mega-menu
   * puts each column's list six deep, so "Regional Drought Status Updates"
   * and "Drought Early Warning Activities" - second item, second column, in
   * two different menus - came out as the same selector, and pressing one
   * pressed whichever came first in the page. 41 of 266 controls there
   * shared a selector with something else. Past six levels the walk now goes
   * on until the path names exactly one element, and an ancestor with an id
   * ends it as soon as that is enough.
   */
  const namesOne = (sel, el) => {
    try {
      const root = el.getRootNode && el.getRootNode();
      const scope = root && root.querySelectorAll ? root : document;
      const hits = scope.querySelectorAll(sel);
      return hits.length === 1 && hits[0] === el;
    } catch (e) { return true; }   // not valid on its own (crosses a shadow root); keep it
  };
  /* Classes that do not stay put, left out of a path.
   *
   * City-FIDAP's menus are Material UI: each item's class list carries a
   * generated "css-n4…" whose hash changes with the item's props, so
   * opening a menu or switching a layer on renamed the very elements just
   * read, and "Stream Gauges" was "not found" a moment after it was seen.
   * Generated hashes (emotion, styled-components, JSS, CSS modules) and
   * state classes say nothing lasting about where an element is; the walk
   * below keeps a path unique with positions instead.
   */
  const VOLATILE_CLASS = /^(?:css-[a-z0-9]+(?:-[\w-]+)?|sc-[a-zA-Z0-9]+|jss\d+|makeStyles-[\w-]+-\d+|[\w-]+_[\w-]+__[a-zA-Z0-9_-]{5,}|Mui-(?:expanded|selected|focused|focusVisible|active|disabled|checked|open|completed|error)|(?:is-|has-)?(?:active|selected|open|opened|expanded|collapsed|current|focus|focused|hover|show|showing|visible|in)|ng-[\w-]+|collapsing|[\w-]+-(?:entered|entering|exited|exiting|(?:enter|exit|appear)(?:-active|-done|-to)?))$/;
  // A transition's state is the same kind of class. City-FIDAP's menus wear
  // MuiCollapse-entered while open and keep it for a moment while closing,
  // so "the entered menu's fourth item" - Flood Maps' address - named
  // Railway Crossing while Infrastructure was still shutting.
  // whole: walked to the top rather than stopping at the first address that
  // is unique now. An address kept for later must stay unique as the page
  // changes, and "unique now" is a fact about this moment only.
  const cssPath = (el, whole = false) => {
    // An id only where the page uses it once. EPA's tab sets each number
    // their tabs tabs--tab--0, --1...; "#tabs--tab--1" found a hidden URL tab
    // in a share panel, and the Swimming tab it was meant for never moved.
    if (el.id) {
      const byId = `#${CSS.escape(el.id)}`;
      if (namesOne(byId, el)) return byId;
    }
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 24) {
      if (cur !== el && cur.id && parts.length) {
        const anchored = [`#${CSS.escape(cur.id)}`, ...parts].join(" > ");
        if (namesOne(anchored, el)) return anchored;
      }
      let s = tagOf(cur);
      const steady = [...cur.classList].filter((c) => !VOLATILE_CLASS.test(c));
      if (steady.length) s += "." + steady.map((c) => CSS.escape(c)).join(".");
      const p = cur.parentNode;
      if (p && p.firstElementChild) {
        // Walked, not materialised. Spreading an HTMLCollection copies it and
        // touches every member, and a page with a few thousand siblings then
        // pays that once per element per ancestor - which is what made
        // cdec.water.ca.gov, whose markup puts 3,508 children under one
        // parent, impossible to read at all rather than merely slow.
        //
        // Capped as well: past a few hundred siblings the index is no longer
        // a useful identifier anyway. That is the same list whose reflow made
        // positional selectors go stale, and labels re-resolve at click time
        // now, so a selector that stops short is the cheaper mistake.
        let index = 0, same = 0, capped = false;
        for (let sib = p.firstElementChild; sib; sib = sib.nextElementSibling) {
          if (sib.tagName === cur.tagName) {
            same++;
            if (sib === cur) index = same;
          }
          if (same > 300) { capped = true; break; }
        }
        if (same > 1 && index && !capped) s += `:nth-of-type(${index})`;
      }
      parts.unshift(s);
      if (!whole && parts.length >= 6 && namesOne(parts.join(" > "), el)) return parts.join(" > ");
      if (p instanceof ShadowRoot) return parts.join(" > ");
      cur = p;
      if (!cur || tagOf(cur) === "html") break;
    }
    return parts.join(" > ");
  };

  // normalize dynamic bits so repeated rows share a signature, the same
  // dedup trick as inventory-controls.js: without it, a page with 40
  // repeated site-list rows produces 40 near-identical entries instead of
  // one pattern with a count, which wastes an LLM's context just as badly
  // as it wastes a human's screen. The final catch-all only strips runs of
  // 3+ digits (site ids, most numeric codes), not shorter ones: found live
  // on drought.gov that stripping every digit collapsed a 1-10 rating-scale
  // survey's radio buttons ("2".."9") into one signature, since they all
  // normalized to the same bare "#" with nothing else to tell them apart,
  // silently hiding 7 real, distinct options behind a single entry.
  const sigNorm = (s) => (s || "")
    .replace(/USGS-?\d+/g, "#ID")
    .replace(/\d{4}-\d{2}-\d{2}/g, "#DATE")
    .replace(/\d{3,}/g, "#")
    .trim();

  const TAGS = ["select", "input", "textarea", "button", "a", "summary", "details"];
  const ROLES = ["button", "link", "combobox", "listbox", "option", "tab", "checkbox",
    "radio", "switch", "menuitem", "menuitemcheckbox", "slider", "searchbox", "spinbutton"];

  // What has to be opened before a control can be used.
  //
  // inventory() skips anything invisible, so the checkboxes inside a closed
  // Layers panel do not exist as far as this extension is concerned. "Enable
  // the flood layer" then fails while a hand-written noaaToggleFloodCategory
  // succeeds - not because the manifest knows the site better, but because
  // it opens the panel first. That is the only difference, and it is worth
  // generalising rather than writing per site.
  //
  // Returns the element that reveals a hidden control, found the ways pages
  // actually express it: aria-controls pointing at the hidden container, a
  // <summary> owning a closed <details>, or the nearest preceding control
  // marked aria-expanded="false".
  function disclosureFor(el) {
    let hiddenAncestor = null;
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      if (!isVisible(n)) hiddenAncestor = n;
    }
    if (!hiddenAncestor) return null;

    const id = hiddenAncestor.id;
    if (id) {
      // Indexed once per pass. This was a full-document scan for every
      // hidden control, so a page of hidden menu items cost one sweep each.
      if (!ariaIndex) {
        ariaIndex = new Map();
        for (const opener of deepQueryAll("[aria-controls]")) {
          for (const target of String(opener.getAttribute("aria-controls") || "").split(/\s+/)) {
            if (target && !ariaIndex.has(target)) ariaIndex.set(target, opener);
          }
        }
      }
      const byAria = ariaIndex.get(id);
      if (byAria && isVisible(byAria)) return byAria;
      // Tabs that name their panel some other way. Bootstrap and jQuery UI
      // point at it with href="#id" or data-(bs-)target, and many apps with
      // data-tab="id" - no aria-controls, so every control on a closed tab
      // was hidden with no way in and dropped, and "select the Mississippi
      // basin" on a page that had one said nothing matched.
      try {
        const q = (window.CSS && CSS.escape) ? CSS.escape(id) : id.replace(/["\\]/g, (c) => `\\${c}`);
        const named = document.querySelectorAll(
          `a[href="#${q}"], [data-target="#${q}"], [data-bs-target="#${q}"], [data-target="${q}"], [data-bs-target="${q}"], [data-tab="${q}"], [data-panel="${q}"], [data-pane="${q}"]`);
        const opener = [...named].find((t) => isVisible(t) && !hiddenAncestor.contains(t));
        if (opener) return opener;
      } catch (e) { /* an id no selector can name */ }
    }
    if (hiddenAncestor.tagName === "DETAILS" || hiddenAncestor.closest) {
      const details = hiddenAncestor.tagName === "DETAILS" ? hiddenAncestor : hiddenAncestor.closest("details");
      if (details && !details.open) {
        const summary = details.querySelector("summary");
        if (summary) return summary;
      }
    }
    // The nearest thing above it that says it opens something.
    // Bounded. cdec.water.ca.gov has a div with 3,508 children, and walking
    // every one of them for every hidden control - asking the browser for a
    // computed style each time - is what turned reading that page into a
    // hang. A control's opener sits beside it, not three thousand elements
    // away.
    let prev = hiddenAncestor.previousElementSibling;
    for (let seen = 0; prev && seen < 40; seen++) {
      if (prev.getAttribute && prev.getAttribute("aria-expanded") === "false" && isVisible(prev)) return prev;
      prev = prev.previousElementSibling;
    }
    const parent = hiddenAncestor.parentElement;
    if (parent) {
      const toggler = [...parent.querySelectorAll('[aria-expanded="false"], button, summary')]
        .slice(0, 40)
        .find((t) => isVisible(t) && !t.contains(el));
      if (toggler) return toggler;
    }
    /* A menu that opens on hover, which says so in no way a machine reads.
     *
     * droughtmonitor.unl.edu is a whole site's navigation like this:
     *
     *   <li class="nav-item">
     *     <a href="/Maps.aspx" class="nav-link">Maps</a>
     *     <ul class="dropdown-menu"> ... Map Archive, Map Viewer ... </ul>
     *
     * No aria-expanded, no button, no details - nothing above matches, so
     * every item in every menu was hidden with no way in and was dropped
     * from the inventory outright. Live that is 57 controls where the same
     * page parsed without its stylesheet has 105, and a live run asking for
     * "Map Archive" was told the page does not have one. It has fourteen.
     *
     * The container says what it is in its class, which is the only signal
     * this markup offers, and the thing immediately before it is what
     * reveals it.
     */
    // weather.gov's is <div class="sub" style="opacity: 0">, after a div
    // holding the FORECAST link: every item in every menu there - Aviation,
    // Marine, Severe Weather, Space Weather - had no way in, so a model told
    // "Severe Weather" was asked for was told the page did not have it, and
    // pressed the menu headings instead because they were all it could see.
    const MENUISH = /(^|[\s_-])(dropdown|submenu|subnav|sub|flyout|menu)([\s_-]|$)/i;
    const saysMenu = (n) => {
      if (!n) return false;
      const role = (n.getAttribute && n.getAttribute("role")) || "";
      if (/^(menu|menubar)$/i.test(role)) return true;
      return MENUISH.test(String((n.className && n.className.baseVal) || n.className || ""));
    };
    /* Inside something that says it has a popup.
     *
     * Leaflet's layer switcher - on waterdata.usgs.gov and most map pages
     * built on it - is <div class="leaflet-control-layers" aria-haspopup=
     * "true"> holding a "Layers" icon and a hidden list of USGS Topo,
     * Imagery and Hydro. Nothing else above marks it, so Imagery had no way
     * in and "switch the location map to satellite imagery" pressed an
     * unrelated link. aria-haspopup is the page saying exactly this, and the
     * thing to open it with is its own visible link or button.
     */
    const popupHolder = hiddenAncestor.parentElement
      && hiddenAncestor.parentElement.closest
      && hiddenAncestor.parentElement.closest('[aria-haspopup]:not([aria-haspopup="false"])');
    if (popupHolder && popupHolder.contains(hiddenAncestor)) {
      const opener = [...popupHolder.querySelectorAll("a, button, [role=button]")]
        .find((t) => isVisible(t) && !t.contains(el) && !hiddenAncestor.contains(t));
      if (opener) return opener;
    }
    if (saysMenu(hiddenAncestor)) {
      const before = hiddenAncestor.previousElementSibling;
      if (before && isVisible(before)) {
        if (before.matches && before.matches("a, button, [role=button]")) return before;
        const inner = before.querySelector && before.querySelector("a, button, [role=button]");
        if (inner && isVisible(inner)) return inner;
      }
      // Or the menu is the whole of its parent's content and the opener is
      // the parent's own first link, which is how a nav-item is usually
      // built.
      const holder = hiddenAncestor.parentElement;
      if (holder && !holder.contains(document.activeElement)) {
        const first = holder.querySelector && holder.querySelector("a, button, [role=button]");
        if (first && isVisible(first) && !first.contains(el) && first !== el) return first;
      }
    }
    /* A drawer opened by the page's one menu button, from anywhere.
     *
     * A slide-out navigation - <div id="drawer">, <nav class="offcanvas">,
     * a sidenav - sits nowhere near the "☰ Menu" that opens it, and nothing
     * in the markup joins the two. Every item in it was hidden with no way
     * in, so "go to reports" was told the page had no Reports. The drawer
     * says what it is in its id, class or role; the button says what it is
     * in its label, its class, or the ☰ it shows.
     */
    const DRAWERISH = /(^|[\s_-])(drawer|offcanvas|off-canvas|sidenav|side-nav|sidebar|sidemenu|nav|navigation|menu|mobile-menu)([\s_-]|$)/i;
    const drawerLike = (n) => n && (n.tagName === "NAV"
      || /^(navigation|menu)$/i.test((n.getAttribute && n.getAttribute("role")) || "")
      || DRAWERISH.test(String(n.id || "")) || saysMenu(n)
      || DRAWERISH.test(String((n.className && n.className.baseVal) || n.className || "")));
    if (drawerLike(hiddenAncestor) && drawerToggle === undefined) {
      drawerToggle = null;
      const TOGGLE = /hamburger|navbar-toggler|menu-toggle|menu-btn|menu-button|nav-toggle|drawer-toggle|sidenav-toggle|offcanvas-toggle/i;
      for (const t of deepQueryAll('button, a, [role=button], [onclick], [class*=hamburger], [class*=toggle], [aria-label]').slice(0, 400)) {
        if (hiddenAncestor.contains(t) || t.contains(el) || !isVisible(t)) continue;
        const said = `${(t.getAttribute && t.getAttribute("aria-label")) || ""} ${t.textContent || ""}`.replace(/\s+/g, " ").trim();
        if (TOGGLE.test(String((t.className && t.className.baseVal) || t.className || ""))
            || /^(?:☰|≡)?\s*(?:open\s+|main\s+|site\s+)?(?:menu|navigation|nav)$/i.test(said) || /^(?:☰|≡)$/.test(said)) {
          drawerToggle = t;
          break;
        }
      }
    }
    if (drawerToggle && drawerLike(hiddenAncestor) && !hiddenAncestor.contains(drawerToggle)
        && !drawerToggle.contains(el) && isVisible(drawerToggle)) return drawerToggle;
    return null;
  }

  // The heading of the section a control sits in: the nearest heading before
  // it inside the closest ancestor that has one. Short, and empty where the
  // page gives none.
  function sectionHeadingOf(el, siblings = []) {
    if (!el) return { text: "" };
    let n = el.parentElement;
    for (let depth = 0; n && depth < 6 && n !== document.body; depth++, n = n.parentElement) {
      // A section holding another of the same control is not this one's own.
      if (siblings.some((o) => o && o !== el && n.contains(o))) return { text: "" };
      const heads = [...n.querySelectorAll("h2, h3, h4, h5, h6, [role=heading], legend")]
        .filter((h) => !h.contains(el)
          && (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
      if (heads.length) {
        const t = String(heads[heads.length - 1].textContent || "").replace(/\s+/g, " ").trim();
        if (t) return { text: t.slice(0, 40) };
      }
    }
    return { text: "" };
  }

  /* What closed menus hold, where a page builds a menu's items only when it
   * opens.
   *
   * City-FIDAP's layer menus are Material UI collapses that unmount their
   * items while shut: "Flood Maps" is not on the page at all until "Weather
   * & Environment" is opened. Every path that hands the page to a model
   * handed it five headings, and the model guessed - "check Infrastructure",
   * "type flood maps into Public Services". peekClosed opens each closed menu
   * that shows nothing behind it, once, notes what appeared, and shuts it.
   * inventory({ includeHidden }) then lists those items as hidden behind
   * their menu, which every path already knows to open before pressing.
   * Forgotten when the page's address changes.
   */
  // Kept on the page, not in this script: the extension injects the reader
  // again before every call, and what one copy had seen behind the menus -
  // and the request being worked on - was gone by the next call. The widget
  // loads it once, which is why the peek worked there and not in the panel.
  const kept = window.__wcReaderState || (window.__wcReaderState = { behindDoors: new Map(), behindUrl: location.href, request: null });
  const behindDoors = kept.behindDoors;
  let behindUrl = kept.behindUrl;
  const peekKey = (c) => `${norm(c.label)}|${c.kind || ""}`;
  let keptTags = kept.tags || 0;
  async function peekClosed({ max = 8 } = {}) {
    if (behindUrl !== location.href) { behindDoors.clear(); behindUrl = kept.behindUrl = location.href; }
    const inv = inventoryNow({ includeHidden: true });
    const closedDoor = (c) => c.expanded !== true && !c.hidden && !c.disabled
      && !behindDoors.has(c.selector) && !inv.controls.some((x) => x.revealedBy === c.selector)
      && !(c.goesTo && !/^#|^javascript:/i.test(String(c.goesTo)));
    // And a panel's own toggle, which says what it holds but not that it is
    // closed: InciWeb's map has a gear "Settings - change map background and
    // toggle additional layers" and a funnel "Filter - control incident types
    // displayed on map", and their boxes exist only once one is pressed.
    // A button or a plain element only, never a field, list or link.
    const PANEL_WORDS = /^(?:map\s+)?(?:settings|filters?|layers|options|tools|preferences|basemaps?)\b|\b(?:settings|filters?|layers|basemaps?)\s*$/i;
    const toggles = inv.controls.filter((c) => !c.sectionHead && closedDoor(c) && !c.goesTo
      && /^(?:button|div|span|li|i)$/.test(String(c.kind || "").toLowerCase()) && String(c.type || "").toLowerCase() !== "submit"
      && (PANEL_WORDS.test(String(c.label || "").trim()) || PANEL_WORDS.test(String(c.hint || "").split(/\s+-\s+/)[0].trim()))
      && !/\b(?:reset|clear|apply|remove|delete|close|save|submit)\b/i.test(String(c.label || "")))
      // One look per toggle, at the toggle itself: the gear, its wrapper and
      // its screen-reader text are one thing. Not the wrapper - pressed again
      // to shut it, its middle was by then a menu item, and the basemap
      // changed - and not text a person cannot see.
      .map((c) => ({ c, el: deepQuery(c.selector) }))
      .filter(({ el }) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width >= 4 && r.height >= 4; })
      .filter(({ el }, i, all) => !all.some((o) => o.el !== el && el.contains(o.el)))
      .map(({ c }) => c)
      .slice(0, 3).map((c) => ({ ...c, toggleOnly: true }));
    const doors = [...inv.controls.filter((c) => c.sectionHead && closedDoor(c)), ...toggles].slice(0, max);
    const peeked = [];
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const trace = (m) => { if (window.__wcTrace) console.log(`[peek] ${m}`); };
    // Where the person was reading. Each press scrolls its door into view,
    // and a look inside is not meant to move the page.
    const scrolledTo = [window.scrollX, window.scrollY];
    trace(`doors: ${doors.map((d) => d.label).join(", ")}`);
    for (const door of doors) {
      const el = deepQuery(door.selector);
      if (!el) continue;
      const before = new Set(inventoryNow({}).controls.map(peekKey));
      // Real items only: a wrapper whose name is all the menu text run
      // together reads as "new" the moment the menu adds to it.
      const fresh = () => inventoryNow({}).controls.filter((c) => !before.has(peekKey(c)) && c.selector !== door.selector
        && c.confidence !== "low" && String(c.label || "").trim().length <= 60);
      const details = el.tagName === "SUMMARY" && el.parentElement && el.parentElement.tagName === "DETAILS" ? el.parentElement : null;
      const detailsWasOpen = !!(details && details.open);
      realClick(el);
      let found = [];
      for (let t = 0; t < 12 && !found.length; t++) { await pause(100); found = fresh(); }
      if (found.length) { await pause(200); found = fresh(); }
      // Kept by a whole address. Each menu is looked in alone, so its fourth
      // item's shortest unique address was the same string as every other
      // menu's fourth item's: a press for Flood Maps was taken for
      // Infrastructure's Railway Crossing, which carried the same address.
      //
      // And tagged, because even a whole address is not always enough: on
      // City-FIDAP the open menu's list is drawn beside the headings, one at
      // a time, so Demographic Data and Buildings have the very same whole
      // address. Which menu an item came from is known only here. The tag
      // matches every element, so the page finds the item as before; it
      // only makes each kept address its own, so a press is traced to the
      // right menu.
      found = found.map((c, i) => {
        const it = deepQuery(c.selector);
        return it ? { ...c, selector: `${framePrefixOf(it)}${cssPath(it, true)}:not([data-wc-kept="${keptTags++}"])` } : c;
      });
      // Shut again if it opened, or if it says it changed state while
      // showing nothing: a look inside is not left as a press.
      // A <details> says it opened by being open: an FAQ answer holds no
      // controls and has no aria-expanded, and was left open on the page.
      const flipped = (el.getAttribute && el.getAttribute("aria-expanded") === "true")
        || !!(details && !detailsWasOpen && details.open);
      // A toggle is pressed back whatever it showed: a look is not a press.
      if (found.length || flipped || door.toggleOnly) {
        const again = deepQuery(door.selector) || el;
        realClick(again);
        await pause(250);
      }
      // The pointer leaves again. A press arrives as a mouse does, over the
      // door first, and a menu that opens on hover stayed open after a look.
      try {
        const d = deepQuery(door.selector) || el;
        d.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }));
        d.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
        d.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false, relatedTarget: document.body }));
      } catch (e) { /* nothing to leave */ }
      trace(`${door.label}: ${found.length} items`);
      behindDoors.set(door.selector, { label: door.label, items: found.slice(0, 40) });
      peeked.push({ menu: String(door.label).slice(0, 60), items: found.length });
    }
    kept.tags = keptTags;
    if (doors.length) { try { window.scrollTo(scrolledTo[0], scrolledTo[1]); } catch (e) { /* stays where it is */ } }
    return { peeked };
  }
  /* The request being worked on, set by the agent at the start of each ask.
   *
   * A map library's own buttons and the page's landmark regions were offered
   * as presses on every path - the keyword sweep, the page's tools, the
   * model's list - and on City-FIDAP "click flood maps" stopped at "which one
   * did you mean?" between the Google map region called "Map" and Google's
   * "Map camera controls", before ever looking inside the closed menus that
   * hold Flood Maps. While a request is set, the reader leaves out regions,
   * and a map library's buttons unless the request is about the map's view.
   * With none set - a corpus scoring the reader - nothing is left out.
   */
  const currentRequestOf = () => kept.request;
  // What a list offers, as one string: a list that was there all along can
  // still be what an action brought up, by filling.
  const optionsKey = (c) => (c.options || []).map((o) => String(o.text || o.value || "")).join("\u0001");
  function setRequest(text) {
    kept.request = text == null ? null : String(text);
    // The page as the request found it, so what an action brings up can be
    // told apart from what was there all along.
    try {
      const now = inventoryNow({}).controls;
      kept.before = new Set(now.map(peekKey));
      kept.optionsBefore = new Map(now.map((c) => [peekKey(c), optionsKey(c)]));
      kept.headsBefore = new Set([...document.querySelectorAll("h1, h2, h3, h4, [role=heading]")].map((h) => norm(h.textContent)));
    } catch (e) { kept.before = null; kept.headsBefore = null; kept.optionsBefore = null; }
    return { set: kept.request !== null };
  }
  /* What came up since the request began: the controls and the heading an
   * action brought onto the page. "Open demographic data and tell me which
   * charts I can view" is the panel's Language and Education - not the
   * sidebar, the map's credits and the footer, which a read of the whole
   * page answered with. A menu's own items, and a close button, are not
   * what anyone opened a panel to see.
   */
  function cameSince() {
    if (!kept.before) return { heading: null, controls: [], lists: [] };
    const menuItem = new Set();
    for (const [, d] of behindDoors) for (const it of d.items) menuItem.add(peekKey(it));
    const CLOSER = /^(?:[×✕✖xX]|close|dismiss|back)$/i;
    // New, or a list there all along whose options changed: choosing a
    // pollutant fills the Year list beside it, and "which years can I pick"
    // is that list - which, being there before, did not count as come.
    const refilled = (c) => (c.options || []).length > 0 && kept.optionsBefore
      && kept.optionsBefore.has(peekKey(c)) && kept.optionsBefore.get(peekKey(c)) !== optionsKey(c);
    const came = inventoryNow({}).controls.filter((c) => (!kept.before.has(peekKey(c)) || refilled(c)) && !menuItem.has(peekKey(c))
      && !c.sectionHead && !c.mapChrome && c.confidence !== "low" && !PART_OF_THE_PAGE.test(String(c.kind || "").toLowerCase()));
    const controls = came.map((c) => String(c.label || "").trim()).filter((l) => l && l.length <= 60 && !CLOSER.test(l));
    // A list that came up is read whole: "which flood years can I choose"
    // is its options, and "which is selected" its current one.
    const lists = came.filter((c) => (c.options || []).length).map((c) => {
      const el = deepQuery(c.selector);
      const chosen = el && el.tagName === "SELECT" && el.selectedIndex >= 0 ? String(el.options[el.selectedIndex].text || "").trim() : null;
      return { label: String(c.label || "").trim(), options: c.options.map((o) => String(o.text || o.value || "").trim()).filter(Boolean), selected: chosen };
    });
    const heads = [...document.querySelectorAll("h1, h2, h3, h4, [role=heading]")]
      .filter((h) => h.offsetParent !== null || h.getClientRects().length)
      .map((h) => String(h.textContent || "").replace(/\s+/g, " ").trim()).filter((t) => t && t.length <= 80 && !(kept.headsBefore || new Set()).has(norm(t)));
    return { heading: heads[0] || null, controls: [...new Set(controls)].slice(0, 20), lists };
  }
  const ABOUT_THE_MAP_VIEW = /\b(?:zoom|rotate|tilt|pan|camera|full\s*screen|fullscreen|scale|keyboard|shortcuts?|street\s*view|satellite|terrain|compass|north|map\s+type|move\s+(?:the\s+)?map|re-?cent(?:er|re))\b/i;
  const PART_OF_THE_PAGE = /^(?:region|main|application|document|group|presentation|figure|article|navigation|banner|contentinfo|complementary)$/;
  // A map's own control is offered when the request is about the view, or
  // names it whole: "check hydro" is the Leaflet Hydro overlay.
  const namesWhole = (label, request) => {
    const said = ` ${norm(request)} `;
    const own = norm(label).split(" ").filter((w) => w.length > 1);
    return own.length > 0 && own.every((w) => said.includes(` ${w} `));
  };
  const offeredNow = (c) => currentRequestOf() === null
    || (!PART_OF_THE_PAGE.test(String(c.kind || "").toLowerCase())
      && (!c.mapChrome || ABOUT_THE_MAP_VIEW.test(currentRequestOf()) || namesWhole(c.label, currentRequestOf())));
  // The remembered menu a request names: every word of its name is in it.
  function menuNamedIn(text) {
    const said = ` ${norm(text).replace(/[^a-z0-9]+/g, " ")} `;
    let best = null;
    for (const [, d] of behindDoors) {
      const words = norm(d.label).replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter((w) => w.length > 1);
      if (words.length && words.every((w) => said.includes(` ${w} `)) && (!best || words.length > best.n)) best = { d, n: words.length };
    }
    return best ? { menu: best.d.label, items: best.d.items.map((it) => String(it.label || "").trim()).filter(Boolean) } : { menu: null, items: [] };
  }
  function inventory(opts = {}) {
    const raw = inventoryNow(opts);
    const kept = currentRequestOf() === null ? raw.controls : raw.controls.filter(offeredNow);
    const out = kept === raw.controls ? raw : { ...raw, controls: kept, patternCount: kept.length };
    if (!opts.includeHidden || !behindDoors.size) return out;
    if (behindUrl !== location.href) { behindDoors.clear(); behindUrl = kept.behindUrl = location.href; return out; }
    const have = new Set(out.controls.map(peekKey));
    const extra = [];
    for (const [sel, d] of behindDoors) {
      for (const it of d.items) {
        if (have.has(peekKey(it))) continue;
        have.add(peekKey(it));
        extra.push({ ...it, hidden: true, revealedBy: sel, revealedByLabel: d.label, remembered: true });
      }
    }
    return extra.length ? { ...out, controlCount: out.controlCount + extra.length, controls: [...out.controls, ...extra] } : out;
  }
  function inventoryNow({ includeHidden = false } = {}) {
    freshPass();
    ariaIndex = null; labelForIndex = null; drawerToggle = undefined;
    const seen = new Set();
    const all = [];
    for (const el of walk(document.documentElement)) {
      const tag = tagOf(el);
      const role = el.getAttribute("role");
      // ARIA says presentation strips the element of meaning, and that is
      // what Dojo wraps each button in; the button proper is inside it.
      if (role === "presentation" || role === "none") continue;
      // An icon inside something with words of its own is part of that thing:
      // the chevron on "Infrastructure" is not a control called expand_less.
      if (isIconGlyph(el) && el.parentElement && String(el.parentElement.textContent || "").trim() !== String(el.textContent || "").trim()) continue;
      const tabbable = el.getAttribute("tabindex") !== null && el.tabIndex >= 0;
      // Real signals (a native interactive tag, an ARIA role, a tab stop, or
      // an actual handler) vs. cursor:pointer alone. Found live on
      // water.noaa.gov: clicking a cursor:pointer-only <ul> did nothing,
      // because the real handler was on a child button inside it, not the
      // <ul> itself, so that fallback's catches get marked low confidence
      // rather than presented the same as a real button or role=button.
      const strong = TAGS.includes(tag) || (role && ROLES.includes(role)) || tabbable || hasJsHandler(el);
      let weak = !strong && looksClickable(el);
      if (!(strong || weak)) continue;
      if (seen.has(el)) continue;
      // A link wrapping an icon and a caption is one control, not three.
      // <a><i class="fa-facebook"></i><span>Facebook</span></a> was recorded
      // as an anchor, a span and an italic, all labelled Facebook, all
      // offered as separate tools - so the list was padded with duplicates
      // of whatever a site wraps its links in, and the same click was on
      // offer three times over. Walk order is outside-in, so the element
      // that owns the label has already been taken by the time its
      // decoration is reached.
      // Never a real control. A <select> reads as all of its option texts run
      // together, which is exactly what the div wrapping it reads as - so
      // water.noaa.gov's basemap select was dropped into its own wrapper and
      // "set the basemap to satellite" had nothing to set. Decoration can be
      // folded into the thing it decorates; a control cannot.
      const isRealControl = TAGS.includes(tag) || (role && ROLES.includes(role));
      // A box around several controls is their container, not one of them.
      // City-FIDAP's whole sidebar is a clickable div reading "Black Hawk
      // CountyInfrastructureBuildingsBridges...", and asked "where are the
      // police stations" the model pressed it. Held as a weak control: still
      // read, never offered as the thing to press.
      if (!isRealControl && !weak) {
        try {
          // Those shown: a launcher holding its own closed panel is pressed to
          // open it, whatever buttons wait inside.
          // Labels too: Climate Explorer's "Annual Monthly" is a clickable
          // div around two labels over hidden radios, and a 4B pressed it.
          if ([...el.querySelectorAll("a[href], button, input, select, textarea, label, [role=button], [role=link], [role=tab], [role=menuitem]")]
            .filter((x) => isVisible(x)).length >= 2) weak = true;
        } catch (e) { /* as it was */ }
      }
      let nestedDuplicate = false;
      if (!isRealControl) {
        for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
          if (seen.has(a) && norm(rawLabelOf(a)) === norm(rawLabelOf(el))) { nestedDuplicate = true; break; }
        }
      }
      if (nestedDuplicate) continue;
      // A control behind a closed panel is still a control. Recorded with
      // what would have to be opened first, so using it can open it.
      // A styled checkbox is drawn by its label, the input itself tucked out
      // of sight under a checkmark span - fims on hydroinformatics.tulane.edu
      // builds its whole layer list that way, and every layer was dropped as
      // hidden with no way in, so "click flood map set" pressed Map Scale.
      // The label on screen is the control on screen.
      const labelShown = /^(checkbox|radio)$/.test(String(el.type || "")) && !isVisible(el)
        && (() => { const l = (el.labels && el.labels[0]) || (el.closest && el.closest("label")); return !!(l && l !== el && isVisible(l)); })();
      const shown = isVisible(el) || labelShown;
      if (!shown && !includeHidden) continue;
      const opener = shown ? null : disclosureFor(el);
      if (!shown && !opener) continue;   // hidden with no way in is not usable
      seen.add(el);

      // And the other way round: a container whose whole text is one control
      // inside it is that control's wrapper, not a second control.
      if (!TAGS.includes(tag) && !(role && ROLES.includes(role))) {
        let wrapsOne = false;
        try {
          const inner = el.querySelectorAll(TAGS.join(","));
          if (inner.length === 1 && norm(rawLabelOf(inner[0])) === norm(rawLabelOf(el))) wrapsOne = true;
          // Nor is a region holding several controls of its own one control.
          // Its name is all of theirs run together, and pressing it presses
          // whatever happens to be at its middle.
          // Counted as shown: a collapsed launcher - StreamStats' Exploration
          // Tools, an icon holding its own hidden tool panel - is the door to
          // those controls, not a region of them.
          else if (inner.length >= 3 && el.getElementsByTagName("*").length > 30
            && [...inner].filter((x) => isVisible(x) || (/^(?:checkbox|radio)$/.test(String(x.type || ""))
              && x.labels && x.labels[0] && isVisible(x.labels[0]))).length >= 3) wrapsOne = true;
        } catch (e) { /* exotic markup; keep the container */ }
        // Not taken, so it hides nothing inside it as a copy of itself.
        if (wrapsOne) { seen.delete(el); continue; }
      }

      let lab = rawLabelOf(el);
      // A collapsed launcher - an icon holding its own hidden panel - reads
      // as every word of that panel run together: StreamStats' Exploration
      // Tools came out "× Exploration Tools General Measure Tool...". Shown
      // nothing of its own, it is named by its panel's heading.
      if (!TAGS.includes(tag) && !el.getAttribute("aria-label") && typeof el.innerText === "string" && !el.innerText.trim()) {
        const h = el.querySelector("h1, h2, h3, h4, h5, h6, [role=heading]");
        const said = h && String(h.textContent || "").replace(/\s+/g, " ").trim();
        if (said && said.length <= 40) lab = said;
      }
      // Does this thing open a panel, and is that panel already open? An
      // accordion titled "Flood Inundation" matches the words better than the
      // checkbox inside it ever will - it carries both of them, where the
      // checkbox is labelled only "INUNDATION" - so it won every time and all
      // it does is open and shut the panel. Once the panel is open, pressing
      // the title again is the one thing certain not to help.
      const expandedAttr = el.getAttribute && el.getAttribute("aria-expanded");
      const looksLikeTitle = tag === "summary"
        || hasExpandIcon(el)
        || /accordion-title/i.test(String(el.className || ""))
        || /^uk-accordion-\d+$/.test(String(el.id || ""));
      const expanded = expandedOf(el);
      const rec = {
        kind: role || tag, tag, type: el.type || "", label: lab.slice(0, 80),
        name: el.name || "", id: el.id || "", value: (el.value ?? "").toString().slice(0, 60),
        checked: (el.type === "checkbox" || el.type === "radio") ? !!el.checked
          : (/^(?:checkbox|switch|radio|menuitemcheckbox|menuitemradio)$/.test(role) && el.hasAttribute("aria-checked")) ? checkedOf(el) : undefined,
        selector: framePrefixOf(el) + cssPath(el),
        confidence: weak ? "low" : "high",
        // Offered as usable, a disabled control is a lie: acting on it does
        // nothing and the card reports success. Recorded, not offered.
        // Through its fieldset too: a field inside <fieldset disabled> is as
        // dead as one disabled itself, and only :disabled says so. A control
        // drawn from divs says it in aria-disabled - a pager's Previous on
        // its first page.
        disabled: (el.disabled || el.getAttribute("aria-disabled") === "true" || (/^(?:INPUT|SELECT|TEXTAREA|BUTTON)$/.test(el.tagName)
          && (() => { try { return el.matches(":disabled"); } catch (e) { return false; } })())) ? true : undefined,
        // Hidden behind something that can be opened. Carried through so a
        // caller can open it rather than report the control missing.
        hidden: shown ? undefined : true,
        // Where pressing this would take you. The same headline appears six
        // times on nasa.gov - a carousel, a latest-news list, a featured
        // block - none nested inside another, all leading to one article. As
        // separate candidates they tie forever and the page looks ambiguous
        // when there is no choice to make. Taken from the nearest enclosing
        // link, so the paragraph inside a card carries the card's target.
        goesTo: (() => {
          try {
            const a = el.matches("a[href]") ? el : (el.closest && el.closest("a[href]"));
            const href = a && a.getAttribute("href");
            return href && !/^#$|^javascript:/i.test(href) ? href : undefined;
          } catch (e) { return undefined; }
        })(),
        // A link to the page it is on goes nowhere: a single-page app's
        // layer list written as <a href="/lab/dt/3Dmap"> on /lab/dt/3Dmap.
        samePage: (() => {
          try {
            const a = el.matches("a[href]") ? el : (el.closest && el.closest("a[href]"));
            if (!a) return undefined;
            const u = new URL(a.getAttribute("href"), location.href);
            return u.origin === location.origin && u.pathname === location.pathname && u.search === location.search ? true : undefined;
          } catch (e) { return undefined; }
        })(),
        // A link that opens another site or a new tab, which is not somewhere
        // anybody goes by accident.
        elsewhere: (() => {
          try {
            const a = el.matches("a[href]") ? el : (el.closest && el.closest("a[href]"));
            if (!a) return undefined;
            if (/_blank/i.test(a.getAttribute("target") || "")) return true;
            const u = new URL(a.getAttribute("href"), location.href);
            return /^https?:$/.test(u.protocol) && u.host !== location.host ? true : undefined;
          } catch (e) { return undefined; }
        })(),
        opensPanel: (looksLikeTitle || expandedAttr !== null) ? true : undefined,
        // A section's heading - chevron, <summary>, accordion title - as
        // opposed to any button that says it expands something.
        sectionHead: looksLikeTitle ? true : undefined,
        // The submit of a site-wide search form: its form holds one text box,
        // a search box. On a page with a search form of its own as well,
        // "click search" means that one - ECHO has both, called Search.
        // A map library's own buttons - zoom, rotate, camera, keyboard
        // shortcuts, the scale bar - rather than the site's. Offered only
        // when a request is about moving the map itself.
        // Not a box to type in: a place search sitting in the map's corner -
        // the National Water Dashboard's "Find a place" - is the site's own.
        mapChrome: (() => {
          if (el.matches && el.matches(TYPED_INTO)) return undefined;
          try { return el.closest(".gm-style, .gmnoprint, .gm-control-active, .leaflet-control-container, .maplibregl-ctrl, .mapboxgl-ctrl, .ol-control, .esri-ui, .cesium-viewer-toolbar") ? true : undefined; }
          catch (e) { return undefined; }
        })(),
        inSiteSearch: (() => {
          try {
            if (!/^(?:button|input)$/i.test(el.tagName)) return undefined;
            const f = el.form || el.closest("form");
            if (!f) return undefined;
            const boxes = [...f.querySelectorAll("input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]), textarea, select")];
            if (boxes.length !== 1) return undefined;
            const b = boxes[0];
            const said = `${b.type || ""} ${b.name || ""} ${b.id || ""} ${b.getAttribute("placeholder") || ""} ${b.getAttribute("aria-label") || ""}`;
            return /\bsearch\b|query|querytext/i.test(said) ? true : undefined;
          } catch (e) { return undefined; }
        })(),
        // A box that only shows something - the Water Quality Portal's
        // "Current URL based on input search parameters" - is not one to type in.
        readOnly: (el.readOnly || el.getAttribute("aria-readonly") === "true") ? true : undefined,
        // Inside a dialog or pop-up: "close the intro" means its close button,
        // not the sidebar's.
        inDialog: (() => { try { return el.closest("[role=dialog], [role=alertdialog], [aria-modal=true], dialog, .modal, .MuiDialog-root, .MuiModal-root, [class*='popup']") ? true : undefined; } catch (e) { return undefined; } })(),
        expanded,
        revealedBy: opener ? framePrefixOf(opener) + cssPath(opener) : undefined,
        revealedByLabel: opener ? rawLabelOf(opener).slice(0, 40) : undefined,
        // What its tooltip calls it, where that differs: another name a
        // request may use.
        hint: (() => { const t = String(el.title || "").replace(/\s+/g, " ").trim(); return t && t !== lab ? t.slice(0, 80) : undefined; })(),
        // The caption of the row a one-word button sits in. RadarViz's cache
        // button says only "Clear", under a row labelled "Cached data", and
        // "clear the cached data" had nothing to find. Its own name stays
        // "Clear"; this is only another name it answers to.
        context: GENERIC_ACTION.test(lab) ? rowCaption(el) : undefined,
      };
      // Which one is chosen, not only what is on offer. Without it nothing
      // can tell whether a selection took, and a list that had just been set
      // to Alaska could not say so - the work done and then disowned. The
      // model sees it too, which is how it knows a list is already right.
      if (tag === "select") {
        rec.options = [...el.options].map((o) => ({
          value: o.value, text: o.text.trim(), selected: !!o.selected,
        }));
      }

      // A custom segmented control. water.noaa.gov offers its basemaps as a
      // div whose four children read Topographic, Satellite, Dark and Light,
      // with the handler compiled onto them by Svelte where nothing here can
      // see it - so the children were never controls and the container was
      // one control labelled "Topographic Satellite Dark Light". Asking for
      // the satellite basemap matched that label and had nowhere to go.
      //
      // Children that are short, distinct and childless are the options of
      // the thing that holds them, whatever the markup calls it.
      if (!rec.options && !TAGS.includes(tag) && el.children && el.children.length >= 2
          && el.children.length <= 12) {
        const kids = [...el.children].map((k) => ({
          text: rawLabelOf(k).replace(/\s+/g, " ").trim(), el: k,
        })).filter((k) => k.text && k.text.length <= 24 && k.el.children.length <= 1);
        const distinct = new Set(kids.map((k) => k.text.toLowerCase()));
        if (kids.length >= 2 && distinct.size === kids.length
            && kids.map((k) => k.text).join(" ") === lab.replace(/\s+/g, " ").trim()) {
          rec.childOptions = kids.map((k) => ({ text: k.text, selector: framePrefixOf(k.el) + cssPath(k.el) }));
        }
      }
      rec._sig = [rec.kind, rec.type, sigNorm(lab), rec.name].join("|");
      all.push(rec);
    }

    /* The same words in different sections are different controls.
     *
     * A gauge page has five buttons reading "Show these data types", one
     * under each of Daily data, Field measurements, Discrete sample data,
     * Peak measurements and Statistical tables. Folded into one pattern the
     * model saw "Show these data types x5" and could not have chosen Daily
     * if it understood the request perfectly. Where a handful of identical
     * controls each sit under a heading of their own, each is named for it.
     * Twenty rows of a table all sit under the same heading, so they stay
     * one pattern, as they should.
     */
    const bySig0 = new Map();
    for (const r of all) {
      if (!bySig0.has(r._sig)) bySig0.set(r._sig, []);
      bySig0.get(r._sig).push(r);
    }
    /* The same control on every row of a table is that row's control.
     *
     * USACE lists forty districts, each row with its own "List View", "Map
     * View" and office link. Folded into one pattern the agent saw a single
     * "List View" - the first row's, Buffalo - and "the list view for the New
     * Orleans district" opened Buffalo nine times out of nine. Each is named
     * for its row, by the column whose cells tell the rows apart. Up to
     * eighty rows: past that a table stays one pattern, so a prompt does not
     * fill with a thousand rows of the same button.
     */
    for (const rows of bySig0.values()) {
      if (rows.length < 2 || rows.length > 80) continue;
      if (!String(rows[0].label || "").trim()) continue;
      const els = rows.map((r) => { try { return deepQuery(r.selector); } catch (e) { return null; } });
      if (els.some((e) => !e)) continue;
      const trs = els.map((e) => e.closest && e.closest("tr"));
      if (trs.some((t) => !t) || new Set(trs).size !== trs.length) continue;
      const cellsOf = (tr) => [...tr.children].map((td) => (td.querySelector("a, button, input, select, textarea")
        ? null : String(td.textContent || "").replace(/\s+/g, " ").trim()));
      const cells = trs.map(cellsOf);
      const width = Math.max(...cells.map((c) => c.length));
      let col = -1;
      for (let c = 0; c < width && col < 0; c++) {
        const vals = cells.map((row) => row[c]);
        if (vals.every((v) => v && v.length <= 60 && /[a-z]/i.test(v))
            && new Set(vals.map((v) => v.toLowerCase())).size === vals.length) col = c;
      }
      if (col < 0) continue;
      rows.forEach((r, i) => {
        const name = cells[i][col];
        r.label = `${r.label} (${name})`;
        r.section = name;
        r._sig = `${r._sig}|row:${name}`;
      });
    }
    // Narrowly. Named controls that act in place only - a link leading
    // somewhere is already told apart by where it goes, and renaming the
    // menu's "National Hydrologic Discussion" after the page banner would
    // have stopped the request naming it from matching it. And each heading
    // must belong to that control alone: a section holding two of them is
    // not what tells them apart.
    for (const rows of bySig0.values()) {
      if (rows.length < 2 || rows.length > 8) continue;
      if (!String(rows[0].label || "").trim()) continue;
      if (rows.some((r) => r.goesTo && !/^#|^javascript:/i.test(String(r.goesTo)))) continue;
      const els = rows.map((r) => { try { return deepQuery(r.selector); } catch (e) { return null; } });
      if (els.some((e) => !e)) continue;
      const found = els.map((e) => sectionHeadingOf(e, els));
      const heads = found.map((x) => x.text);
      if (heads.some((h) => !h) || new Set(heads.map((h) => h.toLowerCase())).size !== rows.length) continue;
      rows.forEach((r, i) => {
        r.label = `${r.label} (${heads[i]})`;
        r.section = heads[i];
        r._sig = `${r._sig}|${heads[i]}`;
      });
    }
    /* Identical controls told apart by the panel each sits in alone.
     *
     * NOHRSC shows nine maps side by side, each in its own cell headed by
     * its name - "Snow Water Equivalent", "Snow Melt" - with "Animate:
     * Season --- Two weeks --- One Day" under it. Folded, the agent saw one
     * "Two weeks" and no way to say whose. Each member's own container is
     * the largest one holding no other member of the group, and its caption
     * is the text that opens it, before any control. Only where every
     * member has one and no two are the same: a control that opens its own
     * container, or captions that repeat, leave the group as it was.
     */
    const bySig1 = new Map();
    for (const r of all) {
      if (!bySig1.has(r._sig)) bySig1.set(r._sig, []);
      bySig1.get(r._sig).push(r);
    }
    for (const rows of bySig1.values()) {
      // Three or more. A pair is most often one control printed twice - a
      // header's and a footer's, a desktop's and a phone's - and on
      // droughtmonitor splitting its two Previous Maps by panel left the
      // plain "click previous map" scoring below Change Maps.
      if (rows.length < 3 || rows.length > 60 || rows.some((r) => r.section)) continue;
      if (!String(rows[0].label || "").trim()) continue;
      const els = rows.map((r) => { try { return deepQuery(r.selector); } catch (e) { return null; } });
      if (els.some((e) => !e) || new Set(els).size !== els.length) continue;
      const captions = els.map((e) => {
        let own = e;
        while (own.parentElement && own.parentElement !== document.body
          && !els.some((o) => o !== e && own.parentElement.contains(o))) own = own.parentElement;
        if (own === e) return "";
        const walker = document.createTreeWalker(own, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        let text = "";
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          if (n.nodeType === 1) {
            if (n.matches("a, button, input, select, textarea, [role=button], [role=link], [role=tab]")) break;
            if (/^(?:SCRIPT|STYLE|NOSCRIPT)$/.test(n.tagName)) { text += " "; continue; }
            continue;
          }
          if (n.parentElement && n.parentElement.closest("script, style, noscript")) continue;
          text += ` ${n.nodeValue}`;
        }
        // Trailing rules and separators off, walked back a character at a
        // time. Written as a nested regex it backtracked exponentially: an
        // old page's "Flow ------------------------------ cfs" hung the tab.
        const trimTail = (s, chars) => { let i = s.length; while (i > 0 && chars.includes(s[i - 1])) i--; return s.slice(0, i).trim(); };
        let t = trimTail(text.replace(/\s+/g, " ").trim(), " -\u2013\u2014|\u00b7");
        // The word that introduces the controls is not the panel's name:
        // "Snow Melt Animate:" is the Snow Melt panel.
        const lead = t.match(/^(.*?[a-z0-9)])\s+[A-Za-z]\w{0,15}:$/i);
        if (lead) t = lead[1].trim();
        t = trimTail(t, " -\u2013\u2014|:\u00b7");
        return t.length >= 2 && t.length <= 60 && /[a-z]/i.test(t) ? t : "";
      });
      if (captions.some((c) => !c)) continue;
      if (new Set(captions.map((c) => c.toLowerCase())).size !== rows.length) continue;
      const own = String(rows[0].label || "").trim().toLowerCase();
      if (captions.some((c) => c.toLowerCase() === own)) continue;
      rows.forEach((r, i) => {
        r.label = `${r.label} (${captions[i]})`;
        r.section = captions[i];
        r._sig = `${r._sig}|own:${captions[i]}`;
      });
    }
    const bySig = new Map();
    for (const r of all) {
      if (!bySig.has(r._sig)) bySig.set(r._sig, []);
      bySig.get(r._sig).push(r);
    }
    const groups = [...bySig.values()].map((rows) => {
      // A site-wide search's button does not stand for its namesakes: ECHO's
      // header Search and its form's Search fold together, and "click
      // search" means the form's.
      let r = rows.length > 1 && rows[0].inSiteSearch ? (rows.find((x) => !x.inSiteSearch) || rows[0]) : rows[0];
      // A typeahead's hint is a read-only copy laid over the real box, and
      // comes first: the Sea Level Rise Viewer's Location Search folded to
      // the copy, and a search that will not type into a read-only box
      // found no search box at all.
      if (r.readOnly && rows.some((x) => !x.readOnly)) r = rows.find((x) => !x.readOnly);
      const { _sig, ...rest } = r;
      const group = { ...rest, count: rows.length };
      // The other rows' selectors, in page order. Folding twenty "View
      // monitoring location" links into one pattern kept only the first
      // one's selector, so "the second location" and "the last one" had
      // nothing to point at - the nineteen others were thrown away at the
      // fold. The model never sees these (the prompt prints labels), so
      // they cost it nothing; they are here for an ordinal in a request.
      if (rows.length > 1) group.members = rows.slice(0, 100).map((x) => x.selector);
      // And what each is called, where the names differ: USAspending's FY
      // 2027 ... FY 2008 buttons fold into one "FY 2027", and "only show
      // fiscal year 2025" had nothing named FY 2025 to choose.
      if (rows.length > 1 && new Set(rows.map((x) => x.label)).size > 1) group.memberLabels = rows.slice(0, 100).map((x) => x.label);
      return group;
    });

    return { url: location.href, controlCount: all.length, patternCount: groups.length, controls: groups };
  }

  // duck-typed map-instance hunt, same signatures as map-probe.js
  // The map instance mapInfo last found, for the functions that drive it.
  let lastMapInstance = null;
  function mapInfo() {
    const domHints = {
      "Leaflet": ".leaflet-container",
      "Mapbox GL": ".mapboxgl-canvas",
      "MapLibre GL": ".maplibregl-canvas",
      "OpenLayers": ".ol-viewport",
      "Esri ArcGIS": "[class*='esri-']",
      "Google Maps": ".gm-style",
    };
    const libraries = Object.keys(domHints).filter((name) => deepQueryAll(domHints[name]).length > 0);
    const domMarkers = deepQueryAll(".leaflet-marker-icon, .leaflet-interactive").length;

    const instanceSigns = [
      { lib: "Leaflet", keys: ["getCenter", "getZoom", "eachLayer", "setView"] },
      { lib: "Mapbox/MapLibre GL", keys: ["getCenter", "getZoom", "queryRenderedFeatures", "getStyle"] },
      { lib: "OpenLayers", keys: ["getView", "getLayers", "forEachFeatureAtPixel", "renderSync"] },
      { lib: "Esri MapView/SceneView", keys: ["hitTest", "goTo", "toScreen", "toMap"] },
      { lib: "Google Maps", keys: ["getBounds", "panTo", "setZoom", "getDiv"] },
    ];
    const looksLike = (obj, keys) => {
      try { return obj && typeof obj === "object" && keys.every((k) => typeof obj[k] === "function"); }
      catch (e) { return false; }
    };
    let instanceFoundFor = null;
    let instanceFound = null;
    let scanned = 0;
    const seen = new Set();
    const scan = (obj, depth) => {
      if (instanceFoundFor || scanned++ > 80000 || depth > 6 || obj == null) return;
      if (typeof obj !== "object" && typeof obj !== "function") return;
      if (seen.has(obj)) return;
      seen.add(obj);
      for (const sig of instanceSigns) {
        if (looksLike(obj, sig.keys)) { instanceFoundFor = sig.lib; instanceFound = obj; return; }
      }
      if (obj instanceof Node || (depth > 0 && obj instanceof Window)) return;
      let keys = [];
      try { keys = Object.getOwnPropertyNames(obj); } catch (e) { return; }
      // A getter on a prototype is for its instances: read on the prototype,
      // the promise-valued ones (WritableStreamDefaultWriter.closed...)
      // return a rejection the page's console shows as uncaught.
      let proto = false;
      try { proto = Object.prototype.hasOwnProperty.call(obj, "constructor") && typeof obj.constructor === "function" && obj.constructor.prototype === obj; } catch (e) { /* treat as an instance */ }
      for (const k of keys) {
        if (["self", "window", "top", "parent", "frames", "globalThis"].includes(k)) continue;
        if (proto) {
          let d;
          try { d = Object.getOwnPropertyDescriptor(obj, k); } catch (e) { continue; }
          if (!d || d.get) continue;
        }
        let v;
        try { v = obj[k]; } catch (e) { continue; }
        scan(v, depth + 1);
      }
    };
    scan(window, 0);

    // Kept here, not returned: the result crosses the bridge, and a map
    // object cannot.
    lastMapInstance = instanceFound;
    return { libraries, domMarkerCount: domMarkers, jsInstanceReachable: instanceFoundFor,
      driveable: domMarkers > 0 ? "dom" : instanceFoundFor ? "js-api" : libraries.length ? "no" : "no-map-found" };
  }

  /* ============================================================================
   * Feed capture - the data behind a chart that cannot be read.
   *
   * readPage() can read an SVG chart's labels, but a canvas chart is painted
   * pixels with nothing to extract, and the same is true of every canvas map
   * (see mapInfo). The data is not absent though - the page fetched it, drew
   * it, and threw the elements away. Intercepting fetch and XMLHttpRequest
   * catches it on the way in.
   *
   * The interceptor itself lives in page/feed-capture.js and runs at
   * document_start, because a chart requests its series during page load: an
   * interceptor installed when someone asks a question arrives too late to
   * see it. These two functions only read what it collected.
   *
   * Responses are cloned, capped, and only kept for data-looking URLs -
   * recording every image and analytics beacon would be noise, and holding
   * whole response bodies for a long-lived page would be a memory leak.
   * ========================================================================== */
  // Everything captured so far. `parsed` is the decoded JSON where the body
  // was JSON, since that is the part worth reading.
  function capturedFeeds({ includeBodies = false } = {}) {
    const store = window.__wcFeedCapture;
    if (!store) {
      return { installed: false, count: 0, feeds: [],
        note: "feed capture is not installed on this page - enable the site and reload it" };
    }
    const feeds = store.feeds.map((f) => {
      let parsed = null;
      if (f.body && !f.truncated && /json/i.test(f.contentType || "")) {
        try { parsed = JSON.parse(f.body); } catch (e) { parsed = null; }
      }
      const out = { url: f.url, method: f.method, status: f.status, at: f.at, bytes: f.bytes, truncated: f.truncated };
      if (includeBodies) out.body = f.body;
      if (parsed) out.keys = Array.isArray(parsed) ? [`array[${parsed.length}]`] : Object.keys(parsed).slice(0, 12);
      return out;
    });
    return {
      installed: true, installedAt: store.installedAt, count: feeds.length, feeds,
      note: feeds.length ? undefined
        : "capture is installed but this page has requested nothing since - reload the page to catch the data it loads at startup",
    };
  }

  /* ==========================================================================
   * capturedSeries() - the numbers behind a chart, from the page's own data.
   *
   * A chart is a picture of a series the page already downloaded. Reading
   * the picture is guesswork; reading the request behind it is not. Asked
   * for the humidity on a page plotting humidity, this extension answered
   * from a weather station eleven miles away, because readPage() sees
   * tables and labelled text and a canvas is neither.
   *
   * So: walk the captured JSON, find arrays of numbers, and name them by
   * where they were found. A field called humidity inside an array of
   * readings is a humidity series whatever the site calls its endpoint,
   * which is the only way this works on a site nobody has looked at.
   * ========================================================================== */
  const NUMERIC_KEY = /^(value|val|v|y|reading|amount|measurement|data)$/i;
  // Beside each number, what it was measured at, in, and how far to trust it.
  // USGS sends every reading as {"time", "value": "2.84", "unit_of_measure":
  // "ft", "approval_status": "Provisional"} - the number in quotes, which the
  // walk below skipped entirely, and the three fields that answer "when was
  // it taken", "in what" and "is it provisional" thrown away beside it.
  const TIME_KEY = /^(time|date_?time|datetime|date|timestamp|ts|t|valid_?time|obs(ervation)?_?time|period|start|time_?stamp)$/i;
  const UNIT_KEY = /^(unit|units|uom|unit_?of_?measure(ment)?|unit_?code|unitcode)$/i;
  const STATUS_KEY = /^(approval_?status|status|qualifiers?|quality(_?code)?|qc|flags?)$/i;
  // Numbers that are not measurements: identifiers, coordinates, the parts
  // of a date, paging.
  // Anything ending in "id" included: USGS flowlines number every river
  // segment as nhdplus_comid, and 239 of those read as a series of readings.
  const NOT_MEASURED = /(id|ids|(^|_)(lat|lon|lng|latitude|longitude|x|code|year|month|day|hour|minute|zoom|index|count|page|limit|offset|number_?returned|number_?matched|epoch|srid|level|resolution|scale))$/i;
  // Requests that configure a map rather than carry data: tile pyramids,
  // styles, sprites. A basemap's 24 zoom levels are numbers, not readings.
  const MAP_PLUMBING = /MapServer\/?(\?|$)|\/tile(s)?\/|tilejson|\/style(s)?[\/.]|vector_styles|sprite|\/fonts?\//i;
  // What a unit usually measures, so a series that names nothing but "ft"
  // can still be recognised as the gage height the page is plotting.
  const UNIT_QUANTITY = [
    [/^(ft|feet|m|meters?)$/i, "height or level"],
    [/^(ft3\/s|cfs|ft\^3\/s|m3\/s|cms)$/i, "discharge (flow)"],
    [/^(deg ?c|degc|°c|deg ?f|degf|°f|wmounit:degc|wmounit:degf)$/i, "temperature"],
    [/^(fnu|ntu)$/i, "turbidity"],
    [/^(us\/cm|µs\/cm|uS\/cm @25c)$/i, "specific conductance"],
    [/^(mg\/l|mg\/L)$/i, "concentration"],
    [/^(in|inches|mm)$/i, "precipitation or depth"],
    [/^(%|percent|wmounit:percent)$/i, "percent"],
    [/^(std units|ph)$/i, "pH"],
  ];

  const asNumber = (v) => {
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "string" && /^\s*-?\d+(\.\d+)?([eE][-+]?\d+)?\s*$/.test(v)) return Number(v);
    return null;
  };
  const asTime = (v) => {
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(v)) return null;
    // An ISO interval ("2026-10-09T12:00:00+00:00/PT1H", api.weather.gov)
    // starts where it starts.
    const t = Date.parse(v.split("/")[0]);
    return Number.isFinite(t) ? t : null;
  };
  // A row's moment, from a time field or from year/month/day/time_of_day,
  // which is how USGS field measurements carry theirs.
  const timeOf = (row, key) => {
    if (key) return asTime(row[key]);
    if (row.year && row.month && row.day) {
      const p = (n) => String(n).padStart(2, "0");
      const tod = typeof row.time_of_day === "string" ? row.time_of_day : "00:00:00+00:00";
      return asTime(`${row.year}-${p(row.month)}-${p(row.day)}T${tod}`);
    }
    return null;
  };
  const sameString = (rows, key) => {
    const vals = rows.map((r) => r[key]).filter((v) => typeof v === "string" && v.trim());
    return vals.length && vals.every((v) => v === vals[0]) ? vals[0] : null;
  };

  // The endpoint, named by the last part of its path that says anything:
  // ".../collections/continuous/items" is "continuous", not "items".
  const feedName = (url) => {
    try {
      // Skipping identifiers too: ".../flood-stage/01646500/" is about flood
      // stages, whichever site it is for.
      const parts = new URL(url).pathname.split("/").filter(Boolean)
        .filter((p) => !/^(items|v\d+|api|json|data|index\.json)$/i.test(p))
        .filter((p) => !/^(USGS-)?[\d-]{4,}$/i.test(p));
      return (parts.pop() || "feed").replace(/\.(json|geojson|csv)$/i, "");
    } catch (e) { return "feed"; }
  };

  function capturedSeries({ limit = 24 } = {}) {
    const store = window.__wcFeedCapture;
    if (!store) return { installed: false, series: [], note: "feed capture is not installed on this page" };

    const series = [];
    // One series from rows of objects: the numbers under `key`, each with
    // its time where the rows carry one.
    const fromRows = (rows, key, path, ctx) => {
      const timeKey = Object.keys(rows[0] || {}).find((k) => TIME_KEY.test(k) && asTime(rows[0][k]) !== null) || null;
      const points = [];
      for (const r of rows) {
        const raw = r[key] && typeof r[key] === "object" ? r[key].value : r[key];
        const v = asNumber(raw);
        if (v === null) continue;
        points.push({ v, t: timeOf(r, timeKey) });
      }
      // Mostly numbers, or it is a label column that happens to hold a few.
      if (points.length < 3 || points.length < rows.length * 0.6) return;
      const cell = rows.find((r) => r[key] && typeof r[key] === "object");
      const unitKey = Object.keys(rows[0] || {}).find((k) => UNIT_KEY.test(k));
      const unit = (unitKey && sameString(rows, unitKey))
        || (cell && (cell[key].unitCode || cell[key].uom || cell[key].unit)) || ctx.unit || null;
      const statusKey = Object.keys(rows[rows.length - 1] || {}).find((k) => STATUS_KEY.test(k)
        && typeof rows[rows.length - 1][k] === "string");
      add(NUMERIC_KEY.test(key) && path ? path : (path ? `${path}.${key}` : key), points,
        { unit, status: statusKey ? rows[rows.length - 1][statusKey] : null, sample: rows[0][key] });
    };
    const add = (name, points, { unit = null, status = null, sample } = {}) => {
      if (points.length < 3 || series.length >= limit) return;
      // In time order where there are times: a feed listed newest-first
      // otherwise makes its oldest reading look like the latest.
      const timed = points.every((p) => p.t !== null);
      if (timed) points = points.slice().sort((a, b) => a.t - b.t);
      const nums = points.map((p) => p.v);
      let lo = 0, hi = 0;
      for (let i = 1; i < points.length; i++) {
        if (points[i].v < points[lo].v) lo = i;
        if (points[i].v > points[hi].v) hi = i;
      }
      const iso = (t) => (t === null ? null : new Date(t).toISOString());
      const round = (n) => Number(n.toFixed(4));
      // USGS writes turbidity's unit "_FNU"; the underscore names nothing.
      const cleanUnit = unit ? String(unit).replace(/^wmoUnit:/i, "").replace(/^[_\s]+/, "") : null;
      const quantity = cleanUnit ? (UNIT_QUANTITY.find(([re]) => re.test(cleanUnit)) || [])[1] || null : null;
      series.push({
        name: String(name).slice(0, 60),
        count: nums.length,
        first: nums[0], last: nums[nums.length - 1],
        min: points[lo].v, max: points[hi].v,
        mean: Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(3)),
        change: round(nums[nums.length - 1] - nums[0]),
        unit: cleanUnit, quantity, status: status || null,
        firstAt: timed ? iso(points[0].t) : null,
        lastAt: timed ? iso(points[points.length - 1].t) : null,
        minAt: timed ? iso(points[lo].t) : null,
        maxAt: timed ? iso(points[hi].t) : null,
        values: nums.slice(0, 500),
        sample: sample === undefined ? undefined : String(sample).slice(0, 40),
      });
    };

    const walk = (node, path, depth, ctx) => {
      if (!node || depth > 6 || series.length >= limit) return;
      if (Array.isArray(node)) {
        if (node.length >= 3 && node.every((x) => asNumber(x) !== null)) {
          add(path || "values", node.map((x) => ({ v: asNumber(x), t: null })), { unit: ctx.unit });
          return;
        }
        // GeoJSON: the readings are the features' properties.
        let objects = node.filter((x) => x && typeof x === "object" && !Array.isArray(x));
        if (objects.length >= 3 && objects.every((o) => o.type === "Feature" && o.properties)) {
          objects = objects.map((o) => o.properties);
        }
        if (objects.length >= 3) {
          const keys = new Set();
          for (const o of objects.slice(0, 50)) for (const k of Object.keys(o)) keys.add(k);
          for (const k of keys) {
            if (TIME_KEY.test(k) || UNIT_KEY.test(k) || NOT_MEASURED.test(k)) continue;
            fromRows(objects, k, path, ctx);
          }
          return;
        }
        for (let i = 0; i < Math.min(node.length, 8); i++) walk(node[i], path, depth + 1, ctx);
        return;
      }
      if (typeof node === "object") {
        // A unit stated once for the series under it: api.weather.gov's
        // {"uom": "wmoUnit:degC", "values": [...]}.
        const unitHere = Object.keys(node).find((k) => UNIT_KEY.test(k) && typeof node[k] === "string");
        const here = unitHere ? { ...ctx, unit: node[unitHere] } : ctx;
        for (const [k, v] of Object.entries(node)) {
          if (k === "geometry" || k === "links") continue;
          walk(v, path ? `${path}.${k}` : k, depth + 1, here);
        }
      }
    };

    for (const f of store.feeds) {
      if (!f.body || f.truncated || !/json/i.test(f.contentType || "")) continue;
      if (MAP_PLUMBING.test(f.url)) continue;
      let parsed;
      try { parsed = JSON.parse(f.body); } catch (e) { continue; }
      const before = series.length;
      walk(parsed, "", 0, {});
      const from = feedName(f.url);
      for (const sr of series.slice(before)) { sr.from = from; sr.at = f.at; }
    }
    return { installed: true, count: series.length, series };
  }

  /* capturedFacts() - the small answers a page fetched alongside its data.
   *
   * Not every number the page holds is a series. The USGS page fetches a
   * 234-byte flood-stage response - action at 5 ft, minor 10, moderate 12,
   * major 14 - and those four numbers are what "how close is it to flooding"
   * is asking about. Small JSON responses are flattened to their leaves.
   */
  const FACT_SKIP = /^(links?|href|url|uri|geometry|coordinates|bbox|crs|type|id|@context|@id|timeStamp|numberReturned|numberMatched|features|sprites?|glyphs|layers|sources|metadata|style)$/i;
  function capturedFacts({ maxBytes = 8000, limit = 60 } = {}) {
    const store = window.__wcFeedCapture;
    if (!store) return { installed: false, facts: [] };
    const facts = [];
    for (const f of store.feeds) {
      if (!f.body || f.truncated || f.body.length > maxBytes || !/json/i.test(f.contentType || "")) continue;
      if (MAP_PLUMBING.test(f.url)) continue;
      let parsed;
      try { parsed = JSON.parse(f.body); } catch (e) { continue; }
      const from = feedName(f.url);
      const leaves = [];
      const walk = (node, path, depth) => {
        if (node === null || node === undefined || depth > 5 || leaves.length > 40) return;
        if (Array.isArray(node)) {
          // A list of rows is a series, not a fact; a short list is spelled out.
          if (node.length > 4) return;
          node.forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1));
          return;
        }
        if (typeof node === "object") {
          for (const [k, v] of Object.entries(node)) {
            if (FACT_SKIP.test(k)) continue;
            walk(v, path ? `${path}.${k}` : k, depth + 1);
          }
          return;
        }
        if (typeof node === "string" && (node.length > 80 || /^https?:/i.test(node))) return;
        leaves.push({ path, value: node });
      };
      walk(parsed, "", 0);
      if (!leaves.length || leaves.length > 40) continue;
      for (const l of leaves) {
        if (facts.length >= limit) break;
        facts.push({ from, path: l.path, value: l.value });
      }
    }
    return { installed: true, count: facts.length, facts };
  }

  // One captured response in full, by URL substring - for actually reading
  // the series behind a chart rather than just listing what was fetched.
  function capturedFeed(match) {
    const store = window.__wcFeedCapture;
    if (!store) return { found: false, note: "feed capture is not installed on this page" };
    const needle = String(match || "").toLowerCase();
    const hit = [...store.feeds].reverse().find((f) => f.url.toLowerCase().includes(needle));
    if (!hit) return { found: false, note: `nothing captured whose URL contains "${match}"` };
    let parsed = null;
    try { parsed = JSON.parse(hit.body); } catch (e) { /* not JSON, body stands */ }
    return { found: true, url: hit.url, status: hit.status, at: hit.at, truncated: hit.truncated, parsed, body: parsed ? undefined : hit.body };
  }

  /* ============================================================================
   * readPage() - the data on the page, as opposed to inventory()'s controls.
   *
   * inventory() answers "what can I click here"; this answers "what does this
   * page say". Both read the live DOM at the moment they're called - nothing
   * is cached or precomputed.
   *
   * Four kinds of thing are worth extracting, in descending order of how
   * reliably they carry meaning:
   *   tables      - already structured, so they survive extraction intact
   *   pairs       - a label next to a value (dl/dt/dd, th+td, .label/.value)
   *   readouts    - a number with a unit sitting in its own element
   *   chartText   - SVG text and aria-labels, which is the only part of a
   *                 chart that exists as readable DOM
   *
   * A canvas chart yields nothing here, by construction: it is painted
   * pixels with no elements to read. That is a real limit, not an oversight
   * - see mapInfo() for the same problem with maps. The honest fix for those
   * is the data the page itself fetched, not the picture it drew.
   * ========================================================================== */

  // "12.4 ft", "-3.2 °C", "1,234 cfs", "45%"
  const NUMBER_UNIT = /(-?[\d,]+\.?\d*)\s*(°?[a-zA-Z%/]{1,12}\b)?/;

  const textOf = (el) => (el.textContent || "").replace(/\s+/g, " ").trim();

  /* The same text, with the gaps the markup implies.
   *
   * textContent runs adjacent elements straight together, so a readout built
   * as <span>3.12 ft</span><span>Provisional</span><span>Sep 25, 2026</span>
   * came back "3.12 ftProvisionalSep 25, 202611:50:00 AM EDT" - which is not
   * only ugly, it is unreadable: nothing downstream can tell where the value
   * ends and the timestamp begins, and a 3B asked to explain it has to guess.
   * An element boundary is a word boundary, so this joins across one.
   *
   * Deliberately separate from textOf rather than a change to it. textOf
   * supplies control labels, and every exact-name match in this extension
   * compares against those - inventing a space inside one would move the
   * matching layer underneath the benchmarks that pin it. Only the reading
   * path uses this.
   */
  const readableTextOf = (el) => {
    if (!el) return "";
    const parts = [];
    const walk = (node) => {
      for (const child of node.childNodes || []) {
        if (child.nodeType === 3) parts.push(String(child.nodeValue || ""));
        else if (child.nodeType === 1) {
          const tag = (child.tagName || "").toLowerCase();
          if (tag === "script" || tag === "style" || tag === "noscript") continue;
          // An inline tag inside a word is still one word: NCEI writes
          // "Sep<span>tember</span> 2026", read as "Sep tember 2026".
          // Only a fragment with no space of its own: a hidden "as of
          // 2026-10-20" after "Abilene" is still another word.
          const gap = INLINE_TAG.test(tag) && /^[a-z]+$/.test(String(child.textContent || "")) ? "\u0001" : " ";
          parts.push(gap);
          walk(child);
          parts.push(gap);
        }
      }
    };
    walk(el);
    return parts.join("").replace(/([A-Za-z])\u0001+(?=[a-z])/g, "$1").replace(/\u0001/g, " ").replace(/\s+/g, " ").trim();
  };
  const INLINE_TAG = /^(?:span|a|b|i|em|strong|small|abbr|u|s|mark|sub|sup|font|time|data)$/;

  /* Readable is not the same question as clickable.
   *
   * isVisible asks for a layout box, which is exactly right before pressing
   * something and wrong before reading it: a table inside a collapsed
   * accordion or an inactive tab has no box and has all of its data. Asked
   * to explain a page, this skipped those outright - so the values somebody
   * could see one click away were not merely unmentioned, they were never
   * read. What is excluded here is only what is genuinely not content:
   * display:none, visibility:hidden, hidden, aria-hidden.
   */
  const readableIn = (el) => {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.hasAttribute && (n.hasAttribute("hidden") || n.getAttribute("aria-hidden") === "true")) return false;
      try {
        const st = getComputedStyle(n);
        if (st && (st.display === "none" || st.visibility === "hidden")) return false;
      } catch (e) { /* detached or styleless: judged on its attributes alone */ }
    }
    return true;
  };

  /* Tables that are not <table>.
   *
   * Plenty of federal pages lay their data out as divs - a role="table" with
   * role="row" inside, or a CSS grid - and to this it was not a table at
   * all, so "explain this data" got the page's prose and none of its
   * numbers. Read by the roles the page itself declares, which is the page
   * saying outright that this is tabular.
   */
  // A grid that draws its header as a table of its own above the body -
  // Kendo, and others that freeze the header row: the nearest table before
  // it, within a few levels, holding a last row of the same width.
  function headerTableAbove(el, width) {
    for (let anc = el.parentElement, d = 0; anc && d < 4; anc = anc.parentElement, d++) {
      const before = [...anc.querySelectorAll("table")].filter((t) => t !== el && !t.contains(el) && !el.contains(t)
        && (t.compareDocumentPosition(el) & 4));
      const h = before.reverse().find((t) => t.rows.length >= 1 && t.rows.length <= 2 && t.rows[t.rows.length - 1].cells.length === width);
      if (h) return [...h.rows[h.rows.length - 1].cells].map((c) => readableTextOf(c).slice(0, 60));
    }
    return null;
  }
  function readAriaTables(limit = 4) {
    const out = [];
    const grids = deepQueryAll('[role="table"], [role="grid"], [role="treegrid"]');
    for (const grid of grids.slice(0, limit)) {
      if (!readableIn(grid)) continue;
      const rowEls = [...grid.querySelectorAll('[role="row"]')].slice(0, 25);
      if (rowEls.length < 2) continue;
      const cellsOf = (r) => [...r.querySelectorAll('[role="cell"], [role="gridcell"], [role="columnheader"], [role="rowheader"]')]
        .map((c) => readableTextOf(c).slice(0, 60));
      const first = cellsOf(rowEls[0]);
      const headed = [...rowEls[0].querySelectorAll('[role="columnheader"]')].length > 0;
      const rows = rowEls.map(cellsOf).filter((r) => r.length);
      if (!rows.length) continue;
      // A grid whose header cells are plain <th> with no role - Kendo draws
      // them in a table of their own above the body. A row of them as wide
      // as the data rows names the columns.
      let columns = headed && first.length ? first : null;
      if (!columns) {
        const width = rows[0].length;
        const headRow = [...grid.querySelectorAll("tr")].find((tr) => tr.cells.length === width && tr.cells.length > 1
          && [...tr.cells].every((c) => c.tagName === "TH"));
        if (headRow) columns = [...headRow.cells].map((c) => readableTextOf(c).slice(0, 60));
        else if (width > 1) columns = headerTableAbove(grid, width);
      }
      out.push({
        caption: null,
        columns,
        rows: headed ? rows.slice(1) : rows,
        totalRows: rowEls.length,
      });
    }
    return out;
  }

  function readTables(limit = 6) {
    const out = [];
    for (const table of deepQueryAll("table").slice(0, limit)) {
      if (!readableIn(table)) continue;
      const rows = [...table.rows].slice(0, 25);
      if (rows.length < 2) continue;
      const cells = (r) => [...r.cells].map((c) => readableTextOf(c).slice(0, 60));

      // Requiring <th> was too strict: plenty of real tables mark up their
      // header row with <td>, and without column names a lookup has nothing
      // to match a day against - every day then reads the same cell, which
      // looks like a correct answer to the wrong question. So fall back to
      // shape: a first row that is mostly words, above rows that are mostly
      // numbers, is a header whatever tag it uses.
      const isNumeric = (t) => /^[^a-zA-Z]*-?[\d,.]+[^a-zA-Z]*$/.test(t) && /\d/.test(t);
      const firstRow = rows[0].cells.length ? cells(rows[0]) : [];
      const taggedHeader = [...rows[0].cells].some((c) => c.tagName === "TH");
      const bodyRows = rows.slice(1);
      const bodyHasNumbers = bodyRows.some((r) => cells(r).slice(1).some(isNumeric));
      const firstRowIsWords = firstRow.length > 1 && firstRow.slice(1).filter(Boolean).every((t) => !isNumeric(t));
      let header = firstRow.length && (taggedHeader || (firstRowIsWords && bodyHasNumbers))
        ? firstRow : null;
      // A grid that draws its header as a table of its own above the body -
      // Kendo, and others that freeze the header row. The body alone has no
      // column names, so no cell could be found by its column. The nearest
      // table before it holding one row of the same width is its header.
      let splitHeader = false;
      if (!header && rows[0].cells.length > 1) {
        header = headerTableAbove(table, rows[0].cells.length);
        splitHeader = !!header;
      }
      out.push({
        caption: table.caption ? textOf(table.caption).slice(0, 80) : null,
        columns: header,
        rows: (header && !splitHeader ? rows.slice(1) : rows).map(cells),
        totalRows: table.rows.length,
      });
    }
    return out;
  }

  function readPairs(limit = 40) {
    const pairs = [];
    // definition lists
    // On screen only. Google Maps keeps its keyboard-shortcut table in a
    // closed dialog on every page, and "read this page" on a radar viewer
    // came back as "←: Move left, →: Move right" and nothing of the page.
    for (const dl of deepQueryAll("dl")) {
      if (!isVisible(dl)) continue;
      const kids = [...dl.children];
      for (let i = 0; i < kids.length - 1; i++) {
        if (kids[i].tagName === "DT" && kids[i + 1].tagName === "DD") {
          pairs.push({ label: readableTextOf(kids[i]).slice(0, 60), value: readableTextOf(kids[i + 1]).slice(0, 60) });
        }
      }
    }
    // two-cell rows, the usual shape of a "current conditions" table
    for (const tr of deepQueryAll("tr")) {
      if (!isVisible(tr)) continue;
      if (tr.cells && tr.cells.length === 2) {
        const label = readableTextOf(tr.cells[0]), value = readableTextOf(tr.cells[1]);
        if (label && value && label.length < 60) pairs.push({ label: label.slice(0, 60), value: value.slice(0, 60) });
      }
    }
    return pairs.slice(0, limit);
  }

  function readReadouts(limit = 40) {
    const out = [];
    const seen = new Set();
    for (const el of deepQueryAll("[class*=value], [class*=reading], [class*=stat], [class*=metric], [data-value], output")) {
      if (!readableIn(el)) continue;
      const text = readableTextOf(el);
      // A little longer than it was. Putting the spaces back makes these
      // read properly and also makes them longer, and the cap was cutting
      // off the readings it exists to collect.
      if (!text || text.length > 60 || !/\d/.test(text)) continue;
      const key = text + "|" + (el.className || "");
      if (seen.has(key)) continue;
      seen.add(key);
      const m = text.match(NUMBER_UNIT);
      out.push({
        text,
        value: m ? Number(m[1].replace(/,/g, "")) : null,
        unit: m && m[2] ? m[2] : null,
        // Its own text is not a label for itself. rawLabelOf falls back to
        // the element's own contents, so a readout came back labelled with
        // a run-together copy of the value it was already reporting -
        // printed as "Latest value7.45 ftProvisional: Latest value 7.45 ft
        // Provisional", which is noise twice over.
        label: (() => {
          const said = (el.getAttribute("aria-label") || rawLabelOf(el) || "").replace(/\s+/g, " ").trim();
          if (!said) return null;
          const bare = (t) => String(t).toLowerCase().replace(/[^a-z0-9]/g, "");
          return bare(said) === bare(text) ? null : said.slice(0, 60);
        })(),
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  // The readable part of a chart. SVG charts label their axes and often
  // their points; canvas charts have none of this, which is the difference
  // between a chart this can read and one it cannot.
  function readChartText(limit = 60) {
    const svgs = deepQueryAll("svg").filter(readableIn);
    const labelled = [];
    for (const svg of svgs.slice(0, 4)) {
      const texts = [...svg.querySelectorAll("text")].map(textOf).filter(Boolean);
      const aria = [...svg.querySelectorAll("[aria-label]")]
        .map((e) => e.getAttribute("aria-label")).filter((a) => a && /\d/.test(a));
      const titles = [...svg.querySelectorAll("title")].map(textOf).filter(Boolean);
      if (texts.length || aria.length || titles.length) {
        labelled.push({
          labels: texts.slice(0, limit),
          points: aria.slice(0, limit),
          titles: titles.slice(0, 12),
        });
      }
    }
    // A chart's legend often sits outside its SVG, as buttons: "what are the
    // four series shown on the chart" was answered from the axis numbers,
    // with Observations, Modeled History, Lower and Higher Emissions in a
    // wrapper beside it.
    const legends = [];
    for (const el of deepQueryAll("[id*=legend], [class*=legend], [id*=Legend], [class*=Legend]")) {
      if (legends.length >= 3 || !readableIn(el) || legends.some((l) => l.el.contains(el))) continue;
      const items = [...el.children].map((k) => textOf(k).replace(/\s+/g, " ").trim()).filter((t) => t && t.length <= 40);
      if (items.length >= 2 && items.length <= 12) legends.push({ el, items });
    }
    return {
      svgCharts: labelled,
      legends: legends.map((l) => l.items),
      canvasCount: deepQueryAll("canvas").filter(isVisible).length,
    };
  }

  // Values written as one run of text - "High: 81°F", "Low 68 °F", "Humidity
   // 52%" - which is how a forecast page states most of what it shows. These
   // are invisible to readPairs(), which needs two elements, and to
   // readReadouts(), which needs a class or attribute to recognise. Without
   // them a page can display a number plainly and still look empty.
  function readLabelledNumbers(limit = 80) {
    const out = [];
    const seen = new Set();
    for (const el of deepQueryAll("p, span, div, li, dd, dt, td, th, strong, b, h3, h4, h5, h6")) {
      if (!readableIn(el)) continue;
      // Leaves only. A wrapper's textContent is its children concatenated,
      // which yields runs like "TodayHigh: 83 °F" alongside the "High: 83 °F"
      // it already contains - duplicated, and uglier to show.
      if (el.children.length > 1) continue;
      const text = readableTextOf(el);
      // Ninety, not seventy. "Latest value3.12 ftProvisionalSep 25, 2026"
      // fitted in seventy only because the spaces were missing; putting
      // them back is what makes it a reading rather than a run of
      // characters, and it must not then be dropped for the length that
      // made it legible.
      if (!text || text.length > 90 || !/\d/.test(text)) continue;
      if (!/[a-zA-Z]/.test(text)) continue; // a bare number says nothing
      if (seen.has(text)) continue;
      seen.add(text);
      const m = text.match(/(-?[\d,]+\.?\d*)\s*(°\s?[CF]|°|%|[a-zA-Z/]{1,8})?/);
      out.push({
        text,
        value: m ? Number(m[1].replace(/,/g, "")) : null,
        unit: m && m[2] ? m[2].replace(/\s+/g, "") : null,
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  /* ============================================================================
   * hoverSeries() - the data a chart only reveals on hover.
   *
   * A chart's numbers frequently exist nowhere in the DOM until a pointer
   * moves over it, at which point the library writes a tooltip. That is true
   * of canvas charts especially, where there is otherwise nothing to read at
   * all. Moving a synthetic pointer across the plot and collecting what
   * appears recovers the series.
   *
   * This is a genuine last resort, not a preferred path. It samples rather
   * than enumerates, so it can miss points between samples; it depends on the
   * library rendering a tooltip into the DOM at all (some draw it into the
   * canvas, where it stays unreadable); and it moves the pointer, which on a
   * map can pan or highlight. Feed capture is better whenever the underlying
   * request was seen, since that is the real series rather than a reading of
   * the picture.
   * ========================================================================== */
  const TOOLTIP_SELECTOR = [
    '[role=tooltip]', '.tooltip', '[class*="tooltip"]', '[class*="Tooltip"]',
    '[class*="popup"]', '[class*="Popup"]', '[class*="hover"]', '[id*="tooltip"]',
  ].join(",");

  const tooltipTexts = () => deepQueryAll(TOOLTIP_SELECTOR)
    .filter((el) => isVisible(el))
    .map((el) => textOf(el))
    .filter((t) => t && t.length < 300);

  async function hoverSeries({ selector, samples = 24, settle = 60 } = {}) {
    const target = selector
      ? deepQuery(selector)
      : deepQueryAll("canvas, svg").filter(isVisible).sort((a, b) => {
          const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
          return (rb.width * rb.height) - (ra.width * ra.height);
        })[0];
    if (!target) return { found: false, note: "no chart or canvas on this page to hover over" };

    const box = target.getBoundingClientRect();
    if (!box.width || !box.height) return { found: false, note: "the chart has no size on screen" };

    const before = new Set(tooltipTexts());
    const seen = new Map(); // text -> the x fraction it first appeared at
    const y = box.top + box.height / 2;

    for (let i = 0; i < samples; i++) {
      const fraction = samples === 1 ? 0.5 : i / (samples - 1);
      const x = box.left + box.width * fraction;
      for (const type of ["pointermove", "mousemove"]) {
        // Both, because libraries listen for one or the other and there is
        // no reliable way to know which.
        target.dispatchEvent(new MouseEvent(type, {
          bubbles: true, cancelable: true, clientX: x, clientY: y, view: window,
        }));
      }
      await wait(settle);
      for (const text of tooltipTexts()) {
        if (before.has(text) || seen.has(text)) continue;
        seen.set(text, Math.round(fraction * 100) / 100);
      }
    }

    // Leave the pointer off the chart so the tooltip does not linger.
    target.dispatchEvent(new MouseEvent("pointerout", { bubbles: true }));
    target.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));

    const points = [...seen.entries()].map(([text, at]) => ({ text, at }));
    return {
      found: points.length > 0,
      element: tagOf(target),
      samples,
      points,
      note: points.length
        ? "read by hovering across the chart - sampled, so points between samples may be missing"
        : "hovering produced no tooltip. The chart may draw its tooltip into the canvas itself, where it cannot be read - try pageFeeds() for the data it fetched instead",
    };
  }

  /* ============================================================================
   * mapFeatures() - the data behind map markers.
   *
   * map-probe established the hard part years of testing keeps confirming: a
   * canvas map has no per-marker DOM, so markers cannot be found, clicked or
   * hovered by selector. Hovering pixels blindly is worse than useless on a
   * map, because a stray pointer pans it.
   *
   * What does sometimes exist is the library's own instance, reachable off
   * window, holding the features it drew. Asking it directly is exact where
   * hovering is guesswork. Leaflet and OpenLayers keep layers of features;
   * Mapbox and MapLibre can be queried for rendered features. When no
   * instance is reachable the honest answer is that the data is pixels, and
   * the request the page made (pageFeeds) is the only way to it.
   * ========================================================================== */
  function mapFeatures({ limit = 60 } = {}) {
    const info = mapInfo();
    const out = [];

    // DOM markers first: when they exist this is exact and cheap.
    // A labelled button counts only inside a map: a page's hamburger menu
    // was offered as "a point on this page's map".
    const domMarkers = deepQueryAll('[class*="marker"], [class*="Marker"], .leaflet-marker-icon, .leaflet-container [role="button"][aria-label], .gm-style [role="button"][aria-label], .mapboxgl-map [role="button"][aria-label], .maplibregl-map [role="button"][aria-label]')
      .filter(isVisible)
      .map((el) => ({
        label: (el.getAttribute("aria-label") || el.getAttribute("title") || textOf(el) || "").slice(0, 120),
        selector: cssPath(el),
      }))
      .filter((m) => m.label);
    if (domMarkers.length) {
      return { source: "dom", libraries: info.libraries, count: domMarkers.length,
        features: domMarkers.slice(0, limit),
        note: "these markers are real elements, so they can also be clicked by selector" };
    }

    // Otherwise the library's own instance, if it is reachable.
    const seen = new Set();
    const collect = (obj, depth) => {
      if (!obj || depth > 5 || out.length >= limit || seen.has(obj)) return;
      if (typeof obj !== "object") return;
      seen.add(obj);

      // Leaflet: eachLayer walks everything added to the map.
      if (typeof obj.eachLayer === "function") {
        try {
          obj.eachLayer((layer) => {
            if (out.length >= limit) return;
            const latlng = typeof layer.getLatLng === "function" ? layer.getLatLng() : null;
            const popup = typeof layer.getPopup === "function" && layer.getPopup();
            const text = popup && typeof popup.getContent === "function" ? popup.getContent() : null;
            if (latlng || text) {
              out.push({
                lat: latlng ? latlng.lat : null, lon: latlng ? latlng.lng : null,
                label: typeof text === "string" ? text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160) : null,
                properties: layer.feature && layer.feature.properties ? layer.feature.properties : undefined,
              });
            }
          });
        } catch (e) { /* not a Leaflet map after all */ }
      }

      // OpenLayers: layers carry sources carrying features.
      if (typeof obj.getLayers === "function") {
        try {
          obj.getLayers().forEach((layer) => {
            const source = typeof layer.getSource === "function" ? layer.getSource() : null;
            if (source && typeof source.getFeatures === "function") {
              for (const f of source.getFeatures()) {
                if (out.length >= limit) break;
                const props = typeof f.getProperties === "function" ? f.getProperties() : {};
                delete props.geometry;
                out.push({ properties: props, label: (props.name || props.title || props.label || "") || null });
              }
            }
          });
        } catch (e) { /* not an OpenLayers map */ }
      }

      // Mapbox / MapLibre: ask for what is currently rendered.
      if (typeof obj.queryRenderedFeatures === "function") {
        try {
          for (const f of obj.queryRenderedFeatures()) {
            if (out.length >= limit) break;
            out.push({ properties: f.properties || {}, label: (f.properties && (f.properties.name || f.properties.title)) || null,
              lat: f.geometry && f.geometry.coordinates ? f.geometry.coordinates[1] : null,
              lon: f.geometry && f.geometry.coordinates ? f.geometry.coordinates[0] : null });
          }
        } catch (e) { /* not queryable right now */ }
      }
    };

    for (const key of Object.keys(window)) {
      if (out.length >= limit) break;
      let value;
      try { value = window[key]; } catch (e) { continue; } // some globals throw on access
      collect(value, 0);
    }

    if (out.length) {
      return { source: "js-instance", libraries: info.libraries, count: out.length, features: out.slice(0, limit),
        note: "read from the map library's own instance, which is exact - hovering pixels would not be" };
    }
    return {
      source: "none", libraries: info.libraries, count: 0, features: [],
      driveable: info.driveable,
      note: info.libraries.length
        ? "this map draws its features to a canvas and exposes no reachable instance, so there is nothing to read from the page - use pageFeeds() for the data it fetched"
        : "no map found on this page",
    };
  }

  /* ============================================================================
   * readUrl() - another page of the same site, without leaving this one.
   *
   * "I am on Idaho and I want Alaska" is a fair thing to ask, and navigating
   * there to answer it would lose the page in front of you. Fetching the
   * other page and running the same extraction over it answers without
   * moving.
   *
   * The limit is real and worth stating: this reads the HTML the server
   * sends. A page that renders its content in JavaScript - which many
   * dashboards do - arrives here nearly empty, and no amount of parsing
   * recovers what was never in the document. For those, the page's own data
   * request (pageFeeds) or the agency API is the way. Same-origin only, since
   * that is what the page is allowed to fetch.
   * ========================================================================== */
  async function readUrl(url) {
    let target;
    try { target = new URL(url, location.href); } catch (e) { throw new Error(`"${url}" is not a URL`); }
    if (target.origin !== location.origin) {
      throw new Error(`can only read pages on ${location.origin} from here - ${target.origin} is a different site`);
    }

    const res = await fetch(target.href, { credentials: "same-origin" });
    if (!res.ok) throw new Error(`${target.pathname} returned ${res.status}`);
    const html = await res.text();
    const doc = new DOMParser().parseFromString(html, "text/html");

    // The same extraction as readPage, over a parsed document rather than the
    // live one. Visibility cannot be judged here - nothing is laid out - so
    // structure is used instead of geometry.
    const text = (el) => (el.textContent || "").replace(/\s+/g, " ").trim();
    const tables = [...doc.querySelectorAll("table")].slice(0, 8).map((table) => {
      const rows = [...table.rows].slice(0, 30);
      const cells = (r) => [...r.cells].map((c) => text(c).slice(0, 60));
      const header = rows.length && [...rows[0].cells].some((c) => c.tagName === "TH") ? cells(rows[0]) : null;
      return {
        caption: table.caption ? text(table.caption).slice(0, 80) : null,
        columns: header,
        rows: (header ? rows.slice(1) : rows).map(cells),
        totalRows: table.rows.length,
      };
    }).filter((t) => t.rows.length);

    const pairs = [];
    for (const dl of doc.querySelectorAll("dl")) {
      const kids = [...dl.children];
      for (let i = 0; i < kids.length - 1; i++) {
        if (kids[i].tagName === "DT" && kids[i + 1].tagName === "DD") {
          pairs.push({ label: text(kids[i]).slice(0, 60), value: text(kids[i + 1]).slice(0, 60) });
        }
      }
    }
    for (const tr of doc.querySelectorAll("tr")) {
      if (tr.cells && tr.cells.length === 2) {
        const label = text(tr.cells[0]), value = text(tr.cells[1]);
        if (label && value && label.length < 60) pairs.push({ label: label.slice(0, 60), value: value.slice(0, 60) });
      }
    }

    const labelledNumbers = [];
    const seen = new Set();
    for (const el of doc.querySelectorAll("p, span, div, li, dd, dt, td, th, strong, b, h3, h4, h5, h6")) {
      if (el.children.length > 1) continue;
      const t = text(el);
      if (!t || t.length > 70 || !/\d/.test(t) || !/[a-zA-Z]/.test(t) || seen.has(t)) continue;
      seen.add(t);
      const m = t.match(/(-?[\d,]+\.?\d*)\s*(°\s?[CF]|°|%|[a-zA-Z/]{1,8})?/);
      labelledNumbers.push({ text: t, value: m ? Number(m[1].replace(/,/g, "")) : null, unit: m && m[2] ? m[2].replace(/\s+/g, "") : null });
      if (labelledNumbers.length >= 80) break;
    }

    const bodyText = text(doc.body || doc.documentElement).length;
    return {
      url: target.href,
      title: doc.title,
      headings: [...doc.querySelectorAll("h1, h2")].map(text).filter(Boolean).slice(0, 12),
      tables, pairs, labelledNumbers,
      readouts: [],
      chart: { svgCharts: [], canvasCount: doc.querySelectorAll("canvas").length },
      note: (!tables.length && !pairs.length && !labelledNumbers.length)
        ? (bodyText < 2000
          ? "this page arrived nearly empty, which means it builds its content in JavaScript - the server HTML has nothing to read"
          : "no tables, labelled pairs or numbers found in this page's HTML")
        : undefined,
    };
  }

  // Links on this page, so a caller can find the other page worth reading.
  /* ==========================================================================
   * searchTargets() - the site's own search, as a URL.
   *
   * Following links only reaches what the site chose to link. A data portal
   * mostly does not link its data: CDEC has a gauge on the Smith River and
   * no page anywhere that says so, because you are expected to search for
   * it. Link-walking cannot get there, and neither could anything else here.
   *
   * A GET form is a URL with blanks in it. Reading that off the form means a
   * search can be *fetched* rather than submitted - the page in front of the
   * person does not move, several queries can be tried, and a bad guess
   * costs one request. A POST form cannot be done this way and is reported
   * as such rather than silently skipped.
   * ========================================================================== */
  function searchTargets() {
    const out = [];
    for (const form of deepQueryAll("form")) {
      const method = String(form.getAttribute("method") || "get").toLowerCase();
      const field = [...form.elements].find((el) => {
        const type = String(el.type || "").toLowerCase();
        return el.name && (type === "search" || type === "text");
      });
      if (!field) continue;
      let action;
      try { action = new URL(form.getAttribute("action") || location.href, location.href); }
      catch (e) { continue; }
      if (action.origin !== location.origin) continue;
      // A form whose action is an API endpoint is driven by the page's own
      // script, not by the browser navigating to it. CDEC's site search
      // posts to /api/sitecore/Search/Search, which answers XHR and returns
      // 404 to a form submission - so submitting it took the person off
      // their page and onto an error. Worth knowing before offering to.
      const navigable = !/\/api\/|\/ajax\/|\.json($|\?)|\/rest\//i.test(action.pathname + action.search);
      out.push({
        label: (rawLabelOf(field) || form.getAttribute("aria-label") || "search").slice(0, 60),
        field: field.name,
        url: action.href,
        method,
        navigable,
        // Whatever else the form carries - a portal's search often needs
        // half a dozen hidden fields to return anything at all.
        extra: [...form.elements]
          .filter((el) => {
            if (!el.name || el === field || !el.value) return false;
            const type = String(el.type || "").toLowerCase();
            if (!["hidden", "checkbox", "radio", "select-one"].includes(type)) return false;
            // .checked is false on a hidden input, not undefined, so testing
            // it for every type silently dropped every hidden field - and a
            // portal's search needs them: CDEC's station search carries a
            // dozen and returns nothing without them.
            if (type === "checkbox" || type === "radio") return !!el.checked;
            return true;
          })
          .slice(0, 12)
          .map((el) => [el.name, el.value]),
      });
      if (out.length >= 4) break;
    }
    return { url: location.href, count: out.length, targets: out };
  }

  // The URL a search would go to, without going to it.
  function searchUrl(query, target) {
    const t = target || (searchTargets().targets || [])[0];
    if (!t) throw new Error("this page has no search form that can be read as a URL");
    if (t.method !== "get") throw new Error(`"${t.label}" submits by ${t.method}, which cannot be turned into a URL`);
    const u = new URL(t.url);
    for (const [k, v] of t.extra || []) u.searchParams.set(k, v);
    u.searchParams.set(t.field, query);
    return { url: u.href, via: t.label };
  }

  function pageLinks({ limit = 120 } = {}) {
    const out = [];
    const seen = new Set();
    for (const a of deepQueryAll("a[href]")) {
      let href;
      try { href = new URL(a.getAttribute("href"), location.href); } catch (e) { continue; }
      if (href.origin !== location.origin) continue;
      if (seen.has(href.href)) continue;
      seen.add(href.href);
      const label = textOf(a).slice(0, 80) || a.getAttribute("aria-label") || a.getAttribute("title") || "";
      if (!label) continue;
      out.push({ label, url: href.href });
      if (out.length >= limit) break;
    }
    return { url: location.href, count: out.length, links: out };
  }

  /* ============================================================================
   * settle() and pageSignature() - telling a real change from a no-op.
   *
   * An action that silently did nothing looks exactly like one that worked:
   * both return without error. That is the same shape as every other bug this
   * project has produced - plausible, and wrong. Comparing a compact snapshot
   * of the page's control states before and after makes the difference
   * visible.
   *
   * Timing matters as much as the comparison. Most of these actions are
   * asynchronous - a click triggers a fetch, a re-render, an animation - so a
   * snapshot taken immediately afterwards catches the old state and reports a
   * working action as a no-op. settle() waits for the DOM to stop changing
   * first, with a ceiling so a page that mutates constantly (a live clock, a
   * ticker) cannot hang the caller.
   * ========================================================================== */
  // Both spellings accepted. The two callers below asked for quietMs/timeoutMs
  // while this read quiet/timeout, so every one of them silently got the
  // defaults - a reveal that meant to wait 120ms waited 220, and nothing
  // anywhere said so. Taking either name means no caller can get it wrong,
  // which matters more here than picking a winner.
  /* Is the page still fetching what the action asked for?
   *
   * Quiet was taken for finished. An app that puts up "Loading stations..."
   * and then waits two seconds on its server changes nothing in between, so
   * 220ms of quiet arrived long before the data did - the card said "Nothing
   * changed" on a tab that was loading, and the next step of a chain, or the
   * explanation after it, read the spinner instead of the table.
   *
   * Two signals, both the page's own: a request still out that started
   * around the action, and a loading indicator on screen. Either keeps the
   * wait going, up to a cap, so a page that polls forever or shows a spinner
   * that never leaves costs a bounded wait rather than a hang.
   */
  const REQUESTS = (() => {
    // Shared with any other copy of this bundle in the page, so a second
    // injection does not wrap fetch a second time.
    if (window.__wcRequests) return window.__wcRequests;
    const out = { pending: new Map(), seq: 0 };
    window.__wcRequests = out;
    // Pictures are not the page working. A map fetches tiles for as long as
    // it is panned, and counting them kept every step on a map page waiting
    // out the whole busy allowance.
    const PICTURE = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|woff2?|ttf|otf|pbf|mvt)(?:[?#]|$)|\/(?:tiles?|vt|mapvt|arcgis\/rest\/services\/[^?]*\/tile)\b|\bmaps\.googleapis\.com\/maps\/vt|\bmt[0-3]\.google|tile\.openstreetmap|\bgstatic\.com\/|\bkh\.google/i;
    const urlOf = (u) => { try { return String(typeof u === "string" ? u : (u && (u.href || u.url)) || ""); } catch (e) { return ""; } };
    const begin = () => { const id = ++out.seq; out.pending.set(id, Date.now()); return id; };
    const end = (id) => { out.pending.delete(id); };
    try {
      const nativeFetch = window.fetch;
      if (typeof nativeFetch === "function") {
        window.fetch = function (...args) {
          if (PICTURE.test(urlOf(args[0]))) return nativeFetch.apply(this, args);
          const id = begin();
          let p;
          try { p = nativeFetch.apply(this, args); } catch (e) { end(id); throw e; }
          // Settled when the headers arrive, which is when the page's own
          // code gets to run. Waiting on the body would wait on a stream.
          Promise.resolve(p).then(() => end(id), () => end(id));
          return p;
        };
      }
      const XHR = window.XMLHttpRequest;
      if (XHR && XHR.prototype && XHR.prototype.send) {
        const send = XHR.prototype.send;
        const openX = XHR.prototype.open;
        XHR.prototype.open = function (method, url, ...rest) { this.__wcPicture = PICTURE.test(urlOf(url)); return openX.call(this, method, url, ...rest); };
        XHR.prototype.send = function (...args) {
          if (this.__wcPicture) return send.apply(this, args);
          const id = begin();
          this.addEventListener("loadend", () => end(id), { once: true });
          try { return send.apply(this, args); } catch (e) { end(id); throw e; }
        };
      }
    } catch (e) { /* a page that froze fetch: the indicator check still runs */ }
    return out;
  })();
  // Requests the action could have started: begun no earlier than a moment
  // before the wait did, and not so long ago they are a stream or a poll.
  const requestsSince = (t) => {
    let n = 0;
    const now = Date.now();
    for (const at of REQUESTS.pending.values()) if (at >= t && now - at < 15000) n++;
    return n;
  };

  // A spinner, a progress bar with no value, or a short "Loading..." line.
  // Class names are matched as whole words or as spinner/loading/loader, so
  // a "load-more" button or a determinate progress bar is not taken for one.
  // Only as loading messages are written: trailing dots, or the bare word.
  // "Running water quality" is a heading, "Running…" is a status.
  const LOADING_TEXT = /^\s*(?:(?:loading|fetching|retrieving|processing|running|searching|updating|calculating|computing)\b[^.…]{0,30}(?:\.{2,}|…)|loading|please wait\b.{0,30})\s*$/i;
  // What on the page says it is still loading, in words, or "" for nothing.
  function loadingShown() {
    const describe = (el, why) => `${why}: ${String(el.tagName || "").toLowerCase()}${el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).slice(0, 3).join(".") : ""}`;
    try {
      const marked = document.querySelectorAll(
        "[aria-busy=\"true\"], [role=progressbar]:not([aria-valuenow]), [class*=spinner], [class*=loading], [class*=loader]");
      for (const el of [...marked].slice(0, 60)) {
        if (/\bloaded\b/i.test(String(el.className || ""))) continue;
        // On screen with a size of its own. waterdata.usgs.gov keeps an
        // empty "loading-indicator-container" on every page, 0px tall, its
        // spinner display:none until something loads - counted as shown,
        // every action there waited out the whole twelve seconds.
        let box = null;
        try { box = el.getBoundingClientRect(); } catch (e) { /* detached */ }
        if (!box || box.width < 3 || box.height < 3) continue;
        // And a holder whose spinner is hidden is not one, whatever its box -
        // the same container, measured where nothing is laid out, or given
        // padding. An empty spinner div has no children and still counts.
        if (el.children && el.children.length && !String(el.textContent || "").trim()
            && ![...el.children].some((k) => isVisible(k))) continue;
        if (isVisible(el)) return describe(el, "indicator");
      }
      // Text, for pages that say it in words. Bounded: short text nodes only.
      const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
      let seen = 0;
      for (let t = walker.nextNode(); t && seen < 4000; t = walker.nextNode(), seen++) {
        const v = t.nodeValue;
        if (!v || v.length > 45 || !LOADING_TEXT.test(v)) continue;
        const holder = t.parentElement;
        if (!holder || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(holder.tagName)) continue;
        // A list being filled in says so in its own chosen option: picking a
        // basin fills "Station" a couple of seconds later, and until then the
        // station asked for is not in it to pick.
        if (holder.tagName === "OPTION") {
          const list = holder.closest && holder.closest("select");
          if (list && list.selectedOptions && list.selectedOptions[0] === holder && isVisible(list)) return describe(list, `list reads "${v.trim()}"`);
          continue;
        }
        if (isVisible(holder)) return describe(holder, `text "${v.trim()}"`);
      }
    } catch (e) { /* unreadable page: treat as not loading */ }
    return "";
  }
  // Why a wait is still going, for whoever has to find out.
  function busyNow() {
    const since = Date.now() - 15000;
    return { requests: requestsSince(since), loading: loadingShown() || null };
  }

  function settle({ quiet, timeout, quietMs, timeoutMs, busyTimeoutMs } = {}) {
    quiet = quiet != null ? quiet : (quietMs != null ? quietMs : 220);
    timeout = timeout != null ? timeout : (timeoutMs != null ? timeoutMs : 2500);
    // How long a page that says it is still working is waited on.
    const busyTimeout = Math.max(timeout, busyTimeoutMs != null ? busyTimeoutMs : 12000);
    const since = Date.now() - 1500;
    return new Promise((resolve) => {
      let lastChange = Date.now();
      let mutations = 0;
      const observer = new MutationObserver((records) => {
        mutations += records.length;
        lastChange = Date.now();
      });
      observer.observe(document.documentElement, {
        childList: true, subtree: true, attributes: true, characterData: true,
      });
      const started = Date.now();
      let busySeen = false;
      const tick = () => {
        const idleFor = Date.now() - lastChange;
        const elapsed = Date.now() - started;
        if (idleFor >= quiet || elapsed >= timeout) {
          // Quiet, but only finished if nothing says it is still on its way.
          const busy = elapsed < busyTimeout && (requestsSince(since) > 0 || !!loadingShown());
          if (!busy) {
            observer.disconnect();
            resolve({ mutations, waitedMs: elapsed, timedOut: elapsed >= busyTimeout || (!busySeen && elapsed >= timeout), waitedForLoading: busySeen });
            return;
          }
          busySeen = true;
          // Something is still loading: what counts as quiet starts again
          // from when it finishes, so the content it brings is waited for too.
          if (idleFor >= quiet) lastChange = Date.now() - quiet + 120;
        }
        setTimeout(tick, busySeen ? 120 : 60);
      };
      setTimeout(tick, 60);
    });
  }

  // A compact record of what every control is currently set to. Deliberately
  // values only - positions and text move for reasons unrelated to the action
  // (lazy images, ads, a clock), and would report a change on every call.
  function pageSignature({ limit = 400 } = {}) {
    const state = {};
    let n = 0;
    for (const el of deepQueryAll("input, select, textarea, [role=radio], [role=checkbox], [aria-pressed], [aria-selected], [aria-expanded], [aria-checked], [role=menuitemradio], [role=menuitemcheckbox], [role=tab]")) {
      if (n >= limit) break;
      // A styled checkbox or radio is drawn by its label; the input itself is
      // out of sight, and its change went uncounted - "choose the 1% return
      // period" set it and was reported as unverifiable.
      if (!isVisible(el)) {
        const styled = /^(checkbox|radio)$/.test(String(el.type || ""))
          && (() => { const l = (el.labels && el.labels[0]) || (el.closest && el.closest("label")); return !!(l && l !== el && isVisible(l)); })();
        if (!styled) continue;
      }
      const key = cssPath(el);
      if (!key) continue;
      const tag = tagOf(el);
      let value;
      if (tag === "select") value = el.value;
      else if (el.type === "checkbox" || el.type === "radio") value = !!el.checked;
      else if (tag === "input" || tag === "textarea") value = String(el.value || "").slice(0, 80);
      else {
        // aria-checked too: a Google map's Map/Satellite/Night buttons say
        // which is on that way, and a switch between them read as no change.
        value = el.getAttribute("aria-pressed") || el.getAttribute("aria-selected") || el.getAttribute("aria-expanded") || el.getAttribute("aria-checked");
      }
      if (value === undefined || value === null) continue;
      // The label travels with the value. Without it a diff can only report
      // raw selectors - "div.map-app-container > div.uk-card..." - which says
      // nothing about what actually changed.
      state[key] = { value, label: rawLabelOf(el).slice(0, 60) || null, tag };
      n++;
    }
    /* A Leaflet map's own state. Zooming changes no input and no aria
     * attribute, so "zoom in on the location map" zoomed the map and the card
     * said nothing changed; and the base-layer radios are hidden again as
     * soon as the list folds away, so switching to Imagery was invisible to
     * the loop above too. Leaflet writes the zoom onto its proxy element's
     * transform the moment it changes, and the layer radios keep their
     * checked state while hidden - both are read here, labelled for the card.
     */
    try {
      deepQueryAll(".leaflet-proxy").slice(0, 2).forEach((p, i) => {
        const t = String((p.style && p.style.transform) || "");
        if (t) state[`leaflet-zoom-${i}`] = { value: t, label: "map zoom", tag: "map" };
      });
      for (const r of deepQueryAll(".leaflet-control-layers-selector").slice(0, 12)) {
        const key = cssPath(r);
        if (key && !state[key]) state[key] = { value: !!r.checked, label: rawLabelOf(r).slice(0, 60) || "map layer", tag: "input" };
      }
      // A Google map says its zoom only in its scale bar - "20 km" becomes
      // "5 km" - so pressing Zoom In on one was reported as changing nothing.
      deepQueryAll(".gm-style").slice(0, 2).forEach((m, i) => {
        const scale = [...m.querySelectorAll('button[aria-label^="Map Scale"], .gm-style-cc')]
          .map((n) => n.getAttribute("aria-label") || n.textContent).join(" ").replace(/\s+/g, " ").trim();
        if (scale) state[`gmap-zoom-${i}`] = { value: scale.slice(0, 60), label: "map zoom", tag: "map" };
      });
    } catch (e) { /* no map here */ }
    // The headings on screen, and any dialog. Opening a tab or a report
    // changes no control's value, so "open the stations tab" switched the
    // tab, loaded the table, and the card said nothing changed. A heading
    // that was not there before is the page showing something new. Ones in
    // a carousel or a live region are left out: those change on their own.
    const shownHeadings = [];
    try {
      for (const h of deepQueryAll("h1, h2, h3, [role=heading], dialog[open], [role=dialog], [role=alertdialog]")) {
        if (shownHeadings.length >= 40) break;
        if (!isVisible(h)) continue;
        if (h.closest && h.closest('[aria-live], [class*=carousel], [class*=slider], [class*=slick], [class*=swiper], [class*=marquee], [class*=ticker]')) continue;
        const text = norm(rawLabelOf(h) || h.textContent || "").slice(0, 60);
        if (text) shownHeadings.push(text);
      }
    } catch (e) { /* unreadable: the controls still speak */ }
    // How many controls are on screen. A step that opens the next part of a
    // form changes no control's value, so "select the radar" - which puts a
    // date picker on screen - read as nothing changed.
    let onScreen = 0;
    try {
      for (const el of deepQueryAll("button, a[href], select, input, textarea, [role=button], [role=tab], [role=menuitem]")) {
        if (isVisible(el)) onScreen++;
      }
      state["controls-on-screen"] = { value: onScreen, label: "controls on screen", tag: "page" };
    } catch (e) { /* unreadable: the values still speak */ }
    return { url: location.href, title: document.title, controls: state, count: n, headings: shownHeadings };
  }

  // What actually changed between two snapshots, in terms a person can read.
  function signatureDiff(before, after) {
    const changes = [];
    const seen = new Set();
    const valueOf = (entry) => (entry && typeof entry === "object" ? entry.value : entry);
    const labelOfEntry = (entry) => (entry && typeof entry === "object" ? entry.label : null);

    for (const [key, entry] of Object.entries(after.controls || {})) {
      seen.add(key);
      const prior = (before.controls || {})[key];
      if (prior === undefined) {
        changes.push({ selector: key, label: labelOfEntry(entry), appeared: true, now: valueOf(entry) });
        continue;
      }
      if (String(valueOf(prior)) !== String(valueOf(entry))) {
        changes.push({ selector: key, label: labelOfEntry(entry) || labelOfEntry(prior), was: valueOf(prior), now: valueOf(entry) });
      }
    }
    for (const [key, entry] of Object.entries(before.controls || {})) {
      if (!seen.has(key)) changes.push({ selector: key, label: labelOfEntry(entry), disappeared: true, was: valueOf(entry) });
    }

    // A fragment change is the same document with a different view - most map
    // pages write their centre and zoom there. Reporting it as "page moved
    // to <long url>" is both ugly and wrong.
    const stripHash = (u) => String(u || "").split("#")[0];
    const hashOnly = before.url !== after.url && stripHash(before.url) === stripHash(after.url);

    // An empty fragment is not a view. Clicking <a href="#"> - which is how
    // half the web writes a button that does nothing on its own - appends a
    // bare "#" and nothing else, and counting that as a change made every
    // dead link report that the page responded. A map writing its centre
    // and zoom into the fragment still counts; "#" alone does not.
    // Written wrong the first time: it compared whether each url had a
    // fragment, which is true of both before and after, so the test never
    // fired. What matters is only whether the fragment it landed on is
    // empty - "#" carries no view, and a map writing "#@=-83,43,5" does.
    const cosmeticHash = hashOnly && !String(after.url).split("#")[1];

    // Something new on show. Only appearances count: a heading that went
    // away with nothing in its place is as likely a menu closing as the
    // action working.
    const hadBefore = new Set(before.headings || []);
    const shown = (after.headings || []).filter((h) => !hadBefore.has(h));
    if (shown.length && before.headings) {
      changes.push({ selector: "heading", label: shown[0], appeared: true, now: shown.slice(0, 3).join("; ") });
    }

    return {
      changed: changes.length > 0 || (before.url !== after.url && !cosmeticHash),
      navigated: before.url !== after.url && !hashOnly ? { from: before.url, to: after.url } : undefined,
      viewChanged: (hashOnly && !cosmeticHash) || undefined,
      changes: changes.slice(0, 20),
      changeCount: changes.length,
    };
  }

  /* ============================================================================
   * submit() - typing is not searching.
   *
   * fill() types and stops. Every hand-written manifest that wraps a search
   * box adds Enter itself (see NOAA.search), because typing alone leaves the
   * text sitting in the box and nothing else happening - and the value did
   * change, so a verification check calls it a success. A search that looks
   * performed and was not is the worst outcome available.
   *
   * Three routes, because sites differ: the Enter key, the form's own submit,
   * and an adjacent submit button. Enter first, since that is what a person
   * would press and what search widgets almost always listen for.
   * ========================================================================== */
  /* Submit, once the box is ready to be submitted.
   *
   * weather.gov's forecast box cancels its own form unless its autocomplete
   * has already offered a suggestion:
   *   $('#getForecast').submit(function () {
   *     if (ac.suggestions[0]) { ...click the first one... } return false; });
   * and the suggestions arrive from a geocoding service a few hundred
   * milliseconds after typing. Typed and submitted at once, "enter 20001 in
   * the local forecast box" was cancelled by the page every time, silently.
   * Where a box shows signs of an autocomplete, the submit waits - up to two
   * and a half seconds - for its suggestions to appear.
   */
  async function submitWhenReady(elOrSel, named) {
    const el = typeof elOrSel === "string" ? deepQuery(elOrSel) : elOrSel;
    if (!el) throw new Error(`submit: not found: ${elOrSel}`);
    const hasAutocomplete = el.tagName === "INPUT" && (
      (el.getAttribute("autocomplete") || "").toLowerCase() === "off"
      || el.getAttribute("aria-autocomplete") || el.getAttribute("list")
      || (el.getAttribute("role") || "").toLowerCase() === "combobox"
      || /autocomplete|typeahead|suggest/i.test(String(el.className || "")));
    // A select a widget has turned into a type-and-pick box - drought.gov's
    // "How is drought affecting your neighborhood?" is a <select> that a
    // script replaces with a text box and a list of places. It goes nowhere
    // on Enter; it goes when a place is chosen.
    const widget = el.closest && el.closest("[class*='selectize'], [class*='ts-wrapper'], [class*='ts-control'], [class*='choices'], [class*='select2'], [class*='location-search'], [class*='autocomplete'], [class*='typeahead']");
    if (hasAutocomplete || widget) {
      const SUGGESTION = ".autocomplete-suggestion, .ui-menu-item, [role=listbox] [role=option], .tt-suggestion, [class*='suggestion'] li, li[class*='suggestion'], .selectize-dropdown .option, .ts-dropdown .option, .choices__list--dropdown .choices__item--selectable, .select2-results__option";
      const visibleSuggestions = () => [...document.querySelectorAll(SUGGESTION)].filter((n) => isVisible(n));
      const began = Date.now();
      while (!visibleSuggestions().length && Date.now() - began < 2500) {
        await new Promise((r) => setTimeout(r, 120));
      }
      /* The first suggestion, where it is what was typed. Choosing it is what
       * a person does, and the only thing some of these boxes act on;
       * weather.gov's own submit handler does exactly this. Only where the
       * suggestion carries the typed words - a box that merely hints at
       * other searches keeps the words as typed and is submitted.
       */
      const typed = String(el.value || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
      const first = visibleSuggestions()[0];
      if (first && typed.length && typed.every((w) => String(first.textContent || "").toLowerCase().includes(w))) {
        realClick(first);
        return { submitted: "suggestion", chose: String(first.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80) };
      }
    }
    return submit(el, named);
  }

  function submit(elOrSel, named) {
    const el = typeof elOrSel === "string" ? deepQuery(elOrSel) : elOrSel;
    if (!el) throw new Error(`submit: not found: ${elOrSel}`);

    // A <select> that navigates on change has already done the work by the
    // time this runs - a state picker wired to location.href is exactly this
    // shape. Submitting as well either double-navigates or cancels the
    // navigation already in flight.
    // A dropdown is its own case. Some navigate on change and have already
    // done the work; some need the Go button beside them. None of them want
    // form.requestSubmit(), which on a page that wraps its controls in a form
    // for styling reloads everything and throws the page's state away. So a
    // select follows through only via an explicit button, or not at all.
    if (el.tagName === "SELECT") {
      // Its Go already pressed by choosing, as a jump menu's is. Pressing it
      // again sent the same choice twice.
      const jumpPressed = window.__wcJumpPressed;
      if (jumpPressed && jumpPressed.el === el && Date.now() - jumpPressed.at < 10000) {
        window.__wcJumpPressed = null;
        return { submitted: "button" };
      }
      const inline = String(el.getAttribute("onchange") || "") + String(el.getAttribute("onblur") || "");
      if (/location|navigate|\.submit\(|href/i.test(inline)) return { submitted: "change" };
      const near = el.form || el.closest("form") || el.parentElement || document;
      // A button the request named: that one or none. NOHRSC's form opens
      // with "-" and "+" submits that step the date, and the first submit
      // in it was pressed for "and press go" - a day back, not the region.
      if (named) {
        const want = String(named).toLowerCase().replace(/\s+/g, " ").trim();
        const said = (b) => [b.textContent, b.value, b.getAttribute("aria-label"), b.getAttribute("title")]
          .some((t) => String(t || "").toLowerCase().replace(/\s+/g, " ").trim() === want);
        const pick = [...near.querySelectorAll("button, input[type=submit], input[type=button], input[type=image], a[role=button]")]
          .find((b) => said(b) && !b.disabled);
        if (pick) { realClick(pick); return { submitted: "button" }; }
        return { submitted: `change only - no ${named} button beside this list` };
      }
      // The nearest Go, looked for outward from the list. A page wrapped
      // whole in one form - every ASP.NET WebForms page - has its header's
      // site search as the form's first submit, and choosing a value pressed
      // it. A form that big with no Go of the list's own presses nothing.
      // A "go" in a class or a label is a word of its own: as a substring it
      // was "category", "logo" and "Google".
      const goLike = (b) => b.matches('button[type=submit], input[type=submit]')
        || String(b.className && b.className.baseVal !== undefined ? b.className.baseVal : b.className || "").split(/\s+/).some((k) => /^(?:go|btn-go|go-btn|go-button|gobutton|gobtn)$/i.test(k))
        || /^\s*go\s*$/i.test(b.getAttribute("aria-label") || "");
      const goWord = (b) => /^(go|apply|view|submit|show)\b/i.test((b.textContent || b.value || "").trim());
      const findGo = (scope) => [...scope.querySelectorAll("button, input[type=submit], [aria-label]")].find(goLike)
        || [...scope.querySelectorAll("button, input[type=button], a[role=button]")].find(goWord);
      const fieldsIn = (scope) => scope.querySelectorAll("select, textarea, input:not([type=button]):not([type=submit]):not([type=hidden]):not([type=image]):not([type=reset])").length;
      let go = null;
      if (near.tagName === "FORM" && near.contains(el)) {
        for (let scope = el.parentElement; scope; scope = scope === near ? null : scope.parentElement) {
          const hit = findGo(scope);
          if (hit) { go = scope !== near || fieldsIn(scope) <= 8 ? hit : null; break; }
        }
      } else {
        go = findGo(near);
      }
      if (go) { realClick(go); return { submitted: "button" }; }
      return { submitted: "change only - this dropdown has no go button" };
    }
    el.focus();

    const enter = { bubbles: true, cancelable: true, key: "Enter", code: "Enter", keyCode: 13, which: 13 };
    el.dispatchEvent(new KeyboardEvent("keydown", enter));
    el.dispatchEvent(new KeyboardEvent("keypress", enter));
    el.dispatchEvent(new KeyboardEvent("keyup", enter));

    // A form may ignore a synthetic Enter, so ask it directly.
    const form = el.form || el.closest("form");
    if (form) {
      try {
        if (typeof form.requestSubmit === "function") form.requestSubmit();
        else form.submit();
        return { submitted: "form" };
      } catch (e) { /* a framework may intercept; the button below is next */ }
    }

    // Otherwise a submit button beside it, which is how many search widgets
    // are actually built.
    const scope = form || el.parentElement || document;
    const button = scope.querySelector('button[type=submit], input[type=submit], button[class*="search"], [aria-label*="earch"][role=button]');
    if (button) { realClick(button); return { submitted: "button" }; }

    // Or the panel's own apply button, a level or two up. waterdata.usgs.gov's
    // "Days before today" box sits in its own div, and the button that applies
    // it - Change time span - is that div's sibling, so a box filled with 14
    // was left waiting for a press nobody made.
    for (let up = el.parentElement, depth = 0; up && depth < 3; up = up.parentElement, depth++) {
      const apply = [...up.querySelectorAll("button, input[type=submit], input[type=button]")]
        .find((b) => b !== el && /^(go|apply|change|update|submit|show|view|ok|set|search|done)\b/i
          .test(String(b.textContent || b.value || "").trim()));
      if (apply) { realClick(apply); return { submitted: "button" }; }
    }
    return { submitted: "enter" };
  }

  /* ============================================================================
   * The small operations everything else assumed were possible.
   *
   * waitFor already existed in the WC layer but was never exposed, so a
   * sequence's second step acted on whatever happened to exist when it ran -
   * settle() waits for the page to stop changing, which is not the same as
   * waiting for a particular thing to appear. readControl fills the other
   * obvious hole: nothing could read a single control's current value, so
   * "what is selected" worked on USGS (getState) and nowhere else.
   * ========================================================================== */

  // Waits for a selector to appear, which is what a sequence needs between a
  // click that opens a panel and an action inside it.
  async function waitForSelector(selector, { timeout = 5000 } = {}) {
    const started = Date.now();
    try {
      const el = await waitFor(selector, { timeout });
      return { found: true, selector, waitedMs: Date.now() - started, label: rawLabelOf(el).slice(0, 60) || null };
    } catch (e) {
      return { found: false, selector, waitedMs: Date.now() - started,
        note: `"${selector}" did not appear within ${timeout}ms - the action that should create it may not have run` };
    }
  }

  // One control's current state, in the same vocabulary inventory() uses.
  function readControl(selector) {
    const el = deepQuery(selector);
    if (!el) return { found: false, selector, note: `no element matches ${selector}` };
    const tag = tagOf(el);
    const out = {
      found: true, selector, tag,
      type: el.type || null,
      label: rawLabelOf(el).slice(0, 80) || null,
      disabled: !!el.disabled,
      visible: isVisible(el),
    };
    if (tag === "select") {
      out.value = el.value;
      out.selectedText = el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].text.trim() : null;
      out.options = [...el.options].slice(0, 30).map((o) => ({ value: o.value, text: o.text.trim(), selected: o.selected }));
    } else if (el.type === "checkbox" || el.type === "radio") {
      out.checked = !!el.checked;
      out.value = el.value;
    } else if (tag === "input" || tag === "textarea") {
      out.value = String(el.value || "").slice(0, 200);
    } else {
      out.text = textOf(el).slice(0, 200);
      for (const attr of ["aria-pressed", "aria-expanded", "aria-selected", "aria-checked"]) {
        const v = el.getAttribute(attr);
        if (v !== null) out[attr] = v;
      }
    }
    return out;
  }

  // Puts controls back the way they were, from the change list signatureDiff
  // produced. Only possible at all because verification records the previous
  // value - before that there was nothing to revert to.
  function restore(changes) {
    const results = [];
    for (const change of changes || []) {
      if (!change || !change.selector || change.was === undefined) continue;
      const el = deepQuery(change.selector);
      if (!el) { results.push({ selector: change.selector, ok: false, why: "no longer on the page" }); continue; }
      try {
        const tag = tagOf(el);
        if (tag === "select") setSelect(el, String(change.was));
        else if (el.type === "checkbox" || el.type === "radio") setChecked(el, change.was === true || change.was === "true");
        else if (tag === "input" || tag === "textarea") fill(el, String(change.was));
        else { results.push({ selector: change.selector, ok: false, why: "not a settable control" }); continue; }
        results.push({ selector: change.selector, ok: true, restoredTo: change.was });
      } catch (e) {
        results.push({ selector: change.selector, ok: false, why: String((e && e.message) || e) });
      }
    }
    return { restored: results.filter((r) => r.ok).length, attempted: results.length, results };
  }

  // Leaving the page is easy; coming back was not possible at all.
  function goBack() {
    const from = location.href;
    history.back();
    return { from, note: "asked the browser to go back - the page may take a moment" };
  }

  // realClick scrolls what it clicks into view, but nothing else did, so
  // reading a control below the fold was unreliable.
  function scrollToElement(selector) {
    const el = deepQuery(selector);
    if (!el) return { found: false, selector };
    el.scrollIntoView({ block: "center", inline: "center" });
    return { found: true, selector, label: rawLabelOf(el).slice(0, 60) || null };
  }

  /* ==========================================================================
   * WebMCP: tools the page declares about itself.
   *
   * Everything else in this file infers what a page can do by looking at it -
   * reading labels, guessing which control a sentence meant, then checking
   * afterwards whether anything moved. That is a reconstruction, and it is
   * wrong whenever the markup is unusual.
   *
   * A page that registers modelContext tools has stated what it can
   * do, in its own words, with real parameter schemas. There is nothing to
   * infer and nothing to verify by diffing - it is the difference between
   * reading a menu and guessing at the kitchen. So when a page offers them,
   * they come first and the scraping never runs.
   *
   * The API is young: a W3C Community Group report, shipping natively in
   * Edge 147 and behind an origin trial in Chrome 149, absent everywhere
   * else. Every function here reports that plainly instead of failing.
   *
   * Reading them back is the awkward part. registerTool() is designed for the
   * browser to consume, and no enumeration surface is guaranteed to exist for
   * page script - so several are probed, and anything this extension
   * registered itself is kept in a local registry that is always readable.
   * ========================================================================== */
  const MCP_REGISTRY = (window.__wcMcpRegistry = window.__wcMcpRegistry || []);

  // The API moved. It began on navigator and now lives on document -
  // navigator.modelContext still works but logs a deprecation warning on
  // every single access, which on a page this extension touches repeatedly
  // fills the extension's error list with noise and buries anything real.
  //
  // document first, navigator as the fallback, so both drafts work and the
  // newer one is never the thing that warns.
  const mcpApi = () => {
    if (typeof document !== "undefined" && document.modelContext) return document.modelContext;
    if (typeof navigator !== "undefined" && navigator.modelContext) return navigator.modelContext;
    return null;
  };
  const mcpApiName = () =>
    (typeof document !== "undefined" && document.modelContext) ? "document.modelContext" : "navigator.modelContext";

  // A tool's shape differs slightly between the drafts, so it is normalised
  // to one thing before anyone upstream has to reason about it.
  // Chrome hands inputSchema back as a JSON string, not an object - confirmed
  // live, where `typeof inputSchema` came back "string". Everything upstream
  // reads schema.properties to decide what arguments a tool takes, and on a
  // string that is undefined: a site's own tools would have looked like they
  // took no arguments at all, and been called with none.
  const parseSchema = (raw) => {
    if (!raw) return null;
    if (typeof raw !== "string") return raw;
    try { return JSON.parse(raw); } catch (e) { return null; }
  };
  const normaliseTool = (t, origin) => ({
    name: String(t.name || ""),
    description: String(t.description || ""),
    inputSchema: parseSchema(t.inputSchema) || parseSchema(t.parameters)
      || { type: "object", properties: {} },
    declaredBy: origin,
  });

  // Chrome ships no modelContext, so registerTool had nowhere to go and every
  // tool this page derived stayed private to the extension. The standard
  // shape costs almost nothing to provide: a registry, a way to list it and a
  // way to call it. Installing it means the tools become available through
  // the documented surface rather than through a bridge only this extension
  // knows about - so anything else running on the page can drive the site
  // too, and this extension stops being a special case.
  //
  // A polyfill, not native support, and it never displaces a real one: if the
  // browser or the site already provides modelContext, this leaves it alone.
  function mcpInstall() {
    if (mcpApi()) return { installed: false, why: "the page already has one", api: mcpApiName() };
    if (typeof document === "undefined") return { installed: false, why: "no document" };
    const context = {
      // Written to the same registry the extension already keeps, so the two
      // views can never disagree about what this page offers.
      registerTool(def) {
        if (!def || !def.name) throw new Error("registerTool needs a name");
        const at = MCP_REGISTRY.findIndex((t) => t.name === def.name);
        if (at >= 0) MCP_REGISTRY[at] = def; else MCP_REGISTRY.push(def);
        try {
          window.dispatchEvent(new CustomEvent("modelcontexttoolregistered",
            { detail: { name: def.name } }));
        } catch (e) { /* CustomEvent unavailable in odd embeddings */ }
        return { name: def.name };
      },
      unregisterTool(name) {
        const at = MCP_REGISTRY.findIndex((t) => t.name === name);
        if (at >= 0) MCP_REGISTRY.splice(at, 1);
        return at >= 0;
      },
      // Both spellings: the drafts disagree and a consumer may try either.
      getTools: () => MCP_REGISTRY.map((t) => normaliseTool(t, t.declaredBy || "extension")),
      listTools: () => MCP_REGISTRY.map((t) => normaliseTool(t, t.declaredBy || "extension")),
      // Chrome's implementation names this executeTool and takes arguments as
      // a JSON string. A consumer written against the real thing has to work
      // here unchanged, or the polyfill is a trap rather than a stand-in - so
      // both names are offered and both argument shapes accepted.
      async executeTool(name, args) {
        return context.callTool(name, typeof args === "string"
          ? (args ? JSON.parse(args) : {}) : (args || {}));
      },
      async callTool(name, args) {
        const tool = MCP_REGISTRY.find((t) => t.name === name);
        if (!tool) throw new Error(`no tool named "${name}" on this page`);
        const run = tool.execute || tool.run || tool.callback;
        if (typeof run !== "function") throw new Error(`"${name}" has no implementation`);
        return run(typeof args === "string" ? (args ? JSON.parse(args) : {}) : (args || {}));
      },
    };
    try {
      Object.defineProperty(document, "modelContext", {
        value: context, writable: false, configurable: true, enumerable: false,
      });
    } catch (e) {
      try { document.modelContext = context; } catch (e2) { return { installed: false, why: String(e2) }; }
    }
    return { installed: true, api: "document.modelContext", polyfill: true };
  }

  async function mcpInfo() {
    const api = mcpApi();
    if (!api) {
      return { available: false, tools: 0,
        note: "this browser has no modelContext API - needs Edge 147+, or Chrome 146+ with chrome://flags/#enable-webmcp-testing" };
    }
    const found = await mcpTools();
    return {
      available: true,
      canRegister: typeof api.registerTool === "function",
      readableFrom: found.readFrom,
      tools: found.tools.length,
      note: found.tools.length
        ? "this page declares its own tools; they are preferred over reading the page"
        : `${mcpApiName()} exists but this page has registered nothing`,
    };
  }

  // Async because the real one is. Chrome's getTools() returns a promise, and
  // this checked Array.isArray on it the instant it was called - never true
  // of a promise - so every read fell through to the local registry. With the
  // flag on and a genuine API present, "read from local registry" was what
  // came back, and "declared by this site: 0" was an artifact of never having
  // looked rather than a fact about the site.
  async function mcpTools() {
    const api = mcpApi();
    if (!api) return { available: false, readFrom: null, tools: [] };

    // Whatever this draft exposes, in decreasing order of officialness.
    for (const [key, how] of [["getTools", "call"], ["listTools", "call"], ["tools", "value"]]) {
      try {
        const got = how === "call" ? (typeof api[key] === "function" ? await api[key]() : null) : await api[key];
        if (Array.isArray(got) && got.length) {
          // Provenance matters downstream. Tools this extension registered
          // come back from the browser's own list looking exactly like the
          // page's, and preferring those over reading the page would mean
          // calling ourselves through a longer pipe.
          const mine = new Set(MCP_REGISTRY.map((t) => t.name));
          return { available: true, readFrom: `${mcpApiName()}.${key}`,
            tools: got.map((t) => normaliseTool(t, mine.has(t.name) ? "extension" : "page")) };
        }
      } catch (e) { /* try the next one */ }
    }
    // Nothing readable from the API: fall back to what we registered here.
    return {
      available: true,
      readFrom: MCP_REGISTRY.length ? "local registry" : null,
      tools: MCP_REGISTRY.map((t) => normaliseTool(t, t.declaredBy || "extension")),
    };
  }

  async function mcpCall(name, args) {
    const api = mcpApi();
    if (!api) throw new Error("this browser has no modelContext API");

    // A tool we registered can be run directly - no round trip through an API
    // that may not expose invocation to page script at all.
    const mine = MCP_REGISTRY.find((t) => t.name === name);
    if (mine && typeof mine.execute === "function") {
      return { ranVia: "local registry", result: await mine.execute(args || {}) };
    }
    // executeTool first, and with a JSON string: that is what Chrome's own
    // implementation takes behind chrome://flags/#enable-webmcp-testing. We
    // probed only callTool/invokeTool/invoke and passed an object, so against
    // the real API this threw "no way to call" on a page that was in fact
    // fully capable - a failure that could only ever show up on the one
    // browser configuration nobody here had tried.
    if (typeof api.executeTool === "function") {
      const out = await api.executeTool(name, JSON.stringify(args || {}));
      return { ranVia: `${mcpApiName()}.executeTool`, result: out };
    }
    for (const key of ["callTool", "invokeTool", "invoke"]) {
      if (typeof api[key] === "function") {
        return { ranVia: `${mcpApiName()}.${key}`, result: await api[key](name, args || {}) };
      }
    }
    throw new Error(`${mcpApiName()} offers no way to call "${name}" from page script`);
  }

  // The other direction: hand this page's verified controls to any agent that
  // speaks WebMCP, whether or not the site ever writes a line of code for it.
  function mcpRegister(tools) {
    const api = mcpApi();
    if (!api || typeof api.registerTool !== "function") {
      return { registered: 0, note: `this browser has no ${mcpApiName()}.registerTool` };
    }
    const names = [];
    for (const t of tools || []) {
      const target = ["USGS", "SITE", "NOAA", "FCP", "GENERIC"]
        .map((n) => window[n]).find((m) => m && typeof m[t.fn] === "function");
      if (!target) continue;
      const def = {
        name: t.name,
        description: t.description || "",
        inputSchema: t.parameters || { type: "object", properties: {} },
        execute: async (args) => target[t.fn](...(t.argOrder || []).map((k) => (args || {})[k])),
      };
      try {
        api.registerTool(def);
        def.declaredBy = "extension";
        if (!MCP_REGISTRY.some((t) => t.name === def.name)) MCP_REGISTRY.push(def);
        names.push(t.name);
      } catch (e) { /* a duplicate or a rejected schema - skip it, report the rest */ }
    }
    return { registered: names.length, names, note: names.length ? "" : "nothing could be registered" };
  }

  // Turning what is on the page into tools an agent can actually call.
  //
  // Publishing the extension's own primitives - click(selector), fill(selector,
  // text) - hands an agent half a toolbox it cannot use: it has to fetch an
  // inventory, read a wall of CSS, and construct a selector before it can do
  // anything. That is the same blind-selector problem this project spent its
  // time removing from its own planner, handed straight to somebody else.
  //
  // So each control becomes its own tool, named and described from its own
  // label, with the selector captured in the closure and absent from the
  // schema. An agent sees "select30DayPrecipitation" and calls it. Nothing to
  // discover, nothing to construct, nothing to get wrong.
  // Named verb-first, for two reasons. An agent choosing between tools reads
  // the name before anything else, and "choose" says more about what will
  // happen than the label alone does. And a label like "30-Day Precipitation"
  // cannot start an identifier - a verb in front solves that without a
  // meaningless "control" prefix.
  const VERB_FOR = { select: "choose", checkbox: "toggle", radio: "choose", textarea: "type" };
  const verbFor = (c) => {
    const kind = String(c.kind || "").toLowerCase();
    const type = String(c.type || "").toLowerCase();
    if (VERB_FOR[kind] || VERB_FOR[type]) return VERB_FOR[kind] || VERB_FOR[type];
    if (c.options && c.options.length) return "choose";
    if (["text", "search", "email", "url", "number", "tel"].includes(type)) return type === "search" ? "search" : "type";
    return "click";
  };
  const toolName = (label, verb) => {
    const words = String(label || "control").replace(/[^a-z0-9]+/gi, " ").trim().split(/\s+/).slice(0, 5);
    const camel = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join("");
    return (verb || "use") + camel;
  };

  // What calling it needs, expressed as a schema rather than assumed. A
  // dropdown's options become an enum, so an agent cannot invent a value the
  // page does not offer.
  const schemaFor = (c) => {
    const kind = String(c.kind || "").toLowerCase();
    const type = String(c.type || "").toLowerCase();
    if (kind === "select" || (c.options && c.options.length)) {
      const values = (c.options || []).map((o) => o.text || o.value).filter(Boolean).slice(0, 60);
      return { type: "object", properties: { value: { type: "string", enum: values, description: "which option to choose" } }, required: ["value"] };
    }
    if (type === "checkbox" || kind === "checkbox") {
      return { type: "object", properties: { on: { type: "boolean", description: "true to tick, false to untick" } }, required: ["on"] };
    }
    if (["text", "search", "email", "url", "number", "tel", "textarea"].includes(type) || kind === "textarea") {
      return { type: "object", properties: {
        text: { type: "string", description: "what to type" },
        submit: { type: "boolean", description: "press enter / the go button afterwards" },
      }, required: ["text"] };
    }
    return { type: "object", properties: {} };
  };

  const runnerFor = (c) => {
    const kind = String(c.kind || "").toLowerCase();
    const type = String(c.type || "").toLowerCase();
    const sel = c.selector;

    // A control behind a closed panel is reached by opening the panel. The
    // hand-written NOAA tools always did this - noaaSetBasemap is documented
    // as only working after noaaOpenLayers - and it is the entire reason
    // "enable precipitation estimate" worked while "enable the flood layer"
    // did not. Doing it here makes that true for any site.
    // A selector captured while the page was being read stops pointing at the
    // same control the moment the list it indexes into reflows - and opening
    // the panel is exactly that. "div.row:nth-of-type(3)" was Flood
    // Inundation when it was read and Precipitation Estimate by the time the
    // click landed, so the wrong layer switched on and the card reported "the
    // page responded", which was true and useless. The label is what the
    // instruction was matched against, so the label is what has to still be
    // there when the click lands. An id is stable; a position is not.
    const wanted = norm(c.label || "");
    const labelFits = (el) => {
      if (!el) return false;
      if (!wanted) return true;
      const got = norm(rawLabelOf(el));
      return !!got && (got === wanted || got.includes(wanted) || wanted.includes(got));
    };
    const resolve = () => {
      const direct = deepQuery(sel);
      if (labelFits(direct)) return direct;
      const again = deepQueryAll("input, select, textarea, button, a, label, li, [role]")
        .find((el) => norm(rawLabelOf(el)) === wanted && isVisible(el));
      return again || direct;
    };
    // Said out loud rather than guessed at: if what we are about to act on is
    // not what was named, that belongs on the card, not in the success line.
    const named = (el) => ({
      control: (rawLabelOf(el) || "").slice(0, 60) || sel,
      // Where it actually landed. A caller that has just pressed a panel
      // open needs to exclude the door when it looks again, and the label
      // cannot do that job: on this site the accordion titled "Flood
      // Inundation" reveals a layer checkbox of exactly the same name, so
      // dropping by label deletes the answer along with the door.
      at: (el && cssPath(el)) || sel,
      wrongOne: wanted && !labelFits(el) ? (c.label || "") : undefined,
    });

    const reveal = async () => {
      if (!c.revealedBy) return;
      const opener = deepQuery(c.revealedBy);
      if (!opener) return;
      const target = deepQuery(sel);
      if (target && isVisible(target)) return;   // already open
      realClick(opener);
      await settle({ quietMs: 120, timeoutMs: 1500 });
    };
    if (kind === "select" || (c.options && c.options.length)) {
      return async ({ value }) => {
        await reveal();
        const el = resolve();
        const was = el ? el.value : null;
        const chosen = setSelect(el || sel, value);
        return { ...named(el), was, now: chosen,
          itChanged: was !== chosen, then: submit(el || sel) };
      };
    }
    if (type === "checkbox" || kind === "checkbox" || type === "radio") {
      return async ({ on }) => {
        await reveal();
        // The control itself, before and after. Verification asks whether
        // the page changed, and a page where the wrong layer switched on
        // answers yes - "Flood Inundation · the page responded" was reported
        // while precipitation estimate was what actually moved. Only the
        // named control's own state can tell those apart.
        const el = resolve();
        const was = el ? checkedOf(el) : null;
        const now = await setChecked(el || sel, on !== false);
        return {
          ...named(el),
          was, now, itChanged: was !== null && was !== now,
          openedFirst: !!c.revealedBy,
        };
      };
    }
    if (["text", "search", "email", "url", "number", "tel", "textarea"].includes(type) || kind === "textarea") {
      return async ({ text, submit: go }) => {
        await reveal();
        const el = resolve();
        fill(el || sel, text);
        return { ...named(el), filled: text,
          submitted: go === false ? null : submit(el || sel) };
      };
    }
    return async () => {
      await reveal();
      // A layer row is clicked, not ticked, so this is the branch the NOAA
      // toggles take - and it reported only which tag it hit. Where the row
      // owns a checkbox, that checkbox's own before and after is the only
      // thing that distinguishes "Flood Inundation went on" from "something
      // went on while Flood Inundation was asked for".
      const el = resolve();
      const box = el && el.matches && (el.matches("input[type=checkbox]") ? el
        : (el.querySelector && el.querySelector("input[type=checkbox]"))
          || (el.closest && el.closest("label, li, [role=row]")
              && el.closest("label, li, [role=row]").querySelector("input[type=checkbox]")));
      // No box: the press the agent's own click makes, which leaves alone
      // what is already as asked and waits for a look that turns late.
      if (!box) {
        const r = await PLAIN_ACTIONS.click(el || sel);
        const n = named(el);
        return { ...n, ...r, at: n.at, wrongOne: n.wrongOne, how: r.how || "click", openedFirst: !!c.revealedBy };
      }
      const was = box ? !!box.checked : null;
      const hit = realClick(el || sel);
      const now = box ? !!box.checked : null;
      return {
        ...named(el),
        was, now, how: "click",
        ...(was === null ? {} : { itChanged: was !== now }),
        clicked: String((hit && hit.tagName) || "").toLowerCase(),
        openedFirst: !!c.revealedBy,
      };
    };
  };

  // Reading is half of what an agent needs, and it is the half nothing else
  // here publishes. Without these it can drive the page but never find out
  // what the page now says.
  // A point on a map is a thing you can click, and it was the one kind this
  // never offered. mapFeatures() could read them; nothing turned them into
  // tools, so "click on st johns river" had nowhere to go even when the
  // marker was a real element sitting in the DOM.
  //
  // Two cases. A DOM marker - Leaflet's usual output - has a selector and is
  // clicked like anything else. A feature that exists only inside the map
  // library's own instance has no element, so it is opened through the
  // library: its popup, or failing that the map panned to it.
  // Things that look like they open something.
  //
  // A closed panel whose contents are display:none can be read where it
  // stands. A panel built with {#if open} does not exist at all - Svelte,
  // React and the rest remove it from the document - and no amount of
  // visibility handling finds what was never rendered. water.noaa.gov is
  // built this way: its layer checkboxes are absent until the Layers button
  // is pressed, which is why a hand-written noaaOpenLayers existed and why
  // nothing generic ever reached them.
  //
  // The only way in is to press the thing and look again.
  function disclosures({ limit = 6, match = "" } = {}) {
    freshPass();
    ariaIndex = null; drawerToggle = undefined;
    const out = [];
    const seen = new Set();
    const NAMES = /\b(layer|layers|menu|filter|filters|options|settings|more|panel|legend|tools|expand|show)\b/i;
    // A name that starts with what it does is that action, not a way in:
    // "Reset all filters" was pressed as a Filters door and cleared the form.
    const ACTS = /^\W*(?:reset|clear|remove|delete|apply|save|submit|download|export|print|cancel|close|hide|undo|refresh|reload|update)\b/i;
    const genericName = (label) => !!(label && NAMES.test(label) && !ACTS.test(label));

    // A panel named after its own subject. water.noaa.gov puts each layer
    // group behind a UIkit accordion whose title is the domain term itself -
    // "Flood Inundation", "National Snow Analysis" - so a list of generic
    // words like "layers" or "menu" never matched one, and the header got
    // clicked as though it were the layer. It is a door, not the room.
    // Whole words, and not the small ones. This matched substrings of any
    // word over two letters, so "click the tidal predictions calibrator"
    // was related to "Other water data resources" and "Show these data
    // types" through the "the" inside "Other" and "these" - and both were
    // pressed, three times each, in pursuit of a control that does not
    // exist. Related has to mean the door is named for what was asked, not
    // that three letters of it appear somewhere in the label.
    const SMALL = new Set(["the", "and", "for", "with", "this", "that", "from", "into",
      "click", "press", "tap", "open", "show", "select", "choose", "pick", "set", "turn",
      "enable", "disable", "check", "toggle", "please", "then", "also", "all", "any"]);
    const wantWords = String(match || "").toLowerCase().split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && !SMALL.has(w));
    const relatedTo = (label) => {
      const words = (label || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      return words.length > 0 && wantWords.some((w) => words.includes(w));
    };
    const isAccordion = (el) => {
      try {
        if (el.matches(".uk-accordion-title, [class*='accordion-title'], [id^='uk-accordion']")) return true;
        const li = el.closest && el.closest("li, .uk-accordion > *, [class*='accordion']");
        return !!(li && li.querySelector && li.querySelector("[class*='accordion-content']"));
      } catch (e) { return false; }
    };

    // A sidebar of sections that say nothing about themselves except by a
    // chevron: plain divs, no aria-expanded, a Material expand icon.
    const iconHeads = deepQueryAll(ICON_FONT).filter((i) => EXPAND_GLYPH.test(String(i.textContent || "").trim()))
      .map((i) => i.parentElement).filter(Boolean);
    for (const el of [...deepQueryAll('[aria-expanded="false"], [aria-haspopup], summary, button, [role="button"],'
      + ' .uk-accordion-title, [class*="accordion-title"], [id^="uk-accordion"], a[href="#"]'), ...iconHeads]) {
      if (seen.has(el) || !isVisible(el)) continue;
      const label = rawLabelOf(el);
      const expanded = el.getAttribute && el.getAttribute("aria-expanded");
      // Already open is not a door to open. This listed an expanded button
      // whenever its name looked generic, so a door one path had opened was
      // pressed again by the next - which toggled it shut, and put "Show
      // these data types" on the pressed list twice for a control that was
      // never behind it. Whatever it hides is on the page now; look there.
      if (expanded === "true") continue;
      // A menu is the room, not the door, whatever its aria says. InciWeb's
      // basemap list is a nav marked expanded="false"; pressed as a door, its
      // middle was "Aerial, labeled", and the filter list's was a box.
      if (el.querySelectorAll && el.querySelectorAll("a[href], button, input, select, textarea, [role=menuitem], [role=option]").length >= 2) continue;
      const accordion = isAccordion(el);
      const section = iconHeads.includes(el);
      const says = expanded === "false" || (el.getAttribute && el.getAttribute("aria-haspopup"))
        || tagOf(el) === "summary" || accordion || section;
      const related = relatedTo(label);
      if (!says && !related && !genericName(label)) continue;
      seen.add(el);
      out.push({
        label: (label || tagOf(el)).slice(0, 60),
        selector: cssPath(el),
        // A stated one is worth trying before a guess from its wording.
        stated: !!says,
        // But one named after what was actually asked for beats both: on a
        // page of forty panels, the three tried at random are never the one.
        related,
        // Named for holding controls rather than for its own subject -
        // "Layers", "Filters", "Options". Worth opening for anything,
        // where "Shortcuts" or "Forecasts and Outlooks" is worth opening
        // only if the instruction mentions it.
        generic: genericName(label),
        // One of a run of sections marked only by a chevron: worth trying in
        // turn when nothing named is found, and shut again if it held nothing.
        section: section || undefined,
      });
    }
    const rank = (d) => (d.related ? 2 : 0) + (d.stated ? 1 : 0);
    return {
      count: out.length,
      disclosures: out.sort((a, b) => rank(b) - rank(a)).slice(0, limit),
    };
  }

  /* Which shut section holds a control called exactly this.
   *
   * "Turn on the bicycle" opened Infrastructure first, found Bicycle
   * Amenities - a fair partial match - and switched it on, while a layer
   * called just Bicycle sat in Transportation. Each other shut section is
   * opened, read and shut again, as it was; the first holding the name
   * whole is said. Nothing else is pressed.
   */
  async function findInSections(name, { skip = "" } = {}) {
    // "The groundwater wells layer" is Groundwater Wells: a word for what
    // kind of thing it is, said or written, is not part of its name.
    const KIND = /\b(?:layers?|overlays?|button|checkbox)\b/g;
    const bare = (t) => norm(t).replace(KIND, " ").replace(/\s+/g, " ").trim();
    const want = bare(name);
    if (!want) return null;
    const wait = async (el, open) => {
      for (let t = 0; t < 12 && expandedOf(el) !== open; t++) await new Promise((r) => setTimeout(r, 60));
    };
    const shutOnes = (except) => disclosures({ limit: 20 }).disclosures
      .filter((x) => x.section && x.selector !== skip && !except.has(x.selector))
      .map((d) => ({ d, el: deepQuery(d.selector) }))
      .filter(({ el }) => el && expandedOf(el) === false);
    // One level down too: Bus Stops is in Public Transit, in Transportation.
    // Only sections that opening this one brought up count as inside it.
    const look = async (depth, tried, only) => {
      for (const { d, el } of shutOnes(tried).filter((x) => !only || !only.has(x.d.selector))) {
        tried.add(d.selector);
        const outside = new Set(shutOnes(new Set()).map((x) => x.d.selector));
        realClick(el);
        await wait(el, true);
        const hit = inventoryNow({}).controls.find((c) => !c.hidden && bare(c.label) === want);
        let path = hit ? [] : null;
        if (!hit && depth < 1) {
          const inner = await look(depth + 1, tried, outside);
          if (inner) path = inner;
        }
        // Where it is, the way in is left open: shut and opened again, a
        // section still sliding shut swallows the second press, and the
        // inner one's address no longer names anything.
        if (path) return [{ selector: d.selector, label: d.label }, ...path];
        if (expandedOf(el) === true) { realClick(el); await wait(el, false); }
      }
      return null;
    };
    const path = await look(0, new Set(), null);
    if (path) await settle({ quietMs: 120, timeoutMs: 1200 });
    return path ? { door: path[0].selector, label: path[0].label, path, leftOpen: true } : null;
  }

  // Press it, wait, and say what appeared.
  async function openDisclosure(selector) {
    const el = deepQuery(selector);
    if (!el) throw new Error(`no such control: ${selector}`);
    // Already open is left open. Pressing a toggle that says it is expanded
    // can only shut it: a step planned while a panel was shut ran after an
    // earlier step had opened it, and closed it again.
    const details = el.tagName === "SUMMARY" && el.parentElement && el.parentElement.tagName === "DETAILS" ? el.parentElement : null;
    // And a header that says it only by what follows it.
    if (el.getAttribute("aria-expanded") === "true" || (details && details.open) || expandedOf(el) === true) {
      const n = inventoryNow({ includeHidden: true }).controlCount;
      return { opened: rawLabelOf(el).slice(0, 60) || selector, alreadyOpen: true, controlsBefore: n, controlsAfter: n, appeared: 0 };
    }
    const before = inventoryNow({ includeHidden: true }).controlCount;
    /* Hovered before it is pressed.
     *
     * A menu that opens on hover is usually a link as well - "Maps" on
     * droughtmonitor is <a href="/Maps.aspx"> - so clicking it to reveal
     * what it holds navigates away from the page the request was about, and
     * takes the menu with it. Hovering is what a person does there, and it
     * costs nothing where it does not apply: a button that ignores a
     * mouseover is still clicked a moment later.
     */
    const goesSomewhere = el.tagName === "A" && (el.getAttribute("href") || "")
      && !/^#/.test(el.getAttribute("href"));
    try {
      for (const type of ["pointerover", "mouseover", "pointerenter", "mouseenter"]) {
        el.dispatchEvent(new MouseEvent(type, { bubbles: type.endsWith("over"), cancelable: true }));
      }
      /* And the holder it sits in, and focus. Leaflet's layer list - Imagery
       * on the gauge map - opens on mouseenter of its container or focus of
       * its toggle, and mouseenter does not bubble: entering the toggle
       * alone opened nothing, and the Imagery radio behind it was pressed
       * shut. Only where the page has said this is a popup holder.
       */
      const holder = el.closest && el.closest('[aria-haspopup]:not([aria-haspopup="false"])');
      if (holder && holder !== el) {
        for (const type of ["pointerenter", "mouseenter", "mouseover"]) {
          holder.dispatchEvent(new MouseEvent(type, { bubbles: type === "mouseover", cancelable: true }));
        }
        if (typeof el.focus === "function") el.focus();
      }
      await settle({ quietMs: 120, timeoutMs: 900 });
    } catch (e) { /* no pointer events here; the click below still stands */ }
    const hovered = inventoryNow({ includeHidden: true }).controlCount;
    if (hovered > before) {
      const after = inventoryNow({ includeHidden: true });
      return {
        opened: rawLabelOf(el).slice(0, 60) || selector,
        controlsBefore: before, controlsAfter: after.controlCount,
        appeared: after.controlCount - before, by: "hover",
      };
    }
    // Hovering revealed nothing. Pressing a link now would leave the page,
    // which is a worse outcome than not opening a menu.
    if (goesSomewhere) {
      return {
        opened: rawLabelOf(el).slice(0, 60) || selector,
        controlsBefore: before, controlsAfter: before, appeared: 0,
        by: "not pressed - it is a link away from here",
      };
    }
    realClick(el);
    await settle({ quietMs: 150, timeoutMs: 2000 });
    const after = inventoryNow({ includeHidden: true });
    return {
      opened: rawLabelOf(el).slice(0, 60) || selector,
      controlsBefore: before, controlsAfter: after.controlCount,
      appeared: after.controlCount - before,
    };
  }

  // The points on a map that has no points to click.
  //
  // USGS draws its national dashboard to a canvas, so mapFeatures() finds a
  // toggle button and nothing else - there is no marker element for Salmon
  // River because there is no element at all. But the map is drawn from a
  // feed, and that feed is captured: CurrentConditions carries SiteName,
  // SiteNumber, Latitude and Longitude for every gauge on the screen.
  //
  // So a named point is reachable even where clicking one is not. Nothing
  // here knows anything about USGS: it looks for records carrying a name and
  // a coordinate pair, whatever a given site happens to call those fields.
  const NAME_KEYS = /^(sitename|name|label|title|station_?nm|monitoringlocationname|camname|placename|stationname|description)$/i;
  const LAT_KEYS = /^(lat|latitude|dec_lat_va)$/i;
  const LON_KEYS = /^(lon|lng|long|longitude|dec_long_va)$/i;
  const ID_KEYS = /^(sitenumber|siteid|id|site_no|nwisid|gaugeid|code)$/i;

  // detail: each point also carries which feed it came from and the record's
  // other short text values (an owner, a county), which is what tells apart
  // four dams all called Hoover Dam.
  function capturedPoints({ limit = 4000, detail = false } = {}) {
    const out = [];
    const seen = new Set();
    let feedAt = 0;
    const consider = (o) => {
      if (!o || typeof o !== "object" || Array.isArray(o)) return;
      let name = null, lat = null, lon = null, ident = null;
      const values = [];
      for (const [k, v] of Object.entries(o)) {
        if (v === null || typeof v === "object") continue;
        if (name === null && NAME_KEYS.test(k) && String(v).trim().length > 2) name = String(v).trim();
        else if (lat === null && LAT_KEYS.test(k) && isFinite(Number(v))) lat = Number(v);
        else if (lon === null && LON_KEYS.test(k) && isFinite(Number(v))) lon = Number(v);
        else if (ident === null && ID_KEYS.test(k)) ident = String(v);
        else if (detail && typeof v === "string" && values.length < 12) {
          const t = v.trim();
          if (t.length >= 4 && t.length <= 60 && /[a-z]{3}/i.test(t)) values.push(t);
        }
      }
      if (!name || lat === null || lon === null) return;
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
      const key = `${name}|${lat}|${lon}`;
      if (seen.has(key)) return;
      seen.add(key);
      const point = { name: name.slice(0, 90), lat, lon, id: ident || undefined };
      if (detail) { point.feed = feedAt; point.values = values; }
      out.push(point);
    };
    const walk = (node, depth) => {
      if (out.length >= limit || depth > 6 || !node || typeof node !== "object") return;
      if (Array.isArray(node)) { for (const x of node) walk(x, depth + 1); return; }
      consider(node);
      for (const v of Object.values(node)) if (v && typeof v === "object") walk(v, depth + 1);
    };
    // Bodies are kept to a size, so a big feed arrives cut off mid-object and
    // will not parse - which is every feed worth reading here: the USGS
    // dashboard's gauge list is far past the limit. Where the JSON is whole,
    // walk it; where it is truncated, read the text, which does not care
    // that the last record is missing its closing brace.
    const fromText = (text) => {
      const re = /"([A-Za-z_]*(?:name|title|label|nm)[A-Za-z_]*)"\s*:\s*"([^"\\]{3,90})"/gi;
      let m;
      while ((m = re.exec(text)) && out.length < limit) {
        const name = m[2].trim();
        if (!name || /^https?:/i.test(name)) continue;
        const window = text.slice(Math.max(0, m.index - 400), m.index + 400);
        const lat = window.match(/"(?:lat|latitude|dec_lat_va)"\s*:\s*"?(-?\d{1,3}\.\d+)"?/i);
        const lon = window.match(/"(?:lon|lng|long|longitude|dec_long_va)"\s*:\s*"?(-?\d{1,3}\.\d+)"?/i);
        if (!lat || !lon) continue;
        const la = Number(lat[1]), lo = Number(lon[1]);
        if (Math.abs(la) > 90 || Math.abs(lo) > 180) continue;
        const key = `${name}|${la}|${lo}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const id = window.match(/"(?:siteNumber|site_no|siteId|nwisId|id)"\s*:\s*"?([A-Za-z0-9_-]{3,24})"?/i);
        const point = { name: name.slice(0, 90), lat: la, lon: lo, id: id ? id[1] : undefined };
        if (detail) { point.feed = feedAt; point.values = []; }
        out.push(point);
      }
    };
    for (const feed of (capturedFeeds({ includeBodies: true }).feeds || [])) {
      feedAt += 1;
      const body = feed.body;
      if (typeof body === "string") {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch (e) { /* truncated */ }
        if (parsed) walk(parsed, 0); else fromText(body);
      } else if (body && typeof body === "object") walk(body, 0);
      if (out.length >= limit) break;
    }
    return { count: out.length, points: out };
  }

  // The one whose name was asked for. Scored rather than matched exactly,
  // because a gauge is written "SALMON RIVER AT WHITE BIRD ID" and nobody
  // types that.
  function findCapturedPoint(wanted) {
    const words = norm(wanted).split(/[^a-z0-9]+/).filter((w) => w.length > 2);
    if (!words.length) return null;
    let best = null, bestScore = 0;
    for (const p of capturedPoints().points) {
      const hay = norm(p.name);
      let score = 0;
      for (const w of words) if (hay.includes(w)) score += 1;
      if (score === words.length) score += 2;          // every word named
      if (score > bestScore) { best = p; bestScore = score; }
    }
    return bestScore >= words.length ? best : null;
  }

  function mapFeatureOpen(index) {
    const found = mapFeatures({ limit: 200 });
    const feature = (found.features || [])[index];
    if (!feature) throw new Error(`no map feature at ${index} (this map has ${(found.features || []).length})`);
    if (feature.selector) {
      const el = deepQuery(feature.selector);
      if (el) { realClick(el); return { clicked: feature.label, via: "marker" }; }
    }
    // No element: ask the map itself.
    const info = mapInfo();
    const map = (info.jsInstanceReachable && lastMapInstance) || (window.L && window.L.__wcMap) || null;
    if (map && feature.lat != null && typeof map.setView === "function") {
      map.setView([feature.lat, feature.lon], Math.max(map.getZoom ? map.getZoom() : 8, 10));
      if (typeof map.openPopup === "function" && feature.popup) map.openPopup(feature.popup);
      return { movedTo: feature.label || `${feature.lat}, ${feature.lon}`, via: "map instance" };
    }
    throw new Error(`"${feature.label || "that point"}" is drawn by the map, not placed in the page, and this map exposes no way to open it`);
  }

  // Reach a point the map drew rather than placed. Pans the map where the
  // page exposes an instance, and reports the point either way - a name, a
  // coordinate and whatever the feed called its id is an answer even when
  // nothing can be pressed, which on a canvas map is the usual case.
  function openCapturedPoint(name) {
    const point = findCapturedPoint(name);
    if (!point) return { found: false, asked: name };
    return { found: true, ...point, movedMap: moveMapTo(point) };
  }
  function moveMapTo(point) {
    const info = mapInfo();
    const map = (info.jsInstanceReachable && lastMapInstance) || (window.L && window.L.__wcMap) || null;
    try {
      // An instance found but never shown ("Set map center and zoom first")
      // throws here, and is not the map on the screen.
      if (map && typeof map.setView === "function") {
        map.setView([point.lat, point.lon], Math.max(map.getZoom ? map.getZoom() : 8, 10));
        return true;
      } else if (map && typeof map.flyTo === "function") {
        map.flyTo({ center: [point.lon, point.lat], zoom: 10 }); return true;
      } else if (map && typeof map.setCenter === "function") {
        map.setCenter([point.lon, point.lat]); return true;
      }
    } catch (e) { /* a map that will not move is still a point worth reporting */ }
    return false;
  }

  /* "Select Hoover Dam on the map" - the thing itself, chosen the way the page
   * lets a person choose it. In order:
   *   1. a marker that carries the name (a labelled element);
   *   2. a marker that does not, paired with its record in the page's own map
   *      data by where it sits - kept only where every record lands on a
   *      marker, and pressed only if the press visibly does something;
   *   3. the page's own listing of it - a results row called that - which is
   *      how a list-and-map page selects (the National Inventory of Dams
   *      draws its results as inert circles and opens a dam from its row);
   *   4. otherwise the map is moved to the point, as openCapturedPoint did.
   * `names` are tried in order: what was said, then what the search before
   * it was for ("search for hoover dam and select it on the map").
   */
  const flatName = (t) => norm(String(t || "")).replace(/[^a-z0-9]+/g, " ").trim();
  // Exact name first, then every word said, shortest first: "Hoover Dam" over
  // "Gladys Meador Hoover Dam", and both over nothing.
  const nameRank = (said, text) => {
    const s = flatName(said), t = flatName(text);
    if (!s || !t) return 0;
    if (t === s) return 3;
    const words = s.split(" ").filter((w) => w.length > 1);
    if (words.length && words.every((w) => (` ${t} `).includes(` ${w} `))) return 2;
    return 0;
  };
  // What a press that did something leaves behind: a new address, a popup
  // or dialog, or a handful of new elements. Not the page's text - a map's
  // coordinate readout changes that whenever the pointer passes over it.
  const mapPressSignal = () => ({ href: location.href,
    popups: document.querySelectorAll(".leaflet-popup, .mapboxgl-popup, .maplibregl-popup, .ol-popup, .esri-popup__main-container, .gm-style-iw, [role=dialog]").length,
    elements: document.getElementsByTagName("*").length });
  const pressDidSomething = (a, b) => a.href !== b.href || a.popups !== b.popups || Math.abs(a.elements - b.elements) >= 5;
  const pressAtCentre = (el) => {
    const r = el.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, view: window };
    for (const [Ctor, type] of [[PointerEvent, "pointerover"], [MouseEvent, "mouseover"], [PointerEvent, "pointerdown"], [MouseEvent, "mousedown"],
      [PointerEvent, "pointerup"], [MouseEvent, "mouseup"], [MouseEvent, "click"]]) el.dispatchEvent(new Ctor(type, o));
  };
  // Unlabelled markers matched to records by position. The map's projection
  // is not known, so both usual ones are tried; a fit is accepted only where
  // the two axes agree on the scale and every record lands on a marker.
  function pairMarkers(points, markers) {
    if (points.length < 2 || points.length !== markers.length) return null;
    const centres = markers.map((el) => { const r = el.getBoundingClientRect(); return { el, x: r.left + r.width / 2, y: r.top + r.height / 2, size: Math.max(r.width, r.height) }; });
    const rad = (d) => d * Math.PI / 180;
    const projections = [(lat) => Math.log(Math.tan(Math.PI / 4 + rad(Math.max(-85, Math.min(85, lat))) / 2)), (lat) => rad(lat)];
    for (const proj of projections) {
      const P = points.map((p) => ({ x: rad(p.lon), y: proj(p.lat) }));
      const span = (arr, k) => Math.max(...arr.map((v) => v[k])) - Math.min(...arr.map((v) => v[k]));
      const sx = span(P, "x") > 1e-6 ? span(centres, "x") / span(P, "x") : null;
      const sy = span(P, "y") > 1e-6 ? span(centres, "y") / span(P, "y") : null;
      const s = sx || sy;
      if (!s || (sx && sy && Math.abs(sx - sy) / Math.max(sx, sy) > 0.05)) continue;
      const ax = Math.min(...centres.map((c) => c.x)) - s * Math.min(...P.map((v) => v.x));
      const ay = Math.min(...centres.map((c) => c.y)) + s * Math.max(...P.map((v) => v.y));
      const tol = Math.max(4, 0.6 * Math.max(...centres.map((c) => c.size)));
      const pairs = P.map((v) => {
        const x = ax + s * v.x, y = ay - s * v.y;
        let best = null, bestD = Infinity;
        for (const c of centres) { const d = Math.hypot(c.x - x, c.y - y); if (d < bestD) { bestD = d; best = c; } }
        return bestD <= tol ? best : null;
      });
      if (pairs.every(Boolean)) return pairs;
    }
    return null;
  }

  async function selectOnMap(names) {
    const said = (Array.isArray(names) ? names : [names]).map((n) => String(n || "").trim()).filter(Boolean);
    if (!said.length) return { found: false };
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const containers = deepQueryAll(".leaflet-container, .mapboxgl-map, .maplibregl-map, .ol-viewport, .gm-style, .esri-view").filter(isVisible);
    const points = capturedPoints({ detail: true }).points;
    for (const name of said) {
      // 1. A marker that says what it is.
      const labelled = (mapFeatures({ limit: 200 }).features || []).filter((f) => f.selector && f.label && nameRank(name, f.label) === 3);
      if (labelled.length) {
        const el = deepQuery(labelled[0].selector);
        if (el) {
          const before = mapPressSignal();
          pressAtCentre(el);
          await wait(700);
          return { found: true, name: labelled[0].label, via: "marker", pressed: true, changed: pressDidSomething(before, mapPressSignal()), alsoNamed: labelled.length - 1 };
        }
      }
      // The records called this, best name first.
      const ranked = points.map((p) => ({ p, rank: nameRank(name, p.name) })).filter((x) => x.rank);
      const top = ranked.length ? Math.max(...ranked.map((x) => x.rank)) : 0;
      const matches = ranked.filter((x) => x.rank === top).map((x) => x.p)
        .sort((a, b) => a.name.length - b.name.length);
      const shortest = matches.length ? matches[0].name.length : 0;
      const named = matches.filter((p) => p.name.length === shortest);
      // The page's own rows called this - repeated siblings, not a heading
      // or the search box echoing it - in the order the page lists them.
      const rows = [];
      if (containers.length) {
        for (const el of document.querySelectorAll("body *")) {
          if (rows.length >= 40) break;
          if (el.children.length > 2 || /^(?:SCRIPT|STYLE|INPUT|TEXTAREA|SELECT|OPTION|TITLE)$/.test(el.tagName)) continue;
          const text = String(el.textContent || "").trim();
          if (!text || text.length > 90 || !isVisible(el) || containers.some((c) => c.contains(el))) continue;
          const want = named.length ? named[0].name : name;
          if (nameRank(want, text) !== 3 && nameRank(name, text) !== 3) continue;
          if (rows.some((r) => r.name.contains(el) || el.contains(r.name))) continue;
          // The row: the nearest holder that has look-alike siblings.
          let row = null;
          for (let n = el.parentElement, d = 0; n && n !== document.body && d < 6; n = n.parentElement, d++) {
            const kin = n.parentElement ? [...n.parentElement.children].filter((k) => k !== n && k.tagName === n.tagName && k.className === n.className) : [];
            if (kin.length >= 1) { row = n; break; }
          }
          if (row) rows.push({ name: el, row, spelt: named.some((p) => p.name === text), text: String(row.innerText || row.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160) });
        }
        // A row spelt as the record spells it before one that only matches
        // in lower case - the search box's own echo of what was typed.
        rows.sort((a, b) => (b.spelt ? 1 : 0) - (a.spelt ? 1 : 0));
      }
      // Several records with the one name: the one the page lists first, by
      // the values of its own that row shows.
      let point = named[0] || null;
      let sure = named.length === 1;
      if (named.length > 1 && rows.length) {
        const rowText = flatName(rows[0].text);
        const carried = named.filter((p) => (p.values || []).some((v) => flatName(v).length > 3 && rowText.includes(flatName(v))));
        if (carried.length === 1) { point = carried[0]; sure = true; }
      }
      // 2. The record's own marker, where the markers can be paired - and
      // only for a record known to be the one meant.
      if (point && sure && containers.length) {
        const markers = containers.flatMap((c) => [...c.querySelectorAll("path.leaflet-interactive, .leaflet-marker-icon, [class*=marker]:not([class*=pane]):not([class*=cluster]):not([class*=shadow])")])
          .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.width < 48 && r.height > 0 && r.height < 48 && isVisible(el); });
        const group = points.filter((p) => p.feed === point.feed);
        const pairs = pairMarkers(group, markers);
        const mine = pairs && pairs[group.indexOf(point)];
        // Pressed only where no other record of a different name sits on it.
        const crowded = mine && group.some((p, i) => pairs[i] === mine && flatName(p.name) !== flatName(point.name));
        if (mine && !crowded) {
          const before = mapPressSignal();
          pressAtCentre(mine.el);
          await wait(700);
          if (pressDidSomething(before, mapPressSignal())) {
            return { found: true, name: point.name, lat: point.lat, lon: point.lon, id: point.id, via: "marker", pressed: true, changed: true, alsoNamed: named.length - 1 };
          }
        }
      }
      // 3. Its row in the page's own list.
      if (rows.length) {
        const pick = rows[0];
        const before = mapPressSignal();
        realClick(pick.name);
        await wait(900);
        return { found: true, name: String(pick.name.textContent || "").trim().slice(0, 90), detail: pick.text,
          lat: point ? point.lat : undefined, lon: point ? point.lon : undefined, id: point ? point.id : undefined,
          via: "list", pressed: true, changed: pressDidSomething(before, mapPressSignal()), alsoNamed: rows.length - 1 };
      }
      // 4. The map moved to it.
      if (point) return { found: true, ...point, feed: undefined, values: undefined, via: "moved", pressed: false, movedMap: moveMapTo(point), alsoNamed: named.length - 1 };
    }
    return { found: false, asked: said[0] };
  }

  const READERS = [
    { name: "readThisPage", description: "Read what this page currently shows: its tables, labelled values, readouts and headings, as structured data.", run: () => readPage() },
    { name: "listPageControls", description: "List every control on this page with its label and kind - useful for deciding what to do next.", run: () => inventory() },
    { name: "listPageDataRequests", description: "List the data requests this page has made, which is where a chart's real numbers come from when the chart is a canvas.", run: () => capturedFeeds() },
    { name: "findMapPoint", description: "Find a named point on this page's map - a gauge, station or site - by name, using the data the map itself was drawn from. Works where the map is a canvas and its points cannot be clicked.", run: () => capturedPoints({ limit: 40 }) },
    { name: "readMapPoints", description: "Read the points on this page's map - their names, coordinates and data - whether they are real elements or drawn by the map library.", run: () => mapFeatures() },
  ];

  // The descriptors, built without touching navigator/document.modelContext.
  //
  // Registration needs that API and most browsers do not have it yet, but the
  // descriptors are useful with or without it: they are what a model should be
  // choosing between. Deriving them separately means a local model gets named,
  // schema'd tools on any browser, and registration becomes the extra step it
  // actually is rather than a precondition.
  const PAGE_TOOLS = new Map();

  // The cap used to be 40, applied in DOM order - so on a federal site whose
  // header carries fifty branding links, every real control was cut before
  // anything looked at it, and "click national hydrologic discussion" found
  // only the banner. Descriptors are cheap objects; the caps that matter are
  // the model's list, which agentTools ranks before trimming, and
  // registration, which stays small on purpose.
  function pageToolDescriptors({ max = 250 } = {}) {
    PAGE_TOOLS.clear();
    const out = [];
    const add = (name, description, inputSchema, execute) => {
      if (PAGE_TOOLS.has(name)) return;
      PAGE_TOOLS.set(name, { name, description, inputSchema, execute });
      out.push({ name, description, inputSchema });
    };

    for (const r of READERS) {
      add(r.name, r.description, { type: "object", properties: {} }, async () => r.run());
    }
    // Hidden controls included: a checkbox behind a closed panel is a
    // control an agent should be able to use, and its runner opens the
    // panel first. Visible ones still come first, since a page usually
    // means what it is showing.
    const inv = inventory({ includeHidden: true });
    const usable = (inv.controls || [])
      // Disabled is not a tool. Offering one means an agent calls it, the
      // click lands on nothing, and the result reports success - the exact
      // shape of wrong answer this project keeps removing.
      .filter((c) => c.label && c.selector && c.confidence !== "low" && !c.disabled)
      .sort((a, b) => (a.hidden ? 1 : 0) - (b.hidden ? 1 : 0))
      .slice(0, max);
    for (const c of usable) {
      add(toolName(c.label, verbFor(c)),
        `${c.label} - ${c.kind || "control"} on this page`.slice(0, 160),
        schemaFor(c), runnerFor(c));
    }
    // Each named point on the map, as its own tool. Same shape as a control:
    // named after itself, no selector in the schema, runner knows how to
    // reach it.
    let all = [];
    try { all = mapFeatures({ limit: 40 }).features || []; } catch (e) { all = []; }
    // The index is into the list mapFeatureOpen reads, unfiltered.
    const points = all.map((f, index) => ({ f, index })).filter((x) => x.f.label);
    points.slice(0, 20).forEach(({ f, index }) => {
      add(toolName(f.label, "open"),
        `${String(f.label).slice(0, 80)} - a point on this page's map`,
        { type: "object", properties: {} },
        async () => mapFeatureOpen(index));
    });

    return { tools: out, fromControls: usable.length, mapPoints: points.length, url: location.href };
  }

  // Run one by name. The selector never left this file, so a caller - model
  // or agent - names the thing it wants and nothing else.
  // A real implementation may hand back the MCP content envelope rather than
  // whatever the tool returned. The runners report a control's own before and
  // after, and verification depends on those fields surviving the trip.
  const unwrapMcp = (out) => {
    if (!out || typeof out !== "object" || !Array.isArray(out.content)) return out;
    const text = out.content.map((c) => c && c.text).filter(Boolean).join("\n");
    if (!text) return out;
    try { return JSON.parse(text); } catch (e) { return { text }; }
  };

  async function pageToolCall(name, args) {
    if (!PAGE_TOOLS.size) pageToolDescriptors();
    const tool = PAGE_TOOLS.get(name);
    if (!tool) {
      throw new Error(`no tool named "${name}" on this page (have: ${[...PAGE_TOOLS.keys()].slice(0, 8).join(", ")}...)`);
    }

    // Drive the page through the documented interface rather than around it.
    // The tools were published to modelContext and then never used: every
    // action went down a private path, so the protocol was a claim we made
    // rather than one we relied on, and a fault in the published tools would
    // have surfaced in somebody else's agent instead of in our own testing.
    // Going through it means our own driving is the proof that anyone else's
    // works.
    //
    // Never at the cost of the action itself. If the API is missing, has not
    // been given this tool, or throws, the direct call still happens - a
    // protocol that cannot be relied on is not a reason to fail a click.
    const api = mcpApi();
    if (api && typeof api.executeTool === "function"
        && MCP_REGISTRY.some((t) => t.name === name)) {
      try {
        const out = unwrapMcp(await api.executeTool(name, JSON.stringify(args || {})));
        if (out && typeof out === "object") return { ...out, ranVia: `${mcpApiName()}.executeTool` };
        return out;
      } catch (e) { /* fall through to the direct call */ }
    }
    return tool.execute(args || {});
  }

  // Everything the page offers, not the first forty. The cap was borrowed
  // from what a model can be shown at once, which is a different thing
  // entirely: a registry is not a prompt, and an agent reading this page
  // should see what the page can do rather than an arbitrary slice of it.
  // Live on water.noaa.gov that slice was 91 of 160, and only 91 because
  // several passes each added another forty.
  function mcpPublishControls({ max = 250 } = {}) {
    // Provide the surface if nothing else does. Without this, every derived
    // tool stayed private to the extension on every browser that ships no
    // modelContext - which is all of them but Edge.
    const installed = mcpInstall();
    const api = mcpApi();
    if (!api || typeof api.registerTool !== "function") {
      return { registered: 0, note: `this browser has no ${mcpApiName()}.registerTool` };
    }
    const taken = new Set(MCP_REGISTRY.map((t) => t.name));
    const names = [];
    const add = (def) => {
      if (taken.has(def.name)) return;
      try {
        def.declaredBy = "extension";
        api.registerTool(def);
        // The registry belongs to registerTool. Where that is the polyfill
        // it has already recorded this - pushing again put every tool in
        // twice, which a cap of forty kept small enough never to notice:
        // 105 tools published, 210 listed back.
        if (!MCP_REGISTRY.some((t) => t.name === def.name)) MCP_REGISTRY.push(def);
        taken.add(def.name);
        names.push(def.name);
      } catch (e) { /* duplicate or rejected schema - keep going */ }
    };

    // Same descriptors the model is offered, so the two can never drift.
    // Built at full size, not at the publishing cap: pageToolDescriptors
    // clears and rebuilds the callable set, so asking it for 40 tools here
    // deleted the other 210 - "click archive" stopped existing the moment
    // publishing began to succeed. What gets registered is capped; what the
    // page can do is not.
    const built = pageToolDescriptors();
    for (const d of built.tools.slice(0, max)) {
      const impl = PAGE_TOOLS.get(d.name);
      add({ name: d.name, description: d.description, inputSchema: d.inputSchema, execute: impl.execute });
    }
    return {
      registered: names.length, names, fromControls: built.fromControls,
      via: mcpApiName(),
      polyfilled: !!(installed && installed.installed),
      note: installed && installed.installed
        ? "this browser ships no modelContext, so the standard surface was provided"
        : "",
    };
  }

  // The page's own words, and not the page's own code.
  //
  // This was textContent on <body>, which concatenates everything including
  // the contents of every <script> and <style> - so on a page with inline
  // scripts the sample handed to the model was JavaScript source. It cost
  // the whole sample, twice over: once in the four thousand characters read
  // here, and again in the summary budget downstream, both of which exist to
  // carry what the page says.
  /* findPassages(question) - the sentences on the page that bear on it.
   *
   * The model was shown the same summary of a page whatever it was asked -
   * tables and readouts, cut at a couple of thousand characters - and the
   * answers to most questions about a page are in its prose. On a USGS
   * monitoring location: "what is the datum of this gage" (37.04 ft, in the
   * station description), "which reservoirs affect low flow" (Stony River,
   * Savage River, Jennings Randolph), "what does it say about turbidity
   * above 1,000 FNU", "how many continuous data types" (19). None of those
   * reached the model, so no model could have answered them.
   *
   * The page's whole readable text, split into sentences and scored by the
   * question's distinctive words - a word few sentences use counts for more
   * than one most of them do - best few returned, best first.
   */
  const PASSAGE_SKIP = new Set(("the a an and or of to in on at by for from with is are was were be been this that these those " +
    "what which who whom when where why how does do did has have had can could would should will it its page according " +
    "tell me about there their them they you your please show explain describe say says said here any all " +
    // What the whole page is about, so no sentence on it is picked out by
    // it: on a gauge's own page "gauge" ranked every "Gage height" line above
    // the [Discontinued] ones "which data types at this gauge have been
    // discontinued" was asking for.
    "gauge gage site station").split(" "));
  function findPassages(question, { limit = 4, size = 300 } = {}) {
    const text = readableBodyText(document.body || document.documentElement, 400000);
    const qWords = [...new Set(norm(question).split(/[^a-z0-9.,]+/)
      .map((w) => w.replace(/[.,]+$/, "")).filter((w) => w.length > 1 && !PASSAGE_SKIP.has(w)))];
    if (!qWords.length || !text) return { count: 0, passages: [] };
    // Sentences, with long runs of label text cut to a readable size - in
    // overlapping windows, so an answer is never split between two of them.
    const pieces = [];
    for (const s of text.split(/(?<=[.!?])\s+(?=[A-Z0-9])/)) {
      if (s.length <= size) { pieces.push(s.trim()); continue; }
      for (let i = 0; i < s.length - size / 2; i += size / 2) pieces.push(s.slice(i, i + size).trim());
    }
    // "Located" finds LOCATION, "gauge" finds gage.
    const stem = (w) => (w.length > 5 ? w.replace(/(ations?|ions?|ed|ing|ies|es|s)$/, "") : w.replace(/s$/, ""));
    const ALSO = { gauge: "gage", gage: "gauge", gauges: "gages" };
    const hasWord = (piece, w) => {
      const p = piece.toLowerCase();
      return p.includes(w) || (w.length > 3 && p.includes(stem(w))) || (!!ALSO[w] && p.includes(ALSO[w]));
    };
    // How many sentences use each word: a word on half the page names nothing.
    const df = new Map(qWords.map((w) => [w, pieces.filter((p) => hasWord(p, w)).length]));
    const scored = [];
    pieces.forEach((p, i) => {
      if (p.length < 20) return;
      let score = 0, matched = 0;
      for (const w of qWords) {
        if (!hasWord(p, w)) continue;
        matched++;
        // A word in a third of the sentences says almost nothing; one in a
        // handful says what the question is about. Three common words used to
        // outweigh the one rare one: "which data types have been discontinued"
        // ranked "data type ... gage height" lines above the [Discontinued] one.
        const idf = Math.max(0, Math.log(pieces.length / (1 + df.get(w))));
        score += df.get(w) / pieces.length < 0.03 ? idf * 2 : idf;
      }
      if (matched) scored.push({ i, p, score, matched });
    });
    // At least two of the question's words where it has two to give - or its
    // rarest one, which alone says what is asked: "which data types have been
    // discontinued" is answered by sentences marked [Discontinued] that share
    // no other word with it.
    const need = qWords.length >= 2 ? 2 : 1;
    const rarest = qWords.filter((w) => df.get(w) > 0).sort((a, b) => df.get(a) - df.get(b))[0];
    const best = scored.filter((x) => x.matched >= need || (rarest && hasWord(x.p, rarest)))
      .sort((a, b) => b.score - a.score);
    const seen = new Set();
    const out = [];
    for (const x of best) {
      const key = x.p.slice(0, 80);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(x);
      if (out.length >= limit) break;
    }
    // Best first, so a reader that has to cut drops the weakest.
    return { count: out.length, passages: out.map((x) => x.p) };
  }

  function readableBodyText(root, limit) {
    const SKIP = /^(script|style|noscript|template|svg|iframe)$/i;
    let out = "";
    const walk = (n) => {
      if (!n || out.length >= limit) return;
      if (n.nodeType === 3) { out += n.nodeValue || ""; return; }
      if (n.nodeType !== 1) return;              // comments and the rest are not text
      if (SKIP.test(n.nodeName)) return;
      // Hidden text is not what the page shows. Google Maps keeps its
      // keyboard-shortcut help in a closed dialog on every page it draws,
      // and this read it out as the page's own words.
      if (n.hidden || (n.getAttribute && n.getAttribute("aria-hidden") === "true")) return;
      try {
        const cs = getComputedStyle(n);
        if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return;
      } catch (e) { /* no layout here: read it */ }
      // A space per element boundary, for the same reason readableTextOf
      // puts one there: without it this sample read "Latest value7.45
      // ftProvisional TimeResult 2026-09-25 12:503.09", which is the page's
      // words with the word boundaries taken out. It is the fallback shown
      // to the model on any page with no structured data in it, so it is
      // exactly the text that has to be legible.
      out += " ";
      for (const c of n.childNodes) walk(c);
      out += " ";
    };
    walk(root);
    return out.replace(/\s+/g, " ").trim().slice(0, limit);
  }

  /* Why there is nothing to read, where there is nothing to read.
   *
   * "No data" and "the data is a picture" are different answers, and only
   * the second tells somebody what to do about it. The U.S. Drought
   * Monitor states its whole result as a map image beside a colour legend:
   * every value a person can see is painted, and the page's own DOM
   * genuinely carries none of them. Answering that with silence made the
   * model look broken when it was being accurate.
   */
  function noteFor({ tables, pairs, readouts, chart }) {
    if (tables.length || pairs.length || readouts.length || chart.svgCharts.length) return undefined;
    if (chart.canvasCount) {
      return `no readable data in the DOM - this page draws to ${chart.canvasCount} canvas element(s),`
        + " whose contents are pixels, not elements";
    }
    // A picture big enough to be the point of the page, rather than a logo.
    // Measured where there is layout to measure, and judged on what the
    // markup says where there is not - an image that has not loaded reports
    // zero for everything, and so does every element in a document that was
    // parsed but never rendered.
    const big = deepQueryAll("img").filter((im) => {
      if (!readableIn(im)) return false;
      const src = String(im.getAttribute("src") || "");
      const alt = String(im.getAttribute("alt") || "").trim();
      // Furniture, whatever size it reports.
      if (/logo|icon|spacer|banner|avatar|footer|seal/i.test(src + " " + alt)) return false;
      const r = im.getBoundingClientRect ? im.getBoundingClientRect() : null;
      const w = (r && r.width) || im.naturalWidth || Number(im.getAttribute("width")) || 0;
      const h = (r && r.height) || im.naturalHeight || Number(im.getAttribute("height")) || 0;
      // Either it measures like the point of the page, or it is described
      // like it. Size alone is not enough to rely on: an image that has not
      // finished loading reports nothing, and a document that was parsed
      // rather than rendered reports nothing for everything. A described
      // image on a page that yielded no data at all - which is the only way
      // execution reaches here - is the thing being asked about.
      if (w >= 300 && h >= 200) return true;
      return alt.length >= 8;
    });
    if (big.length) {
      const named = big.map((im) => (im.getAttribute("alt") || "").trim()).filter(Boolean)[0];
      return `no readable data in the DOM - what this page shows is an image${
        named ? ` ("${named.slice(0, 60)}")` : ""}, so its values are painted rather than written`
        + " - a data or download page on this site will have the numbers";
    }
    return undefined;
  }

  function readPage() {
    const chart = readChartText();
    // Both kinds: the ones marked up as tables and the ones a page only
    // declares through roles.
    const tables = readTables().concat(readAriaTables());
    const pairs = readPairs();
    const readouts = readReadouts();
    // A bounded sample of the page's own text. Some pages state their subject
    // in prose rather than a heading - "0 miles N of Hermantown, MN" - and
    // without this there is no way to tell such a page is about that place.
    const bodyText = readableBodyText(document.body || document.documentElement, 4000);

    return {
      url: location.href,
      title: document.title,
      text: bodyText,
      headings: deepQueryAll("h1, h2").filter(isVisible).map(textOf).filter(Boolean).slice(0, 12),
      // What images say of themselves: a logo is often the only place a
      // site spells out its own name - "ECHO: Enforcement and Compliance
      // History Online".
      imageText: deepQueryAll("img[alt]").filter(isVisible).map((i) => String(i.getAttribute("alt") || "").replace(/\s+/g, " ").trim())
        .filter((a) => a.length >= 8 && a.length <= 160).slice(0, 20),
      tables,
      pairs,
      readouts,
      labelledNumbers: readLabelledNumbers(),
      chart,
      // Said plainly, because "found nothing" and "the data is painted onto a
      // canvas and cannot be read from the DOM at all" are different answers.
      note: noteFor({ tables, pairs, readouts, chart }),
    };
  }

  const GENERIC = {
    inventory,
    peekClosed,
    menuNamedIn,
    setRequest, cameSince,
    readPage,
    submit,
    submitWhenReady,
    waitForSelector,
    readControl,
    restore,
    goBack,
    scrollToElement,
    settle, busyNow,
    pageSignature,
    signatureDiff,
    hoverSeries,
    mapFeatures,
    readUrl,
    pageLinks,
    capturedFeeds, findPassages,
    capturedFeed,
    mapInfo,
    // What was clicked, in words. realClick hands back the element because
    // callers inside this file use it; nothing outside can receive one.
    click: (selector) => {
      // A click was the one primitive with nothing to report, which is why
      // "it worked and there was nothing left to change" and "it silently
      // failed" reached the caller as the same observation - and why three
      // separate reports blamed the model for actions it had got right.
      //
      // A link or a plain button genuinely has no state, and this does not
      // invent one for them. But a disclosure, a toggle button, a tab and a
      // details element all carry theirs on the element being clicked, and
      // that is most of what a government site is built from.
      // aria-expanded first, and marked, because opening a thing is not the
      // same as doing the thing. A press that expands an accordion changes
      // the page and reports its own state honestly, and a caller reading
      // only "it changed" would call the job done having switched nothing
      // on - which is how "click flood inundation" reports success while
      // the layer stays off, three levels down inside the panel it opened.
      const STATEFUL = ["aria-expanded", "aria-pressed", "aria-selected", "aria-checked"];
      const isDoor = (n) => !!(n && n.getAttribute
        && (n.getAttribute("aria-expanded") !== null
          || String(n.tagName || "").toLowerCase() === "summary"));
      const stateOf = (n) => {
        if (!n || !n.getAttribute) return undefined;
        for (const a of STATEFUL) {
          const v = n.getAttribute(a);
          if (v !== null && v !== undefined) return v;
        }
        const tag = String(n.tagName || "").toLowerCase();
        if (tag === "details") return String(!!n.open);
        // The state of a <details> lives on the parent, while the thing
        // anyone clicks is its <summary>.
        if (tag === "summary" && n.parentElement
          && String(n.parentElement.tagName || "").toLowerCase() === "details") {
          return String(!!n.parentElement.open);
        }
        if ((n.type === "checkbox" || n.type === "radio") && typeof n.checked === "boolean") {
          return String(n.checked);
        }
        return undefined;
      };
      const before = typeof selector === "string" ? deepQuery(selector) : selector;
      const was = stateOf(before);
      // Its look, where it carries no state to compare. A layer item on
      // City-FIDAP says nothing in its attributes when switched on; it turns
      // blue. Read as "no change", every layer the agent turned on was
      // reported as not having worked.
      const lookOf = (n) => {
        if (!n || !n.getAttribute) return "";
        const parts = [];
        for (const x of [n, n.firstElementChild, n.parentElement]) {
          if (!x) continue;
          parts.push(String(x.className && x.className.baseVal !== undefined ? x.className.baseVal : x.className || ""));
          try { const cs = getComputedStyle(x); parts.push(cs.backgroundColor, cs.color, cs.fontWeight); } catch (e) { /* no style */ }
        }
        return parts.join("|");
      };
      // A press the request says is already done is not made. Pressing a
      // layer that is off, asked to turn it off, switches it on; pressing
      // an open section, asked to open it, shuts it.
      const opened = before && was === undefined ? expandedOf(before) : undefined;
      const lit = before && was === undefined && opened === undefined ? litOf(before) : undefined;
      // Only where no attribute says it - those the caller weighs already.
      const known = was !== undefined ? undefined : opened !== undefined ? opened : lit;
      const asked = before && typeof known === "boolean" ? askedStateFor(rawLabelOf(before), { door: opened !== undefined }) : null;
      const words = opened !== undefined ? ["shut", "open"] : ["off", "on"];
      if (asked !== null && known === asked) {
        const st = words[asked ? 1 : 0];
        return { clicked: String(before.tagName || "").toLowerCase(), label: rawLabelOf(before) || undefined,
          control: rawLabelOf(before) || undefined, was: st, now: st, itChanged: false, already: true };
      }
      const lookWas = was === undefined ? lookOf(before) : "";
      const el = realClick(before || selector);
      const report = (now, lookChanged) => ({
        clicked: String(el.tagName || "").toLowerCase(),
        label: String(el.textContent || el.value || "").trim().slice(0, 80) || undefined,
        ...(opened !== undefined && before.isConnected && expandedOf(before) !== opened
          ? { control: rawLabelOf(before) || undefined, was: words[+opened], now: words[+!opened], itChanged: true, how: "click", opened: !opened }
          : lit !== undefined && lookChanged && litOf(before) !== lit
          ? { control: rawLabelOf(before) || undefined, was: words[+lit], now: words[+!lit], itChanged: true, how: "look" }
          : lookChanged ? { control: rawLabelOf(before) || undefined, was: "as it was", now: "its look changed", itChanged: true, how: "look" }
          : {}),
        ...(was === undefined ? {} : {
          control: rawLabelOf(before) || undefined,
          was, now, itChanged: was !== now, how: "click",
          // Said out loud so a caller need not infer it from the attribute.
          ...(isDoor(before) ? { opened: was !== now } : {}),
        }),
      });
      if (was !== undefined || !before) return report(stateOf(before), false);
      // A look can change a beat after the press: City-FIDAP turns a layer
      // blue once its data has loaded. Read at once, every layer switched
      // on or off was reported as not having changed, and the agent went on
      // to press the next likely layer as well.
      // An item read as on or off by its look is judged by that alone: a
      // hover or focus style moving is not the layer switching.
      const lookMoved = () => before.isConnected && (lit !== undefined ? litOf(before) !== lit : lookOf(before) !== lookWas);
      const moved = () => !before.isConnected || lookMoved() || (opened !== undefined && expandedOf(before) !== opened);
      // Only something with a state to watch is waited on; a plain link's
      // press reports at once, as it always did.
      if (moved() || (lit === undefined && opened === undefined)) return report(undefined, lookMoved());
      return (async () => {
        for (let t = 0, n = opened !== undefined ? 20 : 10; t < n && !moved(); t++) await new Promise((r) => setTimeout(r, 60));
        return report(undefined, lookMoved());
      })();
    },
    clickText: (text) => clickByText(text),
    fill: (selector, text) => fill(selector, text),
    selectOption: (selector, valueOrText, add) => setSelect(selector, valueOrText, !!add),
    mcpInfo, mcpTools, mcpCall, mcpRegister, mcpPublishControls, capturedSeries, capturedFacts,
    disclosures, openDisclosure, findInSections,
    pageTools: pageToolDescriptors, pageToolCall, searchTargets, searchUrl,
    capturedPoints, findCapturedPoint, openCapturedPoint, selectOnMap,
    mcpInstall,
    check: (selector, on = true) => setChecked(selector, on),
    pickRadio: (nameOrAnything, valueOrLabel) => pickRadio(nameOrAnything, valueOrLabel),
  };

  /* An action on a remembered item opens its menu first. peekClosed noted
   * what a closed menu holds; the item itself does not exist until the menu
   * opens again, so a press sent to its address hit nothing - "where are the
   * police stations" chose Police Stations and pressed empty space. Every
   * action that takes an address goes through here: if the address names
   * nothing now and belongs to a remembered item, its menu is opened and the
   * item waited for, up to a second and a half.
   */
  // The menu a remembered item sits behind, where the item is not on the
  // page now; null otherwise, and then the action runs exactly as before.
  // The address is checked against the name: after a menu re-renders, an
  // item's old address can land on its neighbour - Flood Maps' on Drought
  // Maps - which is worse than landing on nothing.
  const stillIs = (selector, item) => { const el = deepQuery(selector); return !!el && norm(rawLabelOf(el)) === norm(item.label); };
  const rememberedOf = (selector) => {
    if (typeof selector !== "string" || !behindDoors.size) return null;
    const hits = [];
    for (const [door, d] of behindDoors) {
      for (const item of d.items) if (item.selector === selector) hits.push({ door, d, item });
    }
    // Whichever the address holds now is the one meant, and needs no door.
    if (!hits.length || hits.some((h) => stillIs(selector, h.item))) return null;
    return hits[0];
  };
  // The item as it is now, by name: a menu opened by someone else - the
  // agent, a step before - can lay its items out under other addresses.
  // Hidden ones included: a menu that slides open has its items on the page
  // a moment before they count as visible, and a press can land on them.
  const findNow = (item) => inventoryNow({ includeHidden: true }).controls.find((c) => peekKey(c) === peekKey(item));
  async function throughDoor({ door, d, item }, selector, run) {
    const showing = () => stillIs(selector, item) || findNow(item);
    // Opened only if none of its items is showing: pressing an open menu's
    // heading shuts it. Choice had opened Weather & Environment, and this
    // pressed it again, so Flood Maps was "not found".
    const opened = d.items.some((it) => findNow(it));
    if (!showing() && !opened) {
      const el = doorNow(door, d);
      if (el) realClick(el);
    }
    // Waited for either way: opened here or a moment ago by the caller, the
    // item may still be arriving.
    for (let t = 0; t < 15 && !showing(); t++) await new Promise((r) => setTimeout(r, 100));
    if (stillIs(selector, item)) return run(selector);
    const now = findNow(item);
    // Not the old address as a last resort: it holds something else now.
    // "Turn on the flood maps" opened Infrastructure by Weather &
    // Environment's old address, then pressed whatever sat at Flood Maps'.
    if (!now) throw new Error(`not found: "${item.label}" is not at ${selector} any more, and its menu did not show it`);
    return run(now.selector);
  }
  // The name of what an address presses: a kept item's own, else whatever is
  // there now. A press sent by address alone is known by it, so one control
  // reached by two addresses is still one control.
  GENERIC.labelAt = (selector) => {
    for (const [, d] of behindDoors) { const it = d.items.find((x) => x.selector === selector); if (it) return it.label; }
    const el = typeof selector === "string" ? deepQuery(selector) : null;
    return el ? rawLabelOf(el) || null : null;
  };
  const PLAIN_ACTIONS = { click: GENERIC.click, check: GENERIC.check };
  for (const fn of ["click", "check", "fill", "selectOption", "pickRadio", "submitWhenReady", "readControl", "scrollToElement"]) {
    const plain = GENERIC[fn];
    if (typeof plain !== "function") continue;
    GENERIC[fn] = (selector, ...rest) => {
      const where = rememberedOf(selector);
      return where ? throughDoor(where, selector, (sel) => plain(sel, ...rest)) : plain(selector, ...rest);
    };
  }
  /* The control a press was meant for, checked by name.
   *
   * An address names a position. On City-FIDAP a menu closed between the
   * agent reading it and pressing in it; Bus Route's address then named
   * Bicycle Amenities, and the remembered menu's own address named another
   * menu. A caller that knows the name passes it, and every step is checked
   * against a name: the address is pressed only if it holds that control;
   * otherwise the control is found by name; otherwise its remembered menu -
   * itself found by name - is opened and the control waited for; otherwise
   * nothing is pressed.
   */
  const nameKey = (t) => { const w = norm(t).replace(/[^a-z0-9]+/g, " ").trim(); return w || String(t || "").replace(/\s+/g, "").trim(); };
  const nameOf = (el) => (el ? (rawLabelOf(el) || String(el.textContent || el.value || "")) : "");
  const carries = (el, expect) => {
    if (!el) return false;
    const a = nameKey(nameOf(el)); const b = nameKey(expect);
    if (!a || !b) return false;
    return a === b || (a.length > 2 && b.length > 2 && (a.includes(b) || b.includes(a)));
  };
  const byName = (expect) => {
    const want = nameKey(expect);
    if (!want) return null;
    const hits = inventoryNow({ includeHidden: true }).controls.filter((c) => nameKey(c.label) === want);
    return hits.length === 1 ? hits[0].selector : null;
  };
  // A remembered menu, by its address only while that still holds its name.
  const doorNow = (door, d) => {
    const el = deepQuery(door);
    if (!d || !d.label || carries(el, d.label)) return el;
    const s2 = byName(d.label);
    return s2 ? deepQuery(s2) : null;
  };
  {
    // Opening a menu by address is checked the same way. Callers open an
    // item's menu by the address read with it, and on a page that re-renders
    // that address can name another menu.
    const plainOpen = GENERIC.openDisclosure;
    GENERIC.openDisclosure = (selector, ...rest) => {
      const d = typeof selector === "string" ? behindDoors.get(selector) : null;
      if (!d || !d.label || carries(deepQuery(selector), d.label)) return plainOpen(selector, ...rest);
      const s2 = byName(d.label);
      if (s2) return plainOpen(s2, ...rest);
      return Promise.resolve({ opened: null, appeared: 0, notFound: `"${d.label}" is not at ${selector} any more` });
    };
  }
  const rememberedByName = (expect) => {
    for (const [door, d] of behindDoors) if (d.items.some((it) => nameKey(it.label) === nameKey(expect))) return { door, d };
    return null;
  };
  async function openAndFind(where, expect) {
    const doorEl = carries(deepQuery(where.door), where.d.label) ? deepQuery(where.door)
      : (() => { const s2 = byName(where.d.label); return s2 ? deepQuery(s2) : null; })();
    if (!doorEl) return null;
    realClick(doorEl);
    for (let t = 0; t < 15; t++) {
      await new Promise((r) => setTimeout(r, 100));
      const found = byName(expect);
      if (found && carries(deepQuery(found), expect)) return found;
    }
    return null;
  }
  const lost = (expect, selector) => new Error(`not found: "${expect}" is not at ${selector} any more, and the page shows no single control of that name`);
  const pressNamed = (plain, selector, expect, rest) => {
    if (window.__wcTrace) console.log(`[press] want "${expect}": the address holds "${nameOf(deepQuery(selector)).slice(0, 40)}"`);
    if (carries(deepQuery(selector), expect)) return plain(selector, ...rest);
    const now = byName(expect);
    if (now && carries(deepQuery(now), expect)) return plain(now, ...rest);
    const where = rememberedByName(expect);
    if (!where) throw lost(expect, selector);
    return openAndFind(where, expect).then((found) => { if (!found) throw lost(expect, selector); return plain(found, ...rest); });
  };
  {
    const click = GENERIC.click; const check = GENERIC.check;
    // Unnamed presses keep the remembered-item route above; named ones are
    // checked from the bottom, against the press itself.
    const rawClick = PLAIN_ACTIONS.click; const rawCheck = PLAIN_ACTIONS.check;
    GENERIC.click = (selector, expect) => (expect ? pressNamed(rawClick, selector, expect, []) : click(selector));
    GENERIC.check = (selector, on = true, expect) => (expect ? pressNamed((sel) => rawCheck(sel, on), selector, expect, []) : check(selector, on));
  }

  window.WC = WC;
  window.GENERIC = GENERIC;
  console.log("%cLoaded  window.WC  +  window.GENERIC  (no manifest needed)", "color:green;font-weight:bold");
  console.log([
    "GENERIC tools:",
    "  inventory()                          every control on the page, deduplicated, with selectors",
    "  mapInfo()                             is there a map, and can it be driven",
    "  click(selector)  /  clickText('Download')",
    "  fill(selector, 'text')",
    "  selectOption(selector, 'value or visible text')",
    "  check(selector, true|false)",
    "  pickRadio(nameOrAnything, 'value or label')",
  ].join("\n"));
})();

/* ---------- bridge: lets the extension call this page's manifest functions ----------
 * This file runs in the page's own JS context (the "MAIN world"), so it can see
 * window.GENERIC above, but it has no access to chrome.* APIs. It talks out via
 * postMessage; a content script in the isolated world relays that to the extension
 * background script. Function lookup walks every manifest global present, so
 * injecting a named manifest and GENERIC together works.
 */
// Replace, do not skip. A boolean guard meant a tab that was already open
// kept the bridge from whichever build first touched it: reloading the
// extension replaced window.GENERIC but left the old listener in place, so
// any fix to the bridge itself silently did not apply until the page was
// reloaded too. That is invisible from the outside and looks exactly like a
// fix that did not work.
if (window.__wcPageBridge) {
  window.removeEventListener("message", window.__wcPageBridge);
}
{
  window.__wcPageBridgeInstalled = true;

  // postMessage structured-clones its payload, and a DOM node cannot be
  // cloned. click() returns the element it clicked, so a click that worked
  // perfectly came back as "HTMLAnchorElement object could not be cloned" -
  // an action reported as a failure after it had already happened, which is
  // the one error people retry until they break something.
  //
  // Guarded here rather than at each call site so nothing a manifest returns,
  // now or later, can fail on the way home.
  const describeNode = (n) => ({
    element: String(n.tagName || "node").toLowerCase(),
    text: String(n.textContent || "").trim().slice(0, 80) || undefined,
    id: n.id || undefined,
    href: n.href || undefined,
  });
  // Bounded: an object holding a live app graph (an Angular component, say)
  // would otherwise be walked key by key with nothing to stop it.
  const postable = (v, depth = 0) => {
    if (v == null || typeof v !== "object") return v;
    if (typeof Node !== "undefined" && v instanceof Node) return describeNode(v);
    try {
      if (typeof structuredClone === "function") structuredClone(v);
      return v;
    } catch (e) {
      if (depth >= 6) return String(v);
      if (Array.isArray(v)) return v.map((x) => postable(x, depth + 1));
      const out = {};
      for (const k of Object.keys(v)) { try { out[k] = postable(v[k], depth + 1); } catch (e2) { out[k] = String(v[k]); } }
      return out;
    }
  };
  window.__wcPageBridge = async (e) => {
    if (e.source !== window) return;
    if (!e.data || e.data.channel !== "web-controls-req") return;
    const { id, fn, args } = e.data;
    try {
      // Named manifests first: a hand-written, verified implementation beats
      // GENERIC's selector-driven fallback whenever both expose the same name.
      const names = ["USGS", "SITE", "NOAA", "FCP", "GENERIC"];
      const owner = names
        .map((n) => window[n])
        .find((t) => t && typeof t[fn] === "function");
      if (!owner) throw new Error(`${fn} is not a function on any manifest loaded here (tried ${names.join(", ")})`);
      const result = await owner[fn](...(args || []));
      window.postMessage({ channel: "web-controls-res", id, ok: true, result: postable(result) }, "*");
    } catch (err) {
      window.postMessage({ channel: "web-controls-res", id, ok: false, error: String((err && err.message) || err) }, "*");
    }
  };
  window.addEventListener("message", window.__wcPageBridge);
}
