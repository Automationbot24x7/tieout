// Serves docs/ on this computer, as it will appear on GitHub Pages.
//
//   npm run serve
//
// At http://127.0.0.1:4173, or if something else is there already at the
// next port that is free. PORT says where to begin.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../docs/", import.meta.url));
const types = {
  ".svg": "image/svg+xml",
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".wasm": "application/wasm",
  ".md": "text/plain; charset=utf-8", ".json": "application/json", ".gif": "image/gif", ".jpg": "image/jpeg",
};
const first = Number(process.env.PORT ?? 4173);

const server = createServer(async (req, res) => {
  try {
    const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^[\\/]+/, "") || "index.html";
    if (path.includes("..")) throw new Error("outside docs/");
    const body = await readFile(root + path);
    res.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
});
let port = first;
server.on("error", (err) => {
  if (err.code !== "EADDRINUSE" || ++port > first + 20) throw err;
  server.listen(port, "127.0.0.1");
});
server.on("listening", () => {
  const at = `http://127.0.0.1:${port}`;
  console.log(`The pages, until you press Ctrl+C:\n\n  the tour             ${at}/\n  the seller's desk    ${at}/desk.html\n  an invoice's page    ${at}/pay.html`);
});
server.listen(port, "127.0.0.1");
