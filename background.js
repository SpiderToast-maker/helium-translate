// Service worker: does the network calls (no CORS issues) and wires up menus/shortcuts.
const API = "https://translate.googleapis.com/translate_a/t";

async function getTarget() {
  const { target } = await chrome.storage.sync.get({ target: (navigator.language || "en").split("-")[0] });
  return target;
}

// Translate an array of HTML strings. Returns [translatedHtml, detectedLang|null] pairs in the same order.
async function translateBatch(texts, tl, sl = "auto") {
  const body = new URLSearchParams();
  texts.forEach(t => body.append("q", t));
  const url = `${API}?client=gtx&format=html&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body
  });
  if (!res.ok) throw new Error(`Translate API HTTP ${res.status}`);
  let data = await res.json();
  if (!Array.isArray(data)) data = [data];
  // sl=auto -> [[text, lang], ...]; explicit sl -> [text, ...]
  const pair = item => {
    while (Array.isArray(item) && Array.isArray(item[0])) item = item[0];   // unwrap extra nesting
    return Array.isArray(item) ? [String(item[0] ?? ""), item[1] ?? null] : [String(item ?? ""), null];
  };
  const out = data.map(pair);
  if (out.length !== texts.length) throw new Error(`Translate API returned ${out.length} results for ${texts.length} texts`);
  return out;
}

// ---------- Text in images: Gemini finds it (with boxes) and translates it ----------
const IMAGE_PROMPT = tl => `Find every piece of readable text in this image (signs, captions, speech bubbles, labels, UI, handwriting).
Group words that belong together (one line of a sign, one speech bubble, one paragraph) into a single block.
For each block return: box_2d = [ymin, xmin, ymax, xmax] normalized to 0-1000 covering the block tightly,
text = the original text, translation = its translation into the language with code "${tl}" (natural, short enough to fit the box;
keep numbers, names and brands), bg = the dominant background colour behind the text as #rrggbb, fg = the text colour as #rrggbb.
If there is no text, return [].`;

const SCHEMA = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: {
      box_2d: { type: "ARRAY", items: { type: "INTEGER" } },
      text: { type: "STRING" }, translation: { type: "STRING" }, bg: { type: "STRING" }, fg: { type: "STRING" }
    },
    required: ["box_2d", "text", "translation"]
  }
};

function bufToB64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Fetch the picture and make it something Gemini accepts (jpeg/png/webp, at most ~1600px).
async function loadImage(src) {
  let blob;
  if (src.startsWith("data:")) blob = await (await fetch(src)).blob();
  else {
    const r = await fetch(src, { credentials: "include" });
    if (!r.ok) throw new Error(`couldn't download the image (HTTP ${r.status})`);
    blob = await r.blob();
  }
  let type = (blob.type || "").split(";")[0];
  const native = /^image\/(jpeg|png|webp)$/.test(type);
  try {
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    if (!native || scale < 1) {
      const c = new OffscreenCanvas(Math.round(bmp.width * scale), Math.round(bmp.height * scale));
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      blob = await c.convertToBlob({ type: "image/jpeg", quality: 0.9 });
      type = "image/jpeg";
    }
  } catch (e) {
    if (!native) throw new Error(`unsupported image format (${type || "unknown"})`);
  }
  return { mime: type, data: bufToB64(await blob.arrayBuffer()) };
}

