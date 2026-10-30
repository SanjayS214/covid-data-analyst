// =====================================================================
// BACKEND (Cloudflare Worker): the front door for every request.
//
//   /api/countries, /api/weekly        the original chart page (Data Explorer)
//   /api/agents/planner                Agent 1: Data Planner
//   /api/agents/checker                Agent 2: Fact Checker
//   /api/agents/writer                 Agent 3: Report Writer
//   /api/automation/run                run the Weekly Briefing automation now
//   /api/reports, /api/reports/:id     reports saved by the automation
//   /api/reports/:id/review            a human approves or rejects a held report
//   scheduled()                        Cloudflare's timer runs the automation every Monday
// =====================================================================
import { runQuery, TABLE } from "./snowflake.js";
import { runPlanner, runChecker, runWriter } from "./agents/agents.js";
import { newContext } from "./pipeline.js";
import { callLLM } from "./llm.js";
import { runAutomation, summary } from "./automation.js";

const METRICS = { cases: "Confirmed", deaths: "Deaths" };
const AGENT_CALLS_PER_HOUR = 150; // guardrail: caps spending if someone spams the site
const AUTOMATION_COOLDOWN_SECONDS = 120;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      // ---------------- original chart page ----------------
      if (path === "/api/countries") {
        const result = await runQuery(
          env,
          `SELECT DISTINCT COUNTRY_REGION FROM ${TABLE} WHERE CASE_TYPE = 'Confirmed' ORDER BY COUNTRY_REGION`
        );
        return json({ countries: result.rows.map((r) => r.COUNTRY_REGION), ...result.meta }, 200, {
          "Cache-Control": "public, max-age=3600",
        });
      }

      if (path === "/api/weekly") {
        const country = url.searchParams.get("country") || "United States";
        const metric = url.searchParams.get("metric") || "cases";
        if (!METRICS[metric]) return json({ error: "metric must be 'cases' or 'deaths'" }, 400);
        if (country.length > 100) return json({ error: "country name too long" }, 400);
        const result = await runQuery(
          env,
          `SELECT TO_CHAR(DATE_TRUNC('week', DATE), 'YYYY-MM-DD') AS WEEK, SUM(DIFFERENCE) AS NEW_COUNT
           FROM ${TABLE} WHERE COUNTRY_REGION = ? AND CASE_TYPE = ? GROUP BY 1 ORDER BY 1`,
          [country, METRICS[metric]]
        );
        return json({
          country,
          metric,
          weeks: result.rows.map((r) => ({ week: r.WEEK, value: Number(r.NEW_COUNT) })),
          ...result.meta,
        });
      }

      // ---------------- health check: is Snowflake OK? is the AI OK? ----------------
      if (path === "/api/debug") {
        const out = {};
        let t = Date.now();
        try {
          const r = await runQuery(env, "SELECT 1 AS OK");
          out.snowflake = { ok: true, seconds: (Date.now() - t) / 1000, queryId: r.meta.queryId };
        } catch (e) {
          out.snowflake = { ok: false, seconds: (Date.now() - t) / 1000, error: e.message };
        }
        t = Date.now();
        try {
          const r = await callLLM(env, "Reply with exactly this JSON and nothing else: {\"ok\": true}", [{ role: "user", content: "ping" }], url.searchParams.get("model") || undefined);
          out.ai = { ok: true, provider: env.LLM_PROVIDER, model: r.model, seconds: (Date.now() - t) / 1000, reply: r.text.slice(0, 200) };
        } catch (e) {
          out.ai = { ok: false, provider: env.LLM_PROVIDER, seconds: (Date.now() - t) / 1000, error: e.message };
        }
        out.secrets = {
          SNOWFLAKE_PRIVATE_KEY: Boolean(env.SNOWFLAKE_PRIVATE_KEY),
          GEMINI_API_KEY: env.GEMINI_API_KEY ? (env.GEMINI_API_KEY.includes("paste") ? "still the placeholder!" : true) : false,
          REVIEW_PASSCODE: Boolean(env.REVIEW_PASSCODE),
          REPORTS_storage: Boolean(env.REPORTS),
        };
        return json(out);
      }

      // ---------------- the three agents ----------------
      if (path.startsWith("/api/agents/") && request.method === "POST") {
        const body = await request.json().catch(() => null);
        const question = String(body?.question || "").trim();
        if (question.length < 8) return json({ error: "Please ask a full question." }, 400);
        if (question.length > 300) return json({ error: "Please keep questions under 300 characters." }, 400);
        const limited = await rateLimit(env);
        if (limited) return json({ error: limited }, 429);

        const ctx = newContext(body.queries);
        let result;
        if (path === "/api/agents/planner") {
          const feedback = Array.isArray(body.feedback) ? body.feedback.slice(0, 5).map(String) : undefined;
          result = await runPlanner(env, ctx, { question, feedback });
        } else if (path === "/api/agents/checker") {
          if (!body.planner?.answer) return json({ error: "Missing the planner's answer." }, 400);
          result = await runChecker(env, ctx, { question, planner: body.planner });
        } else if (path === "/api/agents/writer") {
          if (!body.planner?.answer || !body.checker?.verdict) return json({ error: "Missing planner or checker output." }, 400);
          result = await runWriter(env, ctx, { question, planner: body.planner, checker: body.checker });
        } else {
          return json({ error: "Unknown agent" }, 404);
        }
        return json({ ...result, queries: ctx.queries }, result.ok ? 200 : 502);
      }

      // ---------------- the automation ----------------
      if (path === "/api/automation/run" && request.method === "POST") {
        if (env.REPORTS) {
          const last = Number(await env.REPORTS.get("automation:lastRun")) || 0;
          const wait = AUTOMATION_COOLDOWN_SECONDS - Math.floor((Date.now() - last) / 1000);
          if (wait > 0) return json({ error: `The automation just ran. Try again in ${wait} seconds.` }, 429);
          await env.REPORTS.put("automation:lastRun", String(Date.now()));
        }
        const report = await runAutomation(env, "manual");
        return json(report);
      }

      if (path === "/api/automation/questions") {
        const { WEEKLY_QUESTIONS } = await import("./automation.js");
        return json({ questions: WEEKLY_QUESTIONS, schedule: "Every Monday at 14:00 UTC (8am Mountain)" });
      }

      // ---------------- saved reports ----------------
      if (path === "/api/reports") {
        if (!env.REPORTS) return json({ reports: [], latest: null, warning: "REPORTS storage is not set up." });
        const reports = JSON.parse((await env.REPORTS.get("reports:index")) || "[]");
        return json({ reports, latest: await env.REPORTS.get("reports:latest") });
      }

      const reviewMatch = path.match(/^\/api\/reports\/([\w-]+)\/review$/);
      if (reviewMatch && request.method === "POST") {
        if (!env.REPORTS) return json({ error: "REPORTS storage is not set up." }, 503);
        if (!env.REVIEW_PASSCODE) return json({ error: "REVIEW_PASSCODE secret is not set." }, 503);
        const body = await request.json().catch(() => ({}));
        if (body.passcode !== env.REVIEW_PASSCODE) return json({ error: "Wrong passcode." }, 403);
        const decision = body.decision === "approve" ? "approved" : body.decision === "reject" ? "rejected" : null;
        if (!decision) return json({ error: "decision must be 'approve' or 'reject'" }, 400);
        const key = `report:${reviewMatch[1]}`;
        const report = JSON.parse((await env.REPORTS.get(key)) || "null");
        if (!report) return json({ error: "Report not found." }, 404);
        report.status = decision;
        report.review = { decision, note: String(body.note || "").slice(0, 300), at: new Date().toISOString() };
        report.log.push({ step: "Human review", detail: `${decision === "approved" ? "Approved" : "Rejected"} by a reviewer`, at: report.review.at });
        await env.REPORTS.put(key, JSON.stringify(report));
        const index = JSON.parse((await env.REPORTS.get("reports:index")) || "[]").map((r) => (r.id === report.id ? summary(report) : r));
        await env.REPORTS.put("reports:index", JSON.stringify(index));
        if (decision === "approved") await env.REPORTS.put("reports:latest", report.id);
        return json(report);
      }

      const reportMatch = path.match(/^\/api\/reports\/([\w-]+)$/);
      if (reportMatch) {
        if (!env.REPORTS) return json({ error: "REPORTS storage is not set up." }, 503);
        const report = await env.REPORTS.get(`report:${reportMatch[1]}`);
        return report ? new Response(report, { headers: { "Content-Type": "application/json" } }) : json({ error: "Report not found." }, 404);
      }

      if (path.startsWith("/api/")) return json({ error: "Not found" }, 404);
      return env.ASSETS.fetch(request); // everything else: the React website
    } catch (err) {
      return json({ error: err.message }, 500);
    }
  },

  // Cloudflare's built-in timer (see "triggers" in wrangler.jsonc) calls this every Monday.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAutomation(env, "schedule"));
  },
};

// Guardrail: a simple per-hour cap on AI calls for the whole site.
async function rateLimit(env) {
  if (!env.REPORTS) return null;
  const key = `ratelimit:${new Date().toISOString().slice(0, 13)}`;
  const count = Number(await env.REPORTS.get(key)) || 0;
  if (count >= AGENT_CALLS_PER_HOUR) return "The AI analyst is busy (hourly limit reached). Please try again later.";
  await env.REPORTS.put(key, String(count + 1), { expirationTtl: 7200 });
  return null;
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}
