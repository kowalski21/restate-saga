/**
 * Virtual Object with Saga Support
 *
 * Demonstrates:
 * - Stateful entities (Virtual Objects)
 * - Exclusive handlers with saga support
 * - Shared handlers for read-only operations
 * - Multi-step transactions on state
 */

import * as restate from "@restatedev/restate-sdk";
import {
  createSagaVirtualObject,
  createSagaContextStep,
  StepResponse,
} from "../src/index.js";

type Change = { amount: number; description: string };
type Snapshot = { balance: number | null; history: string[] | null };

function walletStep(direction: 1 | -1) {
  return createSagaContextStep<
    Change,
    { newBalance: number; transactionId: string },
    Snapshot,
    restate.ObjectContext
  >({
    name: direction === 1 ? "Credit" : "Debit",
    run: async ({ ctx, input }) => {
      const balance = await ctx.get<number>("balance");
      const history = await ctx.get<string[]>("history");
      const newBalance = (balance ?? 0) + direction * input.amount;
      if (!Number.isFinite(input.amount) || input.amount <= 0 || newBalance < 0) {
        throw new restate.TerminalError("Invalid amount or insufficient funds");
      }
      const transactionId = ctx.rand.uuidv4();
      ctx.set("balance", newBalance);
      ctx.set("history", [...(history ?? []),
        transactionId + ": " + direction * input.amount + " (" + input.description + ")"]);
      return new StepResponse({ newBalance, transactionId }, { balance, history });
    },
    compensate: async (data, { ctx }) => {
      if (!("balance" in data)) return;
      if (data.balance === null) ctx.clear("balance");
      else ctx.set("balance", data.balance);
      if (data.history === null) ctx.clear("history");
      else ctx.set("history", data.history);
    },
  });
}

const creditAccount = walletStep(1);
const debitAccount = walletStep(-1);

// Create the Wallet Virtual Object
export const wallet = createSagaVirtualObject(
  "Wallet",
  {
    // Exclusive handlers with saga support

    initialize: async (saga, ctx, input: { initialBalance: number }) => {
      const existing = await ctx.get<number>("balance");
      if (existing !== null) {
        return { success: false, message: "Wallet already initialized" };
      }
      ctx.set("balance", input.initialBalance);
      ctx.set("history", [`Initial deposit: ${input.initialBalance}`]);
      return { success: true, balance: input.initialBalance };
    },

    deposit: async (saga, ctx, input: { amount: number; description?: string }) => {
      const result = await creditAccount(saga, {
        amount: input.amount,
        description: input.description || "Deposit",
      });
      return {
        success: true,
        newBalance: result.newBalance,
        transactionId: result.transactionId,
      };
    },

    withdraw: async (saga, ctx, input: { amount: number; description?: string }) => {
      const result = await debitAccount(saga, {
        amount: input.amount,
        description: input.description || "Withdrawal",
      });
      return {
        success: true,
        newBalance: result.newBalance,
        transactionId: result.transactionId,
      };
    },

    transfer: async (
      saga,
      ctx,
      input: { toWalletId: string; amount: number; description?: string }
    ) => {
      // Step 1: Debit from this wallet
      const debit = await debitAccount(saga, {
        amount: input.amount,
        description: `Transfer to ${input.toWalletId}`,
      });

      // Step 2: Credit to destination wallet
      // In production, this would call the other wallet's deposit method
      // For this example, we just log it
      console.log(`Would credit ${input.amount} to wallet ${input.toWalletId}`);

      return {
        success: true,
        fromBalance: debit.newBalance,
        transactionId: debit.transactionId,
      };
    },

    // Multi-step operation: exchange currency
    exchange: async (
      saga,
      ctx,
      input: { fromAmount: number; toAmount: number; rate: number }
    ) => {
      // Debit original currency
      const debit = await debitAccount(saga, {
        amount: input.fromAmount,
        description: `Exchange (sell at rate ${input.rate})`,
      });

      // Credit converted amount
      // If this fails, the debit is automatically rolled back
      const credit = await creditAccount(saga, {
        amount: input.toAmount,
        description: `Exchange (buy at rate ${input.rate})`,
      });

      return {
        success: true,
        newBalance: credit.newBalance,
        exchanged: {
          from: input.fromAmount,
          to: input.toAmount,
          rate: input.rate,
        },
      };
    },
  },
  {
    // Shared handlers (read-only, concurrent access)

    getBalance: async (ctx: restate.ObjectSharedContext) => {
      const balance = (await ctx.get<number>("balance")) ?? 0;
      return { balance };
    },

    getHistory: async (ctx: restate.ObjectSharedContext) => {
      const history = (await ctx.get<string[]>("history")) ?? [];
      return { history };
    },

    getInfo: async (ctx: restate.ObjectSharedContext) => {
      const balance = (await ctx.get<number>("balance")) ?? 0;
      const history = (await ctx.get<string[]>("history")) ?? [];
      return {
        balance,
        transactionCount: history.length,
        lastTransaction: history[history.length - 1] ?? null,
      };
    },
  }
);

restate.endpoint().bind(wallet).listen(9080);
