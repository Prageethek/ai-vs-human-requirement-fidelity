"use strict";

/**
 * Minimal async mutex (promise-chain queue).
 * Serialises callers FIFO; each holder runs exclusively, error or not.
 */
class AsyncMutex {
  constructor() {
    this._next = Promise.resolve();
  }

  acquire(fn) {
    const ticket = this._next;
    let release;
    this._next = new Promise((resolve) => {
      release = resolve;
    });
    return ticket.then(async () => {
      try {
        return await fn();
      } finally {
        release();
      }
    });
  }
}

class CheckoutEngine {
  /**
   * @param {object} initialState
   * @param {{ [sku]: { stock: number, price: number } }}              initialState.inventory
   * @param {{ [orderId]: object }}                                     initialState.orders
   * @param {{ [code]: { balance: number } }}                           initialState.giftCards
   * @param {Array<{ id, name, allowedCountries, allowedCurrencies, maxTotal }>} initialState.paymentMethods
   * @param {{ [state]: number }}                                       initialState.taxRates
   */
  constructor(initialState = {}) {
    // Core domain state
    this._inventory = {}; // { [sku]:     { stock, reserved, price } }
    this._orders = {}; // { [orderId]: order }
    this._giftCards = {}; // { [code]:    { balance } }
    this._paymentMethods = [];
    this._taxRates = {};

    // Operational state
    this._sessions = {}; // { [orderId]: sessionId }
    this._invoices = {}; // { [orderId]: Invoice[] }
    this._chargeCounts = {}; // { [orderId]: number }
    this._idempotencyStore = {}; // { [key]: result }
    this._3dsChallenges = {}; // { [orderId]: { timeoutMinutes, startedAt } }
    this._mutexes = {}; // { [resourceKey]: AsyncMutex }

    // ── Seed data ───────────────────────────────────────────────────────────
    if (initialState.inventory) {
      for (const [sku, data] of Object.entries(initialState.inventory)) {
        this._inventory[sku] = {
          stock: data.stock,
          reserved: 0,
          price: data.price,
        };
      }
    }

    if (initialState.orders) {
      for (const [orderId, order] of Object.entries(initialState.orders)) {
        this._orders[orderId] = { ...order };
        this._invoices[orderId] = [];
        this._chargeCounts[orderId] = 0;
      }
    }

    if (initialState.giftCards) {
      for (const [code, card] of Object.entries(initialState.giftCards)) {
        this._giftCards[code] = { balance: card.balance };
      }
    }

    if (initialState.paymentMethods) {
      this._paymentMethods = initialState.paymentMethods.map((pm) => ({
        ...pm,
      }));
    }

    if (initialState.taxRates) {
      this._taxRates = { ...initialState.taxRates };
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // Internal Helpers
  // ════════════════════════════════════════════════════════════════════════════

  _getMutex(key) {
    if (!this._mutexes[key]) this._mutexes[key] = new AsyncMutex();
    return this._mutexes[key];
  }

  _withLock(key, fn) {
    return this._getMutex(key).acquire(fn);
  }

  /**
   * Acquire an arbitrary set of mutexes in a stable sorted order to prevent
   * deadlocks, then execute fn() with every lock held.
   */
  _withLocks(keys, fn) {
    const sorted = [...new Set(keys)].sort();
    const run = (idx) => {
      if (idx === sorted.length) return Promise.resolve().then(fn);
      return this._getMutex(sorted[idx]).acquire(() => run(idx + 1));
    };
    return run(0);
  }

  /** Round monetary value to 2 decimal places (avoids floating-point drift). */
  _round(value) {
    return Math.round(value * 100) / 100;
  }

  _makeError(message, status, code) {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    return err;
  }

  // ════════════════════════════════════════════════════════════════════════════
  // Public API
  // ════════════════════════════════════════════════════════════════════════════

  /**
   * Initiates a payment session for an order.
   * The session mutex is acquired BEFORE any await so that concurrent callers
   * are serialised; the second caller sees the already-active session and
   * receives a 409 SESSION_CONFLICT rejection.
   *
   * @param {string} orderId
   * @param {string} sessionId
   * @param {{ delayMs?: number }} [options]
   * @returns {Promise<{ success: true, orderId, sessionId, status }>}
   */
  async initiatePaymentSession(orderId, sessionId, options = {}) {
    const { delayMs = 0 } = options;

    return this._withLock(`session:${orderId}`, async () => {
      const order = this._orders[orderId];
      if (!order) {
        throw this._makeError(
          `Order ${orderId} not found`,
          404,
          "ORDER_NOT_FOUND",
        );
      }

      if (this._sessions[orderId]) {
        throw this._makeError(
          `Concurrent session conflict for order ${orderId}`,
          409,
          "SESSION_CONFLICT",
        );
      }

      // Simulate async I/O latency inside the lock (safe — TOCTOU impossible).
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));

      this._sessions[orderId] = sessionId;
      return { success: true, orderId, sessionId, status: order.status };
    });
  }

