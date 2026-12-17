// Top products by discount for any bigbasket category, using the same APIs the website calls.
//
//   node bigbasket_top_products.js --refresh                       rebuild bigbasket_categories.json (the 16 main categories)
//   node bigbasket_top_products.js                                 run with bigbasket_config.json
//   node bigbasket_top_products.js --categories=fruits-vegetables,eggs-meat-fish --top=10
//   node bigbasket_top_products.js --categories=all --top=5        all 16 main categories
//
// A main category's listing already includes its subcategories, so one run per main category covers them.
//
// Setup once:  npm install playwright
//
// Why a browser: bigbasket's API sits behind a security gateway that rejects plain HTTP clients
// (HTTP 403). So every request is made from inside a real browser page, using that page's session.
//
// Files:
//   bigbasket_config.json        settings: categories, topN, delays, retries, limits
//   bigbasket_categories.json    the 16 main categories, each with its subcategories (made by --refresh)
//   results/                     one JSON file per run

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const DIR = __dirname;
const CONFIG_PATH = path.join(DIR, 'bigbasket_config.json');
const CATEGORIES_PATH = path.join(DIR, 'bigbasket_categories.json');
const SITE = 'https://www.bigbasket.com';
const HOME_PAGE = `${SITE}/cl/fruits-vegetables/`; // any bigbasket page works; this one has the session cookies
// The web page creates this file to ask for a graceful stop. The run checks it between requests,
// saves what it has finished so far, and exits.
const STOP_FLAG = path.join(DIR, 'stop.flag');
const stopRequested = () => fs.existsSync(STOP_FLAG);
// skip.list: one category slug per line, written by the web page's Skip buttons while a run is going.
const SKIP_FILE = path.join(DIR, 'skip.list');
const skipRequested = (slug) => fs.existsSync(SKIP_FILE) && fs.readFileSync(SKIP_FILE, 'utf8').split(/\r?\n/).includes(slug);
const STOP_MESSAGE = 'Stopped by user. Results below are the categories finished before the stop.';

class FatalError extends Error {} // stops the whole run (blocked, rate-limited, unexpected reply)
class CategoryError extends Error {} // skips one category, the run continues
class PageSkip extends Error {} // one API request could not be read; the rest of the category continues

const ts = () => new Date().toLocaleTimeString();
const log = (msg) => console.log(`[${ts()}] ${msg}`);
// Progress events for the web page. One JSON line per change; the page updates one card per category.
const emit = (event) => console.log(`@@PROGRESS ${JSON.stringify(event)}`);
// Waits in short steps so a stop request takes effect within about half a second.
async function sleep(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (stopRequested()) throw new FatalError(STOP_MESSAGE);
    await new Promise((r) => setTimeout(r, Math.min(500, Math.max(0, end - Date.now()))));
  }
  if (stopRequested()) throw new FatalError(STOP_MESSAGE);
}
const jitter = (cfg) => Math.floor(Math.random() * cfg.delays.jitterMs);

// Request pacing shared by all page workers in the run.
// Pages of one category run in parallel, but every request start is at least `gapMs` after the previous one.
// If BigBasket answers 429 or a 5xx once, the run drops to one page at a time with the full pageMs gap.
const throttle = { degraded: false, gapMs: 0, nextSlot: 0 };
function resetThrottle(cfg) {
  throttle.degraded = false;
  throttle.gapMs = cfg.delays.pageStaggerMs;
  throttle.nextSlot = 0;
}
function slowDown(cfg, status, label) {
  if (throttle.degraded) return;
  throttle.degraded = true;
  throttle.gapMs = cfg.delays.pageMs;
  log(`  BigBasket answered HTTP ${status} (${label}); pages now load one at a time, ${cfg.delays.pageMs} ms apart`);
}
// Reserves the next request start time synchronously, so parallel workers never start together.
async function reserveSlot(cfg) {
  const now = Date.now();
  const at = Math.max(now, throttle.nextSlot);
  throttle.nextSlot = at + throttle.gapMs + jitter(cfg);
  if (at > now) await sleep(at - now);
}

// ---------- config and arguments ----------

