// Sends the latest BigBasket run summary to a Telegram chat, plus the full results file.
// Runs at the end of the GitHub Actions workflow (.github/workflows/bigbasket-daily.yml).
//
// Needs these environment variables (set as GitHub secrets):
//   TELEGRAM_BOT_TOKEN   token from @BotFather
//   TELEGRAM_CHAT_ID     the chat to message
// Set by the workflow:
//   RUN_OUTCOME          'success' | 'failure' | 'cancelled' | 'skipped'  (scraper step result)
//   RUN_URL              link to the GitHub Actions run

const fs = require('fs');
const path = require('path');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const OUTCOME = process.env.RUN_OUTCOME || 'unknown';
const RUN_URL = process.env.RUN_URL || '';
const RESULTS_DIR = path.join(__dirname, '..', 'results');
const MAX_CHUNK = 3800; // Telegram limit is 4096 characters per message; leave room for safety
const MAX_FILE_BYTES = 45 * 1024 * 1024; // Telegram bot upload limit is 50 MB
const DELAY_MS = 1100; // Telegram allows about one message per second per chat

if (!TOKEN || !CHAT_ID) {
  console.error('TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing. Add them as repository secrets.');
  process.exit(1);
}

const api = (method) => `https://api.telegram.org/bot${TOKEN}/${method}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Telegram HTML mode needs these three characters escaped.
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const rupees = (n) => (n == null ? 'n/a' : `₹${Number(n).toLocaleString('en-IN')}`);

// Same wording as the results web page (bigbasket_ui.html → availText).
function availText(a) {
  if (!a) return 'Unknown';
  if (a.notForSale) return 'Not for sale';
  if (a.button === 'Add') return 'Available';
  return a.button || a.status || 'Unknown';
}

function latestResultFile() {
  if (!fs.existsSync(RESULTS_DIR)) return null;
  const files = fs.readdirSync(RESULTS_DIR).filter((f) => f.endsWith('.json')).sort();
  return files.length ? path.join(RESULTS_DIR, files[files.length - 1]) : null;
}

// Header: run status, time, pincode, log link.
function buildHeader(data) {
  const ok = OUTCOME === 'success' && data && data.finished && !data.stoppedEarly;
  const icon = ok ? '✅' : data ? '⚠️' : '❌';
  const title = ok ? 'BigBasket run finished' : data ? 'BigBasket run finished with problems' : 'BigBasket run failed';
  const lines = [`${icon} <b>${title}</b>`];
  if (data) {
    lines.push(`Run time: ${esc(data.runAt)}`);
    if (data.location) lines.push(`Pincode: ${esc(data.location.storedPincode || data.location.requestedPincode)}`);
    if (data.stoppedEarly) lines.push(`Stopped early: ${esc(data.stoppedEarly)}`);
  } else {
    lines.push('No results file was written. Check the run log.');
  }
  if (RUN_URL) lines.push(`Log: ${esc(RUN_URL)}`);
  return lines.join('\n');
}

// Each category becomes a list of pieces. A piece is one line or a short group of lines that must stay together.
function categoryPieces(data) {
  const pieces = [];
  for (const r of data.results || []) {
    pieces.push([`<b>${esc(r.name)}</b>: ${r.productsWithDiscount} discounted of ${r.productsListed} listed`]);
    (r.top || []).forEach((p, i) => {
      const price = rupees(p.price) + (p.mrp != null && p.mrp !== p.price ? ` (MRP ${rupees(p.mrp)})` : '');
      const offer = p.discount > 0 ? `${p.discount}% off` : 'No discount';
      const piece = [
        `<b>${i + 1}. ${esc(p.name)}</b>`,
        `   ${price} · ${offer}`,
        `   Availability: ${esc(availText(p.availability))}`,
      ];
      // A plain URL on its own line; Telegram makes it clickable by itself.
      if (p.url) piece.push(`   ${esc(p.url)}`);
      pieces.push(piece);
    });
    pieces.push([]); // blank line between categories
  }
  return pieces;
}

// Packs pieces into messages under the Telegram size limit. Never splits a piece across messages.
function packMessages(header, pieces) {
  const messages = [];
  let current = header;
  for (const piece of pieces) {
    if (!piece.length) { current += '\n'; continue; }
    const block = '\n' + piece.join('\n');
    if (current.length + block.length > MAX_CHUNK) {
      messages.push(current.trim());
      current = piece.join('\n');
    } else {
      current += block;
    }
  }
  if (current.trim()) messages.push(current.trim());
  return messages;
}

async function post(method, body) {
  const res = await fetch(api(method), { method: 'POST', body });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) throw new Error(`Telegram ${method} failed: HTTP ${res.status} ${json.description || ''}`);
  return json;
}

async function sendText(text) {
  await post('sendMessage', new URLSearchParams({
    chat_id: CHAT_ID,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: 'true',
  }));
}

async function main() {
  const file = latestResultFile();
  let data = null;
  if (file) {
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      console.error(`Could not read ${path.basename(file)}: ${e.message}`);
    }
  }

  const messages = data ? packMessages(buildHeader(data), categoryPieces(data)) : [buildHeader(null)];
  for (let i = 0; i < messages.length; i++) {
    if (i > 0) await sleep(DELAY_MS);
    await sendText(messages[i]);
  }
  console.log(`Summary sent to Telegram in ${messages.length} message(s).`);

  if (file && fs.statSync(file).size <= MAX_FILE_BYTES) {
    const form = new FormData();
    form.append('chat_id', CHAT_ID);
    form.append('caption', `Full results: ${path.basename(file)}`);
    form.append('document', new Blob([fs.readFileSync(file)], { type: 'application/json' }), path.basename(file));
    await post('sendDocument', form);
    console.log('Results file sent to Telegram.');
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
