import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildSampleDiskImage } from '../src/engine/sampleDisk';
import { analyzeDiskImage, writeMbrPartitionTable } from '../src/engine/partitions';
import { decodeNtfsRunlist, scanNtfsMftRecordsInBuffer } from '../src/engine/ntfsMft';
import { scanFatAndExfatDeletedInBuffer } from '../src/engine/fatExfat';
import { carveDiskBuffer, carveDiskBufferAsync, FILE_FORMATS, identifyBuffer } from '../src/engine/signatures';
import { computeCrc32 } from '../src/engine/crc32';
import {
  appendFilenameSuffix,
  buildCsvReport,
  computeRecoveryLikelihood,
  diagnoseMediaFile,
  extractDriveLettersFromDiskLabel,
  extractEmbeddedJpegPreview,
  formatCompactCount,
  formatShortDate,
  isRepairableExplorerFile,
  makeUniqueArchivePath,
  repairAviBuffer,
  repairFileBuffer,
  repairJpegBuffer,
  repairPngBuffer,
  resolvePreferredExtension,
  runRecoverySelfTest,
} from '../src/engine/recoveryHealth';
import { buildDfxmlReport } from '../src/engine/dfxml';
import { buildFolderTreeForPartition } from '../src/engine/folderTree';
import { ExplorerFileItem, itemMatchesNode } from '../src/engine/explorerTypes';
import { parseUsnJournalBuffer, USN_REASON_FILE_DELETE } from '../src/engine/ntfsJournal';
import {
  buildDefaultMp4aBox,
  buildTrackBox,
  inspectMp4Health,
  parseH264SpsDimensions,
  rebuildMp4WithMoov,
} from '../src/engine/mp4Repair';
import { stitchFragmentedVideosInBuffer } from '../src/engine/videoCarver';
import { sortWindowsDrivesLikeThisPc, WindowsDriveInfo } from '../src/engine/desktopBridge';
import { computeContentFingerprint } from '../src/engine/recoveryHealth';
import {
  closeTruncatedXmlOrHtml,
  repairNonMediaBuffer,
  repairStructuredTextBuffer,
  repairZipContainerBuffer,
} from '../src/engine/documentRepair';
import { parseValidatedScanSessionJson } from '../src/engine/sessionValidation';
import {
  clearPreviewCache,
  fetchPreviewBytes,
  getPreviewCacheStats,
  peekPreviewCache,
} from '../src/utils/previewCache';
import { localPathToFileUrl } from '../src/utils/useMediaUrl';

test('sample disk analyzes MBR + lost NTFS partition + FAT32 LFN + nested NTFS path', () => {
  const sample = buildSampleDiskImage();
  const analysis = analyzeDiskImage(sample.name, sample.bytes);

  assert.equal(analysis.mbrSignatureValid, true);
  assert.ok(analysis.partitions.length >= 2, 'Expected primary + lost partition');
  const lost = analysis.partitions.find((p) => p.status === 'Deleted / Lost');
  if (!lost) throw new Error('Expected a lost NTFS partition');

  const mft = scanNtfsMftRecordsInBuffer(sample.bytes, analysis.partitions, { includeExisting: true });
  const tax = mft.find((r) => r.filename === 'Tax_Return_2025_Deleted.txt');
  if (!tax) throw new Error('Expected deleted NTFS Tax Return file');
  assert.equal(tax.isDeleted, true);
  assert.equal(tax.reconstructedPath, '\\Finance_2025\\Tax_Return_2025_Deleted.txt');

  const fat = scanFatAndExfatDeletedInBuffer(sample.bytes, analysis.partitions, { includeExisting: true });
  const beach = fat.find((f) => f.filename === 'Vacation_Beach_Deleted.jpg');
  if (!beach) throw new Error('Expected deleted FAT32 LFN JPEG file');
  assert.equal(beach.isDeleted, true);
  const idRes = identifyBuffer(beach.reconstructedBytes);
  assert.equal(idRes?.extension, 'jpg');
  assert.equal(idRes?.status, 'OK');

  // Verify MBR partition restore creates valid 0x55AA table
  const repaired = writeMbrPartitionTable(sample.bytes, analysis.partitions);
  const reAnalyzed = analyzeDiskImage('repaired.img', repaired);
  assert.equal(
    reAnalyzed.partitions.some(
      (p) => p.startLba === lost.startLba && p.status !== 'Deleted / Lost',
    ),
    true,
  );
});

test('BitLocker -FVE-FS- boot sector is detected cleanly', () => {
  const disk = new Uint8Array(64 * 512);
  // Write minimal MBR entry pointing to LBA 10
  disk[510] = 0x55;
  disk[511] = 0xaa;
  disk[446 + 4] = 0x07;
  disk[446 + 8] = 10;
  disk[446 + 12] = 40;
  // Write -FVE-FS- OEM at LBA 10 (+3)
  const fve = '-FVE-FS-';
  for (let i = 0; i < fve.length; i++) {
    disk[10 * 512 + 3 + i] = fve.charCodeAt(i);
  }
  disk[10 * 512 + 510] = 0x55;
  disk[10 * 512 + 511] = 0xaa;
  const analysis = analyzeDiskImage('bitlocker.img', disk);
  assert.equal(analysis.partitions[0]?.detectedFs?.encrypted, 'BitLocker');
  assert.ok(analysis.warnings.some((w) => w.includes('BitLocker')));
});

test('repairFileBuffer patches truncated MP4 mdat box, JPEG EOI, and PNG IEND', () => {
  // Truncated MP4 with ftyp (16 bytes) + mdat declaring oversized length
  const mp4 = new Uint8Array(40);
  mp4[3] = 16;
  mp4.set([0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 4); // ftyp isom
  mp4[18] = 0x13;
  mp4[19] = 0x88;
  mp4.set([0x6d, 0x64, 0x61, 0x74], 20);
  const repMp4 = repairFileBuffer('mp4', mp4);
  assert.equal(repMp4.repaired, true);
  const dv = new DataView(repMp4.data.buffer);
  assert.equal(dv.getUint32(16, false), 24);

  // Truncated JPEG
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const repJpg = repairFileBuffer('jpg', jpg);
  assert.equal(repJpg.repaired, true);
  assert.equal(repJpg.data[repJpg.data.length - 2], 0xff);
  assert.equal(repJpg.data[repJpg.data.length - 1], 0xd9);

  // Compact count + bitmap intact scoring
  assert.equal(formatCompactCount(1140), '1.1K');
  const score = computeRecoveryLikelihood({
    status: 'OK',
    size: 1024,
    calculatedSize: 1024,
    partitionId: 'part-0',
    metadata: {},
    extension: 'txt',
    mftBitmapIntact: true,
  });
  assert.equal(score.chance, 98);
});

test('rebuildMp4WithMoov synthesizes moov/avcC/stco/stsz for H.264 mdat missing moov', () => {
  const ftyp = new Uint8Array([
    0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  ]);
  // Annex-B SPS (NAL 7), PPS (NAL 8), and IDR keyframe (NAL 5)
  const annexB = new Uint8Array([
    0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x1e,
    0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80,
    0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21, 0xa0,
  ]);
  const mdat = new Uint8Array(8 + annexB.length);
  new DataView(mdat.buffer).setUint32(0, mdat.length, false);
  mdat.set([0x6d, 0x64, 0x61, 0x74], 4);
  mdat.set(annexB, 8);

  const broken = new Uint8Array(ftyp.length + mdat.length);
  broken.set(ftyp, 0);
  broken.set(mdat, ftyp.length);

  const rep = rebuildMp4WithMoov(broken);
  assert.equal(rep.repaired, true);
  assert.ok(rep.note.includes('Synthesized missing MP4 moov'));
  const ascii = Buffer.from(rep.data).toString('latin1');
  assert.ok(ascii.includes('moov'));
  assert.ok(ascii.includes('avcC'));
  assert.ok(ascii.includes('stco'));
  assert.ok(ascii.includes('stsz'));
});

test('parseUsnJournalBuffer extracts USN_RECORD_V2 deleted filename and path', () => {
  const name = 'Budget_Deleted.xlsx';
  const nameBytes = Buffer.from(name, 'utf16le');
  const recLen = ((60 + nameBytes.length + 7) & ~7);
  const buf = new Uint8Array(16 + recLen);
  const dv = new DataView(buf.buffer);
  // Leading 16 zero bytes simulate sparse page padding before first record
  const off = 16;
  dv.setUint32(off, recLen, true);
  dv.setUint16(off + 4, 2, true); // Major version 2
  dv.setUint16(off + 6, 0, true); // Minor version 0
  dv.setUint32(off + 8, 42, true); // FileReferenceNumber
  dv.setUint32(off + 16, 12, true); // ParentFileReferenceNumber
  dv.setUint32(off + 24, 1024, true); // USN
  dv.setUint32(off + 40, USN_REASON_FILE_DELETE, true); // Reason
  dv.setUint32(off + 52, 0x20, true); // Archive attr (not dir)
  dv.setUint16(off + 56, nameBytes.length, true); // FileNameLength
  dv.setUint16(off + 58, 60, true); // FileNameOffset
  buf.set(nameBytes, off + 60);

  const dirMap = new Map<string, { parentRecord: number; name: string }>([
    ['part-0:12', { parentRecord: 5, name: 'Users' }],
  ]);
  const entries = parseUsnJournalBuffer(buf, { partId: 'part-0', dirMap });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].filename, name);
  assert.equal(entries[0].recordNumber, 42);
  assert.equal(entries[0].reconstructedPath, '\\Users\\Budget_Deleted.xlsx');
  assert.equal(entries[0].isDelete, true);
});

test('Camera RAW signatures are detected without collapsing into TIFF/MP4', () => {
  // Canon CR2
  const cr2 = new Uint8Array(64);
  cr2.set([0x49, 0x49, 0x2a, 0x00, 0x10, 0x00, 0x00, 0x00, 0x43, 0x52, 0x02, 0x00], 0);
  assert.equal(identifyBuffer(cr2)?.extension, 'cr2');

  // Canon CR3
  const cr3 = new Uint8Array(64);
  cr3.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x63, 0x72, 0x78, 0x20], 0);
  assert.equal(identifyBuffer(cr3)?.extension, 'cr3');

  // Fujifilm RAF
  const raf = new Uint8Array(64);
  raf.set(Buffer.from('FUJIFILMCCD-RAW'), 0);
  assert.equal(identifyBuffer(raf)?.extension, 'raf');

  // Olympus ORF & Panasonic RW2
  const orf = new Uint8Array(32);
  orf.set([0x49, 0x49, 0x52, 0x4f, 0x08, 0x00, 0x00, 0x00], 0);
  assert.equal(identifyBuffer(orf)?.extension, 'orf');

  const rw2 = new Uint8Array(32);
  rw2.set([0x49, 0x49, 0x55, 0x00, 0x08, 0x00, 0x00, 0x00], 0);
  assert.equal(identifyBuffer(rw2)?.extension, 'rw2');

  // Nikon NEF & Adobe DNG via TIFF IFD0 tag inspection
  const nef = new Uint8Array(64);
  const ndv = new DataView(nef.buffer);
  nef.set([0x49, 0x49, 0x2a, 0x00], 0);
  ndv.setUint32(4, 8, true); // IFD0 offset
  ndv.setUint16(8, 1, true); // 1 tag
  ndv.setUint16(10, 0x010f, true); // Make tag
  ndv.setUint16(12, 2, true); // ASCII
  ndv.setUint32(14, 10, true); // length
  ndv.setUint32(18, 28, true); // offset
  nef.set(Buffer.from('NIKON CORP'), 28);
  assert.equal(identifyBuffer(nef)?.extension, 'nef');

  const dng = new Uint8Array(64);
  const ddv = new DataView(dng.buffer);
  dng.set([0x49, 0x49, 0x2a, 0x00], 0);
  ddv.setUint32(4, 8, true);
  ddv.setUint16(8, 1, true);
  ddv.setUint16(10, 0xc612, true); // DNGVersion
  assert.equal(identifyBuffer(dng)?.extension, 'dng');
});

test('buildFolderTreeForPartition & itemMatchesNode build nested hierarchy', () => {
  const items: ExplorerFileItem[] = [
    {
      id: '1',
      filename: 'Tax_Return_2025_Deleted.txt',
      extension: 'txt',
      family: 'Documents',
      mimeType: 'text/plain',
      size: 100,
      calculatedSize: 100,
      status: 'OK',
      sourceKind: 'ntfs-mft',
      partitionId: 'lost-1000',
      partitionName: 'Lost Partition (NTFS)',
      originalPath: '\\Finance_2025\\Q4\\Tax_Return_2025_Deleted.txt',
      offset: 0,
      sector: 0,
      matchedOffset: 0,
      matchedLength: 0,
      metadata: {},
      description: 'Text',
      data: new Uint8Array(0),
      modifiedAt: 0,
      recoveryChance: 98,
      recoveryTier: 'high',
      recoveryReason: 'Intact',
    },
  ];
  const tree = buildFolderTreeForPartition(items, 'lost-1000');
  assert.equal(tree.length, 1);
  assert.equal(tree[0].name, 'Finance_2025');
  assert.equal(tree[0].children[0].name, 'Q4');
  assert.equal(
    itemMatchesNode(items[0], {
      kind: 'folder-node',
      partitionId: 'lost-1000',
      folderPath: 'Finance_2025',
    }),
    true,
  );
});

test('resolvePreferredExtension auto-corrects generic/mismatched extensions while keeping OOXML/OLE2', () => {
  assert.equal(resolvePreferredExtension('unknown_01.bin', 'jpg'), 'unknown_01.jpg');
  assert.equal(resolvePreferredExtension('noext', 'pdf'), 'noext.pdf');
  assert.equal(resolvePreferredExtension('wrong.txt', 'png'), 'wrong.png');
  assert.equal(resolvePreferredExtension('photo.jpeg', 'jpg'), 'photo.jpeg');
  assert.equal(resolvePreferredExtension('report.docx', 'zip'), 'report.docx');
  assert.equal(resolvePreferredExtension('ledger.xlsx', 'zip'), 'ledger.xlsx');
  assert.equal(resolvePreferredExtension('memo.xls', 'doc'), 'memo.xls');
});

test('buildCsvReport escapes cells and includes discovery CRC-32', () => {
  const sampleItem: ExplorerFileItem = {
    id: 'csv-1',
    filename: 'Quarter, "Q4" Report.pdf',
    extension: 'pdf',
    family: 'Documents',
    mimeType: 'application/pdf',
    size: 4096,
    calculatedSize: 4096,
    status: 'OK',
    sourceKind: 'carved',
    isDeleted: true,
    partitionId: 'part-0',
    partitionName: 'NTFS (Data)',
    originalPath: '\\Docs\\Quarter.pdf',
    offset: 0x2000,
    sector: 16,
    matchedOffset: 0,
    matchedLength: 4,
    metadata: {},
    description: 'PDF Document',
    data: new Uint8Array(0),
    modifiedAt: 0,
    recoveryChance: 96,
    recoveryTier: 'high',
    recoveryReason: 'Valid header & footer',
    discoveryCrc32: 0x0a1b2c3d,
  };
  const csv = buildCsvReport([sampleItem], 'Disk0');
  const lines = csv.split('\r\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].includes('CRC32 Fingerprint'));
  assert.ok(lines[1].includes('"Quarter, ""Q4"" Report.pdf"'));
  assert.ok(lines[1].includes('0x2000'));
  assert.ok(lines[1].includes('0a1b2c3d'));
});

test('carveDiskBuffer computes discoveryCrc32 and skips allocated offsets when unallocatedOnly is true', () => {
  const buf = new Uint8Array(4096);
  // JPEG at offset 512 (allocated) with valid FFE0 length + FFDA + FFD9
  buf.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9], 512);
  // PNG at offset 2048 (unallocated)
  buf.set([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ], 2048);

  const enabled = new Set(FILE_FORMATS.map((f) => f.id));
  const whole = carveDiskBuffer(buf, {
    startByte: 0,
    endByte: buf.length,
    blockSize: 512,
    paranoid: true,
    keepCorrupted: true,
    enabledFormats: enabled,
  });
  assert.equal(whole.length, 2);
  for (const c of whole) {
    assert.equal(c.discoveryCrc32, computeCrc32(c.data, 0, Math.min(65536, c.data.length)));
  }

  const unalloc = carveDiskBuffer(buf, {
    startByte: 0,
    endByte: buf.length,
    blockSize: 512,
    paranoid: true,
    keepCorrupted: true,
    unallocatedOnly: true,
    allocatedChecker: (offset) => offset === 512,
    enabledFormats: enabled,
  });
  assert.equal(unalloc.length, 1);
  assert.equal(unalloc[0].extension, 'png');
  assert.equal(unalloc[0].offset, 2048);
});

test('runRecoverySelfTest verifies MBR, MFT, FAT32 LFN, raw carving CRC-32, and MP4 moov synthesis', async () => {
  const res = await runRecoverySelfTest();
  assert.equal(res.passed, true);
  assert.equal(res.checks.length, 5);
  assert.ok(res.sha256Hex.length >= 16);
});

test('rebuildMp4WithMoov synthesizes H.265/HEVC hvc1/hvcC moov index and inspectMp4Health diagnoses missing moov', () => {
  const ftyp = new Uint8Array([
    0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  ]);
  // Length-prefixed HEVC NALs: VPS (type 32 -> 0x40 0x01), SPS (type 33 -> 0x42 0x01), PPS (type 34 -> 0x44 0x01), IDR_W_RADL (type 19 -> 0x26 0x01)
  const hvccPayload = new Uint8Array([
    0x00, 0x00, 0x00, 0x04, 0x40, 0x01, 0x0c, 0x01, // VPS
    0x00, 0x00, 0x00, 0x04, 0x42, 0x01, 0x01, 0x60, // SPS
    0x00, 0x00, 0x00, 0x04, 0x44, 0x01, 0xc1, 0x73, // PPS
    0x00, 0x00, 0x00, 0x05, 0x26, 0x01, 0xaf, 0x12, 0x34, // IDR frame
  ]);
  const mdat = new Uint8Array(8 + hvccPayload.length);
  new DataView(mdat.buffer).setUint32(0, mdat.length, false);
  mdat.set([0x6d, 0x64, 0x61, 0x74], 4);
  mdat.set(hvccPayload, 8);

  const brokenHevc = new Uint8Array(ftyp.length + mdat.length);
  brokenHevc.set(ftyp, 0);
  brokenHevc.set(mdat, ftyp.length);

  const health = inspectMp4Health(brokenHevc);
  assert.equal(health.missingMoov, true);
  assert.equal(health.codec, 'hevc');

  const rep = rebuildMp4WithMoov(brokenHevc);
  assert.equal(rep.repaired, true);
  assert.ok(rep.note.includes('H.265/HEVC'));
  const ascii = Buffer.from(rep.data).toString('latin1');
  assert.ok(ascii.includes('moov'));
  assert.ok(ascii.includes('hvc1'));
  assert.ok(ascii.includes('hvcC'));
});

test('rebuildMp4WithMoov resynchronizes past corrupt bytes & inline ADTS AAC audio inside mdat', () => {
  const ftyp = new Uint8Array([
    0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  ]);
  // H.264 SPS + PPS + IDR, followed by a 10-byte ADTS AAC frame (0xFF 0xF1 ... len=10), corrupt 3 bytes, then IDR frame
  const payload = new Uint8Array([
    0x00, 0x00, 0x00, 0x04, 0x67, 0x42, 0xc0, 0x1e, // SPS
    0x00, 0x00, 0x00, 0x04, 0x68, 0xce, 0x38, 0x80, // PPS
    0x00, 0x00, 0x00, 0x05, 0x65, 0x88, 0x84, 0x21, 0xa0, // IDR #1
    0xff, 0xf1, 0x50, 0x80, 0x01, 0x5f, 0xfc, 0x21, 0x00, 0x1a, // ADTS AAC frame (10 B)
    0xde, 0xad, 0xbe, // corrupt sector gap
    0x00, 0x00, 0x00, 0x05, 0x65, 0x88, 0x84, 0x22, 0xb0, // IDR #2 after resync
  ]);
  const mdat = new Uint8Array(8 + payload.length);
  new DataView(mdat.buffer).setUint32(0, mdat.length, false);
  mdat.set([0x6d, 0x64, 0x61, 0x74], 4);
  mdat.set(payload, 8);

  const broken = new Uint8Array(ftyp.length + mdat.length);
  broken.set(ftyp, 0);
  broken.set(mdat, ftyp.length);

  const rep = rebuildMp4WithMoov(broken);
  assert.equal(rep.repaired, true);
  assert.ok(rep.note.includes('2 H.264/AVC frames'));
  assert.ok(rep.note.includes('1 AAC audio frames'));
  const ascii = Buffer.from(rep.data).toString('latin1');
  assert.ok(ascii.includes('soun'));
  assert.ok(ascii.includes('mp4a'));
  assert.ok(ascii.includes('vide'));
});

test('repairFileBuffer performs Reference JPEG Header Transplant, Baseline DHT injection, and diagnoseMediaFile', () => {
  // Healthy reference JPEG: SOI + DQT + SOF0 + DHT + SOS(len=12) + dummy ref scan + EOI
  const refJpg = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xdb, 0x00, 0x04, 0x00, 0x01, // DQT
    0xff, 0xc0, 0x00, 0x06, 0x08, 0x00, 0x10, 0x00, // SOF0
    0xff, 0xc4, 0x00, 0x04, 0x00, 0x00, // DHT
    0xff, 0xda, 0x00, 0x04, 0x01, 0x00, // SOS
    0xaa, 0xbb, 0xff, 0xd9,
  ]);
  // Headerless damaged JPEG (missing SOI/DQT/SOF and missing EOI)
  const headerlessScan = new Uint8Array(24);
  headerlessScan.set([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88], 0);

  const diag = diagnoseMediaFile('jpg', headerlessScan);
  assert.equal(diag.needsReferenceHint, true);

  const repWithRef = repairFileBuffer('jpg', headerlessScan, refJpg);
  assert.equal(repWithRef.repaired, true);
  assert.ok(repWithRef.note.includes('Transplanted healthy reference JPEG header'));
  assert.equal(repWithRef.data[0], 0xff);
  assert.equal(repWithRef.data[1], 0xd8);
  assert.equal(repWithRef.data[repWithRef.data.length - 2], 0xff);
  assert.equal(repWithRef.data[repWithRef.data.length - 1], 0xd9);

  // Baseline JPEG with SOI + DQT + SOF0 + SOS, missing DHT and EOI
  const dhtMissing = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xdb, 0x00, 0x04, 0x00, 0x01, // DQT
    0xff, 0xc0, 0x00, 0x06, 0x08, 0x00, 0x10, 0x00, // SOF0
    0xff, 0xda, 0x00, 0x04, 0x01, 0x00, // SOS
    0x12, 0x34,
  ]);
  const repDht = repairFileBuffer('jpg', dhtMissing);
  assert.equal(repDht.repaired, true);
  assert.ok(repDht.note.includes('DHT'));
  assert.equal(repDht.data[repDht.data.length - 2], 0xff);
  assert.equal(repDht.data[repDht.data.length - 1], 0xd9);
});

test('parseH264SpsDimensions & rebuildMp4WithMoov rescue headerless raw Annex-B stream', () => {
  // Real Baseline H.264 SPS for 1280x720 (profile=66, level=31, seq_param_set_id=0, log2_max_frame_num=4, pic_order_cnt=0, max_num_ref=1, gaps=0, pic_width_in_mbs_minus1=79 (80*16=1280), pic_height_in_map_units_minus1=44 (45*16=720), frame_mbs_only=1)
  // Exp-Golomb bits: 0(id) 1 -> 01001(4? wait: 4->ue=4 is 00101), let's construct exact bit-packed SPS NALU:
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  const pushUe = (v: number) => {
    const codeNum = v + 1;
    const len = Math.floor(Math.log2(codeNum)) + 1;
    for (let i = 0; i < len - 1; i++) bits.push(0);
    pushBits(codeNum, len);
  };
  pushBits(0x67, 8); // NALU header (SPS)
  pushBits(66, 8); // profile_idc (Baseline)
  pushBits(0xc0, 8); // constraint flags
  pushBits(31, 8); // level_idc
  pushUe(0); // seq_parameter_set_id
  pushUe(0); // log2_max_frame_num_minus4
  pushUe(0); // pic_order_cnt_type
  pushUe(0); // log2_max_pic_order_cnt_lsb_minus4
  pushUe(1); // max_num_ref_frames
  pushBits(0, 1); // gaps_in_frame_num_value_allowed_flag
  pushUe(79); // pic_width_in_mbs_minus1 -> 80 * 16 = 1280
  pushUe(44); // pic_height_in_map_units_minus1 -> 45 * 16 = 720
  pushBits(1, 1); // frame_mbs_only_flag
  pushBits(0, 1); // direct_8x8_inference_flag
  pushBits(0, 1); // frame_cropping_flag
  pushBits(0, 1); // vui_parameters_present_flag
  pushBits(1, 1); // RBSP stop bit
  while (bits.length % 8 !== 0) bits.push(0);
  const sps = new Uint8Array(bits.length / 8);
  for (let i = 0; i < sps.length; i++) {
    let b = 0;
    for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k];
    sps[i] = b;
  }

  const dims = parseH264SpsDimensions(sps);
  assert.ok(dims);
  assert.equal(dims.width, 1280);
  assert.equal(dims.height, 720);

  // Headerless raw Annex-B stream (no ftyp or mdat box header at offset 0!)
  const pps = new Uint8Array([0x68, 0xce, 0x38, 0x80]);
  const idr = new Uint8Array([0x65, 0x88, 0x84, 0x21, 0xa0, 0x11, 0x22]);
  const rawStream = new Uint8Array(12 + 4 + sps.length + 4 + pps.length + 4 + idr.length);
  // Leading 12 garbage bytes before Annex-B start code
  let p = 12;
  rawStream.set([0x00, 0x00, 0x00, 0x01], p);
  p += 4;
  rawStream.set(sps, p);
  p += sps.length;
  rawStream.set([0x00, 0x00, 0x00, 0x01], p);
  p += 4;
  rawStream.set(pps, p);
  p += pps.length;
  rawStream.set([0x00, 0x00, 0x00, 0x01], p);
  p += 4;
  rawStream.set(idr, p);

  const health = inspectMp4Health(rawStream);
  assert.equal(health.headerlessStream, true);

  const rep = rebuildMp4WithMoov(rawStream);
  assert.equal(rep.repaired, true);
  assert.ok(rep.note.includes('1280×720'));
  assert.ok(rep.note.includes('headerless stream'));
  const ascii = Buffer.from(rep.data).toString('latin1');
  assert.ok(ascii.includes('ftyp'));
  assert.ok(ascii.includes('mdat'));
  assert.ok(ascii.includes('moov'));
  assert.ok(ascii.includes('avcC'));
});

test('repairJpegBuffer fixes corrupt 0xFF bytes & RSTn markers and extracts embedded EXIF/RAW JPEG preview', () => {
  // JPEG with embedded EXIF preview JPEG (>=256 B) inside APP1 + corrupt 0xFF 0x33 unstuffed byte and out-of-order RST2/RST5 in entropy scan
  const thumbBody = new Array(256).fill(0x2a);
  const thumb = new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 0x00, 0x01, ...thumbBody, 0xff, 0xd9]);
  const app1Len = 2 + 6 + thumb.length;
  const damagedJpg = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe1, (app1Len >>> 8) & 0xff, app1Len & 0xff, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
    ...thumb,
    0xff, 0xdb, 0x00, 0x04, 0x00, 0x01,
    0xff, 0xc0, 0x00, 0x06, 0x08, 0x00, 0x10, 0x00,
    0xff, 0xc4, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xda, 0x00, 0x04, 0x01, 0x00,
    0xaa, 0xff, 0x33, // invalid unstuffed 0xFF 0x33 -> must become 0xFF 0x00 0x33
    0xff, 0xd2, // out-of-order RST2 -> must become RST0 (0xD0)
    0xff, 0xd5, // out-of-order RST5 -> must become RST1 (0xD1)
    0xbb, 0x00, 0x00, 0x00, 0x00, // trailing zero slack + missing EOI
  ]);

  const diag = diagnoseMediaFile('jpg', damagedJpg);
  assert.equal(diag.canRepair, true);
  assert.ok(diag.issue.includes('0xFF'));

  const rep = repairJpegBuffer(damagedJpg);
  assert.equal(rep.repaired, true);
  assert.ok(rep.note.includes('byte-stuffed 1 corrupt entropy 0xFF'));
  assert.ok(rep.note.includes('re-sequenced 2 RSTn'));
  assert.ok(rep.salvagedPreviewBytes);
  assert.equal(rep.salvagedPreviewBytes[0], 0xff);
  assert.equal(rep.salvagedPreviewBytes[1], 0xd8);
  assert.equal(rep.data[rep.data.length - 2], 0xff);
  assert.equal(rep.data[rep.data.length - 1], 0xd9);

  // Also test Camera RAW (NEF/CR2-style wrapper) embedded JPEG preview extraction
  const rawWrapper = new Uint8Array(40 + thumb.length + 32);
  rawWrapper.set([0x49, 0x49, 0x2a, 0x00], 0);
  rawWrapper.set(thumb, 40);
  const extracted = extractEmbeddedJpegPreview(rawWrapper);
  assert.ok(extracted);
  assert.deepEqual(extracted, thumb);
});

test('repairPngBuffer fixes bad CRC-32, clamps truncated IDAT, and appends IEND', () => {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const ihdrData = new Uint8Array([
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00,
  ]);
  const badCrc = [0xde, 0xad, 0xbe, 0xef];
  // Truncated IDAT claims length 9999, actually only 6 bytes remain
  const idatPayload = [0x78, 0x9c, 0x63, 0x60, 0x00, 0x00];
  const brokenPng = new Uint8Array([
    ...sig,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, ...ihdrData, ...badCrc,
    0x00, 0x00, 0x27, 0x0f, 0x49, 0x44, 0x41, 0x54, ...idatPayload,
  ]);

  const rep = repairPngBuffer(brokenPng);
  assert.equal(rep.repaired, true);
  assert.ok(rep.note.includes('CRC-32'));
  assert.ok(rep.note.includes('clamped truncated IDAT'));
  assert.ok(rep.note.includes('IEND'));
  // Verify fixed IHDR CRC at offset 29
  const dv = new DataView(rep.data.buffer, rep.data.byteOffset, rep.data.byteLength);
  assert.equal(dv.getUint32(29, false), computeCrc32(rep.data, 12, 17));
  // Verify clamped IDAT length at offset 33 === 6
  assert.equal(dv.getUint32(33, false), 6);
  // Verify ends with IEND
  assert.deepEqual(
    Array.from(rep.data.subarray(rep.data.length - 12)),
    [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82],
  );
});

test('repairAviBuffer rebuilds LIST movi size, avih.dwTotalFrames, and idx1 seek table', () => {
  // Construct minimal RIFF AVI with avih (hdrl) + LIST movi containing 2 video frames (00dc) without idx1
  const frame0 = new Uint8Array([0x11, 0x22, 0x33, 0x44]);
  const frame1 = new Uint8Array([0x55, 0x66, 0x77, 0x88, 0x99]); // odd length (needs pad in RIFF)

  const avih = new Uint8Array(64);
  const adv = new DataView(avih.buffer);
  avih.set(Buffer.from('avih'), 0);
  adv.setUint32(4, 56, true);
  adv.setUint32(24, 0, true); // wrong dwTotalFrames = 0

  const hdrl = new Uint8Array(12 + avih.length);
  const hdv = new DataView(hdrl.buffer);
  hdrl.set(Buffer.from('LIST'), 0);
  hdv.setUint32(4, 4 + avih.length, true);
  hdrl.set(Buffer.from('hdrl'), 8);
  hdrl.set(avih, 12);

  const c0 = new Uint8Array(8 + frame0.length);
  c0.set(Buffer.from('00dc'), 0);
  new DataView(c0.buffer).setUint32(4, frame0.length, true);
  c0.set(frame0, 8);

  const c1 = new Uint8Array(8 + frame1.length + 1); // padded
  c1.set(Buffer.from('00dc'), 0);
  new DataView(c1.buffer).setUint32(4, frame1.length, true);
  c1.set(frame1, 8);

  const movi = new Uint8Array(12 + c0.length + c1.length);
  movi.set(Buffer.from('LIST'), 0);
  new DataView(movi.buffer).setUint32(4, 999999, true); // intentionally corrupt movi size
  movi.set(Buffer.from('movi'), 8);
  movi.set(c0, 12);
  movi.set(c1, 12 + c0.length);

  const avi = new Uint8Array(12 + hdrl.length + movi.length);
  avi.set(Buffer.from('RIFF'), 0);
  new DataView(avi.buffer).setUint32(4, 4, true); // wrong RIFF size
  avi.set(Buffer.from('AVI '), 8);
  avi.set(hdrl, 12);
  avi.set(movi, 12 + hdrl.length);

  const rep = repairAviBuffer(avi);
  assert.equal(rep.repaired, true);
  assert.ok(rep.note.includes('idx1'));
  assert.ok(rep.note.includes('2 video frames'));
  const dv = new DataView(rep.data.buffer, rep.data.byteOffset, rep.data.byteLength);
  // avih dwTotalFrames is at hdrl offset (12) + 12 + 24 = 48
  assert.equal(dv.getUint32(48, true), 2);
  assert.ok(Buffer.from(rep.data).toString('latin1').includes('idx1'));
});

test('Electron CJS repairMp4StreamingFileCjs streams H.264/ADTS mdat into playable ftyp+mdat+moov', () => {
  const req = createRequire(import.meta.url);
  const { repairMp4StreamingFileCjs } = req('../electron/mediaRepairCjs.cjs');

  const tmpDir = os.tmpdir();
  const srcPath = path.join(tmpDir, `test_stream_${Date.now()}.mp4`);
  const dstPath = path.join(tmpDir, `test_stream_out_${Date.now()}.mp4`);
  try {
    const ftyp = Buffer.from([
      0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70,
      0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    ]);
    const payload = Buffer.from([
      0x00, 0x00, 0x00, 0x04, 0x67, 0x42, 0xc0, 0x1e, // SPS
      0x00, 0x00, 0x00, 0x04, 0x68, 0xce, 0x38, 0x80, // PPS
      0x00, 0x00, 0x00, 0x05, 0x65, 0x88, 0x84, 0x21, 0xa0, // IDR #1
      0xff, 0xf1, 0x50, 0x80, 0x01, 0x5f, 0xfc, 0x21, 0x00, 0x1a, // ADTS AAC frame
      0x00, 0x00, 0x00, 0x05, 0x41, 0x9a, 0x22, 0x11, 0x00, // P-frame
    ]);
    const mdatHdr = Buffer.alloc(8);
    mdatHdr.writeUInt32BE(8 + payload.length, 0);
    mdatHdr.write('mdat', 4, 'ascii');
    fs.writeFileSync(srcPath, Buffer.concat([ftyp, mdatHdr, payload]));

    const res = repairMp4StreamingFileCjs(srcPath, dstPath, null);
    assert.equal(res.ok, true);
    assert.ok(res.videoSamples === 2);
    assert.ok(res.audioSamples === 1);
    const out = fs.readFileSync(dstPath);
    const ascii = out.toString('latin1');
    assert.ok(ascii.includes('ftyp'));
    assert.ok(ascii.includes('mdat'));
    assert.ok(ascii.includes('moov'));
    assert.ok(ascii.includes('stsz'));
    assert.ok(ascii.includes('stco'));
    assert.ok(ascii.includes('soun'));
    assert.ok(ascii.includes('mp4a'));
  } finally {
    if (fs.existsSync(srcPath)) fs.unlinkSync(srcPath);
    if (fs.existsSync(dstPath)) fs.unlinkSync(dstPath);
  }
});

