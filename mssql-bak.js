const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

let _sessions = new Map(); // bakPath -> { dataDir, dbName, tables }

function clampTail(text, maxChars) {
  const s = String(text || '');
  return s.length > maxChars ? s.slice(-maxChars) : s;
}

function getScriptPath() {
  const candidates = [
    path.join(process.resourcesPath || '', 'mssql', 'mssql-bak.ps1'),
    path.join(__dirname, 'mssql-bak.ps1'),
    path.join(__dirname, 'scripts', 'mssql-bak.ps1'),
    path.join(process.cwd(), 'mssql-bak.ps1'),
  ];
  for (const c of candidates) {
    try { if (c && fs.existsSync(c)) return c; } catch (e) {}
  }
  return null;
}

function findSqlLocalDb() {
  const candidates = [];
  // PATH
  try {
    const r = spawnSync('sqllocaldb', ['info'], { windowsHide: true, encoding: 'utf8' });
    if (r.status === 0) return 'sqllocaldb';
  } catch (e) {}
  // known install locations
  const bases = [
    'C:\\Program Files\\Microsoft SQL Server',
    'C:\\Program Files (x86)\\Microsoft SQL Server',
  ];
  for (const b of bases) {
    try {
      if (!fs.existsSync(b)) continue;
      for (const ver of fs.readdirSync(b)) {
        const exe = path.join(b, ver, 'Tools', 'Binn', 'SqlLocalDB.exe');
        if (fs.existsSync(exe)) candidates.push(exe);
      }
    } catch (e) {}
  }
  return candidates.length ? candidates[0] : null;
}

