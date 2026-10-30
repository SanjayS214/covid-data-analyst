# COVID Data Analyst: 3 AI agents + 1 automation on Snowflake

**Live site:** https://covid-site.sanjay-dev.workers.dev  
**Code:** https://github.com/SanjayS214/covid-data-analyst  
**Built by:** Sanjay Sudhakar, AI Club at CU Boulder, Applied AI Development Program capstone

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

## Guardrails

- **Least privilege:** the site logs in as `COVID_WEB_USER` with the read-only `COVID_READER` role. It physically cannot change or delete data.
- **SQL filter** (`worker/tools.js`): only single `SELECT`/`WITH` statements; blocked keywords; results capped at 200 rows.
- **Step limits:** Planner 5, Checker 4, Writer 3, and at most 1 revision.
- **Output validation:** each agent's final answer is checked in code (numbers must cite a query that actually ran; chart columns must exist). Bad output is sent back to the agent to fix.
- **Rate limits:** at most 150 AI calls per hour site-wide, and a 2-minute cooldown on the automation.
- **Human in the loop:** uncertain reports are held until a reviewer approves them with a passcode.
- **Secrets:** the private key and passcode are Cloudflare secrets, never in this repo.

## Points of failure, and how much to trust it

| Failure | What happens |
|---|---|
| Agent writes wrong SQL (wrong country, wrong case type, double-counting) | Fact Checker re-derives the number another way and sends it back |
| AI states a number that isn't in the data | Code rejects key numbers that don't cite a real query; the checker compares claims to results |
| Snowflake or the AI is down | The agent stops and reports the error. Nothing is published |
| Invalid JSON or a bad chart from the AI | Rejected and retried within the step limit |
| Data limits | Data ends 2023-03-09; reported cases undercount infections. Shown as caveats |

**Trust level:** good for exploring data and drafting weekly briefings without a human, *because* every number is fact-checked and anything uncertain is held. It should **not** make real public-health decisions on its own; a human should review anything that drives a decision.

## Run it yourself

```bash
npm install
# local secrets (never committed): put SNOWFLAKE_PRIVATE_KEY=..., REVIEW_PASSCODE=... and GEMINI_API_KEY=... in .dev.vars
npm run dev                                  # http://localhost:8787
npx wrangler kv namespace create REPORTS     # once; paste the id into wrangler.jsonc
npx wrangler secret put SNOWFLAKE_PRIVATE_KEY < rsa_key.p8
npx wrangler secret put REVIEW_PASSCODE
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
