#!/usr/bin/env node
// Auto-deploy: keeps the dashboard on this Mac in step with the GitHub repo, so changes
// made anywhere (for example from a phone) go live within a few minutes.
//
// Every run (launchd starts it every 5 minutes):
//   1. asks GitHub for the newest commit on the branch (one small request),
//   2. if it is new: waits until no camera is recording (a restart mid-recording cut one short and
//      missed the next motion; it waits at most 30 minutes, over several runs), downloads that exact
//      commit, checks every script parses, backs up the running files, copies the new ones in and
//      restarts the dashboard,
//   3. checks the dashboard answers and stays up; if not, puts the backup back and
//      remembers that commit as bad so it is not tried again.
// Only dashboard files are touched; settings, keys, users and recordings never are.
// Uses only Node and the tools built into macOS.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');
const { spawnSync } = require('child_process');

const HOME = os.homedir();
const REPO = process.env.HOMECAM_REPO || 'mlb707dev/self-led-home-security-system';
const BRANCH = process.env.HOMECAM_BRANCH || 'main';
const LIVE = path.join(HOME, 'homecam', 'dashboard');
const PREV = path.join(HOME, 'homecam', 'dashboard-prev');
const STATE = path.join(HOME, 'homecam', 'autodeploy.json');
const LOG = path.join(HOME, 'homecam', 'autodeploy.log');
const PORT = +(process.env.HOMECAM_DASH_PORT || 8090);
const AGENT = 'app.homecam.dashboard';

const log = msg => {
  const line = `${new Date().toISOString()} ${msg}\n`;
  try { if (fs.statSync(LOG).size > 512e3) fs.renameSync(LOG, LOG + '.old'); } catch {}
  fs.appendFileSync(LOG, line);
};
const readState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { deployed: null, failed: [] }; } };
const writeState = st => fs.writeFileSync(STATE, JSON.stringify(st, null, 1), { mode: 0o600 });

function get(url, accept, redirects = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'user-agent': 'homecam-autodeploy', accept } , timeout: 30e3 }, res => {
      if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume(); return resolve(get(new URL(res.headers.location, url).toString(), accept, redirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`${url} -> HTTP ${res.statusCode}`)); }
      const parts = []; res.on('data', d => parts.push(d)); res.on('end', () => resolve(Buffer.concat(parts)));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// Files that make up the running dashboard (relative to the repo's dashboard/ folder).
