<div align="center">
 <img src="public/logo.svg" alt="CloudCLI UI" width="64" height="64">
 <h1>CloudCLI (aka Claude Code UI)</h1>
 <p>A desktop and mobile UI for <a href="https://docs.anthropic.com/en/docs/claude-code">Claude Code</a>, <a href="https://docs.cursor.com/en/cli/overview">Cursor CLI</a>, and <a href="https://developers.openai.com/codex">Codex</a>.<br>Use it locally or remotely to view your active projects and sessions from everywhere.</p>
</div>

<p align="center">
 <a href="https://cloudcli.ai">CloudCLI Cloud</a> · <a href="https://cloudcli.ai/docs">Documentation</a> · <a href="https://discord.gg/buxwujPNRE">Discord</a> · <a href="https://github.com/siteboon/claudecodeui/issues">Bug Reports</a> · <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
 <a href="https://cloudcli.ai"><img src="https://img.shields.io/badge/☁️_CloudCLI_Cloud-Try_Now-0066FF?style=for-the-badge" alt="CloudCLI Cloud"></a>
 <a href="https://discord.gg/buxwujPNRE"><img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Join our Discord"></a>
 <br><br>
 <a href="https://trendshift.io/repositories/15586" target="_blank"><img src="https://trendshift.io/api/badge/repositories/15586" alt="siteboon%2Fclaudecodeui | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

<div align="right"><i><b>English</b> · <a href="./docs/README.ru.md">Русский</a> · <a href="./docs/README.de.md">Deutsch</a> · <a href="./docs/README.ko.md">한국어</a> · <a href="./docs/README.zh-CN.md">简体中文</a> · <a href="./docs/README.zh-TW.md">繁體中文</a> · <a href="./docs/README.ja.md">日本語</a> · <a href="./docs/README.tr.md">Türkçe</a> · <a href="./docs/README.id.md">Bahasa Indonesia</a></i></div>

---

