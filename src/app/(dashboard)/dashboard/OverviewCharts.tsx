"use client";

/**
 * OverviewCharts — the recharts-bearing parts of the dashboard
 * Overview, split out so OverviewClient can dynamic()-import them:
 * recharts stays out of the /dashboard first-load bundle and loads
 * after the KPI cards paint.
 */

import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, Legend, ComposedChart, Bar, Line,
  Cell, PieChart, Pie,
} from "recharts";
import { useCurrency } from "@/components/dashboard/CurrencyContext";
import { useDisplayTimezone } from "@/components/dashboard/TimezoneContext";

export interface OverviewChartPoint {
  date: string;
  revenue: number;
  profit: number;
  orders: number;
  adSpend: number;
  cogs: number;
}

function ChartTooltip({ active, payload, label, baseCurrency }: {
  active?: boolean;
  payload?: Array<{ name: string; value: number; color: string }>;
  label?: string;
  baseCurrency: string;
}) {
  const { formatMoney } = useCurrency();
  const { formatDate } = useDisplayTimezone();
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] shadow-xl p-3 text-xs space-y-1 min-w-[140px] sm:min-w-[160px] max-w-[calc(100vw-2rem)]">
      <p className="font-semibold text-[var(--color-foreground)] border-b border-[var(--color-border)] pb-1 mb-1">
        {label ? formatDate(label) : ""}
      </p>
      {payload.map((p: { name: string; value: number; color: string }) => (
        <div key={p.name} className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-[var(--color-muted-foreground)]">
            <span className="h-2 w-2 rounded-full flex-shrink-0" style={{ background: p.color }} />
            {p.name === "revenue" ? "Revenue" : p.name === "profit" ? "Net Profit"
              : p.name === "adSpend" ? "Ad Spend" : p.name === "cogs" ? "COGS"
              : p.name === "orders" ? "Orders" : p.name}
          </span>
          <span className="font-semibold text-[var(--color-foreground)] tabular-nums">
            {p.name === "orders" ? p.value.toLocaleString() : formatMoney(p.value, baseCurrency)}
          </span>
        </div>
      ))}
    </div>
  );
}

export function PerformanceChart({ chartData, activeChart, baseCurrency }: {
  chartData: OverviewChartPoint[];
  activeChart: "area" | "bars";
  baseCurrency: string;
}) {
  const { formatDate } = useDisplayTimezone();
  return (
    <ResponsiveContainer width="100%" height="100%">
      {activeChart === "area" ? (
        <AreaChart data={chartData} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id="gRev"  x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%"   stopColor="#3b82f6" stopOpacity={0.18} />
              <stop offset="100%" stopColor="#3b82f6" stopOpacity={0} />
            </linearGradient>
            <linearGradient id="gProf" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%"   stopColor="#22c55e" stopOpacity={0.22} />
              <stop offset="100%" stopColor="#22c55e" stopOpacity={0} />
            </linearGradient>
            <linearGradient id="gAds"  x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%"   stopColor="#8b5cf6" stopOpacity={0.15} />
              <stop offset="100%" stopColor="#8b5cf6" stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
          <XAxis dataKey="date" tickFormatter={formatDate} tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={28} />
          <YAxis tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} tickFormatter={(v) => `${v >= 1000 ? `${(v/1000).toFixed(0)}k` : v}`} tickLine={false} axisLine={false} width={40} />
          <Tooltip content={<ChartTooltip baseCurrency={baseCurrency} />} />
          <Legend formatter={(v) => <span style={{ fontSize: 11, color: "var(--color-muted-foreground)" }}>{v === "revenue" ? "Revenue" : v === "profit" ? "Net Profit" : "Ad Spend"}</span>} />
          <Area type="monotone" dataKey="revenue" stroke="#3b82f6" strokeWidth={2} fill="url(#gRev)"  dot={false} />
          <Area type="monotone" dataKey="profit"  stroke="#22c55e" strokeWidth={2} fill="url(#gProf)" dot={false} />
          <Area type="monotone" dataKey="adSpend" stroke="#8b5cf6" strokeWidth={1.5} strokeDasharray="4 2" fill="url(#gAds)" dot={false} />
        </AreaChart>
      ) : (
        <ComposedChart data={chartData} margin={{ top: 4, right: 4, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
          <XAxis dataKey="date" tickFormatter={formatDate} tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={28} />
          <YAxis yAxisId="left"  tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} tickFormatter={(v) => `${v >= 1000 ? `${(v/1000).toFixed(0)}k` : v}`} tickLine={false} axisLine={false} width={40} />
          <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false} width={28} />
          <Tooltip content={<ChartTooltip baseCurrency={baseCurrency} />} />
          <Legend formatter={(v) => <span style={{ fontSize: 11, color: "var(--color-muted-foreground)" }}>{v === "revenue" ? "Revenue" : v === "profit" ? "Net Profit" : "Orders"}</span>} />
          <Bar yAxisId="left"  dataKey="revenue" fill="#3b82f6" fillOpacity={0.8} radius={[3,3,0,0]} maxBarSize={24} />
          <Bar yAxisId="left"  dataKey="profit"  fill="#22c55e" fillOpacity={0.8} radius={[3,3,0,0]} maxBarSize={24} />
          <Line yAxisId="right" type="monotone" dataKey="orders" stroke="#f59e0b" strokeWidth={2} dot={false} />
        </ComposedChart>
      )}
    </ResponsiveContainer>
  );
}

export function CostMixPie({ pieData, baseCurrency }: {
  pieData: { name: string; value: number; color: string }[];
  baseCurrency: string;
}) {
  const { formatMoney } = useCurrency();
  return (
    <ResponsiveContainer width="100%" height={160}>
      <PieChart>
        <Pie data={pieData} cx="50%" cy="50%" innerRadius={44} outerRadius={68}
          dataKey="value" paddingAngle={2} strokeWidth={0}>
          {pieData.map((entry, i) => (
            <Cell key={i} fill={entry.color} />
          ))}
        </Pie>
        <Tooltip
          formatter={(v: unknown, n: unknown) => [formatMoney(v as number, baseCurrency), n as string]}
          contentStyle={{ background: "var(--color-card)", border: "1px solid var(--color-border)", borderRadius: 8, fontSize: 11 }}
        />
      </PieChart>
    </ResponsiveContainer>
  );
}
