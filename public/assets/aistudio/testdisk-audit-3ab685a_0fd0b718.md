# TestDisk repository audit

**Repository:** [keykei2010-lang/testdisk](https://github.com/keykei2010-lang/testdisk)  
**Reviewed revision:** [`3ab685a0273c6be7a8da2c53d9f1c8c06c7823ce`](https://github.com/keykei2010-lang/testdisk/commit/3ab685a0273c6be7a8da2c53d9f1c8c06c7823ce) on `master`  
**Review date:** 2026-11-30

## Executive summary

The highest-priority defect is the Windows destination guard. It can approve a folder on a separate drive letter even when a junction or mounted folder sends the actual write back to the disk being recovered. Recovery exports also use predictable staging filenames and can replace existing output. Fix these write paths before relying on the app to recover data from the only copy of a damaged disk.

React and TypeScript handle browser workflows and in-memory analysis. The Electron main process handles Windows device I/O, recovery writes, and external engines. Worker threads handle deep carving. The MBR restore action patches an in-memory copy and checks the primary GPT signature, protective MBR, partition bounds, and overlap. The raw scan paths reviewed open device handles for reading.

| Verification | Result |
| --- | --- |
| Local syntax checks | `node --check` on all nine Electron `.cjs` files and `sh -n` on both shell scripts. All exited `0`. Exact stdout and stderr were empty. |
| Lint and unit tests | The existing Windows CI job for this SHA reports success for the combined type-check, ESLint, and unit-test step. The suite creates and deletes fixtures, so it was not run locally during the read-only audit. |
| Windows packaging | The same CI job reports successful engine download and hash verification, Windows packaging, and artifact upload. |
| Scope | Static source review. Windows hardware, mount topology, and packaged Electron behavior were not exercised locally. No repository files or state were changed. |

[Windows CI job](https://github.com/keykei2010-lang/testdisk/actions/runs/46415638349/job/141837492868)

## Critical

### C1. Recovery can write back onto the physical disk being scanned

**Category:** Safety  
**Location:** `electron/main.cjs:3439–3453` (`resolveBackingPhysicalDrive`), `electron/main.cjs:4044–4072,4116–4133` (`checkSameSourcePaths`), `electron/main.cjs:5642–5665,5679–5688,5706–5715` (recovery and save handlers).

**Failure scenario.** The guard resolves the destination lexically and queries `Get-Partition` using its first drive letter. A mount point or junction can redirect the path to a disk that differs from the root drive. The guard can positively identify the wrong disk and approve writes that overwrite deleted clusters on the source. Text reports, binary saves, and repaired-media saves use the same resolver.

**Recommended fix.** Resolve the actual destination through an opened directory or file handle, map its volume to every backing disk extent, and compare those identities against the source. Validate the final output parent, including existing descendants and staging directories. Keep unknown identity distinct from verified separation. [Windows volume disk extents](https://learn.microsoft.com/en-us/windows/win32/api/winioctl/ni-winioctl-ioctl_volume_get_volume_disk_extents)

## High

### H1. Recovery can truncate existing files before committing an export

**Category:** Safety  
**Location:** `electron/main.cjs:6539–6549,6563–6602,6641–6664,6775–6776,6976–6977,7027–7044` (`recoverFilesImpl`, `resolveUniqueDestPath`, `backupUntouchedBeforeRepair`), `electron/enginesHelper.cjs:374–389` (`extractTskInodeToFile`).

**Failure scenario.** The collision check examines the final filename, but writes open a predictable `.partial` sibling with truncation enabled. A leftover partial file can be lost, and concurrent exports can choose the same names. An existing junction beneath the destination root survives the lexical containment check. Each run also replaces the fixed `Recovery-Audit-Report.txt`.

**Recommended fix.** Use exclusively created, operation-owned staging files in verified directories. Commit with a Windows no-replace operation or an explicit overwrite decision. Extend the same rules to backups and audit reports.

### H2. The elevated IPC bridge trusts renderer-supplied paths

**Category:** Security  
**Location:** `package.json:30–48` (Windows and portable elevation), `electron/main.cjs:4456–4477` (`createWindow`), `electron/main.cjs:4952–5029,5622–5665` (`win:read-disk-bytes`, `win:recover-files`), `electron/preload.cjs:3–50,93–95` (bridge), `index.html:3–28` (document head).

**Failure scenario.** Context isolation is enabled and Node integration is disabled. The renderer sandbox is explicitly disabled, and the window has no navigation allowlist, popup policy, or CSP. The read and recovery handlers accept renderer-supplied paths and run with elevated privileges. They have no sender authentication or binding to user-approved source and destination handles. Untrusted code running in a renderer that receives the bridge can therefore cross the privilege boundary.

**Recommended fix.** Run the UI without elevation and broker only the privileged disk operations. Enable sandboxing and CSP, restrict navigation and popup creation, and validate the sending frame. Keep approved handles or opaque IDs in the main process and enforce request schemas and byte budgets. [Electron IPC sender guidance](https://www.electronjs.org/docs/latest/tutorial/security#17-validate-the-sender-of-all-ipc-messages)

### H3. A portable build can launch a replaced engine as administrator

**Category:** Security / Build  
**Location:** `electron/enginesHelper.cjs:46–70,117–140,203–216` (`getCandidateEngineDirs`, `findBinary`, `execBinaryText`), `BUILD_WINDOWS.md:9–10` (portable extraction), `.github/workflows/build-windows.yml:39–72` (engine verification).

**Failure scenario.** CI verifies the engine download archives. The elevated application accepts an executable in the adjacent `resources/engines` directory based on existence. A portable ZIP extracted into a user-writable directory can therefore run a replaced engine with elevated privileges.

**Recommended fix.** Run parsing engines without elevation. Use an integrity-protected location and a trusted manifest for any binary that still requires privileged execution. Resolve Windows system utilities to trusted absolute paths.

### H4. Browser folder export overwrites existing destination files

**Category:** Safety  
**Location:** `src/components/RecoveryModal.tsx:81–95,363–369,424–451` (`makeUniqueArchivePath`, browser branch of `handleSave`).

**Failure scenario.** The naming set tracks only files emitted by the current operation. An existing file or `_original` backup from an earlier run is opened and replaced when the writable stream closes. Case-only names can collide on a case-insensitive destination.

**Recommended fix.** Reserve names against existing directory entries and follow destination case rules. Choose an unused name or obtain an explicit replacement decision.

### H5. Small images lose source identity, and desktop downloads bypass the guard

**Category:** Safety  
**Location:** `src/App.tsx:1061–1080,1591–1615,2434–2446,2501–2510` (`startFreshScanState`, `handleOpenDiskPicker`, `handleDownloadRepairedImg`, `handleDownloadSingleFile`), `src/components/RecoveryModal.tsx:288–327,748–755` (`handleSave`), `electron/main.cjs:5679–5688` (`win:save-text-report`).

**Failure scenario.** The desktop picker obtains the source path, then loading a small image into memory clears `scannedDevicePath`. Report writes can reach the main process with an empty source list. Repaired images, ZIP exports, and single-file blob downloads bypass the desktop guard entirely. Those flows allow a source-side destination.

**Recommended fix.** Keep source identity with the scan independently of its read mode. Use the same main-process destination check for every desktop export.

### H6. Compressed NTFS exports can be short and still count as verified

**Category:** Parsing / Safety  
**Location:** `electron/ntfsLznt1Cjs.cjs:235–269,303–309` (`processNtfsCompressedUnitsFromFdSync`), `electron/main.cjs:6808–6810,6888–6895,6911–6935` (`recoverFilesImpl`).

**Failure scenario.** The decompressor can exhaust its runs early and return success after emitting some bytes. Recovery exempts that output from the short-read rejection and counts it as verified after computing a new CRC without comparing it to the discovery CRC. The live-OS copy branch shares the verification shortcut. Out-of-range compressed reads can also leave zero-filled input with no bad-range record.

**Recommended fix.** Require exact logical byte coverage for a complete export, record missing ranges, and mark partial output explicitly. Reserve “verified” for comparison against an independent expected value.

### H7. Corrupt NTFS run counts can stall recovery and wrap bitmap lookups

**Category:** Parsing / Concurrency  
**Location:** `electron/main.cjs:2184–2216,3340–3359,3404–3424` (`decodeNtfsRunlistCjs`, `finalizeNtfsMftMetadata`, `finalizeNtfsMftMetadataAsync`), `src/engine/ntfsMft.ts:70–117,339–356` (`decodeNtfsRunlist`, `checkClustersAgainstBitmap`), `electron/scannerWorker.cjs:45–68` (`checkOffsetAllocation`).

**Failure scenario.** The decoder adds runs before reliably constraining their lengths against VCN and volume geometry. Bitmap verification then iterates over every claimed cluster, even past the available bitmap, without yielding inside a run. Separately, `lcn >>> 3` reduces the cluster number to 32 bits before indexing. On sufficiently large volumes it reads bits from the wrong region and can suppress unallocated results.

**Recommended fix.** Decode with `BigInt` and validate VCN and LCN spans before converting to safe integers. Check bitmap ranges in bounded blocks with cancellation checkpoints. Use arithmetic division for byte indexes.

### H8. Video preview can write to the source disk without an export

**Category:** Safety  
**Location:** `src/components/ExplorerInspector.tsx:211–245` (focused-video probe effect), `electron/main.cjs:4554–4572` (`win:probe-video-preview`), `electron/enginesHelper.cjs:714–725,811–817` (`probeVideoFrameWithFfmpeg`).

**Failure scenario.** Selecting a recovered video can automatically start a buffer-backed preview. The helper writes that buffer to `os.tmpdir()` without the destination check used by media repair. Preview alone can allocate clusters on the source if that disk holds the Windows temporary directory.

**Recommended fix.** Stream bounded inputs to a low-privilege decoder where possible. Pass source identity through the preview call and require an approved staging volume when a seekable file is necessary.

## Medium

| Finding | Category and location | Failure scenario and recommended fix |
| --- | --- | --- |
| **M1. Malformed GPT entries can drive a large allocation** | Parsing · `electron/main.cjs:752–784` (`detectVolumesFromDisk`) | The entry count is capped, but the on-disk entry size is effectively bounded only by device length. A corrupt GPT on a large drive can trigger a large allocation and synchronous read. Validate entry size, table and header CRCs, and safe LBA arithmetic. Read bounded slices. |
| **M2. In-memory MBR restore assumes 512-byte geometry** | Safety / Parsing · `src/engine/partitions.ts:322–329,490–495,698–713` (`analyzeDiskImage`, `writeMbrPartitionTable`), `src/App.tsx:575–587,2214–2235` (`canRestoreMbr`, `handleRestorePartitionToMbr`) | A 4Kn MBR image is read at the wrong byte offsets. A damaged 4Kn GPT image without its protective MBR can evade the analysis and writer GPT checks. Verify logical sector geometry and the primary and backup GPT locations before patching. |
| **M3. Native USN v3 records use v2 field offsets** | Parsing · `electron/main.cjs:2219–2259,3293–3308` (`parseUsnJournalBufferCjs`, `scanNtfsMftContiguousAsync`) | Only the filename offsets change for v3. Parent reference, timestamp, reason, and attributes still use the v2 layout. A malformed short record can cross its boundary or throw and cause the caller to drop the slice. Validate version-specific sizes and decode the correct fields and identifier widths. [USN v3 structure](https://learn.microsoft.com/en-us/windows/win32/api/winioctl/ns-winioctl-usn_record_v3) |
| **M4. exFAT directory entries disappear at cluster boundaries** | Parsing · `electron/main.cjs:2022–2057,2069–2091,2169–2172` (`scanExfatVolumeFromFdAsync`), `src/engine/fatExfat.ts:372–398` (`scanExfatPartition`) | Native scanning rejects entry sets split between clusters and discards `NoFatChain` and size when queuing directories. Browser scanning honors contiguous directories only when the first FAT entry is zero, even though stale entries are possible. Carry entry sets across reads and honor the directory stream metadata independently of FAT contents. [Microsoft exFAT specification](https://learn.microsoft.com/en-us/windows/win32/fileio/exfat-specification) |
| **M5. Corrupt NTFS extents can read beyond their partition** | Parsing · `electron/main.cjs:2733–2751` (`parseMftRecordBuffer`), `src/engine/ntfsMft.ts:474–495` (`scanNtfsMftRecordsInBuffer`) | Extents are checked against the device or image end. A bad LCN can point into another volume. The browser path can also leave a zero-filled gap in a full-length buffer. Bound every run to its volume and represent unreadable or unmapped ranges explicitly. |
| **M6. ZIP repair can produce a new directory for corrupt members** | Parsing · `src/engine/documentRepair.ts:225–240,319–365` (`repairZipContainerBuffer`), `electron/documentRepairCjs.cjs:234–259,286–297` (`repairZipContainerCjs`) | A clamped stored member can retain its old nonzero CRC. Clamping compressed bytes can leave an incomplete stream. A reconstructed directory can look valid while extraction fails. Validate members and flag incomplete ones explicitly. |
| **M7. PDF repair trusts the trailer and expands sparse object IDs** | Parsing · `src/engine/documentRepair.ts:609–614,643–692` (`repairPdfBuffer`), `electron/documentRepairCjs.cjs:395–399,417–445` (`repairPdfCjs`) | A plausible `startxref` trailer is accepted without checking its target. One high object number can emit millions of free xref rows during reconstruction. Validate the target and generate bounded sparse subsections. |
| **M8. Stop leaves a separate scan and child processes running** | Concurrency · `src/App.tsx:1481–1507` (`runNativeStreamingScan`), `electron/main.cjs:5604–5615,5842–5864,5948–5953,6093–6119` (cancel handler, `scanLostPartitionsHandlerImpl`, `startDriveScanHandlerImpl`), `electron/enginesHelper.cjs:203–224` (`execBinaryText`) | The renderer launches a separate lost-partition scan while the drive scan also probes. Stop controls only the drive scan, and in-flight `mmls` or `fls` can run until timeout. Run partition discovery once and tie reads and child-process cancellation to the operation and its window. |
| **M9. ZIP export exceeds memory and format limits** | UI / Parsing · `src/components/RecoveryModal.tsx:718–755` (`handleSave`), `src/engine/crc32.ts:32–108` (`createZipArchive`) | Export retains all payloads, allocates a complete ZIP, then creates a copy for download. Classic ZIP offsets and counts wrap past their 32-bit and 16-bit limits. Stream to a verified destination and support ZIP64 or reject oversized jobs before reading. |
| **M10. CSV inventory can be interpreted as spreadsheet formulas** | Security · `src/engine/recoveryHealth.ts:562–611` (`escapeCsvCell`, `buildCsvReport`) | CSV quoting leaves formula-leading filenames, labels, and paths available for spreadsheet interpretation. Emit text-typed cells or offer a spreadsheet-safe CSV mode with raw values preserved separately. |

## Low

| Finding | Category and location | Failure scenario and recommended fix |
| --- | --- | --- |
| **L1. Windows reserved names are handled inconsistently** | Safety · `electron/main.cjs:151–161` (`sanitizeWinFilename`), `src/components/RecoveryModal.tsx:71–95` (`sanitizeFsSegment`, `makeUniqueArchivePath`) | Native export misses Windows-recognized superscript COM/LPT suffixes. The browser and ZIP sanitizer omits device-name checks. Files can fail to save or extract on Windows. Share a Windows-compatible component sanitizer. [Win32 naming rules](https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file) |
| **L2. Failed scan startup leaves a registered scan** | Concurrency · `electron/main.cjs:5923–5936,6208–6227,6420` (`startDriveScanHandlerImpl`) | A scan is registered before opening the source and deleted on normal return paths. A missing device or setup exception can leave a stale entry. Put registration and cleanup under the same outer `try/finally`. |
| **L3. Concurrent builds race to publish the rolling release** | Build · `.github/workflows/build-windows.yml:3–14,97–119` (`build-windows`) | An older non-version build finishing late can replace the tag and assets published by a newer run. Serialize rolling publication and verify the candidate SHA before changing the tag and assets. |

## Info / Cleanup

| Finding | Category and location | Failure scenario and recommended fix |
| --- | --- | --- |
| **I1. Same-disk regressions bypass Windows path resolution** | Build · `tests/recoveryEngine.test.ts:1583–1607` (same-source cases), `tsconfig.json:19` (`include`) | Tests inject a predetermined disk identity or `null`, so they cannot catch C1. The type-check includes `src` while the tests run through `tsx`. Add integration cases using actual Windows volume mappings and type-check the tests in CI. |
| **I2. Legacy native build scripts have no inputs in this tree** | Build · `autogen.sh:2–3` (`autoreconf`), `compile.sh:324–348` (TestDisk `configure`) | The tracked tree has no C sources or Autotools configuration for these scripts to build. Remove the orphaned entry points or document the upstream checkout they require. |
| **I3. The README names a different VSS tool** | Build · `README.md:12,26` (VSS documentation), `electron/main.cjs:3472–3479` (`scanVssSnapshotsForPrefix`) | The README names `vssadmin`. The application queries `Win32_ShadowCopy` through PowerShell CIM. Document the dependency the code uses. |

## Command and archive review notes

The PowerShell call sites reviewed use fixed scripts, interpolate validated drive letters or numeric disk IDs, or pass BitLocker credentials through environment variables. The reviewed Sleuth Kit and FFmpeg invocations use argument arrays. Shell command injection from recovered filenames was not confirmed. The review found no in-app ZIP extraction path. Recovery ZIP creation sanitizes ordinary traversal segments, while ZIP repair preserves member names for downstream consumers.

## Top five highest-impact fixes

1. Resolve source and destination by Windows volume and physical disk identity. Apply the policy to recovery, reports, repaired images, and temporary preview files.
2. Make output creation exclusive and collision-safe. Protect staged files, preserved originals, final exports, and audit reports.
3. Move elevation out of the renderer and media engines. Authorize IPC by sender and main-owned handles, and protect executable integrity.
4. Validate parser geometry and coverage before reading or allocating. Start with GPT entry tables, NTFS runlists and bitmaps, and exFAT directory chains.
5. Tie recovery status to bytes actually recovered and verified. Report short writes, missing extents, substituted bytes, and CRC failures explicitly.

## Missing test cases

- **Windows destination identity:** sibling drive letters on one disk, folder-mounted volumes, junctions at the export root or below it, image aliases and hard links, and network destinations with unknown backing identity.
- **Write collisions:** existing partial files, originals, and reports, concurrent exports, case-only names, and interrupted writes.
- **Elevation and IPC:** rejection of untrusted frames and navigation, source IDs owned by another window, malformed or oversized requests, and engine integrity failures.
- **On-disk metadata:** 4Kn GPT with a damaged protective MBR, oversized GPT entries, NTFS LCNs around 2³², out-of-partition runs, short USN v3 records, and exFAT entry sets spanning clusters with stale FAT values.
- **Output integrity:** short LZNT1 decode, out-of-range compressed runs, ZIP members checked by an independent extractor, sparse PDF object numbering, and ZIP64 boundaries.
- **Lifecycle and scale:** Stop during partition probing and `fls`, window close during recovery, failed device open, rapid source switches, and repeated scans with tens of thousands of results.