function deployable(dir) {
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (/\.(js|html)$/.test(f) && fs.statSync(p).isFile()) out.push(f);
  }
  const icons = path.join(dir, 'icons');
  if (fs.existsSync(icons)) for (const f of fs.readdirSync(icons)) out.push(path.join('icons', f));
  return out;
}
function copyFiles(from, to, files) {
  for (const f of files) { fs.mkdirSync(path.dirname(path.join(to, f)), { recursive: true }); fs.copyFileSync(path.join(from, f), path.join(to, f)); }
}
const restart = () => spawnSync('/bin/launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${AGENT}`]);
const ping = () => new Promise(r => {
  const req = http.get({ host: '127.0.0.1', port: PORT, path: '/', timeout: 3000 }, res => { res.resume(); r([200, 302, 401].includes(res.statusCode)); });
  req.on('error', () => r(false)); req.on('timeout', () => { req.destroy(); r(false); });
});
const wait = ms => new Promise(r => setTimeout(r, ms));
async function healthy() {
  let up = false;
  for (let i = 0; i < 20 && !up; i++) { await wait(1500); up = await ping(); }
  if (!up) return false;
  await wait(15e3);                       // still up after it has connected to the camera service?
  // A busy moment (one slow answer) is not a crash: a good update was once rolled back for a single 3 s
  // miss. Two answers in a row, within about a minute, are proof enough.
  for (let i = 0, ok = 0; i < 12; i++) { ok = await ping() ? ok + 1 : 0; if (ok >= 2) return true; await wait(2000); }
  return false;
}

// True when no camera is recording right now (asked of the dashboard itself). Unknown counts as
// quiet: a dashboard that does not answer is no reason to hold an update back.
const quiet = () => new Promise(r => {
  const req = http.get({ host: '127.0.0.1', port: PORT, path: '/health/detail', timeout: 8000 }, res => {
    let b = ''; res.on('data', d => { b += d; }); res.on('end', () => { try { r(!((JSON.parse(b).recorder || {}).recording || []).length); } catch { r(true); } });
  });
  req.on('error', () => r(true)); req.on('timeout', () => { req.destroy(); r(true); });
});
async function waitQuiet(st) {
  for (let i = 0; i < 24; i++) { if (await quiet()) return true; await wait(10e3); }   // up to 4 minutes this run
  st.waitSince = st.waitSince || Date.now();
  return Date.now() - st.waitSince > 30 * 60e3;   // still busy after 30 minutes: go ahead anyway
}

async function main() {
  const st = readState();
  const sha = (await get(`https://api.github.com/repos/${REPO}/commits/${BRANCH}`, 'application/vnd.github.sha')).toString().trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('unexpected reply for latest commit');
  st.checked = Date.now();
  if (sha === st.deployed || (st.failed || []).includes(sha)) { delete st.waitSince; writeState(st); return; }
  if (!(await waitQuiet(st))) { writeState(st); log(`waiting: a camera is recording (${sha.slice(0, 7)})`); return; }
  delete st.waitSince;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-deploy-'));
  try {
    const tgz = path.join(tmp, 'src.tgz');
    fs.writeFileSync(tgz, await get(`https://codeload.github.com/${REPO}/tar.gz/${sha}`, 'application/octet-stream'));
    const x = spawnSync('/usr/bin/tar', ['-xzf', tgz, '-C', tmp]);
    if (x.status !== 0) throw new Error('could not unpack the download');
    const root = fs.readdirSync(tmp).map(d => path.join(tmp, d)).find(d => fs.existsSync(path.join(d, 'dashboard', 'server.js')));
    if (!root) throw new Error('download has no dashboard/server.js');
    const src = path.join(root, 'dashboard');
    const files = deployable(src);

    // every script must at least parse before anything is touched
    for (const f of files.filter(f => f.endsWith('.js'))) {
      const c = spawnSync(process.execPath, ['--check', path.join(src, f)], { encoding: 'utf8' });
      if (c.status !== 0) { st.failed = [...(st.failed || []), sha].slice(-20); st.lastError = `${sha.slice(0, 7)}: ${f} does not parse`; writeState(st); log(`skip ${sha.slice(0, 7)}: ${f} does not parse`); return; }
    }

    const running = deployable(LIVE);
    fs.rmSync(PREV, { recursive: true, force: true }); fs.mkdirSync(PREV, { recursive: true });
    copyFiles(LIVE, PREV, running);
    copyFiles(src, LIVE, files);
    if (!(await quiet())) await waitQuiet({});   // a recording began during the download: let it finish (4 min at most)
    restart();
    if (await healthy()) {
      st.previous = st.deployed; st.deployed = sha; st.deployedAt = Date.now(); delete st.lastError;
      writeState(st); log(`deployed ${sha.slice(0, 7)} (${files.length} files)`);
    } else {
      for (const f of files) if (!running.includes(f)) fs.rmSync(path.join(LIVE, f), { force: true });
      copyFiles(PREV, LIVE, running);
      restart();
      st.failed = [...(st.failed || []), sha].slice(-20); st.lastError = `${sha.slice(0, 7)}: dashboard did not stay up; rolled back`;
      writeState(st); log(`ROLLED BACK ${sha.slice(0, 7)}: dashboard did not stay up`);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

main().catch(e => { log('error: ' + (e.message || e)); const st = readState(); st.lastError = String(e.message || e); st.checked = Date.now(); writeState(st); process.exitCode = 1; });
