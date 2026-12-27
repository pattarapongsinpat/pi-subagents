import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
	__test,
	buildChildArgs,
	formatRunning,
	getPiInvocation,
	quoteCmdArg,
} from "../index.js";
import piSubagents from "../index.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));

const agent = {
	name: "scout",
	description: "recon",
	tools: ["read", "grep"],
	model: undefined,
	thinking: "low",
	systemPrompt: "You are a scout.",
};

function runFixture(mode, options = {}) {
	process.env.PI_SUBAGENT_PI_BINARY = FIXTURE;
	process.env.FAKE_PI_MODE = mode;
	return __test.runAgent(agent, "do the thing", { cwd: process.cwd(), ...options });
}

test("formatRunning renders counts and clears when idle", () => {
	assert.equal(formatRunning(new Map()), undefined);
	assert.equal(
		formatRunning(new Map([["worker", 2], ["scout", 1], ["reviewer", 0]])),
		"subagents: scout 1, worker 2",
	);
});

test("buildChildArgs produces an isolated json print run", () => {
	const args = buildChildArgs(agent, { promptPath: "/tmp/p.md" });
	assert.deepEqual(args.slice(0, 6), ["--mode", "json", "-p", "--no-session", "-ne", "-ns"]);
	assert.ok(args.includes("--no-mcp"));
	assert.ok(args.includes("--tools"));
	assert.equal(args[args.indexOf("--tools") + 1], "read,grep");
	assert.equal(args[args.indexOf("--thinking") + 1], "low");
	assert.equal(args[args.indexOf("--append-system-prompt") + 1], "/tmp/p.md");
	assert.ok(!args.some((arg) => arg.startsWith("Task:")), "the task goes on stdin, not argv");
});

test("buildChildArgs precedence is call, agent, then parent", () => {
	const withModel = { ...agent, model: "agent/model" };
	const fromCall = buildChildArgs(withModel, { promptPath: "/p", model: "call/model", parentModel: "parent/model" });
	assert.equal(fromCall[fromCall.indexOf("--model") + 1], "call/model");

	const fromAgent = buildChildArgs(withModel, { promptPath: "/p", parentModel: "parent/model" });
	assert.equal(fromAgent[fromAgent.indexOf("--model") + 1], "agent/model");

	const fromParent = buildChildArgs(agent, { promptPath: "/p", parentModel: "parent/model" });
	assert.equal(fromParent[fromParent.indexOf("--model") + 1], "parent/model");
});

test("a model suffix overrides agent thinking and an explicit level takes priority", () => {
	for (const thinking of [undefined, "medium"]) {
		const args = buildChildArgs(agent, { model: "provider/id:high", thinking });
		assert.equal(args[args.indexOf("--model") + 1], "provider/id");
		assert.equal(args[args.indexOf("--thinking") + 1], thinking ?? "high");
	}
});

test("getPiInvocation prefers an explicit binary, then the running pi CLI", () => {
	const explicit = getPiInvocation(["--version"], {
		env: { PI_SUBAGENT_PI_BINARY: "/opt/pi" },
		argv1: "/some/cli.js",
		execPath: "/usr/bin/node",
		platform: "linux",
	});
	assert.deepEqual(explicit, { command: "/opt/pi", args: ["--version"] });

	const explicitScript = getPiInvocation(["--version"], {
		env: { PI_SUBAGENT_PI_BINARY: "/opt/pi.mjs" },
		execPath: "/usr/bin/node",
	});
	assert.deepEqual(explicitScript, { command: "/usr/bin/node", args: ["/opt/pi.mjs", "--version"] });

	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-invocation-"));
	const cli = path.join(root, "pi-coding-agent", "dist", "bundle", "cli.js");
	fs.mkdirSync(path.dirname(cli), { recursive: true });
	fs.writeFileSync(cli, "// cli\n");
	const fromScript = getPiInvocation(["--version"], { env: {}, argv1: cli, execPath: "/usr/bin/node" });
	assert.deepEqual(fromScript, { command: "/usr/bin/node", args: [cli, "--version"] });

	const other = path.join(root, "bundle", "cli.js");
	fs.mkdirSync(path.dirname(other));
	fs.writeFileSync(other, "// unrelated host");
	const fromHost = getPiInvocation(["--version"], {
		env: {},
		argv1: other,
		execPath: "/usr/bin/node",
		platform: "linux",
	});
	assert.deepEqual(fromHost, { command: "pi", args: ["--version"] });
});

