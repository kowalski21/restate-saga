import type { SagaStep, SagaWorkflowOptions } from "./types.js";
import { createSagaWorkflow, type SagaWorkflowService } from "./workflows.js";

export interface SagaBuilder<Name extends string, Input, Value> {
  /** Feed the last result to another step on the same compensation stack. */
  step<Next>(next: SagaStep<Value, Next>): SagaBuilder<Name, Input, Next>;
  /** Transform a result deterministically, without creating a journal entry. */
  map<Next>(project: (value: Value, input: Input) => Next): SagaBuilder<Name, Input, Awaited<Next>>;
  build(options?: SagaWorkflowOptions): SagaWorkflowService<Name, Input, Value>;
}

/** An immutable chain. The first step determines the workflow input. */
export function sagaWorkflow<Name extends string, Input, Value>(
  name: Name,
  first: SagaStep<Input, Value>
): SagaBuilder<Name, Input, Value> {
  return {
    step(next) {
      return sagaWorkflow(name, async (saga, input: Input) => next(saga, await first(saga, input)));
    },
    map<Next>(project: (value: Value, input: Input) => Next) {
      return sagaWorkflow<Name, Input, Awaited<Next>>(
        name,
        async (saga, input): Promise<Awaited<Next>> =>
          await project(await first(saga, input), input)
      );
    },
    build(options) {
      return createSagaWorkflow(name, first, options);
    },
  };
}