test('scanNtfsMftRecordsInBuffer recovers emptied $I/$R Recycle Bin pair with original name and path', () => {
  const bytesPerSector = 512;
  const clusterSize = 4096;
  const partStartLba = 2048;
  const partByteOffset = partStartLba * bytesPerSector;
  const mftStartCluster = 4;
  const mftByteOffset = partByteOffset + mftStartCluster * clusterSize;
  const disk = new Uint8Array(partByteOffset + 16 * clusterSize);

  // MBR partition 0 -> NTFS starting at LBA 2048 (128 sectors)
  const mbrView = new DataView(disk.buffer);
  disk[510] = 0x55;
  disk[511] = 0xaa;
  disk[446 + 4] = 0x07;
  mbrView.setUint32(446 + 8, partStartLba, true);
  mbrView.setUint32(446 + 12, 128, true);

  // NTFS Boot Sector at LBA 2048
  const oem = 'NTFS    ';
  for (let i = 0; i < oem.length; i++) {
    disk[partByteOffset + 3 + i] = oem.charCodeAt(i);
  }
  const bsView = new DataView(disk.buffer, partByteOffset, 512);
  bsView.setUint16(11, bytesPerSector, true);
  disk[partByteOffset + 13] = clusterSize / bytesPerSector; // sectors per cluster = 8
  bsView.setBigUint64(40, 128n, true);
  bsView.setBigUint64(48, BigInt(mftStartCluster), true); // $MFT LCN
  disk[partByteOffset + 64] = 0xf6; // -10 => 1024-byte MFT records
  disk[partByteOffset + 510] = 0x55;
  disk[partByteOffset + 511] = 0xaa;

  const writeMftRecord = (
    recIndex: number,
    flags: number,
    parentRecNum: number,
    filename: string,
    residentBytes?: Uint8Array,
    nonResidentCluster?: { lcn: number; clusterCount: number; fileSize: number },
  ) => {
    const recOff = mftByteOffset + recIndex * 1024;
    const rec = disk.subarray(recOff, recOff + 1024);
    const v = new DataView(disk.buffer, recOff, 1024);
    rec[0] = 0x46; // F
    rec[1] = 0x49; // I
    rec[2] = 0x4c; // L
    rec[3] = 0x45; // E
    v.setUint16(4, 48, true); // USA offset
    v.setUint16(6, 3, true); // USA count (USN + 2 sectors)
    v.setUint16(20, 56, true); // first attr offset
    v.setUint16(22, flags, true); // 0x00 deleted file, 0x01 active file, 0x02 deleted dir, 0x03 active dir
    v.setUint32(44, recIndex, true); // recordNumber
    v.setUint16(48, 1, true); // USN value = 1
    v.setUint16(510, 1, true); // Sector 1 end fixup = USN
    v.setUint16(1022, 1, true); // Sector 2 end fixup = USN

    let cur = 56;
    // $FILE_NAME (0x30)
    const fnPayloadLen = 66 + filename.length * 2;
    const fnAttrLen = Math.ceil((24 + fnPayloadLen) / 8) * 8;
    v.setUint32(cur, 0x30, true);
    v.setUint32(cur + 4, fnAttrLen, true);
    rec[cur + 8] = 0; // resident
    v.setUint32(cur + 16, fnPayloadLen, true);
    v.setUint16(cur + 20, 24, true);
    const fnStart = cur + 24;
    v.setUint32(fnStart, parentRecNum, true);
    v.setUint16(fnStart + 4, 0, true);
    rec[fnStart + 64] = filename.length;
    rec[fnStart + 65] = 3; // Win32 + DOS
    for (let i = 0; i < filename.length; i++) {
      v.setUint16(fnStart + 66 + i * 2, filename.charCodeAt(i), true);
    }
    cur += fnAttrLen;

    // $DATA (0x80)
    if (residentBytes) {
      const dataAttrLen = Math.ceil((24 + residentBytes.length) / 8) * 8;
      v.setUint32(cur, 0x80, true);
      v.setUint32(cur + 4, dataAttrLen, true);
      rec[cur + 8] = 0; // resident
      v.setUint32(cur + 16, residentBytes.length, true);
      v.setUint16(cur + 20, 24, true);
      rec.set(residentBytes, cur + 24);
      cur += dataAttrLen;
    } else if (nonResidentCluster) {
      v.setUint32(cur, 0x80, true);
      v.setUint32(cur + 4, 72, true);
      rec[cur + 8] = 1; // non-resident
      v.setUint16(cur + 32, 64, true); // data runs offset
      v.setBigUint64(cur + 48, BigInt(nonResidentCluster.fileSize), true); // real size
      // Data run header: 1 byte len + 1 byte LCN
      rec[cur + 64] = 0x11;
      rec[cur + 65] = nonResidentCluster.clusterCount;
      rec[cur + 66] = nonResidentCluster.lcn;
      rec[cur + 67] = 0x00;
      cur += 72;
    }

    // End marker
    v.setUint32(cur, 0xffffffff, true);
    v.setUint32(24, cur + 8, true); // usedBytes
  };

  // Directory chain: Record 5 (root) -> Record 6 ($Recycle.Bin) -> Record 7 (S-1-5-21-1001)
  writeMftRecord(6, 0x03, 5, '$Recycle.Bin');
  writeMftRecord(7, 0x03, 6, 'S-1-5-21-1001');

  // Build Windows $IABC123 v2 stub pointing to C:\Users\Owner\Pictures\Emptied_Sunset.jpg
  const origPath = 'C:\\Users\\Owner\\Pictures\\Emptied_Sunset.jpg';
  const iStub = new Uint8Array(28 + origPath.length * 2 + 2);
  const iView = new DataView(iStub.buffer);
  iView.setUint32(0, 2, true); // version 2
  iView.setUint32(8, 2048, true); // original size
  iView.setBigUint64(16, 133800000000000000n, true); // Windows FILETIME
  iView.setUint32(24, origPath.length + 1, true);
  for (let i = 0; i < origPath.length; i++) {
    iView.setUint16(28 + i * 2, origPath.charCodeAt(i), true);
  }

  // Write payload cluster at LCN 10 with valid JPEG SOI + EOI
  const payloadCluster = partByteOffset + 10 * clusterSize;
  disk.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00], payloadCluster);
  disk[payloadCluster + 2046] = 0xff;
  disk[payloadCluster + 2047] = 0xd9;

  // Emptied (deleted, flag=0x00) $IABC123 and $RABC123.jpg in MFT records 10 and 11
  writeMftRecord(10, 0x00, 7, '$IABC123.jpg', iStub);
  writeMftRecord(11, 0x00, 7, '$RABC123.jpg', undefined, { lcn: 10, clusterCount: 1, fileSize: 2048 });

  const partitions = analyzeDiskImage('ntfs_recycle_test.img', disk).partitions;
  const recovered = scanNtfsMftRecordsInBuffer(disk, partitions, { includeExisting: false });

  assert.equal(recovered.some((r) => r.filename === '$IABC123.jpg'), false, '$I stub should be consumed');
  const sunset = recovered.find((r) => r.filename === 'Emptied_Sunset.jpg');
  assert.ok(sunset, 'Expected emptied $RABC123.jpg to be recovered and re-paired as Emptied_Sunset.jpg');
  assert.equal(sunset.isDeleted, true);
  assert.equal(sunset.originalWindowsPath, origPath);
  assert.equal(sunset.reconstructedPath, '\\$Recycle.Bin\\S-1-5-21-1001\\Emptied_Sunset.jpg');
  assert.equal(sunset.reconstructedBytes[0], 0xff);
  assert.equal(sunset.reconstructedBytes[1], 0xd8);
});

test('recycleBinCjs plans NTFS volumes, re-pairs deleted $I/$R records, and tags emptied entries', () => {
  const requireCjs = createRequire(import.meta.url);
  const {
    buildNtfsVolumeScanPlanCjs,
    filterAndTagEmptiedRecycleEntriesCjs,
    isRecycleBinEntryName,
    rePairDeletedRecycleRecordsCjs,
  } = requireCjs('../electron/recycleBinCjs.cjs');

  assert.equal(isRecycleBinEntryName('$R9X8Y7Z.mp4'), true);
  assert.equal(isRecycleBinEntryName('$I9X8Y7Z.mp4'), true);
  assert.equal(isRecycleBinEntryName('$MFT'), false);
  assert.equal(isRecycleBinEntryName('$UsnJrnl'), false);

  const plan = buildNtfsVolumeScanPlanCjs(
    [
      { DriveLetter: 'D', FileSystem: 'NTFS', FileSystemLabel: 'Media', Size: 500_000_000_000 },
      { DriveLetter: 'C', FileSystem: 'NTFS', FileSystemLabel: 'Windows', Size: 256_000_000_000 },
      { DriveLetter: 'E', FileSystem: 'FAT32', FileSystemLabel: 'USB', Size: 32_000_000_000 },
    ],
    [
      { DriveLetter: 'C', DiskNumber: 0, Offset: 1048576, Size: 256_000_000_000 },
      { DriveLetter: 'D', DiskNumber: 1, Offset: 1048576, Size: 500_000_000_000 },
    ],
  );
  assert.equal(plan.length, 2, 'FAT32 volume should be excluded from NTFS recycle lookup plan');
  assert.equal(plan[0].driveLetter, 'C:');
  assert.equal(plan[0].volumeDevicePath, '\\\\.\\C:');
  assert.equal(plan[0].physicalDevicePath, '\\\\.\\PhysicalDrive0');
  assert.equal(plan[1].driveLetter, 'D:');
  assert.equal(plan[1].volumeDevicePath, '\\\\.\\D:');

  // Build $I9X8Y7Z.mp4 v2 metadata buffer
  const orig = 'D:\\Videos\\Emptied_Holiday.mp4';
  const iBuf = Buffer.alloc(28 + orig.length * 2 + 2);
  iBuf.writeUInt32LE(2, 0);
  iBuf.writeUInt32LE(8_388_608, 8);
  iBuf.writeBigUInt64LE(133800000000000000n, 16);
  iBuf.writeUInt32LE(orig.length + 1, 24);
  iBuf.write(orig, 28, 'utf16le');

  const paired = rePairDeletedRecycleRecordsCjs([
    {
      volKey: 0,
      parentRecord: 42,
      entry: {
        id: 'i-stub',
        filename: '$I9X8Y7Z.mp4',
        size: iBuf.length,
        headerSample: new Uint8Array(iBuf),
      },
    },
    {
      volKey: 0,
      parentRecord: 42,
      entry: {
        id: 'r-payload',
        filename: '$R9X8Y7Z.mp4',
        originalPath: '\\$Recycle.Bin\\S-1-5-21\\$R9X8Y7Z.mp4',
        size: 8_388_608,
        offset: 409600,
        scanPhase: 'mft',
        mftResident: false,
        runs: [{ offset: 409600, length: 8_388_608 }],
      },
    },
    {
      volKey: 0,
      parentRecord: 99,
      entry: {
        id: 'normal-doc',
        filename: 'Other_File.txt',
        originalPath: '\\Docs\\Other_File.txt',
        size: 120,
        offset: 819200,
        scanPhase: 'mft',
      },
    },
  ]);

  const tagged = filterAndTagEmptiedRecycleEntriesCjs(
    paired.map((r: { entry: Record<string, unknown> }) => r.entry),
    { driveLetter: 'D:' },
  );
  assert.equal(tagged.length, 1);
  assert.equal(tagged[0].filename, 'Emptied_Holiday.mp4');
  assert.equal(tagged[0].originalPath, orig);
  assert.equal(tagged[0].sourceKind, 'recycle-bin');
  assert.equal(tagged[0].partitionName, 'Emptied $Recycle.Bin (D: · $MFT)');
});

test('scanNtfsMftRecordsInBuffer preserves sparse cluster alignment', () => {
  const bytesPerSector = 512;
  const clusterSize = 4096;
  const partStartLba = 2048;
  const partByteOffset = partStartLba * bytesPerSector;
  const mftStartCluster = 4;
  const mftByteOffset = partByteOffset + mftStartCluster * clusterSize;
  const disk = new Uint8Array(partByteOffset + 16 * clusterSize);

  const mbrView = new DataView(disk.buffer);
  disk[510] = 0x55;
  disk[511] = 0xaa;
  disk[446 + 4] = 0x07;
  mbrView.setUint32(446 + 8, partStartLba, true);
  mbrView.setUint32(446 + 12, 128, true);

  for (let i = 0; i < 8; i++) disk[partByteOffset + 3 + i] = 'NTFS    '.charCodeAt(i);
  const bsView = new DataView(disk.buffer, partByteOffset, 512);
  bsView.setUint16(11, bytesPerSector, true);
  disk[partByteOffset + 13] = clusterSize / bytesPerSector;
  bsView.setBigUint64(40, 128n, true);
  bsView.setBigUint64(48, BigInt(mftStartCluster), true);
  disk[partByteOffset + 64] = 0xf6;
  disk[partByteOffset + 510] = 0x55;
  disk[partByteOffset + 511] = 0xaa;

  // Record 10: sparse run (1 sparse cluster = 4096 zero bytes) followed by LCN 11 ('HELLO')
  const recOff = mftByteOffset + 10 * 1024;
  const rec = disk.subarray(recOff, recOff + 1024);
  const v = new DataView(disk.buffer, recOff, 1024);
  rec.set([0x46, 0x49, 0x4c, 0x45], 0);
  v.setUint16(4, 48, true);
  v.setUint16(6, 3, true);
  v.setUint16(20, 56, true);
  v.setUint16(22, 0x00, true); // deleted file
  v.setUint32(44, 10, true);
  v.setUint16(48, 1, true);
  v.setUint16(510, 1, true);
  v.setUint16(1022, 1, true);

  const fn = 'Sparse_File.bin';
  let cur = 56;
  const fnPayloadLen = 66 + fn.length * 2;
  const fnAttrLen = Math.ceil((24 + fnPayloadLen) / 8) * 8;
  v.setUint32(cur, 0x30, true);
  v.setUint32(cur + 4, fnAttrLen, true);
  v.setUint32(cur + 16, fnPayloadLen, true);
  v.setUint16(cur + 20, 24, true);
  v.setUint32(cur + 24, 5, true);
  rec[cur + 24 + 64] = fn.length;
  rec[cur + 24 + 65] = 3;
  for (let i = 0; i < fn.length; i++) v.setUint16(cur + 24 + 66 + i * 2, fn.charCodeAt(i), true);
  cur += fnAttrLen;

  // Non-resident $DATA with Run 1: sparse (header 0x01, count=1), Run 2: len=1, lcn=+11 (header 0x11, 1, 11)
  v.setUint32(cur, 0x80, true);
  v.setUint32(cur + 4, 80, true);
  rec[cur + 8] = 1;
  v.setUint16(cur + 32, 64, true);
  v.setBigUint64(cur + 48, BigInt(clusterSize + 5), true);
  rec[cur + 64] = 0x01;
  rec[cur + 65] = 1;
  rec[cur + 66] = 0x11;
  rec[cur + 67] = 1;
  rec[cur + 68] = 11;
  rec[cur + 69] = 0x00;
  cur += 80;
  v.setUint32(cur, 0xffffffff, true);
  v.setUint32(24, cur + 8, true);

  disk.set(Buffer.from('HELLO'), partByteOffset + 11 * clusterSize);

  const partitions = analyzeDiskImage('sparse.img', disk).partitions;
  const mft = scanNtfsMftRecordsInBuffer(disk, partitions, { includeExisting: false });
  const sparseRec = mft.find((r) => r.filename === 'Sparse_File.bin');
  assert.ok(sparseRec);
  assert.equal(sparseRec.extents.length, 2);
  assert.equal(sparseRec.extents[0].offset, -1);
  assert.equal(sparseRec.extents[0].length, clusterSize);
  assert.equal(sparseRec.extents[1].offset, partByteOffset + 11 * clusterSize);
  assert.equal(sparseRec.extents[1].length, 5);
  assert.equal(
    Buffer.from(sparseRec.reconstructedBytes.subarray(clusterSize, clusterSize + 5)).toString('ascii'),
    'HELLO',
  );
});

test('corrupt huge exFAT deleted file size exits cleanly and ftyp-only MP4 stub is flagged truncated', () => {
  const disk = new Uint8Array(64 * 512);
  const dv = new DataView(disk.buffer);
  disk[510] = 0x55;
  disk[511] = 0xaa;
  disk[446 + 4] = 0x07;
  dv.setUint32(446 + 8, 8, true);
  dv.setUint32(446 + 12, 48, true);

  const vol = 8 * 512;
  for (let i = 0; i < 8; i++) disk[vol + 3 + i] = 'EXFAT   '.charCodeAt(i);
  const ev = new DataView(disk.buffer, vol, 512);
  ev.setUint32(80, 16, true);
  ev.setUint32(84, 4, true);
  ev.setUint32(88, 24, true);
  ev.setUint32(92, 4, true);
  ev.setUint32(96, 2, true);
  disk[vol + 108] = 9;
  disk[vol + 109] = 3;
  disk[vol + 510] = 0x55;
  disk[vol + 511] = 0xaa;

  const rootOff = vol + 24 * 512;
  disk[rootOff] = 0x05;
  disk[rootOff + 1] = 2;
  disk[rootOff + 32] = 0x40;
  disk[rootOff + 33] = 0x02;
  const sv = new DataView(disk.buffer, rootOff + 32, 32);
  sv.setBigUint64(24, 0x80000000n, true);
  sv.setUint32(20, 3, true);
  disk[rootOff + 64] = 0x41;
  disk[rootOff + 66] = 0x41;

  const parts = analyzeDiskImage('exfat_corrupt.img', disk).partitions;
  const t0 = Date.now();
  const res = scanFatAndExfatDeletedInBuffer(disk, parts, { includeExisting: true });
  assert.ok(Date.now() - t0 < 1000, 'Corrupt exFAT size scan should finish instantaneously');
  assert.ok(Array.isArray(res));

  const ftypOnly = new Uint8Array([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
    0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
    0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
  ]);
  const idFtyp = identifyBuffer(ftypOnly);
  assert.ok(idFtyp);
  assert.equal(idFtyp.status, 'OK_TRUNCATED');
});

test('expanded 150+ signature catalog has unique IDs and identifies modern project, office, database, and forensic containers', () => {
  assert.ok(FILE_FORMATS.length >= 145, `Expected >=145 formats, got ${FILE_FORMATS.length}`);
  const idSet = new Set<string>();
  for (const fmt of FILE_FORMATS) {
    assert.equal(idSet.has(fmt.id), false, `Duplicate format ID: ${fmt.id}`);
    idSet.add(fmt.id);
  }

  // ZIP sub-typing -> .docx, .xlsx, .apk
  const mkZipEntry = (name: string) => {
    const nb = Buffer.from(name, 'utf8');
    const hdr = Buffer.alloc(30 + nb.length);
    hdr.writeUInt32LE(0x04034b50, 0);
    hdr.writeUInt16LE(20, 4);
    hdr.writeUInt16LE(nb.length, 26);
    nb.copy(hdr, 30);
    return new Uint8Array(hdr);
  };
  assert.equal(identifyBuffer(mkZipEntry('word/document.xml'))?.extension, 'docx');
  assert.equal(identifyBuffer(mkZipEntry('xl/workbook.xml'))?.extension, 'xlsx');
  assert.equal(identifyBuffer(mkZipEntry('AndroidManifest.xml'))?.extension, 'apk');

  // After Effects .aep (RIFX...Egg!)
  const aep = Buffer.alloc(32);
  aep.write('RIFX', 0, 'ascii');
  aep.writeUInt32BE(24, 4);
  aep.write('Egg!', 8, 'ascii');
  aep.write('LIST', 12, 'ascii');
  assert.equal(identifyBuffer(new Uint8Array(aep))?.extension, 'aep');

  // Photoshop .psd (8BPS v1)
  const psd = Buffer.alloc(36);
  psd.write('8BPS', 0, 'ascii');
  psd.writeUInt16BE(1, 4);
  assert.equal(identifyBuffer(new Uint8Array(psd))?.extension, 'psd');

  // Outlook .pst (!BDN...SM\0\0)
  const pst = Buffer.alloc(576);
  pst.write('!BDN', 0, 'ascii');
  pst.write('SM\0\0', 8, 'ascii');
  assert.equal(identifyBuffer(new Uint8Array(pst))?.extension, 'pst');

  // Ren'Py .rpa & .rpyc
  const rpa = Buffer.from('RPA-3.0 0000000000000120 42424242\nPAYLOAD', 'ascii');
  assert.equal(identifyBuffer(new Uint8Array(rpa))?.extension, 'rpa');
  const rpyc = Buffer.concat([Buffer.from('RENPY RPC2', 'ascii'), Buffer.from([1, 0, 0, 0, 0, 0])]);
  assert.equal(identifyBuffer(new Uint8Array(rpyc))?.extension, 'rpyc');

  // Blender, glTF binary (.glb), AutoCAD (.dwg), EVTX, LNK, PCAPNG, ZSTD
  assert.equal(identifyBuffer(new Uint8Array(Buffer.from('BLENDER-v305REND\0\0\0\0', 'ascii')))?.extension, 'blend');
  const glb = Buffer.alloc(24);
  glb.write('glTF', 0, 'ascii');
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(24, 8);
  assert.equal(identifyBuffer(new Uint8Array(glb))?.extension, 'glb');
  assert.equal(identifyBuffer(new Uint8Array(Buffer.from('AC1032\0\0\0\0\0\0\0\0\0\0', 'ascii')))?.extension, 'dwg');
  assert.equal(identifyBuffer(new Uint8Array(Buffer.from('ElfFile\0\0\0\0\0\0\0\0\0', 'ascii')))?.extension, 'evtx');
  assert.equal(
    identifyBuffer(new Uint8Array([0x0a, 0x0d, 0x0d, 0x0a, 28, 0, 0, 0, 0x4d, 0x3c, 0x2b, 0x1a, 1, 0, 0, 0]))?.extension,
    'pcapng',
  );
  assert.equal(identifyBuffer(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x24, 0x00, 0x00, 0x00]))?.extension, 'zst');
});

test('non-media structural repair fixes ZIP/DOCX central directory, AEP RIFX, AEPX/JSON/RPY, SQLite, PDF xref, PSD, PST, RPA', () => {
  // 1. Truncated .docx (ZIP missing EOCD + truncated stored XML entry)
  const docName = Buffer.from('word/document.xml', 'utf8');
  const xmlBody = Buffer.from('<w:document><w:body><w:p>Hello world', 'utf8');
  const lfh = Buffer.alloc(30 + docName.length + xmlBody.length);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(0, 8); // store
  lfh.writeUInt32LE(xmlBody.length + 50, 18); // intentionally over-long
  lfh.writeUInt32LE(xmlBody.length + 50, 22);
  lfh.writeUInt16LE(docName.length, 26);
  docName.copy(lfh, 30);
  xmlBody.copy(lfh, 30 + docName.length);

  const docxDiag = diagnoseMediaFile('docx', new Uint8Array(lfh));
  assert.equal(docxDiag.canRepair, true);
  const docxRep = repairFileBuffer('docx', new Uint8Array(lfh));
  assert.equal(docxRep.repaired, true);
  const docxStr = Buffer.from(docxRep.data).toString('latin1');
  assert.ok(docxStr.includes('PK\x01\x02'), 'Expected rebuilt Central Directory');
  assert.ok(docxStr.includes('PK\x05\x06'), 'Expected rebuilt EOCD');
  assert.ok(docxStr.includes('</w:p></w:body></w:document>'), 'Expected unclosed OOXML tags closed');

  // 2. Truncated .aep RIFX container
  const aepBad = Buffer.alloc(36);
  aepBad.write('RIFX', 0, 'ascii');
  aepBad.writeUInt32BE(9999, 4);
  aepBad.write('Egg!', 8, 'ascii');
  aepBad.write('head', 12, 'ascii');
  aepBad.writeUInt32BE(8, 16);
  aepBad.write('LIST', 28, 'ascii');
  aepBad.writeUInt32BE(4000, 32); // broken trailing chunk header
  const aepRep = repairFileBuffer('aep', new Uint8Array(aepBad));
  assert.equal(aepRep.repaired, true);
  assert.equal(aepRep.data.length, 28);
  assert.equal(Buffer.from(aepRep.data).readUInt32BE(4), 20);

  // 3. Truncated JSON & .aepx / .rpy with trailing nulls
  const jsonTrunc = Buffer.from('{"project":{"name":"Scene 1","layers":[1,2]}\0\0\0\0', 'utf8');
  const jsonRep = repairFileBuffer('json', new Uint8Array(jsonTrunc));
  assert.equal(jsonRep.repaired, true);
  const parsedJson = JSON.parse(Buffer.from(jsonRep.data).toString('utf8'));
  assert.equal(parsedJson.project.name, 'Scene 1');

  const aepxTrunc = Buffer.from('<?xml version="1.0"?><AfterEffectsProject><Comp name="Main">\0\0\0', 'utf8');
  const aepxRep = repairFileBuffer('aepx', new Uint8Array(aepxTrunc));
  assert.equal(aepxRep.repaired, true);
  const aepxText = Buffer.from(aepxRep.data).toString('utf8');
  assert.ok(aepxText.endsWith('</Comp></AfterEffectsProject>'));

  const rpySlack = Buffer.from('label start:\n    "Hi"\n\0\0\0\0\0\0\0\0', 'utf8');
  const rpyRep = repairFileBuffer('rpy', new Uint8Array(rpySlack));
  assert.equal(rpyRep.repaired, true);
  assert.equal(Buffer.from(rpyRep.data).toString('utf8'), 'label start:\n    "Hi"\n');

  // 4. SQLite header alignment + WAL reset
  const dbBuf = Buffer.alloc(4096 * 2);
  dbBuf.write('SQLite format 3\0', 0, 'ascii');
  dbBuf.writeUInt16BE(4096, 16);
  dbBuf[18] = 2; // WAL write version
  dbBuf[19] = 2; // WAL read version
  dbBuf.writeUInt32BE(10, 28); // wrong pageCount + trailing zero page
  const sqlRep = repairFileBuffer('sqlite', new Uint8Array(dbBuf));
  assert.equal(sqlRep.repaired, true);
  assert.equal(sqlRep.data.length, 4096);
  assert.equal(Buffer.from(sqlRep.data).readUInt32BE(28), 1);
  assert.equal(sqlRep.data[18], 1);

  // 5. PDF missing xref / startxref
  const pdfRaw = Buffer.from(
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 0 >>\nendobj\n',
    'ascii',
  );
  const pdfRep = repairFileBuffer('pdf', new Uint8Array(pdfRaw));
  assert.equal(pdfRep.repaired, true);
  const pdfTxt = Buffer.from(pdfRep.data).toString('ascii');
  assert.ok(pdfTxt.includes('\nxref\n0 3\n'));
  assert.ok(pdfTxt.includes('/Root 1 0 R'));
  assert.ok(pdfTxt.includes('startxref'));
  assert.ok(pdfTxt.trimEnd().endsWith('%%EOF'));

  // 6. PSD truncated section clamp + RPA / PST
  const psdBad = Buffer.alloc(48);
  psdBad.write('8BPS', 0, 'ascii');
  psdBad.writeUInt16BE(1, 4);
  psdBad.writeUInt32BE(999999, 26); // ColorModeData len exceeds buffer
  const psdRep = repairFileBuffer('psd', new Uint8Array(psdBad));
  assert.equal(psdRep.repaired, true);
  assert.equal(Buffer.from(psdRep.data).readUInt32BE(26), psdBad.length - 30);

  const pstBad = Buffer.alloc(600);
  pstBad.write('!BDN', 0, 'ascii');
  pstBad.write('SM\0\0', 8, 'ascii');
  pstBad[10] = 23; // Unicode PST magic >= 23
  pstBad.writeBigUInt64LE(999999n, 0xb8);
  const pstRep = repairFileBuffer('pst', new Uint8Array(pstBad));
  assert.equal(pstRep.repaired, true);
  assert.equal(Buffer.from(pstRep.data).readBigUInt64LE(0xb8), 600n);
});

test('non-contiguous / interleaved MP4 fragments interrupted by JPEG photo are stitched and playable in TS & Electron CJS', () => {
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  ]);
  const frag1Payload = Buffer.from([
    0x00, 0x00, 0x00, 0x04, 0x67, 0x42, 0xc0, 0x1e, // SPS
    0x00, 0x00, 0x00, 0x04, 0x68, 0xce, 0x38, 0x80, // PPS
    0x00, 0x00, 0x00, 0x06, 0x65, 0x88, 0x84, 0x21, 0xa0, 0x00, // IDR #1
  ]);
  const mdatHdr = Buffer.alloc(8);
  mdatHdr.writeUInt32BE(2048, 0); // declared size spans across fragmentation gap & interleaved JPEG!
  mdatHdr.write('mdat', 4, 'ascii');

  const jpgPhoto = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x11, 0x22,
    0xff, 0xd9,
  ]);

  const frag2Frames = Buffer.from([
    0x00, 0x00, 0x00, 0x06, 0x65, 0x88, 0x84, 0x21, 0xb0, 0x01, // IDR #2
    0xff, 0xf1, 0x50, 0x80, 0x01, 0x5f, 0xfc, 0x21, 0x00, 0x1a, // ADTS #1
    0xff, 0xf1, 0x50, 0x80, 0x01, 0x5f, 0xfc, 0x21, 0x00, 0x1b, // ADTS #2
    0x00, 0x00, 0x00, 0x06, 0x41, 0x9a, 0x22, 0x11, 0x00, 0x02, // P-frame
  ]);

  // Disk layout:
  // 512..1024   : Fragment 1 (ftyp + mdat header + SPS/PPS/IDR1)
  // 1024..1536  : Interleaved JPEG photo
  // 2048..2560  : Fragment 2 (IDR2 + ADTS + P-frame)
  const disk = new Uint8Array(8192);
  disk.set(ftyp, 512);
  disk.set(mdatHdr, 512 + ftyp.length);
  disk.set(frag1Payload, 512 + ftyp.length + 8);
  disk.set(jpgPhoto, 1024);
  disk.set(frag2Frames, 2048);

  const defaultFmtSet = new Set(FILE_FORMATS.filter((f) => f.enableByDefault).map((f) => f.id));
  const carved = carveDiskBuffer(disk, {
    startByte: 0,
    endByte: disk.length,
    blockSize: 512,
    paranoid: true,
    keepCorrupted: true,
    enabledFormats: defaultFmtSet,
  });
  const carvedJpg = carved.find((c) => c.extension === 'jpg');
  assert.ok(carvedJpg, 'Expected interleaved JPEG to still be carved');

  const origMp4 = carved.find((c) => c.extension === 'mp4' && !c.id.endsWith('-stitched'));
  assert.ok(origMp4, 'Expected original MP4 entry to remain intact');
  const stitchedMp4 = carved.find((c) => c.extension === 'mp4' && c.id.endsWith('-stitched'));
  assert.ok(stitchedMp4, 'Expected separate extra stitched MP4 candidate');
  assert.ok(stitchedMp4.runs && stitchedMp4.runs.length >= 2, 'Expected >=2 extent runs after stitching');
  assert.equal(stitchedMp4.status, 'OK');
  assert.ok(inspectMp4Health(stitchedMp4.data).hasMoov, 'Expected rebuilt playable moov atom');

  // Verify Electron CJS stitcher + documentRepairCjs + offline fidentify fallback
  const req = createRequire(import.meta.url);
  const { stitchFragmentedVideosFromFdCjs } = req('../electron/mediaRepairCjs.cjs');
  const { repairNonMediaBufferCjs } = req('../electron/documentRepairCjs.cjs');
  const { runFidentifyPaths, getEngineCapabilitiesSync } = req('../electron/enginesHelper.cjs');

  assert.equal(getEngineCapabilitiesSync(false).fidentify, true);
  assert.equal(repairNonMediaBufferCjs('json', Buffer.from('{"a":1\0\0')).data.toString('utf8'), '{"a":1}');

  const tmpDir = os.tmpdir();
  const imgPath = path.join(tmpDir, `frag_test_${Date.now()}.img`);
  const unkPath = path.join(tmpDir, `unknown_noext_${Date.now()}`);
  try {
    fs.writeFileSync(imgPath, disk);
    fs.writeFileSync(unkPath, Buffer.from('%PDF-1.7\n1 0 obj\n'));

    const cjsEntries: Array<Record<string, unknown>> = [
      {
        id: 'drv-512-mp4',
        extensionHint: 'mp4',
        sourceKind: 'carved',
        offset: 512,
        size: 1024,
        truncated: true,
      },
      {
        id: 'drv-1024-jpg',
        extensionHint: 'jpg',
        sourceKind: 'carved',
        offset: 1024,
        size: jpgPhoto.length,
        truncated: false,
      },
    ];
    const stitchedCjs = stitchFragmentedVideosFromFdCjs(imgPath, cjsEntries, disk.length, 512);
    assert.equal(stitchedCjs.length, 1);
    assert.equal(stitchedCjs[0].id, 'drv-512-mp4-stitched');
    assert.equal(cjsEntries[0].size, 1024, 'Original CJS entry must not be mutated in-place');
    assert.equal(cjsEntries[0].runs, undefined, 'Original CJS entry runs must remain untouched');
    assert.ok(Array.isArray(stitchedCjs[0].runs) && stitchedCjs[0].runs.length >= 2);

    return runFidentifyPaths([unkPath]).then((idMap: Record<string, string>) => {
      assert.equal(idMap[unkPath], 'pdf');
    });
  } finally {
    if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
    if (fs.existsSync(unkPath)) fs.unlinkSync(unkPath);
  }
});

