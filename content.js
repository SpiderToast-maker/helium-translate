// Injected on demand. Guard against double injection.
if (!window.__pageTranslator) {
  window.__pageTranslator = true;

  // Subtrees never translated (as text).
  const SKIP_SEL = "script,style,noscript,code,pre,textarea,input,select,option,svg,math,kbd,samp,iframe,canvas,template," +
    "[translate=no],.notranslate,#__pt-bubble,#__pt-toast,#__pt-hl,.__pt-imgwrap";
  // Elements that flow inside a sentence: text across them is sent as ONE string so it is translated in context.
  const INLINE = new Set(["a", "abbr", "b", "bdi", "bdo", "big", "cite", "data", "del", "dfn", "em", "font", "i", "ins",
    "label", "mark", "nobr", "q", "s", "small", "span", "strike", "strong", "sub", "sup", "time", "tt", "u", "var", "wbr"]);
  const ATTRS = ["placeholder", "title", "alt", "aria-label"];
  const BATCH_CHARS = 4500, BATCH_ITEMS = 100, RUN_CHARS = 3000, PARALLEL = 4;
  const HAS_LETTER = /\p{L}/u;

  const originals = new Map();   // text node -> { text, scope }
  const attrOriginals = [];      // { el, attr, text, scope }
  const sections = new Set();    // elements translated individually
  const cache = new Map();       // `${tl}\u0001${q}` -> translated html
  let pageOn = false, pageTitle = null, gen = 0, lastTl = null;
  let observer = null, pending = new Set(), flushTimer = null;
  const overlays = new Map();    // image element -> { wrap, scope, ro }

  const esc = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const ws = s => (s ? " " : "");
  const inSkip = el => !!el?.closest?.(SKIP_SEL) || !!el?.isContentEditable;

  function bgMsg(msg) {
    return new Promise(resolve => chrome.runtime.sendMessage(msg, r =>
      resolve(chrome.runtime.lastError ? { ok: false, error: chrome.runtime.lastError.message } : r || { ok: false, error: "No response" })));
  }

  function api(texts, tl) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: "translate", texts, tl }, r => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        r?.ok ? resolve(r.result) : reject(new Error(r?.error || "Translation failed"));
      });
    });
  }

  // ---------- Collecting: group text nodes into sentence-level "runs" ----------
  function collectRuns(root) {
    const runs = [];
    if (inSkip(root.nodeType === 1 ? root : root.parentElement) || originals.has(root)) return runs;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType === 1) return n.matches(SKIP_SEL) || n.isContentEditable ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
        return originals.has(n) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      }
    });
    const blockOf = n => { let e = n.parentElement; while (e && e !== root && INLINE.has(e.localName)) e = e.parentElement; return e; };
    let run = null;
    for (let n = root.nodeType === 3 ? root : walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeType === 1) { if (!INLINE.has(n.localName)) run = null; continue; }
      const b = blockOf(n);
      if (!run || run.block !== b || run.len > RUN_CHARS) { run = { block: b, nodes: [], len: 0, real: 0 }; runs.push(run); }
      const t = n.nodeValue, real = HAS_LETTER.test(t);
      run.nodes.push({ node: n, real }); run.len += t.length; if (real) run.real++;
      if (root.nodeType === 3) break;
    }
    return runs.filter(r => r.real);
  }

  function collectAttrs(root) {
    const out = [];
    if (root.nodeType !== 1) return out;
    const els = [root, ...root.querySelectorAll(ATTRS.map(a => `[${a}]`).join(",") + ",input[type=submit][value],input[type=button][value]")];
    for (const el of els) {
      if (el.closest("[translate=no],.notranslate,#__pt-bubble,#__pt-toast,#__pt-hl,script,style,svg")) continue;
      const names = el.localName === "input" && /^(submit|button)$/.test(el.type) ? [...ATTRS, "value"] : ATTRS;
      for (const a of names) {
        const v = el.getAttribute(a);
        if (v && HAS_LETTER.test(v) && !attrOriginals.some(x => x.el === el && x.attr === a)) out.push({ el, attr: a, text: v });
      }
    }
    return out;
  }

  // ---------- Units: what is actually sent to the API ----------
  // A unit is { q, apply(html) -> bool, fallback?() -> units[] }.
  function unitsForRun(run, scope, g) {
    const alive = n => g === gen && originals.get(n)?.scope === scope;
    for (const { node } of run.nodes) if (!originals.has(node)) originals.set(node, { text: node.nodeValue, scope });
    const parts = run.nodes.map(({ node, real }) => {
      const v = node.nodeValue, core = v.trim();
      return { node, real, core, lead: v.match(/^\s*/)[0], trail: v.match(/\s*$/)[0] };
    });
    const single = p => ({
      q: esc(p.core),
      apply: html => { if (alive(p.node)) p.node.nodeValue = p.lead + htmlText(html).trim() + p.trail; return true; }
    });
    const reals = parts.filter(p => p.real);
    // Only one translatable node: no tags needed. Context-only nodes stay untouched.
    if (reals.length === 1) { parts.filter(p => !p.real).forEach(p => originals.delete(p.node)); return [single(reals[0])]; }

    const q = parts.map((p, i) => p.core ? `${ws(p.lead)}<a i=${i}>${esc(p.core)}</a>${ws(p.trail)}` : " ").join("").replace(/ {2,}/g, " ");
    return [{
      q,
      apply: html => {
        const out = splitTagged(html, parts.length);
        if (!out || reals.some(p => !out[parts.indexOf(p)])) return false; // translator dropped a tag
        parts.forEach((p, i) => { if (p.real && alive(p.node)) p.node.nodeValue = p.lead + out[i] + p.trail; });
        return true;
      },
      fallback: () => reals.map(single)            // translate node by node instead
    }];
  }

  function htmlText(html) { const t = document.createElement("template"); t.innerHTML = html; return t.content.textContent; }

  // Map "<a i=0>…</a> stray <a i=1>…</a>" back to per-index strings. Stray text joins the previous tag.
  function splitTagged(html, count) {
    const t = document.createElement("template"); t.innerHTML = html;
    const out = Array(count).fill(null);
    let cur = null, last = null, pre = "";
    (function walk(n) {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) {
          const k = cur ?? last;
          if (k == null) pre += c.nodeValue; else out[k] += c.nodeValue;
        } else if (c.nodeType === 1) {
          const i = c.localName === "a" && c.hasAttribute("i") ? Number(c.getAttribute("i")) : NaN;
          if (i >= 0 && i < count) { const prev = cur; cur = i; out[i] ??= ""; walk(c); cur = prev; last = i; }
          else walk(c);
        }
      }
    })(t.content);
    const first = out.findIndex(x => x != null);
    if (first < 0) return null;
    if (pre.trim()) out[first] = pre + out[first];
    return out.map(x => (x == null ? null : x.replace(/\s+/g, " ").trim()));
  }

  function unitsFor(root, scope, g) {
    const vh = innerHeight;
    const runs = collectRuns(root);
    // Visible text first, so what you're looking at changes immediately.
    const vis = runs.map(r => { const b = r.block?.getBoundingClientRect?.(); return b && b.bottom > 0 && b.top < vh && b.height > 0 ? 0 : 1; });
    const order = runs.map((r, i) => i).sort((a, b) => vis[a] - vis[b]);
    const units = order.flatMap(i => unitsForRun(runs[i], scope, g));
    for (const a of collectAttrs(root)) {
      const rec = { ...a, scope }; attrOriginals.push(rec);
      units.push({ q: esc(a.text), apply: html => { if (g === gen && attrOriginals.includes(rec)) a.el.setAttribute(a.attr, htmlText(html).trim()); return true; } });
    }
    return units;
  }

  // A long text that came back as one or two characters is a broken reply: keep the original.
  const looksBroken = (q, html) => { const a = htmlText(q).trim(), b = htmlText(html).trim(); return a.length >= 4 && b.length <= 2 && a !== b; };

  async function runUnits(units, tl, onProgress) {
    const todo = [];
    for (const u of units) {
      const hit = cache.get(tl + "\u0001" + u.q);
      if (hit == null || !u.apply(hit)) todo.push(u);
    }
    const batches = [];
    let cur = [], len = 0;
    for (const u of todo) {
      if (cur.length && (len + u.q.length > BATCH_CHARS || cur.length >= BATCH_ITEMS)) { batches.push(cur); cur = []; len = 0; }
      cur.push(u); len += u.q.length;
    }
    if (cur.length) batches.push(cur);

    let done = 0, i = 0, failed = 0;
    const retry = [];
    async function worker() {
      while (i < batches.length) {
        const batch = batches[i++];
        try {
          const res = await api(batch.map(u => u.q), tl);
          batch.forEach((u, k) => {
            const item = res[k];
            const html = Array.isArray(item) ? item[0] : item;       // [text, lang] or plain text
            if (typeof html !== "string" || looksBroken(u.q, html)) return;
            if (u.apply(html)) cache.set(tl + "\u0001" + u.q, html);
            else if (u.fallback) retry.push(...u.fallback());
          });
        } catch (e) { failed++; console.warn("[Page Translator]", e); }
        onProgress?.(++done, batches.length);
      }
    }
    await Promise.all(Array.from({ length: Math.min(PARALLEL, batches.length) }, worker));
    if (retry.length) failed += await runUnits(retry, tl);
    return failed;
  }

  // ---------- Whole page ----------
  async function translatePage(tl, autoFrom) {
    if (pageOn) return;
    pageOn = true; lastTl = tl;
    const g = gen, scope = document.body;
    const units = unitsFor(document.body, scope, g);
    if (document.title && pageTitle == null) {
      pageTitle = document.title;
      units.push({ q: esc(pageTitle), apply: html => { if (g === gen) document.title = htmlText(html).trim(); return true; } });
    }
    toast("Translating… 0%");
    const failed = await runUnits(units, tl, (d, n) => toast(`Translating… ${Math.round(d / n * 100)}%`));
    if (g !== gen) return;
    toast(failed ? `Translated (${failed} part(s) failed)`
      : autoFrom ? `Auto-translated from ${autoFrom.toUpperCase()} · Alt+Shift+T for original` : "Translated · Alt+Shift+T for original", 2500);
    startObserver();
  }

  // ---------- One section ----------
  async function translateSection(el, tl) {
    if (isImageEl(el)) return translateImageEl(el, tl);
    if (pageOn) { toast("The whole page is translated · Alt+Shift+T for original", 2000); return; }
    const owner = [...sections].find(s => s.contains(el) || el.contains(s));
    if (owner && owner.contains(el)) { restore(owner); return; }   // clicking a translated section = show original
    lastTl = tl;
    sections.add(el);
    el.classList.add("__pt-busy");
    const failed = await runUnits(unitsFor(el, el, gen), tl);
    el.classList.remove("__pt-busy");
    if (failed) toast(`${failed} part(s) failed`, 2000);
    // Pictures inside the section get their text translated too.
    const imgs = [...el.querySelectorAll("img")].filter(i => {
      const r = i.getBoundingClientRect();
      return r.width >= 100 && r.height >= 50 && !overlays.has(i);
    }).slice(0, 6);
    if (!imgs.length || !sections.has(el)) return;
    if (!(await bgMsg({ type: "has-key" })).ok) { toast("Images skipped · add a Gemini API key in the extension settings", 3500); return; }
    toast(`Reading text in ${imgs.length} image(s)…`);
    const res = await Promise.all(imgs.map(i => translateImageEl(i, tl, el, true)));
    const n = res.filter(r => r === "done").length;
    toast(n ? `Translated text in ${n} image(s)` : "No text found in the images", 2200);
  }

  // ---------- Text inside images (Gemini reads it, we draw the translation over the picture) ----------
  const bgUrl = el => getComputedStyle(el).backgroundImage.match(/url\(["']?(.*?)["']?\)/)?.[1] || null;
  function isImageEl(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.localName === "img" || el.localName === "picture") return true;
    if (el === document.body || el === document.documentElement || el.innerText?.trim()) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 60 && r.height >= 40 && !!bgUrl(el);
  }
  const imageSrc = el => (el.localName === "img" ? el.currentSrc || el.src : bgUrl(el));

  async function toDataUrl(src) {
    const blob = await (await fetch(src)).blob();
    return new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(f.result); f.onerror = rej; f.readAsDataURL(blob); });
  }

  async function translateImageEl(el, tl, scope = null, quiet = false) {
    if (el.localName === "picture") el = el.querySelector("img") || el;
    if (overlays.has(el)) { removeOverlay(el); if (!quiet) toast("Showing original image", 1200); return "removed"; }
    let src = imageSrc(el);
    if (!src) { if (!quiet) toast("Couldn't find this image's source", 2000); return "fail"; }
    if (src.startsWith("blob:")) src = await toDataUrl(src).catch(() => src);
    const g = gen;
    el.classList.add("__pt-busy");
    if (!quiet) toast("Reading the text in the image…");
    const r = await bgMsg({ type: "image", src, tl });
    el.classList.remove("__pt-busy");
    if (g !== gen) return "fail";
    if (!r.ok) {
      if (r.error === "NO_KEY") { toast("Image translation needs a Gemini API key · opening settings", 4000); bgMsg({ type: "open-options" }); }
      else if (!quiet) toast("Image: " + r.error, 4500);
      return "fail";
    }
    const blocks = r.result.filter(b => Array.isArray(b.box_2d) && b.box_2d.length === 4 && b.translation?.trim()
      && b.translation.trim().toLowerCase() !== (b.text || "").trim().toLowerCase());
    if (!blocks.length) { if (!quiet) toast("No text to translate in this image", 2000); return "empty"; }
    buildOverlay(el, blocks, scope);
    if (!quiet) toast("Image translated · click it to compare with the original", 2500);
    return "done";
  }

  const okColor = c => (/^#[0-9a-f]{3,8}$/i.test(c || "") ? c : null);

  function buildOverlay(el, blocks, scope) {
    const wrap = document.createElement("div");
    wrap.className = "__pt-imgwrap notranslate";
    wrap._img = el;
    for (const b of blocks) {
      // Grow each box a little so edges of the original letters don't peek out.
      const [ya, xa, yb, xb] = b.box_2d.map(v => v / 10), py = (yb - ya) * 0.12 + 0.4, px = 0.8;
      const y0 = Math.max(0, ya - py), x0 = Math.max(0, xa - px), y1 = Math.min(100, yb + py), x1 = Math.min(100, xb + px);
      const d = document.createElement("div");
      d.className = "__pt-imgtext";
      d.textContent = b.translation.trim();
      d.title = b.text || "";
      Object.assign(d.style, {
        left: `${x0}%`, top: `${y0}%`, width: `${Math.max(1, x1 - x0)}%`, height: `${Math.max(1, y1 - y0)}%`,
        background: okColor(b.bg) || "rgba(255,255,255,.94)", color: okColor(b.fg) || "#111"
      });
      wrap.appendChild(d);
    }
    // Click the picture to flip between translation and original.
    wrap.addEventListener("click", e => { e.preventDefault(); e.stopPropagation(); wrap.classList.toggle("peek"); }, true);
    // Sibling of the image: same containing block, so it scrolls and stacks exactly like the image.
    el.insertAdjacentElement("afterend", wrap);
    const place = () => {
      if (!el.isConnected) return removeOverlay(el);
      let x = el.offsetLeft, y = el.offsetTop, w = el.offsetWidth, h = el.offsetHeight;
      if (el.localName === "img" && el.naturalWidth && w && h) {
        const fit = getComputedStyle(el).objectFit, ir = el.naturalWidth / el.naturalHeight, br = w / h;
        if (fit === "contain" || fit === "scale-down") {
          if (ir > br) { const nh = w / ir; y += (h - nh) / 2; h = nh; } else { const nw = h * ir; x += (w - nw) / 2; w = nw; }
        } else if (fit === "cover") {
          if (ir > br) { const nw = h * ir; x -= (nw - w) / 2; w = nw; } else { const nh = w / ir; y -= (nh - h) / 2; h = nh; }
        }
      }
      Object.assign(wrap.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px`, display: w && h ? "" : "none" });
      for (const d of wrap.children) fitText(d);
    };
    const ro = new ResizeObserver(place);
    ro.observe(el);
    overlays.set(el, { wrap, scope, ro });
    place();
  }

  function fitText(d) {
    let s = Math.max(8, Math.min(64, d.clientHeight * 0.75));
    d.style.fontSize = `${s}px`;
    while (s > 7 && (d.scrollHeight > d.clientHeight + 1 || d.scrollWidth > d.clientWidth + 1)) d.style.fontSize = `${--s}px`;
  }

  function removeOverlay(el) {
    const o = overlays.get(el);
    if (!o) return;
    o.ro.disconnect(); o.wrap.remove(); overlays.delete(el);
  }

  function restore(scope) {
    for (const [node, o] of originals) if (!scope || o.scope === scope) { node.nodeValue = o.text; originals.delete(node); }
    for (let i = attrOriginals.length - 1; i >= 0; i--) {
      const a = attrOriginals[i];
      if (!scope || a.scope === scope) { a.el.setAttribute(a.attr, a.text); attrOriginals.splice(i, 1); }
    }
    for (const [el, o] of [...overlays]) if (!scope || o.scope === scope) removeOverlay(el);
    if (scope) { sections.delete(scope); scope.classList.remove("__pt-busy"); return; }
    gen++; pageOn = false; stopObserver();
    sections.forEach(s => s.classList.remove("__pt-busy")); sections.clear();
    if (pageTitle != null) { document.title = pageTitle; pageTitle = null; }
    toast("Showing original", 1500);
  }

  const anyTranslated = () => pageOn || sections.size > 0 || originals.size > 0 || overlays.size > 0;

  // ---------- New content (infinite scroll, SPAs) while the page is translated ----------
  function startObserver() {
    observer = new MutationObserver(muts => {
      for (const m of muts) for (const n of m.addedNodes) {
        const el = n.nodeType === 1 ? n : n.parentElement;
        if (el && !inSkip(el)) pending.add(n);
      }
      if (pending.size && !flushTimer) flushTimer = setTimeout(flush, 350);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
  function stopObserver() { observer?.disconnect(); observer = null; pending.clear(); clearTimeout(flushTimer); flushTimer = null; }
  async function flush() {
    flushTimer = null;
    const roots = [...pending].filter(r => r.isConnected && ![...pending].some(o => o !== r && o.contains?.(r)));
    pending.clear();
    if (!pageOn) return;
    const units = roots.flatMap(r => unitsFor(r, document.body, gen));
    if (units.length) await runUnits(units, lastTl);
  }

  // ---------- Section picker ----------
  let picking = false, pickTl = null, hl = null, base = null, up = 0, target = null;

  const blockFor = n => {
    let e = n?.nodeType === 3 ? n.parentElement : n;
    while (e && e !== document.body && INLINE.has(e.localName)) e = e.parentElement;
    return e;
  };
  function climb() {
    let e = base;
    for (let k = 0; k < up && e && e.parentElement && e !== document.body; k++) e = e.parentElement;
    return e;
  }
  function paint() {
    if (!hl) return;
    target = climb();
    if (!target) return;
    const r = target.getBoundingClientRect();
    const img = isImageEl(target);
    const done = img ? overlays.has(target.localName === "picture" ? target.querySelector("img") : target) : [...sections].some(s => s.contains(target));
    Object.assign(hl.style, { left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
    hl.classList.toggle("done", done);
    hl.dataset.label = img ? (done ? "Click: original image" : "Click: translate text in image")
      : done ? "Click: original" : "Click: translate · ↑↓ resize";
  }
  const stop = e => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };
  const onOver = e => {
    if (e.target === hl) return;
    const wrap = e.target.closest?.(".__pt-imgwrap");
    base = wrap ? wrap._img : blockFor(e.target); up = 0; paint();
  };
  const onClick = e => { stop(e); if (target) translateSection(target, pickTl).then(paint); };
  const onKey = e => {
    if (e.key === "Escape") { stop(e); stopPicker(); }
    else if (e.key === "ArrowUp") { stop(e); up++; paint(); }
    else if (e.key === "ArrowDown") { stop(e); up = Math.max(0, up - 1); paint(); }
    else if (e.key === "Enter" && target) { stop(e); onClick(e); }
  };
  const onScroll = () => target && paint();
  const SWALLOW = ["pointerdown", "mousedown", "pointerup", "mouseup", "dblclick"];

  function startPicker(tl) {
    pickTl = tl;
    if (picking) return;
    picking = true;
    hl = document.createElement("div"); hl.id = "__pt-hl";
    document.documentElement.appendChild(hl);
    document.addEventListener("mouseover", onOver, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKey, true);
    addEventListener("scroll", onScroll, { capture: true, passive: true });
    SWALLOW.forEach(t => document.addEventListener(t, stop, true));
    toast("Click a section to translate it · ↑ wider · Esc to finish");
  }
  function stopPicker() {
    if (!picking) return;
    picking = false;
    hl?.remove(); hl = null; target = null;
    document.removeEventListener("mouseover", onOver, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKey, true);
    removeEventListener("scroll", onScroll, { capture: true });
    SWALLOW.forEach(t => document.removeEventListener(t, stop, true));
    toast(sections.size ? "Done · Alt+Shift+T shows the original" : "Picker closed", 1800);
  }

  // ---------- Selected text ----------
  function selectionBlock() {
    const sel = getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return null;
    return blockFor(sel.getRangeAt(0).commonAncestorContainer);
  }

  function closeBubble() {
    document.getElementById("__pt-bubble")?.remove();
    document.removeEventListener("mousedown", onOutside, true);
    document.removeEventListener("keydown", onBubbleKey, true);
  }
  function onOutside(e) { const b = document.getElementById("__pt-bubble"); if (b && !b.contains(e.target)) closeBubble(); }
  function onBubbleKey(e) { if (e.key === "Escape") closeBubble(); }

  async function translateSelectionBubble(text, tl) {
    const sel = getSelection();
    const block = selectionBlock();
    const rect = sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : { left: 20, bottom: 20 };
    closeBubble();
    const b = document.createElement("div"); b.id = "__pt-bubble";
    b.innerHTML = `<div class="__pt-head"><span class="__pt-lang"></span><span class="__pt-btns">` +
      `<button data-a="inplace" title="Replace the paragraph on the page">In page</button>` +
      `<button data-a="copy" title="Copy translation">Copy</button><button data-a="close" title="Close (Esc)">✕</button></span></div>` +
      `<div class="__pt-body">Translating…</div>`;
    document.documentElement.appendChild(b);
    b.style.left = `${Math.max(8, Math.min(rect.left + scrollX, scrollX + innerWidth - 400))}px`;
    b.style.top = `${rect.bottom + scrollY + 8}px`;
    document.addEventListener("mousedown", onOutside, true);
    document.addEventListener("keydown", onBubbleKey, true);
    const body = b.querySelector(".__pt-body");
    b.querySelector(".__pt-head").addEventListener("click", e => {
      const a = e.target.dataset?.a;
      if (a === "close") closeBubble();
      if (a === "copy") navigator.clipboard.writeText(body.textContent).then(() => { e.target.textContent = "Copied"; });
      if (a === "inplace" && block) { closeBubble(); translateSection(block, tl); }
    });
    if (!block) b.querySelector('[data-a="inplace"]').remove();
    try {
      const [first] = await api([esc(text)], tl);
      const [html, src] = Array.isArray(first) ? first : [first, null];
      body.textContent = htmlText(html);
      b.querySelector(".__pt-lang").textContent = `${(src || "auto").toUpperCase()} → ${tl.toUpperCase()}`;
    } catch (e) { body.textContent = "Error: " + e.message; }
  }

  // ---------- Page language & "always translate" ----------
  const norm = l => {
    l = (l || "").toLowerCase();
    if (!l || l === "und") return null;
    return l.startsWith("zh") ? (/(tw|hk|mo|hant)/.test(l) ? "zh-TW" : "zh-CN") : l.split(/[-_]/)[0];
  };
  let detected;
  async function detectLang() {
    if (detected) return detected;
    const sample = (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 4000);
    let lang = null;
    try {
      const r = await chrome.i18n.detectLanguage(sample);
      const top = r?.languages?.[0];
      if (top && (r.isReliable || top.percentage >= 60)) lang = norm(top.language);
    } catch {}
    lang ||= norm(document.documentElement.lang);
    if (sample.length > 200 || lang) detected = lang;
    return lang;
  }

  const defaultTarget = () => norm(navigator.language) || "en";
  async function autoCheck(retry = true) {
    if (window.top !== window || anyTranslated()) return;
    const s = await chrome.storage.sync.get({ target: defaultTarget(), alwaysLangs: [], alwaysSites: [], neverSites: [] });
    const host = location.hostname;
    if (s.neverSites.includes(host)) return;
    if ((document.body?.innerText || "").trim().length < 200 && retry) return setTimeout(() => autoCheck(false), 2000);
    const lang = await detectLang();
    if (anyTranslated() || (lang && lang === norm(s.target))) return;
    if (s.alwaysSites.includes(host) || (lang && s.alwaysLangs.includes(lang))) translatePage(s.target, lang || host);
  }
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", () => autoCheck()); else autoCheck();

  function toast(text, hideAfter) {
    let el = document.getElementById("__pt-toast");
    if (!el) { el = document.createElement("div"); el.id = "__pt-toast"; document.documentElement.appendChild(el); }
    el.textContent = text; el.classList.add("show");
    clearTimeout(el._t);
    if (hideAfter) el._t = setTimeout(() => el.classList.remove("show"), hideAfter);
  }

  chrome.runtime.onMessage.addListener((msg, _s, send) => {
    const tl = msg.tl;
    if (msg.type === "status") {
      detectLang().then(lang => send({ translated: anyTranslated(), page: pageOn, sections: sections.size, images: overlays.size, picking, lang, host: location.hostname }));
      return true;
    }
    switch (msg.type) {
      case "toggle": stopPicker(); anyTranslated() ? restore() : translatePage(tl); break;
      case "translate": stopPicker(); if (anyTranslated()) restore(); translatePage(tl); break;
      case "restore": stopPicker(); if (anyTranslated()) restore(); break;
      case "pick": picking ? stopPicker() : startPicker(tl); break;
      case "selection": translateSelectionBubble(msg.text, tl); break;
      case "selection-inplace": {
        const block = selectionBlock();
        if (block) { getSelection().removeAllRanges(); translateSection(block, tl); }
        break;
      }
      case "image": {
        const same = i => i.currentSrc === msg.src || i.src === msg.src;
        const img = [...document.images].find(same);
        if (img) translateImageEl(img, tl); else toast("Couldn't find that image on the page", 2000);
        break;
      }
    }
    send({ translated: anyTranslated(), page: pageOn, sections: sections.size, images: overlays.size, picking });
  });
}
