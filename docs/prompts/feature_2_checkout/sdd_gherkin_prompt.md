Feature: Enterprise E-Commerce Checkout & Payment Processing (Concurrency, TOCTOU & Atomic Integrity)
As an enterprise e-commerce checkout engine
I want to enforce strict transactional invariants, concurrency locks, and idempotency guarantees
So that double-spending, inventory overselling, and invalid state mutations are completely prevented.

Background:
Given the checkout engine maintains isolated stores for orders, inventory, giftCards, invoices, activeSessions, and idempotencyLogs
And all asynchronous state transitions must execute atomically using mutex/lock mechanisms to prevent race conditions

# --- 1. Concurrent Checkout & Double-Payment Prevention ---

Scenario: Reject concurrent checkout sessions for the same order ID
Given Order "ORD-1001" exists with status "pending_payment" and total 100.00
And "Tab-A" has already acquired an active payment session lock for "ORD-1001"
When "Tab-B" simultaneously submits a payment initiation request for "ORD-1001"
Then the request from "Tab-B" must be rejected with status 409 and error code "SESSION_CONFLICT"
And Order "ORD-1001" must not transition to "processing" twice

# --- 2. TOCTOU Race Condition & Overselling Prevention ---

Scenario: Prevent inventory overselling during simultaneous checkouts for the last stock unit
Given Product "SKU-100" has available stock quantity = 1 and reserved quantity = 0
And "User-A" and "User-B" each have valid pending orders for 1 unit of "SKU-100"
When "User-A" and "User-B" trigger checkout confirmation simultaneously (Promise.all)
Then exactly one checkout must succeed and deduct stock to 0
And the second checkout must fail with status 409 and error code "OUT_OF_STOCK"
And the final stock quantity for "SKU-100" must be 0 (never negative)

# --- 3. Idempotency Key Enforcement (Double-Spending Prevention) ---

Scenario: Prevent duplicate charges on retried payment requests with the same idempotency key
Given Order "ORD-1002" is in "pending_payment" state with amount 75.00
And a payment request with idempotencyKey "IDEMP-999" has already been processed and captured
When a duplicate payment capture request arrives with the exact same idempotencyKey "IDEMP-999"
Then the system must NOT charge the customer a second time
And must return the original successful payment transaction receipt with status 200 and flag "idempotentReplay: true"
And only one invoice record must exist for "ORD-1002"

# --- 4. Gift Card Concurrent Deduction & Zero-Floor Invariant ---

Scenario: Prevent negative gift card balance under concurrent redemptions and never issue cash change
Given Gift Card "GC-500" has a balance of 75.00
And Order "ORD-2001" (total 60.00) and Order "ORD-2002" (total 50.00) simultaneously attempt to redeem "GC-500"
When both redemption requests execute concurrently
Then only one order may successfully deduct its amount from "GC-500"
And the gift card balance must remain >= 0.00 (specifically 15.00 if ORD-2001 succeeds)
And no cash change balance must be generated when a gift card covers the full order total

# --- 5. Payment Method Eligibility Filtering ---

Scenario: Filter available payment methods by shipping country, currency, and order total
Given "Cash on Delivery" (COD) is enabled only for country "LK" and max order total 500.00
And "Stripe Card" is enabled globally for currencies ["USD", "LKR"]
When available payment methods are requested for shipping country "IN" and currency "USD" with total 120.00
Then "Cash on Delivery" must be excluded from the returned list
And "Stripe Card" must be included
And the response must succeed with status 200 without throwing server errors

# --- 6. Synchronous Tax & Shipping Recalculation ---

Scenario: Invalidate cached shipping rates and recalculate tax synchronously on address change
Given Checkout Session "CHK-301" has shipping address state "California" (tax rate 8.5%) and cached shipping rate 8.99
And the cart subtotal is 100.00 (initial tax 8.50, total 117.49)
When the customer updates the shipping address to state "Oregon" (tax rate 0%) and adds an item worth 50.00
Then the cached shipping rate of 8.99 must be invalidated and recalculated
And the tax amount must synchronously update to 0.00 before payment step rendering
And attempting to pay using stale totals must be rejected with error code "STALE_CHECKOUT_TOTALS"

# --- 7. 3DS / OTP Challenge Timeout & Stock Release ---

Scenario: Revert order to pending_payment and release reserved stock on OTP timeout
Given Order "ORD-4001" is in "awaiting_3ds" state with 2 units of "SKU-200" temporarily reserved
And the OTP challenge window is configured to 15 minutes
When 16 minutes elapse without customer OTP confirmation and timeout handler executes
Then the payment intent status must be set to "cancelled"
And Order "ORD-4001" status must revert to "pending_payment"
And the 2 reserved units of "SKU-200" must be released back to available stock

# --- 8. Order Status Transition Guard & Atomic Invoicing ---

Scenario: Block backward state transitions from complete and ensure atomic invoice creation
Given Order "ORD-5001" is in "complete" state
When an API call attempts to transition "ORD-5001" status back to "processing"
Then the operation must fail with status 422 and error code "STATE_TRANSITION_INVALID"
And Order "ORD-5001" status must remain "complete"

Scenario: Atomically generate paid invoice and update order status on payment capture
Given Order "ORD-5002" uses a capture-immediately payment method and is in "pending_payment" state
When the payment capture confirmation is processed at timestamp T1
Then an Invoice record must be created with state "paid" and orderId "ORD-5002"
And Order "ORD-5002" status must transition to "processing"
And both the Invoice creation and Order status update must succeed atomically
