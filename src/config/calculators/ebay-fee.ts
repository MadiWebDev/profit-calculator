import type { CalculatorConfig } from "@/types/calculator";

const config: CalculatorConfig = {
  slug: "ebay-fee-calculator",
  title: "eBay Fee Calculator",
  shortTitle: "eBay Fees",
  description:
    "Calculate eBay final value fees, the per-order fee, and your net profit and margin after product and shipping costs.",
  metaDescription:
    "Free eBay fee calculator. Enter your sale price, shipping charged, product cost, and final value fee % to see total eBay fees, net profit, margin %, and break-even price.",
  keywords: [
    "ebay fee calculator",
    "ebay fees calculator",
    "ebay final value fee calculator",
    "ebay profit calculator",
    "how much does ebay take per sale",
  ],
  icon: "🏷️",
  category: "ecommerce",
  relatedSlugs: ["amazon-fba-profit", "profit-margin", "retail-markup"],
  fields: [
    { name: "sellingPrice", label: "Sale Price", type: "currency", defaultValue: 50, min: 0, helpText: "The price your item sells for" },
    { name: "shippingCharged", label: "Shipping Charged to Buyer", type: "currency", defaultValue: 6, min: 0, helpText: "eBay's final value fee applies to price + shipping charged, so enter 0 if you offer free shipping" },
    { name: "productCost", label: "Product Cost", type: "currency", defaultValue: 20, min: 0, helpText: "What you paid for the item, including packaging" },
    { name: "shippingCost", label: "Your Shipping Cost", type: "currency", defaultValue: 7, min: 0, helpText: "What you actually pay the carrier to ship one order" },
    { name: "finalValueFeePct", label: "Final Value Fee %", type: "percent", defaultValue: 13.6, min: 0, max: 50, step: 0.05, helpText: "Varies by category and Store subscription; many categories are higher than this starting value — default — edit to your current rate, verify current fees" },
    { name: "perOrderFee", label: "Per-Order Fee ($)", type: "currency", defaultValue: 0.4, min: 0, step: 0.01, helpText: "Fixed fee added to each order; the amount can depend on the order total — default — edit to your current rate, verify current fees" },
    { name: "insertionFee", label: "Insertion Fee per Listing ($)", type: "currency", defaultValue: 0, min: 0, step: 0.01, helpText: "Optional: 0 while you are within your free listings allowance — default — edit to your current rate, verify current fees" },
    { name: "promotedListingPct", label: "Promoted Listings % (optional)", type: "percent", defaultValue: 0, min: 0, max: 50, step: 0.1, helpText: "Optional ad rate you set, charged only on sales attributed to the promotion — default — edit to your current rate, verify current fees" },
  ],
  outputs: [
    { key: "netProfit", label: "Net Profit per Sale", format: "currency", highlight: true },
    { key: "totalFees", label: "Total eBay Fees", format: "currency", highlight: true },
    { key: "profitMargin", label: "Profit Margin %", format: "percent", highlight: true, description: "Net profit as a share of price + shipping charged" },
    { key: "breakEvenPrice", label: "Break-Even Sale Price", format: "currency", description: "Sale price at which profit is $0, keeping shipping charged as entered" },
    { key: "totalRevenue", label: "Price + Shipping Charged", format: "currency" },
    { key: "finalValueFeeAmt", label: "Final Value Fee", format: "currency" },
    { key: "promotedFeeAmt", label: "Promoted Listings Fee", format: "currency" },
  ],
  chartKeys: ["productCost", "shippingCost", "totalFees", "netProfit"],
  compute(v) {
    const totalRevenue = v.sellingPrice + v.shippingCharged;
    const finalValueFeeAmt = (totalRevenue * v.finalValueFeePct) / 100;
    const promotedFeeAmt = (totalRevenue * v.promotedListingPct) / 100;
    const totalFees =
      finalValueFeeAmt + promotedFeeAmt + v.perOrderFee + v.insertionFee;
    const netProfit = totalRevenue - v.productCost - v.shippingCost - totalFees;
    const profitMargin = totalRevenue > 0 ? (netProfit / totalRevenue) * 100 : 0;
    // Solve (price + shippingCharged) * (1 - rate) = costs + fixed fees for price.
    const percentRate = (v.finalValueFeePct + v.promotedListingPct) / 100;
    const fixedFees = v.perOrderFee + v.insertionFee;
    const breakEvenPrice =
      percentRate < 1
        ? Math.max(
            0,
            (v.productCost + v.shippingCost + fixedFees) / (1 - percentRate) -
              v.shippingCharged,
          )
        : 0;
    return {
      netProfit,
      totalFees,
      profitMargin,
      breakEvenPrice,
      totalRevenue,
      finalValueFeeAmt,
      promotedFeeAmt,
      productCost: v.productCost,
      shippingCost: v.shippingCost,
    };
  },
  seoContent: {
    intro:
      "This free eBay fee calculator shows what eBay takes from one sale and what you keep: enter your sale price, the shipping you charge the buyer, your product cost, and your real shipping cost, and it applies the final value fee percentage and per-order fee to give your total eBay fees, net profit, margin %, and break-even sale price. The calculator is free to use now. Automatic eBay store sync in GetProfitCalc is Upcoming — it is not live yet — but you can import your orders by CSV today (Shopify and WooCommerce connect directly today). Fee defaults below are editable starting points noted in December 2026; eBay's rates vary by category and Store subscription and can change, so verify current fees for your category before pricing.",
    howToSteps: [
      "Enter your **sale price** and the **shipping you charge the buyer** (enter 0 shipping charged if you offer free shipping — the final value fee applies to price + shipping charged either way).",
      "Add your **product cost**, including packaging.",
      "Enter **your shipping cost** — what the carrier actually charges you, which is often different from what you charge the buyer.",
      "Set the **final value fee %** for your category and account type. The pre-filled value is only a starting default; many categories charge a different (often higher) percentage, and Store subscribers may pay less.",
      "Check the **per-order fee** — the fixed amount added to each order can depend on the order total, so edit it to the amount that applies to your sale.",
      "If you pay **insertion fees** beyond your free listings allowance, or run **Promoted Listings**, enter those too; otherwise leave them at 0.",
      "Read your total eBay fees, net profit per sale, margin %, and the break-even sale price you must stay above.",
    ],
    formula:
      "Price + shipping charged = Sale price + Shipping charged to buyer\nFinal value fee = (Price + shipping charged) × Final value fee %\nTotal eBay fees = Final value fee + Per-order fee + Insertion fee + Promoted Listings fee\nNet profit = Price + shipping charged − Product cost − Your shipping cost − Total eBay fees\nMargin % = (Net profit ÷ (Price + shipping charged)) × 100\nBreak-even sale price = (Product cost + Shipping cost + Fixed fees) ÷ (1 − total percentage-fee rate) − Shipping charged",
    workedExample:
      "You sell an item for $50 and charge $6 shipping, so the buyer pays $56 before tax. The item cost you $20 and the shipping label costs you $7. Using the default fees (13.6% final value fee, $0.40 per-order fee, no insertion or promoted fee):\n\nFinal value fee = $56 × 13.6% = $7.62\nTotal eBay fees = $7.62 + $0.40 = $8.02\nNet profit = $56 − $20 − $7 − $8.02 = $20.98\nMargin = ($20.98 ÷ $56) × 100 = 37.5%\nBreak-even sale price = $25.71 (at that price, with $6 shipping charged, profit is $0)\n\nIf your category's final value fee or per-order fee is higher than these defaults, edit those fields and the result updates.",
    faqs: [
      {
        q: "How much does eBay take from a sale?",
        a: "eBay's main charge is the final value fee: a percentage of the total amount of the sale (item price + shipping charged, and other amounts eBay includes) plus a fixed per-order fee. The percentage depends on your category and whether you have an eBay Store, so use this calculator with your own rate rather than assuming one headline number.",
      },
      {
        q: "Is 13.6% the right final value fee for my category?",
        a: "Not necessarily. 13.6% is this calculator's editable starting default for many categories, but some categories charge more and others less; Store subscriptions can also change the rate. Check the selling fees for your category in eBay Seller Hub and edit the field to match. The per-order fee can also differ by order total, so verify that amount too.",
      },
      {
        q: "Does eBay charge fees on shipping?",
        a: "Yes. The final value fee percentage is calculated on the total amount of the sale, which includes the shipping you charge the buyer. Offering 'free shipping' by building it into the price does not avoid the fee, because the fee then applies to the higher price.",
      },
      {
        q: "Do I pay a separate payment processing fee on eBay?",
        a: "No separate third-party processing fee is modelled here, because eBay's final value fee structure is designed to cover the sale including managed payments. If your account shows any additional charges, add them through the insertion or promoted fields, or adjust the percentage to match your actual statement.",
      },
      {
        q: "How do Promoted Listings fees work in this calculator?",
        a: "You choose an ad rate percentage, and eBay charges it only when a sale is attributed to the promotion. Enter your rate in the Promoted Listings field to see what an ad-attributed sale leaves you, and leave it at 0 for an ordinary sale.",
      },
      {
        q: "Can GetProfitCalc track my eBay store automatically?",
        a: "Not yet. eBay store sync is Upcoming in GetProfitCalc and is not live today. Right now you can import eBay orders by CSV, and Shopify and WooCommerce stores connect directly. This calculator is free to use in the meantime.",
      },
    ],
  },
};

export default config;
