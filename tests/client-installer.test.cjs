'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  ClientInstaller,
  knownClients,
  hashValue,
  atomicWrite,
  readConfigSafe,
  tomlSections,
  getTomlSection,
  replaceTomlSection,
  normalizeTomlSection
} = require('../index.cjs');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-client-installer-test-'));
}

test('knownClients resolves platform-specific paths', () => {
  const win = knownClients('C:\\Users\\alice', 'C:\\Users\\alice\\AppData\\Roaming', 'win32');
  const mac = knownClients('/Users/alice', '/Users/alice/.config', 'darwin');

  const winDesktop = win.find((c) => c.id === 'claude-desktop');
  const macDesktop = mac.find((c) => c.id === 'claude-desktop');

  assert.ok(winDesktop.path.endsWith(path.join('Claude', 'claude_desktop_config.json')));
  assert.ok(macDesktop.path.includes(path.join('Library', 'Application Support', 'Claude')));
  assert.equal(win.find((c) => c.id === 'custom').requiresFile, true);
});

test('hashValue is deterministic and handles undefined', () => {
  assert.equal(hashValue(undefined), hashValue(null));
  assert.equal(hashValue({ a: 1, b: 2 }), hashValue({ a: 1, b: 2 }));
  assert.notEqual(hashValue({ a: 1 }), hashValue({ a: 2 }));
});

test('ClientInstaller validates required constructor fields', () => {
  assert.throws(() => new ClientInstaller({ serverName: '', definition: { command: 'node' } }), /serverName/);
  assert.throws(() => new ClientInstaller({ serverName: 'demo', definition: {} }), /definition\.command/);
});

