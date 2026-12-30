"use client";

/** LtvCharts — recharts parts of the LTV page, dynamic()-imported by
 *  LtvClient so recharts stays out of first-load JS. */

import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, AreaChart, Area, Cell,
  LineChart, Line, Legend,
} from "recharts";
import type { TooltipContentProps } from "recharts";
import { useCurrency } from "@/components/dashboard/CurrencyContext";

// Duplicated from LtvClient (table use) — importing it from there
// would pull this module back into the client's first-load bundle.
function fmtMonth(m: unknown): string {
  return new Date(String(m) + "-01").toLocaleDateString("en-US", { month: "short", year: "2-digit" });
}

// ─── Custom tooltip ───────────────────────────────────────────────────────────

// Partial: recharts injects active/payload/label at render time when the
// tooltip is passed as an element (<Tooltip content={<ChartTip .../>} />).
interface ChartTipProps extends Partial<TooltipContentProps> {
  isMonth?: boolean;
}

function ChartTip({ active, payload, label, isMonth = false }: ChartTipProps) {
  const { formatMoney, baseCurrency } = useCurrency();
  if (!active || !payload?.length) return null;
  const title = isMonth && label ? fmtMonth(label) : (label ?? "");
  return (
    <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] shadow-xl p-3 text-xs space-y-1 min-w-[160px]">
      <p className="font-semibold text-[var(--color-foreground)] border-b border-[var(--color-border)] pb-1 mb-1">{title}</p>
      {payload.map((p) => {
        const v = p.value;
        const valueText =
          typeof v === "number"
            ? p.name === "Repeat Rate"
              ? `${v.toFixed(1)}%`
              : formatMoney(v, baseCurrency)
            : p.name === "Repeat Rate"
              ? `${Number(v ?? 0).toFixed(1)}%`
              : String(v ?? "");
        return (
          <div key={p.name} className="flex items-center justify-between gap-4">
            <span className="flex items-center gap-1.5 text-[var(--color-muted-foreground)]">
              <span className="h-2 w-2 rounded-full" style={{ background: p.color }} />
              {p.name}
            </span>
            <span className="font-semibold tabular-nums text-[var(--color-foreground)]">
              {valueText}
            </span>
          </div>
        );
      })}
    </div>
  );
}


export function TrendChart({ trend }: {
  trend: { month: string; revenue: number; profit: number }[];
}) {
  return (
    <ResponsiveContainer width="100%" height={240}>
      <AreaChart data={trend} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
        <defs>
          <linearGradient id="gRevLtv"  x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%"   stopColor="#3b82f6" stopOpacity={0.18} />
            <stop offset="100%" stopColor="#3b82f6" stopOpacity={0} />
          </linearGradient>
          <linearGradient id="gProfLtv" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%"   stopColor="#22c55e" stopOpacity={0.2} />
            <stop offset="100%" stopColor="#22c55e" stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
        <XAxis dataKey="month" tickFormatter={fmtMonth} tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false} interval="preserveStartEnd" />
        <YAxis tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} tickFormatter={(v) => v >= 1000 ? `${(v/1000).toFixed(0)}k` : v} tickLine={false} axisLine={false} width={44} />
        <Tooltip content={(props) => <ChartTip {...props} isMonth />} />
        <Legend formatter={(v) => <span style={{ fontSize: 11, color: "var(--color-muted-foreground)" }}>{v}</span>} />
        <Area type="monotone" name="Revenue"    dataKey="revenue" stroke="#3b82f6" strokeWidth={2} fill="url(#gRevLtv)"  dot={false} />
        <Area type="monotone" name="Net Profit" dataKey="profit"  stroke="#22c55e" strokeWidth={2} fill="url(#gProfLtv)" dot={false} />
      </AreaChart>
    </ResponsiveContainer>
  );
}

export function CohortLtvChart({ cohorts, maxLtv }: {
  cohorts: { cohort: string; avgLtv: number }[];
  maxLtv: number;
}) {
  return (
    <ResponsiveContainer width="100%" height={200}>
      <BarChart data={cohorts} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
        <XAxis dataKey="cohort" tickFormatter={fmtMonth} tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false} interval="preserveStartEnd" />
        <YAxis tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }} tickFormatter={(v) => v >= 1000 ? `${(v/1000).toFixed(0)}k` : v} tickLine={false} axisLine={false} width={40} />
        <Tooltip content={(props) => <ChartTip {...props} isMonth />} />
        <Bar dataKey="avgLtv" name="Avg Profit LTV" radius={[3, 3, 0, 0]} maxBarSize={28}>
          {cohorts.map((c, i) => (
            <Cell key={i} fill={`hsl(${142 - (c.avgLtv / maxLtv) * 60}, 65%, 50%)`} />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}

export function CohortRepeatChart({ cohorts }: {
  cohorts: { cohort: string; repeatRate: number }[];
}) {
  return (
    <ResponsiveContainer width="100%" height={200}>
      <LineChart data={cohorts} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
        <XAxis dataKey="cohort" tickFormatter={fmtMonth} tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false} interval="preserveStartEnd" />
        <YAxis tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }} tickFormatter={(v) => `${v.toFixed(0)}%`} domain={[0, 100]} tickLine={false} axisLine={false} width={36} />
        <Tooltip content={(props) => <ChartTip {...props} isMonth />} />
        <Line type="monotone" name="Repeat Rate" dataKey="repeatRate" stroke="#3b82f6" strokeWidth={2.5} dot={{ r: 3, fill: "#3b82f6" }} />
      </LineChart>
    </ResponsiveContainer>
  );
}

export function FrequencyChart({ frequency, colors }: {
  frequency: { label: string; customers: number }[];
  colors: string[];
}) {
  return (
    <ResponsiveContainer width="100%" height={240}>
      <BarChart data={frequency} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
        <XAxis dataKey="label" tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false} />
        <YAxis tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false} width={36} />
        <Tooltip
          formatter={(v: unknown) => [Number(v).toLocaleString(), "Customers"]}
          contentStyle={{ background: "var(--color-card)", border: "1px solid var(--color-border)", borderRadius: 8, fontSize: 11 }}
        />
        <Bar dataKey="customers" radius={[4, 4, 0, 0]} maxBarSize={48}>
          {frequency.map((_, i) => (
            <Cell key={i} fill={colors[i % colors.length]} />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}
