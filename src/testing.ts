import type { Context } from "@restatedev/restate-sdk";
import { executeSaga, type ExecutionOptions, type SagaEvent } from "./execution.js";
import { serviceHandlers } from "./workflows.js";
import type { SagaStep } from "./types.js";

/**
 * A local, single-attempt runner for external steps. Callbacks run for real.
 * Supply fake dependencies. Use the integration suite for SDK replay and retries.
 */
export function createSagaTest(options: ExecutionOptions & { invocationId?: string } = {}) {
  const calls: string[] = [];
  const events: SagaEvent[] = [];
  const ctx = new Proxy(
    {
      console,
      request: () => ({ id: options.invocationId ?? "test-invocation" }),
      async run<T>(nameOrAction: string | (() => Promise<T>), action?: () => Promise<T>) {
        if (typeof nameOrAction === "function") {
          calls.push("<anonymous>");
          return nameOrAction();
        }
        if (!action) throw new TypeError("A test action is required");
        calls.push(nameOrAction);
        return action();
      },
    },
    {
      get(target, key, receiver) {
        if (typeof key === "string" && !(key in target)) {
          throw new Error(
            "createSagaTest does not simulate ctx." + key + ". Use a Restate integration test."
          );
        }
        return Reflect.get(target, key, receiver);
      },
    }
  ) as unknown as Context;

  return {
    calls,
    events,
    run<Input, Output>(
      handler: SagaStep<Input, Output> | { runAsStep: SagaStep<Input, Output> },
      input: Input
    ) {
      const saga = { ctx, compensations: [] };
      const service = serviceHandlers.get(handler);
      const settings = { ...service?.options, ...options };
      const run = service
        ? (service.handler as SagaStep<Input, Output>)
        : typeof handler === "function"
          ? handler
          : handler.runAsStep;
      return executeSaga(
        saga,
        {
          ...settings,
          onSagaEvent(event) {
            events.push(event);
            return settings.onSagaEvent?.(event);
          },
        },
        () => run(saga, input)
      );
    },
  };
}
