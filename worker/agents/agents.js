// =====================================================================
// THE THREE AGENTS
// Each one = a job description (system prompt) + allowed tools + a step
// limit + a check that its final output has the right shape.
// =====================================================================
import { runAgent } from "./runAgent.js";
import { SCHEMA_NOTES } from "../tools.js";

const num = (v) => typeof v === "number" && Number.isFinite(v);
const queryExists = (ctx, n) => Number.isInteger(n) && n >= 1 && n <= ctx.queries.length;

function previewQueries(queries, max = 12) {
  return queries
    .map(
      (q) =>
        `Query ${q.number} (by ${q.by}${q.purpose ? `, ${q.purpose}` : ""}):\n${q.sql}\nColumns: ${q.columns.join(", ")} | ${q.rowCount} rows\n` +
        JSON.stringify(q.rows.slice(0, max))
    )
    .join("\n\n");
}

// ---------------------------------------------------------------------
// AGENT 1: DATA PLANNER. Question -> SQL -> answer with numbers.
// ---------------------------------------------------------------------
export function runPlanner(env, ctx, { question, feedback }) {
  return runAgent({
    env,
    ctx,
    name: "Data Planner",
    maxSteps: 5,
    toolNames: ["find_country", "run_sql"],
    system: `You are the DATA PLANNER agent in a COVID-19 analytics tool used by public-health analysts.
GOAL: answer the analyst's question using real numbers from Snowflake.
Plan which data you need, check country spellings when unsure, write SQL, look at the results, and fix your query if the results are empty, an error, or don't fit the question.
Every number in your answer must come from one of your query results.
Note: in Snowflake, NULL values sort FIRST with ORDER BY ... DESC. Use "ORDER BY x DESC NULLS LAST" when finding a maximum.

${SCHEMA_NOTES}

FINAL OUTPUT (action "finish"), args:
{"answer": "2-4 plain-English sentences that directly answer the question",
 "key_numbers": [{"label": "short label", "value": 123, "unit": "cases | deaths | percent | other", "query": <number of the query it came from>}],
 "assumptions": ["any choices you made, e.g. which dates count as 'the winter wave'"]}`,
    task:
      `QUESTION: ${question}` +
      (feedback?.length
        ? `\n\nThe FACT CHECKER rejected your previous answer. Fix these problems:\n- ${feedback.join("\n- ")}`
        : ""),
    validateFinish(a, c) {
      if (typeof a.answer !== "string" || a.answer.length < 10) return { ok: false, error: '"answer" must be a sentence.' };
      if (!Array.isArray(a.key_numbers) || a.key_numbers.length === 0) return { ok: false, error: '"key_numbers" must list at least one number.' };
      const checked = [];
      for (const k of a.key_numbers.slice(0, 8)) {
        if (!num(k.value)) return { ok: false, error: `key number "${k.label}" needs a numeric value.` };
        if (!queryExists(c, k.query)) return { ok: false, error: `key number "${k.label}" must cite a query number that you actually ran.` };
        // Security: the CODE checks the number really appears in the cited query's results.
        const found = valueInQuery(k.value, c.queries[k.query - 1]);
        if (!found && k.unit !== "percent")
          return { ok: false, error: `key number "${k.label}" (${k.value}) does not appear in query ${k.query}'s results. Cite the query that contains it, or run one that does.` };
        checked.push({ ...k, verified: found }); // percentages may be calculated, so they're marked unverified
      }
      return {
        ok: true,
        value: {
          answer: a.answer,
          key_numbers: checked,
          assumptions: Array.isArray(a.assumptions) ? a.assumptions.slice(0, 5) : [],
        },
      };
    },
  });
}

