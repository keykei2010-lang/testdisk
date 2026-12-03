const { isMainThread, parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const {
  normalizeSectorSize,
  detectSectorSizeSync,
  readAlignedResilientSync,
} = require('./alignedIoCjs.cjs');

const CRC32_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[n] = c >>> 0;
}

function computeCrc32Buf(buf, len) {
  let crc = 0xffffffff;
  const end = Math.min(buf.length, len);
  for (let i = 0; i < end; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Checks SharedArrayBuffer control flags synchronously inside worker loops:
 * 0 = running, 1 = paused (blocks via Atomics.wait in worker threads), 2 = cancelled.
 */
function checkCtrlSync(ctrl) {
  if (!ctrl) return false;
  let state = Atomics.load(ctrl, 0);
  while (state === 1) {
    try {
      Atomics.wait(ctrl, 0, 1, 80);
    } catch {
      return false;
    }
    state = Atomics.load(ctrl, 0);
  }
  return state === 2;
}

function checkOffsetAllocation(absOffset, unallocatedOnly, allocatedBitmaps) {
  if (!unallocatedOnly || !allocatedBitmaps || allocatedBitmaps.length === 0) {
    return { allocated: false, verified: false, nextClusterOffset: 0 };
  }
  for (const bmInfo of allocatedBitmaps) {
    if (absOffset >= bmInfo.volStart && absOffset < bmInfo.volEnd) {
      const clusterBytes = Math.max(512, bmInfo.clusterBytes || 4096);
      const lcn = Math.floor((absOffset - bmInfo.volStart) / clusterBytes);
      const nextClusterOffset = bmInfo.volStart + (lcn + 1) * clusterBytes;
      const bIdx = Math.floor(lcn / 8);
      if (bIdx < bmInfo.bitmap.length) {
        if (bmInfo.sectorValidity) {
          const secIdx = Math.floor(bIdx / 512);
          const vByte = Math.floor(secIdx / 8);
          if (vByte >= bmInfo.sectorValidity.length || (bmInfo.sectorValidity[vByte] & (1 << (secIdx % 8))) === 0) {
            return { allocated: false, verified: false, nextClusterOffset };
          }
        }
        return {
          allocated: (bmInfo.bitmap[bIdx] & (1 << (lcn % 8))) !== 0,
          verified: true,
          nextClusterOffset,
        };
      }
      return { allocated: false, verified: false, nextClusterOffset };
    }
  }
  return { allocated: false, verified: false, nextClusterOffset: 0 };
}

function checkRangeAllocation(absOffset, sizeBytes, unallocatedOnly, allocatedBitmaps) {
  if (!unallocatedOnly || !allocatedBitmaps || allocatedBitmaps.length === 0) {
    return { anyAllocated: false, allVerified: false };
  }
  const len = Math.max(1, Math.min(Number(sizeBytes) || 1, 128 * 1024 * 1024));
  const endOffset = absOffset + len;
  let allVerified = true;
  let pos = absOffset;

  while (pos < endOffset) {
    let stepBytes = 4096;
    let matchedBm = null;
    for (const bmInfo of allocatedBitmaps) {
      if (pos >= bmInfo.volStart && pos < bmInfo.volEnd) {
        matchedBm = bmInfo;
        stepBytes = Math.max(512, bmInfo.clusterBytes || 4096);
        break;
      }
    }
    const check = checkOffsetAllocation(pos, true, allocatedBitmaps);
    if (check.allocated) {
      return { anyAllocated: true, allVerified: false };
    }
    if (!check.verified) {
      allVerified = false;
    }
    if (!matchedBm) {
      allVerified = false;
      pos += 4096;
    } else {
      const clusterIndex = Math.floor((pos - matchedBm.volStart) / stepBytes);
      const nextClusterPos = matchedBm.volStart + (clusterIndex + 1) * stepBytes;
      pos = Math.max(pos + 512, nextClusterPos);
    }
  }
  return { anyAllocated: false, allVerified };
}

function isOffsetInAnyBitmapVolume(absOffset, allocatedBitmaps) {
  if (!allocatedBitmaps || allocatedBitmaps.length === 0) return false;
  for (const bmInfo of allocatedBitmaps) {
    if (absOffset >= bmInfo.volStart && absOffset < bmInfo.volEnd) return true;
  }
  return false;
}

function isRangeInsideAnyBitmapVolume(absOffset, sizeBytes, allocatedBitmaps) {
  if (!allocatedBitmaps || allocatedBitmaps.length === 0) return false;
  const endOffset = absOffset + Math.max(1, Number(sizeBytes) || 1);
  for (const bmInfo of allocatedBitmaps) {
    if (absOffset < bmInfo.volEnd && endOffset > bmInfo.volStart) return true;
  }
  return false;
}

const FIRST_BYTE_MAGIC = new Uint8Array(256);
for (const b of [
  0xff, 0x89, 0x47, 0x42, 0x38, 0x76, 0x44, 0x46, 0x49, 0x4d, 0x1a, 0x52, 0x30,
  0x06, 0x25, 0x50, 0xd0, 0x21, 0x7b, 0x53, 0x66, 0x4f, 0x37, 0x1f, 0xfd, 0x28,
  0x04, 0x67, 0x41, 0x45, 0x4c, 0x0a, 0xd4, 0xa1, 0x03, 0x00, 0x77,
]) {
  FIRST_BYTE_MAGIC[b] = 1;
}

function isSectorAllZero(buf, offset) {
  const end = Math.min(buf.length, offset + 512);
  let i = offset;
  while (i + 4 <= end) {
    if (buf.readUInt32LE(i) !== 0) return false;
    i += 4;
  }
  while (i < end) {
    if (buf[i++] !== 0) return false;
  }
  return true;
}

function safeReadAligned(fd, dstBuf, dstOff, len, pos, sectorSize = 512) {
  try {
    const res = readAlignedResilientSync(fd, dstBuf, dstOff, len, pos, sectorSize);
    return res?.bytesRead || 0;
  } catch {
    return 0;
  }
}

/**
 * Buffered lookahead reader eliminating repeated tiny 2B-512B OS reads during signature measurement.
 * Serves hits inside the active 16 MiB worker chunkBuf with zero copies, and buffers beyond-chunk reads
 * in a reusable 4 MiB aligned cache buffer.
 */
function createStreamCursorReader(
  fd,
  sectorSize = 512,
  totalLimitBytes = Number.MAX_SAFE_INTEGER,
  ctrl = null,
  cacheSize = 4 * 1024 * 1024,
) {
  const effSec = normalizeSectorSize(sectorSize || 512);
  const alignedCacheSize = Math.max(effSec, Math.floor(cacheSize / effSec) * effSec);
  const cacheBuf = Buffer.allocUnsafe(alignedCacheSize);
  let cacheStart = -1;
  let cacheLen = 0;

  let baseBuf = null;
  let baseStart = -1;
  let baseLen = 0;

  const setBaseChunk = (buf, start, len) => {
    baseBuf = buf;
    baseStart = start;
    baseLen = len;
  };

  const getSlice = (absPos, minBytes = 1, preferBytes = 0) => {
    if (absPos < 0 || absPos >= totalLimitBytes) return null;
    if (
      baseBuf &&
      absPos >= baseStart &&
      absPos + minBytes <= baseStart + baseLen
    ) {
      const rel = absPos - baseStart;
      return baseBuf.subarray(rel, baseLen);
    }
    if (
      cacheStart >= 0 &&
      absPos >= cacheStart &&
      absPos + minBytes <= cacheStart + cacheLen
    ) {
      const rel = absPos - cacheStart;
      return cacheBuf.subarray(rel, cacheLen);
    }

    const alignedStart = Math.floor(absPos / effSec) * effSec;
    const availLimit = Math.max(0, totalLimitBytes - alignedStart);
    const wantRaw = preferBytes > 0 ? Math.max(effSec, (absPos - alignedStart) + preferBytes) : alignedCacheSize;
    const toRead = Math.min(alignedCacheSize, Math.max(effSec, Math.ceil(Math.min(availLimit, wantRaw) / effSec) * effSec));
    if (toRead <= 0) return null;
    const n = safeReadAligned(fd, cacheBuf, 0, toRead, alignedStart, effSec);
    if (n <= 0) return null;
    cacheStart = alignedStart;
    cacheLen = n;
    const rel = absPos - cacheStart;
    if (rel < 0 || rel + minBytes > cacheLen) return null;
    return cacheBuf.subarray(rel, cacheLen);
  };

  const readExact = (absPos, dstBuf, len) => {
    let filled = 0;
    while (filled < len && absPos + filled < totalLimitBytes) {
      if (ctrl && (filled & 65535) === 0 && checkCtrlSync(ctrl)) return 0;
      const view = getSlice(absPos + filled, 1);
      if (!view || view.length === 0) break;
      const take = Math.min(len - filled, view.length);
      view.copy(dstBuf, filled, 0, take);
      filled += take;
    }
    return filled;
  };

  const findPattern = (startOffset, maxScanLen, maxEnd, patternBuf) => {
    const limit = Math.min(maxEnd, totalLimitBytes, startOffset + maxScanLen);
    const overlap = Math.max(1, patternBuf.length - 1);
    let pos = startOffset;
    while (pos < limit) {
      if (ctrl && checkCtrlSync(ctrl)) return -1;
      const view = getSlice(pos, patternBuf.length);
      if (!view || view.length < patternBuf.length) break;
      const boundedLen = Math.min(view.length, limit - pos);
      if (boundedLen < patternBuf.length) break;
      const hitIdx = view.subarray(0, boundedLen).indexOf(patternBuf);
      if (hitIdx !== -1) return pos + hitIdx;
      if (pos + boundedLen >= limit) break;
      pos += boundedLen - overlap;
    }
    return -1;
  };

  return {
    setBaseChunk,
    getSlice,
    readExact,
    findPattern,
    getTotalLimit: () => totalLimitBytes,
    getCtrl: () => ctrl,
  };
}

function measureMp4FromFd(fd, startOffset, maxEnd, sectorSize = 512, reader = null) {
  const r = reader || createStreamCursorReader(fd, sectorSize, maxEnd);
  let pos = startOffset;
  let sawMoov = false;
  let sawMdat = false;
  let lastValidEnd = startOffset;
  const fallbackHdr = Buffer.allocUnsafe(16);

  for (let boxes = 0; boxes < 128 && pos + 8 <= maxEnd; boxes++) {
    let view = r.getSlice(pos, 16);
    if (!view) {
      const n = r.readExact(pos, fallbackHdr, Math.min(16, maxEnd - pos));
      if (n < 8) break;
      view = fallbackHdr.subarray(0, n);
    }
    if (view.length < 8) break;
    let boxSize = view.readUInt32BE(0);
    const boxType = view.toString('ascii', 4, 8);
    if (boxSize === 1 && view.length >= 16) {
      const hi = view.readUInt32BE(8);
      const lo = view.readUInt32BE(12);
      boxSize = hi * 4294967296 + lo;
    } else if (boxSize === 0) {
      boxSize = maxEnd - pos;
    }
    if (boxSize < 8 || pos + boxSize > maxEnd) break;
    if (!/^[\x20-\x7e]{4}$/.test(boxType)) break;
    if (boxType === 'moov') sawMoov = true;
    if (boxType === 'mdat') sawMdat = true;
    pos += boxSize;
    lastValidEnd = pos;
  }

  if (!sawMoov && !sawMdat) return null;
  const truncated = sawMdat && !sawMoov;
  return {
    size: lastValidEnd - startOffset,
    truncated,
    sizeEstimated: false,
  };
}

function measureJpgFromFd(fd, startOffset, maxEnd, sectorSize = 512, ctrl = null, reader = null) {
  const r = reader || createStreamCursorReader(fd, sectorSize, maxEnd, ctrl);
  const maxJpg = Math.min(maxEnd, startOffset + 48 * 1024 * 1024);
  const segScratch = Buffer.allocUnsafe(4);
  let pos = startOffset + 2;
  let sawSos = false;

  for (let segs = 0; segs < 256 && pos + 2 <= maxJpg; segs++) {
    if (checkCtrlSync(ctrl)) return null;
    let view = r.getSlice(pos, 4);
    if (!view) {
      const n = r.readExact(pos, segScratch, Math.min(4, maxJpg - pos));
      if (n < 2) break;
      view = segScratch.subarray(0, n);
    }
    if (view[0] !== 0xff) {
      if (sawSos) break;
      return null;
    }
    let mIdx = 1;
    while (mIdx < view.length && view[mIdx] === 0xff) {
      pos++;
      mIdx++;
    }
    if (mIdx >= view.length) break;
    const marker = view[mIdx];
    pos += 2;
    if (marker === 0xd9) return { size: pos - startOffset, truncated: false, sizeEstimated: false };
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (view.length < mIdx + 3) {
      const lenView = r.getSlice(pos, 2);
      if (!lenView || lenView.length < 2) break;
      const segLen = lenView.readUInt16BE(0);
      if (segLen < 2) break;
      pos += segLen;
    } else {
      const segLen = view.readUInt16BE(mIdx + 1);
      if (segLen < 2) break;
      pos += segLen;
    }
    if (marker === 0xda) {
      sawSos = true;
      break;
    }
  }

  if (!sawSos) return null;

  let prevFf = false;
  while (pos < maxJpg) {
    if (checkCtrlSync(ctrl)) return null;
    const view = r.getSlice(pos, 1);
    if (!view || view.length <= 0) break;
    const limit = Math.min(view.length, maxJpg - pos);
    for (let i = 0; i < limit; i++) {
      const b = view[i];
      if (prevFf) {
        if (b === 0xd9) return { size: pos + i + 1 - startOffset, truncated: false, sizeEstimated: false };
        prevFf = b === 0xff;
        continue;
      }
      if (b === 0xff) prevFf = true;
    }
    pos += limit;
  }
  return {
    size: Math.min(maxJpg - startOffset, 2 * 1024 * 1024),
    truncated: true,
    sizeEstimated: true,
  };
}

function measurePngFromFd(fd, startOffset, maxEnd, sectorSize = 512, reader = null) {
  const r = reader || createStreamCursorReader(fd, sectorSize, maxEnd);
  const hdrScratch = Buffer.allocUnsafe(12);
  const maxPng = Math.min(maxEnd, startOffset + 64 * 1024 * 1024);
  let pos = startOffset + 8;
  for (let i = 0; i < 16384 && pos + 12 <= maxPng; i++) {
    let view = r.getSlice(pos, 12);
    if (!view) {
      if (r.readExact(pos, hdrScratch, 12) < 12) break;
      view = hdrScratch;
    }
    const len = view.readUInt32BE(0);
    const type = view.toString('ascii', 4, 8);
    if (i === 0 && (type !== 'IHDR' || len !== 13)) return null;
    if (len > 32 * 1024 * 1024) return null;
    const nextPos = pos + 12 + len;
    if (nextPos > maxPng) return { size: maxPng - startOffset, truncated: true, sizeEstimated: false };
    pos = nextPos;
    if (type === 'IEND') return { size: pos - startOffset, truncated: false, sizeEstimated: false };
  }
  if (pos > startOffset + 8) {
    return { size: Math.min(maxPng - startOffset, pos - startOffset), truncated: true, sizeEstimated: false };
  }
  return null;
}

function measurePdfFromFd(fd, startOffset, maxEnd, sectorSize = 512, ctrl = null, reader = null) {
  const r = reader || createStreamCursorReader(fd, sectorSize, maxEnd, ctrl);
  const eofMarker = Buffer.from('%%EOF', 'ascii');
  const hit = r.findPattern(startOffset, 64 * 1024 * 1024, maxEnd, eofMarker);
  if (hit !== -1) {
    let end = hit + 5;
    const view = r.getSlice(end, 1);
    if (view) {
      const tn = Math.min(4, maxEnd - end, view.length);
      for (let i = 0; i < tn; i++) {
        if (view[i] === 0x0d || view[i] === 0x0a) end++;
        else break;
      }
    }
    return { size: end - startOffset, truncated: false, sizeEstimated: false };
  }
  return {
    size: Math.min(4 * 1024 * 1024, maxEnd - startOffset),
    truncated: true,
    sizeEstimated: true,
  };
}

function measureZipFromFd(fd, startOffset, maxEnd, sectorSize = 512, ctrl = null, reader = null) {
  const r = reader || createStreamCursorReader(fd, sectorSize, maxEnd, ctrl);
  const eocdSig = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const cdSig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  const searchMax = 128 * 1024 * 1024;
  let searchFrom = startOffset + 30;
  let lastValidTotal = -1;

  while (searchFrom < maxEnd && searchFrom - startOffset < searchMax) {
    const hit = r.findPattern(searchFrom, searchMax - (searchFrom - startOffset), maxEnd, eocdSig);
    if (hit === -1 || hit + 22 > maxEnd) break;
    let view = r.getSlice(hit, 22);
    const eocdBuf = Buffer.allocUnsafe(22);
    if (!view || view.length < 22) {
      if (r.readExact(hit, eocdBuf, 22) < 22) break;
      view = eocdBuf;
    }
    const cdSize = view.readUInt32LE(12);
    const cdOffset = view.readUInt32LE(16);
    const commentLen = view.readUInt16LE(20);
    const total = Math.min(maxEnd - startOffset, hit + 22 + commentLen - startOffset);

    // Confirm EOCD points to a valid Central Directory header relative to startOffset (skips nested ZIP EOCDs)
    let matchesOuterCd = false;
    if (cdOffset > 0 && startOffset + cdOffset + 4 <= hit) {
      const cdView = r.getSlice(startOffset + cdOffset, 4);
      if (cdView && cdView.length >= 4 && cdView.subarray(0, 4).equals(cdSig)) {
        matchesOuterCd = true;
      }
    } else if (cdOffset === 0 && cdSize === 0) {
      matchesOuterCd = true;
    }
    lastValidTotal = total;
    if (matchesOuterCd) {
      return { size: total, truncated: false, sizeEstimated: false };
    }
    searchFrom = hit + 4;
  }

  if (lastValidTotal > 0) {
    return { size: lastValidTotal, truncated: false, sizeEstimated: false };
  }
  return {
    size: Math.min(8 * 1024 * 1024, maxEnd - startOffset),
    truncated: true,
    sizeEstimated: true,
  };
}

function measureGifFromFd(fd, startOffset, maxEnd, sectorSize = 512, ctrl = null, reader = null) {
  const r = reader || createStreamCursorReader(fd, sectorSize, maxEnd, ctrl);
  const hdrView = r.getSlice(startOffset, 13);
  if (!hdrView || hdrView.length < 13) return null;
  const ver = hdrView.toString('ascii', 0, 6);
  if (ver !== 'GIF87a' && ver !== 'GIF89a') return null;
  const maxGif = Math.min(maxEnd, startOffset + 25 * 1024 * 1024);
  const trailer = Buffer.from([0x00, 0x3b]);
  const hit = r.findPattern(startOffset + 13, maxGif - (startOffset + 13), maxGif, trailer);
  if (hit !== -1) return { size: hit + 2 - startOffset, truncated: false, sizeEstimated: false };
  return {
    size: Math.min(2 * 1024 * 1024, maxGif - startOffset),
    truncated: true,
    sizeEstimated: true,
  };
}

function measureSqliteFromFd(fd, startOffset, maxEnd, sectorSize = 512, reader = null) {
  const r = reader || createStreamCursorReader(fd, sectorSize, maxEnd);
  const view = r.getSlice(startOffset, 36);
  if (!view || view.length < 36) return null;
  let pageSize = view.readUInt16BE(16);
  if (pageSize === 1) pageSize = 65536;
  const pageCount = view.readUInt32BE(28);
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0 || pageCount === 0) return null;
  const decl = pageSize * pageCount;
  const avail = maxEnd - startOffset;
  return { size: Math.min(decl, avail), truncated: decl > avail, sizeEstimated: false };
}

function detectZipFlavorFromFd(fd, startOffset, maxEnd, sectorSize = 512, reader = null) {
  const probeLen = Math.min(32768, Math.max(0, maxEnd - startOffset));
  if (probeLen < 30) return 'zip';
  const r = reader || createStreamCursorReader(fd, sectorSize, maxEnd);
  const view = r.getSlice(startOffset, Math.min(probeLen, 512));
  let ascii;
  if (view && view.length >= probeLen) {
    ascii = view.toString('latin1', 0, probeLen);
  } else {
    const buf = Buffer.allocUnsafe(probeLen);
    const n = r.readExact(startOffset, buf, probeLen);
    ascii = buf.toString('latin1', 0, n);
  }
  if (ascii.includes('word/')) return 'docx';
  if (ascii.includes('xl/')) return 'xlsx';
  if (ascii.includes('ppt/')) return 'pptx';
  if (ascii.includes('AndroidManifest.xml') || ascii.includes('classes.dex')) return 'apk';
  if (ascii.includes('META-INF/MANIFEST.MF')) return 'jar';
  if (ascii.includes('application/epub+zip') || ascii.includes('OEBPS/')) return 'epub';
  if (ascii.includes('application/vnd.oasis.opendocument.text')) return 'odt';
  if (ascii.includes('application/vnd.oasis.opendocument.spreadsheet')) return 'ods';
  if (ascii.includes('application/vnd.oasis.opendocument.presentation')) return 'odp';
  if (ascii.includes('application/x-krita')) return 'kra';
  if (ascii.includes('image/openraster')) return 'ora';
  if (ascii.includes('doc.kml')) return 'kmz';
  if (ascii.includes('FixedDocumentSequence.fdseq')) return 'xps';
  if (ascii.includes('[Content_Types].xml')) return 'docx';
  return 'zip';
}

function detectOle2FlavorFromFd(fd, startOffset, maxEnd, sectorSize = 512, reader = null) {
  const probeLen = Math.min(65536, Math.max(0, maxEnd - startOffset));
  if (probeLen < 512) return 'doc';
  const r = reader || createStreamCursorReader(fd, sectorSize, maxEnd);
  const view = r.getSlice(startOffset, 512);
  let sliceBuf;
  if (view && view.length >= probeLen) {
    sliceBuf = view.subarray(0, probeLen);
  } else {
    sliceBuf = Buffer.allocUnsafe(probeLen);
    const n = r.readExact(startOffset, sliceBuf, probeLen);
    sliceBuf = sliceBuf.subarray(0, n);
  }
  const text16 = sliceBuf.toString('utf16le');
  if (text16.includes('__substg1.0') || text16.includes('__properties_version1.0')) return 'msg';
  if (text16.includes('WordDocument')) return 'doc';
  if (text16.includes('Workbook') || text16.includes('Book')) return 'xls';
  if (text16.includes('PowerPoint Document') || text16.includes('Current User')) return 'ppt';
  if (text16.includes('Quill')) return 'pub';
  if (text16.includes('SummaryInformation') && sliceBuf.toString('latin1').includes('Windows Installer')) return 'msi';
  return 'doc';
}

function measureRifxFromFd(fd, startOffset, maxEnd, sectorSize = 512, reader = null) {
  const r = reader || createStreamCursorReader(fd, sectorSize, maxEnd);
  const view = r.getSlice(startOffset, 12);
  if (!view || view.length < 12) return null;
  const declared = view.readUInt32BE(4) + 8;
  const avail = maxEnd - startOffset;
  if (declared < 16) return null;
  return {
    size: Math.min(declared, avail, 128 * 1024 * 1024),
    truncated: declared > avail,
    sizeEstimated: false,
  };
}

function measurePsdFromFd(fd, startOffset, maxEnd, sectorSize = 512, reader = null) {
  const r = reader || createStreamCursorReader(fd, sectorSize, maxEnd);
  const hdr = r.getSlice(startOffset, 30);
  if (!hdr || hdr.length < 30) return null;
  const ver = hdr.readUInt16BE(4);
  if (ver !== 1 && ver !== 2) return null;
  const ext = ver === 2 ? 'psb' : 'psd';
  let pos = 26;
  const lenScratch = Buffer.allocUnsafe(8);
  for (let sec = 0; sec < 3; sec++) {
    const is8 = ver === 2 && sec === 2;
    const need = is8 ? 8 : 4;
    if (startOffset + pos + need > maxEnd) {
      return { ext, size: maxEnd - startOffset, truncated: true, sizeEstimated: true };
    }
    let lenView = r.getSlice(startOffset + pos, need);
    if (!lenView || lenView.length < need) {
      if (r.readExact(startOffset + pos, lenScratch, need) < need) {
        return { ext, size: pos, truncated: true, sizeEstimated: true };
      }
      lenView = lenScratch;
    }
    const secLen = is8
      ? lenView.readUInt32BE(0) * 4294967296 + lenView.readUInt32BE(4)
      : lenView.readUInt32BE(0);
    pos += need + secLen;
    if (startOffset + pos > maxEnd) {
      return { ext, size: maxEnd - startOffset, truncated: true, sizeEstimated: true };
    }
  }
  const chans = hdr.readUInt16BE(12);
  const h = hdr.readUInt32BE(14);
  const w = hdr.readUInt32BE(18);
  const depth = hdr.readUInt16BE(22);
  const estImageData = Math.min(64 * 1024 * 1024, Math.max(4096, Math.floor((w * h * chans * Math.max(1, depth / 8)) / 3)));
  const total = Math.min(maxEnd - startOffset, pos + 2 + estImageData);
  return { ext, size: total, truncated: true, sizeEstimated: true };
}

function measureTarFromFd(fd, startOffset, maxEnd, sectorSize = 512, reader = null) {
  const r = reader || createStreamCursorReader(fd, sectorSize, maxEnd);
  const avail = Math.min(maxEnd - startOffset, 64 * 1024 * 1024);
  const hdrScratch = Buffer.allocUnsafe(512);
  let pos = 0;
  let zeroBlocks = 0;
  while (pos + 512 <= avail) {
    let view = r.getSlice(startOffset + pos, 512);
    if (!view || view.length < 512) {
      if (r.readExact(startOffset + pos, hdrScratch, 512) < 512) break;
      view = hdrScratch;
    }
    if (isSectorAllZero(view, 0)) {
      zeroBlocks++;
      pos += 512;
      if (zeroBlocks >= 2) return { size: pos, truncated: false, sizeEstimated: false };
      continue;
    }
    zeroBlocks = 0;
    const magic = view.toString('ascii', 257, 262);
    if (magic !== 'ustar') {
      return pos >= 512 ? { size: pos, truncated: true, sizeEstimated: true } : null;
    }
    const sizeOct = view.toString('ascii', 124, 136).replace(/\0.*$/, '').trim();
    if (sizeOct !== '' && !/^[0-7]+$/.test(sizeOct)) {
      return pos >= 512 ? { size: pos, truncated: true, sizeEstimated: true } : null;
    }
    const entryBytes = sizeOct ? parseInt(sizeOct, 8) : 0;
    if (!Number.isFinite(entryBytes) || entryBytes < 0) {
      return pos >= 512 ? { size: pos, truncated: true, sizeEstimated: true } : null;
    }
    const dataBlocks = Math.ceil(entryBytes / 512) * 512;
    pos += 512 + dataBlocks;
  }
  return pos >= 512 ? { size: Math.min(avail, pos), truncated: true, sizeEstimated: true } : null;
}

function measurePstFromFd(fd, startOffset, maxEnd, sectorSize = 512, reader = null) {
  const r = reader || createStreamCursorReader(fd, sectorSize, maxEnd);
  const avail = maxEnd - startOffset;
  const view = r.getSlice(startOffset, 200);
  const hdr = view && view.length >= 192 ? view : (() => {
    const scratch = Buffer.allocUnsafe(200);
    const n = r.readExact(startOffset, scratch, Math.min(200, avail));
    return scratch.subarray(0, n);
  })();
  if (hdr.length >= 192 && hdr.toString('ascii', 0, 4) === '!BDN') {
    const wVer = hdr.readUInt16LE(10);
    let eofSize = 0;
    if (wVer >= 23 && hdr.length >= 192) {
      eofSize = Number(hdr.readBigUInt64LE(0xb8));
    } else if (wVer > 0 && wVer < 23 && hdr.length >= 176) {
      eofSize = hdr.readUInt32LE(0xa8);
    }
    if (Number.isFinite(eofSize) && eofSize >= 512 && eofSize <= 32 * 1024 * 1024 * 1024) {
      return {
        size: Math.min(eofSize, avail),
        truncated: eofSize > avail,
        sizeEstimated: false,
      };
    }
  }
  return {
    size: Math.min(64 * 1024 * 1024, avail),
    truncated: true,
    sizeEstimated: true,
  };
}

function detectTiffRawFlavor(buf, offset, availLen) {
  if (availLen < 16) return 'tif';
  const le = buf[offset] === 0x49 && buf[offset + 1] === 0x49;
  const ver = le ? buf.readUInt16LE(offset + 2) : buf.readUInt16BE(offset + 2);
  if (ver === 0x4f52 || ver === 0x5352) return 'orf';
  if (ver === 0x0055) return 'rw2';
  if (ver !== 42) return null;

  if (le && buf[offset + 8] === 0x43 && buf[offset + 9] === 0x52 && buf[offset + 10] === 0x02) {
    return 'cr2';
  }

  const ifdOff = le ? buf.readUInt32LE(offset + 4) : buf.readUInt32BE(offset + 4);
  if (ifdOff >= 8 && ifdOff + 2 <= availLen) {
    const count = le ? buf.readUInt16LE(offset + ifdOff) : buf.readUInt16BE(offset + ifdOff);
    const maxEntries = Math.min(64, count);
    let make = '';
    for (let i = 0; i < maxEntries; i++) {
      const eOff = offset + ifdOff + 2 + i * 12;
      if (eOff + 12 > offset + availLen) break;
      const tag = le ? buf.readUInt16LE(eOff) : buf.readUInt16BE(eOff);
      if (tag === 0xc612) return 'dng';
      if (tag === 0x010f) {
        const valOff = le ? buf.readUInt32LE(eOff + 8) : buf.readUInt32BE(eOff + 8);
        if (valOff > 0 && valOff + 12 <= availLen) {
          const sliceEnd = Math.min(offset + valOff + 16, offset + availLen);
          make = buf.toString('ascii', offset + valOff, sliceEnd).toUpperCase();
        }
      }
    }
    if (make.includes('NIKON')) return 'nef';
    if (make.includes('SONY')) return 'arw';
    if (make.includes('CANON')) return 'cr2';
    if (make.includes('PENTAX')) return 'pef';
  }
  return 'tif';
}

async function scanRange({
  devicePath,
  rangeStart,
  rangeEnd,
  totalLimitBytes,
  step = 512,
  sectorSize: requestedSectorSize,
  workerIndex = 0,
  ctrlBuffer = null,
  unallocatedOnly = false,
  allocatedBitmaps = [],
  emit = () => {},
}) {
  const ctrl = ctrlBuffer ? new Int32Array(ctrlBuffer) : null;
  let fd;
  try {
    fd = fs.openSync(devicePath, 'r');
  } catch (err) {
    const errMsg = err?.message || 'openSync failed';
    emit({ type: 'error', workerIndex, error: errMsg, message: errMsg });
    return {
      entries: [],
      skippedBytes: 0,
      skippedSectors: 0,
      skippedRanges: [],
      unverifiedCoverage: false,
      earlyEof: true,
      bytesScanned: 0,
      expectedBytes: Math.max(0, rangeEnd - rangeStart),
    };
  }

  const sectorSize = requestedSectorSize
    ? normalizeSectorSize(requestedSectorSize)
    : detectSectorSizeSync(fd);
  const scanStep = Math.max(512, Number(step) || 512);
  const cursorStart = Math.max(0, Math.floor(rangeStart / scanStep) * scanStep);
  const expectedBytes = Math.max(0, Math.min(totalLimitBytes, rangeEnd) - cursorStart);
  const maxChunkCap = 16 * 1024 * 1024;
  const chunkSize = Math.min(
    maxChunkCap,
    Math.max(64 * 1024, Math.ceil(Math.max(sectorSize, expectedBytes) / sectorSize) * sectorSize),
  );
  const chunkBuf = Buffer.allocUnsafe(chunkSize);
  const streamReader = createStreamCursorReader(fd, sectorSize, totalLimitBytes, ctrl, 4 * 1024 * 1024);
  let cursor = cursorStart;
  let totalBytesScanned = 0;
  let cancelled = false;
  let readErrorEmitted = false;
  let fileSeq = 1;
  let chunkCounter = 0;
  let unverifiedCoverage = Boolean(unallocatedOnly && (!allocatedBitmaps || allocatedBitmaps.length === 0));
  let totalSkippedSectors = 0;
  let totalSkippedBytes = 0;
  const allSkippedRanges = [];
  const collectedEntries = [];
  let skipPastAbsOffset = 0;

  try {
    while (cursor < rangeEnd) {
      if (checkCtrlSync(ctrl)) {
        cancelled = true;
        break;
      }

      const remaining = rangeEnd - cursor;
      const readStepAlign = Math.max(scanStep, sectorSize);
      const rawWindow = Math.min(chunkSize, remaining);
      const windowLen = rawWindow >= readStepAlign
        ? Math.floor(rawWindow / readStepAlign) * readStepAlign
        : Math.ceil(rawWindow / sectorSize) * sectorSize;
      if (windowLen <= 0 || cursor >= totalLimitBytes) break;

      let readRes;
      try {
        readRes = readAlignedResilientSync(fd, chunkBuf, 0, Math.min(chunkSize, windowLen), cursor, sectorSize);
      } catch (err) {
        const errMsg = err?.message || 'Read failure';
        readErrorEmitted = true;
        emit({ type: 'error', workerIndex, error: errMsg, message: errMsg });
        break;
      }

      if (readRes.skippedSectors > 0) {
        totalSkippedSectors += readRes.skippedSectors;
        totalSkippedBytes += readRes.skippedBytes;
        for (const sr of readRes.skippedRanges) {
          if (allSkippedRanges.length < 256) allSkippedRanges.push(sr);
        }
        emit({
          type: 'bad-sectors',
          workerIndex,
          skippedSectors: readRes.skippedSectors,
          skippedBytes: readRes.skippedBytes,
          skippedRanges: readRes.skippedRanges,
        });
      }

      const n = readRes.bytesRead;
      if (n <= 0) break;

      streamReader.setBaseChunk(chunkBuf, cursor, n);
      let local = 0;
      const batch = [];

      while (local + 16 <= n && cursor + local < rangeEnd) {
        if ((local & 65535) === 0 && checkCtrlSync(ctrl)) {
          cancelled = true;
          break;
        }
        const absOffset = cursor + local;
        if (absOffset < skipPastAbsOffset) {
          const skipBytes = Math.ceil((skipPastAbsOffset - absOffset) / scanStep) * scanStep;
          local += Math.max(scanStep, skipBytes);
          continue;
        }

        const allocCheck = checkOffsetAllocation(absOffset, unallocatedOnly, allocatedBitmaps);
        if (unallocatedOnly) {
          if (!allocCheck.verified && isOffsetInAnyBitmapVolume(absOffset, allocatedBitmaps)) {
            unverifiedCoverage = true;
          }
          if (allocCheck.allocated) {
            const jumpTo = allocCheck.nextClusterOffset > absOffset ? allocCheck.nextClusterOffset : absOffset + scanStep;
            const clusterJump = Math.ceil((jumpTo - absOffset) / scanStep) * scanStep;
            local += Math.max(scanStep, clusterJump);
            continue;
          }
        }

        if (scanStep >= 512 && local + 512 <= n && isSectorAllZero(chunkBuf, local)) {
          local += scanStep;
          continue;
        }

        const b0 = chunkBuf[local];
        const b4 = chunkBuf[local + 4];
        const isFtypAt4 =
          b4 === 0x66 &&
          chunkBuf[local + 5] === 0x74 &&
          chunkBuf[local + 6] === 0x79 &&
          chunkBuf[local + 7] === 0x70;
        const hasUstarAt257 =
          local + 265 <= n && chunkBuf[local + 257] === 0x75 && chunkBuf[local + 258] === 0x73;
        if (FIRST_BYTE_MAGIC[b0] === 0 && !isFtypAt4 && !hasUstarAt257) {
          local += scanStep;
          continue;
        }

        const b1 = chunkBuf[local + 1];
        const b2 = chunkBuf[local + 2];
        const b3 = chunkBuf[local + 3];
        const avail = Math.max(0, totalLimitBytes - absOffset);

        let matchedExt = null;
        let measured = null;

        if (
          b0 === 0xff &&
          b1 === 0xd8 &&
          b2 === 0xff &&
          (b3 === 0xe0 || b3 === 0xe1 || b3 === 0xe2 || b3 === 0xdb || b3 === 0xee || b3 === 0xc0 || b3 === 0xc2)
        ) {
          matchedExt = 'jpg';
          measured = measureJpgFromFd(fd, absOffset, totalLimitBytes, sectorSize, ctrl, streamReader);
        } else if (b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47 && b4 === 0x0d) {
          matchedExt = 'png';
          measured = measurePngFromFd(fd, absOffset, totalLimitBytes, sectorSize, streamReader);
        } else if (b0 === 0x47 && b1 === 0x49 && b2 === 0x46 && b3 === 0x38) {
          matchedExt = 'gif';
          measured = measureGifFromFd(fd, absOffset, totalLimitBytes, sectorSize, ctrl, streamReader);
        } else if (b0 === 0x42 && b1 === 0x4d && local + 18 <= n) {
          const bfSize = chunkBuf.readUInt32LE(local + 2);
          const dibSize = chunkBuf.readUInt32LE(local + 14);
          if (
            bfSize > 54 &&
            bfSize < 100 * 1024 * 1024 &&
            (dibSize === 12 || dibSize === 40 || dibSize === 52 || dibSize === 56 || dibSize === 108 || dibSize === 124)
          ) {
            matchedExt = 'bmp';
            measured = { size: Math.min(bfSize, avail), truncated: bfSize > avail, sizeEstimated: false };
          }
        } else if (b0 === 0x38 && b1 === 0x42 && b2 === 0x50 && b3 === 0x53) {
          const pRes = measurePsdFromFd(fd, absOffset, totalLimitBytes, sectorSize, streamReader);
          if (pRes) {
            matchedExt = pRes.ext;
            measured = { size: pRes.size, truncated: pRes.truncated, sizeEstimated: pRes.sizeEstimated };
          }
        } else if (b0 === 0x76 && b1 === 0x2f && b2 === 0x31 && b3 === 0x01) {
          matchedExt = 'exr';
          measured = { size: Math.min(24 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x44 && b1 === 0x44 && b2 === 0x53 && b3 === 0x20) {
          matchedExt = 'dds';
          measured = { size: Math.min(8 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b4 === 0x66 && chunkBuf[local + 5] === 0x74 && chunkBuf[local + 6] === 0x79 && chunkBuf[local + 7] === 0x70) {
          const brand = local + 12 <= n ? chunkBuf.toString('ascii', local + 8, local + 12) : '';
          if (brand === 'crx ') matchedExt = 'cr3';
          else if (brand.toLowerCase().startsWith('qt')) matchedExt = 'mov';
          else if (brand === 'M4A ') matchedExt = 'm4a';
          else if (brand === 'M4B ') matchedExt = 'm4b';
          else if (brand === 'M4V ') matchedExt = 'm4v';
          else if (brand.startsWith('3gp')) matchedExt = '3gp';
          else if (brand.startsWith('3g2')) matchedExt = '3g2';
          else if (brand === 'avif' || brand === 'avis') matchedExt = 'avif';
          else if (brand === 'heic' || brand === 'mif1' || brand === 'heix') matchedExt = 'heic';
          else matchedExt = 'mp4';
          measured = measureMp4FromFd(fd, absOffset, totalLimitBytes, sectorSize, streamReader);
          if (measured && measured.truncated && measured.size > scanStep && ['mp4', 'mov', 'm4v', '3gp'].includes(matchedExt)) {
            const maxScanEnd = Math.min(totalLimitBytes, absOffset + measured.size);
            for (let probe = absOffset + scanStep; probe + 12 <= maxScanEnd; probe += scanStep) {
              if (checkCtrlSync(ctrl)) break;
              const pView = streamReader.getSlice(probe, 12);
              if (!pView || pView.length < 12) break;
              const p0 = pView[0];
              const p1 = pView[1];
              const p2 = pView[2];
              const p3 = pView[3];
              const p4 = pView[4];
              const p5 = pView[5];
              const p6 = pView[6];
              const p7 = pView[7];
              const isForeign =
                (p0 === 0xff && p1 === 0xd8 && p2 === 0xff) ||
                (p0 === 0x89 && p1 === 0x50 && p2 === 0x4e && p3 === 0x47) ||
                (p0 === 0x47 && p1 === 0x49 && p2 === 0x46 && p3 === 0x38) ||
                (p0 === 0x25 && p1 === 0x50 && p2 === 0x44 && p3 === 0x46) ||
                (p0 === 0x50 && p1 === 0x4b && p2 === 0x03 && p3 === 0x04) ||
                (p0 === 0xd0 && p1 === 0xcf && p2 === 0x11 && p3 === 0xe0) ||
                (p4 === 0x66 && p5 === 0x74 && p6 === 0x79 && p7 === 0x70);
              if (isForeign) {
                measured = { size: probe - absOffset, truncated: true, sizeEstimated: false };
                break;
              }
            }
          }
        } else if (
          b0 === 0x46 &&
          b1 === 0x55 &&
          b2 === 0x4a &&
          b3 === 0x49 &&
          local + 16 <= n &&
          chunkBuf.toString('ascii', local, local + 16) === 'FUJIFILMCCD-RAW '
        ) {
          matchedExt = 'raf';
          measured = { size: Math.min(48 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (
          (b0 === 0x49 && b1 === 0x49 && ((b2 === 0x2a && b3 === 0x00) || (b2 === 0x52 && b3 === 0x4f) || (b2 === 0x55 && b3 === 0x00))) ||
          (b0 === 0x4d && b1 === 0x4d && b2 === 0x00 && b3 === 0x2a)
        ) {
          const flavor = detectTiffRawFlavor(chunkBuf, local, Math.min(4096, n - local));
          if (flavor) {
            matchedExt = flavor;
            const defaultSize = flavor === 'tif' ? 16 * 1024 * 1024 : 36 * 1024 * 1024;
            measured = { size: Math.min(defaultSize, avail), truncated: true, sizeEstimated: true };
          }
        } else if (b0 === 0x1a && b1 === 0x45 && b2 === 0xdf && b3 === 0xa3) {
          matchedExt = chunkBuf.toString('latin1', local, Math.min(n, local + 64)).includes('webm') ? 'webm' : 'mkv';
          measured = { size: Math.min(16 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x58) {
          const fourcc = chunkBuf.toString('ascii', local + 8, local + 12);
          if (fourcc === 'Egg!') {
            matchedExt = 'aep';
            measured = measureRifxFromFd(fd, absOffset, totalLimitBytes, sectorSize, streamReader);
          }
        } else if (b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x46) {
          const fourcc = chunkBuf.toString('ascii', local + 8, local + 12);
          if (fourcc === 'WAVE' || fourcc === 'AVI ' || fourcc === 'WEBP' || fourcc === 'ACON' || fourcc.startsWith('CDR')) {
            matchedExt = fourcc === 'WAVE' ? 'wav' : fourcc === 'AVI ' ? 'avi' : fourcc === 'WEBP' ? 'webp' : fourcc === 'ACON' ? 'ani' : 'cdr';
            const riffSize = chunkBuf.readUInt32LE(local + 4) + 8;
            measured = {
              size: Math.min(riffSize, avail),
              truncated: riffSize > avail,
              sizeEstimated: false,
            };
          }
        } else if (b0 === 0x46 && b1 === 0x4f && b2 === 0x52 && b3 === 0x4d && local + 12 <= n) {
          const fc = chunkBuf.toString('ascii', local + 8, local + 12);
          if (fc === 'AIFF' || fc === 'AIFC') {
            matchedExt = 'aiff';
            const sz = chunkBuf.readUInt32BE(local + 4) + 8;
            measured = { size: Math.min(sz, avail), truncated: sz > avail, sizeEstimated: false };
          }
        } else if (b0 === 0x30 && b1 === 0x26 && b2 === 0xb2 && b3 === 0x75) {
          matchedExt = 'wmv';
          measured = { size: Math.min(16 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x46 && b1 === 0x4c && b2 === 0x56 && b3 === 0x01) {
          matchedExt = 'flv';
          measured = { size: Math.min(16 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x06 && b1 === 0x0e && b2 === 0x2b && b3 === 0x34) {
          matchedExt = 'mxf';
          measured = { size: Math.min(32 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x25 && b1 === 0x50 && b2 === 0x44 && b3 === 0x46 && b4 === 0x2d) {
          matchedExt = 'pdf';
          measured = measurePdfFromFd(fd, absOffset, totalLimitBytes, sectorSize, ctrl, streamReader);
        } else if (b0 === 0x50 && b1 === 0x4b && b2 === 0x03 && b3 === 0x04) {
          matchedExt = detectZipFlavorFromFd(fd, absOffset, totalLimitBytes, sectorSize, streamReader);
          measured = measureZipFromFd(fd, absOffset, totalLimitBytes, sectorSize, ctrl, streamReader);
        } else if (b0 === 0xd0 && b1 === 0xcf && b2 === 0x11 && b3 === 0xe0) {
          matchedExt = detectOle2FlavorFromFd(fd, absOffset, totalLimitBytes, sectorSize, streamReader);
          measured = { size: Math.min(4 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x21 && b1 === 0x42 && b2 === 0x44 && b3 === 0x4e && local + 12 <= n) {
          const magic2 = chunkBuf.toString('ascii', local + 8, local + 10);
          if (magic2 === 'SM' || magic2 === 'SO') {
            matchedExt = magic2 === 'SO' ? 'ost' : 'pst';
            measured = measurePstFromFd(fd, absOffset, totalLimitBytes, sectorSize, streamReader);
          }
        } else if (b0 === 0x7b && b1 === 0x5c && b2 === 0x72 && b3 === 0x74 && b4 === 0x66) {
          matchedExt = 'rtf';
          measured = { size: Math.min(2 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x53 && b1 === 0x51 && b2 === 0x4c && b3 === 0x69 && local + 15 <= n && chunkBuf.toString('ascii', local, local + 15) === 'SQLite format 3') {
          matchedExt = 'sqlite';
          measured = measureSqliteFromFd(fd, absOffset, totalLimitBytes, sectorSize, streamReader);
        } else if (b0 === 0x49 && b1 === 0x44 && b2 === 0x33 && local + 10 <= n) {
          const tagSz =
            ((chunkBuf[local + 6] & 0x7f) << 21) |
            ((chunkBuf[local + 7] & 0x7f) << 14) |
            ((chunkBuf[local + 8] & 0x7f) << 7) |
            (chunkBuf[local + 9] & 0x7f);
          if (tagSz > 0) {
            matchedExt = 'mp3';
            measured = { size: Math.min(tagSz + 4 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
          }
        } else if (b0 === 0x66 && b1 === 0x4c && b2 === 0x61 && b3 === 0x43) {
          matchedExt = 'flac';
          measured = { size: Math.min(16 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) {
          matchedExt = chunkBuf.toString('latin1', local, Math.min(n, local + 64)).includes('OpusHead') ? 'opus' : 'ogg';
          measured = { size: Math.min(8 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x4d && b1 === 0x54 && b2 === 0x68 && b3 === 0x64) {
          matchedExt = 'mid';
          measured = { size: Math.min(256 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x52 && b1 === 0x61 && b2 === 0x72 && b3 === 0x21) {
          matchedExt = 'rar';
          measured = { size: Math.min(16 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x37 && b1 === 0x7a && b2 === 0xbc && b3 === 0xaf && b4 === 0x27) {
          matchedExt = '7z';
          measured = { size: Math.min(16 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x1f && b1 === 0x8b && b2 === 0x08) {
          matchedExt = 'gz';
          measured = { size: Math.min(8 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x42 && b1 === 0x5a && b2 === 0x68 && chunkBuf[local + 3] >= 0x31 && chunkBuf[local + 3] <= 0x39) {
          matchedExt = 'bz2';
          measured = { size: Math.min(8 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0xfd && b1 === 0x37 && b2 === 0x7a && b3 === 0x58 && b4 === 0x5a && chunkBuf[local + 5] === 0x00) {
          matchedExt = 'xz';
          measured = { size: Math.min(8 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x28 && b1 === 0xb5 && b2 === 0x2f && b3 === 0xfd) {
          matchedExt = 'zst';
          measured = { size: Math.min(8 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x04 && b1 === 0x22 && b2 === 0x4d && b3 === 0x18) {
          matchedExt = 'lz4';
          measured = { size: Math.min(8 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x4d && b1 === 0x53 && b2 === 0x43 && b3 === 0x46 && local + 12 <= n) {
          const cabLen = chunkBuf.readUInt32LE(local + 8);
          if (cabLen > 32 && cabLen < 256 * 1024 * 1024) {
            matchedExt = 'cab';
            measured = { size: Math.min(cabLen, avail), truncated: cabLen > avail, sizeEstimated: false };
          }
        } else if (local + 265 <= n && chunkBuf[local + 257] === 0x75 && chunkBuf.toString('ascii', local + 257, local + 262) === 'ustar') {
          matchedExt = 'tar';
          measured = measureTarFromFd(fd, absOffset, totalLimitBytes, sectorSize, streamReader);
        } else if (b0 === 0x42 && b1 === 0x4c && b2 === 0x45 && b3 === 0x4e && local + 12 <= n && chunkBuf.toString('ascii', local, local + 7) === 'BLENDER') {
          matchedExt = 'blend';
          measured = { size: Math.min(32 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x67 && b1 === 0x6c && b2 === 0x54 && b3 === 0x46 && local + 12 <= n) {
          const glbLen = chunkBuf.readUInt32LE(local + 8);
          if (glbLen >= 20 && glbLen < 256 * 1024 * 1024) {
            matchedExt = 'glb';
            measured = { size: Math.min(glbLen, avail), truncated: glbLen > avail, sizeEstimated: false };
          }
        } else if (b0 === 0x41 && b1 === 0x43 && b2 === 0x31 && b3 === 0x30 && local + 6 <= n && /^AC10\d\d$/.test(chunkBuf.toString('ascii', local, local + 6))) {
          matchedExt = 'dwg';
          measured = { size: Math.min(16 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x52 && b1 === 0x50 && b2 === 0x41 && b3 === 0x2d && local + 8 <= n) {
          const hdrStr = chunkBuf.toString('ascii', local, local + 7);
          if (hdrStr === 'RPA-3.0' || hdrStr === 'RPA-2.0') {
            matchedExt = 'rpa';
            measured = { size: Math.min(64 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
          }
        } else if (b0 === 0x52 && b1 === 0x45 && b2 === 0x4e && b3 === 0x50 && local + 10 <= n && chunkBuf.toString('ascii', local, local + 10) === 'RENPY RPC2') {
          matchedExt = 'rpyc';
          measured = { size: Math.min(512 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x45 && b1 === 0x6c && b2 === 0x66 && b3 === 0x46 && local + 8 <= n && chunkBuf.toString('ascii', local, local + 8) === 'ElfFile\0') {
          matchedExt = 'evtx';
          measured = { size: Math.min(20 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x4c && b1 === 0x00 && b2 === 0x00 && b3 === 0x00 && local + 20 <= n && b4 === 0x01 && chunkBuf[local + 5] === 0x14) {
          matchedExt = 'lnk';
          measured = { size: Math.min(16384, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x0a && b1 === 0x0d && b2 === 0x0d && b3 === 0x0a && local + 16 <= n) {
          matchedExt = 'pcapng';
          measured = { size: Math.min(16 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if ((b0 === 0xd4 && b1 === 0xc3 && b2 === 0xb2 && b3 === 0xa1) || (b0 === 0xa1 && b1 === 0xb2 && b2 === 0xc3 && b3 === 0xd4)) {
          matchedExt = 'pcap';
          measured = { size: Math.min(16 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x03 && b1 === 0xd9 && b2 === 0xa2 && b3 === 0x9a) {
          matchedExt = 'kdbx';
          measured = { size: Math.min(4 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x00 && b1 === 0x61 && b2 === 0x73 && b3 === 0x6d && local + 8 <= n) {
          matchedExt = 'wasm';
          measured = { size: Math.min(8 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x4f && b1 === 0x54 && b2 === 0x54 && b3 === 0x4f) {
          matchedExt = 'otf';
          measured = { size: Math.min(2 * 1024 * 1024, avail), truncated: true, sizeEstimated: true };
        } else if (b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && (b3 === 0x46 || b3 === 0x32)) {
          matchedExt = b3 === 0x32 ? 'woff2' : 'woff';
          if (local + 12 <= n) {
            const wLen = chunkBuf.readUInt32BE(local + 8);
            if (wLen >= 44 && wLen <= 64 * 1024 * 1024) {
              measured = { size: Math.min(wLen, avail), truncated: wLen > avail, sizeEstimated: false };
            }
          }
          if (!measured) {
            measured = { size: Math.min(512 * 1024, avail), truncated: true, sizeEstimated: true };
          }
        }

        if (matchedExt && measured && measured.size >= 32) {
          let spanVerified = allocCheck.verified;
          if (unallocatedOnly) {
            const spanAlloc = checkRangeAllocation(absOffset, measured.size, true, allocatedBitmaps);
            if (spanAlloc.anyAllocated) {
              local += scanStep;
              continue;
            }
            if (!spanAlloc.allVerified) {
              if (isRangeInsideAnyBitmapVolume(absOffset, measured.size, allocatedBitmaps)) {
                unverifiedCoverage = true;
              }
              spanVerified = false;
            } else {
              spanVerified = true;
            }
          }
          const pad = String(fileSeq).padStart(5, '0');
          const filename = `${matchedExt.toUpperCase()}_W${workerIndex}_${pad}.${matchedExt}`;
          const headerLen = Math.min(65536, measured.size);
          let hdrSample;
          let hRead = 0;
          if (local + headerLen <= n) {
            hdrSample = Buffer.from(chunkBuf.subarray(local, local + headerLen));
            hRead = headerLen;
          } else {
            hdrSample = Buffer.allocUnsafe(headerLen);
            hRead = streamReader.readExact(absOffset, hdrSample, headerLen);
          }
          const discoveryCrc32 = hRead > 0 ? computeCrc32Buf(hdrSample, hRead) : undefined;
          const isEstimated = Boolean(measured.sizeEstimated);
          const isTruncated = Boolean(measured.truncated || isEstimated);

          const entry = {
            id: `drv-${absOffset}-${matchedExt}`,
            filename,
            originalPath: `${devicePath} @ sector ${Math.floor(absOffset / sectorSize)}`,
            extensionHint: matchedExt,
            size: measured.size,
            calculatedSize: measured.size,
            truncated: isTruncated,
            sizeEstimated: isEstimated,
            modifiedAt: undefined,
            sourceKind: 'carved',
            isDeleted: unallocatedOnly && spanVerified ? true : undefined,
            scanPhase: 'deep',
            offset: absOffset,
            sector: Math.floor(absOffset / sectorSize),
            devicePath,
            discoveryCrc32,
            needsHeaderSample: hRead <= 0 ? true : undefined,
            headerSample: hRead > 0 ? new Uint8Array(hdrSample.buffer, hdrSample.byteOffset, hRead) : new Uint8Array(0),
          };
          batch.push(entry);
          collectedEntries.push(entry);
          fileSeq++;
          // Never skip ahead by an unverified guessed size; otherwise real adjacent/embedded files are missed.
          const alignedSkip = isEstimated
            ? scanStep
            : Math.max(scanStep, Math.ceil(measured.size / scanStep) * scanStep);
          if (!isEstimated) {
            skipPastAbsOffset = Math.max(skipPastAbsOffset, absOffset + alignedSkip);
          }
          local += alignedSkip;
          continue;
        }

        local += scanStep;
      }

      if (batch.length > 0) {
        emit({ type: 'batch', entries: batch });
      }
      const delta = Math.min(n, Math.max(0, rangeEnd - cursor));
      cursor += delta;
      totalBytesScanned += delta;
      emit({
        type: 'progress',
        workerIndex,
        deltaBytes: delta,
        currentOffset: cursor,
        latestName: batch.length > 0 ? batch[batch.length - 1].filename : undefined,
      });

      if (n < Math.min(chunkSize, windowLen) && cursor < rangeEnd) {
        break;
      }

      chunkCounter++;
      if ((chunkCounter & 7) === 0) {
        await new Promise((r) => setImmediate(r));
      }
    }

    const earlyEof = !cancelled && cursor < Math.min(totalLimitBytes, rangeEnd);
    if (earlyEof && !readErrorEmitted) {
      const eofMsg = `Deep scan worker ${workerIndex} ended early at byte ${cursor} of ${Math.min(totalLimitBytes, rangeEnd)} (early EOF or device disconnect).`;
      emit({ type: 'error', workerIndex, error: eofMsg, message: eofMsg });
    }

    emit({
      type: 'done',
      workerIndex,
      skippedSectors: totalSkippedSectors,
      skippedBytes: totalSkippedBytes,
      unverifiedCoverage,
      earlyEof,
      bytesScanned: totalBytesScanned,
      expectedBytes,
    });
    return {
      entries: collectedEntries,
      skippedSectors: totalSkippedSectors,
      skippedBytes: totalSkippedBytes,
      skippedRanges: allSkippedRanges,
      unverifiedCoverage,
      earlyEof,
      bytesScanned: totalBytesScanned,
      expectedBytes,
    };
  } finally {
    fs.closeSync(fd);
  }
}

if (!isMainThread && parentPort && workerData) {
  scanRange({
    ...workerData,
    emit: (msg) => parentPort.postMessage(msg),
  }).catch((err) => {
    const errMsg = err?.message || 'worker error';
    parentPort.postMessage({
      type: 'error',
      workerIndex: workerData?.workerIndex ?? 0,
      error: errMsg,
      message: errMsg,
    });
  });
}

module.exports = {
  scanRange,
  checkOffsetAllocation,
  checkRangeAllocation,
  measureMp4FromFd,
  measureJpgFromFd,
  measurePngFromFd,
  measurePdfFromFd,
  measureZipFromFd,
  measureGifFromFd,
  measureSqliteFromFd,
  measurePsdFromFd,
  measureTarFromFd,
  measurePstFromFd,
  detectTiffRawFlavor,
};
