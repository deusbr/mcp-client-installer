'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const {
  ClientInstaller,
  knownClients,
  createFileStateStore,
  hashValue,
  atomicWrite,
  readConfigSafe,
  tomlSections,
  getTomlSection,
  replaceTomlSection,
  normalizeTomlSection
} = require('../index.cjs');

const CLI_PATH = path.resolve(__dirname, '../bin/mcp-client-installer.cjs');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-client-installer-test-'));
}

test('knownClients resolves platform-specific paths across 7 clients and custom', () => {
  const win = knownClients('C:\\Users\\alice', 'C:\\Users\\alice\\AppData\\Roaming', 'win32');
  const mac = knownClients('/Users/alice', null, 'darwin');
  const linux = knownClients('/home/alice', null, 'linux');

  const winDesktop = win.find((c) => c.id === 'claude-desktop');
  const macDesktop = mac.find((c) => c.id === 'claude-desktop');
  const winVscode = win.find((c) => c.id === 'vscode');
  const macVscode = mac.find((c) => c.id === 'vscode');
  const linuxVscode = linux.find((c) => c.id === 'vscode');

  assert.ok(winDesktop.path.endsWith(path.join('Claude', 'claude_desktop_config.json')));
  assert.ok(macDesktop.path.includes(path.join('Library', 'Application Support', 'Claude')));
  assert.equal(winVscode.rootKey, 'servers');
  assert.ok(winVscode.path.endsWith(path.join('Code', 'User', 'mcp.json')));
  assert.ok(macVscode.path.includes(path.join('Library', 'Application Support', 'Code', 'User', 'mcp.json')));
  assert.ok(linuxVscode.path.endsWith(path.join('.config', 'Code', 'User', 'mcp.json')));
  assert.ok(linux.find((c) => c.id === 'gemini-cli').path.endsWith(path.join('.gemini', 'settings.json')));
  assert.ok(linux.find((c) => c.id === 'antigravity').path.endsWith(path.join('.gemini', 'antigravity', 'mcp_config.json')));
  assert.equal(win.find((c) => c.id === 'custom').requiresFile, true);
});

test('hashValue is deterministic and handles undefined', () => {
  assert.equal(hashValue(undefined), hashValue(null));
  assert.equal(hashValue({ a: 1, b: 2 }), hashValue({ a: 1, b: 2 }));
  assert.notEqual(hashValue({ a: 1 }), hashValue({ a: 2 }));
});

