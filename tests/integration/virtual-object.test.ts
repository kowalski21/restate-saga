import { testServer } from "./server.js";
import { checkout, inventory } from "../../examples/11-inventory.js";
import type { InferServiceType } from "../../src/index.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { RestateTestEnvironment } from "@restatedev/restate-sdk-testcontainers";
import * as clients from "@restatedev/restate-sdk-clients";
import * as restate from "@restatedev/restate-sdk";
import {
  defineSagaVirtualObject,
  createSagaContextStep,
  StepResponse,
} from "../../src/index.js";

// Track operations for verification
const operationLog: string[] = [];

// Steps for the virtual object - using type guards for compensation
const creditStep = createSagaContextStep<
  { amount: number },
  { newBalance: number },
  { amount: number; previousBalance: number },
  restate.ObjectContext
>({
  name: "Credit",
  run: async ({ ctx, input }) => {
    const balance = (await ctx.get<number>("balance")) || 0;
    const newBalance = balance + input.amount;
    ctx.set("balance", newBalance);
    operationLog.push(`credit:${input.amount}`);
    return new StepResponse(
      { newBalance },
      { amount: input.amount, previousBalance: balance }
    );
  },
  compensate: async (data, { ctx }) => {
    if ("previousBalance" in data && typeof data.previousBalance === "number") ctx.set("balance", data.previousBalance);
    if ("amount" in data) {
      operationLog.push(`compensate:credit:${data.amount}`);
    }
  },
});

const debitStep = createSagaContextStep<
  { amount: number },
  { newBalance: number },
  { amount: number; previousBalance: number },
  restate.ObjectContext
>({
  name: "Debit",
  run: async ({ ctx, input }) => {
    const balance = (await ctx.get<number>("balance")) || 0;
    if (balance < input.amount) {
      return StepResponse.permanentFailure("Insufficient balance", {
        amount: input.amount, previousBalance: balance,
      });
    }
    const newBalance = balance - input.amount;
    ctx.set("balance", newBalance);
    operationLog.push(`debit:${input.amount}`);
    return new StepResponse({ newBalance }, { amount: input.amount, previousBalance: balance });
  },
  compensate: async (data, { ctx }) => {
    if ("previousBalance" in data && typeof data.previousBalance === "number") ctx.set("balance", data.previousBalance);
    if ("amount" in data) {
      operationLog.push(`compensate:debit:${data.amount}`);
    }
  },
});

// Virtual Object definition with explicit shared handler typing
const accountObject = defineSagaVirtualObject(
  "Account",
  {
    // Exclusive handlers with saga support
    initialize: async (saga, ctx, input: { initialBalance: number }) => {
      const existing = await ctx.get<number>("balance");
      if (existing !== null) {
        return { success: false as const, message: "Already initialized" };
      }
      ctx.set("balance", input.initialBalance);
      return { success: true as const, balance: input.initialBalance };
    },

    deposit: async (saga, ctx, input: { amount: number }) => {
      const result = await creditStep(saga, { amount: input.amount });
      return { success: true as const, newBalance: result.newBalance };
    },

    withdraw: async (saga, ctx, input: { amount: number }) => {
      const result = await debitStep(saga, { amount: input.amount });
      return { success: true as const, newBalance: result.newBalance };
    },

    transfer: async (
      saga,
      ctx,
      input: { toAccountId: string; amount: number }
    ) => {
      // Debit from this account
      const debit = await debitStep(saga, { amount: input.amount });

      if (input.toAccountId === "missing") throw new restate.TerminalError("Unknown account");
      // Credit to destination account (simulated - would be a service call in real code)
      // For testing, we'll just verify the debit worked
      operationLog.push(`transfer:${input.amount}:to:${input.toAccountId}`);

      return {
        success: true as const,
        newBalance: debit.newBalance,
        transferId: `txn_${ctx.rand.uuidv4()}`,
      };
    },
  },
  {
    // Shared handlers (read-only, concurrent access) - explicitly typed
    getBalance: async (ctx: restate.ObjectSharedContext) => {
      const balance = (await ctx.get<number>("balance")) || 0;
      return { balance };
    },
  }
);

