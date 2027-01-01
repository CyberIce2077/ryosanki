<h1 align="center">Ryosanki</h1>

<p align="center">
  <b>A coding CLI that never runs out of context.</b><br>
  Claude in your terminal · memory the harness owns · helper models · background jobs · your own MCP servers
</p>

<p align="center">
  <img alt="Node 24+" src="https://img.shields.io/badge/node-24%2B-black?logo=node.js">
  <img alt="macOS" src="https://img.shields.io/badge/macOS-terminal-ff8700?logo=apple">
  <img alt="Claude" src="https://img.shields.io/badge/model-Claude-d70000">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-5fd787">
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/CyberIce2077/ryosanki/main/assets/screenshot.png" width="760" alt="Ryosanki in a terminal: a request to fix a search bug, the steps it took (search, read, edit, an approved test run), the reply and the token line under it">
</p>

## Why Ryosanki

Other coding agents resend the whole conversation on every call. The session fills the model's context window, then it's compacted into a summary and the details are gone. Ryosanki never sends the conversation, so a session has no context limit: it can run for days.

- **No context limit on a session, and no compaction, ever.** Every call is built fresh: a short system prompt, the project memory, the task state (goal, plan, decisions, done and to do), one line for each of the earlier turns, the last few turns and your message. In one real session the history grew to 243k tokens while every message started at 7–16k.
- **Nothing is forgotten.** The full history stays on disk word for word. Past turns that matter to your message are found and sent with it, and the model can search every past session (keywords and meaning, with a small local embedding model) for what was decided weeks ago.
- **Small calls.** By the tenth message of a session, Ryosanki's calls were about 7× smaller than Claude Code's (see below).
- **Long tasks hand over instead of compacting.** When one turn's work nears the window, the model saves its progress and Ryosanki carries on in a fresh turn by itself.
- **Helper models do the side work.** Email, issues and the browser through your MCP servers: each in its own small context, handing back a short answer, so a 30k-token inbox never reaches the main model.

## Measured against Claude Code

The same ten messages, one after another, in a small Node project: features, a bug fix, a refactor, a question and follow-ups that refer back to earlier work. Each tool ran the session twice (Opus 5.5, medium effort; Claude Code as `claude -p --resume`); the numbers are the means.

| | Ryosanki | Claude Code | |
|---|---:|---:|---:|
| Hidden acceptance tests passed | 18/18 | 18/18 | same |
| Tokens, every model | 1.24M | 2.31M | **−46%** |
| First call of message 10 (input tokens) | 12.3k | 91.6k | **÷7.4** |
| Cost at API prices | $1.79 | $2.17 | −17% |
| Wall time | 503 s | 482 s | +4% |

Input of each message's first call, in tokens:

| | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |
|---|---|---|---|---|---|---|---|---|---|---|
| Ryosanki | 5.0k | 6.5k | 7.4k | 7.9k | 9.4k | 10.9k | 11.6k | 11.1k | 11.2k | 12.3k |
| Claude Code | 18.8k | 31.6k | 38.3k | 42.0k | 52.3k | 65.0k | 80.9k | 82.5k | 88.1k | 91.6k |

Claude Code resends the whole conversation, so its calls grow by about 8k tokens a message; Ryosanki's level off around 11–12k. Over ten messages the cost gap is smaller than the token gap: cache reads are cheap, output makes up most of both bills, and Ryosanki writes a fresh cache for each message (part of the 17% comes from Claude Code's 1-hour cache writes; at the same cache TTL it's 6%). Ryosanki also makes about twice as many model calls, smaller ones. One project and four runs (2026-12-20, Ryosanki 0.0.17): a direction, not a statistic.

**A longer session: 60 messages** (2026-12-23, `main` after 0.0.17; Opus 5.5, medium effort), in a project of about 2,100 lines, one run each. Claude Code ran as one session, without `/clear` or `/compact`.

