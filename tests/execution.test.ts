import { describe, expect, it, vi } from "vitest";
import { CancelledError, TerminalError, type Context } from "@restatedev/restate-sdk";
import {
  createContainerStep,
  createContainerStepStrict,
  createSagaResultStep,
  createSagaStep,
  createSagaStepStrict,
  createSagaWorkflow,
  sagaIdempotencyKey,
  StepResponse,
  type SagaContext,
  type SagaEvent,
} from "../src/index.js";
import { executeSaga, nativeOptions } from "../src/execution.js";

function context(): SagaContext {
  return {
    ctx: {
      console: { error: vi.fn(), warn: vi.fn() },
      request: () => ({ id: "inv_test" }),
    } as unknown as Context,
    compensations: [],
  };
}

describe("step configuration", () => {
  it.each([-1, 1.5, NaN, Infinity, 2 ** 32, Number.MAX_SAFE_INTEGER])(
    "rejects %s in both policies before execution",
    (n) => {
      for (const key of ["retry", "compensationRetry"]) {
        const config = {
          name: "invalid",
          options: { [key]: { maxRetryAttempts: n } },
          run: async () => new StepResponse(1, 1),
        };
        expect(() => createSagaStep(config)).toThrow(RangeError);
        expect(() => createSagaStepStrict(config)).toThrow(RangeError);
        expect(() => createContainerStep()(config)).toThrow(RangeError);
        expect(() => createContainerStepStrict()(config)).toThrow(RangeError);
      }
    }
  );

  it.each([0, 1, 0xffffffff, undefined])("accepts %s", (maxRetryAttempts) => {
    expect(() =>
      createSagaStep({
        name: "valid",
        options: { retry: { maxRetryAttempts } },
        run: async () => new StepResponse(1, 1),
      })
    ).not.toThrow();
  });

  it.each([
    { retryIntervalFactor: 0 },
    { retryIntervalFactor: Infinity },
    { maxRetryDuration: -1 },
    { initialRetryInterval: { seconds: NaN } },
    { maxRetryInterval: { millis: -1 } },
  ])("rejects invalid timing %o", (retry) => {
    expect(() =>
      createSagaStep({
        name: "invalid",
        options: { retry },
        run: async () => new StepResponse(1, 1),
      })
    ).toThrow(RangeError);
  });
});

describe("rollback", () => {
  it.each(["stop", "continue"] as const)("preserves the cause under %s", async (onFailure) => {
    const saga = context();
    const cause = new TerminalError("business failure");
    const failure = new CancelledError();
    const events: SagaEvent[] = [];
    const first = vi.fn(async () => {});
    saga.compensations.push(first, async () => {
      throw failure;
    });
    await expect(
      executeSaga(
        saga,
        {
          compensationPolicy: { onFailure },
          onSagaEvent: (event) => events.push(event),
        },
        async () => {
          throw cause;
        }
      )
    ).rejects.toBe(cause);
    expect(first).toHaveBeenCalledTimes(onFailure === "continue" ? 1 : 0);
    expect(events.at(-1)).toEqual({
      type: "rollbackFinished",
      cause,
      failures: [{ index: 1, error: failure }],
      remaining: onFailure === "continue" ? 0 : 1,
    });
  });

  it("propagates retryable rollback failures", async () => {
    const saga = context();
    const retry = new Error("unavailable");
    saga.compensations.push(async () => {
      throw retry;
    });
    await expect(
      executeSaga(saga, { compensationPolicy: { onFailure: "continue" } }, async () => {
        throw new TerminalError("failure");
      })
    ).rejects.toBe(retry);
  });

  it("maps nested handler errors and unwinds exactly once in the parent", async () => {
    const saga = context();
    const undo = vi.fn(async () => {});
    const child = createSagaWorkflow(
      "Child",
      async (inner, _: number) => {
        inner.compensations.push(undo);
        throw new RangeError();
      },
      {
        asTerminalError: (e) => (e instanceof RangeError ? new TerminalError("mapped") : undefined),
      }
    );
    await expect(executeSaga(saga, undefined, () => child.runAsStep(saga, 1))).rejects.toThrow(
      "mapped"
    );
    expect(undo).toHaveBeenCalledTimes(1);
  });

  it("isolates observer errors and forwards native configuration", async () => {
    const options = {
      onSagaEvent: () => {
        throw new Error();
      },
      ingressPrivate: true,
    };
    expect(nativeOptions(options)).toEqual({ ingressPrivate: true });
    const saga = context();
    await expect(executeSaga(saga, options, async () => 2)).resolves.toBe(2);
    expect(sagaIdempotencyKey(saga.ctx, "order:1")).toBe("inv_test:order:1");
  });
});

describe("plain result steps", () => {
  it("registers only successful results, including falsy values", async () => {
    const saga = context();
    const run = vi.fn(async (_label: string, action: () => Promise<unknown>) => action());
    Object.assign(saga.ctx, { run });
    const undo = vi.fn(async (_value: number) => {});
    const step = createSagaResultStep({
      name: "count",
      run: async (input: number) => {
        if (input < 0) throw new TerminalError("negative");
        return input;
      },
      compensate: undo,
    });
    await expect(executeSaga(saga, undefined, async () => {
      expect(await step(saga, 0)).toBe(0);
      await step(saga, -1);
    })).rejects.toThrow("negative");
    expect(undo).toHaveBeenCalledExactlyOnceWith(0);
    expect(run.mock.calls.map(([label]) => label)).toEqual(["count", "count", "compensate:count"]);
  });
});
