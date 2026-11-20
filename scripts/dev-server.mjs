import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PORT || 4173);
const HOST = "127.0.0.1";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

// The Pi opens http://127.0.0.1:4173 through the reverse tunnel. The browser
// must reconnect to that same host, not this PC's hostname.
const RELOAD_SNIPPET = `<script>
(function () {
  var reloadUrl = location.protocol + "//" + location.host + "/__dev_reload";
  var source = new EventSource(reloadUrl);
  source.onmessage = function () {
    location.reload();
  };
})();
</script>`;

const clients = new Set();
let reloadTimer = null;

function log(message) {
  console.log(`artpi-dev ${message}`);
}

function notifyReload(filePath) {
  const relative = path.relative(ROOT, filePath);
  log(`reload ${relative} clients=${clients.size}`);
  for (const response of clients) {
    try {
      response.write("data: reload\n\n");
    } catch {
      clients.delete(response);
    }
  }
}

function shouldWatch(filePath) {
  const relative = path.relative(ROOT, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return false;
  }
  const parts = relative.split(path.sep);
  if (parts.includes(".git") || parts.includes("node_modules")) {
    return false;
  }
  const extension = path.extname(filePath).toLowerCase();
  return extension === ".html" || extension === ".css" || extension === ".js" || extension === ".mjs";
}

function scheduleReload(filePath) {
  if (!shouldWatch(filePath)) {
    return;
  }
  if (reloadTimer) {
    clearTimeout(reloadTimer);
  }
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    notifyReload(filePath);
  }, 150);
}

function safeFilePath(urlPath) {
  const decoded = decodeURIComponent(urlPath).replace(/^[/\\]+/, "");
  const relative = decoded === "" ? "index.html" : decoded;
  const filePath = path.resolve(ROOT, relative);
  const rootPrefix = ROOT.endsWith(path.sep) ? ROOT : ROOT + path.sep;
  if (filePath !== ROOT && !filePath.startsWith(rootPrefix)) {
    return null;
  }
  return filePath;
}

function send(response, status, headers, body) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    ...headers,
  });
  response.end(body);
}

const server = http.createServer((request, response) => {
  const userAgent = request.headers["user-agent"] || "-";
  const url = new URL(request.url || "/", `http://${HOST}`);
  log(`${request.method} ${url.pathname} ${userAgent}`);

  if (url.pathname === "/__dev_status") {
    send(response, 200, { "Content-Type": "text/plain; charset=utf-8" }, "artpi-dev\n");
    return;
  }

  if (url.pathname === "/__dev_reload") {
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    response.write(": connected\n\n");
    clients.add(response);
    log(`reload client connected clients=${clients.size} ${userAgent}`);
    request.on("close", () => {
      clients.delete(response);
    });
    return;
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    send(response, 405, { "Content-Type": "text/plain; charset=utf-8" }, "method not allowed\n");
    return;
  }

  const filePath = safeFilePath(url.pathname);
  if (!filePath) {
    send(response, 403, { "Content-Type": "text/plain; charset=utf-8" }, "forbidden\n");
    return;
  }

  let body;
  try {
    body = fs.readFileSync(filePath);
  } catch {
    send(response, 404, { "Content-Type": "text/plain; charset=utf-8" }, "not found\n");
    return;
  }

  const extension = path.extname(filePath).toLowerCase();
  const type = TYPES[extension] || "application/octet-stream";
  if (extension === ".html") {
    const html = body.toString("utf8");
    const injected = html.includes("/__dev_reload")
      ? html
      : html.replace("</body>", `${RELOAD_SNIPPET}\n</body>`);
    send(response, 200, { "Content-Type": type }, request.method === "HEAD" ? undefined : injected);
    return;
  }

  send(response, 200, { "Content-Type": type }, request.method === "HEAD" ? undefined : body);
});

fs.watch(ROOT, { recursive: true }, (_event, filename) => {
  if (!filename) {
    return;
  }
  scheduleReload(path.join(ROOT, filename.toString()));
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}`);
});
