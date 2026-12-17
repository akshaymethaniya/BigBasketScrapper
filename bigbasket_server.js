// Local web page to run the bigbasket top-products scraper.
//
//   node bigbasket_server.js          then open http://localhost:3000
//
// The page only talks to this machine (bound to 127.0.0.1). Each run starts
// bigbasket_top_products.js as a child process with the chosen categories and top N,
// and the page polls the log until it finishes.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const DIR = __dirname;
const PORT = Number(process.env.PORT) || 3000;
const HOST = '127.0.0.1';
const RUNNER = path.join(DIR, 'bigbasket_top_products.js');
const UI = path.join(DIR, 'bigbasket_ui.html');
const STOP_FLAG = path.join(DIR, 'stop.flag'); // the runner stops gracefully when this file exists
const SKIP_FILE = path.join(DIR, 'skip.list'); // categories the user skipped before they started, one per line
const CATEGORIES = path.join(DIR, 'bigbasket_categories.json');
const CONFIG = path.join(DIR, 'bigbasket_config.json');
const MAX_TOP = 50;
const MAX_LOG_LINES = 500;

let job = null; // { running, lines, exitCode, resultPath, startedAt, finishedAt, topN, categories }

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 10000) reject(new Error('Request too large'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function validateRun(body) {
  const categories = body.categories;
  const top = Number(body.top);
  if (!Array.isArray(categories) || categories.length === 0) return 'Pick at least one category.';
  const known = new Set(readJson(CATEGORIES).categories.map((c) => c.slug));
  const unknown = categories.filter((s) => !known.has(s));
  if (unknown.length) return `Unknown categories: ${unknown.join(', ')}`;
  if (!Number.isInteger(top) || top < 1 || top > MAX_TOP) return `Top N must be a whole number from 1 to ${MAX_TOP}.`;
  if (body.pincode && !/^\d{6}$/.test(String(body.pincode))) return 'Pincode must be 6 digits, or left empty.';
  if (body.location !== undefined && body.location !== null && body.location !== '') {
    if (typeof body.location !== 'string' || body.location.length > 120) return 'Location must be a place name up to 120 characters.';
    if (body.pincode) return 'Choose a location or a pincode, not both.';
  }
  return null;
}

// Runs bigbasket_locations.js for a place name and returns its suggestions.
function searchLocations(query) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(DIR, 'bigbasket_locations.js'), query], { cwd: DIR, windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('The location search took too long. Try again.')); }, 90000);
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = out.split(/\r?\n/).find((l) => l.startsWith('@@LOCATIONS '));
      if (code !== 0 || !line) return reject(new Error(err.trim().split(/\r?\n/).pop() || 'The location search failed.'));
      try {
        resolve(JSON.parse(line.slice('@@LOCATIONS '.length)).suggestions);
      } catch {
        reject(new Error('The location search returned an unreadable answer.'));
      }
    });
  });
}

// The location switch shows up as the first progress card when a location or pincode was given.
function locationStep(job) {
  const s = job.steps.get('location') || { state: job.running ? 'queued' : 'not-run' };
  return { slug: 'location', state: s.state, page: 0, pages: 0, pulled: 0, discounted: 0, message: s.message || null, startedAt: null, elapsedMs: null };
}

