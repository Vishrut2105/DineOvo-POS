import { app, BrowserWindow, dialog, ipcMain, shell, safeStorage } from 'electron';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { spawn, execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import pkg from 'electron-updater';
const { autoUpdater } = pkg;
import log from 'electron-log';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const isDev = process.env.NODE_ENV === 'development';

const printWorkerArg = process.argv.find(arg => arg.startsWith('--print-worker='));
const printWorkerJobPath = printWorkerArg ? printWorkerArg.slice('--print-worker='.length) : null;
const isPrintWorker = Boolean(printWorkerJobPath);

// Avoid caching a single persistent out-of-process Windows print backend handle across driver/port changes
app.commandLine.appendSwitch('disable-features', 'EnableOopPrintDrivers');

// Configure persistent file logging with rotation and uncaught exception capture (main process only)
log.transports.file.level = isPrintWorker ? false : 'info';
log.transports.file.maxSize = 5 * 1024 * 1024;
if (!isPrintWorker) {
  log.errorHandler.startCatching({ showDialog: false });
}

// Keeps `npm run electron:dev` from touching the same local SQLite order queue, saved
// credentials, and device-id file as a real installed copy of this app on the same machine
// — without this, a dev run and the production install could resolve to the same userData
// folder and cross-contaminate each other's data. Must run before anything else calls
// app.getPath('userData'): startBackgroundProcesses() below passes it to the spawned
// server/sync processes, and createWindow() uses it for the credentials/device-id files.
if (isPrintWorker) {
  const workerUserDataPath = path.join(os.tmpdir(), `dineovo-print-worker-${process.pid}`);
  fs.mkdirSync(workerUserDataPath, { recursive: true });
  app.setPath('userData', workerUserDataPath);
} else if (isDev) {
  const devUserDataPath = path.join(app.getPath('userData'), '..', 'DineOvo POS (dev)');
  fs.mkdirSync(devUserDataPath, { recursive: true });
  app.setPath('userData', devUserDataPath);
}

let mainWindow;
let serverProcess;
let syncProcess;
let isQuitting = false;

const LOCAL_API_KEY = crypto.randomBytes(32).toString('hex');

function startBackgroundProcesses() {
  const rootDir = path.join(__dirname, '..');
  
  function spawnServer() {
    serverProcess = spawn('node', [path.join(rootDir, 'local-server', 'index.js')], {
      stdio: 'pipe',
      cwd: rootDir,
      env: { ...process.env, LOCAL_API_KEY, USER_DATA_PATH: app.getPath('userData') }
    });

    serverProcess.stdout.on('data', data => console.log(`[Server] ${data}`));
    serverProcess.stderr.on('data', data => log.error(`[Server Error] ${String(data).trim()}`));

    serverProcess.on('error', (err) => {
      log.error('Failed to start local server:', err);
    });

    serverProcess.on('exit', (code) => {
      if (!isQuitting) {
        log.warn(`Local server exited with code ${code}. Restarting in 3 seconds...`);
        setTimeout(spawnServer, 3000);
      }
    });
  }

  function spawnSync() {
    syncProcess = spawn('node', [path.join(rootDir, 'local-server', 'sync.js')], {
      stdio: 'pipe',
      cwd: rootDir,
      env: { ...process.env, LOCAL_API_KEY, USER_DATA_PATH: app.getPath('userData') }
    });

    syncProcess.stdout.on('data', data => console.log(`[Sync] ${data}`));
    syncProcess.stderr.on('data', data => log.error(`[Sync Error] ${String(data).trim()}`));

    syncProcess.on('error', (err) => {
      log.error('Failed to start sync process:', err);
    });

    syncProcess.on('exit', (code) => {
      if (!isQuitting) {
        log.warn(`Sync process exited with code ${code}. Restarting in 3 seconds...`);
        setTimeout(spawnSync, 3000);
      }
    });
  }

  spawnServer();
  spawnSync();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    icon: path.join(__dirname, '../public/logo.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    },
    title: 'DineOvo POS'
  });

  // Remove menu bar for a cleaner POS experience
  mainWindow.setMenuBarVisibility(false);

  if (isDev) {
    // In development, load the Vite dev server
    mainWindow.loadURL('http://localhost:5173');
    // Open DevTools
    mainWindow.webContents.openDevTools();
  } else {
    // In production, load the built React app
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  // Provide the API key synchronously to the renderer via IPC
  ipcMain.on('get-api-key-sync', (event) => {
    event.returnValue = LOCAL_API_KEY;
  });

  // Inject the API key into the window object securely after load (fallback)
  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow.webContents.executeJavaScript(`window.LOCAL_API_KEY = "${LOCAL_API_KEY}";`);
  });

  // Intercept window.open calls to open in the external default browser/app
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https:') || url.startsWith('http:') || url.startsWith('whatsapp:')) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  if (isPrintWorker) {
    // Isolated single-shot print worker: prints one job in a fresh Windows spooler/Chromium
    // context and exits cleanly so the long-lived POS process never keeps a wedged print handle.
    let workerResult = { success: false, failureReason: 'Print worker failed to initialize' };
    let workerWindow = null;
    try {
      const job = JSON.parse(fs.readFileSync(printWorkerJobPath, 'utf8'));
      const timeoutMs = Number(job.timeoutMs) || 15000;
      const deviceNameToUse = job.deviceNameToUse || '';

      workerWindow = new BrowserWindow({
        show: false,
        webPreferences: { nodeIntegration: false, contextIsolation: true }
      });

      workerResult = await new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(fallbackTimeout);
          resolve(res);
        };

        const fallbackTimeout = setTimeout(() => {
          finish({
            success: false,
            timedOut: true,
            failureReason: 'Print timed out — check Windows default printer or print queue.'
          });
        }, timeoutMs);

        workerWindow.webContents.once('did-fail-load', (_e, _code, errorDescription) => {
          finish({ success: false, failureReason: `Failed to render receipt (${errorDescription})` });
        });

        workerWindow.webContents.once('did-finish-load', () => {
          const primaryOptions = {
            silent: true,
            printBackground: false,
            color: false,
            margins: { marginType: 'none' },
            ...(deviceNameToUse ? { deviceName: deviceNameToUse } : {})
          };
          workerWindow.webContents.print(primaryOptions, (success, failureReason) => {
            if (success || failureReason === 'Print job canceled') {
              finish({ success: Boolean(success), failureReason: failureReason || null });
              return;
            }
            const fallbackOptions = {
              silent: true,
              ...(deviceNameToUse ? { deviceName: deviceNameToUse } : {})
            };
            workerWindow.webContents.print(fallbackOptions, (retryOk, retryReason) => {
              finish({
                success: Boolean(retryOk),
                failureReason: retryOk ? null : (retryReason || failureReason || 'Driver rejected print job'),
                retriedMinimalOptions: true
              });
            });
          });
        });

        workerWindow.loadFile(job.htmlPath).catch((err) => {
          finish({ success: false, failureReason: err?.message || 'Failed to load print template' });
        });
      });
    } catch (err) {
      workerResult = { success: false, failureReason: err?.message || 'Print worker error' };
    } finally {
      try {
        fs.writeFileSync(`${printWorkerJobPath}.result.json`, JSON.stringify(workerResult), 'utf8');
      } catch { /* ignore */ }
      // Give Chromium a brief beat to flush spooler teardown before closing the window and exiting
      setTimeout(() => {
        try {
          if (workerWindow && !workerWindow.isDestroyed()) workerWindow.destroy();
        } catch { /* ignore */ }
        try {
          fs.rmSync(app.getPath('userData'), { recursive: true, force: true });
        } catch { /* ignore */ }
        app.exit(0);
      }, 250);
    }
    return;
  }

  startBackgroundProcesses();
  createWindow();

  // Configure autoUpdater logging
  autoUpdater.logger = log;
  autoUpdater.logger.transports.file.level = 'info';
  
  // Disable auto download so user can initiate it via UI
  autoUpdater.autoDownload = false;

  if (!isDev) {
    log.info('AutoUpdater initialized, waiting for renderer to request check...');
  }

  // Forward auto-updater events to renderer
  autoUpdater.on('update-available', (info) => {
    log.info('Update available:', info);
    mainWindow?.webContents.send('update-available', info);
  });

  autoUpdater.on('update-not-available', (info) => {
    log.info('No update available:', info);
    mainWindow?.webContents.send('update-not-available', info);
  });

  autoUpdater.on('download-progress', (progressObj) => {
    // throttle logging to avoid spam
    mainWindow?.webContents.send('update-progress', progressObj);
  });

  autoUpdater.on('update-downloaded', (info) => {
    log.info('Update downloaded');
    mainWindow?.webContents.send('update-downloaded', info);
  });

  autoUpdater.on('error', (err) => {
    log.error('Error in auto-updater:', err);
    mainWindow?.webContents.send('update-error', err.message);
  });

  // Handle IPC commands from renderer
  ipcMain.on('check-for-updates', () => {
    log.info('Renderer requested update check');
    if (isDev) {
      // electron-updater is a no-op in dev (no packaged app to compare against) — report
      // "up to date" immediately instead of leaving the Settings > Updates UI stuck on
      // "Checking..." forever with no event ever arriving.
      mainWindow?.webContents.send('update-not-available');
      return;
    }
    autoUpdater.checkForUpdates();
  });

  ipcMain.handle('get-app-version', () => app.getVersion());

  ipcMain.on('start-download', () => {
    log.info('Starting update download via IPC');
    autoUpdater.downloadUpdate();
  });

  ipcMain.on('install-update', () => {
    log.info('Installing update via IPC (Silent)');
    autoUpdater.quitAndInstall(true, true);
  });

  // "Remember me" credential storage — the password is encrypted via safeStorage (Windows
  // DPAPI, tied to this OS user account) before it ever touches disk, not stored in plaintext.
  const credentialsPath = path.join(app.getPath('userData'), 'saved_credentials.dat');

  ipcMain.handle('save-credentials', (event, email, password) => {
    if (!safeStorage.isEncryptionAvailable()) return false;
    const encrypted = safeStorage.encryptString(password);
    fs.writeFileSync(credentialsPath, JSON.stringify({ email, password: encrypted.toString('base64') }));
    return true;
  });

  ipcMain.handle('load-credentials', () => {
    try {
      if (!fs.existsSync(credentialsPath) || !safeStorage.isEncryptionAvailable()) return null;
      const { email, password } = JSON.parse(fs.readFileSync(credentialsPath, 'utf-8'));
      return { email, password: safeStorage.decryptString(Buffer.from(password, 'base64')) };
    } catch (err) {
      console.error('Failed to load saved credentials:', err);
      return null;
    }
  });

  ipcMain.handle('clear-credentials', () => {
    try {
      if (fs.existsSync(credentialsPath)) fs.unlinkSync(credentialsPath);
    } catch (err) {
      console.error('Failed to clear saved credentials:', err);
    }
    return true;
  });

  // Device identity for the 5-device session cap. Previously stored only in the renderer's
  // localStorage, which meant a reinstall or "clear app data" minted a brand-new device_id —
  // the old active_sessions row for this physical machine was never cleaned up, silently
  // eating one of the account's 5 slots forever. Persisting it in userData survives all of
  // that, so the same physical install keeps the same identity across reinstalls/updates.
  const deviceIdPath = path.join(app.getPath('userData'), 'device_id.txt');

  ipcMain.handle('get-device-id', (event, existingLocalStorageId) => {
    try {
      if (fs.existsSync(deviceIdPath)) {
        return fs.readFileSync(deviceIdPath, 'utf-8').trim();
      }
      // First run on this install: adopt whatever localStorage already had (an existing
      // installation upgrading to this version) instead of minting a fresh identity, so it
      // doesn't burn a new slot for a device that already had one.
      const id = existingLocalStorageId || crypto.randomUUID();
      fs.writeFileSync(deviceIdPath, id);
      return id;
    } catch (err) {
      console.error('Failed to get/create persistent device id:', err);
      return existingLocalStorageId || crypto.randomUUID();
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });

  // Silent Printing IPC handlers (two-way invoke with error reporting & logo pre-caching)
  const logoCacheMap = new Map();

  async function resolveRemoteLogoToFileUrl(remoteUrl, fallbackLocalUrl) {
    if (logoCacheMap.has(remoteUrl)) {
      const cached = logoCacheMap.get(remoteUrl);
      if (fs.existsSync(cached)) return pathToFileURL(cached).href;
    }
    try {
      const controller = new AbortController();
      const fetchTimeout = setTimeout(() => controller.abort(), 2500);
      const res = await fetch(remoteUrl, { signal: controller.signal });
      clearTimeout(fetchTimeout);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const contentType = res.headers.get('content-type') || 'image/png';
      const ext = contentType.includes('jpeg') || contentType.includes('jpg') ? 'jpg' : 'png';
      const hash = crypto.createHash('sha1').update(remoteUrl).digest('hex').slice(0, 12);
      const cachePath = path.join(app.getPath('userData'), `receipt_logo_${hash}.${ext}`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(cachePath, buf);
      logoCacheMap.set(remoteUrl, cachePath);
      return pathToFileURL(cachePath).href;
    } catch (err) {
      log.warn('Receipt logo fetch failed/timed out, using bundled fallback:', err?.message || err);
      return fallbackLocalUrl;
    }
  }

  async function preparePrintHtml(rawHtml) {
    const assetDir = isDev ? path.join(__dirname, '../public/') : path.join(__dirname, '../dist/');
    const baseHref = pathToFileURL(assetDir).href;
    const localLogoPath = path.join(assetDir, 'logo.png');
    const fallbackLogoUrl = fs.existsSync(localLogoPath) ? pathToFileURL(localLogoPath).href : '';

    let html = String(rawHtml || '');
    // Pre-cache any remote logo URL so did-finish-load never blocks on slow cafe internet
    const remoteImgMatch = html.match(/<img\b[^>]*\bsrc\s*=\s*"(https?:\/\/[^"]+)"/i);
    if (remoteImgMatch && remoteImgMatch[1]) {
      const remoteUrl = remoteImgMatch[1];
      const localUrl = await resolveRemoteLogoToFileUrl(remoteUrl, fallbackLogoUrl);
      html = html.split(`"${remoteUrl}"`).join(`"${localUrl}"`);
    }

    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/<head[^>]*>/i, (m) => `${m}\n<base href="${baseHref}" />`);
    } else {
      html = `<head><base href="${baseHref}" /></head>${html}`;
    }
    return html;
  }

  // Renderer -> Main persistent log bridge
  ipcMain.on('write-log', (_event, payload) => {
    const level = payload?.level === 'error' ? 'error' : payload?.level === 'warn' ? 'warn' : 'info';
    const scope = payload?.scope || 'renderer';
    const message = payload?.message || '';
    const context = payload?.context;
    const line = context ? `[${scope}] ${message} ${JSON.stringify(context)}` : `[${scope}] ${message}`;
    log[level](line);
  });

  function getWindowsPrintDiagnostics(installedPrinters, requestedDevice, deviceNameToUse) {
    const base = {
      requestedDevice: requestedDevice || null,
      resolvedDevice: deviceNameToUse || '(OS default)',
      installedPrinters: (installedPrinters || []).map(p => p.name),
    };
    if (process.platform !== 'win32') return Promise.resolve(base);

    return new Promise((resolve) => {
      const ps = [
        '$printers = @(Get-CimInstance Win32_Printer | Select-Object Name, Default, WorkOffline, PrinterStatus, PortName, DriverName);',
        '$jobs = @(Get-CimInstance Win32_PrintJob | Select-Object JobId, Document, Name, JobStatus, Status);',
        '@{ printers = $printers; jobs = $jobs } | ConvertTo-Json -Depth 3 -Compress'
      ].join(' ');
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 6000 }, (err, stdout, stderr) => {
        if (err || !stdout) {
          resolve({
            ...base,
            win32QueryError: err?.message || 'empty',
            win32QueryKilled: Boolean(err?.killed),
            ...(stderr ? { win32Stderr: String(stderr).trim().slice(0, 300) } : {})
          });
          return;
        }
        try {
          resolve({ ...base, windows: JSON.parse(stdout.trim()) });
        } catch {
          resolve({ ...base, win32Raw: stdout.trim().slice(0, 500) });
        }
      });
    });
  }

  ipcMain.handle('get-printers', async () => {
    try {
      if (!mainWindow || mainWindow.isDestroyed()) return [];
      const printers = await mainWindow.webContents.getPrintersAsync();
      return (printers || []).map(p => ({ name: p.name, displayName: p.displayName || p.name }));
    } catch (err) {
      log.error('Failed to list printers:', err);
      return [];
    }
  });

  // Serialize print jobs so rapid KOT + Bill clicks never race each other on the USB printer
  let printQueue = Promise.resolve();

  function runPrintPassWorker(htmlToPrint, deviceNameToUse, timeoutMs = 15000) {
    return new Promise((resolve) => {
      const token = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const htmlPath = path.join(os.tmpdir(), `dineovo-print-${token}.html`);
      const jobPath = path.join(os.tmpdir(), `dineovo-print-job-${token}.json`);
      const resultPath = `${jobPath}.result.json`;

      const cleanup = () => {
        fs.unlink(htmlPath, () => {});
        fs.unlink(jobPath, () => {});
        fs.unlink(resultPath, () => {});
      };

      try {
        fs.writeFileSync(htmlPath, htmlToPrint, 'utf8');
        fs.writeFileSync(jobPath, JSON.stringify({ htmlPath, deviceNameToUse, timeoutMs }), 'utf8');
      } catch (err) {
        cleanup();
        resolve({ success: false, failureReason: err?.message || 'Failed to stage print job' });
        return;
      }

      const workerArgs = isDev
        ? [app.getAppPath(), `--print-worker=${jobPath}`]
        : [`--print-worker=${jobPath}`];
      const workerEnv = { ...process.env };
      delete workerEnv.ELECTRON_RUN_AS_NODE;

      let settled = false;
      let child = null;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimeout);
        cleanup();
        resolve(res);
      };

      const hardTimeout = setTimeout(() => {
        log.error('Print worker timed out waiting for OS printer, terminating worker');
        try {
          if (child && !child.killed) child.kill();
        } catch { /* ignore */ }
        finish({
          success: false,
          timedOut: true,
          failureReason: 'Print timed out — check Windows default printer or print queue.'
        });
      }, timeoutMs + 5000);

      try {
        child = spawn(process.execPath, workerArgs, {
          env: workerEnv,
          stdio: 'ignore',
          windowsHide: true
        });
      } catch (err) {
        log.error('Failed to spawn print worker:', err);
        finish({ success: false, failureReason: err?.message || 'Failed to start print worker' });
        return;
      }

      child.on('error', (err) => {
        log.error('Print worker process error:', err);
        finish({ success: false, failureReason: err?.message || 'Print worker process error' });
      });

      child.on('exit', (code) => {
        let parsed = null;
        try {
          if (fs.existsSync(resultPath)) {
            parsed = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
          }
        } catch { /* ignore */ }

        if (parsed) {
          if (parsed.retriedMinimalOptions) {
            if (parsed.success) {
              log.info('Silent print succeeded on minimal-options retry for', deviceNameToUse || '(OS default)');
            } else {
              log.error('Silent print failed after minimal-options retry:', parsed.failureReason, 'deviceName=', deviceNameToUse || '(OS default)');
            }
          } else if (!parsed.success) {
            log.error('Silent print failed:', parsed.failureReason, 'deviceName=', deviceNameToUse || '(OS default)');
          }
          finish(parsed);
          return;
        }

        log.error('Print worker exited without result, code=', code);
        finish({ success: false, failureReason: `Print worker exited unexpectedly (code ${code ?? 'unknown'})` });
      });
    });
  }

  ipcMain.handle('print-silent', (_event, payload) => {
    const task = async () => {
      const htmlContent = typeof payload === 'string' ? payload : payload?.htmlContent;
      const requestedDevice = typeof payload === 'object' && payload?.deviceName ? String(payload.deviceName).trim() : '';

      if (!htmlContent) {
        return { success: false, failureReason: 'Empty print content' };
      }

      try {
        const preparedHtml = await preparePrintHtml(htmlContent);

        // Validate requested printer if configured so a stale/unplugged name falls back cleanly or errors clearly
        const installed = mainWindow && !mainWindow.isDestroyed()
          ? await mainWindow.webContents.getPrintersAsync().catch(() => [])
          : [];
        let deviceNameToUse = '';
        if (requestedDevice) {
          if (installed.some(p => p.name === requestedDevice)) {
            deviceNameToUse = requestedDevice;
          } else {
            log.warn(`Configured printer "${requestedDevice}" not found; falling back to Windows default printer.`);
          }
        }

        let printResult = await runPrintPassWorker(preparedHtml, deviceNameToUse);

        // Only retry without images if the driver actively rejected the job (not on a spooler timeout,
        // so a stalled Windows queue doesn't wait another 15+ seconds).
        if (
          !printResult.success &&
          !printResult.timedOut &&
          printResult.failureReason !== 'Print job canceled' &&
          /<img\b/i.test(preparedHtml)
        ) {
          log.warn('Print failed with image present, retrying without receipt logo image...');
          const textOnlyHtml = preparedHtml.replace(/<img\b[^>]*>/gi, '');
          const imgFreeResult = await runPrintPassWorker(textOnlyHtml, deviceNameToUse);
          printResult = {
            ...imgFreeResult,
            retriedMinimalOptions: Boolean(printResult.retriedMinimalOptions || imgFreeResult.retriedMinimalOptions),
            retriedWithoutImages: true,
          };
        }

        if (!printResult.success) {
          const diagnostics = await getWindowsPrintDiagnostics(installed, requestedDevice, deviceNameToUse);
          log.error('[print-diagnostics]', JSON.stringify(diagnostics));
          return { ...printResult, diagnostics };
        }
        return printResult;
      } catch (err) {
        log.error('Silent print exception:', err);
        return { success: false, failureReason: err?.message || 'Unexpected print error' };
      }
    };

    const queued = printQueue.then(task, task);
    printQueue = queued.catch(() => {});
    return queued;
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  // Clean up background processes when the app exits
  if (serverProcess) serverProcess.kill();
  if (syncProcess) syncProcess.kill();
});