// ---------------------------------------------------------------------
// AGENT 2: FACT CHECKER. Independently re-checks Agent 1's work.
// ---------------------------------------------------------------------
export function runChecker(env, ctx, { question, planner }) {
  return runAgent({
    env,
    ctx,
    name: "Fact Checker",
    maxSteps: 4,
    toolNames: ["find_country", "run_sql"],
    system: `You are the FACT CHECKER agent. You did NOT write the answer below. Your job is to decide if it is correct and safe to show an analyst.
Decide what is most important to verify, then verify it with your OWN queries. Prefer a different method than the planner used, for example:
- recompute the most important number another way (SUM of DIFFERENCE vs the change in CASES),
- confirm the country names really exist and no rows were missed or double-counted (province/county rows),
- confirm the date range matches the question, and the right CASE_TYPE was used,
- confirm the answer actually answers the question that was asked.
Run at least one verification query. Re-running the planner's same SQL (or the same math with a different filter) is NOT verification: your main check must use a DIFFERENT method, and you must say which method in "method".
Note: in Snowflake, NULL values sort FIRST when you ORDER BY ... DESC, so a "top" row can be NULL; filter NULLs or use NULLS LAST.
Differences under 1% (from data corrections) are acceptable.

${SCHEMA_NOTES}

FINAL OUTPUT (action "finish"), args:
{"verdict": "pass" or "fail",
 "confidence": number from 0 to 1 (use 0.95+ only if a different method agreed),
 "checks": [{"claim": "what you checked", "method": "how", "ok": true or false, "note": "what you found"}],
 "problems": ["specific fixes the planner must make (empty if pass)"]}`,
    task: `QUESTION: ${question}

PLANNER'S ANSWER: ${planner.answer}
KEY NUMBERS: ${JSON.stringify(planner.key_numbers)}
ASSUMPTIONS: ${JSON.stringify(planner.assumptions)}

QUERIES RUN SO FAR (with preview rows):
${previewQueries(ctx.queries)}`,
    validateFinish(a) {
      if (a.verdict !== "pass" && a.verdict !== "fail") return { ok: false, error: '"verdict" must be "pass" or "fail".' };
      if (!num(a.confidence) || a.confidence < 0 || a.confidence > 1) return { ok: false, error: '"confidence" must be a number from 0 to 1.' };
      if (!Array.isArray(a.checks) || a.checks.length === 0) return { ok: false, error: '"checks" must list what you verified.' };
      const ranOwnQuery = ctx.queries.some((q) => q.by === "Fact Checker");
      if (!ranOwnQuery) return { ok: false, error: "You must run at least one verification query with run_sql before finishing." };
      const problems = Array.isArray(a.problems) ? a.problems.filter(Boolean).slice(0, 5) : [];
      if (a.verdict === "fail" && problems.length === 0) return { ok: false, error: 'A "fail" verdict must list problems to fix.' };
      return { ok: true, value: { verdict: a.verdict, confidence: a.confidence, checks: a.checks.slice(0, 6), problems } };
    },
  });
}

