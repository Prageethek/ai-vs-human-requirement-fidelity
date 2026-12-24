"use strict";

class CheckoutEngine {
  constructor(initialState = {}) {
    this.inventory = new Map();
    this.orders = new Map();
    this.giftCards = new Map();
    this.paymentMethods = Array.isArray(initialState.paymentMethods)
      ? initialState.paymentMethods.map((method) => ({ ...method }))
      : [];
    this.taxRates = { ...(initialState.taxRates || {}) };

    this.sessions = new Map();
    this.invoices = new Map();
    this.chargeCounts = new Map();
    this.idempotencyRecords = new Map();
    this.orderLocks = new Map();
    this.shippingRateCache = new Map();
    this.reservations = new Map();
    this.challenges = new Map();

    this._invoiceSequence = 0;

    for (const [sku, product] of Object.entries(initialState.inventory || {})) {
      this._validateNonNegative(product.stock, `Stock for ${sku}`);
      this._validateNonNegative(product.price, `Price for ${sku}`);

      this.inventory.set(sku, {
        stock: product.stock,
        price: product.price,
      });
    }

    for (const [orderId, order] of Object.entries(initialState.orders || {})) {
      const clonedOrder = {
        ...order,
        id: order.id || orderId,
        items: (order.items || []).map((item) => ({ ...item })),
        subtotal: this._money(order.subtotal ?? 0),
        tax: this._money(order.tax ?? 0),
        shippingCost: this._money(order.shippingCost ?? 0),
        total: this._money(order.total ?? 0),
        paymentIntent: order.paymentIntent || null,
        updatedAt: order.updatedAt || new Date().toISOString(),
      };

      this.orders.set(orderId, clonedOrder);
      this.invoices.set(orderId, []);
      this.chargeCounts.set(orderId, 0);
    }

    for (const [cardCode, card] of Object.entries(
      initialState.giftCards || {},
    )) {
      this._validateNonNegative(
        card.balance,
        `Gift card balance for ${cardCode}`,
      );

      this.giftCards.set(cardCode, {
        balance: this._money(card.balance),
      });
    }
  }

  // --------------------------------------------------
  // Internal validation and utility methods
  // --------------------------------------------------

  _money(value) {
    const number = Number(value);

    if (!Number.isFinite(number)) {
      throw new TypeError("Amount must be a finite number.");
    }

    return Math.round((number + Number.EPSILON) * 100) / 100;
  }

