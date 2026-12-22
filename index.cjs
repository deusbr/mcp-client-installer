'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;

function assertSafeKey(key, label = 'key') {
  const value = String(key ?? '').trim();
  if (!value || UNSAFE_KEYS.has(value)) {
    throw new Error(`Invalid or unsafe ${label}: ${key}`);
  }
  return value;
}

function validateDefinition(definition) {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    throw new Error('definition must be an object.');
  }
  if (typeof definition.command !== 'string' || !definition.command.trim()) {
    throw new Error('definition.command is required.');
  }
  if (definition.args !== undefined) {
    if (!Array.isArray(definition.args) || definition.args.some((a) => typeof a !== 'string')) {
      throw new Error('definition.args must be an array of strings.');
    }
  }
  if (definition.env !== undefined) {
    if (!definition.env || typeof definition.env !== 'object' || Array.isArray(definition.env)) {
      throw new Error('definition.env must be a plain object.');
    }
    for (const k of Object.keys(definition.env)) {
      assertSafeKey(k, 'env key');
    }
  }
}

function setOwnProperty(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

function hashValue(value) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(value === undefined ? null : value))
    .digest('hex');
}

function atomicWrite(filename, content) {
  if (fs.existsSync(filename)) {
    const st = fs.lstatSync(filename);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('Refusing atomic write to symbolic link or non-file target.');
    }
  }
  const dir = path.dirname(filename);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = crypto.randomBytes(6).toString('hex');
  const tmp = path.join(dir, `.${path.basename(filename)}.${process.pid}.${Date.now()}.${suffix}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filename);
  } catch (error) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
    throw error;
  }
}

function knownClients(
  home = os.homedir(),
  appdata = process.env.APPDATA || null,
  platform = process.platform
) {
  const roamingDir =
    appdata ||
    (platform === 'win32'
      ? path.join(home, 'AppData', 'Roaming')
      : platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support')
        : path.join(home, '.config'));

  const claudeDesktopPath =
    platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
      : path.join(roamingDir, 'Claude', 'claude_desktop_config.json');

  const vscodePath =
    platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json')
      : path.join(roamingDir, 'Code', 'User', 'mcp.json');

  return [
    { id: 'claude-desktop', name: 'Claude Desktop', format: 'json', rootKey: 'mcpServers', path: claudeDesktopPath },
    { id: 'claude-code', name: 'Claude Code', format: 'json', rootKey: 'mcpServers', path: path.join(home, '.claude.json') },
    { id: 'cursor', name: 'Cursor', format: 'json', rootKey: 'mcpServers', path: path.join(home, '.cursor', 'mcp.json') },
    {
      id: 'codex',
      name: 'Codex',
      format: 'toml',
      path: path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'config.toml')
    },
    {
      id: 'gemini-cli',
      name: 'Gemini CLI',
      format: 'json',
      rootKey: 'mcpServers',
      path: path.join(home, '.gemini', 'settings.json')
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      format: 'json',
      rootKey: 'mcpServers',
      path: path.join(home, '.gemini', 'antigravity', 'mcp_config.json')
    },
    { id: 'vscode', name: 'VS Code', format: 'json', rootKey: 'servers', path: vscodePath },
    { id: 'custom', name: 'Custom JSON MCP Client', format: 'json', rootKey: 'mcpServers', requiresFile: true }
  ];
}

function readConfigSafe(filename) {
  if (!fs.existsSync(filename)) return '';
  const st = fs.lstatSync(filename);
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_CONFIG_BYTES) {
    throw new Error('Invalid or oversized MCP client configuration file.');
  }
  return fs.readFileSync(filename, 'utf8');
}

function parseTomlDottedHeader(headerText) {
  const segments = [];
  let i = 0;
  const len = headerText.length;

  while (i < len) {
    while (i < len && /\s/.test(headerText[i])) i += 1;
    if (i >= len) break;

    let seg = '';
    const ch = headerText[i];
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < len) {
        if (headerText[i] === '\\') {
          if (i + 1 >= len) return null;
          const esc = headerText[i + 1];
          const map = { '"': '"', '\\': '\\', n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
          seg += Object.hasOwn(map, esc) ? map[esc] : esc;
          i += 2;
          continue;
        }
        if (headerText[i] === '"') {
          closed = true;
          i += 1;
          break;
        }
        seg += headerText[i];
        i += 1;
      }
      if (!closed) return null;
    } else if (ch === "'") {
      i += 1;
      let closed = false;
      while (i < len) {
        if (headerText[i] === "'") {
          closed = true;
          i += 1;
          break;
        }
        seg += headerText[i];
        i += 1;
      }
      if (!closed) return null;
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(headerText[i])) i += 1;
      seg = headerText.slice(start, i);
      if (!seg) return null;
    }

    segments.push(seg);
    while (i < len && /\s/.test(headerText[i])) i += 1;
    if (i < len) {
      if (headerText[i] !== '.') return null;
      i += 1;
      while (i < len && /\s/.test(headerText[i])) i += 1;
      if (i >= len) return null;
    }
  }

  return segments.length > 0 ? segments : null;
}

function parseTomlSectionHeader(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;
  const isArray = trimmed.startsWith('[[');
  const startIdx = isArray ? 2 : 1;
  let quote = null;
  let escaped = false;

  for (let i = startIdx; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ']') {
      if (isArray) {
        if (trimmed[i + 1] !== ']') return null;
        const rest = trimmed.slice(i + 2).trim();
        if (rest && !rest.startsWith('#')) return null;
        const rawName = trimmed.slice(2, i).trim();
        return { kind: 'array', name: rawName, segments: parseTomlDottedHeader(rawName) };
      }
      const rest = trimmed.slice(i + 1).trim();
      if (rest && !rest.startsWith('#')) return null;
      const rawName = trimmed.slice(1, i).trim();
      return { kind: 'table', name: rawName, segments: parseTomlDottedHeader(rawName) };
    }
  }
  return null;
}

function scanTomlMultilineState(line, initialQuote) {
  let inMultiline = initialQuote;
  let i = 0;

  while (i < line.length) {
    if (inMultiline) {
      if (inMultiline === '"""' && line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith(inMultiline, i)) {
        inMultiline = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }

    const ch = line[i];
    if (ch === '#') break;
    if (line.startsWith('"""', i)) {
      inMultiline = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      inMultiline = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < line.length) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < line.length && line[i] !== "'") i += 1;
      if (line[i] === "'") i += 1;
      continue;
    }
    i += 1;
  }

  return inMultiline;
}

function tomlSections(text, serverName) {
  const lines = text.split(/(?<=\n)/);
  const ranges = [];
  let start = -1;
  let offset = 0;
  let multilineQuote = null;

  for (const line of lines) {
    if (multilineQuote) {
      multilineQuote = scanTomlMultilineState(line, multilineQuote);
      offset += line.length;
      continue;
    }

    const section = parseTomlSectionHeader(line);
    if (section) {
      const owned =
        section.kind === 'table' &&
        Array.isArray(section.segments) &&
        section.segments.length >= 2 &&
        section.segments[0] === 'mcp_servers' &&
        section.segments[1] === serverName;

      if (start >= 0 && !owned) {
        ranges.push([start, offset]);
        start = -1;
      }
      if (owned && start < 0) start = offset;
    } else {
      multilineQuote = scanTomlMultilineState(line, null);
    }
    offset += line.length;
  }

  if (start >= 0) ranges.push([start, text.length]);
  return ranges;
}

function getTomlSection(text, serverName) {
  return tomlSections(text, serverName)
    .map(([start, end]) => text.slice(start, end))
    .join('');
}

function normalizeTomlSection(section) {
  const body = String(section || '').replace(/\r\n/g, '\n').trimEnd();
  return body ? body + '\n' : '';
}

function replaceTomlSection(text, serverName, entry) {
  const ranges = tomlSections(text, serverName);
  if (ranges.length === 0 && !entry) return text;
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  let out = text;
  for (const [start, end] of ranges.reverse()) {
    const before = out.slice(0, start).replace(/[ \t]*(?:\r?\n)+$/, '');
    const after = out.slice(end).replace(/^(?:[ \t]*\r?\n)+/, '');
    out = before && after ? `${before}${eol}${eol}${after}` : `${before}${after}`;
  }

  if (entry) {
    const body = normalizeTomlSection(entry).trimEnd().replace(/\n/g, eol);
    out = out.trimEnd() + (out.trim() ? eol + eol : '') + body + eol;
  } else if (out) {
    out = out.trimEnd() + eol;
  }
  return out;
}

function parseTrackedJson(text, filename) {
  if (!text.trim()) {
    throw new Error(`Tracked MCP client configuration file is missing or empty: ${filename}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Tracked MCP client configuration file contains invalid JSON: ${filename}`);
  }
  if (!data || Array.isArray(data) || typeof data !== 'object') {
    throw new Error('Incompatible MCP configuration structure.');
  }
  return data;
}

function formatTomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function formatTomlEntry(serverName, definition) {
  const safeName = assertSafeKey(serverName, 'serverName');
  const key = formatTomlKey(safeName);
  const lines = [
    `[mcp_servers.${key}]`,
    `command = ${JSON.stringify(definition.command)}`,
    `args = ${JSON.stringify(definition.args || [])}`
  ];
  if (definition.env && typeof definition.env === 'object') {
    const envEntries = Object.entries(definition.env).filter(
      ([k, v]) => !UNSAFE_KEYS.has(k) && v !== undefined && v !== null
    );
    if (envEntries.length > 0) {
      lines.push('', `[mcp_servers.${key}.env]`);
      for (const [k, v] of envEntries) {
        lines.push(`${formatTomlKey(assertSafeKey(k, 'env key'))} = ${JSON.stringify(String(v))}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

function normalizeStatePath(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function makeRecordKey(clientId, configPath, serverName) {
  return JSON.stringify([clientId, normalizeStatePath(configPath), serverName]);
}

function collectTrackedRecords(saved) {
  const records = [];
  if (!saved || typeof saved !== 'object') return records;
  for (const [key, value] of Object.entries(saved)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    if (typeof value.path !== 'string' || typeof value.serverName !== 'string') continue;
    const clientId = typeof value.clientId === 'string' && value.clientId ? value.clientId : key;
    records.push({ key, clientId, record: value });
  }
  return records;
}

function resolveTrackedRecord(saved, { clientId, serverName, configFile, allowSingleFallback = false }) {
  const all = collectTrackedRecords(saved).filter((entry) => entry.clientId === clientId);
  const normConfig = configFile ? normalizeStatePath(configFile) : null;
  const byPath = normConfig ? all.filter((entry) => normalizeStatePath(entry.record.path) === normConfig) : all;

  if (serverName !== undefined) {
    const targetServer = assertSafeKey(serverName, 'serverName');
    const exact = byPath.filter((entry) => entry.record.serverName === targetServer);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) {
      throw new Error(`Multiple tracked installations found for "${clientId}" (${targetServer}). Specify --config-file.`);
    }
    return null;
  }

  if (allowSingleFallback) {
    if (byPath.length === 1) return byPath[0];
    if (byPath.length > 1) {
      const names = [...new Set(byPath.map((e) => e.record.serverName))].join(', ');
      throw new Error(
        `Multiple tracked installations found for client "${clientId}" (${names}). Specify --name or --config-file.`
      );
    }
    return null;
  }

  return null;
}

function createMemoryStore() {
  let state = {};
  return {
    get: () => state,
    set: (next) => {
      state = next && typeof next === 'object' && !Array.isArray(next) ? next : {};
    }
  };
}

function createFileStateStore(filePath) {
  if (!filePath || !path.isAbsolute(String(filePath))) {
    throw new Error('An absolute path is required for createFileStateStore.');
  }
  return {
    get() {
      const text = readConfigSafe(filePath);
      if (!text.trim()) return {};
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(`State store file contains invalid JSON: ${filePath}`);
      }
      if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
        throw new Error(`State store root must be a JSON object: ${filePath}`);
      }
      const safe = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (!UNSAFE_KEYS.has(k)) {
          setOwnProperty(safe, k, v);
        }
      }
      return safe;
    },
    set(next) {
      const payload = next && typeof next === 'object' && !Array.isArray(next) ? next : {};
      const serialized = JSON.stringify(payload, null, 2) + '\n';
      if (Buffer.byteLength(serialized, 'utf8') > MAX_CONFIG_BYTES) {
        throw new Error('State store payload exceeds 2 MiB limit.');
      }
      atomicWrite(filePath, serialized);
    }
  };
}

