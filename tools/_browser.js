// Minimal headless-Chrome driver over the DevTools protocol, for checking that
// the page actually runs: console errors, failed requests, and whatever
// expression you want evaluated once it has settled.
//
//   deno run -A tools/_browser.js <url> [waitMs] [expr]

const CHROME = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find((p) => { try { Deno.statSync(p); return true; } catch { return false; } });
if (!CHROME) { console.error("no chrome/edge found"); Deno.exit(1); }

const url = Deno.args[0];
const waitMs = Number(Deno.args[1] || "9000");
const expr = Deno.args[2] || "1";
const port = 9333;
const profile = await Deno.makeTempDir({ prefix: "acmi-cdp-" });

const proc = new Deno.Command(CHROME, {
  args: [
    "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-gpu",
    "--use-gl=swiftshader", "--enable-unsafe-swiftshader",
    "--window-size=1600,900", "about:blank",
  ],
  stdout: "null", stderr: "null",
}).spawn();

async function wsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      return (await r.json()).webSocketDebuggerUrl;
    } catch { await new Promise((r) => setTimeout(r, 250)); }
  }
  throw new Error("chrome did not come up");
}

const ws = new WebSocket(await wsUrl());
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let id = 0;
const waiting = new Map();
const logs = [];
const failed = [];
let sessionId = null;

ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); return; }
  const p = m.params || {};
  if (m.method === "Runtime.consoleAPICalled") {
    const text = (p.args || []).map((a) => a.value ?? a.description ?? a.type).join(" ");
    logs.push({ level: p.type, text });
  } else if (m.method === "Runtime.exceptionThrown") {
    const d = p.exceptionDetails || {};
    logs.push({ level: "exception", text: d.exception?.description || d.text || "exception" });
  } else if (m.method === "Log.entryAdded") {
    logs.push({ level: p.entry.level, text: p.entry.text });
  } else if (m.method === "Network.loadingFailed") {
    failed.push(`${p.type} ${p.errorText}`);
  }
};

function send(method, params = {}, useSession = true) {
  const msg = { id: ++id, method, params };
  if (useSession && sessionId) msg.sessionId = sessionId;
  return new Promise((res) => { waiting.set(msg.id, res); ws.send(JSON.stringify(msg)); });
}

const targets = await send("Target.getTargets", {}, false);
const page = targets.result.targetInfos.find((t) => t.type === "page");
sessionId = (await send("Target.attachToTarget", { targetId: page.targetId, flatten: true }, false)).result.sessionId;

await send("Runtime.enable");
await send("Log.enable");
await send("Network.enable");
await send("Page.enable");
await send("Page.navigate", { url });
await new Promise((r) => setTimeout(r, waitMs));

const out = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });

console.log("=== console ===");
const noise = /favicon|DevTools|Autofill|WebGL: INVALID|deprecat/i;
for (const l of logs) {
  if (noise.test(l.text)) continue;
  console.log(`  [${l.level}] ${l.text.slice(0, 400)}`);
}
if (failed.length) {
  console.log("=== failed requests ===");
  for (const f of new Set(failed)) console.log("  " + f);
}
const shot = Deno.args[3];
if (shot) {
  const r = await send("Page.captureScreenshot", { format: "png" });
  await Deno.writeFile(shot, Uint8Array.from(atob(r.result.data), (c) => c.charCodeAt(0)));
  console.log(`=== screenshot -> ${shot}`);
}
console.log("=== result ===");
const r = out.result?.result;
console.log(r?.value !== undefined ? JSON.stringify(r.value, null, 2) : JSON.stringify(out.result, null, 2));

const errors = logs.filter((l) => (l.level === "error" || l.level === "exception") && !noise.test(l.text));
ws.close();
try { proc.kill(); } catch { /* already gone */ }
await proc.status;
try { await Deno.remove(profile, { recursive: true }); } catch { /* chrome still holds it */ }
Deno.exit(errors.length ? 1 : 0);
