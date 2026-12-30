import type { CalculatorConfig } from "@/types/calculator";

const config: CalculatorConfig = {
  slug: "cod-profit-calculator-pakistan",
  title: "COD Profit Calculator for Pakistan (with RTO)",
  shortTitle: "COD Profit (Pakistan)",
  description:
    "Calculate real cash-on-delivery profit in PKR per dispatched order in Pakistan, including courier charges, COD fees, ad cost, and return-to-origin (RTO) losses.",
  metaDescription:
    "Free COD profit calculator for Pakistan. Enter product cost, selling price, courier charge, COD fee, RTO rate, and ad cost to see expected profit per dispatched order in PKR.",
  keywords: [
    "cod profit calculator pakistan",
    "cash on delivery profit calculator",
    "rto calculator pakistan",
    "cod calculator pkr",
    "courier cod charges calculator",
    "break even rto rate",
  ],
  icon: "🇵🇰",
  category: "ecommerce",
  relatedSlugs: ["dropshipping-profit", "shopify-profit", "profit-margin"],
  fields: [
    { name: "sellingPrice", label: "Selling Price (PKR)", type: "currency", defaultValue: 2500, min: 0, helpText: "Example amount — edit to your price. Amount collected from the customer on delivery" },
    { name: "productCost", label: "Product Cost (PKR)", type: "currency", defaultValue: 1000, min: 0, helpText: "Example amount — edit to your landed product cost per unit" },
    { name: "courierCharge", label: "Courier Delivery Charge (PKR)", type: "currency", defaultValue: 250, min: 0, helpText: "Example only — edit to your courier rate. Charged per dispatched parcel" },
    { name: "codFeePercent", label: "COD Fee % of Collected Amount", type: "percent", defaultValue: 2, min: 0, max: 100, helpText: "Example only — edit to your courier rate. Set to 0 if you pay a flat COD fee instead" },
    { name: "codFeeFlat", label: "COD Fee Flat (PKR, if any)", type: "currency", defaultValue: 0, min: 0, helpText: "Example only — edit to your courier rate. Added on delivered orders, on top of any % fee" },
    { name: "returnRate", label: "Return / RTO Rate %", type: "percent", defaultValue: 20, min: 0, max: 100, helpText: "Example only — edit to your own RTO rate: refused/undelivered parcels ÷ dispatched parcels × 100" },
    { name: "returnCourierCost", label: "Return Courier Cost per RTO (PKR)", type: "currency", defaultValue: 250, min: 0, helpText: "Example only — edit to your courier rate. Extra charge when a parcel comes back" },
    { name: "adCostPerOrder", label: "Ad Cost per Dispatched Order (PKR)", type: "currency", defaultValue: 300, min: 0, helpText: "Example amount — edit to your ad spend ÷ dispatched orders" },
  ],
  outputs: [
    { key: "expectedProfitPerDispatched", label: "Expected Profit per Dispatched Order (PKR)", format: "currency", highlight: true, description: "Average profit after accounting for RTO losses" },
    { key: "profitPerDelivered", label: "Profit per Delivered Order (PKR)", format: "currency", highlight: true },
    { key: "breakEvenRtoRate", label: "Break-Even RTO Rate %", format: "percent", highlight: true, description: "RTO rate above which you start losing money" },
    { key: "lossPerRto", label: "Profit / (Loss) per RTO Order (PKR)", format: "currency" },
    { key: "expectedRevenuePerDispatched", label: "Expected Collected Revenue per Dispatched Order (PKR)", format: "currency" },
    { key: "codFeeAmount", label: "COD Fee per Delivered Order (PKR)", format: "currency" },
  ],
  chartKeys: ["productCost", "courierCharge", "adCostPerOrder", "expectedProfitPerDispatched"],
  compute(v) {
    const returnRate = Math.min(100, Math.max(0, v.returnRate));
    const codFeePercent = Math.min(100, Math.max(0, v.codFeePercent));
    const r = returnRate / 100;
    const deliveredShare = 1 - r;
    const codFeeAmount = (v.sellingPrice * codFeePercent) / 100 + v.codFeeFlat;
    // Delivered: price collected, product cost sunk, courier + COD fee + ads paid.
    const profitPerDelivered =
      v.sellingPrice - v.productCost - v.courierCharge - codFeeAmount - v.adCostPerOrder;
    // RTO: nothing collected and the product returns to stock (so no product
    // cost), but courier, return courier, and ad cost are still paid.
    const lossPerRto = -v.courierCharge - v.returnCourierCost - v.adCostPerOrder;
    const expectedProfitPerDispatched =
      deliveredShare * profitPerDelivered + r * lossPerRto;
    const expectedRevenuePerDispatched = deliveredShare * v.sellingPrice;
    // Solve (1 - r) * delivered + r * rto = 0 for r. If a delivered order
    // already loses money, no RTO rate breaks even; 0 signals that.
    const spread = profitPerDelivered - lossPerRto;
    const breakEvenRtoRate =
      profitPerDelivered > 0 && spread > 0
        ? Math.min(100, (profitPerDelivered / spread) * 100)
        : 0;
    return {
      expectedProfitPerDispatched,
      profitPerDelivered,
      breakEvenRtoRate,
      lossPerRto,
      expectedRevenuePerDispatched,
      codFeeAmount,
      productCost: v.productCost,
      courierCharge: v.courierCharge,
      adCostPerOrder: v.adCostPerOrder,
    };
  },
  seoContent: {
    intro:
      "COD profit in Pakistan is not selling price minus product cost: every refused or undelivered parcel (RTO, return to origin) still costs you the courier charge, the return courier charge, and the ad spend that produced the order, while collecting nothing. This calculator gives the honest average — expected profit per dispatched order in PKR — by weighting profit on delivered orders against the loss on RTO orders at your own RTO rate, and it shows the break-even RTO rate above which the product starts losing money. All default amounts are examples: edit the courier charge, COD fee, and return cost to your own courier rate.",
    howToSteps: [
      "Enter your **selling price** and **product cost** in PKR — the defaults are examples, edit them to your numbers.",
      "Enter the **courier delivery charge** per dispatched parcel — example only, edit to your courier rate.",
      "Enter your **COD fee** as a % of the collected amount and/or a flat PKR fee — example only, edit to your courier rate; use whichever your courier charges and leave the other at 0.",
      "Enter your **return / RTO rate %**: refused or undelivered parcels ÷ dispatched parcels × 100 from your courier dashboard.",
      "Enter the **return courier cost** charged when a parcel comes back — example only, edit to your courier rate.",
      "Enter your **ad cost per dispatched order**: total ad spend ÷ dispatched orders (not just delivered ones).",
      "Read **expected profit per dispatched order** for the true average, and keep your RTO rate safely below the **break-even RTO rate**.",
    ],
    formula:
      "COD Fee = (Selling Price × COD Fee %) + Flat COD Fee\n\nProfit per Delivered Order = Selling Price − Product Cost − Courier Charge − COD Fee − Ad Cost\n\nLoss per RTO Order = −(Courier Charge + Return Courier Cost + Ad Cost)\n\nExpected Profit per Dispatched Order = (1 − RTO Rate) × Delivered Profit + RTO Rate × RTO Loss\n\nBreak-Even RTO Rate = Delivered Profit ÷ (Delivered Profit − RTO Loss)",
    workedExample:
      "Example amounts — edit to your courier rate and costs. Selling price: PKR 2,500. Product cost: PKR 1,000. Courier charge: PKR 250. COD fee: 2% of PKR 2,500 = PKR 50. RTO rate: 20%. Return courier cost: PKR 250. Ad cost: PKR 300 per dispatched order.\n\nProfit per delivered order = 2,500 − 1,000 − 250 − 50 − 300 = PKR 900\nLoss per RTO order = −(250 + 250 + 300) = −PKR 800\nExpected profit per dispatched order = 80% × 900 + 20% × (−800) = 720 − 160 = PKR 560\nBreak-even RTO rate = 900 ÷ (900 − (−800)) = 900 ÷ 1,700 = 52.9%",
    faqs: [
      {
        q: "How do I calculate COD profit in Pakistan?",
        a: "Weight the two outcomes by your RTO rate: Expected Profit = (1 − RTO Rate) × Profit per Delivered Order + RTO Rate × Loss per RTO Order. Delivered profit is price minus product cost, courier charge, COD fee, and ad cost. An RTO order collects nothing and still costs the courier charge, return courier cost, and ad cost. Looking only at delivered orders overstates profit.",
      },
      {
        q: "What is RTO and why does it matter so much?",
        a: "RTO (return to origin) is a parcel that comes back because the customer refused it, was unreachable, or the address was wrong. You collect no payment, but the courier, return, and advertising costs are already spent. In the worked example each RTO loses PKR 800 while each delivery makes PKR 900, so the RTO rate decides whether the product is profitable at all.",
      },
      {
        q: "What RTO rate can I afford?",
        a: "Your break-even RTO rate: Delivered Profit ÷ (Delivered Profit − RTO Loss). In the example that is 52.9% — above it, expected profit turns negative. Aim to stay well below your break-even rate, because packaging, damaged returns, and fixed costs are not in this calculation. Confirm orders by call or WhatsApp before dispatch and verify addresses to keep RTO down.",
      },
      {
        q: "Does the product cost count on an RTO order?",
        a: "Not in this calculator: the returned product goes back into stock and can be resold, so only courier, return courier, and ad costs are lost. If your returned items often come back damaged or unsellable, add that expected loss to the return courier cost field so the RTO loss reflects it.",
      },
      {
        q: "Are the courier and COD fee defaults the real rates?",
        a: "No — every default on this page is an editable example, not a quote from any courier. Courier delivery charges, COD fees (% or flat), and return charges differ by courier, city, weight, and your negotiated rate. Edit each field to your courier rate from your own rate card before trusting the result.",
      },
      {
        q: "How should I work out ad cost per order for COD?",
        a: "Divide total ad spend by dispatched orders, not delivered orders. Ads are paid for every order placed, including the ones that later RTO, so dividing by delivered orders only hides part of the cost and flatters the result.",
      },
    ],
  },
};

export default config;
