# Deskmate

**Hand a task to an AI agent, and keep using your Mac while it works in your apps.**

Deskmate is a Mac app for AI agents that operate other apps. Claude Code, Codex or agy work in your apps' windows
through Deskmate's driver, in the background, without taking your pointer or keyboard. You can watch the agent's
window, take it over at any time, and the agent asks you before anything it can't undo.

![Deskmate following an agent's task: the conversation, the steps it took, and Watch and Take over](docs/deskmate.png)

Early release, for Macs with Apple silicon. Deskmate isn't signed with an Apple Developer ID: see [Install](#install).

## What it does

- **Works beside you.** The agent clicks and types in an app's window while you keep working. A window it reads is
  enlarged behind yours, so the app keeps drawing it, and goes back to its size when the agent is done.
- **Watch.** Brings the agent's window forward with the agent's cursor in it. A bar under the window says what the
  agent is doing.
- **Take over.** The window is yours until you press **Resume agent**; the agent waits.
- **Pause on touch.** Click inside the agent's window and the agent pauses. It goes on when the countdown ends, unless
  you press **Take over**.
- **Asks first.** Before it sends a message or an email, posts, pays, or deletes something for good, the agent says
  exactly what will happen and waits for your answer. Other steps can ask for approval: **Allow**, **Always allow** or
  **Deny**.
- **Terminal sessions.** Claude Code, Codex and agy sessions you run in a terminal show in the sidebar, view only,
  while they use Deskmate's driver. Before one takes your pointer or keyboard, or brings a window forward, it asks
  you in its own chat.

## Requirements

- A Mac with Apple silicon, on macOS 14 or later.
- At least one agent, signed in (run it once in Terminal). Deskmate looks for each in one place only:

  | Agent | Install | Where Deskmate looks |
  |---|---|---|
  | Claude Code | `curl -fsSL https://claude.ai/install.sh \| bash` | `~/.local/bin/claude` |
  | Codex | `brew install --cask codex` | `/opt/homebrew/bin/codex` |
  | agy, Google Antigravity's CLI | Antigravity's installer | `~/.local/bin/agy` |

- For Claude Code and Codex: Node 22.3 or later (`brew install node`) and their ACP adapters, in Deskmate's own
  folder:

  ```sh
  mkdir -p ~/.deskmate/agents
  ln -sf "$(command -v node)" ~/.deskmate/agents/node
  npm install --prefix ~/.deskmate/agents @agentclientprotocol/claude-agent-acp@0.107.0 @agentclientprotocol/codex-acp@2.6.0
  ```

- Deskmate's driver, which agents use to operate your apps; Watch, Take over and Pause on touch need it. You build it
  from our fork of cua-driver, which needs Rust ([rustup.rs](https://rustup.rs)) and Xcode Command Line Tools
  (`xcode-select --install`):

  ```sh
  git clone https://github.com/zhuconv/cua && cd cua && git checkout d8dadacff
  libs/cua-driver/deskmate/install.sh --release --require-stable-signing
  ~/.local/bin/deskmate permissions grant
  ```

  The driver installs as `~/.deskmate-driver/Deskmate.app`, with the `deskmate` command in `~/.local/bin`, beside any
  official cua-driver. With `--require-stable-signing` it installs only when it can sign the app with a certificate of
  yours, so the permissions you grant survive a rebuild; without one, it stops and prints the commands that make one.
  `deskmate permissions grant` walks you through turning on Accessibility and Screen Recording for it: System Settings
  lists it as **Deskmate**, with Deskmate's icon (the Deskmate app itself asks for neither).

  Deskmate gives the driver to the Claude Code and Codex tasks it starts. Agents you run in a terminal reach it through
  their own MCP settings, and then show in the sidebar:

  ```sh
  claude mcp add --scope user deskmate -- ~/.deskmate-driver/Deskmate.app/Contents/MacOS/deskmate mcp
  codex mcp add deskmate -- ~/.deskmate-driver/Deskmate.app/Contents/MacOS/deskmate mcp
  ```

  agy tasks, too, use the driver in agy's MCP settings (`~/.gemini/config/mcp_config.json`). For agy's sessions to show
  their conversations in Deskmate, have that MCP server run Deskmate's tap, which starts the driver: the command
  `~/Library/Application Support/io.github.zhuconv.deskmate/backend/deskmate-backend` (with your home folder spelled
  out; Deskmate puts the program there when it starts) and the argument `tap`.

## Install

1. Download `Deskmate-<version>-macos.zip` from the [latest release](https://github.com/zhuconv/deskmate/releases/latest),
   and check it against the SHA-256 in the release notes: `shasum -a 256 Deskmate-*-macos.zip`.
2. Unzip it and move `Deskmate.app` to Applications.
3. macOS blocks the first open, as Deskmate isn't signed with an Apple Developer ID. Open it once, then press
   **Open Anyway** in System Settings › Privacy & Security. Once the checksum matches, this does the same:
   `xattr -dr com.apple.quarantine /Applications/Deskmate.app`.
4. Open Deskmate. It starts its background service, which listens on 127.0.0.1 only and stops when you quit
   Deskmate. Settings (⌘,) shows whether it runs.

To remove Deskmate, quit it and delete `/Applications/Deskmate.app` and
`~/Library/Application Support/io.github.zhuconv.deskmate`. The driver and `~/.deskmate/agents` stay until you remove
them too: the driver with `libs/cua-driver/deskmate/uninstall.sh` in its checkout, which also takes it out of Claude
Code's MCP settings (take the `deskmate` entries out of Codex's and agy's yourself). If you keep the driver but agy
runs it through Deskmate's tap, set agy's MCP server back to `deskmate mcp` first.

## Use

1. Press ⌘N and say what to do, for example: *In Notes, start a packing list for Saturday's hike.*
2. Pick the agent and its model under the box: Claude, GPT for Codex, Gemini for agy.
3. The agent works in the background, and the task shows its steps as it goes. Press **Watch** to see its window, or
   **Take over** to do something yourself, then **Resume agent**.
4. When the agent needs your answer, a card comes up over the conversation. Reply in the box to say more; the agent
   reads it after the current turn.

| Keys | |
|---|---|
| ⌘N | New task |
| ⌃⌘S | Show or hide the sidebar |
| ⌘, | Settings |
| ⌘W | Close the window: tasks keep running, and Deskmate stays in the Dock |

## How it works

```mermaid
flowchart LR
  you([You]) --> app[Deskmate]
  app -->|ACP| agent[Claude Code, Codex, agy]
  agent -->|MCP| driver["Deskmate's driver"]
  driver -->|Accessibility, Screen Recording| apps[Your apps]
  app -->|127.0.0.1| service[Background service]
  service -->|local socket| driver
```

- **Deskmate** starts each agent and talks to it over the [Agent Client Protocol](https://agentclientprotocol.com)
  (ACP): Claude Code through claude-agent-acp, Codex through codex-acp, and agy through its own `agy acp`.
- **Deskmate's driver** gives the agents tools to read and operate app windows. It is our fork of cua-driver, in
  [zhuconv/cua](https://github.com/zhuconv/cua), and adds what Watch, Take over and Pause on touch need: a live
  feed of the agent's cursor, handing a window between you and the agent, noticing your clicks in the agent's window,
  and keeping a window drawing behind yours. It runs as an app of its own, so macOS keeps its permissions under
  Deskmate rather than under a terminal.
- **The background service** (`backend/`, a small Rust program the app ships and starts) follows the driver's cursor
  feed and the transcripts of terminal sessions, holds a window while you take it over, and brings windows forward for
  Watch. It lives outside the app because the app can't reach the driver's local socket itself.

## Privacy

- Deskmate and its background service talk only to programs on your Mac: over 127.0.0.1 and the driver's local socket.
- Each agent talks to its own provider (Anthropic, OpenAI or Google), as it does in a terminal. What it reads of your
  windows, screenshots and text, goes there too.
- Deskmate turns off the telemetry its driver keeps from cua-driver, for the Claude Code and Codex tasks it starts.

## Development

Deskmate is built with [NSH](https://nsh.dev) 0.9: its interface is TSX that each platform draws with native controls.
Its background service is Rust: build it first, and again after changing `backend/` (it needs
[Rust](https://rustup.rs), as the driver does).

```sh
scripts/build-backend.sh                                      # the background service, which the app ships
(cd backend && cargo test)                                    # its tests
nsh run                                                       # the app, with hot reload
nsh check                                                     # type-check
DESKMATE_FAKE_AGENT=$PWD/dev/fake_acp_agent.mjs nsh test      # headless tests, with a scripted agent
DESKMATE_E2E=claude,codex,agy nsh test e2e/agents.test.tsx    # real agents: one short model call each
nsh package --target macos -o dist                            # build Deskmate.app
```

Tests run headless, except those whose first lines say `--target macos`: they open a real window.

| Path | What's there |
|---|---|
| `App.tsx`, `src/` | The app: tasks, the ACP client (`src/acp/`), Watch, the window |
| `src/obf/` | Interface components from OpenBitFun |
| `backend/` | The background service the app ships and starts (Rust) |
| `dev/` | A stand-in background service and a scripted agent, to try the app without agents |
| `test/`, `e2e/` | Headless tests; tests with real agents or a real window |

## License

MIT, © 2026 zhuconv: see [LICENSE](LICENSE). `src/obf/` keeps OpenBitFun's license ([src/obf/LICENSE](src/obf/LICENSE))
and Lucide's for its icons ([src/obf/LICENSE-lucide](src/obf/LICENSE-lucide)).

## Acknowledgments

- Deskmate's driver is built on [cua-driver](https://github.com/trycua/cua), from trycua/cua: MIT, © Cua AI, Inc.
- The interface components and design tokens in `src/obf/` come from [OpenBitFun](https://openbitfun.com): MIT,
  © 2026 CWing ([src/obf/LICENSE](src/obf/LICENSE)).
- The icons are [Lucide](https://lucide.dev): ISC, some MIT from Feather
  ([src/obf/LICENSE-lucide](src/obf/LICENSE-lucide)).
- The agent picker, and how a task shows an agent's work, follow the sidebar of
  [zenius](https://github.com/zhuconv/zenius).
- The app is built with [NSH](https://nsh.dev), by Longbridge.