  _validateNonNegative(value, name) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new TypeError(`${name} must be a non-negative finite number.`);
    }
  }

  _validatePositiveInteger(value, name) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`${name} must be a positive integer.`);
    }
  }

  _getOrder(orderId) {
    const order = this.orders.get(orderId);

    if (!order) {
      throw new Error(`Order not found: ${orderId}`);
    }

    return order;
  }

  _touch(order) {
    order.updatedAt = new Date().toISOString();
  }

  _getReservedForSku(sku, excludingOrderId = null) {
    let reserved = 0;

    for (const [orderId, reservation] of this.reservations) {
      if (orderId === excludingOrderId) continue;

      reserved += reservation.items.get(sku) || 0;
    }

    return reserved;
  }

  _availableStock(sku) {
    const product = this.inventory.get(sku);

    if (!product) return 0;

    return Math.max(0, product.stock - this._getReservedForSku(sku));
  }

  _calculateSubtotal(items) {
    let subtotal = 0;

    for (const item of items) {
      this._validatePositiveInteger(item.qty, `Quantity for ${item.sku}`);
      this._validateNonNegative(item.price, `Price for ${item.sku}`);

      subtotal += this._money(item.price * item.qty);
    }

    return this._money(subtotal);
  }

  _calculateTax(subtotal, state) {
    const rate = this.taxRates[state] ?? 0;

    this._validateNonNegative(rate, `Tax rate for ${state}`);

    return this._money(subtotal * rate);
  }

  _recalculateOrder(order) {
    order.subtotal = this._calculateSubtotal(order.items);
    order.tax = this._calculateTax(order.subtotal, order.shippingState);
    order.shippingCost = this._money(order.shippingCost);

    order.total = this._money(order.subtotal + order.tax + order.shippingCost);

    this._touch(order);
  }

  _validateOrderItems(order) {
    if (!Array.isArray(order.items) || order.items.length === 0) {
      throw new Error("Order must contain at least one item.");
    }

    for (const item of order.items) {
      if (!item.sku || typeof item.sku !== "string") {
        throw new Error("Every order item must have a valid SKU.");
      }

      this._validatePositiveInteger(item.qty, `Quantity for ${item.sku}`);

      const product = this.inventory.get(item.sku);

      if (!product) {
        throw new Error(`Product not found: ${item.sku}`);
      }

      this._validateNonNegative(item.price, `Price for ${item.sku}`);
    }
  }

  _delay(delayMs) {
    if (delayMs === undefined || delayMs === 0) {
      return Promise.resolve();
    }

    if (
      typeof delayMs !== "number" ||
      !Number.isFinite(delayMs) ||
      delayMs < 0
    ) {
      throw new TypeError("delayMs must be a non-negative finite number.");
    }

    return new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  async _withOrderLock(orderId, operation) {
    const previous = this.orderLocks.get(orderId) || Promise.resolve();

    let release;

    const current = new Promise((resolve) => {
      release = resolve;
    });

    this.orderLocks.set(orderId, current);

    await previous;

    try {
      return await operation();
    } finally {
      release();

      if (this.orderLocks.get(orderId) === current) {
        this.orderLocks.delete(orderId);
      }
    }
  }

  _releaseReservation(orderId) {
    this.reservations.delete(orderId);
  }

  _reserveInventory(orderId, order) {
    this._validateOrderItems(order);

    const required = new Map();

    for (const item of order.items) {
      required.set(item.sku, (required.get(item.sku) || 0) + item.qty);
    }

    for (const [sku, qty] of required) {
      const available = this._availableStock(sku);

      if (available < qty) {
        throw new Error(
          `Insufficient stock for ${sku}. Available: ${available}, required: ${qty}.`,
        );
      }
    }

    this.reservations.set(orderId, {
      items: required,
      createdAt: new Date().toISOString(),
    });
  }

  _consumeInventory(orderId, order) {
    const reservation = this.reservations.get(orderId);

    if (reservation) {
      for (const [sku, qty] of reservation.items) {
        const product = this.inventory.get(sku);

        if (!product || product.stock < qty) {
          throw new Error(`Insufficient inventory for ${sku}.`);
        }
      }

      for (const [sku, qty] of reservation.items) {
        this.inventory.get(sku).stock -= qty;
      }

      this._releaseReservation(orderId);
      return;
    }

    this._validateOrderItems(order);

    const required = new Map();

    for (const item of order.items) {
      required.set(item.sku, (required.get(item.sku) || 0) + item.qty);
    }

    for (const [sku, qty] of required) {
      if (this._availableStock(sku) < qty) {
        throw new Error(`Insufficient stock for ${sku}.`);
      }
    }

    for (const [sku, qty] of required) {
      this.inventory.get(sku).stock -= qty;
    }
  }

  // --------------------------------------------------
  // Order lifecycle
  // --------------------------------------------------

  transitionOrderStatus(orderId, newStatus) {
    const order = this._getOrder(orderId);

    const transitions = {
      pending: ["processing", "3ds_challenge", "cancelled", "failed"],
      pending_payment: ["processing", "3ds_challenge", "cancelled", "failed"],
      processing: ["paid", "failed", "cancelled"],
      "3ds_challenge": ["pending", "processing", "paid", "failed", "cancelled"],
      authorized: ["paid", "failed", "cancelled"],
      paid: [],
      failed: [],
      cancelled: [],
      refunded: [],
    };

    const currentStatus = order.status;

    if (!transitions[currentStatus]) {
      throw new Error(`Unknown current order status: ${currentStatus}`);
    }

    if (!transitions[currentStatus].includes(newStatus)) {
      throw new Error(
        `Invalid order status transition: ${currentStatus} -> ${newStatus}`,
      );
    }

    order.status = newStatus;
    this._touch(order);

    return order;
  }

  // --------------------------------------------------
  // Checkout sessions
  // --------------------------------------------------

  async initiatePaymentSession(orderId, sessionId, options = {}) {
    if (!sessionId || typeof sessionId !== "string") {
      throw new TypeError("A valid sessionId is required.");
    }

    await this._delay(options.delayMs);

    return this._withOrderLock(orderId, async () => {
      const order = this._getOrder(orderId);

      if (!["pending", "pending_payment"].includes(order.status)) {
        throw new Error(
          `Cannot initiate checkout for an order with status: ${order.status}`,
        );
      }

      const existingSession = this.sessions.get(sessionId);

      if (existingSession && existingSession.orderId !== orderId) {
        throw new Error("Session ID is already associated with another order.");
      }

      this.sessions.set(sessionId, {
        orderId,
        sessionId,
        status: order.status,
        createdAt: existingSession?.createdAt || new Date().toISOString(),
      });

      return {
        success: true,
        orderId,
        sessionId,
        status: order.status,
      };
    });
  }

  // --------------------------------------------------
  // Payment method filtering
  // --------------------------------------------------

  getAvailablePaymentMethods({ country, currency, total } = {}) {
    if (
      typeof country !== "string" ||
      typeof currency !== "string" ||
      typeof total !== "number" ||
      !Number.isFinite(total) ||
      total < 0
    ) {
      throw new TypeError("Valid country, currency and total are required.");
    }

    const methods = this.paymentMethods
      .filter((method) => {
        const countryAllowed =
          Array.isArray(method.allowedCountries) &&
          method.allowedCountries.includes(country);

        const currencyAllowed =
          Array.isArray(method.allowedCurrencies) &&
          method.allowedCurrencies.includes(currency);

        const maximumAllowed =
          typeof method.maxTotal === "number" &&
          Number.isFinite(method.maxTotal) &&
          total <= method.maxTotal;

        return countryAllowed && currencyAllowed && maximumAllowed;
      })
      .map((method) => method.id);

    return {
      status: 200,
      methods,
    };
  }

  // --------------------------------------------------
  // Shipping address and tax
  // --------------------------------------------------

  updateShippingAddress(orderId, newState, freshShippingRate) {
    const order = this._getOrder(orderId);

    if (!["pending", "pending_payment"].includes(order.status)) {
      throw new Error(
        "Shipping address cannot be changed after checkout processing.",
      );
    }

    if (!newState || typeof newState !== "string") {
      throw new TypeError("A valid shipping state is required.");
    }

    this._validateNonNegative(freshShippingRate, "Fresh shipping rate");

    order.shippingState = newState;
    order.shippingCost = this._money(freshShippingRate);

    this.shippingRateCache.delete(orderId);

    this.shippingRateCache.set(orderId, {
      state: newState,
      rate: order.shippingCost,
      updatedAt: new Date().toISOString(),
    });

    this._recalculateOrder(order);

    return order;
  }

  calculateMultiAddressTax(shipments) {
    if (!Array.isArray(shipments)) {
      throw new TypeError("Shipments must be an array.");
    }

    const perShipment = [];
    let totalTax = 0;

    for (const shipment of shipments) {
      if (!shipment || typeof shipment.state !== "string") {
        throw new TypeError("Every shipment must have a valid state.");
      }

      this._validateNonNegative(
        shipment.subtotal,
        `Subtotal for ${shipment.state}`,
      );

      const tax = this._calculateTax(shipment.subtotal, shipment.state);

      perShipment.push({
        state: shipment.state,
        tax,
      });

      totalTax += tax;
    }

    return {
      perShipment,
      totalTax: this._money(totalTax),
    };
  }

  // --------------------------------------------------
  // Payment confirmation
  // --------------------------------------------------

  async confirmCheckout(orderId, paymentPayload = {}) {
    if (
      !paymentPayload ||
      typeof paymentPayload !== "object" ||
      Array.isArray(paymentPayload)
    ) {
      throw new TypeError("Invalid payment payload.");
    }

    await this._delay(paymentPayload.delayMs);

    return this._withOrderLock(orderId, async () => {
      const order = this._getOrder(orderId);

      const idempotencyKey = paymentPayload.idempotencyKey;

      if (
        idempotencyKey !== undefined &&
        (typeof idempotencyKey !== "string" || !idempotencyKey.trim())
      ) {
        throw new TypeError("idempotencyKey must be a non-empty string.");
      }

      const recordKey = idempotencyKey ? `${orderId}:${idempotencyKey}` : null;

      if (recordKey && this.idempotencyRecords.has(recordKey)) {
        return {
          ...this.idempotencyRecords.get(recordKey),
          idempotentReplay: true,
        };
      }

      if (order.status === "paid") {
        if (recordKey) {
          const result = {
            success: true,
            orderId,
            status: order.status,
            invoice: this.getInvoices(orderId).slice(-1)[0] || null,
            idempotentReplay: true,
            chargedAmount: 0,
            remainingGiftCardBalance: paymentPayload.giftCardCode
              ? this.getGiftCardBalance(paymentPayload.giftCardCode)
              : null,
            cashChange: 0,
          };

          this.idempotencyRecords.set(recordKey, result);
          return result;
        }

        throw new Error("Order has already been paid.");
      }

      if (
        !["pending", "pending_payment", "3ds_challenge", "processing"].includes(
          order.status,
        )
      ) {
        throw new Error(`Order cannot be paid in status: ${order.status}`);
      }

      this._validateOrderItems(order);

      const expectedTotal = paymentPayload.expectedTotal;

      if (expectedTotal !== undefined) {
        if (
          typeof expectedTotal !== "number" ||
          !Number.isFinite(expectedTotal) ||
          this._money(expectedTotal) !== this._money(order.total)
        ) {
          throw new Error("Order total mismatch. Please refresh checkout.");
        }
      }

      if (
        paymentPayload.timestamp !== undefined &&
        (typeof paymentPayload.timestamp !== "number" ||
          !Number.isFinite(paymentPayload.timestamp) ||
          paymentPayload.timestamp < 0)
      ) {
        throw new TypeError("timestamp must be a valid non-negative number.");
      }

      const total = this._money(order.total);
      const giftCardCode = paymentPayload.giftCardCode;

      let chargedAmount = total;
      let remainingGiftCardBalance = null;
      let cashChange = 0;

      let giftCard = null;

      if (giftCardCode !== undefined) {
        if (typeof giftCardCode !== "string" || !giftCardCode.trim()) {
          throw new TypeError("Invalid gift card code.");
        }

        giftCard = this.giftCards.get(giftCardCode);

        if (!giftCard) {
          throw new Error("Gift card not found.");
        }

        if (giftCard.balance < total) {
          throw new Error("Insufficient gift card balance.");
        }

        chargedAmount = total;
        remainingGiftCardBalance = this._money(giftCard.balance - total);
      } else {
        if (
          typeof paymentPayload.paymentMethod !== "string" ||
          !paymentPayload.paymentMethod.trim()
        ) {
          throw new Error("A valid payment method is required.");
        }

        const paymentMethod = this.paymentMethods.find(
          (method) => method.id === paymentPayload.paymentMethod,
        );

        if (!paymentMethod) {
          throw new Error("Unsupported payment method.");
        }

        if (total > paymentMethod.maxTotal) {
          throw new Error("Order total exceeds payment method limit.");
        }

        if (
          order.currency &&
          !paymentMethod.allowedCurrencies.includes(order.currency)
        ) {
          throw new Error("Payment method does not support this currency.");
        }

        if (
          order.shippingCountry &&
          !paymentMethod.allowedCountries.includes(order.shippingCountry)
        ) {
          throw new Error(
            "Payment method is not available in the shipping country.",
          );
        }
      }

      const captureImmediately = paymentPayload.captureImmediately !== false;

      if (captureImmediately) {
        this._consumeInventory(orderId, order);

        if (giftCard) {
          giftCard.balance = remainingGiftCardBalance;
        }

        if (order.status !== "processing") {
          this.transitionOrderStatus(orderId, "processing");
        }

        this.transitionOrderStatus(orderId, "paid");

        const invoice = {
          orderId,
          state: order.shippingState || null,
          amount: total,
          createdAt: new Date().toISOString(),
        };

        this._invoiceSequence++;

        this.invoices.get(orderId).push(invoice);

        this.chargeCounts.set(
          orderId,
          (this.chargeCounts.get(orderId) || 0) + 1,
        );

        order.paymentIntent = {
          id: `pi_${orderId}_${this._invoiceSequence}`,
          status: "captured",
          paymentMethod: giftCard ? "gift_card" : paymentPayload.paymentMethod,
          amount: total,
          currency: order.currency || null,
          capturedAt: invoice.createdAt,
        };

        this.challenges.delete(orderId);
        this._releaseReservation(orderId);

        this._touch(order);

        const result = {
          success: true,
          orderId,
          status: order.status,
          invoice,
          idempotentReplay: false,
          chargedAmount,
          remainingGiftCardBalance,
          cashChange,
        };

        if (recordKey) {
          this.idempotencyRecords.set(recordKey, result);
        }

        return result;
      }

      if (order.status !== "processing") {
        this.transitionOrderStatus(orderId, "processing");
      }

      order.paymentIntent = {
        id: `pi_${orderId}_${Date.now()}`,
        status: "authorized",
        paymentMethod: giftCard ? "gift_card" : paymentPayload.paymentMethod,
        amount: total,
        currency: order.currency || null,
        authorizedAt: new Date().toISOString(),
      };

      if (order.status === "processing") {
        this.transitionOrderStatus(orderId, "authorized");
      }

      this._touch(order);

      const result = {
        success: true,
        orderId,
        status: order.status,
        invoice: null,
        idempotentReplay: false,
        chargedAmount: 0,
        remainingGiftCardBalance: giftCard ? giftCard.balance : null,
        cashChange,
      };

      if (recordKey) {
        this.idempotencyRecords.set(recordKey, result);
      }

      return result;
    });
  }

  // --------------------------------------------------
  // 3DS verification
  // --------------------------------------------------

  async start3DSChallenge(orderId, { timeoutMinutes, startedAt } = {}) {
    return this._withOrderLock(orderId, async () => {
      const order = this._getOrder(orderId);

      if (!["pending", "pending_payment"].includes(order.status)) {
        throw new Error(
          `Cannot start 3DS challenge for order status: ${order.status}`,
        );
      }

      if (
        typeof timeoutMinutes !== "number" ||
        !Number.isFinite(timeoutMinutes) ||
        timeoutMinutes <= 0
      ) {
        throw new TypeError("timeoutMinutes must be a positive number.");
      }

      const startTime =
        startedAt === undefined ? Date.now() : new Date(startedAt).getTime();

      if (!Number.isFinite(startTime) || startTime < 0) {
        throw new TypeError("Invalid startedAt value.");
      }

      const expiresAt = startTime + timeoutMinutes * 60 * 1000;

      this._reserveInventory(orderId, order);

      this.challenges.set(orderId, {
        startedAt: startTime,
        expiresAt,
        timeoutMinutes,
      });

      this.transitionOrderStatus(orderId, "3ds_challenge");

      order.paymentIntent = {
        id: `pi_3ds_${orderId}_${startTime}`,
        status: "requires_action",
        authenticationMethod: "3DS",
        startedAt: new Date(startTime).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
      };

      this._touch(order);

      return {
        success: true,
        orderId,
        status: order.status,
        expiresAt: new Date(expiresAt).toISOString(),
      };
    });
  }

  async handle3DSTimeout(orderId, currentTime) {
    return this._withOrderLock(orderId, async () => {
      const order = this._getOrder(orderId);
      const challenge = this.challenges.get(orderId);

      if (!challenge) {
        return {
          success: true,
          orderId,
          expired: false,
          status: order.status,
          rolledBack: false,
        };
      }

      const now =
        currentTime === undefined
          ? Date.now()
          : new Date(currentTime).getTime();

      if (!Number.isFinite(now) || now < 0) {
        throw new TypeError("Invalid currentTime value.");
      }

      if (now < challenge.expiresAt) {
        return {
          success: true,
          orderId,
          expired: false,
          status: order.status,
          rolledBack: false,
          expiresAt: new Date(challenge.expiresAt).toISOString(),
        };
      }

      this._releaseReservation(orderId);
      this.challenges.delete(orderId);

      if (order.status === "3ds_challenge") {
        this.transitionOrderStatus(orderId, "failed");
      }

      if (order.paymentIntent) {
        order.paymentIntent.status = "expired";
        order.paymentIntent.expiredAt = new Date(now).toISOString();
      }

      this._touch(order);

      return {
        success: true,
        orderId,
        expired: true,
        status: order.status,
        rolledBack: true,
      };
    });
  }

  // --------------------------------------------------
  // Inspection methods
  // --------------------------------------------------

  getOrder(orderId) {
    const order = this._getOrder(orderId);

    return {
      ...order,
      items: order.items.map((item) => ({ ...item })),
      paymentIntent: order.paymentIntent ? { ...order.paymentIntent } : null,
    };
  }

  getAvailableStock(sku) {
    return this._availableStock(sku);
  }

  getReservedStock(sku) {
    return this._getReservedForSku(sku);
  }

  getGiftCardBalance(cardCode) {
    const card = this.giftCards.get(cardCode);

    return card ? this._money(card.balance) : 0;
  }

  getInvoices(orderId) {
    return (this.invoices.get(orderId) || []).map((invoice) => ({
      ...invoice,
    }));
  }

  getChargeCount(orderId) {
    return this.chargeCounts.get(orderId) || 0;
  }
}

module.exports = { CheckoutEngine };
