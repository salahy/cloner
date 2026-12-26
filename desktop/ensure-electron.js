const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DESKTOP_DIR = __dirname;
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..');
const IS_WIN = process.platform === 'win32';
const NPM_CMD = IS_WIN ? 'npm.cmd' : 'npm';

function runNpm(args, cwd) {
  execFileSync(NPM_CMD, args, {
    cwd,
    stdio: 'inherit',
    shell: IS_WIN,
  });
}

function ensureWorkspaceBuilds() {
  const requiredOutputs = [
    path.join(REPO_ROOT, 'shared', 'dist', 'index.js'),
    path.join(REPO_ROOT, 'server', 'dist', 'index.js'),
    path.join(REPO_ROOT, 'web', 'dist', 'index.html'),
  ];
  const missing = requiredOutputs.filter((p) => !fs.existsSync(p));
  if (missing.length > 0) {
    console.log('[Echoform Desktop] Building shared, server, and web workspaces...');
    runNpm(['run', 'build'], REPO_ROOT);
  }
}

function ensureElectronInstalled() {
  const electronEntry = path.join(DESKTOP_DIR, 'node_modules', 'electron', 'index.js');
  if (!fs.existsSync(electronEntry)) {
    console.log('[Echoform Desktop] First-time setup: installing Electron runtime in ./desktop...');
    runNpm(['install'], DESKTOP_DIR);
  }

  const electronPathTxt = path.join(DESKTOP_DIR, 'node_modules', 'electron', 'path.txt');
  const electronInstallScript = path.join(DESKTOP_DIR, 'node_modules', 'electron', 'install.js');
  if (!fs.existsSync(electronPathTxt) && fs.existsSync(electronInstallScript)) {
    console.log('[Echoform Desktop] Downloading Electron binary (postinstall was skipped)...');
    execFileSync(process.execPath, [electronInstallScript], {
      cwd: path.dirname(electronInstallScript),
      stdio: 'inherit',
    });
  }
}

ensureWorkspaceBuilds();
ensureElectronInstalled();