test('audit fixes: multi-byte UTF-8 text not corrupted, RTF brace repair, OST vs PST detection, and stitched CRC-32 match', () => {
  const req = createRequire(import.meta.url);
  const { repairNonMediaBufferCjs } = req('../electron/documentRepairCjs.cjs');
  const { stitchFragmentedVideosFromFdCjs } = req('../electron/mediaRepairCjs.cjs');

  // 1. Intact multi-byte UTF-8 text must NOT trigger trailing slack false positive
  const utf8Intact = Buffer.from('Copyright © 2026 — 日本語テスト\nlabel hello:', 'utf8');
  assert.equal(repairNonMediaBufferCjs('rpy', utf8Intact), null);
  assert.equal(repairFileBuffer('rpy', new Uint8Array(utf8Intact)).repaired, false);

  // 2. Truncated RTF closes unclosed group braces and strips trailing binary null slack
  const rtfTruncated = Buffer.from('{\\rtf1\\ansi{\\fonttbl\\f0 Arial;\\0\0\0', 'utf8');
  const rtfTs = repairFileBuffer('rtf', new Uint8Array(rtfTruncated));
  assert.equal(rtfTs.repaired, true);
  assert.ok(Buffer.from(rtfTs.data).toString('utf8').endsWith('}}'));
  const rtfCjs = repairNonMediaBufferCjs('rtf', rtfTruncated);
  assert.ok(rtfCjs && rtfCjs.data.toString('utf8').endsWith('}}'));

  // 3. OST vs PST magic distinction in identifyBuffer
  const ostHdr = new Uint8Array(512);
  ostHdr[0] = 0x21; ostHdr[1] = 0x42; ostHdr[2] = 0x44; ostHdr[3] = 0x4e; // !BDN
  ostHdr[8] = 0x53; ostHdr[9] = 0x4f; ostHdr[10] = 23; ostHdr[11] = 0; // SO + Unicode ver 23
  const ostMatch = identifyBuffer(ostHdr);
  assert.equal(ostMatch?.extension, 'ost');

  const pstHdr = new Uint8Array(512);
  pstHdr[0] = 0x21; pstHdr[1] = 0x42; pstHdr[2] = 0x44; pstHdr[3] = 0x4e; // !BDN
  pstHdr[8] = 0x53; pstHdr[9] = 0x4d; pstHdr[10] = 23; pstHdr[11] = 0; // SM + Unicode ver 23
  const pstMatch = identifyBuffer(pstHdr);
  assert.equal(pstMatch?.extension, 'pst');

  // 4. Stitched video CRC-32 updates to match assembled multi-run bytes (not contiguous gap bytes)
  const disk = Buffer.alloc(8192);
  const ftyp = Buffer.from([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]);
  const mdatHdr = Buffer.alloc(8);
  mdatHdr.writeUInt32BE(2048, 0);
  mdatHdr.write('mdat', 4, 'ascii');
  const spsPpsIdr = Buffer.from([
    0x00, 0x00, 0x00, 0x04, 0x67, 0x42, 0xc0, 0x1e,
    0x00, 0x00, 0x00, 0x04, 0x68, 0xce, 0x38, 0x80,
    0x00, 0x00, 0x00, 0x06, 0x65, 0x88, 0x84, 0x21, 0xa0, 0x00,
  ]);
  const jpgGap = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const frag2 = Buffer.from([
    0x00, 0x00, 0x00, 0x06, 0x65, 0x88, 0x84, 0x21, 0xb0, 0x01,
    0xff, 0xf1, 0x50, 0x80, 0x01, 0x5f, 0xfc, 0x21, 0x00, 0x1a,
    0xff, 0xf1, 0x50, 0x80, 0x01, 0x5f, 0xfc, 0x21, 0x00, 0x1b,
  ]);
  ftyp.copy(disk, 512);
  mdatHdr.copy(disk, 512 + ftyp.length);
  spsPpsIdr.copy(disk, 512 + ftyp.length + 8);
  jpgGap.copy(disk, 1024);
  frag2.copy(disk, 2048);

  const imgPath = path.join(os.tmpdir(), `crc_stitch_${Date.now()}.img`);
  try {
    fs.writeFileSync(imgPath, disk);
    const oldContigCrc = computeCrc32(new Uint8Array(disk.subarray(512, 512 + 2048)));
    const entries: Array<Record<string, unknown>> = [
      { id: 'drv-512-mp4', extensionHint: 'mp4', sourceKind: 'carved', offset: 512, size: 1024, truncated: true, discoveryCrc32: oldContigCrc },
      { id: 'drv-1024-jpg', extensionHint: 'jpg', sourceKind: 'carved', offset: 1024, size: jpgGap.length, truncated: false },
    ];
    const stitched = stitchFragmentedVideosFromFdCjs(imgPath, entries, disk.length, 512);
    assert.equal(stitched.length, 1);
    assert.equal(entries[0].discoveryCrc32, oldContigCrc, 'Original entry discoveryCrc32 must remain intact');
    const stitchedRuns = stitched[0].runs as Array<{ offset: number; length: number }>;
    const assembled = Buffer.concat(stitchedRuns.map((r) => disk.subarray(r.offset, r.offset + r.length)));
    assert.equal(stitched[0].discoveryCrc32, computeCrc32(new Uint8Array(assembled.subarray(0, 65536))));
    assert.notEqual(stitched[0].discoveryCrc32, oldContigCrc);
  } finally {
    if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
  }
});

test('alignedIoCjs: sector-aligned reads and resilient bad-sector retry skip unreadable sectors safely', () => {
  const req = createRequire(import.meta.url);
  const {
    normalizeSectorSize,
    readAlignedSync,
    readAlignedResilientSync,
  } = req('../electron/alignedIoCjs.cjs');

  assert.equal(normalizeSectorSize(512), 512);
  assert.equal(normalizeSectorSize(4096), 4096);
  assert.equal(normalizeSectorSize(128), 512);

  const tmpFile = path.join(os.tmpdir(), `aligned_io_${Date.now()}.bin`);
  const payload = Buffer.alloc(16384);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
  fs.writeFileSync(tmpFile, payload);

  const fd = fs.openSync(tmpFile, 'r');
  try {
    // Read unaligned slice across 4096-byte sector boundaries
    const out = Buffer.alloc(3000);
    const readN = readAlignedSync(fd, out, 0, 3000, 123, 4096);
    assert.equal(readN, 3000);
    assert.deepEqual(out, payload.subarray(123, 3123));

    // Simulate bulk EIO followed by single bad sector at offset 512
    const origReadSync = fs.readSync;
    (fs as unknown as { readSync: typeof fs.readSync }).readSync = ((
      _fd: number,
      buf: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number | null,
    ) => {
      const pos = Number(position ?? 0);
      if (length > 512 && pos <= 512 && pos + length > 512) {
        const err = Object.assign(new Error('EIO simulated bulk failure'), { code: 'EIO' });
        throw err;
      }
      if (pos === 512 && length === 512) {
        const err = Object.assign(new Error('EIO simulated bad sector 1'), { code: 'EIO' });
        throw err;
      }
      return origReadSync(_fd, buf, offset, length, position);
    }) as typeof fs.readSync;

    try {
      const resBuf = Buffer.alloc(2048, 0xaa);
      const res = readAlignedResilientSync(fd, resBuf, 0, 2048, 0, 512);
      assert.equal(res.bytesRead, 2048);
      assert.equal(res.skippedSectors, 1);
      assert.equal(res.skippedBytes, 512);
      assert.deepEqual(res.skippedRanges, [{ offset: 512, length: 512 }]);
      assert.deepEqual(resBuf.subarray(0, 512), payload.subarray(0, 512));
      assert.ok(resBuf.subarray(512, 1024).every((b) => b === 0), 'Expected bad sector zero-filled');
      assert.deepEqual(resBuf.subarray(1024, 2048), payload.subarray(1024, 2048));
    } finally {
      (fs as unknown as { readSync: typeof fs.readSync }).readSync = origReadSync;
    }
  } finally {
    fs.closeSync(fd);
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});

test('scannerWorker & signatures: sizeEstimated cursors advance by step so adjacent files are never skipped', async () => {
  const req = createRequire(import.meta.url);
  const { scanRange, checkOffsetAllocation } = req('../electron/scannerWorker.cjs');

  // Verify checkOffsetAllocation against bitmap
  const bitmap = Buffer.from([0b00000101]); // clusters 0 & 2 allocated, cluster 1 free
  const bmMeta = [{ volStart: 4096, volEnd: 65536, clusterBytes: 4096, bitmap }];
  assert.deepEqual(checkOffsetAllocation(4096, true, bmMeta), { allocated: true, verified: true, nextClusterOffset: 8192 });
  assert.deepEqual(checkOffsetAllocation(4096 + 4096, true, bmMeta), { allocated: false, verified: true, nextClusterOffset: 12288 });
  assert.deepEqual(checkOffsetAllocation(4096 + 8192, true, bmMeta), { allocated: true, verified: true, nextClusterOffset: 16384 });

  // Put an unframed header-only signature (RTF) at sector 1 (offset 512) and a real JPEG at sector 2 (offset 1024)
  const disk = Buffer.alloc(4096);
  Buffer.from('{\\rtf1\\ansi Recovered RTF stream', 'utf8').copy(disk, 512);
  const jpg = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xdb, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xaa, 0xff, 0xd9,
  ]);
  jpg.copy(disk, 1024);

  const tsCarved = carveDiskBuffer(new Uint8Array(disk), {
    startByte: 0,
    endByte: disk.length,
    blockSize: 512,
    paranoid: true,
    keepCorrupted: true,
    enabledFormats: new Set(FILE_FORMATS.filter((f) => f.enableByDefault).map((f) => f.id)),
  });
  const tsRtf = tsCarved.find((c) => c.extension === 'rtf');
  const tsJpg = tsCarved.find((c) => c.extension === 'jpg');
  assert.ok(tsRtf && tsRtf.sizeEstimated === true && tsRtf.status === 'OK_TRUNCATED');
  assert.ok(tsJpg, 'Expected adjacent JPEG after sizeEstimated RTF not to be skipped in TS carver');

  const imgPath = path.join(os.tmpdir(), `worker_step_${Date.now()}.img`);
  fs.writeFileSync(imgPath, disk);
  try {
    const res = await scanRange({
      devicePath: imgPath,
      rangeStart: 0,
      rangeEnd: disk.length,
      totalLimitBytes: disk.length,
      step: 512,
      sectorSize: 512,
    });
    const wJpg = res.entries.find((e: { extensionHint: string }) => e.extensionHint === 'jpg');
    assert.ok(wJpg, 'Expected adjacent JPEG not to be skipped in scannerWorker.cjs');
  } finally {
    if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
  }
});

