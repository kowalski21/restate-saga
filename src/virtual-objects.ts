import { executeSaga, nativeOptions } from "./execution.js";
import * as restate from "@restatedev/restate-sdk";
import type {
  SagaObjectContext,
  SagaObjectHandler,
  SagaVirtualObjectOptions,
} from "./types.js";

/**
 * Creates a Restate Virtual Object with saga pattern support.
 *
 * Virtual Objects are keyed by an entity ID (key). Handlers execute with
 * mutual exclusion per key, making them ideal for entities like shopping carts,
 * user accounts, or any stateful resource.
 *
 * Handler types:
 * - **Exclusive handlers** (first parameter): Have saga support, mutual exclusion per key
 * - **Shared handlers** (second parameter): No saga support, concurrent access, read-only
 *
 * @param name - The virtual object name
 * @param handlers - Object handlers, each wrapped with saga support
 * @param sharedHandlers - Optional shared handlers (concurrent access, no saga support)
 * @param options - Optional object-level configuration
 *
 * @example
 * ```typescript
 * export const shoppingCart = createSagaVirtualObject(
 *   "ShoppingCart",
 *   {
 *     // Exclusive handlers with saga support
 *     checkout: async (saga, ctx, input: { paymentMethod: string }) => {
 *       const items = await ctx.get<Item[]>("items") || [];
 *       const payment = await chargePayment(saga, { items, method: input.paymentMethod });
 *       const order = await createOrder(saga, { items, paymentId: payment.id });
 *
 *       // Clear cart on success
 *       ctx.clear("items");
 *       return { orderId: order.id };
 *     },
 *     addItem: async (saga, ctx, item: Item) => {
 *       const items = await ctx.get<Item[]>("items") || [];
 *       items.push(item);
 *       ctx.set("items", items);
 *       return { itemCount: items.length };
 *     },
 *   },
 *   {
 *     // Shared handlers (read-only, concurrent)
 *     getItems: async (ctx) => {
 *       return await ctx.get<Item[]>("items") || [];
 *     },
 *     getTotal: async (ctx) => {
 *       const items = await ctx.get<Item[]>("items") || [];
 *       return items.reduce((sum, item) => sum + item.price, 0);
 *     },
 *   },
 *   {
 *     retryPolicy: { maxAttempts: 5 },
 *     inactivityTimeout: { minutes: 30 },
 *   }
 * );
 *
 * // Call with key:
 * // client.objectClient(shoppingCart, "cart-456").checkout({ paymentMethod: "credit_card" });
 * ```
 */
export function createSagaVirtualObject<
  SagaHandlers extends Record<string, SagaObjectHandler<any, any>>,
  SharedHandlers extends Record<
    string,
    (ctx: restate.ObjectSharedContext, input: any) => Promise<any>
  > = Record<string, never>,
>(
  name: string,
  handlers: SagaHandlers,
  sharedHandlers?: SharedHandlers,
  options?: SagaVirtualObjectOptions
) {
  // Build object options
  const objectOptions = nativeOptions(options);

  // Wrap each saga handler with compensation logic
  const wrappedHandlers: Record<
    string,
    (ctx: restate.ObjectContext, input: any) => Promise<any>
  > = {};

  for (const [handlerName, handler] of Object.entries(handlers)) {
    wrappedHandlers[handlerName] = async (ctx: restate.ObjectContext, input: any) => {
      const saga: SagaObjectContext = {
        ctx,
        compensations: [],
      };

      return executeSaga(saga, options, () => handler(saga, ctx, input));
    };
  }

  // Wrap shared handlers (no saga support, just pass through)
  const wrappedSharedHandlers: Record<string, any> = {};

  if (sharedHandlers) {
    for (const [handlerName, handler] of Object.entries(sharedHandlers)) {
      wrappedSharedHandlers[handlerName] = restate.handlers.object.shared(handler);
    }
  }

  return restate.object({
    name,
    handlers: {
      ...wrappedHandlers,
      ...wrappedSharedHandlers,
    },
    options: objectOptions,
  });
}

// The SDK supplies the object context. The saga parameter is local to the wrapper.
type ObjectMethods<H> = {
  [K in keyof H]: H[K] extends (saga: SagaObjectContext, ctx: restate.ObjectContext, ...args: infer A) => infer R
    ? (ctx: restate.ObjectContext, ...args: A) => R
    : never;
};

type ExclusiveMethods = Record<string, SagaObjectHandler<any, any>>;
type SharedMethods = Record<string, (ctx: restate.ObjectSharedContext, input: any) => Promise<any>>;

/** Like createSagaVirtualObject, with a precise SDK client for exclusive and shared handlers. */
export function defineSagaVirtualObject<Name extends string, Exclusive extends ExclusiveMethods>(
  name: Name,
  handlers: Exclusive,
  sharedHandlers?: undefined,
  options?: SagaVirtualObjectOptions
): restate.VirtualObjectDefinition<Name, ObjectMethods<Exclusive>>;
export function defineSagaVirtualObject<
  Name extends string,
  Exclusive extends ExclusiveMethods,
  Shared extends SharedMethods,
>(
  name: Name,
  handlers: Exclusive,
  sharedHandlers: Shared,
  options?: SagaVirtualObjectOptions
): restate.VirtualObjectDefinition<Name, Omit<ObjectMethods<Exclusive>, keyof Shared> & Shared>;
export function defineSagaVirtualObject(
  name: string,
  handlers: ExclusiveMethods,
  sharedHandlers?: SharedMethods,
  options?: SagaVirtualObjectOptions
) {
  return createSagaVirtualObject(name, handlers, sharedHandlers, options);
}
