# cou723 fork

A fork of [elidickinson/pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge), based on v0.12.0, kept for faster pi startup. Behaviour is meant to match upstream except where listed below. Work happens on the `cou723/pi-claude-bridge` branch; `upstream` is the original repository.

## What differs from upstream

- **The Agent SDK and the MCP SDK load on first use**, not when pi starts. `src/index.ts` calls `loadQuery()` and `src/mcp-server.ts` provides `loadMcpSdk()`; both run at the top of a query, before any state changes, so the code after them stays synchronous. `createToolServer()` is still synchronous but throws if `loadMcpSdk()` has not finished.
- **pi loads `dist/index.js`**, a bundle of `src` built by esbuild with every bare import left external (`package.json` → `pi.extensions`). It removes the per-launch TypeScript transpile; jiti's cache lives in `/tmp/jiti`, so the first launch after a reboot paid for it again.
- **A prompt that differs only in section order resolves to its capture.** pi 1.9.1 added a `<model>` section; the prompt a provider receives is replayed from the transcript's section patches, and there `<model>` follows `<cwd>`, while `ctx.getSystemPrompt()` renders it before `<cwd>`. Upstream's exact-match lookup then throws `prompt-capture: no capture for this … system prompt` on every turn. `canonicalSectionOrder` in `src/prompt-capture.ts` compares the two with top-level sections sorted; any change to a section's text still fails.
- **`tests/unit-lazy-imports.mjs`** fails if either SDK becomes a static runtime import again, in `src` or in `dist`.

Measured on pi 1.8.0, extension only, median of 5 launches until pi waits for input: 0.38 s with no extension, 0.61 s with upstream's `src/index.ts`, 0.43 s with `dist/index.js`. These numbers need an install without a copy of `@earendil-works/*` in `node_modules`; with one (a dev checkout, for example) Node loads that copy a second time and the gain disappears.

## Working on it

```sh
npm ci --ignore-scripts
npm run typecheck && npm run test:unit
npm run build            # regenerate dist/index.js after any change under src/
npm run check:dist       # fails when the committed dist is stale
```

Commit `dist/index.js` together with the `src` change that produced it. Anything that loads this extension by path (for example a subagent's extension list) must point at `dist/index.js`.

## Following upstream

Rebase `cou723/pi-claude-bridge` onto the new upstream tag, resolve conflicts in `src/index.ts` and `src/mcp-server.ts` (the changes are small and local), then `npm run build` and run the tests.
