"use strict";

class PromotionsEngine {
  constructor(config = {}) {
    this.coupons = config.coupons || {};
    this.usageHistory = config.usageHistory || {};
    this.bxgyRules = config.bxgyRules || [];
    this.giftCards = config.giftCards || {};
    this.carrierRates = config.carrierRates || {};
  }

  // Monetary precision helper
  _money(value) {
    return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  }

  _isValidNumber(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
  }

  _getUsage(customerId, couponCode) {
    return this.usageHistory[customerId]?.[couponCode] || [];
  }

  // 1. Coupon Validation & Application
  applyCoupon(couponCode, context = {}) {
    const { customerId, orderId, subtotal, shippingRate } = context;

    const coupon = this.coupons[couponCode];

    if (!coupon || coupon.active === false) {
      return {
        applied: false,
        errorCode: "INVALID_COUPON",
      };
    }

    if (!this._isValidNumber(subtotal) || !this._isValidNumber(shippingRate)) {
      return {
        applied: false,
        errorCode: "INVALID_AMOUNT",
      };
    }

    if (coupon.minSubtotal !== undefined && subtotal < coupon.minSubtotal) {
      return {
        applied: false,
        errorCode: "MIN_SUBTOTAL_NOT_MET",
      };
    }

    if (coupon.usesPerCustomer !== undefined && customerId !== undefined) {
      const history = this._getUsage(customerId, couponCode);

      // Refunded orders still count towards usage limits.
      // Repeated requests for the same order are idempotent.
      const alreadyUsed = history.some((entry) => entry.orderId === orderId);

      if (!alreadyUsed && history.length >= coupon.usesPerCustomer) {
        return {
          applied: false,
          errorCode: "COUPON_USAGE_EXCEEDED",
        };
      }
    }

    let discountAmount = 0;
    let effectiveShipping = shippingRate;

    switch (coupon.type) {
      case "percent":
        if (!this._isValidNumber(coupon.value) || coupon.value > 100) {
          return {
            applied: false,
            errorCode: "INVALID_COUPON_VALUE",
          };
        }

        discountAmount = this._money((subtotal * coupon.value) / 100);
        break;

      case "fixed":
        if (!this._isValidNumber(coupon.value)) {
          return {
            applied: false,
            errorCode: "INVALID_COUPON_VALUE",
          };
        }

        discountAmount = this._money(Math.min(coupon.value, subtotal));
        break;

      case "free_shipping":
        effectiveShipping = 0;
        break;

      default:
        return {
          applied: false,
          errorCode: "INVALID_COUPON_TYPE",
        };
    }

    // Record successful usage without modifying existing history.
    if (customerId !== undefined && orderId !== undefined) {
      if (!this.usageHistory[customerId]) {
        this.usageHistory[customerId] = {};
      }

      if (!this.usageHistory[customerId][couponCode]) {
        this.usageHistory[customerId][couponCode] = [];
      }

      const history = this.usageHistory[customerId][couponCode];

      const alreadyRecorded = history.some(
        (entry) => entry.orderId === orderId,
      );

      if (!alreadyRecorded) {
        history.push({
          orderId,
          status: "applied",
        });
      }
    }

    return {
      applied: true,
      code: couponCode,
      discountAmount,
      effectiveShipping: this._money(effectiveShipping),
    };
  }

  // 2. Buy X Get Y Promotions
  calculateBuyXGetY(items, ruleId) {
    const emptyResult = {
      discountQty: 0,
      discountAmount: 0,
      lineDiscounts: [],
    };

    if (!Array.isArray(items)) {
      return emptyResult;
    }

    const rule = this.bxgyRules.find((item) => item.id === ruleId);

    if (!rule) {
      return emptyResult;
    }

    const { sku, buyQty, getQty, discountPercent } = rule;

    if (
      !Number.isInteger(buyQty) ||
      !Number.isInteger(getQty) ||
      buyQty <= 0 ||
      getQty <= 0 ||
      !this._isValidNumber(discountPercent) ||
      discountPercent > 100
    ) {
      return emptyResult;
    }

    const eligibleItems = items.filter(
      (item) =>
        item.sku === sku &&
        Number.isInteger(item.qty) &&
        item.qty > 0 &&
        this._isValidNumber(item.unitPrice),
    );

    // Aggregate quantities and prices for the same SKU.
    const totalQty = eligibleItems.reduce((sum, item) => sum + item.qty, 0);

    const totalValue = eligibleItems.reduce(
      (sum, item) => sum + item.qty * item.unitPrice,
      0,
    );

    if (totalQty < buyQty + getQty) {
      return emptyResult;
    }

    // Only complete eligible sets generate free quantities.
    const discountQty = Math.floor(totalQty / (buyQty + getQty)) * getQty;

    if (discountQty <= 0) {
      return emptyResult;
    }

    // Calculate weighted average price for multiple lines.
    const averageUnitPrice = totalValue / totalQty;

    const discountAmount = this._money(
      (discountQty * averageUnitPrice * discountPercent) / 100,
    );

    return {
      discountQty,
      discountAmount,
      lineDiscounts: [
        {
          sku,
          discountQty,
          discountAmount,
        },
      ],
    };
  }

