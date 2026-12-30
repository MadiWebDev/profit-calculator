import type { CalculatorConfig } from "@/types/calculator";

const config: CalculatorConfig = {
  slug: "daraz-commission-calculator",
  title: "Daraz Commission & Profit Calculator",
  shortTitle: "Daraz Commission",
  description:
    "Calculate Daraz commission, payment fees, total fees, payout, and net profit per order from your selling price, category commission, shipping, and product cost.",
  metaDescription:
    "Free Daraz commission calculator. Enter selling price, category commission %, payment fee %, shipping, and product cost to see total Daraz fees, payout, net profit, and margin.",
  keywords: [
    "daraz commission calculator",
    "daraz seller fees calculator",
    "daraz profit calculator",
    "daraz commission percentage",
    "daraz payment fee",
  ],
  icon: "🛒",
  category: "ecommerce",
  relatedSlugs: ["dropshipping-profit", "shopify-profit", "amazon-fba-profit"],
  fields: [
    { name: "sellingPrice", label: "Selling Price", type: "currency", defaultValue: 2000, min: 0, helpText: "Example amount in your Daraz store currency — edit to your price" },
    { name: "productCost", label: "Product Cost", type: "currency", defaultValue: 1000, min: 0, helpText: "Example amount — edit to your landed cost per unit" },
    { name: "commissionPercent", label: "Category Commission %", type: "percent", defaultValue: 10, min: 0, max: 100, helpText: "Example only — commission varies by category and country; verify current fees in Daraz Seller Center" },
    { name: "paymentFeePercent", label: "Payment Fee %", type: "percent", defaultValue: 2, min: 0, max: 100, helpText: "Example only — edit to your rate and verify current fees in Daraz Seller Center" },
    { name: "shippingCost", label: "Shipping Cost You Pay", type: "currency", defaultValue: 200, min: 0, helpText: "Example amount — edit to the shipping fee charged to you per order" },
    { name: "vatOnFeesPercent", label: "VAT / GST on Fees % (if it applies)", type: "percent", defaultValue: 0, min: 0, max: 100, helpText: "Leave at 0 unless VAT/GST is charged on your Daraz fees — check your seller statement" },
  ],
  outputs: [
    { key: "netProfit", label: "Net Profit per Order", format: "currency", highlight: true },
    { key: "profitMargin", label: "Profit Margin %", format: "percent", highlight: true },
    { key: "totalFees", label: "Total Daraz Fees", format: "currency", highlight: true, description: "Commission + payment fee + VAT/GST on fees" },
    { key: "commissionAmount", label: "Commission Amount", format: "currency" },
    { key: "paymentFeeAmount", label: "Payment Fee Amount", format: "currency" },
    { key: "vatAmount", label: "VAT / GST on Fees", format: "currency" },
    { key: "netPayout", label: "Payout Before Product Cost", format: "currency", description: "Selling price − total fees − shipping" },
    { key: "breakEvenPrice", label: "Break-Even Selling Price", format: "currency", description: "Minimum price to cover product, shipping, and fees" },
  ],
  chartKeys: ["productCost", "totalFees", "shippingCost", "netProfit"],
  compute(v) {
    const commissionPercent = Math.min(100, Math.max(0, v.commissionPercent));
    const paymentFeePercent = Math.min(100, Math.max(0, v.paymentFeePercent));
    const vatOnFeesPercent = Math.min(100, Math.max(0, v.vatOnFeesPercent));
    const commissionAmount = (v.sellingPrice * commissionPercent) / 100;
    const paymentFeeAmount = (v.sellingPrice * paymentFeePercent) / 100;
    const vatAmount = ((commissionAmount + paymentFeeAmount) * vatOnFeesPercent) / 100;
    const totalFees = commissionAmount + paymentFeeAmount + vatAmount;
    const netPayout = v.sellingPrice - totalFees - v.shippingCost;
    const netProfit = netPayout - v.productCost;
    const profitMargin = v.sellingPrice > 0 ? (netProfit / v.sellingPrice) * 100 : 0;
    // Fees scale with price, so solve price - price*feeRate = cost + shipping.
    const feeRate =
      ((commissionPercent + paymentFeePercent) / 100) * (1 + vatOnFeesPercent / 100);
    const breakEvenPrice =
      feeRate < 1 ? (v.productCost + v.shippingCost) / (1 - feeRate) : 0;
    return {
      netProfit,
      profitMargin,
      totalFees,
      commissionAmount,
      paymentFeeAmount,
      vatAmount,
      netPayout,
      breakEvenPrice,
      productCost: v.productCost,
      shippingCost: v.shippingCost,
    };
  },
  seoContent: {
    intro:
      "Daraz takes a category commission and a payment fee out of every sale before you are paid, so your profit per order is selling price minus commission, payment fee, any VAT/GST charged on those fees, shipping, and product cost. This calculator shows each fee separately, your total Daraz fees, the payout before product cost, net profit, margin, and the break-even selling price. Commission and payment-fee defaults are editable examples only — Daraz fees vary by category and country, so verify current fees in Daraz Seller Center and edit the percentages to your own rates.",
    howToSteps: [
      "Enter your **selling price** and **product cost** in your Daraz store currency — the defaults are example amounts.",
      "Enter your **category commission %** from Daraz Seller Center — the default is an example only; verify current fees for your category and country.",
      "Enter the **payment fee %** charged on your orders — example only, edit it to your rate.",
      "Enter the **shipping cost you pay** per order (the shipping fee charged to you, not what the customer pays).",
      "If VAT/GST is charged on your Daraz fees, enter that **VAT / GST on fees %**; otherwise leave it at 0.",
      "Read **total Daraz fees**, **net profit**, and **margin**, and price above the **break-even selling price**.",
    ],
    formula:
      "Commission = Selling Price × Commission %\nPayment Fee = Selling Price × Payment Fee %\nVAT/GST on Fees = (Commission + Payment Fee) × VAT %\n\nTotal Fees = Commission + Payment Fee + VAT/GST on Fees\nNet Profit = Selling Price − Total Fees − Shipping − Product Cost\nMargin % = Net Profit ÷ Selling Price × 100\n\nBreak-Even Price = (Product Cost + Shipping) ÷ (1 − (Commission % + Payment Fee %) × (1 + VAT %))",
    workedExample:
      "Example amounts and example fee rates — verify current fees in Daraz Seller Center. Selling price: 2,000. Product cost: 1,000. Commission: 10%. Payment fee: 2%. Shipping you pay: 200. VAT/GST on fees: 0%.\n\nCommission = 2,000 × 10% = 200\nPayment fee = 2,000 × 2% = 40\nTotal fees = 200 + 40 + 0 = 240\nPayout before product cost = 2,000 − 240 − 200 = 1,560\nNet profit = 1,560 − 1,000 = 560\nMargin = 560 ÷ 2,000 = 28%\nBreak-even price = (1,000 + 200) ÷ (1 − 12%) = 1,200 ÷ 0.88 = 1,363.64",
    faqs: [
      {
        q: "How much commission does Daraz charge?",
        a: "It depends on your product category and country, and rates change over time, so this calculator does not claim a fixed Daraz rate. The 10% commission and 2% payment fee defaults are editable examples. Verify current fees for your category in Daraz Seller Center (or your seller statement) and enter those percentages here.",
      },
      {
        q: "How do I calculate profit on a Daraz order?",
        a: "Net Profit = Selling Price − Commission − Payment Fee − VAT/GST on Fees − Shipping You Pay − Product Cost. In the worked example: 2,000 − 200 − 40 − 0 − 200 − 1,000 = 560, a 28% margin. Remember that returns, vouchers you fund, and advertising are extra costs on top of this per-order figure.",
      },
      {
        q: "Is VAT or GST charged on Daraz fees?",
        a: "In some Daraz countries VAT/GST (or sales tax on services) is added on top of commission and payment fees, and it appears as a separate line on the seller statement. If it applies to you, enter that rate in the VAT / GST on Fees field and it is included in total fees; if it does not, leave the field at 0. Check your own statement rather than assuming.",
      },
      {
        q: "What selling price do I need to break even on Daraz?",
        a: "Because commission and payment fees are percentages of price, the break-even price is (Product Cost + Shipping) ÷ (1 − (Commission % + Payment Fee %) × (1 + VAT %)). With a 1,000 product, 200 shipping, and 12% total percentage fees, that is 1,200 ÷ 0.88 = 1,363.64. Price meaningfully above it to leave room for returns and ads.",
      },
      {
        q: "Can GetProfitCalc track my Daraz store automatically?",
        a: "Not yet. Daraz/Lazada store sync is Upcoming in GetProfitCalc — it goes live only when the platform connection is deployed — while Shopify, WooCommerce, and CSV import work today. Until Daraz sync is live, you can export your Daraz orders and import them by CSV, and use this calculator for per-order pricing decisions.",
      },
      {
        q: "Why is my actual Daraz payout different from this calculator?",
        a: "Usually because of items outside this calculation: customer-paid shipping, seller-funded vouchers and campaign discounts, return shipping charges, packaging, or a commission rate that differs from the example defaults. Compare each line with your Daraz seller statement, update the percentages and shipping to your real figures, and the calculator will match your per-order economics.",
      },
    ],
  },
};

export default config;