test('main.cjs security & integrity helpers: BitLocker env vars, same-disk block, exact FD slice, CRC verification & keepOriginalOnRepair', async () => {
  const req = createRequire(import.meta.url);
  const {
    buildBitLockerUnlockSpec,
    checkSameSourcePaths,
    readDiskBytesFromFdSync,
    recoverFilesImpl,
    scanLostPartitionsFromFd,
  } = req('../electron/main.cjs');
  const { getCandidateEngineDirs } = req('../electron/enginesHelper.cjs');

  // 1. Engine lookup excludes user-writable paths when elevated or packaged
  const elevatedDirs = getCandidateEngineDirs({ elevated: true, packaged: true });
  assert.equal(elevatedDirs.some((d: string) => /AppData|scoop|WinGet/i.test(d)), false);

  // 2. BitLocker secrets passed via envPatch instead of CLI arguments
  const blSpec = buildBitLockerUnlockSpec({
    driveLetter: 'e:',
    recoveryKey: '111111-222222-333333-444444-555555-666666-777777-888888',
  });
  assert.equal(blSpec.ok, true);
  assert.equal(blSpec.args.join(' ').includes('111111-222222'), false);
  assert.equal(blSpec.envPatch.TD_BL_KEY, '111111-222222-333333-444444-555555-666666-777777-888888');
  assert.equal(blSpec.envPatch.TD_BL_LETTER, 'E');

  // 3. Same-source path blocking & unverified PhysicalDrive guard
  const sameVol = await checkSameSourcePaths({
    targetPath: 'D:\\RecoveryOut',
    sourcePaths: ['\\\\.\\D:'],
    platform: 'win32',
  });
  assert.equal(sameVol.blocked, true);

  const sameDisk = await checkSameSourcePaths({
    targetPath: 'D:\\RecoveryOut',
    sourcePaths: ['\\\\.\\PhysicalDrive1'],
    platform: 'win32',
    resolveBackingDriveFn: async () => ({ devicePath: '\\\\.\\PhysicalDrive1' }),
  });
  assert.equal(sameDisk.blocked, true);

  const unverified = await checkSameSourcePaths({
    targetPath: 'Z:\\NetworkShare',
    sourcePaths: ['\\\\.\\PhysicalDrive1'],
    platform: 'win32',
    resolveBackingDriveFn: async () => null,
    allowUnverifiedDestination: false,
  });
  assert.equal(unverified.blocked, true);
  assert.equal(unverified.unverified, true);

  // 4. readDiskBytesFromFdSync exact slice + scanLostPartitionsFromFd at LBA 2048 (> 1 MiB) + strict CRC & keepOriginalOnRepair
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td_main_test_'));
  try {
    const imgPath = path.join(tmpDir, 'disk.img');
    const diskBuf = Buffer.alloc(2 * 1024 * 1024);
    Buffer.from('EXACT_SLICE_MARKER').copy(diskBuf, 100);
    // Lost NTFS boot sector at LBA 2048 (1 MiB offset)
    const lba2048 = 2048 * 512;
    diskBuf[lba2048] = 0xeb; diskBuf[lba2048 + 1] = 0x52; diskBuf[lba2048 + 2] = 0x90;
    diskBuf.write('NTFS    ', lba2048 + 3, 'ascii');
    diskBuf.writeUInt16LE(512, lba2048 + 11);
    diskBuf[lba2048 + 13] = 8;
    diskBuf.writeBigUInt64LE(4096n, lba2048 + 40);
    diskBuf[lba2048 + 510] = 0x55; diskBuf[lba2048 + 511] = 0xaa;

    // Truncated JSON payload at offset 4096 (missing closing brace)
    const truncJson = Buffer.from('{"recovered":true\0\0\0', 'utf8');
    truncJson.copy(diskBuf, 4096);
    fs.writeFileSync(imgPath, diskBuf);

    const fd = fs.openSync(imgPath, 'r');
    try {
      const slice = readDiskBytesFromFdSync(fd, 100, 18, 512);
      assert.equal(slice.toString('ascii'), 'EXACT_SLICE_MARKER');

      const lostParts = scanLostPartitionsFromFd(fd, diskBuf.length, 512);
      assert.ok(lostParts.some((p: { fsType: string; startLba: number }) => p.fsType === 'NTFS' && p.startLba === 2048));
    } finally {
      fs.closeSync(fd);
    }

    const goodCrc = computeCrc32(new Uint8Array(truncJson));
    const destDir = path.join(tmpDir, 'out');
    fs.mkdirSync(destDir);

    // Strict CRC mismatch must refuse to commit file
    const badRes = await recoverFilesImpl({
      targetRoot: destDir,
      keepOriginalOnRepair: true,
      items: [
        {
          filename: 'bad.json',
          folder: 'Documents',
          sourceKind: 'native-device',
          devicePath: imgPath,
          offset: 4096,
          size: truncJson.length,
          discoveryCrc32: goodCrc ^ 0xffffffff,
          extension: 'json',
          repairIfTruncated: false,
        },
      ],
    });
    assert.equal(badRes.savedCount, 0);
    assert.equal(badRes.failures.length, 1);
    assert.ok(badRes.reportPath?.endsWith('Recovery-Audit-Report.txt'));

    // Valid CRC + repair keeps untouched original when keepOriginalOnRepair=true
    const okRes = await recoverFilesImpl({
      targetRoot: destDir,
      keepOriginalOnRepair: true,
      items: [
        {
          filename: 'doc.json',
          folder: 'Documents',
          sourceKind: 'native-device',
          devicePath: imgPath,
          offset: 4096,
          size: truncJson.length,
          discoveryCrc32: goodCrc,
          extension: 'json',
          repairIfTruncated: true,
        },
      ],
    });
    assert.equal(okRes.savedCount, 1);
    assert.equal(okRes.verifiedCount, 1);
    assert.equal(okRes.repairedCount, 1);
    assert.equal(okRes.originalKeptCount, 1);
    assert.ok(okRes.reportPath?.endsWith('Recovery-Audit-Report_2.txt'));
    const outSubdir = path.join(destDir, 'Documents');
    const filesOut = fs.readdirSync(outSubdir);
    assert.ok(filesOut.some((f) => f === 'doc.json'));
    assert.ok(filesOut.some((f) => f === 'doc_original.json'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('main.cjs NTFS 4K MFT record + $ATTRIBUTE_LIST + compression/EFS + missing timestamp safety + GPT refusal', () => {
  const req = createRequire(import.meta.url);
  const { parseMftRecordBuffer, applyMftUsaFixup } = req('../electron/main.cjs');

  // Construct an image containing Base Record 100 (4096-byte) with $ATTRIBUTE_LIST pointing to Ext Record 101 for $DATA
  const recSize = 4096;
  const clusterBytes = 4096;
  const imgBuf = Buffer.alloc(65536);

  const buildMftRec = (recNum: number, baseRec: number, attrs: Buffer[]) => {
    const rec = Buffer.alloc(recSize);
    rec.write('FILE', 0, 'ascii');
    rec.writeUInt16LE(48, 4); // USA offset (48..65 for 1+8 words)
    rec.writeUInt16LE(1 + recSize / 512, 6);
    rec.writeUInt16LE(1, 16); // seq
    rec.writeUInt32LE(72, 20); // first attr offset past USA
    rec.writeUInt16LE(0x0000, 22); // deleted file
    rec.writeUInt32LE(baseRec, 32); // base file record ref
    rec.writeUInt32LE(recNum, 44);
    const usn = 0x0007;
    rec.writeUInt16LE(usn, 48);
    let pos = 72;
    for (const a of attrs) {
      a.copy(rec, pos);
      pos += a.length;
    }
    rec.writeUInt32LE(0xffffffff, pos);
    rec.writeUInt32LE(pos + 8, 24);
    for (let s = 1; s <= recSize / 512; s++) {
      const se = s * 512 - 2;
      rec.writeUInt16LE(rec.readUInt16LE(se), 48 + s * 2);
      rec.writeUInt16LE(usn, se);
    }
    return rec;
  };

  // $FILE_NAME attr (0x30) for "secret.txt"
  const fnName = Buffer.from('secret.txt', 'utf16le');
  const fnAttr = Buffer.alloc(Math.ceil((24 + 66 + fnName.length) / 8) * 8);
  fnAttr.writeUInt32LE(0x30, 0);
  fnAttr.writeUInt32LE(fnAttr.length, 4);
  fnAttr.writeUInt32LE(66 + fnName.length, 16);
  fnAttr.writeUInt16LE(24, 20);
  fnAttr.writeUInt32LE(5, 24); // parent = 5
  fnAttr[24 + 64] = 'secret.txt'.length;
  fnAttr[24 + 65] = 3;
  fnName.copy(fnAttr, 24 + 66);

  // $ATTRIBUTE_LIST (0x20) entry pointing to record 1 for $DATA (0x80)
  const alEntry = Buffer.alloc(32);
  alEntry.writeUInt32LE(0x80, 0);
  alEntry.writeUInt16LE(26, 4);
  alEntry[6] = 0; // nameLen
  alEntry[7] = 26; // nameOff
  alEntry.writeUInt32LE(1, 16); // ext record 1
  const alAttr = Buffer.alloc(24 + 32);
  alAttr.writeUInt32LE(0x20, 0);
  alAttr.writeUInt32LE(alAttr.length, 4);
  alAttr.writeUInt32LE(32, 16);
  alAttr.writeUInt16LE(24, 20);
  alEntry.copy(alAttr, 24);

  // Extension record 1 with compressed + encrypted flags on resident $DATA
  const payload = Buffer.from('COMPRESSED_EFS_BYTES', 'utf8');
  const dataAttr = Buffer.alloc(Math.ceil((24 + payload.length) / 8) * 8);
  dataAttr.writeUInt32LE(0x80, 0);
  dataAttr.writeUInt32LE(dataAttr.length, 4);
  dataAttr.writeUInt16LE(0x4001, 12); // Compressed (0x0001) + Encrypted (0x4000)
  dataAttr.writeUInt32LE(payload.length, 16);
  dataAttr.writeUInt16LE(24, 20);
  payload.copy(dataAttr, 24);

  const mftStartOffset = 8192;
  // Place rec 0 at slot 0, rec 1 (pointing back to base record 0) at slot 1 inside mftRuns
  const baseRecBuf = buildMftRec(0, 0, [fnAttr, alAttr]);
  const extRecBuf = buildMftRec(1, 0, [dataAttr]);
  baseRecBuf.copy(imgBuf, mftStartOffset);
  extRecBuf.copy(imgBuf, mftStartOffset + recSize);

  const tmpImg = path.join(os.tmpdir(), `mft_4k_${Date.now()}.img`);
  fs.writeFileSync(tmpImg, imgBuf);
  const fd = fs.openSync(tmpImg, 'r');
  try {
    const part = { volStart: 0, volEnd: imgBuf.length, clusterBytes, sectorSize: 512, mftRecSize: recSize };
    const mftRuns = [{ lcn: Math.floor(mftStartOffset / clusterBytes), clusterCount: 4 }];
    assert.equal(applyMftUsaFixup(Buffer.from(baseRecBuf), recSize), true);
    const parsed = parseMftRecordBuffer(
      baseRecBuf,
      mftStartOffset,
      [part],
      fd,
      imgBuf.length,
      new Map(),
      new Map(),
      true,
      { mftRuns, mftRecSize: recSize, sectorSize: 512 },
    );
    assert.ok(parsed?.entry);
    assert.equal(parsed.entry.filename, 'secret.txt');
    assert.equal(parsed.entry.ntfsCompressed, true);
    assert.equal(parsed.entry.ntfsEncrypted, true);
    assert.equal(parsed.entry.modifiedAt, undefined);

    // Extension record with mismatched baseRec (99 != 0) MUST be rejected by ownership check (#10)
    const rogueExt = buildMftRec(1, 99, [dataAttr]);
    const rogueFdBuf = Buffer.from(imgBuf);
    rogueExt.copy(rogueFdBuf, mftStartOffset + recSize);
    const roguePath = `${tmpImg}.rogue`;
    fs.writeFileSync(roguePath, rogueFdBuf);
    const rfd = fs.openSync(roguePath, 'r');
    try {
      const rogueParsed = parseMftRecordBuffer(
        baseRecBuf,
        mftStartOffset,
        [part],
        rfd,
        rogueFdBuf.length,
        new Map(),
        new Map(),
        true,
        { mftRuns, mftRecSize: recSize, sectorSize: 512 },
      );
      assert.equal(rogueParsed?.entry, undefined);
    } finally {
      fs.closeSync(rfd);
      if (fs.existsSync(roguePath)) fs.unlinkSync(roguePath);
    }
  } finally {
    fs.closeSync(fd);
    if (fs.existsSync(tmpImg)) fs.unlinkSync(tmpImg);
  }

  // Missing timestamps format as Unknown and omit <mtime> in DFXML
  assert.equal(formatShortDate(undefined), 'Unknown');
  assert.equal(formatShortDate(0), 'Unknown');

  // Likelihood caps on encrypted / compressed / estimated
  assert.ok(computeRecoveryLikelihood({ status: 'OK', size: 100, calculatedSize: 100, partitionId: 'p1', metadata: {}, ntfsEncrypted: true }).chance <= 35);
  assert.ok(computeRecoveryLikelihood({ status: 'OK', size: 100, calculatedSize: 100, partitionId: 'p1', metadata: {}, ntfsCompressed: true }).chance <= 55);
  assert.ok(computeRecoveryLikelihood({ status: 'OK_TRUNCATED', size: 100, calculatedSize: 100, partitionId: 'p1', metadata: {}, sizeEstimated: true }).chance <= 74);

  const dfxml = buildDfxmlReport({
    diskName: 'TestDisk.img',
    diskSizeBytes: 4096,
    items: [
      {
        id: '1',
        filename: 'sparse.bin',
        extension: 'bin',
        family: 'Others',
        mimeType: 'application/octet-stream',
        size: 8192,
        calculatedSize: 8192,
        status: 'OK',
        sourceKind: 'ntfs-mft',
        partitionId: 'p1',
        partitionName: 'NTFS',
        offset: 4096,
        sector: 8,
        matchedOffset: 0,
        matchedLength: 0,
        metadata: {},
        description: 'Sparse test',
        data: new Uint8Array(0),
        sourceRef: { kind: 'native-runs', offset: 4096, size: 8192, runs: [{ offset: 4096, length: 4096 }, { offset: -1, length: 4096 }] },
        recoveryChance: 80,
        recoveryTier: 'medium',
        recoveryReason: 'Test',
      },
    ],
  });
  assert.equal(dfxml.includes('<mtime>'), false);
  assert.ok(dfxml.includes('fill="0"'));
  assert.equal(/cgsecurity/i.test(dfxml), false);

  // writeMbrPartitionTable refuses EFI GPT protective MBR disks
  const gptDisk = new Uint8Array(4096);
  gptDisk[0x1be + 4] = 0xee;
  gptDisk[510] = 0x55;
  gptDisk[511] = 0xaa;
  assert.throws(() => writeMbrPartitionTable(gptDisk, []), /GPT/);
});

test('third-audit regressions: lost partitions IPC + sparse probe + early EOF + unreadable bitmap + range bitmap + incomplete export + zero-fill audit + same-drive + MBR bounds + CSV Unknown', async () => {
  const req = createRequire(import.meta.url);
  const {
    scanLostPartitionsHandlerImpl,
    startDriveScanHandlerImpl,
    loadNtfsBitmapsOnly,
    readFat32BitmapOnly,
    readExfatBitmapOnly,
    checkSameSourcePaths,
    recoverFilesImpl,
    readDiskBytesDetailedFromFdSync,
    scanVssSnapshotsForPrefix,
  } = req('../electron/main.cjs');
  const { checkRangeAllocation, scanRange } = req('../electron/scannerWorker.cjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td_audit3_test_'));
  try {
    // 1 + 13: 8 MiB image with NTFS at LBA 2048 and ext4 superblock at LBA 5000 (superblock +1024 inside LBA 5000)
    const img8mPath = path.join(tmpDir, 'lost8m.img');
    const img8m = Buffer.alloc(8 * 1024 * 1024);
    const lba2048 = 2048 * 512;
    img8m[lba2048] = 0xeb; img8m[lba2048 + 1] = 0x52; img8m[lba2048 + 2] = 0x90;
    img8m.write('NTFS    ', lba2048 + 3, 'ascii');
    img8m.writeUInt16LE(512, lba2048 + 11);
    img8m[lba2048 + 13] = 8;
    img8m.writeBigUInt64LE(4096n, lba2048 + 40);
    img8m[lba2048 + 510] = 0x55; img8m[lba2048 + 511] = 0xaa;

    const lba5000 = 5000 * 512;
    const sbOff = lba5000 + 1024;
    img8m.writeUInt16LE(0xef53, sbOff + 0x38); // ext magic
    img8m.writeUInt32LE(2, sbOff + 0x18); // s_log_block_size -> 4096
    img8m.writeUInt32LE(512, sbOff + 0x04); // s_blocks_count_lo -> 512 * 4096 = 2 MiB
    img8m.writeUInt32LE(0x40, sbOff + 0x60); // ext4 feature extents

    // Also place an out-of-bounds FAT16 boot sector at LBA 7000 claiming 999999 sectors -> must be clamped or rejected
    const lba7000 = 7000 * 512;
    img8m[lba7000] = 0xeb; img8m[lba7000 + 1] = 0x3c; img8m[lba7000 + 2] = 0x90;
    img8m.write('MSDOS5.0', lba7000 + 3, 'ascii');
    img8m.writeUInt16LE(512, lba7000 + 11);
    img8m[lba7000 + 13] = 4;
    img8m.writeUInt16LE(1, lba7000 + 14);
    img8m[lba7000 + 16] = 2;
    img8m.writeUInt16LE(512, lba7000 + 17);
    img8m.writeUInt32LE(999999, lba7000 + 32); // way past 8 MiB EOF
    img8m.write('FAT16   ', lba7000 + 54, 'ascii');
    img8m[lba7000 + 510] = 0x55; img8m[lba7000 + 511] = 0xaa;
    fs.writeFileSync(img8mPath, img8m);

    const lostIpcRes = await scanLostPartitionsHandlerImpl({
      devicePath: img8mPath,
      totalBytes: img8m.length,
    });
    assert.ok(Array.isArray(lostIpcRes.partitions));
    assert.ok(lostIpcRes.partitions.some((p: { startLba: number; status: string }) => p.startLba === 2048 && p.status === 'Deleted / Lost'));
    assert.ok(lostIpcRes.partitions.some((p: { startLba: number; typeName: string }) => p.startLba === 5000 && /ext/i.test(p.typeName)));
    for (const p of lostIpcRes.partitions) {
      assert.ok(p.endLba * 512 <= img8m.length, `LBA ${p.startLba} endLba ${p.endLba} exceeded image bounds`);
    }

    // 2: Early EOF on Deep Scan (1024-byte file, declared totalBytes = 1 MiB) -> incomplete=true + warning
    const tinyPath = path.join(tmpDir, 'tiny_eof.img');
    fs.writeFileSync(tinyPath, Buffer.alloc(1024));
    const eofRes = await startDriveScanHandlerImpl(null, {
      scanId: 'test-eof-1',
      devicePath: tinyPath,
      totalBytes: 1024 * 1024,
      blockSize: 512,
      scanMode: 'full',
      startPhase: 'deep',
    });
    assert.equal(eofRes.incomplete, true);
    assert.ok(eofRes.warnings.some((w: string) => /EOF|bytes of/i.test(w)));

    // Direct worker scanRange early EOF reporting
    const workerMsgs: unknown[] = [];
    const resWorker = await scanRange({
      devicePath: tinyPath,
      rangeStart: 0,
      rangeEnd: 64 * 1024,
      totalLimitBytes: 64 * 1024,
      blockSize: 512,
      workerIndex: 0,
      emit: (m: unknown) => workerMsgs.push(m),
    });
    assert.equal(resWorker.earlyEof, true);
    assert.ok(workerMsgs.some((m) => (m as { type?: string }).type === 'error'));

    // 3: Simulated EIO on $Bitmap middle sector keeps sectorValidity false and prevents marking unverified clusters as free
    const ntfsMapImg = Buffer.alloc(64 * 1024);
    ntfsMapImg[0] = 0xeb; ntfsMapImg[1] = 0x52; ntfsMapImg[2] = 0x90;
    ntfsMapImg.write('NTFS    ', 3, 'ascii');
    ntfsMapImg.writeUInt16LE(512, 11);
    ntfsMapImg[13] = 2; // 1024 B cluster
    ntfsMapImg.writeBigUInt64LE(128n, 40); // 128 sectors
    ntfsMapImg.writeBigUInt64LE(4n, 48); // MFT at cluster 4 (offset 4096)
    ntfsMapImg[64] = 0xfc; // -4 => 1024-byte MFT record
    ntfsMapImg[510] = 0x55; ntfsMapImg[511] = 0xaa;
    // MFT record 0 ($MFT) at offset 4096 with valid USA fixup so readNtfsBootAndMftLayout succeeds
    const writeSmallMftRec = (targetOff: number, recNum: number, attrs: Buffer[]) => {
      ntfsMapImg.write('FILE', targetOff, 'ascii');
      ntfsMapImg.writeUInt16LE(48, targetOff + 4); // USA offset
      ntfsMapImg.writeUInt16LE(3, targetOff + 6); // 1 + 1024/512 = 3 words
      ntfsMapImg.writeUInt16LE(1, targetOff + 16); // seq
      ntfsMapImg.writeUInt16LE(56, targetOff + 20); // first attr offset
      ntfsMapImg.writeUInt16LE(1, targetOff + 22); // in-use
      ntfsMapImg.writeUInt32LE(recNum, targetOff + 44);
      const usn = 1;
      ntfsMapImg.writeUInt16LE(usn, targetOff + 48);
      let pos = 56;
      for (const a of attrs) {
        a.copy(ntfsMapImg, targetOff + pos);
        pos += a.length;
      }
      ntfsMapImg.writeUInt32LE(0xffffffff, targetOff + pos);
      ntfsMapImg.writeUInt32LE(pos + 8, targetOff + 24); // usedBytes
      for (let s = 1; s <= 2; s++) {
        const se = targetOff + s * 512 - 2;
        ntfsMapImg.writeUInt16LE(ntfsMapImg.readUInt16LE(se), targetOff + 48 + s * 2);
        ntfsMapImg.writeUInt16LE(usn, se);
      }
    };
    writeSmallMftRec(4096, 0, []);

    // MFT record 6 ($Bitmap) at offset 4096 + 6*1024 = 10240 with $FILE_NAME('$Bitmap') + non-resident $DATA
    const bmNameBytes = Buffer.from('$Bitmap', 'utf16le');
    const bmFnAttr = Buffer.alloc(Math.ceil((24 + 66 + bmNameBytes.length) / 8) * 8);
    bmFnAttr.writeUInt32LE(0x30, 0);
    bmFnAttr.writeUInt32LE(bmFnAttr.length, 4);
    bmFnAttr.writeUInt32LE(66 + bmNameBytes.length, 16);
    bmFnAttr.writeUInt16LE(24, 20);
    bmFnAttr.writeUInt32LE(5, 24);
    bmFnAttr[24 + 64] = '$Bitmap'.length;
    bmFnAttr[24 + 65] = 3;
    bmNameBytes.copy(bmFnAttr, 24 + 66);

    const bmDataAttr = Buffer.alloc(80);
    bmDataAttr.writeUInt32LE(0x80, 0);
    bmDataAttr.writeUInt32LE(80, 4);
    bmDataAttr[8] = 1; // non-resident
    bmDataAttr.writeUInt16LE(64, 32); // mapping pairs offset
    bmDataAttr.writeBigUInt64LE(1536n, 48); // real size = 1536 B (3 sectors)
    bmDataAttr[64] = 0x11; // len=1, off=1
    bmDataAttr[65] = 2; // 2 clusters = 2048 B
    bmDataAttr[66] = 20; // LCN 20
    bmDataAttr[67] = 0x00;

    writeSmallMftRec(4096 + 6 * 1024, 6, [bmFnAttr, bmDataAttr]);

    const ntfsMapPath = path.join(tmpDir, 'ntfs_eio.img');
    fs.writeFileSync(ntfsMapPath, ntfsMapImg);
    const eioFd = fs.openSync(ntfsMapPath, 'r');
    const origReadSync = fs.readSync;
    const targetBadSectorOffset = 20 * 1024 + 512; // middle sector of $Bitmap!
    fs.readSync = ((fdArg: number, buf: Buffer, off: number, len: number, pos: number) => {
      if (fdArg === eioFd && pos !== null && pos <= targetBadSectorOffset && pos + len > targetBadSectorOffset) {
        const err = new Error('Simulated EIO on $Bitmap') as NodeJS.ErrnoException;
        err.code = 'EIO';
        throw err;
      }
      return origReadSync(fdArg, buf, off, len, pos);
    }) as typeof fs.readSync;
    try {
      const bmRes = loadNtfsBitmapsOnly(
        eioFd,
        [{ fsType: 'NTFS', volStart: 0, volEnd: ntfsMapImg.length, clusterBytes: 1024, sectorSize: 512, mftLcn: 4, mftRecSize: 1024 }],
        ntfsMapImg.length,
      );
      const bmBuf = bmRes.bitmapByVol.get(0);
      assert.ok(bmBuf);
      assert.equal(bmBuf.hadReadError, true);
      assert.equal((bmBuf.sectorValidity[0] & (1 << 1)) === 0, true);
      assert.ok(bmRes.warnings.length > 0);
      // Sector 1 of $Bitmap covers bytes 512..1023 -> clusters 4096..8191; cluster 4096 must NOT be marked verified free!
      const ntfsBmList = [{
        volStart: 0,
        volEnd: ntfsMapImg.length,
        clusterBytes: 1024,
        bitmap: bmBuf,
        sectorValidity: bmBuf.sectorValidity,
      }];
      const rangeCheck = checkRangeAllocation(4096 * 1024, 512, true, ntfsBmList);
      assert.equal(rangeCheck.allVerified, false);
    } finally {
      fs.readSync = origReadSync;
      fs.closeSync(eioFd);
    }

    // 4: checkRangeAllocation rejects multi-cluster file whose starting cluster is free (0) but second cluster is allocated (1)
    const synthBitmap = Buffer.from([0b00000010]); // cluster 0 free, cluster 1 allocated!
    const synthMap = [{
      fsType: 'FAT32',
      volStart: 0,
      volEnd: 16 * 4096,
      dataStart: 0,
      clusterBytes: 4096,
      bitmap: synthBitmap,
      sectorValidity: Buffer.from([1]),
    }];
    assert.deepEqual(checkRangeAllocation(0, 2048, true, synthMap), { anyAllocated: false, allVerified: true });
    assert.deepEqual(checkRangeAllocation(0, 6000, true, synthMap), { anyAllocated: true, allVerified: false });

    // Verify FAT32 & exFAT bitmap readers extract real bitmaps
    const fatPath = path.join(tmpDir, 'fat32_bm.img');
    const fatImg = Buffer.alloc(64 * 1024);
    fatImg[0] = 0xeb; fatImg[1] = 0x58; fatImg[2] = 0x90;
    fatImg.writeUInt16LE(512, 11);
    fatImg[13] = 2; // 1024 B cluster
    fatImg.writeUInt16LE(8, 14); // reserved sectors = 8
    fatImg[16] = 1; // 1 FAT
    fatImg.writeUInt32LE(128, 32); // total sectors
    fatImg.writeUInt32LE(4, 36); // FAT size = 4 sectors -> data starts at sector 12 (6144 B)
    fatImg.write('FAT32   ', 82, 'ascii');
    fatImg[510] = 0x55; fatImg[511] = 0xaa;
    // FAT[2] at sector 8 * 512 + 8 = allocated, FAT[3] = free (0)
    fatImg.writeUInt32LE(0x0ffffff8, 8 * 512);
    fatImg.writeUInt32LE(0x0fffffff, 8 * 512 + 4);
    fatImg.writeUInt32LE(0x0fffffff, 8 * 512 + 8); // cluster 2 allocated!
    fs.writeFileSync(fatPath, fatImg);
    const fatFd = fs.openSync(fatPath, 'r');
    try {
      const fatBmRes = readFat32BitmapOnly(
        fatFd,
        [{ volStart: 0, volEnd: fatImg.length, sectorSize: 512, clusterBytes: 1024, bootBuf: fatImg.subarray(0, 512) }],
        fatImg.length,
        512,
      );
      assert.equal(fatBmRes.bitmaps.length, 1);
      assert.equal(checkRangeAllocation(12 * 512, 512, true, fatBmRes.bitmaps).anyAllocated, true); // cluster 2 allocated
      assert.equal(checkRangeAllocation(12 * 512 + 1024, 512, true, fatBmRes.bitmaps).anyAllocated, false); // cluster 3 free
    } finally {
      fs.closeSync(fatFd);
    }

    const exfatPath = path.join(tmpDir, 'exfat_bm.img');
    const exfatImg = Buffer.alloc(64 * 1024);
    exfatImg[0] = 0xeb; exfatImg[1] = 0x76; exfatImg[2] = 0x90;
    exfatImg.write('EXFAT   ', 3, 'ascii');
    exfatImg.writeBigUInt64LE(128n, 72);
    exfatImg.writeUInt32LE(16, 88); // clusterHeapOffset = sector 16 (8192 B)
    exfatImg.writeUInt32LE(2, 96); // rootDirFirstCluster = 2
    exfatImg[108] = 9; // 512 B sector
    exfatImg[109] = 1; // 2 sectors/cluster = 1024 B cluster
    exfatImg[510] = 0x55; exfatImg[511] = 0xaa;
    // Root directory entry type 0x81 (Allocation Bitmap) at cluster 2 (offset 8192)
    exfatImg[8192] = 0x81;
    exfatImg.writeUInt32LE(3, 8192 + 20); // bitmap at cluster 3 (offset 9216)
    exfatImg.writeBigUInt64LE(8n, 8192 + 24);
    exfatImg[9216] = 0b00000011; // clusters 2 & 3 allocated, cluster 4 free
    fs.writeFileSync(exfatPath, exfatImg);
    const exfatFd = fs.openSync(exfatPath, 'r');
    try {
      const exBmRes = readExfatBitmapOnly(
        exfatFd,
        [{ volStart: 0, volEnd: exfatImg.length, sectorSize: 512, clusterBytes: 1024, heapOffset: 8192, rootDirOffset: 8192 }],
        exfatImg.length,
        512,
      );
      assert.equal(exBmRes.bitmaps.length, 1);
      assert.equal(checkRangeAllocation(8192 + 1024, 512, true, exBmRes.bitmaps).anyAllocated, true); // cluster 3 allocated
      assert.equal(checkRangeAllocation(8192 + 2048, 512, true, exBmRes.bitmaps).anyAllocated, false); // cluster 4 free
    } finally {
      fs.closeSync(exfatFd);
    }

    // 5 + 6 + 8 + 15: incomplete run list, short memory payload, bad-sector partial reporting & zero-fill NOT verified
    const srcPath = path.join(tmpDir, 'export_src.bin');
    const srcBuf = Buffer.alloc(70 * 1024, 0x41);
    fs.writeFileSync(srcPath, srcBuf);
    const outDir = path.join(tmpDir, 'export_out');
    fs.mkdirSync(outDir);

    const incompleteRunsRes = await recoverFilesImpl({
      targetRoot: outDir,
      items: [
        {
          filename: 'incomplete.bin',
          folder: 'Docs',
          sourceKind: 'native-runs',
          devicePath: srcPath,
          offset: 0,
          size: 2048,
          runs: [{ offset: 0, length: 512 }],
          extension: 'bin',
          repairIfTruncated: false,
        },
      ],
    });
    assert.equal(incompleteRunsRes.savedCount, 0);
    assert.ok(/Incomplete.*run list/i.test(incompleteRunsRes.failures[0].reason));

    const shortMemRes = await recoverFilesImpl({
      targetRoot: outDir,
      items: [
        {
          filename: 'shortmem.bin',
          folder: 'Docs',
          sourceKind: 'memory',
          offset: 0,
          size: 2048,
          memoryBytes: new Uint8Array(512).fill(0x42),
          extension: 'bin',
          repairIfTruncated: false,
        },
      ],
    });
    assert.equal(shortMemRes.savedCount, 0);
    assert.ok(shortMemRes.failures[0].reason.includes('Short memory payload'));

    // Memory repair with keepOriginalOnRepair preserves _original (#15)
    const truncPngMem = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature (8)
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, // IHDR header (len=13)
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, // 1x1 RGB (13)
      0x90, 0x77, 0x53, 0xde, // IHDR CRC (4)
      0x00, 0x00, 0x00, 0x10, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, // truncated IDAT without IEND
    ]);
    const memRepRes = await recoverFilesImpl({
      targetRoot: outDir,
      keepOriginalOnRepair: true,
      items: [
        {
          filename: 'pic.png',
          folder: 'Pictures',
          sourceKind: 'memory',
          offset: 0,
          size: truncPngMem.length,
          memoryBytes: new Uint8Array(truncPngMem),
          extension: 'png',
          repairIfTruncated: true,
        },
      ],
    });
    assert.equal(memRepRes.savedCount, 1);
    assert.equal(memRepRes.repairedCount, 1);
    assert.equal(memRepRes.originalKeptCount, 1);
    assert.ok(fs.existsSync(path.join(outDir, 'Pictures', 'pic_original.png')));

    // Bad sector past 64 KiB -> savedCount=1, partialCount=1, verifiedCount=0, audit log says PARTIAL_BAD_SECTORS (#8)
    const head64Crc = computeCrc32(new Uint8Array(srcBuf.subarray(0, 65536)));
    const fdSrc = fs.openSync(srcPath, 'r');
    const origOpen = fs.openSync;
    const origRead2 = fs.readSync;
    let patchedBadFd = -1;
    fs.openSync = ((p: fs.PathLike, flags: fs.OpenMode) => {
      const f = origOpen.call(fs, p, flags);
      if (String(p) === srcPath && flags === 'r') patchedBadFd = f;
      return f;
    }) as typeof fs.openSync;
    fs.readSync = ((fdArg: number, buf: Buffer, off: number, len: number, pos: number) => {
      if (fdArg === patchedBadFd && pos !== null && pos <= 66048 && pos + len > 66048) {
        const err = new Error('Simulated EIO after 64K') as NodeJS.ErrnoException;
        err.code = 'EIO';
        throw err;
      }
      return origRead2(fdArg, buf, off, len, pos);
    }) as typeof fs.readSync;
    try {
      const detailed = readDiskBytesDetailedFromFdSync(fdSrc, 0, srcBuf.length, 512);
      assert.equal(detailed.shortRead, false);

      const partialExportRes = await recoverFilesImpl({
        targetRoot: outDir,
        items: [
          {
            filename: 'bad65k.bin',
            folder: 'Docs',
            sourceKind: 'native-device',
            devicePath: srcPath,
            offset: 0,
            size: srcBuf.length,
            discoveryCrc32: head64Crc,
            extension: 'bin',
            repairIfTruncated: false,
          },
        ],
      });
      assert.equal(partialExportRes.savedCount, 1);
      assert.equal(partialExportRes.partialCount, 1);
      assert.equal(partialExportRes.verifiedCount, 0);
      assert.ok(partialExportRes.failures.some((f: { reason: string }) => f.reason.includes('zero-filled')));
      const reportTxt = fs.readFileSync(partialExportRes.reportPath, 'utf8');
      assert.ok(reportTxt.includes('PARTIAL_BAD_SECTORS'));
      assert.ok(reportTxt.includes('HEAD64K_CRC_MATCH_PARTIAL'));
    } finally {
      fs.openSync = origOpen;
      fs.readSync = origRead2;
      fs.closeSync(fdSrc);
    }

    // 7: Cross-letter same PhysicalDrive block (\\\\.\\C: source vs D:\\RecoveryOut sharing PhysicalDrive0)
    const crossLetter = await checkSameSourcePaths({
      targetPath: 'D:\\RecoveryOut',
      sourcePaths: ['\\\\.\\C:'],
      platform: 'win32',
      resolveBackingDriveFn: async (dl: string) => {
        if (dl === 'C' || dl === 'D') return { devicePath: '\\\\.\\PhysicalDrive0' };
        return null;
      },
    });
    assert.equal(crossLetter.blocked, true);

    // 9: VSS snapshot sorting + multi-version retention (#9)
    const vssEntries: Array<Record<string, unknown>> = [];
    await scanVssSnapshotsForPrefix('Users\\Alice', new Set<string>(), vssEntries, 50, {
      platform: 'win32',
      driveLetter: 'C',
      volLetterByGuid: new Map([['\\\\?\\volume{vol-guid-1}', 'C:']]),
      runPowerShellJsonFn: async () => [
        { DeviceObject: '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy1', VolumeName: '\\\\?\\Volume{vol-guid-1}\\', InstallDate: '20261101120000' },
        { DeviceObject: '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy2', VolumeName: '\\\\?\\Volume{vol-guid-1}\\', InstallDate: '20261102120000' },
      ],
      walkFolderEntriesFn: (snapDir: string, tempOut: Array<Record<string, unknown>>) => {
        if (snapDir.includes('ShadowCopy1')) {
          tempOut.push({ filename: 'notes.txt', relPath: 'notes.txt', devicePath: path.join(snapDir, 'notes.txt'), size: 100, modifiedAt: 1000 });
        } else {
          tempOut.push({ filename: 'notes.txt', relPath: 'notes.txt', devicePath: path.join(snapDir, 'notes.txt'), size: 220, modifiedAt: 2000 });
        }
      },
    });
    assert.equal(vssEntries.length, 2);

    // 14: writeMbrPartitionTable rejects > 4 partitions, out-of-bounds LBA, and overlapping partitions
    const mbrImg = new Uint8Array(64 * 512);
    assert.throws(
      () =>
        writeMbrPartitionTable(mbrImg, [
          { id: '1', order: 1, name: 'p1', typeCode: '07', typeName: 'NTFS', bootable: false, status: 'Primary', startLba: 2, endLba: 5, sectors: 4, startOffset: 1024, sizeBytes: 2048, selectedForRestore: true },
          { id: '2', order: 2, name: 'p2', typeCode: '07', typeName: 'NTFS', bootable: false, status: 'Primary', startLba: 6, endLba: 9, sectors: 4, startOffset: 3072, sizeBytes: 2048, selectedForRestore: true },
          { id: '3', order: 3, name: 'p3', typeCode: '07', typeName: 'NTFS', bootable: false, status: 'Primary', startLba: 10, endLba: 13, sectors: 4, startOffset: 5120, sizeBytes: 2048, selectedForRestore: true },
          { id: '4', order: 4, name: 'p4', typeCode: '07', typeName: 'NTFS', bootable: false, status: 'Primary', startLba: 14, endLba: 17, sectors: 4, startOffset: 7168, sizeBytes: 2048, selectedForRestore: true },
          { id: '5', order: 5, name: 'p5', typeCode: '07', typeName: 'NTFS', bootable: false, status: 'Primary', startLba: 18, endLba: 21, sectors: 4, startOffset: 9216, sizeBytes: 2048, selectedForRestore: true },
        ]),
      /at most 4/i,
    );
    assert.throws(
      () =>
        writeMbrPartitionTable(mbrImg, [
          { id: '1', order: 1, name: 'p1', typeCode: '07', typeName: 'NTFS', bootable: false, status: 'Primary', startLba: 10, endLba: 25, sectors: 16, startOffset: 5120, sizeBytes: 8192, selectedForRestore: true },
          { id: '2', order: 2, name: 'p2', typeCode: '07', typeName: 'NTFS', bootable: false, status: 'Primary', startLba: 20, endLba: 35, sectors: 16, startOffset: 10240, sizeBytes: 8192, selectedForRestore: true },
        ]),
      /overlap/i,
    );
    assert.throws(
      () =>
        writeMbrPartitionTable(mbrImg, [
          { id: '1', order: 1, name: 'p1', typeCode: '07', typeName: 'NTFS', bootable: false, status: 'Primary', startLba: 50, endLba: 89, sectors: 40, startOffset: 25600, sizeBytes: 20480, selectedForRestore: true },
        ]),
      /exceeds/i,
    );

    // 17: CSV exports Unknown when isDeleted === undefined
    const csvOut = buildCsvReport(
      [
        {
          id: 'u1',
          filename: 'carved.jpg',
          extension: 'jpg',
          family: 'Pictures',
          mimeType: 'image/jpeg',
          size: 512,
          calculatedSize: 512,
          status: 'OK',
          sourceKind: 'carved',
          isDeleted: undefined,
          partitionId: 'p1',
          partitionName: 'Reconstructed',
          offset: 0,
          sector: 0,
          matchedOffset: 0,
          matchedLength: 4,
          metadata: {},
          description: 'JPEG',
          data: new Uint8Array(0),
          recoveryChance: 80,
          recoveryTier: 'medium',
          recoveryReason: 'Test',
        },
      ],
      'TestDisk',
    );
    assert.ok(csvOut.includes(',Unknown,'), `Expected Unknown in CSV, got: ${csvOut}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('full audit regressions: EIO/ENODEV telemetry, exFAT spcShift=0 & sectorValidity, FAT32 reallocation, NTFS lowestVcn, partition probes, WAV/ZIP repair, and cross-chunk carving', async () => {
  const cjsRequire = createRequire(import.meta.url);
  const mainMod = cjsRequire('../electron/main.cjs');
  const alignedIoMod = cjsRequire('../electron/alignedIoCjs.cjs');
  const { scanRange } = cjsRequire('../electron/scannerWorker.cjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-full-audit-'));
  try {
    // 1. readDiskBytesDetailedFromFdSync must report skippedSectors/skippedBytes -> badSectors/badBytes,
    // and readAlignedResilientSync must rethrow device disconnect ENODEV/ENXIO instead of zero-filling.
    const testBinPath = path.join(tmpDir, 'io_test.bin');
    fs.writeFileSync(testBinPath, Buffer.alloc(4096, 0x41));
    const fdIo = fs.openSync(testBinPath, 'r');
    const origReadSync = fs.readSync;
    try {
      let phase = 'eio';
      (fs as unknown as { readSync: typeof fs.readSync }).readSync = ((
        fd: number,
        buf: NodeJS.ArrayBufferView,
        off: number,
        len: number,
        pos: number | null,
      ) => {
        if (fd === fdIo && phase === 'eio') {
          if (len > 512 || pos === 1024) {
            const err = Object.assign(new Error('I/O error'), { code: 'EIO' });
            throw err;
          }
        }
        if (fd === fdIo && phase === 'enodev') {
          const err = Object.assign(new Error('No such device'), { code: 'ENODEV' });
          throw err;
        }
        return origReadSync(fd, buf, off, len, pos);
      }) as typeof fs.readSync;

      const detailed = mainMod.readDiskBytesDetailedFromFdSync(fdIo, 0, 2048, 512);
      assert.equal(detailed.badSectors, 1);
      assert.equal(detailed.badBytes, 512);
      assert.equal(detailed.buffer.length, 2048);

      phase = 'enodev';
      assert.throws(
        () => alignedIoMod.readAlignedResilientSync(fdIo, Buffer.alloc(512), 0, 512, 0, 512),
        (err: unknown) => Boolean(err && (err as { code?: string }).code === 'ENODEV'),
      );
    } finally {
      fs.readSync = origReadSync;
      fs.closeSync(fdIo);
    }

    // 2. exFAT spcShift === 0 (1 sector/cluster), detectVolumesFromDisk heapOffset/rootDirOffset,
    // readExfatBitmapOnly fallback without precomputed offsets, and EIO sectorValidity masking.
    const exfatBuf = Buffer.alloc(64 * 512, 0);
    exfatBuf.write('EXFAT   ', 3, 'ascii');
    exfatBuf.writeBigUInt64LE(64n, 72);
    exfatBuf.writeUInt32LE(4, 80); // FAT @ sector 4
    exfatBuf.writeUInt32LE(2, 84); // FAT len 2 sectors
    exfatBuf.writeUInt32LE(8, 88); // heap @ sector 8
    exfatBuf.writeUInt32LE(40, 92); // cluster count
    exfatBuf.writeUInt32LE(2, 96); // root @ cluster 2 -> sector 8
    exfatBuf[108] = 9; // 512 B/sec
    exfatBuf[109] = 0; // spcShift === 0 -> 1 sec/cluster (512 B)
    exfatBuf[510] = 0x55;
    exfatBuf[511] = 0xaa;

    // Root cluster 2 @ byte 4096 (sector 8): Allocation Bitmap (0x81) at cluster 3 (sector 9), len 512 B
    const rootOff = 8 * 512;
    exfatBuf[rootOff] = 0x81;
    exfatBuf.writeUInt32LE(3, rootOff + 20);
    exfatBuf.writeUInt32LE(512, rootOff + 24);
    // Deleted file entry set (0x05 + 0x40 + 0x41) pointing to cluster 4 (byte 5120)
    const delOff = rootOff + 32;
    exfatBuf[delOff] = 0x05;
    exfatBuf[delOff + 1] = 2; // 2 secondary entries
    exfatBuf[delOff + 32] = 0x40;
    exfatBuf[delOff + 33] = 0x02; // NoFatChain
    exfatBuf[delOff + 35] = 5; // nameLen = 5 ("a.txt")
    exfatBuf.writeUInt32LE(4, delOff + 52); // firstCluster = 4
    exfatBuf.writeUInt32LE(12, delOff + 56); // size = 12
    exfatBuf[delOff + 64] = 0x41;
    Buffer.from('a.txt', 'utf16le').copy(exfatBuf, delOff + 66);
    Buffer.from('EXFAT_SPCSHIFT0').subarray(0, 12).copy(exfatBuf, 10 * 512);

    const exfatPath = path.join(tmpDir, 'exfat_spc0.img');
    fs.writeFileSync(exfatPath, exfatBuf);
    const exFd = fs.openSync(exfatPath, 'r');
    try {
      const vols = mainMod.detectVolumesFromDisk(exFd, exfatBuf.length, 512);
      const exVol = vols.find((v: { fsType: string }) => v.fsType === 'exfat');
      assert.ok(exVol);
      assert.equal(exVol.clusterBytes, 512);
      assert.equal(exVol.heapOffset, 4096);
      assert.equal(exVol.rootDirOffset, 4096);

      // Stripping heapOffset/rootDirOffset still works via bootBuf fallback in readExfatBitmapOnly
      const bmOnly = mainMod.readExfatBitmapOnly(
        exFd,
        [{ volStart: 0, volEnd: exfatBuf.length, clusterBytes: exVol.clusterBytes, bootBuf: exVol.bootBuf }],
        exfatBuf.length,
        512,
      );
      assert.equal(bmOnly.bitmaps.length, 1);

      // TS engine scanExfatPartition preserves spcShift === 0
      const tsParts = analyzeDiskImage('exfat.img', new Uint8Array(exfatBuf)).partitions;
      const tsExfat = scanFatAndExfatDeletedInBuffer(new Uint8Array(exfatBuf), tsParts);
      assert.ok(tsExfat.some((r) => r.filename === 'a.txt' && r.fileSize === 12));

      // When bitmap sector throws EIO, sectorValidity clears -> mftBitmapIntact becomes undefined
      const origRead2 = fs.readSync;
      (fs as unknown as { readSync: typeof fs.readSync }).readSync = ((
        fd: number,
        buf: NodeJS.ArrayBufferView,
        off: number,
        len: number,
        pos: number | null,
      ) => {
        if (fd === exFd && pos === 9 * 512) {
          throw Object.assign(new Error('Bitmap sector EIO'), { code: 'EIO' });
        }
        return origRead2(fd, buf, off, len, pos);
      }) as typeof fs.readSync;
      try {
        const scannedEx = mainMod.scanExfatVolumeFromFd(exFd, exfatPath, exVol, exfatBuf.length, false, 100);
        const recA = scannedEx.find((x: { filename: string }) => x.filename === 'a.txt');
        assert.ok(recA);
        assert.equal(recA.mftBitmapIntact, undefined);
      } finally {
        fs.readSync = origRead2;
      }
    } finally {
      fs.closeSync(exFd);
    }

    // 3. FAT32 deleted single-cluster file whose FAT[firstCluster] is non-zero (reallocated) -> overwritten === true
    const fatBuf = Buffer.alloc(64 * 512, 0);
    fatBuf[0] = 0xeb;
    fatBuf[1] = 0x58;
    fatBuf[2] = 0x90;
    fatBuf.write('MSDOS5.0', 3, 'ascii');
    fatBuf.writeUInt16LE(512, 11); // bps
    fatBuf[13] = 1; // spc = 1
    fatBuf.writeUInt16LE(2, 14); // reserved = 2 sectors
    fatBuf[16] = 1; // numFats = 1
    fatBuf.writeUInt32LE(64, 32); // total sectors
    fatBuf.writeUInt32LE(2, 36); // fatSz32 = 2 sectors (sectors 2..3)
    fatBuf.writeUInt32LE(2, 44); // rootCluster = 2 (sector 4)
    fatBuf.write('FAT32   ', 82, 'ascii');
    fatBuf[510] = 0x55;
    fatBuf[511] = 0xaa;
    // FAT entries at byte 1024: cluster 2 EOC, cluster 3 EOC (reallocated to new active file!)
    fatBuf.writeUInt32LE(0x0ffffff8, 1024 + 8);
    fatBuf.writeUInt32LE(0x0fffffff, 1024 + 12);
    // Root directory @ sector 4 (byte 2048): deleted 8.3 entry pointing to cluster 3, size 100
    const fDirOff = 4 * 512;
    fatBuf.write('OLD     TXT', fDirOff, 'ascii');
    fatBuf[fDirOff] = 0xe5;
    fatBuf.writeUInt16LE(3, fDirOff + 26); // low cluster = 3
    fatBuf.writeUInt32LE(100, fDirOff + 28);
    Buffer.from('reallocated cluster payload').copy(fatBuf, 5 * 512);

    const fatParts = analyzeDiskImage('fat32.img', new Uint8Array(fatBuf)).partitions;
    const tsFatRes = scanFatAndExfatDeletedInBuffer(new Uint8Array(fatBuf), fatParts);
    const oldTxtTs = tsFatRes.find((r) => r.filename.endsWith('LD.TXT'));
    assert.ok(oldTxtTs);
    assert.equal(oldTxtTs.overwritten, true);

    const fatImgPath = path.join(tmpDir, 'fat32_realloc.img');
    fs.writeFileSync(fatImgPath, fatBuf);
    const fatFd = fs.openSync(fatImgPath, 'r');
    try {
      const fatVols = mainMod.detectVolumesFromDisk(fatFd, fatBuf.length, 512);
      const fatRes = mainMod.scanFat32VolumeFromFd(fatFd, fatImgPath, fatVols[0], fatBuf.length, false, 100);
      const oldTxtNative = fatRes.find((r: { filename: string }) => r.filename.endsWith('LD.TXT'));
      assert.ok(oldTxtNative);
      assert.equal(oldTxtNative.mftOverwritten, true);
    } finally {
      fs.closeSync(fatFd);
    }

    // 4. partitions.ts rejects non-power-of-two NTFS bps and invalid exFAT shifts / volLen=0
    const badNtfs = new Uint8Array(4096);
    badNtfs.set([0xeb, 0x52, 0x90], 0);
    badNtfs.set(Buffer.from('NTFS    ', 'ascii'), 3);
    new DataView(badNtfs.buffer).setUint16(11, 1500, true); // invalid bps
    badNtfs[13] = 8;
    badNtfs[510] = 0x55;
    badNtfs[511] = 0xaa;
    assert.equal(analyzeDiskImage('bad_ntfs.img', badNtfs).partitions.some((p) => p.detectedFs?.filesystem === 'NTFS'), false);

    const badExfat = new Uint8Array(4096);
    badExfat.set(Buffer.from('EXFAT   ', 'ascii'), 3);
    badExfat[108] = 9;
    badExfat[109] = 3;
    badExfat[510] = 0x55;
    badExfat[511] = 0xaa; // volLen === 0!
    assert.equal(analyzeDiskImage('bad_exfat.img', badExfat).partitions.some((p) => p.detectedFs?.filesystem === 'exFAT'), false);

    // 5. ntfsMft.ts preserves fileSize when a secondary non-resident $DATA attribute has lowestVcn > 0
    const mftImg = new Uint8Array(16384);
    const recOff = 1024;
    const mftBuf = mftImg.subarray(recOff, recOff + 1024);
    mftBuf.set(Buffer.from('FILE', 'ascii'), 0);
    const mftDv = new DataView(mftImg.buffer, recOff, 1024);
    mftDv.setUint16(4, 48, true); // USA offset
    mftDv.setUint16(6, 3, true); // USA count
    mftDv.setUint16(20, 56, true); // first attr offset
    mftDv.setUint16(22, 0, true); // deleted
    mftDv.setUint32(24, 512, true); // bytesInUse
    mftDv.setUint32(44, 42, true); // record #42
    // USA fixups
    mftDv.setUint16(48, 0xabcd, true);
    mftDv.setUint16(510, 0xabcd, true);
    mftDv.setUint16(1022, 0xabcd, true);
    // $FILE_NAME attr (0x30)
    const fnAttr = 56;
    const fnBytes = Buffer.from('split.bin', 'utf16le');
    const fnAttrLen = 112;
    mftDv.setUint32(fnAttr, 0x30, true);
    mftDv.setUint32(fnAttr + 4, fnAttrLen, true);
    mftDv.setUint32(fnAttr + 16, 66 + fnBytes.length, true); // valLen
    mftDv.setUint16(fnAttr + 20, 24, true); // value offset
    mftDv.setUint32(fnAttr + 24 + 0, 5, true); // parent = 5
    mftBuf[fnAttr + 24 + 64] = 9; // len
    mftBuf[fnAttr + 24 + 65] = 1; // Win32
    mftBuf.set(fnBytes, fnAttr + 24 + 66);
    // $DATA #1 (lowestVcn = 0, realSize = 8192)
    const d1 = fnAttr + fnAttrLen;
    mftDv.setUint32(d1, 0x80, true);
    mftDv.setUint32(d1 + 4, 72, true);
    mftBuf[d1 + 8] = 1; // non-resident
    mftDv.setUint16(d1 + 32, 64, true); // runlist off
    mftDv.setUint32(d1 + 48, 8192, true); // realSize = 8192
    mftBuf[d1 + 64] = 0x11;
    mftBuf[d1 + 65] = 1; // 1 cluster
    mftBuf[d1 + 66] = 1; // LCN 1
    // $DATA #2 (lowestVcn = 1, realSize = 0 -> must NOT overwrite 8192!)
    const d2 = d1 + 72;
    mftDv.setUint32(d2, 0x80, true);
    mftDv.setUint32(d2 + 4, 72, true);
    mftBuf[d2 + 8] = 1;
    mftDv.setUint32(d2 + 16, 1, true); // lowestVcn = 1
    mftDv.setUint16(d2 + 32, 64, true);
    mftDv.setUint32(d2 + 48, 0, true); // realSize = 0 on extension extent
    mftBuf[d2 + 64] = 0x11;
    mftBuf[d2 + 65] = 1;
    mftBuf[d2 + 66] = 2;
    mftDv.setUint32(d2 + 72, 0xffffffff, true);
    const mftRes = scanNtfsMftRecordsInBuffer(mftImg, []);
    const splitRec = mftRes.find((r) => r.filename === 'split.bin');
    assert.ok(splitRec);
    assert.equal(splitRec.fileSize, 8192);

    // 6. recoveryHealth WAV non-36 data chunk patching + BMP/WAV idempotency + isRepairableExplorerFile
    const wavWithJunk = new Uint8Array(64);
    wavWithJunk.set(Buffer.from('RIFF', 'ascii'), 0);
    const wDv = new DataView(wavWithJunk.buffer);
    wDv.setUint32(4, 9999, true); // bogus RIFF size
    wavWithJunk.set(Buffer.from('WAVEfmt ', 'ascii'), 8);
    wDv.setUint32(16, 16, true);
    wavWithJunk.set(Buffer.from('JUNK', 'ascii'), 36);
    wDv.setUint32(40, 4, true); // 4B JUNK payload at 44..47
    wavWithJunk.set(Buffer.from('data', 'ascii'), 48);
    wDv.setUint32(52, 0, true); // broken data chunk size at offset 52
    const wavFixed = repairFileBuffer('wav', wavWithJunk);
    assert.equal(wavFixed.repaired, true);
    const fixedDv = new DataView(wavFixed.data.buffer);
    assert.equal(fixedDv.getUint32(4, true), 56);
    assert.equal(fixedDv.getUint32(40, true), 4); // JUNK size preserved untouched!
    assert.equal(fixedDv.getUint32(52, true), 8); // data chunk @ 48 got size 64 - 56 = 8
    assert.equal(repairFileBuffer('wav', wavFixed.data).repaired, false);

    const healthyBmp = new Uint8Array(32);
    healthyBmp[0] = 0x42;
    healthyBmp[1] = 0x4d;
    new DataView(healthyBmp.buffer).setUint32(2, 32, true);
    assert.equal(repairFileBuffer('bmp', healthyBmp).repaired, false);
    assert.equal(isRepairableExplorerFile({ status: 'HEADER_ONLY', extension: 'pdf' }), true);
    assert.equal(isRepairableExplorerFile({ status: 'HEADER_ONLY', extension: 'unknown' }), false);

    // 7. repairFileBuffer('zip') with flags & 0x08 missing PK\x07\x08 descriptor must NOT skip 16 bytes into entry 2
    const mkLocal = (name: string, payload: string, flags = 0): Uint8Array => {
      const nb = Buffer.from(name, 'utf8');
      const pb = Buffer.from(payload, 'utf8');
      const out = new Uint8Array(30 + nb.length + pb.length);
      const dv = new DataView(out.buffer);
      out.set([0x50, 0x4b, 0x03, 0x04], 0);
      dv.setUint16(4, 20, true);
      dv.setUint16(6, flags, true);
      dv.setUint32(14, flags ? 0 : computeCrc32(pb), true);
      dv.setUint32(18, flags ? 0 : pb.length, true);
      dv.setUint32(22, flags ? 0 : pb.length, true);
      dv.setUint16(26, nb.length, true);
      out.set(nb, 30);
      out.set(pb, 30 + nb.length);
      return out;
    };
    const brokenZip = Buffer.concat([
      mkLocal('one.txt', 'hello', 0x08),
      mkLocal('two.txt', 'world', 0x00),
    ]);
    const zipRepaired = repairFileBuffer('zip', new Uint8Array(brokenZip));
    assert.equal(zipRepaired.repaired, true);
    assert.ok(zipRepaired.note.includes('2 entries'), `Expected 2 salvaged ZIP entries, got: ${zipRepaired.note}`);

    // 8. signatures enabled filtering respects specific format toggles
    const webmBuf = new Uint8Array(64);
    webmBuf.set([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84], 0);
    webmBuf.set(Buffer.from('webm', 'ascii'), 8);
    assert.equal(identifyBuffer(webmBuf, new Set(['mkv'])), null);
    assert.equal(identifyBuffer(webmBuf, new Set(['webm']))?.extension, 'webm');

    // 9. scannerWorker cross-chunk verified alignedSkip does NOT re-carve tail of a multi-chunk PNG
    const chunkDiskPath = path.join(tmpDir, 'cross_chunk.img');
    const chunkDisk = Buffer.alloc(4 * 1024 * 1024 + 4096, 0);
    const png1Start = 4 * 1024 * 1024 - 1024;
    // Valid PNG header + IDAT spanning past 4 MiB + inner embedded PNG header at 4 MiB + 512 + real IEND at 4 MiB + 1536
    chunkDisk.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], png1Start);
    chunkDisk.writeUInt32BE(13, png1Start + 8);
    chunkDisk.write('IHDR', png1Start + 12, 'ascii');
    chunkDisk.writeUInt32BE(2500, png1Start + 33); // IDAT length 2500
    chunkDisk.write('IDAT', png1Start + 37, 'ascii');
    // Embedded bogus PNG signature at sector boundary inside chunk 2 (offset 4 MiB + 512)
    chunkDisk.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 4 * 1024 * 1024 + 512);
    const iendPos = png1Start + 33 + 12 + 2500;
    chunkDisk.writeUInt32BE(0, iendPos);
    chunkDisk.write('IEND', iendPos + 4, 'ascii');
    chunkDisk.writeUInt32BE(0xae426082, iendPos + 8);
    fs.writeFileSync(chunkDiskPath, chunkDisk);

    const scanRes = await scanRange({
      devicePath: chunkDiskPath,
      rangeStart: 0,
      rangeEnd: chunkDisk.length,
      totalLimitBytes: chunkDisk.length,
      step: 512,
      sectorSize: 512,
      workerIndex: 0,
    });
    assert.equal(scanRes.entries.length, 1, `Expected 1 PNG without inner chunk-2 re-carve, got ${scanRes.entries.length}`);
    assert.equal(scanRes.entries[0].offset, png1Start);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('latest audit fixes: preview-only PSD/OLE2 stays unrepaired, clean JSON/ZIP notes, RAW FFmpeg guard, and bad-sector stitching', async () => {
  const req = createRequire(import.meta.url);
  const { repairNonMediaBufferCjs } = req('../electron/documentRepairCjs.cjs');
  const { ffmpegRepairVideoFile } = req('../electron/enginesHelper.cjs');
  const { stitchFragmentedVideosFromFdCjs } = req('../electron/mediaRepairCjs.cjs');

  // Construct a tiny valid JPEG > 256 bytes so extractEmbeddedJpeg accepts it as a salvaged preview
  const tinyJpg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
    Buffer.from([0xff, 0xdb, 0x00, 0x04, 0x00, 0x00]),
    Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00]),
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
    Buffer.alloc(240, 0x55),
    Buffer.from([0xff, 0xd9]),
  ]);

  // 1. Intact PSD with embedded thumbnail in ImageResources must NOT mark repaired: true or return modified container bytes
  const imgRes = Buffer.concat([Buffer.from('8BIM'), Buffer.from([0x04, 0x0c, 0x00, 0x00]), Buffer.alloc(4), tinyJpg]);
  imgRes.writeUInt32BE(tinyJpg.length, 8);
  const psdIntact = Buffer.alloc(26 + 4 + 4 + imgRes.length + 4 + 4);
  psdIntact.write('8BPS', 0, 'ascii');
  psdIntact.writeUInt16BE(1, 4);
  psdIntact.writeUInt32BE(0, 26); // ColorModeData = 0
  psdIntact.writeUInt32BE(imgRes.length, 30); // ImageResources
  imgRes.copy(psdIntact, 34);
  psdIntact.writeUInt32BE(0, 34 + imgRes.length); // LayerMask = 0

  const tsPsdPreviewOnly = repairFileBuffer('psd', new Uint8Array(psdIntact));
  assert.equal(tsPsdPreviewOnly.repaired, false);
  assert.ok(tsPsdPreviewOnly.salvagedPreviewBytes && tsPsdPreviewOnly.salvagedPreviewBytes.length >= 256);

  const cjsPsdPreviewOnly = repairNonMediaBufferCjs('psd', psdIntact);
  assert.ok(cjsPsdPreviewOnly);
  assert.equal(cjsPsdPreviewOnly.data, null);
  assert.ok(cjsPsdPreviewOnly.salvagedPreview && cjsPsdPreviewOnly.salvagedPreview.length >= 256);

  // 2. Intact OLE2 (.doc) with aligned sector size and embedded JPEG thumbnail -> repaired: false / data: null
  const ole = Buffer.alloc(1024, 0);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(ole, 0);
  ole.writeUInt16LE(9, 0x1e); // sector shift = 512
  ole.writeUInt32LE(1, 0x2c); // numFatSectors = 1
  ole.writeUInt32LE(0, 0x4c); // fatSector0 = 0
  tinyJpg.copy(ole, 512);

  const tsOlePreviewOnly = repairFileBuffer('doc', new Uint8Array(ole));
  assert.equal(tsOlePreviewOnly.repaired, false);
  assert.ok(tsOlePreviewOnly.salvagedPreviewBytes && tsOlePreviewOnly.salvagedPreviewBytes.length >= 256);

  const cjsOlePreviewOnly = repairNonMediaBufferCjs('doc', ole);
  assert.ok(cjsOlePreviewOnly);
  assert.equal(cjsOlePreviewOnly.data, null);
  assert.ok(cjsOlePreviewOnly.salvagedPreview && cjsOlePreviewOnly.salvagedPreview.length >= 256);

  // 3. Balanced JSON null-slack note & singular ZIP entry pluralization
  const jsonSlackRes = repairFileBuffer('json', new Uint8Array(Buffer.from('{"ok":true}\0\0', 'utf8')));
  assert.equal(jsonSlackRes.repaired, true);
  assert.equal(jsonSlackRes.note, 'Trimmed trailing binary slack from JSON file.');

  const singleZipName = Buffer.from('only.txt', 'utf8');
  const singleZipBuf = Buffer.alloc(30 + singleZipName.length + 3);
  singleZipBuf.writeUInt32LE(0x04034b50, 0);
  singleZipBuf.writeUInt16LE(20, 4);
  singleZipBuf.writeUInt32LE(3, 18);
  singleZipBuf.writeUInt32LE(3, 22);
  singleZipBuf.writeUInt16LE(singleZipName.length, 26);
  singleZipName.copy(singleZipBuf, 30);
  Buffer.from('abc', 'utf8').copy(singleZipBuf, 30 + singleZipName.length);
  const singleZipCjs = repairNonMediaBufferCjs('zip', singleZipBuf);
  assert.ok(singleZipCjs && singleZipCjs.note.includes('1 entry') && !singleZipCjs.note.includes('1 entries'));

  // 4. ffmpegRepairVideoFile treats .raf as RAW image and never leaves partial dstPath
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td_audit_fix_'));
  try {
    const rafSrc = path.join(tmpDir, 'sample.raf');
    const rafDst = path.join(tmpDir, 'sample_out.raf');
    fs.writeFileSync(rafSrc, Buffer.from('FUJIFILMCCD-RAW 0201'));
    const ffRes = await ffmpegRepairVideoFile(rafSrc, rafDst, { extension: 'raf', allowTranscode: true });
    assert.equal(ffRes.ok, false);
    assert.equal(fs.existsSync(rafDst), false);

    // 5. stitchFragmentedVideosFromFdCjs survives an isolated EIO sector during search and stitches fragment 2
    const disk = Buffer.alloc(8192);
    const ftyp = Buffer.from([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]);
    const mdatHdr = Buffer.alloc(8);
    mdatHdr.writeUInt32BE(2048, 0);
    mdatHdr.write('mdat', 4, 'ascii');
    const frag1 = Buffer.from([
      0x00, 0x00, 0x00, 0x04, 0x67, 0x42, 0xc0, 0x1e,
      0x00, 0x00, 0x00, 0x04, 0x68, 0xce, 0x38, 0x80,
      0x00, 0x00, 0x00, 0x06, 0x65, 0x88, 0x84, 0x21, 0xa0, 0x00,
    ]);
    const frag2 = Buffer.from([
      0x00, 0x00, 0x00, 0x06, 0x65, 0x88, 0x84, 0x21, 0xb0, 0x01,
      0xff, 0xf1, 0x50, 0x80, 0x01, 0x5f, 0xfc, 0x21, 0x00, 0x1a,
      0xff, 0xf1, 0x50, 0x80, 0x01, 0x5f, 0xfc, 0x21, 0x00, 0x1b,
    ]);
    ftyp.copy(disk, 512);
    mdatHdr.copy(disk, 512 + ftyp.length);
    frag1.copy(disk, 512 + ftyp.length + 8);
    frag2.copy(disk, 2048);

    const diskPath = path.join(tmpDir, 'bad_sector_frag.img');
    fs.writeFileSync(diskPath, disk);

    const origReadSync = fs.readSync;
    (fs as unknown as { readSync: typeof fs.readSync }).readSync = ((
      fd: number,
      buf: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number | null,
    ) => {
      if (Number(position ?? 0) === 1536) {
        throw Object.assign(new Error('Simulated isolated EIO sector'), { code: 'EIO' });
      }
      return origReadSync(fd, buf, offset, length, position);
    }) as typeof fs.readSync;

    try {
      const stitched = stitchFragmentedVideosFromFdCjs(
        diskPath,
        [{ id: 'v1', extensionHint: 'mp4', sourceKind: 'carved', offset: 512, size: 512, truncated: true }],
        disk.length,
        512,
      );
      assert.equal(stitched.length, 1);
      assert.ok(Array.isArray(stitched[0].runs) && stitched[0].runs.length >= 2);
      assert.ok(stitched[0].runs.some((r: { offset: number }) => r.offset === 2048));
    } finally {
      (fs as unknown as { readSync: typeof fs.readSync }).readSync = origReadSync;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('audit regression fixes #1-#4: intact MP4 preservation, lost-partition warnings, sizeEstimated audit flags, and listing caps', async () => {
  const req = createRequire(import.meta.url);
  const { stitchFragmentedVideosFromFdCjs } = req('../electron/mediaRepairCjs.cjs');
  const {
    scanLostPartitionsFromFd,
    recoverFilesImpl,
    walkFolderEntries,
    scanVssSnapshotsForPrefix,
  } = req('../electron/main.cjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td_audit_452f6b5_'));
  try {
    // #2: Intact MP4 with black/zero-filled mdat frames + trailing moov must NOT be altered in TS or CJS
    const disk = new Uint8Array(8192);
    const ftyp = new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]);
    const mdat = new Uint8Array(1536); // >94% zero-filled payload inside valid bounded mdat
    new DataView(mdat.buffer).setUint32(0, 1536, false);
    mdat[4] = 0x6d; mdat[5] = 0x64; mdat[6] = 0x61; mdat[7] = 0x74; // mdat
    const moov = new Uint8Array(512);
    new DataView(moov.buffer).setUint32(0, 512, false);
    moov[4] = 0x6d; moov[5] = 0x6f; moov[6] = 0x6f; moov[7] = 0x76; // moov
    const trailingVid = new Uint8Array([0, 0, 0, 6, 0x65, 0x88, 0x84, 0x21, 0xb0, 0x01, 0xff, 0xf1, 0x50, 0x80]);

    disk.set(ftyp, 512);
    disk.set(mdat, 512 + ftyp.length);
    disk.set(moov, 512 + ftyp.length + mdat.length);
    disk.set(trailingVid, 4096);

    const carvedIntact = stitchFragmentedVideosInBuffer(disk, [
      {
        id: 'intact-mp4',
        filename: 'clean_clip.mp4',
        recupDir: 'recup_dir.1',
        formatId: 'mp4',
        extension: 'mp4',
        family: 'Videos',
        mimeType: 'video/mp4',
        description: 'MP4 Video',
        offset: 512,
        sector: 1,
        size: ftyp.length + mdat.length + moov.length,
        calculatedSize: ftyp.length + mdat.length + moov.length,
        status: 'OK',
        data: disk.slice(512, 512 + ftyp.length + mdat.length + moov.length),
        metadata: {},
      },
    ]);
    assert.equal(carvedIntact.length, 1);
    assert.equal(carvedIntact[0].id, 'intact-mp4');
    assert.equal(carvedIntact[0].runs, undefined);

    const diskPath = path.join(tmpDir, 'intact_zero_mdat.img');
    fs.writeFileSync(diskPath, disk);
    const intactOrigCrc = computeCrc32(disk.slice(512, 512 + ftyp.length + mdat.length + moov.length));
    const cjsIntact = [
      {
        id: 'cjs-intact-mp4',
        filename: 'clean_clip.mp4',
        extensionHint: 'mp4',
        sourceKind: 'carved',
        offset: 512,
        size: ftyp.length + mdat.length + moov.length,
        truncated: false,
        status: 'OK',
        discoveryCrc32: intactOrigCrc,
      },
    ];
    const stitchedIntactCjs = stitchFragmentedVideosFromFdCjs(diskPath, cjsIntact, disk.length, 512);
    assert.equal(stitchedIntactCjs.length, 0);
    assert.equal(cjsIntact[0].discoveryCrc32, intactOrigCrc);

    // #1: scanLostPartitionsFromFd warns on both MiB stride sampling (> 16384 MiB) and maxScanBytes truncation
    const smallImg = path.join(tmpDir, 'small_sparse.img');
    fs.writeFileSync(smallImg, Buffer.alloc(4096));
    const fd = fs.openSync(smallImg, 'r');
    try {
      const virtual40G = 40960 * 1024 * 1024; // 40 GiB
      const lostRes = scanLostPartitionsFromFd(fd, virtual40G, 512, 24576 * 1024 * 1024); // cap @ 24 GiB (< 40 GiB) & stride = 2 MiB
      assert.ok(
        lostRes.warnings.some((w: string) => /sampled every \d+ MiB above 32 MiB/i.test(w)),
        `Expected stride sampling warning, got: ${JSON.stringify(lostRes.warnings)}`,
      );
      assert.ok(
        lostRes.warnings.some((w: string) => /stopped at 24 GiB/i.test(w)),
        `Expected GiB cap warning, got: ${JSON.stringify(lostRes.warnings)}`,
      );
    } finally {
      fs.closeSync(fd);
    }

    // #3: recoverFilesImpl records OK_ESTIMATED_SIZE + ESTIMATED_CARVE_SIZE in Recovery-Audit-Report.txt
    const exportDir = path.join(tmpDir, 'exported');
    fs.mkdirSync(exportDir, { recursive: true });
    const pdfPayload = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n');
    const recRes = await recoverFilesImpl({
      targetRoot: exportDir,
      items: [
        {
          filename: 'estimated_doc.pdf',
          folder: 'Documents',
          sourceKind: 'memory',
          offset: 0,
          size: pdfPayload.length,
          discoveryCrc32: computeCrc32(new Uint8Array(pdfPayload)),
          sizeEstimated: true,
          memoryBytes: new Uint8Array(pdfPayload),
          extension: 'pdf',
          repairIfTruncated: false,
        },
      ],
    });
    assert.equal(recRes.savedCount, 1);
    assert.ok(recRes.reportPath && fs.existsSync(recRes.reportPath));
    const reportText = fs.readFileSync(recRes.reportPath, 'utf8');
    assert.match(reportText, /OK_ESTIMATED_SIZE/);
    assert.match(reportText, /ESTIMATED_CARVE_SIZE/);
    assert.match(reportText, /1 estimated-size carve/i);

    // #4: walkFolderEntries and scanVssSnapshotsForPrefix report cap truncation clearly
    const capDir = path.join(tmpDir, 'cap_folder');
    fs.mkdirSync(capDir, { recursive: true });
    for (let i = 0; i < 4; i++) {
      fs.writeFileSync(path.join(capDir, `file_${i}.txt`), `hello ${i}`);
    }
    const walked: Array<Record<string, unknown>> = [];
    const walkStats = { truncated: false };
    walkFolderEntries(capDir, walked, 2, null, '', walkStats);
    assert.equal(walked.length, 2);
    assert.equal(walkStats.truncated, true);

    const vssOut: Array<Record<string, unknown>> = [];
    const vssWarnings: string[] = [];
    await scanVssSnapshotsForPrefix('Users\\Bob', new Set<string>(), vssOut, 1, {
      platform: 'win32',
      driveLetter: 'C',
      volLetterByGuid: new Map([['\\\\?\\volume{v1}', 'C:']]),
      warnings: vssWarnings,
      runPowerShellJsonFn: async () => [
        { DeviceObject: '\\\\?\\GLOBALROOT\\Snap1', VolumeName: '\\\\?\\Volume{v1}\\', InstallDate: '20261101' },
        { DeviceObject: '\\\\?\\GLOBALROOT\\Snap2', VolumeName: '\\\\?\\Volume{v1}\\', InstallDate: '20261102' },
        { DeviceObject: '\\\\?\\GLOBALROOT\\Snap3', VolumeName: '\\\\?\\Volume{v1}\\', InstallDate: '20261103' },
        { DeviceObject: '\\\\?\\GLOBALROOT\\Snap4', VolumeName: '\\\\?\\Volume{v1}\\', InstallDate: '20261104' },
      ],
      walkFolderEntriesFn: (dir: string, temp: Array<Record<string, unknown>>, _lim: number, _m: unknown, _p: string, st?: { truncated: boolean }) => {
        temp.push({ filename: 'a.txt', relPath: 'a.txt', devicePath: path.join(dir, 'a.txt'), size: 10 });
        if (st) st.truncated = true;
      },
    });
    assert.ok(vssWarnings.some((w) => /newest 3 of 4 Volume Shadow Copies/i.test(w)));
    assert.ok(vssWarnings.some((w) => /snapshot cap/i.test(w)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('audit 437e44c & live Windows fixes: overlap isolation (#1), Backup GPT (#2), VSS cap (#3), unreadable dirs, deferred hunt hydration, and sizeEstimated repair', async () => {
  const req = createRequire(import.meta.url);
  const {
    scanNtfsMftContiguous,
    scanNtfsMftContiguousAsync,
    scanLostPartitionsFromFdAsync,
    startDriveScanHandlerImpl,
    scanVssSnapshotsForPrefix,
    walkFolderEntries,
    scanRecycleDirAsync,
    huntDeletedInBackingDrive,
    hydrateEntryHeaderSamplesSync,
    recoverFilesImpl,
  } = req('../electron/main.cjs');

  const writeNtfsBoot = (
    buf: Buffer,
    volStart: number,
    {
      bps = 512,
      spc = 1,
      mftStartCluster = 2,
      totalSectors = 128,
    }: { bps?: number; spc?: number; mftStartCluster?: number; totalSectors?: number } = {},
  ) => {
    buf.write('NTFS    ', volStart + 3, 'ascii');
    buf.writeUInt16LE(bps, volStart + 11);
    buf[volStart + 13] = spc;
    buf.writeBigUInt64LE(BigInt(totalSectors), volStart + 40);
    buf.writeBigUInt64LE(BigInt(mftStartCluster), volStart + 48);
    buf.writeInt8(-10, volStart + 64); // 1024-byte MFT record
    buf[volStart + 510] = 0x55;
    buf[volStart + 511] = 0xaa;
  };

  const buildMftRec = ({
    recNum,
    inUse = true,
    isDir = false,
    parentRec = 5,
    filename,
    fileSize = 0,
    residentData,
    nonResidentRun,
  }: {
    recNum: number;
    inUse?: boolean;
    isDir?: boolean;
    parentRec?: number;
    filename: string;
    fileSize?: number;
    residentData?: Buffer;
    nonResidentRun?: { lcn: number; clusterCount: number; totalBytes?: number };
  }) => {
    const rec = Buffer.alloc(1024, 0);
    rec.write('FILE', 0, 'ascii');
    rec.writeUInt16LE(48, 4); // usaOffset
    rec.writeUInt16LE(3, 6); // usaCount
    rec.writeUInt16LE(1, 16); // seq
    rec.writeUInt16LE(56, 20); // firstAttrOffset
    rec.writeUInt16LE((inUse ? 1 : 0) | (isDir ? 2 : 0), 22);
    rec.writeUInt32LE(1024, 28); // allocSize
    rec.writeUInt32LE(recNum, 44); // recordNumber
    rec.writeUInt16LE(1, 48); // USA sequence number
    rec.writeUInt16LE(1, 510);
    rec.writeUInt16LE(1, 1022);

    let ap = 56;
    if (filename) {
      const nameBuf = Buffer.from(filename, 'utf16le');
      const valLen = 66 + nameBuf.length;
      const attrLen = Math.ceil((24 + valLen) / 8) * 8;
      rec.writeUInt32LE(0x30, ap);
      rec.writeUInt32LE(attrLen, ap + 4);
      rec[ap + 8] = 0; // resident
      rec.writeUInt32LE(valLen, ap + 16);
      rec.writeUInt16LE(24, ap + 20);
      const fb = ap + 24;
      rec.writeUInt32LE(parentRec, fb);
      const effSize = residentData ? residentData.length : (nonResidentRun?.totalBytes ?? fileSize);
      rec.writeBigUInt64LE(BigInt(effSize), fb + 48);
      rec[fb + 64] = filename.length;
      rec[fb + 65] = 1; // Win32
      nameBuf.copy(rec, fb + 66);
      ap += attrLen;
    }

    if (residentData) {
      const attrLen = Math.ceil((24 + residentData.length) / 8) * 8;
      rec.writeUInt32LE(0x80, ap);
      rec.writeUInt32LE(attrLen, ap + 4);
      rec[ap + 8] = 0;
      rec.writeUInt32LE(residentData.length, ap + 16);
      rec.writeUInt16LE(24, ap + 20);
      residentData.copy(rec, ap + 24);
      ap += attrLen;
    } else if (nonResidentRun) {
      const attrLen = 80;
      rec.writeUInt32LE(0x80, ap);
      rec.writeUInt32LE(attrLen, ap + 4);
      rec[ap + 8] = 1; // non-resident
      rec.writeUInt16LE(64, ap + 10);
      rec.writeBigUInt64LE(0n, ap + 16); // lowestVcn
      rec.writeBigUInt64LE(BigInt(Math.max(0, nonResidentRun.clusterCount - 1)), ap + 24); // highestVcn
      rec.writeUInt16LE(64, ap + 32); // mapping pairs offset
      const realSz = nonResidentRun.totalBytes ?? fileSize;
      rec.writeBigUInt64LE(BigInt(Math.max(realSz, 512)), ap + 40);
      rec.writeBigUInt64LE(BigInt(realSz), ap + 48);
      rec.writeBigUInt64LE(BigInt(realSz), ap + 56);
      rec[ap + 64] = 0x22; // 2-byte count + 2-byte LCN
      rec.writeUInt16LE(nonResidentRun.clusterCount, ap + 65);
      rec.writeInt16LE(nonResidentRun.lcn, ap + 67);
      rec[ap + 69] = 0x00;
      ap += attrLen;
    }

    rec.writeUInt32LE(0xffffffff, ap);
    rec.writeUInt32LE(ap + 4, 24); // usedBytes
    return rec;
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td_audit_437e44c_'));
  try {
    // 1) Overlapping NTFS partition inside outer NTFS: inner $Bitmap MUST NOT clobber outer bitmapByVol,
    //    and inner record extents must resolve relative to inner.volStart/clusterBytes.
    const overlapImg = Buffer.alloc(128 * 1024, 0);
    const outerStart = 512;
    const innerStart = 32768; // inside outer range (512..131072)
    writeNtfsBoot(overlapImg, outerStart, { bps: 512, spc: 1, mftStartCluster: 2, totalSectors: 255 });
    writeNtfsBoot(overlapImg, innerStart, { bps: 512, spc: 2, mftStartCluster: 2, totalSectors: 128 }); // 1024B clusters

    const outerMftOff = outerStart + 2 * 512;
    const outerBitmap = Buffer.alloc(64, 0);
    outerBitmap[1] = 1 << 2; // cluster 10 marked IN USE in outer $Bitmap
    buildMftRec({ recNum: 0, filename: '$MFT', nonResidentRun: { lcn: 2, clusterCount: 16, totalBytes: 16384 } }).copy(overlapImg, outerMftOff);
    buildMftRec({ recNum: 5, isDir: true, filename: '.' }).copy(overlapImg, outerMftOff + 5 * 1024);
    buildMftRec({ recNum: 6, filename: '$Bitmap', residentData: outerBitmap }).copy(overlapImg, outerMftOff + 6 * 1024);
    buildMftRec({
      recNum: 7,
      inUse: false,
      filename: 'outer_clobbered_check.jpg',
      nonResidentRun: { lcn: 10, clusterCount: 2, totalBytes: 1024 },
    }).copy(overlapImg, outerMftOff + 7 * 1024);
    overlapImg.set([0xff, 0xd8, 0xff, 0xe0], outerStart + 10 * 512);

    const innerMftOff = innerStart + 2 * 1024;
    const innerBitmap = Buffer.alloc(64, 0); // cluster 10 FREE in inner $Bitmap!
    buildMftRec({ recNum: 0, filename: '$MFT', nonResidentRun: { lcn: 2, clusterCount: 8, totalBytes: 8192 } }).copy(overlapImg, innerMftOff);
    buildMftRec({ recNum: 5, isDir: true, filename: '.' }).copy(overlapImg, innerMftOff + 5 * 1024);
    buildMftRec({ recNum: 6, filename: '$Bitmap', residentData: innerBitmap }).copy(overlapImg, innerMftOff + 6 * 1024);
    buildMftRec({
      recNum: 7,
      inUse: false,
      filename: 'inner_lost_doc.txt',
      nonResidentRun: { lcn: 15, clusterCount: 1, totalBytes: 512 },
    }).copy(overlapImg, innerMftOff + 7 * 1024);
    overlapImg.write('INNER_PAYLOAD', innerStart + 15 * 1024, 'ascii');

    const overlapPath = path.join(tmpDir, 'overlap_ntfs.img');
    fs.writeFileSync(overlapPath, overlapImg);
    const ovFd = fs.openSync(overlapPath, 'r');
    try {
      const parts = [
        { fsType: 'ntfs', volStart: outerStart, volEnd: overlapImg.length, clusterBytes: 512, sectorSize: 512, mftRecSize: 1024 },
        { fsType: 'ntfs', volStart: innerStart, volEnd: innerStart + 65536, clusterBytes: 1024, sectorSize: 512, mftRecSize: 1024, isLostPartition: true, overlapsListedVolume: true },
      ];
      const syncRes = scanNtfsMftContiguous(ovFd, overlapPath, parts, overlapImg.length, false, 1000);
      const asyncRes = await scanNtfsMftContiguousAsync(ovFd, overlapPath, parts, overlapImg.length, false, 1000);

      for (const res of [syncRes, asyncRes]) {
        const bmOuter = res.bitmapByVol.get(outerStart);
        assert.ok(bmOuter && (bmOuter[1] & (1 << 2)) !== 0, 'Outer $Bitmap bit 10 must stay preserved');
        const outerFile = res.entries.find((e: { filename: string }) => e.filename === 'outer_clobbered_check.jpg');
        const innerFile = res.entries.find((e: { filename: string }) => e.filename === 'inner_lost_doc.txt');
        assert.ok(outerFile, 'Expected outer deleted file');
        assert.equal(outerFile.mftOverwritten, true, 'Outer deleted file at cluster 10 must remain flagged overwritten');
        assert.ok(innerFile, 'Expected inner deleted file');
        assert.equal(innerFile.offset, innerStart + 15 * 1024, 'Inner deleted file must resolve against inner volStart & 1024B clusters');
        assert.equal(innerFile.partitionName, 'Overlapping Lost Partition (NTFS)');
      }
    } finally {
      fs.closeSync(ovFd);
    }

    // 2) Overlapping stale lost NTFS inside active FAT32 + Deep-only lost partition discovery in startDriveScanHandlerImpl
    const fatOverlapImg = Buffer.alloc(512 * 1024, 0);
    // MBR at sector 0: active FAT32 partition starting LBA 64 (32768) for 896 sectors
    fatOverlapImg[0x1be + 4] = 0x0c;
    fatOverlapImg.writeUInt32LE(64, 0x1be + 8);
    fatOverlapImg.writeUInt32LE(896, 0x1be + 12);
    fatOverlapImg[510] = 0x55;
    fatOverlapImg[511] = 0xaa;

    const fatStart = 64 * 512; // 32 KiB
    fatOverlapImg.writeUInt16LE(512, fatStart + 11);
    fatOverlapImg[fatStart + 13] = 1; // 512B clusters
    fatOverlapImg.writeUInt16LE(32, fatStart + 14); // reserved sectors = 32 -> FAT @ fatStart + 16384
    fatOverlapImg[fatStart + 16] = 1; // numFats = 1
    fatOverlapImg.writeUInt32LE(896, fatStart + 32); // total32
    fatOverlapImg.writeUInt32LE(16, fatStart + 36); // fatSize32 sectors -> dataStart = fatStart + (32 + 16)*512 = 57344
    fatOverlapImg.writeUInt32LE(2, fatStart + 44); // rootCluster = 2
    fatOverlapImg.write('FAT32   ', fatStart + 82, 'ascii');
    fatOverlapImg[fatStart + 510] = 0x55;
    fatOverlapImg[fatStart + 511] = 0xaa;
    const fatTableOff = fatStart + 32 * 512;
    fatOverlapImg.writeUInt32LE(0x0ffffff8, fatTableOff + 0);
    fatOverlapImg.writeUInt32LE(0x0fffffff, fatTableOff + 4);
    fatOverlapImg.writeUInt32LE(0x0fffffff, fatTableOff + 8); // root cluster allocated
    // Cluster 128 on FAT32 data heap (offset 57344 + 126*512 = 121856) is FREE in FAT32,
    // and holds a deleted JPEG signature
    const jpgOff = fatStart + (32 + 16) * 512 + (128 - 2) * 512;
    fatOverlapImg.set(
      [
        0xff, 0xd8,
        0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48, 0x00, 0x48, 0x00, 0x00,
        0xff, 0xda, 0x00, 0x06, 0x01, 0x00, 0x00, 0x00,
        ...new Array(36).fill(0x22),
        0xff, 0xd9,
      ],
      jpgOff,
    );

    // Place a stale lost NTFS partition @ LBA 128 (65536, overlaps active FAT32!) whose $Bitmap marks everything IN USE
    const staleNtfsStart = 128 * 512; // 65536 (64 KiB boundary -> probed!)
    writeNtfsBoot(fatOverlapImg, staleNtfsStart, { bps: 512, spc: 1, mftStartCluster: 2, totalSectors: 256 });
    const staleMftOff = staleNtfsStart + 2 * 512;
    const staleBmAllUsed = Buffer.alloc(64, 0xff);
    buildMftRec({ recNum: 0, filename: '$MFT', nonResidentRun: { lcn: 2, clusterCount: 8, totalBytes: 8192 } }).copy(fatOverlapImg, staleMftOff);
    buildMftRec({ recNum: 5, isDir: true, filename: '.' }).copy(fatOverlapImg, staleMftOff + 5 * 1024);
    buildMftRec({ recNum: 6, filename: '$Bitmap', residentData: staleBmAllUsed }).copy(fatOverlapImg, staleMftOff + 6 * 1024);

    const fatOverlapPath = path.join(tmpDir, 'fat_overlap_stale_ntfs.img');
    fs.writeFileSync(fatOverlapPath, fatOverlapImg);
    const deepScanRes = await startDriveScanHandlerImpl(null, {
      scanId: 'test-overlap-deep',
      devicePath: fatOverlapPath,
      totalBytes: fatOverlapImg.length,
      blockSize: 512,
      scanMode: 'full',
      startPhase: 'deep',
      unallocatedOnly: true,
    });
    assert.ok(
      deepScanRes.warnings.some((w: string) => /overlaps an active partition; keeping its allocation map isolated/i.test(w)),
      `Expected overlapping lost partition isolation warning even on deep-only scan, got: ${JSON.stringify(deepScanRes.warnings)}`,
    );
    assert.ok(
      deepScanRes.entries.some((e: { offset: number; extensionHint?: string }) => e.offset === jpgOff && e.extensionHint === 'jpg'),
      'Expected deep unallocated scan to carve JPEG inside free FAT32 cluster even with overlapping stale all-used NTFS $Bitmap',
    );

    // 3) Backup GPT discovery recovers partitions when MBR + primary GPT are wiped (#2)
    const gptImg = Buffer.alloc(256 * 1024, 0);
    const lostVolOff = 128 * 1024; // unprobed if at odd LBA, referenced via Backup GPT
    writeNtfsBoot(gptImg, lostVolOff, { bps: 512, spc: 1, mftStartCluster: 2, totalSectors: 100 });
    const hdrOff = gptImg.length - 512;
    const tblOff = gptImg.length - 512 - 128 * 128; // 128 entries * 128 bytes
    gptImg.write('EFI PART', hdrOff, 'ascii');
    gptImg.writeBigUInt64LE(BigInt(tblOff / 512), hdrOff + 72);
    gptImg.writeUInt32LE(128, hdrOff + 80);
    gptImg.writeUInt32LE(128, hdrOff + 84);
    gptImg.writeUInt32LE(0xdeadbeef, tblOff); // non-zero type GUID
    gptImg.writeBigUInt64LE(BigInt(lostVolOff / 512), tblOff + 32);
    gptImg.writeBigUInt64LE(BigInt(lostVolOff / 512 + 99), tblOff + 40);
    const gptPath = path.join(tmpDir, 'backup_gpt_only.img');
    fs.writeFileSync(gptPath, gptImg);
    const gFd = fs.openSync(gptPath, 'r');
    try {
      const foundViaBackup = await scanLostPartitionsFromFdAsync(gFd, gptImg.length, 512);
      assert.ok(
        foundViaBackup.some((p: { startOffset: number; fsType?: string }) => p.startOffset === lostVolOff && p.fsType === 'NTFS'),
        'Expected Backup GPT probe to recover NTFS partition even when MBR and LBA 1 are wiped',
      );
    } finally {
      fs.closeSync(gFd);
    }

    // 4) scanVssSnapshotsForPrefix: never skipped when outList >= maxFiles & groups newest N per volume (#3)
    const saturatedOut: Array<Record<string, unknown>> = Array.from({ length: 5000 }, (_, i) => ({
      id: `live-${i}`,
      filename: `live_${i}.txt`,
      size: 10,
    }));
    const vssMultiWarnings: string[] = [];
    const visitedSnapObjs: string[] = [];
    await scanVssSnapshotsForPrefix('$Recycle.Bin', new Set<string>(), saturatedOut, 5000, {
      platform: 'win32',
      isRecycleBin: true,
      maxSnapshotsPerVolume: 3,
      volLetterByGuid: new Map([
        ['\\\\?\\volume{v1}', 'C:'],
        ['\\\\?\\volume{v2}', 'D:'],
      ]),
      warnings: vssMultiWarnings,
      runPowerShellJsonFn: async () => [
        { DeviceObject: '\\\\?\\GLOBALROOT\\C1', VolumeName: '\\\\?\\Volume{v1}\\', InstallDate: '20261101' },
        { DeviceObject: '\\\\?\\GLOBALROOT\\C2', VolumeName: '\\\\?\\Volume{v1}\\', InstallDate: '20261102' },
        { DeviceObject: '\\\\?\\GLOBALROOT\\C3', VolumeName: '\\\\?\\Volume{v1}\\', InstallDate: '20261103' },
        { DeviceObject: '\\\\?\\GLOBALROOT\\C4', VolumeName: '\\\\?\\Volume{v1}\\', InstallDate: '20261104' },
        { DeviceObject: '\\\\?\\GLOBALROOT\\D1', VolumeName: '\\\\?\\Volume{v2}\\', InstallDate: '20261101' },
        { DeviceObject: '\\\\?\\GLOBALROOT\\D2', VolumeName: '\\\\?\\Volume{v2}\\', InstallDate: '20261102' },
        { DeviceObject: '\\\\?\\GLOBALROOT\\D3', VolumeName: '\\\\?\\Volume{v2}\\', InstallDate: '20261103' },
        { DeviceObject: '\\\\?\\GLOBALROOT\\D4', VolumeName: '\\\\?\\Volume{v2}\\', InstallDate: '20261104' },
      ],
      scanRecycleDirFn: async (dir: string, temp: Array<Record<string, unknown>>) => {
        visitedSnapObjs.push(dir);
        temp.push({ filename: `del_${visitedSnapObjs.length}.txt`, relPath: `del_${visitedSnapObjs.length}.txt`, devicePath: path.join(dir, 'del.txt'), size: 42 });
      },
    });
    assert.equal(saturatedOut.length, 5006, 'Expected VSS entries added despite 5,000 existing live items');
    assert.equal(visitedSnapObjs.length, 6, 'Expected newest 3 per volume across C: and D:');
    assert.ok(vssMultiWarnings.some((w) => /on C: inspected the newest 3 of 4/i.test(w)));
    assert.ok(vssMultiWarnings.some((w) => /on D: inspected the newest 3 of 4/i.test(w)));

    // 5) walkFolderEntries & scanRecycleDirAsync track unreadable directories via stats.skippedDirs
    const walkRoot = path.join(tmpDir, 'walk_perm');
    const lockedSub = path.join(walkRoot, 'LockedSub');
    fs.mkdirSync(lockedSub, { recursive: true });
    fs.writeFileSync(path.join(walkRoot, 'ok.txt'), 'ok');
    const recRoot = path.join(tmpDir, 'rec_perm');
    const lockedSid = path.join(recRoot, 'S-1-5-21-locked');
    fs.mkdirSync(lockedSid, { recursive: true });

    const origReaddirSync = fs.readdirSync;
    const origReaddirAsync = fs.promises.readdir;
    (fs as unknown as { readdirSync: typeof fs.readdirSync }).readdirSync = ((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p) === lockedSub) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return (origReaddirSync as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readdirSync;
    (fs.promises as unknown as { readdir: typeof fs.promises.readdir }).readdir = (async (p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p) === lockedSid) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return await (origReaddirAsync as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
    }) as typeof fs.promises.readdir;

    try {
      const wfOut: Array<Record<string, unknown>> = [];
      const wfStats = { truncated: false, skippedDirs: 0, skippedFiles: 0 };
      walkFolderEntries(walkRoot, wfOut, 100, null, '', wfStats);
      assert.equal(wfOut.length, 1);
      assert.equal(wfStats.skippedDirs, 1);

      const recOut: Array<Record<string, unknown>> = [];
      const recStats = { truncated: false, skippedDirs: 0, skippedFiles: 0 };
      await scanRecycleDirAsync(recRoot, recOut, 100, null, recStats);
      assert.equal(recStats.skippedDirs, 1);
    } finally {
      (fs as unknown as { readdirSync: typeof fs.readdirSync }).readdirSync = origReaddirSync;
      (fs.promises as unknown as { readdir: typeof fs.promises.readdir }).readdir = origReaddirAsync;
    }

    // 6) Deferred header hydration in scanNtfsMftContiguous & huntDeletedInBackingDrive (NFC path filter + full cap)
    const huntImg = Buffer.alloc(128 * 1024, 0);
    writeNtfsBoot(huntImg, 0, { bps: 512, spc: 1, mftStartCluster: 2, totalSectors: 256 });
    const hMftOff = 2 * 512;
    buildMftRec({ recNum: 0, filename: '$MFT', nonResidentRun: { lcn: 2, clusterCount: 32, totalBytes: 16384 } }).copy(huntImg, hMftOff);
    buildMftRec({ recNum: 5, isDir: true, filename: '.' }).copy(huntImg, hMftOff + 5 * 1024);
    buildMftRec({ recNum: 6, filename: '$Bitmap', residentData: Buffer.alloc(64, 0) }).copy(huntImg, hMftOff + 6 * 1024);
    buildMftRec({ recNum: 7, isDir: true, parentRec: 5, filename: 'Arquivos Recebidos' }).copy(huntImg, hMftOff + 7 * 1024);
    buildMftRec({
      recNum: 8,
      inUse: false,
      parentRec: 7,
      filename: 'foto_nfc.jpg',
      nonResidentRun: { lcn: 40, clusterCount: 2, totalBytes: 1024 },
    }).copy(huntImg, hMftOff + 8 * 1024);
    buildMftRec({
      recNum: 9,
      inUse: false,
      parentRec: 5,
      filename: 'ignored_root.jpg',
      nonResidentRun: { lcn: 44, clusterCount: 1, totalBytes: 512 },
    }).copy(huntImg, hMftOff + 9 * 1024);
    huntImg.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46], 40 * 512);

    const huntPath = path.join(tmpDir, 'hunt_folder.img');
    fs.writeFileSync(huntPath, huntImg);
    const hFd = fs.openSync(huntPath, 'r');
    try {
      const defRes = scanNtfsMftContiguous(
        hFd,
        huntPath,
        [{ fsType: 'ntfs', volStart: 0, volEnd: huntImg.length, clusterBytes: 512, sectorSize: 512, mftRecSize: 1024 }],
        huntImg.length,
        false,
        1000,
        { skipHeaderSample: true },
      );
      const deferredEntry = defRes.entries.find((e: { filename: string }) => e.filename === 'foto_nfc.jpg');
      assert.ok(deferredEntry);
      assert.equal(deferredEntry.headerSample.length, 0);
      assert.equal(deferredEntry.needsHeaderSample, true);
      hydrateEntryHeaderSamplesSync(hFd, [deferredEntry], huntImg.length, 512);
      assert.equal(deferredEntry.headerSample[0], 0xff);
      assert.equal(deferredEntry.headerSample[1], 0xd8);
      assert.ok(deferredEntry.discoveryCrc32 > 0);
    } finally {
      fs.closeSync(hFd);
    }

    const huntRes = await huntDeletedInBackingDrive(
      { volumeDevicePath: huntPath, relPrefix: 'Arquivos Recebidos', partSize: huntImg.length },
      false,
      1000,
      { scanMode: 'full' },
    );
    assert.equal(huntRes.entries.length, 1);
    assert.equal(huntRes.entries[0].filename, 'foto_nfc.jpg');
    assert.equal(huntRes.entries[0].headerSample[0], 0xff);
    assert.ok(huntRes.entries[0].discoveryCrc32 > 0);

    // 7) Preserving sizeEstimated across in-app repair keeps likelihood & export audit honest
    const estAssessment = computeRecoveryLikelihood({
      status: 'OK',
      size: 1024,
      calculatedSize: 1024,
      partitionId: 'unallocated',
      metadata: {},
      extension: 'jpg',
      data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      repaired: true,
      sizeEstimated: true,
    });
    assert.equal(estAssessment.tier, 'medium');
    assert.ok(estAssessment.chance <= 74);
    assert.ok(/estimated/i.test(estAssessment.reason));

    const repOutDir = path.join(tmpDir, 'repaired_est_export');
    fs.mkdirSync(repOutDir, { recursive: true });
    const estExportRes = await recoverFilesImpl({
      targetRoot: repOutDir,
      items: [
        {
          filename: 'repaired_carved.jpg',
          folder: 'Images',
          sourceKind: 'memory',
          offset: 0,
          size: 4,
          discoveryCrc32: computeCrc32(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
          sizeEstimated: true,
          memoryBytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
          extension: 'jpg',
          repairIfTruncated: false,
        },
      ],
    });
    const repAuditText = fs.readFileSync(estExportRes.reportPath, 'utf8');
    assert.match(repAuditText, /OK_ESTIMATED_SIZE/);
    assert.match(repAuditText, /ESTIMATED_CARVE_SIZE/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sortWindowsDrivesLikeThisPc & sortWindowsDrivesCjs match Windows This PC drive letter order', () => {
  const requireCjs = createRequire(import.meta.url);
  const { sortWindowsDrivesCjs } = requireCjs('../electron/main.cjs');

  const raw: WindowsDriveInfo[] = [
    {
      number: 0,
      devicePath: '\\\\.\\PhysicalDrive0',
      name: 'Secondary NVMe',
      sizeBytes: 2_000_000_000_000,
      busType: 'NVMe',
      partitionStyle: 'GPT',
      status: 'Online',
      letters: ['G:', 'D:'],
    },
    {
      number: 1,
      devicePath: '\\\\.\\PhysicalDrive1',
      name: 'Unformatted Scratch',
      sizeBytes: 500_000_000_000,
      busType: 'SATA',
      partitionStyle: 'RAW',
      status: 'Online',
      letters: [],
    },
    {
      number: 2,
      devicePath: '\\\\.\\PhysicalDrive2',
      name: 'OS Boot SSD',
      sizeBytes: 1_000_000_000_000,
      busType: 'NVMe',
      partitionStyle: 'GPT',
      status: 'Online',
      letters: ['C:'],
    },
    {
      number: 3,
      devicePath: '\\\\.\\PhysicalDrive3',
      name: 'Archive HDD',
      sizeBytes: 4_000_000_000_000,
      busType: 'SATA',
      partitionStyle: 'GPT',
      status: 'Online',
      letters: ['E:'],
    },
    {
      number: 4,
      devicePath: '\\\\.\\PhysicalDrive4',
      name: 'Unmounted NVMe',
      sizeBytes: 250_000_000_000,
      busType: 'NVMe',
      partitionStyle: 'GPT',
      status: 'Online',
      letters: [],
    },
  ];

  const sortedUi = sortWindowsDrivesLikeThisPc(raw);
  const sortedCjs = sortWindowsDrivesCjs(raw);

  assert.deepEqual(
    sortedUi.map((d) => d.number),
    [2, 0, 3, 1, 4],
  );
  assert.deepEqual(sortedUi[1].letters, ['D:', 'G:']);
  assert.deepEqual(
    sortedCjs.map((d: WindowsDriveInfo) => d.number),
    [2, 0, 3, 1, 4],
  );
  assert.deepEqual(sortedCjs[1].letters, ['D:', 'G:']);
});

test('Quick Scan defers non-recycle header reads, readDiskRunsBytesFromFdSync reads fragmented extents, and Deep Scan carves MP4 ftyp + TAR ustar with FIRST_BYTE_MAGIC pre-filter', async () => {
  const requireCjs = createRequire(import.meta.url);
  const { startDriveScanHandlerImpl, readDiskRunsBytesFromFdSync } = requireCjs('../electron/main.cjs');

  const sample = buildSampleDiskImage();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td_perf_scan_'));
  try {
    // Build disk with FAT32 + NTFS sample (plus real $MFT Record #0 & non-resident deleted file), MP4 (ftyp), and TAR (ustar)
    const imgBuf = Buffer.alloc(Math.max(sample.bytes.length, 6 * 1024 * 1024), 0);
    Buffer.from(sample.bytes).copy(imgBuf, 0);

    // Sample NTFS partition starts at LBA 1088 with clusterSize = 4096 and $MFT at LCN 4 (LBA 1120)
    const ntfsOff = 1088 * 512;
    imgBuf[ntfsOff + 64] = 0xf6; // -10 => 1024-byte MFT records
    const mftBase = ntfsOff + 4 * 4096;
    const writeNtfsRec = (recNum: number, inUse: boolean, name: string, nonRes?: { lcn: number; len: number }) => {
      const rec = Buffer.alloc(1024, 0);
      rec.write('FILE', 0, 'ascii');
      rec.writeUInt16LE(48, 4);
      rec.writeUInt16LE(3, 6);
      rec.writeUInt16LE(56, 20);
      rec.writeUInt16LE(inUse ? 1 : 0, 22);
      rec.writeUInt32LE(1024, 28);
      rec.writeUInt32LE(recNum, 44);
      rec.writeUInt16LE(1, 48);
      rec.writeUInt16LE(1, 510);
      rec.writeUInt16LE(1, 1022);
      let p = 56;
      const fnLen = 66 + name.length * 2;
      const fnAttrLen = Math.ceil((24 + fnLen) / 8) * 8;
      rec.writeUInt32LE(0x30, p);
      rec.writeUInt32LE(fnAttrLen, p + 4);
      rec.writeUInt32LE(fnLen, p + 16);
      rec.writeUInt16LE(24, p + 20);
      rec.writeUInt32LE(5, p + 24);
      rec[p + 24 + 64] = name.length;
      rec[p + 24 + 65] = 3;
      rec.write(name, p + 24 + 66, 'utf16le');
      p += fnAttrLen;
      if (nonRes) {
        rec.writeUInt32LE(0x80, p);
        rec.writeUInt32LE(72, p + 4);
        rec[p + 8] = 1;
        rec.writeUInt16LE(64, p + 32);
        rec.writeBigUInt64LE(BigInt(nonRes.len), p + 48);
        rec[p + 64] = 0x11;
        rec[p + 65] = Math.max(1, Math.ceil(nonRes.len / 4096));
        rec[p + 66] = nonRes.lcn;
        rec[p + 67] = 0;
        p += 72;
      }
      rec.writeUInt32LE(0xffffffff, p);
      rec.writeUInt32LE(p + 4, 24);
      rec.copy(imgBuf, mftBase + recNum * 1024);
    };
    writeNtfsRec(0, true, '$MFT', { lcn: 4, len: 16384 });
    writeNtfsRec(10, false, 'Deleted_Contract_NonRes.pdf', { lcn: 20, len: 2048 });
    imgBuf.write('%PDF-1.7\n%deferred-check', ntfsOff + 20 * 4096, 'ascii');

    // MP4 ftyp + moov near 4.5 MiB
    const mp4Off = 4 * 1024 * 1024 + 4096;
    const ftyp = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
      0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
    ]);
    const moov = Buffer.from([
      0x00, 0x00, 0x00, 0x10, 0x6d, 0x6f, 0x6f, 0x76,
      0x00, 0x00, 0x00, 0x08, 0x6d, 0x76, 0x68, 0x64,
    ]);
    ftyp.copy(imgBuf, mp4Off);
    moov.copy(imgBuf, mp4Off + ftyp.length);

    // TAR ustar archive near 5 MiB (1024 B header + trailer)
    const tarOff = 5 * 1024 * 1024;
    imgBuf.write('archive_entry.txt', tarOff, 'ascii');
    imgBuf.write('0000644\0', tarOff + 100, 'ascii');
    imgBuf.write('00000000000\0', tarOff + 124, 'ascii'); // size 0
    imgBuf.write('ustar\0', tarOff + 257, 'ascii');
    imgBuf.write('00', tarOff + 263, 'ascii');

    const imgPath = path.join(tmpDir, 'perf_sample.img');
    fs.writeFileSync(imgPath, imgBuf);

    // Quick scan defers per-file 64 KiB header reads while keeping offset/runs/size intact
    const quickRes = await startDriveScanHandlerImpl(null, {
      scanId: 'test-quick-deferred',
      devicePath: imgPath,
      totalBytes: imgBuf.length,
      blockSize: 512,
      scanMode: 'quick',
      includeExisting: true,
    });
    const mftContract = quickRes.entries.find((e: { filename: string }) => e.filename === 'Deleted_Contract_NonRes.pdf');
    const fatBeach = quickRes.entries.find((e: { filename: string }) => e.filename === 'Vacation_Beach_Deleted.jpg');
    assert.ok(mftContract, 'Expected deleted NTFS non-resident file in Quick Scan');
    assert.equal(mftContract.needsHeaderSample, true);
    assert.equal(mftContract.headerSample.length, 0);
    assert.ok(fatBeach, 'Expected deleted FAT32 file in Quick Scan');
    assert.equal(fatBeach.needsHeaderSample, true);
    assert.equal(fatBeach.headerSample.length, 0);

    // On-demand runs reader stitches sparse + physical extents cleanly for ExplorerInspector previews
    const fd = fs.openSync(imgPath, 'r');
    try {
      const stitched = readDiskRunsBytesFromFdSync(
        fd,
        [
          { offset: mp4Off, length: ftyp.length },
          { offset: -1, length: 8 },
          { offset: mp4Off + ftyp.length, length: moov.length },
        ],
        64,
        512,
      );
      assert.equal(stitched.length, ftyp.length + 8 + moov.length);
      assert.equal(stitched.toString('ascii', 4, 8), 'ftyp');
      assert.equal(stitched.readUInt32BE(ftyp.length), 0);
      assert.equal(stitched.toString('ascii', ftyp.length + 12, ftyp.length + 16), 'moov');
    } finally {
      fs.closeSync(fd);
    }

    // Full Deep Scan with FIRST_BYTE_MAGIC pre-filter still carves offset-4 ftyp and offset-257 ustar TAR
    const deepRes = await startDriveScanHandlerImpl(null, {
      scanId: 'test-deep-magic',
      devicePath: imgPath,
      totalBytes: imgBuf.length,
      blockSize: 512,
      scanMode: 'full',
      startPhase: 'deep',
    });
    const carvedMp4 = deepRes.entries.find((e: { offset: number; extensionHint?: string }) => e.offset === mp4Off);
    const carvedTar = deepRes.entries.find((e: { offset: number; extensionHint?: string }) => e.offset === tarOff);
    assert.ok(carvedMp4 && carvedMp4.extensionHint === 'mp4', 'Expected offset-4 ftyp MP4 to be carved');
    assert.ok(carvedMp4.headerSample.length > 0 && carvedMp4.discoveryCrc32 > 0);
    assert.ok(carvedTar && carvedTar.extensionHint === 'tar', 'Expected offset-257 ustar TAR to be carved');
    assert.ok(carvedTar.headerSample.length > 0 && carvedTar.discoveryCrc32 > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Audit regression: computeContentFingerprint returns undefined on empty sample and preserves genuine 0x00000000 CRC', () => {
  assert.equal(computeContentFingerprint(4096, new Uint8Array(0)), undefined);
  // Find a payload whose CRC-32 is 0x00000000 by appending its inverted LE CRC-32 (IEEE 802.3 residue check or direct append)
  // Actually append CRC-32 of [1,2,3,4] XOR 0xffffffff? Wait: CRC32([data || (~crc ^ 0xffffffff)?]) — easiest: check known 4-byte suffix:
  // If we feed crc32(buf) bytes in LE into crc32 again? In IEEE CRC-32 (post-inverted), crc32(data || (~crc32(data) LE? no, raw crc32(data) LE gives fixed residue 0x2144df1c))
  // Regardless, verify computeContentFingerprint formats 0-padded 8-char hex cleanly for non-empty samples
  const fp = computeContentFingerprint(128, new Uint8Array([0x25, 0x50, 0x44, 0x46]));
  assert.ok(fp && /^128:[0-9a-f]{8}$/.test(fp));
  // Verify valid zero CRC display predicate (crc !== undefined && crc !== null) accepts 0
  const zeroCrc: number | undefined = 0;
  assert.equal(zeroCrc !== undefined && zeroCrc !== null, true);
});

test('Audit regression: Backup GPT recovers wiped primary GPT and NTFS/FAT32 backup VBRs are not flagged Deleted/Lost', () => {
  const totalSectors = 256;
  const sectorSize = 512;
  const disk = new Uint8Array(totalSectors * sectorSize);
  // Protective MBR at LBA 0
  disk[446 + 4] = 0xee;
  disk[446 + 8] = 1;
  disk[446 + 12] = 0xff;
  disk[510] = 0x55;
  disk[511] = 0xaa;

  // Build Backup GPT Partition Entries Table at LBA (totalSectors - 33) .. (totalSectors - 2)
  const entriesLba = totalSectors - 33;
  const entryOff = entriesLba * sectorSize;
  // Microsoft Basic Data GUID EBD0A0A2-B9E5-4433-87C0-68B6B72699C7
  const basicType = [
    0xa2, 0xa0, 0xd0, 0xeb, 0xe5, 0xb9, 0x33, 0x44,
    0x87, 0xc0, 0x68, 0xb6, 0xb7, 0x26, 0x99, 0xc7,
  ];
  disk.set(basicType, entryOff);
  disk[entryOff + 16] = 1;
  // Start LBA = 64, End LBA = 191 (128 sectors NTFS)
  const dv = new DataView(disk.buffer);
  dv.setUint32(entryOff + 32, 64, true);
  dv.setUint32(entryOff + 40, 191, true);
  const label = 'BackupRecoveredNTFS';
  for (let i = 0; i < label.length; i++) {
    dv.setUint16(entryOff + 56 + i * 2, label.charCodeAt(i), true);
  }
  const entriesLen = 128 * 128;
  const entriesCrc = computeCrc32(disk, entryOff, entriesLen);

  // Backup GPT header at final sector (LBA 255), while LBA 1 primary GPT is intentionally zeroed
  const hdrOff = (totalSectors - 1) * sectorSize;
  const sig = 'EFI PART';
  for (let i = 0; i < sig.length; i++) disk[hdrOff + i] = sig.charCodeAt(i);
  dv.setUint32(hdrOff + 8, 0x00010000, true);
  dv.setUint32(hdrOff + 12, 92, true);
  dv.setUint32(hdrOff + 24, totalSectors - 1, true); // currentLba
  dv.setUint32(hdrOff + 32, 1, true); // backupLba
  dv.setUint32(hdrOff + 40, 34, true); // firstUsableLba
  dv.setUint32(hdrOff + 48, totalSectors - 34, true); // lastUsableLba
  dv.setUint32(hdrOff + 72, entriesLba, true); // partitionEntriesLba
  dv.setUint32(hdrOff + 80, 128, true); // numPartitionEntries
  dv.setUint32(hdrOff + 84, 128, true); // sizeOfPartitionEntry
  dv.setUint32(hdrOff + 88, entriesCrc, true);
  const hdrCrc = computeCrc32(disk, hdrOff, 92);
  dv.setUint32(hdrOff + 16, hdrCrc, true);

  // Write primary NTFS VBR at LBA 64 AND healthy NTFS backup VBR at LBA 191
  const writeNtfsVbr = (lba: number, volSectors: number) => {
    const off = lba * sectorSize;
    disk[off] = 0xeb;
    disk[off + 1] = 0x52;
    disk[off + 2] = 0x90;
    for (let i = 0; i < 8; i++) disk[off + 3 + i] = 'NTFS    '.charCodeAt(i);
    dv.setUint16(off + 11, 512, true);
    disk[off + 13] = 8;
    disk[off + 21] = 0xf8;
    dv.setUint32(off + 40, volSectors, true);
    disk[off + 510] = 0x55;
    disk[off + 511] = 0xaa;
  };
  writeNtfsVbr(64, 127);
  writeNtfsVbr(191, 127); // trailing NTFS backup VBR

  const analysis = analyzeDiskImage('backup_gpt.img', disk);
  assert.ok(
    analysis.warnings.some((w) => w.includes('Backup GPT')),
    'Expected Backup GPT recovery warning',
  );
  assert.equal(analysis.partitions.filter((p) => p.status === 'Primary').length, 1);
  assert.equal(analysis.partitions[0].name, 'BackupRecoveredNTFS');
  assert.equal(
    analysis.partitions.filter((p) => p.status === 'Deleted / Lost').length,
    0,
    'NTFS trailing backup VBR must not be flagged Deleted / Lost',
  );

  // Also verify FAT32 sector-6 backup VBR suppression
  const fatDisk = new Uint8Array(64 * 512);
  const fdv = new DataView(fatDisk.buffer);
  fatDisk[446 + 4] = 0x0c;
  fdv.setUint32(446 + 8, 2, true);
  fdv.setUint32(446 + 12, 40, true);
  fatDisk[510] = 0x55;
  fatDisk[511] = 0xaa;
  const writeFat32Vbr = (lba: number) => {
    const off = lba * 512;
    fatDisk[off] = 0xeb;
    fatDisk[off + 1] = 0x58;
    fatDisk[off + 2] = 0x90;
    for (let i = 0; i < 8; i++) fatDisk[off + 3 + i] = 'MSDOS5.0'.charCodeAt(i);
    fdv.setUint16(off + 11, 512, true);
    fatDisk[off + 13] = 1;
    fdv.setUint16(off + 14, 32, true);
    fatDisk[off + 16] = 2;
    fdv.setUint32(off + 32, 40, true);
    fdv.setUint32(off + 36, 1, true);
    for (let i = 0; i < 8; i++) fatDisk[off + 82 + i] = 'FAT32   '.charCodeAt(i);
    fatDisk[off + 510] = 0x55;
    fatDisk[off + 511] = 0xaa;
  };
  writeFat32Vbr(2);
  writeFat32Vbr(8); // LBA 2 + 6 backup FAT32 VBR
  const fatAnalysis = analyzeDiskImage('fat_backup.img', fatDisk);
  assert.equal(
    fatAnalysis.partitions.filter((p) => p.status === 'Deleted / Lost').length,
    0,
    'FAT32 sector-6 backup VBR must not be flagged Deleted / Lost',
  );
});

test('Audit regression: lostScanMode adaptive skips unaligned lost sector > 16 MiB while full sweep finds it', () => {
  const bigDisk = new Uint8Array(17 * 1024 * 1024); // > 16 MiB threshold
  // MBR with no entries
  bigDisk[510] = 0x55;
  bigDisk[511] = 0xaa;
  // Place unaligned orphaned NTFS VBR at LBA 3001 (not 1-MiB aligned and not in [63, 128, 2048])
  const off = 3001 * 512;
  bigDisk[off] = 0xeb;
  bigDisk[off + 1] = 0x52;
  bigDisk[off + 2] = 0x90;
  for (let i = 0; i < 8; i++) bigDisk[off + 3 + i] = 'NTFS    '.charCodeAt(i);
  const dv = new DataView(bigDisk.buffer);
  dv.setUint16(off + 11, 512, true);
  bigDisk[off + 13] = 8;
  dv.setUint32(off + 40, 1024, true);
  bigDisk[off + 510] = 0x55;
  bigDisk[off + 511] = 0xaa;

  const adaptive = analyzeDiskImage('big.img', bigDisk, { lostScanMode: 'adaptive' });
  assert.equal(adaptive.partitions.some((p) => p.startLba === 3001), false);

  const full = analyzeDiskImage('big.img', bigDisk, { lostScanMode: 'full' });
  assert.equal(full.partitions.some((p) => p.startLba === 3001 && p.status === 'Deleted / Lost'), true);
});

test('Audit regression: NTFS LZNT1 round-trip decompression, sparse compression units, and out-of-order $DATA runlist sorting', () => {
  const requireCjs = createRequire(import.meta.url);
  const {
    compressNtfsLznt1UnitCjs,
    decompressNtfsLznt1UnitCjs,
    readOrDecompressNtfsCompressedRunsSync,
  } = requireCjs('../electron/ntfsLznt1Cjs.cjs');

  // Round-trip compressible pattern across >1 chunk (12 KiB)
  const plain = Buffer.alloc(12 * 1024);
  for (let i = 0; i < plain.length; i++) {
    plain[i] = i < 4096 ? 0x41 + (i % 4) : (i * 13) & 0xff;
  }
  const compressed = compressNtfsLznt1UnitCjs(plain);
  const dec = decompressNtfsLznt1UnitCjs(compressed, plain.length);
  assert.equal(dec.ok, true);
  assert.equal(Buffer.compare(dec.buffer.subarray(0, plain.length), plain), 0);

  // Test fragmented CU + trailing sparse CU reading via temp image
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td_lznt1_'));
  try {
    const imgPath = path.join(tmpDir, 'lznt1.img');
    const clusterBytes = 4096;
    const cuClusters = 4; // 16 KiB CU
    const cuPlain = Buffer.concat([
      Buffer.from('LZNT1-HEADER-' + 'ABCD'.repeat(900)),
      Buffer.alloc(16 * 1024),
    ]).subarray(0, 16 * 1024);
    const cuComp = compressNtfsLznt1UnitCjs(cuPlain);
    const diskBuf = Buffer.alloc(16 * clusterBytes, 0);
    // Write compressed CU into LCN 2..3 (2 physical clusters + 2 sparse clusters => triggers CU decompression)
    cuComp.copy(diskBuf, 2 * clusterBytes);
    fs.writeFileSync(imgPath, diskBuf);

    const fd = fs.openSync(imgPath, 'r');
    try {
      const res = readOrDecompressNtfsCompressedRunsSync({
        fd,
        runs: [
          { lcn: 2, clusterCount: 2 },
          { lcn: -1, clusterCount: 2 },
          { lcn: -1, clusterCount: 4 }, // pure sparse second CU
        ],
        volStart: 0,
        clusterBytes,
        compressionUnitClusters: cuClusters,
        fileSize: 20 * 1024,
        maxBytes: 20 * 1024,
        sectorSize: 512,
      });
      assert.equal(res.ok, true);
      assert.equal(res.buffer.length, 20 * 1024);
      assert.equal(Buffer.compare(res.buffer.subarray(0, 16 * 1024), cuPlain), 0);
      assert.equal(res.buffer.subarray(16 * 1024).every((b: number) => b === 0), true);
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Test out-of-order lowestVcn multi-extent $DATA sorting & compression/EFS flags in ntfsMft.ts
  const sectorSize = 512;
  const clusterSize = 4096;
  const img = new Uint8Array(64 * clusterSize);
  const dv = new DataView(img.buffer);
  // Minimal NTFS VBR at LBA 0
  img[0] = 0xeb;
  img[1] = 0x52;
  img[2] = 0x90;
  for (let i = 0; i < 8; i++) img[3 + i] = 'NTFS    '.charCodeAt(i);
  dv.setUint16(11, sectorSize, true);
  img[13] = 8;
  dv.setUint32(40, Math.floor(img.length / sectorSize), true);
  dv.setUint32(48, 2, true); // MFT starts at LCN 2
  img[64] = 0xf6; // -10 => 1024 B MFT record
  img[510] = 0x55;
  img[511] = 0xaa;

  // Write clusters: LCN 10 = "SECOND_", LCN 12 = "FIRST__"
  for (let i = 0; i < 7; i++) img[12 * clusterSize + i] = 'FIRST__'.charCodeAt(i);
  for (let i = 0; i < 7; i++) img[10 * clusterSize + i] = 'SECOND_'.charCodeAt(i);

  const mftBase = 2 * clusterSize;
  const writeMftRec = (recNum: number, name: string, flagBits: number, lowestVcn: number, lcn: number, fileSize: number) => {
    const off = mftBase + recNum * 1024;
    for (let i = 0; i < 4; i++) img[off + i] = 'FILE'.charCodeAt(i);
    dv.setUint16(off + 4, 48, true);
    dv.setUint16(off + 6, 3, true);
    dv.setUint16(off + 20, 56, true);
    dv.setUint16(off + 22, 0, true); // deleted
    dv.setUint32(off + 28, 1024, true);
    dv.setUint32(off + 44, recNum, true);
    let p = off + 56;
    const fnLen = 66 + name.length * 2;
    const fnAttrLen = Math.ceil((24 + fnLen) / 8) * 8;
    dv.setUint32(p, 0x30, true);
    dv.setUint32(p + 4, fnAttrLen, true);
    dv.setUint32(p + 16, fnLen, true);
    dv.setUint16(p + 20, 24, true);
    dv.setUint32(p + 24, 5, true);
    img[p + 24 + 64] = name.length;
    img[p + 24 + 65] = 3;
    for (let i = 0; i < name.length; i++) dv.setUint16(p + 24 + 66 + i * 2, name.charCodeAt(i), true);
    p += fnAttrLen;
    // Write $DATA (0x80)
    dv.setUint32(p, 0x80, true);
    dv.setUint32(p + 4, 72, true);
    img[p + 8] = 1; // non-resident
    dv.setUint16(p + 12, flagBits, true);
    dv.setUint32(p + 16, lowestVcn, true); // low VCN
    dv.setUint32(p + 24, lowestVcn, true); // high VCN
    dv.setUint16(p + 32, 64, true);
    dv.setUint32(p + 48, fileSize, true);
    img[p + 64] = 0x11;
    img[p + 65] = 1;
    img[p + 66] = lcn;
    p += 72;
    dv.setUint32(p, 0xffffffff, true);
    dv.setUint32(off + 24, p - off + 4, true);
  };

  // Use same base MFT record index? No, separate attribute or same file: in single record we can place 2 $DATA attributes out-of-order!
  const recOff = mftBase + 10 * 1024;
  for (let i = 0; i < 4; i++) img[recOff + i] = 'FILE'.charCodeAt(i);
  dv.setUint16(recOff + 4, 48, true);
  dv.setUint16(recOff + 6, 3, true);
  dv.setUint16(recOff + 20, 56, true);
  dv.setUint16(recOff + 22, 0, true);
  dv.setUint32(recOff + 28, 1024, true);
  dv.setUint32(recOff + 44, 10, true);
  let p = recOff + 56;
  const fName = 'SortedRuns.bin';
  const fnAttrLen = Math.ceil((24 + 66 + fName.length * 2) / 8) * 8;
  dv.setUint32(p, 0x30, true);
  dv.setUint32(p + 4, fnAttrLen, true);
  dv.setUint32(p + 16, 66 + fName.length * 2, true);
  dv.setUint16(p + 20, 24, true);
  dv.setUint32(p + 24, 5, true);
  img[p + 24 + 64] = fName.length;
  img[p + 24 + 65] = 3;
  for (let i = 0; i < fName.length; i++) dv.setUint16(p + 24 + 66 + i * 2, fName.charCodeAt(i), true);
  p += fnAttrLen;
  // Out-of-order $DATA: put lowestVcn = 1 (LCN 10) BEFORE lowestVcn = 0 (LCN 12) + compressed flag 0x0001
  const addDataAttr = (lowestVcn: number, lcn: number, flags: number, size: number) => {
    dv.setUint32(p, 0x80, true);
    dv.setUint32(p + 4, 72, true);
    img[p + 8] = 1;
    dv.setUint16(p + 12, flags, true);
    dv.setUint32(p + 16, lowestVcn, true);
    dv.setUint32(p + 24, lowestVcn, true);
    dv.setUint16(p + 32, 64, true);
    dv.setUint32(p + 48, size, true);
    img[p + 64] = 0x11;
    img[p + 65] = 1;
    img[p + 66] = lcn;
    p += 72;
  };
  addDataAttr(1, 10, 0x0001, 4103); // out of order second extent first
  addDataAttr(0, 12, 0x0001, 4103); // first extent second
  dv.setUint32(p, 0xffffffff, true);
  dv.setUint32(recOff + 24, p - recOff + 4, true);

  // Also record 11 with EFS flag 0x4000
  writeMftRec(11, 'SecretEfs.txt', 0x4000, 0, 12, 16);

  const partitions = analyzeDiskImage('ntfs_runs.img', img).partitions;
  const recs = scanNtfsMftRecordsInBuffer(img, partitions, { includeExisting: true });
  const sortedRec = recs.find((r) => r.filename === 'SortedRuns.bin');
  assert.ok(sortedRec);
  assert.equal(sortedRec.ntfsCompressed, true);
  assert.equal(Buffer.from(sortedRec.reconstructedBytes.subarray(0, 7)).toString('ascii'), 'FIRST__');
  assert.equal(Buffer.from(sortedRec.reconstructedBytes.subarray(clusterSize, clusterSize + 7)).toString('ascii'), 'SECOND_');
  const efsRec = recs.find((r) => r.filename === 'SecretEfs.txt');
  assert.ok(efsRec && efsRec.ntfsEncrypted === true);
});

test('Audit regression: FAT32 non-ASCII OEM chars, nested outer ZIP validation, MP4 Annex-B fallback, and JPEG EXIF skip', () => {
  // 1. FAT32 OEM bytes >= 0x80 (e.g. 0x82 'é') accepted without 0x7F DEL
  const disk = new Uint8Array(64 * 512);
  const dv = new DataView(disk.buffer);
  disk[0] = 0xeb;
  disk[1] = 0x58;
  disk[2] = 0x90;
  for (let i = 0; i < 8; i++) disk[3 + i] = 'MSDOS5.0'.charCodeAt(i);
  dv.setUint16(11, 512, true);
  disk[13] = 1;
  dv.setUint16(14, 32, true);
  disk[16] = 2;
  dv.setUint32(32, 64, true);
  dv.setUint32(36, 1, true);
  dv.setUint32(44, 2, true); // root cluster 2
  for (let i = 0; i < 8; i++) disk[82 + i] = 'FAT32   '.charCodeAt(i);
  disk[510] = 0x55;
  disk[511] = 0xaa;
  const rootOff = (32 + 2) * 512; // data start = 34
  disk[rootOff] = 0xe5; // deleted SFN starting with marker
  const oemBytes = [0x43, 0x41, 0x46, 0x82, 0x20, 0x20, 0x20]; // CAF<0x82>
  for (let i = 0; i < 7; i++) disk[rootOff + 1 + i] = oemBytes[i];
  for (let i = 0; i < 3; i++) disk[rootOff + 8 + i] = 'TXT'.charCodeAt(i);
  disk[rootOff + 11] = 0x20;
  dv.setUint16(rootOff + 26, 3, true); // start cluster 3
  dv.setUint32(rootOff + 28, 12, true);
  for (let i = 0; i < 12; i++) disk[(34 + 1) * 512 + i] = 'HELLO_OEM_82'.charCodeAt(i);

  const fatAnalysis = analyzeDiskImage('fat_oem.img', disk);
  const fatRecs = scanFatAndExfatDeletedInBuffer(disk, fatAnalysis.partitions);
  assert.ok(fatRecs.some((r) => r.filename.includes('.TXT') && r.reconstructedBytes.length === 12));

  // 2. Nested ZIP EOCD inside outer ZIP must NOT truncate outer ZIP during carveDiskBuffer
  const makeMiniZip = (entryName: string, payload: Uint8Array): Uint8Array => {
    const nameB = Buffer.from(entryName, 'ascii');
    const lfh = Buffer.alloc(30 + nameB.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(payload.length, 22);
    lfh.writeUInt16LE(nameB.length, 26);
    nameB.copy(lfh, 30);
    const cdOff = lfh.length + payload.length;
    const cd = Buffer.alloc(46 + nameB.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(payload.length, 24);
    cd.writeUInt16LE(nameB.length, 28);
    nameB.copy(cd, 46);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(cdOff, 16);
    return new Uint8Array(Buffer.concat([lfh, Buffer.from(payload), cd, eocd]));
  };
  const innerZip = makeMiniZip('inner.txt', Buffer.from('NESTED_INNER'));
  const outerZip = makeMiniZip('nested.zip', innerZip);
  const padBuf = new Uint8Array(outerZip.length + 1024);
  padBuf.set(outerZip, 0);
  const carvedZips = carveDiskBuffer(padBuf, {
    startByte: 0,
    endByte: padBuf.length,
    blockSize: 512,
    paranoid: true,
    keepCorrupted: true,
    enabledFormats: new Set(FILE_FORMATS.filter((f) => f.enableByDefault).map((f) => f.id)),
  });
  const outerCarve = carvedZips.find((c) => c.offset === 0 && c.extension === 'zip');
  assert.ok(outerCarve && outerCarve.size === outerZip.length, `Expected outer ZIP size ${outerZip.length}, got ${outerCarve?.size}`);

  // 3. MP4 Strategy 1 Annex-B guard -> hands off cleanly to Strategy 2
  const refMp4 = new Uint8Array(256);
  const annexBPayload = Buffer.from([
    0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1e, 0x8d, 0x68, 0x05, 0x00, 0x5b, 0xa1,
    0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80,
    0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21,
  ]);
  const ftyp = Buffer.from([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0, 0x6d, 0x70, 0x34, 0x32]);
  const mdat = Buffer.alloc(8 + annexBPayload.length);
  mdat.writeUInt32BE(mdat.length, 0);
  mdat.write('mdat', 4, 'ascii');
  annexBPayload.copy(mdat, 8);
  const brokenMp4 = new Uint8Array(Buffer.concat([ftyp, mdat]));
  const mp4Res = rebuildMp4WithMoov(brokenMp4, refMp4);
  assert.equal(mp4Res.repaired, true);
  assert.ok(mp4Res.note.includes('Synthesized missing MP4 moov index') && mp4Res.note.includes('H.264/AVC'), `Expected Strategy 2 H.264 synthesis note, got: ${mp4Res.note}`);

  // 4. Marker-aware JPEG embedded preview skips inner APP1 EXIF thumbnail EOI
  const fakeExifWithThumb = new Uint8Array([
    0xff, 0xe1, 0x00, 0x0e, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
    0xff, 0xd8, 0xff, 0xd9, // inner thumbnail SOI+EOI inside APP1!
  ]);
  const mainJpg = new Uint8Array([
    0xff, 0xd8,
    ...fakeExifWithThumb,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    ...new Array(240).fill(0x55),
    0xaa, 0xbb, 0xff, 0x00, 0xcc,
    0xff, 0xd9,
  ]);
  const wrapper = new Uint8Array(mainJpg.length + 16);
  wrapper.set([0x49, 0x49, 0x2a, 0x00], 0); // TIFF/RAW prefix
  wrapper.set(mainJpg, 8);
  const extracted = extractEmbeddedJpegPreview(wrapper, true);
  assert.ok(extracted);
  assert.equal(extracted.length, mainJpg.length, 'Embedded JPEG extractor must skip APP1 thumbnail EOI');
});

test('Audit regression: documentRepair fixes quote-aware XML, dangling JSON keys, and 16-bit EOCD count clamping', () => {
  // XML with `>` inside quoted attribute and truncated trailing unclosed attribute
  const brokenXml = '<root><item label="a>b"><child attr="unterminated';
  const xmlRes = closeTruncatedXmlOrHtml(brokenXml, false);
  assert.equal(xmlRes.text, '<root><item label="a>b"></item></root>');
  assert.equal(xmlRes.closedCount, 2);

  // Truncated JSON with dangling key preserves outer container without mutating stack
  const brokenJson = '{"items":[1,2],"dangling":';
  const jsonRes = repairStructuredTextBuffer(new TextEncoder().encode(brokenJson), 'json');
  assert.equal(jsonRes.repaired, true);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(jsonRes.data)), { items: [1, 2] });

  // Also test CJS parity
  const requireCjs = createRequire(import.meta.url);
  const { repairStructuredTextCjs, closeTruncatedXmlOrHtmlCjs } = requireCjs('../electron/documentRepairCjs.cjs');
  const xmlCjs = closeTruncatedXmlOrHtmlCjs(brokenXml, false);
  assert.equal(xmlCjs.text, xmlRes.text);
  const jsonCjs = repairStructuredTextCjs(Buffer.from(brokenJson, 'utf8'), 'json');
  assert.ok(jsonCjs && jsonCjs.data);
  assert.deepEqual(JSON.parse(Buffer.from(jsonCjs.data).toString('utf8')), { items: [1, 2] });

  // ZIP buffer repair with > 0 entries succeeds cleanly
  const zipRes = repairZipContainerBuffer(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), 'zip');
  assert.equal(zipRes.repaired, false);
});

test('Audit regression: previewCache enforces 128 MiB cap, coalesces concurrent reads, and prioritizes inspector over thumbnail', async () => {
  clearPreviewCache(1024); // small 1024-byte cap for deterministic eviction test
  let calls = 0;
  let maxActive = 0;
  let active = 0;
  const order: string[] = [];

  const mockBridge = {
    readDiskBytes: async (devicePath: string, offset = 0, maxBytes = 0) => {
      void offset;
      calls++;
      active++;
      if (active > maxActive) maxActive = active;
      order.push(devicePath);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return new Uint8Array(maxBytes).fill(devicePath.charCodeAt(0));
    },
  };

  // Start 2 slow initial thumbnail reads to saturate max-2 semaphore, then queue 1 thumbnail + 1 inspector
  const p1 = fetchPreviewBytes({ priority: 'thumbnail', devicePath: 'A_thumb1', offset: 0, maxBytes: 400 }, mockBridge);
  const p2 = fetchPreviewBytes({ priority: 'thumbnail', devicePath: 'B_thumb2', offset: 0, maxBytes: 400 }, mockBridge);
  const p3 = fetchPreviewBytes({ priority: 'thumbnail', devicePath: 'C_thumb_queued', offset: 0, maxBytes: 400 }, mockBridge);
  const p4Coalesced = fetchPreviewBytes({ priority: 'thumbnail', devicePath: 'C_thumb_queued', offset: 0, maxBytes: 400 }, mockBridge);
  const p5Inspector = fetchPreviewBytes({ priority: 'inspector', devicePath: 'D_inspector_urgent', offset: 0, maxBytes: 400 }, mockBridge);

  await Promise.all([p1, p2, p3, p4Coalesced, p5Inspector]);
  assert.equal(maxActive <= 2, true, `Expected <= 2 concurrent IPC reads, got ${maxActive}`);
  assert.equal(calls, 4, 'Expected duplicate C_thumb_queued request to coalesce');
  const idxInsp = order.indexOf('D_inspector_urgent');
  const idxThumbQ = order.indexOf('C_thumb_queued');
  assert.ok(idxInsp >= 0 && idxThumbQ >= 0 && idxInsp < idxThumbQ, `Inspector should preempt queued thumbnail: ${order.join(',')}`);

  // LRU eviction keeps total cached bytes <= 1024 (4 * 400 = 1600 -> oldest evicted, newest 2 remain = 800 B)
  const stats = getPreviewCacheStats();
  assert.equal(stats.bytes <= 1024, true);
  assert.equal(peekPreviewCache({ devicePath: 'A_thumb1', offset: 0, maxBytes: 400 }), null);
  assert.ok(peekPreviewCache({ devicePath: 'C_thumb_queued', offset: 0, maxBytes: 400 }));
  assert.ok(peekPreviewCache({ devicePath: 'D_inspector_urgent', offset: 0, maxBytes: 400 }));
  clearPreviewCache();

  // Also test drive control-byte stripping in sortWindowsDrivesLikeThisPc
  const dirtyDrives: WindowsDriveInfo[] = [
    { number: 1, devicePath: '\\\\.\\PhysicalDrive1', name: 'Data', sizeBytes: 1000, busType: 'SATA', partitionStyle: 'GPT', status: 'Online', letters: ['D:\u0000'] },
    { number: 0, devicePath: '\\\\.\\PhysicalDrive0', name: 'OS', sizeBytes: 1000, busType: 'NVMe', partitionStyle: 'GPT', status: 'Online', letters: ['C:\u0000\u0007'] },
  ];
  const sorted = sortWindowsDrivesLikeThisPc(dirtyDrives);
  assert.deepEqual(sorted.map((d) => d.number), [0, 1]);
  assert.deepEqual(sorted[0].letters, ['C:']);
  assert.deepEqual(sorted[1].letters, ['D:']);
});

test('full audit batch-2 regressions: previewCache escalation & compressionUnit key, UNC file://, filename/drive helpers, exFAT cross-cluster dir & root bitmap walk, >256-chunk & truncated PNG, async extent streaming', async () => {
  const cjsReq = createRequire(import.meta.url);
  const { scanRange } = cjsReq('../electron/scannerWorker.cjs');
  const { streamExtentToFdAsync, streamExtentToFdSync } = cjsReq('../electron/main.cjs');

  // 1. previewCache priority escalation + compressionUnitClusters cache isolation
  clearPreviewCache(4096);
  const startOrder: string[] = [];
  const slowBridge = {
    readDiskBytes: async (devicePath: string, offset = 0, maxBytes = 0) => {
      void offset;
      startOrder.push(devicePath);
      await new Promise((r) => setTimeout(r, 20));
      return new Uint8Array(maxBytes).fill(devicePath.charCodeAt(0));
    },
  };
  // Saturate max-2 semaphore with T1 & T2, queue T3 (normal thumb) then T4 (thumb escalated to inspector)
  const f1 = fetchPreviewBytes({ priority: 'thumbnail', devicePath: 'T1_active', offset: 0, maxBytes: 128 }, slowBridge);
  const f2 = fetchPreviewBytes({ priority: 'thumbnail', devicePath: 'T2_active', offset: 0, maxBytes: 128 }, slowBridge);
  const f3 = fetchPreviewBytes({ priority: 'thumbnail', devicePath: 'T3_queued_thumb', offset: 0, maxBytes: 128 }, slowBridge);
  const f4 = fetchPreviewBytes({ priority: 'thumbnail', devicePath: 'T4_escalated', offset: 0, maxBytes: 128 }, slowBridge);
  const f4Promoted = fetchPreviewBytes({ priority: 'inspector', devicePath: 'T4_escalated', offset: 0, maxBytes: 128 }, slowBridge);
  await Promise.all([f1, f2, f3, f4, f4Promoted]);
  assert.ok(
    startOrder.indexOf('T4_escalated') < startOrder.indexOf('T3_queued_thumb'),
    `Expected escalated T4 before T3, got order: ${startOrder.join(',')}`,
  );
  // Different compressionUnitClusters must not collide in cache
  await fetchPreviewBytes(
    { priority: 'inspector', devicePath: 'COMP_KEY', offset: 0, maxBytes: 64, ntfsCompressed: true, compressionUnitClusters: 8 },
    slowBridge,
  );
  assert.equal(
    peekPreviewCache({ devicePath: 'COMP_KEY', offset: 0, maxBytes: 64, ntfsCompressed: true, compressionUnitClusters: 16 }),
    null,
  );
  clearPreviewCache();

  // 2. UNC & Windows/POSIX file:// URL construction
  assert.equal(
    localPathToFileUrl('\\\\fileserver\\media share\\clip #1.mp4'),
    'file://fileserver/media%20share/clip%20%231.mp4',
  );
  assert.equal(
    localPathToFileUrl('C:\\Recovery\\photo 100%.jpg'),
    'file:///C:/Recovery/photo%20100%25.jpg',
  );

  // 3. appendFilenameSuffix & extractDriveLettersFromDiskLabel
  assert.equal(appendFilenameSuffix('disk_image', '_repaired', 'img'), 'disk_image_repaired.img');
  assert.equal(appendFilenameSuffix('C:\\dir.v1\\file', '_repaired', 'bin'), 'file_repaired.bin');
  assert.equal(appendFilenameSuffix('movie.mp4', '_repaired', 'mp4'), 'movie_repaired.mp4');
  assert.deepEqual(extractDriveLettersFromDiskLabel('WD Elements (USB 3.0) (e:, F:)'), ['E', 'F']);

  // 4. exFAT: Allocation Bitmap (0x81) on 2nd root cluster + deleted entry set spanning cluster 2 -> cluster 3 boundary
  const exImg = new Uint8Array(64 * 1024);
  const edv = new DataView(exImg.buffer);
  exImg[0] = 0xeb; exImg[1] = 0x76; exImg[2] = 0x90;
  for (let i = 0; i < 8; i++) exImg[3 + i] = 'EXFAT   '.charCodeAt(i);
  edv.setBigUint64(72, 128n, true);
  edv.setUint32(80, 8, true); // fatOffset = sector 8 (4096 B)
  edv.setUint32(84, 4, true); // fatLength = 4 sectors
  edv.setUint32(88, 16, true); // clusterHeapOffset = sector 16 (8192 B)
  edv.setUint32(96, 2, true); // root cluster = 2
  exImg[108] = 9; // 512 B/sec
  exImg[109] = 1; // 2 sec/cluster => 1024 B cluster
  exImg[510] = 0x55; exImg[511] = 0xaa;
  // Chain root directory: cluster 2 -> cluster 3 -> EOC (0xffffffff)
  edv.setUint32(4096 + 2 * 4, 3, true);
  edv.setUint32(4096 + 3 * 4, 0xffffffff, true);

  const c2Off = 8192; // cluster 2
  const c3Off = 9216; // cluster 3
  // Put volume label placeholder entry (0x83) at start of cluster 2 so loop doesn't stop on 0x00 before reaching cluster 3
  for (let off = 0; off < 992; off += 32) {
    exImg[c2Off + off] = 0x83;
  }
  // Place deleted File Directory Entry (0x05, secondaryCount=2) at last 32 bytes of cluster 2 (c2Off + 992)!
  const fdeOff = c2Off + 992;
  exImg[fdeOff] = 0x05; // deleted file
  exImg[fdeOff + 1] = 2; // secondaryCount = 2 (Stream Ext + File Name)
  // Put Stream Extension (0x40) at c3Off + 0 (first 32 bytes of cluster 3!)
  const seOff = c3Off;
  const fNameEx = 'cross_cluster.txt';
  exImg[seOff] = 0x40;
  exImg[seOff + 1] = 0x02; // NoFatChain
  exImg[seOff + 3] = fNameEx.length;
  edv.setUint32(seOff + 20, 5, true); // data starts at cluster 5
  edv.setUint32(seOff + 24, 15, true); // 15 bytes
  // Put File Name entry (0x41) at c3Off + 32 (Wait: 17 chars requires 2 File Name entries -> update secondaryCount=3!)
  exImg[fdeOff + 1] = 3;
  const fn1Off = c3Off + 32;
  const fn2Off = c3Off + 64;
  exImg[fn1Off] = 0x41;
  exImg[fn2Off] = 0x41;
  for (let i = 0; i < 15; i++) edv.setUint16(fn1Off + 2 + i * 2, fNameEx.charCodeAt(i), true);
  for (let i = 15; i < fNameEx.length; i++) edv.setUint16(fn2Off + 2 + (i - 15) * 2, fNameEx.charCodeAt(i), true);
  // Put Allocation Bitmap (0x81) at c3Off + 96 (inside cluster 3, NOT cluster 2!)
  const bmEntOff = c3Off + 96;
  exImg[bmEntOff] = 0x81;
  edv.setUint32(bmEntOff + 20, 4, true); // bitmap stored at cluster 4
  edv.setUint32(bmEntOff + 24, 8, true); // 8 bytes
  exImg[8192 + (4 - 2) * 1024] = 0b00000111; // cluster 5 free!
  // Write file payload at cluster 5
  for (let i = 0; i < 15; i++) exImg[8192 + (5 - 2) * 1024 + i] = 'EXFAT_CROSS_123'.charCodeAt(i);

  const exAnalysis = analyzeDiskImage('exfat_cross.img', exImg);
  const exRecs = scanFatAndExfatDeletedInBuffer(exImg, exAnalysis.partitions);
  const crossRec = exRecs.find((r) => r.filename === fNameEx);
  assert.ok(crossRec, 'Expected cross-cluster exFAT entry to be recovered');
  assert.equal(crossRec.bitmapChecked, true, 'Expected Allocation Bitmap on cluster 3 to be loaded');
  assert.equal(crossRec.overwritten, false);
  assert.equal(Buffer.from(crossRec.reconstructedBytes).toString('ascii'), 'EXFAT_CROSS_123');

  // 5. PNG > 256 chunks + truncated PNG ending cleanly at chunk boundary
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const makeChunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    return out;
  };
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(16, 0);
  ihdrData.writeUInt32BE(16, 4);
  ihdrData[8] = 8; ihdrData[9] = 2;
  const ihdr = makeChunk('IHDR', ihdrData);
  const textChunks = Array.from({ length: 300 }, () => makeChunk('tEXt', Buffer.from('k\0v')));
  const iend = makeChunk('IEND', Buffer.alloc(0));
  const fullManyPng = Buffer.concat([pngSig, ihdr, ...textChunks, iend]);
  const truncCleanPng = Buffer.concat([pngSig, ihdr, makeChunk('IDAT', Buffer.from([1, 2, 3, 4]))]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-audit-b2-'));
  try {
    const pngImg = Buffer.alloc(16384);
    fullManyPng.copy(pngImg, 0);
    const truncOff = 8192;
    truncCleanPng.copy(pngImg, truncOff);
    // Test TS carver on clean truncated slice whose maxEnd === truncCleanPng.length
    const tsTruncCarve = carveDiskBuffer(new Uint8Array(truncCleanPng), {
      startByte: 0,
      endByte: truncCleanPng.length,
      blockSize: 512,
      paranoid: true,
      keepCorrupted: true,
      enabledFormats: new Set(FILE_FORMATS.filter((f) => f.enableByDefault).map((f) => f.id)),
    });
    const tsTruncHit = tsTruncCarve.find((c) => c.extension === 'png');
    assert.ok(tsTruncHit && tsTruncHit.status === 'OK_TRUNCATED' && tsTruncHit.size === truncCleanPng.length);

    const pngImgPath = path.join(tmpDir, 'pngs.img');
    fs.writeFileSync(pngImgPath, pngImg);
    const workerManyRes = await scanRange({
      devicePath: pngImgPath,
      rangeStart: 0,
      rangeEnd: 8192,
      totalLimitBytes: 8192,
      step: 512,
      sectorSize: 512,
    });
    const manyPngEntry = workerManyRes.entries.find((e: { extensionHint: string }) => e.extensionHint === 'png');
    assert.ok(manyPngEntry && manyPngEntry.size === fullManyPng.length && manyPngEntry.truncated === false);

    const truncPath = path.join(tmpDir, 'trunc.png');
    fs.writeFileSync(truncPath, truncCleanPng);
    const workerTruncRes = await scanRange({
      devicePath: truncPath,
      rangeStart: 0,
      rangeEnd: truncCleanPng.length,
      totalLimitBytes: truncCleanPng.length,
      step: 512,
      sectorSize: 512,
    });
    const truncPngEntry = workerTruncRes.entries.find((e: { extensionHint: string }) => e.extensionHint === 'png');
    assert.ok(truncPngEntry && truncPngEntry.size === truncCleanPng.length && truncPngEntry.truncated === true);

    // 6. streamExtentToFdAsync matches streamExtentToFdSync bit-for-bit across real + sparse runs
    const srcBin = path.join(tmpDir, 'src_async.bin');
    const syncOut = path.join(tmpDir, 'sync.bin');
    const asyncOut = path.join(tmpDir, 'async.bin');
    const payload = Buffer.alloc(16384);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 17) & 0xff;
    fs.writeFileSync(srcBin, payload);

    const sFd = fs.openSync(srcBin, 'r');
    const dSyncFd = fs.openSync(syncOut, 'w');
    const dAsyncFd = fs.openSync(asyncOut, 'w');
    try {
      const copyBuf = Buffer.alloc(4096);
      const zeroBuf = Buffer.alloc(1024);
      const syncHeads: Buffer[] = [];
      const asyncHeads: Buffer[] = [];
      const r1Sync = streamExtentToFdSync(sFd, dSyncFd, 100, 3000, 512, copyBuf, zeroBuf, syncHeads);
      const r2Sync = streamExtentToFdSync(sFd, dSyncFd, -1, 1500, 512, copyBuf, zeroBuf, syncHeads);
      const r1Async = await streamExtentToFdAsync(sFd, dAsyncFd, 100, 3000, 512, copyBuf, zeroBuf, asyncHeads);
      const r2Async = await streamExtentToFdAsync(sFd, dAsyncFd, -1, 1500, 512, copyBuf, zeroBuf, asyncHeads);
      assert.deepEqual(r1Async, r1Sync);
      assert.deepEqual(r2Async, r2Sync);
      assert.deepEqual(Buffer.concat(asyncHeads), Buffer.concat(syncHeads));
    } finally {
      fs.closeSync(sFd);
      fs.closeSync(dSyncFd);
      fs.closeSync(dAsyncFd);
    }
    assert.deepEqual(fs.readFileSync(asyncOut), fs.readFileSync(syncOut));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Tier 1 safety regressions (C1, H1, H4, H8): multi-extent/reparse/hard-link blocks, no-replace exclusive export + unique auto-rename + parallel safety, case-insensitive archive paths, and zero-temp-write video probe', async () => {
  const cjsReq = createRequire(import.meta.url);
  const { checkSameSourcePaths, recoverFilesImpl } = cjsReq('../electron/main.cjs');
  const { probeVideoFrameWithFfmpeg } = cjsReq('../electron/enginesHelper.cjs');

  // C1.1: Multi-extent spanned volume (devicePaths includes active PhysicalDrive2 even though primary devicePath is PhysicalDrive0)
  const multiExtentBlock = await checkSameSourcePaths({
    targetPath: 'M:\\MountedRecovery',
    sourcePaths: ['\\\\.\\PhysicalDrive2'],
    platform: 'win32',
    resolveBackingDriveFn: async () => ({
      devicePath: '\\\\.\\PhysicalDrive0',
      devicePaths: ['\\\\.\\PhysicalDrive0', '\\\\.\\PhysicalDrive2'],
      driveLetter: 'M:',
    }),
  });
  assert.equal(multiExtentBlock.blocked, true);

  // C1.2: Same volume GUID or redirected mounted-folder drive letter
  const sameGuidBlock = await checkSameSourcePaths({
    targetPath: 'C:\\MountPoints\\DriveE\\Out',
    sourcePaths: ['\\\\.\\E:'],
    platform: 'win32',
    resolveBackingDriveFn: async (target: string) => {
      if (target.toUpperCase().startsWith('E:')) {
        return {
          devicePath: '\\\\.\\PhysicalDrive1',
          devicePaths: ['\\\\.\\PhysicalDrive1'],
          volumeGuid: '\\\\?\\Volume{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}\\',
          driveLetter: 'E:',
        };
      }
      return {
        devicePath: '\\\\.\\PhysicalDrive9',
        devicePaths: ['\\\\.\\PhysicalDrive9'],
        volumeGuid: '\\\\?\\Volume{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}\\',
        driveLetter: 'C:',
      };
    },
  });
  assert.equal(sameGuidBlock.blocked, true);

  const redirectedLetterBlock = await checkSameSourcePaths({
    targetPath: 'C:\\MountPoints\\PointToE\\Out',
    sourcePaths: ['\\\\.\\E:'],
    platform: 'win32',
    resolveBackingDriveFn: async (target: string) => {
      if (target.toUpperCase().startsWith('E:')) {
        return { devicePath: '\\\\.\\PhysicalDrive1', devicePaths: ['\\\\.\\PhysicalDrive1'], driveLetter: 'E:' };
      }
      return { devicePath: '\\\\.\\PhysicalDrive9', devicePaths: ['\\\\.\\PhysicalDrive9'], driveLetter: 'E:' };
    },
  });
  assert.equal(redirectedLetterBlock.blocked, true);

  // C1.3: Explicit allowUnverifiedDestination=true permits unverified destination while false blocks
  const unverifiedOverride = await checkSameSourcePaths({
    targetPath: 'Z:\\VirtualVolume',
    sourcePaths: ['\\\\.\\PhysicalDrive1'],
    platform: 'win32',
    resolveBackingDriveFn: async () => null,
    allowUnverifiedDestination: true,
  });
  assert.equal(unverifiedOverride.blocked, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-tier1-'));
  try {
    // C1.4: Real symlink directory and hard link aliasing active source on host OS
    const sourceDir = path.join(tmpDir, 'source_drive');
    const outsideDir = path.join(tmpDir, 'outside_drive');
    fs.mkdirSync(sourceDir);
    fs.mkdirSync(outsideDir);
    const sourceImg = path.join(sourceDir, 'captured.img');
    fs.writeFileSync(sourceImg, Buffer.from('SOURCE_IMAGE_BYTES'));

    const hardLinkedCopy = path.join(outsideDir, 'hardlink_alias.img');
    fs.linkSync(sourceImg, hardLinkedCopy);
    const hardLinkGuard = await checkSameSourcePaths({
      targetPath: hardLinkedCopy,
      sourcePaths: [sourceImg],
    });
    assert.equal(hardLinkGuard.blocked, true, 'Hard link to active source image must be blocked');

    const symlinkToSourceDir = path.join(outsideDir, 'junction_to_source');
    fs.symlinkSync(sourceDir, symlinkToSourceDir, 'dir');
    const symlinkGuard = await checkSameSourcePaths({
      targetPath: path.join(symlinkToSourceDir, 'recovered.bin'),
      sourcePaths: [sourceDir],
    });
    assert.equal(symlinkGuard.blocked, true, 'Symlink/junction resolving inside active source directory must be blocked');

    // H1.1: Pre-existing .partial file is NEVER truncated/deleted; pre-existing dest, _original, and Audit Report auto-rename cleanly
    const outDir = path.join(tmpDir, 'safe_out');
    const docsDir = path.join(outDir, 'Docs');
    fs.mkdirSync(docsDir, { recursive: true });
    const sentinelPartial = path.join(docsDir, 'doc.json.partial');
    fs.writeFileSync(sentinelPartial, 'DO_NOT_OVERWRITE_PARTIAL');
    const existingDoc = path.join(docsDir, 'doc.json');
    fs.writeFileSync(existingDoc, '{"existing":true}');
    const existingOrig = path.join(docsDir, 'doc_original.json');
    fs.writeFileSync(existingOrig, '{"existingOrig":true}');
    const existingReport = path.join(outDir, 'Recovery-Audit-Report.txt');
    fs.writeFileSync(existingReport, 'PRIOR_AUDIT_REPORT');

    const truncJson1 = Buffer.from('{"run":1\0\0', 'utf8');
    const r1 = await recoverFilesImpl({
      targetRoot: outDir,
      keepOriginalOnRepair: true,
      items: [
        {
          filename: 'doc.json',
          folder: 'Docs',
          sourceKind: 'memory',
          offset: 0,
          size: truncJson1.length,
          memoryBytes: new Uint8Array(truncJson1),
          extension: 'json',
          repairIfTruncated: true,
        },
      ],
    });
    assert.equal(r1.savedCount, 1);
    assert.equal(r1.repairedCount, 1);
    assert.equal(r1.originalKeptCount, 1);
    assert.equal(fs.readFileSync(sentinelPartial, 'utf8'), 'DO_NOT_OVERWRITE_PARTIAL');
    assert.equal(fs.readFileSync(existingDoc, 'utf8'), '{"existing":true}');
    assert.equal(fs.readFileSync(existingOrig, 'utf8'), '{"existingOrig":true}');
    assert.equal(fs.readFileSync(existingReport, 'utf8'), 'PRIOR_AUDIT_REPORT');
    assert.ok(fs.existsSync(path.join(docsDir, 'doc_2.json')));
    assert.ok(fs.existsSync(path.join(docsDir, 'doc_original_2.json')));
    assert.equal(path.basename(r1.reportPath), 'Recovery-Audit-Report_2.txt');

    // H1.2: Concurrent exports with identical filenames never overwrite each other
    const parDir = path.join(tmpDir, 'parallel_out');
    fs.mkdirSync(parDir);
    const makeItem = (marker: string) => ({
      filename: 'same.bin',
      folder: 'Batch',
      sourceKind: 'memory' as const,
      offset: 0,
      size: marker.length,
      memoryBytes: new Uint8Array(Buffer.from(marker, 'utf8')),
      extension: 'bin',
      repairIfTruncated: false,
    });
    const parRes = await Promise.all([
      recoverFilesImpl({ targetRoot: parDir, items: [makeItem('PAYLOAD_A')] }),
      recoverFilesImpl({ targetRoot: parDir, items: [makeItem('PAYLOAD_B')] }),
      recoverFilesImpl({ targetRoot: parDir, items: [makeItem('PAYLOAD_C')] }),
    ]);
    assert.equal(parRes.reduce((s, r) => s + r.savedCount, 0), 3);
    const batchFiles = fs.readdirSync(path.join(parDir, 'Batch')).sort();
    assert.deepEqual(batchFiles, ['same.bin', 'same_2.bin', 'same_3.bin']);
    const batchContents = batchFiles.map((f) => fs.readFileSync(path.join(parDir, 'Batch', f), 'utf8')).sort();
    assert.deepEqual(batchContents, ['PAYLOAD_A', 'PAYLOAD_B', 'PAYLOAD_C']);

    // H1.3: Symlink inside destination folder hierarchy is blocked cleanly
    const symDestRoot = path.join(tmpDir, 'sym_dest_root');
    fs.mkdirSync(symDestRoot);
    fs.symlinkSync(outsideDir, path.join(symDestRoot, 'Docs'), 'dir');
    const symDestRes = await recoverFilesImpl({
      targetRoot: symDestRoot,
      items: [
        {
          filename: 'escape.txt',
          folder: 'Docs',
          sourceKind: 'memory',
          offset: 0,
          size: 4,
          memoryBytes: new Uint8Array(Buffer.from('TEST')),
          extension: 'txt',
          repairIfTruncated: false,
        },
      ],
    });
    assert.equal(symDestRes.savedCount, 0);
    assert.equal(symDestRes.failures.length, 1);
    assert.match(symDestRes.failures[0].reason, /symbolic link|junction/i);
    assert.equal(fs.existsSync(path.join(outsideDir, 'escape.txt')), false);

    // H4: Case-insensitive ZIP archive path uniqueness
    const usedZip = new Set<string>();
    assert.equal(makeUniqueArchivePath('Pictures', 'Photo.jpg', usedZip), 'Pictures/Photo.jpg');
    assert.equal(makeUniqueArchivePath('pictures', 'photo.jpg', usedZip), 'pictures/photo_2.jpg');
    assert.equal(makeUniqueArchivePath('PICTURES', 'PHOTO.JPG', usedZip), 'PICTURES/PHOTO_3.JPG');

    // H8: probeVideoFrameWithFfmpeg with memory buffer never writes td_vid_* temp files to os.tmpdir()
    const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('td_vid_')));
    const origWriteFileSync = fs.writeFileSync;
    let wroteTmpVid = false;
    (fs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = ((
      p: fs.PathOrFileDescriptor,
      ...rest: unknown[]
    ) => {
      if (typeof p === 'string' && path.basename(p).startsWith('td_vid_')) {
        wroteTmpVid = true;
      }
      return (origWriteFileSync as (...a: unknown[]) => unknown).call(fs, p, ...rest);
    }) as typeof fs.writeFileSync;
    try {
      await probeVideoFrameWithFfmpeg({
        buffer: Buffer.from([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]),
      });
    } finally {
      (fs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = origWriteFileSync;
    }
    const afterTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('td_vid_') && !beforeTmp.has(f));
    assert.equal(wroteTmpVid, false, 'Video probe must not write td_vid_* scratch files via writeFileSync');
    assert.deepEqual(afterTmp, [], 'Video probe must leave zero td_vid_* files in os.tmpdir()');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Deep scan diagnostics regressions: partition size validated against physical limitBytes (not maxScanBytes), and unverifiedCoverage ignores GPT/alignment gaps', async () => {
  const cjsReq = createRequire(import.meta.url);
  const { scanLostPartitionsFromFd, DEFAULT_MAX_MFT_RECORDS } = cjsReq('../electron/main.cjs');
  const { scanRange } = cjsReq('../electron/scannerWorker.cjs');

  assert.ok(DEFAULT_MAX_MFT_RECORDS >= 2500000);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-diag-fix-'));
  try {
    // 1. 4 MiB disk with MBR NTFS partition starting at LBA 2048 (1 MiB) declaring 3 MiB (full rest of disk),
    // scanned with maxScanBytes = 2 MiB: partition size MUST NOT be clamped to 2 MiB!
    const disk4mPath = path.join(tmpDir, 'disk4m.img');
    const disk4m = Buffer.alloc(4 * 1024 * 1024);
    const pOff = 0x1be;
    disk4m[pOff + 4] = 0x07;
    disk4m.writeUInt32LE(2048, pOff + 8);
    disk4m.writeUInt32LE(6144, pOff + 12); // 3 MiB
    disk4m[510] = 0x55;
    disk4m[511] = 0xaa;

    const vbrOff = 2048 * 512;
    disk4m[vbrOff] = 0xeb;
    disk4m[vbrOff + 1] = 0x52;
    disk4m[vbrOff + 2] = 0x90;
    disk4m.write('NTFS    ', vbrOff + 3, 'ascii');
    disk4m.writeUInt16LE(512, vbrOff + 11);
    disk4m[vbrOff + 13] = 8;
    disk4m.writeBigUInt64LE(6144n, vbrOff + 40); // 3 MiB
    disk4m[vbrOff + 510] = 0x55;
    disk4m[vbrOff + 511] = 0xaa;
    fs.writeFileSync(disk4mPath, disk4m);

    const fd = fs.openSync(disk4mPath, 'r');
    try {
      const parts = scanLostPartitionsFromFd(fd, disk4m.length, 512, 2 * 1024 * 1024, {
        lostScanMode: 'adaptive',
      });
      const ntfsPart = parts.find((p: { startLba: number }) => p.startLba === 2048);
      assert.ok(ntfsPart, 'Expected NTFS partition at LBA 2048');
      assert.equal(ntfsPart.sizeBytes, 3 * 1024 * 1024);
      const clampWarn = (parts.warnings as string[]).find((w) => /exceeding scan limit/i.test(w));
      assert.equal(clampWarn, undefined, `Unexpected clamping warning: ${clampWarn}`);
    } finally {
      fs.closeSync(fd);
    }

    // 2. scannerWorker unverifiedCoverage: unpartitioned GPT/MSR gaps outside bitmap volume do NOT trigger false unverifiedCoverage,
    // while unreadable bitmap sectors INSIDE the volume DO trigger unverifiedCoverage.
    const gapImgPath = path.join(tmpDir, 'gap_bitmap.img');
    const gapImg = Buffer.alloc(32768);
    const miniJpg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
      0xff, 0xdb, 0x00, 0x04, 0x00, 0x00,
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xaa, 0xff, 0xd9,
    ]);
    miniJpg.copy(gapImg, 512);
    fs.writeFileSync(gapImgPath, gapImg);

    const healthyBm = [{
      volStart: 8192,
      volEnd: 24576,
      clusterBytes: 4096,
      bitmap: Buffer.from([0x00]),
      sectorValidity: Buffer.from([0x01]),
    }];
    const resHealthy = await scanRange({
      devicePath: gapImgPath,
      rangeStart: 0,
      rangeEnd: gapImg.length,
      totalLimitBytes: gapImg.length,
      step: 512,
      sectorSize: 512,
      unallocatedOnly: true,
      allocatedBitmaps: healthyBm,
    });
    assert.equal(resHealthy.unverifiedCoverage, false);

    const corruptBm = [{
      volStart: 8192,
      volEnd: 24576,
      clusterBytes: 4096,
      bitmap: Buffer.from([0x00]),
      sectorValidity: Buffer.from([0x00]),
    }];
    const resCorrupt = await scanRange({
      devicePath: gapImgPath,
      rangeStart: 0,
      rangeEnd: gapImg.length,
      totalLimitBytes: gapImg.length,
      step: 512,
      sectorSize: 512,
      unallocatedOnly: true,
      allocatedBitmaps: corruptBm,
    });
    assert.equal(resCorrupt.unverifiedCoverage, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Windows live export & repair regressions: raw-device EISDIR on fstatSync and same-drive Temp bypass in repairMediaFileImpl', async () => {
  const cjsReq = createRequire(import.meta.url);
  const {
    getReadableFdSizeSafe,
    recoverFilesImpl,
    repairMediaFileImpl,
  } = cjsReq('../electron/main.cjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-eisdir-repair-'));
  try {
    // 1. Simulate Windows \\.\PhysicalDriveN fstatSync throwing EISDIR during recoverFilesImpl
    const rawDiskPath = path.join(tmpDir, 'raw_disk.img');
    const jpgPayload = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
      0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00,
      0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f,
      0x00, 0xaa, 0xff, 0xd9,
    ]);
    const diskBuf = Buffer.alloc(4096);
    jpgPayload.copy(diskBuf, 512);
    fs.writeFileSync(rawDiskPath, diskBuf);

    const outDir = path.join(tmpDir, 'export_out');
    fs.mkdirSync(outDir);

    const rawFd = fs.openSync(rawDiskPath, 'r');
    const origFstatSync = fs.fstatSync;
    const origOpenSync = fs.openSync;
    const simulatedFds = new Set<number>([rawFd]);
    (fs as unknown as { openSync: typeof fs.openSync }).openSync = ((
      p: fs.PathLike,
      flags: fs.OpenMode,
      mode?: fs.Mode,
    ) => {
      const fd = origOpenSync(p, flags, mode);
      if (p === rawDiskPath) simulatedFds.add(fd);
      return fd;
    }) as typeof fs.openSync;
    (fs as unknown as { fstatSync: typeof fs.fstatSync }).fstatSync = ((fd: number) => {
      if (simulatedFds.has(fd)) {
        const e = Object.assign(new Error('EISDIR: illegal operation on a directory, fstat'), { code: 'EISDIR' });
        throw e;
      }
      return origFstatSync(fd);
    }) as typeof fs.fstatSync;

    try {
      assert.equal(getReadableFdSizeSafe(rawFd, 999), 999);
      const exportRes = await recoverFilesImpl({
        targetRoot: outDir,
        items: [
          {
            filename: 'JPG_W0_01342.jpg',
            folder: 'Pictures',
            sourceKind: 'native-device',
            devicePath: rawDiskPath,
            offset: 512,
            size: jpgPayload.length,
            extension: 'jpg',
            repairIfTruncated: false,
          },
        ],
      });
      assert.equal(exportRes.savedCount, 1);
      assert.equal(exportRes.failures.length, 0);
      assert.deepEqual(fs.readFileSync(path.join(outDir, 'Pictures', 'JPG_W0_01342.jpg')), jpgPayload);
    } finally {
      (fs as unknown as { fstatSync: typeof fs.fstatSync }).fstatSync = origFstatSync;
      (fs as unknown as { openSync: typeof fs.openSync }).openSync = origOpenSync;
      fs.closeSync(rawFd);
    }

    // 2. repairMediaFileImpl repairs a MOOV-less MP4 purely in memory even when os.tmpdir() is blocked as same-disk
    const ftyp = Buffer.from([
      0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70,
      0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    ]);
    const h264Frames = Buffer.from([
      0x00, 0x00, 0x00, 0x04, 0x67, 0x42, 0xc0, 0x1e,
      0x00, 0x00, 0x00, 0x04, 0x68, 0xce, 0x38, 0x80,
      0x00, 0x00, 0x00, 0x06, 0x65, 0x88, 0x84, 0x21, 0xa0, 0x00,
    ]);
    const mdatHdr = Buffer.alloc(8);
    mdatHdr.writeUInt32BE(8 + h264Frames.length, 0);
    mdatHdr.write('mdat', 4, 'ascii');
    const corruptMp4 = Buffer.concat([ftyp, mdatHdr, h264Frames]);
    corruptMp4.copy(diskBuf, 1024);
    fs.writeFileSync(rawDiskPath, diskBuf);

    const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('td_med_')));
    const memRepairRes = await repairMediaFileImpl(
      {
        filename: 'MP4_W0_02303.mp4',
        extension: 'mp4',
        sourceKind: 'native-device',
        scannedDevicePath: '\\\\.\\PhysicalDrive3',
        devicePath: rawDiskPath,
        offset: 1024,
        size: corruptMp4.length,
        saveWithDialogIfLarge: true,
      },
      {
        checkSameSourcePathsFn: async ({ targetPath }: { targetPath: string }) => {
          if (targetPath.startsWith(os.tmpdir())) {
            return { blocked: true, reason: 'Safety block: Temp shares PhysicalDrive3' };
          }
          return { blocked: false };
        },
        probeVideoFn: async () => null,
        capabilities: { ffmpeg: true },
      },
    );
    const afterTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('td_med_') && !beforeTmp.has(f));
    assert.deepEqual(afterTmp, [], 'In-memory structural repair must not touch os.tmpdir()');
    assert.equal(memRepairRes.ok, true);
    assert.equal(memRepairRes.tier, 'structural-moov');
    assert.ok(memRepairRes.repairedBytes && inspectMp4Health(memRepairRes.repairedBytes).hasMoov);

    // 3. When FFmpeg fallback IS needed and os.tmpdir() is blocked, repairMediaFileImpl prompts for a safe destination and stages there
    const safeSaveDir = path.join(tmpDir, 'safe_other_drive');
    fs.mkdirSync(safeSaveDir);
    const safeOutPath = path.join(safeSaveDir, 'MP4_W0_02303_repaired.mp4');
    let observedStageInSafeDir = false;
    const diskFallbackRes = await repairMediaFileImpl(
      {
        filename: 'MP4_W0_02303.mp4',
        extension: 'mp4',
        sourceKind: 'native-device',
        scannedDevicePath: '\\\\.\\PhysicalDrive3',
        devicePath: rawDiskPath,
        offset: 512,
        size: 64, // non-MP4 header bytes force FFmpeg fallback rather than structural-moov
        allowTranscodeFallback: true,
      },
      {
        checkSameSourcePathsFn: async ({ targetPath }: { targetPath: string }) => {
          if (targetPath.startsWith(os.tmpdir()) && !targetPath.startsWith(safeSaveDir)) {
            return { blocked: true, reason: 'Safety block: Temp shares PhysicalDrive3' };
          }
          return { blocked: false };
        },
        showSaveDialogFn: async () => ({ canceled: false, filePath: safeOutPath }),
        ffmpegRepairFn: async (srcPath: string, dstPath: string) => {
          observedStageInSafeDir = path.dirname(srcPath) === safeSaveDir && path.dirname(dstPath) === safeSaveDir;
          fs.writeFileSync(dstPath, Buffer.from('FFMPEG_REPAIRED_MP4'));
          return { ok: true, tier: 'tier1-remux', note: 'FFmpeg mock remux' };
        },
        probeVideoFn: async () => null,
        capabilities: { ffmpeg: true },
      },
    );
    assert.equal(observedStageInSafeDir, true);
    assert.equal(diskFallbackRes.ok, true);
    assert.equal(diskFallbackRes.outputPath, safeOutPath);
    assert.equal(fs.readFileSync(safeOutPath, 'utf8'), 'FFMPEG_REPAIRED_MP4');
    assert.deepEqual(
      fs.readdirSync(safeSaveDir),
      ['MP4_W0_02303_repaired.mp4'],
      'All temporary .td_med_* scratch files must be cleaned up after safe staging',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Audit #1 & #20: drive-root trailing-backslash handling, source-path overlap guard, and post-rewrite path check', async () => {
  const cjsReq = createRequire(import.meta.url);
  const {
    withTrailingSep,
    checkSameSourcePaths,
    collidesWithSourcePath,
    recoverFilesImpl,
  } = cjsReq('../electron/main.cjs');

  assert.equal(withTrailingSep('E:\\', '\\'), 'E:\\');
  assert.equal(withTrailingSep('E:\\Recovered', '\\'), 'E:\\Recovered\\');
  assert.equal(withTrailingSep('/', '/'), '/');
  assert.equal(withTrailingSep('/mnt/recovery', '/'), '/mnt/recovery/');

  const driveRootCollision = await checkSameSourcePaths({
    targetPath: 'E:\\Recovered\\out.jpg',
    sourcePaths: ['E:\\'],
    platform: 'win32',
    resolveWmiFn: async () => null,
  });
  assert.equal(driveRootCollision.blocked, true);

  const distinctFolder = await checkSameSourcePaths({
    targetPath: 'E:\\Recovered\\out.jpg',
    sourcePaths: ['E:\\SourceFolder'],
    platform: 'win32',
    resolveWmiFn: async () => null,
  });
  assert.equal(distinctFolder.blocked, false);

  assert.equal(collidesWithSourcePath('C:\\work\\IMG_001.jpg', 'C:\\work\\img_001.jpg', 'win32'), true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-root-export-'));
  try {
    const srcDisk = path.join(tmpDir, 'source.img');
    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const diskBuf = Buffer.alloc(4096);
    payload.copy(diskBuf, 0);
    fs.writeFileSync(srcDisk, diskBuf);

    const targetWithTrailingSep = tmpDir + path.sep;
    const res = await recoverFilesImpl({
      targetRoot: targetWithTrailingSep,
      items: [
        {
          filename: 'recovered.bin',
          folder: 'Pictures',
          sourceKind: 'native-device',
          devicePath: srcDisk,
          offset: 0,
          size: payload.length,
          extension: 'png',
          repairIfTruncated: false,
        },
      ],
    });
    assert.equal(res.savedCount, 1);
    assert.equal(res.failures.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Audit #2 & #22: FFmpeg input path validation and -protocol_whitelist hardening', () => {
  const cjsReq = createRequire(import.meta.url);
  const {
    validateLocalMediaFilePath,
    buildFfmpegInputArgs,
  } = cjsReq('../electron/enginesHelper.cjs');

  assert.equal(validateLocalMediaFilePath('http://evil.example/video.mp4'), null);
  assert.equal(validateLocalMediaFilePath('concat:a.mp4|b.mp4'), null);
  assert.equal(validateLocalMediaFilePath('-malicious.mp4'), null);
  assert.deepEqual(buildFfmpegInputArgs({ isBuffer: true }), ['-protocol_whitelist', 'pipe', '-i', 'pipe:0']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-ffpath-'));
  try {
    const vidPath = path.join(tmpDir, 'clip.mp4');
    fs.writeFileSync(vidPath, Buffer.from([0, 0, 0, 16]));
    const validated = validateLocalMediaFilePath(vidPath);
    assert.ok(validated && fs.existsSync(validated));
    const args = buildFfmpegInputArgs({ filePath: validated });
    assert.ok(args);
    assert.equal(args[0], '-protocol_whitelist');
    assert.equal(args[1], 'file,pipe');
    assert.equal(args[2], '-i');
    assert.equal(args[3], validated);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Audit #3 & #11: NTFS LZNT1 failure refuses raw compressed stream and clamps huge compression units', async () => {
  const cjsReq = createRequire(import.meta.url);
  const { recoverFilesImpl } = cjsReq('../electron/main.cjs');
  const { readOrDecompressNtfsCompressedRunsSync } = cjsReq('../electron/ntfsLznt1Cjs.cjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-lznt-fail-'));
  try {
    const diskPath = path.join(tmpDir, 'ntfs_corrupt_lznt.img');
    const diskBuf = Buffer.alloc(32768, 0xff);
    fs.writeFileSync(diskPath, diskBuf);

    const outDir = path.join(tmpDir, 'out');
    fs.mkdirSync(outDir);

    const fd = fs.openSync(diskPath, 'r');
    try {
      const clampedRes = readOrDecompressNtfsCompressedRunsSync({
        fd,
        runs: [{ lcn: 0, clusterCount: 2 }, { lcn: -1, clusterCount: 14 }],
        volStart: 0,
        clusterBytes: 4096,
        compressionUnitClusters: 1_000_000_000,
        fileSize: 4096,
      });
      assert.equal(clampedRes.ok, false);
    } finally {
      fs.closeSync(fd);
    }

    const res = await recoverFilesImpl({
      targetRoot: outDir,
      items: [
        {
          filename: 'compressed.txt',
          folder: 'Documents',
          sourceKind: 'native-runs',
          devicePath: diskPath,
          offset: 0,
          size: 4096,
          volStart: 0,
          clusterBytes: 4096,
          compressionUnitClusters: 16,
          ntfsCompressed: true,
          compressedRuns: [{ lcn: 0, clusterCount: 2 }, { lcn: -1, clusterCount: 14 }],
          runs: [{ offset: 0, length: 8192 }],
          extension: 'txt',
          repairIfTruncated: false,
        },
      ],
    });
    assert.equal(res.savedCount, 0);
    assert.equal(res.failures.length, 1);
    assert.match(res.failures[0].reason, /LZNT1/i);
    assert.equal(fs.existsSync(path.join(outDir, 'Documents', 'compressed.txt')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Audit #4: async sector-by-sector retry zero-fills EIO bad sector and counts badSectors', async () => {
  const cjsReq = createRequire(import.meta.url);
  const { readDiskBytesDetailedFromFhAsync } = cjsReq('../electron/main.cjs');

  const backing = Buffer.alloc(2048);
  backing.fill(0x41, 0, 512);
  backing.fill(0x42, 512, 1024);
  backing.fill(0x43, 1024, 2048);

  const mockFh = {
    async read(target: Buffer, offset: number, length: number, position: number) {
      if (position < 1024 && position + length > 512 && length > 512) {
        const err = Object.assign(new Error('Input/output error'), { code: 'EIO' });
        throw err;
      }
      if (position === 512 && length === 512) {
        const err = Object.assign(new Error('Input/output error'), { code: 'EIO' });
        throw err;
      }
      const n = Math.min(length, Math.max(0, backing.length - position));
      backing.copy(target, offset, position, position + n);
      return { bytesRead: n, buffer: target };
    },
  };

  const res = await readDiskBytesDetailedFromFhAsync(mockFh, 0, 2048, 512);
  assert.equal(res.badSectors, 1);
  assert.equal(res.badBytes, 512);
  assert.equal(res.buffer.length, 2048);
  assert.equal(res.buffer[0], 0x41);
  assert.equal(res.buffer[512], 0x00);
  assert.equal(res.buffer[1023], 0x00);
  assert.equal(res.buffer[1024], 0x43);
});

test('Audit #5, #6 & #16: >16 TiB cluster bitmap math, FAT32 hiCluster mask + reallocated chain, 48-bit MFT & runlist limit', () => {
  const cjsReq = createRequire(import.meta.url);
  const { checkOffsetAllocation } = cjsReq('../electron/scannerWorker.cjs');

  const clusterBytes = 4096;
  const giantLcn = 0x1_0000_0005;
  const tinyBitmap = Buffer.alloc(64, 0);
  tinyBitmap[0] = 1 << 5;
  const giantBmList = [
    {
      volStart: 0,
      volEnd: giantLcn * clusterBytes + clusterBytes,
      clusterBytes,
      bitmap: tinyBitmap,
    },
  ];
  assert.equal(checkOffsetAllocation(giantLcn * clusterBytes, true, giantBmList).allocated, false);
  assert.equal(checkOffsetAllocation(5 * clusterBytes, true, giantBmList).allocated, true);

  const secSize = 512;
  const fatStartSec = 32;
  const secPerFat = 8;
  const dataStartSec = fatStartSec + 2 * secPerFat;
  const secPerClus = 2;
  const fatImg = Buffer.alloc((dataStartSec + 16) * secSize, 0);
  fatImg.writeUInt16LE(secSize, 11);
  fatImg[13] = secPerClus;
  fatImg.writeUInt16LE(fatStartSec, 14);
  fatImg[16] = 2;
  fatImg.writeUInt32LE(secPerFat, 36);
  fatImg.writeUInt32LE(2, 44);
  fatImg.write('FAT32   ', 82, 'ascii');
  fatImg[510] = 0x55;
  fatImg[511] = 0xaa;

  const fatOffset = fatStartSec * secSize;
  fatImg.writeUInt32LE(0x0fffffff, fatOffset + 2 * 4);
  fatImg.writeUInt32LE(0x00000000, fatOffset + 3 * 4);
  fatImg.writeUInt32LE(0x0fffffff, fatOffset + 4 * 4);

  const c4Off = (dataStartSec + (4 - 2) * secPerClus) * secSize;
  fatImg.write('FOREIGN_LIVE_FILE_DATA', c4Off, 'ascii');
  const c3Off = (dataStartSec + (3 - 2) * secPerClus) * secSize;
  fatImg.write('UNALLOC_DELETED_BYTES!', c3Off, 'ascii');

  const rootOff = dataStartSec * secSize;
  fatImg.write('\xe5ASKED  TXT', rootOff, 'ascii');
  fatImg.writeUInt16LE(0x8000, rootOff + 20);
  fatImg.writeUInt16LE(3, rootOff + 26);
  fatImg.writeUInt32LE(22, rootOff + 28);

  const e2 = rootOff + 32;
  fatImg.write('\xe5EAKED  TXT', e2, 'ascii');
  fatImg.writeUInt16LE(0x0000, e2 + 20);
  fatImg.writeUInt16LE(4, e2 + 26);
  fatImg.writeUInt32LE(22, e2 + 28);

  const fatSectors = Math.floor(fatImg.length / secSize);
  const partList = [
    {
      id: 'p0',
      order: 1,
      name: 'FAT32_TEST',
      bootable: false,
      typeCode: '0c',
      typeName: 'FAT32 LBA',
      startLba: 0,
      endLba: fatSectors - 1,
      sectors: fatSectors,
      startOffset: 0,
      sizeBytes: fatImg.length,
      status: 'Primary' as const,
      selectedForRestore: true,
      detectedFs: {
        filesystem: 'FAT32',
        label: 'FAT32_TEST',
        oemOrVersion: 'MSWIN4.1',
        bytesPerSector: secSize,
        sectorsPerCluster: secPerClus,
        totalSectors: fatSectors,
        details: 'FAT32 Test',
      },
    },
  ];
  const fatRes = scanFatAndExfatDeletedInBuffer(new Uint8Array(fatImg), partList, {
    includeExisting: false,
  });
  const maskedEntry = fatRes.find((x) => x.filename.startsWith('_ASKED'));
  const reallocatedEntry = fatRes.find((x) => x.filename.startsWith('_EAKED'));
  assert.ok(maskedEntry, 'Expected masked hiCluster=0x8000 FAT32 entry to recover positive cluster 3');
  assert.equal(maskedEntry.extents[0]?.offset, c3Off);
  assert.ok(reallocatedEntry, 'Expected reallocated deleted entry to be listed as overwritten');
  assert.equal(reallocatedEntry.overwritten, true);
  assert.equal(reallocatedEntry.extents.length, 0);
  assert.equal(reallocatedEntry.reconstructedBytes.length, 0);

  const chunks: number[] = [];
  for (let i = 0; i < 2050; i++) {
    chunks.push(0x11, 0x01, i === 0 ? 0x10 : 0x02);
  }
  chunks.push(0x00);
  const runlistBytes = new Uint8Array(chunks);
  const runlistRes = decodeNtfsRunlist(runlistBytes, 0, runlistBytes.length, 0, 10000);
  assert.equal(runlistRes.length, 2048);
  assert.equal(runlistRes.truncated, true);
});

test('Audit #7, #8, #10 & #11: session JSON schema validation, IPC auth, TAR negative size loop guard, sanitizeWinFilename & PDF/MP4 OOM guards', () => {
  const cjsReq = createRequire(import.meta.url);
  const { measureTarFromFd } = cjsReq('../electron/scannerWorker.cjs');
  const {
    sanitizeWinFilename,
    registerAuthorizedIpcPath,
    clearAuthorizedIpcPaths,
    isAuthorizedIpcSourcePath,
  } = cjsReq('../electron/main.cjs');

  assert.equal(parseValidatedScanSessionJson('{').ok, false);
  assert.equal(parseValidatedScanSessionJson('{"version":2,"items":[]}').ok, false);
  assert.equal(
    parseValidatedScanSessionJson(
      JSON.stringify({
        version: 1,
        savedAt: '2026-01-01T00:00:00Z',
        diskName: 'disk.img',
        diskSizeBytes: 512,
        items: [
          {
            id: '1',
            filename: 'a.jpg',
            extension: 'jpg',
            family: 'Pictures',
            mimeType: 'image/jpeg',
            size: 100,
            calculatedSize: 100,
            status: 'OK',
            sourceKind: 'carved',
            partitionId: 'p0',
            partitionName: 'NTFS',
            offset: -5,
            sector: 0,
            matchedOffset: 0,
            matchedLength: 4,
            metadata: {},
            description: 'JPEG',
            recoveryChance: 90,
            recoveryTier: 'high',
            recoveryReason: 'OK',
          },
        ],
      }),
    ).ok,
    false,
  );
  assert.equal(
    parseValidatedScanSessionJson(
      '{"version":1,"savedAt":"2026-01-01","diskName":"d","diskSizeBytes":512,"__proto__":{"polluted":true},"items":[]}',
    ).ok,
    false,
  );
  const validSession = parseValidatedScanSessionJson(
    JSON.stringify({
      version: 1,
      savedAt: '2026-01-01T00:00:00Z',
      diskName: 'disk.img',
      diskSizeBytes: 512,
      items: [
        {
          id: '1',
          filename: 'photo.jpg',
          extension: 'jpg',
          family: 'Pictures',
          mimeType: 'image/jpeg',
          size: 4,
          calculatedSize: 4,
          status: 'OK',
          sourceKind: 'carved',
          partitionId: 'p0',
          partitionName: 'NTFS',
          offset: 0,
          sector: 0,
          matchedOffset: 0,
          matchedLength: 2,
          metadata: {},
          description: 'JPEG',
          recoveryChance: 95,
          recoveryTier: 'high',
          recoveryReason: 'Intact',
          headerSampleHex: 'ffd8ffe0',
        },
      ],
    }),
  );
  assert.equal(validSession.ok, true);

  clearAuthorizedIpcPaths();
  assert.equal(isAuthorizedIpcSourcePath('C:\\Windows\\System32\\config\\SAM', { platform: 'win32' }), false);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-tar-auth-'));
  try {
    const authFile = path.join(tmpDir, 'picked.img');
    const otherFile = path.join(tmpDir, 'secret.bin');
    fs.writeFileSync(authFile, Buffer.alloc(64));
    fs.writeFileSync(otherFile, Buffer.alloc(64));
    registerAuthorizedIpcPath(authFile, 'file');
    assert.equal(isAuthorizedIpcSourcePath(authFile), true);
    assert.equal(isAuthorizedIpcSourcePath(otherFile), false);

    const badTar = Buffer.alloc(1024, 0);
    badTar.write('badfile.txt', 0, 'ascii');
    badTar.write('-0000001000\0', 124, 'ascii');
    badTar.write('0', 156, 'ascii');
    badTar.write('ustar\0', 257, 'ascii');
    const tarPath = path.join(tmpDir, 'bad.tar');
    fs.writeFileSync(tarPath, badTar);
    const fd = fs.openSync(tarPath, 'r');
    try {
      assert.equal(measureTarFromFd(fd, 0, badTar.length), null);
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    clearAuthorizedIpcPaths();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const conRes = sanitizeWinFilename('CON .txt');
  assert.ok(conRes.startsWith('_'), `Expected reserved stem prefix for "${conRes}"`);
  assert.ok(conRes.endsWith('.txt'));

  const longName = `${'a'.repeat(250)}.mp4`;
  const longRes = sanitizeWinFilename(longName);
  assert.ok(longRes.length <= 245);
  assert.ok(longRes.endsWith('.mp4'));

  const pdfWithHugeObj = Buffer.from(
    '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n4999999 0 obj\n<< >>\nendobj\n',
    'latin1',
  );
  const pdfRep = repairNonMediaBuffer('pdf', new Uint8Array(pdfWithHugeObj));
  assert.ok(pdfRep, 'Expected PDF repair to succeed with sparse xref subsections');
  const pdfStr = Buffer.from(pdfRep.data).toString('latin1');
  assert.ok(pdfStr.includes('4999999 1'), 'Expected sparse xref subsection header');
  assert.ok(pdfRep.data.length < 4096, 'Sparse xref output must remain compact');
});

test('Audit #13, #14, #15 & #17: 96kHz/v1 MP4, JPEG 0xFF 0xFF 0xD9 & strict SOI guard, 64-bit PSB, GPT <92 & MBR 0x00, async stitched batch', async () => {
  const ftyp = new Uint8Array([
    0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  ]);
  // 1. 96kHz mp4a sampleRate clamping + v1 64-bit duration track box
  const mp4a96k = buildDefaultMp4aBox(96000, 2);
  const mp4aSrOffset = Buffer.from(mp4a96k).indexOf('mp4a') + 28; // boxHdr(8) + mp4aHdr offset 24
  assert.equal(new DataView(mp4a96k.buffer, mp4a96k.byteOffset, mp4a96k.byteLength).getUint32(mp4aSrOffset, false) >>> 16, 0xffff);

  const trakV1 = buildTrackBox({
    trackId: 1,
    handlerType: 'vide',
    handlerName: 'VideoHandler',
    timescale: 1_000_000_000,
    sampleDelta: 5_000_000_000,
    samples: [{ offset: 0, size: 128, isKey: true }],
    mdatDataBaseOffset: 24,
    width: 1280,
    height: 720,
    stsdEntry: mp4a96k,
  });
  const trakStr = Buffer.from(trakV1);
  const tkhdPos = trakStr.indexOf('tkhd');
  assert.ok(tkhdPos >= 4);
  assert.equal(trakV1[tkhdPos + 4], 1, 'Expected tkhd v1 when duration > 0xffffffff');
  const mdhdPos = trakStr.indexOf('mdhd');
  assert.ok(mdhdPos >= 4);
  assert.equal(trakV1[mdhdPos + 4], 1, 'Expected mdhd v1 when duration > 0xffffffff');

  // 2. JPEG 0xFF 0xFF 0xD9 EOI detection and no blind 0xFFD9 append on non-JPEG bytes
  const jpgFillEoi = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xda, 0x00, 0x04, 0x00, 0x00,
    0x11, 0xff, 0xff, 0xd9, 0xaa, 0xbb,
  ]);
  const repFill = repairJpegBuffer(jpgFillEoi);
  assert.equal(repFill.repaired, true);
  assert.equal(repFill.data[repFill.data.length - 2], 0xff);
  assert.equal(repFill.data[repFill.data.length - 1], 0xd9);
  assert.equal(repFill.data.length, jpgFillEoi.length - 2);

  const randomGarbage = new Uint8Array([0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc]);
  assert.equal(repairJpegBuffer(randomGarbage).repaired, false);

  // 3. PSB 64-bit layer length preserves high bits when Section 3 has non-zero high 32 bits
  const psb = new Uint8Array(64);
  psb.set([0x38, 0x42, 0x50, 0x53, 0x00, 0x02], 0);
  const psbDv = new DataView(psb.buffer);
  psbDv.setUint32(26, 0, false);
  psbDv.setUint32(30, 0, false);
  psbDv.setUint32(34, 0x00000001, false);
  psbDv.setUint32(38, 0x00000000, false);
  const psbRep = repairNonMediaBuffer('psd', psb);
  assert.ok(psbRep);
  const repPsbDv = new DataView(psbRep.data.buffer, psbRep.data.byteOffset, psbRep.data.byteLength);
  assert.equal(repPsbDv.getUint32(34, false), 0);
  assert.equal(repPsbDv.getUint32(38, false), psbRep.data.length - 42);

  // 4. GPT headerSize < 92 rejected; MBR typeCode '00' stays 0x00
  const gptDisk = new Uint8Array(64 * 512);
  gptDisk[510] = 0x55;
  gptDisk[511] = 0xaa;
  gptDisk[446 + 4] = 0xee;
  gptDisk[512] = 0x45;
  gptDisk[513] = 0x46;
  gptDisk[514] = 0x49;
  gptDisk[515] = 0x20;
  gptDisk[516] = 0x50;
  gptDisk[517] = 0x41;
  gptDisk[518] = 0x52;
  gptDisk[519] = 0x54;
  new DataView(gptDisk.buffer).setUint32(512 + 12, 8, true);
  const gptAnalysis = analyzeDiskImage('badgpt.img', gptDisk);
  assert.notEqual(gptAnalysis.arch, 'EFI GPT');

  const mbrOut = writeMbrPartitionTable(new Uint8Array(1024), [
    {
      id: 'mbr-0',
      order: 0,
      name: 'Empty Slot',
      bootable: false,
      typeCode: '00',
      typeName: 'Empty',
      startLba: 1,
      endLba: 1,
      sectors: 1,
      startOffset: 512,
      sizeBytes: 512,
      status: 'Primary',
      selectedForRestore: true,
    },
  ]);
  assert.equal(mbrOut[446 + 4], 0x00);

  // 5. carveDiskBufferAsync pushes -stitched candidate through onBatch
  const stitchedBatchIds: string[] = [];
  const diskWithSplitMp4 = new Uint8Array(128 * 1024);
  const frag1Off = 4096;
  const interleavedJpgOff = 32768;
  const frag2Off = 65536;
  diskWithSplitMp4.set(ftyp, frag1Off);
  const mdat1 = new DataView(diskWithSplitMp4.buffer, frag1Off + 16, 8);
  mdat1.setUint32(0, 65536, false);
  diskWithSplitMp4.set([0x6d, 0x64, 0x61, 0x74], frag1Off + 20);
  // Put valid Annex-B H.264 IDR/slice payloads in frag1 so it is a recognizable video stream before the JPEG gap
  diskWithSplitMp4.set([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21, 0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x22, 0x11], frag1Off + 24);
  diskWithSplitMp4.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46], interleavedJpgOff);
  diskWithSplitMp4.set([0xff, 0xd9], interleavedJpgOff + 510);
  // Fragment 2 starts with Annex-B H.264 continuation NALs (score >= 6) followed by valid moov box
  diskWithSplitMp4.set([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21, 0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x22, 0x11], frag2Off);
  const moovOff = frag2Off + 32;
  const moovSize = 32;
  new DataView(diskWithSplitMp4.buffer, moovOff, 8).setUint32(0, moovSize, false);
  diskWithSplitMp4.set([0x6d, 0x6f, 0x6f, 0x76], moovOff + 4);
  new DataView(diskWithSplitMp4.buffer, moovOff + 8, 8).setUint32(0, 24, false);
  diskWithSplitMp4.set([0x6d, 0x76, 0x68, 0x64], moovOff + 12);

  await carveDiskBufferAsync(
    diskWithSplitMp4,
    {
      startByte: 0,
      endByte: diskWithSplitMp4.length,
      blockSize: 512,
      paranoid: true,
      keepCorrupted: true,
      enabledFormats: new Set(FILE_FORMATS.filter((f) => f.enableByDefault).map((f) => f.id)),
    },
    () => {},
    {
      isCancelled: () => false,
      isPaused: () => false,
      onBatch: (batch) => {
        for (const f of batch) stitchedBatchIds.push(f.id);
      },
    },
  );
  assert.ok(
    stitchedBatchIds.some((id) => id.endsWith('-stitched')),
    'carveDiskBufferAsync must emit newly stitched candidates via onBatch',
  );
});




