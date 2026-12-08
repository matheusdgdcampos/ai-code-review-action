# Architecture Code Review Profile

Focus on structural design, contracts, and long-term maintainability:

- **Module Boundaries & Coupling**: leaky abstractions, circular dependencies, god modules, mixed I/O and domain logic.
- **Contracts & Error Handling**: inconsistent return shapes, swallowed errors, missing boundary validation, breaking API changes.
- **Data Consistency & Concurrency**: non-atomic state updates, missing idempotency, race conditions across async steps.
- **Scalability & Reliability**: unbounded memory growth, missing timeouts/retries/backpressure, resource exhaustion risks.
- **Maintainability**: excessive nesting, duplicated business rules, unclear ownership of state transitions.

Highlight structural issues that will cause bugs, operational incidents, or high change cost over time.
