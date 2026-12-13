# BigBasket Top Discounts: Automated Daily Run on GitHub Actions

This guide sets up the BigBasket scraper so it runs on a schedule in GitHub Actions, saves the results, and sends a summary plus the results file to a Telegram chat after every run.

## What gets automated

| Piece | File | Job |
|---|---|---|
| Schedule and runner | `.github/workflows/bigbasket-daily.yml` | Runs every day at 09:00 IST (03:30 UTC), or on demand |
| Scraper | `bigbasket_top_products.js` | Collects the top discounted products per category |
| Notifier | `scripts/notify-telegram.js` | Sends the Telegram summary and the JSON file |
| Storage | GitHub Actions artifact | Keeps the results for 30 days, downloadable from the run page |

## Files in this project

```
.github/workflows/bigbasket-daily.yml   workflow (cron + manual trigger)
scripts/notify-telegram.js               Telegram notifier
bigbasket_top_products.js                scraper (unchanged)
bigbasket_config.json                    scraper settings (unchanged)
bigbasket_categories.json                list of 16 main categories (unchanged)
package.json, package-lock.json          Node dependencies (playwright)
```

Commit everything above to the repository. Do not commit `results/`, `node_modules/`, or `.playwright-mcp/`. Add these lines to a `.gitignore` file at the project root:

```
node_modules/
results/
.playwright-mcp/
stop.flag
skip.list
```

---

## Part 1: One-time setup

### Step 1. Create a Telegram bot

1. In Telegram, open a chat with **@BotFather**.
2. Send `/newbot`, then follow the prompts for a name and a username (the username must end in `bot`).
3. BotFather replies with a **bot token** that looks like `123456789:AAH...`. Copy it. Treat it as a password.

### Step 2. Get your chat ID

1. In Telegram, open your new bot and send it any message, such as `hello`.
   For a group chat instead: add the bot to the group and send a message in the group.
2. In a browser, open this URL, replacing `<TOKEN>` with your bot token:

   ```
      https://api.telegram.org/bot<TOKEN>/getUpdates
   ```

3. In the JSON response, find `"chat":{"id": ...}`. That number is your **chat ID**.
   Group chat IDs are negative numbers, such as `-1001234567890`.

If `result` is empty, send another message to the bot and reload the page.

### Step 3. Create the GitHub repository

1. On github.com, click **New repository**. Use **Private** unless you want the code public.
   Keep in mind that a public repository's results and logs are visible to everyone.
2. From the project folder, push the code:

   ```bash
   git init
   git add .
   git commit -m "Add BigBasket scraper with daily GitHub Actions run"
   git branch -M main
   git remote add origin https://github.com/<your-user>/<your-repo>.git
   git push -u origin main
   ```

   Replace `<your-user>/<your-repo>` with your values.

### Step 4. Add the secrets

1. In the repository, go to **Settings → Secrets and variables → Actions → New repository secret**.
2. Add these two secrets:

   | Name | Value |
   |---|---|
   | `TELEGRAM_BOT_TOKEN` | the token from Step 1 |
   | `TELEGRAM_CHAT_ID` | the chat ID from Step 2 |

Never put the token in a file in the repository.

### Step 5. Allow workflows to run

1. Go to the **Actions** tab. If GitHub shows a message asking you to enable workflows, click **I understand my workflows, go ahead and enable them**.
2. Under **Settings → Actions → General → Workflow permissions**, keep **Read repository contents permission**. The workflow already asks for only what it needs.

---

## Part 2: First test run (do this before trusting the schedule)

1. Go to **Actions → BigBasket top discounts → Run workflow**.
2. Use the defaults, or set:
   - `categories`: `fruits-vegetables` (one category, faster test) or `all`
   - `top`: `5`
   - `pincode`: your 6-digit delivery pincode
3. Click **Run workflow**, then open the run.
4. Check that:
   - each step is green,
   - a Telegram message arrives with the summary,
   - a `.json` file arrives in the chat,
   - an artifact named `bigbasket-results-<n>` appears at the bottom of the run page.

If the run fails, see **Troubleshooting** below.

---

## Part 3: The schedule

The workflow runs once a day at **03:30 UTC (09:00 IST)**. To change the time, edit the `cron` line in `.github/workflows/bigbasket-daily.yml`:

```yaml
- cron: '30 3 * * *'   # minute hour day month weekday, in UTC
```

