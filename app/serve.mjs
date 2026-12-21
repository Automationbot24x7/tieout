// Serves docs/ on http://127.0.0.1:4173 so the status page can be opened
// locally as it will appear on GitHub Pages.
//
//   npm run serve
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../docs/", import.meta.url));
const types = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".wasm": "application/wasm",
  ".md": "text/plain; charset=utf-8", ".json": "application/json", ".gif": "image/gif", ".jpg": "image/jpeg",
};
const port = Number(process.env.PORT ?? 4173);

createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^[\\/]+/, "") || "index.html";
  try {
    if (path.includes("..")) throw new Error("outside docs/");
    const body = await readFile(root + path);
    res.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
}).listen(port, "127.0.0.1", () => console.log(`Status page: http://127.0.0.1:${port}/`));
