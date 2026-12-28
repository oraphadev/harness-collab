# Fixture harness

An invented project used by the responder tests.

## Conventions

- Every form validates on blur and again on submit, and shows the error below its field.
- Each finished task leaves a record in `memory/tasks/<number>-<slug>/notes.md`.
