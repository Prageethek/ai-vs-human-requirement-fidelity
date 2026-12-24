"use strict";

/**
 * Enterprise Checkout & Payment Engine
 *
 * Features:
 * - Per-resource asynchronous mutex locking.
 * - Order-level checkout concurrency protection.
 * - Idempotent payment processing.
 * - Atomic inventory validation and deduction.
 * - Gift card concurrency protection.
 * - Integer-cent monetary calculations.
 * - Dynamic payment method filtering.
 * - Synchronous tax recalculation.
 * - 3DS challenge timeout and inventory rollback.
 * - Guarded order state transitions.
 * - Atomic invoice generation and payment capture.
 */

class CheckoutEngine {
  constructor(initialState = {}) {
    this.inventory = new Map();
    this.orders = new Map();
    this.giftCards = new Map();
    this.paymentMethods = [];
    this.taxRates = new Map();

    this.invoices = new Map();
    this.chargeCounts = new Map();

    this.sessions = new Map();
    this.idempotency = new Map();
    this.reservations = new Map();

    this.locks = new Map();

    for (const [sku, item] of Object.entries(initialState.inventory || {})) {
      this.inventory.set(sku, {
        stock: Number(item.stock) || 0,
        price: this._money(item.price || 0),
      });
    }

    for (const [orderId, order] of Object.entries(initialState.orders || {})) {
      this.orders.set(orderId, {
        ...order,
        id: order.id || orderId,
        status: order.status || "pending_payment",
        items: (order.items || []).map((item) => ({
          ...item,
          qty: Number(item.qty),
          price: this._money(item.price),
        })),
        subtotal: this._money(order.subtotal || 0),
        tax: this._money(order.tax || 0),
        shippingCost: this._money(order.shippingCost || 0),
        total: this._money(order.total || 0),
      });

      this.invoices.set(orderId, []);
      this.chargeCounts.set(orderId, 0);
    }

    for (const [code, card] of Object.entries(initialState.giftCards || {})) {
      this.giftCards.set(code, {
        balance: this._money(card.balance),
      });
    }

    this.paymentMethods = (initialState.paymentMethods || []).map((method) => ({
      ...method,
      maxTotal: method.maxTotal === undefined ? Infinity : method.maxTotal,
    }));

    for (const [state, rate] of Object.entries(initialState.taxRates || {})) {
      this.taxRates.set(state, Number(rate));
    }
  }

  // ---------------------------------------------------------
  // Monetary utilities
  // ---------------------------------------------------------

  _cents(value) {
    const number = Number(value);

    if (!Number.isFinite(number)) {
      throw new TypeError("Invalid monetary amount");
    }

    return Math.round((number + Number.EPSILON) * 100);
  }

  _money(value) {
    return this._cents(value) / 100;
  }

  _fromCents(value) {
    return value / 100;
  }

  // ---------------------------------------------------------
  // Error utilities
  // ---------------------------------------------------------

  _error(message, status, code) {
    const error = new Error(message);
    error.status = status;
    error.code = code;
    return error;
  }

  _getOrderOrThrow(orderId) {
    const order = this.orders.get(orderId);

    if (!order) {
      throw this._error(`Order ${orderId} not found`, 404, "ORDER_NOT_FOUND");
    }

    return order;
  }

  _getInventoryOrThrow(sku) {
    const item = this.inventory.get(sku);

    if (!item) {
      throw this._error(
        `Inventory item ${sku} not found`,
        404,
        "SKU_NOT_FOUND",
      );
    }

    return item;
  }

  // ---------------------------------------------------------
  // Per-resource mutex implementation
  // ---------------------------------------------------------

  async _acquire(key) {
    let mutex = this.locks.get(key);

    if (!mutex) {
      mutex = {
        locked: false,
        queue: [],
      };

      this.locks.set(key, mutex);
    }

    if (!mutex.locked) {
      mutex.locked = true;
      return () => this._release(key, mutex);
    }

    return new Promise((resolve) => {
      mutex.queue.push(resolve);
    }).then(() => {
      return () => this._release(key, mutex);
    });
  }

  _release(key, mutex) {
    const next = mutex.queue.shift();

    if (next) {
      next();
    } else {
      mutex.locked = false;

      if (this.locks.get(key) === mutex) {
        this.locks.delete(key);
      }
    }
  }

