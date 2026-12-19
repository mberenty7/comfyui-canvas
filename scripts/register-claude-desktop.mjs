#!/usr/bin/env node
// Register the Nodus Operandi MCP server ("nodus") with Claude Desktop on this machine.
//
//   node scripts/register-claude-desktop.mjs            find the config, back it up, add "nodus"
//   node scripts/register-claude-desktop.mjs --dry-run  show what would change
//   node scripts/register-claude-desktop.mjs --config "C:\path\to\claude_desktop_config.json"
//
// Then fully quit Claude Desktop (tray / menu bar → Quit) and reopen it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(REPO, 'mcp', 'server.mjs');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const explicit = args.includes('--config') ? args[args.indexOf('--config') + 1] : null;
const url = args.includes('--url') ? args[args.indexOf('--url') + 1] : 'http://localhost:3002';

function candidates() {
  const home = os.homedir();
  const out = [];
  const globDirs = (dir, test, sub) => {
    try {
      for (const d of fs.readdirSync(dir)) if (test(d)) out.push(path.join(dir, d, ...sub));
    } catch {
      /* dir missing */
    }
  };
  if (process.platform === 'win32') {
    const appdata = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    out.push(path.join(appdata, 'Claude', 'claude_desktop_config.json'));
    globDirs(path.join(local, 'Claude-Data'), () => true, ['claude_desktop_config.json']);
    globDirs(path.join(local, 'Packages'), (d) => /^Claude/i.test(d), ['LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json']);
  } else if (process.platform === 'darwin') {
    out.push(path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
  } else {
    out.push(path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Claude', 'claude_desktop_config.json'));
  }
  return out.filter((p) => fs.existsSync(p));
}

if (!fs.existsSync(SERVER)) {
  console.error(`Can't find ${SERVER}. Run this from your Nodus Operandi checkout (git checkout agentic && git pull).`);
  process.exit(1);
}
if (!fs.existsSync(path.join(REPO, 'node_modules', '@modelcontextprotocol', 'sdk'))) {
  console.error('Dependencies are missing — run "npm install" in the repo folder first.');
  process.exit(1);
}

const files = explicit ? [explicit] : candidates();
if (!files.length) {
  console.error(
    'No Claude Desktop config file found.\n' +
      'Open Claude Desktop → Settings → Developer → Edit Config once (that creates the file), then run this again,\n' +
      'or pass its location: node scripts/register-claude-desktop.mjs --config "<path to claude_desktop_config.json>"',
  );
  process.exit(1);
}

const entry = { command: process.execPath, args: [SERVER], env: { NODUS_URL: url } };
let changed = 0;
for (const file of files) {
  let cfg = {};
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (raw.trim()) {
    try {
      cfg = JSON.parse(raw);
    } catch (e) {
      console.error(`✗ ${file} is not valid JSON (${e.message}). Fix it or restore a backup, then run again.`);
      continue;
    }
  }
  cfg.mcpServers = cfg.mcpServers && typeof cfg.mcpServers === 'object' ? cfg.mcpServers : {};
  // Drop older entries for this same server (e.g. the earlier "comfyui-canvas" name).
  const removed = [];
  for (const [name, s] of Object.entries(cfg.mcpServers)) {
    if (name !== 'nodus' && Array.isArray(s?.args) && s.args.some((a) => /mcp[\\/]+server\.mjs$/i.test(String(a)) && /comfyui-canvas|nodus/i.test(String(a)))) {
      delete cfg.mcpServers[name];
      removed.push(name);
    }
  }
  const before = JSON.stringify(cfg.mcpServers.nodus);
  // Keep "nodus" first so it is easy to find; keep everything else as it was.
  cfg.mcpServers = { nodus: entry, ...Object.fromEntries(Object.entries(cfg.mcpServers).filter(([k]) => k !== 'nodus')) };
  const keys = Object.keys(cfg).filter((k) => k !== 'mcpServers');
  cfg = { mcpServers: cfg.mcpServers, ...Object.fromEntries(keys.map((k) => [k, cfg[k]])) };
  const same = before === JSON.stringify(entry) && !removed.length;

  console.log(`${dryRun ? '(dry run) ' : ''}${file}`);
  console.log(same ? '  already registered — nothing to change' : `  nodus → ${entry.command} ${SERVER}${removed.length ? `\n  removed old entry: ${removed.join(', ')}` : ''}`);
  if (same || dryRun) continue;

  if (raw) {
    const backup = `${file}.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
    fs.writeFileSync(backup, raw);
    console.log(`  backup: ${backup}`);
  }
  const tmp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n');
  JSON.parse(fs.readFileSync(tmp, 'utf8')); // verify before replacing
  fs.renameSync(tmp, file);
  changed++;
}

if (!dryRun) {
  console.log(
    changed
      ? '\nDone. Fully quit Claude Desktop (tray / menu bar → Quit) and reopen it — "nodus" will appear in a new chat\'s tools.\nTip: if Claude Desktop was open while this ran and the change disappears, quit it first and run this again.'
      : '\nNothing changed.',
  );
}