test('ClientInstaller validates required constructor fields and unsafe keys', () => {
  assert.throws(() => new ClientInstaller({ serverName: '', definition: { command: 'node' } }), /serverName/);
  assert.throws(() => new ClientInstaller({ serverName: '__proto__', definition: { command: 'node' } }), /Invalid or unsafe/);
  assert.throws(() => new ClientInstaller({ serverName: 'constructor', definition: { command: 'node' } }), /Invalid or unsafe/);
  assert.throws(() => new ClientInstaller({ serverName: 'demo', definition: {} }), /definition\.command/);
  assert.throws(() => new ClientInstaller({ serverName: 'demo', definition: { command: '   ' } }), /definition\.command/);
  assert.throws(() => new ClientInstaller({ serverName: 'demo', definition: { command: 'node', args: [123] } }), /definition\.args/);
  assert.throws(
    () => new ClientInstaller({ serverName: 'demo', definition: { command: 'node', env: JSON.parse('{"__proto__":"bad"}') } }),
    /Invalid or unsafe/
  );
  assert.throws(
    () => new ClientInstaller({ serverName: 'demo', definition: { command: 'node', env: { constructor: 'bad' } } }),
    /Invalid or unsafe/
  );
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
    assert.equal(installer.verify({ clientId: 'custom' }).drifted, false);

    // Simulate manual edit -> drift must block both reinstall and remove
    afterInstall.mcpServers.demo.args.push('--custom');
    fs.writeFileSync(configFile, JSON.stringify(afterInstall, null, 2));

    assert.equal(installer.verify({ clientId: 'custom' }).drifted, true);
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

test('VS Code install uses servers rootKey, detects drift, and removes cleanly', async () => {
  const dir = makeTempDir();
  try {
    const vscodeFile = path.join(dir, 'Code', 'User', 'mcp.json');
    fs.mkdirSync(path.dirname(vscodeFile), { recursive: true });
    fs.writeFileSync(
      vscodeFile,
      JSON.stringify({ servers: { existing: { type: 'stdio', command: 'python' } }, inputs: [] }, null, 2)
    );

    const installer = new ClientInstaller({
      serverName: 'my-mcp',
      definition: { type: 'stdio', command: 'node', args: ['server.cjs'] },
      clients: [{ id: 'vscode', name: 'VS Code', format: 'json', rootKey: 'servers', path: vscodeFile }]
    });

    await installer.install({ clientId: 'vscode' });
    const afterInstall = JSON.parse(fs.readFileSync(vscodeFile, 'utf8'));
    assert.deepEqual(afterInstall.inputs, []);
    assert.deepEqual(afterInstall.servers.existing, { type: 'stdio', command: 'python' });
    assert.deepEqual(afterInstall.servers['my-mcp'], { type: 'stdio', command: 'node', args: ['server.cjs'] });
    assert.equal('mcpServers' in afterInstall, false);
    assert.equal(installer.verify({ clientId: 'vscode' }).drifted, false);

    await installer.remove({ clientId: 'vscode' });
    const afterRemove = JSON.parse(fs.readFileSync(vscodeFile, 'utf8'));
    assert.equal('my-mcp' in afterRemove.servers, false);
    assert.deepEqual(afterRemove.servers.existing, { type: 'stdio', command: 'python' });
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
    assert.equal(installer.verify({ clientId: 'cursor' }).tracked, false);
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

test('JSON install rejects array mcpServers and unsafe serverName overrides', async () => {
  const dir = makeTempDir();
  try {
    const configFile = path.join(dir, 'bad.json');
    fs.writeFileSync(configFile, JSON.stringify({ mcpServers: [] }));
    const installer = new ClientInstaller({
      serverName: 'demo',
      definition: { command: 'node', args: ['server.cjs'] }
    });
    await assert.rejects(() => installer.install({ clientId: 'custom', configFile }), /Incompatible/);
    await assert.rejects(
      () => installer.install({ clientId: 'custom', configFile, serverName: '__proto__' }),
      /Invalid or unsafe/
    );
    await assert.rejects(
      () => installer.install({ clientId: 'custom', configFile, rootKey: 'constructor' }),
      /Invalid or unsafe/
    );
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
      definition: { command: 'node', args: ['mcp.cjs'], env: { LUME_HOME: '/tmp/lume', 'API.KEY': 'abc' } },
      clients: [{ id: 'codex', name: 'Codex', format: 'toml', path: tomlFile }]
    });

    await installer.install({ clientId: 'codex' });
    const text = fs.readFileSync(tomlFile, 'utf8');
    assert.match(text, /\[mcp_servers\.other\]/);
    assert.match(text, /\[mcp_servers\.lume-mcp\]/);
    assert.match(text, /\[mcp_servers\.lume-mcp\.env\]/);
    assert.match(text, /"API\.KEY" = "abc"/);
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
    assert.doesNotMatch(finalToml, /\n{3,}/);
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

test('tomlSections recognizes headers with whitespace, inline comments, and ignores multiline strings', () => {
  const sample = [
    '[ mcp_servers.demo ] # inline comment',
    'command = "node"',
    'note = """',
    '[other.table]',
    '"""',
    'extra = "ok"',
    '',
    '[mcp_servers.keep]',
    'command = "echo"',
    ''
  ].join('\n');
  assert.equal(tomlSections(sample, 'demo').length, 1);
  assert.ok(getTomlSection(sample, 'demo').includes('extra = "ok"'));
  const updated = replaceTomlSection(sample, 'demo', '');
  assert.equal(getTomlSection(updated, 'demo'), '');
  assert.match(updated, /\[mcp_servers\.keep\]/);
  assert.equal(replaceTomlSection('model = "gpt-5"', 'missing', ''), 'model = "gpt-5"');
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
    assert.equal(installer.verify({ clientId: 'cursor' }).drifted, true);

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

test('createFileStateStore persists install tracking across instances and rejects invalid roots', async () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'state', 'tracker.json');
    const configFile = path.join(dir, 'cursor.json');
    const storeA = createFileStateStore(stateFile);
    const installerA = new ClientInstaller({
      serverName: 'persisted-mcp',
      definition: { command: 'node', args: ['srv.cjs'] },
      stateStore: storeA,
      clients: [{ id: 'cursor', name: 'Cursor', format: 'json', path: configFile }]
    });

    await installerA.install({ clientId: 'cursor' });

    const installerB = new ClientInstaller({
      serverName: 'persisted-mcp',
      definition: { command: 'node', args: ['srv.cjs'] },
      stateStore: createFileStateStore(stateFile),
      clients: [{ id: 'cursor', name: 'Cursor', format: 'json', path: configFile }]
    });
    assert.equal(installerB.status()[0].installed, true);
    assert.equal(installerB.verify({ clientId: 'cursor' }).drifted, false);

    await installerB.remove({ clientId: 'cursor' });
    assert.equal(installerB.status()[0].installed, false);

    const badState = path.join(dir, 'bad-state.json');
    fs.writeFileSync(badState, '[]');
    assert.throws(() => createFileStateStore(badState).get(), /JSON object/);
    assert.throws(() => createFileStateStore('relative.json'), /absolute path/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI handles status, install, verify, remove, and error exit codes', () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'cli-state.json');
    const configFile = path.join(dir, 'vscode-mcp.json');

    const versionOut = execFileSync(process.execPath, [CLI_PATH, '--version'], { encoding: 'utf8' }).trim();
    assert.match(versionOut, /^\d+\.\d+\.\d+$/);

    const statusOut = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'status', '--state-file', stateFile, '--json'], { encoding: 'utf8' })
    );
    assert.ok(statusOut.clients.some((c) => c.id === 'vscode' && c.rootKey === 'servers'));
    assert.equal(fs.existsSync(stateFile), false, 'status must not create stateFile on disk');

    const installOut = JSON.parse(
      execFileSync(
        process.execPath,
        [
          CLI_PATH,
          'install',
          '--client',
          'custom',
          '--config-file',
          configFile,
          '--root-key',
          'servers',
          '--name',
          'cli-srv',
          '--command',
          'npx',
          '--arg',
          '-y',
          '--arg',
          'demo-mcp',
          '--env',
          'API.KEY=secret-placeholder',
          '--state-file',
          stateFile,
          '--json'
        ],
        { encoding: 'utf8' }
      )
    );
    assert.equal(installOut.installed, true);
    const written = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.deepEqual(written.servers['cli-srv'], {
      command: 'npx',
      args: ['-y', 'demo-mcp'],
      env: { 'API.KEY': 'secret-placeholder' }
    });

    const verifyClean = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'verify', '--client', 'custom', '--state-file', stateFile, '--json'], {
        encoding: 'utf8'
      })
    );
    assert.equal(verifyClean.drifted, false);

    // Trigger drift and verify exit code 2
    written.servers['cli-srv'].args.push('--extra');
    fs.writeFileSync(configFile, JSON.stringify(written, null, 2));
    assert.throws(
      () =>
        execFileSync(process.execPath, [CLI_PATH, 'verify', '--client', 'custom', '--state-file', stateFile, '--json'], {
          encoding: 'utf8'
        }),
      (err) => err.status === 2
    );

    // Restore and remove
    written.servers['cli-srv'].args.pop();
    fs.writeFileSync(configFile, JSON.stringify(written, null, 2));
    const removeOut = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'remove', '--client', 'custom', '--state-file', stateFile, '--json'], {
        encoding: 'utf8'
      })
    );
    assert.equal(removeOut.removed, true);

    assert.throws(
      () => execFileSync(process.execPath, [CLI_PATH, 'install', '--client', 'codex'], { stdio: 'pipe' }),
      (err) => err.status === 1
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tomlSections preserves [[array]] tables, comments/single-quoted strings with triple quotes, and spaced dotted headers', () => {
  const withArray = '[mcp_servers.demo]\ncommand = "old"\n\n[[profiles]]\nname = "keep"\n';
  const r1 = replaceTomlSection(withArray, 'demo', '[mcp_servers.demo]\ncommand = "new"\n');
  assert.match(r1, /\[\[profiles\]\]/);
  assert.match(r1, /name = "keep"/);

  const withCommentTriple = '[mcp_servers.demo]\ncommand = "old"\n# use """ in docs\n\n[other]\nkeep = true\n';
  const r2 = replaceTomlSection(withCommentTriple, 'demo', '[mcp_servers.demo]\ncommand = "new"\n');
  assert.match(r2, /\[other\]/);
  assert.match(r2, /keep = true/);

  const withLiteralTriple = '[mcp_servers.demo]\ncommand = \'a"""b\'\n\n[other]\nkeep = true\n';
  const r3 = replaceTomlSection(withLiteralTriple, 'demo', '[mcp_servers.demo]\ncommand = "new"\n');
  assert.match(r3, /\[other\]/);
  assert.match(r3, /keep = true/);

  const commentBefore = '# use """ in docs\n[mcp_servers.demo]\ncommand = "old"\n';
  const r4 = replaceTomlSection(commentBefore, 'demo', '[mcp_servers.demo]\ncommand = "new"\n');
  assert.equal((r4.match(/^\[mcp_servers\.demo\]/gm) || []).length, 1);

  const spacedHeader = '[ mcp_servers . demo ]\ncommand = "old"\n\n[other]\nx = 1\n';
  const r5 = replaceTomlSection(spacedHeader, 'demo', '[mcp_servers.demo]\ncommand = "new"\n');
  assert.equal(tomlSections(r5, 'demo').length, 1);
  assert.match(r5, /\[other\]/);
});

