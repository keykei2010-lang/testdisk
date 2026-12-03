import {
  ExplorerFileItem,
  FileSourceRef,
  RecoveryLikelihoodTier,
  SavedScanSession,
  SerializedScanSessionItem,
} from './explorerTypes';
import { FileFamily, IdentifyMetadata } from './signatures';

const VALID_FAMILIES = new Set<FileFamily>([
  'Pictures',
  'Videos',
  'Documents',
  'Audio',
  'Archives',
  'Others',
]);

const VALID_STATUSES = new Set<ExplorerFileItem['status']>([
  'OK',
  'OK_TRUNCATED',
  'HEADER_ONLY',
  'UNKNOWN',
]);

const VALID_SOURCE_KINDS = new Set<ExplorerFileItem['sourceKind']>([
  'carved',
  'ntfs-mft',
  'fidentify',
  'recycle-bin',
  'folder',
]);

const VALID_SCAN_PHASES = new Set<'quick' | 'deep' | 'vss' | 'usn'>([
  'quick',
  'deep',
  'vss',
  'usn',
]);

const VALID_TIERS = new Set<RecoveryLikelihoodTier>(['high', 'medium', 'low']);

const VALID_SOURCE_REF_KINDS = new Set<FileSourceRef['kind']>([
  'memory',
  'native-device',
  'native-runs',
  'native-file',
  'native-tsk',
  'browser-file',
]);

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SESSION_ITEMS = 2_000_000;
const MAX_HEADER_SAMPLE_HEX_LEN = 4 * 1024 * 1024; // 2 MiB binary max

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const keys = Object.getOwnPropertyNames(val);
  for (const k of keys) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) return false;
  }
  return true;
}

function isFiniteNonNeg(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

function isSafeString(val: unknown, maxLen = 4096): val is string {
  return typeof val === 'string' && val.length <= maxLen && !val.includes('\0');
}

function isNonEmptySafeString(val: unknown, maxLen = 4096): val is string {
  return isSafeString(val, maxLen) && val.trim().length > 0;
}

function validateSourceRef(raw: unknown): Omit<FileSourceRef, 'browserFile'> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) return undefined;
  if (typeof raw.kind !== 'string' || !VALID_SOURCE_REF_KINDS.has(raw.kind as FileSourceRef['kind'])) {
    throw new Error('Invalid sourceRef.kind');
  }
  if (!isFiniteNonNeg(raw.offset) || !isFiniteNonNeg(raw.size)) {
    throw new Error('Invalid sourceRef bounds');
  }
  if (raw.devicePath !== undefined && !isNonEmptySafeString(raw.devicePath, 1024)) {
    throw new Error('Invalid sourceRef.devicePath');
  }
  let runs: { offset: number; length: number }[] | undefined;
  if (raw.runs !== undefined) {
    if (!Array.isArray(raw.runs) || raw.runs.length > 65536) {
      throw new Error('Invalid sourceRef.runs');
    }
    runs = raw.runs.map((r) => {
      if (
        !isPlainRecord(r) ||
        typeof r.offset !== 'number' ||
        !Number.isFinite(r.offset) ||
        r.offset < -1 ||
        !isFiniteNonNeg(r.length) ||
        r.length === 0
      ) {
        throw new Error('Invalid extent run');
      }
      return { offset: r.offset, length: r.length };
    });
  }
  let compressedRuns: { lcn: number; clusterCount: number }[] | undefined;
  if (raw.compressedRuns !== undefined) {
    if (!Array.isArray(raw.compressedRuns) || raw.compressedRuns.length > 65536) {
      throw new Error('Invalid sourceRef.compressedRuns');
    }
    compressedRuns = raw.compressedRuns.map((r) => {
      if (
        !isPlainRecord(r) ||
        typeof r.lcn !== 'number' ||
        !Number.isFinite(r.lcn) ||
        r.lcn < -1 ||
        !isFiniteNonNeg(r.clusterCount) ||
        r.clusterCount === 0
      ) {
        throw new Error('Invalid compressed run');
      }
      return { lcn: r.lcn, clusterCount: r.clusterCount };
    });
  }
  if (raw.compressionUnitClusters !== undefined && !isFiniteNonNeg(raw.compressionUnitClusters)) {
    throw new Error('Invalid compressionUnitClusters');
  }
  if (raw.volStart !== undefined && !isFiniteNonNeg(raw.volStart)) {
    throw new Error('Invalid volStart');
  }
  if (raw.clusterBytes !== undefined && !isFiniteNonNeg(raw.clusterBytes)) {
    throw new Error('Invalid clusterBytes');
  }
  if (raw.tskInode !== undefined && !isSafeString(raw.tskInode, 128)) {
    throw new Error('Invalid tskInode');
  }
  if (raw.tskOffset !== undefined && !isFiniteNonNeg(raw.tskOffset)) {
    throw new Error('Invalid tskOffset');
  }
  if (raw.sectorSize !== undefined && !isFiniteNonNeg(raw.sectorSize)) {
    throw new Error('Invalid sectorSize');
  }
  return {
    kind: raw.kind as FileSourceRef['kind'],
    devicePath: raw.devicePath as string | undefined,
    offset: raw.offset,
    size: raw.size,
    runs,
    compressedRuns,
    compressionUnitClusters: raw.compressionUnitClusters as number | undefined,
    volStart: raw.volStart as number | undefined,
    clusterBytes: raw.clusterBytes as number | undefined,
    tskInode: raw.tskInode as string | undefined,
    tskOffset: raw.tskOffset as number | undefined,
    sectorSize: raw.sectorSize as number | undefined,
  };
}

