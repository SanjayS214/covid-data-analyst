# COVID Data Analyst: 3 AI agents + 1 automation on Snowflake

**Live site:** https://covid-site.sanjay-dev.workers.dev  
**Code:** https://github.com/SanjayS214/covid-data-analyst  
**Built by:** Sanjay Sudhakar, AI Club at CU Boulder, Applied AI Development Program capstone

> **Note:** the live demo ran on a Snowflake free trial that ended in November 2026, so the site's live answers may no longer load. The screenshots below were taken from the working site.

## Screenshots

<table>
<tr>
<td width="50%" valign="top"><b>Ask the Analyst</b><br>A plain-English question goes through all 3 agents. The Fact Checker confirms the number with its own query, and the code checks it against the real rows.<br><br><img src="docs/screenshots/ask-the-analyst.png" alt="Ask the Analyst: India's worst COVID week, checked by 3 agents"></td>
<td width="50%" valign="top"><b>Weekly Reports (the automation)</b><br>The weekly briefing passed the quality gate and was published. The history also shows a run that failed safely and was held for a human.<br><br><img src="docs/screenshots/weekly-report.png" alt="Weekly COVID Briefing published by the automation"></td>
</tr>
</table>

**Data Explorer:** live weekly charts for any country, straight from Snowflake (no AI).

<img src="docs/screenshots/data-explorer.png" alt="Data Explorer: US new cases per week" width="800">

## The problem and the user

**User:** a public-health analyst (or any team member) who needs answers from a COVID database but doesn't write SQL.
**Problem:** getting a trustworthy number out of a large database means writing SQL, knowing the data's quirks (country spellings, province rows, cumulative vs. daily counts), and double-checking the result. That's slow, and mistakes are easy to miss.
**Solution:** ask in plain English. Three AI agents write the SQL, fact-check the numbers independently, and write a short briefing with a chart. A weekly automation publishes a new briefing on its own, but only if it passes the fact check. Anything uncertain waits for a human.

## How it works

```
Browser (React page)
   |  asks /api/...
Cloudflare Worker (backend: holds the secret keys, runs the agents + automation)
   |                                   |
Snowflake SQL API                   Google Gemini API
(JHU COVID-19 table, read-only)     (the LLM each agent uses to decide its next step)
```

### The 3 agents (the AI decides what to do)

| Agent | Goal | Tools it can use | What it decides |
|---|---|---|---|
| **1. Data Planner** | Answer the question with real numbers | `find_country`, `run_sql` | What data it needs, how to write the SQL, and how to fix it when results are empty or wrong |
| **2. Fact Checker** | Decide whether Agent 1's answer is correct | `find_country`, `run_sql` | What to verify and how (a different method), pass/fail, confidence, and what to fix |
| **3. Report Writer** | Write a 30-second briefing | `run_sql` | Which chart fits (line, bar or none), what to say, caveats, and whether a human must review |

Each agent runs the same loop (`worker/agents/runAgent.js`): **goal → reason → act (tool) → observe → evaluate → repeat**, with a step limit. Every step is logged and shown on the site.

### The automation (fixed steps, no AI decisions): Weekly COVID Briefing (`worker/automation.js`)

1. **Trigger:** Cloudflare cron every Monday at 14:00 UTC, or the "Run now" button
2. **Pick:** this week's question from a fixed list (by week number)
3. **Run:** hand it to the 3 agents (fixed order: Planner → Checker → one revision if it failed → Writer)
4. **Quality gate:** fixed rule. Publish only if the checker passed it with ≥ 0.7 confidence and the writer didn't flag it. Otherwise hold it for human review.
5. **Save:** the report and its full log go to Cloudflare KV
6. **Announce:** published reports become the site's "latest" briefing

**Why agents here and automation there:** writing and checking SQL for a new question needs judgment, so that's an agent. Scheduling, ordering, the publish rule and saving are predictable, so they're plain code.

## Guardrails and security

Hardened after a security review by Fred Zorgdrager (each fix is marked `Security:` in the code).