// ---------------------------------------------------------------------
// AGENT 3: REPORT WRITER. Picks the visual, writes the brief, decides on review.
// ---------------------------------------------------------------------
export function runWriter(env, ctx, { question, planner, checker }) {
  return runAgent({
    env,
    ctx,
    name: "Report Writer",
    maxSteps: 3,
    toolNames: ["run_sql"],
    system: `You are the REPORT WRITER agent. Turn checked findings into a short briefing a busy, non-technical manager can read in 30 seconds.
Decide the best visual. Managers expect a chart, so include one whenever the question is about a time period, a peak, a trend, or comparing places:
- a "line" chart for change over time (x = a date column, up to 60 points); for a "worst/best week" question, show the weekly series around the peak so the reader sees the spike,
- a "bar" chart to compare countries or periods (up to 12 bars),
- null ONLY if the answer is a single fact with no time or comparison angle.
A chart needs at least 3 data points. If no existing query has enough rows (for example the planner only fetched the top 1 row), run ONE extra query to get chart-ready data (for example the full weekly series, or the top 10 countries). The chart must reference a query by number, and its x and y columns must exist in that query.
Only state numbers that appear in the findings or query results. Always include honest caveats (for example: data stops on 2023-03-09; reported cases undercount real infections; countries corrected numbers).
Set "needs_human_review" to true if the fact checker failed it, its confidence is below 0.7, or the brief could mislead an important decision.

${SCHEMA_NOTES}

FINAL OUTPUT (action "finish"), args:
{"headline": "max 12 words",
 "summary": "2-3 sentences",
 "bullets": ["2 to 4 short findings with numbers"],
 "chart": {"type": "line" or "bar", "query": <number>, "x": "COLUMN", "y": ["COLUMN"], "title": "chart title"} or null,
 "caveats": ["1 to 3 caveats"],
 "needs_human_review": true or false,
 "review_reason": "why, or empty"}`,
    task: `QUESTION: ${question}

VERIFIED ANSWER: ${planner.answer}
KEY NUMBERS: ${JSON.stringify(planner.key_numbers)}
FACT CHECK: verdict=${checker.verdict}, confidence=${checker.confidence}, checks=${JSON.stringify(checker.checks)}

QUERIES AVAILABLE (with preview rows):
${previewQueries(ctx.queries, 6)}`,
    validateFinish(a, c) {
      if (typeof a.headline !== "string" || !a.headline) return { ok: false, error: '"headline" is required.' };
      if (typeof a.summary !== "string" || !a.summary) return { ok: false, error: '"summary" is required.' };
      if (!Array.isArray(a.bullets) || a.bullets.length === 0) return { ok: false, error: '"bullets" must have 2 to 4 items.' };
      let chart = null;
      if (a.chart) {
        const problem = chartProblem(a.chart, c);
        if (problem) {
          // First bad chart: send it back to fix. Second bad chart: publish without a chart rather than fail.
          c.chartRejections = (c.chartRejections || 0) + 1;
          if (c.chartRejections <= 1) return { ok: false, error: problem };
        } else {
          const ys = Array.isArray(a.chart.y) ? a.chart.y : [a.chart.y];
          chart = { type: a.chart.type, query: a.chart.query, x: a.chart.x, y: ys.slice(0, 3), title: String(a.chart.title || "") };
        }
      }
      return {
        ok: true,
        value: {
          headline: a.headline,
          summary: a.summary,
          bullets: a.bullets.slice(0, 4),
          chart,
          caveats: Array.isArray(a.caveats) ? a.caveats.slice(0, 3) : [],
          needs_human_review: Boolean(a.needs_human_review),
          review_reason: String(a.review_reason || ""),
        },
      };
    },
  });
}

function chartProblem(chart, ctx) {
  const q = ctx.queries[chart.query - 1];
  const ys = Array.isArray(chart.y) ? chart.y : [chart.y];
  if (!q) return `chart.query ${chart.query} doesn't exist.`;
  if (!["line", "bar"].includes(chart.type)) return 'chart.type must be "line" or "bar".';
  if (q.rowCount < 3)
    return `Query ${q.number} has only ${q.rowCount} row(s), which is too few for a chart. Run one extra query that returns a series (at least 3 rows) and use that query for the chart.`;
  if (!q.columns.includes(chart.x)) return `Column "${chart.x}" is not in query ${q.number}. Columns: ${q.columns.join(", ")}.`;
  for (const y of ys) if (!q.columns.includes(y)) return `Column "${y}" is not in query ${q.number}. Columns: ${q.columns.join(", ")}.`;
  return null;
}

// Does this number appear (within 0.5%) in any cell of the query's saved rows?
export function valueInQuery(value, query) {
  if (!query) return false;
  const tolerance = Math.max(0.5, Math.abs(value) * 0.005);
  return query.rows.some((row) => Object.values(row).some((cell) => typeof cell === "number" && Math.abs(cell - value) <= tolerance));
}
