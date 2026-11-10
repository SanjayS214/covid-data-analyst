// =====================================================================
// TOOLS: the actions agents are allowed to take.
// An agent can't touch Snowflake directly. It can only ASK to use one of
// these tools, and the code here decides whether the request is safe.
// =====================================================================
import { runQuery, TABLE } from "./snowflake.js";

const MAX_ROWS = 200; // most rows any query may return
const ROWS_SHOWN_TO_AGENT = 25; // the agent sees a preview, not the whole result

// ---------- GUARDRAIL: only safe, read-only SQL on the one COVID table ----------
// (Hardened after Fred's review: a keyword list alone can be dodged with comments or quoting.)
const FORBIDDEN =
  /\b(insert|update|delete|merge|create|alter|drop|grant|revoke|truncate|call|put|get|copy|use|execute|undrop|set|unset|begin|commit|rollback|remove|list|show|describe)\b/i;
// System / metadata lookups that could reveal account details.
const METADATA =
  /\b(information_schema|account_usage|snowflake|result_scan|current_\w+|system\$\w*|identifier|table|lateral|flatten|getvariable)\b|\$\$/i;
const ALLOWED_TABLES = new Set(["JHU_COVID_19", "PUBLIC.JHU_COVID_19", "COVID19_EPIDEMIOLOGICAL_DATA.PUBLIC.JHU_COVID_19"]);