  /**
   * Confirms a checkout atomically.
   *
   * Invariants enforced:
   *  - Idempotency: same key → cached result, charge count unchanged.
   *  - TOCTOU: all relevant mutexes acquired before any await/mutation.
   *  - All-or-nothing stock: every item validated before any deduction.
   *  - Atomic invoice: created only after all validations and payment succeed.
   *  - No cash change from gift cards.
   *
   * @param {string} orderId
   * @param {{
   *   idempotencyKey?: string,
   *   paymentMethod?: string,
   *   expectedTotal?: number,
   *   giftCardCode?: string,
   *   captureImmediately?: boolean,
   *   timestamp?: number,
   *   delayMs?: number
   * }} [paymentPayload]
   */
  async confirmCheckout(orderId, paymentPayload = {}) {
    const {
      idempotencyKey,
      paymentMethod,
      expectedTotal,
      giftCardCode,
      captureImmediately = false,
      timestamp = Date.now(),
      delayMs = 0,
    } = paymentPayload;

    // Pre-lock: derive lock-key set from (immutable) order items.
    const orderData = this._orders[orderId];
    if (!orderData) {
      throw this._makeError(
        `Order ${orderId} not found`,
        404,
        "ORDER_NOT_FOUND",
      );
    }

    const lockKeys = [`order:${orderId}`];
    for (const item of orderData.items || []) {
      lockKeys.push(`sku:${item.sku}`);
    }
    if (giftCardCode) lockKeys.push(`gc:${giftCardCode}`);

    return this._withLocks(lockKeys, async () => {
      // ── 1. Idempotency guard ─────────────────────────────────────────────
      if (idempotencyKey && this._idempotencyStore[idempotencyKey]) {
        return {
          ...this._idempotencyStore[idempotencyKey],
          idempotentReplay: true,
        };
      }

      const order = this._orders[orderId];

      // ── 2. Order-status precondition ─────────────────────────────────────
      if (order.status !== "pending_payment") {
        throw this._makeError(
          `Order ${orderId} must be in 'pending_payment' (current: '${order.status}')`,
          422,
          "INVALID_ORDER_STATUS",
        );
      }

      // ── 3. Stale-total guard ─────────────────────────────────────────────
      if (expectedTotal !== undefined) {
        if (this._round(expectedTotal) !== this._round(order.total)) {
          throw this._makeError(
            `Stale checkout totals: client=${expectedTotal}, server=${order.total}`,
            409,
            "STALE_CHECKOUT_TOTALS",
          );
        }
      }

      // ── 4. All-or-nothing stock validation ───────────────────────────────
      for (const item of order.items || []) {
        const inv = this._inventory[item.sku];
        if (!inv) {
          throw this._makeError(
            `SKU ${item.sku} not found`,
            404,
            "SKU_NOT_FOUND",
          );
        }
        const available = inv.stock - inv.reserved;
        if (available < item.qty) {
          throw this._makeError(
            `Out of stock for ${item.sku}: available=${available}, required=${item.qty}`,
            409,
            "OUT_OF_STOCK",
          );
        }
      }

      // ── 5. Gift-card balance pre-validation ──────────────────────────────
      if (paymentMethod === "GIFT_CARD" && giftCardCode) {
        const gc = this._giftCards[giftCardCode];
        if (!gc) {
          throw this._makeError(
            `Gift card ${giftCardCode} not found`,
            404,
            "GC_NOT_FOUND",
          );
        }
        if (this._round(gc.balance) < this._round(order.total)) {
          throw this._makeError(
            `Insufficient gift card balance: has=${gc.balance}, needs=${order.total}`,
            402,
            "INSUFFICIENT_GIFT_CARD_BALANCE",
          );
        }
      }

      // ── 6. Simulated I/O latency (held inside full lock set) ─────────────
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));

      // ═══════════════ COMMIT PHASE — no throws expected beyond this point ═══

      // ── 7. Payment capture ───────────────────────────────────────────────
      let chargedAmount = 0;
      let remainingGiftCardBalance = null;
      const cashChange = 0; // Remaining gift-card balance stays on the card.

      if (paymentMethod === "GIFT_CARD" && giftCardCode) {
        const gc = this._giftCards[giftCardCode];
        gc.balance = this._round(gc.balance - order.total);
        chargedAmount = this._round(order.total);
        remainingGiftCardBalance = gc.balance;
      } else if (paymentMethod) {
        chargedAmount = this._round(order.total);
      }

      // ── 8. Stock deduction ───────────────────────────────────────────────
      for (const item of order.items || []) {
        this._inventory[item.sku].stock -= item.qty;
      }

      // ── 9. Invoice auto-generation + charge tracking ─────────────────────
      let invoice = null;
      if (captureImmediately) {
        invoice = {
          orderId,
          state: "paid",
          amount: this._round(order.total),
          createdAt: timestamp,
        };
        if (!this._invoices[orderId]) this._invoices[orderId] = [];
        this._invoices[orderId].push(invoice);
        this._chargeCounts[orderId] = (this._chargeCounts[orderId] || 0) + 1;
      }

      // ── 10. Order-status transition ──────────────────────────────────────
      order.status = "processing";
      order.updatedAt = timestamp;

      // ── 11. Build & cache result ─────────────────────────────────────────
      const result = {
        success: true,
        orderId,
        status: order.status,
        invoice,
        chargedAmount,
        remainingGiftCardBalance,
        cashChange,
      };
      if (idempotencyKey) this._idempotencyStore[idempotencyKey] = result;

      return result;
    });
  }

  /**
   * Synchronously filters the configured payment methods by country, currency,
   * and order total. Returns eligible method IDs with HTTP 200.
   *
   * @param {{ country: string, currency: string, total: number }} criteria
   * @returns {{ status: 200, methods: string[] }}
   */
  getAvailablePaymentMethods({ country, currency, total }) {
    const methods = this._paymentMethods
      .filter((pm) => {
        const countryOk =
          pm.allowedCountries.includes("*") ||
          pm.allowedCountries.includes(country);
        const currencyOk = pm.allowedCurrencies.includes(currency);
        const totalOk = total <= pm.maxTotal;
        return countryOk && currencyOk && totalOk;
      })
      .map((pm) => pm.id);

    return { status: 200, methods };
  }

  /**
   * Synchronously recalculates tax and grand total when the shipping address
   * changes. No lock required: purely synchronous mutation with no I/O gap.
   *
   * @param {string} orderId
   * @param {string} newState        — destination state name
   * @param {number} freshShippingRate
   * @returns {object} updated order snapshot
   */
  updateShippingAddress(orderId, newState, freshShippingRate) {
    const order = this._orders[orderId];
    if (!order) {
      throw this._makeError(
        `Order ${orderId} not found`,
        404,
        "ORDER_NOT_FOUND",
      );
    }

    const taxRate =
      this._taxRates[newState] !== undefined ? this._taxRates[newState] : 0;

    order.shippingState = newState;
    order.shippingCost = freshShippingRate;
    order.tax = this._round(order.subtotal * taxRate);
    order.total = this._round(order.subtotal + order.tax + order.shippingCost);

    return { ...order };
  }

  /**
   * Calculates tax for each shipment and returns an aggregate.
   * All values are rounded to 2 decimal places.
   *
   * @param {Array<{ state: string, subtotal: number }>} shipments
   * @returns {{ perShipment: Array<{ state, tax }>, totalTax: number }}
   */
  calculateMultiAddressTax(shipments) {
    const perShipment = shipments.map(({ state, subtotal }) => {
      const taxRate =
        this._taxRates[state] !== undefined ? this._taxRates[state] : 0;
      return { state, tax: this._round(subtotal * taxRate) };
    });

    const totalTax = this._round(
      perShipment.reduce((sum, s) => sum + s.tax, 0),
    );

    return { perShipment, totalTax };
  }

  /**
   * Initiates a 3DS/OTP challenge flow.
   * Reserves stock, flips order to 'awaiting_3ds', and records timeout metadata.
   * All mutations happen inside a multi-resource lock.
   *
   * @param {string} orderId
   * @param {{ timeoutMinutes: number, startedAt: number }} opts
   */
  async start3DSChallenge(orderId, { timeoutMinutes, startedAt }) {
    const orderData = this._orders[orderId];
    if (!orderData) {
      throw this._makeError(
        `Order ${orderId} not found`,
        404,
        "ORDER_NOT_FOUND",
      );
    }

    const lockKeys = [`order:${orderId}`];
    for (const item of orderData.items || []) {
      lockKeys.push(`sku:${item.sku}`);
    }

    return this._withLocks(lockKeys, async () => {
      const order = this._orders[orderId];

      // Reserve inventory for the challenge window.
      for (const item of order.items || []) {
        const inv = this._inventory[item.sku];
        if (inv) inv.reserved = (inv.reserved || 0) + item.qty;
      }

      order.status = "awaiting_3ds";
      order.paymentIntent = { status: "requires_action" };

      this._3dsChallenges[orderId] = { timeoutMinutes, startedAt };

      return { success: true, orderId, status: order.status };
    });
  }

  /**
   * Evaluates whether a pending 3DS challenge has expired at `currentTime`.
   *
   *  - Before expiry : no-op; order remains 'awaiting_3ds'.
   *  - At/after expiry: cancels payment intent, reverts order to
   *    'pending_payment', and releases all reserved inventory.
   *
   * @param {string} orderId
   * @param {number} currentTime — epoch-ms timestamp to evaluate against
   */
  async handle3DSTimeout(orderId, currentTime) {
    const orderData = this._orders[orderId];
    if (!orderData) return;

    const lockKeys = [`order:${orderId}`];
    for (const item of orderData.items || []) {
      lockKeys.push(`sku:${item.sku}`);
    }

    return this._withLocks(lockKeys, async () => {
      const order = this._orders[orderId];
      if (!order) return;

      const challenge = this._3dsChallenges[orderId];
      if (!challenge) return; // Already expired/cleaned up.

      const { timeoutMinutes, startedAt } = challenge;
      const expiresAt = startedAt + timeoutMinutes * 60 * 1000;

      if (currentTime < expiresAt) {
        return { expired: false };
      }

      // ── Rollback ─────────────────────────────────────────────────────────
      if (order.paymentIntent) order.paymentIntent.status = "cancelled";
      order.status = "pending_payment";

      for (const item of order.items || []) {
        const inv = this._inventory[item.sku];
        if (inv) inv.reserved = Math.max(0, (inv.reserved || 0) - item.qty);
      }

      delete this._3dsChallenges[orderId];

      return { expired: true };
    });
  }

  /**
   * Advances an order through its finite state machine.
   * Throws STATUS_TRANSITION_INVALID (422) for any disallowed transition,
   * including any backward movement from a terminal state.
   *
   * Valid graph:
   *   pending_payment → processing | awaiting_3ds
   *   awaiting_3ds    → pending_payment | processing
   *   processing      → complete
   *   complete        → ∅  (terminal)
   *
   * @param {string} orderId
   * @param {string} newStatus
   * @returns {object} updated order snapshot
   */
  transitionOrderStatus(orderId, newStatus) {
    const order = this._orders[orderId];
    if (!order) {
      throw this._makeError(
        `Order ${orderId} not found`,
        404,
        "ORDER_NOT_FOUND",
      );
    }

    const VALID_TRANSITIONS = {
      pending_payment: ["processing", "awaiting_3ds"],
      awaiting_3ds: ["pending_payment", "processing"],
      processing: ["complete"],
      complete: [],
    };

    const allowed = VALID_TRANSITIONS[order.status] || [];
    if (!allowed.includes(newStatus)) {
      throw this._makeError(
        `Invalid state transition from '${order.status}' to '${newStatus}'`,
        422,
        "STATE_TRANSITION_INVALID",
      );
    }

    order.status = newStatus;
    return { ...order };
  }

  // ════════════════════════════════════════════════════════════════════════════
  // Read / Inspection (for automated testing)
  // ════════════════════════════════════════════════════════════════════════════

  /** @returns {object|null} Full order object including status, paymentIntent, updatedAt. */
  getOrder(orderId) {
    return this._orders[orderId] || null;
  }

  /** @returns {number} Unreserved units available for new orders. */
  getAvailableStock(sku) {
    const inv = this._inventory[sku];
    return inv ? inv.stock - inv.reserved : 0;
  }

  /** @returns {number} Units temporarily reserved by in-flight 3DS challenges. */
  getReservedStock(sku) {
    const inv = this._inventory[sku];
    return inv ? inv.reserved || 0 : 0;
  }

  /** @returns {number} Current gift-card balance rounded to 2 decimal places. */
  getGiftCardBalance(cardCode) {
    const gc = this._giftCards[cardCode];
    return gc ? this._round(gc.balance) : 0;
  }

  /** @returns {Array<{ orderId, state, amount, createdAt }>} */
  getInvoices(orderId) {
    return this._invoices[orderId] || [];
  }

  /** @returns {number} Number of times payment was actually captured for this order. */
  getChargeCount(orderId) {
    return this._chargeCounts[orderId] || 0;
  }
}

module.exports = { CheckoutEngine };
