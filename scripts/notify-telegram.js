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
const MAX_TEXT = 4000; // Telegram limit is 4096 characters per message
const MAX_FILE_BYTES = 45 * 1024 * 1024; // Telegram bot upload limit is 50 MB

if (!TOKEN || !CHAT_ID) {
  console.error('TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing. Add them as repository secrets.');
  process.exit(1);
}

const api = (method) => `https://api.telegram.org/bot${TOKEN}/${method}`;

function latestResultFile() {
  if (!fs.existsSync(RESULTS_DIR)) return null;
  const files = fs.readdirSync(RESULTS_DIR).filter((f) => f.endsWith('.json')).sort();
  return files.length ? path.join(RESULTS_DIR, files[files.length - 1]) : null;
}

function buildMessage(data) {
  const lines = [];
  const ok = OUTCOME === 'success' && data && data.finished && !data.stoppedEarly;
  const icon = ok ? '✅' : data ? '⚠️' : '❌';
  const title = ok ? 'BigBasket run finished' : data ? 'BigBasket run finished with problems' : 'BigBasket run failed';
  lines.push(`${icon} ${title}`);
  if (data) {
    lines.push(`Run time: ${data.runAt}`);
    if (data.location) lines.push(`Pincode: ${data.location.storedPincode || data.location.requestedPincode}`);
    if (data.stoppedEarly) lines.push(`Stopped early: ${data.stoppedEarly}`);
    lines.push('');
    for (const r of data.results || []) {
      lines.push(`${r.name}: ${r.productsWithDiscount} discounted of ${r.productsListed} listed`);
      (r.top || []).forEach((p, i) => lines.push(`  ${i + 1}. ${p.name} - ${p.discount}% off`));
      lines.push('');
    }
  } else {
    lines.push('No results file was written. Check the run log.');
  }
  if (RUN_URL) lines.push(`Log: ${RUN_URL}`);
  let text = lines.join('\n').trim();
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT - 20) + '\n...(truncated)';
  return text;
}

async function post(method, body) {
  const res = await fetch(api(method), { method: 'POST', body });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) throw new Error(`Telegram ${method} failed: HTTP ${res.status} ${json.description || ''}`);
  return json;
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

  await post('sendMessage', new URLSearchParams({
    chat_id: CHAT_ID,
    text: buildMessage(data),
    disable_web_page_preview: 'true',
  }));
  console.log('Summary sent to Telegram.');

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
