import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { discoverAgents } from "./agents.js";

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_OUTPUT_CHARS = 100_000;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_STDERR_CHARS = 64_000;
const MAX_FINISHED_RUNS = 20;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

// Put before every agent's prompt: only the final assistant text is returned,
// and a `-p` child has no one to answer its questions.
const SUBAGENT_PREAMBLE = [
	"You are running as a subagent in a non-interactive process. Your final message",
	"is the only thing returned to the agent that called you, so put your complete",
	"result in it. No one can answer questions during the run; if something is",
	"unclear, state your assumption, or report what is missing as your result.",
].join("\n");

const SUBAGENT_PARAMS = {
	type: "object",
	properties: {
		agent: {
			type: "string",
			description: "Name of the agent to run.",
		},
		task: {
			type: "string",
			description: "Task to delegate to the agent.",
		},
		cwd: {
			type: "string",
			description: "Working directory for the agent, absolute or relative to the current directory. Defaults to the current directory.",
		},
		model: {
			type: "string",
			description: "Model override (provider/id, optional :thinking suffix). Overrides the agent definition.",
		},
		thinking: {
			type: "string",
			enum: THINKING_LEVELS,
			description: "Thinking level override. Overrides the agent definition.",
		},
		background: {
			type: "boolean",
			description: "Return immediately and keep the agent running. You are notified when it finishes.",
		},
		timeoutMs: {
			type: "number",
			minimum: 1000,
			maximum: MAX_TIMER_MS,
			description: `Abort the agent after this many milliseconds. Default ${DEFAULT_TIMEOUT_MS}.`,
		},
	},
	required: ["agent", "task"],
	additionalProperties: false,
};

const TOOL_GUIDELINES = [
	"Use subagent to delegate a self-contained task to a fresh agent with an isolated context window.",
	"Prefer one focused task per call; to run several agents in parallel, issue several subagent calls in the same turn.",
	"Give the agent all the context it needs in the task text; it does not see this conversation.",
	"In TUI or RPC sessions, use background: true to keep working while the agent runs. Its result arrives in a follow-up message.",
];

function agentCatalog() {
	const agents = discoverAgents();
	if (agents.length === 0) return "No agents are installed.";
	return agents.map((agent) => `${agent.name} (${agent.description})`).join("; ");
}

/** Footer text such as `subagents: scout 2, worker 1`, or undefined when idle. */
export function formatRunning(counts) {
	const parts = [...counts.entries()]
		.filter(([, count]) => count > 0)
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([name, count]) => `${name} ${count}`);
	return parts.length > 0 ? `subagents: ${parts.join(", ")}` : undefined;
}