> **About this fork:** a build of CloudCLI for Claude Code, Codex and Google Antigravity. CloudCLI's name, license and credits are kept; the original project is [siteboon/claudecodeui](https://github.com/siteboon/claudecodeui).
>
> - **Three agents.** Claude Code, Codex (run through `codex app-server`, with approvals, steering and its own model list) and Google Antigravity (through the official `agy` CLI's Agent Client Protocol mode, with your own Google sign-in) are always shown.
> - **Cursor and OpenCode are turned off.** Their code is kept so upstream updates merge cleanly, but nothing in the app reaches them and their old sessions are hidden. To turn one back on, add it to `ENABLED_PROVIDERS` in `server/shared/utils.ts` and `LLM_PROVIDERS` in `src/shared/constants.ts`; it was not tested with this fork's interface.
> - **Mostly English.** Text added or changed in this fork is in English and Simplified Chinese; other languages show it in English.
> - **Made with AI.** Most of this fork's changes were written with an AI coding assistant (Claude Code). They are tested, but may still contain mistakes. Report problems with them to this fork, not to CloudCLI.
>
> **Companion plugins:** made to match this fork's theme and kept up to date with it. They are forks of existing CloudCLI plugins; credit for each goes to its original author, see each repo. The former SFTP plugin is now part of the Files tab: uninstall it, the servers saved in it are kept.
>
> - [cloudcli-plugin-prism](https://github.com/ango-dev/cloudcli-plugin-prism): session health scores for Claude Code and Codex sessions.
> - [cloudcli-plugin-claude-usage](https://github.com/ango-dev/cloudcli-plugin-claude-usage): plan limits and token history for Claude Code, Codex and Antigravity.
> - [cloudcli-plugin-agent-monitor](https://github.com/ango-dev/cloudcli-plugin-agent-monitor): see and stop running agent work.
> - [cloudcli-plugin-terminal](https://github.com/ango-dev/cloudcli-plugin-terminal): a multi-tab terminal.

## Screenshots

<div align="center">

<table>
<tr>
<td align="center">
<h3>Desktop View</h3>
<img src="public/screenshots/desktop-main.png" alt="Desktop Interface" width="400">
<br>
<em>Main interface showing project overview and chat</em>
</td>
<td align="center">
<h3>Mobile Experience</h3>
<img src="public/screenshots/mobile-chat.png" alt="Mobile Interface" width="250">
<br>
<em>Responsive mobile design with touch navigation</em>
</td>
</tr>
<tr>
<td align="center" colspan="2">
<h3>CLI Selection</h3>
<img src="public/screenshots/cli-selection.png" alt="CLI Selection" width="400">
<br>
<em>Select between Claude Code, Cursor CLI and Codex</em>
</td>
</tr>
</table>



</div>

## Features

- **Responsive Design** - Works seamlessly across desktop, tablet, and mobile so you can also use Agents from mobile 
- **Interactive Chat Interface** - Built-in chat interface for seamless communication with the Agents
- **Integrated Shell Terminal** - Direct access to the Agents CLI through built-in shell functionality
- **File Explorer** - Interactive file tree with syntax highlighting and live editing. It shows ignored files such as `.env` and build folders too, and its **Project** menu leads to every other folder of the machine CloudCLI runs on and to servers over SFTP (Linux and macOS): upload, edit, and copy between them and the project. **Settings > Appearance > Show all files** turns all of that off
- **Git Explorer** - View, stage and commit your changes. You can also switch branches 
- **Browser Use** - Open browser sessions for web research, testing, and agent-driven browser tasks
- **Session Management** - Resume conversations, manage multiple sessions, and track history
- **Scheduled chats** - Start a chat later, or again and again (every few hours, daily, on weekdays, weekly or monthly), from the clock in the message box; each run is an ordinary chat you can open, answer and stop
- **Plugin System** - Extend CloudCLI with custom plugins — add new tabs, backend services, and integrations. [Build your own →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)
- **TaskMaster AI Integration** *(Optional)* - Advanced project management with AI-powered task planning, PRD parsing, and workflow automation
- **Model Compatibility** - Works with Claude and GPT model families (the full list of supported models is available at runtime via `GET /api/providers/:provider/models`)


## Quick Start

### CloudCLI Cloud (Recommended)

The fastest way to get started — no local setup required. Get a fully managed, containerized development environment accessible from the web, mobile app, API, or your favorite IDE.

**[Get started with CloudCLI Cloud](https://cloudcli.ai)**

### Self-Hosted (Open source)

#### npm

Try CloudCLI UI instantly with **npx** (requires **Node.js** v22+):

```
npx @cloudcli-ai/cloudcli
```

Or install **globally** for regular use:

```
npm install -g @cloudcli-ai/cloudcli
cloudcli
```

Open `http://localhost:3001` — all your existing sessions are discovered automatically.

Visit the **[documentation →](https://cloudcli.ai/docs)** for full configuration options, PM2, remote server setup and more.

#### Docker Sandboxes (Experimental)

Run agents in isolated sandboxes with hypervisor-level isolation. Starts Claude Code by default. Requires the [`sbx` CLI](https://docs.docker.com/ai/sandboxes/get-started/).

```
npx @cloudcli-ai/cloudcli@latest sandbox ~/my-project
```

Supports Claude Code and Codex. See the [sandbox docs](docker/) for setup and advanced options.

### Desktop Companion App

CloudCLI Desktop is an optional native companion for CloudCLI Cloud and Local CloudCLI. It ships from this repository's GitHub Releases and keeps CloudCLI available from your menu bar or tray.

- **[macOS](https://cloudcli.ai/download/macos)**
- **[Windows](https://cloudcli.ai/download/windows)**
- **Linux** — `.deb` (Debian/Ubuntu) from [GitHub Releases](https://github.com/siteboon/claudecodeui/releases)
- **[Download page](https://cloudcli.ai/download)** · **[GitHub Releases and checksums](https://github.com/siteboon/claudecodeui/releases)**

Use it to open CloudCLI Cloud environments, switch between local and remote workspaces, and copy mobile/browser URLs. To work locally, choose **Local CloudCLI** in the desktop app; it will use your running local server or start one for you. To use a CloudCLI server running on another computer, such as a home server, choose **Remote servers** and enter its address (for example `http://192.168.1.20:3001`).


---

## Which option is right for you?

CloudCLI UI is the open source UI layer that powers CloudCLI Cloud. You can self-host it on your own machine, run it in a Docker sandbox for isolation, or use CloudCLI Cloud for a fully managed environment.

| | Self-Hosted (npm) | Self-Hosted (Docker Sandbox) *(Experimental)* | CloudCLI Cloud |
|---|---|---|---|
| **Best for** | Local agent sessions on your own machine | Isolated agents with web/mobile IDE | Teams who want agents in the cloud |
| **How you access it** | Browser via `[yourip]:port` | Browser via `localhost:port` | Browser, any IDE, REST API, n8n |
| **Setup** | `npx @cloudcli-ai/cloudcli` | `npx @cloudcli-ai/cloudcli@latest sandbox ~/project` | No setup required |
| **Isolation** | Runs on your host | Hypervisor-level sandbox (microVM) | Full cloud isolation |
| **Machine needs to stay on** | Yes | Yes | No |
| **Mobile access** | Any browser on your network | Any browser on your network | Any device |
| **Desktop companion** | Optional. Choose Local CloudCLI | Optional. Choose Local CloudCLI | Optional. Opens cloud environments |
| **Agents supported** | Claude Code, Cursor CLI, Codex | Claude Code, Codex | Claude Code, Cursor CLI, Codex |
| **File explorer and Git** | Yes | Yes | Yes |
| **MCP configuration** | Synced with `~/.claude` | Managed via UI | Managed via UI |
| **REST API** | Yes | Yes | Yes |
| **Team sharing** | No | No | Yes |
| **Platform cost** | Free, open source | Free, open source | Starts at €7/month |

> All options use your own AI subscriptions (Claude, Cursor, etc.) — CloudCLI provides the environment, not the AI.

---

## Security & Tools Configuration

**🔒 Important Notice**: All Claude Code tools are **disabled by default**. This prevents potentially harmful operations from running automatically.

### Enabling Tools

To use Claude Code's full functionality, you'll need to manually enable tools:

1. **Open Tools Settings** - Click the gear icon in the sidebar
2. **Enable Selectively** - Turn on only the tools you need
3. **Apply Settings** - Your preferences are saved locally

<div align="center">

![Tools Settings Modal](public/screenshots/tools-modal.png)
*Tools Settings interface - enable only what you need*

</div>

**Recommended approach**: Start with basic tools enabled and add more as needed. You can always adjust these settings later.

---

## Plugins

CloudCLI has a plugin system that lets you add custom tabs with their own frontend UI and optional Node.js backend. Install plugins from git repos directly in **Settings > Plugins**, or build your own.

### Available Plugins

| Plugin | Description |
|---|---|
| **[Project Stats](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** | Shows file counts, lines of code, file-type breakdown, largest files, and recently modified files for your current project |
| **[Web Terminal](https://github.com/cloudcli-ai/cloudcli-plugin-terminal)** | Full xterm.js terminal with multi-tab support |
| **[CloudCLI Scheduler](https://github.com/grostim/cloudcli-cron)** | Create workspace-scoped scheduled prompts and execute them through a local CLI such as Codex or Claude Code |
| **[PRISM CloudCLI](https://github.com/jakeefr/cloudcli-plugin-prism)** | Session intelligence for Claude Code inside CloudCLI, including token burn visibility |
| **[Sessions](https://github.com/strykereye2/cloudcli-plugin-session-manager)** | View, manage, and kill active Claude Code sessions |
| **[Token Cost Calculator](https://github.com/NightmareAway/cloudcli-plugin-token-cost-calculator)** | Calculate API costs from model prices and token usage, with preset model pricing support |
| **[Task Queue](https://github.com/TadMSTR/cloudcli-plugin-task-queue)** | Task queue dashboard to view, filter, and launch agent tasks |
| **[GitHub Issues Board](https://github.com/szmidtpiotr/claude-github-issue)** | Kanban board for GitHub Issues with bidirectional TaskMaster sync and /github-task CLI skill auto-install |
| **[ccx](https://github.com/AaronWong1999/cloudcli-plugin-ccx)** | Shows Claude and Codex usage and hands the open session to the other agent with its conversation history (macOS, needs ccx) |
| **[CoAgent](https://github.com/hectorqin/cloudcli-plugin-coagent)** | Lets a Claude or Codex session lead worker sessions on either provider, each writer in its own git worktree, with plan, review and merge approvals in a timeline tab |
| **[Bedrock Usage](https://github.com/aichholzer/cloudcli-plugin-bedrock-usage)** | Token use and estimated cost for Claude Code and Codex on Amazon Bedrock, priced from the AWS price list, with an optional comparison against the Cost Explorer bill |

### Build Your Own

**[Plugin Starter Template →](https://github.com/cloudcli-ai/cloudcli-plugin-starter)** — fork this repo to create your own plugin. It includes a working example with frontend rendering, live context updates, and RPC communication to a backend server.

**[Plugin Documentation →](https://cloudcli.ai/docs/plugin-overview)** — full guide to the plugin API, manifest format, security model, and more.

### Plugin Server Environment

A plugin's backend server does not inherit CloudCLI's environment: it gets `PATH`, `HOME`, `NODE_ENV` and `PLUGIN_NAME` (plus the system variables Windows needs), and the standard network, locale and time-zone settings when they are set for CloudCLI:

- **Proxy:** `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` and `ALL_PROXY`, in upper or lower case. While a proxy is set, `NODE_USE_ENV_PROXY` defaults to `1` so Node's built-in `fetch()` uses it (Node 22.21+ or 24.5+); set `NODE_USE_ENV_PROXY=0` for CloudCLI to turn that off.
- **Custom CA:** `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR` and `REQUESTS_CA_BUNDLE`.
- **Locale and time zone:** `LANG` and `TZ`.

API keys, tokens and every other variable stay out. A proxy URL is passed as set, including any user name and password in it. A plugin that needs a credential reads it from its own configuration.

### Private Repositories

The server installs and updates plugins with `git clone` and `git pull`, using the git credentials of the operating-system user it runs as (for a systemd service, the unit's `User=`). The server cannot answer a password or passphrase prompt during an install, so set up credentials for that user before installing from a private repository:

- **`https://` URLs:** configure a git credential helper, for example `gh auth login` followed by `gh auth setup-git`, or a token in `~/.git-credentials` with `git config --global credential.helper store`.
- **`git@` URLs:** give that user an SSH key the git host accepts and that works without a prompt: either it has no passphrase, or it is loaded into an `ssh-agent` whose `SSH_AUTH_SOCK` the server process inherits. Also add the host to that user's `~/.ssh/known_hosts`, for example by running `ssh -T git@github.com` once as that user.

Without credentials, an `https://` install fails with a message saying that the repository is private or does not exist. Most git hosts, GitHub included, answer the same way for both. If the host rejects the credentials (wrong, expired or revoked), or ssh cannot log in for a `git@` URL, the message says so.

---
## FAQ

<details>
<summary>How is this different from Claude Code Remote Control?</summary>

Claude Code Remote Control lets you send messages to a session already running in your local terminal. Your machine has to stay on, your terminal has to stay open, and sessions time out after roughly 10 minutes without a network connection.

CloudCLI UI and CloudCLI Cloud extend Claude Code rather than sit alongside it — your MCP servers, permissions, settings, and sessions are the exact same ones Claude Code uses natively. Nothing is duplicated or managed separately.

Here's what that means in practice:

- **All your sessions, not just one** — CloudCLI UI auto-discovers every session from your `~/.claude` folder. Remote Control only exposes the single active session to make it available in the Claude mobile app.
- **Your settings are your settings** — MCP servers, tool permissions, and project config you change in CloudCLI UI are written directly to your Claude Code config and take effect immediately, and vice versa.
- **Works with more agents** — Claude Code, Cursor CLI and Codex, not just Claude Code.
- **Full UI, not just a chat window** — file explorer, Git integration, MCP management, and a shell terminal are all built in.
- **CloudCLI Cloud runs in the cloud** — close your laptop, the agent keeps running. No terminal to babysit, no machine to keep awake.

</details>

<details>
<summary>Do I need to pay for an AI subscription separately?</summary>

Yes. CloudCLI provides the environment, not the AI. You bring your own Claude, Cursor, or Codex subscription. CloudCLI Cloud starts at €7/month for the hosted environment on top of that.

</details>

<details>
<summary>Can I use CloudCLI UI on my phone?</summary>

Yes. For self-hosted, run the server on your machine and open `[yourip]:port` in any browser on your network. For CloudCLI Cloud, open it from any device — no VPN, no port forwarding, no setup. A native app is also in the works.

</details>

<details>
<summary>Will changes I make in the UI affect my local Claude Code setup?</summary>

Yes, for self-hosted. CloudCLI UI reads from and writes to the same `~/.claude` config that Claude Code uses natively. MCP servers you add via the UI show up in Claude Code immediately and vice versa.

</details>

<details>
<summary>Claude's Bypass Permissions mode says CloudCLI is running as root</summary>

Claude Code will not skip permission checks with root privileges, so when CloudCLI runs as root (for example in a Docker container without a `USER`, or as a systemd service without `User=`), a Claude turn in **Bypass Permissions** is refused with this explanation instead of starting. Other modes and other agents work as usual. To use Bypass with Claude, either:

- **run CloudCLI as a normal user** (recommended), or
- **only if CloudCLI runs in an isolated container or sandbox** that holds nothing you would mind an agent changing, set `IS_SANDBOX=1` in CloudCLI's environment (for example `docker run -e IS_SANDBOX=1 ...` or `Environment=IS_SANDBOX=1` in the systemd unit) and restart it. CloudCLI passes the variable on to Claude Code. It tells Claude Code that the machine is a throwaway sandbox, so CloudCLI never sets it for you.

</details>

<details>
<summary>My sessions stop while I'm away</summary>

Every agent process is a child of the CloudCLI server, so anything that stops or restarts the server stops every running session with it. There are three usual causes.

**1. The server was restarted because something ran out of memory.** By default systemd stops a whole service when the kernel's out-of-memory killer kills *any* process in it (`OOMPolicy=stop`). An agent's tools run inside CloudCLI's service too, so one memory-hungry script started by one session takes down the server and every other session. If `Restart=` is set, systemd then starts it again, which looks like a mystery restart. Add these lines to the `[Service]` section of the unit (`sudo systemctl edit cloudcli`):

```ini
# Kill only the process that ran out of memory, not the whole service.
OOMPolicy=continue
# Optional: cap the service so a runaway job cannot starve the rest of the machine.
# Size it to your machine; with OOMPolicy=continue only the biggest process is killed.
# MemoryMax=12G
```

Check whether this happened with `journalctl -u cloudcli | grep -i -E "oom|memory"` or `journalctl -k | grep -i "out of memory"`.

**2. The server was restarted cleanly by something else.** On Ubuntu and Debian this is usually `unattended-upgrades` followed by `needrestart`, which restarts services whose binaries were updated (an apt-installed Node.js update counts). To find out, look at what happened in the minutes before the restart:

```bash
journalctl -u cloudcli --since "YYYY-MM-DD HH:MM" --until "YYYY-MM-DD HH:MM"   # "Stopping ..." means something asked
grep -B2 -A8 "YYYY-MM-DD  HH:" /var/log/apt/history.log                          # packages upgraded then
journalctl --since "YYYY-MM-DD HH:MM" --until "YYYY-MM-DD HH:MM" | grep -i -E "needrestart|unattended|systemctl"
```

If it was needrestart, stop it restarting CloudCLI automatically by creating `/etc/needrestart/conf.d/cloudcli.conf` containing `$nrconf{override_rc}{qr(^cloudcli\.service$)} = 0;`. Then restart CloudCLI yourself when nothing is running.

**3. A Claude session stopped waiting for its own background work.** After a turn ends, CloudCLI keeps the Claude process open while background work it started is still going. Background tasks Claude reports as running, such as subagents and backgrounded shell commands, are waited for however long they take. Work Claude does not report on (`Monitor`, `ScheduleWakeup`, `CronCreate`) is given up after 6 hours with no activity, and the chat says so when that happens. To change that limit, set `CLAUDE_BG_WAIT_CEILING_MS` in CloudCLI's environment, in milliseconds (`0` means no limit), and restart CloudCLI.

After a restart, interrupted sessions resume by themselves (Settings → Appearance → Chat). They, and any queued or scheduled messages, first wait until the network is up, so a router or DNS server that boots more slowly than this machine after a power cut does not cost you the run.

Use the unit name your service actually has in place of `cloudcli` above.

</details>

---

## Community & Support

- **[Documentation](https://cloudcli.ai/docs)** — installation, configuration, features, and troubleshooting
- **[Discord](https://discord.gg/buxwujPNRE)** — get help and connect with other users
- **[GitHub Issues](https://github.com/siteboon/claudecodeui/issues)** — bug reports and feature requests
- **[Contributing Guide](CONTRIBUTING.md)** — how to contribute to the project

## License

GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later) — see [LICENSE](LICENSE) for the full text, including additional terms under Section 7.

This project is open source and free to use, modify, and distribute under the AGPL-3.0-or-later license. If you modify this software and run it as a network service, you must make your modified source code available to users of that service.

CloudCLI UI - (https://cloudcli.ai).

## Acknowledgments

### Built With
- **[Claude Code](https://docs.anthropic.com/en/docs/claude-code)** - Anthropic's official CLI
- **[Cursor CLI](https://docs.cursor.com/en/cli/overview)** - Cursor's official CLI
- **[Codex](https://developers.openai.com/codex)** - OpenAI Codex
- **[React](https://react.dev/)** - User interface library
- **[Vite](https://vitejs.dev/)** - Fast build tool and dev server
- **[Tailwind CSS](https://tailwindcss.com/)** - Utility-first CSS framework
- **[CodeMirror](https://codemirror.net/)** - Advanced code editor
- **[TaskMaster AI](https://github.com/eyaltoledano/claude-task-master)** *(Optional)* - AI-powered project management and task planning


### Sponsors
- [Siteboon - AI powered website builder](https://siteboon.ai)
---

<div align="center">
 <strong>Made with care for the Claude Code, Cursor and Codex community.</strong>
</div>
