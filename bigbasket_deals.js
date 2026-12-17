// Finds "loot deals" in the latest BigBasket run.
//
// It keeps a price history per product and delivery location (data/price-history.json),
// then compares today's prices with that history. Rules (thresholds in bigbasket_config.json → "deals"):
//   price-error     price or MRP is below priceErrorBelow rupees (for example ₹5). Often a listing mistake; verify before buying.
//   price-drop      price is at least dropPct% below the median of the last dropWindowDays days.
//   discount-jump   discount is at least discountJumpPts points above its usual (median) discount.
//   new-low         price is the lowest ever recorded for this product and location.
//
// Usage:  node bigbasket_deals.js [path/to/top-products-XXX.json]
//         (no argument = the latest top-products file in results/)
// Output: results/deals-<stamp>.json, and a short summary on the console.
// Runs after the scraper in .github/workflows/bigbasket-daily.yml.

const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const cfg = JSON.parse(fs.readFileSync(path.join(DIR, 'bigbasket_config.json'), 'utf8'));
const D = Object.assign({
  priceErrorBelow: 5,
  dropPct: 25,
  dropWindowDays: 14,
  discountJumpPts: 20,
  minHistory: 3,
  minDropRupees: 10,
  newLowPct: 10,
  keepDays: 60,
}, cfg.deals || {});

const RESULTS_DIR = path.join(DIR, cfg.output.folder);
const HIST_FILE = process.env.BB_HISTORY_FILE || path.join(DIR, 'data', 'price-history.json');
const DAY = 24 * 60 * 60 * 1000;

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const shiftDate = (ymd, days) => new Date(Date.parse(ymd + 'T00:00:00Z') + days * DAY).toISOString().slice(0, 10);
const rupees = (n) => (n == null ? 'n/a' : `₹${Number(n).toLocaleString('en-IN')}`);