Examples:

| Want (IST) | Cron (UTC) |
|---|---|
| 09:00 daily | `30 3 * * *` |
| 18:00 daily | `30 12 * * *` |
| 09:00 Mon–Fri | `30 3 * * 1-5` |
| every 6 hours | `0 */6 * * *` |

Notes on scheduled runs:

- Scheduled runs only start from the default branch (`main`).
- GitHub may start a scheduled run a few minutes late during busy periods. This is normal.
- In a **public** repository, GitHub disables scheduled workflows after 60 days with no repository activity. A private repository is not affected in the same way. If the schedule stops, make a small commit or run the workflow manually to re-enable it.
- The `concurrency` setting stops two scrapes from running at once.

---

## What the workflow does, step by step

1. **Check out** the repository.
2. **Set up Node.js 20** and cache npm packages.
3. **`npm ci`** installs `playwright` from `package-lock.json`.
4. **Install Chromium** with `npx playwright install --with-deps chromium`, plus `xvfb`.
5. **Run the scraper** under `xvfb-run`. The scraper opens a browser window (it is set to `headless: false`), and the virtual display lets it run on a server with no screen. The workflow passes `--categories`, `--top`, and `--pincode`.
6. **Save the results** from `results/` as an artifact for 30 days. This runs even if the scraper failed, so partial results are kept.
7. **Send the Telegram message**: a summary per category, a link to the run log, and the full JSON file. This runs even if the scraper failed, so you always hear about a failure.
8. **Mark the run red** if the scraper failed, so failures are visible in the Actions tab.

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Run stops with `HTTP 403` or "non-JSON reply" | BigBasket's security gateway blocks GitHub's cloud IP addresses. The scraper stops on purpose so it does not keep hitting a blocked API. | Run the scraper from a self-hosted runner on your own machine or network (see **Option B** below). |
| `Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID` | Secrets not added, or the name is misspelled. | Check Step 4. Secret names are case-sensitive. |
| Telegram `chat not found` or `Forbidden` | The bot was never messaged, or was removed from the group. | Send the bot a message (Step 2), then re-run. |
| Telegram `Unauthorized` | Wrong or revoked token. | Create a new token with `/token` in @BotFather and update the secret. |
| Telegram message arrives but no file | The results file is over 45 MB, or the scraper wrote none. | Check the artifact on the run page. |
| `Executable doesn't exist` for the browser | Chromium was not installed. | Re-run. If it persists, check the "Install Chromium" step log. |
| `Missing X server or $DISPLAY` | `xvfb-run` was not used. | Keep the `xvfb-run -a` prefix in the Run scraper step. |
| `Unknown category slug(s)` | A slug in `categories` does not match `bigbasket_categories.json`. | Use the slugs in that file, or `all`. |
| Run timed out after 180 minutes | Too many categories or pages with the delays in the config. | Set `categories` to fewer slugs, or set `limits.maxPagesPerCategory` in `bigbasket_config.json`. |

### Option B: run on your own machine (if BigBasket blocks GitHub's servers)

If the first test run fails with `HTTP 403`, GitHub's servers are being blocked. The same notifier works with a self-hosted runner:

1. In the repository, go to **Settings → Actions → Runners → New self-hosted runner**. Choose Windows and follow the commands shown.
2. In `bigbasket-daily.yml`, change `runs-on: ubuntu-latest` to `runs-on: self-hosted`, and remove the `xvfb` install and the `xvfb-run -a` prefix. A Windows desktop does not need a virtual display. Keep the Telegram steps.
3. Keep the runner's machine on at the scheduled time.

A self-hosted runner runs the code on your computer. Only use it with a repository you control.

---

## Security notes

- The secrets are only given to workflow runs from the default branch. Pull requests from other people do not get them.
- The bot token is never printed in the logs. GitHub also masks secret values in logs.
- Anyone with write access to the repository can change the workflow and read the secrets. Limit collaborators accordingly.
- BigBasket's terms of use govern how its data may be used. Keep the request rate in `bigbasket_config.json` at the current, polite values.

---

## Checklist

- [ ] Telegram bot created, token copied
- [ ] Chat ID found with `getUpdates`
- [ ] Repository created and code pushed
- [ ] `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` secrets added
- [ ] Workflows enabled in the Actions tab
- [ ] Manual test run is green, Telegram message and file received
- [ ] Cron time checked against your timezone
