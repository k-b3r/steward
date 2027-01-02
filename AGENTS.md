# AGENTS.md

Project notes for coding agents. Read `CONTEXT.md` first (architecture decision, module list), and `docs/adr/README.md` for the decisions so far.

The coding standards are in `CODING_STANDARDS.md`. Pi gets them from the `standards-loader` extension. Claude Code does not read this file by itself: it needs a `CLAUDE.md` that imports it.

The book in `docs/book/` explains the project in plain English. Keep it current: a pull request that changes behavior, a module, a decision or the status updates the matching page in the same pull request, and the date on `docs/book/status.md`.
Do not add test counts or decision-record counts to the book: they go stale and cause merge conflicts.
