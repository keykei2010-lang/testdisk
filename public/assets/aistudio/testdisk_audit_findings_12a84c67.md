# Code Review & Security/Bug Audit: `keykei2010-lang/testdisk`

- **Repository**: `https://github.com/keykei2010-lang/testdisk`
- **Audited Commit**: `0109af76e9e03d9ab767a5f68aac79b062a655c0`
- **Audit Mode**: Strictly read-only

---

## 1. Executive Summary

### Architecture Overview
This repository implements a Windows-focused data and partition recovery suite built with **React 19 + TypeScript + Vite** (`src/`) and an **Electron + Node.js** desktop backend (`electron/`), packaged as an administrator-elevated portable Windows executable (`requestedExecutionLevel: "requireAdministrator"` in `package.json:31,48`). It provides:
- A browser-compatible in-memory parser, carver, and structural repair engine (`src/engine/*`).
- A native Node/Electron host (`electron/main.cjs`, `electron/scannerWorker.cjs`, `electron/enginesHelper.cjs`, `electron/alignedIoCjs.cjs`, `electron/ntfsLznt1Cjs.cjs`, `electron/mediaRepairCjs.cjs`, `electron/documentRepairCjs.cjs`, `electron/recycleBinCjs.cjs`) that parses NTFS/FAT32/exFAT/MBR/GPT, inspects VSS shadow copies and `$Recycle.Bin`, runs multi-threaded raw sector carving, repairs binary files, and invokes Sleuth Kit (`fls`, `icat`, `mmls`), `fidentify`, and `ffmpeg`/`ffprobe`.

### Positive Safety Controls Observed
- Every raw physical disk and disk-image file descriptor opened in `electron/main.cjs`, `electron/scannerWorker.cjs`, and `electron/enginesHelper.cjs` uses read-only flags (`'r'`).
- MBR partition table writing (`writeMbrPartitionTable` in `src/engine/partitions.ts:698`) modifies only a cloned `Uint8Array` in memory and never writes to physical drives.
- Recovery exports (`recoverFilesImpl` in `electron/main.cjs:6491`) use exclusive staging (`'wx'`), symlink/reparse checks, physical-disk extent matching (`DeviceIoControl`), and 64 KiB Discovery CRC-32 verification.

### Read-Only Verification Results
- **Electron CJS syntax check**:
  ```bash
  for f in /tmp/testdisk-audit/electron/*.cjs; do node --check "$f"; done
  ```
  Exited `0` (`OK` for all 9 `.cjs` files).
- **Type-check / Unit tests**:
  `node_modules` is absent in the checkout and could not be installed under strictly read-only rules, so `npm run lint` (`tsc --noEmit && eslint .`) could not run. Running `tsx --test tests/recoveryEngine.test.ts` exited `1` during ESM resolution:
  ```text
  Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'react' imported from /tmp/testdisk-audit/src/utils/useMediaUrl.ts
  ```

