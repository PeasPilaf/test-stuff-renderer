# Reddit client-side download feasibility test

`node run.js` / `node run2.js` start `server.js` (acts as "your site" on http://localhost:8080)
and use Playwright/Chromium to run real cross-origin `fetch()` calls to Reddit from that page.
Run date: 2026-11-03, from a cloud/datacenter IP (the JSON 403s may partly be IP-based).
Note: the Playwright context overrides the user-agent with a normal Chrome UA string.

## Results
| Thing | Browser fetch from another origin |
|---|---|
| `www/old/api.reddit.com` `.json` / `.rss` listings | FAIL - Reddit answers 403 with no CORS headers |
| `www.reddit.com/api/v1/access_token`, `oauth.reddit.com` | FAIL - blocked by CORS |
| `i.redd.it` images | OK - bytes readable, canvas not tainted |
| `v.redd.it` `DASHPlaylist.mpd`, `HLSPlaylist.m3u8` | OK |
| `v.redd.it` `CMAF_<res>.mp4` + `CMAF_AUDIO_{64,128}.mp4` (names come from the manifest) | OK - full bytes, 200 |
| `preview.redd.it` | FAIL - no CORS |

Takeaways: media bytes can be downloaded entirely in the browser (video and audio are separate
files and need a client-side mux). The post URL -> media URL step cannot be done from the browser.
Untested: whether a server (or a bookmarklet/extension running on reddit.com) can get that metadata.
