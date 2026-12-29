# Drawing modules

The stdio host is in ../../src/mcp. The worker imports these modules and
../shared directly. Keep file I/O and live editor operations in Rust.
See ../README.md for tests and filtered subtree updates.

## Coding Conventions

- **Allman brace style**: Opening braces go on their own line for all control structures, functions, objects, and callbacks.
- Prefer `function()` expressions over arrow functions for callbacks.