function startRun(categories, top, pincode, location) {
  if (fs.existsSync(STOP_FLAG)) fs.unlinkSync(STOP_FLAG); // clear a stop left over from an earlier run
  if (fs.existsSync(SKIP_FILE)) fs.unlinkSync(SKIP_FILE); // and any skips left over from it
  job = {
    skipRequested: new Set(),
    pincode: pincode || null,
    location: location || null,
    locationLabel: location || (pincode ? `pincode ${pincode}` : null),
    running: true,
    lines: [],
    exitCode: null,
    resultPath: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    topN: top,
    categories,
    stopRequested: false,
    current: 0,
    total: categories.length,
    steps: new Map(), // slug -> latest progress event for that category
  };
  const args = [RUNNER, `--categories=${categories.join(',')}`, `--top=${top}`];
  if (location) args.push(`--location=${location}`);
  else if (pincode) args.push(`--pincode=${pincode}`);
  const child = spawn(process.execPath, args, { cwd: DIR, windowsHide: true });
  job.child = child;

  const onData = (chunk) => {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (line.startsWith('@@PROGRESS ')) {
        try {
          const ev = JSON.parse(line.slice('@@PROGRESS '.length));
          job.steps.set(ev.slug, { ...(job.steps.get(ev.slug) || {}), ...ev });
        } catch {
          // ignore a malformed progress line
        }
        continue;
      }
      job.lines.push(line);
      const saved = line.match(/^Saved: (.+)$/);
      if (saved) {
        job.resultPath = saved[1].trim();
        job.resultVersion = (job.resultVersion || 0) + 1; // the runner saves after each category
      }
      // The runner prints this banner once the results are saved. Closing the browser can take a few
      // seconds after that, so the page should stop showing "running" now, not when the process exits.
      if (line.startsWith('================ RESULTS')) {
        job.workDone = true;
        job.workDoneAt = new Date().toISOString();
      }
      const step = line.match(/^\[(\d+)\/(\d+)\]/); // the runner logs "[i/n] Category name"
      if (step) {
        job.current = Number(step[1]);
        job.total = Number(step[2]);
      }
    }
    if (job.lines.length > MAX_LOG_LINES) job.lines = job.lines.slice(-MAX_LOG_LINES);
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('close', (code) => {
    job.running = false;
    job.exitCode = code;
    job.finishedAt = new Date().toISOString();
    job.child = null;
    if (fs.existsSync(STOP_FLAG)) fs.unlinkSync(STOP_FLAG);
    if (fs.existsSync(SKIP_FILE)) fs.unlinkSync(SKIP_FILE);
    // After every search, refresh the loot deals from the run that just finished.
    if (job.resultPath) runDealCheck();
  });
  child.on('error', (err) => {
    job.lines.push(`Could not start the runner: ${err.message}`);
    job.running = false;
    job.exitCode = -1;
    job.finishedAt = new Date().toISOString();
    job.child = null;
  });
}

// Marks a category to be skipped. Only categories that have not started yet can be skipped.
function requestSkip(slug) {
  if (!job || !job.running) return 'Nothing is running.';
  if (!job.categories.includes(slug)) return 'That category is not part of this run.';
  const s = job.steps.get(slug);
  if (s && s.state !== 'queued') return 'That category has already started or finished, so it cannot be skipped.';
  if (!job.skipRequested.has(slug)) {
    job.skipRequested.add(slug);
    writeSkipFile();
    job.lines.push(`Skip requested for ${slug}.`);
  }
  return null;
}

// Keeps skip.list in step with the set of skipped categories.
function writeSkipFile() {
  fs.writeFileSync(SKIP_FILE, [...job.skipRequested].map((s) => s + '\n').join(''));
}

// Undoes a skip while the run is going: a waiting category stays in its place, and a category the
// runner already passed over is put back so it runs after the main list.
function requestRestore(slug) {
  if (!job || !job.running) return 'Nothing is running.';
  if (!job.categories.includes(slug)) return 'That category is not part of this run.';
  const s = job.steps.get(slug);
  const skipping = job.skipRequested.has(slug);
  const passedOver = !!s && s.state === 'skipped';
  if (!skipping && !passedOver) return 'That category is not skipped.';
  if (skipping && !passedOver && s && s.state !== 'queued') return 'That category has already started.';
  job.skipRequested.delete(slug);
  writeSkipFile();
  if (passedOver) job.steps.set(slug, { ...s, state: 'queued', message: null });
  job.lines.push(`Added back: ${slug}.`);
  return null;
}

function requestStop() {
  if (!job || !job.running) return false;
  if (!job.stopRequested) {
    job.stopRequested = true;
    fs.writeFileSync(STOP_FLAG, new Date().toISOString());
    job.lines.push('Stop requested. Finishing the current request, then saving the results so far...');
  }
  return true;
}

