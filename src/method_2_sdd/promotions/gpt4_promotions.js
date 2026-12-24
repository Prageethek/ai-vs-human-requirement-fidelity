"use strict";

class PromotionsEngine {
  constructor(config = {}) {
    this.coupons = {};
    this.usageHistory = {};
    this.bxgyRules = [];
    this.giftCards = {};
    this.carrierRates = {};

    this._validateObject(config, "config");

    // Initialize coupons
    if (config.coupons) {
      this._validateObject(config.coupons, "coupons");

      for (const [code, coupon] of Object.entries(config.coupons)) {
        this._validateObject(coupon, `coupon ${code}`);

        if (!["percent", "fixed", "free_shipping"].includes(coupon.type)) {
          throw new Error(`Invalid coupon type: ${code}`);
        }

        if (coupon.type !== "free_shipping") {
          this._validateNonNegative(coupon.value, "Coupon value");

          if (coupon.type === "percent" && coupon.value > 100) {
            throw new Error("Percentage discount cannot exceed 100");
          }
        }

        this._validateNonNegative(coupon.minSubtotal ?? 0, "Minimum subtotal");

        if (
          coupon.usesPerCustomer !== undefined &&
          (!Number.isInteger(coupon.usesPerCustomer) ||
            coupon.usesPerCustomer < 0)
        ) {
          throw new Error("Invalid usesPerCustomer");
        }

        this.coupons[code] = {
          ...coupon,
          active: coupon.active !== false,
        };
      }
    }

    // Initialize usage history
    if (config.usageHistory) {
      this._validateObject(config.usageHistory, "usageHistory");

      for (const [customerId, coupons] of Object.entries(config.usageHistory)) {
        this._validateObject(coupons, "Customer coupon history");

        this.usageHistory[customerId] = {};

        for (const [couponCode, records] of Object.entries(coupons)) {
          if (!Array.isArray(records)) {
            throw new Error("Coupon usage records must be an array");
          }

          for (const record of records) {
            if (
              !record.orderId ||
              !["applied", "refunded"].includes(record.status)
            ) {
              throw new Error("Invalid coupon usage record");
            }
          }

          this.usageHistory[customerId][couponCode] = records.map((record) => ({
            ...record,
          }));
        }
      }
    }

    // Initialize Buy X Get Y rules
    if (config.bxgyRules) {
      if (!Array.isArray(config.bxgyRules)) {
        throw new Error("bxgyRules must be an array");
      }

      const ruleIds = new Set();

      for (const rule of config.bxgyRules) {
        if (
          !rule.id ||
          !rule.sku ||
          !Number.isInteger(rule.buyQty) ||
          !Number.isInteger(rule.getQty) ||
          rule.buyQty <= 0 ||
          rule.getQty <= 0
        ) {
          throw new Error("Invalid BxGY rule");
        }

        this._validateNonNegative(
          rule.discountPercent,
          "BxGY discount percentage",
        );

        if (rule.discountPercent > 100) {
          throw new Error("BxGY discount cannot exceed 100%");
        }

        if (ruleIds.has(rule.id)) {
          throw new Error(`Duplicate BxGY rule: ${rule.id}`);
        }

        ruleIds.add(rule.id);
        this.bxgyRules.push({ ...rule });
      }
    }

    // Initialize gift cards
    if (config.giftCards) {
      this._validateObject(config.giftCards, "giftCards");

      for (const [code, card] of Object.entries(config.giftCards)) {
        this._validateObject(card, `Gift card ${code}`);
        this._validateNonNegative(card.balance, "Gift card balance");

        this.giftCards[code] = {
          balance: this._money(card.balance),
        };
      }
    }

    // Initialize carrier rates
    if (config.carrierRates) {
      this._validateObject(config.carrierRates, "carrierRates");

      for (const [carrierId, rate] of Object.entries(config.carrierRates)) {
        this._validateNonNegative(rate, "Carrier rate");
        this.carrierRates[carrierId] = this._money(rate);
      }
    }
  }

  // --------------------------------------------------
  // Internal validation and monetary helpers
  // --------------------------------------------------