test("getPiInvocation runs the pi.cmd shim through a shell on Windows", () => {
	const fromPath = getPiInvocation(["--append-system-prompt", "C:\\Temp dir\\p.md"], {
		env: {},
		argv1: "C:\\host\\runner.mjs",
		execPath: "node.exe",
		platform: "win32",
	});
	assert.deepEqual(fromPath, {
		command: 'pi --append-system-prompt "C:\\Temp dir\\p.md"',
		args: [],
		shell: true,
	});

	const explicitCmd = getPiInvocation(["-p"], {
		env: { PI_SUBAGENT_PI_BINARY: String.raw`D:\tools\pi.cmd` },
		platform: "win32",
	});
	assert.equal(explicitCmd.shell, true);
	assert.equal(explicitCmd.command, String.raw`D:\tools\pi.cmd -p`);

	assert.throws(() => quoteCmdArg('has "quote"'), /cmd\.exe/);
	assert.throws(() => quoteCmdArg("%PATH%"), /cmd\.exe/);
});

test("helpers extract and truncate model output", () => {
	assert.equal(
		__test.extractText({ content: [{ type: "text", text: "a" }, { type: "toolCall" }, { type: "text", text: "b" }] }),
		"ab",
	);
	assert.equal(__test.extractText({ content: "plain" }), "plain");
});

test("persistOutput saves oversized output to a readable file", () => {
	const small = __test.persistOutput("scout", "hi");
	assert.equal(small.text, "hi");
	assert.equal(small.filePath, undefined);

	const big = `${"x".repeat(120_000)}TAIL_MARKER`;
	const saved = __test.persistOutput("scout", big);
	assert.ok(saved.filePath, "expected a saved file path");
	assert.match(saved.text, /Full output saved to/);
	assert.ok(saved.text.length < 100_200, `head too long: ${saved.text.length}`);
	try {
		const full = fs.readFileSync(saved.filePath, "utf-8");
		assert.equal(full, big);
		assert.match(full, /TAIL_MARKER/);
	} finally {
		fs.rmSync(saved.filePath, { force: true });
	}
});

test("runAgent returns the child's final text", async () => {
	const result = await runFixture("ok");
	assert.equal(result.failed, false);
	assert.equal(result.output, "FAKE_OK");
	assert.equal(result.model, "fake/model");
	assert.ok(result.durationMs >= 0);
});

test("runAgent sends a long task on stdin", async () => {
	process.env.PI_SUBAGENT_PI_BINARY = FIXTURE;
	process.env.FAKE_PI_MODE = "echo-task";
	const task = "y".repeat(50_000);
	const result = await __test.runAgent(agent, task, { cwd: process.cwd() });
	assert.equal(result.failed, false, result.output);
	assert.equal(result.output, `TASK_LENGTH=${task.length + "Task: ".length} START=Task: yyyyyy`);
});

test("runAgent puts the subagent preamble before the agent prompt", async () => {
	const result = await runFixture("echo-prompt");
	assert.equal(result.failed, false, result.output);
	assert.match(result.output, /^You are running as a subagent in a non-interactive process\./);
	assert.match(result.output, /final message\nis the only thing returned/);
	assert.ok(result.output.endsWith("\n\nYou are a scout."), result.output);
});

test("terminal failures preserve the reason and never pass off progress as a final answer", async () => {
	for (const [mode, reason] of [["empty-final", /no final answer/], ["length", /limit reached/], ["aborted", /cancelled by provider/]]) {
		const result = await runFixture(mode);
		assert.equal(result.failed, true);
		assert.match(result.output, reason);
		if (mode === "length") assert.match(result.output, /partial answer/);
	}
});

test("runAgent preserves multibyte output", async () => {
	const result = await runFixture("utf8");
	assert.equal(result.output, "h\u00e9llo w\u00f6rld - \u65e5\u672c\u8a9e");
});

test("runAgent surfaces the failure reason even after earlier text", async () => {
	const result = await runFixture("error-after-text");
	assert.equal(result.failed, true);
	assert.match(result.output, /boom/);
	assert.match(result.output, /working on it/);
});

test("runAgent reports a timeout with a reason", async () => {
	const result = await runFixture("hang", { timeoutMs: 300 });
	assert.equal(result.failed, true);
	assert.match(result.output, /timed out/);
});

test("runAgent reports an abort with a reason", async () => {
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 200);
	const result = await runFixture("hang", { signal: controller.signal, timeoutMs: 30_000 });
	assert.equal(result.failed, true);
	assert.match(result.output, /aborted/);
});

test("runAgent returns immediately when the signal is already aborted", async () => {
	const controller = new AbortController();
	controller.abort();
	const result = await runFixture("ok", { signal: controller.signal });
	assert.equal(result.failed, true);
	assert.match(result.output, /aborted/);
});

