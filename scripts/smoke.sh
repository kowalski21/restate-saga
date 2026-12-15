#!/usr/bin/env bash
set -euo pipefail
root=$PWD
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
npm pack --silent --pack-destination "$tmp"
cd "$tmp"
echo '{"private":true,"type":"module"}' > package.json
npm install --no-audit --no-fund --ignore-scripts ./*.tgz "@restatedev/restate-sdk@${1:-1.19.0}" awilix@12 @types/node@22 @standard-schema/spec@1
cat > consumer.ts <<'TS'
import { createSagaWorkflow, createSagaStep, StepResponse } from "@kowalski21/restate-saga";
import type { InferServiceType } from "@kowalski21/restate-saga";
const step = createSagaStep({
  name: "double",
  run: async ({ input }: { input: number }) => new StepResponse(input * 2, input),
});
const service = createSagaWorkflow("Test", async (saga, n: number) => step(saga, n));
type Definition = InferServiceType<typeof service>;
function consumer(ctx: import("@restatedev/restate-sdk").Context) {
  const client = ctx.serviceClient<Definition>({ name: "Test" });
  const result: Promise<number> = client.run(1);
  // @ts-expect-error Reject incorrect input.
  client.run("1");
  return result;
}
TS
"$root/node_modules/.bin/tsc" --strict --noEmit --target ES2022 --module NodeNext consumer.ts
node --input-type=module -e 'import { createSagaContextStep, createContainerStep } from "@kowalski21/restate-saga"'