export function checkSql(input) {
  let sql = String(input || "").trim().replace(/;+\s*$/, "");
  if (!sql) return { ok: false, reason: "Empty SQL." };
  if (sql.length > 4000) return { ok: false, reason: "SQL is too long (max 4,000 characters)." };
  // Look at the SQL with text literals blanked out, so words inside 'quotes' can't trick the checks.
  const bare = sql.replace(/'(?:[^']|'')*'/g, "''");
  if (/--|\/\*|\*\/|\/\//.test(bare)) return { ok: false, reason: "Comments are not allowed in queries." };
  if (bare.includes('"')) return { ok: false, reason: "Quoted identifiers are not allowed." };
  if (bare.includes(";")) return { ok: false, reason: "Only one statement is allowed (no semicolons)." };
  if (!/^(select|with)\b/i.test(bare)) return { ok: false, reason: "Only SELECT queries are allowed." };
  const bad = bare.match(FORBIDDEN);
  if (bad) return { ok: false, reason: `The keyword "${bad[0].toUpperCase()}" is not allowed. Read-only SELECT queries only.` };
  const meta = bare.match(METADATA);
  if (meta) return { ok: false, reason: `"${meta[0]}" is not allowed: only the COVID data table can be queried.` };

  // Every FROM / JOIN must read the COVID table or a named step (CTE) defined in this query.
  const ctes = new Set([...bare.matchAll(/(?:\bwith|,)\s*([a-z_][a-z0-9_]*)\s+as\s*\(/gi)].map((m) => m[1].toUpperCase()));
  // Some functions use the word FROM inside their brackets, e.g. EXTRACT(YEAR FROM DATE).
  // That FROM is not a table, so hide those calls before looking for tables.
  // (Brackets that contain a SELECT, i.e. a subquery, are never hidden, so they still get checked.)
  let scan = bare;
  for (let prev = ""; prev !== scan; ) {
    prev = scan;
    scan = scan
      .replace(/\b(extract|trim|substring|position|overlay)\s*\(([^()]*)\)/gi, (m, _f, inner) =>
        /\b(select|join)\b/i.test(inner) ? m : "fn_value")
      .replace(/\(([^()]*)\)/g, (m, inner) => (/\b(select|from|join)\b/i.test(inner) ? m : "_x"));
  }
  const sources = [...scan.matchAll(/\b(?:from|join)\s+([^\s(),]+)/gi)].map((m) => m[1].toUpperCase());
  if (sources.length === 0) return { ok: false, reason: "The query must read FROM the JHU_COVID_19 table." };
  for (const t of sources) {
    if (!ALLOWED_TABLES.has(t) && !ctes.has(t)) return { ok: false, reason: `Table "${t}" is not allowed. Only JHU_COVID_19 can be queried.` };
  }
  if (/\bfrom\s+[^\s(),]+(\s+(as\s+)?[a-z_][a-z0-9_]*)?\s*,/i.test(scan))
    return { ok: false, reason: "Comma joins are not allowed; use one table." };

  // Always cap how many rows come back.
  const limit = sql.match(/\blimit\s+(\d+)(\s+offset\s+\d+)?\s*$/i);
  if (limit) {
    if (Number(limit[1]) > MAX_ROWS) sql = sql.replace(/\blimit\s+\d+(?=[^]*$)/i, `LIMIT ${MAX_ROWS}`);
  } else {
    sql = `${sql}\nLIMIT ${MAX_ROWS}`;
  }
  return { ok: true, sql };
}

// ---------- the tools ----------
// Each tool: a description (shown to the AI) and a run() function (real code).
// ctx.queries is a shared list of every query run during this question, so
// later agents can reference results by number ("query 2").
export const TOOLS = {
  run_sql: {
    description:
      'Run ONE read-only Snowflake SELECT query on the JHU_COVID_19 table. Args: {"sql": "...", "purpose": "why you are running it"}. Returns columns and up to 25 preview rows.',
    async run(env, args, ctx) {
      const check = checkSql(args.sql);
      if (!check.ok) return { ok: false, error: `Blocked by guardrail: ${check.reason}` };
      try {
        const r = await runQuery(env, check.sql);
        const n = ctx.queries.push({
          number: ctx.queries.length + 1,
          by: ctx.agent,
          purpose: String(args.purpose || "").slice(0, 200),
          sql: check.sql,
          columns: r.columns.map((c) => c.name),
          rows: r.rows.slice(0, MAX_ROWS),
          rowCount: r.rows.length,
          queryId: r.meta.queryId,
          ms: r.meta.elapsedMs,
        });
        return {
          ok: true,
          query: n,
          rowCount: r.rows.length,
          columns: r.columns.map((c) => c.name),
          rows: r.rows.slice(0, ROWS_SHOWN_TO_AGENT),
          note: r.rows.length > ROWS_SHOWN_TO_AGENT ? `Showing first ${ROWS_SHOWN_TO_AGENT} of ${r.rows.length} rows.` : undefined,
        };
      } catch (err) {
        return { ok: false, error: err.sqlMessage ? `Snowflake rejected the query: ${err.sqlMessage}` : "Snowflake query failed." };
      }
    },
  },

  find_country: {
    description:
      'Look up the exact spelling of country names in the data (for example "US" is stored as "United States"). Args: {"search": "part of a name"}.',
    async run(env, args) {
      const search = String(args.search || "").slice(0, 60);
      if (!search) return { ok: false, error: "search is empty" };
      try {
        const r = await runQuery(
          env,
          `SELECT DISTINCT COUNTRY_REGION FROM ${TABLE} WHERE COUNTRY_REGION ILIKE ? ORDER BY 1 LIMIT 20`,
          [`%${search}%`]
        );
        return { ok: true, matches: r.rows.map((x) => x.COUNTRY_REGION) };
      } catch (err) {
        return { ok: false, error: "Country lookup failed." };
      }
    },
  },
};

// What the agents are told about the data.
export const SCHEMA_NOTES = `DATA: one Snowflake table named JHU_COVID_19 (Johns Hopkins COVID-19 data). Use Snowflake SQL.
Columns:
- COUNTRY_REGION (text): country name, e.g. 'United States', 'Germany', 'India'. Spellings can differ from everyday names, so use find_country when unsure.
- PROVINCE_STATE, COUNTY (text, often NULL): some countries are split into many province/state/county rows per day. To get a country total, SUM across all of its rows.
- DATE (date): daily, from 2020-01-22 to 2023-03-09 (the data stops on 2023-03-09).
- CASE_TYPE (text): 'Confirmed' or 'Deaths'. ('Active' and 'Recovered' exist but stop in 2021, so avoid them.)
- CASES (number): running cumulative total up to that DATE.
- DIFFERENCE (number): NEW count reported that day. Can be negative when a country corrects earlier numbers.
- ISO3166_1 (text): 2-letter country code.
Tips: new cases in a period = SUM(DIFFERENCE) over those dates. Cumulative total at the end = SUM(CASES) WHERE DATE = '2023-03-09'. Weekly series: DATE_TRUNC('week', DATE). Aggregate in SQL; never select raw rows without GROUP BY or LIMIT.`;
