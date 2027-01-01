# mcp-client-installer

[![CI](https://github.com/deusbr/mcp-client-installer/actions/workflows/ci.yml/badge.svg)](https://github.com/deusbr/mcp-client-installer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18.0.0-339933?logo=node.js&logoColor=white)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)

Zero-dependency, **SHA-256 drift-safe** atomic configuration installer, CLI, and rollback utility for **Model Context Protocol (MCP)** servers.

Extracted from [`deusbr/lume`](https://github.com/deusbr/lume) ([`lib/connectors/client-install.cjs`](https://github.com/deusbr/lume/blob/main/lib/connectors/client-install.cjs)), this library lets MCP server authors and users safely register, verify, or uninstall `stdio` MCP servers across **Claude Desktop**, **Claude Code**, **Cursor**, **Codex**, **Gemini CLI**, **Antigravity**, **VS Code**, and custom JSON MCP clients without corrupting configuration files or overwriting manual user edits.

## Why?

Many MCP setup scripts overwrite `claude_desktop_config.json`, `~/.claude.json`, or `config.toml` blindly, breaking formatting, dropping unrelated servers, or clobbering manual user flags. `mcp-client-installer` prevents that by:

1. **Atomic Writes:** Writes to a unique temporary sibling file (`0600`) and renames atomically, preventing partial/corrupted JSON or TOML files and rejecting symlink targets.
2. **SHA-256 Drift Detection:** Hashes the installed entry and refuses to overwrite or delete it if the user manually customized it later (`verify()` checks drift non-destructively). For TOML, formatting-only changes (CRLF/LF line endings, trailing blank lines, or new tables added after the entry) are not treated as edits, and the file's original line-ending style is preserved.
3. **Reversible Prior Entries & Pluggable State:** Preserves only the prior entry (when overwriting an existing server) in a compact pluggable state store (`createFileStateStore` on disk or custom encrypted vaults such as Electron `safeStorage`), without duplicating unrelated config sections or other servers' credentials.
4. **Security Hardening:** Rejects symlinks, malformed or oversized (> 2 MB) config files, and prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
5. **Zero Dependencies:** Uses only built-in Node.js modules (`node:fs`, `node:path`, `node:os`, `node:crypto`).

## Installation

Requires Node.js >= 18. Install from GitHub:

```bash
npm install github:deusbr/mcp-client-installer
```

Or clone the repository and run the CLI directly, with no dependencies to install:

```bash
git clone https://github.com/deusbr/mcp-client-installer.git
cd mcp-client-installer
node bin/mcp-client-installer.cjs --help
```

## Supported Clients

| Client ID | Client | Format | Default Path |
| :--- | :--- | :--- | :--- |
| `claude-desktop` | **Claude Desktop** | JSON (`mcpServers`) | Windows: `%APPDATA%\\Claude\\claude_desktop_config.json`<br>macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`<br>Linux: `~/.config/Claude/claude_desktop_config.json` |
| `claude-code` | **Claude Code** | JSON (`mcpServers`) | `~/.claude.json` |
| `cursor` | **Cursor** | JSON (`mcpServers`) | `~/.cursor/mcp.json` |
| `codex` | **Codex** | TOML (`[mcp_servers.*]`) | `$CODEX_HOME/config.toml` or `~/.codex/config.toml` |
| `gemini-cli` | **Gemini CLI** | JSON (`mcpServers`) | `~/.gemini/settings.json` |
| `antigravity` | **Antigravity** | JSON (`mcpServers`) | `~/.gemini/antigravity/mcp_config.json` |
| `vscode` | **VS Code** | JSON (`servers`) | Windows: `%APPDATA%\\Code\\User\\mcp.json`<br>macOS: `~/Library/Application Support/Code/User/mcp.json`<br>Linux: `~/.config/Code/User/mcp.json` |
| `custom` | **Custom JSON Client** | JSON (`mcpServers` or `rootKey`) | Explicit `configFile` argument |

## Library Usage

```javascript
const path = require('node:path');
const os = require('node:os');
const { ClientInstaller, createFileStateStore } = require('mcp-client-installer'); // or require('./index.cjs') inside a clone

const installer = new ClientInstaller({
  serverName: 'my-mcp-server',
  definition: {
    command: 'node',
    args: ['/abs/path/to/mcp-server.js'],
    env: { MY_DATA_DIR: '/path/to/data' }
  },
  stateStore: createFileStateStore(path.join(os.homedir(), '.my-mcp-state.json'))
});

// Check client config files on disk
console.log(installer.status());

// Install into Claude Code (~/.claude.json) or VS Code (servers key) atomically
await installer.install({ clientId: 'claude-code' });
await installer.install({ clientId: 'vscode' });

// Verify whether the tracked entry drifted due to manual edits
console.log(installer.verify({ clientId: 'claude-code' }));

// Safely uninstall only if entry matches recorded SHA-256 hash
await installer.remove({ clientId: 'claude-code' });
```

## CLI Usage

```bash
# List detected client configs and install status
node bin/mcp-client-installer.cjs status --json

# Check file existence and tracked installations in one config
node bin/mcp-client-installer.cjs status --client custom --config-file /abs/path/to/config.json --json

# Install an MCP server atomically with persisted SHA-256 tracking
node bin/mcp-client-installer.cjs install \
  --client vscode \
  --name my-mcp \
  --command node \
  --arg /abs/path/to/server.cjs \
  --env LOG_LEVEL=info

# Verify drift non-destructively (exits 2 if drifted)
node bin/mcp-client-installer.cjs verify --client vscode

# Roll back / remove safely
node bin/mcp-client-installer.cjs remove --client vscode
```

The CLI records SHA-256 state in `~/.mcp-client-installer/state.json` by default; override it with `--state-file <path>`. Add `--json` to any command for machine-readable output.

### Exit Codes

| Code | Meaning |
| :--- | :--- |
| `0` | Success, `--help`, or `--version` |
| `1` | Error (invalid arguments, unsupported client, unsafe or unreadable config) |
| `2` | `verify` found drift: the tracked entry was manually edited after install |

## Origin & Ecosystem

Originally engineered for [**Lume Desktop**](https://github.com/deusbr/lume) — an open-source MIT Windows AI desktop assistant featuring native MCP server/client support, local `llama.cpp` (CPU/Vulkan GGUF) inference, and CPU Whisper transcription.

## License

MIT License — see [`LICENSE`](LICENSE).
