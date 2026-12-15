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
import { createSagaResultStep, defineSagaVirtualObject, objectClient, objectSendClient } from "@kowalski21/restate-saga";
import type { InferObjectType } from "@kowalski21/restate-saga";
const reserve = createSagaResultStep({
  name: "reserve",
  run: async (quantity: number) => ({ id: String(quantity) }),
  compensate: async result => {
    result.id.toUpperCase();
    // @ts-expect-error The result has no quantity field.
    result.quantity;
  },
});
import { sagaWorkflow, createContainerResultStep } from "@kowalski21/restate-saga";
import { createSagaTest } from "@kowalski21/restate-saga/testing";
const chain = sagaWorkflow("Checkout", reserve);
const checkout = chain.map(({ id }, quantity) => id + quantity.toFixed()).build();
const local: Promise<string> = createSagaTest().run(checkout, 2);
// @ts-expect-error The previous step returned an object, not a number.
chain.step(reserve);
// @ts-expect-error Input is inferred from reserve.
createSagaTest().run(checkout, "2");
createSagaStep<number, boolean, string>({
  name: "rollback",
  run: async ({ input }) => new StepResponse(true, String(input)),
  compensate: async (data, status) => {
    if (status.source === "input") status.data.toFixed();
    else status.data.toUpperCase();
    const legacy: string | number = data;
    const failed: boolean = status.failed;
  },
});
createContainerResultStep<{ prefix: string }>()({
  name: "id",
  run: async ({ services }, n: number) => services.prefix + n,
  compensate: async (_, value) => {
    value.toUpperCase();
    // @ts-expect-error Result is a string
    value.toFixed();
  },
});
const legacy = {
  name: "Legacy",
  handlers: { ping: async (_: unknown, value: string) => value.length },
};
const ping = defineSagaVirtualObject("Ping", { ping: async () => "pong" });
const wallet = defineSagaVirtualObject("Wallet", {
  deposit: async (_saga, _ctx, input: { amount: number }) => input.amount,
}, {
  balance: async ctx => (await ctx.get<number>("balance")) ?? 0,
});
import { createSagaObjectStep, type SagaStep } from "@kowalski21/restate-saga";
type Deposit = { wallet: string; amount: number };
const deposit = createSagaObjectStep({
  name: "Deposit",
  object: wallet,
  key: (input: Deposit) => input.wallet,
  run: ({ client, input }) => {
    // @ts-expect-error The object has no withdraw handler.
    client.withdraw();
    // @ts-expect-error The amount must be a number.
    client.deposit({ amount: "wrong" });
    return client.deposit({ amount: input.amount });
  },
  compensate: async args => {
    if (!args.failed) args.result.toFixed();
    // @ts-expect-error A failure may have no result.
    args.result.toFixed();
    await args.client.balance();
  },
});
const typedDeposit: SagaStep<Deposit, number> = deposit;
function walletClient(ctx: import("@restatedev/restate-sdk").Context) {
  const legacyResult: Promise<number> = objectClient(ctx, legacy, "key").ping("value");
  const legacyExplicit: Promise<number> = objectClient<typeof legacy>(ctx, legacy, "key").ping("value");
  const pong: Promise<string> = objectClient(ctx, ping, "key").ping();
  // @ts-expect-error A missing shared handler should not create an index signature.
  objectClient(ctx, ping, "key").unknown();
  const direct = ctx.objectClient<InferObjectType<typeof wallet>>({ name: "Wallet" }, "key");
  const total: Promise<number> = direct.balance();
  const client = objectClient(ctx, wallet, "key");
  const amount: Promise<number> = client.deposit({ amount: 5 });
  // @ts-expect-error Unknown method
  client.withdraw();
  // @ts-expect-error Invalid deposit input
  client.deposit({ amount: "5" });
  // @ts-expect-error Shared handler takes no business input
  direct.balance(3);
  // @ts-expect-error Send clients check the same input
  objectSendClient(ctx, wallet, "key").deposit({ amount: false });
}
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
node --input-type=module -e 'import { createSagaTest } from "@kowalski21/restate-saga/testing"; await createSagaTest().run(async () => 42, undefined)'
