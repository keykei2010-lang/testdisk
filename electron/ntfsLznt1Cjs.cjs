const { normalizeSectorSize, readAlignedResilientSync } = require('./alignedIoCjs.cjs');

const LZNT1_CHUNK_SIZE = 4096;

/**
 * Decompresses a single NTFS LZNT1 compression unit (composed of <= 4096-byte chunks,
 * each preceded by a 16-bit header where bit 15 = compressed flag and bits 14..12 = 0x3 signature).
 * Returns { ok, buffer, error }.
 */
function decompressNtfsLznt1UnitCjs(srcBuf, expectedOutLen = 65536) {
  if (!Buffer.isBuffer(srcBuf)) {
    srcBuf = Buffer.from(srcBuf || []);
  }
  const targetLen = Math.max(0, Math.floor(Number(expectedOutLen) || 0));
  if (targetLen === 0) return { ok: true, buffer: Buffer.alloc(0) };

  const out = Buffer.alloc(targetLen);
  let inPos = 0;
  let outPos = 0;
  let decodedAnyChunk = false;

  while (inPos + 2 <= srcBuf.length && outPos < targetLen) {
    const hdr = srcBuf.readUInt16LE(inPos);
    inPos += 2;
    if (hdr === 0x0000) {
      // Zero header marks end of compressed payload in this compression unit; rest stays zero-filled
      break;
    }

    const chunkSig = hdr & 0x7000;
    if (chunkSig !== 0x3000) {
      return { ok: false, buffer: out.subarray(0, outPos), error: `Invalid LZNT1 chunk signature 0x${hdr.toString(16)}` };
    }

    const compLen = (hdr & 0x0fff) + 1;
    const isCompressed = (hdr & 0x8000) !== 0;
    if (inPos + compLen > srcBuf.length) {
      return { ok: false, buffer: out.subarray(0, outPos), error: 'Truncated LZNT1 chunk payload' };
    }

    const chunkEnd = inPos + compLen;
    const outChunkStart = outPos;
    const outChunkLimit = Math.min(targetLen, outChunkStart + LZNT1_CHUNK_SIZE);

    if (!isCompressed) {
      const copyLen = Math.min(compLen, outChunkLimit - outPos);
      srcBuf.copy(out, outPos, inPos, inPos + copyLen);
      outPos += copyLen;
      inPos = chunkEnd;
      decodedAnyChunk = true;
      continue;
    }

    let threshold = 16;
    let dispBits = 4;

    while (inPos < chunkEnd && outPos < outChunkLimit) {
      const tag = srcBuf[inPos++];
      for (let bit = 0; bit < 8 && inPos < chunkEnd && outPos < outChunkLimit; bit++) {
        if ((tag & (1 << bit)) === 0) {
          out[outPos++] = srcBuf[inPos++];
        } else {
          if (inPos + 2 > chunkEnd) {
            return { ok: false, buffer: out.subarray(0, outPos), error: 'Truncated LZNT1 copy token' };
          }
          const rel = outPos - outChunkStart;
          while (rel > threshold && dispBits < 12) {
            dispBits++;
            threshold <<= 1;
          }
          const token = srcBuf.readUInt16LE(inPos);
          inPos += 2;
          const lenBits = 16 - dispBits;
          const lenMask = (1 << lenBits) - 1;
          const realDisp = (token >>> lenBits) + 1;
          const copyLen = (token & lenMask) + 3;
          if (realDisp > rel) {
            return {
              ok: false,
              buffer: out.subarray(0, outPos),
              error: `Invalid LZNT1 displacement ${realDisp} > chunk offset ${rel}`,
            };
          }
          for (let k = 0; k < copyLen && outPos < outChunkLimit; k++) {
            out[outPos] = out[outPos - realDisp];
            outPos++;
          }
        }
      }
    }

    // Pad remainder of partial 4 KiB chunk if non-final chunk in CU was short
    inPos = chunkEnd;
    decodedAnyChunk = true;
    if (outPos < outChunkLimit && inPos + 2 <= srcBuf.length && srcBuf.readUInt16LE(inPos) !== 0) {
      outPos = outChunkLimit;
    }
  }

  return {
    ok: decodedAnyChunk || outPos > 0,
    buffer: outPos === targetLen ? out : out,
  };
}

/**
 * Compresses a single uncompressed buffer (up to one compression unit) into NTFS LZNT1 format.
 * Primarily used by unit tests and round-trip verification.
 */
