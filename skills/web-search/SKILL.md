---
name: web-search
description: Use when the user wants web search in Ryosanki (e.g. "set up web search for me", "can you search the internet?" while you have no search tool), wants it moved to another computer, or when setting it up or searching stopped working.
agents: main
---
# Setting up web search

Ryosanki searches through the user's own SearXNG: a free program that asks several search engines at once, no account or key, no GPU, about 250 MB. The `add_search` tool installs it, starts it with the computer, tests it and saves it. The user can do the same in `/search`. Do it for them, don't explain it. Never write `~/.ryosanki/search.json` yourself.

## Set it up

1. **Where:** this computer, unless the user names another (an ssh name from `~/.ssh/config`) or has one that is always on. Ask only when both make sense.
2. Call `add_search` with `install: true`, and `ssh` for another computer. It asks the user with everything that will happen, so don't ask before. One that runs there already is found and used, nothing is installed twice. It takes a minute or so.
   A server the user set up themselves on another port: `port` instead of `install`.
3. Say in a line that it works from their next message, that searches run without asking, and that `/search` turns search engines on and off.

## When a step fails

The error says which step. Look for the reason with bash, fix it (say what each command that changes something does), then call `add_search` with `install: true` again: it starts over safely.

- Over ssh, always `ssh -o BatchMode=yes -o ConnectTimeout=10 <name> '<command>'`, the whole command in single quotes. If it can't sign in, the user runs `ssh <name>` once in their own terminal. Don't ask for passwords.
- Everything is in `~/.ryosanki/searxng` on that computer: `src`, `venv` (Python from uv), `settings.yml`. It listens on 127.0.0.1 only; never open it to the network, ssh carries it.
- It runs as `ryosanki.searxng` (macOS: `launchctl print gui/$(id -u)/ryosanki.searxng`) or `ryosanki-searxng` (Linux: `systemctl --user status ryosanki-searxng`, `journalctl --user -u ryosanki-searxng -n 50`).
- Linux without systemd, or another system: install it the way SearXNG's own instructions say (Docker works), with `json` in `search: formats:`, then `add_search` with its `port`.

## When searching stops working

- Ask the server itself (written so that ssh can't break it; use its port from `~/.ryosanki/search.json`):

```sh
curl -s -m 15 -G -d q=test -d format=json -w '%{http_code}' http://127.0.0.1:8888/search | tail -c 300
```

- 000: it isn't running; see its state above. 403: add `json` to `search: formats:` in its `settings.yml` and restart it.
- `unresponsive_engines` with "too many requests" or "CAPTCHA": that engine blocks this address for a while, the others go on. All of them: wait, or the user turns on another in `/search`.
- An engine that gives errors for days needs a newer SearXNG: the user uninstalls it in `/search` and installs it again.
