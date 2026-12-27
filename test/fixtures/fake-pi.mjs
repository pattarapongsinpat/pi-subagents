#!/usr/bin/env node
/**
 * Minimal fake `pi` for runAgent tests. Select a scenario with FAKE_PI_MODE.
 * It writes the same JSONL event shape the real CLI does in `--mode json`.
 */
const mode = process.env.FAKE_PI_MODE ?? "ok";

function emit(event) {
	process.stdout.write(`${JSON.stringify(event)}\n`);
}

function assistant(text, extra = {}) {
	return {
		type: "message_end",
		message: {
			role: "assistant",
			content: text === null ? [] : [{ type: "text", text }],
			stopReason: "stop",
			model: "fake/model",
			usage: { input: 3, output: 7 },
			...extra,
		},
	};
}

switch (mode) {
	case "ok":
		emit(assistant("FAKE_OK"));
		process.exit(0);
		break;
	case "empty-final":
		emit(assistant("working on it", { stopReason: "toolUse" }));
		emit(assistant(null));
		break;
	case "length":
		emit(assistant("partial answer", { stopReason: "length" }));
		break;
	case "aborted":
		emit(assistant(null, { stopReason: "aborted", errorMessage: "cancelled by provider" }));
		break;
	case "error-after-text":
		emit(assistant("working on it"));
		emit(assistant(null, { stopReason: "error", errorMessage: "boom" }));
		process.exit(1);
		break;
	case "utf8":
		emit(assistant("h\u00e9llo w\u00f6rld - \u65e5\u672c\u8a9e"));
		process.exit(0);
		break;
	case "delay":
		setTimeout(() => {
			emit(assistant("DELAYED_OK"));
			process.exit(0);
		}, 300);
		break;
	case "echo-task": {
		let input = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			input += chunk;
		});
		process.stdin.on("end", () => {
			emit(assistant(`TASK_LENGTH=${input.length} START=${input.slice(0, 12)}`));
			process.exit(0);
		});
		break;
	}
	case "echo-prompt": {
		const index = process.argv.indexOf("--append-system-prompt");
		const { readFileSync } = await import("node:fs");
		emit(assistant(readFileSync(process.argv[index + 1], "utf-8")));
		process.exit(0);
		break;
	}
	case "hang":
		setInterval(() => {}, 1000);
		break;
	default:
		process.stderr.write(`unknown FAKE_PI_MODE: ${mode}\n`);
		process.exit(2);
}
