// =====================================================================
// SNOWFLAKE CONNECTION
// Signs in with the secret private key (key-pair JWT) and runs SQL
// through the Snowflake SQL API. Used by the chart page, by the agents'
// tools, and (when LLM_PROVIDER = "cortex") to call Snowflake's built-in AI.
// =====================================================================

export const DATABASE = "COVID19_EPIDEMIOLOGICAL_DATA";
export const SCHEMA = "PUBLIC";
export const TABLE = `${DATABASE}.${SCHEMA}.JHU_COVID_19`;

/**
 * Run one SQL statement and return rows as plain objects.
 * params = values for the ? placeholders (bind variables, safe from SQL injection).
 */
export async function runQuery(env, sql, params = [], { timeout = 30 } = {}) {
  const started = Date.now();
  const token = await getJwt(env);
  const host = env.SNOWFLAKE_ACCOUNT.toLowerCase().replace(/_/g, "-");
  const base = `https://${host}.snowflakecomputing.com`;
  const headers = {
    Authorization: `Bearer ${token}`,
    "X-Snowflake-Authorization-Token-Type": "KEYPAIR_JWT",
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "covid-site/2.0",
  };

  const bindings = {};
  params.forEach((value, i) => {
    bindings[String(i + 1)] = { type: "TEXT", value: String(value) };
  });

  let res = await fetch(`${base}/api/v2/statements`, {
    method: "POST",
    signal: AbortSignal.timeout((timeout + 30) * 1000),
    headers,
    body: JSON.stringify({
      statement: sql,
      timeout,
      warehouse: env.SNOWFLAKE_WAREHOUSE,
      role: env.SNOWFLAKE_ROLE,
      database: DATABASE,
      schema: SCHEMA,
      bindings,
    }),
  });
  let body = await res.json().catch(() => ({}));

  // 202 = still running (warehouse waking up, or a slow AI call). Wait and check again,
  // waiting a little longer each time so we don't make too many requests.
  for (let i = 1; res.status === 202 && i <= 10; i++) {
    await new Promise((r) => setTimeout(r, Math.min(1000 * i, 6000)));
    res = await fetch(base + body.statementStatusUrl, { headers });
    body = await res.json().catch(() => ({}));
  }

  if (res.status !== 200) {
    // Security: the browser only ever sees "Snowflake query failed". The full message goes to
    // the server logs (err.detail), and the SQL error text (err.sqlMessage) is given only to the
    // agent that wrote the query, so it can fix its own SQL.
    const err = new Error("Snowflake query failed");
    err.detail = `Snowflake HTTP ${res.status}: ${body.message || "unknown error"}`;
    err.sqlMessage = String(body.message || "").slice(0, 300);
    throw err;
  }

  const columns = body.resultSetMetaData.rowType.map((c) => ({ name: c.name, type: c.type }));
  const rows = (body.data || []).map((row) =>
    Object.fromEntries(row.map((v, i) => [columns[i].name, convert(v, columns[i].type)]))
  );

  return {
    rows,
    columns,
    meta: {
      source: "snowflake",
      queryId: body.statementHandle,
      rowCount: body.resultSetMetaData.numRows ?? rows.length,
      queriedAt: new Date().toISOString(),
      elapsedMs: Date.now() - started,
    },
  };
}

// The SQL API sends every value as text, and dates as "days since 1970"
// (that's what caused the "Invalid Date" bug). Turn them into normal values.
function convert(v, type) {
  if (v === null || v === undefined) return null;
  switch (type) {
    case "fixed":
    case "real":
      return Number(v);
    case "boolean":
      return v === "true" || v === true;
    case "date":
      return new Date(Number(v) * 86400000).toISOString().slice(0, 10);
    case "timestamp_ntz":
    case "timestamp_ltz":
    case "timestamp_tz":
      return new Date(Number(String(v).split(" ")[0]) * 1000).toISOString();
    default:
      return v;
  }
}

// ---------------------------------------------------------------------
// Key-pair login: a JWT signed with the private key. Snowflake checks it
// against the PUBLIC key attached to COVID_WEB_USER.
// ---------------------------------------------------------------------
let cachedJwt = null;

async function getJwt(env) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedJwt && cachedJwt.exp - 600 > now) return cachedJwt.token;
  if (!env.SNOWFLAKE_PRIVATE_KEY) {
    throw new Error("SNOWFLAKE_PRIVATE_KEY secret is missing.");
  }
  const { privateKey, fingerprint } = await loadKey(env.SNOWFLAKE_PRIVATE_KEY);
  const account = env.SNOWFLAKE_ACCOUNT.toUpperCase().replace(/\./g, "-");
  const qualified = `${account}.${env.SNOWFLAKE_USER.toUpperCase()}`;
  const exp = now + 3600;
  const header = { alg: "RS256", typ: "JWT" };
  const payload = { iss: `${qualified}.${fingerprint}`, sub: qualified, iat: now, exp };
  const unsigned = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(unsigned));
  const token = `${unsigned}.${b64url(new Uint8Array(sig))}`;
  cachedJwt = { token, exp };
  return token;
}

export async function loadKey(pem) {
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\\n/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const algo = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const privateKey = await crypto.subtle.importKey("pkcs8", der, algo, true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    algo,
    true,
    ["verify"]
  );
  const spki = await crypto.subtle.exportKey("spki", publicKey);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", spki));
  return { privateKey, fingerprint: "SHA256:" + btoa(String.fromCharCode(...hash)) };
}

function b64url(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