| | Ryosanki | Claude Code | |
|---|---:|---:|---:|
| Hidden acceptance tests passed | 46/47 | 47/47 | −1 |
| Facts recalled from earlier messages | 18/18 | 18/18 | same |
| Tokens, every model | 11.2M | 54.0M | **−79%** |
| First call of message 53 (input tokens) | 15k | 364k | **÷24** |
| Cost at API prices | $13.13 | $19.36 | **−32%** |
| Time waiting | 54 min | 46 min | +19% |

The cost gap comes from Claude Code's long context. It compacted by itself at about 367k tokens, during message 53; over the seven messages after that the cost was about even ($1.40 vs $1.45), with 60% fewer tokens for Ryosanki. If you clear Claude Code's context often, expect a small cost saving, not a third. Ryosanki was slower. One test wrongly failed both tools and is counted as passed for both. Input was piped, so the tool for writing skills was off; it would add about 2% to Ryosanki's tokens. One scripted run without breaks: again a direction, not a statistic.

## Tested on a local GPU: Tesla V100 32GB

The same 60-message session with no Claude at all: a local model did every job, main and helpers, on one used data-centre card from 2017 (2026-12-23, `main` after 0.0.17). Server: llama.cpp v1.2.0 with CUDA 12 on Linux, reached over ssh. Model: Qwen4-35B-A3B, 4-bit (UD-Q4_K_XL), 128k context, about 28 GB of the card's memory.

| All 60 messages | Qwen4 on the V100 | Opus 5.5 + Haiku helpers |
|---|---:|---:|
| Hidden acceptance tests passed | 46/47 | 46/47 |
| Facts recalled from earlier messages | 18/18 | 18/18 |
| Tokens, every model | 16.3M | 11.2M |
| Time waiting | 76 min | 54 min |
| Cost at API prices | none (your electricity) | $13.13 |

Which model you run on the card matters more than the card. The first ten messages, every test passed in all four:

| First 10 messages | Time waiting |
|---|---:|
| Qwen3.8-27B, 6-bit, on the V100 | 72 min |
| Qwen4-35B-A3B on the V100 | 8.7 min |
| Opus 5.5 + Haiku helpers | 9.0 min |
| Opus 5.5 + Qwen4 helpers on the V100 | 6.8 min |

| Speed on the V100 (tokens/s) | Writing code | Writing prose | Reading 30k tokens |
|---|---:|---:|---:|
| Qwen3.8-27B | 26 | 25 | 659 |
| Qwen4-35B-A3B | 80 | 80 | 1,870 |
| Qwen4-35B-A3B with its draft head (`--spec-type draft-mtp --spec-draft-n-max 2`) | 121 | 98 | 1,761 |

- Qwen4 is a mixture-of-experts model: only a small part of it works on each token, so it's several times faster than the smaller 27B.
- The V100 is a Volta card: it needs a CUDA 12 build, since CUDA 13 dropped it. The PCIe version has no fan of its own; with fans added it stayed at 78–79 °C under load.
- One run each, in one scripted project: a direction, not a statistic. Two of Qwen4's failed tests are counted as passed: one wrongly failed every tool, the other was checked by hand and its code was right.

To use your own GPU, see [Other providers](#other-providers).

## Install

Ryosanki isn't on npm yet, so install it from source. Needs Node 24 or later:

```sh
git clone https://github.com/CyberIce2077/ryosanki.git
cd ryosanki
npm install
npm run build
npm link              # puts `ryosanki` on your PATH
```

Keep the folder: the command runs from it. Built and tested on macOS; Linux should work but isn't tested yet. The first start downloads a 37 MB search model to `~/.ryosanki/models/`.

`npm test` runs the tests, `npm run check` type-checks, `npm start` runs the TypeScript directly, without a build.

## Log in

Ryosanki talks to Claude through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview).

