import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_ENDPOINT, loadWebSearchConfig } from "./config.ts";

function withConfig(file: unknown, run: (dir: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "web-search-config-"));
	try {
		if (file !== undefined) {
			writeFileSync(join(dir, "web-search.json"), typeof file === "string" ? file : JSON.stringify(file));
		}
		run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function withEnv(name: string, value: string | undefined, run: () => void): void {
	const previous = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
	try {
		run();
	} finally {
		if (previous === undefined) delete process.env[name];
		else process.env[name] = previous;
	}
}

test("missing file uses the default endpoint and API key env", () => {
	withEnv("DEEPSEEK_API_KEY", "default-key", () => {
		withConfig(undefined, (dir) => {
			const config = loadWebSearchConfig(dir);
			assert.equal(config.endpoint, DEFAULT_ENDPOINT);
			assert.equal(config.apiKey, "default-key");
			assert.deepEqual(config.warnings, []);
		});
	});
});

test("falls back to DeepSeek_API_Key when DEEPSEEK_API_KEY is unset", () => {
	withEnv("DEEPSEEK_API_KEY", undefined, () => {
		withEnv("DeepSeek_API_Key", "mixed-case-key", () => {
			withConfig(undefined, (dir) => {
				const config = loadWebSearchConfig(dir);
				assert.equal(config.apiKey, "mixed-case-key");
				assert.deepEqual(config.warnings, []);
			});
		});
	});
});

test("expands environment references in apiKey", () => {
	withEnv("WEB_SEARCH_TEST_KEY", "env-key", () => {
		withConfig({ apiKey: "$WEB_SEARCH_TEST_KEY" }, (dir) => {
			const config = loadWebSearchConfig(dir);
			assert.equal(config.apiKey, "env-key");
			assert.deepEqual(config.warnings, []);
		});
	});
});

test("invalid JSON falls back with a warning", () => {
	withConfig("not json{", (dir) => {
		const config = loadWebSearchConfig(dir);
		assert.equal(config.endpoint, DEFAULT_ENDPOINT);
		assert.equal(config.warnings.length, 1);
	});
});

test("rejects insecure endpoints and falls back to the default", () => {
	withConfig({ endpoint: "http://search.example.com/v1/tools/search", apiKey: "literal" }, (dir) => {
		const config = loadWebSearchConfig(dir);
		assert.equal(config.endpoint, DEFAULT_ENDPOINT);
		assert.equal(config.apiKey, "literal");
		assert.equal(config.warnings.length, 1);
	});
});

test("warns on missing or unsafe apiKey values", () => {
	withEnv("WEB_SEARCH_TEST_MISSING", undefined, () => {
		withConfig({ apiKey: "$WEB_SEARCH_TEST_MISSING" }, (dir) => {
			const config = loadWebSearchConfig(dir);
			assert.equal(config.apiKey, undefined);
			assert.equal(config.warnings.length, 1);
		});
	});
	withConfig({ apiKey: "key\nX-Injected: 1" }, (dir) => {
		const config = loadWebSearchConfig(dir);
		assert.equal(config.apiKey, undefined);
		assert.equal(config.warnings.length, 1);
	});
});
