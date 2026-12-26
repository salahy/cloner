const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DESKTOP_DIR = __dirname;
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..');
const IS_WIN = process.platform === 'win32';
const NPM_CMD = IS_WIN ? 'npm.cmd' : 'npm';
const BUILD_HEAD_STAMP = path.join(REPO_ROOT, 'server', 'dist', '.echoform-build-head');

function runNpm(args, cwd) {
  execFileSync(NPM_CMD, args, {
    cwd,
    stdio: 'inherit',
    shell: IS_WIN,
  });
}

function getCurrentGitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
  } catch {
    return null;
  }
}

function getLatestMtimeMs(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) {
    return stat.mtimeMs;
  }
  let latest = 0;
  const entries = fs.readdirSync(targetPath, { withFileTypes: true });
  for (const entry of entries) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === '.git'
    ) {
      continue;
    }
    const childLatest = getLatestMtimeMs(path.join(targetPath, entry.name));
    if (childLatest > latest) {
      latest = childLatest;
    }
  }
  return latest;
}

function ensureRootDependencies() {
  const requiredDeps = [
    path.join(REPO_ROOT, 'node_modules', 'typescript', 'package.json'),
    path.join(REPO_ROOT, 'node_modules', 'express', 'package.json'),
    path.join(REPO_ROOT, 'node_modules', 'pg', 'package.json'),
    path.join(REPO_ROOT, 'node_modules', '@types', 'pg', 'package.json'),
    path.join(REPO_ROOT, 'node_modules', 'vite', 'package.json'),
  ];
  const missing = requiredDeps.filter((p) => !fs.existsSync(p));

  let installReason = missing.length > 0 ? 'missing root workspace dependencies' : null;
  if (!installReason) {
    const installedLock = path.join(REPO_ROOT, 'node_modules', '.package-lock.json');
    if (!fs.existsSync(installedLock)) {
      installReason = 'node_modules lock stamp missing';
    } else {
      const installedMtime = fs.statSync(installedLock).mtimeMs;
      const manifestTargets = [
        path.join(REPO_ROOT, 'package.json'),
        path.join(REPO_ROOT, 'package-lock.json'),
        path.join(REPO_ROOT, 'shared', 'package.json'),
        path.join(REPO_ROOT, 'server', 'package.json'),
        path.join(REPO_ROOT, 'web', 'package.json'),
      ];
      const newestManifestMtime = Math.max(
        ...manifestTargets.map((p) => getLatestMtimeMs(p))
      );
      if (newestManifestMtime > installedMtime) {
        installReason = 'package manifests updated since last npm install';
      }
    }
  }

  if (installReason) {
    console.log(
      `[Echoform Desktop] Syncing root workspace dependencies (${installReason})...`
    );
    runNpm(['install'], REPO_ROOT);
  }
}