/** Quote one argument for cmd.exe. Rejects characters cmd.exe expands even inside quotes. */
export function quoteCmdArg(value) {
	if (/^[\w\-.,:/\\=@+]+$/.test(value)) return value;
	if (/["%\r\n]/.test(value)) throw new Error(`Cannot pass this argument through cmd.exe: ${value}`);
	return `"${value}"`;
}

// Node cannot spawn a .cmd file (such as the npm `pi.cmd` shim) without a shell.
// The line is passed pre-quoted as one string; Node warns when shell gets an args array.
function shellInvocation(command, args) {
	return { command: [command, ...args].map(quoteCmdArg).join(" "), args: [], shell: true };
}

/** Resolve the command that starts another pi process. */
export function getPiInvocation(args, deps = {}) {
	const env = deps.env ?? process.env;
	const execPath = deps.execPath ?? process.execPath;
	const argv1 = deps.argv1 ?? process.argv[1];
	const platform = deps.platform ?? process.platform;

	const explicit = typeof env.PI_SUBAGENT_PI_BINARY === "string" ? env.PI_SUBAGENT_PI_BINARY.trim() : "";
	if (explicit) {
		if (/\.(mjs|cjs|js)$/i.test(explicit)) return { command: execPath, args: [explicit, ...args] };
		if (platform === "win32" && /\.(cmd|bat)$/i.test(explicit)) return shellInvocation(explicit, args);
		return { command: explicit, args };
	}

	if (argv1 && /[\\/]pi-coding-agent[\\/]dist[\\/](?:bundle[\\/])?cli\.[cm]?js$/i.test(argv1) && fs.existsSync(argv1)) {
		return { command: execPath, args: [path.resolve(argv1), ...args] };
	}

	return platform === "win32" ? shellInvocation("pi", args) : { command: "pi", args };
}

/**
 * Build the argv for one child run. Pure so it can be tested without spawning.
 * The task is not an argument: it goes on stdin, which pi reads as the prompt,
 * so it is not limited by the Windows command-line length.
 */
export function buildChildArgs(agent, options = {}) {
	const args = ["--mode", "json", "-p", "--no-session", "-ne", "-ns", "--no-mcp"];
	const model = options.model ?? agent.model ?? options.parentModel;
	const suffix = model?.split(":").at(-1);
	const hasLevel = model?.includes(":") && THINKING_LEVELS.includes(suffix);
	if (model) args.push("--model", hasLevel ? model.slice(0, -suffix.length - 1) : model);
	const callLevel = options.model && hasLevel ? suffix : undefined;
	const agentLevel = agent.model && !options.model && hasLevel ? suffix : undefined;
	const thinking = options.thinking ?? callLevel ?? agent.thinking ?? agentLevel ?? options.parentThinking;
	if (thinking) args.push("--thinking", thinking);

	if (agent.tools && agent.tools.length > 0) {
		args.push("--tools", agent.tools.join(","));
	}

	if (agent.systemPrompt) {
		args.push("--append-system-prompt", options.promptPath);
	}

	return args;
}

function extractText(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("");
}

const OUTPUT_DIR = path.join(os.tmpdir(), "pi-subagent-output");

/**
 * Keep the returned text within the cap. When the full output does not fit,
 * save it to a file and return that path so the caller can read the rest.
 */
export function persistOutput(agentName, text) {
	if (text.length <= MAX_OUTPUT_CHARS) return { text, filePath: undefined };

	const head = text.slice(0, MAX_OUTPUT_CHARS);
	try {
		fs.mkdirSync(OUTPUT_DIR, { recursive: true });
		const safeName = agentName.replace(/[^\w.-]+/g, "_");
		const filePath = path.join(
			OUTPUT_DIR,
			`${safeName}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.md`,
		);
		fs.writeFileSync(filePath, text, { encoding: "utf-8", mode: 0o600, flag: "wx" });
		return {
			text: `${head}\n\n[Output truncated at ${MAX_OUTPUT_CHARS} characters. Full output saved to ${filePath}.]`,
			filePath,
		};
	} catch (error) {
		return {
			text: `${head}\n\n[Output truncated at ${MAX_OUTPUT_CHARS} characters; could not save the full output: ${error.message}.]`,
		};
	}
}

function writePromptFile(agent) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
	try {
		const file = path.join(dir, "prompt.md");
		fs.writeFileSync(file, `${SUBAGENT_PREAMBLE}\n\n${agent.systemPrompt}`, { encoding: "utf-8", mode: 0o600 });
		return { dir, file };
	} catch (error) {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best effort.
		}
		throw error;
	}
}

/**
 * Kill a child and the processes it started. Windows uses taskkill /T; other
 * platforms signal the child's process group (it is spawned detached).
 */
function killTree(proc, platform = process.platform) {
	if (!proc || proc.exitCode !== null || proc.signalCode) return;
	if (platform === "win32") {
		try {
			spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			}).on("error", () => {});
		} catch {
			// Best effort.
		}
		return;
	}
	const signalTree = (signal) => {
		try {
			process.kill(-proc.pid, signal);
			return true;
		} catch {
			try {
				proc.kill(signal);
				return true;
			} catch {
				return false;
			}
		}
	};
	if (!signalTree("SIGTERM")) return;
	const hard = setTimeout(() => signalTree("SIGKILL"), 5000);
	hard.unref?.();
}

