# Restate Saga compatibility and reliability

Work branch `improve/restate-compatibility` from `main`. The groups below track the review backlog. No release or version bump is implied.

## Maintenance

- [x] Validate both retry policies when creating ordinary, strict and container steps. Cover the unsigned 32-bit boundaries, omitted limits, invalid durations and interval factors. Document that the initial attempt counts. See [#3](https://github.com/kowalski21/restate-saga/issues/3) and [SDK #806](https://github.com/restatedev/sdk-typescript/issues/806).
- [x] Update the development SDK, client and Testcontainers to [1.19.0](https://github.com/restatedev/sdk-typescript/releases/tag/v1.19.0). Pin the integration server to [1.8.1](https://github.com/restatedev/restate/releases/tag/v1.8.1) in [server.ts](tests/integration/server.ts).
- [x] Resolve handler-level terminal errors before rollback, including child workflows. Preserve the primary error if scope disposal also fails.
- [x] Move wallet state access outside journaled external actions, restore balance and history on rollback, and test a failed transfer against real server state. See [wallet example](examples/04-virtual-object.ts).
- [x] Fix factory and client signatures in tests. Compile all ten examples and test the public declarations from an installed tarball.
- [x] Add [CI](.github/workflows/ci.yml) for clean installation, typechecking, build, package smoke tests, unit tests and Docker integration tests.

## Execution and rollback

- [x] Share registration, retry handling, error mapping and compensation across ordinary and container steps. Centralize scope disposal for service and workflow factories. See [execution.ts](src/execution.ts) and [container.ts](src/container.ts).
- [x] Keep the default stop policy. Allow opt-in continuation after terminal rollback failures. Report typed failures and unattempted counts while preserving the original cause. Propagate retryable failures.
- [x] Add context-aware steps for clients, state and timers. Keep external steps inside ctx.run. Document the [execution boundaries](https://docs.restate.dev/develop/ts/durable-steps).
- [x] Derive options from the native service, workflow and object types. Strip saga-only options before registration.
- [x] Test forced replay after three successful steps, transient retry, cancellation while waiting, cancellation during rollback, rollback across suspension and strict registration. See [workflow tests](tests/integration/workflow.test.ts).
- [x] Check nested rollback and scoped dependency recreation on replay. Verify each nested handler shares the current parent scope and distinct requests remain isolated.
- [x] Cover observer failures, nested error mapping, rollback policy and retry bounds in [execution tests](tests/execution.test.ts).

## Observability and composition

- [x] Expose lifecycle notifications, typed compensation failures and invocation-based idempotency keys. Document replay behavior and operation label uniqueness in the [README](README.md#retry-and-rollback).
- [x] Evaluate [durable coroutines](https://docs.restate.dev/develop/ts/concurrent-tasks) using the [quote example](examples/10-coroutine.ts) and run it against the pinned server. The generator package stays a development dependency. Consumers using this example install it explicitly.

## Local verification

| Command | Result |
| --- | --- |
| `npm ci` | Clean dependency installation |
| `npm run typecheck` | Source, tests and examples passed |
| `npm run build` | JavaScript and declarations emitted |
| `npm run smoke -- 1.10.0` and `npm run smoke -- 1.19.0` | Packed consumer import and strict type checks passed |
| `npm test` | 96 tests passed in 8 files with Docker and forced replay |

The runtime suite uses SDK 1.19.0. The minimum peer check covers package imports and consumer types only. The smoke fixture includes Awilix and the Standard Schema types. Forced replay exercises journal recovery across suspensions, without physically restarting the server. The GitHub Actions workflow awaits its first hosted run.

## Additive developer experience improvements

- [x] Add `createSagaResultStep` for plain async results with success-only compensation. Exercise retries, cancellation, replay and falsy results.
- [x] Add `defineSagaVirtualObject` for typed SDK clients. Remove the handwritten account client from integration tests. Keep the existing factory and explicit client generics.
- [x] Check input and output inference, invalid calls and legacy signatures in both packed consumer fixtures. Typecheck the new README snippets.
- [x] Rerun typecheck, build and Docker tests. All 97 tests passed across 8 files.

## Workflow authoring and local testing

- [x] Add the immutable `sagaWorkflow` builder. Verify chain inference, incompatible inputs, independent branches and execution on Restate.
- [x] Expose typed rollback data through `status.source` and `status.data`. Cover thrown errors, partial failures with compensation data and successful operations. Keep the original data argument and `status.failed`.
- [x] Add `createContainerResultStep` and the scoped factory's `createResultStep`. Exercise scoped payment refunds during replay.
- [x] Export `createSagaTest` from `@kowalski21/restate-saga/testing`. Verify local call order, configured rollback policy, lifecycle events and unsupported operations. Callbacks execute once with real user code.
- [x] Include step names in terminal rollback diagnostics. Keep the registration index for repeated and manually registered compensations.
- [x] Typecheck the [README examples](README.md#compose-and-test-a-workflow), build declarations and run both packed SDK fixtures. Passed 62 Docker-free tests and 103 total tests including Docker integration.

## Keyed Virtual Object steps

- [x] Update the README introduction to describe TypeScript business transaction orchestration with plain functions and dependency injection.
- [x] Add `createSagaObjectStep` with a typed client, deterministic key selection, plain results and pre-registered rollback. Verify success and failure contexts with a native object.
- [x] Document concurrency boundaries and include an [inventory example](examples/11-inventory.ts). Test competing checkouts, key isolation, repeat releases and a declined payment against Restate 1.8.1.
- [x] Verify both SDK consumer fixtures, README snippet, typecheck and build. All 64 unit tests and 107 total tests passed.

## Packed package end-to-end verification

- [x] Run Restate 1.8.1 with ten isolated example workers and 18 registered services. Keep ingress and admin bound to localhost.
- [x] Compile all eleven examples against the installed tarball and verify the installed distribution matches the local build.
- [x] Fix Directus nested payment construction and approval signals. Verify both approval decisions, checkout idempotency, rollback order, wallet state and concurrent inventory reservations.
- [x] Verify the server reports a suspended approval before restarting its worker. Signal and attach to the same workflow after restart.
- [x] Repeat setup on the existing stack. All 12 end-to-end tests and 107 unit and integration tests passed locally. External systems are simulated by the examples. See [Docker setup](README.md#run-all-examples-with-docker).
