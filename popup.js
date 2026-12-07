const $ = id => document.getElementById(id);
const sel = $("lang");
for (const [code, name] of Object.entries(LANGS)) sel.add(new Option(name, code));

const defTarget = (navigator.language || "en").split("-")[0];
chrome.storage.sync.get({ target: defTarget }, ({ target }) => { sel.value = LANGS[target] ? target : "en"; });
sel.addEventListener("change", () => chrome.storage.sync.set({ target: sel.value }));

async function send(type, close = true) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    const [{ result } = {}] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => !!window.__pageTranslator });
    if (!result) {
      await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ["content.css"] }).catch(() => {});
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
    }
    const r = await chrome.tabs.sendMessage(tab.id, { type, tl: sel.value });
    if (close) window.close();
    return r;
  } catch (e) {
    $("status").textContent = "Can't translate this page (browser-internal pages are off limits).";
    $("translate").disabled = $("pick").disabled = $("restore").disabled = true;
  }
}
$("translate").onclick = () => send("translate");
$("pick").onclick = () => send("pick");
$("restore").onclick = () => send("restore");
$("opts").onclick = e => { e.preventDefault(); chrome.runtime.openOptionsPage(); };
chrome.storage.local.get({ geminiKey: "" }, ({ geminiKey }) => { $("keyState").textContent = geminiKey ? "" : "Image translation needs a Gemini key"; });

// Show the shortcuts the browser actually assigned (another extension may have taken them).
chrome.commands.getAll(cmds => {
  const key = name => cmds.find(c => c.name === name)?.shortcut || "not set";
  $("kPage").textContent = key("toggle-translate");
  $("kPick").textContent = key("pick-section");
});
$("shortcuts").onclick = e => { e.preventDefault(); chrome.tabs.create({ url: "chrome://extensions/shortcuts" }); };

// A list stored in sync storage, toggled by a checkbox.
async function bindList(box, listName, value, onChange) {
  const st = await chrome.storage.sync.get({ [listName]: [] });
  box.checked = st[listName].includes(value);
  box.onchange = async () => {
    const cur = (await chrome.storage.sync.get({ [listName]: [] }))[listName].filter(v => v !== value);
    if (box.checked) cur.push(value);
    await chrome.storage.sync.set({ [listName]: cur });
    onChange?.(box.checked);
  };
}

send("status", false).then(async r => {
  if (!r) return;
  $("restore").disabled = !r.translated;
  const bits = [];
  if (r.page) bits.push("This page is translated.");
  else if (r.sections) bits.push(`${r.sections} section(s) translated.`);
  if (r.images) bits.push(`${r.images} image(s) translated.`);
  $("status").textContent = bits.join(" ");

  $("auto").hidden = false;
  $("host").textContent = $("host2").textContent = r.host;
  $("langName").textContent = $("langName2").textContent = r.lang ? langName(r.lang) : "unknown";
  if (!r.lang) $("alwaysLangRow").hidden = true;
  else await bindList($("alwaysLang"), "alwaysLangs", r.lang, on => { if (on && !r.page) send("translate"); });
  await bindList($("alwaysSite"), "alwaysSites", r.host, on => {
    if (on) { $("neverSite").checked = false; $("neverSite").onchange(); if (!r.page) send("translate"); }
  });
  await bindList($("neverSite"), "neverSites", r.host, on => {
    if (on) { $("alwaysSite").checked = false; $("alwaysSite").onchange(); }
  });
});