test('CLI and ClientInstaller support multiple servers per client, multiple config files, strict --name, and compact secret-free state', async () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'state.json');
    const cfg1 = path.join(dir, 'c1.json');
    const cfg2 = path.join(dir, 'c2.json');
    fs.writeFileSync(
      cfg1,
      JSON.stringify({ mcpServers: { unrelated: { command: 'py', env: { API_KEY: 'DO_NOT_COPY' } } } })
    );

    execFileSync(process.execPath, [
      CLI_PATH, 'install', '--client', 'custom', '--config-file', cfg1,
      '--state-file', stateFile, '--name', 'alpha', '--command', 'node', '--arg', 'a.js'
    ]);
    execFileSync(process.execPath, [
      CLI_PATH, 'install', '--client', 'custom', '--config-file', cfg1,
      '--state-file', stateFile, '--name', 'beta', '--command', 'node', '--arg', 'b.js'
    ]);
    execFileSync(process.execPath, [
      CLI_PATH, 'install', '--client', 'custom', '--config-file', cfg2,
      '--state-file', stateFile, '--name', 'gamma', '--command', 'node', '--arg', 'c.js'
    ]);

    const rawState = fs.readFileSync(stateFile, 'utf8');
    assert.equal(rawState.includes('DO_NOT_COPY'), false);

    // Non-existent --name must fail and not remove alpha/beta
    assert.throws(
      () => execFileSync(process.execPath, [CLI_PATH, 'remove', '--client', 'custom', '--state-file', stateFile, '--name', 'missing'], { stdio: 'pipe' }),
      (err) => err.status === 1
    );
    const afterMissing = JSON.parse(fs.readFileSync(cfg1, 'utf8'));
    assert.ok(afterMissing.mcpServers.alpha && afterMissing.mcpServers.beta);

    // Ambiguous remove without --name or --config-file must fail cleanly
    assert.throws(
      () => execFileSync(process.execPath, [CLI_PATH, 'remove', '--client', 'custom', '--state-file', stateFile], { stdio: 'pipe' }),
      (err) => err.status === 1
    );

    // Removing alpha preserves beta, unrelated, and gamma in cfg2
    execFileSync(process.execPath, [
      CLI_PATH, 'remove', '--client', 'custom', '--config-file', cfg1, '--state-file', stateFile, '--name', 'alpha'
    ]);
    const cfg1After = JSON.parse(fs.readFileSync(cfg1, 'utf8'));
    assert.equal('alpha' in cfg1After.mcpServers, false);
    assert.ok(cfg1After.mcpServers.beta);
    assert.ok(cfg1After.mcpServers.unrelated);

    const verifyGamma = JSON.parse(
      execFileSync(process.execPath, [
        CLI_PATH, 'verify', '--client', 'custom', '--state-file', stateFile, '--name', 'gamma', '--json'
      ], { encoding: 'utf8' })
    );
    assert.equal(verifyGamma.drifted, false);
    assert.equal(verifyGamma.path, cfg2);

    // Unsafe --env __proto__=1 and unknown status --client must exit 1
    assert.throws(
      () => execFileSync(process.execPath, [
        CLI_PATH, 'install', '--client', 'custom', '--config-file', cfg2, '--state-file', stateFile, '--name', 'bad', '--command', 'node', '--env', '__proto__=1'
      ], { stdio: 'pipe' }),
      (err) => err.status === 1
    );
    assert.throws(
      () => execFileSync(process.execPath, [CLI_PATH, 'status', '--client', 'unknown-client', '--state-file', stateFile], { stdio: 'pipe' }),
      (err) => err.status === 1
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI status scopes tracked installations and existence to the selected config file', () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'state.json');
    const first = path.join(dir, 'first.json');
    const second = path.join(dir, 'second.json');
    const missing = path.join(dir, 'missing.json');
    for (const [configFile, name] of [[first, 'alpha'], [second, 'beta']]) {
      execFileSync(process.execPath, [
        CLI_PATH, 'install', '--client', 'custom', '--config-file', configFile,
        '--state-file', stateFile, '--name', name, '--command', 'node'
      ]);
    }

    const statusArgs = [CLI_PATH, 'status', '--client', 'custom', '--state-file', stateFile];
    const status = (args) => JSON.parse(execFileSync(process.execPath, [...statusArgs, ...args, '--json'], {
      encoding: 'utf8'
    })).clients;

    const [scoped] = status(['--config-file', second]);
    assert.equal(scoped.path, second);
    assert.equal(scoped.exists, true);
    assert.equal(scoped.installed, true);
    assert.equal(scoped.installedPath, second);
    assert.deepEqual(scoped.installedServers, [{ serverName: 'beta', path: second }]);

    const [absent] = status(['--config-file', missing]);
    assert.equal(absent.path, missing);
    assert.equal(absent.exists, false);
    assert.equal(absent.installed, false);
    assert.deepEqual(absent.installedServers, []);
    assert.equal(
      execFileSync(process.execPath, [...statusArgs, '--config-file', second], { encoding: 'utf8' }).trim(),
      `custom\tjson\tinstalled\t${second}`
    );

    const [all] = status([]);
    assert.deepEqual(all.installedServers.map(({ serverName }) => serverName).sort(), ['alpha', 'beta']);
    assert.throws(
      () => execFileSync(process.execPath, [CLI_PATH, 'status', '--config-file', second, '--state-file', stateFile], {
        stdio: 'pipe'
      }),
      (err) => err.status === 1 && /--client is required/.test(err.stderr.toString())
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('large config (~1.7 MB) keeps state compact and allows status, verify, and remove; oversized state is rejected', () => {
  const dir = makeTempDir();
  try {
    const big = path.join(dir, 'big.json');
    const stateFile = path.join(dir, 'state.json');
    fs.writeFileSync(big, JSON.stringify({ mcpServers: {}, notes: Array(60000).fill('"line with quotes"\n') }, null, 2));
    assert.ok(fs.statSync(big).size > 1500000);

    execFileSync(process.execPath, [
      CLI_PATH, 'install', '--client', 'custom', '--config-file', big, '--state-file', stateFile, '--name', 'z', '--command', 'node'
    ]);
    assert.ok(fs.statSync(stateFile).size < 2048);

    const ver = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'verify', '--client', 'custom', '--state-file', stateFile, '--json'], { encoding: 'utf8' })
    );
    assert.equal(ver.drifted, false);

    execFileSync(process.execPath, [CLI_PATH, 'remove', '--client', 'custom', '--state-file', stateFile]);

    const store = createFileStateStore(path.join(dir, 'oversized-state.json'));
    assert.throws(() => store.set({ blob: 'x'.repeat(2 * 1024 * 1024 + 10) }), /2 MiB/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
