import * as restate from "@restatedev/restate-sdk";
import { expect, it, vi } from "vitest";
import { createSagaObjectStep, type SagaContext } from "../src/index.js";

const stock = restate.object({
  name: "Stock",
  handlers: {
    reserve: async (_ctx: restate.ObjectContext, n: number) => n,
  },
});

it.each([true, false])(
  "retains the selected client and rollback inputs when failed=%s",
  async (failed) => {
    const error = new restate.TerminalError("Out of stock");
    const client = {
      reserve: async (n: number) => {
        if (failed) throw error;
        return n;
      },
    };
    const objectClient = vi.fn(() => client);
    const saga: SagaContext = {
      ctx: { objectClient } as unknown as restate.Context,
      compensations: [],
    };
    const input = { sku: "A", quantity: 2 };
    const select = vi.fn((item: typeof input) => item.sku);
    const undo = vi.fn(async () => {});
    const reserve = createSagaObjectStep({
      name: "Reserve",
      object: stock,
      key: select,
      run: ({ client, input }) => client.reserve(input.quantity),
      compensate: undo,
    });
    if (failed) await expect(reserve(saga, input)).rejects.toBe(error);
    else expect(await reserve(saga, input)).toBe(2);
    expect(saga.compensations).toHaveLength(1);
    await saga.compensations[0]();
    expect(select).toHaveBeenCalledTimes(1);
    expect(objectClient).toHaveBeenCalledExactlyOnceWith(stock, "A");
    expect(undo).toHaveBeenCalledExactlyOnceWith({
      client,
      input,
      ctx: saga.ctx,
      key: "A",
      failed,
      result: failed ? undefined : 2,
    });
  }
);
