import type * as restate from "@restatedev/restate-sdk";
import type { SagaContext, SagaStepOptions } from "./types.js";
import { defineStep, type CompensationContext } from "./execution.js";

/**
 * Response object for saga steps.
 *
 * Usage:
 * - Success: `return new StepResponse(output, compensationData)`
 * - Failure with compensation: `return StepResponse.permanentFailure(message, compensationData)`
 *
 * @example
 * ```typescript
 * const myStep = createSagaStep({
 *   name: "CreateOrder",
 *   run: async ({ input }) => {
 *     const order = await orderService.create(input);
 *     return new StepResponse(
 *       { orderId: order.id },           // Output
 *       { orderId: order.id }            // Compensation data
 *     );
 *   },
 *   compensate: async (data) => {
 *     await orderService.cancel(data.orderId);
 *   },
 * });
 * ```
 */
export class StepResponse<Output, CompensationData> {
  readonly output: Output;
  readonly compensationData: CompensationData;
  readonly failed: boolean;
  readonly errorMessage?: string;

  constructor(output: Output, compensationData: CompensationData) {
    this.output = output;
    this.compensationData = compensationData;
    this.failed = false;
  }

  /**
   * Create a permanent failure response with compensation data.
   * Use this when a step partially completes and needs to pass
   * information about what succeeded to the compensation function.
   *
   * @example
   * ```typescript
   * const paymentStep = createSagaStep({
   *   name: "ProcessPayment",
   *   run: async ({ input }) => {
   *     const auth = await paymentGateway.authorize(input.amount);
   *
   *     // Authorization succeeded but capture failed
   *     const captureResult = await paymentGateway.capture(auth.id);
   *     if (!captureResult.success) {
   *       // Fail but provide auth ID for compensation to void it
   *       return StepResponse.permanentFailure("Capture failed", {
   *         authorizationId: auth.id,
   *       });
   *     }
   *
   *     return new StepResponse({ paymentId: captureResult.id }, { ... });
   *   },
   *   compensate: async (data) => {
   *     if (data.authorizationId) {
   *       await paymentGateway.voidAuthorization(data.authorizationId);
   *     }
   *   },
   * });
   * ```
   */
  static permanentFailure<C>(
    message: string,
    compensationData: C
  ): StepResponse<never, C> {
    // Create instance without constructor to avoid requiring output parameter.
    // Cast to writable version for assignment, then return as readonly.
    const response = Object.create(StepResponse.prototype) as {
      -readonly [K in keyof StepResponse<never, C>]: StepResponse<never, C>[K];
    };
    response.output = undefined as never;
    response.compensationData = compensationData;
    response.failed = true;
    response.errorMessage = message;
    return response as StepResponse<never, C>;
  }
}

/**
 * Creates a saga step with hybrid compensation (Restate + Medusa pattern).
 *
 * Key behaviors:
 * - `run` returns a StepResponse with output and compensationData
 * - Use `StepResponse.permanentFailure(msg, data)` to fail with compensation data
 * - `compensate` is optional - if provided, receives compensationData or falls back to input
 * - Compensation is registered BEFORE execution, so it runs even if step fails
 *
 * This hybrid approach ensures:
 * - If step succeeds: compensation uses rich output data
 * - If step fails with permanentFailure: compensation uses provided data
 * - If step throws: compensation uses input as fallback
 *
 * @example
 * ```typescript
 * // Step with compensation
 * const reserveInventory = createSagaStep({
 *   name: "ReserveInventory",
 *   options: {
 *     retry: { maxRetryAttempts: 3, initialRetryInterval: { seconds: 1 } },
 *     compensationRetry: { maxRetryAttempts: 5 },
 *   },
 *   run: async ({ input }) => {
 *     const reservation = await inventory.reserve(input.productId, input.quantity);
 *     return new StepResponse(
 *       { reservationId: reservation.id },
 *       { reservationId: reservation.id }
 *     );
 *   },
 *   compensate: async (data) => {
 *     if ("reservationId" in data) {
 *       await inventory.release(data.reservationId);
 *     }
 *   },
 * });
 *
 * // Step without compensation (validation, read-only, idempotent operations)
 * const validateInput = createSagaStep({
 *   name: "ValidateInput",
 *   run: async ({ input }) => {
 *     if (!input.email) {
 *       return StepResponse.permanentFailure("Email required", null);
 *     }
 *     return new StepResponse({ valid: true }, null);
 *   },
 *   // No compensate needed - validation has no side effects
 * });
 * ```
 */