function runSqlLocalDb(args) {
  const exe = findSqlLocalDb();
  if (!exe) return { status: -1, stdout: '', stderr: 'sqllocaldb not found' };
  const r = spawnSync(exe, args, { windowsHide: true, encoding: 'utf8', timeout: 60000 });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// A 32-bit process on a 64-bit OS is redirected to SysWOW64. The bundled
// SqlLocalDB.msi is x64, so use the native installer through Sysnative.
function getMsiexecPath() {
  const windir = process.env.WINDIR || 'C:\\Windows';
  const isWow64 = !!(process.env.PROCESSOR_ARCHITEW6432 || (process.env.PROCESSOR_ARCHITECTURE && process.env.PROCESSOR_ARCHITECTURE !== 'x86'));
  if (process.arch === 'ia32' && isWow64) {
    const native = path.join(windir, 'Sysnative', 'msiexec.exe');
    try { if (fs.existsSync(native)) return native; } catch (e) {}
  }
  const system = path.join(windir, 'System32', 'msiexec.exe');
  try { if (fs.existsSync(system)) return system; } catch (e) {}
  return 'msiexec.exe';
}

function windowsMajor() {
  const m = /^(\d+)\./.exec(String(os.release() || ''));
  return m ? Number(m[1]) : 0;
}

function readLogExcerpt(logPath, maxLines) {
  const limit = maxLines || 60;
  try {
    const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
    const relevant = lines.filter((l) => /error|fatal|failed|1603|denied|already|higher version|missing|not found/i.test(l));
    const picked = (relevant.length ? relevant : lines).slice(-limit);
    return clampTail(picked.join('\n').trim(), 4000);
  } catch (e) {
    return '';
  }
}

function formatInstallError(code, logPath, result) {
  const parts = [];
  const excerpt = readLogExcerpt(logPath);
  if (excerpt) parts.push(excerpt);
  const consoleText = [result && result.stderr, result && result.stdout]
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .join('\n');
  if (consoleText) parts.push(clampTail(consoleText, 1500));
  return 'LocalDB install failed (code ' + code + '): log=' + logPath + '\n' +
    (parts.length ? parts.join('\n') : 'No MSI log details were written.') +
    '\nCheck: administrator rights, Windows Installer service, pending reboots, free disk space, and that SqlLocalDB.msi is complete.';
}

function msiSize(msi) {
  try {
    const st = fs.statSync(msi);
    return st.isFile() ? st.size : 0;
  } catch (e) {
    return 0;
  }
}

function runPowerShell(scriptPath, psArgs) {
  return new Promise((resolve, reject) => {
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath].concat(psArgs);
    let child;
    try {
      child = spawn('powershell.exe', args, { windowsHide: true });
    } catch (err) {
      return reject(err);
    }
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) {}
      reject(new Error('PowerShell timed out'));
    }, 590000);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function ensureEngine() {
  // 1) Instance already present: just start it. Never reinstall over a working
  //    LocalDB installation — that was a common source of misleading 1603.
  const info = runSqlLocalDb(['info', 'MSSQLLocalDB']);
  if (info.status === 0) {
    const started = runSqlLocalDb(['start', 'MSSQLLocalDB']);
    if (started.status !== 0 && started.status !== -1) {
      return {
        ok: false,
        error: 'LocalDB instance MSSQLLocalDB exists but could not be started: ' +
          String(started.stderr || started.stdout || '').trim(),
      };
    }
    return { ok: true, already: true, installed: false };
  }

  // 2) LocalDB itself is installed but the default instance is missing/stopped.
  //    Create/start that instance instead of rerunning the x64 MSI.
  const globalInfo = runSqlLocalDb(['info']);
  if (globalInfo.status === 0) {
    const created = runSqlLocalDb(['create', 'MSSQLLocalDB']);
    const started = runSqlLocalDb(['start', 'MSSQLLocalDB']);
    if (created.status !== 0 && started.status !== 0) {
      const details = [created.stderr, created.stdout, started.stderr, started.stdout]
        .map((v) => String(v || '').trim()).filter(Boolean).join(' ');
      return {
        ok: false,
        error: 'SQL Server LocalDB is installed but the MSSQLLocalDB instance is unavailable. ' +
          'Repair it with sqllocaldb before importing. Details: ' + details,
      };
    }
    const verified = runSqlLocalDb(['info', 'MSSQLLocalDB']);
    if (verified.status !== 0) {
      return {
        ok: false,
        error: 'SQL Server LocalDB instance was created but is not available yet. ' +
          String(verified.stderr || verified.stdout || '').trim(),
      };
    }
    return { ok: true, already: false, installed: false, created: created.status === 0 };
  }

  // 3) Not installed. The bundled MSI is SQL Server 2022 (16.x): fail clearly
  //    on older Windows instead of emitting a bare msiexec 1603.
  if (windowsMajor() < 10) {
    return {
      ok: false,
      error: 'This build bundles SQL Server 2022 LocalDB (16.x), which requires Windows 10/11 ' +
        'or Windows Server 2016+. Install SQL Server Express LocalDB 2016 (13.x) or newer ' +
        'that is compatible with this OS, then retry the import, or contact support.',
    };
  }

  const msiCandidates = [
    path.join(process.resourcesPath || '', 'mssql', 'SqlLocalDB.msi'),
    path.join(__dirname, 'resources', 'mssql', 'SqlLocalDB.msi'),
    path.join(__dirname, 'mssql', 'SqlLocalDB.msi'),
    path.join(process.cwd(), 'resources', 'mssql', 'SqlLocalDB.msi'),
  ];
  let msi = null;
  for (const c of msiCandidates) { try { if (c && fs.existsSync(c)) { msi = c; break; } } catch (e) {} }
  if (!msi) {
    return { ok: false, error: 'SqlLocalDB.msi not found. Please install SQL Server Express LocalDB manually.' };
  }
  const size = msiSize(msi);
  if (size < 32 * 1024 * 1024) {
    return {
      ok: false,
      error: 'SqlLocalDB.msi is missing or incomplete (size=' + size + ' bytes; expected about 63 MB). ' +
        'Reinstall ZMT PIECE and try again. File: ' + msi,
    };
  }

  // Verbose MSI log: 1603 used to arrive with an empty detail section.
  const logPath = path.join(os.tmpdir(), 'zmt-localdb-install-' + Date.now().toString(36) + '.log');
  const r = spawnSync(getMsiexecPath(), [
    '/i', msi, '/qn', '/norestart', '/L*V', logPath, 'IACCEPTSQLLOCALDBLICENSETERMS=YES',
  ], { windowsHide: true, encoding: 'utf8', timeout: 600000 });
  if (r.status !== 0) {
    return { ok: false, error: formatInstallError(r.status, logPath, r) };
  }

  const global2 = runSqlLocalDb(['info']);
  if (global2.status !== 0) {
    return {
      ok: false,
      error: 'LocalDB installed but sqllocaldb is not available: ' +
        String(global2.stderr || global2.stdout || '').trim() + ' Log: ' + logPath,
    };
  }

  let started2 = runSqlLocalDb(['start', 'MSSQLLocalDB']);
  if (started2.status !== 0) {
    const created2 = runSqlLocalDb(['create', 'MSSQLLocalDB']);
    if (created2.status === 0) started2 = runSqlLocalDb(['start', 'MSSQLLocalDB']);
  }
  const info2 = runSqlLocalDb(['info', 'MSSQLLocalDB']);
  if (info2.status !== 0) {
    return {
      ok: false,
      error: 'LocalDB installed but instance not available: ' +
        String(info2.stderr || info2.stdout || '').trim() + ' Log: ' + logPath,
    };
  }
  return { ok: true, already: false, installed: true, log: logPath };
}