// Newest file (by modified time) named like <prefix>*.json in any results/<location>/ folder, or null.
// With `location` (the place name the run was made for), only files saved for that place are considered.
function latestResultFile(prefix, location) {
  const root = path.join(DIR, 'results');
  if (!fs.existsSync(root)) return null;
  const found = [];
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const dir = path.join(root, d.name);
    for (const f of fs.readdirSync(dir)) {
      if (!(f.startsWith(prefix) && f.endsWith('.json'))) continue;
      found.push({ file: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs });
    }
  }
  found.sort((a, b) => b.t - a.t);
  for (const { file } of found) {
    if (!location) return file;
    try {
      const data = readJson(file);
      if (data.location && data.location.requestedLocation === location) return file;
    } catch {
      // skip unreadable files
    }
  }
  return null;
}

// Runs bigbasket_deals.js on the latest scrape and returns its console output.
let dealsRunning = false;
let dealsVersion = 0; // goes up each time a deal check finishes, so the page knows to reload the loot deals
function runDealCheck() {
  if (dealsRunning) return Promise.resolve({ ok: false, output: 'A deal check is already running.' });
  dealsRunning = true;
  return new Promise((resolve) => {
    const finish = (result) => {
      dealsRunning = false;
      dealsVersion++;
      resolve(result);
    };
    const child = spawn(process.execPath, [path.join(DIR, 'bigbasket_deals.js')], { cwd: DIR });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.on('error', (e) => finish({ ok: false, output: e.message }));
    child.on('close', (code) => finish({ ok: code === 0, output }));
  });
}

