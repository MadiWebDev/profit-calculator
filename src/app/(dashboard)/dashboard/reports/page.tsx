"use client";

import { useState } from "react";
import Link from "next/link";
import { FileText, Download, Calendar } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";

const REPORT_TYPES = [
  { id: "profit_summary", label: "Profit Summary", desc: "Revenue, COGS, net profit, and margins by period" },
  { id: "order_detail",   label: "Order Detail",   desc: "Per-order profit breakdown with all cost components" },
  { id: "product_margin", label: "Product Margins",desc: "SKU-level profit margin analysis" },
  { id: "ad_spend",       label: "Ad Spend ROI",   desc: "ROAS, CPA, and profit by campaign and ad creative" },
  { id: "tax_estimate",   label: "Tax Estimate",   desc: "Quarterly tax set-aside estimate based on net profit" },
];

export default function ReportsPage() {
  const [from, setFrom] = useState(() => new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10));
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [loading, setLoading] = useState<string | null>(null);
  const [upgradeMsg, setUpgradeMsg] = useState<string | null>(null);

  // CSV is on every plan; PDF is Growth + Pro (enforced server-side by
  // /api/reports/pdf, which answers 402 PLAN_LIMIT below Growth). The PDF
  // endpoint takes a day count, so derive it from the selected range.
  const download = async (type: string, format: "csv" | "pdf") => {
    const key = `${type}-${format}`;
    setLoading(key);
    setUpgradeMsg(null);
    try {
      const days = Math.min(
        366,
        Math.max(1, Math.ceil((Date.parse(to) - Date.parse(from)) / 864e5) + 1)
      );
      const endpoint =
        format === "pdf"
          ? `/api/reports/pdf?days=${days}`
          : `/api/reports?type=${type}&from=${from}&to=${to}`;
      const res = await fetch(endpoint);
      if (res.status === 402) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setUpgradeMsg(
          body?.error ??
            "PDF reports are available on the Growth and Pro plans. Upgrade to download this report as a PDF — CSV stays available on your current plan."
        );
        return;
      }
      if (!res.ok) throw new Error("Failed");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `profitcalc-${type}-${from}-${to}.${format}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      alert("Export failed. Please try again.");
    } finally {
      setLoading(null);
    }
  };

  return (
    <div className="space-y-6 max-w-3xl">
      <div className="flex items-center gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--color-primary)]/10 text-[var(--color-primary)]">
          <FileText className="h-5 w-5" />
        </span>
        <div>
          <h1 className="text-2xl font-bold text-[var(--color-foreground)]">Reports & Export</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">Download CSV reports on every plan, and PDF reports on Growth and Pro, for accountants, investors, or your records.</p>
        </div>
      </div>

      {/* Date range picker */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <Calendar className="h-4 w-4" /> Report Period
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col sm:flex-row gap-4">
          <div className="space-y-1.5 flex-1">
            <Label htmlFor="from">From</Label>
            <Input id="from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div className="space-y-1.5 flex-1">
            <Label htmlFor="to">To</Label>
            <Input id="to" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
        </CardContent>
      </Card>

      <div className="flex items-center justify-between p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-card)]">
        <div>
          <p className="font-medium text-[var(--color-foreground)]">PDF summary report</p>
          <p className="text-sm text-[var(--color-muted-foreground)]">One-click PDF for the selected period — Growth and Pro plans.</p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="gap-2 ml-4 flex-shrink-0"
          onClick={() => download("summary", "pdf")}
          disabled={loading === "summary-pdf"}
          loading={loading === "summary-pdf"}
          loadingText="Preparing…"
        >
          <Download className="h-3.5 w-3.5" />
          PDF
        </Button>
      </div>

      {/* Report cards */}
      <div className="space-y-3">
        {REPORT_TYPES.map((report) => (
          <div
            key={report.id}
            className="flex items-center justify-between p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] hover:border-[var(--color-primary)]/40 transition-colors"
          >
            <div>
              <p className="font-medium text-[var(--color-foreground)]">{report.label}</p>
              <p className="text-sm text-[var(--color-muted-foreground)]">{report.desc}</p>
            </div>
            <Button
              variant="outline"
              size="sm"
              className="gap-2 ml-4 flex-shrink-0"
              onClick={() => download(report.id, "csv")}
              disabled={loading === `${report.id}-csv`}
              loading={loading === `${report.id}-csv`}
              loadingText="Preparing…"
            >
              <Download className="h-3.5 w-3.5" />
              CSV
            </Button>
          </div>
        ))}
      </div>

      {upgradeMsg && (
        <p className="text-sm text-[var(--color-foreground)] mt-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] p-4" role="alert">
          {upgradeMsg}{" "}
          <Link href="/dashboard/settings" className="underline underline-offset-2 font-medium">
            Upgrade in Settings → Billing &amp; Plan
          </Link>
        </p>
      )}

      <p className="text-xs text-[var(--color-muted-foreground)] mt-4">
        PDF reports are available on the Growth and Pro plans. CSV exports are available on all plans.
      </p>
    </div>
  );
}
