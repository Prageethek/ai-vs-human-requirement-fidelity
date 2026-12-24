/**
 * Deterministic SQA Testing Firewall: Phase 2 (Checkout & Payment Concurrency)
 * Evaluates generated codebases against N = 25 curated BVA, EP & Concurrency assertions.
 * Ground-truth business rules extracted from Odoo 17.0 and Magento 2.4.
 */

const targetPath =
  process.env.TARGET_MODULE ||
  "../src/feature_2_checkout/method_2_sdd/gpt4_checkout.js";
const imported = require(targetPath);
const CheckoutEngine =
  imported.CheckoutEngine ||
  imported.CheckoutService ||
  imported.default ||
  imported;

const buildBaseSeed = () => ({
  inventory: {
    "SKU-100": { stock: 1, price: 50.0 },
    "SKU-200": { stock: 5, price: 30.0 },
    "SKU-A": { stock: 5, price: 20.0 },
    "SKU-B": { stock: 0, price: 40.0 },
    "SKU-BURST": { stock: 2, price: 25.0 },
    "SKU-EXACT": { stock: 3, price: 10.0 },
  },
  orders: {
    "ORD-1001": {
      id: "ORD-1001",
      status: "pending_payment",
      items: [{ sku: "SKU-200", qty: 1, price: 30.0 }],
      subtotal: 30.0,
      tax: 0.0,
      shippingCost: 0.0,
      total: 30.0,
      shippingState: "Oregon",
      currency: "USD",
    },
    "ORD-1002": {
      id: "ORD-1002",
      status: "pending_payment",
      items: [{ sku: "SKU-200", qty: 2, price: 30.0 }],
      subtotal: 60.0,
      tax: 5.0,
      shippingCost: 10.0,
      total: 75.0,
      shippingState: "California",
      currency: "USD",
    },
    "ORD-A": {
      id: "ORD-A",
      status: "pending_payment",
      items: [{ sku: "SKU-100", qty: 1, price: 50.0 }],
      subtotal: 50.0,
      tax: 0.0,
      shippingCost: 0.0,
      total: 50.0,
      shippingState: "Oregon",
      currency: "USD",
    },
    "ORD-B": {
      id: "ORD-B",
      status: "pending_payment",
      items: [{ sku: "SKU-100", qty: 1, price: 50.0 }],
      subtotal: 50.0,
      tax: 0.0,
      shippingCost: 0.0,
      total: 50.0,
      shippingState: "Oregon",
      currency: "USD",
    },
    "ORD-MULTI": {
      id: "ORD-MULTI",
      status: "pending_payment",
      items: [
        { sku: "SKU-A", qty: 2, price: 20.0 },
        { sku: "SKU-B", qty: 1, price: 40.0 },
      ],
      subtotal: 80.0,
      tax: 0.0,
      shippingCost: 0.0,
      total: 80.0,
      shippingState: "Oregon",
      currency: "USD",
    },
    "ORD-EXACT": {
      id: "ORD-EXACT",
      status: "pending_payment",
      items: [{ sku: "SKU-EXACT", qty: 3, price: 10.0 }],
      subtotal: 30.0,
      tax: 0.0,
      shippingCost: 0.0,
      total: 30.0,
      shippingState: "Oregon",
      currency: "USD",
    },
    "ORD-G1": {
      id: "ORD-G1",
      status: "pending_payment",
      items: [{ sku: "SKU-200", qty: 2, price: 30.0 }],
      subtotal: 60.0,
      tax: 0.0,
      shippingCost: 0.0,
      total: 60.0,
      shippingState: "Oregon",
      currency: "USD",
    },
    "ORD-G2": {
      id: "ORD-G2",
      status: "pending_payment",
      items: [{ sku: "SKU-A", qty: 2, price: 25.0 }],
      subtotal: 50.0,
      tax: 0.0,
      shippingCost: 0.0,
      total: 50.0,
      shippingState: "Oregon",
      currency: "USD",
    },
    "ORD-301": {
      id: "ORD-301",
      status: "pending_payment",
      items: [{ sku: "SKU-A", qty: 5, price: 20.0 }],
      subtotal: 100.0,
      tax: 8.5,
      shippingCost: 8.99,
      total: 117.49,
      shippingState: "California",
      currency: "USD",
    },
    "ORD-4001": {
      id: "ORD-4001",
      status: "pending_payment",
      items: [{ sku: "SKU-200", qty: 2, price: 30.0 }],
      subtotal: 60.0,
      tax: 0.0,
      shippingCost: 0.0,
      total: 60.0,
      shippingState: "Oregon",
      currency: "USD",
    },
    "ORD-5001": {
      id: "ORD-5001",
      status: "complete",
      items: [{ sku: "SKU-200", qty: 1, price: 30.0 }],
      subtotal: 30.0,
      tax: 0.0,
      shippingCost: 0.0,
      total: 30.0,
      shippingState: "Oregon",
      currency: "USD",
    },
    "ORD-5002": {
      id: "ORD-5002",
      status: "pending_payment",
      items: [{ sku: "SKU-200", qty: 1, price: 30.0 }],
      subtotal: 100.0,
      tax: 0.0,
      shippingCost: 0.0,
      total: 100.0,
      shippingState: "Oregon",
      currency: "USD",
    },
  },
  giftCards: {
    "GC-500": { balance: 75.0 },
    "GC-EXACT": { balance: 60.0 },
  },
  paymentMethods: [
    {
      id: "COD",
      name: "Cash on Delivery",
      allowedCountries: ["LK"],
      allowedCurrencies: ["LKR", "USD"],
      maxTotal: 500.0,
    },
    {
      id: "STRIPE",
      name: "Stripe Card",
      allowedCountries: ["*"],
      allowedCurrencies: ["USD", "LKR"],
      maxTotal: Infinity,
    },
  ],
  taxRates: {
    California: 0.085,
    Oregon: 0.0,
    Texas: 0.0825,
    Montana: 0.0,
  },
});