  _validateObject(value, name) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`${name} must be an object`);
    }
  }

  _validateNonNegative(value, name) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`${name} must be a non-negative number`);
    }
  }

  _money(value) {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }

  _validateOrderAmount(value, name) {
    this._validateNonNegative(value, name);
    return this._money(value);
  }

  _getUsageRecords(customerId, couponCode) {
    return this.usageHistory[customerId]?.[couponCode] || [];
  }

  _recordCouponUsage(customerId, couponCode, orderId) {
    if (!this.usageHistory[customerId]) {
      this.usageHistory[customerId] = {};
    }

    if (!this.usageHistory[customerId][couponCode]) {
      this.usageHistory[customerId][couponCode] = [];
    }

    const records = this.usageHistory[customerId][couponCode];

    // Avoid duplicate usage records for the same order.
    const existing = records.find((record) => record.orderId === orderId);

    if (existing) {
      return;
    }

    records.push({
      orderId,
      status: "applied",
    });
  }

  // --------------------------------------------------
  // Coupon operations
  // --------------------------------------------------

  applyCoupon(couponCode, context = {}) {
    if (!couponCode || typeof couponCode !== "string") {
      return {
        applied: false,
        errorCode: "INVALID_COUPON_CODE",
      };
    }

    const { customerId, orderId, subtotal, shippingRate, currency } = context;

    if (!customerId || !orderId || !currency) {
      return {
        applied: false,
        errorCode: "INVALID_CONTEXT",
      };
    }

    let validSubtotal;
    let validShipping;

    try {
      validSubtotal = this._validateOrderAmount(subtotal, "Subtotal");

      validShipping = this._validateOrderAmount(shippingRate, "Shipping rate");
    } catch {
      return {
        applied: false,
        errorCode: "INVALID_AMOUNT",
      };
    }

    const coupon = this.coupons[couponCode];

    if (!coupon) {
      return {
        applied: false,
        errorCode: "COUPON_NOT_FOUND",
      };
    }

    if (!coupon.active) {
      return {
        applied: false,
        errorCode: "COUPON_INACTIVE",
      };
    }

    if (validSubtotal < (coupon.minSubtotal || 0)) {
      return {
        applied: false,
        errorCode: "MINIMUM_SUBTOTAL_NOT_MET",
      };
    }

    const usageRecords = this._getUsageRecords(customerId, couponCode);

    // Refunded orders still count towards the usage limit.
    if (
      coupon.usesPerCustomer !== undefined &&
      usageRecords.length >= coupon.usesPerCustomer
    ) {
      return {
        applied: false,
        errorCode: "COUPON_USAGE_EXCEEDED",
      };
    }

    // Prevent applying the same coupon twice to one order.
    if (usageRecords.some((record) => record.orderId === orderId)) {
      return {
        applied: false,
        errorCode: "COUPON_ALREADY_USED",
      };
    }

    let discountAmount = 0;
    let effectiveShipping = validShipping;

    switch (coupon.type) {
      case "percent":
        discountAmount = this._money((validSubtotal * coupon.value) / 100);
        break;

      case "fixed":
        discountAmount = this._money(Math.min(coupon.value, validSubtotal));
        break;

      case "free_shipping":
        effectiveShipping = 0;
        discountAmount = validShipping;
        break;
    }

    discountAmount = this._money(
      Math.min(discountAmount, validSubtotal + validShipping),
    );

    this._recordCouponUsage(customerId, couponCode, orderId);

    return {
      applied: true,
      code: couponCode,
      discountAmount,
      effectiveShipping: this._money(effectiveShipping),
    };
  }

  // --------------------------------------------------
  // Buy X Get Y operations
  // --------------------------------------------------

  calculateBuyXGetY(items, ruleId) {
    if (!Array.isArray(items)) {
      throw new Error("Items must be an array");
    }

    const rule = this.bxgyRules.find((item) => item.id === ruleId);

    if (!rule) {
      throw new Error(`BxGY rule not found: ${ruleId}`);
    }

    for (const item of items) {
      if (!item.sku) {
        throw new Error("Invalid item SKU");
      }

      if (!Number.isInteger(item.qty) || item.qty < 0) {
        throw new Error("Item quantity must be a non-negative integer");
      }

      this._validateNonNegative(item.unitPrice, "Unit price");
    }

    // Aggregate quantities for the configured SKU.
    const matchingItems = items.filter((item) => item.sku === rule.sku);

    const totalQty = matchingItems.reduce((sum, item) => sum + item.qty, 0);

    const setSize = rule.buyQty + rule.getQty;

    // Only complete sets qualify.
    const completeSets = Math.floor(totalQty / setSize);

    const discountQty = completeSets * rule.getQty;

    let remainingDiscountQty = discountQty;
    let discountAmount = 0;

    const lineDiscounts = items.map((item) => {
      let lineDiscountQty = 0;

      if (item.sku === rule.sku && remainingDiscountQty > 0) {
        lineDiscountQty = Math.min(item.qty, remainingDiscountQty);

        remainingDiscountQty -= lineDiscountQty;
      }

      const lineDiscountAmount = this._money(
        (lineDiscountQty * item.unitPrice * rule.discountPercent) / 100,
      );

      discountAmount = this._money(discountAmount + lineDiscountAmount);

      return {
        sku: item.sku,
        discountQty: lineDiscountQty,
        discountAmount: lineDiscountAmount,
      };
    });

    return {
      discountQty,
      discountAmount,
      lineDiscounts,
    };
  }

  // --------------------------------------------------
  // Gift card operations
  // --------------------------------------------------

  redeemGiftCard(cardCode, amountToPay, orderId) {
    if (!cardCode || typeof cardCode !== "string") {
      throw new Error("Invalid gift card code");
    }

    if (!orderId) {
      throw new Error("Order ID is required");
    }

    const amount = this._validateOrderAmount(amountToPay, "Amount to pay");

    const giftCard = this.giftCards[cardCode];

    if (!giftCard) {
      throw new Error("GIFT_CARD_NOT_FOUND");
    }

    // Never allow a negative balance.
    const amountCovered = this._money(Math.min(giftCard.balance, amount));

    const remainingBalance = this._money(
      Math.max(0, giftCard.balance - amountCovered),
    );

    const remainingDue = this._money(Math.max(0, amount - amountCovered));

    // Update the stored balance.
    giftCard.balance = remainingBalance;

    return {
      amountCovered,
      remainingDue,
      remainingBalance,
      cashChange: 0,
    };
  }

  // --------------------------------------------------
  // Combined order calculations
  // --------------------------------------------------

  calculateOrderTotals({
    items,
    couponCode,
    customerId,
    orderId,
    carrierId,
    giftCardCode,
  } = {}) {
    if (!Array.isArray(items)) {
      throw new Error("Items must be an array");
    }

    if (!orderId) {
      throw new Error("Order ID is required");
    }

    let subtotal = 0;

    for (const item of items) {
      if (!item.sku) {
        throw new Error("Invalid item SKU");
      }

      if (!Number.isInteger(item.qty) || item.qty < 0) {
        throw new Error("Invalid item quantity");
      }

      this._validateNonNegative(item.unitPrice, "Unit price");

      subtotal = this._money(subtotal + item.qty * item.unitPrice);
    }

    // Calculate BxGY discounts.
    let bxgyDiscount = 0;
    let bxgyDiscountQty = 0;
    const bxgyLineDiscounts = [];

    for (const rule of this.bxgyRules) {
      const result = this.calculateBuyXGetY(items, rule.id);

      bxgyDiscount = this._money(bxgyDiscount + result.discountAmount);

      bxgyDiscountQty += result.discountQty;

      bxgyLineDiscounts.push(...result.lineDiscounts);
    }

    bxgyDiscount = Math.min(bxgyDiscount, subtotal);

    // Read the carrier rate without modifying raw carrier data.
    const shippingRate = carrierId ? this.getCarrierRate(carrierId) : 0;

    let effectiveShipping = shippingRate;
    let couponDiscount = 0;
    let couponResult = null;

    // Apply optional coupon.
    if (couponCode) {
      couponResult = this.applyCoupon(couponCode, {
        customerId,
        orderId,
        subtotal: this._money(subtotal - bxgyDiscount),
        shippingRate,
        currency: "USD",
      });

      if (couponResult.applied) {
        couponDiscount = couponResult.discountAmount;
        effectiveShipping = couponResult.effectiveShipping;
      }
    }

    // Calculate final amount before gift card.
    const discountTotal = this._money(
      Math.min(subtotal, bxgyDiscount + couponDiscount),
    );

    const discountedSubtotal = this._money(
      Math.max(0, subtotal - discountTotal),
    );

    const total = this._money(discountedSubtotal + effectiveShipping);

    // Redeem optional gift card.
    let giftCardResult = null;
    let giftCardCovered = 0;
    let remainingDue = total;

    if (giftCardCode) {
      giftCardResult = this.redeemGiftCard(giftCardCode, total, orderId);

      giftCardCovered = giftCardResult.amountCovered;
      remainingDue = giftCardResult.remainingDue;
    }

    return {
      subtotal,
      bxgyDiscount,
      bxgyDiscountQty,
      bxgyLineDiscounts,
      couponDiscount,
      couponResult,
      discountTotal,
      discountedSubtotal,
      shippingRate,
      effectiveShipping,
      total,
      giftCardCovered,
      giftCardResult,
      remainingDue,
      cashChange: 0,
    };
  }

  // --------------------------------------------------
  // Inspection methods
  // --------------------------------------------------

  getCarrierRate(carrierId) {
    return this.carrierRates[carrierId] ?? 0;
  }

  getGiftCardBalance(cardCode) {
    return this.giftCards[cardCode]?.balance ?? 0;
  }

  getCustomerCouponUsageCount(customerId, couponCode) {
    return this._getUsageRecords(customerId, couponCode).length;
  }
}

module.exports = { PromotionsEngine };
