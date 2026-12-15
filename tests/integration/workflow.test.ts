import { defineQuoteService } from "../../examples/10-coroutine.js";
import { testServer } from "./server.js";
/**
 * Integration tests for saga workflow functionality.
 *
 * Note: Type assertions are used for SDK client calls because:
 * - SagaWorkflowService has additional properties (runAsStep) not in base ServiceDefinition
 * - The Restate SDK clients package infers IngressClient<unknown> for these extended types
 * - This is a known limitation when testing with the SDK's type system
 */
import { TerminalError } from "@restatedev/restate-sdk";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { RestateTestEnvironment } from "@restatedev/restate-sdk-testcontainers";
import * as clients from "@restatedev/restate-sdk-clients";
import {
  createSagaWorkflow,
  createSagaContextStep,
  createSagaStepStrict,
  createSagaStep,
  StepResponse,
  registerTerminalErrors,
  clearTerminalErrors,
  type InferServiceType,
} from "../../src/index.js";

// Test error classes
class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

// Track compensation calls for verification
const compensationLog: string[] = [];

// Test steps
const step1 = createSagaStep<{ value: number }, { result: number }, { value: number }>({
  name: "Step1",
  run: async ({ input }) => {
    return new StepResponse({ result: input.value * 2 }, { value: input.value });
  },
  compensate: async (data) => {
    compensationLog.push(`compensate:step1:${data.value}`);
  },
});

const step2 = createSagaStep<{ result: number }, { final: number }, { result: number }>({
  name: "Step2",
  run: async ({ input }) => {
    return new StepResponse({ final: input.result + 10 }, { result: input.result });
  },
  compensate: async (data) => {
    compensationLog.push(`compensate:step2:${data.result}`);
  },
});

const failingStep = createSagaStep<{ shouldFail: boolean }, { success: boolean }, null>({
  name: "FailingStep",
  run: async ({ input }) => {
    if (input.shouldFail) {
      return StepResponse.permanentFailure("Intentional failure", null);
    }
    return new StepResponse({ success: true }, null);
  },
});

const validationStep = createSagaStep<{ email: string }, { valid: boolean }, null>({
  name: "ValidationStep",
  run: async ({ input }) => {
    if (!input.email.includes("@")) {
      throw new ValidationError("Invalid email format");
    }
    return new StepResponse({ valid: true }, null);
  },
});

// Test workflows with explicit type exports for SDK client compatibility
const successWorkflow = createSagaWorkflow(
  "SuccessWorkflow",
  async (saga, input: { value: number }) => {
    const s1 = await step1(saga, input);
    const s2 = await step2(saga, s1);
    return { finalValue: s2.final };
  }
);
type SuccessWorkflowService = InferServiceType<typeof successWorkflow>;

const failureWorkflow = createSagaWorkflow(
  "FailureWorkflow",
  async (saga, input: { value: number; shouldFail: boolean }) => {
    const s1 = await step1(saga, { value: input.value });
    const s2 = await step2(saga, s1);
    await failingStep(saga, { shouldFail: input.shouldFail });
    return { finalValue: s2.final };
  }
);
type FailureWorkflowService = InferServiceType<typeof failureWorkflow>;

const validationWorkflow = createSagaWorkflow(
  "ValidationWorkflow",
  async (saga, input: { email: string; value: number }) => {
    const s1 = await step1(saga, { value: input.value });
    await validationStep(saga, { email: input.email });
    return { result: s1.result };
  }
);
type ValidationWorkflowService = InferServiceType<typeof validationWorkflow>;

const attempts: string[] = [];
const durableStep = createSagaStepStrict({
  name: "Reserve",
  options: { retry: { maxRetryAttempts: 2, initialRetryInterval: 10 } },
  run: async ({ input }: { input: string }) => {
    attempts.push(input);
    if (input === "first" && attempts.length === 1) throw new Error("temporary");
    return new StepResponse(input, input);
  },
  compensate: async (id) => {
    attempts.push("undo:" + id);
  },
});

const pause = createSagaContextStep({
  name: "Pause",
  run: async ({
    ctx,
    input,
  }: {
    ctx: import("@restatedev/restate-sdk").Context;
    input: number;
  }) => {
    await ctx.run("ready", async () => {
      attempts.push("ready");
    });
    await ctx.sleep(Math.abs(input));
    return new StepResponse(null, input);
  },
  compensate: async (delay, { ctx }) => {
    await ctx.run("rolling back", async () => {
      attempts.push("rolling back");
    });
    await ctx.sleep(delay < 0 ? 60000 : 50);
    await ctx.run("record rollback", async () => {
      attempts.push("rollback resumed");
    });
  },
});