class ClientInstaller {
  constructor(options) {
    if (!options || typeof options !== 'object') {
      throw new Error('ClientInstaller options object is required.');
    }
    const { serverName, definition, stateStore = createMemoryStore(), clients = knownClients() } = options;
    this.serverName = assertSafeKey(serverName, 'serverName');
    validateDefinition(definition);
    this.definition = definition;
    this.stateStore = stateStore;
    this.clients = clients;
  }

  status(target) {
    const clients = target ? [this.locate(target)] : this.clients;
    const scopedPath = target ? normalizeStatePath(clients[0].path) : null;
    const saved = this.stateStore.get() || {};
    const tracked = collectTrackedRecords(saved);
    return clients.map((client) => {
      const matches = tracked.filter((entry) =>
        entry.clientId === client.id &&
        (scopedPath === null || normalizeStatePath(entry.record.path) === scopedPath)
      );
      const primary = matches[0]?.record;
      return {
        id: client.id,
        name: client.name,
        format: client.format,
        rootKey: client.format === 'json' ? client.rootKey || 'mcpServers' : undefined,
        path: client.path || '',
        requiresFile: !!client.requiresFile,
        exists: !!client.path && fs.existsSync(client.path),
        installed: matches.length > 0,
        installedPath: primary?.path || '',
        installedServers: matches.map((m) => ({ serverName: m.record.serverName, path: m.record.path }))
      };
    });
  }

