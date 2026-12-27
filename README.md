# pi-subagents

Delegate a task to a fresh Pi process. Run a scout to explore code, a reviewer to check changes, or a worker to implement them. Only the task and the agent prompt are passed from the parent conversation.

## Install

Use Pi 1.3.0 with Node.js 22.19 or later. Install directly from GitHub.

```sh
pi install git:github.com/pattarapongsinpat/pi-subagents
```

For a local copy, run this from the directory containing the extension folder.

```sh
pi install ./pi-subagents
```

Restart Pi, then type `/subagents` to list agents and background runs. No separate npm install or companion extension is required.

## Try it

- “Ask a scout to locate the login handler and identify its tests.”
- “Run a reviewer in the background to check the current diff. Keep working while it runs.”
- “Have a worker fix the failing parser test, then report the files changed and the test result.”

The running count updates when each agent starts and finishes. If you also install `pi-goal`, it waits for background jobs before continuing a goal.

## Choose a model

Ask Pi to use a specific model for a task, or supply the `model` field in a `subagent` tool call. Replace `provider/model-id` with a model available in your Pi configuration.

```json
{ "agent": "scout", "task": "Find the login tests", "model": "provider/model-id" }
```

To reuse that model for an agent, add `model: provider/model-id` to its Markdown header. A call-specific model takes priority over the agent file. Without either setting the agent inherits the parent model. The parent keeps its own model throughout.

## How delegation works

- `subagent` takes `agent` and `task`. Optional fields are `cwd`, `model`, `thinking`, `background`, and `timeoutMs`. The timeout defaults to 15 minutes.
- A foreground call waits for the answer. In TUI and RPC sessions, a background call returns a run ID, then sends a follow-up when the child finishes. Use `subagent_runs` to list runs or supply `run` and `wait: true` to collect an answer directly. The session retains the 20 most recently finished runs.
- Each process uses Pi's configured credentials and can incur model charges. It shares your filesystem and permissions. The bundled agents can run shell commands, including those instructed to only read. Use them in trusted workspaces.
- Child processes start with extensions, skills, and MCP disabled. They still read applicable project instructions. To specify a Pi executable, set `PI_SUBAGENT_PI_BINARY` to its absolute path.
- Outputs beyond 100,000 characters are saved under `pi-subagent-output` in the system temporary directory. The returned excerpt includes the path. Remove those files when you no longer need them.

## Add an agent

Save a Markdown file in `~/.pi/agent/agents/` or in the `agents` folder inside `PI_CODING_AGENT_DIR`. A user agent with the same name overrides a bundled one.

```markdown
---
name: mapper
description: Locate the code behind a feature.
tools: read, grep, find, ls
thinking: low
---

Trace the requested feature and return file paths and line numbers.
```

Supply a name, description and prompt body. List tool names separated by commas. Omitting `tools` uses Pi's defaults. An invalid tool list disables the named agent, including any bundled agent it overrides. The optional `thinking` field follows the same priority as `model`.

## Development

Run `npm run verify` to check syntax and run the tests. The tests use a simulated Pi process and require no credentials.