describe("Saga Virtual Object Integration", () => {
  let restateTestEnvironment: RestateTestEnvironment;
  let restateIngress: clients.Ingress;

  beforeAll(async () => {
    restateTestEnvironment = await RestateTestEnvironment.start({
      ...testServer,
      services: [accountObject, inventory, checkout],
    });
    restateIngress = clients.connect({
      url: restateTestEnvironment.baseUrl(),
    });
  }, 30000);

  afterAll(async () => {
    await restateTestEnvironment?.stop();
  });

  it("serializes competing checkouts and leaves other product keys independent", async () => {
    const orders = restateIngress.serviceClient<InferServiceType<typeof checkout>>(checkout);
    const a = restateIngress.objectClient(inventory, "sku-a");
    const b = restateIngress.objectClient(inventory, "sku-b");
    await Promise.all([a.initialize(3), b.initialize(1)]);
    const [results, other] = await Promise.all([
      Promise.allSettled(Array.from({ length: 8 }, () =>
        orders.run({ productId: "sku-a", quantity: 1 })
      )),
      orders.run({ productId: "sku-b", quantity: 1 }),
    ]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(3);
    for (const result of results) {
      if (result.status === "rejected") expect(result.reason.message).toContain("Insufficient inventory");
    }
    expect(await a.available()).toBe(0);
    expect(await b.available()).toBe(0);
    await b.release(other.reservationId);
    await b.release(other.reservationId);
    expect(await b.available()).toBe(1);
    expect(await a.available()).toBe(0);
  });

  it("releases only the failed checkout's hold across replay", async () => {
    const orders = restateIngress.serviceClient<InferServiceType<typeof checkout>>(checkout);
    const sku = restateIngress.objectClient(inventory, "shared");
    await sku.initialize(5);
    const [held] = await Promise.all([
      orders.run({ productId: "shared", quantity: 2 }),
      expect(orders.run({ productId: "shared", quantity: 3, simulateDecline: true }))
        .rejects.toThrow("Payment declined"),
    ]);
    expect(await sku.available()).toBe(3);
    await sku.release(held.reservationId);
    expect(await sku.available()).toBe(5);
  });

  it("restores durable state after a failed transfer", async () => {
    const account = restateIngress.objectClient(accountObject, "failed-transfer");
    await account.initialize({ initialBalance: 75 });
    await expect(account.transfer({ amount: 20, toAccountId: "missing" })).rejects.toThrow("Unknown account");
    expect(await account.getBalance()).toEqual({ balance: 75 });
  });

  describe("Initialization", () => {
    it("should initialize account with balance", async () => {
      const account = restateIngress.objectClient(accountObject, "init-test-1");

      const result = await account.initialize({ initialBalance: 100 });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.balance).toBe(100);
      }
    });

    it("should reject re-initialization", async () => {
      const account = restateIngress.objectClient(accountObject, "init-test-2");

      await account.initialize({ initialBalance: 50 });
      const result = await account.initialize({ initialBalance: 100 });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.message).toBe("Already initialized");
      }
    });
  });

  describe("Deposit", () => {
    it("should deposit and update balance", async () => {
      operationLog.length = 0;
      const account = restateIngress.objectClient(accountObject, "deposit-test");

      await account.initialize({ initialBalance: 100 });
      const result = await account.deposit({ amount: 50 });

      expect(result.success).toBe(true);
      expect(result.newBalance).toBe(150);
      expect(operationLog).toContain("credit:50");
    });
  });

  describe("Withdraw", () => {
    it("should withdraw when sufficient balance", async () => {
      operationLog.length = 0;
      const account = restateIngress.objectClient(accountObject, "withdraw-test-1");

      await account.initialize({ initialBalance: 100 });
      const result = await account.withdraw({ amount: 30 });

      expect(result.success).toBe(true);
      expect(result.newBalance).toBe(70);
      expect(operationLog).toContain("debit:30");
    });

    it("should reject withdrawal with insufficient balance", async () => {
      const account = restateIngress.objectClient(accountObject, "withdraw-test-2");

      await account.initialize({ initialBalance: 50 });

      await expect(account.withdraw({ amount: 100 })).rejects.toThrow(
        "Insufficient balance"
      );
    });
  });

  describe("Shared handlers", () => {
    it("should read balance via shared handler", async () => {
      const account = restateIngress.objectClient(accountObject, "balance-test");

      await account.initialize({ initialBalance: 200 });
      await account.deposit({ amount: 50 });

      const result = await account.getBalance();

      expect(result.balance).toBe(250);
    });
  });

  describe("State verification", () => {
    it("should persist state correctly", async () => {
      const accountId = "state-test";
      const account = restateIngress.objectClient(accountObject, accountId);

      await account.initialize({ initialBalance: 100 });
      await account.deposit({ amount: 25 });
      await account.withdraw({ amount: 10 });

      // Verify state using test environment
      const state = restateTestEnvironment.stateOf(accountObject, accountId);
      const balance = await state.get("balance");

      expect(balance).toBe(115); // 100 + 25 - 10
    });
  });
});