async function detect(bakPath) {
  const script = getScriptPath();
  if (!script) return { success: false, error: 'mssql-bak.ps1 not found' };
  const eng = await ensureEngine();
  if (!eng.ok) return { success: false, error: eng.error };
  const dataDir = path.join(os.tmpdir(), 'zmtbak_' + Date.now().toString(36));
  try { fs.mkdirSync(dataDir, { recursive: true }); } catch (e) {}
  const r = await runPowerShell(script, ['-BakPath', bakPath, '-DataDir', dataDir, '-Instance', '(localdb)\\MSSQLLocalDB', '-Mode', 'detect']);
  let parsed = null;
  try { parsed = JSON.parse(r.stdout.trim()); } catch (e) {
    // try last line
    const lines = r.stdout.trim().split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      try { parsed = JSON.parse(lines[i]); break; } catch (e2) {}
    }
  }
  if (!parsed || !parsed.ok) {
    return { success: false, error: (parsed && parsed.error) || r.stderr || ('detect failed (code ' + r.code + ')') };
  }
  // keep session
  _sessions.set(bakPath, { dataDir, dbName: null, tables: parsed.tables || [] });
  return { success: true, data: { tables: parsed.tables || [], logical: parsed.logical || [] } };
}

async function exportAll(bakPath) {
  const script = getScriptPath();
  if (!script) return { success: false, error: 'mssql-bak.ps1 not found' };
  const eng = await ensureEngine();
  if (!eng.ok) return { success: false, error: eng.error };
  let sess = _sessions.get(bakPath);
  const dataDir = (sess && sess.dataDir) ? sess.dataDir : path.join(os.tmpdir(), 'zmtbak_' + Date.now().toString(36));
  try { fs.mkdirSync(dataDir, { recursive: true }); } catch (e) {}
  const tables = 'Stock,Client,Clientbis,Fournisseur,Fournisseurbis,Fact1,Fact2,Fact1four,Fact2Four,credit_clients,mouvement_caisse';
  const r = await runPowerShell(script, ['-BakPath', bakPath, '-DataDir', dataDir, '-Instance', '(localdb)\\MSSQLLocalDB', '-Mode', 'export', '-Tables', tables]);
  let parsed = null;
  try { parsed = JSON.parse(r.stdout.trim()); } catch (e) {
    const lines = r.stdout.trim().split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      try { parsed = JSON.parse(lines[i]); break; } catch (e2) {}
    }
  }
  if (!parsed || !parsed.ok) {
    return { success: false, error: (parsed && parsed.error) || r.stderr || ('export failed (code ' + r.code + ')') };
  }
  // read each table JSON
  const data = {};
  for (const t of (parsed.tables || [])) {
    const fp = t.file;
    try {
      let raw = fs.readFileSync(fp, 'utf8');
      if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
      data[t.name] = JSON.parse(raw);
    } catch (e) {
      data[t.name] = [];
    }
  }
  _sessions.set(bakPath, { dataDir, dbName: null, tables: parsed.tables || [] });
  return { success: true, data, dataDir };
}

async function readTable(bakPath, table) {
  const sess = _sessions.get(bakPath);
  if (!sess) return { success: false, error: 'No active session. Call detect/export first.' };
  const fp = path.join(sess.dataDir, table + '.json');
  try {
    let raw = fs.readFileSync(fp, 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    return { success: true, data: JSON.parse(raw) };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

async function dispose(bakPath) {
  const sess = _sessions.get(bakPath);
  if (sess && sess.dataDir) {
    try {
      // drop any leftover temp db files
      fs.rmSync(sess.dataDir, { recursive: true, force: true });
    } catch (e) {}
  }
  _sessions.delete(bakPath);
  return { success: true };
}

module.exports = {
  ensureEngine,
  detect,
  exportAll,
  readTable,
  dispose,
  getScriptPath,
  // Diagnostic helpers are exported only so the verifier can prove that a
  // bare 1603 can never again reach the UI without its MSI log excerpt.
  getMsiexecPath,
  windowsMajor,
  readLogExcerpt,
  formatInstallError,
};