function compressNtfsLznt1UnitCjs(plainBuf) {
  if (!Buffer.isBuffer(plainBuf)) plainBuf = Buffer.from(plainBuf || []);
  const chunks = [];
  for (let off = 0; off < plainBuf.length; off += LZNT1_CHUNK_SIZE) {
    const slice = plainBuf.subarray(off, Math.min(plainBuf.length, off + LZNT1_CHUNK_SIZE));
    const encoded = [];
    let pos = 0;
    let threshold = 16;
    let dispBits = 4;

    while (pos < slice.length) {
      let tag = 0;
      const group = [];
      for (let bit = 0; bit < 8 && pos < slice.length; bit++) {
        while (pos > threshold && dispBits < 12) {
          dispBits++;
          threshold <<= 1;
        }
        const maxLen = Math.min((1 << (16 - dispBits)) - 1 + 3, slice.length - pos);
        const maxDisp = Math.min(pos, 1 << dispBits);
        let bestLen = 0;
        let bestDisp = 0;

        if (maxLen >= 3 && maxDisp >= 1) {
          for (let d = 1; d <= maxDisp; d++) {
            let l = 0;
            while (l < maxLen && slice[pos - d + l] === slice[pos + l]) l++;
            if (l >= 3 && l > bestLen) {
              bestLen = l;
              bestDisp = d;
              if (bestLen === maxLen) break;
            }
          }
        }

        if (bestLen >= 3) {
          tag |= 1 << bit;
          const lenBits = 16 - dispBits;
          const token = (((bestDisp - 1) << lenBits) | ((bestLen - 3) & ((1 << lenBits) - 1))) & 0xffff;
          group.push(token & 0xff, (token >>> 8) & 0xff);
          pos += bestLen;
        } else {
          group.push(slice[pos++]);
        }
      }
      encoded.push(tag, ...group);
    }

    if (encoded.length < slice.length) {
      const hdr = 0xb000 | ((encoded.length - 1) & 0x0fff);
      const outChunk = Buffer.allocUnsafe(2 + encoded.length);
      outChunk.writeUInt16LE(hdr, 0);
      Buffer.from(encoded).copy(outChunk, 2);
      chunks.push(outChunk);
    } else {
      const hdr = 0x3000 | ((slice.length - 1) & 0x0fff);
      const outChunk = Buffer.allocUnsafe(2 + slice.length);
      outChunk.writeUInt16LE(hdr, 0);
      slice.copy(outChunk, 2);
      chunks.push(outChunk);
    }
  }
  return Buffer.concat([...chunks, Buffer.from([0x00, 0x00])]);
}

/**
 * Splits a decoded NTFS runlist into logical Compression Units of `cuClusters` clusters,
 * determines whether each unit is Sparse (zero), Raw (uncompressed), or LZNT1 Compressed,
 * and reads/decompresses up to `maxBytes` into a Buffer (or streams via optional `onChunk`).
 */
