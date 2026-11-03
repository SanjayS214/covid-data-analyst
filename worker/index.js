// =====================================================================
// BACKEND (Cloudflare Worker): the front door for every request.
//
//   /api/countries, /api/weekly        the original chart page (Data Explorer), cached
//   /api/agents/planner                Agent 1: Data Planner   (starts a run, returns a runId)
//   /api/agents/checker                Agent 2: Fact Checker   (needs the runId)
//   /api/agents/writer                 Agent 3: Report Writer  (needs the runId)
//   /api/automation/run                run the Weekly Briefing now        (admin passcode)
//   /api/reports, /api/reports/:id     reports saved by the automation
//   /api/reports/:id/review            a human approves or rejects one   (admin passcode)
//   /api/debug                         health check                       (admin passcode)
//   scheduled()                        Cloudflare's timer runs the automation every Monday
//
// Security notes (after Fred's review) are marked "Security:" below.
// =====================================================================
import { runQuery, TABLE } from "./snowflake.js";
import { runPlanner, runChecker, runWriter } from "./agents/agents.js";
import { newContext, qualityGate, MAX_REVISIONS } from "./pipeline.js";
import { runAutomation, saveReport, summary, REPORT_PREFIX } from "./automation.js";
import { callLLM } from "./llm.js";
import { PublicError, requireAdmin, limitVisitor, errorResponse, jsonResponse as json } from "./security.js";