### Primary Risk Themes
1. **Destination path & source-guard defects** block valid exports onto Windows drive roots (`E:\`) and weaken lexical source-overlap checks.
2. **Elevation + subprocess boundaries** pass unguarded local paths / protocol strings into elevated `ffmpeg`/`ffprobe`, trust imported `.tdscan.json` `devicePath` values, and leave Windows reserved-name edge cases open.
3. **Filesystem, carving, and repair bugs** include a silent raw-compressed fallback when NTFS LZNT1 decompression fails, async disk reads lacking bad-sector retry/skip, 32-bit `>>> 3` bitmap overflow > 16 TiB, FAT32 signed shifts + following reallocated chains on deleted files, an infinite loop on negative TAR sizes, and OOM vectors in media/PDF repair.

---

## 2. Findings Grouped by Severity

### Critical

#### 1. Drive-root destination paths fail all exports and weaken lexical source-overlap checks
- **Location**: `electron/main.cjs:6695` (`recoverFilesImpl`), `electron/main.cjs:6612` (`ensureSafeDestDir`), `electron/main.cjs:4387` (`checkSameSourcePaths`)
- **Category**: Safety
- **Issue & Failure Scenario**:
  On Windows, `path.resolve('E:\\')` returns `'E:\\'` (trailing backslash already present). Concatenating `+ path.sep` produces `'E:\\\\'`:
  - At `electron/main.cjs:6695`, `destDir` (`'E:\\Recovered'`) fails `!destDir.startsWith(resolvedRoot + path.sep)` (`'E:\\\\'`) and rejects **every** recovery when the user chooses a drive root (`E:\`), returning `'Blocked invalid destination folder path.'`.
  - Even past line 6695, `electron/main.cjs:6612` evaluates `segRealCmp.startsWith(rootRealCmp + path.sep)` (`'e:\\\\'`), blocking existing subfolders under any drive root (`escaping root directory`).
  - Conversely, in `checkSameSourcePaths` (`electron/main.cjs:4387`), if an active source path `s` is a drive root (`'e:\\'`), `t.startsWith(s + pathApi.sep)` checks `'e:\\\\'` and returns `false` for `'e:\\out.jpg'`, bypassing the lexical prefix check in non-WMI/fallback code paths.
- **Recommended Fix**:
  Normalize directory prefix checks by appending `sep` only when `base` does not already end with `sep`, and rely on `path.relative(root, dest)`:
  ```js
  const withTrailingSep = (p, sep = path.sep) => (p.endsWith(sep) ? p : p + sep);
  ```

#### 2. Elevated `ffmpeg` / `ffprobe` invoked without `-protocol_whitelist`, `-safe 1`, or path validation
- **Location**: `electron/enginesHelper.cjs:760-770,816-830` (`probeVideoFrameWithFfmpeg`), `electron/enginesHelper.cjs:888-900,917-985,1002-1061` (`ffmpegRepairVideoFile`); IPC entry `electron/main.cjs:4807-4831`
- **Category**: Security
- **Issue & Failure Scenario**:
  The desktop app runs with `requireAdministrator`, yet passes `targetPath` / `srcPath` directly after `-i` without a `file:` prefix, `-protocol_whitelist`, or format restrictions. A carved/untrusted file whose bytes parse as an HLS/playlist (`#EXTM3U`) or `.mov` external `dref`/`alis` reference, or a path containing protocol syntax (`http:`, `concat:`, `subfile:`) or starting with `-`, can cause elevated `ffmpeg`/`ffprobe` to read arbitrary local files, make outbound HTTP/SMB connections (leaking NTLM credentials), or misinterpret CLI flags.
- **Recommended Fix**:
  - Pass `'-protocol_whitelist', 'file,pipe'` (or `'pipe'` alone for memory buffer probes) before `'-i'`.
  - Canonicalize and `lstatSync` `srcPath`/`targetPath` to ensure it is a regular local file, prefixing or validating paths so `-` and `scheme:` strings cannot be interpreted by FFmpeg's protocol layer.

#### 3. NTFS LZNT1 decompression failure silently exports raw compressed stream as recovered file
- **Location**: `electron/main.cjs:6927-6959,7002-7042` (`recoverFilesImpl`)
- **Category**: Safety / Parsing
- **Issue & Failure Scenario**:
  When `item.ntfsCompressed` is true and `readOrDecompressNtfsCompressedRunsSync` returns `{ ok: false }` (e.g., corrupted compression unit header or unreadable sector on a deleted file or disk image where `copiedViaLiveOs` cannot apply), `electron/main.cjs:6951-6958` resets `totalWritten = 0`, truncates `dstFd`, and falls through to `if (!decompressedLznt1 && !copiedViaLiveOs)` (`7002`). `streamExtentToFdAsync` then copies raw LZNT1 compressed clusters + sparse zero-filled runs directly into the recovered output file and counts it under `savedCount`.
- **Recommended Fix**:
  If `item.ntfsCompressed` is true and both `decompressedLznt1` and `copiedViaLiveOs` fail, record a recovery failure (`FAIL_LZNT1_DECOMPRESS`) and `continue` rather than falling back to raw compressed `item.runs`.

---

### High

#### 4. Async disk-read helper drops bad-sector retry/skip and pins up to 512 MiB buffers on short reads
- **Location**: `electron/main.cjs:4046-4115` (`readAlignedResilientFromFhAsync`, `readDiskBytesDetailedFromFhAsync`)
- **Category**: Parsing / Safety
- **Issue & Failure Scenario**:
  - Unlike synchronous `readAlignedResilientSync` (`electron/alignedIoCjs.cjs:129`), `readAlignedResilientFromFhAsync` (`4046-4056`) makes a single `fh.read(...)` call and hardcodes `skippedSectors: 0, skippedBytes: 0`.
  - In `readDiskBytesDetailedFromFhAsync` (`4085-4094`), any read exception is caught (`res = null; break;`), immediately aborting the rest of the read on a single bad sector instead of retrying sector-by-sector and zero-filling unreadable sectors, while falsely reporting `badSectors: 0`.
  - Line `4071` allocates `Buffer.allocUnsafe(safeMax)` (up to 512 MiB) upfront and returns `out.subarray(0, outCursor)` (`4108`), keeping the entire 512 MiB `ArrayBuffer` retained in RAM even when only a small read succeeded.
- **Recommended Fix**:
  Implement async sector-by-sector retry/zero-fill inside `readAlignedResilientFromFhAsync` (aborting only on fatal errnos like `ENODEV`/`EACCES`), and copy into a right-sized buffer (or concat chunks) when `outCursor < safeMax`.

#### 5. 32-bit `>>> 3` bitmap indexing overflows on volumes > 16 TiB (4 KiB clusters)
- **Location**: `src/engine/ntfsMft.ts:350,634`; `src/engine/fatExfat.ts:356`; `electron/main.cjs:1763,2023,3363,3427,4596,4612`; `electron/scannerWorker.cjs:54`
- **Category**: Parsing
- **Issue & Failure Scenario**:
  Cluster numbers (`lcn`, `idx`, `clusterIdx`) exceeding `2^32 - 1` (e.g., volumes > 16 TiB with 4 KiB clusters) are truncated to 32-bit unsigned integers by JavaScript's `>>> 3` operator. Byte indices wrap modulo `2^29`, colliding with low cluster bitmap entries and misclassifying allocated/overwritten vs. unallocated clusters.
- **Recommended Fix**:
  Replace `idx >>> 3` and `(idx & 7)` with `Math.floor(idx / 8)` and `(idx % 8)` across all bitmap index calculations.

#### 6. FAT32 `firstCluster` signed 32-bit shift bug & deleted-file reallocation leaks foreign file contents
- **Location**: `src/engine/fatExfat.ts:177,206-224` (`scanFatAndExfatDeletedInBuffer`); `electron/main.cjs:1339,1357-1375` (`scanFat32VolumeFromFd`); `electron/main.cjs:1569,1587-1603` (`scanFat32VolumeFromFdAsync`)
- **Category**: Parsing / Safety
- **Issue & Failure Scenario**:
  1. `(hiCluster << 16) | loCluster` (and `(entry.readUInt16LE(20) << 16) | entry.readUInt16LE(26)`) does not mask the reserved top 4 bits (`& 0x0fff`) and produces signed 32-bit negative integers whenever `hiCluster >= 0x8000`.
  2. When `isDeleted` is true and `readFat(firstCluster) !== 0`, the code flags `overwritten = true` because the cluster chain was reallocated to another file, yet **still** walks the reallocated FAT chain (`while (c >= 2 ...)`) to populate `extents`, causing unrelated live file contents to be exported under the deleted filename.
- **Recommended Fix**:
  Compute `const firstCluster = ((hiCluster & 0x0fff) * 65536) + loCluster;`. When `isDeleted && firstFat !== 0`, do not follow the active FAT chain belonging to another file; mark the entry unrecoverable/overwritten or fall back conservatively only if unallocated sectors remain.

#### 7. Untrusted `.tdscan.json` import lacks schema validation and trusts arbitrary `devicePath` / `runs`
- **Location**: `src/App.tsx:2895-2937` (`handleImportSession`), `electron/main.cjs:4836-4916` (`win:read-disk-bytes`), `electron/main.cjs:5506-5552` (`win:recover-files`)
- **Category**: Security / UI
- **Issue & Failure Scenario**:
  `handleImportSession` parses user-supplied JSON and casts items directly to `ExplorerFileItem` with no runtime field checks (`filename`, `extension`, `headerSampleHex`, `sourceRef`). Missing fields crash UI rendering, and a crafted `.tdscan.json` setting `sourceRef.devicePath` to an elevated-only file (e.g., `C:\Windows\System32\config\SAM`) causes the admin-privileged Electron backend to read or export arbitrary local files during preview or recovery.
- **Recommended Fix**:
  Validate every field of imported `.tdscan.json` items strictly, and enforce in `electron/main.cjs` that `devicePath` matches a known physical drive, volume path, or user-picked disk image/folder within the current session.

#### 8. Infinite loop on negative octal TAR entry sizes in deep scanner
- **Location**: `electron/scannerWorker.cjs:634-638` (`measureTarFromFd`)
- **Category**: Parsing
- **Issue & Failure Scenario**:
  `parseInt(sizeOct || '0', 8)` parses negative octal strings such as `'-1000'` as `-512`, yielding `dataBlocks = -512` and `pos += 512 + dataBlocks` (`pos += 0`), causing an infinite `while` loop that permanently hangs the scanner worker thread.
- **Recommended Fix**:
  Validate `sizeOct` strictly against `/^[0-7]+$/` and enforce `entryBytes >= 0 && Number.isFinite(entryBytes)` before computing `dataBlocks`.

#### 9. Electron `BrowserWindow` runs with `sandbox: false`, no CSP, and no navigation/popup restrictions
- **Location**: `electron/main.cjs:4709-4731` (`createWindow`), `index.html:1-34`
- **Category**: Security
- **Issue & Failure Scenario**:
  `createWindow` sets `sandbox: false`, omits `will-navigate` and `setWindowOpenHandler` handlers, and `index.html` defines no Content-Security-Policy `<meta>` while loading remote Google Fonts (`index.html:23-28`). Any script/HTML injection or external navigation runs unsandboxed with `window.desktopBridge` access in an admin-elevated process.
- **Recommended Fix**:
  Enable `sandbox: true` in `webPreferences`, deny new windows (`win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))`), restrict `will-navigate` to expected origins/local files, and add a strict CSP in `index.html`.

#### 10. `sanitizeWinFilename` misses `"CON .ext"` reserved device names and strips extensions on long names
- **Location**: `electron/main.cjs:169-180` (`sanitizeWinFilename`)
- **Category**: Security / Safety
- **Issue & Failure Scenario**:
  - `.replace(/[. ]+$/, '')` runs only on the end of the whole filename. `"CON .txt"` produces `stem = "CON "` which fails `/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/` (`176`).
  - `.slice(0, 240)` executes **before** character sanitization and extension preservation (`171`), truncating file extensions on long recovered filenames and potentially splitting UTF-16 surrogate pairs.
- **Recommended Fix**:
  Sanitize control/forbidden characters first, split stem and extension, trim trailing dots/spaces from the stem as well, test Win32 reserved names against the trimmed stem, and truncate only the stem at valid code-point boundaries while preserving the extension.

#### 11. Memory exhaustion (OOM) risks in `mediaRepairCjs.cjs`, `ntfsLznt1Cjs.cjs`, and PDF xref repair
- **Location**: `electron/mediaRepairCjs.cjs:817,1058-1072`; `electron/ntfsLznt1Cjs.cjs:193,260`; `src/engine/documentRepair.ts:652-687`; `electron/documentRepairCjs.cjs:424-441`
- **Category**: Parsing
- **Issue & Failure Scenario**:
  - `mediaRepairCjs.cjs:817` calls `fullWin.readSlice(ftypBox.offset, ftypBox.size)` with no upper limit on `ftypBox.size`; a crafted `ftyp` size up to `fileSize` can allocate hundreds of megabytes.
  - `mediaRepairCjs.cjs:1058-1072` collects all `00 00 01` / `00 00 00 01` start-code offsets across up to 192 MiB into `scOffsets`; random binary data containing dense false-positive patterns allocates millions of objects and OOMs.
  - `ntfsLznt1Cjs.cjs:193,260` trusts caller-supplied `compressionUnitClusters` directly from IPC (`win:read-disk-bytes`) without clamping; a huge value causes `Buffer.alloc(physBytesTotal)` to throw `RangeError` or OOM.
  - `documentRepair.ts:652-687` & `documentRepairCjs.cjs:424-441` allow `maxObjNum < 5_000_000`; a single `4999999 0 obj` match generates a 5-million-entry xref table string in memory.
- **Recommended Fix**:
  Cap `ftypBox.size <= 1048576`, stream/process Annex-B NAL start codes without materializing all offsets in an array, clamp `compressionUnitClusters` (`<= 256`) inside `ntfsLznt1Cjs.cjs`, and cap PDF `maxObjNum` reasonably (or write sparse xref subsections).

---

### Medium

#### 12. Scan cancellation and app shutdown do not terminate blocked `Worker` threads or hung `icat` processes
- **Location**: `electron/main.cjs:5488-5500` (`win:cancel-drive-scan`), `electron/main.cjs:5615-5617` (`window-all-closed`), `electron/main.cjs:6175-6252` (`startDriveScanHandlerImpl`); `electron/enginesHelper.cjs:380-474` (`extractTskInodeToFile`)
- **Category**: Concurrency
- **Issue & Failure Scenario**:
  `win:cancel-drive-scan` only updates `Atomics.store(state.ctrl, 0, 2)` without tracking or calling `worker.terminate()`, and `window-all-closed` quits without tearing down active workers or location scans. `extractTskInodeToFile` also spawns `icat` with no timeout. Workers blocked in synchronous `fs.readSync` on failing drives or stalled `icat` processes remain orphaned holding raw device handles.
- **Recommended Fix**:
  Keep worker references in `state.workers`, call `worker.terminate()` if workers fail to exit cleanly within a short grace period on cancel/quit, and enforce a timeout/cancellation signal in `extractTskInodeToFile`.

#### 13. 32-bit overflow bugs in MP4 `sampleRate`, `duration`, and 64-bit `mdat` patching
- **Location**: `src/engine/mp4Repair.ts:592,1065,1078,1297,1377,1428`; `electron/mediaRepairCjs.cjs:592,611,624,796-797,1157`; `src/engine/videoCarver.ts:399-403`
- **Category**: Parsing
- **Issue & Failure Scenario**:
  - `(sampleRate << 16) >>> 0` overflows 16.16 fixed-point representation for `sampleRate >= 65536` (e.g., 96 kHz AAC).
  - `tkhd`, `mdhd`, and `mvhd` v0 fields truncate `duration` to 32 bits on long or high-timescale recordings.
  - Truncated trailing `mdat` patching overwrites the 32-bit size at `truncatedAt` even when the box is a 64-bit extended atom (`size === 1` + 8-byte `largesize`).
- **Recommended Fix**:
  Clamp fixed-point `sampleRate`, emit v1 (`version = 1`) 64-bit `mvhd`/`tkhd`/`mdhd` boxes when `duration > 0xffffffff`, and check for `size === 1` to patch the 64-bit `largesize` at `truncatedAt + 8`.

#### 14. JPEG structural repair misses `0xFF 0xFF 0xD9` EOI markers and appends `0xFFD9` blindly
- **Location**: `src/engine/imageRepair.ts:187-189,392-404`; `electron/mediaRepairCjs.cjs:1518-1521`
- **Category**: Parsing
- **Issue & Failure Scenario**:
  - `imageRepair.ts:187-189` skips `p += 2` when encountering `0xFF 0xFF` fill bytes, stepping past the second `0xFF` in `0xFF 0xFF 0xD9` and missing the EOI marker.
  - When no `0xFFDA` (SOS) marker is found, `imageRepair.ts:392-404` and `mediaRepairCjs.cjs:1518-1521` unconditionally append `0xFF 0xD9` even when the file lacks SOI (`0xFFD8`), SOF, or DQT markers.
- **Recommended Fix**:
  Advance `p += 1` on `next === 0xff` in entropy scanning, and require `info.hasSoi` plus valid header markers before appending `0xFFD9`.

#### 15. PSB 64-bit layer length drops high bits; GPT allows `headerSize < 20`; MBR writer turns `0x00` into `0x83`
- **Location**: `src/engine/documentRepair.ts:573`; `electron/documentRepairCjs.cjs:379`; `src/engine/partitions.ts:397,502,758`
- **Category**: Parsing / Safety
- **Issue & Failure Scenario**:
  - PSB (`version === 2`) stores an 8-byte big-endian layer length, yet `documentRepair.ts:573` and `documentRepairCjs.cjs:379` read/write only `pos + 4` (low 32 bits), corrupting or ignoring files with high bits set.
  - `partitions.ts:397,502` uses `headerSize || 92` without rejecting `headerSize < 92` (e.g., `headerSize = 8` allows zeroing bytes 16..19 past `headerCopy.length`).
  - `partitions.ts:758` computes `parseInt(part.typeCode, 16) || 0x83`, converting an explicit `0x00` partition type to Linux `0x83`.
- **Recommended Fix**:
  Read/write 64-bit PSB section lengths, reject GPT headers with `headerSize < 92 || headerSize > 512`, and check `!Number.isNaN(parsed)` instead of truthiness (`|| 0x83`).

#### 16. NTFS runlist limits silently truncate large fragmented files; USN parser drops 48-bit ref upper bits
- **Location**: `src/engine/ntfsMft.ts:114`; `electron/main.cjs:2233,2259-2260,2525`
- **Category**: Parsing
- **Issue & Failure Scenario**:
  `decodeNtfsRunlist` stops at `2048` (`ntfsMft.ts:114`) or `4096` (`main.cjs:2233`) extents without marking the attribute truncated (`ntfsMft.ts` / browser UI). Additionally, `parseUsnJournalBufferCjs` (`2259-2260`) and `parentRecord` (`2525`) read only 32-bit MFT indices, discarding bits 32..47 of the 48-bit NTFS file reference.
- **Recommended Fix**:
  Propagate a `runlistTruncated` flag onto the parsed entry's `truncated` / `details` fields and decode full 48-bit MFT record numbers (`low + mid * 4294967296`).

#### 17. Video stitching omits `-stitched` batch emission in TS, skips > 512 MiB videos, ignores read errors, and is $O(N^2)$
- **Location**: `src/engine/signatures.ts:2738-2744`; `electron/mediaRepairCjs.cjs:1852,1938-1944,2061-2071`; `src/engine/videoCarver.ts:270-296`
- **Category**: Parsing / Performance
- **Issue & Failure Scenario**:
  - `carveDiskBufferAsync` (`signatures.ts:2738-2744`) calls `stitchFragmentedVideosInBuffer` after the final `flushBatch()` without pushing newly generated `-stitched` candidates to `onBatch`.
  - `mediaRepairCjs.cjs:1852` skips truncated videos > 512 MiB, `1938-1944` scans `nonVidRanges` linearly per 4 KiB step ($O(M \times N)$), and `2062-2071` ignores `rd.error` in `stitchFragmentedVideosFromFdAsyncCjs`.
- **Recommended Fix**:
  Emit stitched additions via `onBatch`, sort non-video ranges for binary search, check `rd.error`, and surface diagnostics when a truncated video exceeds stitching limits.

#### 18. UI/React concurrency races, missing unmount guards, and synchronous `URL.revokeObjectURL`
- **Location**: `src/App.tsx:1311-1341,215-218,4623`; `src/App.tsx:2500-2501,2609-2610,2725-2726,2766-2767,2887-2888`; `src/components/RecoveryModal.tsx:846-847`; `src/components/MediaRepairLab.tsx:392-393,441-442`; `src/components/ExplorerInspector.tsx:462-463`
- **Category**: Concurrency / UI
- **Issue & Failure Scenario**:
  - `runNativeStreamingScan` (`App.tsx:1311-1340`) awaits `bridge.readDiskBytes` (`1323`) *before* setting `activeNativeScanIdRef.current` (`1340`), allowing overlapping drive clicks to interleave two scans.
  - `FileThumbnail` (`App.tsx:215-218`) calls `queueMicrotask(() => setHydratedThumb(...))` without an `active` unmount guard.
  - Footer Stop button (`App.tsx:4623`) is gated behind `{useNativeScan && ...}`, leaving long in-memory scans without a Stop control.
  - Nine download handlers revoke `URL.createObjectURL(url)` synchronously right after `a.click()`, risking aborted downloads before Chromium opens the blob stream.
- **Recommended Fix**:
  Use a monotonic scan-request token across `await readDiskBytes`, add an unmount flag to `FileThumbnail`'s microtask, wire Stop for in-memory carving, and defer `URL.revokeObjectURL` via `setTimeout(..., 1000)`.

#### 19. `win:relaunch-admin` fails when Electron is run unpackaged
- **Location**: `electron/main.cjs:4787-4793`
- **Category**: Build / Runtime
- **Issue & Failure Scenario**:
  `Start-Process -FilePath $env:TD_RELAUNCH_EXE -Verb RunAs` launches `process.execPath` with no `-ArgumentList`. In unpackaged dev launches (`electron .`), elevated `electron.exe` starts without the app script path.
- **Recommended Fix**:
  When `process.defaultApp` is true, pass `process.argv.slice(1)` via `-ArgumentList`.

#### 20. `recoverFilesImpl` compares `devicePath === lexicalCandidate` before magic-byte extension rewrite
- **Location**: `electron/main.cjs:6713-6720` vs `6743-6746,6865-6868,7045-7051`
- **Category**: Safety
- **Issue & Failure Scenario**:
  The single-file collision check against `item.devicePath` (`6713-6720`) executes before `detectMagicExtFromHeadCjs` rewrites `.bin`/extensionless `correctedName`. Although `commitStageNoReplaceSync` (`6450`) safely auto-renames rather than overwriting, the check misses exact rewritten-name collisions with active source files.
- **Recommended Fix**:
  Re-check canonical path / inode equality against `item.devicePath` using the final `correctedName` prior to `commitStageNoReplaceSync`.

---

### Low

#### 21. `package.json`, `tsconfig.json`, `eslint.config.js`, and CI workflow hygiene issues
- **Location**: `package.json:13,54-74`, `tsconfig.json:19`, `eslint.config.js:11-15`, `.github/workflows/build-windows.yml:10,29-37,97-105`
- **Category**: Build
- **Issue & Failure Scenario**:
  - `electron` and `electron-builder` are missing from `devDependencies` (breaking `npm install && npm run dist:win` without manual `npm install --no-save`), while dev/build packages (`typescript`, `eslint`, `vite`, `@types/react`, etc.) sit in `dependencies`.
  - `tsconfig.json` includes only `["src"]`, skipping type-checking for `tests/recoveryEngine.test.ts` and `vite.config.ts`; `eslint.config.js` gives `tests/` `globals.browser` instead of `globals.node`.
  - `.github/workflows/build-windows.yml` grants `permissions: contents: write` to branch pushes, runs lockfile-bypassing `npm install --no-save` after `bun install --frozen-lockfile`, and force-pushes `dev-build` tags.
- **Recommended Fix**:
  Pin `electron` and `electron-builder` in `devDependencies`, move build/lint tools to `devDependencies`, cover `tests/` + `vite.config.ts` with proper TS/ESLint environment overrides, and separate tag-publishing permissions.

#### 22. `probeVideoFrameWithFfmpeg` caps stdin at 16 MiB and ignores non-zero exit codes
- **Location**: `electron/enginesHelper.cjs:742-745,778,839,844-847`
- **Category**: Parsing
- **Issue & Failure Scenario**:
  Buffer probes pipe only the leading 16 MiB (`744`), failing on MP4s with trailing `moov` atoms; stdout caps (`1 MiB` / `2 MiB`) silently truncate output, and `ffmpeg`'s `close` listener returns partial chunks even when exit `code !== 0`.
- **Recommended Fix**:
  Check `code === 0` before returning thumbnails, validate JPEG EOI, and avoid truncating FFprobe JSON mid-stream.

---

### Info / Cleanup

#### 23. Leftover GNU autotools files and ~1.8 MB of scratch assets in `public/assets/aistudio/`
- **Location**: `autogen.sh`, `compile.sh`, `COPYING`, `doc/` (empty); `public/assets/aistudio/` (21 images + 7 `testdisk-*.md` review files)
- **Category**: Build / Hygiene
- **Issue & Failure Scenario**:
  `autogen.sh`, `compile.sh`, and `doc/` remain from upstream GNU TestDisk despite zero C sources. `public/assets/aistudio/` contains scratch screenshots and past review markdown logs requiring custom exclusion hooks in `vite.config.ts:17-28` and `package.json:20`.
- **Recommended Fix**:
  Remove unused autotools artifacts and `public/assets/aistudio/` (along with the temporary exclusion plugin/glob).

---

## 3. Top 5 Highest-Impact Fixes & Missing Test Cases

### Top 5 Highest-Impact Fixes
1. **Fix drive-root trailing-backslash handling** in `electron/main.cjs:6695,6612,4387` so recoveries to `E:\` succeed and drive-root overlap checks work properly.
2. **Harden elevated `ffmpeg`/`ffprobe` invocations** in `electron/enginesHelper.cjs:760-1061` with `-protocol_whitelist file,pipe`, `-safe 1`, and canonical file validation.
3. **Remove the silent raw-compressed fallback on NTFS LZNT1 failures** (`electron/main.cjs:6951-7032`) and implement sector-by-sector retry/skip + bounded buffers in `readAlignedResilientFromFhAsync` / `readDiskBytesDetailedFromFhAsync` (`electron/main.cjs:4046-4115`).
4. **Fix 32-bit `>>> 3` cluster-bitmap math and FAT32 signed-shift / reallocated-chain bugs** in `src/engine/ntfsMft.ts`, `src/engine/fatExfat.ts`, `electron/main.cjs`, and `electron/scannerWorker.cjs`.
5. **Harden Electron `BrowserWindow` (`sandbox: true`, CSP, navigation/popup locks)**, validate `.tdscan.json` imports (`src/App.tsx:2895`), and fix `sanitizeWinFilename` (`electron/main.cjs:169`).

### Missing Test Cases
1. **Drive-root export & guard**: `recoverFilesImpl` and `checkSameSourcePaths` with `targetRoot = 'E:\\'` and existing subfolder `'E:\\Recovered'`.
2. **NTFS LZNT1 failure handling**: `recoverFilesImpl` when `ntfsCompressed: true` and an LZNT1 chunk is corrupted (asserts clean failure instead of writing raw compressed bytes).
3. **Async bad-sector handling**: `readDiskBytesDetailedFromFhAsync` hitting simulated `EIO` mid-read (asserts sector-level zero-fill and `badSectors` count).
4. **>16 TiB cluster bitmaps & FAT32 deleted reallocation**: cluster bitmap lookup at `lcn = 0x1_0000_0005` (`> 2^32`); FAT32 `hiCluster >= 0x8000`; deleted FAT32 entry whose `firstCluster` was reallocated (`firstFat !== 0`).
5. **Malformed/hostile inputs**: negative octal size in `measureTarFromFd`, `CON .txt` and 250-char names in `sanitizeWinFilename`, oversized `ftyp` / `5_000_000` PDF object IDs, and malicious `.tdscan.json` imports.
