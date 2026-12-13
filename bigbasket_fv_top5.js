// Gets the top 5 products by discount in the bigbasket Fruits & Vegetables category,
// using the same listing API the website calls (listing-svc/v2/products).
//
// Why a browser: bigbasket's API is behind a security gateway that rejects plain HTTP
// clients (HTTP 403), so the requests are made from inside a real browser page,
// using that page's session.
//
// Setup (once):   npm install playwright
// Run:            node bigbasket_fv_top5.js
// Uses the installed Microsoft Edge (channel "msedge"); falls back to bundled Chromium if Edge is missing.

const { chromium } = require('playwright');

const CATEGORY_URL = 'https://www.bigbasket.com/cl/fruits-vegetables/';
const SLUG = 'fruits-vegetables';

async function launch() {
  try {
    return await chromium.launch({ channel: 'msedge', headless: false });
  } catch {
    return await chromium.launch({ headless: false });
  }
}

async function main() {
  const browser = await launch();
  const page = await browser.newPage();
  try {
    const log = (msg) => console.log(`[${new Date().toLocaleTimeString()}] ${msg}`);

    log(`Opening ${CATEGORY_URL}`);
    await page.goto(CATEGORY_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    log('Category page loaded. Starting API calls from the page session.');

    // Fetches one listing page from inside the browser and returns the product list plus paging info.
    const fetchPage = (n) =>
      page.evaluate(
        async ({ slug, n }) => {
          const res = await fetch(`/listing-svc/v2/products?type=pc&slug=${slug}&page=${n}`, {
            credentials: 'include',
            headers: { Accept: 'application/json' },
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const j = await res.json();
          const info = j.tabs[0].product_info;
          return {
            pages: info.number_of_pages,
            total: info.total_count,
            products: info.products.map((p) => ({
              name: `${p.desc} ${p.w || ''}`.trim(),
              absolute_url: p.absolute_url,
              d_text: p.pricing && p.pricing.discount && p.pricing.discount.d_text,
            })),
          };
        },
        { slug: SLUG, n }
      );

    const first = await fetchPage(1);
    const totalPages = first.pages;
    log(`Found ${first.total} products across ${totalPages} pages.`);

    const seen = new Map();
    const add = (products) => {
      let newOnes = 0;
      for (const p of products) {
        const m = p.d_text && p.d_text.match(/(\d+)%/);
        if (!m) continue; // no discount shown
        if (!seen.has(p.absolute_url)) {
          seen.set(p.absolute_url, {
            name: p.name,
            discount: +m[1],
            url: 'https://www.bigbasket.com' + p.absolute_url,
          });
          newOnes++;
        }
      }
      return newOnes;
    };

    const progress = (n, added) =>
      log(`Page ${n}/${totalPages}: ${added} discounted products added (running total ${seen.size}).`);
    progress(1, add(first.products));

    for (let n = 2; n <= totalPages; n++) {
      const j = await fetchPage(n);
      progress(n, add(j.products));
    }

    const result = { pages: totalPages, total: first.total, products: [...seen.values()] };
    log(`Done. Fetched ${result.pages} pages, ${result.products.length} products with a discount.`);

    const top5 = [...result.products].sort((a, b) => b.discount - a.discount).slice(0, 5);
    console.log('Top 5 by discount:');
    top5.forEach((p, i) => console.log(`${i + 1}. ${p.name} - ${p.discount}% off\n   ${p.url}`));
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
