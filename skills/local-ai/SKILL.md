---
name: local-ai
description: Use when the user wants to run their own AI model for Ryosanki, on this computer or on another one over ssh (e.g. "help me add my server", "help me use my Linux box with a 24GB GPU as a provider", "set up Ollama", "which model fits my GPU"), or when a provider of theirs doesn't work.
agents: main
---
# Setting up the user's own AI as a provider

The user wants this done for them, not explained: look and set up the server with bash, then add it yourself with `add_provider`. Never write `~/.ryosanki/providers.json` directly. Say what each command that changes something does before you run it, one step at a time, and wait for the user's yes before installing, downloading (say how many GB), or changing a service.

## 1. Look first (reading only)

If the user named a computer, that's its ssh name: look at it before you ask or say anything about it. What earlier sessions say about its hardware can be old, so don't repeat it, and don't recommend from it: only what you see now counts. A server or computer the user wants to "add" is a provider, unless they say MCP. Ask only what you can't find out.

- Over ssh, always `ssh -o BatchMode=yes -o ConnectTimeout=10 <name> '<command>'`, so it can't hang on a password. If it can't sign in, the user runs `ssh <name>` once in their own terminal (accepts its key), and `ssh-copy-id <name>` if it asks for a password. Don't ask for passwords.
- GPU and memory: `nvidia-smi --query-gpu=name,memory.total,memory.used,driver_version --format=csv`; AMD `rocm-smi --showmeminfo vram`; a Mac `sysctl -n machdep.cpu.brand_string hw.memsize`. Also `free -g`, `df -h ~`, `uname -sm`.
- A server that's there already: `curl -s -m 2 http://127.0.0.1:PORT/v1/models` for 11434 (Ollama), 1234 (LM Studio), 8080 (llama.cpp), 8000 (vLLM). If one answers with a model that fits the job, skip to step 4.

## 2. Which model fits

- It has to call tools. Look on the web for current models if you can; your own knowledge of models is old.
- Memory needed ≈ the model file's size + the context + 1–2 GB. A file at 4 bits is about 0.6 GB per billion parameters. The context's share differs a lot between models: check the real use after loading.
- Leave room for a context of at least 32k tokens; 64k–128k is much better for coding. A smaller model with a big context beats a bigger one with a small context.
- On a Mac, about 70% of its memory is usable by the GPU, shared with everything else that's open.
- Mixture-of-experts models (names like 35B-A3B) answer several times faster than others of their size.
- Offer one recommendation and at most one alternative, each with its download size, expected memory and why.

## 3. The server

It listens on 127.0.0.1 only. Never open it to the network: ssh carries it.

- Easiest: **Ollama**. Its context is small unless set: `OLLAMA_CONTEXT_LENGTH=65536` in the service's environment (on Linux `sudo systemctl edit ollama`, then restart).
- Most control and speed: **llama.cpp**, `llama-server -m FILE -c 65536 -ngl 99 --jinja --host 127.0.0.1 --port 8080` (`--jinja` is needed for tools). For a computer that stays on, make it a systemd service.
- `sudo` that asks for a password can't work through you: give the user the exact line to run themselves.

## 4. Test before you hand over

- `curl` one short chat answer, then one with a `tools` entry: the answer must hold `tool_calls`.
- Look at the GPU memory once it's loaded; if it's nearly full, make the context smaller.
- Read the context it really runs with (`/props` for llama.cpp, `ollama ps` for Ollama).

## 5. Add it

Call `add_provider`; don't send the user to a form. It shows them every value to approve, connects, tests each model and saves the ones that answer.

- `ssh`: the name that worked in step 1; leave it out for this computer
- `port`: the server's
- `models`: leave it out for all of them, unless the user named some
- `start`: the command that starts the server without a password, e.g. `systemctl --user start llama-server`, or `sudo -n systemctl start llama-server` if `sudo -n true` works there. Find it out; leave it out if there's no service.
- `wake`: the network card's address, only if Wake-on-LAN is on (`sudo -n ethtool <card> | grep Wake-on` shows `g`) and this computer is on the same local network

If it wants an API key, or you don't have `add_provider`: the user adds it in `/providers` → + ADD PROVIDER, and you give them the values.

Then say in a line or two what was added, and that `/model` chooses which jobs it does (that choice is theirs). A good first try: the helpers on their own model, the main model as it is.
