const { chromium } = require('playwright');
const { spawn } = require('child_process');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const show = r => console.log(`${r.cors === 'ALLOWED' ? 'OK  ' : 'FAIL'} ${r.status ?? ''} ${r.url}\n      ${r.ctype ?? ''} ${r.head ? '| ' + r.head.slice(0, 90) : ''}${r.err ? '| ' + r.err + ' | noCors reach: ' + r.reachable_noCors : ''}`);

(async () => {
  const srv = spawn('node', [__dirname + '/server.js'], { stdio: 'inherit' });
  await new Promise(r => setTimeout(r, 500));
  const browser = await chromium.launch({ proxy: { server: process.env.HTTPS_PROXY, bypass: 'localhost,127.0.0.1' } });
  const ctx = await browser.newContext({ userAgent: UA, ignoreHTTPSErrors: false });
  const page = await ctx.newPage();
  await page.goto('http://localhost:8080/');
  const P = (u, o) => page.evaluate(([u, o]) => window.probe(u, o), [u, o]);

  console.log('\n=== 1. Metadata endpoints (cross-origin fetch from http://localhost:8080) ===');
  const meta = [
    'https://www.reddit.com/r/aww/top.json?limit=5&t=day&raw_json=1',
    'https://old.reddit.com/r/aww/top.json?limit=5',
    'https://api.reddit.com/r/aww/top?limit=5',
    'https://www.reddit.com/r/aww/top/.rss',
    'https://www.reddit.com/r/videos/hot.json?limit=25&raw_json=1',
  ];
  let listing;
  for (const u of meta) { const r = await P(u); show(r); if (r.cors === 'ALLOWED' && /json/.test(r.ctype || '') && !listing) listing = u; }

  console.log('\n=== 2. Find real media URLs ===');
  let imgUrl, vidUrl;
  if (listing) {
    const data = await page.evaluate(async u => (await (await fetch(u.replace('limit=5', 'limit=50'))).json()), listing).catch(() => null);
    const kids = data?.data?.children?.map(c => c.data) || [];
    imgUrl = kids.find(k => /i\.redd\.it/.test(k.url || ''))?.url;
    vidUrl = kids.find(k => k.secure_media?.reddit_video)?.secure_media.reddit_video.fallback_url;
    console.log('from JSON ->', { imgUrl, vidUrl });
  }
  if (!imgUrl || !vidUrl) { // fall back: browse reddit like a user and scrape URLs from the DOM
    console.log('JSON unusable from page; scraping reddit.com DOM in browser instead…');
    for (const sub of ['aww', 'videos', 'popular']) {
      const p2 = await ctx.newPage();
      try {
        const resp = await p2.goto(`https://www.reddit.com/r/${sub}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
        console.log(`  r/${sub}: HTTP ${resp?.status()} title="${await p2.title()}"`);
        await p2.waitForTimeout(3000);
        const found = await p2.evaluate(() => ({
          img: [...document.querySelectorAll('img')].map(i => i.src).find(s => /i\.redd\.it/.test(s)),
          prev: [...document.querySelectorAll('img')].map(i => i.src).find(s => /preview\.redd\.it/.test(s)),
          vid: [...document.querySelectorAll('shreddit-player, shreddit-player-2, [src*="v.redd.it"], source')].map(e => e.getAttribute('src') || e.src).find(s => /v\.redd\.it/.test(s || '')),
          html: (document.body.innerText || '').slice(0, 200).replace(/\s+/g, ' '),
        }));
        console.log('  found', found);
        imgUrl ||= found.img || found.prev; vidUrl ||= found.vid;
      } catch (e) { console.log(`  r/${sub} error: ${e.message.split('\n')[0]}`); }
      await p2.close();
      if (imgUrl && vidUrl) break;
    }
  }

  console.log('\n=== 3. Media bytes (cross-origin) ===');
  if (imgUrl) { show(await P(imgUrl)); console.log('      ', await page.evaluate(u => window.imgProbe(u), imgUrl)); }
  else console.log('no image URL found');
  if (vidUrl) {
    show(await P(vidUrl));
    show(await P(vidUrl, { headers: { Range: 'bytes=0-1023' } }));   // Range => triggers preflight
    const base = vidUrl.match(/https:\/\/v\.redd\.it\/[^/]+/)?.[0];
    if (base) {
      const mpd = await P(base + '/DASHPlaylist.mpd'); show(mpd);
      for (const a of ['DASH_AUDIO_128.mp4', 'DASH_AUDIO_64.mp4', 'DASH_audio.mp4', 'HLSPlaylist.m3u8']) show(await P(`${base}/${a}`));
    }
  } else console.log('no video URL found');

  await browser.close(); srv.kill();
})().catch(e => { console.error(e); process.exit(1); });
