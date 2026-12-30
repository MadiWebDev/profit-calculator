"use client";

/** AdSpendCharts — recharts parts of the Ad Spend page,
 *  dynamic()-imported by AdSpendClient so recharts stays out of
 *  first-load JS. */

import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, BarChart, Bar, Legend, Cell,
} from "recharts";
import { useCurrency } from "@/components/dashboard/CurrencyContext";

export function DailyChart({ byDay }: {
  byDay: { _id: string; spend: number; revenue: number; conversions: number }[];
}) {
  const { formatMoney, baseCurrency } = useCurrency();
  return (
    <ResponsiveContainer width="100%" height={240}>
      <AreaChart data={byDay} margin={{ top: 5, right: 10, left: 0, bottom: 0 }}>
        <defs>
          <linearGradient id="revGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.15} />
            <stop offset="95%" stopColor="#3b82f6" stopOpacity={0} />
          </linearGradient>
          <linearGradient id="spendGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%" stopColor="#ef4444" stopOpacity={0.15} />
            <stop offset="95%" stopColor="#ef4444" stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" />
        <XAxis dataKey="_id" tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }}
          tickFormatter={(d) => new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
          interval="preserveStartEnd" />
        <YAxis tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }}
          tickFormatter={(v) => `${(v / 1000).toFixed(0)}k`} />
        <Tooltip
          formatter={(value, name) => [formatMoney(typeof value === "number" ? value : 0, baseCurrency), name === "revenue" ? "Revenue" : "Spend"]}
          contentStyle={{ background: "var(--color-card)", border: "1px solid var(--color-border)", borderRadius: 8, fontSize: 12 }}
        />
        <Legend formatter={(v) => <span style={{ fontSize: 11, color: "var(--color-muted-foreground)" }}>{v}</span>} />
        <Area type="monotone" dataKey="revenue" name="revenue" stroke="#3b82f6" strokeWidth={2} fill="url(#revGrad)" dot={false} />
        <Area type="monotone" dataKey="spend"   name="spend"   stroke="#ef4444" strokeWidth={2} fill="url(#spendGrad)" dot={false} />
      </AreaChart>
    </ResponsiveContainer>
  );
}

export function RoasChart({ platforms }: {
  platforms: { name: string; roas: number; color: string }[];
}) {
  return (
    <ResponsiveContainer width="100%" height={200}>
      <BarChart data={platforms} margin={{ top: 5, right: 10, left: -10, bottom: 5 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" />
        <XAxis dataKey="name" tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} />
        <YAxis tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} />
        <Tooltip formatter={(value) => [`${typeof value === "number" ? value : 0}x`, "ROAS"]}
          contentStyle={{ background: "var(--color-card)", border: "1px solid var(--color-border)", borderRadius: 8, fontSize: 12 }} />
        <Bar dataKey="roas" radius={[4, 4, 0, 0]}>
          {platforms.map((p) => (
            <Cell key={p.name} fill={p.color} />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}