- **Least privilege:** the site logs in as `COVID_WEB_USER` with the `COVID_READER` role, which can only use one XSMALL warehouse and read the shared COVID database (shared Marketplace databases are read-only by nature). Verify with `SHOW GRANTS TO ROLE COVID_READER;`.
- **SQL guardrail** (`worker/tools.js`): one `SELECT`/`WITH` statement; comments, quoted identifiers, write keywords and system/metadata lookups (`INFORMATION_SCHEMA`, `SNOWFLAKE.*`, `RESULT_SCAN`, `CURRENT_*`…) are rejected; every `FROM`/`JOIN` must be `JHU_COVID_19` or a CTE; results are capped at 200 rows. The Snowflake role is still the real wall.
- **Server-side runs:** Agent 1 creates a run stored on the server under a random id. Agents 2 and 3 only receive that id, in a fixed order, so the browser cannot supply fake query results or a fake "pass".
- **Code-checked numbers:** every key number must appear (within 0.5%) in the rows of the query it cites, or the Planner's answer is rejected. Calculated percentages are marked "not auto-checked", and the quality gate holds any report with an unchecked number for a human.
- **Quality gate:** publish only if the Fact Checker passed with ≥ 0.7 confidence, the Writer didn't flag it, the Fact Checker ran its own query, and every key number was matched by code.
- **Admin passcode** (`ADMIN_PASSCODE`, at least 12 characters) is required for "Run now", human review and `/api/debug`. It is compared in constant time, and a visitor is locked out for 15 minutes after 5 wrong guesses.
- **Usage limits:** every AI call counts against an hourly budget of 80 (fails closed if storage is missing); per-visitor limits of 12 AI/admin requests and 60 public requests per minute; chart data is validated against the real country list and cached for 7 days; a 2-minute cooldown on the automation; step limits per agent and 60-second timeouts.
- **Errors:** the browser gets a short message and a reference id; full Snowflake/AI errors go only to the server logs (the agent still sees its own SQL error so it can fix the query).
- **Secrets:** the private key, Gemini key and admin passcode are Cloudflare secrets; `.gitignore` blocks `.dev.vars`, `.env*`, `*.pem`, `*.key` and key files.
- **Known limits:** KV counters are approximate under heavy concurrent traffic (fine for a class demo; a Durable Object would make them exact). The AI's own pass/fail grade is still one input to the gate.

## Points of failure, and how much to trust it

| Failure | What happens |
|---|---|
| Agent writes wrong SQL (wrong country, wrong case type, double-counting) | Fact Checker re-derives the number another way and sends it back |
| AI states a number that isn't in the data | Code rejects any key number that isn't found in its cited query's results |
| Snowflake or the AI is down | The agent stops and reports the error. Nothing is published |
| Safety check blocks a good query (happened once: it read `EXTRACT(YEAR FROM DATE)` as a table) | The run failed safely and was held for a human; the log showed the cause and the guardrail was fixed |
| Gemini is briefly overloaded | Retries once, then switches to a backup model; if all are busy, it stops and publishes nothing |
| Invalid JSON or a bad chart from the AI | Rejected and retried within the step limit |
| Data limits | Data ends 2023-03-09; reported cases undercount infections. Shown as caveats |

**Trust level:** good for exploring data and drafting weekly briefings without a human, *because* every number is fact-checked and anything uncertain is held. It should **not** make real public-health decisions on its own; a human should review anything that drives a decision.

## Run it yourself

```bash
npm install
# local secrets (never committed): put SNOWFLAKE_PRIVATE_KEY=..., ADMIN_PASSCODE=... and GEMINI_API_KEY=... in .dev.vars
npm run dev                                  # http://localhost:8787
npx wrangler kv namespace create REPORTS     # once; paste the id into wrangler.jsonc
npx wrangler secret put SNOWFLAKE_PRIVATE_KEY < rsa_key.p8
npx wrangler secret put ADMIN_PASSCODE        # at least 12 characters
npx wrangler secret put GEMINI_API_KEY
npm run deploy
```

Snowflake setup: a read-only role with `IMPORTED PRIVILEGES` on the COVID database and an XSMALL warehouse that auto-suspends after 60 seconds.

## Files

| File | What it is |
|---|---|
| `worker/index.js` | API routes and the cron handler |
| `worker/snowflake.js` | Key-pair login and the Snowflake SQL API |
| `worker/llm.js` | Calls the LLM: Google Gemini (free tier), or Snowflake Cortex on paid accounts |
| `worker/tools.js` | The agents' tools and the SQL guardrail |
| `worker/agents/runAgent.js` | The agent loop |
| `worker/agents/agents.js` | The 3 agents' instructions and output checks |
| `worker/pipeline.js` | Agent hand-off and the quality gate |
| `worker/automation.js` | The Weekly Briefing automation |
| `src/` | React website (Ask the Analyst, Weekly Reports, Data Explorer) |

Data: Starschema COVID-19 Epidemiological Data (Johns Hopkins CSSE) on Snowflake Marketplace.