const DEFAULT_MODEL = "gemini-flash-lite-latest";
const FALLBACK_MODELS = ["gemini-flash-latest", "gemini-2.5-flash-lite"];
const imageCache = new Map();
async function translateImage(src, tl) {
  const { geminiKey, geminiModel } = await chrome.storage.local.get({ geminiKey: "", geminiModel: DEFAULT_MODEL });
  if (!geminiKey) throw new Error("NO_KEY");
  const key = `${tl}\u0001${src}`;
  if (imageCache.has(key)) return imageCache.get(key);
  const img = await loadImage(src);
  const body = JSON.stringify({
    contents: [{ parts: [{ inline_data: { mime_type: img.mime, data: img.data } }, { text: IMAGE_PROMPT(tl) }] }],
    generationConfig: { responseMimeType: "application/json", responseSchema: SCHEMA, temperature: 0.2 }
  });
  // If a model is overloaded (503) or rate-limited (429), try the next one.
  const models = [...new Set([geminiModel || DEFAULT_MODEL, ...FALLBACK_MODELS])];
  let json, lastErr;
  for (const model of models) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey }, body
    });
    json = await res.json().catch(() => ({}));
    if (res.ok) { lastErr = null; break; }
    lastErr = json.error?.message || `Gemini HTTP ${res.status}`;
    if (![429, 500, 503, 504].includes(res.status)) break;
  }
  if (lastErr) throw new Error(lastErr);
  const text = (json.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
  let blocks;
  try { blocks = JSON.parse(text); } catch { throw new Error("Gemini returned an unreadable answer"); }
  if (!Array.isArray(blocks)) blocks = [];
  if (imageCache.size > 200) imageCache.clear();
  imageCache.set(key, blocks);
  return blocks;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "image") {
    translateImage(msg.src, msg.tl).then(
      result => sendResponse({ ok: true, result }),
      e => sendResponse({ ok: false, error: String(e.message || e) }));
    return true;
  }
  if (msg.type === "has-key") {
    chrome.storage.local.get({ geminiKey: "" }).then(({ geminiKey }) => sendResponse({ ok: !!geminiKey }));
    return true;
  }
  if (msg.type === "open-options") { chrome.runtime.openOptionsPage(); sendResponse({ ok: true }); return; }
  if (msg.type === "translate") {
    (async () => {
      try {
        const tl = msg.tl || (await getTarget());
        sendResponse({ ok: true, result: await translateBatch(msg.texts, tl) });
      } catch (e) {
        sendResponse({ ok: false, error: String(e.message || e) });
      }
    })();
    return true; // async response
  }
});

// The content script loads by itself on http(s) pages; inject it only where it is missing (tabs opened before install, file://).
async function ensureContent(tabId) {
  const [{ result } = {}] = await chrome.scripting.executeScript({ target: { tabId }, func: () => !!window.__pageTranslator }).catch(() => [{}]);
  if (result) return;
  await chrome.scripting.insertCSS({ target: { tabId }, files: ["content.css"] }).catch(() => {});
  await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
}

async function sendToTab(tabId, message) {
  await ensureContent(tabId);
  return chrome.tabs.sendMessage(tabId, message);
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "translate-page", title: "Translate page / show original", contexts: ["page"] });
    chrome.contextMenus.create({ id: "pick", title: "Translate a section… (pick it)", contexts: ["page"] });
    chrome.contextMenus.create({ id: "translate-selection", title: "Translate \"%s\"", contexts: ["selection"] });
    chrome.contextMenus.create({ id: "selection-inplace", title: "Translate this paragraph in the page", contexts: ["selection"] });
    chrome.contextMenus.create({ id: "translate-image", title: "Translate text in this image", contexts: ["image"] });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;
  const tl = await getTarget();
  if (info.menuItemId === "translate-page") sendToTab(tab.id, { type: "toggle", tl });
  if (info.menuItemId === "translate-selection") sendToTab(tab.id, { type: "selection", tl, text: info.selectionText });
  if (info.menuItemId === "selection-inplace") sendToTab(tab.id, { type: "selection-inplace", tl });
  if (info.menuItemId === "pick") sendToTab(tab.id, { type: "pick", tl });
  if (info.menuItemId === "translate-image") sendToTab(tab.id, { type: "image", tl, src: info.srcUrl });
});

chrome.commands.onCommand.addListener(async (cmd, tab) => {
  if (!tab?.id) return;
  const tl = await getTarget();
  if (cmd === "toggle-translate") sendToTab(tab.id, { type: "toggle", tl });
  if (cmd === "pick-section") sendToTab(tab.id, { type: "pick", tl });
});
