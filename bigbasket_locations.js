// Looks up BigBasket delivery-location suggestions for a place name, e.g. "Kothrud".
//
//   node bigbasket_locations.js "Kothrud"
//
// Opens BigBasket in a browser, types the text into the header's location picker, and prints the
// suggestions as one line: @@LOCATIONS {"suggestions":[{"description":"...","mainText":"...","secondaryText":"..."}]}
// Used by bigbasket_server.js for the location search box. Same browser approach as the scraper,
// because BigBasket blocks plain HTTP requests.

const { chromium } = require('playwright');

const HOME_PAGE = 'https://www.bigbasket.com/cl/fruits-vegetables/';
const query = (process.argv[2] || '').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (query.length < 2 || query.length > 80) throw new Error('Type at least 2 characters.');

  let browser;
  try {
    // Must be headful: BigBasket answers headless browsers with HTTP 403 "Access Denied" (tested).
    try {
      browser = await chromium.launch({ channel: 'msedge', headless: false });
    } catch {
      browser = await chromium.launch({ headless: false });
    }
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    await page.goto(HOME_PAGE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('header', { timeout: 15000 }).catch(() => {});
    await sleep(2000);

    // Open the location picker: the header button that shows the current delivery area.
    let opened = false;
    for (let i = 0; i < 10 && !opened; i++) {
      opened = await page.evaluate(() => {
        const isLocationText = (t) => /Showing products|Select Location|Deliver(y)? to|\b\d{6}\b/i.test(t);
        const leaf = [...document.querySelectorAll('header *, [class*="header" i] *, nav *')]
          .find((e) => e.offsetParent && e.children.length === 0 && isLocationText(e.innerText || ''));
        if (!leaf) return false;
        (leaf.closest('button, a, [role="button"]') || leaf).click();
        return true;
      });
      if (!opened) await sleep(1500);
    }
    if (!opened) throw new Error('Could not find the location button in the BigBasket header.');

    const search = page.locator('input[placeholder="Search for area or street name"]:visible').first();
    await search.waitFor({ timeout: 8000 }).catch(() => { throw new Error('The location picker did not open.'); });
    await search.fill(query);
    await sleep(2500);

    const suggestions = await page.evaluate(() => {
      const box = [...document.querySelectorAll('input[placeholder="Search for area or street name"]')].find((i) => i.offsetParent);
      if (!box) return [];
      let el = box;
      for (let i = 0; i < 6 && el.parentElement; i++) el = el.parentElement;
      const norm = (s) => String(s).replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').trim();
      return [...el.querySelectorAll('li')]
        .filter((l) => l.offsetParent)
        .map((l) => {
          const parts = (l.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
          const mainText = (parts[0] || '').replace(/,$/, '').trim();
          const secondaryText = (parts[1] || '').trim();
          return { description: norm(l.innerText || ''), mainText, secondaryText };
        })
        .filter((s) => s.description);
    });
    console.log(`@@LOCATIONS ${JSON.stringify({ suggestions })}`);
  } finally {
    if (browser) await browser.close();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