function ensureWorkspaceBuilds() {
  const requiredOutputs = [
    path.join(REPO_ROOT, 'shared', 'dist', 'index.js'),
    path.join(REPO_ROOT, 'server', 'dist', 'index.js'),
    path.join(REPO_ROOT, 'web', 'dist', 'index.html'),
  ];
  const missing = requiredOutputs.filter((p) => !fs.existsSync(p));
  const currentHead = getCurrentGitHead();

  let rebuildReason = null;
  if (missing.length > 0) {
    rebuildReason = 'missing build outputs';
  } else {
    const oldestDistMtime = Math.min(
      ...requiredOutputs.map((p) => fs.statSync(p).mtimeMs)
    );
    const sourceWatchTargets = [
      path.join(REPO_ROOT, 'shared', 'src'),
      path.join(REPO_ROOT, 'server', 'src'),
      path.join(REPO_ROOT, 'web', 'src'),
      path.join(REPO_ROOT, 'web', 'index.html'),
      path.join(REPO_ROOT, 'package.json'),
      path.join(REPO_ROOT, 'shared', 'package.json'),
      path.join(REPO_ROOT, 'server', 'package.json'),
      path.join(REPO_ROOT, 'web', 'package.json'),
    ];
    const newestSourceMtime = Math.max(
      ...sourceWatchTargets.map((p) => getLatestMtimeMs(p))
    );
    if (newestSourceMtime > oldestDistMtime) {
      rebuildReason = 'source files are newer than dist';
    } else if (currentHead) {
      const stampedHead = fs.existsSync(BUILD_HEAD_STAMP)
        ? fs.readFileSync(BUILD_HEAD_STAMP, 'utf8').trim()
        : '';
      if (stampedHead && stampedHead !== currentHead) {
        rebuildReason = `git HEAD changed (${stampedHead.slice(0, 7)} -> ${currentHead.slice(0, 7)})`;
      }
    }
  }

  if (rebuildReason) {
    console.log(
      `[Echoform Desktop] Building shared, server, and web workspaces (${rebuildReason})...`
    );
    runNpm(['run', 'build'], REPO_ROOT);
  }

  if (currentHead && fs.existsSync(path.dirname(BUILD_HEAD_STAMP))) {
    try {
      fs.writeFileSync(BUILD_HEAD_STAMP, `${currentHead}\n`, 'utf8');
    } catch {
      // Non-fatal stamp write failure
    }
  }
}

function isElectronBinaryReady(electronDir) {
  const pathTxt = path.join(electronDir, 'path.txt');
  if (!fs.existsSync(pathTxt)) return false;
  try {
    const relBin = fs.readFileSync(pathTxt, 'utf8').trim();
    if (!relBin) return false;
    return fs.existsSync(path.join(electronDir, 'dist', relBin));
  } catch {
    return false;
  }
}

function isExpectedElectronVersionInstalled(electronDir) {
  const installedPkgPath = path.join(electronDir, 'package.json');
  const desktopPkgPath = path.join(DESKTOP_DIR, 'package.json');
  if (!fs.existsSync(installedPkgPath)) return false;
  try {
    const installedPkg = JSON.parse(fs.readFileSync(installedPkgPath, 'utf8'));
    const desktopPkg = JSON.parse(fs.readFileSync(desktopPkgPath, 'utf8'));
    const declared = String(desktopPkg?.devDependencies?.electron || '').trim();
    if (!declared || !installedPkg?.version) return true;
    if (/^\d+\.\d+\.\d+$/.test(declared)) {
      return installedPkg.version === declared;
    }
    return true;
  } catch {
    return true;
  }
}

function installDesktopDependencies() {
  const lockfilePath = path.join(DESKTOP_DIR, 'package-lock.json');
  if (fs.existsSync(lockfilePath)) {
    try {
      console.log(
        '[Echoform Desktop] Installing pinned Electron runtime in ./desktop via npm ci...'
      );
      runNpm(['ci'], DESKTOP_DIR);
      return;
    } catch (err) {
      console.warn(
        `[Echoform Desktop] npm ci in ./desktop failed (${err && err.message ? err.message : String(err)}); falling back to npm install...`
      );
    }
  }

  console.log(
    '[Echoform Desktop] Installing Electron runtime in ./desktop via npm install...'
  );
  runNpm(['install'], DESKTOP_DIR);
}

function ensureElectronInstalled() {
  const electronDir = path.join(DESKTOP_DIR, 'node_modules', 'electron');
  const electronEntry = path.join(electronDir, 'index.js');
  if (!fs.existsSync(electronEntry) || !isExpectedElectronVersionInstalled(electronDir)) {
    installDesktopDependencies();
  }

  const electronInstallScript = path.join(electronDir, 'install.js');
  if (!isElectronBinaryReady(electronDir) && fs.existsSync(electronInstallScript)) {
    console.log(
      '[Echoform Desktop] Downloading Electron binary (postinstall was skipped or incomplete)...'
    );
    execFileSync(process.execPath, [electronInstallScript], {
      cwd: electronDir,
      stdio: 'inherit',
    });
  }
}

ensureRootDependencies();
ensureWorkspaceBuilds();
ensureElectronInstalled();
