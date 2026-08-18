// Minimal static file server for the ACMI viewer.
//   deno run --allow-net --allow-read server.js [--port 8080] [--root .]
// Supports HTTP range requests so the browser can stream the (large) .acmi files.

const args = Deno.args;
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const PORT = Number(arg("--port", "8080"));
const ROOT = await Deno.realPath(arg("--root", "."));

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".acmi": "application/octet-stream",
  ".zip": "application/zip",
  ".txt": "text/plain; charset=utf-8",
};

function mimeOf(path) {
  const dot = path.lastIndexOf(".");
  return (dot >= 0 && MIME[path.slice(dot).toLowerCase()]) || "application/octet-stream";
}

/** Resolve a URL path to a file inside ROOT, or null if it escapes the root. */
async function resolve(urlPath) {
  let rel = decodeURIComponent(urlPath.split("?")[0]);
  if (rel.endsWith("/")) rel += "index.html";
  const target = `${ROOT}/${rel.replace(/^\/+/, "")}`;
  let real;
  try {
    real = await Deno.realPath(target);
  } catch {
    return null;
  }
  if (real !== ROOT && !real.startsWith(ROOT + (Deno.build.os === "windows" ? "\\" : "/"))) return null;
  const stat = await Deno.stat(real);
  if (stat.isDirectory) return resolve(urlPath.replace(/\/?$/, "/"));
  return { path: real, size: stat.size, mtime: stat.mtime };
}

/** Listing of the data/ directory so the UI can offer the recordings it finds. */
async function dataIndex() {
  const out = [];
  try {
    for await (const e of Deno.readDir(`${ROOT}/data`)) {
      if (!e.isFile) continue;
      if (!/\.(acmi|zip|txt)$/i.test(e.name)) continue;
      const st = await Deno.stat(`${ROOT}/data/${e.name}`);
      out.push({ name: e.name, size: st.size, url: `/data/${encodeURIComponent(e.name)}` });
    }
  } catch { /* no data dir */ }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

Deno.serve({ port: PORT, hostname: "127.0.0.1" }, async (req) => {
  const url = new URL(req.url);

  if (url.pathname === "/api/recordings") {
    return Response.json(await dataIndex(), {
      headers: { "cache-control": "no-store" },
    });
  }

  const file = await resolve(url.pathname === "/" ? "/index.html" : url.pathname);
  if (!file) return new Response("404 Not Found", { status: 404 });

  const headers = new Headers({
    "content-type": mimeOf(file.path),
    "accept-ranges": "bytes",
    "cache-control": "no-cache",
  });
  if (file.mtime) headers.set("last-modified", file.mtime.toUTCString());

  const range = req.headers.get("range");
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m) {
      let start = m[1] === "" ? file.size - Number(m[2]) : Number(m[1]);
      let end = m[1] === "" || m[2] === "" ? file.size - 1 : Number(m[2]);
      start = Math.max(0, Math.min(start, file.size - 1));
      end = Math.max(start, Math.min(end, file.size - 1));
      const fh = await Deno.open(file.path, { read: true });
      await fh.seek(start, Deno.SeekMode.Start);
      headers.set("content-range", `bytes ${start}-${end}/${file.size}`);
      headers.set("content-length", String(end - start + 1));
      return new Response(fh.readable, { status: 206, headers });
    }
  }

  if (req.method === "HEAD") {
    headers.set("content-length", String(file.size));
    return new Response(null, { headers });
  }

  const fh = await Deno.open(file.path, { read: true });
  headers.set("content-length", String(file.size));
  return new Response(fh.readable, { headers });
});

console.log(`ACMI viewer serving ${ROOT} on http://127.0.0.1:${PORT}/`);
