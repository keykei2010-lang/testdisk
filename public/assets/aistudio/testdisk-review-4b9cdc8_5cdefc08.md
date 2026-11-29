# keykei2010-lang/testdisk: review of commit 4b9cdc87 (2026-11-29)

Use case: Windows. Compared with commit 437e44c3 (testdisk-review-437e44c.md).
Covers 03d55641 (large change) and 4b9cdc87 (one line added to a test; no app code).

## Verdict
About 5/10, unchanged (a judgment, not a measurement). Several real fixes, offset by new problems. Not yet for irreplaceable data.

## Last review's problems
| Problem | Status in code |
|---|---|
| Old/overlapping partitions corrupt current results | Fixed. Record reader gets only the partition being scanned (`[part]`); maps of lost volumes overlapping listed ones are excluded; non-overlapping lost maps are ordered after listed ones; results labelled and label reaches the list. Remaining: overlapping old files are still rated from their own old map (can show "verified intact"); overlap is only checked against listed partitions the app recognises |
| Lost-partition coverage | Improved, still sampled. 16,384 MiB probes (was 2,048), backup GPT read, probe after each found partition. Still stops at 256 GiB (backup GPT entries excepted). Search now also runs on deep-only/resumed scans |
| Shadow-copy lookup silently skipped | Fixed (own result count). Newest 3 per drive, 12 in full mode. Still silent: unreadable folders inside snapshots; a failed or timed-out (15 s) PowerShell query returns an empty list |
| Unreadable folders silent | Fixed for live folder and Recycle Bin listings |
| Estimate mark lost on in-app repair | Fixed |

Whole-drive share of MiB boundaries in the main sweep (own arithmetic, decimal sizes; special probes extra):
32 GB 50% | 64 GB 25% | 256 GB 6.7% | 500 GB 3.4% | 1 TB 1.7% | 2 TB 0.86%.

## New problems
### 1. HIGH: header check dropped for most full-drive-scan filesystem results
- The drive scan passes `skipHeaderSample: true` for NTFS, FAT32 and exFAT (main.cjs ~4673-4708). Affected entries get `discoveryCrc32: 0`.
- `hydrateEntryHeaderSamplesSync` is called only by the folder/Recycle Bin hunt (~2985, ~3007). The preview loads bytes but never sets the checksum.
- `recoverFilesImpl` runs the check only `if (item.discoveryCrc32)`; otherwise the row is `SIZE_OK_NO_CRC` and the file is saved.
- Effect: if the data changes between scan and save, this check no longer catches it. Not affected: carved results, small files stored inside the NTFS record, Recycle Bin `$I` stubs, hydrated hunt results. Sleuth Kit rows were not part of this change.
- The inspector shows "64 KiB Discovery CRC-32 0x00000000" for these (`!== undefined` test).
- Fix: capture a checksum at scan time for these entries. Computing it only at save time would not detect earlier changes. Never display 0 as a checksum.

### 2. HIGH when the filter is on: "Hide duplicate files" hides different files
- Without a sample, App.tsx (~1165) sets the fingerprint to `${size}:0:0`.
- The filter keeps one item per fingerprint, so all unsampled files of the same size collapse into one, whatever their content or type.
- Hidden items drop out of the visible list, so select-all-visible misses them. Off by default.
- Fix: no fingerprint when there is no sample.

### 3. MEDIUM-HIGH: NTFS backup boot sector reported as a lost partition
- New: after each found partition, probe `start + recorded size` (main.cjs `pushFound`).
- NTFS records one sector fewer than its partition; the last sector holds a copy of the boot sector. So the probe reads that copy and it passes as a new NTFS partition. No filter found; the UI de-duplicates only by exact start sector.
- Expected for NTFS partitions whose end is inside the searched 256 GiB, including healthy ones: a false "Deleted / Lost" entry, and in the drive scan an overlap warning. Overlap isolation keeps its map out of filtering. I found no path from it to a partition-table write (restore applies to loaded images, which use other analysis code).
- Evidence: code reading; a blank 64 MiB image formatted with ntfs-3g `mkntfs` (131,072 sectors; recorded total 131,071; last sector identical to the first); [Microsoft KB Q153973, archived](https://jeffpar.github.io/kbarchive/kb/153/Q153973/) and [NTFS.com](http://ntfs.com/ntfs-partition-boot-sector.htm) place the copy at the end. Not run in the app or on Windows-formatted media. The tests' hand-made NTFS volumes that I checked have no backup sector.
- Fix: recognise the sector at `start + total*bps` as the backup of that volume; probe for the next partition after it.

### 4. LOW-MEDIUM
- The lost-partition search runs before the scan's first progress update and has no pause/cancel checks. The UI also starts a second, separate search at the same time. It may cause a noticeable delay on slow drives (not measured).

## Other
- Deep-scan first-byte shortcut: compared with the signature branches; all 37 first-byte values they test are listed. ftyp (offset 4) and tar (offset 257) are handled separately. No missing type found.
- Interface speed changes (windowed lists, batching): read, not run or measured.
- Still open: compressed/encrypted NTFS saved raw; no drive imaging found; no evidence seen of real Windows drive tests.
- Public repo still holds screenshots (one added) and review copies, including the last review. Excluded from the app build by config. Screenshots not opened.
- 33 earlier issues: not re-counted this round (last count: 24 fixed in code, 8 partly, 1 open). New problem 1 weakens save verification, which that count did not include.

## Tests and build
- 38 tests (was 35). Not run for this review.
- `dev-build` tag points to 4b9cdc87, and the workflow moves it only after tests and build. The release page, as fetched, still said it was built from 437e44c3; the Actions page as fetched showed nothing newer than #23. So a published download of this version is unconfirmed.

## Method and limits
Static reading of this round's changes to app code (main process, scanner worker, interface), selected tests, and related paths. Not every test line was read. Unchanged code was not fully re-reviewed.
