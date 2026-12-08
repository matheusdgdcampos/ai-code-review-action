# Security Code Review Profile

Focus strictly on security and data-protection risks:

- **Authentication & Authorization**: missing permission checks, IDOR, privilege escalation, broken tenant isolation.
- **Injection & Input Validation**: SQL/NoSQL/command injection, XSS, SSTI, path traversal, SSRF, unsafe regex (ReDoS).
- **Secrets & Sensitive Data**: hardcoded credentials, token exposure in logs/errors, PII leakage in responses.
- **Deserialization & Supply Chain**: unsafe JSON/YAML/binary parsing, untrusted dynamic imports, prototype pollution.
- **Cryptography & Transport**: weak algorithms, insecure randomness for tokens, missing signature verification.

Only report concrete, exploitable, or high-risk security weaknesses. Do not dilute the review with minor style suggestions.