const replayWorkflow = createSagaWorkflow(
  "Replay",
  async (saga, delay: number) => {
    for (const id of ["first", "second", "third"]) await durableStep(saga, id);
    await pause(saga, delay);
    throw new RangeError("mapped handler failure");
  },
  {
    compensationPolicy: { onFailure: "continue" },
    asTerminalError: (error) =>
      error instanceof RangeError ? new TerminalError(error.message) : undefined,
  }
);

describe("Saga Workflow Integration", () => {
  let restateTestEnvironment: RestateTestEnvironment;
  let restateIngress: clients.Ingress;

  beforeAll(async () => {
    // Register terminal errors
    registerTerminalErrors([ValidationError]);

    restateTestEnvironment = await RestateTestEnvironment.start({
      ...testServer,
      services: [
        defineQuoteService({ price: async () => 20, discount: async () => 3 }),
        replayWorkflow,
        successWorkflow,
        failureWorkflow,
        validationWorkflow,
      ],
    });
    restateIngress = clients.connect({
      url: restateTestEnvironment.baseUrl(),
    });
  }, 30000);

  it("executes a coroutine as a context step", async () => {
    const result = await fetch(restateTestEnvironment.baseUrl() + "/QuoteService/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify("sku"),
    });
    expect(await result.json()).toBe(17);
  });

  it.each(["cancel", "cancel rollback", "mapped failure"])(
    "replays three reservations and rollback on %s",
    async (mode) => {
      attempts.length = 0;
      const response = await fetch(restateTestEnvironment.baseUrl() + "/Replay/run/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mode === "cancel" ? 60000 : mode === "cancel rollback" ? -50 : 50),
      });
      expect(response.ok).toBe(true);
      const { invocationId } = await response.json();
      if (mode !== "mapped failure") {
        await expect
          .poll(() => attempts.includes(mode === "cancel" ? "ready" : "rolling back"), {
            timeout: 10000,
          })
          .toBe(true);
        const cancel = await fetch(
          restateTestEnvironment.adminAPIBaseUrl() + "/invocations/" + invocationId + "/cancel",
          { method: "PATCH" }
        );
        expect(cancel.ok).toBe(true);
      }
      await expect
        .poll(() => [...attempts], { timeout: 10000 })
        .toEqual([
          "first",
          "first",
          "second",
          "third",
          "ready",
          "rolling back",
          ...(mode === "cancel rollback" ? [] : ["rollback resumed"]),
          "undo:third",
          "undo:second",
          "undo:first",
        ]);
    }
  );

  afterAll(async () => {
    clearTerminalErrors();
    await restateTestEnvironment?.stop();
  });

  describe("Successful execution", () => {
    it("should execute all steps and return result", async () => {
      const client = restateIngress.serviceClient<SuccessWorkflowService>({
        name: "SuccessWorkflow",
      });

      const result = await client.run({ value: 5 });

      expect(result.finalValue).toBe(20); // (5 * 2) + 10
    });
  });

  describe("Compensation on failure", () => {
    it("should run compensations in reverse order when step fails", async () => {
      compensationLog.length = 0; // Clear log
      const client = restateIngress.serviceClient<FailureWorkflowService>({
        name: "FailureWorkflow",
      });

      await expect(client.run({ value: 7, shouldFail: true })).rejects.toThrow(
        "Intentional failure"
      );

      // Wait a bit for compensations to complete
      await new Promise((r) => setTimeout(r, 500));

      // Compensations should run in reverse order
      expect(compensationLog).toContain("compensate:step2:14"); // 7 * 2
      expect(compensationLog).toContain("compensate:step1:7");
      expect(compensationLog.indexOf("compensate:step2:14")).toBeLessThan(
        compensationLog.indexOf("compensate:step1:7")
      );
    });

    it("should not run compensations when workflow succeeds", async () => {
      compensationLog.length = 0;
      const client = restateIngress.serviceClient<FailureWorkflowService>({
        name: "FailureWorkflow",
      });

      const result = await client.run({ value: 3, shouldFail: false });

      expect(result.finalValue).toBe(16); // (3 * 2) + 10
      expect(compensationLog).toHaveLength(0);
    });
  });

  describe("Terminal error handling", () => {
    it("should trigger compensation for registered terminal errors", async () => {
      compensationLog.length = 0;
      const client = restateIngress.serviceClient<ValidationWorkflowService>({
        name: "ValidationWorkflow",
      });

      await expect(client.run({ email: "invalid-email", value: 5 })).rejects.toThrow(
        "Invalid email format"
      );

      await new Promise((r) => setTimeout(r, 500));

      expect(compensationLog).toContain("compensate:step1:5");
    });

    it("should succeed with valid input", async () => {
      const client = restateIngress.serviceClient<ValidationWorkflowService>({
        name: "ValidationWorkflow",
      });

      const result = await client.run({ email: "test@example.com", value: 5 });

      expect(result.result).toBe(10);
    });
  });
});
