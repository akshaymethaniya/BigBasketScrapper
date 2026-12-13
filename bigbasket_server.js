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
  return null;
}

// The location switch shows up as the first progress card when a pincode was given.
function locationStep(job) {
  const s = job.steps.get('location') || { state: job.running ? 'queued' : 'not-run' };
  return { slug: 'location', state: s.state, page: 0, pages: 0, pulled: 0, discounted: 0, message: s.message || null, startedAt: null, elapsedMs: null };
}

function startRun(categories, top, pincode) {
  if (fs.existsSync(STOP_FLAG)) fs.unlinkSync(STOP_FLAG); // clear a stop left over from an earlier run
  if (fs.existsSync(SKIP_FILE)) fs.unlinkSync(SKIP_FILE); // and any skips left over from it
  job = {
    skipRequested: new Set(),
    pincode: pincode || null,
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
  if (pincode) args.push(`--pincode=${pincode}`);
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
      startRun(body.categories, Number(body.top), body.pincode ? String(body.pincode) : null);
      return send(res, 202, { started: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/clear') {
      if (job && job.running) return send(res, 409, { error: 'Stop the search before clearing results.' });
      const dir = path.join(DIR, 'results');
      let deleted = 0;
      if (fs.existsSync(dir)) {
        // Only delete the files this tool writes, nothing else in the folder.
        for (const name of fs.readdirSync(dir)) {
          if (/^top-products-.*\.json$/.test(name)) {
            fs.unlinkSync(path.join(dir, name));
            deleted++;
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
      return send(res, 200, {
        running: job.running,
        stopRequested: job.stopRequested,
        exitCode: job.exitCode,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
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
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/result') {
      if (!job || !job.resultPath) return send(res, 404, { error: 'No result yet.' });
      const resolved = path.resolve(job.resultPath);
      const resultsDir = path.join(DIR, 'results') + path.sep;
      if (!resolved.startsWith(resultsDir) || !fs.existsSync(resolved)) return send(res, 404, { error: 'Result file not found.' });
      return send(res, 200, readJson(resolved));
    }

    send(res, 404, { error: 'Not found' });
  } catch (err) {
    send(res, 500, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`BigBasket top products: open http://localhost:${PORT} in your browser. Press Ctrl+C to stop.`);
});
