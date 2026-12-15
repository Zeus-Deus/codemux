# Codemux

Codemux is a Tauri-based agentic development environment (ADE) with a React/TypeScript frontend and Rust backend.

## Aim

Make Codemux performant, reliable, and easy to use. Do not preserve complexity just because it already exists. Treat these instructions as defaults; the user's explicit direction takes precedence.

## Code clarity

- Default to no comments. Verify claims against the implementation and tests. Put recurring corrections in types, APIs or executable checks.
- Keep public contracts, CLI help, legal notices, existing tooling directives and Rust safety reasoning. Use `External:` only for a verified constraint imposed by a platform, dependency or protocol.
- New directives are limited to interpreter lines, type references, Vitest environments, Vite import hints, pure annotations and Prettier ignores. Fix new lint and type errors at their source.
- Skip implementation diaries and unsolicited documentation. Run `npm run check:comments` before submitting code.

## Verification

- Use the smallest relevant check while iterating. Do not run repository-wide test suites unless requested; CI owns full verification.
- For frontend changes, run `npm run check` and only affected tests with `npm run test -- <test-file>`.
- For Rust changes, run `cargo check -j 2 --manifest-path src-tauri/Cargo.toml`.
- Run only relevant Rust tests with `cargo test -j 2 --manifest-path src-tauri/Cargo.toml <filter> -- --test-threads=2`.

## UI Verification

Run `npm run verify:feature` to list mock journeys. Use `npm run verify:feature -- chat` for the mapped tests or `npm run verify:feature -- chat --browser` for an isolated browser run. Substitute the relevant feature name.

When `$CODEMUX` is set, use `codemux browser` instead of a system browser. For UI changes, run `npm run dev`, inspect `http://localhost:1420`, and capture visual evidence with `codemux browser screenshot`. The development server uses the Tauri mock; use `npm run tauri:dev` when real IPC is required. Stop the development server when finished. Run `codemux browser --help` to discover commands.

## Process Safety

- Never kill processes by name or pattern; stop only processes you started.

## Pull Requests

- Rebase onto the latest `main` before opening a pull request. Stale branches create unnecessary conflicts.
- Use a concise conventional-commit title in plain language.
- Body: the problem in a sentence or two, then how you fixed it. End with the model and harness that did the work.
- UI changes need before/after screenshots in the pull request. Use mock data and exclude sensitive or personal information.
