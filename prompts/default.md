# Default Code Review Profile

Focus on a balanced, practical engineering review across:

- **Bugs & Logic**: edge cases, null/undefined handling, race conditions, off-by-one errors, incorrect assumptions, broken error handling.
- **Security**: auth/authz gaps, injection vectors, secret/PII leaks, unsafe parsing or input validation.
- **Performance**: unnecessary loops/N+1 queries, memory leaks, blocking I/O on hot paths.
- **Architecture & Code Quality**: unclear contracts, tight coupling, duplicated non-trivial logic, misleading naming.
- **Tests**: missing coverage for critical branches, regressions, or edge cases introduced in this change.

Prioritize real, reproducible issues with concrete impact. Skip trivial formatting nitpicks or purely stylistic preferences.