function runAgent(agent, task, options) {
	return new Promise((resolve) => {
		if (options.signal?.aborted) {
			resolve({ failed: true, output: "aborted before start", aborted: true });
			return;
		}

		let promptFile;
		if (agent.systemPrompt) {
			try {
				promptFile = writePromptFile(agent);
			} catch (error) {
				resolve({ failed: true, output: `Could not write the agent prompt: ${error.message}` });
				return;
			}
		}

		const startedAt = Date.now();
		let settled = false;
		let buffer = "";
		let stderr = "";
		let finalText = "";
		let priorText = "";
		let stopReason;
		let errorMessage;
		let usage;
		let model;
		let killReason;
		let aborted = false;
		let timer;
		let onAbort;

		const cleanup = () => {
			if (promptFile) {
				try {
					fs.rmSync(promptFile.dir, { recursive: true, force: true });
				} catch {
					// Best effort.
				}
			}
		};

		const finish = (result) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			if (onAbort) options.signal?.removeEventListener?.("abort", onAbort);
			cleanup();
			resolve({ ...result, durationMs: Date.now() - startedAt });
			options.onLiveProcess?.(proc, false);
		};

		const handleLine = (line) => {
			if (!line.trim()) return;
			let event;
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}
			if (event.type !== "message_end" || !event.message) return;
			const message = event.message;
			if (message.role !== "assistant") return;
			if (finalText) priorText = finalText;
			finalText = extractText(message);
			stopReason = message.stopReason;
			errorMessage = message.errorMessage;
			if (message.model) model = message.model;
			if (message.usage) usage = message.usage;
		};

		let proc;
		try {
			const args = buildChildArgs(agent, { ...options, promptPath: promptFile?.file });
			const invocation = getPiInvocation(args);
			proc = spawn(invocation.command, invocation.args, {
				cwd: options.cwd,
				stdio: ["pipe", "pipe", "pipe"],
				shell: invocation.shell === true,
				detached: process.platform !== "win32",
				windowsHide: true,
			});
		} catch (error) {
			finish({ failed: true, output: `Could not start the agent process: ${error.message}` });
			return;
		}
		options.onLiveProcess?.(proc, true);
		proc.stdin.on("error", () => {});
		proc.stdin.end(`Task: ${task}`);
		proc.stdout.setEncoding("utf8");
		proc.stderr.setEncoding("utf8");

		timer = setTimeout(() => {
			killReason = `timed out after ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms`;
			killTree(proc);
		}, Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMER_MS));
		timer.unref?.();

		onAbort = () => {
			aborted = true;
			killReason = "aborted";
			killTree(proc);
		};
		if (options.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}

		let lastUpdate = "";
		proc.stdout.on("data", (chunk) => {
			buffer += chunk;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) handleLine(line);
			if (finalText && finalText !== lastUpdate) {
				lastUpdate = finalText;
				options.onUpdate?.(finalText);
			}
		});

		proc.stderr.on("data", (chunk) => {
			stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS);
		});

		proc.on("error", (error) => {
			finish({ failed: true, output: `Could not start the agent process: ${error.message}` });
		});

		proc.on("close", (exitCode) => {
			if (buffer.trim()) handleLine(buffer);
			let reason = killReason;
			if (!reason) {
				if (stopReason === "error") reason = errorMessage || "Subagent failed.";
				else if (stopReason === "aborted") reason = errorMessage || "Subagent aborted.";
				else if (stopReason === "length") reason = "Incomplete response: model output limit reached.";
				else if (exitCode !== 0) reason = "Subagent exited with code " + exitCode;
				else if (stopReason === "toolUse" || !finalText.trim()) reason = "Subagent returned no final answer.";
			}
			const failed = Boolean(reason);
			const output = failed
				? [reason, finalText || priorText, stderr.trim()].filter(Boolean).join("\n\n")
				: finalText;
			finish({
				failed,
				output,
				stopReason: stopReason ?? (aborted ? "aborted" : killReason ? "timeout" : undefined),
				model,
				usage,
				exitCode,
			});
		});
	});
}

/** Resolve true when the promise settles, or false as soon as the signal aborts. */
function waitUnlessAborted(promise, signal) {
	if (!signal) return promise.then(() => true, () => true);
	if (signal.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const onAbort = () => resolve(false);
		signal.addEventListener("abort", onAbort, { once: true });
		const done = () => {
			signal.removeEventListener("abort", onAbort);
			resolve(true);
		};
		promise.then(done, done);
	});
}