  locate(input) {
    if (!input || typeof input !== 'object') {
      throw new Error('Client options object with clientId is required.');
    }
    const { clientId, configFile, rootKey } = input;
    const client = this.clients.find((c) => c.id === clientId);
    if (!client) throw new Error(`Unsupported MCP client: ${clientId}`);
    const target = configFile || client.path;
    if (!target || !path.isAbsolute(target)) {
      throw new Error('An absolute path to the client configuration file is required.');
    }
    const resolvedRootKey =
      client.format === 'json' ? assertSafeKey(rootKey || client.rootKey || 'mcpServers', 'rootKey') : undefined;
    return { ...client, path: target, ...(resolvedRootKey ? { rootKey: resolvedRootKey } : {}) };
  }

  async install(input) {
    const client = this.locate(input);
    const text = readConfigSafe(client.path);
    const serverName = input.serverName !== undefined ? assertSafeKey(input.serverName, 'serverName') : this.serverName;
    const definition = input.definition !== undefined ? input.definition : this.definition;
    validateDefinition(definition);
    const saved = this.stateStore.get() || {};
    const matched = resolveTrackedRecord(saved, {
      clientId: client.id,
      serverName,
      configFile: client.path,
      allowSingleFallback: false
    });
    const prior = matched?.record;

    let next;
    let previous;
    let installed;

    if (client.format === 'toml') {
      previous = getTomlSection(text, serverName);
      installed = formatTomlEntry(serverName, definition);
      if (prior && hashValue(normalizeTomlSection(previous)) !== prior.installedHash) {
        throw new Error('Existing MCP entry was modified outside this installer. Review it before reinstalling.');
      }
      next = replaceTomlSection(text, serverName, installed);
    } else {
      let data;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        throw new Error('Target client configuration file contains invalid JSON.');
      }
      const rootKey = client.rootKey || 'mcpServers';
      const existingRoot = data && typeof data === 'object' && !Array.isArray(data) && Object.hasOwn(data, rootKey)
        ? data[rootKey]
        : undefined;
      if (
        !data ||
        Array.isArray(data) ||
        typeof data !== 'object' ||
        (existingRoot !== undefined && (!existingRoot || Array.isArray(existingRoot) || typeof existingRoot !== 'object'))
      ) {
        throw new Error('Incompatible MCP configuration structure.');
      }
      previous = existingRoot && Object.hasOwn(existingRoot, serverName) ? existingRoot[serverName] : undefined;
      installed = definition;
      if (prior && hashValue(previous) !== prior.installedHash) {
        throw new Error('Existing MCP entry was modified outside this installer. Review it before reinstalling.');
      }
      const nextContainer = {};
      if (existingRoot) {
        for (const [k, v] of Object.entries(existingRoot)) {
          if (!UNSAFE_KEYS.has(k)) {
            setOwnProperty(nextContainer, k, v);
          }
        }
      }
      setOwnProperty(nextContainer, serverName, definition);
      setOwnProperty(data, rootKey, nextContainer);
      next = JSON.stringify(data, null, 2) + '\n';
    }

