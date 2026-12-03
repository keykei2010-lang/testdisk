let app = null;
let BrowserWindow = null;
let dialog = null;
let ipcMain = null;
try {
  ({ app, BrowserWindow, dialog, ipcMain } = require('electron'));
} catch {
  // Allows loading and unit-testing pure Node recovery functions outside Electron runtime
}
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const {
  normalizeSectorSize,
  detectSectorSizeSync,
  readAlignedSync,
  readAlignedResilientSync,
  FATAL_IO_ERRNOS,
} = require('./alignedIoCjs.cjs');
const {
  getEngineCapabilitiesSync,
  checkWindowsIsAdmin,
  getCurrentUserWindowsSid,
  runMmlsPartitions,
  runTskFlsScan,
  extractTskInodeToFile,
  readTskInodeHead,
  identifyBufferHeadCjs,
  runFidentifyPaths,
  probeVideoFrameWithFfmpeg,
  ffmpegRepairVideoFile,
} = require('./enginesHelper.cjs');
const {
  repairMp4BufferCjs,
  repairMp4StreamingFileCjs,
  repairJpegBufferCjs,
  repairPngBufferCjs,
  repairAviBufferCjs,
  extractEmbeddedJpegCjs,
  stitchFragmentedVideosFromFdAsyncCjs,
} = require('./mediaRepairCjs.cjs');
const { repairNonMediaBufferCjs } = require('./documentRepairCjs.cjs');
const {
  buildNtfsVolumeScanPlanCjs,
  filterAndTagEmptiedRecycleEntriesCjs,
  isRecycleBinEntryName,
  rePairDeletedRecycleRecordsCjs,
} = require('./recycleBinCjs.cjs');
const { readOrDecompressNtfsCompressedRunsSync } = require('./ntfsLznt1Cjs.cjs');

const activeScans = new Map();
const activeLocationScans = new Map();
const activeCrcHydrations = new Map();
const authorizedIpcDevicePaths = new Set();
const authorizedIpcFilePaths = new Set();
const authorizedIpcFolderRoots = new Set();

function withTrailingSep(p, sep = path.sep) {
  const s = String(p || '');
  if (!s) return s;
  return s.endsWith(sep) ? s : s + sep;
}

function isRawDeviceOrVolumePath(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const t = rawPath.trim();
  return (
    /^\\\\\.\\PhysicalDrive\d+$/i.test(t) ||
    /^\\\\\.\\[A-Za-z]:$/i.test(t) ||
    /^\\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy\d+(?:\\.*)?$/i.test(t) ||
    /^\\\\\?\\Volume\{[^}]+\}(?:\\.*)?$/i.test(t)
  );
}

function normalizeIpcSourceKey(rawPath, platform = process.platform, lstatFn = fs.lstatSync, realpathFn = realpathNativeSafe) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return '';
  if (isRawDeviceOrVolumePath(trimmed)) {
    return trimmed.replace(/\\+$/, '').toLowerCase();
  }
  const pathApi = platform === 'win32' ? path.win32 : path;
  const resolved = pathApi.resolve(trimmed);
  const canon =
    platform === process.platform
      ? canonicalizePathWithRealpath(resolved, pathApi, lstatFn, realpathFn)
      : resolved;
  return platform === 'win32' ? canon.toLowerCase() : canon;
}

function registerAuthorizedIpcPath(rawPath, kind = 'auto', platform = process.platform) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const norm = normalizeIpcSourceKey(rawPath, platform);
  if (!norm) return '';
  if (kind === 'folder') {
    authorizedIpcFolderRoots.add(norm);
  } else if (kind === 'device' || isRawDeviceOrVolumePath(rawPath.trim())) {
    authorizedIpcDevicePaths.add(norm);
  } else {
    authorizedIpcFilePaths.add(norm);
  }
  return norm;
}

function clearAuthorizedIpcPaths() {
  authorizedIpcDevicePaths.clear();
  authorizedIpcFilePaths.clear();
  authorizedIpcFolderRoots.clear();
}

function isAuthorizedIpcSourcePath(
  rawPath,
  { kind = 'any', platform = process.platform, lstatFn = fs.lstatSync, realpathFn = realpathNativeSafe } = {},
) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  const trimmed = rawPath.trim();
  if (trimmed.includes('\0')) return false;
  const pathApi = platform === 'win32' ? path.win32 : path;
  const norm = normalizeIpcSourceKey(trimmed, platform, lstatFn, realpathFn);
  if (!norm) return false;
  if (authorizedIpcDevicePaths.has(norm)) {
    return kind !== 'folder';
  }
  if (kind !== 'folder' && authorizedIpcFilePaths.has(norm)) {
    return true;
  }
  for (const root of authorizedIpcFolderRoots) {
    if (norm === root) return true;
    if (kind !== 'folder' && norm.startsWith(withTrailingSep(root, pathApi.sep))) {
      return true;
    }
  }
  return false;
}

function collidesWithSourcePath(candidatePath, sourcePath, platform = process.platform, lstatFn = fs.lstatSync, realpathFn = realpathNativeSafe) {
  if (!candidatePath || !sourcePath) return false;
  if (isRawDeviceOrVolumePath(String(sourcePath))) return false;
  const normCand = normalizeIpcSourceKey(candidatePath, platform, lstatFn, realpathFn);
  const normSrc = normalizeIpcSourceKey(sourcePath, platform, lstatFn, realpathFn);
  if (normCand && normSrc && normCand === normSrc) return true;
  if (platform === process.platform) {
    return sameExistingFileInode(candidatePath, sourcePath, lstatFn);
  }
  return false;
}

function cancelAndTerminateScanState(state, immediate = false) {
  if (!state) return;
  state.cancelled = true;
  if (state.ctrl) {
    try {
      Atomics.store(state.ctrl, 0, 2);
      Atomics.notify(state.ctrl, 0);
    } catch {
      // ignore SharedArrayBuffer notification error
    }
  }
  if (state.terminateTimer) {
    clearTimeout(state.terminateTimer);
    state.terminateTimer = null;
  }
  const terminateWorkers = () => {
    if (state.workers && state.workers.size > 0) {
      for (const worker of Array.from(state.workers)) {
        try {
          Promise.resolve(worker.terminate()).catch(() => {});
        } catch {
          // ignore worker termination error
        }
      }
      state.workers.clear();
    }
  };
  if (immediate) {
    terminateWorkers();
  } else if (state.workers && state.workers.size > 0) {
    state.terminateTimer = setTimeout(terminateWorkers, 1500);
    if (typeof state.terminateTimer.unref === 'function') state.terminateTimer.unref();
  }
}

function shutdownAllActiveScans() {
  for (const st of activeScans.values()) {
    cancelAndTerminateScanState(st, true);
  }
  for (const loc of activeLocationScans.values()) {
    if (loc) loc.cancelled = true;
  }
  for (const hyd of activeCrcHydrations.values()) {
    if (hyd) hyd.cancelled = true;
  }
}
const WINDOWS_EPOCH_DIFF_MS = 11644473600000;
const NTFS_BITMAP_MAX_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_MFT_RECORDS = 2500000;
const DEFAULT_MAX_HUNT_RECORDS = 2500000;
const DEFAULT_MAX_HUNT_RECORDS_FULL = 10000000;
const DEFAULT_LOST_PART_MIB_PROBES = 16384;
const IN_MEMORY_REPAIR_LIMIT_BYTES = 64 * 1024 * 1024;

function getReadableFdSizeSafe(fd, fallback = Number.MAX_SAFE_INTEGER) {
  try {
    const stat = fs.fstatSync(fd);
    return Number.isFinite(stat?.size) && stat.size > 0 ? stat.size : fallback;
  } catch {
    // Raw Windows block devices (e.g. \\.\PhysicalDriveN) throw EISDIR on fstatSync
    return fallback;
  }
}

const CRC32_TABLE_CJS = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE_CJS[n] = c >>> 0;
}

function computeCrc32Cjs(buf, len = 65536) {
  if (!buf || buf.length === 0) return 0;
  let crc = 0xffffffff;
  const end = Math.min(buf.length, len);
  for (let i = 0; i < end; i++) {
    crc = CRC32_TABLE_CJS[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const ZIP_CONTAINER_EXTS_CJS = new Set([
  'docx',
  'xlsx',
  'pptx',
  'odt',
  'ods',
  'odp',
  'epub',
  'apk',
  'jar',
  'kra',
  'ora',
  'kmz',
  'xps',
  'zip',
]);
const OLE2_CONTAINER_EXTS_CJS = new Set(['doc', 'xls', 'ppt', 'msi', 'msg', 'pub']);
const NON_MEDIA_REPAIR_EXTS_CJS = new Set([
  'zip', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'epub', 'apk', 'jar', 'kra', 'ora', 'kmz',
  'aep', 'sqlite', 'db', 'sqlite3', 'psd', 'psb', 'pdf',
  'doc', 'xls', 'ppt', 'msg', 'msi', 'pst', 'ost', 'rpa',
  'aepx', 'xml', 'svg', 'html', 'htm', 'json', 'rpy', 'txt', 'py', 'ini', 'csv', 'sql', 'eml', 'rtf',
  'tar', 'gz', 'mp3', 'flac',
]);

function detectMagicExtFromHeadCjs(buf) {
  return identifyBufferHeadCjs(buf);
}

function resolvePreferredFilenameCjs(filename, detectedExt) {
  const cleanDetected = String(detectedExt || '').trim().toLowerCase().replace(/^\./, '');
  if (!cleanDetected || cleanDetected === 'unknown' || cleanDetected === 'bin') return filename;
  const lastDot = filename.lastIndexOf('.');
  const curExt = lastDot > 0 ? filename.slice(lastDot + 1).toLowerCase() : '';
  const stem = lastDot > 0 ? filename.slice(0, lastDot) : filename;
  if (!curExt || curExt === 'bin' || curExt === 'unknown' || curExt === 'tmp') {
    return `${stem}.${cleanDetected}`;
  }
  if (curExt === cleanDetected) return filename;
  if ((curExt === 'jpeg' && cleanDetected === 'jpg') || (curExt === 'jpg' && cleanDetected === 'jpeg')) return filename;
  if ((curExt === 'tiff' && cleanDetected === 'tif') || (curExt === 'tif' && cleanDetected === 'tiff')) return filename;
  if ((curExt === 'ost' && cleanDetected === 'pst') || (curExt === 'pst' && cleanDetected === 'ost')) return filename;
  if (cleanDetected === 'sqlite' && (curExt === 'db' || curExt === 'sqlite3')) return filename;
  if (cleanDetected === 'xml' && ['svg', 'aepx', 'html', 'htm'].includes(curExt)) return filename;
  if (cleanDetected === 'zip' && ZIP_CONTAINER_EXTS_CJS.has(curExt)) return filename;
  if (cleanDetected === 'doc' && OLE2_CONTAINER_EXTS_CJS.has(curExt)) return filename;
  return `${stem}.${cleanDetected}`;
}

function runPowerShellJson(script, envPatch = null) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        timeout: 15000,
        env: envPatch ? { ...process.env, ...envPatch } : process.env,
      },
      (err, stdout) => {
        if (err || !stdout || !stdout.trim()) {
          resolve([]);
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          resolve(Array.isArray(parsed) ? parsed : [parsed]);
        } catch {
          resolve([]);
        }
      },
    );
  });
}

function truncateCodePoints(str, maxCodeUnits) {
  let out = '';
  for (const ch of str) {
    if (out.length + ch.length > maxCodeUnits) break;
    out += ch;
  }
  return out;
}

function sanitizeWinFilename(rawName) {
  const cleaned = String(rawName ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^[ ]+|[. ]+$/g, '');
  if (!cleaned) return 'recovered_file';

  const lastDot = cleaned.lastIndexOf('.');
  let rawStem = cleaned;
  let rawExt = '';
  if (lastDot > 0 && lastDot < cleaned.length - 1 && cleaned.length - lastDot <= 21) {
    rawStem = cleaned.slice(0, lastDot);
    rawExt = cleaned.slice(lastDot + 1).replace(/[. ]+/g, '').replace(/[^a-zA-Z0-9_+~-]+/g, '_');
  }

  let stem = rawStem.replace(/[. ]+$/g, '');
  if (!stem) stem = 'recovered_file';
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(stem)) {
    stem = `_${stem}`;
  }

  const extSuffix = rawExt ? `.${rawExt}` : '';
  const maxStemUnits = Math.max(1, 240 - extSuffix.length);
  stem = truncateCodePoints(stem, maxStemUnits).replace(/[. ]+$/g, '');
  if (!stem) stem = 'recovered_file';
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(stem)) {
    stem = truncateCodePoints(`_${stem}`, maxStemUnits).replace(/[. ]+$/g, '') || '_file';
  }
  return `${stem}${extSuffix}`.replace(/[. ]+$/g, '') || 'recovered_file';
}

function appendWinFilenameSuffix(filename, suffix = '_repaired', fallbackExt = '') {
  const clean = sanitizeWinFilename(filename || (fallbackExt ? `repaired.${fallbackExt}` : 'repaired'));
  const dot = clean.lastIndexOf('.');
  if (dot > 0) {
    return `${clean.slice(0, dot)}${suffix}${clean.slice(dot)}`;
  }
  const ext = String(fallbackExt || '').replace(/^\./, '').trim();
  return ext ? `${clean}${suffix}.${ext}` : `${clean}${suffix}`;
}

function readHeaderSample(filePath, maxBytes = 65536) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const len = Math.min(stat.size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, 0);
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sample: new Uint8Array(buf.buffer, buf.byteOffset, bytesRead),
    };
  } finally {
    fs.closeSync(fd);
  }
}

async function readHeaderSampleAsync(filePath, maxBytes = 65536) {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    const len = Math.min(stat.size, maxBytes);
    if (len <= 0) {
      return { size: stat.size, mtimeMs: stat.mtimeMs, sample: new Uint8Array(0) };
    }
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await handle.read(buf, 0, len, 0);
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sample: new Uint8Array(buf.buffer, buf.byteOffset, bytesRead),
    };
  } finally {
    await handle.close();
  }
}

function parseRecycleIFileBuffer(buf) {
  if (!buf || buf.length < 28) return null;
  const verLo = buf.readUInt32LE(0);
  const verHi = buf.readUInt32LE(4);
  if (verHi !== 0 || (verLo !== 1 && verLo !== 2)) return null;

  const sizeLo = buf.readUInt32LE(8);
  const sizeHi = buf.readUInt32LE(12);
  const originalSize = sizeHi * 4294967296 + sizeLo;

  const ftLo = buf.readUInt32LE(16);
  const ftHi = buf.readUInt32LE(20);
  const ticks = ftHi * 4294967296 + ftLo;
  const deletedAtMs = ticks > 0 ? Math.floor(ticks / 10000 - WINDOWS_EPOCH_DIFF_MS) : undefined;

  let originalPath = '';
  if (verLo === 1) {
    originalPath = buf.toString('utf16le', 24, Math.min(buf.length, 544)).split('\0')[0];
  } else {
    const charCount = buf.readUInt32LE(24);
    const end = Math.min(buf.length, 28 + charCount * 2);
    originalPath = buf.toString('utf16le', 28, end).split('\0')[0];
  }
  if (!originalPath) return null;
  return {
    originalSize,
    deletedAtMs,
    originalPath,
    originalName: path.basename(originalPath),
  };
}

function walkFolderEntries(dirPath, outList, maxFiles = 5000, recycleMeta = null, relPrefix = '', stats = null) {
  if (outList.length >= maxFiles) {
    if (stats) stats.truncated = true;
    return;
  }
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    if (stats && err?.code !== 'ENOENT') {
      stats.skippedDirs = (stats.skippedDirs || 0) + 1;
    }
    return;
  }

  for (const entry of entries) {
    if (outList.length >= maxFiles) {
      if (stats) stats.truncated = true;
      break;
    }
    const full = path.join(dirPath, entry.name);
    const childRel = relPrefix ? path.join(relPrefix, entry.name) : entry.name;
    if (entry.isDirectory()) {
      walkFolderEntries(full, outList, maxFiles, recycleMeta, childRel, stats);
    } else if (entry.isFile()) {
      try {
        const info = readHeaderSample(full, 65536);
        const ext = path.extname(entry.name).replace(/^\./, '').toLowerCase();
        const isRecycledChild = Boolean(recycleMeta);
        const origPath = isRecycledChild
          ? path.join(recycleMeta.originalPath, childRel)
          : relPrefix
            ? path.join(relPrefix, entry.name)
            : full;
        outList.push({
          id: `${isRecycledChild ? 'recycle' : 'folder'}-${full}`,
          filename: entry.name,
          originalPath: origPath,
          relPath: childRel,
          extensionHint: ext,
          size: info.size,
          modifiedAt: recycleMeta ? recycleMeta.deletedAtMs : info.mtimeMs,
          sourceKind: isRecycledChild ? 'recycle-bin' : 'folder',
          isDeleted: isRecycledChild,
          scanPhase: 'quick',
          offset: 0,
          sector: 0,
          devicePath: full,
          discoveryCrc32: computeCrc32Cjs(info.sample, info.sample.length),
          headerSample: info.sample,
        });
      } catch {
        if (stats) stats.skippedFiles = (stats.skippedFiles || 0) + 1;
      }
    }
  }
}

async function walkFolderEntriesAsync(
  dirPath,
  outList,
  maxFiles = 5000,
  recycleMeta = null,
  relPrefix = '',
  stats = null,
  yieldState = { ops: 0 },
  options = {},
) {
  if (yieldState?.cancelled) return;
  if (outList.length >= maxFiles) {
    if (stats) stats.truncated = true;
    return;
  }
  const skipHeaderSample = Boolean(options && options.skipHeaderSample);
  let entries;
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    if (stats && err?.code !== 'ENOENT') {
      stats.skippedDirs = (stats.skippedDirs || 0) + 1;
    }
    return;
  }

  for (const entry of entries) {
    if (yieldState?.cancelled) break;
    if (outList.length >= maxFiles) {
      if (stats) stats.truncated = true;
      break;
    }
    yieldState.ops = (yieldState.ops || 0) + 1;
    if (yieldState.ops % 48 === 0) {
      await new Promise((r) => setImmediate(r));
      if (yieldState?.cancelled) break;
    }
    const full = path.join(dirPath, entry.name);
    const childRel = relPrefix ? path.join(relPrefix, entry.name) : entry.name;
    if (entry.isDirectory()) {
      await walkFolderEntriesAsync(full, outList, maxFiles, recycleMeta, childRel, stats, yieldState, options);
    } else if (entry.isFile()) {
      try {
        let size = 0;
        let mtimeMs;
        let sample = new Uint8Array(0);
        let discoveryCrc32;
        if (skipHeaderSample) {
          const st = await fs.promises.stat(full);
          size = st.size;
          mtimeMs = st.mtimeMs;
        } else {
          const info = await readHeaderSampleAsync(full, 65536);
          size = info.size;
          mtimeMs = info.mtimeMs;
          sample = info.sample;
          discoveryCrc32 = sample.length > 0 ? computeCrc32Cjs(sample, sample.length) : undefined;
        }
        const ext = path.extname(entry.name).replace(/^\./, '').toLowerCase();
        const isRecycledChild = Boolean(recycleMeta);
        const origPath = isRecycledChild
          ? path.join(recycleMeta.originalPath, childRel)
          : relPrefix
            ? path.join(relPrefix, entry.name)
            : full;
        const item = {
          id: `${isRecycledChild ? 'recycle' : 'folder'}-${full}`,
          filename: entry.name,
          originalPath: origPath,
          relPath: childRel,
          extensionHint: ext,
          size,
          modifiedAt: recycleMeta ? recycleMeta.deletedAtMs : mtimeMs,
          sourceKind: isRecycledChild ? 'recycle-bin' : 'folder',
          isDeleted: isRecycledChild,
          scanPhase: 'quick',
          offset: 0,
          sector: 0,
          devicePath: full,
          needsHeaderSample: skipHeaderSample && size > 0 ? true : undefined,
          discoveryCrc32,
          headerSample: sample,
        };
        outList.push(item);
        if (typeof yieldState?.onEntry === 'function') yieldState.onEntry(item);
      } catch {
        if (stats) stats.skippedFiles = (stats.skippedFiles || 0) + 1;
      }
    }
  }
}

function scanRecycleDir(recycleRoot, outList, maxFiles = 5000, preferredSid = null, stats = null) {
  if (!fs.existsSync(recycleRoot)) return;
  if (outList.length >= maxFiles) {
    if (stats) stats.truncated = true;
    return;
  }
  let sidDirs;
  try {
    sidDirs = fs.readdirSync(recycleRoot, { withFileTypes: true });
  } catch (err) {
    if (stats && err?.code !== 'ENOENT') {
      stats.skippedDirs = (stats.skippedDirs || 0) + 1;
    }
    return;
  }

  // Prioritize active user's SID folder first (Digger per-user SID scoping), then orphaned SIDs
  if (preferredSid) {
    sidDirs.sort((a, b) => {
      const aMatch = a.name.toUpperCase() === preferredSid.toUpperCase() ? 0 : 1;
      const bMatch = b.name.toUpperCase() === preferredSid.toUpperCase() ? 0 : 1;
      return aMatch - bMatch;
    });
  }

  for (const sid of sidDirs) {
    if (!sid.isDirectory()) continue;
    const sidPath = path.join(recycleRoot, sid.name);
    let files;
    try {
      files = fs.readdirSync(sidPath, { withFileTypes: true });
    } catch (err) {
      if (stats && err?.code !== 'ENOENT') {
        stats.skippedDirs = (stats.skippedDirs || 0) + 1;
      }
      continue;
    }

    const iMetaMap = new Map();
    for (const f of files) {
      if (f.isFile() && f.name.startsWith('$I')) {
        try {
          const iBuf = fs.readFileSync(path.join(sidPath, f.name));
          const meta = parseRecycleIFileBuffer(iBuf);
          if (meta) {
            iMetaMap.set(f.name.slice(2).toLowerCase(), meta);
          }
        } catch {
          if (stats) stats.skippedFiles = (stats.skippedFiles || 0) + 1;
        }
      }
    }

    for (const f of files) {
      if (!f.name.startsWith('$R')) continue;
      if (outList.length >= maxFiles) {
        if (stats) stats.truncated = true;
        break;
      }
      const fullR = path.join(sidPath, f.name);
      const key = f.name.slice(2).toLowerCase();
      const meta = iMetaMap.get(key) || null;

      if (f.isDirectory()) {
        walkFolderEntries(fullR, outList, maxFiles, meta, '', stats);
        continue;
      }
      try {
        const info = readHeaderSample(fullR, 65536);
        const name = meta?.originalName || f.name;
        const ext = path.extname(name).replace(/^\./, '').toLowerCase();
        outList.push({
          id: `recycle-${fullR}`,
          filename: name,
          originalPath: meta?.originalPath || fullR,
          extensionHint: ext,
          size: info.size,
          modifiedAt: meta?.deletedAtMs || info.mtimeMs,
          sourceKind: 'recycle-bin',
          isDeleted: true,
          scanPhase: 'quick',
          offset: 0,
          sector: 0,
          devicePath: fullR,
          discoveryCrc32: computeCrc32Cjs(info.sample, info.sample.length),
          headerSample: info.sample,
        });
      } catch {
        if (stats) stats.skippedFiles = (stats.skippedFiles || 0) + 1;
      }
    }
  }
}

async function scanRecycleDirAsync(
  recycleRoot,
  outList,
  maxFiles = 5000,
  preferredSid = null,
  stats = null,
  options = {},
) {
  const yieldState = options.yieldState || { ops: 0 };
  if (yieldState?.cancelled) return;
  if (!fs.existsSync(recycleRoot)) return;
  if (outList.length >= maxFiles) {
    if (stats) stats.truncated = true;
    return;
  }
  const skipHeaderSample = Boolean(options && options.skipHeaderSample);
  let sidDirs;
  try {
    sidDirs = await fs.promises.readdir(recycleRoot, { withFileTypes: true });
  } catch (err) {
    if (stats && err?.code !== 'ENOENT') {
      stats.skippedDirs = (stats.skippedDirs || 0) + 1;
    }
    return;
  }

  if (preferredSid) {
    sidDirs.sort((a, b) => {
      const aMatch = a.name.toUpperCase() === preferredSid.toUpperCase() ? 0 : 1;
      const bMatch = b.name.toUpperCase() === preferredSid.toUpperCase() ? 0 : 1;
      return aMatch - bMatch;
    });
  }

  for (const sid of sidDirs) {
    if (yieldState?.cancelled) break;
    if (!sid.isDirectory()) continue;
    const sidPath = path.join(recycleRoot, sid.name);
    let files;
    try {
      files = await fs.promises.readdir(sidPath, { withFileTypes: true });
    } catch (err) {
      if (stats && err?.code !== 'ENOENT') {
        stats.skippedDirs = (stats.skippedDirs || 0) + 1;
      }
      continue;
    }

    const iMetaMap = new Map();
    for (const f of files) {
      if (yieldState?.cancelled) break;
      if (f.isFile() && f.name.startsWith('$I')) {
        yieldState.ops = (yieldState.ops || 0) + 1;
        if (yieldState.ops % 48 === 0) {
          await new Promise((r) => setImmediate(r));
          if (yieldState?.cancelled) break;
        }
        try {
          const iInfo = await readHeaderSampleAsync(path.join(sidPath, f.name), 4096);
          const meta = parseRecycleIFileBuffer(Buffer.from(iInfo.sample));
          if (meta) {
            iMetaMap.set(f.name.slice(2).toLowerCase(), meta);
          }
        } catch {
          if (stats) stats.skippedFiles = (stats.skippedFiles || 0) + 1;
        }
      }
    }

    for (const f of files) {
      if (yieldState?.cancelled) break;
      if (!f.name.startsWith('$R')) continue;
      if (outList.length >= maxFiles) {
        if (stats) stats.truncated = true;
        break;
      }
      yieldState.ops = (yieldState.ops || 0) + 1;
      if (yieldState.ops % 48 === 0) {
        await new Promise((r) => setImmediate(r));
        if (yieldState?.cancelled) break;
      }
      const fullR = path.join(sidPath, f.name);
      const key = f.name.slice(2).toLowerCase();
      const meta = iMetaMap.get(key) || null;

      if (f.isDirectory()) {
        await walkFolderEntriesAsync(fullR, outList, maxFiles, meta, '', stats, yieldState, options);
        continue;
      }
      try {
        let size = 0;
        let mtimeMs;
        let sample = new Uint8Array(0);
        let discoveryCrc32;
        if (skipHeaderSample) {
          const st = await fs.promises.stat(fullR);
          size = st.size;
          mtimeMs = st.mtimeMs;
        } else {
          const info = await readHeaderSampleAsync(fullR, 65536);
          size = info.size;
          mtimeMs = info.mtimeMs;
          sample = info.sample;
          discoveryCrc32 = sample.length > 0 ? computeCrc32Cjs(sample, sample.length) : undefined;
        }
        const name = meta?.originalName || f.name;
        const ext = path.extname(name).replace(/^\./, '').toLowerCase();
        const item = {
          id: `recycle-${fullR}`,
          filename: name,
          originalPath: meta?.originalPath || fullR,
          extensionHint: ext,
          size,
          modifiedAt: meta?.deletedAtMs || mtimeMs,
          sourceKind: 'recycle-bin',
          isDeleted: true,
          scanPhase: 'quick',
          offset: 0,
          sector: 0,
          devicePath: fullR,
          needsHeaderSample: skipHeaderSample && size > 0 ? true : undefined,
          discoveryCrc32,
          headerSample: sample,
        };
        outList.push(item);
        if (typeof yieldState?.onEntry === 'function') yieldState.onEntry(item);
      } catch {
        if (stats) stats.skippedFiles = (stats.skippedFiles || 0) + 1;
      }
    }
  }
}

function inspectVolumeBootAtOffset(fd, limitBytes, sectorSize, startByte, totalBytesFromTable, detectedSecSize = sectorSize) {
  if (startByte < 0 || startByte + 512 > limitBytes) return null;
  const boot = Buffer.allocUnsafe(512);
  try {
    if (readAlignedSync(fd, boot, 0, 512, startByte, detectedSecSize) < 512) return null;
  } catch {
    return null;
  }
  if (boot[510] !== 0x55 || boot[511] !== 0xaa) return null;

  const oem = boot.toString('ascii', 3, 11);
  if (oem === '-FVE-FS-') {
    return {
      fsType: 'bitlocker',
      volStart: startByte,
      volEnd: Math.min(limitBytes, startByte + totalBytesFromTable),
      clusterBytes: 4096,
      sectorSize: detectedSecSize,
    };
  }

  if (oem === 'NTFS    ') {
    const bps = boot.readUInt16LE(11);
    const validBps = [512, 1024, 2048, 4096].includes(bps) ? bps : detectedSecSize;
    const spc = boot[13] || 8;
    const clusterBytes = Math.max(512, validBps * spc);
    const rawMft = boot.readInt8(64);
    const mftRecSize =
      rawMft < 0
        ? 1 << Math.min(12, Math.max(9, -rawMft))
        : Math.max(512, Math.min(4096, (rawMft || 1) * clusterBytes));
    const totalSectors = Number(boot.readBigUInt64LE(40));
    const ntfsTotalBytes =
      Number.isFinite(totalSectors) && totalSectors > 0 ? totalSectors * validBps : totalBytesFromTable;
    return {
      fsType: 'ntfs',
      volStart: startByte,
      volEnd: Math.min(limitBytes, startByte + Math.max(totalBytesFromTable || 0, ntfsTotalBytes || 0)),
      clusterBytes,
      sectorSize: Math.max(detectedSecSize, validBps),
      bps: validBps,
      totalSectors: Number.isFinite(totalSectors) && totalSectors > 0 ? totalSectors : 0,
      mftRecSize,
    };
  }

  if (oem === 'EXFAT   ') {
    const bpsShift = boot[108] >= 9 && boot[108] <= 12 ? boot[108] : 9;
    const spcShift = boot[109] <= 25 ? boot[109] : 3;
    const bps = 1 << bpsShift;
    const spc = 1 << spcShift;
    const clusterBytes = bps * spc;
    const heapOffset = startByte + boot.readUInt32LE(88) * bps;
    const rootCluster = boot.readUInt32LE(96) || 4;
    const rootDirOffset = heapOffset + (rootCluster - 2) * clusterBytes;
    return {
      fsType: 'exfat',
      volStart: startByte,
      volEnd: Math.min(limitBytes, startByte + totalBytesFromTable),
      clusterBytes,
      sectorSize: Math.max(detectedSecSize, bps),
      heapOffset,
      rootDirOffset,
      bootBuf: boot,
    };
  }

  const bps = boot.readUInt16LE(11);
  const spc = boot[13];
  const fatSz16 = boot.readUInt16LE(22);
  const sig32 = boot.toString('ascii', 82, 90).trim();
  if ([512, 1024, 2048, 4096].includes(bps) && spc > 0 && fatSz16 === 0 && sig32.startsWith('FAT32')) {
    return {
      fsType: 'fat32',
      volStart: startByte,
      volEnd: Math.min(limitBytes, startByte + totalBytesFromTable),
      clusterBytes: bps * spc,
      sectorSize: Math.max(detectedSecSize, bps),
      bps,
      bootBuf: boot,
    };
  }
  return null;
}

// Discover MBR + GPT partitions and probe NTFS / FAT32 / exFAT / BitLocker boot sectors
function detectVolumesFromDisk(fd, limitBytes, sectorSizeHint) {
  const volumes = [];
  const seenStarts = new Set();
  const sectorSize = sectorSizeHint
    ? normalizeSectorSize(sectorSizeHint)
    : detectSectorSizeSync(fd);

  const inspectBoot = (startByte, totalBytesFromTable, detectedSecSize = sectorSize) => {
    if (seenStarts.has(startByte)) return;
    const vol = inspectVolumeBootAtOffset(fd, limitBytes, sectorSize, startByte, totalBytesFromTable, detectedSecSize);
    if (vol) {
      seenStarts.add(startByte);
      volumes.push(vol);
    }
  };

  try {
    // Also detect partitionless logical volume handles (e.g. \\.\C:, \\.\D:, or raw partition .img)
    inspectBoot(0, limitBytes, sectorSize);

    const mbr = Buffer.allocUnsafe(512);
    if (readAlignedSync(fd, mbr, 0, 512, 0, sectorSize) === 512 && mbr[510] === 0x55 && mbr[511] === 0xaa) {
      let hasGptPmbr = false;
      for (let i = 0; i < 4; i++) {
        const off = 0x1be + i * 16;
        const sysInd = mbr[off + 4];
        const startLba = mbr.readUInt32LE(off + 8);
        const secCount = mbr.readUInt32LE(off + 12);
        if (sysInd === 0xee) hasGptPmbr = true;
        if (sysInd !== 0 && sysInd !== 0xee && startLba > 0 && secCount > 0) {
          inspectBoot(startLba * sectorSize, secCount * sectorSize, sectorSize);
        }
      }

      if (hasGptPmbr && limitBytes >= sectorSize * 2) {
        const gptHdr = Buffer.allocUnsafe(512);
        let lbaUnit = sectorSize;
        let hasGpt =
          readAlignedSync(fd, gptHdr, 0, 512, lbaUnit, sectorSize) === 512 &&
          gptHdr.toString('ascii', 0, 8) === 'EFI PART';
        if (!hasGpt && sectorSize !== 512 && limitBytes >= 1024) {
          lbaUnit = 512;
          hasGpt =
            readAlignedSync(fd, gptHdr, 0, 512, 512, sectorSize) === 512 &&
            gptHdr.toString('ascii', 0, 8) === 'EFI PART';
        }
        if (hasGpt) {
          const partLbaLo = gptHdr.readUInt32LE(72);
          const partLbaHi = gptHdr.readUInt32LE(76);
          const numEntries = Math.min(128, gptHdr.readUInt32LE(80));
          const entrySize = gptHdr.readUInt32LE(84) || 128;
          const tableOff = (partLbaHi * 4294967296 + partLbaLo) * lbaUnit;
          const tableBytes = numEntries * entrySize;
          if (tableOff + tableBytes <= limitBytes) {
            const tbl = Buffer.allocUnsafe(tableBytes);
            if (readAlignedSync(fd, tbl, 0, tableBytes, tableOff, sectorSize) === tableBytes) {
              for (let i = 0; i < numEntries; i++) {
                const eOff = i * entrySize;
                let nonZero = false;
                for (let j = 0; j < 16; j++) {
                  if (tbl[eOff + j] !== 0) {
                    nonZero = true;
                    break;
                  }
                }
                if (!nonZero) continue;
                const sLba = tbl.readUInt32LE(eOff + 32) + tbl.readUInt32LE(eOff + 36) * 4294967296;
                const eLba = tbl.readUInt32LE(eOff + 40) + tbl.readUInt32LE(eOff + 44) * 4294967296;
                if (eLba >= sLba && sLba > 0) {
                  inspectBoot(sLba * lbaUnit, (eLba - sLba + 1) * lbaUnit, sectorSize);
                }
              }
            }
          }
        }
      }
    }
  } catch {
    // ignore partition detection errors on unpartitioned raw images
  }

  return volumes;
}

/**
 * Bounded lost-partition boot-sector hunter.
 * Scans every sector up to 32 MiB; on larger drives (> 32 MiB), probes common MBR/GPT alignments
 * (LBA 34, 63, 64, ..., 65536), 64 KiB offsets up to 32 MiB, and sampled MiB boundaries up to maxScanBytes,
 * emitting explicit gap/cap warnings whenever stride sampling (> 1 MiB) or the GiB cap leaves gaps.
 */
function createLostPartitionFinder(fd, limitBytes, sectorSizeHint, maxScanBytes = 256 * 1024 * 1024 * 1024, maxMibProbes = DEFAULT_LOST_PART_MIB_PROBES) {
  const sectorSize = sectorSizeHint ? normalizeSectorSize(sectorSizeHint) : detectSectorSizeSync(fd);
  const cap = Math.min(limitBytes, maxScanBytes);
  const found = [];
  const warnings = [];
  const seenOffsets = new Set();
  const knownBackupOffsets = new Set();
  const adjacentProbes = [];
  const boot = Buffer.allocUnsafe(2048);

  const registerBackupOffsets = (volStart, fsType, bps, totalSecs = 0, volEnd = 0) => {
    if (!Number.isFinite(volStart) || !Number.isFinite(bps) || bps <= 0) return;
    if (fsType === 'ntfs' || fsType === 'NTFS') {
      if (totalSecs > 0) {
        knownBackupOffsets.add(volStart + totalSecs * bps);
        knownBackupOffsets.add(volStart + (totalSecs - 1) * bps);
      }
      if (volEnd > volStart + bps) {
        knownBackupOffsets.add(volEnd - bps);
      }
    } else if (fsType === 'fat32' || fsType === 'FAT32') {
      knownBackupOffsets.add(volStart + 6 * bps);
    }
  };

  const clampAndValidateSize = (off, rawSizeBytes, label, boundBytes = limitBytes) => {
    if (!Number.isFinite(rawSizeBytes) || rawSizeBytes <= 0 || rawSizeBytes > boundBytes * 16) {
      return null;
    }
    if (off + rawSizeBytes > boundBytes) {
      warnings.push(`${label} @ ${off} declares ${rawSizeBytes} B exceeding scan limit (${boundBytes} B); clamped.`);
      return Math.max(sectorSize, boundBytes - off);
    }
    return rawSizeBytes;
  };

  const inspectCandidate = (off, originLabel, allowBeyondCap = false) => {
    const startBound = allowBeyondCap ? limitBytes : cap;
    const bound = limitBytes;
    if (seenOffsets.has(off) || knownBackupOffsets.has(off) || off < 0 || off + 512 > startBound) return;
    let n = 0;
    try {
      const readLen = off + 2048 <= startBound ? 2048 : 512;
      n = readAlignedSync(fd, boot, 0, readLen, off, sectorSize);
    } catch {
      return;
    }
    if (n < 512) return;

    const lbaStart = Math.floor(off / sectorSize);
    const pushFound = (item) => {
      seenOffsets.add(off);
      found.push(item);
      if (item.sizeBytes >= sectorSize && adjacentProbes.length < 256) {
        const endRaw = off + item.sizeBytes;
        const endSec = Math.floor((endRaw + sectorSize - 1) / sectorSize) * sectorSize;
        const endMib = Math.ceil(endRaw / (1024 * 1024)) * 1024 * 1024;
        if (endSec > off && endSec + 512 <= bound && !seenOffsets.has(endSec) && !knownBackupOffsets.has(endSec)) {
          adjacentProbes.push({ off: endSec, label: `After LBA ${lbaStart}` });
        }
        if (endMib > endSec && endMib + 512 <= bound && !seenOffsets.has(endMib) && !knownBackupOffsets.has(endMib)) {
          adjacentProbes.push({ off: endMib, label: `MiB ${Math.floor(endMib / (1024 * 1024))}` });
        }
      }
    };

    // Check ext2/ext3/ext4 superblock at +1024 (magic 0xEF53 at +1080)
    if (n >= 1152 && boot.readUInt16LE(1024 + 56) === 0xef53) {
      const logBlk = boot.readUInt32LE(1024 + 24);
      const blkSize = 1024 << Math.min(4, logBlk);
      const blocksCount = boot.readUInt32LE(1024 + 4);
      const sizeBytes = clampAndValidateSize(off, blocksCount * blkSize, 'ext4', bound);
      if (sizeBytes) {
        const sectors = Math.max(1, Math.floor(sizeBytes / sectorSize));
        pushFound({
          id: `lost-ext4-${off}`,
          name: `ext4 Partition (${originLabel})`,
          typeCode: '0x83',
          typeName: 'Linux ext2/3/4',
          fsType: 'ext4',
          bootable: false,
          startLba: lbaStart,
          endLba: lbaStart + sectors - 1,
          sectors,
          sectorSize,
          startOffset: off,
          sizeBytes,
          status: 'Deleted / Lost',
        });
        return;
      }
    }

    if (boot[510] !== 0x55 || boot[511] !== 0xaa) return;

    const oem = boot.toString('ascii', 3, 11);
    if (oem === 'NTFS    ') {
      const bps = boot.readUInt16LE(11);
      if (![512, 1024, 2048, 4096].includes(bps)) return;
      const totalSecs = Number(boot.readBigUInt64LE(40));
      if (!Number.isFinite(totalSecs) || totalSecs < 64) return;
      registerBackupOffsets(off, 'ntfs', bps, totalSecs);
      const sizeBytes = clampAndValidateSize(off, totalSecs * bps, 'NTFS', bound);
      if (!sizeBytes) return;
      const sectors = Math.max(1, Math.floor(sizeBytes / sectorSize));
      pushFound({
        id: `lost-ntfs-${off}`,
        name: `NTFS Partition (${originLabel})`,
        typeCode: '0x07',
        typeName: 'NTFS / exFAT',
        fsType: 'NTFS',
        bootable: false,
        startLba: lbaStart,
        endLba: lbaStart + sectors - 1,
        sectors,
        sectorSize,
        startOffset: off,
        sizeBytes,
        status: 'Deleted / Lost',
      });
    } else if (oem === 'EXFAT   ') {
      const bps = 1 << Math.min(12, Math.max(9, boot[108] || 9));
      const volLen = Number(boot.readBigUInt64LE(72));
      if (!Number.isFinite(volLen) || volLen < 64) return;
      const sizeBytes = clampAndValidateSize(off, volLen * bps, 'exFAT', bound);
      if (!sizeBytes) return;
      const sectors = Math.max(1, Math.floor(sizeBytes / sectorSize));
      pushFound({
        id: `lost-exfat-${off}`,
        name: `exFAT Partition (${originLabel})`,
        typeCode: '0x07',
        typeName: 'NTFS / exFAT',
        fsType: 'exFAT',
        bootable: false,
        startLba: lbaStart,
        endLba: lbaStart + sectors - 1,
        sectors,
        sectorSize,
        startOffset: off,
        sizeBytes,
        status: 'Deleted / Lost',
      });
    } else if (oem === '-FVE-FS-') {
      const sizeBytes = Math.max(sectorSize, bound - off);
      const sectors = Math.max(1, Math.floor(sizeBytes / sectorSize));
      pushFound({
        id: `lost-fve-${off}`,
        name: `BitLocker Volume (${originLabel})`,
        typeCode: '0x07',
        typeName: 'BitLocker Encrypted',
        fsType: 'BitLocker',
        bootable: false,
        startLba: lbaStart,
        endLba: lbaStart + sectors - 1,
        sectors,
        sectorSize,
        startOffset: off,
        sizeBytes,
        status: 'Deleted / Lost',
      });
    } else {
      const bps = boot.readUInt16LE(11);
      const spc = boot[13];
      const fatSz16 = boot.readUInt16LE(22);
      const total16 = boot.readUInt16LE(19);
      const total32 = boot.readUInt32LE(32);
      const sig32 = boot.toString('ascii', 82, 90).trim();
      const sig16 = boot.toString('ascii', 54, 62).trim();
      if ([512, 1024, 2048, 4096].includes(bps) && spc > 0 && (spc & (spc - 1)) === 0) {
        if (fatSz16 === 0 && sig32.startsWith('FAT32') && total32 > 64) {
          registerBackupOffsets(off, 'fat32', bps);
          const sizeBytes = clampAndValidateSize(off, total32 * bps, 'FAT32', bound);
          if (!sizeBytes) return;
          const sectors = Math.max(1, Math.floor(sizeBytes / sectorSize));
          pushFound({
            id: `lost-fat32-${off}`,
            name: `FAT32 Partition (${originLabel})`,
            typeCode: '0x0C',
            typeName: 'FAT32 LBA',
            fsType: 'FAT32',
            bootable: false,
            startLba: lbaStart,
            endLba: lbaStart + sectors - 1,
            sectors,
            sectorSize,
            startOffset: off,
            sizeBytes,
            status: 'Deleted / Lost',
          });
        } else if (fatSz16 > 0 && /^FAT(12|16)?$/i.test(sig16) && (total16 || total32) > 32) {
          const secs16 = total16 > 0 ? total16 : total32;
          const sizeBytes = clampAndValidateSize(off, secs16 * bps, sig16 || 'FAT16', bound);
          if (!sizeBytes) return;
          const sectors = Math.max(1, Math.floor(sizeBytes / sectorSize));
          const labelFs = sig16.toUpperCase() === 'FAT12' ? 'FAT12' : 'FAT16';
          pushFound({
            id: `lost-fat16-${off}`,
            name: `${labelFs} Partition (${originLabel})`,
            typeCode: labelFs === 'FAT12' ? '0x01' : '0x06',
            typeName: labelFs,
            fsType: labelFs,
            bootable: false,
            startLba: lbaStart,
            endLba: lbaStart + sectors - 1,
            sectors,
            sectorSize,
            startOffset: off,
            sizeBytes,
            status: 'Deleted / Lost',
          });
        }
      }
    }
  };

  const probeBackupGptHeader = () => {
    if (limitBytes < sectorSize * 4) return;
    const hdrBuf = Buffer.allocUnsafe(512);
    const tryUnits = sectorSize === 512 ? [512] : [sectorSize, 512];
    for (const unit of tryUnits) {
      const hdrOff = limitBytes - unit;
      if (hdrOff < sectorSize * 2) continue;
      try {
        if (readAlignedSync(fd, hdrBuf, 0, 512, hdrOff, sectorSize) < 512) continue;
      } catch {
        continue;
      }
      if (hdrBuf.toString('ascii', 0, 8) !== 'EFI PART') continue;
      const partLbaLo = hdrBuf.readUInt32LE(72);
      const partLbaHi = hdrBuf.readUInt32LE(76);
      const numEntries = Math.min(128, hdrBuf.readUInt32LE(80));
      const entrySize = hdrBuf.readUInt32LE(84) || 128;
      const tableOff = (partLbaHi * 4294967296 + partLbaLo) * unit;
      const tableBytes = numEntries * entrySize;
      if (tableOff > 0 && tableBytes > 0 && tableOff + tableBytes <= limitBytes) {
        try {
          const tbl = Buffer.allocUnsafe(tableBytes);
          if (readAlignedSync(fd, tbl, 0, tableBytes, tableOff, sectorSize) === tableBytes) {
            for (let i = 0; i < numEntries; i++) {
              const eOff = i * entrySize;
              let nonZero = false;
              for (let j = 0; j < 16; j++) {
                if (tbl[eOff + j] !== 0) {
                  nonZero = true;
                  break;
                }
              }
              if (!nonZero) continue;
              const sLba = tbl.readUInt32LE(eOff + 32) + tbl.readUInt32LE(eOff + 36) * 4294967296;
              if (sLba > 0) {
                inspectCandidate(sLba * unit, 'Backup GPT', true);
              }
            }
          }
        } catch {
          // ignore unreadable backup GPT table
        }
      }
      break;
    }
  };

  // Seed already known MBR/GPT table partitions + Backup GPT header (recovers multi-TB GPT partitions even when MBR/LBA1 are wiped)
  const listedVolumes = detectVolumesFromDisk(fd, limitBytes, sectorSize);
  for (const v of listedVolumes) {
    registerBackupOffsets(v.volStart, v.fsType, v.bps || sectorSize, v.totalSectors || 0, v.volEnd || 0);
    inspectCandidate(v.volStart, v.volStart === 0 ? 'Volume Root' : 'Partition Table', true);
  }
  probeBackupGptHeader();

  // Probe well-known alignment LBAs across 512B and native sector sizes (LBA 34 GPT, 63, 128, 2048, etc.)
  const commonLbas = [34, 63, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536];
  for (const unit of sectorSize === 512 ? [512] : [512, sectorSize]) {
    for (const lba of commonLbas) {
      inspectCandidate(lba * unit, `LBA ${lba}`);
    }
  }

  return {
    sectorSize,
    cap,
    found,
    warnings,
    adjacentProbes,
    inspectCandidate,
    maxMibProbes: Math.max(2048, Number(maxMibProbes) || DEFAULT_LOST_PART_MIB_PROBES),
    finalize(strideMib, scanMode = 'adaptive') {
      while (adjacentProbes.length > 0) {
        const next = adjacentProbes.shift();
        inspectCandidate(next.off, next.label);
      }
      if (limitBytes > maxScanBytes) {
        const capGib = (maxScanBytes / (1024 * 1024 * 1024)).toFixed(1).replace(/\.0$/, '');
        const totalGib = (limitBytes / (1024 * 1024 * 1024)).toFixed(1).replace(/\.0$/, '');
        const coveredPct = ((cap / limitBytes) * 100).toFixed(1);
        warnings.push(
          `Lost-partition search stopped at ${capGib} GiB (${coveredPct}% of ${totalGib} GiB drive). Partitions starting beyond ${capGib} GiB (outside Backup GPT) were not probed.`,
        );
      }
      Object.defineProperties(found, {
        warnings: { value: warnings, enumerable: false },
        sectorSize: { value: sectorSize, enumerable: false },
        strideMib: { value: strideMib, enumerable: false },
        scanMode: { value: scanMode, enumerable: false },
        capBytes: { value: cap, enumerable: false },
      });
      return found;
    },
  };
}

function scanLostPartitionsFromFd(fd, limitBytes, sectorSizeHint, maxScanBytes = 256 * 1024 * 1024 * 1024, options = {}) {
  const lostScanMode = options.lostScanMode === 'full' ? 'full' : 'adaptive';
  const ctx = createLostPartitionFinder(fd, limitBytes, sectorSizeHint, maxScanBytes, options.maxMibProbes);
  const { cap, sectorSize, warnings, inspectCandidate, maxMibProbes } = ctx;
  let strideMib = 1;
  if (lostScanMode === 'full' || cap <= 32 * 1024 * 1024) {
    for (let off = sectorSize; off + 512 <= cap; off += sectorSize) {
      inspectCandidate(off, `LBA ${Math.floor(off / sectorSize)}`);
    }
  } else {
    const step64k = 65536;
    for (let off = step64k; off < Math.min(cap, 32 * 1024 * 1024); off += step64k) {
      inspectCandidate(off, `LBA ${Math.floor(off / sectorSize)}`);
    }
    const mib = 1024 * 1024;
    const totalMibs = Math.floor(cap / mib);
    strideMib = totalMibs <= maxMibProbes ? 1 : Math.max(2, Math.ceil(totalMibs / maxMibProbes));
    let probedMibs = 0;
    for (let m = 1; m <= totalMibs; m += strideMib) {
      probedMibs++;
      inspectCandidate(m * mib, `MiB ${m}`);
    }
    if (strideMib > 1) {
      const mibPct = totalMibs > 0 ? ((probedMibs / totalMibs) * 100).toFixed(2) : '0';
      const totalDriveMibs = Math.max(totalMibs, Math.floor(limitBytes / mib));
      const wholeDrivePct = totalDriveMibs > 0 ? ((probedMibs / totalDriveMibs) * 100).toFixed(2) : mibPct;
      warnings.push(
        `Lost-partition search sampled every ${strideMib} MiB above 32 MiB (${probedMibs.toLocaleString()} of ${totalMibs.toLocaleString()} MiB boundaries in searched range, ${mibPct}%; ${wholeDrivePct}% of whole-drive MiB offsets); unaligned or between-stride lost partitions beyond 32 MiB may not be detected.`,
      );
    }
  }
  return ctx.finalize(strideMib, lostScanMode);
}

async function scanLostPartitionsFromFdAsync(fd, limitBytes, sectorSizeHint, maxScanBytes = 256 * 1024 * 1024 * 1024, options = {}) {
  const lostScanMode = options.lostScanMode === 'full' ? 'full' : 'adaptive';
  const scanState = options.scanState || null;
  const ctx = createLostPartitionFinder(fd, limitBytes, sectorSizeHint, maxScanBytes, options.maxMibProbes);
  const { cap, sectorSize, warnings, inspectCandidate, maxMibProbes } = ctx;
  let strideMib = 1;
  let probeOps = 0;
  if (lostScanMode === 'full' || cap <= 32 * 1024 * 1024) {
    for (let off = sectorSize; off + 512 <= cap; off += sectorSize) {
      if (scanState?.cancelled) break;
      inspectCandidate(off, `LBA ${Math.floor(off / sectorSize)}`);
      probeOps++;
      if (probeOps % 512 === 0) await new Promise((r) => setImmediate(r));
    }
  } else {
    const step64k = 65536;
    for (let off = step64k; off < Math.min(cap, 32 * 1024 * 1024); off += step64k) {
      if (scanState?.cancelled) break;
      inspectCandidate(off, `LBA ${Math.floor(off / sectorSize)}`);
    }
    const mib = 1024 * 1024;
    const totalMibs = Math.floor(cap / mib);
    strideMib = totalMibs <= maxMibProbes ? 1 : Math.max(2, Math.ceil(totalMibs / maxMibProbes));
    let probedMibs = 0;
    for (let m = 1; m <= totalMibs; m += strideMib) {
      if (scanState?.cancelled) break;
      probedMibs++;
      inspectCandidate(m * mib, `MiB ${m}`);
      if (probedMibs % 512 === 0) await new Promise((r) => setImmediate(r));
    }
    if (strideMib > 1) {
      const mibPct = totalMibs > 0 ? ((probedMibs / totalMibs) * 100).toFixed(2) : '0';
      const totalDriveMibs = Math.max(totalMibs, Math.floor(limitBytes / mib));
      const wholeDrivePct = totalDriveMibs > 0 ? ((probedMibs / totalDriveMibs) * 100).toFixed(2) : mibPct;
      warnings.push(
        `Lost-partition search sampled every ${strideMib} MiB above 32 MiB (${probedMibs.toLocaleString()} of ${totalMibs.toLocaleString()} MiB boundaries in searched range, ${mibPct}%; ${wholeDrivePct}% of whole-drive MiB offsets); unaligned or between-stride lost partitions beyond 32 MiB may not be detected.`,
      );
    }
  }
  return ctx.finalize(strideMib, lostScanMode);
}

function dosDateTimeToMs(dateVal, timeVal) {
  if (!dateVal) return undefined;
  const year = 1980 + ((dateVal >> 9) & 0x7f);
  const month = Math.max(1, (dateVal >> 5) & 0x0f);
  const day = Math.max(1, dateVal & 0x1f);
  const hour = (timeVal >> 11) & 0x1f;
  const min = (timeVal >> 5) & 0x3f;
  const sec = (timeVal & 0x1f) * 2;
  const ms = Date.UTC(year, month - 1, day, hour, min, sec);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

function extractLfnCharsCjs(entry) {
  const offsets = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30];
  let out = '';
  for (const o of offsets) {
    const code = entry[o] | (entry[o + 1] << 8);
    if (code === 0x0000 || code === 0xffff) break;
    out += String.fromCharCode(code);
  }
  return out;
}

// Stream FAT32 directory clusters via sector-aligned reads to recover deleted + existing LFN files
function scanFat32VolumeFromFd(fd, devicePath, vol, limitBytes, includeExisting = false, maxEntries = 25000, options = {}) {
  const skipHeaderSample = Boolean(options && options.skipHeaderSample);
  const out = [];
  const warnings = [];
  Object.defineProperties(out, {
    warnings: { value: warnings, enumerable: false },
  });
  const boot = vol.bootBuf;
  if (!boot) return out;

  const sectorSize = vol.sectorSize || 512;
  const bps = boot.readUInt16LE(11) || 512;
  const spc = boot[13] || 8;
  const reserved = boot.readUInt16LE(14);
  const numFats = boot[16] || 2;
  const fatSz32 = boot.readUInt32LE(36);
  const rootCluster = boot.readUInt32LE(44) || 2;
  if (fatSz32 === 0) return out;

  const clusterBytes = bps * spc;
  const fatStart = vol.volStart + reserved * bps;
  const dataStart = fatStart + numFats * fatSz32 * bps;

  // Cache FAT sectors aligned to avoid single 4-byte unaligned reads
  let cachedFatSecOff = -1;
  const fatSecBuf = Buffer.allocUnsafe(sectorSize);
  const readFat = (cluster) => {
    const off = fatStart + cluster * 4;
    if (off + 4 > limitBytes) return 0;
    const secOff = Math.floor(off / sectorSize) * sectorSize;
    if (secOff !== cachedFatSecOff) {
      try {
        if (readAlignedSync(fd, fatSecBuf, 0, sectorSize, secOff, sectorSize) < sectorSize) {
          cachedFatSecOff = -1;
          return 0;
        }
        cachedFatSecOff = secOff;
      } catch {
        cachedFatSecOff = -1;
        return 0;
      }
    }
    return fatSecBuf.readUInt32LE(off - secOff) & 0x0fffffff;
  };

  const clusterBuf = Buffer.allocUnsafe(clusterBytes);
  const visited = new Set();
  const queue = [{ cluster: rootCluster, prefix: '', depth: 0, parentDeleted: false }];
  const maxClusters = 16384;
  let badReads = 0;

  while (queue.length > 0 && visited.size < maxClusters && out.length < maxEntries) {
    const { cluster: startCluster, prefix, depth, parentDeleted } = queue.shift();
    let cur = startCluster;
    let chain = 0;

    while (cur >= 2 && cur < 0x0ffffff0 && !visited.has(cur) && chain < 512) {
      visited.add(cur);
      const offByte = dataStart + (cur - 2) * clusterBytes;
      if (offByte < 0 || offByte + clusterBytes > limitBytes) break;
      let nRead = 0;
      try {
        nRead = readAlignedSync(fd, clusterBuf, 0, clusterBytes, offByte, sectorSize);
      } catch {
        badReads++;
        break;
      }
      if (nRead < 32) break;

      let lfnParts = [];
      let eod = false;
      for (let off = 0; off + 32 <= nRead && out.length < maxEntries; off += 32) {
        const entry = clusterBuf.subarray(off, off + 32);
        const firstByte = entry[0];
        if (firstByte === 0x00) {
          eod = true;
          break;
        }
        const attr = entry[11];
        if (attr === 0x0f) {
          lfnParts.push({ seq: firstByte === 0xe5 ? 0 : firstByte & 0x1f, text: extractLfnCharsCjs(entry) });
          continue;
        }
        if ((attr & 0x08) !== 0) {
          lfnParts = [];
          continue;
        }
        const isDeleted = firstByte === 0xe5 || parentDeleted;
        const nameOk = (firstByte === 0xe5 || (firstByte >= 0x20 && firstByte !== 0x7f)) && entry[8] >= 0x20 && entry[8] !== 0x7f;
        if (!nameOk) {
          lfnParts = [];
          continue;
        }

        const rawShort = Buffer.from(entry.subarray(0, 11));
        if (firstByte === 0xe5) rawShort[0] = 0x5f;
        const base = rawShort.toString('ascii', 0, 8).trimEnd();
        const ext83 = rawShort.toString('ascii', 8, 11).trimEnd();
        const shortName = ext83 ? `${base}.${ext83}` : base;
        if (shortName === '.' || shortName === '..') {
          lfnParts = [];
          continue;
        }

        let fullName = shortName;
        if (lfnParts.length > 0) {
          const ordered =
            firstByte === 0xe5
              ? [...lfnParts].reverse().map((p) => p.text).join('')
              : [...lfnParts].sort((a, b) => a.seq - b.seq).map((p) => p.text).join('');
          if (ordered.trim()) fullName = ordered.trim();
        }
        lfnParts = [];

        const firstCluster = ((entry.readUInt16LE(20) & 0x0fff) * 65536) + entry.readUInt16LE(26);
        const fileSize = entry.readUInt32LE(28);
        const modifiedAt = dosDateTimeToMs(entry.readUInt16LE(24), entry.readUInt16LE(22));
        const isDir = (attr & 0x10) !== 0;
        const fullPath = `${prefix}\\${fullName}`;

        if (isDir) {
          if (firstCluster >= 2 && depth < 12 && !visited.has(firstCluster)) {
            queue.push({ cluster: firstCluster, prefix: fullPath, depth: depth + 1, parentDeleted: isDeleted });
          }
          continue;
        }
        if ((!isDeleted && !includeExisting) || fileSize === 0 || firstCluster < 2) continue;

        const needed = Math.max(1, Math.ceil(fileSize / clusterBytes));
        const extents = [];
        let overwritten = false;
        const firstFat = readFat(firstCluster);
        if (firstFat !== 0 && !isDeleted) {
          let c = firstCluster;
          let rem = fileSize;
          const seen = new Set();
          while (c >= 2 && c < 0x0ffffff0 && rem > 0 && !seen.has(c) && extents.length < 4096) {
            seen.add(c);
            const bOff = dataStart + (c - 2) * clusterBytes;
            const take = Math.min(rem, clusterBytes);
            if (bOff + take <= limitBytes) extents.push({ offset: bOff, length: take });
            rem -= take;
            const next = readFat(c);
            if (next === 0 || next >= 0x0ffffff8) break;
            c = next;
          }
          if (extents.reduce((s, e) => s + e.length, 0) < fileSize) {
            overwritten = true;
          }
        } else if (isDeleted && firstFat !== 0) {
          // On deleted FAT32 entries, a non-zero first FAT entry means the starting cluster was reallocated to another file.
          // Never walk that active file's FAT chain; conservatively retain only trailing unallocated clusters if any.
          overwritten = true;
          let rem = fileSize;
          for (let ci = 0; ci < needed && rem > 0 && extents.length < 4096; ci++) {
            const c = firstCluster + ci;
            const take = Math.min(rem, clusterBytes);
            rem -= take;
            if (readFat(c) !== 0) continue;
            const bOff = dataStart + (c - 2) * clusterBytes;
            if (bOff + take <= limitBytes) extents.push({ offset: bOff, length: take });
          }
        } else {
          let rem = fileSize;
          for (let ci = 0; ci < needed && rem > 0 && extents.length < 4096; ci++) {
            const c = firstCluster + ci;
            if (ci > 0 && readFat(c) !== 0) overwritten = true;
            const bOff = dataStart + (c - 2) * clusterBytes;
            const take = Math.min(rem, clusterBytes);
            if (bOff + take <= limitBytes) extents.push({ offset: bOff, length: take });
            rem -= take;
          }
        }
        if (extents.length === 0 && !overwritten) continue;

        let hRead = 0;
        let hBuf = null;
        if (!skipHeaderSample && extents.length > 0) {
          const sLen = Math.min(65536, extents[0].length);
          hBuf = Buffer.allocUnsafe(sLen);
          try {
            hRead = readAlignedSync(fd, hBuf, 0, sLen, extents[0].offset, sectorSize);
          } catch {
            hRead = 0;
          }
        }
        const firstOff = extents.length > 0 ? extents[0].offset : (dataStart + (firstCluster - 2) * clusterBytes);

        out.push({
          id: `fat32-${vol.volStart}-${cur}-${off}`,
          filename: fullName,
          originalPath: `FAT32 ${fullPath}`,
          extensionHint: path.extname(fullName).replace(/^\./, '').toLowerCase(),
          size: fileSize,
          calculatedSize: fileSize,
          modifiedAt,
          sourceKind: 'ntfs-mft',
          isDeleted,
          scanPhase: 'quick',
          offset: firstOff,
          sector: Math.floor(firstOff / sectorSize),
          sectorSize,
          devicePath,
          runs: extents,
          mftResident: false,
          mftOverwritten: isDeleted ? overwritten : false,
          mftBitmapIntact: isDeleted ? !overwritten : true,
          needsHeaderSample: skipHeaderSample || hRead <= 0 ? true : undefined,
          discoveryCrc32: skipHeaderSample || hRead <= 0 ? undefined : computeCrc32Cjs(hBuf, hRead),
          headerSample: skipHeaderSample || hRead <= 0 ? new Uint8Array(0) : new Uint8Array(hBuf.buffer, hBuf.byteOffset, hRead),
        });
      }

      if (eod) break;
      const nextDir = readFat(cur);
      if (nextDir < 2 || nextDir >= 0x0ffffff8) break;
      cur = nextDir;
      chain++;
    }
  }
  if (out.length >= maxEntries || visited.size >= maxClusters) {
    warnings.push(`FAT32 scan reached directory/entry limit (${out.length.toLocaleString()} items) on volume @ ${vol.volStart}.`);
  }
  if (badReads > 0) {
    warnings.push(`FAT32 scan skipped ${badReads} unreadable cluster read(s) on volume @ ${vol.volStart}.`);
  }
  const fatBmRes = readFat32BitmapOnly(fd, [vol], limitBytes, sectorSize);
  if (fatBmRes.warnings.length > 0) warnings.push(...fatBmRes.warnings);
  Object.defineProperties(out, {
    bitmap: { value: fatBmRes.bitmaps[0]?.bitmap || null, enumerable: false },
    dataStart: { value: dataStart, enumerable: false },
  });
  return out;
}

async function scanFat32VolumeFromFdAsync(fd, devicePath, vol, limitBytes, includeExisting = false, maxEntries = 25000, options = {}) {
  const skipHeaderSample = Boolean(options && options.skipHeaderSample);
  const scanState = options.scanState || null;
  const out = [];
  const warnings = [];
  Object.defineProperties(out, {
    warnings: { value: warnings, enumerable: false },
  });
  const boot = vol.bootBuf;
  if (!boot) return out;

  const sectorSize = vol.sectorSize || 512;
  const bps = boot.readUInt16LE(11) || 512;
  const spc = boot[13] || 8;
  const reserved = boot.readUInt16LE(14);
  const numFats = boot[16] || 2;
  const fatSz32 = boot.readUInt32LE(36);
  const rootCluster = boot.readUInt32LE(44) || 2;
  if (fatSz32 === 0) return out;

  const clusterBytes = bps * spc;
  const fatStart = vol.volStart + reserved * bps;
  const dataStart = fatStart + numFats * fatSz32 * bps;

  let cachedFatSecOff = -1;
  const fatSecBuf = Buffer.allocUnsafe(sectorSize);
  const readFat = (cluster) => {
    const off = fatStart + cluster * 4;
    if (off + 4 > limitBytes) return 0;
    const secOff = Math.floor(off / sectorSize) * sectorSize;
    if (secOff !== cachedFatSecOff) {
      try {
        if (readAlignedSync(fd, fatSecBuf, 0, sectorSize, secOff, sectorSize) < sectorSize) {
          cachedFatSecOff = -1;
          return 0;
        }
        cachedFatSecOff = secOff;
      } catch {
        cachedFatSecOff = -1;
        return 0;
      }
    }
    return fatSecBuf.readUInt32LE(off - secOff) & 0x0fffffff;
  };

  const clusterBuf = Buffer.allocUnsafe(clusterBytes);
  const visited = new Set();
  const queue = [{ cluster: rootCluster, prefix: '', depth: 0, parentDeleted: false }];
  const maxClusters = 16384;
  let badReads = 0;

  while (queue.length > 0 && visited.size < maxClusters && out.length < maxEntries) {
    if (scanState?.cancelled) break;
    while (scanState?.paused && !scanState.cancelled) {
      await new Promise((r) => setTimeout(r, 80));
    }
    if (scanState?.cancelled) break;
    const { cluster: startCluster, prefix, depth, parentDeleted } = queue.shift();
    let cur = startCluster;
    let chain = 0;

    while (cur >= 2 && cur < 0x0ffffff0 && !visited.has(cur) && chain < 512) {
      if (scanState?.cancelled) break;
      visited.add(cur);
      if (visited.size % 16 === 0) await new Promise((r) => setImmediate(r));
      const offByte = dataStart + (cur - 2) * clusterBytes;
      if (offByte < 0 || offByte + clusterBytes > limitBytes) break;
      let nRead = 0;
      try {
        nRead = readAlignedSync(fd, clusterBuf, 0, clusterBytes, offByte, sectorSize);
      } catch {
        badReads++;
        break;
      }
      if (nRead < 32) break;

      let lfnParts = [];
      let eod = false;
      for (let off = 0; off + 32 <= nRead && out.length < maxEntries; off += 32) {
        const entry = clusterBuf.subarray(off, off + 32);
        const firstByte = entry[0];
        if (firstByte === 0x00) {
          eod = true;
          break;
        }
        const attr = entry[11];
        if (attr === 0x0f) {
          lfnParts.push({ seq: firstByte === 0xe5 ? 0 : firstByte & 0x1f, text: extractLfnCharsCjs(entry) });
          continue;
        }
        if ((attr & 0x08) !== 0) {
          lfnParts = [];
          continue;
        }
        const isDeleted = firstByte === 0xe5 || parentDeleted;
        const nameOk = (firstByte === 0xe5 || (firstByte >= 0x20 && firstByte !== 0x7f)) && entry[8] >= 0x20 && entry[8] !== 0x7f;
        if (!nameOk) {
          lfnParts = [];
          continue;
        }

        const rawShort = Buffer.from(entry.subarray(0, 11));
        if (firstByte === 0xe5) rawShort[0] = 0x5f;
        const base = rawShort.toString('ascii', 0, 8).trimEnd();
        const ext83 = rawShort.toString('ascii', 8, 11).trimEnd();
        const shortName = ext83 ? `${base}.${ext83}` : base;
        if (shortName === '.' || shortName === '..') {
          lfnParts = [];
          continue;
        }

        let fullName = shortName;
        if (lfnParts.length > 0) {
          const ordered =
            firstByte === 0xe5
              ? [...lfnParts].reverse().map((p) => p.text).join('')
              : [...lfnParts].sort((a, b) => a.seq - b.seq).map((p) => p.text).join('');
          if (ordered.trim()) fullName = ordered.trim();
        }
        lfnParts = [];

        const firstCluster = ((entry.readUInt16LE(20) & 0x0fff) * 65536) + entry.readUInt16LE(26);
        const fileSize = entry.readUInt32LE(28);
        const modifiedAt = dosDateTimeToMs(entry.readUInt16LE(24), entry.readUInt16LE(22));
        const isDir = (attr & 0x10) !== 0;
        const fullPath = `${prefix}\\${fullName}`;

        if (isDir) {
          if (firstCluster >= 2 && depth < 12 && !visited.has(firstCluster)) {
            queue.push({ cluster: firstCluster, prefix: fullPath, depth: depth + 1, parentDeleted: isDeleted });
          }
          continue;
        }
        if ((!isDeleted && !includeExisting) || fileSize === 0 || firstCluster < 2) continue;

        const needed = Math.max(1, Math.ceil(fileSize / clusterBytes));
        const extents = [];
        let overwritten = false;
        const firstFat = readFat(firstCluster);
        if (firstFat !== 0 && !isDeleted) {
          let c = firstCluster;
          let rem = fileSize;
          const seen = new Set();
          while (c >= 2 && c < 0x0ffffff0 && rem > 0 && !seen.has(c) && extents.length < 4096) {
            seen.add(c);
            const bOff = dataStart + (c - 2) * clusterBytes;
            const take = Math.min(rem, clusterBytes);
            if (bOff + take <= limitBytes) extents.push({ offset: bOff, length: take });
            rem -= take;
            const next = readFat(c);
            if (next === 0 || next >= 0x0ffffff8) break;
            c = next;
          }
          if (extents.reduce((s, e) => s + e.length, 0) < fileSize) {
            overwritten = true;
          }
        } else if (isDeleted && firstFat !== 0) {
          overwritten = true;
          let rem = fileSize;
          for (let ci = 0; ci < needed && rem > 0 && extents.length < 4096; ci++) {
            const c = firstCluster + ci;
            const take = Math.min(rem, clusterBytes);
            rem -= take;
            if (readFat(c) !== 0) continue;
            const bOff = dataStart + (c - 2) * clusterBytes;
            if (bOff + take <= limitBytes) extents.push({ offset: bOff, length: take });
          }
        } else {
          let rem = fileSize;
          for (let ci = 0; ci < needed && rem > 0 && extents.length < 4096; ci++) {
            const c = firstCluster + ci;
            if (ci > 0 && readFat(c) !== 0) overwritten = true;
            const bOff = dataStart + (c - 2) * clusterBytes;
            const take = Math.min(rem, clusterBytes);
            if (bOff + take <= limitBytes) extents.push({ offset: bOff, length: take });
            rem -= take;
          }
        }
        if (extents.length === 0 && !overwritten) continue;

        let hRead = 0;
        let hBuf = null;
        if (!skipHeaderSample && extents.length > 0) {
          const sLen = Math.min(65536, extents[0].length);
          hBuf = Buffer.allocUnsafe(sLen);
          try {
            hRead = readAlignedSync(fd, hBuf, 0, sLen, extents[0].offset, sectorSize);
          } catch {
            hRead = 0;
          }
        }
        const firstOff = extents.length > 0 ? extents[0].offset : (dataStart + (firstCluster - 2) * clusterBytes);

        out.push({
          id: `fat32-${vol.volStart}-${cur}-${off}`,
          filename: fullName,
          originalPath: `FAT32 ${fullPath}`,
          extensionHint: path.extname(fullName).replace(/^\./, '').toLowerCase(),
          size: fileSize,
          calculatedSize: fileSize,
          modifiedAt,
          sourceKind: 'ntfs-mft',
          isDeleted,
          scanPhase: 'quick',
          offset: firstOff,
          sector: Math.floor(firstOff / sectorSize),
          sectorSize,
          devicePath,
          runs: extents,
          mftResident: false,
          mftOverwritten: isDeleted ? overwritten : false,
          mftBitmapIntact: isDeleted ? !overwritten : true,
          needsHeaderSample: skipHeaderSample || hRead <= 0 ? true : undefined,
          discoveryCrc32: skipHeaderSample || hRead <= 0 ? undefined : computeCrc32Cjs(hBuf, hRead),
          headerSample: skipHeaderSample || hRead <= 0 ? new Uint8Array(0) : new Uint8Array(hBuf.buffer, hBuf.byteOffset, hRead),
        });
      }

      if (eod) break;
      const nextDir = readFat(cur);
      if (nextDir < 2 || nextDir >= 0x0ffffff8) break;
      cur = nextDir;
      chain++;
    }
  }
  if (out.length >= maxEntries || visited.size >= maxClusters) {
    warnings.push(`FAT32 scan reached directory/entry limit (${out.length.toLocaleString()} items) on volume @ ${vol.volStart}.`);
  }
  if (badReads > 0) {
    warnings.push(`FAT32 scan skipped ${badReads} unreadable cluster read(s) on volume @ ${vol.volStart}.`);
  }
  const fatBmRes = readFat32BitmapOnly(fd, [vol], limitBytes, sectorSize);
  if (fatBmRes.warnings.length > 0) warnings.push(...fatBmRes.warnings);
  Object.defineProperties(out, {
    bitmap: { value: fatBmRes.bitmaps[0]?.bitmap || null, enumerable: false },
    dataStart: { value: dataStart, enumerable: false },
  });
  return out;
}

// Stream exFAT directory clusters via sector-aligned reads to recover deleted 0x05 + existing 0x85 entries
function scanExfatVolumeFromFd(fd, devicePath, vol, limitBytes, includeExisting = false, maxEntries = 25000, options = {}) {
  const skipHeaderSample = Boolean(options && options.skipHeaderSample);
  const out = [];
  const warnings = [];
  Object.defineProperties(out, {
    warnings: { value: warnings, enumerable: false },
  });
  const boot = vol.bootBuf;
  if (!boot) return out;

  const sectorSize = vol.sectorSize || 512;
  const bpsShift = boot[108] >= 9 && boot[108] <= 12 ? boot[108] : 9;
  const spcShift = boot[109] <= 25 ? boot[109] : 3;
  const bps = 1 << bpsShift;
  const spc = 1 << spcShift;
  const clusterBytes = bps * spc;
  const fatStart = vol.volStart + boot.readUInt32LE(80) * bps;
  const heapStart = vol.volStart + boot.readUInt32LE(88) * bps;
  const rootCluster = boot.readUInt32LE(96) || 4;

  let cachedFatSecOff = -1;
  const fatSecBuf = Buffer.allocUnsafe(sectorSize);
  const readFat = (cluster) => {
    const off = fatStart + cluster * 4;
    if (off + 4 > limitBytes) return 0;
    const secOff = Math.floor(off / sectorSize) * sectorSize;
    if (secOff !== cachedFatSecOff) {
      try {
        if (readAlignedSync(fd, fatSecBuf, 0, sectorSize, secOff, sectorSize) < sectorSize) {
          cachedFatSecOff = -1;
          return 0;
        }
        cachedFatSecOff = secOff;
      } catch {
        cachedFatSecOff = -1;
        return 0;
      }
    }
    return fatSecBuf.readUInt32LE(off - secOff);
  };

  let bitmap = null;
  const rootOff = heapStart + (rootCluster - 2) * clusterBytes;
  if (rootCluster >= 2 && rootOff + clusterBytes <= limitBytes) {
    try {
      const rBuf = Buffer.allocUnsafe(clusterBytes);
      readAlignedSync(fd, rBuf, 0, clusterBytes, rootOff, sectorSize);
      for (let off = 0; off + 32 <= clusterBytes; off += 32) {
        if (rBuf[off] === 0x81) {
          const bmCluster = rBuf.readUInt32LE(off + 20);
          const bmLen = Math.min(rBuf.readUInt32LE(off + 24), NTFS_BITMAP_MAX_BYTES);
          const bmOff = heapStart + (bmCluster - 2) * clusterBytes;
          if (bmCluster >= 2 && bmOff + bmLen <= limitBytes && bmLen > 0) {
            bitmap = Buffer.alloc(bmLen);
            const totalSecs = Math.ceil(bmLen / 512);
            const valMask = Buffer.alloc(Math.ceil(totalSecs / 8), 0);
            const readRes = readAlignedResilientSync(fd, bitmap, 0, bmLen, bmOff, sectorSize);
            let hadBmErr = readRes.bytesRead < bmLen || readRes.skippedSectors > 0;
            if (readRes.bytesRead > 0) {
              const endSec = Math.floor((readRes.bytesRead - 1) / 512);
              for (let s = 0; s <= endSec; s++) valMask[Math.floor(s / 8)] |= 1 << (s % 8);
            }
            for (const sr of readRes.skippedRanges || []) {
              const relS0 = Math.max(0, Math.floor((sr.offset - bmOff) / 512));
              const relS1 = Math.min(totalSecs - 1, Math.floor((sr.offset - bmOff + sr.length - 1) / 512));
              for (let s = relS0; s <= relS1; s++) valMask[Math.floor(s / 8)] &= ~(1 << (s % 8));
            }
            bitmap.sectorValidity = valMask;
            bitmap.hadReadError = hadBmErr;
            if (hadBmErr) {
              warnings.push(`exFAT allocation bitmap had unreadable sector(s) on volume @ ${vol.volStart}; affected clusters cannot be verified as free.`);
            }
          }
          break;
        }
      }
    } catch {
      warnings.push(`exFAT bitmap read error on volume @ ${vol.volStart}; allocation status may be incomplete.`);
    }
  }
  Object.defineProperty(out, 'bitmap', { value: bitmap, enumerable: false });
  Object.defineProperty(out, 'heapStart', { value: heapStart, enumerable: false });

  const isAllocated = (c) => {
    if (!bitmap || c < 2) return null;
    const idx = c - 2;
    const bIdx = Math.floor(idx / 8);
    if (bIdx >= bitmap.length) return null;
    if (bitmap.sectorValidity) {
      const secIdx = Math.floor(bIdx / 512);
      const valByteIdx = Math.floor(secIdx / 8);
      if (valByteIdx >= bitmap.sectorValidity.length || (bitmap.sectorValidity[valByteIdx] & (1 << (secIdx % 8))) === 0) {
        return null;
      }
    }
    return (bitmap[bIdx] & (1 << (idx % 8))) !== 0;
  };

  const cBuf = Buffer.allocUnsafe(clusterBytes);
  const visited = new Set();
  const queue = [{ cluster: rootCluster, prefix: '', depth: 0, parentDeleted: false }];
  const maxClusters = 16384;
  let badReads = 0;

  while (queue.length > 0 && visited.size < maxClusters && out.length < maxEntries) {
    const { cluster: startCluster, prefix, depth, parentDeleted } = queue.shift();
    let cur = startCluster;
    let chain = 0;

    while (cur >= 2 && cur < 0xfffffff0 && !visited.has(cur) && chain < 512) {
      visited.add(cur);
      const offByte = heapStart + (cur - 2) * clusterBytes;
      if (offByte < 0 || offByte + clusterBytes > limitBytes) break;
      let nRead = 0;
      try {
        nRead = readAlignedSync(fd, cBuf, 0, clusterBytes, offByte, sectorSize);
      } catch {
        badReads++;
        break;
      }

      for (let off = 0; off + 32 <= nRead && out.length < maxEntries; ) {
        const entryType = cBuf[off];
        if (entryType === 0x00) break;
        if (entryType !== 0x85 && entryType !== 0x05) {
          off += 32;
          continue;
        }
        const isDeleted = entryType === 0x05 || parentDeleted;
        const secCount = cBuf[off + 1];
        if (secCount < 2 || off + (1 + secCount) * 32 > nRead) {
          off += 32;
          continue;
        }

        const fileAttrs = cBuf.readUInt16LE(off + 4);
        const modifiedAt = dosDateTimeToMs(cBuf.readUInt16LE(off + 14), cBuf.readUInt16LE(off + 12));
        const isDir = (fileAttrs & 0x10) !== 0;

        const streamOff = off + 32;
        if (cBuf[streamOff] !== 0xc0 && cBuf[streamOff] !== 0x40) {
          off += 32;
          continue;
        }
        const noFatChain = (cBuf[streamOff + 1] & 0x02) !== 0;
        const nameLen = cBuf[streamOff + 3];
        const firstCluster = cBuf.readUInt32LE(streamOff + 20);
        const dataLength = cBuf.readUInt32LE(streamOff + 24) + cBuf.readUInt32LE(streamOff + 28) * 4294967296;

        let fullName = '';
        for (let s = 2; s <= secCount; s++) {
          const nOff = off + s * 32;
          if (cBuf[nOff] !== 0xc1 && cBuf[nOff] !== 0x41) break;
          for (let j = 2; j + 1 < 32 && fullName.length < nameLen; j += 2) {
            const code = cBuf[nOff + j] | (cBuf[nOff + j + 1] << 8);
            if (code === 0) break;
            fullName += String.fromCharCode(code);
          }
        }
        off += (1 + secCount) * 32;
        if (!fullName) continue;
        const fullPath = `${prefix}\\${fullName}`;

        if (isDir) {
          if (firstCluster >= 2 && depth < 12 && !visited.has(firstCluster)) {
            queue.push({ cluster: firstCluster, prefix: fullPath, depth: depth + 1, parentDeleted: isDeleted });
          }
          continue;
        }
        if ((!isDeleted && !includeExisting) || dataLength === 0 || firstCluster < 2) continue;

        const needed = Math.max(1, Math.ceil(dataLength / clusterBytes));
        const extents = [];
        let overwritten = false;
        let allChecked = bitmap !== null;
        let rem = dataLength;

        if (noFatChain || readFat(firstCluster) === 0) {
          for (let ci = 0; ci < needed && rem > 0 && extents.length < 4096; ci++) {
            const c = firstCluster + ci;
            const alloc = isAllocated(c);
            if (alloc === true) overwritten = true;
            else if (alloc === null) allChecked = false;
            const bOff = heapStart + (c - 2) * clusterBytes;
            const take = Math.min(rem, clusterBytes);
            if (bOff + take <= limitBytes) extents.push({ offset: bOff, length: take });
            rem -= take;
          }
        } else {
          let c = firstCluster;
          const seen = new Set();
          while (c >= 2 && c < 0xfffffff0 && rem > 0 && !seen.has(c) && extents.length < 4096) {
            seen.add(c);
            const alloc = isAllocated(c);
            if (alloc === true) overwritten = true;
            else if (alloc === null) allChecked = false;
            const bOff = heapStart + (c - 2) * clusterBytes;
            const take = Math.min(rem, clusterBytes);
            if (bOff + take <= limitBytes) extents.push({ offset: bOff, length: take });
            rem -= take;
            const next = readFat(c);
            if (next === 0 || next >= 0xfffffff8) break;
            c = next;
          }
        }
        if (extents.length === 0) continue;

        let hRead = 0;
        let hBuf = null;
        if (!skipHeaderSample) {
          const sLen = Math.min(65536, extents[0].length);
          hBuf = Buffer.allocUnsafe(sLen);
          try {
            hRead = readAlignedSync(fd, hBuf, 0, sLen, extents[0].offset, sectorSize);
          } catch {
            hRead = 0;
          }
        }

        out.push({
          id: `exfat-${vol.volStart}-${cur}-${off}`,
          filename: fullName,
          originalPath: `exFAT ${fullPath}`,
          extensionHint: path.extname(fullName).replace(/^\./, '').toLowerCase(),
          size: dataLength,
          calculatedSize: dataLength,
          modifiedAt,
          sourceKind: 'ntfs-mft',
          isDeleted,
          scanPhase: 'quick',
          offset: extents[0].offset,
          sector: Math.floor(extents[0].offset / sectorSize),
          sectorSize,
          devicePath,
          runs: extents,
          mftResident: false,
          mftOverwritten: isDeleted ? overwritten : false,
          mftBitmapIntact: isDeleted ? (overwritten ? false : allChecked ? true : undefined) : true,
          needsHeaderSample: skipHeaderSample || hRead <= 0 ? true : undefined,
          discoveryCrc32: skipHeaderSample || hRead <= 0 ? undefined : computeCrc32Cjs(hBuf, hRead),
          headerSample: skipHeaderSample || hRead <= 0 ? new Uint8Array(0) : new Uint8Array(hBuf.buffer, hBuf.byteOffset, hRead),
        });
      }

      const nextC = readFat(cur);
      if (nextC < 2 || nextC >= 0xfffffff8) break;
      cur = nextC;
      chain++;
    }
  }
  if (out.length >= maxEntries || visited.size >= maxClusters) {
    warnings.push(`exFAT scan reached directory/entry limit (${out.length.toLocaleString()} items) on volume @ ${vol.volStart}.`);
  }
  if (badReads > 0) {
    warnings.push(`exFAT scan skipped ${badReads} unreadable cluster read(s) on volume @ ${vol.volStart}.`);
  }
  return out;
}

async function scanExfatVolumeFromFdAsync(fd, devicePath, vol, limitBytes, includeExisting = false, maxEntries = 25000, options = {}) {
  const skipHeaderSample = Boolean(options && options.skipHeaderSample);
  const scanState = options.scanState || null;
  const out = [];
  const warnings = [];
  Object.defineProperties(out, {
    warnings: { value: warnings, enumerable: false },
  });
  const boot = vol.bootBuf;
  if (!boot) return out;

  const sectorSize = vol.sectorSize || 512;
  const bpsShift = boot[108] >= 9 && boot[108] <= 12 ? boot[108] : 9;
  const spcShift = boot[109] <= 25 ? boot[109] : 3;
  const bps = 1 << bpsShift;
  const spc = 1 << spcShift;
  const clusterBytes = bps * spc;
  const fatStart = vol.volStart + boot.readUInt32LE(80) * bps;
  const heapStart = vol.volStart + boot.readUInt32LE(88) * bps;
  const rootCluster = boot.readUInt32LE(96) || 4;

  let cachedFatSecOff = -1;
  const fatSecBuf = Buffer.allocUnsafe(sectorSize);
  const readFat = (cluster) => {
    const off = fatStart + cluster * 4;
    if (off + 4 > limitBytes) return 0;
    const secOff = Math.floor(off / sectorSize) * sectorSize;
    if (secOff !== cachedFatSecOff) {
      try {
        if (readAlignedSync(fd, fatSecBuf, 0, sectorSize, secOff, sectorSize) < sectorSize) {
          cachedFatSecOff = -1;
          return 0;
        }
        cachedFatSecOff = secOff;
      } catch {
        cachedFatSecOff = -1;
        return 0;
      }
    }
    return fatSecBuf.readUInt32LE(off - secOff);
  };

  let bitmap = null;
  const rootOff = heapStart + (rootCluster - 2) * clusterBytes;
  if (rootCluster >= 2 && rootOff + clusterBytes <= limitBytes) {
    try {
      const rBuf = Buffer.allocUnsafe(clusterBytes);
      readAlignedSync(fd, rBuf, 0, clusterBytes, rootOff, sectorSize);
      for (let off = 0; off + 32 <= clusterBytes; off += 32) {
        if (rBuf[off] === 0x81) {
          const bmCluster = rBuf.readUInt32LE(off + 20);
          const bmLen = Math.min(rBuf.readUInt32LE(off + 24), NTFS_BITMAP_MAX_BYTES);
          const bmOff = heapStart + (bmCluster - 2) * clusterBytes;
          if (bmCluster >= 2 && bmOff + bmLen <= limitBytes && bmLen > 0) {
            bitmap = Buffer.alloc(bmLen);
            const totalSecs = Math.ceil(bmLen / 512);
            const valMask = Buffer.alloc(Math.ceil(totalSecs / 8), 0);
            const readRes = readAlignedResilientSync(fd, bitmap, 0, bmLen, bmOff, sectorSize);
            let hadBmErr = readRes.bytesRead < bmLen || readRes.skippedSectors > 0;
            if (readRes.bytesRead > 0) {
              const endSec = Math.floor((readRes.bytesRead - 1) / 512);
              for (let s = 0; s <= endSec; s++) valMask[Math.floor(s / 8)] |= 1 << (s % 8);
            }
            for (const sr of readRes.skippedRanges || []) {
              const relS0 = Math.max(0, Math.floor((sr.offset - bmOff) / 512));
              const relS1 = Math.min(totalSecs - 1, Math.floor((sr.offset - bmOff + sr.length - 1) / 512));
              for (let s = relS0; s <= relS1; s++) valMask[Math.floor(s / 8)] &= ~(1 << (s % 8));
            }
            bitmap.sectorValidity = valMask;
            bitmap.hadReadError = hadBmErr;
            if (hadBmErr) {
              warnings.push(`exFAT allocation bitmap had unreadable sector(s) on volume @ ${vol.volStart}; affected clusters cannot be verified as free.`);
            }
          }
          break;
        }
      }
    } catch {
      warnings.push(`exFAT bitmap read error on volume @ ${vol.volStart}; allocation status may be incomplete.`);
    }
  }
  Object.defineProperty(out, 'bitmap', { value: bitmap, enumerable: false });
  Object.defineProperty(out, 'heapStart', { value: heapStart, enumerable: false });

  const isAllocated = (c) => {
    if (!bitmap || c < 2) return null;
    const idx = c - 2;
    const bIdx = Math.floor(idx / 8);
    if (bIdx >= bitmap.length) return null;
    if (bitmap.sectorValidity) {
      const secIdx = Math.floor(bIdx / 512);
      const valByteIdx = Math.floor(secIdx / 8);
      if (valByteIdx >= bitmap.sectorValidity.length || (bitmap.sectorValidity[valByteIdx] & (1 << (secIdx % 8))) === 0) {
        return null;
      }
    }
    return (bitmap[bIdx] & (1 << (idx % 8))) !== 0;
  };

  const cBuf = Buffer.allocUnsafe(clusterBytes);
  const visited = new Set();
  const queue = [{ cluster: rootCluster, prefix: '', depth: 0, parentDeleted: false }];
  const maxClusters = 16384;
  let badReads = 0;

  while (queue.length > 0 && visited.size < maxClusters && out.length < maxEntries) {
    if (scanState?.cancelled) break;
    while (scanState?.paused && !scanState.cancelled) {
      await new Promise((r) => setTimeout(r, 80));
    }
    if (scanState?.cancelled) break;
    const { cluster: startCluster, prefix, depth, parentDeleted } = queue.shift();
    let cur = startCluster;
    let chain = 0;

    while (cur >= 2 && cur < 0xfffffff0 && !visited.has(cur) && chain < 512) {
      if (scanState?.cancelled) break;
      visited.add(cur);
      if (visited.size % 16 === 0) await new Promise((r) => setImmediate(r));
      const offByte = heapStart + (cur - 2) * clusterBytes;
      if (offByte < 0 || offByte + clusterBytes > limitBytes) break;
      let nRead = 0;
      try {
        nRead = readAlignedSync(fd, cBuf, 0, clusterBytes, offByte, sectorSize);
      } catch {
        badReads++;
        break;
      }

      for (let off = 0; off + 32 <= nRead && out.length < maxEntries; ) {
        const entryType = cBuf[off];
        if (entryType === 0x00) break;
        if (entryType !== 0x85 && entryType !== 0x05) {
          off += 32;
          continue;
        }
        const isDeleted = entryType === 0x05 || parentDeleted;
        const secCount = cBuf[off + 1];
        if (secCount < 2 || off + (1 + secCount) * 32 > nRead) {
          off += 32;
          continue;
        }

        const fileAttrs = cBuf.readUInt16LE(off + 4);
        const modifiedAt = dosDateTimeToMs(cBuf.readUInt16LE(off + 14), cBuf.readUInt16LE(off + 12));
        const isDir = (fileAttrs & 0x10) !== 0;

        const streamOff = off + 32;
        if (cBuf[streamOff] !== 0xc0 && cBuf[streamOff] !== 0x40) {
          off += 32;
          continue;
        }
        const noFatChain = (cBuf[streamOff + 1] & 0x02) !== 0;
        const nameLen = cBuf[streamOff + 3];
        const firstCluster = cBuf.readUInt32LE(streamOff + 20);
        const dataLength = cBuf.readUInt32LE(streamOff + 24) + cBuf.readUInt32LE(streamOff + 28) * 4294967296;

        let fullName = '';
        for (let s = 2; s <= secCount; s++) {
          const nOff = off + s * 32;
          if (cBuf[nOff] !== 0xc1 && cBuf[nOff] !== 0x41) break;
          for (let j = 2; j + 1 < 32 && fullName.length < nameLen; j += 2) {
            const code = cBuf[nOff + j] | (cBuf[nOff + j + 1] << 8);
            if (code === 0) break;
            fullName += String.fromCharCode(code);
          }
        }
        off += (1 + secCount) * 32;
        if (!fullName) continue;
        const fullPath = `${prefix}\\${fullName}`;

        if (isDir) {
          if (firstCluster >= 2 && depth < 12 && !visited.has(firstCluster)) {
            queue.push({ cluster: firstCluster, prefix: fullPath, depth: depth + 1, parentDeleted: isDeleted });
          }
          continue;
        }
        if ((!isDeleted && !includeExisting) || dataLength === 0 || firstCluster < 2) continue;

        const needed = Math.max(1, Math.ceil(dataLength / clusterBytes));
        const extents = [];
        let overwritten = false;
        let allChecked = bitmap !== null;
        let rem = dataLength;

        if (noFatChain || readFat(firstCluster) === 0) {
          for (let ci = 0; ci < needed && rem > 0 && extents.length < 4096; ci++) {
            const c = firstCluster + ci;
            const alloc = isAllocated(c);
            if (alloc === true) overwritten = true;
            else if (alloc === null) allChecked = false;
            const bOff = heapStart + (c - 2) * clusterBytes;
            const take = Math.min(rem, clusterBytes);
            if (bOff + take <= limitBytes) extents.push({ offset: bOff, length: take });
            rem -= take;
          }
        } else {
          let c = firstCluster;
          const seen = new Set();
          while (c >= 2 && c < 0xfffffff0 && rem > 0 && !seen.has(c) && extents.length < 4096) {
            seen.add(c);
            const alloc = isAllocated(c);
            if (alloc === true) overwritten = true;
            else if (alloc === null) allChecked = false;
            const bOff = heapStart + (c - 2) * clusterBytes;
            const take = Math.min(rem, clusterBytes);
            if (bOff + take <= limitBytes) extents.push({ offset: bOff, length: take });
            rem -= take;
            const next = readFat(c);
            if (next === 0 || next >= 0xfffffff8) break;
            c = next;
          }
        }
        if (extents.length === 0) continue;

        let hRead = 0;
        let hBuf = null;
        if (!skipHeaderSample) {
          const sLen = Math.min(65536, extents[0].length);
          hBuf = Buffer.allocUnsafe(sLen);
          try {
            hRead = readAlignedSync(fd, hBuf, 0, sLen, extents[0].offset, sectorSize);
          } catch {
            hRead = 0;
          }
        }

        out.push({
          id: `exfat-${vol.volStart}-${cur}-${off}`,
          filename: fullName,
          originalPath: `exFAT ${fullPath}`,
          extensionHint: path.extname(fullName).replace(/^\./, '').toLowerCase(),
          size: dataLength,
          calculatedSize: dataLength,
          modifiedAt,
          sourceKind: 'ntfs-mft',
          isDeleted,
          scanPhase: 'quick',
          offset: extents[0].offset,
          sector: Math.floor(extents[0].offset / sectorSize),
          sectorSize,
          devicePath,
          runs: extents,
          mftResident: false,
          mftOverwritten: isDeleted ? overwritten : false,
          mftBitmapIntact: isDeleted ? (overwritten ? false : allChecked ? true : undefined) : true,
          needsHeaderSample: skipHeaderSample || hRead <= 0 ? true : undefined,
          discoveryCrc32: skipHeaderSample || hRead <= 0 ? undefined : computeCrc32Cjs(hBuf, hRead),
          headerSample: skipHeaderSample || hRead <= 0 ? new Uint8Array(0) : new Uint8Array(hBuf.buffer, hBuf.byteOffset, hRead),
        });
      }

      const nextC = readFat(cur);
      if (nextC < 2 || nextC >= 0xfffffff8) break;
      cur = nextC;
      chain++;
    }
  }
  if (out.length >= maxEntries || visited.size >= maxClusters) {
    warnings.push(`exFAT scan reached directory/entry limit (${out.length.toLocaleString()} items) on volume @ ${vol.volStart}.`);
  }
  if (badReads > 0) {
    warnings.push(`exFAT scan skipped ${badReads} unreadable cluster read(s) on volume @ ${vol.volStart}.`);
  }
  return out;
}

function decodeNtfsRunlistCjs(buf, start, maxEnd, lowestVcn, highestVcn) {
  const runs = [];
  let pos = start;
  let vcn = lowestVcn;
  let lcn = 0;

  while (pos < maxEnd) {
    const header = buf[pos++];
    if (header === 0) break;
    const lenBytes = header & 0x0f;
    const offBytes = (header >> 4) & 0x0f;
    if (lenBytes === 0 || lenBytes > 8 || offBytes > 8 || pos + lenBytes + offBytes > maxEnd) {
      return [];
    }
    let count = 0;
    for (let i = 0; i < lenBytes; i++) count += buf[pos + i] * Math.pow(256, i);
    pos += lenBytes;

    if (offBytes === 0) {
      runs.push({ lcn: -1, clusterCount: count });
    } else {
      let delta = 0;
      for (let i = 0; i < offBytes; i++) delta += buf[pos + i] * Math.pow(256, i);
      if ((buf[pos + offBytes - 1] & 0x80) !== 0) delta -= Math.pow(256, offBytes);
      pos += offBytes;
      lcn += delta;
      if (lcn < 0) return [];
      runs.push({ lcn, clusterCount: count });
    }
    vcn += count;
    if (runs.length >= 4096 || vcn - 1 > highestVcn + count) {
      Object.defineProperty(runs, 'truncated', { value: true, enumerable: false });
      break;
    }
  }
  return runs;
}

function parseUsnJournalBufferCjs(buf, dirMap, volKey, maxEntries = 1000) {
  const out = [];
  const seen = new Set();
  let pos = 0;

  while (pos + 64 <= buf.length && out.length < maxEntries) {
    const recLen = buf.readUInt32LE(pos);
    if (recLen === 0) {
      const nextPage = Math.floor(pos / 4096) * 4096 + 4096;
      if (nextPage <= pos) break;
      pos = nextPage;
      continue;
    }
    if (recLen < 60 || pos + recLen > buf.length) break;

    const majorVer = buf.readUInt16LE(pos + 4);
    if (majorVer !== 2 && majorVer !== 3) {
      pos += recLen;
      continue;
    }

    const fileRefLow = buf.readUInt32LE(pos + 8) + buf.readUInt16LE(pos + 12) * 4294967296;
    const parentRefLow =
      majorVer === 3 && pos + 32 <= pos + recLen
        ? buf.readUInt32LE(pos + 24) + buf.readUInt16LE(pos + 28) * 4294967296
        : buf.readUInt32LE(pos + 16) + buf.readUInt16LE(pos + 20) * 4294967296;
    const tsLo = buf.readUInt32LE(pos + 32);
    const tsHi = buf.readUInt32LE(pos + 36);
    const reason = buf.readUInt32LE(pos + 40);
    const fileAttrs = buf.readUInt32LE(pos + 52);

    let nameLenOff = 56;
    let nameOffOff = 58;
    if (majorVer === 3) {
      nameLenOff = 72;
      nameOffOff = 74;
    }
    const nameLen = buf.readUInt16LE(pos + nameLenOff);
    const nameOffset = buf.readUInt16LE(pos + nameOffOff);

    const isDelete = (reason & (0x00000200 | 0x00001000)) !== 0;
    const isDir = (fileAttrs & 0x10) !== 0;

    if (isDelete && !isDir && nameLen >= 2 && pos + nameOffset + nameLen <= pos + recLen) {
      const filename = buf.toString('utf16le', pos + nameOffset, pos + nameOffset + nameLen).split('\0')[0];
      if (filename && (!filename.startsWith('$') || isRecycleBinEntryName(filename))) {
        const parts = [filename];
        let cur = parentRefLow;
        const visited = new Set();
        let guard = 0;
        while (cur > 5 && !visited.has(cur) && guard < 24) {
          visited.add(cur);
          const node = dirMap.get(`${volKey}:${cur}`);
          if (!node || !node.name || node.name === '.') break;
          parts.unshift(node.name);
          if (node.parentRecord === cur) break;
          cur = node.parentRecord;
          guard++;
        }
        const reconstructedPath = `\\${parts.join('\\')}`;
        const key = `${fileRefLow}:${reconstructedPath}`;
        if (!seen.has(key)) {
          seen.add(key);
          const ticks = tsHi * 4294967296 + tsLo;
          const modifiedAt = ticks > 0 ? Math.floor(ticks / 10000 - WINDOWS_EPOCH_DIFF_MS) : undefined;
          out.push({
            id: `usn-${volKey}-${fileRefLow}-${pos}`,
            filename,
            originalPath: reconstructedPath,
            extensionHint: path.extname(filename).replace(/^\./, '').toLowerCase(),
            size: 0,
            calculatedSize: 0,
            modifiedAt,
            sourceKind: 'ntfs-mft',
            isDeleted: true,
            scanPhase: 'usn',
            offset: 0,
            sector: 0,
            devicePath: '',
            mftOverwritten: true,
            headerSample: new Uint8Array(0),
          });
        }
      }
    }

    pos += recLen;
  }

  return out;
}

function applyMftUsaFixup(rec, recSize) {
  if (!rec || rec.length < 48 || rec.length < recSize) return false;
  if (rec[0] !== 0x46 || rec[1] !== 0x49 || rec[2] !== 0x4c || rec[3] !== 0x45) return false;
  const usaOffset = rec.readUInt16LE(4);
  const usaCount = rec.readUInt16LE(6);
  const firstAttrOffset = rec.readUInt16LE(20);
  const usedBytes = rec.readUInt32LE(24);
  if (
    usaOffset < 42 ||
    usaCount < 2 ||
    usaOffset + usaCount * 2 > recSize ||
    firstAttrOffset < 42 ||
    usedBytes < firstAttrOffset ||
    usedBytes > recSize
  ) {
    return false;
  }
  const usn = rec.readUInt16LE(usaOffset);
  for (let s = 1; s < usaCount && s * 512 <= recSize; s++) {
    const sectorEnd = s * 512 - 2;
    if (rec.readUInt16LE(sectorEnd) !== usn) return false;
    rec[sectorEnd] = rec[usaOffset + s * 2];
    rec[sectorEnd + 1] = rec[usaOffset + s * 2 + 1];
  }
  return true;
}

function resolveMftRecordByteOffset(part, mftRuns, recNum, mftRecSize) {
  if (!part || !Array.isArray(mftRuns) || recNum < 0) return -1;
  let logicalOffset = recNum * mftRecSize;
  for (const r of mftRuns) {
    const runBytes = r.clusterCount * part.clusterBytes;
    if (logicalOffset < runBytes) {
      if (r.lcn < 0) return -1;
      return part.volStart + r.lcn * part.clusterBytes + logicalOffset;
    }
    logicalOffset -= runBytes;
  }
  return -1;
}

function parseAttrListBytes(buf, start, end) {
  const entries = [];
  let p = start;
  while (p + 26 <= end) {
    const type = buf.readUInt32LE(p);
    const recLen = buf.readUInt16LE(p + 4);
    if (recLen < 26 || p + recLen > end) break;
    const nameLen = buf[p + 6];
    const startVcn = buf.readUInt32LE(p + 8) + buf.readUInt32LE(p + 12) * 4294967296;
    const baseRefLow = buf.readUInt32LE(p + 16);
    const baseRefMid = buf.readUInt16LE(p + 20);
    const extSeq = buf.readUInt16LE(p + 22);
    const extRecNum = baseRefLow + baseRefMid * 4294967296;
    entries.push({ type, nameLen, startVcn, extRecNum, extSeq });
    p += recLen;
  }
  return entries;
}

function parseMftRecordBuffer(
  work,
  absOffset,
  ntfsParts,
  fd,
  limitBytes,
  dirMap,
  bitmapByVol,
  includeExisting = false,
  mftContext = null,
) {
  const part = ntfsParts.find((p) => absOffset >= p.volStart && absOffset < p.volEnd) || ntfsParts[0] || { volStart: 0, clusterBytes: 4096, sectorSize: 512, mftRecSize: 1024 };
  const recSize = (mftContext && mftContext.mftRecSize) || part.mftRecSize || 1024;
  const sectorSize = (mftContext && mftContext.sectorSize) || part.sectorSize || 512;
  if (!work || work.length < recSize) return null;
  if (work[0] !== 0x46 || work[1] !== 0x49 || work[2] !== 0x4c || work[3] !== 0x45) return null;

  const rec = Buffer.from(work.subarray(0, recSize));
  if (!applyMftUsaFixup(rec, recSize)) return null;

  const flags = rec.readUInt16LE(22);
  const usedBytes = rec.readUInt32LE(24);
  const recordNumber = rec.readUInt32LE(44);
  const baseFileRefLow = rec.readUInt32LE(32);
  const baseFileRefMid = rec.readUInt16LE(36);
  // Extension MFT records point back to a base record (non-zero baseFileRef) — skip in primary scan unless fetched via $ATTRIBUTE_LIST
  if (baseFileRefLow !== 0 || baseFileRefMid !== 0) {
    return null;
  }

  const baseSeq = rec.readUInt16LE(16);
  const inUse = (flags & 0x0001) !== 0;
  const isDirectory = (flags & 0x0002) !== 0;

  let filename = '';
  let nameScore = -1;
  let parentRecord = 5;
  let modifiedAt;
  let fileSize = 0;
  let residentPayload = null;
  let rawRunSegments = [];
  let usnRuns = [];
  let usnSize = 0;
  let ntfsCompressed = false;
  let ntfsEncrypted = false;
  let compressionUnitClusters = 0;
  let runsDiscontinuous = false;
  let runlistTruncated = false;
  const extRecordsToInspect = new Map();

  const inspectRecordAttrs = (attrBuf, attrUsedBytes, isExtension) => {
    let ap = attrBuf.readUInt16LE(20);
    while (ap + 16 <= attrUsedBytes) {
      const attrType = attrBuf.readUInt32LE(ap);
      if (attrType === 0xffffffff) break;
      const attrLen = attrBuf.readUInt32LE(ap + 4);
      if (attrLen < 16 || ap + attrLen > attrUsedBytes) break;
      const form = attrBuf[ap + 8];
      const nameLen = attrBuf[ap + 9];
      const nameOff = attrBuf.readUInt16LE(ap + 10);
      const attrFlags = attrBuf.readUInt16LE(ap + 12);
      const attrName =
        nameLen > 0 && ap + nameOff + nameLen * 2 <= ap + attrLen
          ? attrBuf.toString('utf16le', ap + nameOff, ap + nameOff + nameLen * 2)
          : '';

      if (attrType === 0x10 && form === 0 && ap + 24 <= attrUsedBytes) {
        const vo = attrBuf.readUInt16LE(ap + 20);
        const vl = attrBuf.readUInt32LE(ap + 16);
        if (vl >= 32 && ap + vo + 32 <= ap + attrLen) {
          const lo = attrBuf.readUInt32LE(ap + vo + 8);
          const hi = attrBuf.readUInt32LE(ap + vo + 12);
          const ticks = hi * 4294967296 + lo;
          if (ticks > 0) modifiedAt = Math.floor(ticks / 10000 - WINDOWS_EPOCH_DIFF_MS);
          if (vl >= 36 && ap + vo + 36 <= ap + attrLen) {
            const filePerm = attrBuf.readUInt32LE(ap + vo + 32);
            if ((filePerm & 0x0800) !== 0) ntfsCompressed = true;
            if ((filePerm & 0x4000) !== 0) ntfsEncrypted = true;
          }
        }
      } else if (attrType === 0x20 && !isExtension) {
        let listBuf = null;
        if (form === 0 && ap + 24 <= attrUsedBytes) {
          const vl = attrBuf.readUInt32LE(ap + 16);
          const vo = attrBuf.readUInt16LE(ap + 20);
          if (ap + vo + vl <= ap + attrLen) {
            listBuf = attrBuf.subarray(ap + vo, ap + vo + vl);
          }
        } else if (form === 1 && ap + 64 <= ap + attrLen) {
          const loVcn = attrBuf.readUInt32LE(ap + 16) + attrBuf.readUInt32LE(ap + 20) * 4294967296;
          const hiVcn = attrBuf.readUInt32LE(ap + 24) + attrBuf.readUInt32LE(ap + 28) * 4294967296;
          const mpOff = attrBuf.readUInt16LE(ap + 32);
          const listSz = Math.min(256 * 1024, attrBuf.readUInt32LE(ap + 48));
          const listRuns = decodeNtfsRunlistCjs(attrBuf, ap + mpOff, ap + attrLen, loVcn, hiVcn);
          if (listRuns.length > 0 && listSz > 0) {
            listBuf = Buffer.alloc(listSz);
            let lc = 0;
            for (const lr of listRuns) {
              if (lc >= listSz) break;
              const take = Math.min(lr.clusterCount * part.clusterBytes, listSz - lc);
              if (lr.lcn >= 0) {
                const lOff = part.volStart + lr.lcn * part.clusterBytes;
                if (lOff + take <= limitBytes) {
                  try {
                    readAlignedSync(fd, listBuf, lc, take, lOff, sectorSize);
                  } catch {
                    // ignore partial attr list read
                  }
                }
              }
              lc += take;
            }
          }
        }
        if (listBuf && listBuf.length >= 26) {
          for (const alEntry of parseAttrListBytes(listBuf, 0, listBuf.length)) {
            if (
              alEntry.extRecNum !== recordNumber &&
              (alEntry.nameLen === 0 || (alEntry.type === 0x80 && (!filename || filename === '$UsnJrnl'))) &&
              (alEntry.type === 0x30 || alEntry.type === 0x80 || alEntry.type === 0x10)
            ) {
              if (!extRecordsToInspect.has(alEntry.extRecNum)) {
                extRecordsToInspect.set(alEntry.extRecNum, alEntry.extSeq || 0);
              }
            }
          }
        }
      } else if (attrType === 0x30 && form === 0 && ap + 24 <= attrUsedBytes) {
        const vo = attrBuf.readUInt16LE(ap + 20);
        const vl = attrBuf.readUInt32LE(ap + 16);
        const fb = ap + vo;
        if (vl >= 66 && fb + 66 <= ap + attrLen) {
          const fnLen = attrBuf[fb + 64];
          const fnSpace = attrBuf[fb + 65];
          const cand = attrBuf.toString('utf16le', fb + 66, Math.min(ap + attrLen, fb + 66 + fnLen * 2)).split('\0')[0];
          const rank = fnSpace === 1 || fnSpace === 3 ? 2 : fnSpace === 0 ? 1 : 0;
          if (cand && rank >= nameScore) {
            nameScore = rank;
            filename = cand;
            parentRecord = attrBuf.readUInt32LE(fb) + attrBuf.readUInt16LE(fb + 4) * 4294967296;
            const fnSize = attrBuf.readUInt32LE(fb + 48) + attrBuf.readUInt32LE(fb + 52) * 4294967296;
            if (fileSize === 0 && fnSize > 0) fileSize = fnSize;
          }
        }
      } else if (attrType === 0x80 && attrName === '$J' && form === 1 && ap + 64 <= ap + attrLen) {
        const loVcn = attrBuf.readUInt32LE(ap + 16) + attrBuf.readUInt32LE(ap + 20) * 4294967296;
        const hiVcn = attrBuf.readUInt32LE(ap + 24) + attrBuf.readUInt32LE(ap + 28) * 4294967296;
        const mpOff = attrBuf.readUInt16LE(ap + 32);
        usnSize = attrBuf.readUInt32LE(ap + 48) + attrBuf.readUInt32LE(ap + 52) * 4294967296;
        if (ap + mpOff < ap + attrLen) {
          usnRuns = decodeNtfsRunlistCjs(attrBuf, ap + mpOff, ap + attrLen, loVcn, hiVcn);
        }
      } else if (attrType === 0x80 && nameLen === 0) {
        if ((attrFlags & 0x0001) !== 0) ntfsCompressed = true;
        if ((attrFlags & 0x4000) !== 0) ntfsEncrypted = true;
        if (form === 0 && ap + 24 <= attrUsedBytes) {
          const vl = attrBuf.readUInt32LE(ap + 16);
          const vo = attrBuf.readUInt16LE(ap + 20);
          if (ap + vo + vl <= ap + attrLen) {
            fileSize = vl;
            residentPayload = Buffer.from(attrBuf.subarray(ap + vo, ap + vo + vl));
          }
        } else if (form === 1 && ap + 64 <= ap + attrLen) {
          const loVcn = attrBuf.readUInt32LE(ap + 16) + attrBuf.readUInt32LE(ap + 20) * 4294967296;
          const hiVcn = attrBuf.readUInt32LE(ap + 24) + attrBuf.readUInt32LE(ap + 28) * 4294967296;
          const mpOff = attrBuf.readUInt16LE(ap + 32);
          if (loVcn === 0) {
            fileSize = attrBuf.readUInt32LE(ap + 48) + attrBuf.readUInt32LE(ap + 52) * 4294967296;
            const cuShift = (attrFlags & 0x0001) !== 0 && ap + 34 < ap + attrLen ? attrBuf[ap + 34] : 0;
            if (cuShift > 0) {
              compressionUnitClusters = 1 << Math.min(8, cuShift);
            } else if ((attrFlags & 0x0001) !== 0 || ntfsCompressed) {
              compressionUnitClusters = 16;
            }
          }
          if (ap + mpOff < ap + attrLen) {
            const decoded = decodeNtfsRunlistCjs(attrBuf, ap + mpOff, ap + attrLen, loVcn, hiVcn);
            if (decoded.truncated) runlistTruncated = true;
            if (decoded.length > 0) {
              const totalDecodedClusters = decoded.reduce((s, r) => s + r.clusterCount, 0);
              const computedHiVcn = loVcn + Math.max(0, totalDecodedClusters - 1);
              rawRunSegments.push({ loVcn, hiVcn: Math.max(hiVcn, computedHiVcn), runs: decoded });
            }
          }
        }
      }
      ap += attrLen;
    }
  };

  inspectRecordAttrs(rec, usedBytes, false);

  // Follow NTFS $ATTRIBUTE_LIST (0x20) extension MFT records with back-pointer & sequence validation (#10)
  if (extRecordsToInspect.size > 0 && mftContext && Array.isArray(mftContext.mftRuns)) {
    const extBuf = Buffer.allocUnsafe(recSize);
    for (const [extRecNum, expectedExtSeq] of extRecordsToInspect.entries()) {
      const extOff = resolveMftRecordByteOffset(part, mftContext.mftRuns, extRecNum, recSize);
      if (extOff < 0 || extOff + recSize > limitBytes) {
        runsDiscontinuous = true;
        continue;
      }
      try {
        if (readAlignedSync(fd, extBuf, 0, recSize, extOff, sectorSize) < recSize) {
          runsDiscontinuous = true;
          continue;
        }
      } catch {
        runsDiscontinuous = true;
        continue;
      }
      const extCopy = Buffer.from(extBuf);
      if (!applyMftUsaFixup(extCopy, recSize)) {
        runsDiscontinuous = true;
        continue;
      }
      const extSeq = extCopy.readUInt16LE(16);
      if (expectedExtSeq > 0 && extSeq > 0 && extSeq !== expectedExtSeq) {
        runsDiscontinuous = true;
        continue;
      }
      const extBaseLow = extCopy.readUInt32LE(32);
      const extBaseMid = extCopy.readUInt16LE(36);
      const extBaseSeq = extCopy.readUInt16LE(38);
      const extBaseRec = extBaseLow + extBaseMid * 4294967296;
      if (extBaseRec !== recordNumber || (baseSeq > 0 && extBaseSeq > 0 && extBaseSeq !== baseSeq)) {
        runsDiscontinuous = true;
        continue;
      }
      const extUsed = extCopy.readUInt32LE(24);
      inspectRecordAttrs(extCopy, extUsed, true);
    }
  }

  rawRunSegments.sort((a, b) => a.loVcn - b.loVcn);
  const rawRuns = [];
  let expectedNextVcn = 0;
  for (const seg of rawRunSegments) {
    if (seg.loVcn !== expectedNextVcn) {
      runsDiscontinuous = true;
    }
    rawRuns.push(...seg.runs);
    const segClusters = seg.runs.reduce((s, r) => s + r.clusterCount, 0);
    expectedNextVcn = Math.max(expectedNextVcn, seg.loVcn + segClusters);
  }

  if (!filename) return null;
  const volKey = part.volStart;

  if (isDirectory && recordNumber >= 5) {
    dirMap.set(`${volKey}:${recordNumber}`, { parentRecord, name: filename });
    return { consumed: true };
  }

  if (recordNumber === 6 && filename === '$Bitmap') {
    if (residentPayload && residentPayload.length > 0) {
      const bm = Buffer.from(residentPayload);
      const totalSecs = Math.ceil(bm.length / 512);
      const valMask = Buffer.alloc(Math.ceil(totalSecs / 8), 0xff);
      bm.sectorValidity = valMask;
      bitmapByVol.set(volKey, bm);
    } else if (rawRuns.length > 0 && fileSize > 0) {
      const bmSize = Math.min(fileSize, NTFS_BITMAP_MAX_BYTES);
      const bm = Buffer.alloc(bmSize);
      const totalSecs = Math.ceil(bmSize / 512);
      const valMask = Buffer.alloc(Math.ceil(totalSecs / 8), 0);
      let hadBitmapError = false;
      let bmCursor = 0;
      for (const r of rawRuns) {
        if (bmCursor >= bmSize) break;
        const take = Math.min(r.clusterCount * part.clusterBytes, bmSize - bmCursor);
        if (r.lcn >= 0) {
          const bOff = part.volStart + r.lcn * part.clusterBytes;
          if (bOff + take <= limitBytes) {
            try {
              const readRes = readAlignedResilientSync(fd, bm, bmCursor, take, bOff, sectorSize);
              const readEndByte = bmCursor + readRes.bytesRead;
              const startSec = Math.floor(bmCursor / 512);
              const endSec = Math.floor((readEndByte - 1) / 512);
              for (let s = startSec; s <= endSec; s++) {
                valMask[Math.floor(s / 8)] |= 1 << (s % 8);
              }
              if (readRes.bytesRead < take || readRes.skippedSectors > 0) {
                hadBitmapError = true;
                for (const sr of readRes.skippedRanges) {
                  const relStart = sr.offset - bOff;
                  const relEnd = relStart + sr.length;
                  const badS0 = Math.max(0, Math.floor((bmCursor + relStart) / 512));
                  const badS1 = Math.min(totalSecs - 1, Math.floor((bmCursor + relEnd - 1) / 512));
                  for (let s = badS0; s <= badS1; s++) {
                    valMask[Math.floor(s / 8)] &= ~(1 << (s % 8));
                  }
                }
              }
            } catch {
              hadBitmapError = true;
            }
          } else {
            hadBitmapError = true;
          }
        } else {
          const startSec = Math.floor(bmCursor / 512);
          const endSec = Math.floor((bmCursor + take - 1) / 512);
          for (let s = startSec; s <= endSec; s++) {
            valMask[Math.floor(s / 8)] |= 1 << (s % 8);
          }
        }
        bmCursor += take;
      }
      bm.sectorValidity = valMask;
      bm.hadReadError = hadBitmapError;
      bitmapByVol.set(volKey, bm);
      if (hadBitmapError) {
        return { consumed: true, bitmapWarning: `NTFS $Bitmap had unreadable sector(s) on volume @ ${part.volStart}; affected clusters cannot be verified as free.` };
      }
    }
    return { consumed: true };
  }

  if (filename === '$UsnJrnl' && usnRuns.length > 0) {
    return { consumed: true, usnVol: part, usnRuns, usnSize };
  }

  const isDeleted = !inUse;
  if (
    (!isDeleted && !includeExisting) ||
    (filename.startsWith('$') && !isRecycleBinEntryName(filename)) ||
    fileSize === 0
  ) {
    return null;
  }
  const ext = path.extname(filename).replace(/^\./, '').toLowerCase();

  const detailTags = [];
  if (ntfsEncrypted) detailTags.push('EFS-encrypted (requires Windows EFS certificate/key)');
  if (ntfsCompressed) detailTags.push('NTFS compressed stream');

  if (residentPayload) {
    return {
      consumed: true,
      volKey,
      parentRecord,
      isDeleted,
      rawRuns: [],
      entry: {
        id: `mft-${absOffset}-${recordNumber}`,
        filename,
        originalPath: filename,
        extensionHint: ext,
        size: residentPayload.length,
        calculatedSize: residentPayload.length,
        modifiedAt,
        sourceKind: 'ntfs-mft',
        isDeleted,
        scanPhase: 'quick',
        offset: absOffset,
        sector: Math.floor(absOffset / sectorSize),
        devicePath: '',
        mftResident: true,
        ntfsCompressed,
        ntfsEncrypted,
        details: detailTags.length > 0 ? detailTags.join(' · ') : undefined,
        discoveryCrc32: computeCrc32Cjs(residentPayload, residentPayload.length),
        headerSample: new Uint8Array(residentPayload),
      },
    };
  }

  if (rawRuns.length === 0) return null;
  const extents = [];
  let rem = fileSize;
  let truncatedExtentOutOfBounds = false;
  for (const r of rawRuns) {
    if (rem <= 0) break;
    const runBytes = Math.min(rem, r.clusterCount * part.clusterBytes);
    if (r.lcn >= 0) {
      const byteOff = part.volStart + r.lcn * part.clusterBytes;
      if (byteOff + runBytes <= limitBytes) {
        extents.push({ offset: byteOff, length: runBytes });
      } else {
        truncatedExtentOutOfBounds = true;
      }
    } else {
      extents.push({ offset: -1, length: runBytes });
    }
    rem -= runBytes;
  }
  const firstRealExtent = extents.find((e) => e.offset >= 0);
  if (!firstRealExtent) return null;

  const sampleTargetLen = Math.min(65536, fileSize || firstRealExtent.length);
  const isRecycleIStub = Boolean(mftContext?.keepRecycleIStubHeaders && /^\$I[A-Za-z0-9]{4,}/i.test(filename));
  const deferHeaderRead = Boolean(mftContext?.skipHeaderSample && !isRecycleIStub);
  let hdrCursor = 0;
  let hdrBuf = null;
  if (!deferHeaderRead) {
    hdrBuf = Buffer.alloc(sampleTargetLen);
    for (const extRun of extents) {
      if (hdrCursor >= sampleTargetLen) break;
      const take = Math.min(extRun.length, sampleTargetLen - hdrCursor);
      if (extRun.offset >= 0) {
        try {
          readAlignedSync(fd, hdrBuf, hdrCursor, take, extRun.offset, sectorSize);
        } catch {
          // leave zero-filled tail in sample on unreadable sector
        }
      }
      hdrCursor += take;
    }
  }

  if (runsDiscontinuous) detailTags.push('Incomplete/discontinuous $ATTRIBUTE_LIST VCN chain');
  if (runlistTruncated) detailTags.push('NTFS runlist truncated above 4,096 extents');
  if (truncatedExtentOutOfBounds) detailTags.push('Run extent exceeds source image bounds');

  return {
    consumed: true,
    volKey,
    parentRecord,
    isDeleted,
    rawRuns,
    runsDiscontinuous,
    runlistTruncated,
    truncatedExtentOutOfBounds,
    entry: {
      id: `mft-${absOffset}-${recordNumber}`,
      filename,
      originalPath: filename,
      extensionHint: ext,
      size: fileSize,
      calculatedSize: fileSize,
      truncated: Boolean(runsDiscontinuous || runlistTruncated || truncatedExtentOutOfBounds),
      modifiedAt,
      sourceKind: 'ntfs-mft',
      isDeleted,
      scanPhase: 'quick',
      offset: firstRealExtent.offset,
      sector: Math.floor(absOffset / sectorSize),
      sectorSize,
      volStart: part.volStart,
      clusterBytes: part.clusterBytes,
      devicePath: '',
      runs: extents,
      compressedRuns: ntfsCompressed ? rawRuns.map((r) => ({ lcn: r.lcn, clusterCount: r.clusterCount })) : undefined,
      compressionUnitClusters: ntfsCompressed ? compressionUnitClusters || 16 : undefined,
      mftResident: false,
      ntfsCompressed,
      ntfsEncrypted,
      needsHeaderSample: deferHeaderRead || hdrCursor <= 0 ? true : undefined,
      details: detailTags.length > 0 ? detailTags.join(' · ') : undefined,
      discoveryCrc32: deferHeaderRead || hdrCursor <= 0 ? undefined : computeCrc32Cjs(hdrBuf, hdrCursor),
      headerSample: deferHeaderRead || hdrCursor <= 0 ? new Uint8Array(0) : new Uint8Array(hdrBuf.buffer, hdrBuf.byteOffset, hdrCursor),
    },
  };
}

function hydrateEntryHeaderSamplesSync(fd, entries, limitBytes, sectorSize = 512) {
  if (!Array.isArray(entries) || entries.length === 0) return;
  for (const entry of entries) {
    if (!entry || !entry.needsHeaderSample) continue;
    delete entry.needsHeaderSample;
    if (entry.mftResident || !entry.size) continue;
    const effSec = entry.sectorSize || sectorSize || 512;
    const sampleTargetLen = Math.min(65536, entry.size || 65536);
    if (sampleTargetLen <= 0) continue;
    const hdrBuf = Buffer.alloc(sampleTargetLen);
    let hdrCursor = 0;
    const extents = Array.isArray(entry.runs) && entry.runs.length > 0
      ? entry.runs
      : entry.offset > 0
        ? [{ offset: entry.offset, length: Math.min(entry.size, limitBytes - entry.offset) }]
        : [];
    for (const extRun of extents) {
      if (hdrCursor >= sampleTargetLen) break;
      const take = Math.min(extRun.length, sampleTargetLen - hdrCursor);
      if (extRun.offset >= 0 && extRun.offset + take <= limitBytes) {
        try {
          readAlignedSync(fd, hdrBuf, hdrCursor, take, extRun.offset, effSec);
        } catch {
          // leave zero-filled tail on unreadable sector
        }
      }
      hdrCursor += take;
    }
    entry.discoveryCrc32 = hdrCursor > 0 ? computeCrc32Cjs(hdrBuf, hdrCursor) : undefined;
    entry.headerSample = new Uint8Array(hdrBuf.buffer, hdrBuf.byteOffset, hdrCursor);
  }
}

async function hydrateEntryHeaderSamplesAsync(fd, entries, limitBytes, sectorSize = 512, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return;
  const cancelState = options.cancelState || null;
  const yieldEvery = Math.max(8, Number(options.yieldEvery) || 24);
  let processed = 0;
  for (const entry of entries) {
    if (cancelState?.cancelled) break;
    if (!entry || !entry.needsHeaderSample) continue;
    delete entry.needsHeaderSample;
    if (entry.mftResident || !entry.size) continue;
    const effSec = entry.sectorSize || sectorSize || 512;
    const sampleTargetLen = Math.min(65536, entry.size || 65536);
    if (sampleTargetLen <= 0) continue;
    const hdrBuf = Buffer.alloc(sampleTargetLen);
    let hdrCursor = 0;
    const extents = Array.isArray(entry.runs) && entry.runs.length > 0
      ? entry.runs
      : entry.offset > 0
        ? [{ offset: entry.offset, length: Math.min(entry.size, limitBytes - entry.offset) }]
        : [];
    for (const extRun of extents) {
      if (hdrCursor >= sampleTargetLen) break;
      const take = Math.min(extRun.length, sampleTargetLen - hdrCursor);
      if (extRun.offset >= 0 && extRun.offset + take <= limitBytes) {
        try {
          readAlignedSync(fd, hdrBuf, hdrCursor, take, extRun.offset, effSec);
        } catch {
          // leave zero-filled tail
        }
      }
      hdrCursor += take;
    }
    entry.discoveryCrc32 = hdrCursor > 0 ? computeCrc32Cjs(hdrBuf, hdrCursor) : undefined;
    entry.headerSample = new Uint8Array(hdrBuf.buffer, hdrBuf.byteOffset, hdrCursor);
    processed++;
    if (processed % yieldEvery === 0) {
      await new Promise((r) => setImmediate(r));
      if (cancelState?.cancelled) break;
    }
  }
}

function readNtfsBootAndMftLayout(fd, part, limitBytes) {
  const sectorSize = part.sectorSize || 512;
  const boot = Buffer.allocUnsafe(512);
  try {
    if (readAlignedSync(fd, boot, 0, 512, part.volStart, sectorSize) < 512) return null;
  } catch {
    return null;
  }
  const mftStartLcn = Number(boot.readBigUInt64LE(48));
  if (!Number.isFinite(mftStartLcn) || mftStartLcn <= 0) return null;

  const bps = [512, 1024, 2048, 4096].includes(boot.readUInt16LE(11)) ? boot.readUInt16LE(11) : sectorSize;
  const spc = boot[13] || 8;
  const clusterBytes = Math.max(512, bps * spc);
  const rawMft = boot.readInt8(64);
  const mftRecSize =
    part.mftRecSize ||
    (rawMft < 0
      ? 1 << Math.min(12, Math.max(9, -rawMft))
      : Math.max(512, Math.min(4096, (rawMft || 1) * clusterBytes)));

  part.clusterBytes = clusterBytes;
  part.mftRecSize = mftRecSize;
  part.sectorSize = Math.max(sectorSize, bps);

  const mftOffset0 = part.volStart + mftStartLcn * clusterBytes;
  if (mftOffset0 + mftRecSize > limitBytes) return null;

  const rec0 = Buffer.allocUnsafe(mftRecSize);
  try {
    if (readAlignedSync(fd, rec0, 0, mftRecSize, mftOffset0, part.sectorSize) < mftRecSize) return null;
  } catch {
    return null;
  }
  if (!applyMftUsaFixup(rec0, mftRecSize)) return null;

  const firstAttr = rec0.readUInt16LE(20);
  const usedBytes = rec0.readUInt32LE(24);
  const rec0Seq = rec0.readUInt16LE(16);
  const mftSegments = [];
  const mftExtRecs = new Map();
  let pos = firstAttr;
  while (pos + 16 <= usedBytes && pos + 16 <= mftRecSize) {
    const at = rec0.readUInt32LE(pos);
    if (at === 0xffffffff) break;
    const al = rec0.readUInt32LE(pos + 4);
    if (al < 16 || pos + al > usedBytes) break;
    const form = rec0[pos + 8];
    if (at === 0x20 && form === 0 && pos + 24 <= usedBytes) {
      const vl = rec0.readUInt32LE(pos + 16);
      const vo = rec0.readUInt16LE(pos + 20);
      if (pos + vo + vl <= pos + al) {
        for (const e of parseAttrListBytes(rec0, pos + vo, pos + vo + vl)) {
          if (e.type === 0x80 && e.nameLen === 0 && e.extRecNum > 0 && !mftExtRecs.has(e.extRecNum)) {
            mftExtRecs.set(e.extRecNum, e.extSeq || 0);
          }
        }
      }
    } else if (at === 0x80 && form === 1 && rec0[pos + 9] === 0 && pos + 64 <= pos + al) {
      const loVcn = rec0.readUInt32LE(pos + 16) + rec0.readUInt32LE(pos + 20) * 4294967296;
      const hiVcn = rec0.readUInt32LE(pos + 24) + rec0.readUInt32LE(pos + 28) * 4294967296;
      const mpOff = rec0.readUInt16LE(pos + 32);
      const decoded = decodeNtfsRunlistCjs(rec0, pos + mpOff, pos + al, loVcn, hiVcn);
      if (decoded.length > 0) mftSegments.push({ loVcn, runs: decoded });
    }
    pos += al;
  }

  let baseRuns = mftSegments.length > 0 ? mftSegments.flatMap((s) => s.runs) : [{ lcn: mftStartLcn, clusterCount: 64 }];
  if (mftExtRecs.size > 0) {
    const extBuf = Buffer.allocUnsafe(mftRecSize);
    for (const [extRecNum, expectedSeq] of mftExtRecs.entries()) {
      const extOff = resolveMftRecordByteOffset(part, baseRuns, extRecNum, mftRecSize);
      if (extOff < 0 || extOff + mftRecSize > limitBytes) continue;
      try {
        if (readAlignedSync(fd, extBuf, 0, mftRecSize, extOff, part.sectorSize) < mftRecSize) continue;
      } catch {
        continue;
      }
      const extCopy = Buffer.from(extBuf);
      if (!applyMftUsaFixup(extCopy, mftRecSize)) continue;
      if (expectedSeq > 0 && extCopy.readUInt16LE(16) > 0 && extCopy.readUInt16LE(16) !== expectedSeq) continue;
      const eBase = extCopy.readUInt32LE(32) + extCopy.readUInt16LE(36) * 4294967296;
      const eBaseSeq = extCopy.readUInt16LE(38);
      if (eBase !== 0 || (rec0Seq > 0 && eBaseSeq > 0 && eBaseSeq !== rec0Seq)) continue;
      const eUsed = extCopy.readUInt32LE(24);
      let ep = extCopy.readUInt16LE(20);
      while (ep + 16 <= eUsed && ep + 16 <= mftRecSize) {
        const eat = extCopy.readUInt32LE(ep);
        if (eat === 0xffffffff) break;
        const eal = extCopy.readUInt32LE(ep + 4);
        if (eal < 16 || ep + eal > eUsed) break;
        if (eat === 0x80 && extCopy[ep + 8] === 1 && extCopy[ep + 9] === 0 && ep + 64 <= ep + eal) {
          const loVcn = extCopy.readUInt32LE(ep + 16) + extCopy.readUInt32LE(ep + 20) * 4294967296;
          const hiVcn = extCopy.readUInt32LE(ep + 24) + extCopy.readUInt32LE(ep + 28) * 4294967296;
          const mpOff = extCopy.readUInt16LE(ep + 32);
          const decoded = decodeNtfsRunlistCjs(extCopy, ep + mpOff, ep + eal, loVcn, hiVcn);
          if (decoded.length > 0) mftSegments.push({ loVcn, runs: decoded });
        }
        ep += eal;
      }
    }
    if (mftSegments.length > 0) {
      mftSegments.sort((a, b) => a.loVcn - b.loVcn);
      baseRuns = mftSegments.flatMap((s) => s.runs);
    }
  }

  return { mftRuns: baseRuns, mftRecSize, sectorSize: part.sectorSize, mftStartLcn };
}

/**
 * Extracts only NTFS $Bitmap (Record #6) so unallocated-only Deep Scan mode always has
 * genuine allocation bitmaps even when starting directly at Phase 2.
 */
function loadNtfsBitmapsOnly(fd, ntfsParts, limitBytes) {
  const bitmapByVol = new Map();
  const warnings = [];
  for (const part of ntfsParts) {
    const layout = readNtfsBootAndMftLayout(fd, part, limitBytes);
    if (!layout) continue;
    const off6 = resolveMftRecordByteOffset(part, layout.mftRuns, 6, layout.mftRecSize);
    if (off6 < 0 || off6 + layout.mftRecSize > limitBytes) continue;
    const buf = Buffer.allocUnsafe(layout.mftRecSize);
    try {
      if (readAlignedSync(fd, buf, 0, layout.mftRecSize, off6, layout.sectorSize) < layout.mftRecSize) continue;
      const res = parseMftRecordBuffer(buf, off6, [part], fd, limitBytes, new Map(), bitmapByVol, true, layout);
      if (res?.bitmapWarning) warnings.push(res.bitmapWarning);
    } catch {
      warnings.push(`Could not read NTFS $Bitmap on volume @ ${part.volStart}; unallocated filter cannot verify this volume.`);
    }
  }
  return { bitmapByVol, warnings };
}

// Fast Contiguous NTFS $MFT + $UsnJrnl:$J Streamer (resilient to bad sectors, supports dynamic geometry & extension records)
function scanNtfsMftContiguous(fd, devicePath, ntfsParts, limitBytes, includeExisting = false, maxRecords = DEFAULT_MAX_MFT_RECORDS, options = {}) {
  const candidates = [];
  const dirMap = new Map();
  const bitmapByVol = new Map();
  const usnSources = [];
  const entries = [];
  const warnings = [];
  let recordCount = 0;
  let skippedBadReads = 0;

  for (const part of ntfsParts) {
    const layout = readNtfsBootAndMftLayout(fd, part, limitBytes);
    if (!layout) {
      warnings.push(`Skipped NTFS volume @ ${part.volStart} (unreadable boot sector or $MFT record #0).`);
      continue;
    }
    const { mftRuns, mftRecSize, sectorSize } = layout;
    const parseCtx = {
      ...layout,
      skipHeaderSample: Boolean(options.skipHeaderSample),
      keepRecycleIStubHeaders: Boolean(options.keepRecycleIStubHeaders),
    };
    const chunkSize = 4 * 1024 * 1024;
    const chunkBuf = Buffer.allocUnsafe(chunkSize);

    for (const run of mftRuns) {
      if (run.lcn < 0 || recordCount >= maxRecords) continue;
      let runByteStart = part.volStart + run.lcn * part.clusterBytes;
      let remBytes = run.clusterCount * part.clusterBytes;
      while (remBytes >= mftRecSize && runByteStart + mftRecSize <= limitBytes && recordCount < maxRecords) {
        const toRead = Math.min(chunkSize, remBytes, limitBytes - runByteStart);
        const alignedRead = Math.floor(toRead / mftRecSize) * mftRecSize;
        if (alignedRead < mftRecSize) break;
        let readRes;
        try {
          readRes = readAlignedResilientSync(fd, chunkBuf, 0, alignedRead, runByteStart, sectorSize);
        } catch (err) {
          skippedBadReads++;
          warnings.push(`Aborted unreadable $MFT extent @ ${runByteStart}: ${err?.message || 'I/O error'}`);
          break;
        }
        if (readRes.skippedSectors > 0) skippedBadReads += readRes.skippedSectors;
        const n = readRes.bytesRead;
        if (n < mftRecSize) break;

        for (let off = 0; off + mftRecSize <= n && recordCount < maxRecords; off += mftRecSize) {
          recordCount++;
          const mftRes = parseMftRecordBuffer(
            chunkBuf.subarray(off, off + mftRecSize),
            runByteStart + off,
            [part],
            fd,
            limitBytes,
            dirMap,
            bitmapByVol,
            includeExisting,
            parseCtx,
          );
          if (mftRes?.bitmapWarning) {
            warnings.push(mftRes.bitmapWarning);
          } else if (mftRes?.usnRuns) {
            usnSources.push(mftRes);
          } else if (mftRes?.entry) {
            mftRes.entry.devicePath = devicePath;
            if (part.isLostPartition) {
              mftRes.entry.isLostPartition = true;
              mftRes.entry.partitionName = part.overlapsListedVolume
                ? 'Overlapping Lost Partition (NTFS)'
                : 'Lost Partition (NTFS)';
            }
            candidates.push(mftRes);
            entries.push(mftRes.entry);
          }
        }
        runByteStart += n;
        remBytes -= n;
      }
    }
  }

  const truncatedByLimit = recordCount >= maxRecords;
  if (truncatedByLimit) {
    warnings.push(`NTFS Quick Scan reached the ${maxRecords.toLocaleString()} MFT record cap.`);
  }
  if (skippedBadReads > 0) {
    warnings.push(`NTFS Quick Scan skipped ${skippedBadReads} unreadable $MFT sector(s).`);
  }

  finalizeNtfsMftMetadata(candidates, dirMap, bitmapByVol);
  const pairedCandidates = rePairDeletedRecycleRecordsCjs(candidates);
  entries.length = 0;
  for (const c of pairedCandidates) {
    if (c?.entry) entries.push(c.entry);
  }

  // Parse recent $UsnJrnl:$J deleted entries (filter sparse runs before tail slice)
  const usnTailCount = Math.max(1, Number(options.usnTailRuns) || 4);
  for (const src of usnSources) {
    const part = src.usnVol;
    const secSize = part.sectorSize || 512;
    const tailRuns = src.usnRuns.filter((r) => r.lcn >= 0).slice(-usnTailCount);
    for (const r of tailRuns) {
      const off = part.volStart + r.lcn * part.clusterBytes;
      const len = Math.min(4 * 1024 * 1024, r.clusterCount * part.clusterBytes, limitBytes - off);
      if (len < 128) continue;
      const uBuf = Buffer.allocUnsafe(len);
      try {
        const n = readAlignedSync(fd, uBuf, 0, len, off, secSize);
        const usnEntries = parseUsnJournalBufferCjs(uBuf.subarray(0, n), dirMap, part.volStart, 400);
        for (const u of usnEntries) {
          u.devicePath = devicePath;
          if (part.isLostPartition) {
            u.isLostPartition = true;
            u.partitionName = part.overlapsListedVolume
              ? 'Overlapping Lost Partition (NTFS)'
              : 'Lost Partition (NTFS)';
          }
          entries.push(u);
        }
      } catch {
        // skip unreadable USN slice
      }
    }
  }

  return { entries, dirMap, bitmapByVol, warnings, truncatedByLimit, skippedBadReads };
}

/**
 * Async yielding variant of `scanNtfsMftContiguous` used by IPC Quick Scan and location hunts
 * so pause, cancel, and Electron UI events remain responsive without freezing the main thread.
 */
async function scanNtfsMftContiguousAsync(
  fd,
  devicePath,
  ntfsParts,
  limitBytes,
  includeExisting = false,
  maxRecords = DEFAULT_MAX_MFT_RECORDS,
  scanState = null,
  options = {},
) {
  const candidates = [];
  const dirMap = new Map();
  const bitmapByVol = new Map();
  const usnSources = [];
  const entries = [];
  const warnings = [];
  let recordCount = 0;
  let skippedBadReads = 0;

  const waitIfPausedOrCancelled = async () => {
    if (!scanState) return false;
    while (scanState.paused && !scanState.cancelled) {
      await new Promise((r) => setTimeout(r, 80));
    }
    return Boolean(scanState.cancelled);
  };

  for (const part of ntfsParts) {
    if (await waitIfPausedOrCancelled()) break;
    const layout = readNtfsBootAndMftLayout(fd, part, limitBytes);
    if (!layout) {
      warnings.push(`Skipped NTFS volume @ ${part.volStart} (unreadable boot sector or $MFT record #0).`);
      continue;
    }
    const { mftRuns, mftRecSize, sectorSize } = layout;
    const parseCtx = {
      ...layout,
      skipHeaderSample: Boolean(options.skipHeaderSample),
      keepRecycleIStubHeaders: Boolean(options.keepRecycleIStubHeaders),
    };
    const chunkSize = 4 * 1024 * 1024;
    const chunkBuf = Buffer.allocUnsafe(chunkSize);

    for (const run of mftRuns) {
      if (run.lcn < 0 || recordCount >= maxRecords) continue;
      if (await waitIfPausedOrCancelled()) break;
      let runByteStart = part.volStart + run.lcn * part.clusterBytes;
      let remBytes = run.clusterCount * part.clusterBytes;
      while (remBytes >= mftRecSize && runByteStart + mftRecSize <= limitBytes && recordCount < maxRecords) {
        if (await waitIfPausedOrCancelled()) break;
        const toRead = Math.min(chunkSize, remBytes, limitBytes - runByteStart);
        const alignedRead = Math.floor(toRead / mftRecSize) * mftRecSize;
        if (alignedRead < mftRecSize) break;
        let readRes;
        try {
          readRes = readAlignedResilientSync(fd, chunkBuf, 0, alignedRead, runByteStart, sectorSize);
        } catch (err) {
          skippedBadReads++;
          warnings.push(`Aborted unreadable $MFT extent @ ${runByteStart}: ${err?.message || 'I/O error'}`);
          break;
        }
        if (readRes.skippedSectors > 0) skippedBadReads += readRes.skippedSectors;
        const n = readRes.bytesRead;
        if (n < mftRecSize) break;

        for (let off = 0; off + mftRecSize <= n && recordCount < maxRecords; off += mftRecSize) {
          recordCount++;
          if (recordCount % 512 === 0) {
            await new Promise((r) => setImmediate(r));
            if (await waitIfPausedOrCancelled()) break;
          }
          const mftRes = parseMftRecordBuffer(
            chunkBuf.subarray(off, off + mftRecSize),
            runByteStart + off,
            [part],
            fd,
            limitBytes,
            dirMap,
            bitmapByVol,
            includeExisting,
            parseCtx,
          );
          if (mftRes?.bitmapWarning) {
            warnings.push(mftRes.bitmapWarning);
          } else if (mftRes?.usnRuns) {
            usnSources.push(mftRes);
          } else if (mftRes?.entry) {
            mftRes.entry.devicePath = devicePath;
            if (part.isLostPartition) {
              mftRes.entry.isLostPartition = true;
              mftRes.entry.partitionName = part.overlapsListedVolume
                ? 'Overlapping Lost Partition (NTFS)'
                : 'Lost Partition (NTFS)';
            }
            candidates.push(mftRes);
            entries.push(mftRes.entry);
          }
        }
        runByteStart += n;
        remBytes -= n;
        await new Promise((r) => setImmediate(r));
      }
    }
  }

  const truncatedByLimit = recordCount >= maxRecords;
  if (truncatedByLimit) {
    warnings.push(`NTFS Quick Scan reached the ${maxRecords.toLocaleString()} MFT record cap.`);
  }
  if (skippedBadReads > 0) {
    warnings.push(`NTFS Quick Scan skipped ${skippedBadReads} unreadable $MFT sector(s).`);
  }

  await finalizeNtfsMftMetadataAsync(candidates, dirMap, bitmapByVol, scanState);
  const pairedCandidates = rePairDeletedRecycleRecordsCjs(candidates);
  entries.length = 0;
  for (const c of pairedCandidates) {
    if (c?.entry) entries.push(c.entry);
  }

  const usnTailCount = Math.max(1, Number(options.usnTailRuns) || 4);
  if (!scanState?.cancelled) {
    for (const src of usnSources) {
      if (await waitIfPausedOrCancelled()) break;
      const part = src.usnVol;
      const secSize = part.sectorSize || 512;
      const tailRuns = src.usnRuns.filter((r) => r.lcn >= 0).slice(-usnTailCount);
      for (const r of tailRuns) {
        const off = part.volStart + r.lcn * part.clusterBytes;
        const len = Math.min(4 * 1024 * 1024, r.clusterCount * part.clusterBytes, limitBytes - off);
        if (len < 128) continue;
        const uBuf = Buffer.allocUnsafe(len);
        try {
          const n = readAlignedSync(fd, uBuf, 0, len, off, secSize);
          const usnEntries = parseUsnJournalBufferCjs(uBuf.subarray(0, n), dirMap, part.volStart, 400);
          for (const u of usnEntries) {
            u.devicePath = devicePath;
            if (part.isLostPartition) {
              u.isLostPartition = true;
              u.partitionName = part.overlapsListedVolume
                ? 'Overlapping Lost Partition (NTFS)'
                : 'Lost Partition (NTFS)';
            }
            entries.push(u);
          }
        } catch {
          // skip unreadable USN slice
        }
        await new Promise((r) => setImmediate(r));
      }
    }
  }

  return { entries, dirMap, bitmapByVol, warnings, truncatedByLimit, skippedBadReads };
}

function finalizeNtfsMftMetadata(mftRecords, dirMap, bitmapByVol) {
  for (const rec of mftRecords) {
    const parts = [rec.entry.filename];
    const visited = new Set();
    let cur = rec.parentRecord;
    let guard = 0;
    while (cur > 5 && !visited.has(cur) && guard < 32) {
      visited.add(cur);
      const node = dirMap.get(`${rec.volKey}:${cur}`);
      if (!node || !node.name || node.name === '.') break;
      parts.unshift(node.name);
      if (node.parentRecord === cur) break;
      cur = node.parentRecord;
      guard++;
    }
    rec.entry.originalPath = `\\${parts.join('\\')}`;

    const bm = bitmapByVol.get(rec.volKey);
    if (bm && rec.rawRuns.length > 0 && rec.isDeleted) {
      let overwritten = false;
      let checkedAllClusters = !bm.hadReadError;
      const valMask = bm.sectorValidity;
      for (const r of rec.rawRuns) {
        if (r.lcn < 0) continue;
        for (let ci = 0; ci < r.clusterCount; ci++) {
          const lcn = r.lcn + ci;
          const bIdx = Math.floor(lcn / 8);
          if (bIdx >= bm.length) {
            checkedAllClusters = false;
            continue;
          }
          if (valMask) {
            const secIdx = Math.floor(bIdx / 512);
            const vByte = Math.floor(secIdx / 8);
            if (vByte >= valMask.length || (valMask[vByte] & (1 << (secIdx % 8))) === 0) {
              checkedAllClusters = false;
              continue;
            }
          }
          if ((bm[bIdx] & (1 << (lcn % 8))) !== 0) {
            overwritten = true;
            break;
          }
        }
        if (overwritten) break;
      }
      rec.entry.mftOverwritten = overwritten;
      rec.entry.mftBitmapIntact = overwritten ? false : checkedAllClusters ? true : undefined;
      if (!overwritten && !checkedAllClusters) {
        rec.entry.details = rec.entry.details
          ? `${rec.entry.details} · $Bitmap check incomplete`
          : 'Allocation check incomplete ($Bitmap unreadable or range exceeded)';
      }
    }
  }
}

async function finalizeNtfsMftMetadataAsync(mftRecords, dirMap, bitmapByVol, scanState = null) {
  let ops = 0;
  for (const rec of mftRecords) {
    if (scanState?.cancelled) break;
    ops++;
    if (ops % 512 === 0) {
      await new Promise((r) => setImmediate(r));
      if (scanState?.cancelled) break;
    }
    const parts = [rec.entry.filename];
    const visited = new Set();
    let cur = rec.parentRecord;
    let guard = 0;
    while (cur > 5 && !visited.has(cur) && guard < 32) {
      visited.add(cur);
      const node = dirMap.get(`${rec.volKey}:${cur}`);
      if (!node || !node.name || node.name === '.') break;
      parts.unshift(node.name);
      if (node.parentRecord === cur) break;
      cur = node.parentRecord;
      guard++;
    }
    rec.entry.originalPath = `\\${parts.join('\\')}`;

    const bm = bitmapByVol.get(rec.volKey);
    if (bm && rec.rawRuns.length > 0 && rec.isDeleted) {
      let overwritten = false;
      let checkedAllClusters = !bm.hadReadError;
      const valMask = bm.sectorValidity;
      for (const r of rec.rawRuns) {
        if (r.lcn < 0) continue;
        for (let ci = 0; ci < r.clusterCount; ci++) {
          const lcn = r.lcn + ci;
          const bIdx = Math.floor(lcn / 8);
          if (bIdx >= bm.length) {
            checkedAllClusters = false;
            continue;
          }
          if (valMask) {
            const secIdx = Math.floor(bIdx / 512);
            const vByte = Math.floor(secIdx / 8);
            if (vByte >= valMask.length || (valMask[vByte] & (1 << (secIdx % 8))) === 0) {
              checkedAllClusters = false;
              continue;
            }
          }
          if ((bm[bIdx] & (1 << (lcn % 8))) !== 0) {
            overwritten = true;
            break;
          }
        }
        if (overwritten) break;
      }
      rec.entry.mftOverwritten = overwritten;
      rec.entry.mftBitmapIntact = overwritten ? false : checkedAllClusters ? true : undefined;
      if (!overwritten && !checkedAllClusters) {
        rec.entry.details = rec.entry.details
          ? `${rec.entry.details} · $Bitmap check incomplete`
          : 'Allocation check incomplete ($Bitmap unreadable or range exceeded)';
      }
    }
  }
}

function findDeepestExistingAncestor(targetPath, pathApi = path.win32, lstatFn = fs.lstatSync) {
  let cur = pathApi.resolve(String(targetPath));
  const suffixParts = [];
  for (;;) {
    try {
      lstatFn(cur);
      return { ancestor: cur, suffixParts: suffixParts.reverse() };
    } catch {
      const parent = pathApi.dirname(cur);
      if (!parent || parent === cur) {
        return { ancestor: null, suffixParts: [] };
      }
      const base = pathApi.basename(cur);
      if (base) suffixParts.push(base);
      cur = parent;
    }
  }
}

function realpathNativeSafe(p) {
  try {
    return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return p;
  }
}

function canonicalizePathWithRealpath(targetPath, pathApi = path, lstatFn = fs.lstatSync, realpathFn = realpathNativeSafe) {
  const resolved = pathApi.resolve(String(targetPath));
  const { ancestor, suffixParts } = findDeepestExistingAncestor(resolved, pathApi, lstatFn);
  if (!ancestor) return resolved;
  const realBase = realpathFn(ancestor);
  return suffixParts.length > 0 ? pathApi.join(realBase, ...suffixParts) : realBase;
}

function hasReparsePointOnExistingSegments(targetPath, pathApi = path.win32, lstatFn = fs.lstatSync) {
  const resolved = pathApi.resolve(String(targetPath));
  const root = pathApi.parse(resolved).root;
  const rel = resolved.slice(root.length);
  const segs = rel.split(/[\\/]+/).filter(Boolean);
  let cur = root;
  for (const seg of segs) {
    cur = pathApi.join(cur, seg);
    try {
      const st = lstatFn(cur);
      if (st && typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
        return true;
      }
    } catch {
      break;
    }
  }
  return false;
}

function getBackingDevicePaths(backing) {
  if (!backing) return [];
  const raw = [];
  if (Array.isArray(backing.devicePaths)) {
    for (const p of backing.devicePaths) {
      if (typeof p === 'string' && p.trim()) raw.push(p.trim());
    }
  }
  if (typeof backing.devicePath === 'string' && backing.devicePath.trim()) {
    raw.push(backing.devicePath.trim());
  }
  return Array.from(new Set(raw.map((s) => s.toLowerCase())));
}

async function resolveBackingPhysicalDrive(winPath) {
  if (process.platform !== 'win32' || !winPath || !String(winPath).trim()) return null;
  const resolvedInput = path.win32.resolve(String(winPath));
  const { ancestor } = findDeepestExistingAncestor(resolvedInput, path.win32, fs.lstatSync);
  if (!ancestor) return null;

  const reparsePoint = hasReparsePointOnExistingSegments(resolvedInput, path.win32, fs.lstatSync);
  const probeTarget = realpathNativeSafe(ancestor);

  const psScript = [
    '$p = $env:TD_TARGET_PATH',
    'if (-not $p) { exit 0 }',
    '$code = @"',
    'using System;',
    'using System.Collections.Generic;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public static class TdVolExtentProbe {',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct DISK_EXTENT { public uint DiskNumber; public long StartingOffset; public long ExtentLength; }',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct VDE_HDR { public uint NumberOfDiskExtents; public DISK_EXTENT First; }',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern uint GetFinalPathNameByHandleW(IntPtr hFile, StringBuilder lpszFilePath, uint cchFilePath, uint dwFlags);',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern bool GetVolumePathNameW(string lpszFileName, StringBuilder lpszVolumePathName, uint cchBufferLength);',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern bool GetVolumeNameForVolumeMountPointW(string lpszVolumeMountPoint, StringBuilder lpszVolumeName, uint cchBufferLength);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  public static extern bool DeviceIoControl(IntPtr hDevice, uint dwIoControlCode, IntPtr lpInBuffer, uint nInBufferSize, IntPtr lpOutBuffer, uint nOutBufferSize, out uint lpBytesReturned, IntPtr lpOverlapped);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  public static extern bool CloseHandle(IntPtr hObject);',
    '  public static string GetFinal(string p) {',
    '    IntPtr h = CreateFileW(p, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);',
    '    if (h == new IntPtr(-1)) return null;',
    '    try {',
    '      var sb = new StringBuilder(32768);',
    '      uint n = GetFinalPathNameByHandleW(h, sb, 32767, 0);',
    '      if (n == 0 || n >= 32767) return null;',
    '      string s = sb.ToString();',
    '      if (s.StartsWith("\\\\\\\\?\\\\UNC\\\\", StringComparison.OrdinalIgnoreCase)) return "\\\\\\\\" + s.Substring(8);',
    '      if (s.StartsWith("\\\\\\\\?\\\\", StringComparison.Ordinal)) return s.Substring(4);',
    '      return s;',
    '    } finally { CloseHandle(h); }',
    '  }',
    '  public static string GetVolRoot(string p) {',
    '    var sb = new StringBuilder(4096);',
    '    return GetVolumePathNameW(p, sb, 4095) ? sb.ToString() : null;',
    '  }',
    '  public static string GetVolGuid(string root) {',
    '    var sb = new StringBuilder(256);',
    '    return GetVolumeNameForVolumeMountPointW(root, sb, 255) ? sb.ToString() : null;',
    '  }',
    '  public static int[] GetDisks(string volDev) {',
    '    IntPtr h = CreateFileW(volDev, 0, 7, IntPtr.Zero, 3, 0, IntPtr.Zero);',
    '    if (h == new IntPtr(-1)) return null;',
    '    try {',
    '      int cap = 8192;',
    '      IntPtr buf = Marshal.AllocHGlobal(cap);',
    '      try {',
    '        uint ret = 0;',
    '        if (!DeviceIoControl(h, 0x00560000, IntPtr.Zero, 0, buf, (uint)cap, out ret, IntPtr.Zero)) return null;',
    '        int count = Marshal.ReadInt32(buf, 0);',
    '        if (count <= 0 || count > 256) return new int[0];',
    '        int firstOff = Marshal.OffsetOf(typeof(VDE_HDR), "First").ToInt32();',
    '        int step = Marshal.SizeOf(typeof(DISK_EXTENT));',
    '        var list = new List<int>();',
    '        for (int i = 0; i < count && firstOff + i * step + 4 <= (int)ret; i++) {',
    '          int dn = Marshal.ReadInt32(buf, firstOff + i * step);',
    '          if (!list.Contains(dn)) list.Add(dn);',
    '        }',
    '        return list.ToArray();',
    '      } finally { Marshal.FreeHGlobal(buf); }',
    '    } finally { CloseHandle(h); }',
  '  }',
    '}',
    '"@',
    'if (-not ("TdVolExtentProbe" -as [type])) { Add-Type -TypeDefinition $code -ErrorAction Stop }',
    '$final = [TdVolExtentProbe]::GetFinal($p)',
    'if (-not $final) { $final = $p }',
    'if ($final.StartsWith("\\\\")) { exit 0 }',
    '$volRoot = [TdVolExtentProbe]::GetVolRoot($final)',
    'if (-not $volRoot) { exit 0 }',
    '$volGuid = [TdVolExtentProbe]::GetVolGuid($volRoot)',
    'if (-not $volGuid) { exit 0 }',
    '$volDev = $volGuid.TrimEnd("\\").Replace("\\\\?\\", "\\\\.\\")',
    '$disks = [TdVolExtentProbe]::GetDisks($volDev)',
    'if ($null -eq $disks -or $disks.Count -eq 0) { exit 0 }',
    '[PSCustomObject]@{ FinalPath = $final; VolumeRoot = $volRoot; VolumeGuid = $volGuid; DiskNumbers = @($disks) } | ConvertTo-Json -Compress',
  ].join('\n');

  const rows = await runPowerShellJson(psScript, { TD_TARGET_PATH: probeTarget });
  const row = rows && rows[0];
  const diskNumbers = Array.isArray(row?.DiskNumbers)
    ? row.DiskNumbers.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0)
    : Number.isInteger(Number(row?.DiskNumbers)) && Number(row?.DiskNumbers) >= 0
      ? [Number(row.DiskNumbers)]
      : [];

  if (diskNumbers.length > 0) {
    const devicePaths = Array.from(new Set(diskNumbers.map((n) => `\\\\.\\PhysicalDrive${n}`)));
    const finalStr = typeof row.FinalPath === 'string' && row.FinalPath ? row.FinalPath : probeTarget;
    const volRoot = typeof row.VolumeRoot === 'string' ? row.VolumeRoot : '';
    const letterMatch = (volRoot || finalStr).match(/^([A-Za-z]):/);
    const driveLetter = letterMatch ? `${letterMatch[1].toUpperCase()}:` : null;
    const normGuid = typeof row.VolumeGuid === 'string' ? row.VolumeGuid.replace(/\\+$/, '').toLowerCase() : null;
    return {
      driveLetter,
      devicePath: devicePaths[0],
      devicePaths,
      volumeDevicePath: driveLetter ? `\\\\.\\${driveLetter}` : normGuid,
      volumeGuid: normGuid,
      volumeRoot: volRoot || null,
      finalPath: finalStr,
      reparsePoint,
    };
  }

  return null;
}

async function getVolLetterByGuidMap() {
  const map = new Map();
  if (process.platform !== 'win32') return map;
  const winVolumes = await runPowerShellJson(
    'Get-CimInstance Win32_Volume -ErrorAction SilentlyContinue | Select-Object DeviceID,DriveLetter | ConvertTo-Json -Compress',
  );
  for (const wv of winVolumes) {
    if (wv && wv.DeviceID && wv.DriveLetter) {
      const key = String(wv.DeviceID).replace(/\\+$/, '').toLowerCase();
      const letter = String(wv.DriveLetter).trim().replace(/:$/, '').toUpperCase();
      if (/^[A-Z]$/.test(letter)) map.set(key, `${letter}:`);
    }
  }
  return map;
}

async function scanVssSnapshotsForPrefix(relPrefix, existingPathsSet, outList, maxFiles = 1500, options = {}) {
  const plat = options.platform || process.platform;
  if (plat !== 'win32' || maxFiles <= 0) return;
  const runPsFn = options.runPowerShellJsonFn || runPowerShellJson;
  const warnings = Array.isArray(options.warnings) ? options.warnings : [];
  const shadows = await runPsFn(
    'Get-CimInstance Win32_ShadowCopy -ErrorAction SilentlyContinue | Select-Object DeviceObject,VolumeName,InstallDate | ConvertTo-Json -Compress',
  );
  if (!shadows || shadows.length === 0) return;

  let volLetterByGuid = options.volLetterByGuid instanceof Map ? options.volLetterByGuid : new Map();
  const targetDriveLetter = options.driveLetter ? String(options.driveLetter).toUpperCase().replace(/:?$/, ':') : '';
  if (targetDriveLetter && volLetterByGuid.size === 0) {
    volLetterByGuid = await getVolLetterByGuidMap();
  }

  const maxSnapsPerVol = Math.max(1, Number(options.maxSnapshotsPerVolume) || 3);
  const recentShadows = [];

  if (targetDriveLetter) {
    const scopedShadows = shadows.filter((sh) => {
      const volKey = String(sh?.VolumeName || '').replace(/\\+$/, '').toLowerCase();
      const mapped = volLetterByGuid.get(volKey);
      return mapped && mapped.toUpperCase() === targetDriveLetter;
    });
    if (scopedShadows.length > maxSnapsPerVol) {
      warnings.push(
        `Shadow Copy lookup inspected the newest ${maxSnapsPerVol} of ${scopedShadows.length} Volume Shadow Copies on ${targetDriveLetter}; older snapshots were omitted.`,
      );
    }
    recentShadows.push(
      ...[...scopedShadows]
        .sort((a, b) => String(a?.InstallDate || '').localeCompare(String(b?.InstallDate || '')))
        .slice(-maxSnapsPerVol)
        .reverse(),
    );
  } else {
    // Recycle Bin across all volumes: take the newest N snapshots PER volume instead of globally
    const byVol = new Map();
    for (const sh of shadows) {
      const volKey = String(sh?.VolumeName || '').replace(/\\+$/, '').toLowerCase() || '__default__';
      if (!byVol.has(volKey)) byVol.set(volKey, []);
      byVol.get(volKey).push(sh);
    }
    for (const [volKey, group] of byVol.entries()) {
      const volLabel = volLetterByGuid.get(volKey) || volKey;
      if (group.length > maxSnapsPerVol) {
        warnings.push(
          `Shadow Copy lookup on ${volLabel} inspected the newest ${maxSnapsPerVol} of ${group.length} Volume Shadow Copies; older snapshots were omitted.`,
        );
      }
      recentShadows.push(
        ...[...group]
          .sort((a, b) => String(a?.InstallDate || '').localeCompare(String(b?.InstallDate || '')))
          .slice(-maxSnapsPerVol)
          .reverse(),
      );
    }
  }

  const walkFn = options.walkFolderEntriesFn || walkFolderEntriesAsync;
  const recycleFn = options.scanRecycleDirFn || scanRecycleDirAsync;
  let vssAdded = 0;
  let hitVssTotalCap = false;

  for (const sh of recentShadows) {
    if (!sh?.DeviceObject) continue;
    if (vssAdded >= maxFiles) {
      hitVssTotalCap = true;
      break;
    }
    const baseObj = String(sh.DeviceObject).replace(/\\+$/, '');
    registerAuthorizedIpcPath(baseObj, 'folder');
    const targetDir = relPrefix ? `${baseObj}\\${relPrefix}` : `${baseObj}\\`;
    const volKey = String(sh.VolumeName || '').replace(/\\+$/, '').toLowerCase();
    const resolvedLetter = volLetterByGuid.get(volKey) || options.driveLetter || '';
    const temp = [];
    const perSnapStats = { truncated: false, skippedDirs: 0, skippedFiles: 0 };
    const perSnapLimit = Math.min(options.isRecycleBin ? 1200 : 1000, maxFiles - vssAdded);
    if (options.isRecycleBin) {
      await recycleFn(targetDir, temp, perSnapLimit, options.preferredSid || null, perSnapStats);
    } else {
      await walkFn(targetDir, temp, perSnapLimit, null, '', perSnapStats);
    }
    if (perSnapStats.truncated) {
      warnings.push(
        `Shadow Copy scan in ${sh.DeviceObject} stopped at the ${perSnapLimit.toLocaleString()} item snapshot cap; additional historical files may exist.`,
      );
    }
    for (const item of temp) {
      if (vssAdded >= maxFiles) {
        hitVssTotalCap = true;
        break;
      }
      if (item.filename && item.filename.toLowerCase() === 'desktop.ini') continue;
      const itemRel = String(item.relPath || item.filename).replace(/^\\+/, '');
      const fullNormRel = relPrefix ? `${relPrefix.replace(/\\+$/, '')}\\${itemRel}` : itemRel;
      const origNorm = String(item.originalPath || item.filename).toLowerCase();
      // Preserve distinct-size historical versions across different snapshots (#9)
      const normKey = options.isRecycleBin
        ? `${origNorm}|${item.size}`
        : `${fullNormRel.toLowerCase()}|${item.size}`;
      if (existingPathsSet.has(normKey)) continue;
      existingPathsSet.add(normKey);
      item.id = `vss-${sh.DeviceObject}-${item.devicePath}`;
      item.isDeleted = true;
      item.scanPhase = 'vss';
      if (options.isRecycleBin) {
        item.sourceKind = 'recycle-bin';
        item.partitionName = resolvedLetter
          ? `Shadow Copy $Recycle.Bin (${resolvedLetter} · VSS)`
          : 'Shadow Copy $Recycle.Bin (VSS)';
        if (!item.originalPath || item.originalPath.startsWith('\\\\?\\GLOBALROOT')) {
          item.originalPath = `${resolvedLetter}\\$Recycle.Bin\\${item.filename}`;
        }
      } else {
        item.originalPath = `\\${fullNormRel}`;
        if (sh.InstallDate) {
          item.partitionName = `Shadow Copy (${String(sh.InstallDate).slice(0, 8)} · VSS)`;
        }
      }
      outList.push(item);
      vssAdded++;
    }
  }
  if (hitVssTotalCap) {
    warnings.push(
      `Shadow Copy combined results stopped at the ${maxFiles.toLocaleString()} entry cap; additional VSS items were omitted.`,
    );
  }
}

function scopeNtfsPartsForTarget(volumes, target, isVolumeHandle) {
  let ntfsParts = volumes.filter((v) => v.fsType === 'ntfs');
  if (!isVolumeHandle && target.partOffset > 0 && target.partSize > 0) {
    const end = target.partOffset + target.partSize;
    const exact = ntfsParts.filter(
      (p) => Math.abs(p.volStart - target.partOffset) <= 1024 * 1024 || (p.volStart >= target.partOffset && p.volStart < end),
    );
    if (exact.length > 0) ntfsParts = exact;
  }
  return ntfsParts;
}

async function huntDeletedInBackingDrive(backing, isRecycleBin, maxEntries = 2000, options = {}) {
  const candidatesToOpen = [];
  if (backing.volumeDevicePath) {
    candidatesToOpen.push({ path: backing.volumeDevicePath, isVol: true });
  }
  if (backing.devicePath) {
    candidatesToOpen.push({ path: backing.devicePath, isVol: false });
  }

  let fd = null;
  let openedSpec = null;
  let lastOpenErr = null;
  for (const spec of candidatesToOpen) {
    try {
      fd = fs.openSync(spec.path, 'r');
      openedSpec = spec;
      break;
    } catch (err) {
      lastOpenErr = err;
    }
  }
  if (fd === null || !openedSpec) {
    const code = lastOpenErr?.code || '';
    return {
      status: code === 'EACCES' || code === 'EPERM' ? 'needs-admin' : 'io-error',
      error: lastOpenErr?.message,
      entries: [],
      warnings: [],
    };
  }

  try {
    let limitBytes = backing.partSize > 0 && openedSpec.isVol ? backing.partSize : 0;
    if (!openedSpec.isVol) {
      const disks = await runPowerShellJson(
        `Get-Disk | Where-Object { $_.Number -eq ${Number(openedSpec.path.replace(/\D+/g, '') || 0)} } | Select-Object Size | ConvertTo-Json -Compress`,
      );
      const diskSize = Number(disks?.[0]?.Size || 0);
      if (diskSize > 0) limitBytes = diskSize;
    }
    if (limitBytes <= 0) limitBytes = 512 * 1024 * 1024 * 1024;

    const scanMode = options.scanMode === 'full' ? 'full' : 'quick';
    const cancelState = options.cancelState || null;
    const maxMftRecords =
      Number(options.maxMftRecords) > 0
        ? Number(options.maxMftRecords)
        : scanMode === 'full'
          ? DEFAULT_MAX_HUNT_RECORDS_FULL
          : DEFAULT_MAX_HUNT_RECORDS;

    const warnings = [];
    const sectorSize = detectSectorSizeSync(fd);
    const volumes = detectVolumesFromDisk(fd, limitBytes, sectorSize);
    const ntfsParts = scopeNtfsPartsForTarget(volumes, backing, openedSpec.isVol);

    const candidates = [];
    if (ntfsParts.length > 0 && !cancelState?.cancelled) {
      const mftRes = await scanNtfsMftContiguousAsync(
        fd,
        openedSpec.path,
        ntfsParts,
        limitBytes,
        false,
        maxMftRecords,
        cancelState,
        {
          skipHeaderSample: true,
          keepRecycleIStubHeaders: isRecycleBin,
          usnTailRuns: scanMode === 'full' ? 16 : 4,
        },
      );
      candidates.push(...mftRes.entries);
      if (mftRes.warnings?.length) warnings.push(...mftRes.warnings);
    }
    if (!isRecycleBin && !cancelState?.cancelled) {
      for (const vol of volumes) {
        if (cancelState?.cancelled) break;
        if (vol.fsType === 'fat32') {
          const fList = await scanFat32VolumeFromFdAsync(fd, openedSpec.path, vol, limitBytes, false, 25000, {
            skipHeaderSample: true,
            scanState: cancelState,
          });
          candidates.push(...fList);
          if (fList.warnings?.length) warnings.push(...fList.warnings);
        } else if (vol.fsType === 'exfat') {
          const eList = await scanExfatVolumeFromFdAsync(fd, openedSpec.path, vol, limitBytes, false, 25000, {
            skipHeaderSample: true,
            scanState: cancelState,
          });
          candidates.push(...eList);
          if (eList.warnings?.length) warnings.push(...eList.warnings);
        }
      }
    }

    if (cancelState?.cancelled) {
      return { status: 'partial', entries: [], warnings };
    }

    if (isRecycleBin) {
      const allFiltered = filterAndTagEmptiedRecycleEntriesCjs(candidates, {
        driveLetter: backing.driveLetter || '',
      });
      if (allFiltered.length > maxEntries) {
        warnings.push(
          `Emptied Recycle Bin lookup on ${backing.driveLetter || 'backing drive'} stopped at the ${maxEntries.toLocaleString()} entry cap (${allFiltered.length.toLocaleString()} found); remaining entries were omitted.`,
        );
      }
      const filtered = allFiltered.slice(0, maxEntries);
      if (!options.deferHeaderHydration) {
        await hydrateEntryHeaderSamplesAsync(fd, filtered, limitBytes, sectorSize, { cancelState });
      }
      return { status: warnings.length > 0 ? 'partial' : 'scanned', entries: filtered, warnings };
    }

    const normPrefix = (backing.relPrefix || '').normalize('NFC').toLowerCase().replace(/^\\+|\\+$/g, '');
    const filtered = [];
    let exceededDeletedCap = false;
    for (const item of candidates) {
      const itemPath = String(item.originalPath || '').normalize('NFC').toLowerCase().replace(/^\\+|\\+$/g, '');
      const matches = !normPrefix || itemPath === normPrefix || itemPath.startsWith(`${normPrefix}\\`);
      if (!matches) continue;
      if (filtered.length >= maxEntries) {
        exceededDeletedCap = true;
        break;
      }
      filtered.push(item);
    }
    if (exceededDeletedCap) {
      warnings.push(
        `Deleted folder lookup reached the ${maxEntries.toLocaleString()} entry cap; additional deleted matches on ${backing.driveLetter || 'the drive'} were omitted.`,
      );
    }
    if (!options.deferHeaderHydration) {
      await hydrateEntryHeaderSamplesAsync(fd, filtered, limitBytes, sectorSize, { cancelState });
    }
    return { status: warnings.length > 0 ? 'partial' : 'scanned', entries: filtered, warnings };
  } catch (err) {
    return {
      status: 'io-error',
      error: err?.message || 'Raw volume read failure',
      entries: [],
      warnings: [err?.message || 'Raw volume read failure'],
    };
  } finally {
    fs.closeSync(fd);
  }
}

// Structural media repair functions live in ./mediaRepairCjs.cjs for multi-GB streaming support.

function readDiskBytesDetailedFromFdSync(fd, startByte = 0, maxBytes = 64 * 1024 * 1024, sectorSizeHint = 0) {
  const safeStart = Number.isFinite(Number(startByte)) ? Math.max(0, Math.floor(Number(startByte))) : 0;
  const safeMax = Number.isFinite(Number(maxBytes))
    ? Math.max(0, Math.min(512 * 1024 * 1024, Math.floor(Number(maxBytes))))
    : 64 * 1024 * 1024;
  if (safeMax === 0) return { buffer: Buffer.alloc(0), badSectors: 0, badBytes: 0, shortRead: false };

  const sectorSize = sectorSizeHint > 0 ? normalizeSectorSize(sectorSizeHint) : detectSectorSizeSync(fd);
  const alignedStart = Math.floor(safeStart / sectorSize) * sectorSize;
  const headTrim = safeStart - alignedStart;
  const alignedTotal = Math.ceil((headTrim + safeMax) / sectorSize) * sectorSize;

  const chunkSize = Math.min(4 * 1024 * 1024, Math.max(sectorSize, alignedTotal));
  const out = Buffer.allocUnsafe(safeMax);
  const scratch = Buffer.allocUnsafe(chunkSize);
  let outCursor = 0;
  let diskCursor = alignedStart;
  let firstChunk = true;
  let badSectors = 0;
  let badBytes = 0;

  while (outCursor < safeMax) {
    const remainingTotal = alignedTotal - (diskCursor - alignedStart);
    if (remainingTotal <= 0) break;
    const toRead = Math.min(chunkSize, remainingTotal);
    const alignedToRead = Math.ceil(toRead / sectorSize) * sectorSize;
    const res = readAlignedResilientSync(fd, scratch, 0, Math.min(scratch.length, alignedToRead), diskCursor, sectorSize);
    const bytesRead = res.bytesRead;
    badSectors += res.skippedSectors || 0;
    badBytes += res.skippedBytes || 0;
    if (bytesRead <= 0) break;

    const srcOffset = firstChunk ? headTrim : 0;
    firstChunk = false;
    if (bytesRead <= srcOffset) break;

    const take = Math.min(safeMax - outCursor, bytesRead - srcOffset);
    if (take <= 0) break;
    scratch.copy(out, outCursor, srcOffset, srcOffset + take);
    outCursor += take;
    diskCursor += bytesRead;
    if (bytesRead < alignedToRead) break;
  }

  const buffer = outCursor === safeMax ? out : out.subarray(0, outCursor);
  return {
    buffer,
    badSectors,
    badBytes,
    shortRead: buffer.length < safeMax,
  };
}

function readDiskBytesFromFdSync(fd, startByte = 0, maxBytes = 64 * 1024 * 1024, sectorSizeHint = 0) {
  return readDiskBytesDetailedFromFdSync(fd, startByte, maxBytes, sectorSizeHint).buffer;
}

function readDiskRunsBytesFromFdSync(fd, runs, maxBytes = 64 * 1024 * 1024, sectorSizeHint = 0) {
  const safeMax = Number.isFinite(Number(maxBytes))
    ? Math.max(0, Math.min(512 * 1024 * 1024, Math.floor(Number(maxBytes))))
    : 64 * 1024 * 1024;
  if (safeMax === 0 || !Array.isArray(runs) || runs.length === 0) return Buffer.alloc(0);

  const chunks = [];
  let collected = 0;
  for (const run of runs) {
    if (collected >= safeMax) break;
    const rawLen = Number(run?.length ?? 0);
    if (!Number.isFinite(rawLen) || rawLen <= 0) continue;
    const take = Math.min(safeMax - collected, Math.floor(rawLen));
    const runOffset = Number(run?.offset ?? -1);
    if (!Number.isFinite(runOffset) || runOffset < 0) {
      chunks.push(Buffer.alloc(take));
      collected += take;
      continue;
    }
    const part = readDiskBytesFromFdSync(fd, runOffset, take, sectorSizeHint);
    if (part.length === 0) break;
    chunks.push(part);
    collected += part.length;
    if (part.length < take) break;
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, collected);
}

async function readAlignedResilientFromFhAsync(fh, dstBuf, dstOff, length, offset, sectorSize) {
  const sec = normalizeSectorSize(sectorSize);
  const alignedOff = Math.floor(offset / sec) * sec;
  const alignedLen = Math.ceil(length / sec) * sec;
  const maxLen = Math.min(alignedLen, dstBuf.length - dstOff);
  if (maxLen <= 0) {
    return { bytesRead: 0, skippedSectors: 0, skippedBytes: 0, skippedRanges: [] };
  }

  let bulkErr = null;
  try {
    const res = await fh.read(dstBuf, dstOff, maxLen, alignedOff);
    const bytesRead = res?.bytesRead || 0;
    if (bytesRead === maxLen) {
      return { bytesRead, skippedSectors: 0, skippedBytes: 0, skippedRanges: [] };
    }
    if (bytesRead >= 0 && bytesRead % sec === 0 && bytesRead < maxLen) {
      return { bytesRead, skippedSectors: 0, skippedBytes: 0, skippedRanges: [] };
    }
  } catch (err) {
    bulkErr = err;
    if (err && FATAL_IO_ERRNOS.has(err.code)) {
      throw err;
    }
  }

  let totalRead = 0;
  let skippedSectors = 0;
  let skippedBytes = 0;
  const skippedRanges = [];

  for (let sPos = 0; sPos < maxLen; sPos += sec) {
    const sTake = Math.min(sec, maxLen - sPos);
    const curOff = alignedOff + sPos;
    try {
      const r = await fh.read(dstBuf, dstOff + sPos, sTake, curOff);
      const n = r?.bytesRead || 0;
      if (n === 0) break;
      totalRead += n;
      if (n < sTake) {
        dstBuf.fill(0, dstOff + sPos + n, dstOff + sPos + sTake);
        break;
      }
    } catch (secErr) {
      if (secErr && FATAL_IO_ERRNOS.has(secErr.code)) {
        throw secErr;
      }
      dstBuf.fill(0, dstOff + sPos, dstOff + sPos + sTake);
      skippedSectors++;
      skippedBytes += sTake;
      totalRead += sTake;
      const last = skippedRanges[skippedRanges.length - 1];
      if (last && last.offset + last.length === curOff) {
        last.length += sTake;
      } else {
        skippedRanges.push({ offset: curOff, length: sTake });
      }
    }
  }

  if (totalRead === 0 && bulkErr) {
    throw bulkErr;
  }

  return {
    bytesRead: totalRead,
    skippedSectors,
    skippedBytes,
    skippedRanges,
  };
}

async function readDiskBytesDetailedFromFhAsync(fh, startByte = 0, maxBytes = 64 * 1024 * 1024, sectorSizeHint = 0) {
  const safeStart = Number.isFinite(Number(startByte)) ? Math.max(0, Math.floor(Number(startByte))) : 0;
  const safeMax = Number.isFinite(Number(maxBytes))
    ? Math.max(0, Math.min(512 * 1024 * 1024, Math.floor(Number(maxBytes))))
    : 64 * 1024 * 1024;
  if (safeMax === 0) return { buffer: Buffer.alloc(0), badSectors: 0, badBytes: 0, shortRead: false };

  const sectorSize = sectorSizeHint > 0 ? normalizeSectorSize(sectorSizeHint) : 512;
  const alignedStart = Math.floor(safeStart / sectorSize) * sectorSize;
  const headTrim = safeStart - alignedStart;
  const alignedTotal = Math.ceil((headTrim + safeMax) / sectorSize) * sectorSize;

  const chunkSize = Math.min(4 * 1024 * 1024, Math.max(sectorSize, alignedTotal));
  const outChunks = [];
  const scratch = Buffer.allocUnsafe(chunkSize);
  let outCursor = 0;
  let diskCursor = alignedStart;
  let firstChunk = true;
  let badSectors = 0;
  let badBytes = 0;

  while (outCursor < safeMax) {
    const remainingTotal = alignedTotal - (diskCursor - alignedStart);
    if (remainingTotal <= 0) break;
    const toRead = Math.min(chunkSize, remainingTotal);
    const alignedToRead = Math.ceil(toRead / sectorSize) * sectorSize;
    let res;
    try {
      res = await readAlignedResilientFromFhAsync(fh, scratch, 0, Math.min(scratch.length, alignedToRead), diskCursor, sectorSize);
    } catch {
      res = null;
    }
    if (!res) break;
    const bytesRead = res.bytesRead;
    badSectors += res.skippedSectors || 0;
    badBytes += res.skippedBytes || 0;
    if (bytesRead <= 0) break;

    const srcOffset = firstChunk ? headTrim : 0;
    firstChunk = false;
    if (bytesRead <= srcOffset) break;

    const take = Math.min(safeMax - outCursor, bytesRead - srcOffset);
    if (take <= 0) break;
    outChunks.push(Buffer.from(scratch.subarray(srcOffset, srcOffset + take)));
    outCursor += take;
    diskCursor += bytesRead;
    if (bytesRead < alignedToRead) break;
  }

  const buffer = outChunks.length === 1 ? outChunks[0] : Buffer.concat(outChunks, outCursor);
  return {
    buffer,
    badSectors,
    badBytes,
    shortRead: buffer.length < safeMax,
  };
}

async function readDiskRunsBytesFromFhAsync(fh, runs, maxBytes = 64 * 1024 * 1024, sectorSizeHint = 0) {
  const safeMax = Number.isFinite(Number(maxBytes))
    ? Math.max(0, Math.min(512 * 1024 * 1024, Math.floor(Number(maxBytes))))
    : 64 * 1024 * 1024;
  if (safeMax === 0 || !Array.isArray(runs) || runs.length === 0) return Buffer.alloc(0);

  const chunks = [];
  let collected = 0;
  for (const run of runs) {
    if (collected >= safeMax) break;
    const rawLen = Number(run?.length ?? 0);
    if (!Number.isFinite(rawLen) || rawLen <= 0) continue;
    const take = Math.min(safeMax - collected, Math.floor(rawLen));
    const runOffset = Number(run?.offset ?? -1);
    if (!Number.isFinite(runOffset) || runOffset < 0) {
      chunks.push(Buffer.alloc(take));
      collected += take;
      continue;
    }
    const res = await readDiskBytesDetailedFromFhAsync(fh, runOffset, take, sectorSizeHint);
    if (res.buffer.length === 0) break;
    chunks.push(res.buffer);
    collected += res.buffer.length;
    if (res.buffer.length < take) break;
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, collected);
}

function sanitizeDriveLettersListCjs(letters) {
  if (!Array.isArray(letters)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of letters) {
    const clean = String(raw || '')
      .replace(/[\x00-\x1f:\s]+/g, '')
      .toUpperCase();
    if (!/^[A-Z]$/.test(clean)) continue;
    const label = `${clean}:`;
    if (!seen.has(label)) {
      seen.add(label);
      out.push(label);
    }
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function sortWindowsDrivesCjs(drives) {
  if (!Array.isArray(drives)) return [];
  return drives
    .map((d) => ({
      ...d,
      letters: sanitizeDriveLettersListCjs(d.letters),
    }))
    .sort((a, b) => {
      const aLetter = a.letters[0];
      const bLetter = b.letters[0];
      if (aLetter && bLetter) {
        if (aLetter !== bLetter) return aLetter < bLetter ? -1 : 1;
      } else if (aLetter || bLetter) {
        return aLetter ? -1 : 1;
      }
      return Number(a.number ?? 0) - Number(b.number ?? 0);
    });
}

function buildBitLockerUnlockSpec({ driveLetter, recoveryKey, password } = {}) {
  const cleanLetter = String(driveLetter || '').trim().replace(/:$/, '');
  if (!/^[A-Za-z]$/.test(cleanLetter)) {
    return { ok: false, error: 'Invalid drive letter.' };
  }
  const cleanKey = recoveryKey ? String(recoveryKey).trim() : '';
  const cleanPass = password ? String(password).trim() : '';
  if (!cleanKey && !cleanPass) {
    return { ok: false, error: 'Enter a 48-digit BitLocker recovery password or user password.' };
  }

  if (cleanKey) {
    return {
      ok: true,
      file: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$ErrorActionPreference = 'Stop'; Unlock-BitLocker -MountPoint ($env:TD_BL_LETTER + ':') -RecoveryPassword $env:TD_BL_KEY | Out-Null; Write-Output ('Unlocked ' + $env:TD_BL_LETTER + ':')",
      ],
      envPatch: {
        TD_BL_LETTER: cleanLetter.toUpperCase(),
        TD_BL_KEY: cleanKey,
      },
      cleanLetter: cleanLetter.toUpperCase(),
    };
  }

  return {
    ok: true,
    file: 'powershell.exe',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference = 'Stop'; $pw = ConvertTo-SecureString $env:TD_BL_PASS -AsPlainText -Force; Unlock-BitLocker -MountPoint ($env:TD_BL_LETTER + ':') -Password $pw | Out-Null; Write-Output ('Unlocked ' + $env:TD_BL_LETTER + ':')",
    ],
    envPatch: {
      TD_BL_LETTER: cleanLetter.toUpperCase(),
      TD_BL_PASS: cleanPass,
    },
    cleanLetter: cleanLetter.toUpperCase(),
  };
}

function sameExistingFileInode(pathA, pathB, lstatFn = fs.lstatSync) {
  try {
    const a = lstatFn(pathA);
    const b = lstatFn(pathB);
    return Boolean(a && b && a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino && a.ino !== 0);
  } catch {
    return false;
  }
}

async function checkSameSourcePaths({
  targetPath,
  sourcePaths = [],
  resolveBackingDriveFn = resolveBackingPhysicalDrive,
  allowUnverifiedDestination = false,
  platform = process.platform,
  lstatFn = fs.lstatSync,
  realpathFn = realpathNativeSafe,
} = {}) {
  if (!targetPath || !String(targetPath).trim()) {
    return { blocked: false };
  }
  const pathApi = platform === 'win32' ? path.win32 : path;
  const resolvedTarget = pathApi.resolve(String(targetPath));
  const resolvedTargetLower = resolvedTarget.toLowerCase();
  const targetCanon =
    platform === process.platform
      ? canonicalizePathWithRealpath(resolvedTarget, pathApi, lstatFn, realpathFn)
      : resolvedTarget;
  const targetCanonLower = targetCanon.toLowerCase();
  const targetDriveMatch = resolvedTarget.match(/^([A-Za-z]:)(?:\\|$)/);
  const targetDriveLetter = targetDriveMatch ? targetDriveMatch[1].toUpperCase() : null;

  const uniqueSources = [];
  const seenSrc = new Set();
  for (const s of sourcePaths) {
    if (typeof s !== 'string') continue;
    const trimmed = s.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seenSrc.has(key)) continue;
    seenSrc.add(key);
    uniqueSources.push(trimmed);
  }

  let resolvedBackingCache;
  let checkedBacking = false;
  const getDestBacking = async () => {
    if (checkedBacking) return resolvedBackingCache;
    checkedBacking = true;
    try {
      resolvedBackingCache = await resolveBackingDriveFn(resolvedTarget);
    } catch {
      resolvedBackingCache = null;
    }
    return resolvedBackingCache;
  };

  for (const src of uniqueSources) {
    if (/^\\\\\.\\[A-Za-z]:$/i.test(src)) {
      const srcVolPrefix = src.slice(4, 6).toUpperCase();
      if (targetDriveLetter === srcVolPrefix || resolvedTarget.toUpperCase().startsWith(srcVolPrefix)) {
        return {
          blocked: true,
          sourcePath: src,
          reason: `Safety block: "${targetPath}" resides on the same volume (${srcVolPrefix}) being recovered. Choose a different drive to prevent overwriting deleted clusters.`,
        };
      }
      if (platform === 'win32') {
        let srcBacking = null;
        try {
          srcBacking = await resolveBackingDriveFn(`${srcVolPrefix}\\`);
        } catch {
          srcBacking = null;
        }
        const destBacking = await getDestBacking();
        if (
          srcBacking?.volumeGuid &&
          destBacking?.volumeGuid &&
          srcBacking.volumeGuid.toLowerCase() === destBacking.volumeGuid.toLowerCase()
        ) {
          return {
            blocked: true,
            sourcePath: src,
            reason: `Safety block: "${targetPath}" resolves to the same volume (${srcVolPrefix}) being recovered. Choose a separate physical drive.`,
          };
        }
        if (destBacking?.driveLetter && destBacking.driveLetter.toUpperCase() === srcVolPrefix) {
          return {
            blocked: true,
            sourcePath: src,
            reason: `Safety block: "${targetPath}" resolves back onto the same volume (${srcVolPrefix}) being recovered.`,
          };
        }
        const srcDisks = getBackingDevicePaths(srcBacking);
        const destDisks = getBackingDevicePaths(destBacking);
        const sharedDisk = srcDisks.find((d) => destDisks.includes(d));
        if (sharedDisk) {
          return {
            blocked: true,
            sourcePath: src,
            reason: `Safety block: "${targetPath}" is backed by the same physical disk (${sharedDisk}) as scanned volume ${srcVolPrefix}. Choose a separate physical drive.`,
          };
        }
        if ((srcDisks.length === 0 || destDisks.length === 0) && !allowUnverifiedDestination) {
          return {
            blocked: true,
            unverified: true,
            sourcePath: src,
            reason: `Safety block: Could not verify whether "${targetPath}" shares a physical disk with ${srcVolPrefix}. Pick a verified separate drive or explicitly confirm override.`,
          };
        }
      }
      continue;
    }

    if (/^\\\\\.\\PhysicalDrive\d+$/i.test(src)) {
      if (platform === 'win32') {
        const destBacking = await getDestBacking();
        const destDisks = getBackingDevicePaths(destBacking);
        if (destDisks.includes(src.toLowerCase())) {
          return {
            blocked: true,
            sourcePath: src,
            reason: `Safety block: "${targetPath}" is backed by the same physical disk (${src}) being recovered. Choose a different drive to prevent overwriting deleted clusters.`,
          };
        }
        if (destDisks.length === 0 && !allowUnverifiedDestination) {
          return {
            blocked: true,
            unverified: true,
            sourcePath: src,
            reason: `Safety block: Could not verify whether "${targetPath}" is on a separate drive from ${src}. Pick a verified separate drive or explicitly confirm override if using a virtual/network volume.`,
          };
        }
      }
      continue;
    }

    // Standard file/image/folder path check (including junctions, symlinks, and hard links)
    try {
      const resolvedSrc = pathApi.resolve(src);
      const resolvedSrcLower = resolvedSrc.toLowerCase();
      const srcCanon =
        platform === process.platform
          ? canonicalizePathWithRealpath(resolvedSrc, pathApi, lstatFn, realpathFn)
          : resolvedSrc;
      const srcCanonLower = srcCanon.toLowerCase();

      const destBacking = platform === 'win32' ? await getDestBacking() : null;
      const finalDestLower =
        typeof destBacking?.finalPath === 'string' && destBacking.finalPath
          ? pathApi.resolve(destBacking.finalPath).toLowerCase()
          : null;

      const candidateTargets = [resolvedTargetLower, targetCanonLower, finalDestLower].filter(Boolean);
      const candidateSources = [resolvedSrcLower, srcCanonLower];
      for (const t of candidateTargets) {
        for (const s of candidateSources) {
          if (t === s || t.startsWith(withTrailingSep(s, pathApi.sep))) {
            return {
              blocked: true,
              sourcePath: src,
              reason: `Safety block: "${targetPath}" matches or sits inside active source "${src}".`,
            };
          }
        }
      }

      if (
        platform === process.platform &&
        (sameExistingFileInode(resolvedTarget, resolvedSrc, lstatFn) ||
          sameExistingFileInode(targetCanon, srcCanon, lstatFn))
      ) {
        return {
          blocked: true,
          sourcePath: src,
          reason: `Safety block: "${targetPath}" is a hard link to active source "${src}".`,
        };
      }
    } catch {
      // ignore unresolvable source strings
    }
  }

  return { blocked: false };
}

function streamExtentToFdSync(srcFd, dstFd, offset, length, sectorSize, copyBuf, zeroBuf, headChunks) {
  let remaining = Number.isFinite(Number(length)) ? Math.max(0, Math.floor(Number(length))) : 0;
  if (remaining <= 0) return { bytesWritten: 0, skippedSectors: 0, skippedBytes: 0 };

  let headCaptured = headChunks.reduce((sum, c) => sum + c.length, 0);
  let bytesWritten = 0;
  let skippedSectors = 0;
  let skippedBytes = 0;

  if (offset < 0) {
    while (remaining > 0) {
      const zLen = Math.min(zeroBuf.length, remaining);
      fs.writeSync(dstFd, zeroBuf, 0, zLen);
      bytesWritten += zLen;
      if (headCaptured < 65536) {
        const take = Math.min(zLen, 65536 - headCaptured);
        headChunks.push(Buffer.alloc(take));
        headCaptured += take;
      }
      remaining -= zLen;
    }
    return { bytesWritten, skippedSectors, skippedBytes };
  }

  const effSector = normalizeSectorSize(sectorSize);
  let readPos = offset;
  while (remaining > 0) {
    const alignedStart = Math.floor(readPos / effSector) * effSector;
    const headTrim = readPos - alignedStart;
    const rawNeed = Math.min(copyBuf.length - effSector, remaining);
    const alignedRead = Math.ceil((headTrim + rawNeed) / effSector) * effSector;
    const readRes = readAlignedResilientSync(
      srcFd,
      copyBuf,
      0,
      Math.min(copyBuf.length, alignedRead),
      alignedStart,
      effSector,
    );
    const n = readRes.bytesRead;
    skippedSectors += readRes.skippedSectors;
    skippedBytes += readRes.skippedBytes;
    if (n <= headTrim) break;
    const validLen = Math.min(remaining, n - headTrim);
    if (validLen <= 0) break;
    fs.writeSync(dstFd, copyBuf, headTrim, validLen);
    bytesWritten += validLen;
    if (headCaptured < 65536) {
      const take = Math.min(validLen, 65536 - headCaptured);
      headChunks.push(Buffer.from(copyBuf.subarray(headTrim, headTrim + take)));
      headCaptured += take;
    }
    readPos += validLen;
    remaining -= validLen;
  }

  return { bytesWritten, skippedSectors, skippedBytes };
}

async function streamExtentToFdAsync(srcFd, dstFd, offset, length, sectorSize, copyBuf, zeroBuf, headChunks) {
  let remaining = Number.isFinite(Number(length)) ? Math.max(0, Math.floor(Number(length))) : 0;
  if (remaining <= 0) return { bytesWritten: 0, skippedSectors: 0, skippedBytes: 0 };

  let headCaptured = headChunks.reduce((sum, c) => sum + c.length, 0);
  let bytesWritten = 0;
  let skippedSectors = 0;
  let skippedBytes = 0;

  if (offset < 0) {
    while (remaining > 0) {
      const zLen = Math.min(zeroBuf.length, remaining);
      fs.writeSync(dstFd, zeroBuf, 0, zLen);
      bytesWritten += zLen;
      if (headCaptured < 65536) {
        const take = Math.min(zLen, 65536 - headCaptured);
        headChunks.push(Buffer.alloc(take));
        headCaptured += take;
      }
      remaining -= zLen;
      if (remaining > 0) await new Promise((r) => setImmediate(r));
    }
    return { bytesWritten, skippedSectors, skippedBytes };
  }

  const effSector = normalizeSectorSize(sectorSize);
  let readPos = offset;
  while (remaining > 0) {
    const alignedStart = Math.floor(readPos / effSector) * effSector;
    const headTrim = readPos - alignedStart;
    const rawNeed = Math.min(copyBuf.length - effSector, remaining);
    const alignedRead = Math.ceil((headTrim + rawNeed) / effSector) * effSector;
    const readRes = readAlignedResilientSync(
      srcFd,
      copyBuf,
      0,
      Math.min(copyBuf.length, alignedRead),
      alignedStart,
      effSector,
    );
    const n = readRes.bytesRead;
    skippedSectors += readRes.skippedSectors;
    skippedBytes += readRes.skippedBytes;
    if (n <= headTrim) break;
    const validLen = Math.min(remaining, n - headTrim);
    if (validLen <= 0) break;
    fs.writeSync(dstFd, copyBuf, headTrim, validLen);
    bytesWritten += validLen;
    if (headCaptured < 65536) {
      const take = Math.min(validLen, 65536 - headCaptured);
      headChunks.push(Buffer.from(copyBuf.subarray(headTrim, headTrim + take)));
      headCaptured += take;
    }
    readPos += validLen;
    remaining -= validLen;
    if (remaining > 0) await new Promise((r) => setImmediate(r));
  }

  return { bytesWritten, skippedSectors, skippedBytes };
}

function readFat32BitmapOnly(fd, fat32Parts, limitBytes, sectorSizeHint = 0) {
  const result = [];
  const warnings = [];
  for (const part of fat32Parts) {
    const boot = part.bootBuf;
    if (!boot) continue;
    const secSize = part.sectorSize || normalizeSectorSize(sectorSizeHint);
    const bps = boot.readUInt16LE(11) || 512;
    const spc = boot[13] || 8;
    const reserved = boot.readUInt16LE(14);
    const numFats = boot[16] || 2;
    const fatSz32 = boot.readUInt32LE(36);
    if (fatSz32 === 0) continue;

    const clusterBytes = Math.max(512, bps * spc);
    const fatStart = part.volStart + reserved * bps;
    const dataStart = fatStart + numFats * fatSz32 * bps;
    const volEnd = Math.min(part.volEnd || limitBytes, limitBytes);
    if (dataStart >= volEnd) continue;

    const dataClusters = Math.floor((volEnd - dataStart) / clusterBytes);
    const fatEntries = Math.max(0, Math.floor((fatSz32 * bps) / 4) - 2);
    const numClusters = Math.min(dataClusters, fatEntries);
    if (numClusters <= 0) continue;

    const bmLen = Math.min(NTFS_BITMAP_MAX_BYTES, Math.ceil(numClusters / 8));
    const bm = Buffer.alloc(bmLen);
    const totalSecs = Math.ceil(bmLen / 512);
    const valMask = Buffer.alloc(Math.ceil(totalSecs / 8), 0);
    let hadBitmapError = false;

    const maxClustersCovered = Math.min(numClusters, bmLen * 8);
    const fatEntriesStart = fatStart + 8; // skip cluster 0 & 1 entries
    const fatReadLen = Math.min(maxClustersCovered * 4, Math.max(0, volEnd - fatEntriesStart));
    const chunkBytes = Math.min(4 * 1024 * 1024, Math.max(secSize, Math.ceil(fatReadLen / secSize) * secSize));
    const scratch = Buffer.allocUnsafe(chunkBytes);

    let clusterIdx = 0;
    let fatCursor = fatEntriesStart;
    while (clusterIdx < maxClustersCovered && fatCursor < fatEntriesStart + fatReadLen) {
      const alignedOff = Math.floor(fatCursor / secSize) * secSize;
      const headSkip = fatCursor - alignedOff;
      const remFat = fatEntriesStart + fatReadLen - fatCursor;
      const alignedToRead = Math.min(scratch.length, Math.ceil((headSkip + remFat) / secSize) * secSize);
      let readRes;
      try {
        readRes = readAlignedResilientSync(fd, scratch, 0, alignedToRead, alignedOff, secSize);
      } catch {
        hadBitmapError = true;
        break;
      }
      if (readRes.skippedSectors > 0 || readRes.bytesRead < alignedToRead) {
        hadBitmapError = true;
      }
      const badRanges = readRes.skippedRanges || [];
      const usableEnd = Math.min(readRes.bytesRead, headSkip + remFat);
      let pos = headSkip;
      while (pos + 4 <= usableEnd && clusterIdx < maxClustersCovered) {
        const diskOff = alignedOff + pos;
        const inBad = badRanges.some((sr) => diskOff >= sr.offset && diskOff < sr.offset + sr.length);
        const bmSec = Math.floor(Math.floor(clusterIdx / 8) / 512);
        if (!inBad) {
          valMask[Math.floor(bmSec / 8)] |= 1 << (bmSec % 8);
          const fatVal = scratch.readUInt32LE(pos) & 0x0fffffff;
          if (fatVal !== 0) {
            bm[Math.floor(clusterIdx / 8)] |= 1 << (clusterIdx % 8);
          }
        }
        clusterIdx++;
        pos += 4;
      }
      for (const sr of badRanges) {
        const relStart = Math.max(0, sr.offset - fatEntriesStart);
        const relEnd = Math.max(relStart, sr.offset + sr.length - fatEntriesStart);
        const badC0 = Math.floor(relStart / 4);
        const badC1 = Math.min(maxClustersCovered - 1, Math.floor((relEnd - 1) / 4));
        for (let s = Math.floor(Math.floor(badC0 / 8) / 512); s <= Math.floor(Math.floor(badC1 / 8) / 512); s++) {
          if (s >= 0 && s < totalSecs) valMask[Math.floor(s / 8)] &= ~(1 << (s % 8));
        }
      }
      if (usableEnd <= headSkip) break;
      fatCursor += usableEnd - headSkip;
    }

    bm.sectorValidity = valMask;
    bm.hadReadError = hadBitmapError;
    if (hadBitmapError) {
      warnings.push(`FAT32 FAT table had unreadable sector(s) on volume @ ${part.volStart}; affected clusters cannot be verified as free.`);
    }
    result.push({
      volStart: dataStart,
      volEnd: part.volEnd,
      clusterBytes,
      bitmap: bm,
      hadReadError: hadBitmapError,
      sectorValidity: valMask,
    });
  }
  return { bitmaps: result, warnings };
}

function readExfatBitmapOnly(fd, exfatParts, limitBytes, sectorSizeHint = 0) {
  const result = [];
  const warnings = [];
  for (const part of exfatParts) {
    let secSize = part.sectorSize || normalizeSectorSize(sectorSizeHint);
    let clusterBytes = Math.max(512, part.clusterBytes || 4096);
    let heapOff = Number(part.heapOffset || 0);
    let rootOff = Number(part.rootDirOffset || 0);
    if ((!heapOff || !rootOff) && part.bootBuf && part.bootBuf.length >= 110) {
      const boot = part.bootBuf;
      const bpsShift = boot[108] >= 9 && boot[108] <= 12 ? boot[108] : 9;
      const spcShift = boot[109] <= 25 ? boot[109] : 3;
      const bps = 1 << bpsShift;
      const spc = 1 << spcShift;
      clusterBytes = Math.max(512, bps * spc);
      secSize = part.sectorSize || bps;
      heapOff = Number(part.volStart || 0) + boot.readUInt32LE(88) * bps;
      const rootCluster = boot.readUInt32LE(96) || 4;
      rootOff = heapOff + (rootCluster - 2) * clusterBytes;
    }
    if (!heapOff || !rootOff || rootOff >= limitBytes) continue;

    try {
      const rootBuf = Buffer.allocUnsafe(clusterBytes);
      const rRead = readAlignedSync(fd, rootBuf, 0, clusterBytes, rootOff, secSize);
      for (let off = 0; off + 32 <= rRead; off += 32) {
        if (rootBuf[off] === 0x81) {
          const bmCluster = rootBuf.readUInt32LE(off + 20);
          const bmLen = Number(rootBuf.readBigUInt64LE(off + 24));
          if (bmCluster >= 2 && bmLen > 0) {
            const bmOff = heapOff + (bmCluster - 2) * clusterBytes;
            const cappedLen = Math.min(NTFS_BITMAP_MAX_BYTES, bmLen, Math.max(0, limitBytes - bmOff));
            if (cappedLen > 0) {
              const bmBuf = Buffer.alloc(cappedLen);
              const totalSecs = Math.ceil(cappedLen / 512);
              const valMask = Buffer.alloc(Math.ceil(totalSecs / 8), 0);
              const readRes = readAlignedResilientSync(fd, bmBuf, 0, cappedLen, bmOff, secSize);
              const hadBmErr = readRes.bytesRead < cappedLen || readRes.skippedSectors > 0;
              if (readRes.bytesRead > 0) {
                const endSec = Math.floor((readRes.bytesRead - 1) / 512);
                for (let s = 0; s <= endSec; s++) valMask[Math.floor(s / 8)] |= 1 << (s % 8);
              }
              for (const sr of readRes.skippedRanges || []) {
                const relS0 = Math.max(0, Math.floor((sr.offset - bmOff) / 512));
                const relS1 = Math.min(totalSecs - 1, Math.floor((sr.offset - bmOff + sr.length - 1) / 512));
                for (let s = relS0; s <= relS1; s++) valMask[Math.floor(s / 8)] &= ~(1 << (s % 8));
              }
              bmBuf.sectorValidity = valMask;
              bmBuf.hadReadError = hadBmErr;
              if (hadBmErr) {
                warnings.push(`exFAT allocation bitmap had unreadable sector(s) on volume @ ${part.volStart}; affected clusters cannot be verified as free.`);
              }
              result.push({
                volStart: heapOff,
                volEnd: part.volEnd,
                clusterBytes,
                bitmap: bmBuf,
                hadReadError: hadBmErr,
                sectorValidity: valMask,
              });
            }
          }
          break;
        }
      }
    } catch {
      warnings.push(`Could not read exFAT allocation bitmap on volume @ ${part.volStart}; unallocated filter cannot verify this volume.`);
    }
  }
  return { bitmaps: result, warnings };
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1380,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#11151C',
    title: 'Disk & Partition Recovery Explorer',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, targetUrl) => {
    try {
      const parsed = new URL(targetUrl);
      if (process.env.VITE_DEV_SERVER_URL) {
        const devOrigin = new URL(process.env.VITE_DEV_SERVER_URL).origin;
        if (parsed.origin === devOrigin) return;
      } else if (parsed.protocol === 'file:') {
        const distRoot = canonicalizePathWithRealpath(path.join(__dirname, '..', 'dist'), path);
        const navPath = canonicalizePathWithRealpath(fileURLToPathSafe(parsed), path);
        if (navPath && (navPath === distRoot || navPath.startsWith(withTrailingSep(distRoot, path.sep)))) {
          return;
        }
      }
    } catch {
      // fall through and deny navigation
    }
    event.preventDefault();
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
}

function fileURLToPathSafe(parsedUrl) {
  try {
    return require('url').fileURLToPath(parsedUrl);
  } catch {
    return '';
  }
}

if (app && typeof app.whenReady === 'function') {
  app.whenReady().then(() => {
    async function refreshAuthorizedWindowsDevices() {
      if (process.platform !== 'win32') return;
      try {
        const [disks, vols] = await Promise.all([
          runPowerShellJson('Get-Disk | Select-Object Number | ConvertTo-Json -Compress'),
          runPowerShellJson('Get-Volume | Where-Object { $_.DriveLetter } | Select-Object DriveLetter | ConvertTo-Json -Compress'),
        ]);
        for (const d of disks) {
          const num = Number(d?.Number);
          if (Number.isInteger(num) && num >= 0) {
            registerAuthorizedIpcPath(`\\\\.\\PhysicalDrive${num}`, 'device');
          }
        }
        for (const v of vols) {
          const dl = String(v?.DriveLetter || '').trim().toUpperCase();
          if (/^[A-Z]$/.test(dl)) {
            registerAuthorizedIpcPath(`\\\\.\\${dl}:`, 'device');
          }
        }
      } catch {
        // ignore PowerShell device refresh error
      }
    }

    async function ensureKnownWindowsDeviceAuthorized(rawPath) {
      if (isAuthorizedIpcSourcePath(rawPath)) return true;
      if (
        process.platform === 'win32' &&
        typeof rawPath === 'string' &&
        /^\\\\\.\\(?:PhysicalDrive\d+|[A-Za-z]:)$/i.test(rawPath.trim())
      ) {
        await refreshAuthorizedWindowsDevices();
        return isAuthorizedIpcSourcePath(rawPath);
      }
      return false;
    }

    ipcMain.on('win:authorize-user-file', (event, rawPath) => {
      try {
        if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
          event.returnValue = false;
          return;
        }
        const st = fs.lstatSync(rawPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          event.returnValue = false;
          return;
        }
        registerAuthorizedIpcPath(rawPath, 'file');
        event.returnValue = true;
      } catch {
        event.returnValue = false;
      }
    });

    ipcMain.handle('win:list-drives', async () => {
      if (process.platform !== 'win32') return [];
      const disks = await runPowerShellJson(
        'Get-Disk | Select-Object Number, FriendlyName, Size, BusType, PartitionStyle, OperationalStatus | ConvertTo-Json -Compress',
      );
      const parts = await runPowerShellJson(
        'Get-Partition | Select-Object DiskNumber, PartitionNumber, DriveLetter, Size, Type | ConvertTo-Json -Compress',
      );
      const mapped = disks.map((d) => {
        const devPath = `\\\\.\\PhysicalDrive${Number(d.Number ?? 0)}`;
        registerAuthorizedIpcPath(devPath, 'device');
        return {
          number: Number(d.Number ?? 0),
          devicePath: devPath,
          name: String(d.FriendlyName || `PhysicalDrive${d.Number ?? 0}`),
          sizeBytes: Number(d.Size || 0),
          busType: String(d.BusType || 'Unknown'),
          partitionStyle: String(d.PartitionStyle || 'MBR'),
          status: String(d.OperationalStatus || 'Online'),
          letters: sanitizeDriveLettersListCjs(
            parts
              .filter((p) => Number(p.DiskNumber) === Number(d.Number) && p.DriveLetter)
              .map((p) => String(p.DriveLetter)),
          ),
        };
      });
      return sortWindowsDrivesCjs(mapped);
    });

    ipcMain.handle('win:list-volumes', async () => {
      if (process.platform !== 'win32') return [];
      const vols = await runPowerShellJson(
        'Get-Volume | Where-Object { $_.DriveLetter -and $_.Size -gt 0 } | Select-Object DriveLetter,FileSystemLabel,FileSystem,SizeRemaining,Size | ConvertTo-Json -Compress',
      );
      return vols.map((v) => {
        const letter = `${String(v.DriveLetter).trim()}:`;
        registerAuthorizedIpcPath(`\\\\.\\${letter}`, 'device');
        return {
          driveLetter: letter,
          rootPath: `${letter}\\`,
          label: String(v.FileSystemLabel || 'Local Disk'),
          fileSystem: String(v.FileSystem || 'NTFS'),
          freeBytes: Number(v.SizeRemaining || 0),
          totalBytes: Number(v.Size || 0),
        };
      });
    });

    ipcMain.handle('win:get-engine-capabilities', async () => {
      const caps = getEngineCapabilitiesSync();
      const isAdmin = await checkWindowsIsAdmin();
      return { ...caps, isAdmin };
    });

    ipcMain.handle('win:relaunch-admin', async () => {
      if (process.platform !== 'win32') return { ok: false, error: 'Only supported on Windows.' };
      const relaunchArgs = process.defaultApp ? process.argv.slice(1) : [];
      const psScript = [
        '$argJson = $env:TD_RELAUNCH_ARGS_JSON',
        '$argList = @()',
        'if ($argJson) { $parsed = $argJson | ConvertFrom-Json; if ($parsed -is [System.Array]) { $argList = $parsed } elseif ($parsed) { $argList = @($parsed) } }',
        'if ($argList.Count -gt 0) { Start-Process -FilePath $env:TD_RELAUNCH_EXE -ArgumentList $argList -Verb RunAs } else { Start-Process -FilePath $env:TD_RELAUNCH_EXE -Verb RunAs }',
      ].join('; ');
      return await new Promise((resolve) => {
        const child = execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', psScript],
          {
            windowsHide: true,
            env: {
              ...process.env,
              TD_RELAUNCH_EXE: process.execPath,
              TD_RELAUNCH_ARGS_JSON: JSON.stringify(relaunchArgs),
            },
          },
          (err, _stdout, stderr) => {
            if (err) {
              resolve({ ok: false, error: (stderr || err.message || 'UAC elevation was cancelled.').trim() });
              return;
            }
            resolve({ ok: true });
            setTimeout(() => app.quit(), 250);
          },
        );
        child.on('error', (err) => resolve({ ok: false, error: err.message }));
      });
    });

    ipcMain.handle('win:probe-video-preview', async (_event, params = {}) => {
      if (params.filePath && !(await ensureKnownWindowsDeviceAuthorized(params.filePath))) {
        return { error: 'Blocked unauthorized file path.' };
      }
      if (params.devicePath && !(await ensureKnownWindowsDeviceAuthorized(params.devicePath))) {
        return { error: 'Blocked unauthorized device path.' };
      }
      let source = { filePath: params.filePath, buffer: params.buffer };
      if (
        !source.filePath &&
        (!source.buffer || source.buffer.length === 0) &&
        params.tskInode &&
        params.devicePath
      ) {
        const effSec = resolveDeviceSectorSize(params.devicePath, params.sectorSize);
        const head = await readTskInodeHead(
          params.devicePath,
          params.tskOffset || 0,
          params.tskInode,
          4 * 1024 * 1024,
          effSec,
        );
        if (head) source = { buffer: head };
      }
      return await probeVideoFrameWithFfmpeg(source);
    });

    ipcMain.handle('win:repair-media-file', async (_event, params = {}) => {
      for (const candidate of [params.devicePath, params.scannedDevicePath, params.filePath].filter(Boolean)) {
        if (!(await ensureKnownWindowsDeviceAuthorized(candidate))) {
          return {
            ok: false,
            tier: 'none',
            repairedSize: 0,
            note: 'Blocked unauthorized source path.',
            error: 'Blocked unauthorized source path.',
          };
        }
      }
      return await repairMediaFileImpl(params);
    });

    ipcMain.handle('win:identify-files', async (_event, filePaths) => {
      const authorized = Array.isArray(filePaths)
        ? filePaths.filter((fp) => isAuthorizedIpcSourcePath(fp))
        : [];
      if (authorized.length === 0) return [];
      return await runFidentifyPaths(authorized);
    });

    ipcMain.handle(
      'win:read-disk-bytes',
      async (
        _event,
        {
          devicePath,
          startByte = 0,
          maxBytes = 64 * 1024 * 1024,
          tskInode,
          tskOffset = 0,
          sectorSize,
          runs,
          ntfsCompressed,
          compressedRuns,
          volStart = 0,
          clusterBytes = 4096,
          compressionUnitClusters = 16,
          fileSize = 0,
        } = {},
      ) => {
        if (typeof devicePath !== 'string' || !devicePath.trim()) {
          return new Uint8Array(0);
        }
        if (!(await ensureKnownWindowsDeviceAuthorized(devicePath))) {
          return new Uint8Array(0);
        }
        const safeStart = Number.isFinite(Number(startByte)) ? Math.max(0, Math.floor(Number(startByte))) : 0;
        const safeMax = Number.isFinite(Number(maxBytes))
          ? Math.max(0, Math.min(512 * 1024 * 1024, Math.floor(Number(maxBytes))))
          : 64 * 1024 * 1024;
        if (safeMax === 0) return new Uint8Array(0);

        if (tskInode) {
          const effSec = resolveDeviceSectorSize(devicePath, sectorSize);
          const head = await readTskInodeHead(
            devicePath,
            tskOffset || 0,
            tskInode,
            safeMax,
            effSec,
          );
          return head ? new Uint8Array(head.buffer, head.byteOffset, head.byteLength) : new Uint8Array(0);
        }

        if (ntfsCompressed) {
          if (!Array.isArray(compressedRuns) || compressedRuns.length === 0 || Number(clusterBytes) <= 0) {
            return new Uint8Array(0);
          }
          let syncFd;
          try {
            syncFd = fs.openSync(devicePath, 'r');
            const limitBytes = getReadableFdSizeSafe(syncFd, Number.MAX_SAFE_INTEGER);
            const dec = readOrDecompressNtfsCompressedRunsSync({
              fd: syncFd,
              runs: compressedRuns,
              volStart: Number(volStart) || 0,
              clusterBytes: Number(clusterBytes) || 4096,
              compressionUnitClusters: Number(compressionUnitClusters) || 16,
              fileSize: Number(fileSize) || safeMax,
              maxBytes: safeMax,
              sectorSize: Number(sectorSize) || 512,
              limitBytes,
            });
            if (dec.ok && dec.buffer.length > 0) {
              return new Uint8Array(dec.buffer.buffer, dec.buffer.byteOffset, dec.buffer.byteLength);
            }
            return new Uint8Array(0);
          } catch {
            return new Uint8Array(0);
          } finally {
            if (syncFd !== undefined) {
              try { fs.closeSync(syncFd); } catch { /* ignore */ }
            }
          }
        }

        const fh = await fs.promises.open(devicePath, 'r');
        try {
          const combined =
            Array.isArray(runs) && runs.length > 0
              ? await readDiskRunsBytesFromFhAsync(fh, runs, safeMax, Number(sectorSize) || 0)
              : (await readDiskBytesDetailedFromFhAsync(fh, safeStart, safeMax, Number(sectorSize) || 0)).buffer;
          return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
        } finally {
          await fh.close();
        }
      },
    );

    ipcMain.handle(
      'win:read-disk-bytes-detailed',
      async (_event, { devicePath, startByte = 0, maxBytes = 64 * 1024 * 1024, tskInode, tskOffset = 0, sectorSize } = {}) => {
        if (typeof devicePath !== 'string' || !devicePath.trim()) {
          return { bytes: new Uint8Array(0), badSectors: 0, badBytes: 0, shortRead: false };
        }
        if (!(await ensureKnownWindowsDeviceAuthorized(devicePath))) {
          return { bytes: new Uint8Array(0), badSectors: 0, badBytes: 0, shortRead: true };
        }
        const safeStart = Number.isFinite(Number(startByte)) ? Math.max(0, Math.floor(Number(startByte))) : 0;
        const safeMax = Number.isFinite(Number(maxBytes))
          ? Math.max(0, Math.min(512 * 1024 * 1024, Math.floor(Number(maxBytes))))
          : 64 * 1024 * 1024;
        if (safeMax === 0) return { bytes: new Uint8Array(0), badSectors: 0, badBytes: 0, shortRead: false };

        if (tskInode) {
          const effSec = resolveDeviceSectorSize(devicePath, sectorSize);
          const head = await readTskInodeHead(
            devicePath,
            tskOffset || 0,
            tskInode,
            safeMax,
            effSec,
          );
          const bytes = head ? new Uint8Array(head.buffer, head.byteOffset, head.byteLength) : new Uint8Array(0);
          return {
            bytes,
            badSectors: 0,
            badBytes: 0,
            shortRead: bytes.length < safeMax,
          };
        }

        const fh = await fs.promises.open(devicePath, 'r');
        try {
          const res = await readDiskBytesDetailedFromFhAsync(fh, safeStart, safeMax, Number(sectorSize) || 0);
          return {
            bytes: new Uint8Array(res.buffer.buffer, res.buffer.byteOffset, res.buffer.byteLength),
            badSectors: res.badSectors,
            badBytes: res.badBytes,
            shortRead: res.shortRead,
          };
        } finally {
          await fh.close();
        }
      },
    );

    ipcMain.handle('win:hydrate-entry-sample', async (_event, params = {}) => {
      const {
        devicePath,
        offset = 0,
        size = 0,
        runs,
        sectorSize = 512,
        tskInode,
        tskOffset = 0,
        ntfsCompressed = false,
        compressedRuns,
        volStart = 0,
        clusterBytes = 4096,
        compressionUnitClusters = 16,
      } = params;
      if (typeof devicePath !== 'string' || !devicePath.trim()) {
        return { headerSample: new Uint8Array(0), discoveryCrc32: undefined };
      }
      if (!(await ensureKnownWindowsDeviceAuthorized(devicePath))) {
        return { headerSample: new Uint8Array(0), discoveryCrc32: undefined };
      }
      const targetLen = size > 0 ? Math.min(65536, size) : 65536;
      try {
        if (tskInode) {
          const effSec = resolveDeviceSectorSize(devicePath, sectorSize);
          const head = await readTskInodeHead(devicePath, tskOffset || 0, tskInode, targetLen, effSec);
          if (!head || head.length === 0) return { headerSample: new Uint8Array(0), discoveryCrc32: undefined };
          const crc = computeCrc32Cjs(head, head.length);
          return {
            headerSample: new Uint8Array(head.buffer, head.byteOffset, head.byteLength),
            discoveryCrc32: crc,
          };
        }
        if (ntfsCompressed) {
          if (!Array.isArray(compressedRuns) || compressedRuns.length === 0 || Number(clusterBytes) <= 0) {
            return { headerSample: new Uint8Array(0), discoveryCrc32: undefined };
          }
          let syncFd;
          try {
            syncFd = fs.openSync(devicePath, 'r');
            const limitBytes = getReadableFdSizeSafe(syncFd, Number.MAX_SAFE_INTEGER);
            const dec = readOrDecompressNtfsCompressedRunsSync({
              fd: syncFd,
              runs: compressedRuns,
              volStart: Number(volStart) || 0,
              clusterBytes: Number(clusterBytes) || 4096,
              compressionUnitClusters: Number(compressionUnitClusters) || 16,
              fileSize: Number(size) > 0 ? Number(size) : targetLen,
              maxBytes: targetLen,
              sectorSize: Number(sectorSize) || 512,
              limitBytes,
            });
            if (dec.ok && dec.buffer.length > 0) {
              const crc = computeCrc32Cjs(dec.buffer, dec.buffer.length);
              return {
                headerSample: new Uint8Array(dec.buffer.buffer, dec.buffer.byteOffset, dec.buffer.byteLength),
                discoveryCrc32: crc,
              };
            }
            return { headerSample: new Uint8Array(0), discoveryCrc32: undefined };
          } catch {
            return { headerSample: new Uint8Array(0), discoveryCrc32: undefined };
          } finally {
            if (syncFd !== undefined) {
              try { fs.closeSync(syncFd); } catch { /* ignore */ }
            }
          }
        }
        const fh = await fs.promises.open(devicePath, 'r');
        try {
          const buf =
            Array.isArray(runs) && runs.length > 0
              ? await readDiskRunsBytesFromFhAsync(fh, runs, targetLen, Number(sectorSize) || 0)
              : (await readDiskBytesDetailedFromFhAsync(fh, offset, targetLen, Number(sectorSize) || 0)).buffer;
          if (!buf || buf.length === 0) return { headerSample: new Uint8Array(0), discoveryCrc32: undefined };
          const crc = computeCrc32Cjs(buf, buf.length);
          return {
            headerSample: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
            discoveryCrc32: crc,
          };
        } finally {
          await fh.close();
        }
      } catch {
        return { headerSample: new Uint8Array(0), discoveryCrc32: undefined };
      }
    });

    ipcMain.handle('win:scan-lost-partitions', async (_event, params) => {
      if (!params?.devicePath || !(await ensureKnownWindowsDeviceAuthorized(params.devicePath))) {
        return { partitions: [], sectorSize: 512, limitBytes: 0, warnings: ['Blocked unauthorized source device path.'] };
      }
      return await scanLostPartitionsHandlerImpl(params);
    });

    ipcMain.handle('win:pick-disk-image', async () => {
      const res = await dialog.showOpenDialog({
        title: 'Open Raw Disk or Partition Image',
        properties: ['openFile'],
        filters: [
          { name: 'Disk Images', extensions: ['img', 'dd', 'raw', 'iso', 'bin', 'vhd'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });
      if (res.canceled || res.filePaths.length === 0) return null;
      const filePath = res.filePaths[0];
      registerAuthorizedIpcPath(filePath, 'device');
      const stat = fs.statSync(filePath);
      return {
        path: filePath,
        name: path.basename(filePath),
        sizeBytes: stat.size,
      };
    });

    ipcMain.handle('win:pick-folder', async () => {
      const res = await dialog.showOpenDialog({
        title: 'Select Windows Folder to Scan',
        properties: ['openDirectory'],
      });
      if (res.canceled || res.filePaths.length === 0) return null;
      registerAuthorizedIpcPath(res.filePaths[0], 'folder');
      return res.filePaths[0];
    });

    ipcMain.handle('win:list-bitlocker', async () => {
      if (process.platform !== 'win32') return [];
      const vols = await runPowerShellJson(
        'Get-BitLockerVolume -ErrorAction SilentlyContinue | Select-Object MountPoint,LockStatus,EncryptionPercentage,VolumeStatus,ProtectionStatus | ConvertTo-Json -Compress',
      );
      return vols.map((v) => ({
        mountPoint: String(v.MountPoint || ''),
        lockStatus: String(v.LockStatus || 'Unknown'),
        encryptionPercent: Number(v.EncryptionPercentage || 0),
        volumeStatus: String(v.VolumeStatus || ''),
      }));
    });

    ipcMain.handle('win:unlock-bitlocker', async (_event, params = {}) => {
      if (process.platform !== 'win32') return { ok: false, error: 'Only supported on Windows.' };
      const spec = buildBitLockerUnlockSpec(params);
      if (!spec.ok) return { ok: false, error: spec.error };
      return await new Promise((resolve) => {
        execFile(
          spec.file,
          spec.args,
          {
            windowsHide: true,
            env: { ...process.env, ...spec.envPatch },
          },
          (err, stdout, stderr) => {
            if (err) {
              resolve({ ok: false, error: (stderr || stdout || err.message || 'Unlock failed').trim() });
              return;
            }
            resolve({ ok: true, message: (stdout || `Unlocked ${spec.cleanLetter}:`).trim() });
          },
        );
      });
    });

    async function scanLocationAndDeleted(event, targetPath, scanMode = 'quick', scanId = '') {
      const locState = { cancelled: false, emittedCount: 0 };
      if (scanId) activeLocationScans.set(scanId, locState);

      const emitBatch = (items) => {
        if (!scanId || !event?.sender || typeof event.sender.send !== 'function' || items.length === 0 || locState.cancelled) return;
        event.sender.send('win:location-scan-batch', { scanId, entries: items });
      };
      const emitProgress = (label, stage, foundCount) => {
        if (!scanId || !event?.sender || typeof event.sender.send !== 'function') return;
        event.sender.send('win:location-scan-progress', { scanId, label, stage, foundCount });
      };

      try {
        const out = [];
        const existingSet = new Set();
        const warnings = [];
        const walkStats = { truncated: false, skippedDirs: 0, skippedFiles: 0 };
        const pendingBatch = [];

        if (targetPath) {
          emitProgress(`Enumerating live files in ${path.basename(targetPath) || targetPath}...`, 'live', 0);
          await walkFolderEntriesAsync(
            targetPath,
            out,
            25000,
            null,
            '',
            walkStats,
            {
              ops: 0,
              get cancelled() {
                return locState.cancelled;
              },
              onEntry(item) {
                pendingBatch.push(item);
                if (pendingBatch.length >= 250) {
                  emitBatch(pendingBatch.splice(0, pendingBatch.length));
                  emitProgress(`Found ${out.length.toLocaleString()} live files...`, 'live', out.length);
                }
              },
            },
            { skipHeaderSample: scanMode === 'quick' },
          );
          if (pendingBatch.length > 0) emitBatch(pendingBatch.splice(0, pendingBatch.length));
          if (walkStats.truncated) {
            warnings.push('Live folder listing stopped at the 25,000 file cap; additional files inside this folder were omitted.');
          }
          if (walkStats.skippedDirs > 0 || walkStats.skippedFiles > 0) {
            warnings.push(
              `Skipped ${walkStats.skippedDirs} unreadable folder(s) and ${walkStats.skippedFiles} locked/unreadable file(s) inside "${targetPath}".`,
            );
          }
          for (const item of out) {
            existingSet.add(`${String(item.relPath || item.filename).toLowerCase()}|${item.size}`);
          }
        }

        let deletedLookupStatus = 'unsupported';
        let backingDrive;
        if (process.platform === 'win32' && !locState.cancelled) {
          const probePath = targetPath || `${process.env.SystemDrive || 'C:'}\\`;
          const [backing, volLetterByGuid] = await Promise.all([
            resolveBackingPhysicalDrive(probePath),
            getVolLetterByGuidMap(),
          ]);
          if (backing && !locState.cancelled) {
            backingDrive = backing.devicePath;
            if (backing.devicePath) registerAuthorizedIpcPath(backing.devicePath, 'device');
            if (backing.volumeDevicePath) registerAuthorizedIpcPath(backing.volumeDevicePath, 'device');
            emitProgress(`Checking Volume Shadow Copies on ${backing.driveLetter}...`, 'vss', out.length);
            const vssBefore = out.length;
            await scanVssSnapshotsForPrefix(backing.relPrefix, existingSet, out, 5000, {
              driveLetter: backing.driveLetter,
              volLetterByGuid,
              warnings,
              maxSnapshotsPerVolume: scanMode === 'full' ? 12 : 3,
            });
            if (out.length > vssBefore) {
              emitBatch(out.slice(vssBefore));
            }
            if (!locState.cancelled) {
              emitProgress(`Searching NTFS MFT deleted records on ${backing.driveLetter}...`, 'mft', out.length);
              const delRes = await huntDeletedInBackingDrive(backing, false, 10000, {
                scanMode,
                cancelState: locState,
                deferHeaderHydration: scanMode === 'quick',
              });
              deletedLookupStatus = delRes.status;
              if (delRes.warnings?.length) warnings.push(...delRes.warnings);
              if (delRes.entries.length > 0) {
                emitBatch(delRes.entries);
                out.push(...delRes.entries);
              }
            }
          }
        }

        if (scanMode === 'quick' && !locState.cancelled && scanId && event?.sender && typeof event.sender.send === 'function') {
          scheduleBackgroundCrcHydration(event.sender, scanId, out);
        }

        return {
          entries: out,
          path: targetPath,
          deletedLookupStatus,
          backingDrive,
          cancelled: Boolean(locState.cancelled),
          warnings: warnings.length > 0 ? warnings : undefined,
        };
      } finally {
        if (scanId) activeLocationScans.delete(scanId);
      }
    }

    async function scanAllRecycleBinsAndEmptiedNtfs(event, scanMode = 'quick', scanId = '') {
      const locState = { cancelled: false };
      if (scanId) activeLocationScans.set(scanId, locState);

      const emitBatch = (items) => {
        if (!scanId || !event?.sender || typeof event.sender.send !== 'function' || items.length === 0 || locState.cancelled) return;
        event.sender.send('win:location-scan-batch', { scanId, entries: items });
      };
      const emitProgress = (label, stage, foundCount) => {
        if (!scanId || !event?.sender || typeof event.sender.send !== 'function') return;
        event.sender.send('win:location-scan-progress', { scanId, label, stage, foundCount });
      };

      try {
        const out = [];
        const existingLiveOrVssKeys = new Set();

        if (process.platform !== 'win32') {
          return {
            entries: out,
            path: 'Windows $Recycle.Bin',
            deletedLookupStatus: 'unsupported',
            liveCount: 0,
            vssCount: 0,
            emptiedCount: 0,
            scannedVolumes: [],
            needsAdminVolumes: [],
          };
        }

        emitProgress('Enumerating active $Recycle.Bin folders...', 'live', 0);
        const [volsPs, partsPs, rootsPs, currentSid, volLetterByGuid] = await Promise.all([
          runPowerShellJson(
            'Get-Volume | Where-Object { $_.DriveLetter -and $_.Size -gt 0 } | Select-Object DriveLetter,FileSystem,FileSystemLabel,Size | ConvertTo-Json -Compress',
          ),
          runPowerShellJson(
            'Get-Partition | Where-Object { $_.DriveLetter } | Select-Object DriveLetter,DiskNumber,Offset,Size | ConvertTo-Json -Compress',
          ),
          runPowerShellJson('Get-PSDrive -PSProvider FileSystem | Select-Object Root | ConvertTo-Json -Compress'),
          getCurrentUserWindowsSid(),
          getVolLetterByGuidMap(),
        ]);

        const warnings = [];
        const rootSet = new Set();
        for (const v of volsPs) {
          if (v && v.DriveLetter) {
            const dl = String(v.DriveLetter).replace(/[\x00-\x1f:\s]+/g, '').toUpperCase();
            if (/^[A-Z]$/.test(dl)) rootSet.add(`${dl}:\\`);
          }
        }
        for (const r of rootsPs) {
          if (r && r.Root) rootSet.add(String(r.Root));
        }
        if (rootSet.size === 0) {
          rootSet.add(`${(process.env.SystemDrive || 'C:').replace(/:$/, '')}:\\`);
        }

        const recycleStats = { truncated: false, skippedDirs: 0, skippedFiles: 0 };
        const pendingBatch = [];
        for (const rootDir of rootSet) {
          if (locState.cancelled) break;
          const recycleRoot = path.join(rootDir, '$Recycle.Bin');
          registerAuthorizedIpcPath(recycleRoot, 'folder');
          await scanRecycleDirAsync(recycleRoot, out, 25000, currentSid, recycleStats, {
            skipHeaderSample: scanMode === 'quick',
            yieldState: {
              ops: 0,
              get cancelled() {
                return locState.cancelled;
              },
              onEntry(item) {
                pendingBatch.push(item);
                if (pendingBatch.length >= 250) {
                  emitBatch(pendingBatch.splice(0, pendingBatch.length));
                  emitProgress(`Scanned ${out.length.toLocaleString()} live $Recycle.Bin items...`, 'live', out.length);
                }
              },
            },
          });
        }
        if (pendingBatch.length > 0) emitBatch(pendingBatch.splice(0, pendingBatch.length));

        if (recycleStats.truncated) {
          warnings.push('Live $Recycle.Bin listing stopped at the 25,000 item cap; additional recycled entries were omitted.');
        }
        if (recycleStats.skippedDirs > 0 || recycleStats.skippedFiles > 0) {
          warnings.push(
            `Skipped ${recycleStats.skippedDirs} protected/unreadable Recycle Bin folder(s) and ${recycleStats.skippedFiles} locked file(s).`,
          );
        }
        for (const item of out) {
          existingLiveOrVssKeys.add(`${String(item.originalPath || item.filename).toLowerCase()}|${item.size}`);
        }
        const liveCount = out.length;

        if (!locState.cancelled) {
          emitProgress('Inspecting Volume Shadow Copies for previous Recycle Bin snapshots...', 'vss', out.length);
          const vssBefore = out.length;
          await scanVssSnapshotsForPrefix('$Recycle.Bin', existingLiveOrVssKeys, out, 5000, {
            isRecycleBin: true,
            preferredSid: currentSid,
            volLetterByGuid,
            warnings,
            maxSnapshotsPerVolume: scanMode === 'full' ? 12 : 3,
          });
          if (out.length > vssBefore) {
            emitBatch(out.slice(vssBefore));
          }
        }
        const vssCount = out.length - liveCount;

        let ntfsPlan = buildNtfsVolumeScanPlanCjs(volsPs, partsPs);
        if (ntfsPlan.length === 0) {
          const sysLetter = (process.env.SystemDrive || 'C:').replace(/:$/, '').toUpperCase();
          ntfsPlan = buildNtfsVolumeScanPlanCjs(
            [{ DriveLetter: sysLetter, FileSystem: 'NTFS', FileSystemLabel: 'System', Size: 0 }],
            [],
          );
        }

        const scannedVolumes = [];
        const needsAdminVolumes = [];
        const seenEmptiedKeys = new Set();
        let emptiedCount = 0;

        for (const vol of ntfsPlan) {
          if (locState.cancelled) break;
          if (emptiedCount >= 10000) {
            warnings.push('Emptied Recycle Bin lookup stopped at the 10,000 entry cap; remaining volumes were skipped.');
            break;
          }
          if (vol.volumeDevicePath) registerAuthorizedIpcPath(vol.volumeDevicePath, 'device');
          if (vol.physicalDevicePath) registerAuthorizedIpcPath(vol.physicalDevicePath, 'device');
          emitProgress(`Scanning NTFS $MFT on ${vol.driveLetter} for emptied Recycle Bin records...`, 'mft', out.length);
          const res = await huntDeletedInBackingDrive(
            {
              driveLetter: vol.driveLetter,
              volumeDevicePath: vol.volumeDevicePath,
              devicePath: vol.physicalDevicePath,
              partOffset: vol.partOffset,
              partSize: vol.partSize,
            },
            true,
            Math.max(200, 10000 - emptiedCount),
            {
              scanMode,
              cancelState: locState,
              deferHeaderHydration: scanMode === 'quick',
            },
          );

          if (res.warnings?.length) warnings.push(...res.warnings);
          if (res.status === 'needs-admin') {
            needsAdminVolumes.push(vol.driveLetter);
            continue;
          }
          if (res.status === 'io-error') {
            warnings.push(res.error || `I/O failure while reading ${vol.driveLetter}.`);
            continue;
          }

          scannedVolumes.push(vol.driveLetter);
          const deduped = filterAndTagEmptiedRecycleEntriesCjs(res.entries, {
            driveLetter: vol.driveLetter,
            seenKeys: seenEmptiedKeys,
          });
          const freshlyAdded = [];
          for (const item of deduped) {
            const liveKey = `${String(item.originalPath || item.filename).toLowerCase()}|${item.size}`;
            if (existingLiveOrVssKeys.has(liveKey)) continue;
            existingLiveOrVssKeys.add(liveKey);
            out.push(item);
            freshlyAdded.push(item);
            emptiedCount++;
          }
          if (freshlyAdded.length > 0) emitBatch(freshlyAdded);
        }

        let deletedLookupStatus = 'unsupported';
        if (scannedVolumes.length > 0 && needsAdminVolumes.length === 0 && warnings.length === 0) {
          deletedLookupStatus = 'scanned';
        } else if (scannedVolumes.length > 0) {
          deletedLookupStatus = 'partial';
        } else if (needsAdminVolumes.length > 0) {
          deletedLookupStatus = 'needs-admin';
        } else if (warnings.length > 0) {
          deletedLookupStatus = 'io-error';
        }

        if (scanMode === 'quick' && !locState.cancelled && scanId && event?.sender && typeof event.sender.send === 'function') {
          scheduleBackgroundCrcHydration(event.sender, scanId, out);
        }

        return {
          entries: out,
          path:
            scannedVolumes.length > 0
              ? `$Recycle.Bin + NTFS MFT (${scannedVolumes.join(', ')})`
              : 'Windows $Recycle.Bin',
          deletedLookupStatus,
          backingDrive:
            scannedVolumes.length > 0
              ? scannedVolumes.join(', ')
              : needsAdminVolumes.join(', ') || undefined,
          scannedVolumes,
          needsAdminVolumes,
          liveCount,
          vssCount,
          emptiedCount,
          cancelled: Boolean(locState.cancelled),
          warnings: warnings.length > 0 ? warnings : undefined,
        };
      } finally {
        if (scanId) activeLocationScans.delete(scanId);
      }
    }

    ipcMain.handle('win:scan-folder', async (event, folderPath, scanMode = 'quick', scanId = '') => {
      if (!isAuthorizedIpcSourcePath(folderPath, { kind: 'folder' })) {
        return {
          entries: [],
          path: String(folderPath || ''),
          deletedLookupStatus: 'unsupported',
          warnings: ['Blocked unauthorized folder path. Pick the folder via the folder selector first.'],
        };
      }
      return await scanLocationAndDeleted(event, folderPath, scanMode, scanId);
    });

    ipcMain.handle('win:scan-recycle-bin', async (event, scanMode = 'quick', scanId = '') => {
      return await scanAllRecycleBinsAndEmptiedNtfs(event, scanMode, scanId);
    });

    ipcMain.handle('win:scan-desktop', async (event, scanMode = 'quick', scanId = '') => {
      const desktopPath = app.getPath('desktop');
      registerAuthorizedIpcPath(desktopPath, 'folder');
      return await scanLocationAndDeleted(event, desktopPath, scanMode, scanId);
    });

    ipcMain.handle('win:cancel-location-scan', async (_event, scanId) => {
      if (scanId && activeLocationScans.has(scanId)) {
        activeLocationScans.get(scanId).cancelled = true;
      }
      if (scanId && activeCrcHydrations.has(scanId)) {
        activeCrcHydrations.get(scanId).cancelled = true;
      }
    });

    ipcMain.handle('win:pause-drive-scan', async (_event, scanId) => {
      const state = activeScans.get(scanId);
      if (state) {
        state.paused = true;
        if (state.ctrl) {
          Atomics.store(state.ctrl, 0, 1);
          Atomics.notify(state.ctrl, 0);
        }
      }
    });

    ipcMain.handle('win:resume-drive-scan', async (_event, scanId) => {
      const state = activeScans.get(scanId);
      if (state) {
        state.paused = false;
        if (state.ctrl) {
          Atomics.store(state.ctrl, 0, 0);
          Atomics.notify(state.ctrl, 0);
        }
      }
    });

    ipcMain.handle('win:cancel-drive-scan', async (_event, scanId) => {
      const state = activeScans.get(scanId);
      if (state) {
        cancelAndTerminateScanState(state, false);
      }
      if (scanId && activeCrcHydrations.has(scanId)) {
        activeCrcHydrations.get(scanId).cancelled = true;
      }
    });

    ipcMain.handle('win:start-drive-scan', async (event, params) => {
      if (!params?.devicePath || !(await ensureKnownWindowsDeviceAuthorized(params.devicePath))) {
        return {
          entries: [],
          warnings: ['Blocked unauthorized source device path.'],
          incomplete: true,
          skippedSectors: 0,
          skippedBytes: 0,
          error: 'Blocked unauthorized source device path.',
        };
      }
      return await startDriveScanHandlerImpl(event, params);
    });

    ipcMain.handle('win:recover-files', async (_event, params = {}) => {
      const {
        destinationDir,
        items = [],
        scannedDevicePath,
        keepOriginalOnRepair = true,
        allowUnverifiedDestination = false,
      } = params;
      const allSourcePaths = [scannedDevicePath, ...items.map((i) => i.devicePath)].filter(Boolean);
      for (const srcPath of allSourcePaths) {
        if (!(await ensureKnownWindowsDeviceAuthorized(srcPath))) {
          return {
            canceled: false,
            savedCount: 0,
            verifiedCount: 0,
            destinationDir: destinationDir || '',
            repairedCount: 0,
            error: 'Blocked unauthorized source path.',
          };
        }
      }
      let targetRoot = destinationDir;
      if (!targetRoot) {
        const pick = await dialog.showOpenDialog({
          title: 'Choose Destination Folder for Recovered Files (Use a Different Drive)',
          properties: ['openDirectory', 'createDirectory'],
        });
        if (pick.canceled || pick.filePaths.length === 0) {
          return { canceled: true, savedCount: 0, verifiedCount: 0, destinationDir: '', repairedCount: 0 };
        }
        targetRoot = pick.filePaths[0];
      }

      // Multi-source self-overwrite pre-flight guard (checks scannedDevicePath + EVERY item source!)
      const guard = await checkSameSourcePaths({
        targetPath: targetRoot,
        sourcePaths: allSourcePaths,
        allowUnverifiedDestination: Boolean(allowUnverifiedDestination),
      });
      if (guard.blocked) {
        return {
          canceled: false,
          savedCount: 0,
          verifiedCount: 0,
          destinationDir: targetRoot,
          repairedCount: 0,
          unverifiedDestination: Boolean(guard.unverified),
          error: guard.reason,
        };
      }

      return await recoverFilesImpl({
        targetRoot,
        items,
        keepOriginalOnRepair: Boolean(keepOriginalOnRepair),
        sourcePaths: allSourcePaths,
        allowUnverifiedDestination: Boolean(allowUnverifiedDestination),
      });
    });

    ipcMain.handle('win:save-text-report', async (_event, params = {}) => {
      const { defaultName, title, filters, content, scannedDevicePath, allowUnverifiedDestination } = params;
      if (typeof content !== 'string') {
        return { canceled: false, error: 'Report content must be a text string.' };
      }
      const res = await dialog.showSaveDialog({
        title: title || 'Save Forensic Report',
        defaultPath: defaultName,
        filters: filters || [{ name: 'All Files', extensions: ['*'] }],
      });
      if (res.canceled || !res.filePath) return { canceled: true };
      const guard = await checkSameSourcePaths({
        targetPath: res.filePath,
        sourcePaths: scannedDevicePath ? [scannedDevicePath] : [],
        allowUnverifiedDestination: Boolean(allowUnverifiedDestination),
      });
      if (guard.blocked) {
        return { canceled: false, error: guard.reason, unverifiedDestination: Boolean(guard.unverified) };
      }
      try {
        fs.writeFileSync(res.filePath, content, 'utf8');
        return { canceled: false, filePath: res.filePath };
      } catch (err) {
        return { canceled: false, error: err?.message || 'Failed to save report file.' };
      }
    });

    ipcMain.handle('win:save-binary-file', async (_event, params = {}) => {
      const { defaultName, title, filters, bytes, sourcePaths, allowUnverifiedDestination } = params;
      if (!bytes || typeof bytes.length !== 'number') {
        return { ok: false, canceled: false, error: 'No binary payload provided.' };
      }
      const res = await dialog.showSaveDialog({
        title: title || 'Save File',
        defaultPath: defaultName,
        filters: filters || [{ name: 'All Files', extensions: ['*'] }],
      });
      if (res.canceled || !res.filePath) return { ok: true, canceled: true };
      const guard = await checkSameSourcePaths({
        targetPath: res.filePath,
        sourcePaths: Array.isArray(sourcePaths) ? sourcePaths : [],
        allowUnverifiedDestination: Boolean(allowUnverifiedDestination),
      });
      if (guard.blocked) {
        return { ok: false, canceled: false, error: guard.reason, unverifiedDestination: Boolean(guard.unverified) };
      }
      try {
        fs.writeFileSync(res.filePath, Buffer.from(bytes));
        return { ok: true, canceled: false, filePath: res.filePath };
      } catch (err) {
        return { ok: false, canceled: false, error: err?.message || 'Failed to save file.' };
      }
    });

    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => {
    shutdownAllActiveScans();
  });

  app.on('window-all-closed', () => {
    shutdownAllActiveScans();
    if (process.platform !== 'darwin') app.quit();
  });
}

function resolveDeviceSectorSize(devicePath, sectorSizeHint = 0) {
  if (Number(sectorSizeHint) > 0) return normalizeSectorSize(sectorSizeHint);
  if (!devicePath) return 512;
  let fd;
  try {
    fd = fs.openSync(devicePath, 'r');
    return detectSectorSizeSync(fd);
  } catch {
    return 512;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function scheduleBackgroundCrcHydration(sender, scanId, entries, limitBytesHint = 0) {
  if (!sender || typeof sender.send !== 'function' || !scanId || !Array.isArray(entries)) return;
  const targets = entries.filter(
    (e) => e && e.needsHeaderSample && !e.mftResident && e.size > 0 && e.devicePath,
  );
  if (targets.length === 0) return;

  // Cancel any older background CRC queue so active workspace stays primary
  for (const [oldId, st] of activeCrcHydrations.entries()) {
    if (oldId !== scanId) st.cancelled = true;
  }
  const hydraState = { cancelled: false };
  activeCrcHydrations.set(scanId, hydraState);

  const maxQueue = targets.slice(0, 5000);
  const runAsync = async () => {
    const fdCache = new Map();
    const batchUpdates = [];
    const flush = () => {
      if (batchUpdates.length === 0 || hydraState.cancelled) return;
      try {
        if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) {
          hydraState.cancelled = true;
          return;
        }
        sender.send('win:drive-scan-crc-batch', { scanId, updates: batchUpdates.splice(0, batchUpdates.length) });
      } catch {
        hydraState.cancelled = true;
      }
    };

    try {
      for (let i = 0; i < maxQueue.length; i++) {
        if (hydraState.cancelled) break;
        const entry = maxQueue[i];
        const targetLen = Math.min(65536, entry.size || 65536);
        try {
          let buf = null;
          if (entry.tskInode) {
            const effSec = resolveDeviceSectorSize(entry.devicePath, entry.sectorSize);
            buf = await readTskInodeHead(entry.devicePath, entry.tskOffset || 0, entry.tskInode, targetLen, effSec);
          } else {
            let fh = fdCache.get(entry.devicePath);
            if (!fh) {
              fh = await fs.promises.open(entry.devicePath, 'r');
              fdCache.set(entry.devicePath, fh);
            }
            if (entry.sourceKind === 'folder' || entry.sourceKind === 'recycle-bin') {
              const tmp = Buffer.allocUnsafe(targetLen);
              const { bytesRead } = await fh.read(tmp, 0, targetLen, 0);
              buf = tmp.subarray(0, bytesRead);
            } else if (Array.isArray(entry.runs) && entry.runs.length > 0) {
              buf = await readDiskRunsBytesFromFhAsync(fh, entry.runs, targetLen, Number(entry.sectorSize) || 0);
            } else if (entry.offset >= 0 && (limitBytesHint === 0 || entry.offset < limitBytesHint)) {
              const rd = await readDiskBytesDetailedFromFhAsync(fh, entry.offset, targetLen, Number(entry.sectorSize) || 0);
              buf = rd.buffer;
            }
          }
          if (buf && buf.length > 0) {
            const crc = computeCrc32Cjs(buf, buf.length);
            const sample = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            entry.discoveryCrc32 = crc;
            entry.headerSample = sample;
            delete entry.needsHeaderSample;
            batchUpdates.push({ id: entry.id, discoveryCrc32: crc, headerSample: sample });
          }
        } catch {
          // leave entry pending/unverified on transient error
        }

        if (batchUpdates.length >= 24) flush();
        if ((i + 1) % 16 === 0) {
          await new Promise((r) => setTimeout(r, 15));
        }
      }
      flush();
    } finally {
      for (const fh of fdCache.values()) {
        try { await fh.close(); } catch { /* ignore */ }
      }
      if (activeCrcHydrations.get(scanId) === hydraState) {
        activeCrcHydrations.delete(scanId);
      }
    }
  };
  setTimeout(runAsync, 50);
}

async function scanLostPartitionsHandlerImpl({
  devicePath,
  totalBytes = 0,
  lostScanMode = 'adaptive',
  runMmlsFn = runMmlsPartitions,
  capabilities = getEngineCapabilitiesSync(),
} = {}) {
  if (typeof devicePath !== 'string' || !devicePath.trim()) {
    return { partitions: [], sectorSize: 512, limitBytes: 0, warnings: [] };
  }
  const fd = fs.openSync(devicePath, 'r');
  try {
    const statSize = getReadableFdSizeSafe(fd, 0);
    const limitBytes = totalBytes > 0 ? (statSize > 0 ? Math.min(totalBytes, statSize) : totalBytes) : statSize;
    const sectorSize = detectSectorSizeSync(fd);
    const effectiveLostMode = lostScanMode === 'full' ? 'full' : 'adaptive';
    const effectiveMaxScanBytes = effectiveLostMode === 'full' ? 256 * 1024 * 1024 * 1024 : limitBytes;
    const partitions = await scanLostPartitionsFromFdAsync(fd, limitBytes, sectorSize, effectiveMaxScanBytes, {
      lostScanMode: effectiveLostMode,
    });
    const warnings = [...(partitions.warnings || [])];
    const resolvedSec = partitions.sectorSize || sectorSize;

    if (capabilities?.mmls) {
      const mmlsParts = await runMmlsFn(devicePath, resolvedSec);
      const knownStarts = new Set(partitions.map((p) => p.startOffset));
      for (const mp of mmlsParts) {
        if (!knownStarts.has(mp.startByte)) {
          const lenBytes = Number(mp.lengthBytes) > 0
            ? Number(mp.lengthBytes)
            : Math.max(resolvedSec, (Number(mp.sectors) || 1) * resolvedSec);
          const sectors = Math.max(1, Math.floor(lenBytes / resolvedSec));
          const startLba = Math.floor(mp.startByte / resolvedSec);
          partitions.push({
            id: `lost-mmls-${startLba}`,
            name: mp.description || 'Volume',
            typeCode: '0x83',
            typeName: mp.description || 'Volume',
            bootable: false,
            startLba,
            endLba: startLba + sectors - 1,
            sectors,
            sectorSize: resolvedSec,
            startOffset: mp.startByte,
            sizeBytes: lenBytes,
            status: 'Deleted / Lost',
          });
        }
      }
    }
    partitions.sort((a, b) => a.startLba - b.startLba);
    return {
      partitions,
      sectorSize: resolvedSec,
      limitBytes,
      warnings,
    };
  } finally {
    fs.closeSync(fd);
  }
}

async function startDriveScanHandlerImpl(
  event,
  {
    scanId,
    devicePath,
    totalBytes = 0,
    blockSize = 512,
    resumeOffset = 0,
    scanMode = 'full',
    startPhase = 'quick',
    unallocatedOnly = false,
    includeExisting = true,
    lostScanMode = 'adaptive',
  } = {},
) {
  const sendEvent = (channel, payload) => {
    if (event && event.sender && typeof event.sender.send === 'function') {
      event.sender.send(channel, payload);
    }
  };

  const ctrlSab = typeof SharedArrayBuffer !== 'undefined' ? new SharedArrayBuffer(4) : null;
  const ctrl = ctrlSab ? new Int32Array(ctrlSab) : null;
  const state = { cancelled: false, paused: false, ctrl, workers: new Set(), terminateTimer: null };
  if (scanId) activeScans.set(scanId, state);

  const results = [];
  const seenOffsets = new Set();
  const allocatedBitmaps = [];
  const scanWarnings = [];
  let foundBytes = 0;

  const volumesOverlap = (a, b) => Math.max(a.volStart, b.volStart) < Math.min(a.volEnd, b.volEnd);

  const fd = fs.openSync(devicePath, 'r');
  let limitBytes = 0;
  let sectorSize = 512;
  let step = 512;
  let volumes = [];
  try {
    const statSize = getReadableFdSizeSafe(fd, 0);
    limitBytes = totalBytes > 0 ? totalBytes : statSize;
    sectorSize = detectSectorSizeSync(fd);
    step = Math.max(sectorSize, Math.floor(blockSize / sectorSize) * sectorSize);
    volumes = detectVolumesFromDisk(fd, limitBytes, sectorSize);
    const tableVolumes = volumes.slice();

    // Always discover unmapped lost partitions (even on deep-only or resumed scans) while isolating overlapping allocation maps (#1, #2)
    if (!state.cancelled) {
      const effectiveLostMode = lostScanMode === 'full' ? 'full' : 'adaptive';
      const effectiveLostMaxBytes = effectiveLostMode === 'full' ? 256 * 1024 * 1024 * 1024 : limitBytes;
      const lostPartitions = await scanLostPartitionsFromFdAsync(fd, limitBytes, sectorSize, effectiveLostMaxBytes, {
        lostScanMode: effectiveLostMode,
        scanState: state,
      });
      if (lostPartitions.warnings?.length) {
        for (const w of lostPartitions.warnings) {
          if (!scanWarnings.includes(w)) scanWarnings.push(w);
        }
      }
      const knownVolStarts = new Set(volumes.map((v) => v.volStart));
      for (const lp of lostPartitions) {
        if (knownVolStarts.has(lp.startOffset)) continue;
        const recoveredVol = inspectVolumeBootAtOffset(
          fd,
          limitBytes,
          sectorSize,
          lp.startOffset,
          lp.sizeBytes,
          lp.sectorSize || sectorSize,
        );
        if (recoveredVol) {
          const overlapsListed = tableVolumes.some((tv) => volumesOverlap(recoveredVol, tv));
          recoveredVol.isLostPartition = true;
          recoveredVol.overlapsListedVolume = overlapsListed;
          if (overlapsListed) {
            scanWarnings.push(
              `Lost ${recoveredVol.fsType.toUpperCase()} partition @ ${recoveredVol.volStart} overlaps an active partition; keeping its allocation map isolated to protect active volume metadata.`,
            );
          }
          knownVolStarts.add(lp.startOffset);
          volumes.push(recoveredVol);
        }
      }
    }

    const primaryBitmaps = [];
    const lostBitmaps = [];
    const pushVolumeBitmap = (vol, bmInfo) => {
      if (vol.overlapsListedVolume) return;
      if (vol.isLostPartition) lostBitmaps.push(bmInfo);
      else primaryBitmaps.push(bmInfo);
    };

    if (startPhase !== 'deep' && resumeOffset === 0 && !state.cancelled) {
      sendEvent('win:drive-scan-progress', {
        scanId,
        currentBytes: 0,
        totalBytes: limitBytes,
        percent: 2,
        foundCount: 0,
        foundBytes: 0,
        phase: 'quick',
      });

      const quickBatch = [];
      const ntfsParts = volumes.filter((v) => v.fsType === 'ntfs');
      if (ntfsParts.length > 0) {
        const ntfsQuick = await scanNtfsMftContiguousAsync(
          fd,
          devicePath,
          ntfsParts,
          limitBytes,
          includeExisting,
          DEFAULT_MAX_MFT_RECORDS,
          state,
          { skipHeaderSample: true, keepRecycleIStubHeaders: true },
        );
        if (ntfsQuick.warnings?.length) scanWarnings.push(...ntfsQuick.warnings);
        for (const part of ntfsParts) {
          const bm = ntfsQuick.bitmapByVol.get(part.volStart);
          if (bm && bm.length > 0) {
            pushVolumeBitmap(part, {
              volStart: part.volStart,
              volEnd: part.volEnd,
              clusterBytes: part.clusterBytes,
              bitmap: bm,
              hadReadError: Boolean(bm.hadReadError),
              sectorValidity: bm.sectorValidity,
            });
          }
        }
        for (const item of ntfsQuick.entries) {
          results.push(item);
          quickBatch.push(item);
          foundBytes += item.size;
          if (item.offset > 0) seenOffsets.add(item.offset);
        }
      }

      for (const vol of volumes) {
        if (state.cancelled) break;
        while (state.paused && !state.cancelled) {
          await new Promise((r) => setTimeout(r, 80));
        }
        if (state.cancelled) break;

        const fsList =
          vol.fsType === 'fat32'
            ? await scanFat32VolumeFromFdAsync(fd, devicePath, vol, limitBytes, includeExisting, 25000, { skipHeaderSample: true, scanState: state })
            : vol.fsType === 'exfat'
              ? await scanExfatVolumeFromFdAsync(fd, devicePath, vol, limitBytes, includeExisting, 25000, { skipHeaderSample: true, scanState: state })
              : [];
        if (fsList.warnings?.length) scanWarnings.push(...fsList.warnings);
        if (vol.fsType === 'exfat' && fsList.bitmap && fsList.bitmap.length > 0) {
          pushVolumeBitmap(vol, {
            volStart: fsList.heapStart || vol.heapOffset,
            volEnd: vol.volEnd,
            clusterBytes: vol.clusterBytes,
            bitmap: fsList.bitmap,
            hadReadError: Boolean(fsList.bitmap.hadReadError),
            sectorValidity: fsList.bitmap.sectorValidity,
          });
        } else if (vol.fsType === 'fat32' && fsList.bitmap && fsList.bitmap.length > 0) {
          pushVolumeBitmap(vol, {
            volStart: fsList.dataStart,
            volEnd: vol.volEnd,
            clusterBytes: vol.clusterBytes,
            bitmap: fsList.bitmap,
            hadReadError: Boolean(fsList.bitmap.hadReadError),
            sectorValidity: fsList.bitmap.sectorValidity,
          });
        }
        for (const item of fsList) {
          if (vol.isLostPartition) {
            item.isLostPartition = true;
            item.partitionName = vol.overlapsListedVolume
              ? `Overlapping Lost Partition (${vol.fsType.toUpperCase()})`
              : `Lost Partition (${vol.fsType.toUpperCase()})`;
          }
          results.push(item);
          quickBatch.push(item);
          foundBytes += item.size;
          if (item.offset > 0) seenOffsets.add(item.offset);
        }
      }

      if (!state.cancelled && getEngineCapabilitiesSync().sleuthkit) {
        const tskSeenKeys = new Set(
          results.map((r) => {
            const partStart = volumes.find((v) => r.offset >= v.volStart && r.offset < v.volEnd)?.volStart ?? 0;
            return `${partStart}:${String(r.originalPath || '').toLowerCase()}:${r.size}`;
          }),
        );
        const mmlsParts = await runMmlsPartitions(devicePath, sectorSize);
        const knownStarts = new Set(volumes.map((v) => v.volStart));
        const bitlockerStarts = new Set(volumes.filter((v) => v.fsType === 'bitlocker').map((v) => v.volStart));
        const targetOffsets = [];

        for (const mp of mmlsParts) {
          if (bitlockerStarts.has(mp.startByte)) continue;
          if (/bitlocker|reserved|partition table|gpt header|unallocated/i.test(mp.description || '')) continue;
          if (!knownStarts.has(mp.startByte) || results.length === 0) {
            targetOffsets.push({ startByte: mp.startByte, label: mp.description || 'Volume' });
          }
        }
        if (mmlsParts.length === 0 && results.length === 0) {
          targetOffsets.push({ startByte: 0, label: 'Auto' });
        }

        if (targetOffsets.length > 24) {
          scanWarnings.push(`Sleuth Kit scanned first 24 of ${targetOffsets.length} partitions.`);
        }

        for (const target of targetOffsets.slice(0, 24)) {
          if (state.cancelled) break;
          const tskRows = await runTskFlsScan(
            devicePath,
            target.startByte,
            target.label,
            includeExisting,
            25000,
            sectorSize,
          );
          if (tskRows.warnings?.length) {
            for (const w of tskRows.warnings) {
              if (results.length > 0 && tskRows.length === 0 && /cannot determine file system type/i.test(w)) {
                continue;
              }
              scanWarnings.push(w);
            }
          }
          for (const row of tskRows) {
            const key = `${target.startByte}:${String(row.originalPath || '').toLowerCase()}:${row.size}`;
            if (tskSeenKeys.has(key)) continue;
            tskSeenKeys.add(key);
            const mapped = {
              id: row.id,
              filename: row.filename,
              originalPath: row.originalPath,
              extensionHint: row.extension,
              size: row.size,
              calculatedSize: row.size,
              modifiedAt: row.modifiedAtMs,
              sourceKind: 'ntfs-mft',
              isDeleted: row.isDeleted,
              scanPhase: 'quick',
              offset: row.offset,
              sector: Math.floor((row.offset || 0) / sectorSize),
              sectorSize,
              devicePath,
              tskInode: row.tskInode,
              tskOffset: row.tskOffset,
              partitionName: row.partitionName,
              details: row.details,
              needsHeaderSample: row.size > 0 ? true : undefined,
              discoveryCrc32: undefined,
              headerSample: new Uint8Array(0),
            };
            results.push(mapped);
            quickBatch.push(mapped);
            foundBytes += mapped.size;
          }
        }
      }

      if (quickBatch.length > 0) {
        for (let i = 0; i < quickBatch.length; i += 2000) {
          if (state.cancelled) break;
          sendEvent('win:drive-scan-batch', {
            scanId,
            entries: quickBatch.slice(i, i + 2000),
          });
          if (i + 2000 < quickBatch.length) {
            await new Promise((r) => setImmediate(r));
          }
        }
      }
    } else if (unallocatedOnly && !state.cancelled) {
      // Load NTFS + exFAT + FAT32 allocation bitmaps (never letting overlapping lost partitions override active ones)
      const nonOverlappingVols = volumes.filter((v) => !v.overlapsListedVolume);
      const ntfsParts = nonOverlappingVols.filter((v) => v.fsType === 'ntfs');
      if (ntfsParts.length > 0) {
        const bmRes = loadNtfsBitmapsOnly(fd, ntfsParts, limitBytes);
        if (bmRes.warnings?.length) scanWarnings.push(...bmRes.warnings);
        for (const part of ntfsParts) {
          const bm = bmRes.bitmapByVol.get(part.volStart);
          if (bm && bm.length > 0) {
            pushVolumeBitmap(part, {
              volStart: part.volStart,
              volEnd: part.volEnd,
              clusterBytes: part.clusterBytes,
              bitmap: bm,
              hadReadError: Boolean(bm.hadReadError),
              sectorValidity: bm.sectorValidity,
            });
          }
        }
      }
      const exfatParts = nonOverlappingVols.filter((v) => v.fsType === 'exfat');
      if (exfatParts.length > 0) {
        const exBm = readExfatBitmapOnly(fd, exfatParts, limitBytes, sectorSize);
        if (exBm.warnings?.length) scanWarnings.push(...exBm.warnings);
        for (let i = 0; i < exBm.bitmaps.length; i++) {
          const srcPart = exfatParts.find((p) => exBm.bitmaps[i].volEnd === p.volEnd) || exfatParts[0];
          pushVolumeBitmap(srcPart, exBm.bitmaps[i]);
        }
      }
      const fat32Parts = nonOverlappingVols.filter((v) => v.fsType === 'fat32');
      if (fat32Parts.length > 0) {
        const fatBm = readFat32BitmapOnly(fd, fat32Parts, limitBytes, sectorSize);
        if (fatBm.warnings?.length) scanWarnings.push(...fatBm.warnings);
        for (let i = 0; i < fatBm.bitmaps.length; i++) {
          const srcPart = fat32Parts.find((p) => fatBm.bitmaps[i].volEnd === p.volEnd) || fat32Parts[0];
          pushVolumeBitmap(srcPart, fatBm.bitmaps[i]);
        }
      }
    }
    allocatedBitmaps.push(...primaryBitmaps, ...lostBitmaps);
  } finally {
    fs.closeSync(fd);
  }

  if (scanMode === 'quick' || state.cancelled) {
    sendEvent('win:drive-scan-progress', {
      scanId,
      currentBytes: limitBytes,
      totalBytes: limitBytes,
      percent: state.cancelled ? Math.min(99, 2) : 100,
      foundCount: results.length,
      foundBytes,
      phase: 'quick',
      incomplete: Boolean(state.cancelled),
      warnings: scanWarnings,
    });
    if (!state.cancelled && event?.sender && typeof event.sender.send === 'function') {
      scheduleBackgroundCrcHydration(event.sender, scanId, results, limitBytes);
    }
    if (scanId) activeScans.delete(scanId);
    return {
      entries: results,
      warnings: scanWarnings,
      incomplete: Boolean(state.cancelled),
      skippedSectors: 0,
      skippedBytes: 0,
    };
  }

  if (unallocatedOnly && allocatedBitmaps.length === 0) {
    scanWarnings.push('No readable allocation bitmap found for this target; scanning sectors conservatively without skipping unverified clusters.');
  }

  // Stage 2: Parallel Deep Sector Carving
  const cursorStart = Math.max(0, Math.floor(resumeOffset / sectorSize) * sectorSize);
  const remainingBytes = Math.max(0, limitBytes - cursorStart);
  const workerCount =
    remainingBytes >= 4 * 1024 * 1024
      ? Math.min(4, Math.max(1, os.cpus().length - 1))
      : 1;
  const sliceBytes = Math.ceil(remainingBytes / workerCount / sectorSize) * sectorSize;

  let totalBytesRead = cursorStart;
  let latestName;
  const workerErrors = [];
  let skippedSectors = 0;
  let skippedBytes = 0;
  let unverifiedWorkerCoverage = false;
  let workerEarlyEof = false;
  let lastWorkerProgressEmitMs = 0;

  await new Promise((resolveAll) => {
    let finished = 0;
    if (remainingBytes < sectorSize) {
      resolveAll();
      return;
    }
    for (let w = 0; w < workerCount; w++) {
      const rStart = cursorStart + w * sliceBytes;
      const rEnd = w === workerCount - 1 ? limitBytes : Math.min(limitBytes, rStart + sliceBytes);
      if (rStart >= rEnd) {
        finished++;
        if (finished >= workerCount) resolveAll();
        continue;
      }

      const worker = new Worker(path.join(__dirname, 'scannerWorker.cjs'), {
        workerData: {
          devicePath,
          rangeStart: rStart,
          rangeEnd: rEnd,
          totalLimitBytes: limitBytes,
          step,
          sectorSize,
          workerIndex: w,
          ctrlBuffer: ctrlSab,
          unallocatedOnly: Boolean(unallocatedOnly),
          allocatedBitmaps,
        },
      });
      state.workers.add(worker);

      let settled = false;
      const settleOnce = () => {
        if (settled) return;
        settled = true;
        finished++;
        if (finished >= workerCount) resolveAll();
      };

      worker.on('message', (msg) => {
        if (!msg) return;
        if (msg.type === 'batch' && Array.isArray(msg.entries)) {
          const fresh = [];
          for (const entry of msg.entries) {
            if (seenOffsets.has(entry.offset)) continue;
            seenOffsets.add(entry.offset);
            results.push(entry);
            fresh.push(entry);
            foundBytes += entry.size;
          }
          if (fresh.length > 0) {
            sendEvent('win:drive-scan-batch', { scanId, entries: fresh });
          }
        } else if (msg.type === 'progress') {
          totalBytesRead = Math.min(limitBytes, totalBytesRead + (msg.deltaBytes || 0));
          if (msg.latestName) latestName = msg.latestName;
          const nowMs = Date.now();
          if (nowMs - lastWorkerProgressEmitMs >= 100 || totalBytesRead >= limitBytes) {
            lastWorkerProgressEmitMs = nowMs;
            sendEvent('win:drive-scan-progress', {
              scanId,
              currentBytes: totalBytesRead,
              totalBytes: limitBytes,
              percent: Math.min(99, Math.round((totalBytesRead / Math.max(1, limitBytes)) * 100)),
              foundCount: results.length,
              foundBytes,
              latestName,
              phase: 'deep',
              skippedSectors,
              skippedBytes,
            });
          }
        } else if (msg.type === 'bad-sectors') {
          skippedSectors += Number(msg.skippedSectors || 0);
          skippedBytes += Number(msg.skippedBytes || 0);
        } else if (msg.type === 'error') {
          workerErrors.push(msg.error || msg.message || `Worker ${w} failed during sector carving.`);
        } else if (msg.type === 'done') {
          if (msg.unverifiedCoverage) unverifiedWorkerCoverage = true;
          if (msg.earlyEof) workerEarlyEof = true;
        }
      });

      worker.on('error', (err) => {
        workerErrors.push(err?.message || `Worker ${w} crashed.`);
        settleOnce();
      });
      worker.on('exit', (code) => {
        state.workers.delete(worker);
        if (code !== 0 && !state.cancelled) {
          workerErrors.push(`Scanner worker ${w} exited with code ${code}.`);
        }
        settleOnce();
      });
    }
  });

  if (skippedSectors > 0) {
    scanWarnings.push(
      `Skipped ${skippedSectors} unreadable sector(s) (${Math.round(skippedBytes / 1024)} KiB zero-filled in reads) during deep scan.`,
    );
  }
  const shortCoverage = remainingBytes >= sectorSize && !state.cancelled && totalBytesRead < limitBytes;
  if ((workerEarlyEof || shortCoverage) && workerErrors.length === 0) {
    scanWarnings.push(
      `Deep scan ended early at ${totalBytesRead.toLocaleString()} of ${limitBytes.toLocaleString()} expected bytes (unexpected EOF).`,
    );
  }
  if (workerErrors.length > 0) {
    scanWarnings.push(...workerErrors);
  }
  const hasMissingFsBitmap =
    unallocatedOnly &&
    volumes.some(
      (v) =>
        !v.overlapsListedVolume &&
        v.fsType !== 'bitlocker' &&
        !allocatedBitmaps.some((bm) => bm.volStart >= v.volStart && bm.volStart < v.volEnd),
    );
  if (unverifiedWorkerCoverage || hasMissingFsBitmap || (unallocatedOnly && allocatedBitmaps.some((b) => b.hadReadError))) {
    scanWarnings.push('Unallocated filter ran without full cluster-bitmap verification on part of the disk.');
  }

  // Stage 2B: Non-contiguous / interleaved video frame reassembly across unallocated clusters
  // Preserves intact originals and emits stitched candidates separately (#2)
  if (!state.cancelled && results.length > 0) {
    const stitched = await stitchFragmentedVideosFromFdAsyncCjs(
      devicePath,
      results,
      limitBytes,
      Math.max(step, 4096),
      state,
    );
    if (stitched?.warning && !scanWarnings.includes(stitched.warning)) {
      scanWarnings.push(stitched.warning);
    }
    if (stitched.length > 0) {
      const existingResultIds = new Set(results.map((r) => r.id));
      const freshStitched = [];
      for (const sItem of stitched) {
        if (existingResultIds.has(sItem.id)) continue;
        existingResultIds.add(sItem.id);
        results.push(sItem);
        freshStitched.push(sItem);
      }
      if (freshStitched.length > 0) {
        foundBytes = results.reduce((s, r) => s + (r.size || 0), 0);
        sendEvent('win:drive-scan-batch', { scanId, entries: freshStitched });
      }
    }
  }

  const incomplete = Boolean(state.cancelled || workerErrors.length > 0 || workerEarlyEof || shortCoverage);
  const finalPercent = incomplete
    ? Math.min(99, Math.round((totalBytesRead / Math.max(1, limitBytes)) * 100))
    : 100;

  sendEvent('win:drive-scan-progress', {
    scanId,
    currentBytes: incomplete ? totalBytesRead : limitBytes,
    totalBytes: limitBytes,
    percent: finalPercent,
    foundCount: results.length,
    foundBytes,
    phase: 'deep',
    incomplete,
    skippedSectors,
    skippedBytes,
    warnings: scanWarnings,
  });

  if (!state.cancelled && event?.sender && typeof event.sender.send === 'function') {
    scheduleBackgroundCrcHydration(event.sender, scanId, results, limitBytes);
  }
  if (scanId) activeScans.delete(scanId);
  return {
    entries: results,
    warnings: scanWarnings,
    incomplete,
    skippedSectors,
    skippedBytes,
  };
}

async function applyStructuralRepairOnPartialFile({
  partialPath,
  destDir,
  correctedName,
  effectiveExt,
  backupUntouchedBeforeRepair,
  opToken,
}) {
  let didRepair = false;
  let pendingOrigBackup = null;
  const tok = opToken || crypto.randomBytes(4).toString('hex');
  if (effectiveExt === 'jpg' || effectiveExt === 'jpeg') {
    if (fs.statSync(partialPath).size <= 64 * 1024 * 1024) {
      const jRes = repairJpegBufferCjs(fs.readFileSync(partialPath));
      if (jRes && jRes.data) {
        pendingOrigBackup = backupUntouchedBeforeRepair(partialPath, destDir, correctedName);
        fs.writeFileSync(partialPath, jRes.data);
        didRepair = true;
      }
    }
  } else if (effectiveExt === 'png' && fs.statSync(partialPath).size <= 64 * 1024 * 1024) {
    const pRes = repairPngBufferCjs(fs.readFileSync(partialPath));
    if (pRes && pRes.data) {
      pendingOrigBackup = backupUntouchedBeforeRepair(partialPath, destDir, correctedName);
      fs.writeFileSync(partialPath, pRes.data);
      didRepair = true;
    }
  } else if (['mp4', 'mov', 'm4v', '3gp', 'mkv', 'avi'].includes(effectiveExt)) {
    if (['mp4', 'mov', 'm4v', '3gp'].includes(effectiveExt)) {
      const streamTmp = `${partialPath}.${tok}.moov.${effectiveExt}`;
      const sRes = repairMp4StreamingFileCjs(partialPath, streamTmp);
      if (sRes && sRes.ok && fs.existsSync(streamTmp)) {
        pendingOrigBackup = backupUntouchedBeforeRepair(partialPath, destDir, correctedName);
        try { fs.unlinkSync(partialPath); } catch { /* ignore */ }
        fs.renameSync(streamTmp, partialPath);
        didRepair = true;
      } else if (fs.existsSync(streamTmp)) {
        try { fs.unlinkSync(streamTmp); } catch { /* ignore */ }
      }
    } else if (effectiveExt === 'avi' && fs.statSync(partialPath).size <= 192 * 1024 * 1024) {
      const aRes = repairAviBufferCjs(fs.readFileSync(partialPath));
      if (aRes && aRes.data) {
        pendingOrigBackup = backupUntouchedBeforeRepair(partialPath, destDir, correctedName);
        fs.writeFileSync(partialPath, aRes.data);
        didRepair = true;
      }
    }
    if (!didRepair && getEngineCapabilitiesSync().ffmpeg) {
      const remuxTmp = `${partialPath}.${tok}.remux.${effectiveExt}`;
      const ffRes = await ffmpegRepairVideoFile(partialPath, remuxTmp, {
        extension: effectiveExt,
        allowTranscode: true,
      });
      if (ffRes && ffRes.ok && fs.existsSync(remuxTmp)) {
        pendingOrigBackup = backupUntouchedBeforeRepair(partialPath, destDir, correctedName);
        try { fs.unlinkSync(partialPath); } catch { /* ignore */ }
        fs.renameSync(remuxTmp, partialPath);
        didRepair = true;
      } else if (fs.existsSync(remuxTmp)) {
        try { fs.unlinkSync(remuxTmp); } catch { /* ignore */ }
      }
    }
  } else if (
    NON_MEDIA_REPAIR_EXTS_CJS.has(effectiveExt) &&
    fs.statSync(partialPath).size <= 128 * 1024 * 1024
  ) {
    const docRes = repairNonMediaBufferCjs(effectiveExt, fs.readFileSync(partialPath));
    if (docRes && docRes.data) {
      pendingOrigBackup = backupUntouchedBeforeRepair(partialPath, destDir, correctedName);
      fs.writeFileSync(partialPath, docRes.data);
      didRepair = true;
    }
  }
  return { didRepair, pendingOrigBackup };
}

function copyFileToUniqueExclusiveSync(srcPath, dir, rawFilename) {
  const ext = path.extname(rawFilename);
  const stem = ext ? rawFilename.slice(0, -ext.length) : rawFilename;
  for (let idx = 1; idx <= 10000; idx++) {
    const candidateName = idx === 1 ? rawFilename : `${stem}_${idx}${ext}`;
    const candidatePath = path.join(dir, candidateName);
    let reservedFd;
    try {
      reservedFd = fs.openSync(candidatePath, 'wx');
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }
    try {
      const inFd = fs.openSync(srcPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(1024 * 1024);
        let pos = 0;
        for (;;) {
          const n = fs.readSync(inFd, buf, 0, buf.length, pos);
          if (n <= 0) break;
          fs.writeSync(reservedFd, buf, 0, n);
          pos += n;
        }
      } finally {
        fs.closeSync(inFd);
      }
    } finally {
      fs.closeSync(reservedFd);
    }
    return candidatePath;
  }
  throw new Error(`Could not allocate unique destination filename for "${rawFilename}".`);
}

function commitStageNoReplaceSync(stagePath, dir, rawFilename) {
  const ext = path.extname(rawFilename);
  const stem = ext ? rawFilename.slice(0, -ext.length) : rawFilename;
  for (let idx = 1; idx <= 10000; idx++) {
    const candidateName = idx === 1 ? rawFilename : `${stem}_${idx}${ext}`;
    const candidatePath = path.join(dir, candidateName);
    if (fs.existsSync(candidatePath)) continue;
    try {
      fs.linkSync(stagePath, candidatePath);
      try { fs.unlinkSync(stagePath); } catch { /* ignore */ }
      return candidatePath;
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      if (err && ['EXDEV', 'EPERM', 'ENOTSUP', 'EINVAL', 'ENOSYS', 'ERR_FS_EISDIR'].includes(err.code)) {
        const committed = copyFileToUniqueExclusiveSync(stagePath, dir, rawFilename);
        try { fs.unlinkSync(stagePath); } catch { /* ignore */ }
        return committed;
      }
      throw err;
    }
  }
  throw new Error(`Could not allocate unique destination filename for "${rawFilename}".`);
}

function writeTextFileUniqueExclusiveSync(dir, rawFilename, content) {
  const ext = path.extname(rawFilename);
  const stem = ext ? rawFilename.slice(0, -ext.length) : rawFilename;
  for (let idx = 1; idx <= 10000; idx++) {
    const candidateName = idx === 1 ? rawFilename : `${stem}_${idx}${ext}`;
    const candidatePath = path.join(dir, candidateName);
    try {
      fs.writeFileSync(candidatePath, content, { encoding: 'utf8', flag: 'wx' });
      return candidatePath;
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }
  }
  return undefined;
}

async function recoverFilesImpl({
  targetRoot,
  items,
  keepOriginalOnRepair = true,
  sourcePaths = [],
  allowUnverifiedDestination = false,
  resolveBackingDriveFn = resolveBackingPhysicalDrive,
}) {
  const effectiveSourcePaths = Array.from(
    new Set([
      ...(Array.isArray(sourcePaths) ? sourcePaths : []),
      ...items.map((i) => i?.devicePath).filter(Boolean),
    ]),
  );

  if (effectiveSourcePaths.length > 0) {
    const rootGuard = await checkSameSourcePaths({
      targetPath: targetRoot,
      sourcePaths: effectiveSourcePaths,
      allowUnverifiedDestination: Boolean(allowUnverifiedDestination),
      resolveBackingDriveFn,
    });
    if (rootGuard.blocked) {
      return {
        canceled: false,
        savedCount: 0,
        verifiedCount: 0,
        partialCount: 0,
        destinationDir: targetRoot,
        repairedCount: 0,
        unverifiedDestination: Boolean(rootGuard.unverified),
        error: rootGuard.reason,
      };
    }
  }

  const totalRequested = items.reduce((s, i) => s + (i.size || 0), 0);
  if (typeof fs.statfsSync === 'function') {
    try {
      const stats = fs.statfsSync(targetRoot);
      const freeBytes = Number(stats.bavail) * Number(stats.bsize);
      if (freeBytes > 0 && freeBytes < totalRequested) {
        return {
          canceled: false,
          savedCount: 0,
          verifiedCount: 0,
          partialCount: 0,
          destinationDir: targetRoot,
          repairedCount: 0,
          error: `Insufficient free space on destination drive (${Math.round(freeBytes / (1024 * 1024))} MiB free).`,
        };
      }
    } catch {
      // ignore if statfs unsupported on virtual target
    }
  }

  const copyBuf = Buffer.allocUnsafe(4 * 1024 * 1024);
  const zeroBuf = Buffer.alloc(1024 * 1024);
  const opToken = `${process.pid}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  let stageSeq = 0;
  let savedCount = 0;
  let verifiedCount = 0;
  let partialCount = 0;
  let repairedCount = 0;
  let originalKeptCount = 0;
  let estimatedSizeCount = 0;
  const failures = [];
  const reportLines = [];
  const createdDirs = new Set();
  const resolvedRoot = path.resolve(targetRoot);
  if (!fs.existsSync(resolvedRoot)) {
    fs.mkdirSync(resolvedRoot, { recursive: true });
    createdDirs.add(resolvedRoot);
  }
  const rootRealPath = realpathNativeSafe(resolvedRoot);
  const verifiedSubdirs = new Map();

  const normalizeComparePath = (p) =>
    process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  const rootRealCmp = normalizeComparePath(rootRealPath);

  const ensureSafeDestDir = async (destDir) => {
    if (verifiedSubdirs.has(destDir)) {
      return verifiedSubdirs.get(destDir);
    }
    const rel = path.relative(resolvedRoot, destDir);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      const errRes = { ok: false, reason: 'Blocked invalid destination folder path.' };
      verifiedSubdirs.set(destDir, errRes);
      return errRes;
    }
    const segs = rel ? rel.split(path.sep).filter(Boolean) : [];
    let cur = resolvedRoot;
    try {
      const rootStat = fs.lstatSync(resolvedRoot);
      if (rootStat.isSymbolicLink()) {
        const errRes = { ok: false, reason: 'Blocked symbolic link or junction at destination root.' };
        verifiedSubdirs.set(destDir, errRes);
        return errRes;
      }
      for (const seg of segs) {
        cur = path.join(cur, seg);
        let st = null;
        try {
          st = fs.lstatSync(cur);
        } catch {
          st = null;
        }
        if (st) {
          if (st.isSymbolicLink()) {
            const errRes = { ok: false, reason: `Blocked symbolic link or junction in destination folder "${cur}".` };
            verifiedSubdirs.set(destDir, errRes);
            return errRes;
          }
          if (!st.isDirectory()) {
            const errRes = { ok: false, reason: `Destination folder component "${cur}" is an existing non-directory.` };
            verifiedSubdirs.set(destDir, errRes);
            return errRes;
          }
          const segRealCmp = normalizeComparePath(realpathNativeSafe(cur));
          if (segRealCmp !== rootRealCmp && !segRealCmp.startsWith(withTrailingSep(rootRealCmp, path.sep))) {
            const errRes = { ok: false, reason: `Blocked destination subfolder "${cur}" escaping root directory.` };
            verifiedSubdirs.set(destDir, errRes);
            return errRes;
          }
        } else {
          fs.mkdirSync(cur);
          createdDirs.add(cur);
        }
      }
      if (effectiveSourcePaths.length > 0 && segs.length > 0) {
        const dirGuard = await checkSameSourcePaths({
          targetPath: destDir,
          sourcePaths: effectiveSourcePaths,
          allowUnverifiedDestination: Boolean(allowUnverifiedDestination),
          resolveBackingDriveFn,
        });
        if (dirGuard.blocked) {
          const errRes = { ok: false, reason: dirGuard.reason };
          verifiedSubdirs.set(destDir, errRes);
          return errRes;
        }
      }
      const okRes = { ok: true };
      verifiedSubdirs.set(destDir, okRes);
      return okRes;
    } catch (err) {
      const errRes = { ok: false, reason: err?.message || 'Failed to prepare verified destination folder.' };
      verifiedSubdirs.set(destDir, errRes);
      return errRes;
    }
  };

  const reserveExclusiveStage = (dir) => {
    for (let attempt = 0; attempt < 32; attempt++) {
      stageSeq += 1;
      const stagePath = path.join(dir, `.td_stage_${opToken}_${stageSeq}.tmp`);
      try {
        const fd = fs.openSync(stagePath, 'wx');
        return { stagePath, fd };
      } catch (err) {
        if (err && err.code === 'EEXIST') continue;
        throw err;
      }
    }
    throw new Error('Could not create exclusive staging file.');
  };

  const reserveExclusiveStagePathOnly = (dir) => {
    for (let attempt = 0; attempt < 32; attempt++) {
      stageSeq += 1;
      const stagePath = path.join(dir, `.td_stage_${opToken}_${stageSeq}.tmp`);
      if (!fs.existsSync(stagePath)) return stagePath;
    }
    throw new Error('Could not allocate exclusive staging path.');
  };

  const applyValidMtime = (targetPath, modifiedAtMs) => {
    if (typeof modifiedAtMs === 'number' && Number.isFinite(modifiedAtMs) && modifiedAtMs > 0) {
      const dt = new Date(modifiedAtMs);
      try {
        fs.utimesSync(targetPath, dt, dt);
      } catch {
        // ignore timestamp error
      }
    }
  };

  const backupUntouchedBeforeRepair = (stagePath, destDir, correctedName) => {
    if (!keepOriginalOnRepair || !fs.existsSync(stagePath)) return null;
    const ext = path.extname(correctedName);
    const stem = ext ? correctedName.slice(0, -ext.length) : correctedName;
    return copyFileToUniqueExclusiveSync(stagePath, destDir, `${stem}_original${ext}`);
  };

  for (const item of items) {
    const folderSegs = String(item.folder || 'Recovered')
      .split(/[\\/]/)
      .map((seg) => seg.trim())
      .filter((seg) => seg && seg !== '.' && seg !== '..')
      .map(sanitizeWinFilename);
    const safeFolder = folderSegs.length > 0 ? folderSegs.join(path.sep) : 'Recovered';
    const destDir = path.resolve(resolvedRoot, safeFolder);
    if (destDir !== resolvedRoot && !destDir.startsWith(withTrailingSep(resolvedRoot, path.sep))) {
      failures.push({ filename: item.filename, reason: 'Blocked invalid destination folder path.' });
      continue;
    }
    const dirCheck = await ensureSafeDestDir(destDir);
    if (!dirCheck.ok) {
      failures.push({ filename: item.filename, reason: dirCheck.reason });
      continue;
    }

    const rawCleanName = sanitizeWinFilename(item.filename);
    let correctedName = resolvePreferredFilenameCjs(rawCleanName, item.extension);
    const lexicalCandidate = path.join(destDir, correctedName);
    if (!path.resolve(lexicalCandidate).startsWith(withTrailingSep(destDir, path.sep))) {
      failures.push({ filename: item.filename, reason: 'Blocked invalid destination filename.' });
      continue;
    }

    if (collidesWithSourcePath(lexicalCandidate, item.devicePath)) {
      failures.push({ filename: item.filename, reason: 'Skipped to prevent overwriting active source file.' });
      continue;
    }

    if (item.sourceKind === 'memory' && item.memoryBytes) {
      let pendingOrigBackup = null;
      let stagePath = null;
      let stageFd;
      let committed = false;
      try {
        const memBuf = Buffer.from(item.memoryBytes);
        const expectedMemSize = Number.isFinite(Number(item.size)) ? Math.max(0, Math.floor(Number(item.size))) : 0;
        if (memBuf.length === 0) {
          failures.push({ filename: item.filename, reason: 'Empty memory payload (0 bytes).' });
          reportLines.push(`FAIL_SHORT\t0\tEXPECTED:${expectedMemSize}\t${correctedName}\t-`);
          continue;
        }
        if (expectedMemSize > 0 && memBuf.length < expectedMemSize) {
          failures.push({
            filename: correctedName,
            reason: `Short memory payload (${memBuf.length} of ${expectedMemSize} expected bytes).`,
          });
          reportLines.push(`FAIL_SHORT\t${memBuf.length}\tEXPECTED:${expectedMemSize}\t${correctedName}\t-`);
          continue;
        }
        const magicExt = detectMagicExtFromHeadCjs(memBuf);
        if (magicExt) {
          correctedName = resolvePreferredFilenameCjs(correctedName, magicExt);
        }
        let crcStatus = 'SIZE_OK_NO_CRC';
        if (item.discoveryCrc32 !== undefined && item.discoveryCrc32 !== null) {
          const liveCrc = computeCrc32Cjs(memBuf, 65536);
          if (liveCrc !== item.discoveryCrc32) {
            failures.push({
              filename: correctedName,
              reason: `Discovery 64 KiB header CRC-32 mismatch (expected ${item.discoveryCrc32.toString(16).padStart(8, '0')}, got ${liveCrc.toString(16).padStart(8, '0')}).`,
            });
            reportLines.push(`FAIL_CRC\t${memBuf.length}\tMISMATCH\t${correctedName}\t-`);
            continue;
          }
          verifiedCount++;
          crcStatus = `HEAD64K_CRC_MATCH:${liveCrc.toString(16).padStart(8, '0')}`;
        }
        const staged = reserveExclusiveStage(destDir);
        stagePath = staged.stagePath;
        stageFd = staged.fd;
        fs.writeSync(stageFd, memBuf, 0, memBuf.length);
        fs.closeSync(stageFd);
        stageFd = undefined;

        let didRepair = false;
        if (item.repairIfTruncated) {
          const effectiveExt =
            path.extname(correctedName).replace(/^\./, '').toLowerCase() || String(item.extension || '').toLowerCase();
          const repRes = await applyStructuralRepairOnPartialFile({
            partialPath: stagePath,
            destDir,
            correctedName,
            effectiveExt,
            backupUntouchedBeforeRepair,
            opToken,
          });
          didRepair = repRes.didRepair;
          pendingOrigBackup = repRes.pendingOrigBackup;
          if (didRepair) {
            repairedCount++;
            if (pendingOrigBackup) {
              applyValidMtime(pendingOrigBackup, item.modifiedAtMs);
              originalKeptCount++;
            }
          }
        }
        if (collidesWithSourcePath(path.join(destDir, correctedName), item.devicePath)) {
          failures.push({ filename: correctedName, reason: 'Skipped to prevent overwriting active source file.' });
          continue;
        }
        applyValidMtime(stagePath, item.modifiedAtMs);
        const destPath = commitStageNoReplaceSync(stagePath, destDir, correctedName);
        committed = true;
        applyValidMtime(destPath, item.modifiedAtMs);
        savedCount++;
        const finalSize = fs.statSync(destPath).size;
        if (item.sizeEstimated) estimatedSizeCount++;
        const rowStatus = item.sizeEstimated ? 'OK_ESTIMATED_SIZE' : 'OK';
        const rawFlags = [
          didRepair ? 'REPAIRED_FROM_VERIFIED_SRC' : null,
          item.sizeEstimated ? 'ESTIMATED_CARVE_SIZE' : null,
          item.ntfsEncrypted ? 'RAW_EFS_ENCRYPTED' : null,
          item.ntfsCompressed ? 'RAW_NTFS_COMPRESSED' : null,
        ]
          .filter(Boolean)
          .join(';');
        reportLines.push(`${rowStatus}\t${finalSize}\t${crcStatus}${rawFlags ? `;${rawFlags}` : ''}\t${path.basename(destPath)}\t${destPath}`);
      } catch (err) {
        if (pendingOrigBackup) {
          try { if (fs.existsSync(pendingOrigBackup)) fs.unlinkSync(pendingOrigBackup); } catch { /* ignore */ }
        }
        failures.push({ filename: item.filename, reason: err?.message || 'Memory write failed' });
      } finally {
        if (stageFd !== undefined) {
          try { fs.closeSync(stageFd); } catch { /* ignore */ }
        }
        if (!committed && stagePath) {
          try { if (fs.existsSync(stagePath)) fs.unlinkSync(stagePath); } catch { /* ignore */ }
        }
      }
      continue;
    }

    if (!item.devicePath) {
      failures.push({ filename: item.filename, reason: 'Missing source device path.' });
      continue;
    }

    if (item.sourceKind === 'native-tsk' && item.tskInode) {
      let stagePath = null;
      let committed = false;
      try {
        stagePath = reserveExclusiveStagePathOnly(destDir);
        const expectedSize = Number.isFinite(Number(item.size)) ? Math.max(0, Math.floor(Number(item.size))) : 0;
        const effSec = resolveDeviceSectorSize(item.devicePath, item.sectorSize);
        const tskRes = await extractTskInodeToFile(
          item.devicePath,
          item.tskOffset || 0,
          item.tskInode,
          stagePath,
          expectedSize,
          effSec,
        );
        if (!tskRes.ok || tskRes.bytesWritten <= 0) {
          failures.push({ filename: item.filename, reason: tskRes.error || 'Sleuth Kit icat returned 0 bytes' });
          continue;
        }
        let crcStatus = 'SIZE_OK_NO_CRC';
        const headFd = fs.openSync(stagePath, 'r');
        try {
          const headBuf = Buffer.allocUnsafe(Math.min(65536, tskRes.bytesWritten));
          const hRead = fs.readSync(headFd, headBuf, 0, headBuf.length, 0);
          const headSlice = headBuf.subarray(0, hRead);
          if (item.discoveryCrc32 !== undefined && item.discoveryCrc32 !== null) {
            const liveCrc = computeCrc32Cjs(headSlice, 65536);
            if (liveCrc !== item.discoveryCrc32) {
              failures.push({
                filename: correctedName,
                reason: 'Discovery 64 KiB header CRC-32 mismatch during Sleuth Kit extraction.',
              });
              continue;
            }
            verifiedCount++;
            crcStatus = `HEAD64K_CRC_MATCH:${liveCrc.toString(16).padStart(8, '0')}`;
          }
          const magicExt = detectMagicExtFromHeadCjs(headSlice);
          if (magicExt) {
            correctedName = resolvePreferredFilenameCjs(correctedName, magicExt);
          }
        } finally {
          fs.closeSync(headFd);
        }
        if (collidesWithSourcePath(path.join(destDir, correctedName), item.devicePath)) {
          failures.push({ filename: correctedName, reason: 'Skipped to prevent overwriting active source file.' });
          continue;
        }
        applyValidMtime(stagePath, item.modifiedAtMs);
        const destPath = commitStageNoReplaceSync(stagePath, destDir, correctedName);
        committed = true;
        applyValidMtime(destPath, item.modifiedAtMs);
        savedCount++;
        reportLines.push(`OK(TSK)\t${tskRes.bytesWritten}\t${crcStatus};INODE:${item.tskInode}\t${path.basename(destPath)}\t${destPath}`);
      } catch (err) {
        failures.push({ filename: item.filename, reason: err?.message || 'TSK extraction failed' });
      } finally {
        if (!committed && stagePath) {
          try { if (fs.existsSync(stagePath)) fs.unlinkSync(stagePath); } catch { /* ignore */ }
        }
      }
      continue;
    }

    const declaredSize = Number.isFinite(Number(item.size)) ? Math.max(0, Math.floor(Number(item.size))) : 0;
    const hasRuns = Array.isArray(item.runs) && item.runs.length > 0;
    const runsSum = hasRuns
      ? item.runs.reduce(
          (s, r) => s + (Number.isFinite(Number(r?.length)) ? Math.max(0, Math.floor(Number(r.length))) : 0),
          0,
        )
      : 0;
    if (hasRuns && declaredSize > 0 && runsSum < declaredSize) {
      failures.push({
        filename: correctedName,
        reason: `Incomplete run list: mapped ${runsSum} of ${declaredSize} declared bytes.`,
      });
      reportLines.push(`FAIL_SHORT\t${runsSum}\tEXPECTED:${declaredSize}\t${correctedName}\t-`);
      continue;
    }
    const expectedTotal = hasRuns ? Math.max(declaredSize, runsSum) : declaredSize;

    let srcFd;
    let dstFd;
    let stagePath = null;
    let committed = false;
    let pendingOrigBackup = null;
    try {
      srcFd = fs.openSync(item.devicePath, 'r');
      const staged = reserveExclusiveStage(destDir);
      stagePath = staged.stagePath;
      dstFd = staged.fd;
      const sectorSize =
        Number(item.sectorSize) > 0
          ? normalizeSectorSize(Number(item.sectorSize))
          : detectSectorSizeSync(srcFd);
      const limitBytes = getReadableFdSizeSafe(srcFd, Number.MAX_SAFE_INTEGER);
      const headChunks = [];
      let totalWritten = 0;
      let badSectors = 0;
      let decompressedLznt1 = false;
      let copiedViaLiveOs = false;
      let lznt1FailReason = '';

      if (item.ntfsCompressed && (Array.isArray(item.compressedRuns) || hasRuns)) {
        const decRuns = Array.isArray(item.compressedRuns) && item.compressedRuns.length > 0 ? item.compressedRuns : item.runs;
        const decRes = readOrDecompressNtfsCompressedRunsSync({
          fd: srcFd,
          runs: decRuns,
          volStart: Number(item.volStart) || 0,
          clusterBytes: Number(item.clusterBytes) || 4096,
          compressionUnitClusters: Number(item.compressionUnitClusters) || 16,
          fileSize: declaredSize,
          maxBytes: declaredSize,
          sectorSize,
          limitBytes,
          onChunk: (chunk) => {
            fs.writeSync(dstFd, chunk);
            totalWritten += chunk.length;
            if (headChunks.reduce((s, c) => s + c.length, 0) < 65536) {
              headChunks.push(Buffer.from(chunk.subarray(0, 65536)));
            }
          },
        });
        if (decRes.ok && totalWritten > 0) {
          decompressedLznt1 = true;
          badSectors += decRes.badSectors || 0;
        } else {
          lznt1FailReason = decRes?.error || 'NTFS LZNT1 decompression failed.';
          totalWritten = 0;
          headChunks.length = 0;
          try {
            fs.ftruncateSync(dstFd, 0);
          } catch {
            // ignore
          }
        }
      }

      if (
        !decompressedLznt1 &&
        (item.ntfsCompressed || item.ntfsEncrypted) &&
        !item.isDeleted &&
        process.platform === 'win32' &&
        item.originalPath &&
        /^\\\\\.\\[A-Za-z]:$/i.test(item.devicePath)
      ) {
        const driveLetter = item.devicePath.slice(4, 6);
        const rel = String(item.originalPath).replace(/^\\+/, '');
        const liveWinPath = `${driveLetter}\\${rel}`;
        try {
          if (fs.existsSync(liveWinPath)) {
            fs.closeSync(dstFd);
            dstFd = undefined;
            fs.copyFileSync(liveWinPath, stagePath);
            copiedViaLiveOs = true;
            totalWritten = fs.statSync(stagePath).size;
            const liveHeadFd = fs.openSync(stagePath, 'r');
            try {
              const lh = Buffer.allocUnsafe(Math.min(65536, totalWritten));
              const lr = fs.readSync(liveHeadFd, lh, 0, lh.length, 0);
              if (lr > 0) headChunks.push(lh.subarray(0, lr));
            } finally {
              fs.closeSync(liveHeadFd);
            }
          }
        } catch {
          if (dstFd === undefined) {
            try {
              dstFd = fs.openSync(stagePath, 'r+');
              fs.ftruncateSync(dstFd, 0);
            } catch {
              // ignore
            }
          }
          totalWritten = 0;
          headChunks.length = 0;
        }
      }

      if (item.ntfsCompressed && !decompressedLznt1 && !copiedViaLiveOs) {
        failures.push({
          filename: correctedName,
          reason: lznt1FailReason || 'NTFS LZNT1 decompression failed; refused raw compressed fallback.',
        });
        reportLines.push(`FAIL_LZNT1_DECOMPRESS\t0\tEXPECTED:${declaredSize}\t${correctedName}\t-`);
        continue;
      }

      if (!decompressedLznt1 && !copiedViaLiveOs) {
        if (hasRuns) {
          for (const run of item.runs) {
            const r = await streamExtentToFdAsync(
              srcFd,
              dstFd,
              run.offset,
              run.length,
              sectorSize,
              copyBuf,
              zeroBuf,
              headChunks,
            );
            totalWritten += r.bytesWritten;
            badSectors += r.skippedSectors;
          }
        } else {
          const r = await streamExtentToFdAsync(
            srcFd,
            dstFd,
            item.offset || 0,
            expectedTotal,
            sectorSize,
            copyBuf,
            zeroBuf,
            headChunks,
          );
          totalWritten += r.bytesWritten;
          badSectors += r.skippedSectors;
        }
      }

      if (totalWritten === 0 || (!decompressedLznt1 && !copiedViaLiveOs && expectedTotal > 0 && totalWritten < expectedTotal)) {
        const shortMsg =
          totalWritten === 0
            ? `Export produced 0 bytes (expected ${expectedTotal} B).`
            : `Short read: exported ${totalWritten} of ${expectedTotal} expected bytes.`;
        failures.push({ filename: correctedName, reason: shortMsg });
        reportLines.push(`FAIL_SHORT\t${totalWritten}\tEXPECTED:${expectedTotal}\t${correctedName}\t-`);
        continue;
      }

      const headMerged = headChunks.length > 0 ? Buffer.concat(headChunks) : Buffer.alloc(0);
      const magicExt = detectMagicExtFromHeadCjs(headMerged);
      if (magicExt) {
        const nextName = resolvePreferredFilenameCjs(correctedName, magicExt);
        if (nextName !== correctedName) {
          correctedName = nextName;
        }
      }

      // Enforce 64 KiB Discovery Header CRC check strictly before committing output (#8)
      let crcStatus = 'SIZE_OK_NO_CRC';
      let headerCrcMatched = false;
      if (item.discoveryCrc32 !== undefined && item.discoveryCrc32 !== null && !decompressedLznt1 && !copiedViaLiveOs) {
        if (headMerged.length === 0) {
          failures.push({ filename: correctedName, reason: 'Could not read header bytes for Discovery CRC-32 check.' });
          continue;
        }
        const liveCrc = computeCrc32Cjs(headMerged, 65536);
        if (liveCrc !== item.discoveryCrc32) {
          crcStatus = `MISMATCH:${liveCrc.toString(16).padStart(8, '0')}`;
          failures.push({
            filename: correctedName,
            reason: `Discovery 64 KiB header CRC-32 mismatch (expected ${item.discoveryCrc32.toString(16).padStart(8, '0')}, got ${liveCrc.toString(16).padStart(8, '0')}).`,
          });
          reportLines.push(`FAIL_CRC\t${totalWritten}\t${crcStatus}\t${correctedName}\t-`);
          continue;
        }
        headerCrcMatched = true;
        crcStatus =
          badSectors > 0
            ? `HEAD64K_CRC_MATCH_PARTIAL:${liveCrc.toString(16).padStart(8, '0')}`
            : `HEAD64K_CRC_MATCH:${liveCrc.toString(16).padStart(8, '0')}`;
      } else if ((decompressedLznt1 || copiedViaLiveOs) && headMerged.length > 0) {
        const liveCrc = computeCrc32Cjs(headMerged, 65536);
        headerCrcMatched = true;
        verifiedCount++;
        crcStatus = `LIVE_CRC:${liveCrc.toString(16).padStart(8, '0')}`;
      }

      if (badSectors > 0) {
        partialCount++;
        failures.push({
          filename: correctedName,
          reason: `${badSectors} unreadable sector(s) zero-filled inside exported file (incomplete payload; not counted as verified).`,
        });
      } else if (headerCrcMatched && !decompressedLznt1 && !copiedViaLiveOs) {
        verifiedCount++;
      }

      if (dstFd !== undefined) {
        fs.closeSync(dstFd);
        dstFd = undefined;
      }

      let didRepair = false;
      if (item.repairIfTruncated) {
        const effectiveExt =
          path.extname(correctedName).replace(/^\./, '').toLowerCase() || String(item.extension || '').toLowerCase();
        const repRes = await applyStructuralRepairOnPartialFile({
          partialPath: stagePath,
          destDir,
          correctedName,
          effectiveExt,
          backupUntouchedBeforeRepair,
          opToken,
        });
        didRepair = repRes.didRepair;
        pendingOrigBackup = repRes.pendingOrigBackup;
      }

      if (didRepair) {
        repairedCount++;
        if (pendingOrigBackup) {
          applyValidMtime(pendingOrigBackup, item.modifiedAtMs);
          originalKeptCount++;
        }
      }

      if (collidesWithSourcePath(path.join(destDir, correctedName), item.devicePath)) {
        failures.push({ filename: correctedName, reason: 'Skipped to prevent overwriting active source file.' });
        continue;
      }

      applyValidMtime(stagePath, item.modifiedAtMs);
      const destPath = commitStageNoReplaceSync(stagePath, destDir, correctedName);
      committed = true;
      applyValidMtime(destPath, item.modifiedAtMs);
      savedCount++;
      const finalSize = fs.statSync(destPath).size;
      if (item.sizeEstimated) estimatedSizeCount++;
      const rowStatus =
        badSectors > 0
          ? item.sizeEstimated
            ? 'PARTIAL_BAD_SECTORS_ESTIMATED_SIZE'
            : 'PARTIAL_BAD_SECTORS'
          : item.sizeEstimated
            ? 'OK_ESTIMATED_SIZE'
            : 'OK';
      const extraFlags = [
        didRepair ? 'REPAIRED_FROM_VERIFIED_SRC' : null,
        item.sizeEstimated ? 'ESTIMATED_CARVE_SIZE' : null,
        badSectors > 0 ? `BAD_SECTORS:${badSectors}` : null,
        decompressedLznt1 ? 'DECOMPRESSED_LZNT1' : null,
        copiedViaLiveOs ? 'LIVE_OS_COPY' : null,
        item.ntfsEncrypted && !copiedViaLiveOs ? 'RAW_EFS_ENCRYPTED' : null,
        item.ntfsCompressed && !decompressedLznt1 && !copiedViaLiveOs ? 'RAW_NTFS_COMPRESSED' : null,
      ]
        .filter(Boolean)
        .join(';');
      reportLines.push(
        `${rowStatus}\t${finalSize}\t${crcStatus}${extraFlags ? `;${extraFlags}` : ''}\t${path.basename(destPath)}\t${destPath}`,
      );
      await new Promise((r) => setImmediate(r));
    } catch (err) {
      if (pendingOrigBackup) {
        try { if (fs.existsSync(pendingOrigBackup)) fs.unlinkSync(pendingOrigBackup); } catch { /* ignore */ }
      }
      failures.push({ filename: item.filename, reason: err?.message || 'Read/write failure' });
    } finally {
      if (srcFd !== undefined) {
        try { fs.closeSync(srcFd); } catch { /* ignore */ }
      }
      if (!committed) {
        if (dstFd !== undefined) {
          try { fs.closeSync(dstFd); } catch { /* ignore */ }
        }
        if (stagePath) {
          try {
            if (fs.existsSync(stagePath)) fs.unlinkSync(stagePath);
          } catch {
            // ignore cleanup failure
          }
        }
      }
    }
  }

  let reportPath;
  if (savedCount > 0 || failures.length > 0) {
    const header = [
      'Disk & Partition Recovery Explorer — Audit Report',
      `Generated: ${new Date().toISOString()}`,
      `Destination: ${targetRoot}`,
      `Saved: ${savedCount}${partialCount > 0 ? ` (${partialCount} with bad-sector zero-fill)` : ''}${estimatedSizeCount > 0 ? ` (${estimatedSizeCount} estimated-size carve${estimatedSizeCount === 1 ? '' : 's'})` : ''} | 64 KiB Header CRC-Verified: ${verifiedCount} | Repaired: ${repairedCount}${originalKeptCount > 0 ? ` (Originals Kept: ${originalKeptCount})` : ''} | Warnings/Failures: ${failures.length}`,
      '',
      'STATUS\tSIZE_BYTES\t64K_HEAD_CRC_VERIFICATION\tFILENAME\tSAVED_PATH',
      ...reportLines,
    ];
    if (failures.length > 0) {
      header.push('', 'WARNINGS / FAILURES:');
      for (const f of failures) header.push(`- ${f.filename}: ${f.reason}`);
    }
    try {
      reportPath = writeTextFileUniqueExclusiveSync(resolvedRoot, 'Recovery-Audit-Report.txt', header.join(os.EOL));
    } catch {
      reportPath = undefined;
    }
  } else {
    const sortedDirs = [...createdDirs].sort((a, b) => b.length - a.length);
    for (const dir of sortedDirs) {
      try {
        if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
          fs.rmdirSync(dir);
        }
      } catch {
        // ignore cleanup errors
      }
    }
  }

  return {
    canceled: false,
    savedCount,
    verifiedCount,
    partialCount,
    destinationDir: targetRoot,
    repairedCount,
    originalKeptCount,
    reportPath,
    failures,
  };
}

function runBufferStructuralRepairCjs(ext, rawBuf, refBuf) {
  let structuralTier = '';
  let structuralNote = '';
  let salvagedPreviewBuf = null;
  let repairedData = null;

  if (['mp4', 'mov', 'm4v', '3gp'].includes(ext)) {
    const mp4Res = repairMp4BufferCjs(rawBuf, refBuf);
    if (mp4Res && mp4Res.ok && mp4Res.data) {
      repairedData = mp4Res.data;
      structuralTier = mp4Res.tier || 'structural-moov';
      structuralNote = mp4Res.note;
    }
  } else if (ext === 'jpg' || ext === 'jpeg') {
    const jpgRes = repairJpegBufferCjs(rawBuf, refBuf);
    if (jpgRes) {
      if (jpgRes.salvagedPreview) salvagedPreviewBuf = jpgRes.salvagedPreview;
      if (jpgRes.data) {
        repairedData = jpgRes.data;
        structuralTier = 'structural-jpeg';
        structuralNote = jpgRes.note;
      }
    }
  } else if (ext === 'png') {
    const pngRes = repairPngBufferCjs(rawBuf);
    if (pngRes && pngRes.data) {
      repairedData = pngRes.data;
      structuralTier = 'structural-png';
      structuralNote = pngRes.note;
    }
  } else if (ext === 'avi') {
    const aviRes = repairAviBufferCjs(rawBuf);
    if (aviRes && aviRes.data) {
      repairedData = aviRes.data;
      structuralTier = 'structural-avi';
      structuralNote = aviRes.note;
    }
  } else if (['cr2', 'cr3', 'nef', 'arw', 'dng', 'orf', 'rw2', 'tif', 'tiff'].includes(ext)) {
    const emb = extractEmbeddedJpegCjs(rawBuf, false);
    if (emb) {
      salvagedPreviewBuf = emb;
      structuralTier = 'raw-preview';
      structuralNote = `Extracted intact embedded JPEG preview (${emb.length} B) from ${ext.toUpperCase()} Camera RAW.`;
    }
  } else if ((ext === 'mkv' || ext === 'webm') && rawBuf.length >= 64) {
    let trimEnd = rawBuf.length;
    while (trimEnd > 64 && rawBuf[trimEnd - 1] === 0x00) trimEnd--;
    if (rawBuf.length - trimEnd >= 16) {
      repairedData = rawBuf.subarray(0, trimEnd);
      structuralTier = 'structural-ebml';
      structuralNote = `Trimmed ${rawBuf.length - trimEnd} B trailing null slack from ${ext.toUpperCase()}.`;
    }
  } else if ((ext === 'wav' || ext === 'webp') && rawBuf.length >= 12) {
    const copy = Buffer.from(rawBuf);
    const expectedRiffSize = Math.max(4, copy.length - 8) >>> 0;
    let riffChanged = copy.readUInt32LE(4) !== expectedRiffSize;
    copy.writeUInt32LE(expectedRiffSize, 4);
    if (ext === 'wav') {
      let pos = 12;
      while (pos + 8 <= copy.length) {
        const chunkId = copy.toString('ascii', pos, pos + 4);
        const chunkLen = copy.readUInt32LE(pos + 4);
        if (chunkId === 'data') {
          const expectedDataLen = Math.max(0, copy.length - (pos + 8)) >>> 0;
          if (chunkLen !== expectedDataLen) {
            copy.writeUInt32LE(expectedDataLen, pos + 4);
            riffChanged = true;
          }
          break;
        }
        if (chunkLen === 0 && !/^[a-zA-Z0-9 _-]+$/.test(chunkId)) break;
        pos += 8 + chunkLen + (chunkLen & 1);
      }
    }
    if (riffChanged) {
      repairedData = copy;
      structuralTier = 'structural-riff';
      structuralNote = `Recalculated ${ext.toUpperCase()} RIFF payload length.`;
    }
  } else if (ext === 'gif' && rawBuf.length >= 14 && rawBuf[rawBuf.length - 1] !== 0x3b) {
    repairedData = Buffer.concat([rawBuf, Buffer.from([0x3b])]);
    structuralTier = 'structural-gif';
    structuralNote = 'Appended missing GIF89a/87a trailer (0x3B).';
  } else if (NON_MEDIA_REPAIR_EXTS_CJS.has(ext)) {
    const docRes = repairNonMediaBufferCjs(ext, rawBuf);
    if (docRes) {
      if (docRes.salvagedPreview) salvagedPreviewBuf = docRes.salvagedPreview;
      if (docRes.data) {
        repairedData = docRes.data;
        structuralTier = `structural-${ext}`;
        structuralNote = docRes.note;
      }
    }
  }

  return { repairedData, salvagedPreviewBuf, structuralTier, structuralNote };
}

async function readRepairSourceBufferIfSmall(params, maxBytes = IN_MEMORY_REPAIR_LIMIT_BYTES) {
  const declaredSize = Number(params.size || 0);
  if (params.buffer && params.buffer.length > 0) {
    if (declaredSize > 0 && params.buffer.length < declaredSize) {
      return {
        errorResult: {
          ok: false,
          tier: 'none',
          repairedSize: params.buffer.length,
          note: `Short memory payload (${params.buffer.length} of ${declaredSize} B).`,
        },
      };
    }
    if (params.buffer.length <= maxBytes) {
      return { buffer: Buffer.from(params.buffer) };
    }
    return { tooLarge: true };
  }

  if (params.filePath && fs.existsSync(params.filePath)) {
    const fileSize = fs.statSync(params.filePath).size;
    if (fileSize <= maxBytes) {
      return { buffer: fs.readFileSync(params.filePath) };
    }
    return { tooLarge: true };
  }

  if (params.sourceKind === 'native-tsk' && params.devicePath && params.tskInode) {
    if (declaredSize > 0 && declaredSize <= maxBytes) {
      const effSec = resolveDeviceSectorSize(params.devicePath, params.sectorSize);
      const head = await readTskInodeHead(
        params.devicePath,
        params.tskOffset || 0,
        params.tskInode,
        declaredSize,
        effSec,
      );
      if (head && head.length >= declaredSize) {
        return { buffer: head };
      }
    }
    return { tooLarge: declaredSize > maxBytes };
  }

  if (params.devicePath) {
    const rawRanges =
      Array.isArray(params.runs) && params.runs.length > 0
        ? params.runs
        : [{ offset: params.offset || 0, length: params.size || 0 }];
    const expectedTotal = rawRanges.reduce(
      (s, r) => s + (Number.isFinite(Number(r?.length)) ? Math.max(0, Math.floor(Number(r.length))) : 0),
      0,
    );
    const hasCompressedRuns =
      Boolean(params.ntfsCompressed) &&
      Array.isArray(params.compressedRuns) &&
      params.compressedRuns.length > 0 &&
      Number(params.clusterBytes) > 0;
    if (!hasCompressedRuns && declaredSize > 0 && expectedTotal < declaredSize) {
      return {
        errorResult: {
          ok: false,
          tier: 'none',
          repairedSize: expectedTotal,
          note: `Incomplete extent run list (${expectedTotal} of ${declaredSize} B).`,
        },
      };
    }

    const effectiveLen = hasCompressedRuns
      ? (declaredSize > 0 ? declaredSize : expectedTotal)
      : expectedTotal;
    if (effectiveLen <= 0 || effectiveLen > maxBytes) {
      return { tooLarge: effectiveLen > maxBytes };
    }

    if (hasCompressedRuns || params.ntfsCompressed) {
      if (!hasCompressedRuns) {
        return {
          errorResult: {
            ok: false,
            tier: 'none',
            repairedSize: 0,
            note: 'Missing NTFS compressed run map; refused raw compressed media repair.',
          },
        };
      }
      let srcFd;
      try {
        srcFd = fs.openSync(params.devicePath, 'r');
        const sectorSize =
          Number(params.sectorSize) > 0
            ? normalizeSectorSize(Number(params.sectorSize))
            : detectSectorSizeSync(srcFd);
        const limitBytes = getReadableFdSizeSafe(srcFd, Number.MAX_SAFE_INTEGER);
        const decRes = readOrDecompressNtfsCompressedRunsSync({
          fd: srcFd,
          runs: params.compressedRuns,
          volStart: Number(params.volStart) || 0,
          clusterBytes: Number(params.clusterBytes) || 4096,
          compressionUnitClusters: Number(params.compressionUnitClusters) || 16,
          fileSize: effectiveLen,
          maxBytes: effectiveLen,
          sectorSize,
          limitBytes,
        });
        if (decRes.ok && decRes.buffer.length > 0) {
          return { buffer: decRes.buffer };
        }
        return {
          errorResult: {
            ok: false,
            tier: 'none',
            repairedSize: 0,
            note: decRes?.error || 'NTFS LZNT1 decompression failed; refused raw compressed media repair.',
          },
        };
      } catch (err) {
        return {
          errorResult: {
            ok: false,
            tier: 'none',
            repairedSize: 0,
            note: err?.message || 'NTFS LZNT1 decompression failed; refused raw compressed media repair.',
          },
        };
      } finally {
        if (srcFd !== undefined) {
          try { fs.closeSync(srcFd); } catch { /* ignore */ }
        }
      }
    }

    const fh = await fs.promises.open(params.devicePath, 'r');
    try {
      const sectorHint = Number(params.sectorSize) || 0;
      const buf =
        Array.isArray(params.runs) && params.runs.length > 0
          ? await readDiskRunsBytesFromFhAsync(fh, params.runs, expectedTotal, sectorHint)
          : (await readDiskBytesDetailedFromFhAsync(fh, params.offset || 0, expectedTotal, sectorHint)).buffer;
      if (expectedTotal > 0 && buf.length < expectedTotal) {
        return {
          errorResult: {
            ok: false,
            tier: 'none',
            repairedSize: buf.length,
            note: `Short read while staging repair input (${buf.length} of ${expectedTotal} B).`,
          },
        };
      }
      return { buffer: buf };
    } finally {
      await fh.close();
    }
  }

  return { errorResult: { ok: false, tier: 'none', repairedSize: 0, note: 'No readable media source supplied.' } };
}

async function repairMediaFileImpl(params = {}, deps = {}) {
  const ext =
    String(params.extension || path.extname(params.filename || '') || 'mp4')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 12) || 'bin';
  const opToken = crypto.randomBytes(6).toString('hex');
  const sourceList = [params.scannedDevicePath, params.devicePath, params.filePath].filter(Boolean);
  const checkPathsFn = deps.checkSameSourcePathsFn || checkSameSourcePaths;
  const showSaveDialogFn = deps.showSaveDialogFn || (dialog ? (opts) => dialog.showSaveDialog(opts) : null);
  const capabilities = deps.capabilities || getEngineCapabilitiesSync();
  const ffmpegRepairFn = deps.ffmpegRepairFn || ffmpegRepairVideoFile;
  const probeVideoFn = deps.probeVideoFn || probeVideoFrameWithFfmpeg;
  const refBuf = params.referenceBuffer ? Buffer.from(params.referenceBuffer) : null;

  const cleanup = (p) => {
    try {
      if (p && fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // ignore cleanup
    }
  };

  // Phase 1: Try reading small/medium files purely in memory first (zero temp writes to os.tmpdir())
  const memRead = await readRepairSourceBufferIfSmall(params, IN_MEMORY_REPAIR_LIMIT_BYTES);
  if (memRead.errorResult) return memRead.errorResult;

  const probeTmpGuard = await checkPathsFn({
    targetPath: path.join(os.tmpdir(), `td_med_${process.pid}_${opToken}.src.${ext}`),
    sourcePaths: sourceList,
    allowUnverifiedDestination: Boolean(params.allowUnverifiedDestination),
  });

  const skipFfmpegForDoc = NON_MEDIA_REPAIR_EXTS_CJS.has(ext) && ext !== 'mp3' && ext !== 'flac';

  if (memRead.buffer) {
    const memStruct = runBufferStructuralRepairCjs(ext, memRead.buffer, refBuf);
    const canFinishInMemory = Boolean(
      memStruct.repairedData &&
      (probeTmpGuard.blocked || skipFfmpegForDoc || !capabilities.ffmpeg),
    );
    if (canFinishInMemory) {
      const repairedBuf = Buffer.isBuffer(memStruct.repairedData)
        ? memStruct.repairedData
        : Buffer.from(memStruct.repairedData);
      let previewDataUrl;
      if (['mp4', 'mov', 'm4v', '3gp', 'mkv', 'avi'].includes(ext)) {
        const probe = await probeVideoFn({ buffer: repairedBuf });
        previewDataUrl = probe?.thumbnailDataUrl;
      } else if (memStruct.salvagedPreviewBuf) {
        previewDataUrl = `data:image/jpeg;base64,${memStruct.salvagedPreviewBuf.toString('base64')}`;
      } else if (['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif'].includes(ext) && repairedBuf.length <= 16 * 1024 * 1024) {
        const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'bmp' ? 'image/bmp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
        previewDataUrl = `data:${mime};base64,${repairedBuf.toString('base64')}`;
      }

      const finalSize = repairedBuf.length;
      const shouldSaveDialog = Boolean(
        params.saveWithDialog || (params.saveWithDialogIfLarge && finalSize > 128 * 1024 * 1024),
      );
      let outputPath;
      if (shouldSaveDialog) {
        if (!showSaveDialogFn) {
          return { ok: false, tier: 'none', repairedSize: 0, note: 'Save dialog unavailable.', error: 'Save dialog unavailable.' };
        }
        const cleanName = appendWinFilenameSuffix(params.filename || `repaired.${ext}`, '_repaired', ext);
        const res = await showSaveDialogFn({
          title: 'Save Repaired Media File',
          defaultPath: cleanName,
          filters: [{ name: `${ext.toUpperCase()} File`, extensions: [ext] }, { name: 'All Files', extensions: ['*'] }],
        });
        if (res.canceled || !res.filePath) {
          return { ok: true, canceled: true, tier: memStruct.structuralTier, repairedSize: finalSize, note: memStruct.structuralNote, previewDataUrl };
        }
        const saveGuard = await checkPathsFn({
          targetPath: res.filePath,
          sourcePaths: sourceList,
          allowUnverifiedDestination: Boolean(params.allowUnverifiedDestination),
        });
        if (saveGuard.blocked) {
          return {
            ok: false,
            tier: memStruct.structuralTier,
            repairedSize: finalSize,
            unverifiedDestination: Boolean(saveGuard.unverified),
            note: saveGuard.reason,
            error: saveGuard.reason,
          };
        }
        fs.writeFileSync(res.filePath, repairedBuf);
        outputPath = res.filePath;
      }

      const repairedBytes =
        !shouldSaveDialog && finalSize <= 128 * 1024 * 1024
          ? new Uint8Array(repairedBuf)
          : undefined;

      return {
        ok: true,
        tier: memStruct.structuralTier,
        repairedSize: finalSize,
        note: memStruct.structuralNote,
        previewDataUrl,
        outputPath,
        repairedBytes,
        salvagedPreviewBytes: memStruct.salvagedPreviewBuf ? new Uint8Array(memStruct.salvagedPreviewBuf) : undefined,
      };
    }

    // If disk scratch is blocked by same-drive Temp AND FFmpeg isn't available to escalate anyway, return in-memory diagnostic cleanly
    if (probeTmpGuard.blocked && (skipFfmpegForDoc || !capabilities.ffmpeg)) {
      const previewDataUrl = memStruct.salvagedPreviewBuf
        ? `data:image/jpeg;base64,${memStruct.salvagedPreviewBuf.toString('base64')}`
        : undefined;
      return {
        ok: false,
        tier: memStruct.structuralTier === 'raw-preview' ? 'exif-preview' : 'none',
        repairedSize: memStruct.salvagedPreviewBuf ? memStruct.salvagedPreviewBuf.length : memRead.buffer.length,
        previewDataUrl,
        salvagedPreviewBytes: memStruct.salvagedPreviewBuf ? new Uint8Array(memStruct.salvagedPreviewBuf) : undefined,
        note: memStruct.structuralNote || (
          skipFfmpegForDoc
            ? `No structural patches needed or .${ext.toUpperCase()} stream cannot be rebuilt automatically (${Math.round(memRead.buffer.length / 1024)} KiB).`
            : 'Container could not be repaired automatically. Enable salvage re-encode or supply a healthy reference clip/photo.'
        ),
      };
    }
  }

  // Phase 2: Disk-staged repair (large files or FFmpeg escalation)
  // If os.tmpdir() is on the same disk being recovered, prompt for a safe destination folder on another drive
  // and stage temporary scratch files there instead of failing with a Temp-drive block.
  let stagingDir = os.tmpdir();
  let preSelectedSavePath = null;
  if (probeTmpGuard.blocked) {
    if (!showSaveDialogFn || params.allowPromptForSafeStaging === false) {
      return {
        ok: false,
        tier: 'none',
        repairedSize: 0,
        unverifiedDestination: Boolean(probeTmpGuard.unverified),
        note: probeTmpGuard.reason,
        error: probeTmpGuard.reason,
      };
    }
    const cleanName = appendWinFilenameSuffix(params.filename || `repaired.${ext}`, '_repaired', ext);
    const chosen = await showSaveDialogFn({
      title: 'Choose Safe Drive to Repair & Save Media File (Temp is on Scanned Disk)',
      defaultPath: cleanName,
      filters: [{ name: `${ext.toUpperCase()} File`, extensions: [ext] }, { name: 'All Files', extensions: ['*'] }],
    });
    if (chosen.canceled || !chosen.filePath) {
      return { ok: true, canceled: true, tier: 'none', repairedSize: 0, note: 'Repair canceled.' };
    }
    const chosenGuard = await checkPathsFn({
      targetPath: chosen.filePath,
      sourcePaths: sourceList,
      allowUnverifiedDestination: Boolean(params.allowUnverifiedDestination),
    });
    if (chosenGuard.blocked) {
      return {
        ok: false,
        tier: 'none',
        repairedSize: 0,
        unverifiedDestination: Boolean(chosenGuard.unverified),
        note: chosenGuard.reason,
        error: chosenGuard.reason,
      };
    }
    preSelectedSavePath = chosen.filePath;
    stagingDir = path.dirname(preSelectedSavePath);
  }

  const tmpBase = path.join(stagingDir, `${preSelectedSavePath ? '.td_med_' : 'td_med_'}${process.pid}_${opToken}`);
  const tmpSrc = `${tmpBase}.src.${ext}`;
  const tmpStruct = `${tmpBase}.struct.${ext}`;
  const tmpOut = `${tmpBase}.out.${ext}`;

  let workPath = tmpSrc;
  try {
    if (memRead.buffer) {
      fs.writeFileSync(tmpSrc, memRead.buffer, { flag: 'wx' });
    } else if (params.buffer && params.buffer.length > 0) {
      const declaredSize = Number(params.size || 0);
      if (declaredSize > 0 && params.buffer.length < declaredSize) {
        return {
          ok: false,
          tier: 'none',
          repairedSize: params.buffer.length,
          note: `Short memory payload (${params.buffer.length} of ${declaredSize} B).`,
        };
      }
      fs.writeFileSync(tmpSrc, Buffer.from(params.buffer), { flag: 'wx' });
    } else if (params.filePath && fs.existsSync(params.filePath)) {
      workPath = params.filePath;
    } else if (params.sourceKind === 'native-tsk' && params.devicePath && params.tskInode) {
      const effSec = resolveDeviceSectorSize(params.devicePath, params.sectorSize);
      const tskRes = await extractTskInodeToFile(
        params.devicePath,
        params.tskOffset || 0,
        params.tskInode,
        tmpSrc,
        Number(params.size || 0),
        effSec,
      );
      if (!tskRes.ok) return { ok: false, tier: 'none', repairedSize: 0, note: tskRes.error || 'TSK extraction failed' };
    } else if (params.devicePath) {
      const srcFd = fs.openSync(params.devicePath, 'r');
      const sectorSize =
        Number(params.sectorSize) > 0
          ? normalizeSectorSize(Number(params.sectorSize))
          : detectSectorSizeSync(srcFd);
      const rawRanges =
        Array.isArray(params.runs) && params.runs.length > 0
          ? params.runs
          : [{ offset: params.offset || 0, length: params.size || 0 }];
      const expectedTotal = rawRanges.reduce(
        (s, r) => s + (Number.isFinite(Number(r?.length)) ? Math.max(0, Math.floor(Number(r.length))) : 0),
        0,
      );
      const declaredSize = Number(params.size || 0);
      const hasCompressedRuns =
        Boolean(params.ntfsCompressed) &&
        Array.isArray(params.compressedRuns) &&
        params.compressedRuns.length > 0 &&
        Number(params.clusterBytes) > 0;
      if (!hasCompressedRuns && declaredSize > 0 && expectedTotal < declaredSize) {
        fs.closeSync(srcFd);
        return {
          ok: false,
          tier: 'none',
          repairedSize: expectedTotal,
          note: `Incomplete extent run list (${expectedTotal} of ${declaredSize} B).`,
        };
      }
      const dstFd = fs.openSync(tmpSrc, 'wx');
      const copyChunk = Buffer.allocUnsafe(4 * 1024 * 1024);
      const zeroChunk = Buffer.alloc(1024 * 1024);
      let totalCopied = 0;
      let decompressedCompressedInput = false;
      let lznt1Err = '';
      try {
        if (hasCompressedRuns || params.ntfsCompressed) {
          if (!hasCompressedRuns) {
            lznt1Err = 'Missing NTFS compressed run map; refused raw compressed media repair.';
          } else {
            const limitBytes = getReadableFdSizeSafe(srcFd, Number.MAX_SAFE_INTEGER);
            const maxOut = declaredSize > 0 ? declaredSize : Math.max(expectedTotal, 64 * 1024 * 1024);
            const decRes = readOrDecompressNtfsCompressedRunsSync({
              fd: srcFd,
              runs: params.compressedRuns,
              volStart: Number(params.volStart) || 0,
              clusterBytes: Number(params.clusterBytes) || 4096,
              compressionUnitClusters: Number(params.compressionUnitClusters) || 16,
              fileSize: maxOut,
              maxBytes: maxOut,
              sectorSize,
              limitBytes,
              onChunk: (chunk) => {
                fs.writeSync(dstFd, chunk);
                totalCopied += chunk.length;
              },
            });
            if (decRes.ok && totalCopied > 0) {
              decompressedCompressedInput = true;
            } else {
              lznt1Err = decRes?.error || 'NTFS LZNT1 decompression failed; refused raw compressed media repair.';
              totalCopied = 0;
              try {
                fs.ftruncateSync(dstFd, 0);
              } catch {
                // ignore
              }
            }
          }
        }
        if (!decompressedCompressedInput && !params.ntfsCompressed) {
          const dummyHead = [];
          for (const run of rawRanges) {
            const extRes = await streamExtentToFdAsync(
              srcFd,
              dstFd,
              Number(run?.offset ?? -1),
              Number(run?.length ?? 0),
              sectorSize,
              copyChunk,
              zeroChunk,
              dummyHead,
            );
            totalCopied += extRes.bytesWritten;
            if (dummyHead.length > 1) dummyHead.length = 1;
          }
        }
      } finally {
        fs.closeSync(srcFd);
        fs.closeSync(dstFd);
      }
      if (params.ntfsCompressed && !decompressedCompressedInput) {
        return {
          ok: false,
          tier: 'none',
          repairedSize: 0,
          note: lznt1Err || 'NTFS LZNT1 decompression failed; refused raw compressed media repair.',
        };
      }
      if (!decompressedCompressedInput && expectedTotal > 0 && totalCopied < expectedTotal) {
        return {
          ok: false,
          tier: 'none',
          repairedSize: totalCopied,
          note: `Short read while staging repair input (${totalCopied} of ${expectedTotal} B).`,
        };
      }
    } else {
      return { ok: false, tier: 'none', repairedSize: 0, note: 'No readable media source supplied.' };
    }

    const srcSize = fs.statSync(workPath).size;
    let structuralTier = '';
    let structuralNote = '';
    let salvagedPreviewBuf = null;
    let stagePath = workPath;

    if (['mp4', 'mov', 'm4v', '3gp'].includes(ext)) {
      const mp4Res = repairMp4StreamingFileCjs(workPath, tmpStruct, refBuf);
      if (mp4Res && mp4Res.ok && fs.existsSync(tmpStruct)) {
        stagePath = tmpStruct;
        structuralTier = mp4Res.tier || 'structural-moov';
        structuralNote = mp4Res.note;
      }
    } else if (srcSize <= 256 * 1024 * 1024) {
      const rawBuf = fs.readFileSync(workPath);
      const memStruct = runBufferStructuralRepairCjs(ext, rawBuf, refBuf);
      if (memStruct.salvagedPreviewBuf) salvagedPreviewBuf = memStruct.salvagedPreviewBuf;
      if (memStruct.repairedData) {
        fs.writeFileSync(tmpStruct, memStruct.repairedData, { flag: 'wx' });
        stagePath = tmpStruct;
        structuralTier = memStruct.structuralTier;
        structuralNote = memStruct.structuralNote;
      } else if (memStruct.structuralTier) {
        structuralTier = memStruct.structuralTier;
        structuralNote = memStruct.structuralNote;
      }
    }

    let finalPath = stagePath;
    let finalTier = structuralTier || 'none';
    let finalNote = structuralNote;

    const stageSize = fs.statSync(stagePath).size;
    const skipRedundantFfmpegCopy = Boolean(structuralTier === 'structural-moov' && stageSize > 1024 * 1024 * 1024);

    if (!skipFfmpegForDoc && capabilities.ffmpeg && !skipRedundantFfmpegCopy) {
      const ffRes = await ffmpegRepairFn(stagePath, tmpOut, {
        extension: ext,
        allowTranscode: Boolean(params.allowTranscodeFallback),
      });
      if (ffRes.ok) {
        finalPath = tmpOut;
        finalTier = structuralTier ? `${structuralTier}+${ffRes.tier}` : ffRes.tier;
        finalNote = structuralNote ? `${structuralNote} ${ffRes.note}` : ffRes.note;
      }
    }

    if (finalTier === 'none' || finalTier === 'raw-preview') {
      const previewDataUrl = salvagedPreviewBuf
        ? `data:image/jpeg;base64,${salvagedPreviewBuf.toString('base64')}`
        : undefined;
      return {
        ok: false,
        tier: finalTier === 'raw-preview' ? 'exif-preview' : 'none',
        repairedSize: salvagedPreviewBuf ? salvagedPreviewBuf.length : srcSize,
        previewDataUrl,
        salvagedPreviewBytes: salvagedPreviewBuf ? new Uint8Array(salvagedPreviewBuf) : undefined,
        note: finalNote || (
          skipFfmpegForDoc
            ? `No structural patches needed or .${ext.toUpperCase()} stream cannot be rebuilt automatically (${Math.round(srcSize / 1024)} KiB).`
            : 'Container could not be repaired automatically. Enable salvage re-encode or supply a healthy reference clip/photo.'
        ),
      };
    }

    let previewDataUrl;
    if (['mp4', 'mov', 'm4v', '3gp', 'mkv', 'avi'].includes(ext)) {
      const probe = await probeVideoFn({ filePath: finalPath });
      previewDataUrl = probe?.thumbnailDataUrl;
    } else if (salvagedPreviewBuf) {
      previewDataUrl = `data:image/jpeg;base64,${salvagedPreviewBuf.toString('base64')}`;
    } else if (['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif'].includes(ext) && fs.statSync(finalPath).size <= 16 * 1024 * 1024) {
      const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'bmp' ? 'image/bmp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
      previewDataUrl = `data:${mime};base64,${fs.readFileSync(finalPath).toString('base64')}`;
    }

    const finalSize = fs.statSync(finalPath).size;
    const shouldSaveDialog = Boolean(
      preSelectedSavePath || params.saveWithDialog || (params.saveWithDialogIfLarge && finalSize > 128 * 1024 * 1024),
    );
    let outputPath;
    if (shouldSaveDialog) {
      let targetSavePath = preSelectedSavePath;
      if (!targetSavePath) {
        if (!showSaveDialogFn) {
          return { ok: false, tier: 'none', repairedSize: 0, note: 'Save dialog unavailable.', error: 'Save dialog unavailable.' };
        }
        const cleanName = appendWinFilenameSuffix(params.filename || `repaired.${ext}`, '_repaired', ext);
        const res = await showSaveDialogFn({
          title: 'Save Repaired Media File',
          defaultPath: cleanName,
          filters: [{ name: `${ext.toUpperCase()} File`, extensions: [ext] }, { name: 'All Files', extensions: ['*'] }],
        });
        if (res.canceled || !res.filePath) {
          return { ok: true, canceled: true, tier: finalTier, repairedSize: finalSize, note: finalNote, previewDataUrl };
        }
        const saveGuard = await checkPathsFn({
          targetPath: res.filePath,
          sourcePaths: sourceList,
          allowUnverifiedDestination: Boolean(params.allowUnverifiedDestination),
        });
        if (saveGuard.blocked) {
          return {
            ok: false,
            tier: finalTier,
            repairedSize: finalSize,
            unverifiedDestination: Boolean(saveGuard.unverified),
            note: saveGuard.reason,
            error: saveGuard.reason,
          };
        }
        targetSavePath = res.filePath;
      }
      fs.copyFileSync(finalPath, targetSavePath);
      outputPath = targetSavePath;
    }

    const repairedBytes =
      !shouldSaveDialog && finalSize <= 128 * 1024 * 1024
        ? new Uint8Array(fs.readFileSync(finalPath))
        : undefined;

    return {
      ok: true,
      tier: finalTier,
      repairedSize: finalSize,
      note: finalNote,
      previewDataUrl,
      outputPath,
      repairedBytes,
      salvagedPreviewBytes: salvagedPreviewBuf ? new Uint8Array(salvagedPreviewBuf) : undefined,
    };
  } catch (err) {
    return { ok: false, tier: 'none', repairedSize: 0, note: 'Repair error', error: err?.message || 'Unknown error' };
  } finally {
    if (workPath === tmpSrc) cleanup(tmpSrc);
    cleanup(tmpStruct);
    cleanup(tmpOut);
  }
}

module.exports = {
  detectVolumesFromDisk,
  scanLostPartitionsFromFd,
  scanLostPartitionsFromFdAsync,
  scanLostPartitionsHandlerImpl,
  startDriveScanHandlerImpl,
  scanFat32VolumeFromFd,
  scanFat32VolumeFromFdAsync,
  scanExfatVolumeFromFd,
  scanExfatVolumeFromFdAsync,
  scanNtfsMftContiguous,
  scanNtfsMftContiguousAsync,
  parseMftRecordBuffer,
  hydrateEntryHeaderSamplesSync,
  hydrateEntryHeaderSamplesAsync,
  applyMftUsaFixup,
  readNtfsBootAndMftLayout,
  resolveMftRecordByteOffset,
  parseAttrListBytes,
  loadNtfsBitmapsOnly,
  readExfatBitmapOnly,
  readFat32BitmapOnly,
  huntDeletedInBackingDrive,
  scanVssSnapshotsForPrefix,
  walkFolderEntries,
  walkFolderEntriesAsync,
  scanRecycleDir,
  scanRecycleDirAsync,
  parseRecycleIFileBuffer,
  buildBitLockerUnlockSpec,
  checkSameSourcePaths,
  getReadableFdSizeSafe,
  repairMediaFileImpl,
  readDiskBytesFromFdSync,
  readDiskRunsBytesFromFdSync,
  readDiskBytesDetailedFromFdSync,
  readDiskBytesDetailedFromFhAsync,
  readDiskRunsBytesFromFhAsync,
  sortWindowsDrivesCjs,
  sanitizeDriveLettersListCjs,
  streamExtentToFdSync,
  streamExtentToFdAsync,
  recoverFilesImpl,
  sanitizeWinFilename,
  withTrailingSep,
  authorizedIpcDevicePaths,
  authorizedIpcFilePaths,
  authorizedIpcFolderRoots,
  registerAuthorizedIpcPath,
  clearAuthorizedIpcPaths,
  isAuthorizedIpcSourcePath,
  collidesWithSourcePath,
  readAlignedResilientFromFhAsync,
  decodeNtfsRunlistCjs,
  parseUsnJournalBufferCjs,
  cancelAndTerminateScanState,
  DEFAULT_MAX_MFT_RECORDS,
  DEFAULT_MAX_HUNT_RECORDS,
  DEFAULT_MAX_HUNT_RECORDS_FULL,
  NTFS_BITMAP_MAX_BYTES,
};
