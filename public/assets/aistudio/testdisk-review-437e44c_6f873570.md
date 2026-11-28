# keykei2010-lang/testdisk: review of commit 437e44c3 (2026-11-28)

Use case: Windows. Compared with commit 452f6b5d (testdisk-review-452f6b5.md).

## Verdict
About 5/10, unchanged (a judgment, not a measurement). A promising beta. Not yet for irreplaceable data.
The video and report fixes are real improvements. The new lost-partition integration adds a serious, conditional risk.

## Last round's problems
| Problem | Status in code |
|---|---|
| Lost-partition search samples large drives | Partly. Found partitions' file records are now read in a drive scan that runs the quick stage. Same stride and 256 GiB cap; LBA 34 added; gaps now warned |
| Video reassembly could alter a good video | Fixed. Originals untouched; result is a separate `_stitched` entry; MP4s with a complete `moov` or not marked truncated are skipped |
| Guessed sizes reported as OK | Fixed for exports: `OK_ESTIMATED_SIZE` / `ESTIMATED_CARVE_SIZE`. Edge: repairing inside the app before export clears the estimate flag |
| Silent listing limits | Mostly fixed. One silent skip remains (below); unreadable folders are also still skipped silently |
| Unpinned tsx in CI | Fixed (`tsx@4.23.15`). The whole job still has `contents: write`; some actions use movable version tags |
| Screenshots / audit notes shipped | Excluded from the app build. Still in the public repo, now including a copy of the previous review |
| Stale release build | Resolved: dev-build release text says it was built from 437e44c3 |

Correction to the previous review: "newest three snapshots per volume" holds for folder/Desktop lookups. The Recycle Bin lookup takes the newest three across all drives.

## New or remaining problems
All from reading code. None reproduced.

### 1. HIGH (new in this commit, conditional): overlapping old and current partitions can corrupt results
- `startDriveScanHandlerImpl` now appends every lost-partition hit to `volumes` (electron/main.cjs ~4100-4125). No overlap check. `isLostPartition` is set but never read.
- `parseMftRecordBuffer` (~1459) assigns each record to the FIRST partition in the list covering its position, not the one being scanned. Listed partitions come first.
- If an old/nested NTFS volume lies inside a current one (leftover from an earlier layout; possibly a disk-image file) and the search hits it, and its old file table is readable:
  - its records get the current partition's start and cluster size, so data locations can be computed wrongly;
  - its `$Bitmap` record can replace the current partition's map (`bitmapByVol.set(volKey, bm)`, ~1700/1751), affecting "verified intact" ratings and Unallocated Only filtering.
- Separate path: NTFS maps are added before FAT32/exFAT maps and the first covering map wins (scannerWorker.cjs ~46-70). A stale NTFS hit overlapping a current FAT32/exFAT volume can override its map.
- Needs the search to hit the old boot sector; on large drives sampling makes that less likely.
- Suggested fix: pass only the partition being scanned (`[part]`) to the record parser; keep overlapping lost volumes out of the current volumes' allocation maps; label their results; add overlap tests.

Related, opt-in only: with Unallocated Only, a cleanly lost partition's in-use clusters (its files) are skipped by the deep scan. Its file records are still listed if readable. Use Whole Volume (the default) for lost partitions.

### 2. HIGH (remaining): lost-partition coverage
Share of 1 MiB boundaries checked on the whole drive is essentially unchanged: about 3.5% at 64 GB, 0.85% at 256 GB, 0.22% at 1 TB (own arithmetic, decimal sizes). A few common positions are always checked. The in-app percentage is of the searched range only (first 256 GiB at most), with a separate cap warning. The search also does not run on a deep-only or resumed scan.

### 3. MEDIUM: shadow-copy lookup can be skipped with no warning
`scanVssSnapshotsForPrefix` returns early if `outList.length >= maxFiles`, before any warning. Both callers pass 5,000 and a list that already holds live files. So a folder or live Recycle Bin with 5,000+ files gets no shadow-copy lookup and no notice.
Fix: count shadow-copy results separately, or warn before returning.

### 4. Other
- Compressed/encrypted NTFS files are flagged but still saved raw (unchanged).
- No drive-imaging feature found (unchanged).
- No evidence seen of testing on real Windows drives.

## Status of the 33 earlier issues
Unchanged overall: 24 fixed in code, 8 partly (5,6,10,12,20,26,30,33), 1 open (32). Issues 5, 6 and 33 saw progress. Not each re-tested from scratch; this round reviewed the changes since 452f6b5d.

## Tests and build
- 35 tests (was 34). The new lost-partition check covers warning messages using a 4 KB file with a pretend 8 GiB size; it does not test finding partitions on a large disk. No overlap test seen in the new tests.
- App and tests not run for this review.
- The CI run page was rate limited. The dev-build release for this commit implies tests and build passed, because the workflow publishes it only after those steps.

## Method and limits
Static reading. Read the app-code and config changes in this commit and the test changes, then traced related paths. Much of the unchanged interface, repair code, FAT/exFAT and Sleuth Kit parsing is still not reviewed in full. Repo notes were not relied on.
