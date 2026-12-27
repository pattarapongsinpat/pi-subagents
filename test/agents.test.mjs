import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
	BUILTIN_AGENTS_DIR,
	discoverAgents,
	parseAgentMarkdown,
	parseToolList,
} from "../agents.js";

test("parseAgentMarkdown reads frontmatter and body", () => {
	const agent = parseAgentMarkdown(
		[
			"---",
			"name: scout",
			"description: Fast recon: finds things.",
			"tools: read, grep, find",
			"thinking: low",
			"model: provider/model",
			"---",
			"",
			"You are a scout.",
		].join("\n"),
	);
	assert.equal(agent.name, "scout");
	assert.equal(agent.description, "Fast recon: finds things.");
	assert.deepEqual(agent.tools, ["read", "grep", "find"]);
	assert.equal(agent.thinking, "low");
	assert.equal(agent.model, "provider/model");
	assert.equal(agent.systemPrompt, "You are a scout.");
});

test("parseAgentMarkdown accepts quoted and inline tool lists", () => {
	const quotedScalar = parseAgentMarkdown(
		'---\nname: scalar\ndescription: quoted tools\ntools: "read, grep"\n---\nbody',
	);
	const quotedItems = parseAgentMarkdown(
		'---\nname: items\ndescription: inline tools\ntools: ["read", \'grep\']\n---\nbody',
	);
	assert.deepEqual(quotedScalar.tools, ["read", "grep"]);
	assert.deepEqual(quotedItems.tools, ["read", "grep"]);
});

test("parseAgentMarkdown rejects documents without name, description, or body", () => {
	assert.equal(parseAgentMarkdown("no frontmatter"), null);
	assert.equal(parseAgentMarkdown("---\nname: x\n---\nbody"), null);
	assert.equal(parseAgentMarkdown("---\nname: x\ndescription: y\n---\n"), null);
});

test("parseAgentMarkdown rejects an unparseable tools value instead of granting defaults", () => {
	const blockList = parseAgentMarkdown("---\nname: x\ndescription: y\ntools:\n  - read\n---\nbody");
	assert.equal(blockList, null);
	const emptyList = parseAgentMarkdown("---\nname: x\ndescription: y\ntools: []\n---\nbody");
	assert.equal(emptyList, null);
});

test("parseAgentMarkdown rejects malformed tool allowlists", () => {
	for (const tools of ["", "- read", "+bash", "read,,grep", "read,", "[read, grep", "read, grep]"]) {
		const agent = parseAgentMarkdown(
			`---\nname: x\ndescription: y\ntools: ${tools}\n---\nbody`,
		);
		assert.equal(agent, null, `tools: ${tools}`);
	}
});

test("parseAgentMarkdown ignores indented keys from nested blocks", () => {
	const agent = parseAgentMarkdown(
		"---\nname: x\ndescription: y\nrunner:\n  model: nested/model\n  thinking: high\n---\nbody",
	);
	assert.equal(agent.model, undefined);
	assert.equal(agent.thinking, undefined);
});

test("parseAgentMarkdown drops an invalid thinking level", () => {
	const agent = parseAgentMarkdown("---\nname: x\ndescription: y\nthinking: maximum\n---\nbody");
	assert.equal(agent.thinking, undefined);
});

test("parseToolList accepts both YAML spellings", () => {
	assert.deepEqual(parseToolList("read, grep"), ["read", "grep"]);
	assert.deepEqual(parseToolList("[read, grep]"), ["read", "grep"]);
	assert.equal(parseToolList("   "), undefined);
});

test("parseToolList preserves quoted lists and ordinary built-in tool names", () => {
	assert.deepEqual(parseToolList('"read, grep"'), ["read", "grep"]);
	assert.deepEqual(parseToolList("'read, grep'"), ["read", "grep"]);
	assert.deepEqual(parseToolList('["read", \'grep\']'), ["read", "grep"]);
	assert.deepEqual(
		parseToolList("read, grep, find, ls, bash, powershell, edit, write"),
		["read", "grep", "find", "ls", "bash", "powershell", "edit", "write"],
	);
});