function processNtfsCompressedUnitsFromFdSync({
  fd,
  rawRuns = [],
  volStart = 0,
  clusterBytes = 4096,
  compressionUnitClusters = 16,
  fileSize = 0,
  maxBytes = fileSize,
  sectorSize = 512,
  limitBytes = Number.MAX_SAFE_INTEGER,
  onChunk = null,
}) {
  const effSec = normalizeSectorSize(sectorSize || 512);
  const safeClusterBytes = Math.min(1048576, Math.max(512, Math.floor(Number(clusterBytes) || 4096)));
  const cuClusters = Math.min(256, Math.max(1, Math.floor(Number(compressionUnitClusters) || 16)));
  const cuBytes = cuClusters * safeClusterBytes;
  const targetTotal = Math.max(0, Math.min(Number(fileSize) || 0, Number(maxBytes) || 0));
  if (targetTotal === 0) {
    return { ok: true, buffer: Buffer.alloc(0), bytesWritten: 0, decompressedUnits: 0, badSectors: 0 };
  }

  // Flatten runs cleanly into CU-aligned slices without materializing huge arrays
  const outChunks = onChunk ? null : [];
  let bytesWritten = 0;
  let decompressedUnits = 0;
  let badSectors = 0;

  let runIdx = 0;
  let runOffsetClusters = 0;

  const takeUnitSlices = () => {
    const slices = [];
    let needed = cuClusters;
    while (needed > 0 && runIdx < rawRuns.length) {
      const r = rawRuns[runIdx];
      const avail = (r.clusterCount || 0) - runOffsetClusters;
      if (avail <= 0) {
        runIdx++;
        runOffsetClusters = 0;
        continue;
      }
      const take = Math.min(needed, avail);
      slices.push({
        lcn: r.lcn < 0 ? -1 : r.lcn + runOffsetClusters,
        clusterCount: take,
      });
      needed -= take;
      runOffsetClusters += take;
      if (runOffsetClusters >= (r.clusterCount || 0)) {
        runIdx++;
        runOffsetClusters = 0;
      }
    }
    return slices;
  };

  while (bytesWritten < targetTotal && runIdx < rawRuns.length) {
    const slices = takeUnitSlices();
    if (slices.length === 0) break;

    const unitRem = targetTotal - bytesWritten;
    const expectedUnitBytes = Math.min(cuBytes, unitRem);
    const hasSparse = slices.some((s) => s.lcn < 0);
    const hasPhysical = slices.some((s) => s.lcn >= 0);

    // Case 1: Pure sparse CU -> zero-fill
    if (!hasPhysical) {
      const z = Buffer.alloc(expectedUnitBytes);
      if (onChunk) onChunk(z);
      else outChunks.push(z);
      bytesWritten += expectedUnitBytes;
      continue;
    }

    // Read physical clusters inside this CU
    const physicalSlices = slices.filter((s) => s.lcn >= 0);
    const physicalClusters = Math.min(cuClusters, physicalSlices.reduce((s, r) => s + r.clusterCount, 0));
    const isFinalPartial = expectedUnitBytes < cuBytes && physicalClusters * safeClusterBytes < expectedUnitBytes;
    const isCompressedCu = (hasSparse && hasPhysical) || isFinalPartial;

    const physBytesTotal = physicalClusters * safeClusterBytes;
    const rawBuf = Buffer.alloc(physBytesTotal);
    let rawPos = 0;
    for (const ps of physicalSlices) {
      const len = ps.clusterCount * safeClusterBytes;
      const diskOff = volStart + ps.lcn * safeClusterBytes;
      if (diskOff >= 0 && diskOff + len <= limitBytes) {
        try {
          const res = readAlignedResilientSync(fd, rawBuf, rawPos, Math.min(len, physBytesTotal - rawPos), diskOff, effSec);
          badSectors += res.skippedSectors || 0;
        } catch {
          badSectors += Math.ceil(len / effSec);
        }
      }
      rawPos += len;
    }

    if (!isCompressedCu) {
      const plain = rawBuf.subarray(0, expectedUnitBytes);
      const copyOut = onChunk ? plain : Buffer.from(plain);
      if (onChunk) onChunk(copyOut);
      else outChunks.push(copyOut);
      bytesWritten += plain.length;
      continue;
    }

    const dec = decompressNtfsLznt1UnitCjs(rawBuf, expectedUnitBytes);
    if (!dec.ok) {
      return {
        ok: false,
        buffer: outChunks ? Buffer.concat(outChunks) : Buffer.alloc(0),
        bytesWritten,
        decompressedUnits,
        badSectors,
        error: dec.error || 'NTFS LZNT1 decompression failed',
      };
    }
    decompressedUnits++;
    const sliceOut = dec.buffer.subarray(0, expectedUnitBytes);
    if (onChunk) onChunk(sliceOut);
    else outChunks.push(Buffer.from(sliceOut));
    bytesWritten += sliceOut.length;
  }

  return {
    ok: bytesWritten > 0,
    buffer: outChunks ? Buffer.concat(outChunks, bytesWritten) : Buffer.alloc(0),
    bytesWritten,
    decompressedUnits,
    badSectors,
  };
}

/**
 * High-level helper supporting stored `compressedRuns` (`[{ lcn, clusterCount }]` or byte-offset runs)
 * for previewing or exporting NTFS compressed files.
 */
function readOrDecompressNtfsCompressedRunsSync({
  fd,
  runs = [],
  volStart = 0,
  clusterBytes = 4096,
  compressionUnitClusters = 16,
  fileSize = 0,
  maxBytes = fileSize,
  sectorSize = 512,
  limitBytes = Number.MAX_SAFE_INTEGER,
  onChunk = null,
}) {
  // Accept either cluster runs `{ lcn, clusterCount }` or byte runs `{ offset, length }` (with offset=-1 sparse)
  const normalizedRuns = [];
  for (const r of runs) {
    if (r && r.lcn !== undefined && r.clusterCount !== undefined) {
      normalizedRuns.push({ lcn: Number(r.lcn), clusterCount: Number(r.clusterCount) });
    } else if (r && Number(r.length) > 0) {
      const clusters = Math.max(1, Math.round(Number(r.length) / clusterBytes));
      if (Number(r.offset) < 0) {
        normalizedRuns.push({ lcn: -1, clusterCount: clusters });
      } else {
        const rel = Number(r.offset) - volStart;
        const lcn = Math.floor(rel / clusterBytes);
        normalizedRuns.push({ lcn, clusterCount: clusters });
      }
    }
  }
  return processNtfsCompressedUnitsFromFdSync({
    fd,
    rawRuns: normalizedRuns,
    volStart,
    clusterBytes,
    compressionUnitClusters,
    fileSize,
    maxBytes,
    sectorSize,
    limitBytes,
    onChunk,
  });
}

module.exports = {
  LZNT1_CHUNK_SIZE,
  decompressNtfsLznt1UnitCjs,
  compressNtfsLznt1UnitCjs,
  processNtfsCompressedUnitsFromFdSync,
  readOrDecompressNtfsCompressedRunsSync,
};
