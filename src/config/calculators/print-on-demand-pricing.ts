import type { CalculatorConfig } from "@/types/calculator";

const config: CalculatorConfig = {
  slug: "print-on-demand-pricing-calculator",
  title: "Print-on-Demand Pricing Calculator",
  shortTitle: "Print-on-Demand Pricing",
  description:
    "Calculate print-on-demand profit per unit and margin from base product and print cost, shipping, selling price, platform fees, and ad cost — plus the price needed for your target margin.",
  metaDescription:
    "Free print-on-demand pricing calculator. Enter base product + print cost, shipping, selling price, platform fee %, and ad cost to see profit per unit, margin, and target-margin price.",
  keywords: [
    "print on demand pricing calculator",
    "print on demand profit calculator",
    "pod pricing calculator",
    "print on demand margin calculator",
    "how to price print on demand products",
  ],
  icon: "👕",
  category: "ecommerce",
  relatedSlugs: ["dropshipping-profit", "shopify-profit", "profit-margin"],
  fields: [
    { name: "sellingPrice", label: "Selling Price", type: "currency", defaultValue: 30, min: 0, helpText: "Product price the customer pays, before shipping charged" },
    { name: "baseCost", label: "Base Product + Print Cost", type: "currency", defaultValue: 12, min: 0, helpText: "What your print provider charges for the blank product and printing" },
    { name: "shippingCost", label: "Shipping Cost (You Pay)", type: "currency", defaultValue: 5, min: 0, helpText: "Delivery cost charged by your print provider" },
    { name: "shippingCharged", label: "Shipping Charged to Customer", type: "currency", defaultValue: 5, min: 0, helpText: "Set to 0 if you offer free shipping and build it into the price" },
    { name: "platformFeePercent", label: "Platform Fee %", type: "percent", defaultValue: 10, min: 0, max: 100, helpText: "Example only — edit to your marketplace/platform fees and verify current fees. Applied to price + shipping charged" },
    { name: "adCostPerUnit", label: "Ad Cost per Unit Sold", type: "currency", defaultValue: 3, min: 0, helpText: "Total ad spend ÷ units sold; set to 0 for organic-only sales" },
    { name: "targetMarginPercent", label: "Target Margin %", type: "percent", defaultValue: 40, min: 0, max: 100, helpText: "Margin you want on the total charged (price + shipping charged)" },
  ],
  outputs: [
    { key: "profitPerUnit", label: "Profit per Unit", format: "currency", highlight: true },
    { key: "profitMargin", label: "Profit Margin %", format: "percent", highlight: true, description: "Profit ÷ total charged to customer" },
    { key: "priceForTargetMargin", label: "Price Needed for Target Margin", format: "currency", highlight: true },
    { key: "totalCharged", label: "Total Charged to Customer", format: "currency", description: "Selling price + shipping charged" },
    { key: "platformFeeAmount", label: "Platform Fees per Unit", format: "currency" },
    { key: "totalCostPerUnit", label: "Total Cost per Unit", format: "currency" },
  ],
  chartKeys: ["baseCost", "shippingCost", "platformFeeAmount", "adCostPerUnit", "profitPerUnit"],
  compute(v) {
    const platformFeePercent = Math.min(100, Math.max(0, v.platformFeePercent));
    const targetMarginPercent = Math.min(100, Math.max(0, v.targetMarginPercent));
    const totalCharged = v.sellingPrice + v.shippingCharged;
    // Many marketplaces charge their % on the full amount the buyer pays,
    // including shipping charged, so fees are calculated on totalCharged.
    const platformFeeAmount = (totalCharged * platformFeePercent) / 100;
    const totalCostPerUnit =
      v.baseCost + v.shippingCost + platformFeeAmount + v.adCostPerUnit;
    const profitPerUnit = totalCharged - totalCostPerUnit;
    const profitMargin = totalCharged > 0 ? (profitPerUnit / totalCharged) * 100 : 0;
    // Solve for total charged T where profit = target% of T:
    // T - T*fee% - fixedCosts = T*target%  =>  T = fixedCosts / (1 - fee% - target%)
    const fixedCosts = v.baseCost + v.shippingCost + v.adCostPerUnit;
    const denominator = 1 - platformFeePercent / 100 - targetMarginPercent / 100;
    const priceForTargetMargin =
      denominator > 0 ? fixedCosts / denominator - v.shippingCharged : 0;
    return {
      profitPerUnit,
      profitMargin,
      priceForTargetMargin,
      totalCharged,
      platformFeeAmount,
      totalCostPerUnit,
      baseCost: v.baseCost,
      shippingCost: v.shippingCost,
      adCostPerUnit: v.adCostPerUnit,
    };
  },
  seoContent: {
    intro:
      "Print-on-demand profit per unit is what the customer pays in total — selling price plus any shipping you charge — minus the base product and print cost, the shipping cost you pay, platform fees, and ad cost per unit. This calculator shows that profit and margin, and works backwards to the selling price you need for a target margin, so you can price a design before listing it instead of discovering thin margins after the first sales. The platform fee default is an editable example: verify current fees for your marketplace or platform and enter your own rate.",
    howToSteps: [
      "Enter your **selling price** and the **shipping charged to the customer** (0 if you offer free shipping).",
      "Enter the **base product + print cost** your print provider charges per unit.",
      "Enter the **shipping cost you pay** the provider for delivery.",
      "Set the **platform fee %** — the default is an example; edit it to your marketplace/platform fees and verify current fees. It is applied to price + shipping charged.",
      "Enter your **ad cost per unit sold** (ad spend ÷ units sold), or 0 for organic-only sales.",
      "Set your **target margin %** and compare your price with the **price needed for target margin**.",
    ],
    formula:
      "Total Charged = Selling Price + Shipping Charged\nPlatform Fees = Total Charged × Platform Fee %\n\nProfit per Unit = Total Charged − Base Product + Print Cost − Shipping Cost − Platform Fees − Ad Cost\nMargin % = Profit per Unit ÷ Total Charged × 100\n\nPrice for Target Margin = (Base Cost + Shipping Cost + Ad Cost) ÷ (1 − Fee % − Target Margin %) − Shipping Charged",
    workedExample:
      "Selling price: $30. Shipping charged: $5. Base product + print cost: $12. Shipping cost: $5. Platform fee: 10% (example). Ad cost: $3 per unit. Target margin: 40%.\n\nTotal charged = $30 + $5 = $35\nPlatform fees = $35 × 10% = $3.50\nProfit per unit = $35 − $12 − $5 − $3.50 − $3 = $11.50\nMargin = $11.50 ÷ $35 = 32.9%\nPrice for 40% margin = ($12 + $5 + $3) ÷ (1 − 10% − 40%) − $5 = $20 ÷ 0.50 − $5 = $35",
    faqs: [
      {
        q: "How do I price a print-on-demand product?",
        a: "Start from costs, not from a competitor's price. Add base product + print cost, shipping cost, and ad cost per unit, then divide by (1 − platform fee % − target margin %) to get the total you must charge; subtract any shipping you charge separately to get the product price. In the example, $20 of fixed costs at a 10% fee and 40% target margin needs a $35 product price with $5 shipping charged.",
      },
      {
        q: "What profit margin should I target for print on demand?",
        a: "It depends on how you get sales. Products sold with paid ads need enough margin to absorb ad cost per unit and returns, while organic marketplace sales can work at lower margins. Use the target margin field to test prices: if the price needed for your target looks uncompetitive, cut base cost (different blank or provider), reduce ad dependence, or accept a lower margin knowingly rather than by accident.",
      },
      {
        q: "Should I charge shipping separately or offer free shipping?",
        a: "The math is the same either way if the total charged is the same — what matters is total charged versus total cost. Set Shipping Charged to 0 and raise the selling price by the same amount to model free shipping. Note that platform fees here are calculated on price + shipping charged, as many marketplaces charge their percentage on the full amount the buyer pays; verify current fees and how your platform applies them.",
      },
      {
        q: "Why does the price for my target margin show 0?",
        a: "That happens when platform fee % plus target margin % reaches 100% or more: fees and margin would consume the entire amount charged, leaving nothing for product, print, shipping, and ads, so no price can reach that margin. Lower the target margin (or the fee rate, if it was entered wrongly) until the two add to less than 100%.",
      },
      {
        q: "What costs does this calculator leave out?",
        a: "Returns and reprints, sample orders, design tools or subscriptions, payment fixed fees per transaction, and taxes. Add a per-unit allowance for returns/reprints to the ad cost or base cost field if they are material for you, and treat the result as per-unit contribution before those overheads.",
      },
      {
        q: "How is print-on-demand pricing different from dropshipping pricing?",
        a: "In print on demand the base cost includes both the blank product and printing, and it is only incurred when an order is placed, like dropshipping. The pricing method is the same — total charged minus all per-unit costs — which is why our dropshipping profit calculator is a useful cross-check when you sell both models.",
      },
    ],
  },
};

export default config;
