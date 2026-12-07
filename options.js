const $ = id => document.getElementById(id);
for (const [code, name] of Object.entries(LANGS)) { $("target").add(new Option(name, code)); $("addLang").add(new Option(name, code)); }

const defaults = { target: (navigator.language || "en").split("-")[0], alwaysLangs: [], alwaysSites: [], neverSites: [] };

function chips(id, list, label = v => v) {
  const box = $(id);
  box.replaceChildren();
  if (!list.length) { box.innerHTML = '<span class="muted">None</span>'; return; }
  for (const v of list) {
    const c = document.createElement("span");
    c.className = "chip";
    c.textContent = label(v);
    const x = document.createElement("button");
    x.textContent = "✕"; x.title = "Remove";
    x.onclick = async () => {
      const cur = (await chrome.storage.sync.get({ [id]: [] }))[id].filter(o => o !== v);
      await chrome.storage.sync.set({ [id]: cur });
    };
    c.append(x); box.append(c);
  }
}

async function render() {
  const s = await chrome.storage.sync.get(defaults);
  $("target").value = LANGS[s.target] ? s.target : "en";
  chips("alwaysLangs", s.alwaysLangs, langName);
  chips("alwaysSites", s.alwaysSites);
  chips("neverSites", s.neverSites);
}
chrome.storage.onChanged.addListener(render);
render();

$("target").onchange = () => chrome.storage.sync.set({ target: $("target").value });
$("addLangBtn").onclick = async () => {
  const { alwaysLangs } = await chrome.storage.sync.get({ alwaysLangs: [] });
  const v = $("addLang").value;
  if (!alwaysLangs.includes(v)) await chrome.storage.sync.set({ alwaysLangs: [...alwaysLangs, v] });
};

chrome.storage.local.get({ geminiKey: "", geminiModel: "gemini-flash-lite-latest" }, s => { $("key").value = s.geminiKey; $("model").value = s.geminiModel; });
const say = (t, bad) => { $("msg").textContent = t; $("msg").style.color = bad ? "#cf222e" : ""; };
$("save").onclick = async () => {
  await chrome.storage.local.set({ geminiKey: $("key").value.trim(), geminiModel: $("model").value.trim() || "gemini-flash-lite-latest" });
  say("Saved.");
};
$("test").onclick = async () => {
  const key = $("key").value.trim(), model = $("model").value.trim() || "gemini-flash-lite-latest";
  if (!key) return say("Paste a key first.", true);
  say("Testing…");
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}`, { headers: { "x-goog-api-key": key } });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error?.message || `HTTP ${r.status}`);
    say(`Works · ${j.displayName || model}. Don't forget Save.`);
  } catch (e) { say("Failed: " + e.message, true); }
};