test('JSON install preserves existing servers, detects drift, and restores prior entry on remove', async () => {
  const dir = makeTempDir();
  try {
    const configFile = path.join(dir, 'claude.json');
    fs.writeFileSync(
      configFile,
      JSON.stringify(
        {
          theme: 'dark',
          mcpServers: {
            existing: { command: 'npx', args: ['-y', 'other'] },
            demo: { command: 'node', args: ['old.js'] }
          }
        },
        null,
        2
      )
    );

    const installer = new ClientInstaller({
      serverName: 'demo',
      definition: { command: 'node', args: ['new.js'], env: { FOO: 'bar' } }
    });

    const res = await installer.install({ clientId: 'custom', configFile });
    assert.equal(res.installed, true);
    assert.equal(res.path, configFile);

    const afterInstall = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal(afterInstall.theme, 'dark');
    assert.deepEqual(afterInstall.mcpServers.existing, { command: 'npx', args: ['-y', 'other'] });
    assert.deepEqual(afterInstall.mcpServers.demo, {
      command: 'node',
      args: ['new.js'],
      env: { FOO: 'bar' }
    });

    // Simulate manual edit -> drift must block both reinstall and remove
    afterInstall.mcpServers.demo.args.push('--custom');
    fs.writeFileSync(configFile, JSON.stringify(afterInstall, null, 2));

    await assert.rejects(() => installer.install({ clientId: 'custom', configFile }), /modified outside/);
    await assert.rejects(() => installer.remove({ clientId: 'custom' }), /modified manually/);

    // Restore unmodified entry and test clean rollback to previous definition
    afterInstall.mcpServers.demo.args.pop();
    fs.writeFileSync(configFile, JSON.stringify(afterInstall, null, 2));

    const removed = await installer.remove({ clientId: 'custom' });
    assert.equal(removed.removed, true);

    const afterRemove = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.deepEqual(afterRemove.mcpServers.demo, { command: 'node', args: ['old.js'] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('JSON install & remove deletes newly added entry when no prior entry existed', async () => {
  const dir = makeTempDir();
  try {
    const configFile = path.join(dir, 'nested', 'cursor.json');
    const installer = new ClientInstaller({
      serverName: 'fresh-mcp',
      definition: { command: 'node', args: ['server.cjs'] },
      clients: [{ id: 'cursor', name: 'Cursor', format: 'json', path: configFile }]
    });

    assert.equal(installer.status()[0].exists, false);
    await installer.install({ clientId: 'cursor' });
    assert.equal(installer.status()[0].installed, true);
    assert.equal(installer.status()[0].exists, true);

    await installer.remove({ clientId: 'cursor' });
    const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal('fresh-mcp' in parsed.mcpServers, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TOML install preserves unrelated sections, detects drift, and removes cleanly', async () => {
  const dir = makeTempDir();
  try {
    const tomlFile = path.join(dir, 'config.toml');
    fs.writeFileSync(
      tomlFile,
      [
        'model = "gpt-5"',
        '',
        '[mcp_servers.other]',
        'command = "python"',
        'args = ["-m", "other"]',
        ''
      ].join('\n')
    );

    const installer = new ClientInstaller({
      serverName: 'lume-mcp',
      definition: { command: 'node', args: ['mcp.cjs'], env: { LUME_HOME: '/tmp/lume' } },
      clients: [{ id: 'codex', name: 'Codex', format: 'toml', path: tomlFile }]
    });

    await installer.install({ clientId: 'codex' });
    const text = fs.readFileSync(tomlFile, 'utf8');
    assert.match(text, /\[mcp_servers\.other\]/);
    assert.match(text, /\[mcp_servers\.lume-mcp\]/);
    assert.match(text, /\[mcp_servers\.lume-mcp\.env\]/);
    assert.equal(tomlSections(text, 'lume-mcp').length, 1);
    assert.ok(getTomlSection(text, 'lume-mcp').includes('LUME_HOME'));

    // Manual edit triggers drift protection
    atomicWrite(tomlFile, text + '# manual edit\n');
    // Comment at end of section changes raw section text hash
    await assert.rejects(() => installer.remove({ clientId: 'codex' }), /modified manually/);

    // Replace with clean section and verify removal leaves [mcp_servers.other] intact
    atomicWrite(tomlFile, text);
    await installer.remove({ clientId: 'codex' });
    const finalToml = fs.readFileSync(tomlFile, 'utf8');
    assert.match(finalToml, /\[mcp_servers\.other\]/);
    assert.equal(getTomlSection(finalToml, 'lume-mcp'), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readConfigSafe rejects oversized files and non-file targets', () => {
  const dir = makeTempDir();
  try {
    assert.equal(readConfigSafe(path.join(dir, 'missing.json')), '');
    assert.throws(() => readConfigSafe(dir), /Invalid or oversized/);

    const bigFile = path.join(dir, 'big.json');
    fs.writeFileSync(bigFile, Buffer.alloc(2 * 1024 * 1024 + 1, ' '));
    assert.throws(() => readConfigSafe(bigFile), /Invalid or oversized/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTomlInstaller(tomlFile) {
  return new ClientInstaller({
    serverName: 'demo',
    definition: { command: 'node', args: ['server.cjs'] },
    clients: [{ id: 'codex', name: 'Codex', format: 'toml', path: tomlFile }]
  });
}

test('TOML remove succeeds after a new section is appended below the tracked entry', async () => {
  const dir = makeTempDir();
  try {
    const tomlFile = path.join(dir, 'config.toml');
    fs.writeFileSync(tomlFile, 'model = "gpt-5"\n');
    const installer = makeTomlInstaller(tomlFile);
    await installer.install({ clientId: 'codex' });

    // Codex (or the user) appends a profile after our entry: not a drift of our section.
    fs.appendFileSync(tomlFile, '\n[profiles.fast]\nmodel = "gpt-5-mini"\n');

    await installer.install({ clientId: 'codex' });
    await installer.remove({ clientId: 'codex' });
    const finalToml = fs.readFileSync(tomlFile, 'utf8');
    assert.equal(getTomlSection(finalToml, 'demo'), '');
    assert.match(finalToml, /\[profiles\.fast\]\nmodel = "gpt-5-mini"/);
    assert.match(finalToml, /^model = "gpt-5"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TOML drift check ignores CRLF conversion and preserves CRLF line endings', async () => {
  const dir = makeTempDir();
  try {
    const tomlFile = path.join(dir, 'config.toml');
    fs.writeFileSync(tomlFile, 'model = "gpt-5"\r\n\r\n[mcp_servers.other]\r\ncommand = "python"\r\n');
    const installer = makeTomlInstaller(tomlFile);
    await installer.install({ clientId: 'codex' });

    const installed = fs.readFileSync(tomlFile, 'utf8');
    assert.equal(/(^|[^\r])\n/.test(installed), false, 'installer must not mix LF into a CRLF file');

    // A Windows editor rewriting the same content must not count as a manual edit.
    fs.writeFileSync(tomlFile, installed.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'));
    await installer.remove({ clientId: 'codex' });
    const finalToml = fs.readFileSync(tomlFile, 'utf8');
    assert.equal(getTomlSection(finalToml, 'demo'), '');
    assert.match(finalToml, /\[mcp_servers\.other\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TOML drift protection still blocks real edits inside the tracked section', async () => {
  const dir = makeTempDir();
  try {
    const tomlFile = path.join(dir, 'config.toml');
    const installer = makeTomlInstaller(tomlFile);
    await installer.install({ clientId: 'codex' });
    const text = fs.readFileSync(tomlFile, 'utf8');
    fs.writeFileSync(tomlFile, text.replace('server.cjs', 'server.cjs", "--debug'));
    await assert.rejects(() => installer.remove({ clientId: 'codex' }), /modified manually/);
    await assert.rejects(() => installer.install({ clientId: 'codex' }), /modified outside/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tomlSections recognizes headers with whitespace inside brackets', () => {
  const sample = '[ mcp_servers.demo ]\ncommand = "node"\n\n[mcp_servers.keep]\ncommand = "echo"\n';
  assert.equal(tomlSections(sample, 'demo').length, 1);
  const updated = replaceTomlSection(sample, 'demo', '');
  assert.equal(getTomlSection(updated, 'demo'), '');
  assert.match(updated, /\[mcp_servers\.keep\]/);
});

test('normalizeTomlSection keeps hashes from earlier versions valid', () => {
  const entry = '[mcp_servers.demo]\ncommand = "node"\nargs = []\n';
  assert.equal(normalizeTomlSection(entry), entry);
  assert.equal(normalizeTomlSection(entry.replace(/\n/g, '\r\n') + '\r\n\r\n'), entry);
  assert.equal(normalizeTomlSection(''), '');
});

test('JSON remove reports a clear error when the tracked file is missing or invalid', async () => {
  const dir = makeTempDir();
  try {
    const configFile = path.join(dir, 'cursor.json');
    const installer = new ClientInstaller({
      serverName: 'demo',
      definition: { command: 'node' },
      clients: [{ id: 'cursor', name: 'Cursor', format: 'json', path: configFile }]
    });
    await installer.install({ clientId: 'cursor' });

    fs.unlinkSync(configFile);
    await assert.rejects(() => installer.remove({ clientId: 'cursor' }), /missing or empty/);

    fs.writeFileSync(configFile, '{ not json');
    await assert.rejects(() => installer.remove({ clientId: 'cursor' }), /invalid JSON/);
    assert.equal(installer.status()[0].installed, true, 'tracking state is kept after a failed remove');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replaceTomlSection removes quoted section names safely', () => {
  const sample = '[mcp_servers."my.server"]\ncommand = "node"\n\n[mcp_servers.keep]\ncommand = "echo"\n';
  const updated = replaceTomlSection(sample, 'my.server', '');
  assert.equal(getTomlSection(updated, 'my.server'), '');
  assert.match(updated, /\[mcp_servers\.keep\]/);
});