function validateMetadata(raw: unknown): IdentifyMetadata {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid metadata object');
  }
  const clean: IdentifyMetadata = {};
  if (raw.width !== undefined && isFiniteNonNeg(raw.width)) clean.width = raw.width;
  if (raw.height !== undefined && isFiniteNonNeg(raw.height)) clean.height = raw.height;
  if (raw.details !== undefined && isSafeString(raw.details, 2048)) clean.details = raw.details;
  if (raw.subExtension !== undefined && isSafeString(raw.subExtension, 64)) clean.subExtension = raw.subExtension;
  if (raw.camera !== undefined && isSafeString(raw.camera, 256)) clean.camera = raw.camera;
  if (raw.takenAtMs !== undefined && isFiniteNonNeg(raw.takenAtMs)) clean.takenAtMs = raw.takenAtMs;
  if (isPlainRecord(raw.jpegValid)) {
    const jv = raw.jpegValid;
    if (
      typeof jv.hasDqt === 'boolean' &&
      typeof jv.hasDht === 'boolean' &&
      typeof jv.hasSof === 'boolean' &&
      typeof jv.hasExif === 'boolean' &&
      typeof jv.hasEoi === 'boolean'
    ) {
      clean.jpegValid = {
        hasDqt: jv.hasDqt,
        hasDht: jv.hasDht,
        hasSof: jv.hasSof,
        hasExif: jv.hasExif,
        hasEoi: jv.hasEoi,
      };
    }
  }
  return clean;
}

