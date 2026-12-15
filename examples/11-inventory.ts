import { TerminalError } from "@restatedev/restate-sdk";
import { createSagaObjectStep, createSagaWorkflow, defineSagaVirtualObject } from "../src/index.js";

type Hold = { reservationId: string; quantity: number };

export const inventory = defineSagaVirtualObject(
  "Inventory",
  {
    initialize: async (_, ctx, stock: number) => {
      if (!Number.isSafeInteger(stock) || stock < 0) throw new TerminalError("Invalid stock");
      if ((await ctx.get("stock")) !== null) throw new TerminalError("Already initialized");
      ctx.set("stock", stock);
    },

    reserve: async (_, ctx, { reservationId, quantity }: Hold) => {
      if (!Number.isSafeInteger(quantity) || quantity <= 0)
        throw new TerminalError("Invalid quantity");
      const key = "hold:" + reservationId;
      // A positive value is an active hold. Zero marks a released reservation.
      const existing = await ctx.get<number>(key);
      if (existing !== null) {
        if (existing !== quantity) throw new TerminalError("Reservation unavailable");
        return { reservationId, quantity };
      }
      const stock = (await ctx.get<number>("stock")) ?? 0;
      if (stock < quantity) throw new TerminalError("Insufficient inventory");
      ctx.set("stock", stock - quantity);
      ctx.set(key, quantity);
      return { reservationId, quantity };
    },

    release: async (_, ctx, reservationId: string) => {
      const key = "hold:" + reservationId;
      const quantity = await ctx.get<number>(key);
      if (quantity) {
        const stock = (await ctx.get<number>("stock")) ?? 0;
        ctx.set("stock", stock + quantity);
      }
      // Also prevent a delayed reserve from recreating a cancelled hold.
      ctx.set(key, 0);
    },
  },
  {
    available: async (ctx) => (await ctx.get<number>("stock")) ?? 0,
  }
);

export const reserveInventory = createSagaObjectStep({
  name: "ReserveInventory",
  object: inventory,
  key: (input: Hold & { productId: string }) => input.productId,
  run: ({ client, input }) =>
    client.reserve({
      reservationId: input.reservationId,
      quantity: input.quantity,
    }),
  compensate: ({ client, input }) => client.release(input.reservationId),
});

export const checkout = createSagaWorkflow(
  "InventoryCheckout",
  async (saga, input: { productId: string; quantity: number; simulateDecline?: boolean }) => {
    const hold = await reserveInventory(saga, {
      productId: input.productId,
      quantity: input.quantity,
      reservationId: saga.ctx.request().id,
    });
    if (input.simulateDecline) throw new TerminalError("Payment declined");
    return hold;
  }
);
