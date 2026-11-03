// Tiny static server: acts as "your website" (the cross-origin page doing fetch() to Reddit).
const http = require('http'), fs = require('fs'), path = require('path');
const port = process.env.PORT || 8080;
http.createServer((req, res) => {
  const f = path.join(__dirname, 'public', req.url === '/' ? 'index.html' : req.url.split('?')[0]);
  fs.readFile(f, (e, d) => {
    if (e) { res.writeHead(404); return res.end('nf'); }
    res.writeHead(200, { 'content-type': f.endsWith('.html') ? 'text/html' : 'text/plain' });
    res.end(d);
  });
}).listen(port, () => console.log('test origin on http://localhost:' + port));
