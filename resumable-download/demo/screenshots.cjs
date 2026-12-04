#!/usr/bin/env node
// Screenshots of the demo apps against the misbehaving server, in Chromium, Firefox and WebKit.
//   node demo/screenshots.cjs                 -> docs/screenshots/*.png
//   node demo/screenshots.cjs chromium        only some browsers
// Needs: npm run build, node demo/build.mjs (React app). Firefox and WebKit must be installed for
// Playwright; set PLAYWRIGHT_BROWSERS_PATH if they live elsewhere.
'use strict';
const fs = require('fs');
const path = require('path');
const playwright = require('playwright');
const { startServer, precomputeAll } = require('../test-harness/server');
const { scenarios, files, overlay, allSettled, sleep } = require('./record.cjs');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'screenshots');

async function shoot(srv, browserName, kind, steps) {
  for (const s of scenarios) srv.resetCtx(s.name);
  const origin = `http://localhost:${srv.port}`;
  const url = `${origin}/sc/demo/app/${kind}/index.html?files=${encodeURIComponent(JSON.stringify(files(origin)))}`;
  const browser = await playwright[browserName].launch();
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`[${browserName} ${kind}] page error:`, e.message));
  const snap = async (name, caption) => {
    await overlay(page, caption);
    await sleep(400); // let the overlay's server counters refresh
    const file = path.join(OUT, `${kind}-${browserName}-${name}.png`);
    await page.screenshot({ path: file });
    console.log('  ->', path.relative(ROOT, file));
  };
  const name = `${kind === 'html' ? 'Plain HTML' : 'React'} app, ${browserName}`;
  try {
    await page.goto(url);
    await page.waitForSelector('.pill');
    await page.click('#all');
    await sleep(5000);
    await snap('1-downloading', `${name}: downloading four files from a misbehaving server`);
    if (steps === 'all') {
      await page.click('#pauseAll');
      await sleep(1500);
      await snap('2-paused', `${name}: paused, progress is stored`);
      await page.click('#reload');
      await page.waitForLoadState('load');
      await page.waitForSelector('.pill');
      await sleep(1000);
      await snap('3-after-reload', `${name}: after a page reload, progress restored from storage`);
      await page.click('#all');
    }
    await allSettled(page);
    await snap('4-done', `${name}: done, every file matches its SHA-256`);
  } finally {
    await ctx.close();
    await browser.close();
  }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  precomputeAll((m) => console.log(m));
  const srv = await startServer({ port: 0, libDir: path.join(ROOT, 'dist'), scenarios });
  const browsers = process.argv.slice(2).length ? process.argv.slice(2) : ['chromium', 'firefox', 'webkit'];
  try {
    for (const b of browsers) {
      console.log(`${b}: html`);
      await shoot(srv, b, 'html', b === 'chromium' ? 'all' : 'ends');
    }
    if (browsers.includes('chromium')) {
      console.log('chromium: react');
      await shoot(srv, 'chromium', 'react', 'all');
    }
  } finally {
    await srv.close();
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
