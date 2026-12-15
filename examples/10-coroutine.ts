import { execute, gen, run } from "@restatedev/restate-sdk-gen";
import { createSagaContextStep, createSagaWorkflow, StepResponse } from "../src/index.js";

// Pass a read-only data source. Each lookup gets its own journal entry.
export function defineQuoteService(prices: {
  price: (sku: string) => Promise<number>;
  discount: (sku: string) => Promise<number>;
}) {
  const quote = createSagaContextStep<string, number, null>({
    name: "Quote",
    run: async ({ ctx, input }) => {
      const total = await execute(
        ctx,
        gen(function* () {
          const price = yield* run(() => prices.price(input), { name: "price" });
          const discount = yield* run(() => prices.discount(input), { name: "discount" });
          return price - discount;
        })
      );
      return new StepResponse(total, null);
    },
  });

  return createSagaWorkflow("QuoteService", async (saga, sku: string) => quote(saga, sku));
}
