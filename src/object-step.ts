import type * as restate from "@restatedev/restate-sdk";
import { createSagaContextStep, StepResponse } from "./steps.js";
import type { SagaStep, SagaStepOptions } from "./types.js";

type ObjectCall<Handlers, Input> = {
  client: restate.Client<Handlers>;
  ctx: restate.Context;
  key: string;
  input: Input;
};

type ObjectRollback<Handlers, Input, Output> = ObjectCall<Handlers, Input> &
  ({ failed: true; result: undefined } | { failed: false; result: Output });

/**
 * Call a keyed Virtual Object directly through Restate. The key selector must be
 * deterministic. Rollback is registered before run, so make undo safe to repeat
 * even when the object rejected the request or the outcome is unknown.
 */
export function createSagaObjectStep<Handlers, Input, Output>(config: {
  name: string;
  object: restate.VirtualObjectDefinition<string, Handlers>;
  key: (input: Input) => string;
  run: (args: ObjectCall<Handlers, Input>) => Promise<Output>;
  compensate?: (args: ObjectRollback<Handlers, Input, Output>) => Promise<void>;
  options?: Pick<SagaStepOptions, "asTerminalError">;
}): SagaStep<Input, Output> {
  type Call = ObjectCall<Handlers, Input>;
  const undo = config.compensate;
  const step = createSagaContextStep<Call, Output, { call: Call; result: Output }>({
    name: config.name,
    options: config.options,
    run: async ({ input: call }) => {
      const result = await config.run(call);
      return new StepResponse(result, { call, result });
    },
    compensate:
      undo &&
      ((_, status) => {
        if (status.source === "input") {
          return undo({ ...status.data, failed: true, result: undefined });
        }
        const { call, result } = status.data;
        return undo({ ...call, failed: false, result });
      }),
  });

  return async (saga, input) => {
    const { ctx } = saga;
    const key = config.key(input);
    const client = ctx.objectClient<restate.VirtualObjectDefinition<string, Handlers>>(
      config.object,
      key
    );
    return step(saga, { ctx, client, key, input });
  };
}
