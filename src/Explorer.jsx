// "Data Explorer": the original project. One fixed query (no AI), with a country filter.
import { useEffect, useMemo, useState } from "react";
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from "recharts";

const METRIC_LABELS = { cases: "New cases", deaths: "New deaths" };
const fmt = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const fmtDate = (d) => new Date(d + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export default function Explorer() {
  const [countries, setCountries] = useState([]);
  const [country, setCountry] = useState("United States");
  const [metric, setMetric] = useState("cases");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    fetch("/api/countries")
      .then((r) => r.json())
      .then((d) => (d.error ? setError(d.error) : setCountries(d.countries)))
      .catch((e) => setError(e.message));
  }, []);

  useEffect(() => {
    setLoading(true);
    setError(null);
    fetch(`/api/weekly?${new URLSearchParams({ country, metric })}`)
      .then((r) => r.json())
      .then((d) => (d.error ? setError(d.error) : setData(d)))
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [country, metric]);

  const stats = useMemo(() => {
    if (!data?.weeks?.length) return null;
    const total = data.weeks.reduce((s, w) => s + w.value, 0);
    const peak = data.weeks.reduce((a, b) => (b.value > a.value ? b : a));
    return { total, peak };
  }, [data]);

  return (
    <main>
      <section className="filters" aria-label="Filters">
        <label className="field">
          <span>Country</span>
          <select value={country} onChange={(e) => setCountry(e.target.value)}>
            {(countries.length ? countries : [country]).map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <div className="field">
          <span>Measure</span>
          <div className="segmented" role="group">
            {Object.entries(METRIC_LABELS).map(([key, label]) => (
              <button key={key} className={metric === key ? "active" : ""} aria-pressed={metric === key} onClick={() => setMetric(key)}>
                {label}
              </button>
            ))}
          </div>
        </div>
      </section>

      {error && <div className="error">{error}</div>}

      {stats && (
        <section className="tiles">
          <div className="tile">
            <span className="tile-label">Total {metric}</span>
            <span className="tile-value">{fmt.format(stats.total)}</span>
          </div>
          <div className="tile">
            <span className="tile-label">Worst week</span>
            <span className="tile-value">{fmt.format(stats.peak.value)}</span>
            <span className="tile-note">week of {fmtDate(stats.peak.week)}</span>
          </div>
        </section>
      )}

      <section className={`card ${loading ? "is-loading" : ""}`}>
        <h3>
          {METRIC_LABELS[metric]} per week · {data?.country ?? country}
        </h3>
        <div className="plot">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={data?.weeks ?? []} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid vertical={false} stroke="var(--grid)" />
              <XAxis
                dataKey="week"
                tickFormatter={(d) => new Date(d + "T00:00:00").toLocaleDateString("en-US", { month: "short", year: "2-digit" })}
                minTickGap={40}
                tick={{ fill: "var(--text-muted)", fontSize: 12 }}
                axisLine={{ stroke: "var(--grid)" }}
                tickLine={false}
              />
              <YAxis tickFormatter={(v) => compact.format(v)} tick={{ fill: "var(--text-muted)", fontSize: 12 }} axisLine={false} tickLine={false} width={48} />
              <Tooltip
                labelFormatter={(d) => `Week of ${fmtDate(d)}`}
                formatter={(v) => [fmt.format(v), METRIC_LABELS[metric]]}
                contentStyle={{ background: "var(--surface-raised)", border: "1px solid var(--grid)", borderRadius: 8, color: "var(--text)" }}
              />
              <Area type="monotone" dataKey="value" stroke="var(--series-1)" strokeWidth={2} fill="var(--series-1)" fillOpacity={0.12} isAnimationActive={false} />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </section>

      {data && (
        <p className="proof">
          <span className="dot" aria-hidden="true" /> Live from Snowflake · {data.rowCount} rows · {data.elapsedMs} ms · query ID <code>{data.queryId}</code>
        </p>
      )}
    </main>
  );
}
