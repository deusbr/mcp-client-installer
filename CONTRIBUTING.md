# Contributing to mcp-client-installer

Thank you for your interest in contributing to **mcp-client-installer**!

## Development Setup

1. Fork this repository and create a topic branch from `main`:
   ```bash
   git checkout -b feat/my-improvement
   ```
   Requires Node.js >= 18 (see `engines` in `package.json`); there are no dependencies to install.
2. Make focused, minimal changes without external runtime dependencies unless strictly justified.
3. Never commit secrets, tokens, or local configuration snapshots.

## Verification Before Opening a Pull Request

Run the same checks that CI runs on ubuntu, windows and macos with Node 18, 20, 22 and 24:

```bash
npm run check
npm test
```

## Pull Request Checklist

- [ ] Linked to a GitHub Issue describing the bug or enhancement
- [ ] All tests pass locally (`npm run check` and `npm test`, same as CI)
- [ ] Documentation (`README.md`) updated if user-facing CLI flags, tools, or schemas changed
- [ ] Zero hardcoded secrets or untracked build artifacts
