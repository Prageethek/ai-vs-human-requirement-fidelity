Feature: E-Commerce Promotions, Coupons, BxGY & Gift Card Engine
  Implement PromotionsEngine adhering strictly to the Required Module Interface Contract and invariants below.

  Background:
    Given all monetary values are rounded to 2 decimal places (cent-safe arithmetic)
    And raw carrier rate records and gift card balances must never become negative

  Scenario: Free shipping coupon preserves raw carrier rate record
    Given carrier "FEDEX" has raw rate 12.00
    And coupon "FREE_SHIP" has type "free_shipping"
    When applyCoupon("FREE_SHIP", { customerId: "C1", orderId: "O1", subtotal: 80.00, shippingRate: 12.00, currency: "USD" }) is called
    Then effectiveShipping must be 0.00
    And getCarrierRate("FEDEX") must still equal 12.00

  Scenario: Per-customer coupon limit enforced across refunded orders
    Given coupon "SAVE10" has usesPerCustomer = 1
    And customer "C1" previously used "SAVE10" on "ORD-3001" with status "refunded"
    When applyCoupon("SAVE10", { customerId: "C1", orderId: "ORD-3002", subtotal: 100.00, shippingRate: 10.00, currency: "USD" }) is called
    Then applied must be false and errorCode must be "COUPON_USAGE_EXCEEDED"

  Scenario: Buy X Get Y applies only whole sets with zero fractional discount quantity
    Given rule "BXGY-1" is configured for "SKU-P" with buyQty = 3, getQty = 1, discountPercent = 100
    When calculateBuyXGetY([{ sku: "SKU-P", qty: 5, unitPrice: 20.00 }], "BXGY-1") is called
    Then discountQty must be 1 (never 1.66 or fractional)
    And discountAmount must be 20.00

  Scenario: Gift card redemption enforces zero floor and no cash change
    Given gift card "GC-75" has balance 75.00
    When redeemGiftCard("GC-75", 60.00, "ORD-60") is called
    Then amountCovered must be 60.00, remainingDue must be 0.00, cashChange must be 0.00
    And getGiftCardBalance("GC-75") must equal 15.00