const METRICS = { cases: "Confirmed", deaths: "Deaths" };
const AUTOMATION_COOLDOWN_SECONDS = 120;
const RUN_TTL_SECONDS = 3600; // an in-progress question is kept on the server for 1 hour
const CACHE_TTL_SECONDS = 7 * 86400; // the COVID data stopped changing in 2023, so caching is safe
const REPORT_ID = /^\d{13}-[0-9a-f]{6}$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      // ---------------- original chart page (public, so it's rate-limited and cached) ----------------
      if (path === "/api/countries") {
        await limitVisitor(env.PUBLIC_LIMITER, request, "public");
        return json({ countries: await countryList(env) }, 200, { "Cache-Control": "public, max-age=3600" });
      }

      if (path === "/api/weekly") {
        await limitVisitor(env.PUBLIC_LIMITER, request, "public");
        const country = url.searchParams.get("country") || "United States";
        const metric = url.searchParams.get("metric") || "cases";
        if (!METRICS[metric]) throw new PublicError("metric must be 'cases' or 'deaths'");
        // Security: only real country names reach Snowflake (and the cache).
        if (!(await countryList(env)).includes(country)) throw new PublicError("Unknown country.");
        const cacheKey = `cache:weekly:${metric}:${encodeURIComponent(country)}`;
        const cached = env.REPORTS && (await env.REPORTS.get(cacheKey));
        if (cached) return new Response(cached, { headers: { "Content-Type": "application/json", "X-Cache": "HIT" } });
        const result = await runQuery(
          env,
          `SELECT TO_CHAR(DATE_TRUNC('week', DATE), 'YYYY-MM-DD') AS WEEK, SUM(DIFFERENCE) AS NEW_COUNT
           FROM ${TABLE} WHERE COUNTRY_REGION = ? AND CASE_TYPE = ? GROUP BY 1 ORDER BY 1`,
          [country, METRICS[metric]]
        );
        const body = JSON.stringify({
          country,
          metric,
          weeks: result.rows.map((r) => ({ week: r.WEEK, value: Number(r.NEW_COUNT) })),
          ...result.meta,
        });
        if (env.REPORTS) await env.REPORTS.put(cacheKey, body, { expirationTtl: CACHE_TTL_SECONDS });
        return new Response(body, { headers: { "Content-Type": "application/json", "X-Cache": "MISS" } });
      }

      // ---------------- health check (Security: admin only, no model choice, no secret list) ----------------
      if (path === "/api/debug") {
        await limitVisitor(env.AI_LIMITER, request, "admin");
        await requireAdmin(request, env);
        const out = {};
        try {
          await runQuery(env, "SELECT 1 AS OK");
          out.snowflake = "ok";
        } catch {
          out.snowflake = "failed";
        }
        try {
          await callLLM(env, 'Reply with exactly this JSON: {"ok": true}', [{ role: "user", content: "ping" }]);
          out.ai = "ok";
        } catch {
          out.ai = "failed";
        }
        return json(out);
      }

      // ---------------- the three agents ----------------
      // Security: the browser never sends query results or verdicts. Agent 1 starts a "run" stored
      // on the server under a random id; Agents 2 and 3 only receive that id and load everything
      // else from the server, in a fixed order.
      if (path.startsWith("/api/agents/") && request.method === "POST") {
        await limitVisitor(env.AI_LIMITER, request, "ai");
        if (!env.REPORTS) throw new PublicError("The analyst is disabled: storage is not set up.", 503);
        const body = (await request.json().catch(() => null)) || {};

        if (path === "/api/agents/planner" && !body.runId) {
          const question = String(body.question || "").trim();
          if (question.length < 8) throw new PublicError("Please ask a full question.");
          if (question.length > 300) throw new PublicError("Please keep questions under 300 characters.");
          const ctx = newContext();
          const result = await runPlanner(env, ctx, { question });
          const run = { id: crypto.randomUUID(), question, stage: "planned", revisions: 0, queries: ctx.queries, planner: result.output };
          if (result.ok) await saveRun(env, run);
          return json({ ...result, runId: run.id, queries: ctx.queries }, result.ok ? 200 : 502);
        }

        const run = await loadRun(env, body.runId);
        const ctx = newContext(run.queries); // server-side copy, not the browser's

        if (path === "/api/agents/planner") {
          // A revision: only allowed once, and only after the Fact Checker failed the answer.
          if (run.stage !== "checked" || run.checker.verdict !== "fail" || run.revisions >= MAX_REVISIONS)
            throw new PublicError("A revision isn't allowed for this run.", 409);
          const result = await runPlanner(env, ctx, { question: run.question, feedback: run.checker.problems });
          if (result.ok) await saveRun(env, { ...run, stage: "planned", revisions: run.revisions + 1, queries: ctx.queries, planner: result.output, checker: null });
          return json({ ...result, runId: run.id, queries: ctx.queries }, result.ok ? 200 : 502);
        }

        if (path === "/api/agents/checker") {
          if (run.stage !== "planned") throw new PublicError("The Data Planner must finish first.", 409);
          const result = await runChecker(env, ctx, { question: run.question, planner: run.planner });
          if (result.ok) await saveRun(env, { ...run, stage: "checked", queries: ctx.queries, checker: result.output });
          return json({ ...result, runId: run.id, queries: ctx.queries }, result.ok ? 200 : 502);
        }

        if (path === "/api/agents/writer") {
          if (run.stage !== "checked") throw new PublicError("The Fact Checker must finish first.", 409);
          if (run.checker.verdict === "fail" && run.revisions < MAX_REVISIONS) throw new PublicError("The Data Planner must revise first.", 409);
          const result = await runWriter(env, ctx, { question: run.question, planner: run.planner, checker: run.checker });
          if (result.ok) await saveRun(env, { ...run, stage: "written", queries: ctx.queries, writer: result.output });
          const gate = result.ok
            ? qualityGate({ ok: true, planner: run.planner, checker: run.checker, writer: result.output, queries: ctx.queries })
            : null;
          return json({ ...result, runId: run.id, queries: ctx.queries, gate }, result.ok ? 200 : 502);
        }
        throw new PublicError("Unknown agent.", 404);
      }

      // ---------------- the automation (Security: admin passcode required) ----------------
      if (path === "/api/automation/run" && request.method === "POST") {
        await limitVisitor(env.AI_LIMITER, request, "admin");
        await requireAdmin(request, env);
        const last = Number(await env.REPORTS.get("automation:lastRun")) || 0;
        const wait = AUTOMATION_COOLDOWN_SECONDS - Math.floor((Date.now() - last) / 1000);
        if (wait > 0) throw new PublicError(`The automation just ran. Try again in ${wait} seconds.`, 429);
        await env.REPORTS.put("automation:lastRun", String(Date.now()));
        return json(await runAutomation(env, "manual"));
      }

      if (path === "/api/automation/questions") {
        const { WEEKLY_QUESTIONS } = await import("./automation.js");
        return json({ questions: WEEKLY_QUESTIONS, schedule: "Every Monday at 14:00 UTC (8am Mountain)" });
      }

      // ---------------- saved reports ----------------
      if (path === "/api/reports") {
        await limitVisitor(env.PUBLIC_LIMITER, request, "public");
        if (!env.REPORTS) return json({ reports: [], latest: null, warning: "REPORTS storage is not set up." });
        const listing = await env.REPORTS.list({ prefix: REPORT_PREFIX, limit: 50, cursor: url.searchParams.get("cursor") || undefined });
        const reports = listing.keys.filter((k) => k.metadata).map((k) => k.metadata);
        const latest = reports.find((r) => r.status === "published" || r.status === "approved")?.id || null;
        return json({ reports, latest, cursor: listing.list_complete ? null : listing.cursor });
      }

      const reviewMatch = path.match(/^\/api\/reports\/([\w-]+)\/review$/);
      if (reviewMatch && request.method === "POST") {
        await limitVisitor(env.AI_LIMITER, request, "admin");
        const body = (await request.json().catch(() => null)) || {};
        await requireAdmin(request, env, body.passcode);
        const decision = body.decision === "approve" ? "approved" : body.decision === "reject" ? "rejected" : null;
        if (!decision) throw new PublicError("decision must be 'approve' or 'reject'");
        const report = await loadReport(env, reviewMatch[1]);
        if (report.status !== "needs_review") throw new PublicError("This report isn't waiting for review.", 409);
        report.status = decision;
        report.review = { decision, note: String(body.note || "").slice(0, 300), at: new Date().toISOString() };
        report.log.push({ step: "Human review", detail: `${decision === "approved" ? "Approved" : "Rejected"} by a reviewer`, at: report.review.at });
        await saveReport(env, report);
        return json(report);
      }

      const reportMatch = path.match(/^\/api\/reports\/([\w-]+)$/);
      if (reportMatch) {
        await limitVisitor(env.PUBLIC_LIMITER, request, "public");
        return json(await loadReport(env, reportMatch[1]));
      }

      if (path.startsWith("/api/")) throw new PublicError("Not found", 404);
      return env.ASSETS.fetch(request); // everything else: the React website
    } catch (err) {
      return errorResponse(err); // Security: no raw Snowflake/AI errors reach the browser
    }
  },

  // Cloudflare's built-in timer (see "triggers" in wrangler.jsonc) calls this every Monday.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAutomation(env, "schedule").catch((err) => console.error("[automation]", err?.detail || err)));
  },
};