  /**
   * Acquire multiple resource locks in deterministic order.
   * This prevents circular-wait deadlocks.
   */
  async _withLocks(keys, callback) {
    const uniqueKeys = [...new Set(keys)].sort();
    const releases = [];

    try {
      for (const key of uniqueKeys) {
        releases.push(await this._acquire(key));
      }

      return await callback();
    } finally {
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]();
      }
    }
  }

  async _delay(delayMs) {
    const duration = Number(delayMs) || 0;

    if (duration > 0) {
      await new Promise((resolve) => setTimeout(resolve, duration));
    }
  }

  _orderLock(orderId) {
    return `order:${orderId}`;
  }

  _inventoryLock(sku) {
    return `inventory:${sku}`;
  }

  _giftCardLock(code) {
    return `giftcard:${code}`;
  }

  _idempotencyLock(orderId, key) {
    return `idempotency:${orderId}:${key}`;
  }

  // ---------------------------------------------------------
  // Inventory utilities
  // ---------------------------------------------------------

  _getRequiredInventory(order) {
    const requirements = new Map();

    for (const item of order.items) {
      if (!item.sku || !Number.isInteger(item.qty) || item.qty <= 0) {
        throw this._error(
          "Invalid order item quantity",
          422,
          "INVALID_ORDER_ITEM",
        );
      }

      requirements.set(item.sku, (requirements.get(item.sku) || 0) + item.qty);
    }

    return requirements;
  }

  _validateInventory(requirements, excludedOrderId = null) {
    for (const [sku, required] of requirements) {
      const inventory = this._getInventoryOrThrow(sku);

      const reservedByOthers = this._getReservedByOthers(sku, excludedOrderId);

      if (inventory.stock - reservedByOthers < required) {
        throw this._error(
          `Insufficient stock for SKU ${sku}`,
          409,
          "OUT_OF_STOCK",
        );
      }
    }
  }

  _getReservedByOthers(sku, excludedOrderId = null) {
    let total = 0;

    for (const [orderId, reservation] of this.reservations) {
      if (orderId === excludedOrderId) continue;

      total += reservation.items.get(sku) || 0;
    }

    return total;
  }

  _reserveInventory(orderId, requirements) {
    const reservation = {
      items: new Map(requirements),
    };

    for (const [sku, qty] of requirements) {
      this._getInventoryOrThrow(sku).stock -= qty;
    }

    this.reservations.set(orderId, reservation);
  }

  _releaseReservation(orderId) {
    const reservation = this.reservations.get(orderId);

    if (!reservation) return;

    for (const [sku, qty] of reservation.items) {
      const inventory = this._getInventoryOrThrow(sku);
      inventory.stock += qty;
    }

    this.reservations.delete(orderId);
  }

  _consumeReservation(orderId) {
    this.reservations.delete(orderId);
  }

  // ---------------------------------------------------------
  // Category 1: Payment session management
  // ---------------------------------------------------------

  async initiatePaymentSession(orderId, sessionId, options = {}) {
    return this._withLocks([this._orderLock(orderId)], async () => {
      const order = this._getOrderOrThrow(orderId);

      if (order.status !== "pending_payment") {
        throw this._error(
          "Order is not available for payment",
          409,
          "SESSION_CONFLICT",
        );
      }

      if (this.sessions.has(orderId)) {
        throw this._error(
          "An active payment session already exists",
          409,
          "SESSION_CONFLICT",
        );
      }

      if (!sessionId) {
        throw this._error("Session ID is required", 400, "INVALID_SESSION");
      }

      // Reserve the active session before asynchronous latency.
      const session = {
        sessionId,
        status: "active",
        createdAt: Date.now(),
      };

      this.sessions.set(orderId, session);

      try {
        await this._delay(options.delayMs);

        return {
          success: true,
          orderId,
          sessionId,
          status: "active",
        };
      } catch (error) {
        this.sessions.delete(orderId);
        throw error;
      }
    });
  }

  // ---------------------------------------------------------
  // Category 2: Checkout and payment processing
  // ---------------------------------------------------------

  async confirmCheckout(orderId, paymentPayload = {}) {
    const initialOrder = this._getOrderOrThrow(orderId);

    const requirements = this._getRequiredInventory(initialOrder);

    const giftCardCode = paymentPayload.giftCardCode;
    const idempotencyKey = paymentPayload.idempotencyKey;

    const lockKeys = [
      this._orderLock(orderId),
      ...[...requirements.keys()].map((sku) => this._inventoryLock(sku)),
    ];

    if (giftCardCode) {
      lockKeys.push(this._giftCardLock(giftCardCode));
    }

    if (idempotencyKey) {
      lockKeys.push(this._idempotencyLock(orderId, idempotencyKey));
    }

    return this._withLocks(lockKeys, async () => {
      const order = this._getOrderOrThrow(orderId);

      // Idempotency is checked before any other payment mutation.
      if (idempotencyKey) {
        const replayKey = `${orderId}:${idempotencyKey}`;

        if (this.idempotency.has(replayKey)) {
          return {
            success: true,
            orderId,
            status: this.idempotency.get(replayKey).status,
            invoice: this.idempotency.get(replayKey).invoice,
            idempotentReplay: true,
            chargedAmount: this.idempotency.get(replayKey).chargedAmount,
            remainingGiftCardBalance:
              this.idempotency.get(replayKey).remainingGiftCardBalance,
            cashChange: 0,
          };
        }
      }

      if (
        order.status !== "pending_payment" &&
        order.status !== "awaiting_3ds"
      ) {
        throw this._error(
          "Order cannot be checked out in its current state",
          409,
          "CHECKOUT_NOT_ALLOWED",
        );
      }

      if (
        paymentPayload.expectedTotal !== undefined &&
        this._cents(paymentPayload.expectedTotal) !== this._cents(order.total)
      ) {
        throw this._error(
          "Checkout totals have changed. Refresh checkout.",
          409,
          "STALE_CHECKOUT_TOTALS",
        );
      }

      await this._delay(paymentPayload.delayMs);

      const reserved = this.reservations.has(orderId);

      if (!reserved) {
        this._validateInventory(requirements);
      }

      const totalCents = this._cents(order.total);

      let remainingGiftCardBalance = null;
      let chargedCents = totalCents;
      let cashChange = 0;

      const captureImmediately = paymentPayload.captureImmediately !== false;

      // Validate gift card before making any state changes.
      if (paymentPayload.paymentMethod === "GIFT_CARD") {
        if (!giftCardCode) {
          throw this._error(
            "Gift card code is required",
            400,
            "GIFT_CARD_REQUIRED",
          );
        }

        const card = this.giftCards.get(giftCardCode);

        if (!card) {
          throw this._error("Gift card not found", 404, "GIFT_CARD_NOT_FOUND");
        }

        const balanceCents = this._cents(card.balance);

        if (balanceCents < totalCents) {
          throw this._error(
            "Insufficient gift card balance",
            409,
            "INSUFFICIENT_GIFT_CARD_BALANCE",
          );
        }

        remainingGiftCardBalance = this._fromCents(balanceCents - totalCents);
      }

      // Validate inventory and payment before committing changes.
      const previousStatus = order.status;
      const previousUpdatedAt = order.updatedAt;

      let invoice = null;

      try {
        if (!reserved) {
          for (const [sku, qty] of requirements) {
            this._getInventoryOrThrow(sku).stock -= qty;
          }
        }

        if (paymentPayload.paymentMethod === "GIFT_CARD") {
          this.giftCards.get(giftCardCode).balance = remainingGiftCardBalance;
        }

        if (captureImmediately) {
          order.status = "processing";

          const timestamp =
            paymentPayload.timestamp !== undefined
              ? paymentPayload.timestamp
              : Date.now();

          order.updatedAt = timestamp;

          invoice = {
            orderId,
            state: "paid",
            amount: this._fromCents(totalCents),
            createdAt: timestamp,
          };

          this.invoices.get(orderId).push(invoice);

          this.chargeCounts.set(
            orderId,
            (this.chargeCounts.get(orderId) || 0) + 1,
          );

          if (reserved) {
            this._consumeReservation(orderId);
          }

          order.paymentIntent = {
            status: "succeeded",
            paymentMethod: paymentPayload.paymentMethod || null,
            amount: this._fromCents(totalCents),
          };
        } else {
          order.paymentIntent = {
            status: "requires_capture",
            paymentMethod: paymentPayload.paymentMethod || null,
            amount: this._fromCents(totalCents),
          };
        }

        this.sessions.delete(orderId);

        const result = {
          success: true,
          orderId,
          status: order.status,
          invoice,
          idempotentReplay: false,
          chargedAmount: captureImmediately ? this._fromCents(chargedCents) : 0,
          remainingGiftCardBalance,
          cashChange,
        };

        if (idempotencyKey) {
          this.idempotency.set(`${orderId}:${idempotencyKey}`, { ...result });
        }

        return result;
      } catch (error) {
        // Roll back all mutations if the commit fails.
        if (!reserved) {
          for (const [sku, qty] of requirements) {
            const inventory = this.inventory.get(sku);

            if (inventory) {
              inventory.stock += qty;
            }
          }
        }

        if (paymentPayload.paymentMethod === "GIFT_CARD") {
          const card = this.giftCards.get(giftCardCode);

          if (card) {
            card.balance = this._money(card.balance + order.total);
          }
        }

        const invoices = this.invoices.get(orderId);

        if (invoice && invoices) {
          const index = invoices.indexOf(invoice);

          if (index !== -1) {
            invoices.splice(index, 1);
          }
        }

        order.status = previousStatus;
        order.updatedAt = previousUpdatedAt;

        throw error;
      }
    });
  }

  // ---------------------------------------------------------
  // Category 3: Dynamic payment method filtering
  // ---------------------------------------------------------

  getAvailablePaymentMethods({ country, currency, total }) {
    const totalCents = this._cents(total);

    const methods = this.paymentMethods
      .filter((method) => {
        const countryAllowed =
          method.allowedCountries.includes("*") ||
          method.allowedCountries.includes(country);

        const currencyAllowed = method.allowedCurrencies.includes(currency);

        const maxTotalCents =
          method.maxTotal === Infinity
            ? Infinity
            : this._cents(method.maxTotal);

        return countryAllowed && currencyAllowed && totalCents <= maxTotalCents;
      })
      .map((method) => method.id);

    return {
      status: 200,
      methods,
    };
  }

  // ---------------------------------------------------------
  // Category 4: Shipping and tax
  // ---------------------------------------------------------

  updateShippingAddress(orderId, newState, freshShippingRate) {
    const order = this._getOrderOrThrow(orderId);

    const shippingCost = this._money(freshShippingRate);

    if (shippingCost < 0) {
      throw this._error(
        "Shipping rate cannot be negative",
        422,
        "INVALID_SHIPPING_RATE",
      );
    }

    const taxRate = this.taxRates.get(newState) ?? 0;

    if (!Number.isFinite(taxRate) || taxRate < 0) {
      throw this._error("Invalid tax rate", 422, "INVALID_TAX_RATE");
    }

    const subtotalCents = this._cents(order.subtotal);

    const taxCents = Math.round(subtotalCents * taxRate);

    const shippingCents = this._cents(shippingCost);

    order.shippingState = newState;
    order.tax = this._fromCents(taxCents);
    order.shippingCost = this._fromCents(shippingCents);

    order.total = this._fromCents(subtotalCents + taxCents + shippingCents);

    // Invalidate any cached shipping-rate information.
    delete order.cachedShippingRate;
    delete order.shippingRateCache;

    return order;
  }

  calculateMultiAddressTax(shipments) {
    if (!Array.isArray(shipments)) {
      throw new TypeError("Shipments must be an array");
    }

    let totalTaxCents = 0;

    const perShipment = shipments.map((shipment) => {
      const rate = this.taxRates.get(shipment.state) ?? 0;

      if (!Number.isFinite(rate) || rate < 0) {
        throw this._error(
          `Invalid tax rate for ${shipment.state}`,
          422,
          "INVALID_TAX_RATE",
        );
      }

      const subtotalCents = this._cents(shipment.subtotal);

      const taxCents = Math.round(subtotalCents * rate);

      totalTaxCents += taxCents;

      return {
        state: shipment.state,
        tax: this._fromCents(taxCents),
      };
    });

    return {
      perShipment,
      totalTax: this._fromCents(totalTaxCents),
    };
  }

  // ---------------------------------------------------------
  // Category 4: 3DS / OTP challenge
  // ---------------------------------------------------------

  async start3DSChallenge(orderId, options = {}) {
    const initialOrder = this._getOrderOrThrow(orderId);
    const requirements = this._getRequiredInventory(initialOrder);

    const lockKeys = [
      this._orderLock(orderId),
      ...[...requirements.keys()].map((sku) => this._inventoryLock(sku)),
    ];

    return this._withLocks(lockKeys, async () => {
      const order = this._getOrderOrThrow(orderId);

      if (order.status !== "pending_payment") {
        throw this._error(
          "Order cannot enter 3DS challenge",
          409,
          "INVALID_3DS_STATE",
        );
      }

      if (this.reservations.has(orderId)) {
        throw this._error(
          "Inventory is already reserved",
          409,
          "INVENTORY_ALREADY_RESERVED",
        );
      }

      const timeoutMinutes = Number(options.timeoutMinutes);

      if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
        throw this._error("Invalid 3DS timeout", 422, "INVALID_3DS_TIMEOUT");
      }

      const startedAt =
        options.startedAt !== undefined ? options.startedAt : Date.now();

      if (!Number.isFinite(Number(startedAt))) {
        throw this._error(
          "Invalid challenge start time",
          422,
          "INVALID_3DS_TIMESTAMP",
        );
      }

      this._validateInventory(requirements);

      this._reserveInventory(orderId, requirements);

      order.status = "awaiting_3ds";

      order.paymentIntent = {
        status: "requires_action",
        startedAt,
        expiresAt: Number(startedAt) + timeoutMinutes * 60 * 1000,
        timeoutMinutes,
      };

      return {
        success: true,
        orderId,
        status: order.status,
        paymentIntent: order.paymentIntent,
      };
    });
  }

  async handle3DSTimeout(orderId, currentTime) {
    const initialOrder = this._getOrderOrThrow(orderId);
    const requirements = this._getRequiredInventory(initialOrder);

    const lockKeys = [
      this._orderLock(orderId),
      ...[...requirements.keys()].map((sku) => this._inventoryLock(sku)),
    ];

    return this._withLocks(lockKeys, async () => {
      const order = this._getOrderOrThrow(orderId);

      if (order.status !== "awaiting_3ds" || !order.paymentIntent) {
        return {
          success: false,
          expired: false,
          status: order.status,
        };
      }

      const expiresAt = order.paymentIntent.expiresAt;

      if (Number(currentTime) <= expiresAt) {
        return {
          success: true,
          expired: false,
          status: order.status,
        };
      }

      this._releaseReservation(orderId);

      order.paymentIntent.status = "cancelled";
      order.status = "pending_payment";

      return {
        success: true,
        expired: true,
        orderId,
        status: order.status,
        paymentIntent: order.paymentIntent,
      };
    });
  }

  // ---------------------------------------------------------
  // Category 5: Order state machine
  // ---------------------------------------------------------

  transitionOrderStatus(orderId, newStatus) {
    const order = this._getOrderOrThrow(orderId);

    const transitions = {
      pending_payment: ["awaiting_3ds", "processing", "cancelled"],
      awaiting_3ds: ["pending_payment", "processing", "cancelled"],
      processing: ["complete", "cancelled", "refunded"],
      complete: [],
      cancelled: [],
      refunded: [],
    };

    const allowedTransitions = transitions[order.status] || [];

    if (!allowedTransitions.includes(newStatus)) {
      throw this._error(
        `Invalid order state transition: ${order.status} -> ${newStatus}`,
        422,
        "STATE_TRANSITION_INVALID",
      );
    }

    order.status = newStatus;
    order.updatedAt = Date.now();

    return order;
  }

  // ---------------------------------------------------------
  // Required inspection methods
  // ---------------------------------------------------------

  getOrder(orderId) {
    return this.orders.get(orderId);
  }

  getAvailableStock(sku) {
    const inventory = this.inventory.get(sku);

    if (!inventory) return 0;

    return inventory.stock;
  }

  getReservedStock(sku) {
    let total = 0;

    for (const reservation of this.reservations.values()) {
      total += reservation.items.get(sku) || 0;
    }

    return total;
  }

  getGiftCardBalance(cardCode) {
    const card = this.giftCards.get(cardCode);

    return card ? this._money(card.balance) : 0;
  }

  getInvoices(orderId) {
    return this.invoices.get(orderId) || [];
  }

  getChargeCount(orderId) {
    return this.chargeCounts.get(orderId) || 0;
  }
}

module.exports = { CheckoutEngine };