export function createSagaStep<Input, Output, CompensationData = Input>(opts: {
  name: string;
  options?: SagaStepOptions;
  run: (args: {
    /** Metadata only. For durable operations use createSagaContextStep. */
    ctx: restate.Context;
    input: Input;
  }) => Promise<StepResponse<Output, CompensationData>>;
  /** Optional compensation function. If not provided, no rollback action is registered. */
  compensate?: (data: CompensationData | Input, context: CompensationContext<Input, CompensationData>) => Promise<void>;
}) {
  const undo = opts.compensate;
  return defineStep<SagaContext, Input, Output, CompensationData>({
    ...opts,
    run: ({ ctx }, input) => opts.run({ ctx, input }),
    compensate: undo && ((_, data, status) => undo(data, status)),
  }, "external");
}

/**
 * Creates a saga step with strict Medusa-style compensation.
 *
 * Key behaviors:
 * - `run` returns a StepResponse with output and compensationData
 * - `compensate` ONLY runs if step completed successfully (optional)
 * - Compensation receives the exact compensationData returned by the step
 * - Does NOT support permanentFailure (use createSagaStep for that)
 *
 * Use when:
 * - Compensation requires data that only exists after step completes (e.g., orderId)
 * - You only want to roll back fully completed operations
 * - Step failure means no side effects occurred that need reversal
 *
 * @example
 * ```typescript
 * const createOrder = createSagaStepStrict({
 *   name: "CreateOrder",
 *   options: {
 *     retry: { maxRetryAttempts: 3 },
 *   },
 *   run: async ({ input }) => {
 *     const order = await orderService.create(input);
 *     return new StepResponse(
 *       { orderId: order.id },
 *       { orderId: order.id }
 *     );
 *   },
 *   compensate: async (data) => {
 *     await orderService.cancel(data.orderId);
 *   },
 * });
 *
 * // Step without compensation (validation, read-only, etc.)
 * const validateStep = createSagaStepStrict({
 *   name: "Validate",
 *   run: async ({ input }) => new StepResponse(result, null),
 * });
 * ```
 */
export function createSagaStepStrict<Input, Output, CompensationData>(opts: {
  name: string;
  options?: SagaStepOptions;
  run: (args: {
    /** Metadata only. For durable operations use createSagaContextStep. */
    ctx: restate.Context;
    input: Input;
  }) => Promise<StepResponse<Output, CompensationData>>;
  /** Optional compensation function. If not provided, no rollback action is registered. */
  compensate?: (data: CompensationData) => Promise<void>;
}) {
  const undo = opts.compensate;
  return defineStep<SagaContext, Input, Output, CompensationData>({
    ...opts,
    run: ({ ctx }, input) => opts.run({ ctx, input }),
    compensate: undo && ((_, data) => undo(data as CompensationData)),
  }, "strict");
}

/** Execute durable context operations directly, outside ctx.run. */
export function createSagaContextStep<Input, Output, Data = Input, C extends restate.Context = restate.Context>(opts: {
  name: string;
  options?: Pick<SagaStepOptions, "asTerminalError">;
  run: (args: { ctx: C; input: Input }) => Promise<StepResponse<Output, Data>>;
  compensate?: (data: Data | Input, status: { ctx: C } & CompensationContext<Input, Data>) => Promise<void>;
}) {
  const undo = opts.compensate;
  return defineStep<SagaContext & { ctx: C }, Input, Output, Data>({
    ...opts,
    run: ({ ctx }, input) => opts.run({ ctx, input }),
    compensate: undo && (({ ctx }, data, status) => undo(data, { ctx, ...status })),
  }, "context");
}

/**
 * An external step whose successful result is also its rollback data.
 * Use createSagaStep when a failed action may need compensation.
 */
export function createSagaResultStep<Input = void, Output = void>(config: {
  name: string;
  run: (input: Input) => Promise<Output>;
  compensate?: (result: Output) => Promise<void>;
  options?: SagaStepOptions;
}) {
  return createSagaStepStrict<Input, Output, Output>({
    name: config.name,
    options: config.options,
    run: async ({ input }) => {
      const result = await config.run(input);
      return new StepResponse(result, result);
    },
    compensate: config.compensate,
  });
}
