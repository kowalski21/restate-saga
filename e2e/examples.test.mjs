// Exercise the packed package exclusively through Restate ingress and worker logs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ingress = "http://127.0.0.1:" + (process.env.SAGA_INGRESS_PORT || 8080);
const compose = fileURLToPath(new URL("compose.yaml", import.meta.url));

async function call(path, body, headers = {}) {
  const response = await fetch(ingress + "/" + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(path + " " + response.status + " " + text);
  return text ? JSON.parse(text) : undefined;
}

function logs(worker) {
  return execFileSync("docker", ["compose", "-f", compose, "logs", "--no-color", worker], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

const order = {
  customerId: "customer",
  items: ["sku"],
  amount: 25,
  address: "Accra",
  cardToken: "demo",
};

test("01 checkout deduplicates a retry and rolls back payment before inventory", async () => {
  const input = { ...order, productId: "sku", quantity: 1, currency: "GHS" };
  const headers = { "idempotency-key": randomUUID() };
  const run = "CheckoutWorkflow/run";
  const receipt = await call(run, input, headers);
  assert.ok(receipt.paymentId && receipt.reservationId && receipt.trackingNumber);
  assert.deepEqual(await call(run, input, headers), receipt);
  const offset = logs("checkout").length;
  await assert.rejects(call(run, { ...input, address: "FAIL" }), /Invalid shipping address/);
  assert.match(logs("checkout").slice(offset), /Refunded 25 for payment.*Released reservation/s);
});

test("02 registration accepts valid input and deletes the user on subscription failure", async () => {
  const run = "RegistrationWorkflow/run";
  const user = { email: "demo@example.org", password: "fixture-only", plan: "basic" };
  assert.ok((await call(run, user)).subscriptionId);
  await assert.rejects(call(run, { ...user, email: "invalid" }), /Invalid email format/);
  const offset = logs("registration").length;
  await assert.rejects(call(run, { ...user, plan: "INVALID" }), /Invalid subscription plan/);
  assert.match(logs("registration").slice(offset), /Deleted user user_/);
});

test("03 composed order runs nested payment and shipping", async () => {
  const result = await call("OrderWorkflow/run", order);
  assert.ok(result.orderId && result.paymentId && result.shipmentId);
  assert.ok((await call("PaymentWorkflow/run", order)).paymentId);
  assert.ok((await call("ShippingWorkflow/run", { ...order, orderId: result.orderId })).shipmentId);
});

test("04 wallet restores both balance and history after failed exchange", async () => {
  const wallet = "Wallet/" + randomUUID() + "/";
  await call(wallet + "initialize", { initialBalance: 50 });
  await call(wallet + "deposit", { amount: 20 });
  await call(wallet + "withdraw", { amount: 10 });
  const history = await call(wallet + "getHistory");
  await assert.rejects(
    call(wallet + "exchange", { fromAmount: 20, toAmount: 0, rate: 0 }),
    /Invalid amount/
  );
  assert.deepEqual(await call(wallet + "getBalance"), { balance: 60 });
  assert.deepEqual(await call(wallet + "getHistory"), history);
});

test("05 hybrid and strict steps complete a booking", async () => {
  const booking = await call("BookingWorkflow/run", { ...order, eventId: "event", seats: 2 });
  assert.ok(booking.bookingId && booking.paymentId && booking.confirmationCode);
});

test("06 validation, permanent failure and mapped shipping error reach the client", async () => {
  const run = "ErrorOrderWorkflow/run";
  assert.ok((await call(run, order)).transactionId);
  await assert.rejects(call(run, { ...order, items: [] }), /at least one item/);
  await assert.rejects(call(run, { ...order, items: ["OUT_1"] }), /Items unavailable/);
  await assert.rejects(
    call(run, { ...order, address: "BLOCKED" }),
    /Shipping address is not allowed/
  );
});

test("07 container workflow compensates an order above the payment limit", async () => {
  const run = "ContainerOrderWorkflow/run";
  const input = { ...order, items: [{ productId: "sku", quantity: 1 }] };
  assert.ok((await call(run, input)).paymentId);
  const offset = logs("container").length;
  await assert.rejects(call(run, { ...input, amount: 11000 }), /Amount exceeds limit/);
  assert.match(logs("container").slice(offset), /Deleted order/);
});

async function approve(service, approved) {
  const path = service + "/" + randomUUID();
  const [result] = await Promise.all([
    call(path + "/run", { orderId: "order", amount: 25 }),
    call(path + "/approve", { approved }),
  ]);
  return result;
}

test("08 Directus factory nests payment, rolls it back and accepts approval", async () => {
  const run = "DirectusOrderWorkflow/run";
  assert.ok((await call(run, order)).shipmentId);
  assert.ok(
    (await call("DirectusPaymentWorkflow/run", { orderId: "order", amount: 25 })).paymentId
  );
  const offset = logs("directus").length;
  await assert.rejects(call(run, { ...order, address: "FAIL" }), /Invalid address/);
  assert.match(logs("directus").slice(offset), /\[payments\] Updated.*\[orders\] Deleted/s);
  assert.ok((await approve("ApprovalWorkflow", true)).paymentId);
  await assert.rejects(approve("ApprovalWorkflow", false), /Order rejected/);
});

test("09 scoped checkout, nested payment and approval signals", async () => {
  assert.ok((await call("ScopedCheckout/run", order)).shipmentId);
  assert.ok((await call("OrderWithNestedPayment/run", order)).paymentId);
  assert.equal((await approve("ScopedApproval", true)).approved, true);
  await assert.rejects(approve("ScopedApproval", false), /Order rejected/);
});

test("10 coroutine computes the quoted price", async () => {
  assert.equal(await call("QuoteService/run", "sku"), 85);
});

test("11 concurrent checkouts, idempotent release and declined payment", async () => {
  const productId = randomUUID();
  const path = "Inventory/" + productId + "/";
  await call(path + "initialize", 3);
  const checkout = () => call("InventoryCheckout/run", { productId, quantity: 1 });
  const results = await Promise.allSettled(Array.from({ length: 8 }, checkout));
  const accepted = results.filter((r) => r.status === "fulfilled");
  assert.equal(accepted.length, 3);
  for (const r of results)
    if (r.status === "rejected") assert.match(r.reason.message, /Insufficient inventory/);
  assert.equal(await call(path + "available"), 0);
  const id = accepted[0].value.reservationId;
  await call(path + "release", id);
  await call(path + "release", id);
  assert.equal(await call(path + "available"), 1);
  await assert.rejects(
    call("InventoryCheckout/run", { productId, quantity: 1, simulateDecline: true }),
    /Payment declined/
  );
  assert.equal(await call(path + "available"), 1);
});

test("a suspended approval resumes after its worker restarts", async () => {
  const path = "ScopedApproval/" + randomUUID();
  const { invocationId } = await call(path + "/run/send", { orderId: "restart-test" });
  assert.match(invocationId, /^inv_[a-zA-Z0-9]+$/);
  const admin = "http://127.0.0.1:" + (process.env.SAGA_ADMIN_PORT || 9070);
  let status;
  for (let attempt = 0; attempt < 150; attempt++) {
    const response = await fetch(admin + "/query", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        query: "SELECT status FROM sys_invocation WHERE id = '" + invocationId + "'",
      }),
      signal: AbortSignal.timeout(3000),
    });
    assert.ok(response.ok);
    status = (await response.json()).rows[0]?.status;
    if (status === "suspended") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(status, "suspended");
  execFileSync("docker", ["compose", "-f", compose, "restart", "-t", "2", "scoped"]);
  await call(path + "/approve", { approved: true });
  const attached = await fetch(ingress + "/restate/workflow/" + path + "/attach", {
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(attached.status, 200);
  assert.deepEqual(await attached.json(), { orderId: "restart-test", approved: true });
});