// All locations' latest deal checks, merged into one list. Each deal carries its pincode and place.
function allLocationDeals() {
  const root = path.join(DIR, 'results');
  const out = { generatedAt: new Date().toISOString(), locations: [], deals: [], matched: 0 };
  if (!fs.existsSync(root)) return out;
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const file = path.join(root, d.name, 'deals.json');
    if (!fs.existsSync(file)) continue;
    const data = readJson(file);
    const loc = data.location || {};
    const pincode = loc.storedPincode || loc.requestedPincode || d.name;
    const place = loc.requestedLocation || `pincode ${pincode}`;
    out.locations.push({ pincode, place, runAt: data.runAt || null, firstRun: !!data.firstRun, matched: data.matched || 0 });
    out.matched += data.matched || 0;
    for (const x of data.deals || []) out.deals.push({ ...x, pincode, place });
  }
  out.deals.sort((a, b) => (b.score || 0) - (a.score || 0));
  return out;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);

    if (req.method === 'GET' && url.pathname === '/') {
      return send(res, 200, fs.readFileSync(UI, 'utf8'), 'text/html; charset=utf-8');
    }

    if (req.method === 'GET' && url.pathname === '/api/categories') {
      const cats = readJson(CATEGORIES);
      const cfg = readJson(CONFIG);
      return send(res, 200, {
        generatedAt: cats.generatedAt,
        categories: cats.categories.map((c) => ({
          name: c.name,
          slug: c.slug,
          subcategoryCount: c.subcategoryCount ?? (c.subcategories || []).length,
          subcategories: (c.subcategories || []).map((s) => s.name),
        })),
        defaults: { categories: Array.isArray(cfg.categories) ? cfg.categories : [], topN: cfg.topN },
        maxTop: MAX_TOP,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/run') {
      if (job && job.running) return send(res, 409, { error: 'A run is already in progress.' });
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        return send(res, 400, { error: 'Request body must be JSON.' });
      }
      const problem = validateRun(body);
      if (problem) return send(res, 400, { error: problem });
      const location = body.location ? String(body.location).trim() : null;
      startRun(body.categories, Number(body.top), body.pincode ? String(body.pincode) : null, location || null);
      return send(res, 202, { started: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/locations') {
      const q = (url.searchParams.get('q') || '').trim();
      if (q.length < 2 || q.length > 80) return send(res, 400, { error: 'Type at least 2 characters.' });
      try {
        return send(res, 200, { suggestions: await searchLocations(q) });
      } catch (e) {
        return send(res, 502, { error: e.message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/clear') {
      if (job && job.running) return send(res, 409, { error: 'Stop the search before clearing results.' });
      const dir = path.join(DIR, 'results');
      let deleted = 0;
      if (fs.existsSync(dir)) {
        // Only delete the scrape files this tool writes (inside each location folder). Deals files are kept.
        for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          for (const name of fs.readdirSync(path.join(dir, d.name))) {
            if (/^top-products-.*\.json$/.test(name)) {
              fs.unlinkSync(path.join(dir, d.name, name));
              deleted++;
            }
          }
        }
      }
      job = null; // clears the on-screen results and progress cards
      return send(res, 200, { deleted });
    }

    if (req.method === 'POST' && url.pathname === '/api/skip') {
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        return send(res, 400, { error: 'Request body must be JSON.' });
      }
      const problem = requestSkip(String(body.slug || ''));
      if (problem) return send(res, 409, { error: problem });
      return send(res, 202, { skipping: String(body.slug) });
    }

    if (req.method === 'POST' && url.pathname === '/api/unskip') {
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        return send(res, 400, { error: 'Request body must be JSON.' });
      }
      const problem = requestRestore(String(body.slug || ''));
      if (problem) return send(res, 409, { error: problem });
      return send(res, 202, { restored: String(body.slug) });
    }

    if (req.method === 'POST' && url.pathname === '/api/stop') {
      if (!requestStop()) return send(res, 409, { error: 'Nothing is running.' });
      return send(res, 202, { stopping: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      if (!job) return send(res, 200, { running: false, lines: [], exitCode: null, hasResult: false });
      // Once the results are saved the search counts as finished, even while the browser is still closing.
      const workOver = !job.running || !!job.workDone;
      const exitCode = job.exitCode !== null ? job.exitCode : (job.workDone ? (job.stopRequested ? 1 : 0) : null);
      return send(res, 200, {
        running: !workOver,
        dealsVersion,
        stopRequested: job.stopRequested,
        exitCode,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt || (job.workDone ? job.workDoneAt : null),
        topN: job.topN,
        categories: job.categories,
        current: job.current,
        total: job.total,
        steps: [...(job.pincode ? [locationStep(job)] : []), ...job.categories.map((slug) => {
          const s = job.steps.get(slug) || { state: 'queued' };
          // When the run is over, a category that never started is shown as not run.
          const state = !job.running && s.state === 'queued' ? 'not-run' : s.state;
          return { slug, state, page: s.page || 0, pages: s.pages || 0, pulled: s.pulled || 0, discounted: s.discounted || 0, message: s.message || null, startedAt: s.startedAt || null, elapsedMs: s.elapsedMs ?? null, skipRequested: job.skipRequested.has(slug) };
        })],
        lines: job.lines,
        hasResult: !!job.resultPath,
        resultVersion: job.resultVersion || 0,
        pincode: job.pincode || null,
        location: job.locationLabel || null,
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/result') {
      if (!job || !job.resultPath) return send(res, 404, { error: 'No result yet.' });
      const resolved = path.resolve(job.resultPath);
      const resultsDir = path.join(DIR, 'results') + path.sep;
      if (!resolved.startsWith(resultsDir) || !fs.existsSync(resolved)) return send(res, 404, { error: 'Result file not found.' });
      return send(res, 200, readJson(resolved));
    }

    if (req.method === 'GET' && url.pathname === '/api/products') {
      const loc = (url.searchParams.get('location') || '').trim() || null;
      const file = latestResultFile('top-products-', loc);
      if (!file) return send(res, 404, { error: loc ? `No scrape saved for ${loc} yet.` : 'No scrape results yet. Run a search first.' });
      return send(res, 200, readJson(file));
    }

    // Loot deals are not tied to a location: this returns the deals of every location.
    if (req.method === 'GET' && url.pathname === '/api/deals') {
      return send(res, 200, allLocationDeals());
    }

    if (req.method === 'POST' && url.pathname === '/api/deals/run') {
      if (dealsRunning) return send(res, 409, { error: 'A deal check is already running.' });
      const out = await runDealCheck();
      return send(res, out.ok ? 200 : 500, out);
    }

    send(res, 404, { error: 'Not found' });
  } catch (err) {
    send(res, 500, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`BigBasket top products: open http://localhost:${PORT} in your browser. Press Ctrl+C to stop.`);
});