// ---------- helpers ----------
async function countryList(env) {
  const cached = env.REPORTS && (await env.REPORTS.get("cache:countries", "json"));
  if (cached) return cached;
  const r = await runQuery(env, `SELECT DISTINCT COUNTRY_REGION FROM ${TABLE} WHERE CASE_TYPE = 'Confirmed' ORDER BY COUNTRY_REGION`);
  const list = r.rows.map((x) => x.COUNTRY_REGION);
  if (env.REPORTS) await env.REPORTS.put("cache:countries", JSON.stringify(list), { expirationTtl: CACHE_TTL_SECONDS });
  return list;
}

async function saveRun(env, run) {
  await env.REPORTS.put(`run:${run.id}`, JSON.stringify(run), { expirationTtl: RUN_TTL_SECONDS });
}

async function loadRun(env, runId) {
  if (typeof runId !== "string" || !/^[0-9a-f-]{36}$/.test(runId)) throw new PublicError("Missing or invalid run id.");
  const run = await env.REPORTS.get(`run:${runId}`, "json");
  if (!run) throw new PublicError("This question expired. Please ask it again.", 404);
  return run;
}

async function loadReport(env, id) {
  if (!env.REPORTS) throw new PublicError("REPORTS storage is not set up.", 503);
  if (!REPORT_ID.test(id)) throw new PublicError("Report not found.", 404);
  const report = await env.REPORTS.get(`${REPORT_PREFIX}${id}`, "json");
  if (!report) throw new PublicError("Report not found.", 404);
  return report;
}

export { summary };