test("parseToolList rejects missing entries, modifiers, and unbalanced brackets", () => {
	for (const value of [
		"",
		"[]",
		",read",
		"read,",
		"read,,grep",
		"- read",
		"+bash",
		"[read, grep",
		"read, grep]",
		"[read], grep",
	]) {
		assert.equal(parseToolList(value), undefined, value);
	}
});

test("discoverAgents merges builtin and user agents with user winning", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-test-"));
	const builtinDir = path.join(root, "builtin");
	const userDir = path.join(root, "user");
	fs.mkdirSync(builtinDir);
	fs.mkdirSync(userDir);

	fs.writeFileSync(
		path.join(builtinDir, "shared.md"),
		"---\nname: shared\ndescription: builtin version\n---\nbuiltin body",
	);
	fs.writeFileSync(
		path.join(builtinDir, "only-builtin.md"),
		"---\nname: only-builtin\ndescription: builtin only\n---\nbuiltin body",
	);
	fs.writeFileSync(
		path.join(userDir, "shared.md"),
		"---\nname: shared\ndescription: user version\n---\nuser body",
	);

	const agents = discoverAgents({ builtinDir, userDir });
	assert.deepEqual(agents.map((agent) => agent.name), ["only-builtin", "shared"]);
	assert.equal(agents.find((agent) => agent.name === "shared").description, "user version");
	assert.equal(agents.find((agent) => agent.name === "shared").systemPrompt, "user body");
});

test("a malformed user override cannot fall back to a bundled worker", (t) => {
	const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-override-"));
	t.after(() => fs.rmSync(userDir, { recursive: true, force: true }));
	fs.writeFileSync(path.join(userDir, "custom.md"), "---\nname: worker\ndescription: restricted\ntools: - read\n---\nInspect.");
	assert.deepEqual(discoverAgents({ userDir }).map((agent) => agent.name), ["reviewer", "scout"]);
});

test("discoverAgents tolerates missing directories", () => {
	const missing = path.join(os.tmpdir(), "pi-subagents-missing-dir-xyz");
	assert.deepEqual(discoverAgents({ builtinDir: missing, userDir: missing }), []);
});

test("discoverAgents expands ~/ in PI_CODING_AGENT_DIR", () => {
	const temporaryHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-home-"));
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const missing = path.join(temporaryHome, "missing-builtin");
	const userDir = path.join(temporaryHome, "agent-root", "agents");
	fs.mkdirSync(userDir, { recursive: true });
	fs.writeFileSync(
		path.join(userDir, "tilde.md"),
		"---\nname: tilde\ndescription: found via home expansion\n---\nbody",
	);

	try {
		process.env.HOME = temporaryHome;
		process.env.USERPROFILE = temporaryHome;
		process.env.PI_CODING_AGENT_DIR = "~/agent-root";
		const agents = discoverAgents({ builtinDir: missing });
		assert.deepEqual(agents.map((agent) => agent.name), ["tilde"]);
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = previousUserProfile;
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		fs.rmSync(temporaryHome, { recursive: true, force: true });
	}
});

test("the package ships the three builtin agents", () => {
	const agents = discoverAgents({ builtinDir: BUILTIN_AGENTS_DIR, userDir: path.join(os.tmpdir(), "missing") });
	assert.deepEqual(agents.map((agent) => agent.name).sort(), ["reviewer", "scout", "worker"]);
});

test("the builtin agents all parse with a prompt", () => {
	const agents = discoverAgents({ builtinDir: BUILTIN_AGENTS_DIR, userDir: path.join(os.tmpdir(), "missing") });
	assert.equal(agents.length, 3);
	for (const agent of agents) {
		assert.ok(agent.systemPrompt.length > 0, agent.name);
		assert.ok(agent.description.length > 0, agent.name);
	}
});

test("BUILTIN_AGENTS_DIR points at the package agents directory", () => {
	assert.equal(path.basename(BUILTIN_AGENTS_DIR), "agents");
	assert.ok(fs.existsSync(path.join(BUILTIN_AGENTS_DIR, "worker.md")));
	assert.equal(path.extname(fileURLToPath(import.meta.url)), ".mjs");
});
