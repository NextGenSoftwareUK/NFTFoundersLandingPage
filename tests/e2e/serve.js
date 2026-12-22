// Tiny static server for the e2e run (no dependencies).
const http = require('http'), fs = require('fs'), path = require('path');
const root = path.join(__dirname, '../..'), types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
http.createServer((req, res) => {
  const p = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!p.startsWith(root) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404).end('nf'); return; }
  res.writeHead(200, { 'Content-Type': types[path.extname(p)] || 'application/octet-stream' }).end(fs.readFileSync(p));
}).listen(Number(process.env.PORT || 4173), '127.0.0.1');