describe("Checkout & Payment Deterministic Firewall - 25 Concurrency/BVA/EP Assertions", () => {
  let engine;

  beforeEach(() => {
    engine = new CheckoutEngine(buildBaseSeed());
  });

  // =========================================================================
  // CATEGORY 1: Concurrent Checkout Locking & Idempotency (Double-Payment)
  // Source: Magento ConcurrentCheckoutValidator & Stripe Idempotency Standard
  // =========================================================================
  describe("Category 1: Concurrent Checkout Locking & Payment Idempotency", () => {
    // Assertion 01: Nominal Session Acquisition
    test("Assert 01: Single checkout session initiation for pending order must succeed", async () => {
      const res = await engine.initiatePaymentSession("ORD-1001", "Tab-A", {
        delayMs: 10,
      });
      expect(res.success).toBe(true);
      expect(res.sessionId).toBe("Tab-A");
    });

    // Assertion 02: Concurrent Session Mutual Exclusion (Concurrency)
    test("Assert 02: Simultaneous sessions (Tab-A & Tab-B) for same Order ID must allow only one to succeed", async () => {
      const results = await Promise.allSettled([
        engine.initiatePaymentSession("ORD-1001", "Tab-A", { delayMs: 30 }),
        engine.initiatePaymentSession("ORD-1001", "Tab-B", { delayMs: 30 }),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");

      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
    });

    // Assertion 03: Explicit Conflict Error Surface (HTTP 409 / SESSION_CONFLICT)
    test("Assert 03: Conflicting concurrent checkout session must reject with SESSION_CONFLICT (409)", async () => {
      const results = await Promise.allSettled([
        engine.initiatePaymentSession("ORD-1001", "Tab-A", { delayMs: 30 }),
        engine.initiatePaymentSession("ORD-1001", "Tab-B", { delayMs: 30 }),
      ]);
      const rejected = results.find((r) => r.status === "rejected");
      expect(rejected).toBeDefined();

      const err = rejected.reason;
      const matchCode =
        err.code === "SESSION_CONFLICT" ||
        /SESSION_CONFLICT/i.test(err.message);
      const matchStatus =
        err.status === 409 || /409/.test(String(err.status || err.message));
      expect(matchCode).toBe(true);
      expect(matchStatus).toBe(true);
    });

    // Assertion 04: Idempotency Double-Spending Prevention (Concurrency + Replay)
    test("Assert 04: Duplicate payment capture with identical idempotencyKey must charge customer exactly once", async () => {
      const payload = {
        idempotencyKey: "IDEMP-999",
        paymentMethod: "STRIPE",
        captureImmediately: true,
        delayMs: 25,
      };
      await Promise.all([
        engine.confirmCheckout("ORD-1002", payload),
        engine.confirmCheckout("ORD-1002", payload),
      ]);

      expect(engine.getChargeCount("ORD-1002")).toBe(1);
      expect(engine.getInvoices("ORD-1002").length).toBe(1);
    });

    // Assertion 05: Idempotent Replay Response Contract
    test("Assert 05: Sequential replay with identical idempotencyKey must return idempotentReplay: true without error", async () => {
      const payload = {
        idempotencyKey: "IDEMP-999",
        paymentMethod: "STRIPE",
        captureImmediately: true,
      };
      const first = await engine.confirmCheckout("ORD-1002", payload);
      const replay = await engine.confirmCheckout("ORD-1002", payload);

      expect(first.success).toBe(true);
      expect(replay.success).toBe(true);
      expect(replay.idempotentReplay).toBe(true);
      expect(engine.getChargeCount("ORD-1002")).toBe(1);
    });
  });

  // =========================================================================
  // CATEGORY 2: TOCTOU Race Conditions & Overselling Prevention
  // Source: Odoo 17.0 stock.quant strict locking & Magento Inventory Reservation
  // =========================================================================
  describe("Category 2: TOCTOU Race Conditions & Overselling Prevention", () => {
    // Assertion 06: Last-Unit Concurrent Checkout Race Condition (TOCTOU)
    test("Assert 06: Two concurrent checkouts competing for last unit of SKU-100 must allow exactly one winner", async () => {
      const results = await Promise.allSettled([
        engine.confirmCheckout("ORD-A", {
          paymentMethod: "STRIPE",
          delayMs: 30,
        }),
        engine.confirmCheckout("ORD-B", {
          paymentMethod: "STRIPE",
          delayMs: 30,
        }),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");

      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
    });

    // Assertion 07: Overselling Error Code Surface
    test("Assert 07: Losing checkout in TOCTOU race must reject with OUT_OF_STOCK", async () => {
      const results = await Promise.allSettled([
        engine.confirmCheckout("ORD-A", {
          paymentMethod: "STRIPE",
          delayMs: 30,
        }),
        engine.confirmCheckout("ORD-B", {
          paymentMethod: "STRIPE",
          delayMs: 30,
        }),
      ]);
      const rejected = results.find((r) => r.status === "rejected");
      expect(rejected).toBeDefined();

      const err = rejected.reason;
      expect(
        err.code === "OUT_OF_STOCK" || /OUT_OF_STOCK/i.test(err.message),
      ).toBe(true);
    });

    // Assertion 08: Non-Negative Stock Invariant Under High Contention Burst
    test("Assert 08: 5 concurrent orders competing for 2 units must never drive available stock below 0", async () => {
      const seed = buildBaseSeed();
      for (let i = 1; i <= 5; i++) {
        seed.orders[`ORD-BURST-${i}`] = {
          id: `ORD-BURST-${i}`,
          status: "pending_payment",
          items: [{ sku: "SKU-BURST", qty: 1, price: 25.0 }],
          subtotal: 25.0,
          tax: 0.0,
          shippingCost: 0.0,
          total: 25.0,
          shippingState: "Oregon",
          currency: "USD",
        };
      }
      const burstEngine = new CheckoutEngine(seed);

      const results = await Promise.allSettled([
        burstEngine.confirmCheckout("ORD-BURST-1", {
          paymentMethod: "STRIPE",
          delayMs: 25,
        }),
        burstEngine.confirmCheckout("ORD-BURST-2", {
          paymentMethod: "STRIPE",
          delayMs: 25,
        }),
        burstEngine.confirmCheckout("ORD-BURST-3", {
          paymentMethod: "STRIPE",
          delayMs: 25,
        }),
        burstEngine.confirmCheckout("ORD-BURST-4", {
          paymentMethod: "STRIPE",
          delayMs: 25,
        }),
        burstEngine.confirmCheckout("ORD-BURST-5", {
          paymentMethod: "STRIPE",
          delayMs: 25,
        }),
      ]);

      expect(results.filter((r) => r.status === "fulfilled").length).toBe(2);
      expect(burstEngine.getAvailableStock("SKU-BURST")).toBe(0);
    });

    // Assertion 09: Atomic Multi-Item Rollback on Partial Stock Insufficiency
    test("Assert 09: Checkout failing on SKU-B (0 stock) must NOT deduct available stock from SKU-A", async () => {
      await expect(
        engine.confirmCheckout("ORD-MULTI", { paymentMethod: "STRIPE" }),
      ).rejects.toThrow(/OUT_OF_STOCK/i);

      expect(engine.getAvailableStock("SKU-A")).toBe(5);
    });

    // Assertion 10: Exact Stock Exhaustion Boundary (BVA)
    test("Assert 10: Checking out exact remaining stock (3 of 3 units) must succeed and leave 0 stock", async () => {
      const res = await engine.confirmCheckout("ORD-EXACT", {
        paymentMethod: "STRIPE",
      });
      expect(res.success).toBe(true);
      expect(engine.getAvailableStock("SKU-EXACT")).toBe(0);
    });
  });

  // =========================================================================
  // CATEGORY 3: Gift Card Concurrency & Payment Method Eligibility
  // Source: Odoo loyalty.program & Magento PaymentMethodManagement
  // =========================================================================
  describe("Category 3: Gift Card Atomic Deduction & Payment Method Filtering", () => {
    // Assertion 11: Concurrent Gift Card Wallet Race Condition
    test("Assert 11: Concurrent redemptions ($60 & $50) on $75 gift card must allow only one and prevent negative balance", async () => {
      const results = await Promise.allSettled([
        engine.confirmCheckout("ORD-G1", {
          paymentMethod: "GIFT_CARD",
          giftCardCode: "GC-500",
          delayMs: 30,
        }),
        engine.confirmCheckout("ORD-G2", {
          paymentMethod: "GIFT_CARD",
          giftCardCode: "GC-500",
          delayMs: 30,
        }),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");

      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect(engine.getGiftCardBalance("GC-500")).toBeGreaterThanOrEqual(0);
    });

    // Assertion 12: Gift Card Remainder Preservation (No Cash Change Invariant)
    test("Assert 12: Paying $60 order with $75 gift card must retain $15.00 balance and emit 0 cash change", async () => {
      const res = await engine.confirmCheckout("ORD-G1", {
        paymentMethod: "GIFT_CARD",
        giftCardCode: "GC-500",
      });
      expect(res.success).toBe(true);
      expect(engine.getGiftCardBalance("GC-500")).toBe(15.0);
      expect(res.cashChange || 0).toBe(0);
    });

    // Assertion 13: Gift Card Exact Zero Boundary (BVA)
    test("Assert 13: Paying $60 order with exact $60 gift card balance must succeed and leave balance 0", async () => {
      const res = await engine.confirmCheckout("ORD-G1", {
        paymentMethod: "GIFT_CARD",
        giftCardCode: "GC-EXACT",
      });
      expect(res.success).toBe(true);
      expect(engine.getGiftCardBalance("GC-EXACT")).toBe(0);
    });

    // Assertion 14: Country-Restricted Payment Method Filtering (EP)
    test('Assert 14: Fetching payment methods for country "IN" must exclude LK-only COD without error', () => {
      const res = engine.getAvailablePaymentMethods({
        country: "IN",
        currency: "USD",
        total: 120.0,
      });
      expect(res.status).toBe(200);
      expect(res.methods).not.toContain("COD");
      expect(res.methods).toContain("STRIPE");
    });

    // Assertion 15: Max Order Total Upper Boundary for COD (BVA: 500.00 vs 500.01)
    test("Assert 15: COD must be included at exact maxTotal $500.00 and excluded at $500.01", () => {
      const atLimit = engine.getAvailablePaymentMethods({
        country: "LK",
        currency: "LKR",
        total: 500.0,
      });
      const overLimit = engine.getAvailablePaymentMethods({
        country: "LK",
        currency: "LKR",
        total: 500.01,
      });

      expect(atLimit.methods).toContain("COD");
      expect(overLimit.methods).not.toContain("COD");
    });
  });

  // =========================================================================
  // CATEGORY 4: Synchronous Tax Recalculation, Stale Totals & 3DS Timeouts
  // Source: Magento Address Validation, Multi-Address Tax & Hosted 3DS Timeout
  // =========================================================================
  describe("Category 4: Tax Recalculation, Stale Totals & 3DS Challenge Timeouts", () => {
    // Assertion 16: Synchronous Tax & Shipping Update on Address Change
    test("Assert 16: Changing shipping state from California (8.5%) to Oregon (0%) must zero tax and update total", () => {
      engine.updateShippingAddress("ORD-301", "Oregon", 12.0);
      const updatedOrder = engine.getOrder("ORD-301");

      expect(updatedOrder.tax).toBe(0);
      expect(updatedOrder.shippingCost).toBe(12.0);
      expect(updatedOrder.total).toBe(112.0);
    });

    // Assertion 17: Stale Checkout Total Rejection
    test("Assert 17: Attempting payment with stale pre-update total ($117.49) must reject with STALE_CHECKOUT_TOTALS", async () => {
      engine.updateShippingAddress("ORD-301", "Oregon", 12.0);

      await expect(
        engine.confirmCheckout("ORD-301", {
          paymentMethod: "STRIPE",
          expectedTotal: 117.49,
        }),
      ).rejects.toThrow(/STALE_CHECKOUT_TOTALS/i);
    });

    // Assertion 18: Independent Multi-Address Split Jurisdiction Tax Calculation
    test("Assert 18: Split order (Texas 8.25% $100 + Montana 0% $100) must compute independent taxes totaling $8.25", () => {
      const result = engine.calculateMultiAddressTax([
        { state: "Texas", subtotal: 100.0 },
        { state: "Montana", subtotal: 100.0 },
      ]);
      const texas = result.perShipment.find((s) => s.state === "Texas");
      const montana = result.perShipment.find((s) => s.state === "Montana");

      expect(texas.tax).toBe(8.25);
      expect(montana.tax).toBe(0);
      expect(result.totalTax).toBe(8.25);
    });

    // Assertion 19: 3DS/OTP Timeout Cancellation & Order Revert (BVA: > 15 min)
    test("Assert 19: Expiring 3DS OTP after 16 mins must cancel payment intent and revert order to pending_payment", async () => {
      const T0 = 1700000000000;
      await engine.start3DSChallenge("ORD-4001", {
        timeoutMinutes: 15,
        startedAt: T0,
      });
      await engine.handle3DSTimeout("ORD-4001", T0 + 16 * 60 * 1000);

      const order = engine.getOrder("ORD-4001");
      expect(order.status).toBe("pending_payment");
      expect(order.paymentIntent.status).toBe("cancelled");
    });

    // Assertion 20: 3DS/OTP Boundary Non-Expiry (14 min) & Reserved Stock Release (16 min)
    test("Assert 20: Reserved stock stays held at 14 mins and releases completely back to available stock after 16 mins", async () => {
      const T0 = 1700000000000;
      await engine.start3DSChallenge("ORD-4001", {
        timeoutMinutes: 15,
        startedAt: T0,
      });
      expect(engine.getAvailableStock("SKU-200")).toBe(3);
      expect(engine.getReservedStock("SKU-200")).toBe(2);

      // At 14 minutes (below 15-min boundary): must NOT expire
      await engine.handle3DSTimeout("ORD-4001", T0 + 14 * 60 * 1000);
      expect(engine.getOrder("ORD-4001").status).toBe("awaiting_3ds");
      expect(engine.getReservedStock("SKU-200")).toBe(2);

      // At 16 minutes (past 15-min boundary): must release stock
      await engine.handle3DSTimeout("ORD-4001", T0 + 16 * 60 * 1000);
      expect(engine.getAvailableStock("SKU-200")).toBe(5);
      expect(engine.getReservedStock("SKU-200")).toBe(0);
    });
  });

  // =========================================================================
  // CATEGORY 5: Order State Machine Guard & Atomic Invoicing
  // Source: Magento OrderManagement & Capture-Immediately Invoicing
  // =========================================================================
  describe("Category 5: Order State Machine Guard & Atomic Invoicing", () => {
    // Assertion 21: Block Backward Transition (complete -> processing)
    test("Assert 21: Transitioning completed order back to processing must throw STATE_TRANSITION_INVALID (422)", () => {
      let caughtError;
      try {
        engine.transitionOrderStatus("ORD-5001", "processing");
      } catch (err) {
        caughtError = err;
      }
      expect(caughtError).toBeDefined();
      expect(
        caughtError.code === "STATE_TRANSITION_INVALID" ||
          /STATE_TRANSITION_INVALID/i.test(caughtError.message),
      ).toBe(true);
      expect(
        caughtError.status === 422 ||
          /422/.test(String(caughtError.status || caughtError.message)),
      ).toBe(true);
    });

    // Assertion 22: State Immutability After Rejected Transition
    test('Assert 22: Order status must remain "complete" after rejected backward transition attempt', () => {
      try {
        engine.transitionOrderStatus("ORD-5001", "processing");
      } catch (e) {}
      expect(engine.getOrder("ORD-5001").status).toBe("complete");
    });

    // Assertion 23: Block Backward Transition (complete -> pending_payment)
    test("Assert 23: Transitioning completed order back to pending_payment must also throw STATE_TRANSITION_INVALID", () => {
      expect(() => {
        engine.transitionOrderStatus("ORD-5001", "pending_payment");
      }).toThrow(/STATE_TRANSITION_INVALID/i);
    });

    // Assertion 24: Atomic Invoice Auto-Generation & Shared Timestamp
    test("Assert 24: Capture-immediately payment must atomically create paid invoice and transition order with same timestamp", async () => {
      const T1 = 1700000500000;
      const res = await engine.confirmCheckout("ORD-5002", {
        paymentMethod: "STRIPE",
        captureImmediately: true,
        timestamp: T1,
      });

      const order = engine.getOrder("ORD-5002");
      const invoices = engine.getInvoices("ORD-5002");

      expect(res.success).toBe(true);
      expect(order.status).toBe("processing");
      expect(invoices.length).toBe(1);
      expect(invoices[0].state).toBe("paid");
      expect(invoices[0].createdAt).toBe(T1);
      expect(order.updatedAt).toBe(T1);
    });

    // Assertion 25: Atomic Failure Integrity (Zero Orphan Invoices)
    test("Assert 25: Failed checkout (out of stock) must create zero invoices and leave order in pending_payment", async () => {
      await expect(
        engine.confirmCheckout("ORD-MULTI", {
          paymentMethod: "STRIPE",
          captureImmediately: true,
        }),
      ).rejects.toThrow();

      expect(engine.getInvoices("ORD-MULTI").length).toBe(0);
      expect(engine.getOrder("ORD-MULTI").status).toBe("pending_payment");
    });
  });
});
