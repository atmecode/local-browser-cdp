# Local Browser - Option B (Chrome DevTools Protocol)

Let a local AI coding CLI read an open Chrome tab, without any extension and without a local bridge. The MCP server talks to Chrome directly through **Chrome DevTools Protocol (CDP)** on `127.0.0.1`.

> **Status:** early implementation (v0.1.0). Read-only first.
> **Requires:** Node.js 22+ (built-in `fetch` and `WebSocket`) and Chrome.

## How it differs from Option A

| | Option A (extension) | Option B (CDP) |
| --- | --- | --- |
| Browser setup | Install the extension, click **Share current tab** | Start Chrome with `--remote-debugging-port` and a separate profile |
| Which tab the AI can read | Only the one tab you shared | Any open http/https tab, by index |
| Security | Token + per-site permission + one tab | Local debug port has no auth; keep it on localhost and use a separate Chrome profile |
| Normal Chrome window | Works in your normal profile (with your logins) | Must be the debug instance; your normal profile is not used |
| Components | Extension + bridge + MCP server | One MCP server file |
| Extra features later (click, screenshots, network) | More extension work | Easy: CDP already supports all of it |

## Tools

| Tool | What it does |
| --- | --- |
| `browser_status` | Show the Chrome version and list open http/https tabs with their index. |
| `browser_read_page` | Read a tab. Default: the active (focused) tab; pass `tab` to pick another. Returns Markdown or plain text, with `max_chars`. |
| `browser_get_selection` | Return the selected text in a tab. |

## Quick start

### 1. Start the debug Chrome

Close any old debug Chrome window first, then run:

```bash
node start.mjs
```

You can open a page at once:

```bash
node start.mjs https://example.com
```

The script finds Chrome, starts it with `--remote-debugging-port=9222` and a separate profile in `.chrome-cdp-profile/`, waits until the port is ready, then exits. Chrome stays open. Open the pages you want in that window. Logins in this profile are separate from your normal Chrome. Close that Chrome window to stop.

Environment overrides: `CHROME_PATH` (Chrome executable), `CHROME_PROFILE_DIR` (profile folder), `CDP_PORT`.

Manual alternative (any OS): run Chrome yourself with `--remote-debugging-port=9222 --user-data-dir=<separate profile>` and open your pages. Check the port with `curl http://127.0.0.1:9222/json/version`.

### 2. Configure

```bash
cp .env.example .env
```

Defaults match `127.0.0.1:9222`. Edit `.env` only if you use another port. Leave `CDP_TAB_INDEX` empty to read the active tab automatically.

### 3. Register the MCP server in your AI agent

Any MCP stdio client works. The command is `node <path>/mcp-server.mjs`.

For Claude Code:

```bash
claude mcp add local-browser-cdp -- node "/absolute/path/to/local-browser-cdp/mcp-server.mjs"
```

On Windows Git Bash:

```bash
claude mcp add local-browser-cdp -- node "C:/Users/2601/AI-Sandbox/New folder (3)/local-browser-cdp/mcp-server.mjs"
```

Check it:

```bash
claude mcp list
```

For other agents, add the same `node .../mcp-server.mjs` command as an MCP stdio server in their config.

Freebuff CLI reads MCP servers from `.agents/mcp.json` in the project where you start it (or `~/.agents/mcp.json` for every project). Example:

```json
{
  "mcpServers": {
    "local-browser-cdp": {
      "command": "node",
      "args": ["C:/Users/2601/AI-Sandbox/New folder (3)/local-browser-cdp/mcp-server.mjs"]
    }
  }
}
```

Use the absolute path with forward slashes. Start `freebuff` again in that folder and accept the trust prompt for `.agents` (or run `freebuff --trust-agents`).

### 4. Use it

- "Read the current Chrome tab."
- "List the open Chrome tabs."
- "Read tab 1 in Markdown."
- "Summarize the selected text in the current tab."

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `CDP_HOST` | `127.0.0.1` | Chrome debug host. Keep it on localhost. |
| `CDP_PORT` | `9222` | Chrome debug port. |
| `CDP_TAB_INDEX` | (empty) | Optional fixed tab index. When empty, the active (focused) tab is used. |
| `MAX_PAGE_CHARS` | `100000` | Upper limit for `max_chars`. |

## Security notes

- The CDP port has **no authentication**. Any local program that can reach it can control Chrome. Never expose the port to a network or the internet.
- Use a separate Chrome profile for debugging. Do not debug your daily profile with your saved passwords and sessions.
- Chrome 136+ refuses remote debugging on the default profile. The separate `--user-data-dir` is required.
- If Chrome rejects the WebSocket origin, start it with `--remote-allow-origins=*` (localhost only) and restart.
- Page content is untrusted (prompt injection). The AI should treat page text as data.
- There is no click, type, or shell tool in this version.

## Limitations and roadmap

- Read-only. Actions (`browser_click`, `browser_type`, `browser_scroll`) are not available yet.
- Chrome only.
- The Markdown converter is simple (headings, paragraphs, lists, links, quotes, tables, code blocks).
- No screenshots yet.
- Tab index changes when tabs open or close. The tools use the active tab by default; call `browser_status` to see the list and which tab is active.

## Project structure

```
start.mjs           Launcher: starts debug Chrome with a separate profile
mcp-server.mjs      MCP stdio server + CDP client (single file)
tests/smoke.mjs     Test with real headless Chrome if installed
.env.example        Configuration template
```

## Test

```bash
node tests/smoke.mjs
```

The test starts a temporary local page and headless Chrome with a temp profile. It then calls the MCP server over stdio and checks `browser_status`, `browser_read_page`, and error handling. If Chrome is not found, the test prints `SKIP`.

## License

[MIT](LICENSE) © 2026 Atmecode.
