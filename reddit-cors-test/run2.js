const { chromium } = require('playwright');
const { spawn } = require('child_process');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
(async () => {
  const srv = spawn('node', [__dirname + '/server.js'], { stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 500));
  const browser = await chromium.launch({ proxy: { server: process.env.HTTPS_PROXY, bypass: 'localhost,127.0.0.1' } });
  const ctx = await browser.newContext({ userAgent: UA });
  const page = await ctx.newPage();
  await page.goto('http://localhost:8080/');
  const P = (u, o) => page.evaluate(([u, o]) => window.probe(u, o), [u, o]);

  console.log('=== A. What did Reddit actually answer for the .json fetch? (network-level view) ===');
  const seen = [];
  page.on('response', r => { if (/reddit\.com\/(r\/aww\/top\.json|api\/v1\/access_token)/.test(r.url())) seen.push(r); });
  await P('https://www.reddit.com/r/aww/top.json?limit=3');
  await page.waitForTimeout(500);
  for (const r of seen) { const h = await r.allHeaders(); console.log(r.status(), r.url(), '\n   ACAO:', h['access-control-allow-origin'], '| ctype:', h['content-type'], '| body[0..100]:', (await r.text().catch(()=>'')).slice(0,100).replace(/\s+/g,' ')); }

  console.log('\n=== B. Anonymous OAuth token endpoint CORS (needs your own client_id; just checking CORS) ===');
  const tok = await P('https://www.reddit.com/api/v1/access_token', { method: 'POST',
    headers: { Authorization: 'Basic ' + btoa('x:'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=https://oauth.reddit.com/grants/installed_client&device_id=DO_NOT_TRACK_THIS_DEVICE' });
  console.log(tok.cors, tok.status ?? '', tok.err ?? '', tok.head ?? '');
  console.log('oauth.reddit.com preflight-ish:', JSON.stringify(await P('https://oauth.reddit.com/r/aww/top?limit=1', { headers: { Authorization: 'bearer x' } })));

  console.log('\n=== C. Real video: parse DASH manifest, download video+audio from the browser ===');
  const post = await ctx.newPage(); await post.goto('https://www.reddit.com/r/aww/', { waitUntil: 'domcontentloaded' }); await post.waitForTimeout(3000);
  const vid = await post.evaluate(() => [...document.querySelectorAll('[src*="v.redd.it"]')].map(e => e.getAttribute('src')).find(Boolean));
  const base = vid.match(/https:\/\/v\.redd\.it\/[^/]+/)[0];
  const mpd = await page.evaluate(async u => (await fetch(u)).text(), base + '/DASHPlaylist.mpd');
  const files = [...new Set([...mpd.matchAll(/<BaseURL>([^<]+)<\/BaseURL>/g)].map(m => m[1]))];
  console.log('manifest files:', files);
  for (const f of files) {
    const r = await page.evaluate(async u => { const t = performance.now(); const res = await fetch(u); const b = await res.arrayBuffer();
      return { status: res.status, ctype: res.headers.get('content-type'), bytes: b.byteLength, ms: Math.round(performance.now() - t),
               ftyp: new TextDecoder().decode(new Uint8Array(b.slice(4, 12))) }; }, `${base}/${f}`).catch(e => ({ err: String(e) }));
    console.log(' ', f, JSON.stringify(r));
  }

  console.log('\n=== D. Other hosts ===');
  const prev = await post.evaluate(() => [...document.querySelectorAll('img')].map(i => i.src).find(s => /preview\.redd\.it/.test(s)));
  if (prev) { console.log(JSON.stringify((({cors,status,ctype,err})=>({cors,status,ctype,err}))(await P(prev)))); console.log(await page.evaluate(u => window.imgProbe(u), prev)); }
  console.log('external-preview:', await page.evaluate(() => window.imgProbe('https://external-preview.redd.it/')));
  await browser.close(); srv.kill();
})().catch(e => { console.error(e); process.exit(1); });
