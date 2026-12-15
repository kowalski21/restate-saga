import { expect, it, vi } from "vitest";
import { TerminalError } from "@restatedev/restate-sdk";
import {
  createSagaStep,
  createSagaResultStep,
  sagaWorkflow,
  StepResponse,
  type CompensationContext,
} from "../src/index.js";
import { createSagaTest } from "../src/testing.js";

it("branches without mutating a builder and passes original input to map", async () => {
  const first = createSagaResultStep({ name: "double", run: async (n: number) => n * 2 });
  const base = sagaWorkflow("Numbers", first);
  const triple = base.map((value, input) => value + input).build();
  const test = createSagaTest();
  expect(await test.run(triple, 3)).toBe(9);
  expect(await test.run(base.build(), 3)).toBe(6);
  expect(test.calls).toEqual(["double", "double"]);
});

it("reports named failures and preserves the original cause across a chain", async () => {
  const cause = new TerminalError("charge declined");
  const cleanup = new TerminalError("reservation expired");
  const release = vi.fn(async (_id: number) => {});
  const first = createSagaResultStep({
    name: "order",
    run: async (id: number) => id,
    compensate: release,
  });
  const second = createSagaResultStep({
    name: "reserve",
    run: async (id: number) => id,
    compensate: async () => {
      throw cleanup;
    },
  });
  const workflow = sagaWorkflow("Checkout", first)
    .step(second)
    .step(async () => {
      throw cause;
    })
    .build({ compensationPolicy: { onFailure: "continue" } });
  const test = createSagaTest();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(test.run(workflow, 12)).rejects.toBe(cause);
    expect(log).toHaveBeenCalledWith("Terminal compensation failure", 1, "reserve", cleanup);
  } finally {
    log.mockRestore();
  }
  expect(release).toHaveBeenCalledWith(12);
  expect(test.calls).toEqual(["order", "reserve", "compensate:reserve", "compensate:order"]);
  expect(test.events.at(-1)).toEqual({
    type: "rollbackFinished",
    cause,
    remaining: 0,
    failures: [{ index: 1, stepName: "reserve", error: cleanup }],
  });
});

it.each(["throw", "partial", "success"] as const)(
  "identifies rollback data after %s",
  async (mode) => {
    const records: CompensationContext<number, string>[] = [];
    const step = createSagaStep<number, string, string>({
      name: "write",
      run: async () => {
        if (mode === "throw") throw new TerminalError("failed");
        if (mode === "partial") return StepResponse.permanentFailure("partial", "token");
        return new StepResponse("done", "token");
      },
      compensate: async (legacy, status) => {
        expect(legacy).toBe(status.data);
        records.push(status);
      },
    });
    const test = createSagaTest();
    await expect(
      test.run(async (saga, input: number) => {
        await step(saga, input);
        throw new TerminalError("later");
      }, 4)
    ).rejects.toBeInstanceOf(TerminalError);
    expect(records).toEqual([
      mode === "throw"
        ? { source: "input", failed: true, data: 4 }
        : { source: "response", failed: mode !== "success", data: "token" },
    ]);
  }
);

it("avoids simulating unsupported durable operations", async () => {
  await expect(createSagaTest().run(async (saga) => saga.ctx.sleep(10), undefined)).rejects.toThrow(
    "does not simulate ctx.sleep"
  );
});