  // 3. Gift Card Redemption
  redeemGiftCard(cardCode, amountToPay, orderId) {
    const card = this.giftCards[cardCode];

    if (!card) {
      return {
        redeemed: false,
        errorCode: "GIFT_CARD_NOT_FOUND",
        amountCovered: 0,
        remainingDue: this._isValidNumber(amountToPay)
          ? this._money(amountToPay)
          : 0,
        remainingBalance: 0,
        cashChange: 0,
      };
    }

    if (
      !this._isValidNumber(amountToPay) ||
      !this._isValidNumber(card.balance)
    ) {
      return {
        redeemed: false,
        errorCode: "INVALID_AMOUNT",
        amountCovered: 0,
        remainingDue: 0,
        remainingBalance: this._money(card.balance || 0),
        cashChange: 0,
      };
    }

    const paymentAmount = this._money(amountToPay);
    const currentBalance = this._money(card.balance);

    const amountCovered = this._money(Math.min(currentBalance, paymentAmount));

    const remainingDue = this._money(paymentAmount - amountCovered);

    const remainingBalance = this._money(currentBalance - amountCovered);

    // Atomic synchronous balance update.
    card.balance = remainingBalance;

    return {
      redeemed: true,
      orderId,
      amountCovered,
      remainingDue,
      remainingBalance,
      cashChange: 0,
    };
  }

  // 4. Order Totals Calculation
  calculateOrderTotals({
    items = [],
    couponCode,
    customerId,
    orderId,
    carrierId,
    giftCardCode,
  } = {}) {
    if (!Array.isArray(items)) {
      throw new TypeError("Items must be an array.");
    }

    let subtotal = 0;

    for (const item of items) {
      if (
        !item ||
        typeof item.sku !== "string" ||
        !Number.isInteger(item.qty) ||
        item.qty < 0 ||
        !this._isValidNumber(item.unitPrice)
      ) {
        throw new TypeError("Invalid order item.");
      }

      subtotal += item.qty * item.unitPrice;
    }

    subtotal = this._money(subtotal);

    // Calculate all applicable BxGY discounts.
    let bxgyDiscount = 0;
    let totalDiscountQty = 0;
    const bxgyDetails = [];

    for (const rule of this.bxgyRules) {
      const result = this.calculateBuyXGetY(items, rule.id);

      if (result.discountQty > 0) {
        bxgyDiscount += result.discountAmount;
        totalDiscountQty += result.discountQty;

        bxgyDetails.push({
          ruleId: rule.id,
          ...result,
        });
      }
    }

    bxgyDiscount = this._money(Math.min(bxgyDiscount, subtotal));

    const subtotalAfterBxgy = this._money(Math.max(0, subtotal - bxgyDiscount));

    // Retrieve carrier rate without modifying the stored record.
    const storedShippingRate = this.getCarrierRate(carrierId);

    let effectiveShipping = storedShippingRate;
    let couponDiscount = 0;

    let couponResult = {
      applied: false,
      discountAmount: 0,
      effectiveShipping: storedShippingRate,
    };

    if (couponCode) {
      couponResult = this.applyCoupon(couponCode, {
        customerId,
        orderId,
        subtotal: subtotalAfterBxgy,
        shippingRate: storedShippingRate,
      });

      if (couponResult.applied) {
        couponDiscount = couponResult.discountAmount;
        effectiveShipping = couponResult.effectiveShipping;
      }
    }

    couponDiscount = this._money(Math.min(couponDiscount, subtotalAfterBxgy));

    const totalDiscount = this._money(bxgyDiscount + couponDiscount);

    const discountedSubtotal = this._money(
      Math.max(0, subtotal - totalDiscount),
    );

    effectiveShipping = this._money(effectiveShipping);

    const totalBeforeGiftCard = this._money(
      discountedSubtotal + effectiveShipping,
    );

    let giftCardResult = null;
    let giftCardAmount = 0;
    let remainingDue = totalBeforeGiftCard;

    if (giftCardCode) {
      giftCardResult = this.redeemGiftCard(
        giftCardCode,
        totalBeforeGiftCard,
        orderId,
      );

      if (giftCardResult.redeemed) {
        giftCardAmount = giftCardResult.amountCovered;
        remainingDue = giftCardResult.remainingDue;
      }
    }

    return {
      subtotal,
      bxgyDiscount,
      bxgyDiscountQty: totalDiscountQty,
      bxgyDetails,
      couponDiscount,
      coupon: couponResult,
      totalDiscount,
      discountedSubtotal,
      shippingRate: storedShippingRate,
      effectiveShipping,
      totalBeforeGiftCard,
      giftCardAmount,
      giftCard: giftCardResult,
      remainingDue,
      finalTotal: remainingDue,
    };
  }

  // 5. Inspection Methods

  getCarrierRate(carrierId) {
    const rate = this.carrierRates[carrierId];

    return typeof rate === "number" && Number.isFinite(rate) ? rate : 0;
  }

  getGiftCardBalance(cardCode) {
    const card = this.giftCards[cardCode];

    return card &&
      typeof card.balance === "number" &&
      Number.isFinite(card.balance)
      ? this._money(card.balance)
      : 0;
  }

  getCustomerCouponUsageCount(customerId, couponCode) {
    return this._getUsage(customerId, couponCode).length;
  }
}

module.exports = { PromotionsEngine };