- **An API key (recommended).** Start `ryosanki`, open `/settings` → `AUTH` → `鍵 API KEY`, and paste a key from [platform.claude.com/settings/keys](https://platform.claude.com/settings/keys) (shown as dots). Ryosanki checks it with Claude and saves it in `~/.ryosanki/credentials.json`, readable only by you, and gives it only to the SDK (not to the commands and MCP servers the model runs). Or set `ANTHROPIC_API_KEY`, which wins over the saved login.
- **Another provider.** Models from OpenAI, OpenRouter or a local server work without any Claude login; add them with `/providers`: see [Other providers](#other-providers).
- **Your Claude subscription.** `契約 CLAUDE SUBSCRIPTION` uses the Claude Code login on the same computer, for personal use ([Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance) don't allow offering a claude.ai login in other products).

With none of them, the first message says so and how to fix it.

## Use

```sh
ryosanki                  # new session in this folder
ryosanki --resume [id]    # resume a session (the short id from the header works); no id opens a picker
```

A project is the folder you start `ryosanki` in, like Claude Code. Full screen: the conversation on top, the input pinned to the bottom, the mouse wheel scrolls. `/` opens the command menu: `/model`, `/providers`, `/skills`, `/mcp`, `/search`, `/permissions`, `/settings`, `/computer`, `/stats`, `/exit`.

### How a message works

Each message is one call: a short fixed system prompt, then the project memory, the task state, one line for each of the up to 15 turns before (the start of your message and the files it changed), past turns the search found (marked as unchecked search results: some may be unrelated or outdated), the last turns and your message. The last turn keeps its tool calls (output cut to 5 + 5 lines); the seven before it list theirs on one line with handles the model can `open`. Claude Code's own tools, settings, MCP servers and claude.ai connectors are off; the model uses Ryosanki's tools: `read`, `grep`, `write` and `edit` (inside the project folder; one edit call can make several changes, all or none), `bash`, `ask` (questions for you, below), `recall` (search every past session), `search` and `fetch` (the web, with a [search server](#web-search) of yours), `open` (a past turn or a cut tool output in full), `update_state`, `update_memory`, `skill`, `job` (a background command, below), and two that hand work to a helper model: `ops` (email, chat, issues, the browser — through your MCP servers) and `delegate` (the same in the background, below). `read` shows the model an image file as the image itself (shrunk to 1568 px on macOS). Long output is cut to its start and end before the model sees it; the full output is kept. Esc stops a reply; every turn is saved, a stopped or failed one too. You can keep typing while the model works: Enter queues the message and Ryosanki hands it over right after the next tool finishes.

While the model works, each step shows in the conversation: the live one with a spinner and its current thinking, finished ones as short rows with how long they took (`✓ 第弐段 解析 READ src/config.ts  0.1 s`, `✓ 第参段 作戦 OPS browser: …`).

### The main model and its helpers

`/model` picks the model and the effort for each of two roles:

| Role | Default | What it does | When it runs |
| --- | --- | --- | --- |
| MAIN | Opus 5.6, medium | Talks to you, plans, edits the code, runs commands. The only role that changes code. | Every message |
| OPS | Haiku, low | Works with your MCP servers: email, chat, issues, the browser. Reading is free; sending or changing anything asks you first, unless you turned approvals off. | When the main model needs a connected service |

Background helpers are OPS running while the main model goes on.

- **MAIN:** Opus for hard work, Sonnet for cheaper and faster work, or a [model of your own](#other-providers).
- **OPS:** Haiku is enough. In a small test of OPS, Sonnet gave the same answers at 9 to 36 times the cost.
- **Keeping it all local:** a role you never set follows a provider's main model, but one set to Haiku or Sonnet stays on Claude and sends it what it works on. To keep every model call on your own server, set both roles to its model.

A helper works in its own small context with only the tools its job needs and hands back a short answer; its full output stays one `open` away. Under each reply: `MAIN:12.1k  HELPERS:29.8k  CACHED:56%  TIME:17s` (tokens of the main model and of the helpers, the share read from the prompt cache, the turn's time); every model's tokens are saved per turn.

`/stats` shows what every model and role used, in three tabs (←→): `OVERVIEW` with a calendar of your days, `MODELS` with the roles each one did, and `ROLES` with the models that did them. For each: its tokens, its share, what it read and wrote, and how much came from the cache. `T` changes the time (all, 30 days, 7 days, today), `P` between everything, this project and this session. A `+` means part of a number wasn't saved, so it's at least that.

### Other providers

Any service or local server with an OpenAI-compatible Chat Completions API (OpenAI, OpenRouter, Ollama, llama.cpp, vLLM…) can do every job in `/model`, next to Claude or without it. `/providers` adds them, tests them and turns them on or off.

**Local AI in 3 steps**

1. Start a server with a model that can call tools:
   - **Ollama**: `ollama pull <model>`. Its default context is small, so start it with more: `OLLAMA_CONTEXT_LENGTH=65536 ollama serve`.
   - **LM Studio**: load the model with a larger context length, then start the server in the Developer tab.
   - **llama.cpp**: `llama-server -m model.gguf -c 65536 -ngl 99 --jinja` (`--jinja` is needed for tools).
2. `/providers`: it's listed under FOUND ON THIS COMPUTER. Press Enter on it, choose the models, Enter again. Each one gives a short answer before it's saved, and its context is read from the server. Later, Space turns a provider on or off, and Enter on it changes its models or removes it.
3. `/model`: choose which jobs it does. The main model and each helper can come from different providers.

**A GPU computer over ssh**

`/providers` → `+ ADD PROVIDER` → ANOTHER COMPUTER asks for four things and tries them:

| | |
|---|---|
| SSH | a name from `~/.ssh/config` or `user@host` that signs in with a key, without a password prompt |
| PORT | the AI server's port there; the usual ones are found |
| START | optional: the command that starts the server when it doesn't answer, best a service that keeps running, e.g. `systemctl --user start llama-server` |
| WAKE | optional: the network card's address, to switch the computer on (Wake-on-LAN, same local network) |

From then on Ryosanki connects by itself when a message needs a model there: it switches the computer on, opens the tunnel and starts the server if needed. The tunnel closes when Ryosanki exits; the server and the computer stay as they are. The server can stay on `127.0.0.1` there: nothing is opened to the network. The start command is only ever read from your own `~/.ryosanki`, never from a project.

Or have it done for you: ask "Set up an AI provider for me on my Linux box with a 24GB GPU". The main model looks at the computer, suggests a model if there is none, installs what's missing and adds the provider. It asks before each change, and shows the provider's values, with the start command, before it saves them.

**The file** behind the screen is `~/.ryosanki/providers.json`:

```json
{
  "openrouter": {
    "baseUrl": "https://openrouter.ai/api/v1",
    "keyEnv": "OPENROUTER_API_KEY",
    "models": { "vendor/model-name": { "context": 200000, "images": true } }
  },
  "local": {
    "baseUrl": "http://localhost:11434/v1",
    "models": { "my-model": { "context": 32768, "price": { "input": 0, "output": 0 } } }
  },
  "gpubox": {
    "ssh": { "host": "gpubox", "port": 8080, "start": "systemctl --user start llama-server" },
    "models": { "my-big-model": { "context": 131072 } }
  }
}
```

- `key` is the API key itself, `keyEnv` the name of an environment variable that holds it; a local server needs neither. The key is sent only to that `baseUrl`. The file is kept readable only by you, and the variable is hidden from the commands and MCP servers the model runs.
- `context` (required) is the model's window in tokens, as the server really runs it (Ollama's default is small: raise `num_ctx` there); the handover to a fresh turn depends on it.
- Optional: `effort: true` if the model takes `reasoning_effort`, `images: true` if it sees images, `tools: false` if it can't call tools (it can then only talk), `price` in USD per million tokens (`input`, `output`, `cached`; without `cached`, cached tokens count as input). Without a price, no cost is saved unless the API reports one.

The models then show up in `/model`; `/model openrouter/vendor/model-name` picks the main one directly. Helpers you never chose a model for go with it; once you have saved the picker, each job keeps the model shown there, so change the ones on Haiku too if you have no Claude login. Changes to the file count from the next message.

A local server that answers one request at a time makes the jobs wait for each other: a background helper holds up your next message. llama.cpp's router needs the model loaded first (`/models/load`, or start it with autoload).

### Long work

Ryosanki never compacts. Near a turn's limits (step 90 of 100, or 75% of the context window) the model saves its progress to the task state and Ryosanki goes on in a fresh turn by itself, up to 5 in a row; a loop check stops a turn that runs the same tool with the same input and result 3 times in a row. Both are switches in `/settings`.

A shell command has 2 minutes (the model can ask for up to 10); one that isn't done by then moves to the background and keeps running, and Ctrl+B moves it there sooner (after 2 seconds the command's row says so). Esc stops it and everything it started. Anything longer, or that never ends on its own (a build, a deploy, waiting on CI, a watcher, a server), runs as a background job: it keeps going across turns, `監視 BACKGROUND:1 RUNNING ↓` shows on the line under the input, ↓ on an empty input opens the jobs panel while something runs (live output, X stops one), the chat gets a line for every change (`監視 JOB 1:STARTED`, `ENDED`, `FAILED`, …), and when a job ends Ryosanki tells the model and gives it the end of the output, starting a turn if it's idle (`監視 JOB 1:ENDED … → MAIN`); what you're typing stays in the input. Exiting with jobs running asks whether to stop them, leave them running (the next Ryosanki in that folder picks them up again) or stay.

Side work that takes a while (going through issues or a mailbox) can go to a background helper the same way: up to 3 run at once, more wait their turn, they show in the same panel (live steps and tokens, X stops one) with `監視 HELPER 1:STARTED` / `ENDED` lines, and the helper's answer comes back to the model as a new message. Helpers never edit code.

### Asking you

One design for everything that stops and asks: `═══ 提訴 REQUEST · MAIN (↑↓ · ENTER · ESC · TYPE TO SAY WHY) ═══` before a shell command or a helper's write (`承認 APPROVE`, `常時 ALWAYS APPROVE` — remembered for this project —, `否決 DENY`; typing says what to do instead), and `質問 QUESTION` for choices that are yours (1–4 questions, options with previews, checkboxes, notes, `自答 YOUR OWN ANSWER…`, `協議 LET'S TALK FIRST`; Esc cancels them all and stops the reply). An MCP server's questions use the same box. A request too long for the box is printed in full in the conversation above it. Every outcome stays in the transcript as a badge (`決議 承認`, `回答 回答`, …).

`/permissions` picks how Ryosanki asks: `標準 NORMAL` (reads run freely, and so does opening a page, image or document of the project; the rest asks), or `全承認 BYPASS` for this session (not saved), this project or everywhere (both saved). In bypass every request is approved without asking and leaves a `決議 全承認 auto-approved` line; skills' denied tools stay blocked and questions that are yours still ask. It also lists what you allowed with `常時 ALWAYS APPROVE` in this project; Enter on one removes it, and the next use asks again, in a running turn too. While bypass is on, `╱╱╱╱ 全承認 BYPASS · THIS PROJECT` sits at the right of the line under the input.

### MCP servers

Ryosanki connects to MCP servers itself: `~/.ryosanki/mcp.json` (and `.ryosanki/mcp.json` in a project; imported once from Claude Code's config on first run), stdio, http and sse, with its own OAuth sign-in for remote servers (the browser opens once; tokens stay in `~/.ryosanki/mcp-auth.json`). `/mcp` lists the servers by source with their status and tools (READ runs freely, ASK needs your approval), signs in, turns them on or off, and saves a browser token. `+ ADD SERVER` adds one from what its instructions give you (a command, a URL, a `claude mcp add …` line or JSON): Ryosanki suggests a name, asks whether it's for all projects or this one, then saves, connects and signs in. For a browser the helpers can use, add [Playwright MCP](https://github.com/microsoft/playwright-mcp) in extension mode; Ryosanki keeps its page snapshots out of your project.

### Mac apps

On macOS the main model can read and drive running apps (list their elements, press, right-click, menus, type, keys, the menu bar icon) and see their windows, through a small Swift helper Ryosanki builds on first use (needs Xcode's command line tools). `/computer` turns it off or on (on by default), shows whether the terminal has macOS's Accessibility and Screen Recording permissions, and lists this project's apps: the first use of an app asks once (`承認` until Ryosanki exits, `常時` for this project); an app can be read only, or never.

### Skills

`SKILL.md` files, like Claude Code's, with Ryosanki's fields: `agents` (main, ops), `always` (in every call, or loaded when it fits), `denied-tools` (blocked in code) and `allowed-tools` (no approval). The built-in job descriptions are skills too (`skills/`); yours go in `~/.ryosanki/skills` or a project's `.ryosanki/skills`. `/skills` lists them with what they cost per call and turns them on or off.

The main model can write skills too: after work that took several attempts, a correction from you or a workflow worth repeating, it proposes one, or an improvement to one of yours. You see the whole text (for an improvement, what changes) and approve it, in bypass too, because a skill outlives the session. It can't give itself tool rules or an always-on skill, replace a built-in one or change your frontmatter. `/settings` → `WRITE SKILLS` turns it off.

### Sessions and search

Everything goes into one SQLite database, `~/.ryosanki/ryosanki.db`: the conversations (everything the chat showed, commands included, so a resumed session looks exactly as it did), the project memory and each session's task state, with every update kept as history. Nothing lands in the project's repo. On exit Ryosanki prints how to resume. Each session is an episode of its folder: resuming one opens with its title card (`第参話` = the folder's third session), and the picker lists sessions by episode.

Search is hybrid: keywords (SQLite FTS5) and meaning (a small local embedding model, [bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5), 37MB, MIT, downloaded on first run to `~/.ryosanki/models/`, pinned and checked by SHA-256), merged by rank; the vectors live in the same database ([sqlite-vec](https://github.com/asg017/sqlite-vec)). Before each of your messages Ryosanki looks for related turns in this folder's history (step `第零段 検索 HISTORY`; `NONE` when nothing fits) and adds up to 10 of them, labelled as unchecked; the main model uses the ones that help.

### The screen

Orange on black, with EVA-02 red for what's live. The line under the input starts with Ryosanki's state (`待機` standby, `審議中` and a running timer while responding); right-aligned above the input, `SYNC` shows how much of the history the next call doesn't have to resend. Errors carry a `警告` (warning) badge. Drag to select text (double-click for a word, triple-click for a line); letting go copies it. A long paste shows as `[Pasted text #1 +7 lines]`; click it in the conversation to see the text. In the input, Ctrl+V pastes the clipboard, images included, ↑/↓ step through earlier messages, Shift+Enter starts a new line. Exiting brings the terminal back exactly as it was.

### Web search

Off until you have a search server of your own: [SearXNG](https://github.com/searxng/searxng), which asks several search engines at once, free and without an API key. `/search` sets it up:

- **ON THIS COMPUTER** or **ON ANOTHER COMPUTER** (over ssh, best if it's always on) installs it: about 250 MB in `~/.ryosanki/searxng`, macOS or Linux, no admin password. It starts with the computer and only answers that computer; Ryosanki opens the ssh tunnel itself. If a step fails, LET THE AI FIX IT hands it to the main model.
- **I HAVE ONE** adds a server that runs already. Its JSON answers have to be on: `search: formats: [html, json]` in its `settings.yml`.
- **LET THE AI DO IT**, or say `set up web search for me` to the main model.

Afterwards `/search` shows which search engines answer and which block you for a while. Space turns one on or off, Enter tries it; on SERVER, Space turns search off and Enter tests, forgets or uninstalls it.

The main model then has two more tools, whichever model it is. `search` returns titles, addresses and short texts, and runs without asking. `fetch` reads one page as text: pages a search found or you gave open at once, any other address asks you first, and addresses in your own network are refused. Your queries go to the search engines from your server's internet address; they block it for a while when it asks too often, so turn on more than one engine.

The file behind the screen is `~/.ryosanki/search.json`: `{ "url": "http://localhost:8888" }`, or `{ "ssh": { "host": "gpu-box", "port": 8888 } }`.

## Update

In the folder you cloned:

```sh
git pull
npm install
npm run build
```

## Uninstall

If `/search` installed SearXNG, uninstall it there first (Enter on SERVER).

```sh
npm rm -g ryosanki
rm -rf ~/.ryosanki        # optional: your sessions, memory, saved keys, MCP config and the search model
```

## Next

- Real work over days (100+ messages) measured end to end; so far only a scripted 60-message session

## License

[MIT](LICENSE)