    const record = {
      clientId: client.id,
      serverName,
      path: client.path,
      format: client.format,
      ...(client.format === 'json' ? { rootKey: client.rootKey || 'mcpServers' } : {}),
      installedHash: hashValue(installed),
      previous: prior ? prior.previous : previous,
      installedAt: new Date().toISOString()
    };

    const nextSaved = { ...saved };
    if (matched && matched.key !== makeRecordKey(client.id, client.path, serverName)) {
      delete nextSaved[matched.key];
    }
    setOwnProperty(nextSaved, makeRecordKey(client.id, client.path, serverName), record);
    this.stateStore.set(nextSaved);
    try {
      atomicWrite(client.path, next);
    } catch (error) {
      this.stateStore.set(saved);
      throw error;
    }

    return { installed: true, clientId: client.id, path: client.path, serverName, restartRequired: true };
  }

  verify(input) {
    if (!input || typeof input !== 'object' || !input.clientId) {
      throw new Error('Client options object with clientId is required.');
    }
    const { clientId, configFile, serverName: inputServerName } = input;
    const client = this.clients.find((c) => c.id === clientId);
    if (!client) throw new Error(`Unsupported MCP client: ${clientId}`);

    const saved = this.stateStore.get() || {};
    const targetServer = inputServerName !== undefined ? assertSafeKey(inputServerName, 'serverName') : this.serverName;
    const matched = resolveTrackedRecord(saved, {
      clientId,
      serverName: inputServerName !== undefined ? targetServer : input._allowAnyServer ? undefined : targetServer,
      configFile,
      allowSingleFallback: !!input._allowAnyServer
    });

    if (!matched) {
      const targetPath = configFile || client.path || '';
      return {
        clientId,
        tracked: false,
        installed: false,
        drifted: false,
        exists: !!targetPath && fs.existsSync(targetPath),
        path: targetPath,
        serverName: targetServer
      };
    }

    const record = matched.record;
    const serverName = record.serverName;
    const exists = fs.existsSync(record.path);
    try {
      const text = readConfigSafe(record.path);
      let currentHash;
      if (record.format === 'toml') {
        currentHash = hashValue(normalizeTomlSection(getTomlSection(text, serverName)));
      } else {
        const data = parseTrackedJson(text, record.path);
        const rootKey = record.rootKey || 'mcpServers';
        const container = Object.hasOwn(data, rootKey) ? data[rootKey] : undefined;
        if (!container || Array.isArray(container) || typeof container !== 'object') {
          throw new Error('Incompatible MCP configuration structure.');
        }
        const current = Object.hasOwn(container, serverName) ? container[serverName] : undefined;
        currentHash = hashValue(current);
      }
      return {
        clientId,
        tracked: true,
        installed: true,
        drifted: currentHash !== record.installedHash,
        exists,
        path: record.path,
        serverName
      };
    } catch (error) {
      return {
        clientId,
        tracked: true,
        installed: true,
        drifted: true,
        exists,
        path: record.path,
        serverName,
        error: error.message
      };
    }
  }

  async remove(input) {
    if (!input || typeof input !== 'object' || !input.clientId) {
      throw new Error('Client options object with clientId is required.');
    }
    const { clientId, configFile, serverName: inputServerName } = input;
    const client = this.clients.find((c) => c.id === clientId);
    if (!client) throw new Error(`Unsupported MCP client: ${clientId}`);

    const saved = this.stateStore.get() || {};
    const targetServer = inputServerName !== undefined ? assertSafeKey(inputServerName, 'serverName') : this.serverName;
    const matched = resolveTrackedRecord(saved, {
      clientId,
      serverName: inputServerName !== undefined ? targetServer : input._allowAnyServer ? undefined : targetServer,
      configFile,
      allowSingleFallback: !!input._allowAnyServer
    });

    if (!matched) {
      const qualifier = inputServerName !== undefined ? ` and server "${targetServer}"` : '';
      throw new Error(`No tracked installation found for client: ${clientId}${qualifier}`);
    }

    const record = matched.record;
    const serverName = assertSafeKey(record.serverName, 'serverName');
    const text = readConfigSafe(record.path);
    let next;

    if (record.format === 'toml') {
      const current = getTomlSection(text, serverName);
      if (hashValue(normalizeTomlSection(current)) !== record.installedHash) {
        throw new Error('MCP entry was modified manually; removal aborted to preserve user edits.');
      }
      next = replaceTomlSection(text, serverName, record.previous || '');
    } else {
      const data = parseTrackedJson(text, record.path);
      const rootKey = assertSafeKey(record.rootKey || 'mcpServers', 'rootKey');
      const container = Object.hasOwn(data, rootKey) ? data[rootKey] : undefined;
      if (!container || Array.isArray(container) || typeof container !== 'object') {
        throw new Error('Incompatible MCP configuration structure.');
      }
      const current = Object.hasOwn(container, serverName) ? container[serverName] : undefined;
      if (hashValue(current) !== record.installedHash) {
        throw new Error('MCP entry was modified manually; removal aborted to preserve user edits.');
      }
      if (record.previous === undefined) {
        delete container[serverName];
      } else {
        setOwnProperty(container, serverName, record.previous);
      }
      next = JSON.stringify(data, null, 2) + '\n';
    }

    atomicWrite(record.path, next);
    const remaining = { ...saved };
    delete remaining[matched.key];
    this.stateStore.set(remaining);

    return { removed: true, clientId, path: record.path, serverName, restartRequired: true };
  }
}

module.exports = {
  ClientInstaller,
  knownClients,
  createFileStateStore,
  hashValue,
  atomicWrite,
  readConfigSafe,
  tomlSections,
  getTomlSection,
  replaceTomlSection,
  normalizeTomlSection,
  assertSafeKey
};
