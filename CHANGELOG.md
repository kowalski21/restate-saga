# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-12-15

### Added
- Compose typed steps with `sagaWorkflow` and return plain results with `createSagaResultStep` and `createContainerResultStep`.
- Use `createSagaContextStep` for durable operations and `createSagaObjectStep` for keyed calls with compensation. Infer Virtual Object clients through `defineSagaVirtualObject`.
- Inspect lifecycle events, named compensation failures and typed rollback data. Use `sagaIdempotencyKey` to derive stable operation keys.
- Run local tests with `createSagaTest` from `@kowalski21/restate-saga/testing`. The repository includes a Docker Compose suite for all eleven examples.

### Changed
- Rollback preserves the original terminal failure. The default policy still stops on a terminal compensation failure. Set `compensationPolicy.onFailure` to `"continue"` to attempt remaining compensations.
- Step definitions now reject invalid retry settings upfront. Both retry policies require `maxRetryAttempts` to be an integer from 0 through 4294967295, including the first attempt ([#3](https://github.com/kowalski21/restate-saga/issues/3)).
- Updated development dependencies to Restate SDK 1.19.0 and tested against Restate Server 1.8.1. The SDK peer range remains `^1.10.0`.

### Fixed
- Apply terminal error mapping before rollback, including nested handlers.
- Preserve workflow failures when scoped dependency cleanup also fails.

## [0.3.0] - 2026-02-09

### Added
- Scoped saga factory pattern with `defineSagaFactory` for per-invocation scoped containers
- Scope disposal strategies (`true`, `false`, `"on-success"`, custom function)
- Factory type inference helpers (`InferFactory`, `InferFactoryServiceType`, etc.)
- Saga factory example (`examples/09-saga-factory.ts`)

## [0.2.0] - 2026-02-02

### Added
- Dependency injection support with Awilix container integration
- Factory type inference helpers

### Changed
- Improved type safety and removed `as any` casts

## [0.1.0] - 2026-01-25

### Added
- Initial release of `@kowalski21/restate-saga`
- Saga pattern implementation for Restate durable workflows
- Automatic compensation handling for failed workflows
- Step-based workflow definition with `addStep()`
- Support for calling Restate services from saga workflows
- `InferServiceType` helper for SDK client compatibility
- Literal workflow name type preservation for type-safe client usage
- Unit and integration tests
- Example usage files
- Documentation for external client usage