export function parseValidatedScanSessionJson(
  rawText: string,
): { ok: true; session: SavedScanSession } | { ok: false; error: string } {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return { ok: false, error: 'Empty scan session file.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'Could not parse scan session JSON file.' };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, error: 'Invalid scan session file format.' };
  }
  if (parsed.version !== 1 || !Array.isArray(parsed.items)) {
    return { ok: false, error: 'Unsupported scan session version or missing items list.' };
  }
  if (!isNonEmptySafeString(parsed.diskName, 512) || !isSafeString(parsed.savedAt, 128)) {
    return { ok: false, error: 'Scan session header metadata is missing or invalid.' };
  }
  if (!isFiniteNonNeg(parsed.diskSizeBytes)) {
    return { ok: false, error: 'Scan session diskSizeBytes is invalid.' };
  }
  if (parsed.devicePath !== undefined && !isNonEmptySafeString(parsed.devicePath, 1024)) {
    return { ok: false, error: 'Scan session devicePath is invalid.' };
  }
  if (parsed.items.length > MAX_SESSION_ITEMS) {
    return { ok: false, error: 'Scan session exceeds maximum supported item count.' };
  }
  if (parsed.warnings !== undefined) {
    if (!Array.isArray(parsed.warnings) || !parsed.warnings.every((w) => isSafeString(w, 2048))) {
      return { ok: false, error: 'Scan session warnings array is invalid.' };
    }
  }

  const validatedItems: SerializedScanSessionItem[] = [];
  try {
    for (let i = 0; i < parsed.items.length; i++) {
      const raw = parsed.items[i];
      if (!isPlainRecord(raw)) {
        return { ok: false, error: `Invalid item entry at index ${i}.` };
      }
      if (
        !isNonEmptySafeString(raw.id, 512) ||
        !isNonEmptySafeString(raw.filename, 1024) ||
        !isSafeString(raw.extension, 64) ||
        !isNonEmptySafeString(raw.mimeType, 256) ||
        !isNonEmptySafeString(raw.partitionId, 256) ||
        !isNonEmptySafeString(raw.partitionName, 512) ||
        !isSafeString(raw.description, 512) ||
        !isSafeString(raw.recoveryReason, 1024)
      ) {
        return { ok: false, error: `Missing or invalid text fields on session item #${i + 1}.` };
      }
      if (typeof raw.family !== 'string' || !VALID_FAMILIES.has(raw.family as FileFamily)) {
        return { ok: false, error: `Invalid file family on session item #${i + 1}.` };
      }
      if (typeof raw.status !== 'string' || !VALID_STATUSES.has(raw.status as ExplorerFileItem['status'])) {
        return { ok: false, error: `Invalid status on session item #${i + 1}.` };
      }
      if (
        typeof raw.sourceKind !== 'string' ||
        !VALID_SOURCE_KINDS.has(raw.sourceKind as ExplorerFileItem['sourceKind'])
      ) {
        return { ok: false, error: `Invalid sourceKind on session item #${i + 1}.` };
      }
      if (
        raw.scanPhase !== undefined &&
        (typeof raw.scanPhase !== 'string' || !VALID_SCAN_PHASES.has(raw.scanPhase as 'quick' | 'deep' | 'vss' | 'usn'))
      ) {
        return { ok: false, error: `Invalid scanPhase on session item #${i + 1}.` };
      }
      if (
        typeof raw.recoveryTier !== 'string' ||
        !VALID_TIERS.has(raw.recoveryTier as RecoveryLikelihoodTier)
      ) {
        return { ok: false, error: `Invalid recoveryTier on session item #${i + 1}.` };
      }
      if (
        !isFiniteNonNeg(raw.size) ||
        (raw.calculatedSize !== null && !isFiniteNonNeg(raw.calculatedSize)) ||
        !isFiniteNonNeg(raw.offset) ||
        !isFiniteNonNeg(raw.sector) ||
        !isFiniteNonNeg(raw.matchedOffset) ||
        !isFiniteNonNeg(raw.matchedLength) ||
        typeof raw.recoveryChance !== 'number' ||
        !Number.isFinite(raw.recoveryChance) ||
        raw.recoveryChance < 0 ||
        raw.recoveryChance > 100
      ) {
        return { ok: false, error: `Invalid numeric fields on session item #${i + 1}.` };
      }
      if (raw.originalPath !== undefined && !isSafeString(raw.originalPath, 4096)) {
        return { ok: false, error: `Invalid originalPath on session item #${i + 1}.` };
      }
      if (raw.contentFingerprint !== undefined && !isSafeString(raw.contentFingerprint, 256)) {
        return { ok: false, error: `Invalid contentFingerprint on session item #${i + 1}.` };
      }
      if (raw.headerSampleHex !== undefined) {
        if (
          typeof raw.headerSampleHex !== 'string' ||
          raw.headerSampleHex.length > MAX_HEADER_SAMPLE_HEX_LEN ||
          raw.headerSampleHex.length % 2 !== 0 ||
          !/^[0-9a-fA-F]*$/.test(raw.headerSampleHex)
        ) {
          return { ok: false, error: `Invalid headerSampleHex encoding on session item #${i + 1}.` };
        }
      }

      const metadata = raw.metadata === undefined ? {} : validateMetadata(raw.metadata);
      const sourceRef = validateSourceRef(raw.sourceRef);

      validatedItems.push({
        id: raw.id,
        filename: raw.filename,
        extension: raw.extension,
        family: raw.family as FileFamily,
        mimeType: raw.mimeType,
        size: raw.size,
        calculatedSize: raw.calculatedSize as number | null,
        status: raw.status as ExplorerFileItem['status'],
        sourceKind: raw.sourceKind as ExplorerFileItem['sourceKind'],
        isDeleted: typeof raw.isDeleted === 'boolean' ? raw.isDeleted : undefined,
        scanPhase: raw.scanPhase as 'quick' | 'deep' | 'vss' | 'usn' | undefined,
        partitionId: raw.partitionId,
        partitionName: raw.partitionName,
        originalPath: raw.originalPath as string | undefined,
        offset: raw.offset,
        sector: raw.sector,
        matchedOffset: raw.matchedOffset,
        matchedLength: raw.matchedLength,
        metadata,
        description: raw.description,
        sourceRef,
        modifiedAt: isFiniteNonNeg(raw.modifiedAt) ? raw.modifiedAt : undefined,
        sizeEstimated: typeof raw.sizeEstimated === 'boolean' ? raw.sizeEstimated : undefined,
        ntfsCompressed: typeof raw.ntfsCompressed === 'boolean' ? raw.ntfsCompressed : undefined,
        ntfsEncrypted: typeof raw.ntfsEncrypted === 'boolean' ? raw.ntfsEncrypted : undefined,
        recoveryChance: raw.recoveryChance,
        recoveryTier: raw.recoveryTier as RecoveryLikelihoodTier,
        recoveryReason: raw.recoveryReason,
        contentFingerprint: raw.contentFingerprint as string | undefined,
        discoveryCrc32: isFiniteNonNeg(raw.discoveryCrc32) ? raw.discoveryCrc32 : undefined,
        headerSampleHex: raw.headerSampleHex as string | undefined,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Invalid item schema';
    return { ok: false, error: `Invalid scan session item: ${msg}.` };
  }

  return {
    ok: true,
    session: {
      version: 1,
      savedAt: parsed.savedAt,
      diskName: parsed.diskName,
      diskSizeBytes: parsed.diskSizeBytes,
      devicePath: parsed.devicePath as string | undefined,
      resumeOffset: isFiniteNonNeg(parsed.resumeOffset) ? parsed.resumeOffset : undefined,
      incomplete: typeof parsed.incomplete === 'boolean' ? parsed.incomplete : undefined,
      skippedBadSectors: isFiniteNonNeg(parsed.skippedBadSectors) ? parsed.skippedBadSectors : undefined,
      skippedBadBytes: isFiniteNonNeg(parsed.skippedBadBytes) ? parsed.skippedBadBytes : undefined,
      progressPercent: isFiniteNonNeg(parsed.progressPercent) ? parsed.progressPercent : undefined,
      truncatedMemoryCount: isFiniteNonNeg(parsed.truncatedMemoryCount) ? parsed.truncatedMemoryCount : undefined,
      readOnly: typeof parsed.readOnly === 'boolean' ? parsed.readOnly : true,
      warnings: Array.isArray(parsed.warnings) ? (parsed.warnings as string[]) : undefined,
      items: validatedItems,
    },
  };
}