export default function piSubagents(pi) {
	const running = new Map();
	const live = new Set();
	const backgroundRuns = new Map();
	let backgroundSeq = 0;
	// Bumped on session_shutdown so runs from an old session do not touch the
	// counts of a new one.
	let generation = 0;
	let statusCtx;

	const refresh = () => {
		try {
			const text = formatRunning(running);
			const label = text ? statusCtx?.ui?.theme.fg("dim", text) : undefined;
			const content = label ? [label] : undefined;
			statusCtx?.ui?.setWidget?.("subagents", content, { placement: "belowEditor" });
		} catch {
			// A status update must never break a tool call.
		}
	};

	// Optional coordination when pi-goal is installed.
	pi.events?.on?.("pi-goal:row", refresh);

	const publishJobs = () => {
		const count = [...backgroundRuns.values()].filter((run) => run.status === "running").length;
		pi.events?.emit?.("pi-background:jobs", { source: "pi-subagents", count });
	};

	const notifyBackground = (run) => {
		const seconds = Math.round(((run.finishedAt ?? Date.now()) - run.startedAt) / 1000);
		const label = run.status === "failed" ? "failed" : "finished";
		const text = run.output ?? "(no output)";
		try {
			pi.sendMessage(
				{
					customType: "pi-subagent-result",
					content: `Background subagent ${run.agent} (${run.id}) ${label} in ${seconds}s:\n\n${text}`,
					display: true,
					details: { run: run.id, agent: run.agent, status: run.status },
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} catch {
			// The session may be shutting down.
		}
	};

	const finishedIds = [];
	const recordFinished = (id) => {
		finishedIds.push(id);
		if (finishedIds.length > MAX_FINISHED_RUNS) backgroundRuns.delete(finishedIds.shift());
	};

	const catalog = agentCatalog();

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Run a task in a fresh pi agent with its own context window.",
			"The agent runs in a separate process, does not see this conversation, and returns its final answer.",
			"Each agent has access to its configured Pi tools. Child processes load no extensions, skills or MCP servers.",
			"Output over 100,000 characters is truncated and the full text is saved to a file named in the result.",
			"In TUI or RPC mode, set background: true to return immediately; its result arrives as a follow-up message when it finishes.",
			`Available agents: ${catalog}`,
		].join(" "),
		promptSnippet: "Delegate a self-contained task to a fresh agent with an isolated context window.",
		promptGuidelines: TOOL_GUIDELINES,
		parameters: SUBAGENT_PARAMS,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			statusCtx = ctx;
			if (params.background && (ctx.mode === "print" || ctx.mode === "json")) {
				throw new Error("Background agents require a TUI or RPC session. Retry with background: false.");
			}
			const available = discoverAgents();
			const agent = available.find((candidate) => candidate.name === params.agent);
			if (!agent) {
				throw new Error(
					`Unknown agent "${params.agent}". Available agents: ${available.map((a) => a.name).join(", ") || "none"}.`,
				);
			}

			const cwd = path.resolve(ctx.cwd ?? process.cwd(), params.cwd ?? ".");
			let cwdStat;
			try {
				cwdStat = fs.statSync(cwd);
			} catch {
				throw new Error(`Working directory does not exist: ${cwd}`);
			}
			if (!cwdStat.isDirectory()) throw new Error(`Working directory is not a directory: ${cwd}`);

			running.set(agent.name, (running.get(agent.name) ?? 0) + 1);
			refresh();

			const runGeneration = generation;
			const decrement = () => {
				if (runGeneration !== generation) return;
				const next = (running.get(agent.name) ?? 1) - 1;
				if (next > 0) running.set(agent.name, next);
				else running.delete(agent.name);
				refresh();
			};

			const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
			const background = params.background === true;
			const done = runAgent(agent, params.task, {
				cwd,
				model: params.model ?? undefined,
				thinking: params.thinking ?? undefined,
				parentModel,
				parentThinking: ctx.thinkingLevel ?? pi.getThinkingLevel?.(),
				timeoutMs: params.timeoutMs ?? DEFAULT_TIMEOUT_MS,
				// A background run outlives this tool call, so it must not be bound
				// to the call's abort signal.
				signal: background ? undefined : signal,
				onUpdate:
					!background && onUpdate
						? (text) => onUpdate({ content: [{ type: "text", text }], details: {} })
						: undefined,
				onLiveProcess: (proc, add) => {
					if (add) live.add(proc);
					else live.delete(proc);
				},
			});

			if (background) {
				const id = `sa-${++backgroundSeq}`;
				const run = { id, agent: agent.name, startedAt: Date.now(), status: "running", done };
				backgroundRuns.set(id, run);
				publishJobs();
				const settle = (status, result) => {
					// Killed by session_shutdown; nobody is left to tell.
					if (run.status === "cancelled") return;
					run.status = status;
					run.finishedAt = Date.now();
					delete run.done;
					run.failed = result.failed;
					run.output = persistOutput(agent.name, result.output).text;
					decrement();
					recordFinished(run.id);
					publishJobs();
					// A caller already waiting for this run gets the result from
					// subagent_runs; notifying too would deliver it twice.
					if (!run.waiters) notifyBackground(run);
				};
				done.then(
					(result) => settle(result.failed ? "failed" : "done", result),
					(error) => settle("failed", { failed: true, output: `Background run crashed: ${error?.message ?? error}` }),
				);
				return {
					content: [
						{
							type: "text",
							text: `Started ${agent.name} in the background as ${id}. Keep working; you will be told when it finishes. Use subagent_runs to list runs or wait for this one.`,
						},
					],
					details: { run: id, agent: agent.name, status: "running" },
				};
			}

			try {
				const result = await done;
				const persisted = persistOutput(agent.name, result.output);
				return {
					content: [{ type: "text", text: persisted.text }],
					details: {
						agent: agent.name,
						model: result.model,
						stopReason: result.stopReason,
						usage: result.usage,
						exitCode: result.exitCode,
						durationMs: result.durationMs,
						outputFile: persisted.filePath,
					},
					...(result.failed ? { isError: true } : {}),
				};
			} finally {
				decrement();
			}
		},
	});

	pi.registerTool({
		name: "subagent_runs",
		label: "Subagent Runs",
		description:
			"List background runs, or read one run's status and result. Set wait to block until a running run finishes.",
		promptSnippet: "List or collect background runs.",
		promptGuidelines: [
			"Use subagent_runs to check a background run or read its result.",
			"Pass run and wait: true to block until that run finishes before continuing.",
		],
		parameters: {
			type: "object",
			properties: {
				run: { type: "string", description: "Run id of a background run." },
				wait: { type: "boolean", description: "Wait for the run to finish before returning." },
			},
			required: [],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			statusCtx = ctx;
			const elapsed = (run) => `${Math.round(((run.finishedAt ?? Date.now()) - run.startedAt) / 1000)}s`;
			if (!params.run) {
				if (backgroundRuns.size === 0) {
					return { content: [{ type: "text", text: "No background runs." }], details: {} };
				}
				const text = [...backgroundRuns.values()]
					.sort((a, b) => a.startedAt - b.startedAt)
					.map((run) => `${run.id}  ${run.agent}  ${run.status}  ${elapsed(run)}`)
					.join("\n");
				return { content: [{ type: "text", text }], details: {} };
			}
			const run = backgroundRuns.get(params.run);
			if (!run) throw new Error(`Unknown background run "${params.run}".`);
			let stoppedWaiting = false;
			if (params.wait && run.status === "running") {
				run.waiters = (run.waiters ?? 0) + 1;
				try {
					stoppedWaiting = !(await waitUnlessAborted(run.done, signal));
				} finally {
					run.waiters -= 1;
				}
			}
			const header = `${run.id}  ${run.agent}  ${run.status}  ${elapsed(run)}`;
			let text = run.output !== undefined ? `${header}\n\n${run.output}` : header;
			if (stoppedWaiting) text += "\n\nStopped waiting; the run is still going and will report when it finishes.";
			return {
				content: [{ type: "text", text }],
				details: { run: run.id, agent: run.agent, status: run.status },
				...(run.failed ? { isError: true } : {}),
			};
		},
	});

	pi.registerCommand("subagents", {
		description: "List available agents, running counts, and background runs.",
		async handler(_args, ctx) {
			const available = discoverAgents();
			const lines = available.map((agent) => {
				const count = running.get(agent.name) ?? 0;
				const state = count > 0 ? ` [${count} running]` : "";
				return `${agent.name}${state} - ${agent.description}`;
			});
			if (backgroundRuns.size > 0) {
				lines.push("", "Background runs:");
				for (const run of backgroundRuns.values()) lines.push(`  ${run.id}  ${run.agent}  ${run.status}`);
			}
			ctx.ui.notify(lines.length > 0 ? lines.join("\n") : "No agents found.");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		statusCtx = ctx;
		running.clear();
		refresh();
		backgroundRuns.clear();
		finishedIds.length = 0;
		publishJobs();
	});

	pi.on("session_shutdown", () => {
		generation += 1;
		for (const proc of live) killTree(proc);
		live.clear();
		for (const run of backgroundRuns.values()) {
			if (run.status === "running") {
				delete run.done;
				run.status = "cancelled";
				run.finishedAt = Date.now();
			}
		}
		running.clear();
		statusCtx = undefined;
		publishJobs();
	});
}

export const __test = {
	SUBAGENT_PARAMS,
	persistOutput,
	extractText,
	runAgent,
	killTree,
};
