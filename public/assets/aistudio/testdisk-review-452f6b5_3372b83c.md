# keykei2010-lang/testdisk: audit of commit 452f6b5d (2026-11-28)

Use case: Windows. Compared with the 365cfff0 reviews and the 33-issue list (claude/testdisk-issues.md).

## Method and limits
Static reading of the main risk paths (not every line; most UI, repair code, FAT/exFAT parsers and Sleuth Kit parsing were not reviewed in full). Not run locally or on a real drive. The public GitHub Actions page shows run #23 for 452f6b5 succeeded; the workflow runs type check, lint and tests on Windows before building. Runs #20-22 failed. The coverage table below is my own arithmetic model of the probe positions, not a run of the app.

## Verdict
About 5/10 (judgment; earlier 2-3/10). A much stronger beta. Not yet for irreplaceable data.

## New or remaining problems
1. HIGH. Lost-partition search samples large drives (electron/main.cjs ~711-925). Stops at 256 GiB; above 32 MiB it probes 64 KiB steps up to 32 MiB, a few fixed LBAs, then about 2,048-4,096 MiB positions. No warning about gaps found. Share of MiB boundaries checked: 32 GB 7.24%, 64 GB 3.50%, 256 GB 0.85%, 500 GB 0.44%, 1 TB 0.22%, 2 TB 0.11% (of whole drive). Lost-search tests seen use images of 8 MiB or less, which take the full-scan path. Code comment says MiB boundaries across the entire disk. Also, the drive scan reads file records only from table-listed volumes (~4212), so names from a found lost partition are not read there.
2. HIGH (from code, not reproduced). Video reassembly can damage a correctly carved MP4/MOV/M4V/3GP (mediaRepairCjs.cjs stitchFragmentedVideosFromFdCjs; called main.cjs ~4567 after full scans). A block >94% zero, or starting with another file signature, counts as an interruption. If later blocks look like video, the original layout is replaced, the interrupting block is omitted, and blocks not recognised as video may be too. Checksum is recalculated, so the save check would not catch it. Fix: leave structurally complete files alone; offer reassembly as a separate extra file.
3. MEDIUM. sizeEstimated is not used by the save code; a guessed-size carve can be reported OK in the audit report (UI shows Estimated Size and caps score).
4. MEDIUM. Silent listing limits: walkFolderEntries stops at its limit without warning (25,000 folder; 600 per shadow copy, newest 3 snapshots); deleted-file results sliced to 10,000 for folder scans.
5. LOW. CI runs unpinned `npx --yes tsx` in a job with contents: write.
6. LOW. public/assets/aistudio holds screenshots and old audit notes; public/ is normally copied into the build.
7. UNCONFIRMED. dev-build tag points to 452f6b5, but the releases page as fetched showed an older commit.

## Status of the 33 earlier issues
Fixed in code (not verified on real Windows drives): 1,2,3,4,7,8,9,11,13,14,15,16,17,18,19,21,22,23,24,25,27,28,29,31 (24)
Notes: 9 attribute list capped at 256 KiB. 17 made safe by refusing GPT and invalid layouts; no GPT writing. 29 naming fixed; licence duties not checked. Dead unaligned measure helpers remain in main.cjs.
Partly: 5 (finds LBA 2048, see new #1), 6 (guesses now labelled; same guesses; new #3), 10 (flagged, still saved raw), 12 (backend handles sizes; UI parsing not rechecked), 20 (sector retry added; no imaging), 26 (mostly pinned; new #5), 30 (34 tests now load backend; synthetic data), 33 (README improved; partition claim still too strong) (8)
Open: 32, no real Windows drive test evidence seen (1)

## Next
Fix new #1 and #2, then #3 and #4. Test on real Windows drives against known file hashes and official PhotoRec.
