// =====================================================================
// THE AUTOMATION: "Weekly COVID Briefing"
// A fixed recipe with no AI decisions in it. Same steps, same order, every time:
//   1. TRIGGER   Cloudflare runs this every Monday (cron), or someone clicks "Run now"
//   2. PICK      choose this week's question from a fixed list (by week number)
//   3. RUN       hand the question to the 3 agents
//   4. GATE      fixed rule: publish only if the Fact Checker passed it with >= 0.7 confidence,
//                otherwise hold it for a human to review
//   5. SAVE      store the report and the full log in Cloudflare KV storage
//   6. ANNOUNCE  update the "latest report" pointer the website shows
// =====================================================================
import { runPipeline, qualityGate } from "./pipeline.js";

export const WEEKLY_QUESTIONS = [
  "Which 5 countries reported the most new confirmed cases in January 2022, during the Omicron wave?",
  "How did weekly COVID deaths in the United States change from spring 2020 to the winter of 2020-21?",
  "Compare total confirmed cases for Germany, France and Italy at the end of the data.",
  "When was India's worst week for new confirmed cases, and how many cases were reported that week?",
  "Which month in 2021 had the most new COVID deaths worldwide?",
  "How did Japan's new confirmed cases in 2022 compare with 2020 and 2021?",
  "Which 5 countries reported the most total COVID deaths by the end of the data?",
  "How did Brazil's weekly new cases change across 2021?",
];

function weekNumber(d) {
  const start = Date.UTC(d.getUTCFullYear(), 0, 1);
  return Math.floor((d.getTime() - start) / (7 * 86400000));
}

export async function runAutomation(env, trigger) {
  const log = [];
  const t0 = Date.now();
  const mark = (step, detail) => log.push({ step, detail, at: new Date().toISOString(), ms: Date.now() - t0 });

  // 1. TRIGGER
  mark("1. Trigger", trigger === "schedule" ? "Weekly schedule fired (every Monday)" : "Started manually with 'Run now'");

  // 2. PICK (fixed rule: week number decides the question)
  const now = new Date();
  const question = WEEKLY_QUESTIONS[weekNumber(now) % WEEKLY_QUESTIONS.length];
  mark("2. Pick question", question);

  // 3. RUN the agents
  const result = await runPipeline(env, question);
  mark(
    "3. Run agents",
    result.ok
      ? `3 agents finished in ${Math.round(result.durationMs / 1000)}s, ${result.usage.calls} AI calls, ${result.queries.length} queries${result.revisions ? `, ${result.revisions} revision` : ""}`
      : `Stopped: ${result.failedAgent} failed (${result.error})`
  );

  // 4. GATE
  const gate = qualityGate(result);
  mark("4. Quality gate", `${gate.status === "published" ? "Published" : gate.status === "needs_review" ? "Held for human review" : "Failed"}: ${gate.reason}`);

  // 5. SAVE
  const id = `${now.toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 7)}`;
  const report = {
    id,
    createdAt: now.toISOString(),
    trigger,
    status: gate.status,
    statusReason: gate.reason,
    review: null,
    ...result,
    log,
  };
  if (!env.REPORTS) {
    mark("5. Save", "Skipped: REPORTS storage is not set up (see README).");
    return report;
  }
  await env.REPORTS.put(`report:${id}`, JSON.stringify(report));
  const index = JSON.parse((await env.REPORTS.get("reports:index")) || "[]");
  index.unshift(summary(report));
  await env.REPORTS.put("reports:index", JSON.stringify(index.slice(0, 50)));
  mark("5. Save", `Saved report ${id}`);

  // 6. ANNOUNCE (only published reports become the site's "latest")
  if (gate.status === "published") {
    await env.REPORTS.put("reports:latest", id);
    mark("6. Announce", "Set as the latest published briefing on the website");
  } else {
    mark("6. Announce", "Not announced: waiting for a human decision");
  }
  await env.REPORTS.put(`report:${id}`, JSON.stringify({ ...report, log }));
  return { ...report, log };
}

export function summary(r) {
  return {
    id: r.id,
    createdAt: r.createdAt,
    trigger: r.trigger,
    status: r.status,
    question: r.question,
    headline: r.writer?.headline || null,
  };
}
