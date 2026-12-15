# @kowalski21/restate-saga

[![GitHub](https://img.shields.io/badge/GitHub-kowalski21%2Frestate--saga-blue?logo=github)](https://github.com/kowalski21/restate-saga)

**restate-saga** is a TypeScript business transaction orchestration library built on [Restate](https://restate.dev/), with automatic compensation, type-safe steps, and support for both plain functions and dependency injection.

## Features

- **Automatic compensation** - Terminal failures trigger registered compensations in reverse order
- **Flexible step types** - [Choose a step](#choosing-a-step) for plain results, separate rollback data, partial failures or Restate calls
- **Global error registry** - Register error classes that should always trigger compensation
- **Composable workflows** - Embed workflows within workflows using `runAsStep`
- **Virtual Object support** - Saga pattern for stateful keyed entities
- **Dependency Injection** - Container-aware workflows with Awilix for per-request contexts (Directus, etc.) via `defineSagaFactory`
- **Type-safe** - Full TypeScript support with type inference helpers

## Installation

```bash
npm install @kowalski21/restate-saga
```

**Peer dependency:** Requires `@restatedev/restate-sdk` ^1.10.0

## Quick Start

Use `createSagaResultStep` when an external action returns everything needed to undo it.
Type the input once. TypeScript infers the result, compensation argument and workflow output.

This example uses plain services without a dependency injection container. Replace the
two `declare const` declarations with imports from your application. It assumes both
services can report a definitive outcome for each operation.

```typescript
import { createSagaResultStep, createSagaWorkflow } from "@kowalski21/restate-saga";

type Order = { productId: string; quantity: number; amount: number };

declare const inventory: {
  reserve(productId: string, quantity: number): Promise<{ reservationId: string }>;
  release(id: string): Promise<void>;
};
declare const payments: {
  charge(amount: number): Promise<{ paymentId: string }>;
  refund(id: string): Promise<void>;
};

const reserve = createSagaResultStep({
  name: "ReserveInventory",
  run: (order: Order) => inventory.reserve(order.productId, order.quantity),
  compensate: ({ reservationId }) => inventory.release(reservationId),
});

const charge = createSagaResultStep({
  name: "ChargePayment",
  run: (amount: number) => payments.charge(amount),
  compensate: ({ paymentId }) => payments.refund(paymentId),
});

export const checkout = createSagaWorkflow("Checkout", async (saga, order: Order) => {
  const reservation = await reserve(saga, order);
  const payment = await charge(saga, order.amount);
  return { ...reservation, ...payment };
});
```

**Result steps register compensation only after success.** If charging fails permanently,
the reservation is released. If a charge could succeed externally before the provider
throws, use `createSagaStep` with an idempotency key and a compensator that handles the
original input. Keep `createSagaStepStrict` when rollback needs different data from the output.

## Compose and test a workflow

Use `sagaWorkflow(name, firstStep)` for a linear sequence. Each `.step()` receives
the previous output and shares the rollback stack. Use `.map()` for deterministic
transformations of the previous output and original input. Restate can replay those
transformations. Put external operations in steps.

```typescript
import { TerminalError } from "@restatedev/restate-sdk";
import { createSagaResultStep, sagaWorkflow } from "@kowalski21/restate-saga";
import { createSagaTest } from "@kowalski21/restate-saga/testing";

const released: string[] = [];
const hold = createSagaResultStep({
  name: "Hold",
  run: async (order: { id: string; amount: number }) => order.id,
  compensate: async id => { released.push(id); },
});
const pay = createSagaResultStep({
  name: "Pay",
  run: async (amount: number) => {
    if (amount <= 0) throw new TerminalError("Invalid amount");
    return { paid: amount };
  },
});

const checkout = sagaWorkflow("Checkout", hold)
  .map((_id, order) => order.amount)
  .step(pay)
  .build({ compensationPolicy: { onFailure: "continue" } });

const test = createSagaTest();
try {
  await test.run(checkout, { id: "A1", amount: 0 });
} catch (error) {
  if (!(error instanceof TerminalError)) throw error;
}
console.log(test.calls); // ["Hold", "Pay", "compensate:Hold"]
console.log(released);   // ["A1"]
```

Builders are immutable. `.build(options)` returns the same service type as
`createSagaWorkflow`, including `runAsStep`. Use a handler directly for branching or loops.

### Local tests

Run `npm run test:unit` without Docker. The optional `/testing` export uses no test
framework. Pass a step, handler or built saga service and its input to `test.run`.
Each run gets a fresh rollback stack. The runner accumulates `calls` and `events`
across runs. Service options apply unless overridden in `createSagaTest(options)`.
Set `invocationId` for deterministic idempotency keys.

**Callbacks execute for real.** Inject fake dependencies. The runner executes each
`ctx.run` once and supplies a request ID and console. Use the Docker integration suite
for retries, replay, cancellation, state, RPCs and timers.

### Typed rollback data and diagnostics

Hybrid steps keep their existing compensation arguments. The status argument now
includes a discriminated `source` and `data` pair.

| Source | Type of status.data | When it applies |
| --- | --- | --- |
| `input` | Original input | The action threw or supplied no compensation data |
| `response` | Compensation data | The action supplied data, including a partial failure |

Check `status.source` to narrow `status.data`. Check `status.failed` separately to
learn whether the action succeeded. See the [checkout example](examples/01-basic-checkout.ts).
The same status is available in context and container steps.

On `rollbackFinished`, each terminal failure includes the registration `index`,
`error` and optional `stepName`. Directly registered callbacks may have no name.
Use the index to distinguish repeated calls to the same step.

### Container result steps

Use `createContainerResultStep<Services>()` or the scoped factory's
`createResultStep`. They infer the rollback argument from the successful result.

```typescript
import { createContainerResultStep } from "@kowalski21/restate-saga";

type Services = {
  charge(amount: number): Promise<{ id: string }>;
  refund(id: string): Promise<void>;
};
const charge = createContainerResultStep<Services>()({
  name: "Charge",
  run: ({ services }, amount: number) => services.charge(amount),
  compensate: ({ services }, payment) => services.refund(payment.id),
});
```

## Core Concepts

### Saga Pattern

A saga records how to undo completed work. A terminal failure starts rollback in reverse registration order. The [rollback policy](#retry-and-rollback) controls what happens if a compensation fails permanently.

```
Step 1 → Step 2 → Step 3 (fails!)
                    ↓
         Compensate 2 ← Compensate 1
```

### Choosing a step

| Helper | What `run` returns | What compensation receives | Registration |
| --- | --- | --- | --- |
| `createSagaResultStep` | A plain result | The same result | After success |
| `createSagaStepStrict` | `StepResponse` | Separate rollback data | After success |
| `createSagaStep` | `StepResponse` | Rollback data if supplied, otherwise the input | Before execution |
| `createSagaContextStep` | `StepResponse` | The same fallback as a hybrid step, plus access to `ctx` | Before execution |
| [`createSagaObjectStep`](#calling-a-virtual-object) | A plain result | The keyed client, original input and result when available | Before execution |

The first three helpers wrap external work in `ctx.run`. Use a [context step](#durable-context-operations)
for Restate state, timers and service calls. All five allow you to omit `compensate`.

#### How `createSagaResultStep` works

In the [checkout example](#quick-start), `reserve(saga, order)` gives the workflow
the reservation returned by `inventory.reserve`. If that result is
`{ reservationId: "res_123" }`, the saga also saves it for rollback. TypeScript
infers the type of the `compensate` argument from `run`.

| Checkout outcome | What happens to the reservation |
| --- | --- |
| Checkout succeeds | The reservation stays in place. |
| Reservation itself fails permanently | This step has no successful result, so it registers no release. |
| Payment encounters a retryable error | The reservation stays in place during retries. |
| Payment fails permanently or cancellation triggers rollback after reservation | The saga calls `inventory.release("res_123")` when rollback reaches this step. |

Under the hood, a result step uses the strict step implementation with
`new StepResponse(result, result)`. The first value goes to the workflow and the
second goes to compensation. Return only the fields you need in the durable result.

#### `createSagaStepStrict` for separate rollback data

Suppose checkout needs a reservation ID, but the inventory provider requires a
separate release token to undo it. Keep the token out of the workflow output.

```typescript
import { createSagaStepStrict, StepResponse } from "@kowalski21/restate-saga";

declare const inventory: {
  hold(sku: string): Promise<{ id: string; releaseToken: string }>;
  release(token: string): Promise<void>;
};

const hold = createSagaStepStrict({
  name: "HoldInventory",
  run: async ({ input: sku }: { input: string }) => {
    const { id, releaseToken } = await inventory.hold(sku);
    return new StepResponse({ reservationId: id }, { releaseToken });
  },
  compensate: ({ releaseToken }) => inventory.release(releaseToken),
});
```

#### `createSagaStep` for partial or uncertain outcomes

A payment provider might accept a charge just before the connection drops.
A result step cannot register a refund without a successful response. A hybrid
step registers compensation first, so it can reconcile the charge by its original
idempotency key if the failure becomes terminal.

```typescript
import { createSagaStep, StepResponse } from "@kowalski21/restate-saga";

type Charge = { amount: number; idempotencyKey: string };
type Receipt = { paymentId: string };

declare const payments: {
  charge(input: Charge): Promise<Receipt>;
  refundOnce(paymentId: string): Promise<void>;
  reconcileAndRefundIfCharged(key: string): Promise<void>;
};

const charge = createSagaStep<Charge, Receipt, Receipt>({
  name: "ChargePayment",
  run: async ({ input }) => {
    const receipt = await payments.charge(input);
    return new StepResponse(receipt, receipt);
  },
  compensate: async (_, status) => {
    if (status.source === "response") {
      await payments.refundOnce(status.data.paymentId);
    } else {
      await payments.reconcileAndRefundIfCharged(status.data.idempotencyKey);
    }
  },
});
```

If the provider reports a partial failure with a known payment ID, return
`StepResponse.permanentFailure("Capture failed", { paymentId })`. The hybrid
compensator receives that data with `source: "response"` and `failed: true`.

### Steps Without Compensation

For a read-only lookup, omit `compensate`. The result is still journaled.

```typescript
import { createSagaResultStep } from "@kowalski21/restate-saga";

declare const catalog: { getPrice(sku: string): Promise<number> };

const getPrice = createSagaResultStep({
  name: "GetPrice",
  run: (sku: string) => catalog.getPrice(sku),
});
```

### Global Error Registry

Register error classes that should always trigger compensation without retrying:

```typescript
import { registerTerminalErrors } from "@kowalski21/restate-saga";

class ValidationError extends Error {}
class NotFoundError extends Error {}

registerTerminalErrors([ValidationError, NotFoundError]);

// Now any step that throws these will trigger compensation
const myStep = createSagaStep({
  name: "MyStep",
  run: async ({ input }) => {
    throw new ValidationError("Invalid input"); // → Triggers compensation
  },
});
```

### Composing Workflows

Use `runAsStep` to embed a workflow within another, sharing the compensation context:

```typescript
const paymentWorkflow = createSagaWorkflow("PaymentWorkflow", async (saga, input) => {
  const auth = await authorizePayment(saga, input);
  const capture = await capturePayment(saga, { authId: auth.id });
  return { paymentId: capture.id };
});

const orderWorkflow = createSagaWorkflow("OrderWorkflow", async (saga, input) => {
  const order = await createOrder(saga, input);

  // Payment workflow's compensations join this saga
  const payment = await paymentWorkflow.runAsStep(saga, { amount: order.total });

  // If shipping fails, both order AND payment are compensated
  const shipment = await createShipment(saga, { orderId: order.id });

  return { orderId: order.id, paymentId: payment.paymentId };
});
```

### Durable context operations

The SDK [forbids context operations inside ctx.run](https://docs.restate.dev/develop/ts/durable-steps).
Move those operations into a context step. Its callbacks replay, so journal external effects
individually with `ctx.run`. A context step's compensation receives `{ ctx, failed }` as
its second argument. When a step fails before returning data, the compensator receives
the original input. See the [wallet](examples/04-virtual-object.ts) for a state snapshot and restore.

Use `sagaIdempotencyKey(saga.ctx, "reserve:" + itemId)` in the handler to derive a
stable key for an external request. Give each logical operation a distinct label,
including an index for repeated items. Pass the key into the external step and use it
with a provider that enforces idempotency.

For durable coroutines, install `@restatedev/restate-sdk-gen` alongside the matching SDK.
The [quote example](examples/10-coroutine.ts) calls `execute(ctx, operation)` inside a
context step. Its two journal entries share one saga step. Use separate steps when
operations require independent rollback. See [Restate coroutines](https://docs.restate.dev/develop/ts/concurrent-tasks).

### Retry and rollback

External steps accept `options.retry` and `options.compensationRetry`. Compensation
inherits the forward retry policy by default. Both validate `maxRetryAttempts` at
definition time as an integer from 0 through 4294967295. Five attempts include the
first execution and up to four retries. Omit the field to leave attempts uncapped.
Workflow-level `retryPolicy.maxAttempts` is separate.

Pass the following options to a saga service, workflow or virtual object to continue
after a terminal rollback failure.

```typescript
import type { SagaWorkflowOptions } from "@kowalski21/restate-saga";

const options: SagaWorkflowOptions = {
  compensationPolicy: { onFailure: "continue" },
  onSagaEvent(event) {
    if (event.type === "rollbackFinished" && event.failures.length) {
      console.error(event.cause, event.failures, event.remaining);
    }
  },
};
```

The default `"stop"` policy stops at the first terminal rollback failure. Both
policies preserve the original terminal cause and log failed compensations.
Failure indices are zero-based registration positions. Retryable failures propagate
to Restate. Map business errors with `asTerminalError` at the handler or step level.
Nested workflows apply their own mapping and share the parent's rollback policy.

Observers receive synchronous `started`, `completed`, `compensating` and
`rollbackFinished` notifications. Events can repeat on replay. Use them for diagnostics
and keep business side effects in durable steps. Awilix scopes are also reconstructed
on each attempt. Nested operations share that attempt's scope.

### Calling Restate Services

Saga workflows can call other Restate services, Virtual Objects, and workflows using the typed client helpers.

#### Calling a Restate Service

Use `serviceClient` to call regular Restate services from within a saga step:

```typescript
import { createSagaContextStep, StepResponse, serviceClient } from "@kowalski21/restate-saga";
import { inventoryService } from "./services/inventory.js";

const checkAndReserve = createSagaContextStep({
  name: "CheckAndReserve",
  run: async ({ ctx, input }) => {
    // Call an external Restate service
    const inventory = serviceClient(ctx, inventoryService);
    const stock = await inventory.checkStock({ productId: input.productId });

    if (stock.available < input.quantity) {
      return StepResponse.permanentFailure("Insufficient stock", null);
    }

    const reservation = await inventory.reserve({
      productId: input.productId,
      quantity: input.quantity,
    });

    return new StepResponse(
      { reservationId: reservation.id },
      { reservationId: reservation.id }
    );
  },
  compensate: async (data) => {
    // Compensation logic...
  },
});
```

#### Calling a Virtual Object

Use `createSagaObjectStep` to bind a step to a Virtual Object key. The helper
provides a typed client for both the forward action and rollback. Return a plain
result. Restate journals the object calls directly, outside `ctx.run`.

In the [inventory example](examples/11-inventory.ts), each product ID selects
a stock counter. Exclusive handlers serialize updates to that product. Different
product keys can progress independently.

```typescript
import { createSagaObjectStep } from "@kowalski21/restate-saga";
import { inventory } from "./examples/11-inventory.js";

type ReserveInput = {
  productId: string;
  reservationId: string;
  quantity: number;
};

const reserveInventory = createSagaObjectStep({
  name: "ReserveInventory",
  object: inventory,
  key: (input: ReserveInput) => input.productId,
  run: ({ client, input }) =>
    client.reserve({
      reservationId: input.reservationId,
      quantity: input.quantity,
    }),
  compensate: ({ client, input }) => client.release(input.reservationId),
});
```

Call `reserveInventory(saga, input)` from a workflow. Register both the workflow
and the object with Restate. Use `defineSagaVirtualObject` or a native
`restate.object` definition for typed methods.

- `key(input)` must be deterministic. The helper selects the client once per
  execution attempt and reuses it during rollback. Treat the input as immutable.
- Both callbacks receive `client`, `input`, `key` and `ctx`. Compensation also
  receives `failed` and `result`. If `run` threw, `failed` is true and `result`
  is undefined. Otherwise `result` is the returned value.
- Compensation is registered **before** the object call. Make release safe to
  repeat, even if the reservation never completed. Use a unique, stable ID for
  each logical reservation, including a line ID for multi-item checkouts.

**Exclusive access lasts for one object handler.** Other checkouts can reserve
stock while payment is pending. If two customers reserve 10 and 20 units from
100, releasing the first hold leaves 80. Restoring a snapshot of 100 would
erase the second customer's reservation.

The example keeps released IDs to reject late duplicate requests. For production,
plan retention for these records and recovery for abandoned holds.

#### Remote Workflow Calls vs runAsStep

There are two ways to call another saga workflow:

| Method | Compensation | Use When |
|--------|--------------|----------|
| `workflowClient` | Independent - child handles its own rollback | Workflows should succeed/fail independently |
| `runAsStep` | Shared - child's compensations join parent | All-or-nothing transaction across workflows |

**Remote call (independent compensation):**

```typescript
import { workflowClient } from "@kowalski21/restate-saga";
import { notificationWorkflow } from "./workflows/notification.js";

const orderWorkflow = createSagaWorkflow("OrderWorkflow", async (saga, input) => {
  const order = await createOrder(saga, input);

  // Remote call - if notification fails, it handles its own compensation
  // Order workflow continues or fails independently
  const notifyClient = workflowClient(saga.ctx, notificationWorkflow);
  await notifyClient.run({ userId: input.userId, message: "Order created" });

  return { orderId: order.id };
});
```

**Embedded call (shared compensation):**

```typescript
import { paymentWorkflow } from "./workflows/payment.js";

const orderWorkflow = createSagaWorkflow("OrderWorkflow", async (saga, input) => {
  const order = await createOrder(saga, input);

  // Embedded - payment compensations join this saga's stack
  // If shipping fails later, payment is also rolled back
  const payment = await paymentWorkflow.runAsStep(saga, { amount: order.total });

  const shipment = await createShipment(saga, { orderId: order.id });

  return { orderId: order.id, paymentId: payment.paymentId };
});
```

#### Fire-and-Forget Calls

Use send clients for async calls that don't wait for completion:

```typescript
import { createSagaContextStep, StepResponse, serviceSendClient, workflowSendClient, objectSendClient } from "@kowalski21/restate-saga";

const completeOrder = createSagaContextStep({
  name: "CompleteOrder",
  run: async ({ ctx, input }) => {
    // Fire-and-forget: send email notification
    const email = serviceSendClient(ctx, emailService);
    await email.send({ to: input.email, template: "order-complete" });

    // Fire-and-forget: trigger analytics workflow
    const analytics = workflowSendClient(ctx, analyticsWorkflow);
    await analytics.run({ event: "order_completed", orderId: input.orderId });

    // Fire-and-forget: update user stats object
    const userStats = objectSendClient(ctx, userStatsObject, input.userId);
    await userStats.incrementOrderCount();

    return new StepResponse({ completed: true }, null);
  },
});
```

### Virtual Objects

Create stateful entities with saga support:

```typescript
import { createSagaVirtualObject } from "@kowalski21/restate-saga";

const wallet = createSagaVirtualObject(
  "Wallet",
  {
    // Exclusive handlers with saga support
    transfer: async (saga, ctx, input) => {
      const debit = await debitAccount(saga, { amount: input.amount });
      const credit = await creditAccount(saga, { toAccount: input.to, amount: input.amount });
      return { success: true };
    },
  },
  {
    // Shared handlers (read-only, no saga)
    getBalance: async (ctx) => {
      return await ctx.get("balance") || 0;
    },
  }
);
```

### Inferring virtual object clients

Use `defineSagaVirtualObject` for a client with autocomplete for exclusive and shared
handlers. It uses the same runtime as `createSagaVirtualObject`. Existing definitions
can keep their current factory and type arguments.

```typescript
import { defineSagaVirtualObject, objectClient } from "@kowalski21/restate-saga";
import type { Context } from "@restatedev/restate-sdk";

const counter = defineSagaVirtualObject("Counter", {
  add: async (_saga, ctx, amount: number) => {
    const total = ((await ctx.get<number>("total")) ?? 0) + amount;
    ctx.set("total", total);
    return total;
  },
}, {
  read: async ctx => (await ctx.get<number>("total")) ?? 0,
});

async function update(ctx: Context) {
  const client = objectClient(ctx, counter, "orders");
  await client.add(1);
  return client.read(); // inferred number after awaiting
}
```

With a Restate ingress client, use `ingress.objectClient(counter, "orders")` directly.
To share types across packages, export `InferObjectType<typeof counter>`.

## External Client Usage

Use `InferServiceType` to create a type-safe client with `@restatedev/restate-sdk-clients`.

See [01-basic-checkout.ts](./examples/01-basic-checkout.ts) for a complete example.

```typescript
// examples/01-basic-checkout.ts
import { createSagaWorkflow, InferServiceType } from "@kowalski21/restate-saga";

export const checkoutWorkflow = createSagaWorkflow(
  "CheckoutWorkflow",
  async (saga, input: { productId: string; quantity: number; amount: number; ... }) => {
    const inventory = await reserveInventory(saga, { ... });
    const payment = await chargePayment(saga, { ... });
    const shipment = await createShipment(saga, { ... });
    return { reservationId, paymentId, trackingNumber };
  }
);

// Export the type for external clients
export type CheckoutWorkflow = InferServiceType<typeof checkoutWorkflow>;
```

```typescript
// client.ts
import * as clients from "@restatedev/restate-sdk-clients";
import type { CheckoutWorkflow } from "./examples/01-basic-checkout.js";

const restateClient = clients.connect({ url: "http://localhost:8080" });

// Type-safe client usage - name is constrained to "CheckoutWorkflow"
const result = await restateClient
  .serviceClient<CheckoutWorkflow>({ name: "CheckoutWorkflow" })
  .run({ productId: "89", quantity: 34, amount: 40 });

// TypeScript error if you use the wrong name:
// .serviceClient<CheckoutWorkflow>({ name: "WrongName" })
// Error: Type '"WrongName"' is not assignable to type '"CheckoutWorkflow"'
```

## Container-Aware Workflows (Dependency Injection)

For applications like Directus where services need per-request context (accountability, schema), use the container-aware workflow pattern with Awilix.

### Basic Container Workflow

```typescript
import { createContainer, asValue } from "awilix";
import {
  createContainerWorkflow,
  createContainerStep,
  StepResponse,
} from "@kowalski21/restate-saga";

// 1. Define your services type
interface AppServices {
  ordersService: ItemsService;
  inventoryService: ItemsService;
  database: Knex;
}

// 2. Create container-aware steps
const createOrder = createContainerStep<AppServices>()({
  name: "CreateOrder",
  run: async (saga, input: { userId: string; items: any[] }) => {
    // saga.services is typed and available
    const orderId = await saga.services.ordersService.createOne({
      user: input.userId,
      items: input.items,
    });
    return new StepResponse({ orderId }, { orderId });
  },
  compensate: async (saga, data) => {
    // saga.services available in compensation too
    if ("orderId" in data) {
      await saga.services.ordersService.deleteOne(data.orderId);
    }
  },
});

// 3. Create and configure container
const container = createContainer<AppServices>();
container.register({
  ordersService: asValue(new ItemsService("orders", context)),
  inventoryService: asValue(new ItemsService("inventory", context)),
  database: asValue(knex),
});

// 4. Create workflow with container
const orderWorkflow = createContainerWorkflow(
  container,
  "OrderWorkflow",
  async (saga, input: { userId: string; items: any[] }) => {
    const order = await createOrder(saga, input);
    return { orderId: order.orderId };
  }
);

// 5. Register with Restate
restate.endpoint().bind(orderWorkflow).listen();
```

### Scoped Workflow Factory (Recommended for Directus)

The `defineSagaFactory` pattern lets you define scope creation logic once and reuse it across all workflows. This is the recommended approach for Directus and similar applications.

```typescript
import { createContainer, asValue, asFunction } from "awilix";
import { defineSagaFactory, StepResponse } from "@kowalski21/restate-saga";

// =============================================================================
// 1. Define Cradle Types
// =============================================================================

// Root cradle - app-level singletons
interface RootCradle {
  knex: Knex;
  logger: Logger;
}

// Scoped cradle - request-specific services
interface AppCradle extends RootCradle {
  accountability: Accountability | null;
  schema: SchemaOverview;
  ordersService: ItemsService;
  paymentsService: ItemsService;
  shipmentsService: ItemsService;
}

// Context passed in workflow input
interface DirectusContext {
  accountability: Accountability | null;
  schema: SchemaOverview;
}

// =============================================================================
// 2. Define Factory (once per application)
// =============================================================================

export const { createWorkflow, createStep } = defineSagaFactory<RootCradle, AppCradle>({
  // Called per-workflow invocation to create scoped container
  createScope: (rootContainer, input: { _ctx?: DirectusContext }) => {
    const ctx = input._ctx!;
    const scope = rootContainer.createScope<AppCradle>();

    // Register request-specific values
    scope.register({
      accountability: asValue(ctx.accountability),
      schema: asValue(ctx.schema),
    });

    // Register services that depend on request context
    scope.register({
      ordersService: asFunction(({ knex, schema, accountability }) =>
        new ItemsService("orders", { knex, schema, accountability })
      ).scoped(),
      paymentsService: asFunction(({ knex, schema, accountability }) =>
        new ItemsService("payments", { knex, schema, accountability })
      ).scoped(),
      shipmentsService: asFunction(({ knex, schema, accountability }) =>
        new ItemsService("shipments", { knex, schema, accountability })
      ).scoped(),
    });

    return scope;
  },

  // Optional: control scope disposal (default: true)
  disposeScope: true,
});

// =============================================================================
// 3. Define Steps (types inferred from factory)
// =============================================================================

const createOrder = createStep({
  name: "CreateOrder",
  run: async (saga, input: { customerId: string; items: unknown[] }) => {
    // saga.services is AppCradle - fully typed!
    const order = await saga.services.ordersService.createOne({
      customer: input.customerId,
      items: input.items,
      status: "pending",
    });
    saga.services.logger.info(`Order created: ${order.id}`);
    return new StepResponse({ orderId: order.id }, { orderId: order.id });
  },
  compensate: async (saga, data) => {
    if ("orderId" in data) {
      await saga.services.ordersService.deleteOne(data.orderId);
    }
  },
});

const processPayment = createStep({
  name: "ProcessPayment",
  run: async (saga, input: { orderId: string; amount: number }) => {
    const payment = await saga.services.paymentsService.createOne({
      order: input.orderId,
      amount: input.amount,
      status: "charged",
    });
    return new StepResponse({ paymentId: payment.id }, { paymentId: payment.id });
  },
  compensate: async (saga, data) => {
    if ("paymentId" in data) {
      await saga.services.paymentsService.deleteOne(data.paymentId);
    }
  },
});

// =============================================================================
// 4. Define Workflows (clean - no type annotations needed)
// =============================================================================

interface CheckoutInput {
  customerId: string;
  items: unknown[];
  amount: number;
  _ctx?: DirectusContext;
}

export const checkoutWorkflow = createWorkflow(
  "DirectusCheckout",
  async (saga, input: CheckoutInput) => {
    const order = await createOrder(saga, {
      customerId: input.customerId,
      items: input.items,
    });

    const payment = await processPayment(saga, {
      orderId: order.orderId,
      amount: input.amount,
    });

    return { orderId: order.orderId, paymentId: payment.paymentId };
  }
);

// =============================================================================
// 5. Setup (at application startup)
// =============================================================================

// Create root container with singletons
const rootContainer = createContainer<RootCradle>();
rootContainer.register({
  knex: asValue(database),
  logger: asValue(logger),
});

// Instantiate workflow with root container
const workflow = checkoutWorkflow(rootContainer);

// Register with Restate
restate.endpoint().bind(workflow).listen(9080);

// =============================================================================
// 6. Usage (in Directus endpoint)
// =============================================================================

export default defineEndpoint((router, context) => {
  router.post("/checkout", async (req, res) => {
    const result = await restateClient
      .serviceClient(workflow)
      .run({
        customerId: req.body.customerId,
        items: req.body.items,
        amount: req.body.amount,
        _ctx: {
          accountability: req.accountability,
          schema: req.schema,
        },
      });

    res.json(result);
  });
});
```

#### Scope Disposal Strategies

Control when and how scoped containers are disposed:

```typescript
const factory = defineSagaFactory<RootCradle, AppCradle>({
  createScope: ...,

  // Always dispose after workflow (default)
  disposeScope: true,

  // Never auto-dispose (manage lifecycle manually)
  disposeScope: false,

  // Only dispose on successful completion
  disposeScope: "on-success",

  // Custom disposal logic
  disposeScope: async (scope, error) => {
    if (!error) {
      await scope.dispose();
    }
    // Log errors, cleanup resources, etc.
  },
});
```

#### Nested Workflows Share Parent Scope

When calling workflow handlers directly, they share the parent's scoped container:

```typescript
// Define a reusable handler
const paymentHandler = async (
  saga: Parameters<Parameters<typeof createWorkflow>[1]>[0],
  input: { orderId: string; amount: number }
) => {
  const payment = await processPayment(saga, input);
  return { paymentId: payment.paymentId };
};

// Can also be exposed as a standalone workflow
export const paymentWorkflow = createWorkflow("Payment", paymentHandler);

// Parent workflow calls handler directly (shares scope)
export const orderWorkflow = createWorkflow(
  "Order",
  async (saga, input: OrderInput) => {
    const order = await createOrder(saga, input);

    // Direct call - shares parent's scope, compensations join parent stack
    const payment = await paymentHandler(saga, {
      orderId: order.orderId,
      amount: input.amount,
    });

    return { orderId: order.orderId, paymentId: payment.paymentId };
  }
);
```

### Factory Pattern (Per-Request Containers)

For more control over container creation, use `defineContainerWorkflow` directly:

```typescript
import {
  defineContainerWorkflow,
  defineContainerRestateWorkflow,
  createContainerStep,
  StepResponse,
} from "@kowalski21/restate-saga";

// Define your services type
interface DirectusServices {
  ordersService: ItemsService;
  customersService: ItemsService;
  paymentsService: ItemsService;
}

// Define steps (reusable across all requests)
const createOrder = createContainerStep<DirectusServices>()({
  name: "CreateOrder",
  run: async (saga, input: { customerId: string; items: any[] }) => {
    const order = await saga.services.ordersService.createOne({
      customer: input.customerId,
      items: input.items,
      status: "pending",
    });
    return new StepResponse({ orderId: order.id }, { orderId: order.id });
  },
  compensate: async (saga, data) => {
    if ("orderId" in data) {
      await saga.services.ordersService.deleteOne(data.orderId);
    }
  },
});

const processPayment = createContainerStep<DirectusServices>()({
  name: "ProcessPayment",
  run: async (saga, input: { orderId: string; amount: number }) => {
    const payment = await saga.services.paymentsService.createOne({
      order: input.orderId,
      amount: input.amount,
      status: "completed",
    });
    return new StepResponse({ paymentId: payment.id }, { paymentId: payment.id });
  },
  compensate: async (saga, data) => {
    if ("paymentId" in data) {
      await saga.services.paymentsService.updateOne(data.paymentId, {
        status: "refunded",
      });
    }
  },
});

// Define workflow factory (no container bound yet)
const createOrderWorkflow = defineContainerWorkflow<DirectusServices>()(
  "OrderWorkflow",
  async (saga, input: { customerId: string; items: any[]; amount: number }) => {
    const order = await createOrder(saga, {
      customerId: input.customerId,
      items: input.items,
    });

    const payment = await processPayment(saga, {
      orderId: order.orderId,
      amount: input.amount,
    });

    return { orderId: order.orderId, paymentId: payment.paymentId };
  }
);

// In Directus endpoint - create with request-specific container
export default defineEndpoint((router, context) => {
  router.post("/orders", async (req, res) => {
    const { accountability, schema } = req;

    // Create container with request-specific services
    const container = createContainer<DirectusServices>();
    container.register({
      ordersService: asValue(new ItemsService("orders", { schema, accountability, knex: context.database })),
      customersService: asValue(new ItemsService("customers", { schema, accountability, knex: context.database })),
      paymentsService: asValue(new ItemsService("payments", { schema, accountability, knex: context.database })),
    });

    // Create workflow instance with this container
    const workflow = createOrderWorkflow(container);

    // Register with Restate
    restate.endpoint().bind(workflow).listen(9080);

    // Or invoke via Restate client
    const client = restate.connect({ url: "http://localhost:8080" });
    const result = await client.serviceClient(workflow).run(req.body);

    res.json(result);
  });
});
```

### Nested Container Workflows

When using `runAsStep`, nested workflows inherit the parent's saga context (including services):

```typescript
// Define payment workflow factory
const createPaymentWorkflow = defineContainerWorkflow<DirectusServices>()(
  "PaymentWorkflow",
  async (saga, input: { orderId: string; amount: number }) => {
    const payment = await processPayment(saga, input);
    return { paymentId: payment.paymentId };
  }
);

// Define order workflow that nests payment
const createOrderWorkflow = defineContainerWorkflow<DirectusServices>()(
  "OrderWorkflow",
  async (saga, input) => {
    const order = await createOrder(saga, input);

    // Get payment workflow instance (must be created with same container)
    // Note: paymentWorkflow must be in scope - see setup below
    const payment = await paymentWorkflow.runAsStep(saga, {
      orderId: order.orderId,
      amount: input.amount,
    });

    return { orderId: order.orderId, paymentId: payment.paymentId };
  }
);

// Setup: create both workflows with same container
router.post("/orders", async (req, res) => {
  const container = createRequestContainer(req);

  // Create both with same container
  const paymentWorkflow = createPaymentWorkflow(container);
  const orderWorkflow = createOrderWorkflow(container);

  // Register both
  restate.endpoint()
    .bind(orderWorkflow)
    .bind(paymentWorkflow)
    .listen(9080);
});
```

**Important:** When using `runAsStep`, the nested workflow uses the parent's saga context. The container used to create the nested workflow only matters when invoked directly via Restate.

### Type Inference Helpers

Extract types from container workflows for use with clients:

```typescript
import {
  InferContainerServiceType,
  InferContainerCradle,
  InferContainerInput,
  InferContainerOutput,
  InferContainerWorkflow,
} from "@kowalski21/restate-saga";

const orderWorkflow = createContainerWorkflow(container, "OrderWorkflow", handler);

// Individual type extraction
type OrderService = InferContainerServiceType<typeof orderWorkflow>;
type OrderCradle = InferContainerCradle<typeof orderWorkflow>;
type OrderInput = InferContainerInput<typeof orderWorkflow>;
type OrderOutput = InferContainerOutput<typeof orderWorkflow>;

// Or get all at once
type Order = InferContainerWorkflow<typeof orderWorkflow>;
// Order.Name       = "OrderWorkflow"
// Order.Input      = { customerId: string; items: any[]; amount: number }
// Order.Output     = { orderId: string; paymentId: string }
// Order.Cradle     = DirectusServices
// Order.ServiceType = restate.ServiceDefinition<"OrderWorkflow", ...>

// Use with Restate client
const result = await client
  .serviceClient<OrderService>({ name: "OrderWorkflow" })
  .run(input);
```

### Restate Workflows (Long-Running)

For long-running workflows with signals and queries:

```typescript
const createLongRunningWorkflow = defineContainerRestateWorkflow<DirectusServices>()(
  "ApprovalWorkflow",
  async (saga, ctx, input: { orderId: string }) => {
    const order = await createOrder(saga, input);

    // Wait for approval signal (durable promise)
    const approved = await ctx.promise<boolean>("approval");

    if (!approved) {
      throw new restate.TerminalError("Order rejected");
    }

    const shipment = await createShipment(saga, { orderId: order.orderId });
    return { orderId: order.orderId, shipmentId: shipment.id };
  },
  {
    // Additional handlers (signals/queries)
    approve: async (ctx, input: { approved: boolean }) => {
      await ctx.promise<boolean>("approval").resolve(input.approved);
    },
    getStatus: async (ctx) => {
      return ctx.promise<string>("status");
    },
  }
);
```

## API Reference

### Steps

- `createSagaResultStep(opts)` - Return plain results and compensate after success
- `createSagaStep(opts)` - Create a step with hybrid compensation
- `createSagaObjectStep(opts)` - Call and compensate through the same keyed Virtual Object client
- `createSagaContextStep(opts)` - Compose durable context operations
- `createSagaStepStrict(opts)` - Create a step with strict compensation
- `StepResponse` - Response class for step results
- `StepResponse.permanentFailure(message, data)` - Create a failure response

### Workflows

- `sagaWorkflow(name, firstStep)` - Chain typed steps and build a service
- `createSagaWorkflow(name, handler, options?)` - Create a saga workflow service
- `createSagaRestateWorkflow(name, run, handlers?, options?)` - Create a Restate Workflow with saga support

### Virtual Objects

- `createSagaVirtualObject(name, handlers, sharedHandlers?, options?)` - Create a Virtual Object with saga support

### Error Registry

- `registerTerminalErrors(errorClasses)` - Register error classes as terminal
- `unregisterTerminalErrors(errorClasses)` - Unregister error classes
- `clearTerminalErrors()` - Clear all registered errors
- `setGlobalErrorMapper(mapper)` - Set a custom error mapper

### Client Helpers

- `InferServiceType<T>` - Extract service type for use with external clients
- `serviceClient(ctx, definition)` - Create a typed client for Restate services
- `serviceSendClient(ctx, definition)` - Create a fire-and-forget client for Restate services
- `workflowClient(ctx, definition)` - Create a typed client for saga workflows
- `workflowSendClient(ctx, definition)` - Create a fire-and-forget client for saga workflows
- `objectClient(ctx, definition, key)` - Create a typed client for Virtual Objects
- `objectSendClient(ctx, definition, key)` - Create a fire-and-forget client for Virtual Objects

### Container / Dependency Injection (Awilix)

- `defineSagaFactory<RootCradle, ScopedCradle>(config)` - Create a scoped workflow factory (recommended)
- `createContainerStep<TCradle>()` - Create a step with DI support
- `createContainerResultStep<TCradle>()` - Compensate successful results with scoped services
- `createContainerStepStrict<TCradle>()` - Create a strict step with DI support
- `createContainerWorkflow(container, name, handler, options?)` - Create a workflow with container
- `createContainerRestateWorkflow(container, name, run, handlers?, options?)` - Create a Restate Workflow with container
- `defineContainerWorkflow<TCradle>()` - Factory pattern for per-request containers
- `defineContainerRestateWorkflow<TCradle>()` - Factory pattern for per-request Restate Workflows

### Scoped Factory Types

- `SagaFactory<RootCradle, ScopedCradle>` - Return type of `defineSagaFactory`
- `SagaFactoryConfig<RootCradle, ScopedCradle>` - Configuration for `defineSagaFactory`
- `ScopeDisposalStrategy` - Disposal options: `true` | `false` | `"on-success"` | custom function

### Container Type Helpers

- `InferContainerServiceType<T>` - Extract Restate service type for clients
- `InferContainerCradle<T>` - Extract the services (TCradle) type
- `InferContainerInput<T>` - Extract workflow input type
- `InferContainerOutput<T>` - Extract workflow output type
- `InferContainerName<T>` - Extract workflow name literal
- `InferContainerWorkflow<T>` - Extract all types as an object

### Nested Sagas

- `runNestedSaga(saga, handler)` - Run inline saga logic with shared compensation
- `createSagaModule(handler)` - Create a reusable saga module

## Examples

See the [`examples/`](./examples) directory for complete working examples:

| Example | Description |
|---------|-------------|
| [01-basic-checkout.ts](./examples/01-basic-checkout.ts) | Simple e-commerce checkout with multi-step compensation and `InferServiceType` usage |
| [02-user-registration.ts](./examples/02-user-registration.ts) | Registration flow with validation and optional compensation |
| [03-composed-workflows.ts](./examples/03-composed-workflows.ts) | Workflow composition using `runAsStep` |
| [04-virtual-object.ts](./examples/04-virtual-object.ts) | Stateful wallet entity with saga support |
| [05-strict-compensation.ts](./examples/05-strict-compensation.ts) | Hybrid vs strict compensation modes |
| [06-error-handling.ts](./examples/06-error-handling.ts) | Error registry, mappers, and handling strategies |
| [07-container-workflow.ts](./examples/07-container-workflow.ts) | Container-aware workflows with Awilix DI |
| [08-directus-factory.ts](./examples/08-directus-factory.ts) | Factory pattern for Directus per-request containers |
| [09-saga-factory.ts](./examples/09-saga-factory.ts) | Scoped workflow factory with `defineSagaFactory` (recommended for Directus) |
| [10-coroutine.ts](./examples/10-coroutine.ts) | Compose durable operations in a context step |
| [11-inventory.ts](./examples/11-inventory.ts) | Prevent overselling with keyed reservations and idempotent release |

### Run all examples with Docker

From a checkout with Node.js 22 or 24, npm, Bash and Docker Compose v2 or newer, run

```bash
npm ci
npm run test:e2e
```

This builds and packs the library, installs the tarball in an isolated consumer,
checks its installed files against the build and compiles copies of the examples
against the package import. Docker Compose starts Restate 1.8.1 and ten Node.js
workers. The runner registers the workers and calls all eleven examples through
Restate ingress. The server, journal, SDK and Docker workers are real. Payments,
Directus, shipping and other external providers use the examples' in-memory fixtures.

The [end-to-end suite](e2e/examples.test.mjs) checks idempotent requests, reverse
rollback order, wallet state, concurrent reservations and workflow approvals.
One test suspends an approval, restarts the scoped worker, then sends a signal
and checks the original invocation's result. Run this stack for local development
only. The API has no authentication, and repeated setup recreates the example workers.

The stack stays running after tests. Open the [Restate UI](http://127.0.0.1:9070/ui/)
or call checkout from your terminal.

```bash
curl -X POST http://127.0.0.1:8080/CheckoutWorkflow/run \
  -H "Content-Type: application/json" \
  -d '{"productId":"SKU123","quantity":2,"amount":99.99,"currency":"USD","address":"Accra"}'
```

Change the address to `FAIL` to trigger a refund and reservation release. Inspect
the worker logs with `docker compose -f e2e/compose.yaml logs checkout`.

| Command | Effect |
| --- | --- |
| `npm run examples:up` | Build, start and register all examples without running tests |
| `node --test e2e/examples.test.mjs` | Rerun the HTTP checks against the running stack |
| `npm run examples:down` | Stop the stack and keep the Restate data volume |

Ingress and admin bind to loopback. If the ports are occupied, export
`SAGA_INGRESS_PORT` and `SAGA_ADMIN_PORT` before starting the stack and use those
ports in manual requests. Worker endpoints stay inside the Compose network.
To avoid name collisions, examples 06, 07 and 08 use `ErrorOrderWorkflow`,
`ContainerOrderWorkflow`, `DirectusOrderWorkflow` and `DirectusPaymentWorkflow`
in Compose. Standalone service names are unchanged.

## License

MIT
