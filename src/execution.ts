import { TerminalError } from "@restatedev/restate-sdk";
import type { Context } from "@restatedev/restate-sdk";
import type { SagaContext, SagaStepOptions, StepRetryPolicy, ErrorMapper } from "./types.js";
import type { StepResponse } from "./steps.js";
import { resolveTerminalError } from "./error-registry.js";

export type CompensationFailure = { index: number; stepName?: string; error: TerminalError };

export type CompensationContext<Input, Data> = { failed: boolean } & (
  | { source: "input"; data: Input }
  | { source: "response"; data: Data }
);

const stepNames = new WeakMap<() => Promise<void>, string>();
export type SagaEvent =
  | { type: "started" | "completed" }
  | { type: "compensating"; cause: TerminalError }
  | {
      type: "rollbackFinished";
      cause: TerminalError;
      failures: readonly CompensationFailure[];
      remaining: number;
    };

export type ExecutionOptions = {
  compensationPolicy?: { onFailure: "stop" | "continue" };
  onSagaEvent?: (event: SagaEvent) => void;
  asTerminalError?: ErrorMapper;
};

export function nativeOptions<T extends ExecutionOptions>(options?: T) {
  if (!options) return undefined;
  const { compensationPolicy, onSagaEvent, ...native } = options;
  return native;
}

function terminal(error: unknown, mapper?: ErrorMapper) {
  return error instanceof TerminalError ? error : resolveTerminalError(error, mapper);
}

export async function executeSaga<T>(
  saga: SagaContext,
  options: ExecutionOptions | undefined,
  run: () => Promise<T>
) {
  function emit(event: SagaEvent) {
    try {
      const result: unknown = options?.onSagaEvent?.(event);
      if (result instanceof Promise) {
        void result.catch((error) => saga.ctx.console.warn("Saga observer failed", error));
      }
    } catch (error) {
      saga.ctx.console.warn("Saga observer failed", error);
    }
  }
  emit({ type: "started" });
  try {
    const result = await run();
    emit({ type: "completed" });
    return result;
  } catch (error) {
    const cause = terminal(error, options?.asTerminalError);
    if (!cause) throw error;
    emit({ type: "compensating", cause });
    const failures: CompensationFailure[] = [];
    let remaining = saga.compensations.length;
    while (remaining) {
      const index = --remaining;
      const undo = saga.compensations[index];
      try {
        await undo();
      } catch (failure) {
        const mapped = terminal(failure, options?.asTerminalError);
        if (!mapped) throw failure;
        const stepName = stepNames.get(undo);
        failures.push(
          stepName === undefined ? { index, error: mapped } : { index, stepName, error: mapped }
        );
        saga.ctx.console.error("Terminal compensation failure", index, stepName, mapped);
        if (options?.compensationPolicy?.onFailure !== "continue") break;
      }
    }
    emit({ type: "rollbackFinished", cause, failures, remaining });
    throw cause;
  }
}

function retryOptions(policy?: StepRetryPolicy) {
  if (!policy) return undefined;
  const { maxRetryAttempts: n, retryIntervalFactor: factor } = policy;
  if (n !== undefined && (!Number.isInteger(n) || n < 0 || n > 0xffffffff))
    throw new RangeError("maxRetryAttempts must be an integer between 0 and 4294967295");
  if (factor !== undefined && (!Number.isFinite(factor) || factor <= 0))
    throw new RangeError("retryIntervalFactor must be finite and positive");
  for (const key of ["initialRetryInterval", "maxRetryInterval", "maxRetryDuration"] as const) {
    const duration = policy[key];
    if (duration === undefined) continue;
    const values = typeof duration === "number" ? [duration] : Object.values(duration);
    if (values.some((value) => !Number.isFinite(value) || value < 0))
      throw new RangeError(key + " must contain finite non-negative durations");
  }
  return { ...policy };
}

type Step<S, I, O, D> = {
  name: string;
  options?: SagaStepOptions;
  run: (saga: S, input: I) => Promise<StepResponse<O, D>>;
  compensate?: (saga: S, data: D | I, status: CompensationContext<I, D>) => Promise<void>;
};

export function defineStep<S extends SagaContext, I, O, D>(
  config: Step<S, I, O, D>,
  mode: "external" | "strict" | "context"
) {
  const { name, options, compensate } = config;
  const forward = retryOptions(options?.retry);
  const rollback = retryOptions(options?.compensationRetry) ?? forward;
  return async (saga: S, input: I): Promise<O> => {
    function invoke<T>(label: string, action: () => Promise<T>, retry?: StepRetryPolicy) {
      const mapped = async () => {
        try {
          return await action();
        } catch (error) {
          throw terminal(error, options?.asTerminalError) ?? error;
        }
      };
      if (mode === "context") return mapped();
      return retry ? saga.ctx.run(label, mapped, retry) : saga.ctx.run(label, mapped);
    }
    let status: CompensationContext<I, D> = { source: "input", data: input, failed: true };
    function register() {
      if (!compensate) return;
      const undo = () =>
        invoke("compensate:" + name, () => compensate(saga, status.data, status), rollback);
      stepNames.set(undo, name);
      saga.compensations.push(undo);
    }
    if (mode !== "strict") register();
    const response = await invoke(name, () => config.run(saga, input), forward);
    if (mode === "strict" || response.compensationData !== undefined) {
      status = { source: "response", data: response.compensationData, failed: response.failed };
    }
    if (response.failed)
      throw new TerminalError(response.errorMessage || "Step failed permanently");
    if (status.source === "input") status.failed = false;
    if (mode === "strict") register();
    return response.output;
  };
}

export function sagaIdempotencyKey(ctx: Context, operation: string) {
  return ctx.request().id + ":" + operation;
}

// Nested workflows contribute to the parent's stack. Only the parent unwinds it.
export async function executeNested<T>(
  options: ExecutionOptions | undefined,
  run: () => Promise<T>
) {
  try {
    return await run();
  } catch (error) {
    throw terminal(error, options?.asTerminalError) ?? error;
  }
}
