/**
 * Agent discovery for the minimal pi-subagents extension.
 *
 * An agent is one markdown file with frontmatter and a system prompt body:
 *
 *     ---
 *     name: scout
 *     description: Fast codebase recon
 *     tools: read, grep, find, ls, bash
 *     thinking: low
 *     ---
 *     You are a scouting subagent...
 *
 * Discovery reads two directories: the agents shipped with this package
 * (builtin) and the user's `<config>/agents` directory. A user agent with the
 * same name overrides the builtin one.
 *
 * The parser is deliberately tiny: it handles simple `key: value` frontmatter
 * and comma-separated tool lists, so the package needs no YAML dependency.
 * Only flat, unindented keys are read; a document whose `tools` key cannot be
 * parsed is rejected rather than silently falling back to pi's default tools.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** Agents bundled with this package (child `agents/` directory). */
export const BUILTIN_AGENTS_DIR = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"agents",
);

const ALLOWED_KEYS = new Set(["name", "description", "tools", "model", "thinking"]);
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function stripQuotes(value) {
	if (
		value.length >= 2 &&
		((value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'")))
	) {
		return value.slice(1, -1);
	}
	return value;
}

/** Accept comma-separated tool names, optionally quoted or wrapped in `[]`. */
export function parseToolList(value) {
	if (typeof value !== "string") return undefined;
	let inner = value.trim();
	if (/^(?:"[^"]*"|'[^']*')$/.test(inner)) inner = stripQuotes(inner).trim();
	if (inner.startsWith("[") && inner.endsWith("]")) inner = inner.slice(1, -1);
	const tools = inner.split(",").map((item) => stripQuotes(item.trim()).trim());
	// Pi interprets +/- modifiers relative to its default tools.
	return tools.every((name) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) ? tools : undefined;
}

function expandHomePath(value) {
	if (value === "~") return os.homedir();
	if (value.startsWith("~/") || value.startsWith("~\\")) {
		return path.join(os.homedir(), value.slice(2));
	}
	return value;
}

/** Parse one agent markdown document; returns null when it is not a valid agent. */
export function parseAgentMarkdown(content, filePath = "<memory>", rejectedNames) {
	const text = String(content).replace(/^\uFEFF/, "");
	const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
	if (!match) return null;

	const frontmatter = {};
	for (const rawLine of match[1].split(/\r?\n/)) {
		// Nested/indented keys (for example a `runner:` block) are not ours.
		if (/^[ \t]/.test(rawLine)) continue;
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const separator = line.indexOf(":");
		if (separator <= 0) continue;
		const key = line.slice(0, separator).trim();
		if (!ALLOWED_KEYS.has(key)) continue;
		const value = line.slice(separator + 1).trim();
		frontmatter[key] = key === "tools" ? value : stripQuotes(value);
	}

	const name = frontmatter.name;
	const description = frontmatter.description;
	if (!name) return null;

	const tools = parseToolList(frontmatter.tools);
	const systemPrompt = text.slice(match[0].length).trim();
	if (!description || !systemPrompt || ("tools" in frontmatter && !tools)) {
		rejectedNames?.add(name);
		return null;
	}

	const thinking =
		typeof frontmatter.thinking === "string" && THINKING_LEVELS.has(frontmatter.thinking)
			? frontmatter.thinking
			: undefined;

	return {
		name,
		description,
		tools,
		model: frontmatter.model || undefined,
		thinking,
		systemPrompt,
		filePath,
	};
}

function readAgentsFromDir(dir, source, rejectedNames) {
	const agents = [];
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		const filePath = path.join(dir, entry.name);
		let content;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}
		const agent = parseAgentMarkdown(content, filePath, rejectedNames);
		if (agent) agents.push({ ...agent, source });
	}
	return agents;
}

/**
 * Discover agents from the builtin and user directories. A user agent with the
 * same name as a builtin agent wins. Results are sorted by name.
 */
export function discoverAgents(options = {}) {
	const builtinDir = options.builtinDir ?? BUILTIN_AGENTS_DIR;
	const agentDir = expandHomePath(
		options.agentDir ||
		process.env.PI_CODING_AGENT_DIR ||
		path.join(os.homedir(), ".pi", "agent"),
	);
	const userDir = options.userDir ?? path.join(agentDir, "agents");

	const byName = new Map();
	for (const agent of readAgentsFromDir(builtinDir, "builtin")) {
		byName.set(agent.name, agent);
	}
	const rejected = new Set();
	for (const agent of readAgentsFromDir(userDir, "user", rejected)) {
		byName.set(agent.name, agent);
	}
	// Never substitute a more permissive bundled agent for a broken override.
	for (const name of rejected) byName.delete(name);
	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}