test("static tool guidance does not require a disabled companion tool", () => {
	const tools = new Map();
	piSubagents({
		registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: () => {},
		on: () => {},
		events: { on: () => () => {} },
	});

	const subagent = tools.get("subagent");
	assert.match(subagent.description, /configured Pi tools/);
	assert.match(subagent.description, /follow-up message when it finishes/);
	assert.ok(![...subagent.promptGuidelines, subagent.description].some((line) => line.includes("subagent_runs")));

	const runs = tools.get("subagent_runs");
	const runsText = [runs.description, runs.promptSnippet, ...runs.promptGuidelines].join("\n");
	assert.doesNotMatch(runsText, /subagent\s*\(/);
	assert.doesNotMatch(runsText, /Use subagent to/);
});

function widgetUi() {
	const widgets = [];
	return {
		widgets,
		theme: { fg: (_color, text) => text },
		setWidget(key, content, options) {
			widgets.push({
				key,
				options,
				lines: content,
			});
		},
	};
}

// pi.events, as far as this extension uses it: it listens for the goal row.
function eventBus() {
	const handlers = new Map();
	const emitted = [];
	return {
		handlers,
		emitted,
		on(channel, handler) {
			if (!handlers.has(channel)) handlers.set(channel, []);
			handlers.get(channel).push(handler);
			return () => {};
		},
		emit(channel, data) {
			emitted.push({ channel, data });
		},
		fire(channel) {
			for (const handler of handlers.get(channel) ?? []) handler({});
		},
	};
}

test("the subagent tool reports the running count for its kind", async () => {
	process.env.PI_SUBAGENT_PI_BINARY = FIXTURE;
	process.env.FAKE_PI_MODE = "ok";

	const tools = new Map();
	const events = eventBus();
	const pi = {
		registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: () => {},
		on: () => {},
		events,
	};
	piSubagents(pi);

	const ui = widgetUi();
	const ctx = {
		cwd: process.cwd(),
		model: { provider: "fake", id: "model" },
		thinkingLevel: "off",
		mode: "tui",
		ui,
	};

	const result = await tools.get("subagent").execute("call-1", { agent: "scout", task: "hi" }, undefined, undefined, ctx);

	assert.equal(result.content[0].text, "FAKE_OK");
	assert.equal(result.details.agent, "scout");
	const running = ui.widgets.find(({ key, lines }) => key === "subagents" && lines?.[0]?.trimEnd() === "subagents: scout 1");
	assert.ok(running, `expected a running count, saw ${JSON.stringify(ui.widgets)}`);
	assert.deepEqual(running.options, { placement: "belowEditor" });
	assert.equal(ui.widgets.at(-1).lines, undefined);
});

test("the running row is re-set when the goal row changes, so it stays below it", async () => {
	process.env.PI_SUBAGENT_PI_BINARY = FIXTURE;
	process.env.FAKE_PI_MODE = "delay";
	const { tools, ctx, widgets, events, emit } = backgroundHarness();

	assert.ok(events.handlers.has("pi-goal:row"), "expected a listener for the goal row");
	await tools.get("subagent").execute("c1", { agent: "scout", task: "hi", background: true }, undefined, undefined, ctx);

	// pi draws widgets in the order they were last set. Re-setting this row after
	// the goal row is what keeps it underneath.
	const before = widgets.length;
	events.fire("pi-goal:row");
	assert.equal(widgets.length, before + 1);
	assert.equal(widgets.at(-1).key, "subagents");
	assert.equal(widgets.at(-1).lines[0].trimEnd(), "subagents: scout 1");

	emit("session_shutdown");
	await new Promise((resolve) => setTimeout(resolve, 1000));
});

function backgroundHarness() {
	const tools = new Map();
	const sent = [];
	const handlers = new Map();
	const events = eventBus();
	piSubagents({
		registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: () => {},
		on: (event, handler) => handlers.set(event, handler),
		sendMessage: (message, options) => sent.push({ message, options }),
		events,
	});
	const ui = widgetUi();
	const ctx = {
		cwd: process.cwd(),
		model: { provider: "fake", id: "model" },
		thinkingLevel: "off",
		mode: "tui",
		ui,
	};
	const emit = (event) => handlers.get(event)?.({}, ctx);
	return { tools, sent, ctx, emit, widgets: ui.widgets, events };
}

test("a background subagent returns immediately and can be collected with wait", async () => {
	process.env.PI_SUBAGENT_PI_BINARY = FIXTURE;
	process.env.FAKE_PI_MODE = "delay";
	const { tools, sent, ctx, widgets, events } = backgroundHarness();

	const started = await tools
		.get("subagent")
		.execute("c1", { agent: "scout", task: "hi", background: true }, undefined, undefined, ctx);
	assert.equal(started.details.status, "running");
	const runId = started.details.run;
	assert.match(started.content[0].text, new RegExp(runId));

	const listed = await tools.get("subagent_runs").execute("c2", {}, undefined, undefined, ctx);
	assert.match(listed.content[0].text, new RegExp(runId));

	const fetched = await tools
		.get("subagent_runs")
		.execute("c3", { run: runId, wait: true }, undefined, undefined, ctx);
	assert.match(fetched.content[0].text, /DELAYED_OK/);

	assert.deepEqual(events.emitted.filter((e) => e.channel === "pi-background:jobs").map((e) => e.data.count), [1, 0]);
	// An explicit waiter already has the result; do not notify it twice.
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(sent.length, 0, `expected no duplicate notification, saw ${JSON.stringify(sent)}`);

	// The finished run drops out of the row.
	assert.ok(
		widgets.some(({ key, lines }) => key === "subagents" && lines?.[0]?.trimEnd() === "subagents: scout 1"),
		`expected the row while running, saw ${JSON.stringify(widgets)}`,
	);
	assert.equal(widgets.at(-1).lines, undefined, `expected the row to clear, saw ${JSON.stringify(widgets.at(-1))}`);
});

test("a background subagent notifies when it finishes without a waiter", async () => {
	process.env.PI_SUBAGENT_PI_BINARY = FIXTURE;
	process.env.FAKE_PI_MODE = "ok";
	const { tools, sent, ctx } = backgroundHarness();

	await tools.get("subagent").execute("c1", { agent: "scout", task: "hi", background: true }, undefined, undefined, ctx);
	await new Promise((resolve) => setTimeout(resolve, 150));

	assert.ok(
		sent.some(
			({ message, options }) =>
				message.customType === "pi-subagent-result" && /FAKE_OK/.test(message.content) && options.triggerTurn === true,
		),
		`expected a completion notification, saw ${JSON.stringify(sent)}`,
	);
});

test("single-shot modes reject background work before a child starts", async () => {
	const { tools, ctx, widgets } = backgroundHarness();
	for (const mode of ["print", "json"]) {
		await assert.rejects(
			tools.get("subagent").execute("c1", { agent: "scout", task: "hi", background: true }, undefined, undefined, { ...ctx, mode }),
			/background: false/,
		);
	}
	assert.equal(widgets.length, 0);
});

test("subagent_runs rejects an unknown run", async () => {
	const { tools, ctx } = backgroundHarness();
	await assert.rejects(
		() => tools.get("subagent_runs").execute("c1", { run: "nope" }, undefined, undefined, ctx),
		/Unknown background run/,
	);
});

test("an aborted wait returns at once and the run still notifies", async () => {
	process.env.PI_SUBAGENT_PI_BINARY = FIXTURE;
	process.env.FAKE_PI_MODE = "delay";
	const { tools, sent, ctx } = backgroundHarness();

	const started = await tools
		.get("subagent")
		.execute("c1", { agent: "scout", task: "hi", background: true }, undefined, undefined, ctx);
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 20);
	const waited = await tools
		.get("subagent_runs")
		.execute("c2", { run: started.details.run, wait: true }, controller.signal, undefined, ctx);
	assert.match(waited.content[0].text, /Stopped waiting/);

	await new Promise((resolve) => setTimeout(resolve, 1500));
	assert.ok(
		sent.some(({ message }) => /DELAYED_OK/.test(message.content)),
		`expected a completion notification, saw ${JSON.stringify(sent)}`,
	);
});

test("a background run killed at shutdown stays cancelled and does not notify", async () => {
	process.env.PI_SUBAGENT_PI_BINARY = FIXTURE;
	process.env.FAKE_PI_MODE = "hang";
	const { tools, sent, ctx, emit } = backgroundHarness();

	const started = await tools
		.get("subagent")
		.execute("c1", { agent: "scout", task: "hi", background: true }, undefined, undefined, ctx);
	await new Promise((resolve) => setTimeout(resolve, 200));
	emit("session_shutdown");
	await new Promise((resolve) => setTimeout(resolve, 1000));

	const listed = await tools.get("subagent_runs").execute("c2", { run: started.details.run }, undefined, undefined, ctx);
	assert.equal(listed.details.status, "cancelled");
	assert.equal(sent.length, 0, `expected no notification, saw ${JSON.stringify(sent)}`);
});