// Folder name for a location: its place name with spaces and punctuation replaced by '_'.
function folderName(s) {
  return String(s).replace(/[^0-9A-Za-z]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'no-location';
}
// Key for a location: its place name as typed (one pincode can have several addresses), or the pincode.
function placeKey(run) {
  const l = run.location || {};
  return l.requestedLocation || (l.requestedPincode ? `pincode ${l.requestedPincode}` : 'no-location');
}

function latestRunFile() {
  if (process.argv[2]) return path.resolve(process.argv[2]);
  if (!fs.existsSync(RESULTS_DIR)) return null;
  // Newest scrape across all location folders (names start with the run time, so sorting works).
  const found = [];
  for (const d of fs.readdirSync(RESULTS_DIR, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    for (const f of fs.readdirSync(path.join(RESULTS_DIR, d.name))) {
      if (/^top-products-.*\.json$/.test(f)) found.push(path.join(RESULTS_DIR, d.name, f));
    }
  }
  found.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
  return found.length ? found[found.length - 1] : null;
}

function loadHistory() {
  if (!fs.existsSync(HIST_FILE)) return { version: 1, products: {} };
  try {
    return JSON.parse(fs.readFileSync(HIST_FILE, 'utf8'));
  } catch (e) {
    // Keep a copy of a damaged file instead of overwriting it silently.
    fs.copyFileSync(HIST_FILE, HIST_FILE + '.broken');
    console.warn(`History file was unreadable and was copied to ${HIST_FILE}.broken: ${e.message}`);
    return { version: 1, products: {} };
  }
}

// Adds today's prices to the history and drops observations older than keepDays.
function updateHistory(hist, run, today, loc) {
  const cutoff = shiftDate(today, -D.keepDays);
  const at = run.runAt; // each scrape is its own observation, so several runs on one day are kept
  for (const r of run.results || []) {
    for (const p of r.all || []) {
      if (p.price == null) continue;
      const key = `${loc}|${p.url}`;
      const entry = (hist.products[key] = hist.products[key] || { name: p.name, url: p.url, obs: [] });
      entry.name = p.name;
      entry.obs = entry.obs.filter((o) => o.at !== at && o.date >= cutoff);
      entry.obs.push({ at, date: today, price: p.price, mrp: p.mrp, discount: p.discount });
    }
  }
  for (const key of Object.keys(hist.products)) {
    const obs = hist.products[key].obs.filter((o) => o.date >= cutoff);
    if (!obs.length) delete hist.products[key];
    else hist.products[key].obs = obs;
  }
  hist.updatedAt = new Date().toISOString();
}

// Runs every rule for one product. Returns the matched reasons (empty if none).
function evaluate(p, prior, today, prevObs) {
  const reasons = [];
  const priceErrorBelow = D.priceErrorBelow;

  // A price or MRP below the threshold is almost always a listing error or a placeholder.
  const lowPrice = p.price != null && p.price > 0 && p.price < priceErrorBelow;
  const lowMrp = p.mrp != null && p.mrp > 0 && p.mrp < priceErrorBelow;
  if (lowPrice || lowMrp) {
    const what = lowPrice ? `price ${rupees(p.price)}` : `MRP ${rupees(p.mrp)}`;
    reasons.push({ type: 'price-error', score: 60, text: `Possible price error: ${what} (under ₹${priceErrorBelow}). Verify before buying.` });
  }

  const windowStart = shiftDate(today, -D.dropWindowDays);
  const window = prior.filter((o) => o.date >= windowStart && o.price != null);
  if (window.length >= D.minHistory && p.price != null) {
    const med = median(window.map((o) => o.price));
    const drop = Math.round((1 - p.price / med) * 100);
    // The price must have fallen since the previous run; a low price that was already there is not news.
    const fellSincePrev = prevObs && prevObs.price != null && p.price < prevObs.price;
    if (drop >= D.dropPct && med - p.price >= D.minDropRupees && fellSincePrev) {
      reasons.push({ type: 'price-drop', score: drop, text: `${drop}% below its ${D.dropWindowDays}-day median (${rupees(med)})` });
    }
    const medDisc = median(window.map((o) => o.discount || 0));
    const jump = Math.round((p.discount || 0) - medDisc);
    // The discount must also have risen since the previous run; a discount that was already there is not news.
    const risenSincePrev = prevObs ? (p.discount || 0) - (prevObs.discount || 0) >= D.discountJumpPts : false;
    if (jump >= D.discountJumpPts && risenSincePrev) {
      reasons.push({ type: 'discount-jump', score: jump, text: `Discount ${p.discount || 0}% vs usual ${Math.round(medDisc)}%` });
    }
  }

  const everPrices = prior.filter((o) => o.price != null).map((o) => o.price);
  // A new low must be a real drop below the earlier low, not a few rupees of noise.
  const fellToNewLow = prevObs && prevObs.price != null && p.price < prevObs.price;
  if (fellToNewLow && everPrices.length && p.price != null && p.price > 0 && p.price <= Math.min(...everPrices) * (1 - D.newLowPct / 100)) {
    reasons.push({ type: 'new-low', score: 30, text: `Lowest price seen in ${prior.length} earlier observations` });
  }
  return reasons;
}

// Rebuilds data/price-history.json by replaying every saved snapshot in run-time order.
// Use it once after the history format changed: node bigbasket_deals.js --rebuild
function rebuildHistory() {
  const base = RESULTS_DIR;
  if (!fs.existsSync(base)) { console.log('No results to rebuild from.'); return; }
  const runs = [];
  for (const folder of fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
    for (const f of fs.readdirSync(path.join(base, folder))) {
      if (!/^top-products-.*\.json$/.test(f)) continue;
      const run = JSON.parse(fs.readFileSync(path.join(base, folder, f), 'utf8'));
      const loc = placeKey(run);
      if (loc === 'no-location') continue; // runs without a delivery location are not tracked
      runs.push({ loc, run });
    }
  }
  runs.sort((a, b) => String(a.run.runAt).localeCompare(String(b.run.runAt)));
  const hist = { version: 1, products: {} };
  for (const { loc, run } of runs) updateHistory(hist, run, run.runAt.slice(0, 10), loc);
  fs.writeFileSync(HIST_FILE, JSON.stringify(hist, null, 2));
  console.log(`Rebuilt history from ${runs.length} snapshot(s): ${Object.keys(hist.products).length} products.`);
}

function main() {
  if (process.argv.includes('--rebuild')) return rebuildHistory();
  const file = latestRunFile();
  if (!file) {
    console.log('No top-products file found. Nothing to check.');
    return;
  }
  const run = JSON.parse(fs.readFileSync(file, 'utf8'));
  const loc = placeKey(run);
  const today = (run.runAt || new Date().toISOString()).slice(0, 10);

  const hist = loadHistory();
  const prefix = `${loc}|`;
  // First run for this location: nothing to compare with yet, so store the data and detect nothing.
  // An observation is "earlier" when its run time is before this run's. Entries saved before run times were
  // recorded have only a date, so they count only when they are from an earlier day.
  const earlier = (o) => (o.at ? o.at < run.runAt : o.date < today);
  const firstRun = !Object.keys(hist.products).some((k) => k.startsWith(prefix) && hist.products[k].obs.some(earlier));
  // Run time of the previous scrape for this location (undefined if there is none with a run time).
  const prevAt = Object.keys(hist.products)
    .filter((k) => k.startsWith(prefix))
    .flatMap((k) => hist.products[k].obs.map((o) => o.at))
    .filter((a) => a && a < run.runAt)
    .sort()
    .pop();

  // Evaluate against the history BEFORE today is added, so a day's own price cannot count as its baseline.
  const evaluated = [];
  const seen = new Set();
  // Price-error checks need no history, so they run on the first run too. History rules simply find nothing yet.
  for (const r of run.results || []) {
    for (const p of r.all || []) {
      const key = `${loc}|${p.url}`;
      if (seen.has(key)) continue; // same product in two categories
      seen.add(key);
      if (p.availability && p.availability.notForSale) continue;
      const prior = (hist.products[key] ? hist.products[key].obs : []).filter(earlier);
      // Like-for-like only: a product must also be in the previous run for this location.
      // A product that just appeared (new listing, or a category scraped for the first time) has no fair baseline.
      // Without a baseline, only the price-error check applies (it needs no history).
      const hasBaseline = !prevAt || prior.some((o) => o.at === prevAt);
      // The previous run's observation of this product (the baseline for "what changed").
      const last = prior.find((o) => o.at === prevAt) || prior[prior.length - 1];
      let reasons = evaluate(p, prior, today, last);
      if (!hasBaseline) reasons = reasons.filter((r) => r.type === 'price-error');
      if (reasons.length) {
        // The previous run's price and discount, shown next to the current ones.
        evaluated.push({
          name: p.name,
          url: p.url,
          category: r.name,
          price: p.price,
          mrp: p.mrp,
          discount: p.discount,
          previous: last ? { price: last.price, discount: last.discount, at: last.at || null, date: last.date || null } : null,
          image: p.image || null,
          availability: p.availability,
          score: reasons.reduce((s, x) => s + x.score, 0),
          reasons,
        });
      }
    }
  }
  evaluated.sort((a, b) => b.score - a.score);
  // Every flagged product is kept (no top-N cut); the UI sorts them.
  const deals = evaluated;

  updateHistory(hist, run, today, loc);
  fs.mkdirSync(path.dirname(HIST_FILE), { recursive: true });
  fs.writeFileSync(HIST_FILE, JSON.stringify(hist, null, 2));

  // This location's folder: its scrape files (kept by the scraper) and the deals file.
  const locDir = path.join(RESULTS_DIR, folderName(loc));
  fs.mkdirSync(locDir, { recursive: true });

  const locKeys = Object.keys(hist.products).filter((k) => k.startsWith(prefix));
  const withHistory = locKeys.filter((k) => hist.products[k].obs.length >= D.minHistory).length;
  const out = {
    runAt: run.runAt,
    location: run.location,
    generatedAt: new Date().toISOString(),
    sourceFile: path.basename(file),
    firstRun,
    historyProducts: locKeys.length,
    productsWithEnoughHistory: withHistory,
    matched: evaluated.length,
    deals,
  };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // One deals file per location, replaced on every check.
  const outPath = path.join(locDir, 'deals.json');
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));

  console.log(`\n================ LOOT DEALS ================`);
  console.log(`Location key: ${loc}. Stored ${locKeys.length} products.`);
  if (firstRun) {
    console.log('First run for this location: only price-error checks apply. Drop and new-low checks start on the next run.');
  }
  console.log(`History: ${withHistory} products have enough history for drop rules.`);
  console.log(`Matched: ${evaluated.length} (showing top ${deals.length})`);
  for (const d of deals) {
    console.log(`  [${d.score}] ${d.name} - ${rupees(d.price)}: ${d.reasons.map((x) => x.text).join('; ')}`);
  }
  console.log(`Saved: ${outPath}`);
}

try {
  main();
} catch (err) {
  console.error(`Deal check failed: ${err.message}`);
  process.exit(1);
}