function loadJson(p, hint) {
  if (!fs.existsSync(p)) throw new Error(`${path.basename(p)} not found. ${hint || ''}`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function parseArgs(argv) {
  const args = { refresh: false, categories: null, top: null, pincode: null, location: null };
  for (const a of argv) {
    if (a === '--refresh') args.refresh = true;
    else if (a.startsWith('--categories=')) args.categories = a.slice('--categories='.length).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a.startsWith('--top=')) args.top = parseInt(a.slice('--top='.length), 10);
    else if (a.startsWith('--pincode=')) args.pincode = a.slice('--pincode='.length).trim();
    else if (a.startsWith('--location=')) args.location = a.slice('--location='.length).trim();
    else throw new Error(`Unknown option: ${a}`);
  }
  if (args.top !== null && (!Number.isInteger(args.top) || args.top < 1)) throw new Error('--top must be a whole number of 1 or more');
  if (args.pincode !== null && !/^\d{6}$/.test(args.pincode)) throw new Error('--pincode must be a 6-digit Indian pincode');
  if (args.location !== null && (!args.location || args.location.length > 120)) throw new Error('--location must be a place name of 1 to 120 characters');
  if (args.location && args.pincode) throw new Error('Use either --location or --pincode, not both');
  return args;
}

function resolveCategories(selection, all) {
  if (selection === 'all') return all;
  if (!Array.isArray(selection)) throw new Error('"categories" must be an array of main category slugs, or "all"');
  const bySlug = new Map(all.map((c) => [c.slug, c]));
  const missing = selection.filter((s) => !bySlug.has(s));
  if (missing.length) throw new Error(`Unknown category slug(s): ${missing.join(', ')}. Run --refresh to update the list, or check bigbasket_categories.json.`);
  return selection.map((s) => bySlug.get(s));
}

// ---------- API calls (made from inside the browser page) ----------

// Runs in the browser: one GET with the page's cookies. Returns status, headers and parsed body.
async function fetchInBrowser(url) {
  const res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch (e) {
    body = null;
  }
  return { status: res.status, retryAfter: res.headers.get('retry-after'), body, snippet: body ? null : text.slice(0, 120) };
}

function backoffMs(cfg, attempt) {
  const exp = Math.min(cfg.retry.maxBackoffMs, cfg.retry.baseBackoffMs * 2 ** (attempt - 1));
  return exp + jitter(cfg);
}

// Status codes that are worth another try: the request may succeed later.
const RETRYABLE = new Set([408, 425, 500, 502, 503, 504]);

// GET with a retry policy based on the status code. Returns the parsed JSON body, or throws:
//   FatalError  - stop the whole run (blocked, bot check, rate limit that will not clear, stop pressed)
//   PageSkip    - this one request cannot be read; the caller skips it and carries on with the rest
// Policy:
//   200 JSON                 success
//   200 not JSON             FatalError (a bot-check or gateway page)
//   401, 403                 FatalError, no retry (access refused)
//   429                      retry, waiting Retry-After if sent, else backoff; FatalError when it will not clear
//   408, 425, 5xx           retry with backoff; PageSkip when it will not clear
//   network/browser error    retry with backoff; PageSkip when it will not clear
//   other 4xx (400, 404 ...) no retry; PageSkip (the page does not exist or is not available)
async function apiGet(page, url, cfg, label) {
  const max = cfg.retry.maxAttempts;
  for (let attempt = 1; attempt <= max; attempt++) {
    if (stopRequested()) throw new FatalError(STOP_MESSAGE);
    let r;
    try {
      r = await page.evaluate(fetchInBrowser, url);
    } catch (e) {
      if (attempt === max) throw new PageSkip(`${label}: browser request failed after ${max} tries: ${e.message}`);
      const wait = backoffMs(cfg, attempt);
      log(`  ${label}: browser error (${e.message}); retry ${attempt}/${max - 1} in ${Math.round(wait / 1000)}s`);
      await sleep(wait);
      continue;
    }

    if (r.status === 200 && r.body) return r.body;
    if (r.status === 200) {
      throw new FatalError(`${label}: reply was not JSON (possibly a security or bot-check page): ${r.snippet}`);
    }
    if (r.status === 401 || r.status === 403) {
      throw new FatalError(`${label}: HTTP ${r.status}, access refused. Stopping so the API is not hit while blocked.`);
    }

    const retryAfter = Number(r.retryAfter);
    const serverWait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null;

    if (r.status === 429) {
      slowDown(cfg, 429, label);
      if (attempt === max) throw new FatalError(`${label}: still rate-limited (HTTP 429) after ${max} tries. Stopping.`);
      const wait = serverWait ?? backoffMs(cfg, attempt);
      log(`  ${label}: rate-limited (HTTP 429); waiting ${Math.round(wait / 1000)}s, retry ${attempt}/${max - 1}`);
      await sleep(wait);
      continue;
    }
    if (RETRYABLE.has(r.status)) {
      slowDown(cfg, r.status, label);
      if (attempt === max) throw new PageSkip(`${label}: HTTP ${r.status} after ${max} tries`);
      const wait = serverWait ?? backoffMs(cfg, attempt);
      log(`  ${label}: HTTP ${r.status}; retry ${attempt}/${max - 1} in ${Math.round(wait / 1000)}s`);
      await sleep(wait);
      continue;
    }
    if (r.status === 204) throw new PageSkip(`${label}: BigBasket returned no listing (HTTP 204 No Content); the category may be empty right now`);
    // Any other error code (for example 404) will not change on a retry.
    throw new PageSkip(`${label}: HTTP ${r.status}, not retried`);
  }
  throw new PageSkip(`${label}: no response after ${max} tries`);
}

// ---------- category list ----------

async function refreshCategories(page, cfg) {
  log('Fetching category tree from /ui-svc/v1/category-tree');
  const tree = await apiGet(page, `${SITE}/ui-svc/v1/category-tree`, cfg, 'category-tree').catch((e) => {
    if (e instanceof PageSkip) throw new FatalError(e.message); // without the category list nothing can run
    throw e;
  });
  if (!Array.isArray(tree.categories)) throw new FatalError('category-tree: unexpected reply shape');

  // Only the main (level 0) categories, the same ones as the "Shop by Category" dropdown.
  // Each keeps its subcategories as a list for reference; its listing call covers them all.
  const listingOf = (n) => ({ type: n.type || 'pc', slug: n.slug });
  const subcategoriesOf = (nodes, parents) =>
    (nodes || []).flatMap((n) => [
      {
        name: n.name,
        slug: n.slug,
        path: [...parents, n.name].join(' > '),
        listing: listingOf(n),
      },
      ...subcategoriesOf(n.children, [...parents, n.name]),
    ]);

  const categories = tree.categories.map((n) => ({
    id: n.id,
    name: n.name,
    slug: n.slug,
    path: n.name,
    listing: listingOf(n),
    subcategoryCount: subcategoriesOf(n.children, [n.name]).length,
    subcategories: subcategoriesOf(n.children, [n.name]),
  }));

  const out = { generatedAt: new Date().toISOString(), count: categories.length, categories };
  fs.writeFileSync(CATEGORIES_PATH, JSON.stringify(out, null, 2));
  const subTotal = categories.reduce((s, c) => s + c.subcategoryCount, 0);
  log(`Wrote ${categories.length} main categories (${subTotal} subcategories nested under them) to bigbasket_categories.json`);
}

// ---------- one category ----------

async function topForCategory(page, cat, cfg, topN) {
  const label = cat.slug;
  const t0 = Date.now(); // when this category started, for the time shown in the progress list
  const listingUrl = (n) => `${SITE}/listing-svc/v2/products?type=${cat.listing.type}&slug=${cat.listing.slug}&page=${n}`;

  // If the first page cannot be read, the category cannot be read at all, so it is skipped.
  const first = await apiGet(page, listingUrl(1), cfg, label).catch((e) => {
    if (e instanceof PageSkip) throw new CategoryError(e.message);
    throw e;
  });
  const info = first.tabs && first.tabs[0] && first.tabs[0].product_info;
  if (!info || !Array.isArray(info.products)) throw new CategoryError(`${label}: unexpected listing reply shape`);

  const totalPages = Number(info.number_of_pages) || 0;
  const cap = cfg.limits.maxPagesPerCategory;
  const pagesToRead = cap ? Math.min(cap, totalPages) : totalPages;
  const emitState = (state, extra = {}) =>
    emit({ slug: cat.slug, state, page: 0, pages: pagesToRead, pulled: listed, discounted: [...found.values()].filter((p) => p.discount > 0).length, startedAt: t0, ...extra });

  const found = new Map();
  const skippedPages = [];
  let listed = 0;
  const add = (products) => {
    for (const p of products) {
      listed++;
      const text = p.pricing && p.pricing.discount && p.pricing.discount.d_text;
      const m = text && String(text).match(/(\d+)%/);
      if (!found.has(p.absolute_url)) {
        const disc = (p.pricing && p.pricing.discount) || {};
        found.set(p.absolute_url, {
          name: `${p.desc} ${p.w || ''}`.replace(/\s+/g, ' ').trim(),
          discount: m ? +m[1] : 0, // 0 when the product has no discount shown
          price: disc.prim_price && disc.prim_price.sp != null ? Number(disc.prim_price.sp) : null,
          mrp: disc.mrp != null ? Number(disc.mrp) : null,
          availability: {
            status: p.availability ? p.availability.avail_status || null : null,
            button: p.availability ? p.availability.button || null : null,
            notForSale: !!(p.availability && p.availability.not_for_sale),
          },
          url: SITE + p.absolute_url,
          image: (p.images && p.images[0] && (p.images[0].s || p.images[0].m)) || null, // small product photo
        });
      }
    }
  };
  add(info.products);
  emitState('running', { page: 1 });

  // Pages 2..N are read by a few parallel workers. Pacing is handled by reserveSlot().
  const pending = [];
  for (let n = 2; n <= pagesToRead; n++) pending.push(n);
  let next = 0;
  let pagesDone = 1;
  let abort = false; // set when a fatal error happens, so the other workers stop taking new pages
  const worker = async () => {
    while (!abort && next < pending.length) {
      const n = pending[next++];
      await reserveSlot(cfg);
      if (abort) return;
      let body;
      try {
        body = await apiGet(page, listingUrl(n), cfg, label);
      } catch (e) {
        if (!(e instanceof PageSkip)) {
          abort = true;
          throw e;
        }
        // One bad page does not cost the rest of the category: note it and move on.
        skippedPages.push({ page: n, reason: e.message });
        log(`  ${label}: skipped page ${n} of ${pagesToRead} (${e.message})`);
        continue;
      }
      const products = body.tabs && body.tabs[0] && body.tabs[0].product_info && body.tabs[0].product_info.products;
      if (!Array.isArray(products)) {
        abort = true;
        throw new CategoryError(`${label}: page ${n} has an unexpected reply shape`);
      }
      add(products);
      pagesDone++;
      emitState('running', { page: pagesDone });
    }
  };
  const workers = throttle.degraded ? 1 : Math.max(1, Math.min(cfg.concurrency.pages, pending.length));
  if (workers > 1) log(`  ${label}: reading ${pending.length} more pages, ${workers} at a time`);
  await Promise.all(Array.from({ length: workers }, worker));
  skippedPages.sort((a, b) => a.page - b.page);

  const all = [...found.values()].sort((a, b) => b.discount - a.discount);
  const discounted = all.filter((p) => p.discount > 0);
  const top = discounted.slice(0, topN);
  return { slug: cat.slug, name: cat.name, path: cat.path, productsListed: listed, productsWithDiscount: discounted.length, pagesRead: pagesToRead, elapsedMs: Date.now() - t0, skippedPages, top, all };
}

// ---------- location ----------

// Normalises "Kothrud ,  Pune" to "Kothrud, Pune" so the picker's text can be compared with a saved description.
const normLocation = (s) => String(s).replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').trim();

// Switches BigBasket's delivery location the way a visitor does: open the location picker in the header,
// search, pick the matching suggestion. target is { description } (a place name from the UI search) or { pincode }.
// Returns the pincode BigBasket actually stored ('' when BigBasket only stores coordinates for a place name).
async function setLocation(page, target) {
  const byName = !!target.description;
  const typed = byName ? target.description.split(',')[0].trim() : target.pincode;
  log(`Setting location to ${byName ? target.description : `pincode ${target.pincode}`}`);
  // The header is rendered by JavaScript after the page loads, so wait for it and retry the search for a while.
  await page.waitForSelector('header', { timeout: 15000 }).catch(() => {});
  const findAndOpen = () => page.evaluate(() => {
    const isLocationText = (t) => /Showing products|Select Location|Deliver(y)? to|\b\d{6}\b/i.test(t);
    const candidates = [...document.querySelectorAll('header *, [class*="header" i] *, nav *')]
      .filter((e) => e.offsetParent && e.children.length === 0 && isLocationText(e.innerText || ''));
    const leaf = candidates[0];
    if (!leaf) return false;
    (leaf.closest('button, a, [role="button"]') || leaf).click();
    return true;
  });
  let opened = false;
  for (let i = 0; i < 10 && !opened; i++) {
    opened = await findAndOpen();
    if (!opened) await sleep(1500);
  }
  if (!opened) {
    const shot = path.join(DIR, 'results', `debug-location-${Date.now()}.png`);
    fs.mkdirSync(path.dirname(shot), { recursive: true });
    await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
    const info = await page.evaluate(() => ({ url: location.href, title: document.title, headerText: (document.querySelector('header') || document.body).innerText.slice(0, 300) })).catch(() => null);
    log(`Location debug: ${JSON.stringify(info)}`);
    log(`Screenshot saved to ${shot}`);
    throw new Error('Could not find the location button in the BigBasket header');
  }

  const search = page.locator('input[placeholder="Search for area or street name"]:visible').first();
  await search.waitFor({ timeout: 8000 }).catch(() => { throw new Error('The location picker did not open'); });

  // A place name is searched in full first (the same text the location search uses), then by its first part.
  // BigBasket returns different suggestions for the two, so the full text is tried first.
  // A pincode is searched as typed. A suggestion is picked only when its text matches exactly.
  const queries = byName ? [target.description, typed] : [typed];
  const pickFrom = (desc, pin) => page.evaluate(({ pin, desc }) => {
    const norm = (s) => String(s).replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').trim();
    const box = [...document.querySelectorAll('input[placeholder="Search for area or street name"]')].find((i) => i.offsetParent);
    if (!box) return { picked: false, seen: [] };
    let el = box;
    for (let i = 0; i < 6 && el.parentElement; i++) el = el.parentElement;
    const items = [...el.querySelectorAll('li')].filter((l) => l.offsetParent);
    if (!desc) {
      const byPin = items.find((l) => (l.innerText || '').trim().startsWith(pin + ','));
      if (byPin) { byPin.click(); return { picked: true, seen: [] }; }
      return { picked: false, seen: items.slice(0, 5).map((l) => norm(l.innerText || '')) };
    }
    // 1) exact text match.
    let li = items.find((l) => norm(l.innerText || '') === desc);
    // 2) same words in another order (BigBasket reorders parts, e.g. "Sector 2, R K Puram" vs "R K Puram Sector 2"):
    //    the same pincode when the saved text has one, and the best word overlap of at least 60%.
    if (!li) {
      const words = (s) => new Set(String(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1));
      const want = words(desc);
      const wantPin = (desc.match(/\b\d{6}\b/) || [])[0];
      let best = 0;
      for (const cand of items) {
        const text = norm(cand.innerText || '');
        if (wantPin && !text.includes(wantPin)) continue;
        const got = words(text);
        const inter = [...want].filter((w) => got.has(w)).length;
        const score = inter / new Set([...want, ...got]).size;
        if (score >= 0.6 && score > best) { best = score; li = cand; }
      }
    }
    if (li) { li.click(); return { picked: true, seen: [] }; }
    return { picked: false, seen: items.slice(0, 5).map((l) => norm(l.innerText || '')) };
  }, { pin, desc });

  let picked = false;
  const seenAll = [];
  for (const q of queries) {
    await search.fill(q);
    await sleep(2500);
    const r = await pickFrom(byName ? normLocation(target.description) : null, target.pincode || null);
    if (r.picked) { picked = true; break; }
    seenAll.push(...r.seen);
    log(`No exact suggestion for "${q}"`);
  }
  if (!picked) {
    const hint = seenAll.length ? ` BigBasket suggested: ${[...new Set(seenAll)].join(' | ')}` : ' BigBasket returned no suggestions.';
    throw new Error(byName
      ? `BigBasket has no location suggestion matching "${target.description}".${hint}`
      : `BigBasket has no location suggestion for pincode ${target.pincode}.${hint}`);
  }

  await sleep(3000);
  const cookies = await page.context().cookies();
  const cookieValue = (name) => cookies.find((c) => c.name === name)?.value || '';
  let stored = cookieValue('_bb_pin_code');
  if (!stored) {
    // Some saves set only the address cookie, and the pincode is inside it.
    let address = cookieValue('_bb_addressinfo');
    try { address = decodeURIComponent(address); } catch { /* keep the raw value */ }
    const m = address.match(/\b(\d{6})\b/);
    if (m) stored = m[1];
  }
  const latLong = cookieValue('_bb_lat_long');
  // Results are kept per pincode, so a save without a pincode is treated as a failed attempt and retried.
  if (!stored) throw new Error(`BigBasket did not report a pincode for ${byName ? target.description : `pincode ${target.pincode}`}`);
  log(`Location saved. BigBasket stored pincode ${stored}.${latLong ? ' Coordinates saved.' : ''}`);
  return stored;
}

// ---------- main ----------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadJson(CONFIG_PATH);
  if (args.top !== null) cfg.topN = args.top;
  if (args.categories) cfg.categories = args.categories;
  let storedPincode = null;

  let browser;
  try {
    try {
      browser = await chromium.launch({ channel: 'msedge', headless: false });
    } catch {
      browser = await chromium.launch({ headless: false });
    }
    // A wide viewport keeps the full header (with the location button) visible; small viewports collapse it.
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    log(`Opening ${HOME_PAGE}`);
    await page.goto(HOME_PAGE, { waitUntil: 'domcontentloaded' });
    await sleep(2500);

    const target = args.location ? { description: args.location } : args.pincode ? { pincode: args.pincode } : null;
    const targetLabel = args.location || (args.pincode ? `pincode ${args.pincode}` : '');
    if (target) {
      emit({ slug: 'location', state: 'running', message: targetLabel });
      try {
        // The header sometimes renders late or differently on a given load, so reload and retry a few times.
        for (let attempt = 1; ; attempt++) {
          try {
            storedPincode = await setLocation(page, target);
            break;
          } catch (e) {
            if (attempt >= 3) throw e;
            log(`Location attempt ${attempt} failed (${e.message}). Reloading and trying again.`);
            await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await sleep(3000);
          }
        }
      } catch (e) {
        emit({ slug: 'location', state: 'error', message: e.message });
        throw e;
      }
      emit({ slug: 'location', state: 'done', message: args.location ? `Delivery location is now ${args.location}` : `Delivery pincode is now ${storedPincode}` });
      await page.goto(HOME_PAGE, { waitUntil: 'domcontentloaded' });
      await sleep(2500);
    }

    if (args.refresh) {
      await refreshCategories(page, cfg);
      return;
    }

    const catFile = loadJson(CATEGORIES_PATH, 'Run: node bigbasket_top_products.js --refresh');
    const selected = resolveCategories(cfg.categories, catFile.categories);
    if (!selected.length) throw new Error('No categories selected. Pick some in the web page, or pass --categories=<slug,...> or set "categories" in bigbasket_config.json.');
    log(`Running ${selected.length} categor${selected.length === 1 ? 'y' : 'ies'}, top ${cfg.topN} each`);
    selected.forEach((cat) => emit({ slug: cat.slug, state: 'queued', page: 0, pages: 0, pulled: 0, discounted: 0 }));

    resetThrottle(cfg);
    const results = [];
    const errors = [];
    let stopped = null;
    let consecutiveFailures = 0;
    const MAX_FAILURES_IN_A_ROW = 3; // after this many failed categories in a row, stop so the API is not hit while it is blocking us

    // One folder per delivery location: results/<pincode>/top-products-<time>.json
    // One folder per place name (one pincode can have several addresses).
    const placeName = args.location || (args.pincode ? `pincode ${args.pincode}` : 'no-location');
    const locFolder = path.join(DIR, cfg.output.folder, folderName(placeName));
    fs.mkdirSync(locFolder, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outPath = path.join(locFolder, `top-products-${stamp}.json`);
    const runAt = new Date().toISOString();
    // Saves the file after every category, so the web page can show results while the run continues.
    const save = (finished) => {
      fs.writeFileSync(outPath, JSON.stringify({
        runAt,
        topN: cfg.topN,
        finished,
        location: args.location ? { requestedLocation: args.location, storedPincode } : args.pincode ? { requestedPincode: args.pincode, storedPincode } : null,
        stoppedEarly: stopped,
        results,
        errors,
      }, null, 2));
      console.log(`Saved: ${outPath}`);
    };

    // The order can grow: categories the user skipped and then added back are run after the main list.
    const order = [...selected];
    const userSkipped = new Set(); // categories passed over because the user skipped them
    for (let i = 0; ; i++) {
      if (i >= order.length) {
        const back = selected.filter((c) => userSkipped.has(c.slug) && !skipRequested(c.slug));
        if (!back.length) break;
        back.forEach((c) => { userSkipped.delete(c.slug); order.push(c); });
        log(`Running ${back.length} category${back.length === 1 ? '' : 'ies'} the user added back`);
      }
      const cat = order[i];
      if (stopRequested()) {
        stopped = STOP_MESSAGE;
        log('Stop requested. Saving the results finished so far.');
        break;
      }
      if (skipRequested(cat.slug)) {
        // Skipped from the web page before it started: no request is made and no wait is spent on it.
        emit({ slug: cat.slug, state: 'skipped', message: 'Skipped by you before it started' });
        log(`[${i + 1}/${selected.length}] ${cat.path}: skipped by you`);
        userSkipped.add(cat.slug);
        continue;
      }
      if (i > 0) {
        const wait = cfg.delays.categoryMs + jitter(cfg);
        log(`Waiting ${Math.round(wait / 1000)}s before the next category (${i + 1}/${selected.length})`);
        await sleep(wait);
      }
      log(`[${i + 1}/${selected.length}] ${cat.path}`);
      try {
        const r = await topForCategory(page, cat, cfg, cfg.topN);
        results.push(r);
        consecutiveFailures = 0;
        emit({ slug: cat.slug, state: 'done', page: r.pagesRead, pages: r.pagesRead, pulled: r.productsListed, discounted: r.productsWithDiscount, elapsedMs: r.elapsedMs });
      } catch (e) {
        if (stopRequested()) {
          // The user pressed Stop while this category was running: keep what is finished and end.
          stopped = STOP_MESSAGE;
          emit({ slug: cat.slug, state: 'stopped', message: STOP_MESSAGE });
          log('STOPPED by user.');
          break;
        }
        // Any other failure skips this category and the run goes on with the next one.
        errors.push({ slug: cat.slug, error: e.message });
        emit({ slug: cat.slug, state: 'error', message: e.message });
        log(`SKIPPED ${cat.slug}: ${e.message}`);
        consecutiveFailures++;
        if (consecutiveFailures >= MAX_FAILURES_IN_A_ROW) {
          stopped = `${MAX_FAILURES_IN_A_ROW} categories failed in a row, so the run was stopped. Last error: ${e.message}`;
          log(`STOPPED: ${stopped}`);
          break;
        }
      }
      save(false);
    }

    save(true);
    pruneLocationFolder(locFolder, 2);

    console.log('\n================ RESULTS ================');
    for (const r of results) {
      console.log(`\n${r.path}  (${r.productsWithDiscount} discounted of ${r.productsListed} listed)`);
      if (!r.top.length) console.log('  no discounted products');
      r.top.forEach((p, i) => console.log(`  ${i + 1}. ${p.name} - ${p.discount}% off`));
    }
    if (errors.length) {
      console.log('\nErrors:');
      errors.forEach((e) => console.log(`  ${e.slug}: ${e.error}`));
    }
    if (stopped) console.log(`\nRun stopped early: ${stopped}`);
  } finally {
    if (browser) await browser.close();
  }
}

// Folder name for a location: its place name with spaces and punctuation replaced by '_'.
function folderName(s) {
  return String(s).replace(/[^0-9A-Za-z]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'no-location';
}
// Keeps only the newest `keep` scrape files in one location folder. File names start with the run time, so sorting works.
function pruneLocationFolder(dir, keep) {
  const files = fs.readdirSync(dir).filter((x) => /^top-products-.*\.json$/.test(x)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) {
    fs.unlinkSync(path.join(dir, f));
    console.log(`Removed old result: ${f}`);
  }
}

main().catch((err) => {
  console.error(`[${ts()}] ${err.message}`);
  process.exit(1);
});
