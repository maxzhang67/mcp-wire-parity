# Contributing to mcp-wire-parity

Use Node.js 20 or 22. From a fresh checkout, run the same checks as CI.

```sh
npm ci
npm run typecheck
npm test
npm run demo
```

The TypeScript sources are in `src/`. The build writes ESM and declarations to `dist/`. Tests use the Node test runner against compiled JavaScript. To exercise one test file during development, run `npm run build`, then `node --test dist/test/cli.test.js`.

For a behavior change, include a small synthetic fixture, the expected result, and a test that distinguishes the old behavior from the new one. For a parity case, specify the actor, target organization, operation, and expected outcome on each transport. For replay changes, include both the original input and the point where the replay should diverge.

Keep contributions compatible with the project's MIT license. Use original examples and public specifications. Omit credentials, customer records, and proprietary code from fixtures and issue reports.

In the pull request, describe the observable change, the checks you ran, and any compatibility impact for existing callers or saved traces. Report security issues privately as described in [SECURITY.md](SECURITY.md).
