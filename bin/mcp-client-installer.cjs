#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { ClientInstaller, createFileStateStore, knownClients, assertSafeKey } = require('../index.cjs');

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function printHelp() {
  const clients = knownClients().map((c) => c.id).join(', ');
  process.stdout.write(
    [
      'mcp-client-installer - SHA-256 drift-safe atomic MCP config installer',
      '',
      'Usage:',
      '  mcp-client-installer status [--client <id> [--config-file <path>]] [--state-file <path>] [--json]',
      '  mcp-client-installer install --client <id> --name <server> --command <cmd> [--arg <val>...] [--env KEY=VAL...] [--config-file <path>] [--root-key <key>] [--state-file <path>] [--json]',
      '  mcp-client-installer verify --client <id> [--name <server>] [--config-file <path>] [--state-file <path>] [--json]',
      '  mcp-client-installer remove --client <id> [--name <server>] [--config-file <path>] [--state-file <path>] [--json]',
      '',
      `Supported clients: ${clients}`,
      '',
      'Options:',
      '  -v, --version   Show version',
      '  -h, --help      Show this help'
    ].join('\n') + '\n'
  );
}

function takeValue(argv, index, flag) {
  const next = argv[index + 1];
  if (next === undefined) {
    throw new Error(`Missing value for ${flag}`);
  }
  return next;
}

function parseArgs(argv) {
  const opts = {
    commandName: '',
    clientId: '',
    serverName: '',
    execCommand: '',
    args: [],
    env: {},
    configFile: '',
    rootKey: '',
    stateFile: path.join(os.homedir(), '.mcp-client-installer', 'state.json'),
    json: false,
    help: false,
    version: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      opts.help = true;
    } else if (token === '-v' || token === '--version') {
      opts.version = true;
    } else if (token === '--json') {
      opts.json = true;
    } else if (token === '--client') {
      opts.clientId = takeValue(argv, i, token);
      i += 1;
    } else if (token === '--name') {
      opts.serverName = takeValue(argv, i, token);
      i += 1;
    } else if (token === '--command') {
      opts.execCommand = takeValue(argv, i, token);
      i += 1;
    } else if (token === '--arg') {
      opts.args.push(takeValue(argv, i, token));
      i += 1;
    } else if (token === '--env') {
      const pair = takeValue(argv, i, token);
      const eq = pair.indexOf('=');
      if (eq <= 0) throw new Error(`Invalid --env format (expected KEY=VALUE): ${pair}`);
      const envKey = assertSafeKey(pair.slice(0, eq), 'env key');
      Object.defineProperty(opts.env, envKey, {
        value: pair.slice(eq + 1),
        enumerable: true,
        writable: true,
        configurable: true
      });
      i += 1;
    } else if (token === '--config-file') {
      opts.configFile = path.resolve(takeValue(argv, i, token));
      i += 1;
    } else if (token === '--root-key') {
      opts.rootKey = takeValue(argv, i, token);
      i += 1;
    } else if (token === '--state-file') {
      opts.stateFile = path.resolve(takeValue(argv, i, token));
      i += 1;
    } else if (!token.startsWith('-') && !opts.commandName) {
      opts.commandName = token;
    } else {
      throw new Error(`Unknown or unexpected argument: ${token}`);
    }
  }

  return opts;
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.version) {
    process.stdout.write(`${readPackageVersion()}\n`);
    return;
  }
  if (opts.help || !opts.commandName) {
    printHelp();
    return;
  }

  const stateStore = createFileStateStore(opts.stateFile);
  const definition = {
    command: opts.execCommand || 'node',
    args: opts.args,
    ...(Object.keys(opts.env).length > 0 ? { env: opts.env } : {})
  };
  const installer = new ClientInstaller({
    serverName: opts.serverName || 'mcp-server',
    definition,
    stateStore
  });

  if (opts.commandName === 'status') {
    if (opts.configFile && !opts.clientId) {
      throw new Error('--client is required when using --config-file with "status".');
    }
    const target = opts.configFile ? { clientId: opts.clientId, configFile: opts.configFile } : undefined;
    const allItems = installer.status(target);
    const items = allItems.filter((item) => !opts.clientId || item.id === opts.clientId);
    if (opts.clientId && items.length === 0) {
      throw new Error(`Unsupported MCP client: ${opts.clientId}`);
    }
    if (opts.json) {
      process.stdout.write(JSON.stringify({ stateFile: opts.stateFile, clients: items }, null, 2) + '\n');
    } else {
      for (const item of items) {
        const mark = item.installed ? 'installed' : item.exists ? 'present' : 'missing';
        process.stdout.write(`${item.id}\t${item.format}\t${mark}\t${item.path || '(requires --config-file)'}\n`);
      }
    }
    return;
  }

  if (!opts.clientId) {
    throw new Error(`--client is required for "${opts.commandName}".`);
  }

  if (opts.commandName === 'install') {
    if (!opts.serverName) throw new Error('--name is required for "install".');
    if (!opts.execCommand) throw new Error('--command is required for "install".');
    const result = await installer.install({
      clientId: opts.clientId,
      ...(opts.configFile ? { configFile: opts.configFile } : {}),
      ...(opts.rootKey ? { rootKey: opts.rootKey } : {}),
      serverName: opts.serverName
    });
    if (opts.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
      process.stdout.write(`Installed "${opts.serverName}" into ${result.clientId} (${result.path}).\n`);
    }
    return;
  }

  if (opts.commandName === 'verify') {
    const result = installer.verify({
      clientId: opts.clientId,
      ...(opts.configFile ? { configFile: opts.configFile } : {}),
      ...(opts.serverName ? { serverName: opts.serverName } : { _allowAnyServer: true })
    });
    if (opts.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
      const stateLabel = !result.tracked ? 'untracked' : result.drifted ? 'drifted' : 'clean';
      process.stdout.write(`${result.clientId}\t${result.serverName}\t${stateLabel}\t${result.path}\n`);
    }
    if (result.drifted) process.exitCode = 2;
    return;
  }

  if (opts.commandName === 'remove') {
    const result = await installer.remove({
      clientId: opts.clientId,
      ...(opts.configFile ? { configFile: opts.configFile } : {}),
      ...(opts.serverName ? { serverName: opts.serverName } : { _allowAnyServer: true })
    });
    if (opts.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
      process.stdout.write(`Removed "${result.serverName}" from ${result.clientId} (${result.path}).\n`);
    }
    return;
  }

  throw new Error(`Unknown command: ${opts.commandName}`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
});
