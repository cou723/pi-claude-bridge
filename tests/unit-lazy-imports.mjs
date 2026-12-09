/**
 * The Agent SDK and the MCP SDK are the heaviest imports of this extension, and pi
 * pays for every top-level import at startup. They must stay dynamic imports in both
 * the TypeScript source and the shipped bundle (dist/index.js).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const HEAVY = /["'](@anthropic-ai\/claude-agent-sdk|@modelcontextprotocol\/sdk[^"']*)["']/;

// A static import statement whose module is a heavy SDK. `import type` is erased and does not count.
function staticHeavyImports(text) {
	const found = [];
	// Matches `import ... from "x"` and `import "x"`, including multi-line named imports.
	for (const match of text.matchAll(/^import\s+(?!type\b)(?:[^"';]*?\sfrom\s+)?(["'][^"']+["'])/gm)) {
		if (HEAVY.test(match[1])) found.push(match[0].replace(/\s+/g, " "));
	}
	return found;
}

describe("heavy SDKs are imported lazily", () => {
	for (const file of readdirSync(join(root, "src")).filter((name) => name.endsWith(".ts"))) {
		it(`src/${file} has no static runtime import of them`, () => {
			assert.deepEqual(staticHeavyImports(readFileSync(join(root, "src", file), "utf8")), []);
		});
	}

	it("dist/index.js has no static runtime import of them (run `npm run build`)", () => {
		const dist = join(root, "dist", "index.js");
		assert.ok(existsSync(dist), "dist/index.js is missing; run `npm run build`");
		assert.deepEqual(staticHeavyImports(readFileSync(dist, "utf8")), []);
	});

	it("the guard itself recognises a static import and ignores type-only ones", () => {
		assert.equal(staticHeavyImports('import { query } from "@anthropic-ai/claude-agent-sdk";').length, 1);
		assert.equal(staticHeavyImports('import {\n  McpServer,\n} from "@modelcontextprotocol/sdk/server/mcp.js";').length, 1);
		assert.equal(staticHeavyImports('import "@anthropic-ai/claude-agent-sdk";').length, 1);
		assert.equal(staticHeavyImports('import type { query } from "@anthropic-ai/claude-agent-sdk";').length, 0);
		assert.equal(staticHeavyImports('const m = await import("@anthropic-ai/claude-agent-sdk");').length, 0);
	});
});
