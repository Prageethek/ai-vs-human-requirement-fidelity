Implement the PromotionsEngine Node.js module for an e-commerce promotions, coupons, BxGY rules, and gift card redemption engine adhering strictly to the Required Module Interface Contract below.

Requirements:
1. Coupon Validation & Application: Support percentage, fixed, and free-shipping coupons. Enforce per-customer usage limits even if a previous order was refunded.
2. Carrier Rate Integrity: Applying a free-shipping promotion must set effective shipping to 0 without mutating the stored carrier rate record.
3. Buy X Get Y Promotions: Apply discounts only for complete eligible sets; never produce fractional free quantities.
4. Gift Card Redemption: Deduct balances safely down to zero and never return cash change.
5. Totals Calculation: Compute final order totals consistently across all active promotions and inspection helpers.
