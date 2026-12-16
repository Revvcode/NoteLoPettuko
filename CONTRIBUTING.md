# Contributing

Thanks for helping! This project is small and intentionally simple: no accounts, no stored content, free-tier friendly.

1. Open an issue before starting anything large.
2. `npm ci` (Node 24+), then make your change in a branch.
3. Run `npm run test:ci` and `npm run build` (the build needs `VITE_SIGNALING_HOST` set, any value works for a smoke test). Add or update tests in `test/` for behaviour changes.
4. Keep PRs focused. Do not add runtime dependencies, trackers or analytics without discussion.
5. Report security issues privately; see [SECURITY.md](SECURITY.md).

By contributing you agree your work is released under the MIT license. The NoteLoPettuko name and logo are not licensed for reuse.
