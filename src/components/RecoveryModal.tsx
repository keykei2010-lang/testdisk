import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Archive, CheckCircle2, Folder, HardDrive, X } from 'lucide-react';
import { computeCrc32, createZipArchive, formatBytes } from '../engine/crc32';
import {
  getDesktopBridge,
  NativeRecoverFailure,
  NativeRecoverRequestItem,
  WindowsVolumeInfo,
} from '../engine/desktopBridge';
import { FileSourceRef } from '../engine/explorerTypes';
import {
  appendFilenameSuffix,
  extractDriveLettersFromDiskLabel,
  isNonMediaRepairableExtension,
  makeUniqueArchivePath,
  repairFileBuffer,
  resolvePreferredExtension,
  sanitizeFsSegment,
} from '../engine/recoveryHealth';

export interface RecoverableItem {
  id: string;
  filename: string;
  extension: string;
  family: string;
  partitionName: string;
  originalPath?: string;
  modifiedAt?: number;
  size: number;
  status: 'OK' | 'OK_TRUNCATED' | 'HEADER_ONLY' | 'UNKNOWN';
  data: Uint8Array;
  sourceRef?: FileSourceRef;
  discoveryCrc32?: number;
  ntfsCompressed?: boolean;
  ntfsEncrypted?: boolean;
  sizeEstimated?: boolean;
}

interface RecoveryModalProps {
  items: RecoverableItem[];
  diskName: string;
  scannedDevicePath?: string | null;
  repairedDiskBytes?: Uint8Array | null;
  onClose: () => void;
}

const MAX_IN_MEMORY_ZIP_BYTES = 512 * 1024 * 1024;
const LAST_DEST_STORAGE_KEY = 'td_last_dest_dir';

function readSavedDestDir(): string | null {
  try {
    const val = window.localStorage.getItem(LAST_DEST_STORAGE_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

function saveLastDestDir(dir: string) {
  try {
    if (dir) window.localStorage.setItem(LAST_DEST_STORAGE_KEY, dir);
  } catch {
    // ignore storage errors
  }
}

function extractDriveLetter(pathStr?: string | null): string | null {
  if (!pathStr) return null;
  const m = pathStr.trim().match(/^([A-Za-z]):/);
  return m ? m[1].toUpperCase() : null;
}



type IterableDirectoryHandle = FileSystemDirectoryHandle & {
  keys?: () => AsyncIterable<string>;
  values?: () => AsyncIterable<{ name?: string }>;
};

async function reserveUniqueBrowserDirFilename(
  dirHandle: FileSystemDirectoryHandle,
  folderKey: string,
  rawName: string,
  dirUsedNames: Map<string, Set<string>>,
): Promise<string> {
  const cleanFile = sanitizeFsSegment(rawName, 'recovered_file');
  let usedNames = dirUsedNames.get(folderKey);
  if (!usedNames) {
    usedNames = new Set<string>();
    const iterHandle = dirHandle as IterableDirectoryHandle;
    try {
      if (typeof iterHandle.keys === 'function') {
        for await (const entryName of iterHandle.keys()) {
          if (entryName) usedNames.add(entryName.toLowerCase());
        }
      } else if (typeof iterHandle.values === 'function') {
        for await (const entry of iterHandle.values()) {
          if (entry?.name) usedNames.add(entry.name.toLowerCase());
        }
      }
    } catch {
      // Fallback to direct handle probe below if iteration is unsupported
    }
    dirUsedNames.set(folderKey, usedNames);
  }

  const entryExists = async (name: string): Promise<boolean> => {
    if (usedNames.has(name.toLowerCase())) return true;
    try {
      await dirHandle.getFileHandle(name, { create: false });
      usedNames.add(name.toLowerCase());
      return true;
    } catch (err) {
      if ((err as { name?: string })?.name === 'TypeMismatchError') {
        usedNames.add(name.toLowerCase());
        return true;
      }
    }
    try {
      await dirHandle.getDirectoryHandle(name, { create: false });
      usedNames.add(name.toLowerCase());
      return true;
    } catch {
      // ignore NotFoundError
    }
    return false;
  };

  if (!(await entryExists(cleanFile))) {
    usedNames.add(cleanFile.toLowerCase());
    return cleanFile;
  }

  const dot = cleanFile.lastIndexOf('.');
  const stem = dot > 0 ? cleanFile.slice(0, dot) : cleanFile;
  const ext = dot > 0 ? cleanFile.slice(dot) : '';
  for (let idx = 2; idx < 10000; idx++) {
    const candidate = `${stem}_${idx}${ext}`;
    if (!(await entryExists(candidate))) {
      usedNames.add(candidate.toLowerCase());
      return candidate;
    }
  }
  const fallback = `${stem}_${Date.now()}${ext}`;
  usedNames.add(fallback.toLowerCase());
  return fallback;
}

export const RecoveryModal: React.FC<RecoveryModalProps> = ({
  items,
  diskName,
  scannedDevicePath,
  repairedDiskBytes,
  onClose,
}) => {
  const desktop = getDesktopBridge();
  const totalBytes = items.reduce((sum, i) => sum + i.size, 0);
  const exceedsZipRamLimit = totalBytes > MAX_IN_MEMORY_ZIP_BYTES;

  const [destinationMode, setDestinationMode] = useState<'folder' | 'zip'>(
    desktop || exceedsZipRamLimit ? 'folder' : 'zip',
  );
  const [volumes, setVolumes] = useState<WindowsVolumeInfo[]>([]);
  const [selectedRootDir, setSelectedRootDir] = useState<string | null>(() => readSavedDestDir());
  const [folderLayout, setFolderLayout] = useState<'type' | 'path'>('type');
  const [enableFileRepair, setEnableFileRepair] = useState<boolean>(true);
  const [referenceVideoName, setReferenceVideoName] = useState<string | null>(null);
  const [referenceVideoBytes, setReferenceVideoBytes] = useState<Uint8Array | null>(null);
  const [keepOriginalOnRepair, setKeepOriginalOnRepair] = useState<boolean>(true);
  const [allowUnverifiedDestination, setAllowUnverifiedDestination] = useState<boolean>(false);
  const [unverifiedPrompt, setUnverifiedPrompt] = useState<boolean>(false);
  const [includeRepairedImg, setIncludeRepairedImg] = useState<boolean>(!!repairedDiskBytes);
  const [saving, setSaving] = useState<boolean>(false);
  const [resultMessage, setResultMessage] = useState<string | null>(null);
  const [reportPath, setReportPath] = useState<string | null>(null);
  const [failures, setFailures] = useState<NativeRecoverFailure[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const sourceDriveLetters = useMemo(() => {
    const letters = new Set<string>();
    const fromScanned = extractDriveLetter(scannedDevicePath);
    if (fromScanned) letters.add(fromScanned);
    for (let i = 0; i < items.length; i++) {
      const dev = items[i]?.sourceRef?.devicePath;
      const dl = extractDriveLetter(dev);
      if (dl) letters.add(dl);
      const origDl = extractDriveLetter(items[i]?.originalPath);
      if (origDl) letters.add(origDl);
    }
    for (const dl of extractDriveLettersFromDiskLabel(diskName)) {
      letters.add(dl);
    }
    return letters;
  }, [scannedDevicePath, items, diskName]);

  const selectedDriveLetter = extractDriveLetter(selectedRootDir);
  const sameDriveWarning =
    destinationMode === 'folder' &&
    selectedDriveLetter !== null &&
    sourceDriveLetters.has(selectedDriveLetter);
  const zipSameDriveRisk =
    !desktop && destinationMode === 'zip' && sourceDriveLetters.size > 0;
  const hasNtfsRawStreams = items.some((i) => i.ntfsCompressed || i.ntfsEncrypted);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving]);

  const didInitDefaultRef = useRef(false);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    desktop
      .listWindowsVolumes()
      .then((list) => {
        if (!active) return;
        setVolumes(list);
        if (list.length > 0 && !didInitDefaultRef.current) {
          didInitDefaultRef.current = true;
          setSelectedRootDir((cur) => {
            if (cur !== null) return cur;
            const safeVol =
              list.find((v) => !sourceDriveLetters.has(v.driveLetter.slice(0, 1).toUpperCase())) ??
              list[0];
            return `${safeVol.rootPath}Recovered_Files`;
          });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [desktop, sourceDriveLetters]);

  const truncatedCount = items.filter((i) => i.status === 'OK_TRUNCATED').length;
  const hasBrokenVideo = items.some(
    (i) =>
      i.status === 'OK_TRUNCATED' &&
      ['mp4', 'mov', 'm4v', '3gp'].includes(i.extension.toLowerCase()),
  );
  const hasBrokenJpeg = items.some(
    (i) =>
      i.status === 'OK_TRUNCATED' && ['jpg', 'jpeg'].includes(i.extension.toLowerCase()),
  );
  const supportsDirectoryPicker =
    !!desktop ||
    (typeof window !== 'undefined' &&
      'showDirectoryPicker' in window &&
      window.self === window.top);

  const resolveOutputFolder = (item: RecoverableItem) => {
    if (folderLayout === 'type') {
      const fam = sanitizeFsSegment(item.family, 'Others');
      const ext = sanitizeFsSegment(item.extension, 'bin');
      return `${fam}/${ext}`;
    }
    if (item.originalPath && item.originalPath.includes('\\')) {
      const segments = item.originalPath
        .replace(/^(FAT32|exFAT|NTFS)\s+/i, '')
        .replace(/^[A-Za-z]:\\/, '')
        .split(/[\\/]/)
        .slice(0, -1)
        .filter((s) => Boolean(s) && s !== '.' && s !== '..')
        .map((s) => sanitizeFsSegment(s));
      if (segments.length > 0) return segments.join('/');
    }
    return sanitizeFsSegment(item.partitionName, 'Partition');
  };

  const handleSave = async () => {
    setErrorMessage(null);
    setResultMessage(null);
    setReportPath(null);
    setFailures([]);
    setSaving(true);

    try {
      const filteredItems = items;

      if (filteredItems.length === 0) {
        setErrorMessage('No valid recoverable files found in selection.');
        setSaving(false);
        return;
      }

      // 1. Native Windows Desktop streaming copy
      if (desktop && destinationMode === 'folder') {
        const reqItems: NativeRecoverRequestItem[] = filteredItems.map((item) => {
          const folder = resolveOutputFolder(item);
          const refKind = item.sourceRef?.kind;
          const outName = resolvePreferredExtension(item.filename, item.extension);
          const shouldRepair =
            enableFileRepair &&
            (item.status === 'OK_TRUNCATED' ||
              (item.status === 'HEADER_ONLY' && isNonMediaRepairableExtension(item.extension)));
          if (
            refKind === 'native-device' ||
            refKind === 'native-runs' ||
            refKind === 'native-file' ||
            refKind === 'native-tsk'
          ) {
            return {
              filename: outName,
              folder,
              sourceKind: refKind,
              devicePath: item.sourceRef?.devicePath,
              offset: item.sourceRef?.offset ?? 0,
              size: item.sourceRef?.size ?? item.size,
              runs: item.sourceRef?.runs,
              compressedRuns: item.sourceRef?.compressedRuns,
              compressionUnitClusters: item.sourceRef?.compressionUnitClusters,
              volStart: item.sourceRef?.volStart,
              clusterBytes: item.sourceRef?.clusterBytes,
              tskInode: item.sourceRef?.tskInode,
              tskOffset: item.sourceRef?.tskOffset,
              sectorSize: item.sourceRef?.sectorSize,
              discoveryCrc32: item.discoveryCrc32,
              ntfsCompressed: item.ntfsCompressed,
              ntfsEncrypted: item.ntfsEncrypted,
              sizeEstimated: item.sizeEstimated,
              extension: item.extension,
              repairIfTruncated: shouldRepair,
              modifiedAtMs: item.modifiedAt,
            };
          }
          // Pass untouched bytes + repairIfTruncated so native export can validate declared size & keep _original backup
          return {
            filename: outName,
            folder,
            sourceKind: 'memory' as const,
            offset: 0,
            size: item.size,
            discoveryCrc32: item.discoveryCrc32,
            ntfsCompressed: item.ntfsCompressed,
            ntfsEncrypted: item.ntfsEncrypted,
            sizeEstimated: item.sizeEstimated,
            memoryBytes: item.data,
            extension: item.extension,
            repairIfTruncated: shouldRepair,
            modifiedAtMs: item.modifiedAt,
          };
        });

        if (includeRepairedImg && repairedDiskBytes) {
          reqItems.push({
            filename: appendFilenameSuffix(diskName, '_repaired', 'img'),
            folder: 'Repaired_Disk_Image',
            sourceKind: 'memory',
            offset: 0,
            size: repairedDiskBytes.length,
            discoveryCrc32: undefined,
            memoryBytes: repairedDiskBytes,
            extension: 'img',
            repairIfTruncated: false,
            modifiedAtMs: undefined,
          });
        }

        setUnverifiedPrompt(false);
        const res = await desktop.recoverFilesToFolder({
          destinationDir: selectedRootDir,
          scannedDevicePath: scannedDevicePath ?? undefined,
          keepOriginalOnRepair,
          allowUnverifiedDestination,
          items: reqItems,
        });
        if (res.unverifiedDestination) {
          setUnverifiedPrompt(true);
        }
        if (res.error) {
          setErrorMessage(res.error);
        } else if (!res.canceled) {
          if (res.destinationDir) saveLastDestDir(res.destinationDir);
          const extras: string[] = [];
          if ((res.verifiedCount ?? 0) > 0) extras.push(`${res.verifiedCount} header CRC-verified`);
          if ((res.partialCount ?? 0) > 0) extras.push(`${res.partialCount} with zero-filled bad sectors`);
          if (res.repairedCount > 0) extras.push(`${res.repairedCount} repaired`);
          if ((res.originalKeptCount ?? 0) > 0) extras.push(`${res.originalKeptCount} untouched originals preserved`);
          const extraNote = extras.length > 0 ? ` (${extras.join(', ')})` : '';
          setResultMessage(
            `Saved ${res.savedCount} file(s) to "${res.destinationDir}"${extraNote}.`,
          );
          if (res.reportPath) setReportPath(res.reportPath);
          if (res.failures && res.failures.length > 0) setFailures(res.failures);
        }
        setSaving(false);
        return;
      }

      // 2. Browser File System Access API
      if (
        destinationMode === 'folder' &&
        typeof window !== 'undefined' &&
        'showDirectoryPicker' in window
      ) {
        const dirPicker = (
          window as unknown as {
            showDirectoryPicker: (opts?: { mode?: string }) => Promise<FileSystemDirectoryHandle>;
          }
        ).showDirectoryPicker;
        const rootHandle = await dirPicker({ mode: 'readwrite' });

        let savedCount = 0;
        let repairedCount = 0;
        let originalKeptCount = 0;
        const localFailures: NativeRecoverFailure[] = [];
        const dirUsedNames = new Map<string, Set<string>>();
        for (const item of filteredItems) {
          const folder = resolveOutputFolder(item);
          const outName = resolvePreferredExtension(item.filename, item.extension);
          const shouldRepair =
            enableFileRepair &&
            (item.status === 'OK_TRUNCATED' ||
              (item.status === 'HEADER_ONLY' && isNonMediaRepairableExtension(item.extension)));

          let untouchedPayload: Uint8Array;
          if (item.sourceRef?.browserFile) {
            untouchedPayload = new Uint8Array(await item.sourceRef.browserFile.arrayBuffer());
          } else {
            untouchedPayload = item.data;
          }

          if (item.size > 0 && untouchedPayload.length < item.size) {
            localFailures.push({
              filename: outName,
              reason: `Truncated/incomplete source payload (${untouchedPayload.length} of ${item.size} B) — skipped.`,
            });
            continue;
          }

          if (
            item.discoveryCrc32 !== undefined &&
            item.discoveryCrc32 !== null &&
            untouchedPayload.length > 0
          ) {
            const actualHeadCrc =
              computeCrc32(untouchedPayload, 0, Math.min(65536, untouchedPayload.length)) >>> 0;
            if (actualHeadCrc !== (item.discoveryCrc32 >>> 0)) {
              localFailures.push({
                filename: outName,
                reason: `64 KiB header CRC mismatch (expected 0x${(item.discoveryCrc32 >>> 0).toString(16)}, got 0x${actualHeadCrc.toString(16)}) — skipped.`,
              });
              continue;
            }
          }

          let finalPayload = untouchedPayload;
          let didRepair = false;
          if (shouldRepair) {
            const rep = repairFileBuffer(
              item.extension,
              untouchedPayload,
              referenceVideoBytes ?? undefined,
            );
            if (rep.repaired) {
              finalPayload = rep.data;
              didRepair = true;
              repairedCount++;
            }
          }

          const parts = folder
            .split('/')
            .map((s) => s.trim())
            .filter((s) => Boolean(s) && s !== '.' && s !== '..')
            .map((s) => sanitizeFsSegment(s));
          const normalizedParts = parts.length > 0 ? parts : ['Recovered'];
          const folderKey = normalizedParts.join('/').toLowerCase();
          let curDir = rootHandle;
          for (const part of normalizedParts) {
            curDir = await curDir.getDirectoryHandle(part, { create: true });
          }

          const uniqueFilename = await reserveUniqueBrowserDirFilename(
            curDir,
            folderKey,
            outName,
            dirUsedNames,
          );

          if (didRepair && keepOriginalOnRepair) {
            const dot = uniqueFilename.lastIndexOf('.');
            const stem = dot > 0 ? uniqueFilename.slice(0, dot) : uniqueFilename;
            const ext = dot > 0 ? uniqueFilename.slice(dot) : '';
            const origUniqueName = await reserveUniqueBrowserDirFilename(
              curDir,
              folderKey,
              `${stem}_original${ext}`,
              dirUsedNames,
            );
            const origHandle = await curDir.getFileHandle(origUniqueName, { create: true });
            const origWritable = await origHandle.createWritable();
            await origWritable.write(untouchedPayload.slice().buffer);
            await origWritable.close();
            originalKeptCount++;
          }

          const fileHandle = await curDir.getFileHandle(uniqueFilename, { create: true });
          const writable = await fileHandle.createWritable();
          await writable.write(finalPayload.slice().buffer);
          await writable.close();
          savedCount++;
        }
        if (localFailures.length > 0) setFailures(localFailures);
        const extras: string[] = [];
        if (repairedCount > 0) extras.push(`${repairedCount} repaired`);
        if (originalKeptCount > 0) extras.push(`${originalKeptCount} untouched originals preserved`);
        setResultMessage(
          `Saved ${savedCount} file(s) directly to "${rootHandle.name}"${extras.length > 0 ? ` (${extras.join(', ')})` : ''}.`,
        );
        setSaving(false);
        return;
      }

      // 3. Portable ZIP Archive
      if (exceedsZipRamLimit) {
        setErrorMessage(
          `Selection totals ${formatBytes(totalBytes)}, exceeding 512 MiB in-memory ZIP limit. Choose a Local Folder instead.`,
        );
        setSaving(false);
        return;
      }

      let repairedCount = 0;
      let originalKeptCount = 0;
      let partialCount = 0;
      let verifiedCount = 0;
      const zipFailures: NativeRecoverFailure[] = [];
      const usedArchivePaths = new Set<string>();
      const archiveFiles: { name: string; data: Uint8Array }[] = [];

      const readDetailed = async (
        devicePath: string,
        startByte: number,
        wantBytes: number,
        tskInode?: string,
        tskOffset?: number,
        sectorSize?: number,
      ): Promise<{ bytes: Uint8Array; badSectors: number }> => {
        if (desktop?.readDiskBytesDetailed) {
          const res = await desktop.readDiskBytesDetailed(
            devicePath,
            startByte,
            wantBytes,
            tskInode,
            tskOffset,
            sectorSize,
          );
          return { bytes: res.bytes, badSectors: res.badSectors || 0 };
        }
        if (desktop) {
          const bytes = await desktop.readDiskBytes(
            devicePath,
            startByte,
            wantBytes,
            tskInode,
            tskOffset,
            sectorSize,
          );
          return { bytes, badSectors: 0 };
        }
        return { bytes: new Uint8Array(0), badSectors: 0 };
      };

      for (const item of filteredItems) {
        const outName = resolvePreferredExtension(item.filename, item.extension);
        let payload = item.data;
        let itemBadSectors = 0;
        let lznt1Decompressed = false;

        try {
          if (item.sourceRef?.browserFile) {
            payload = new Uint8Array(await item.sourceRef.browserFile.arrayBuffer());
          } else if (desktop && item.sourceRef?.kind === 'native-file' && item.sourceRef.devicePath) {
            const res = await readDetailed(
              item.sourceRef.devicePath,
              0,
              item.size,
              undefined,
              undefined,
              item.sourceRef.sectorSize,
            );
            payload = res.bytes;
            itemBadSectors += res.badSectors;
          } else if (
            desktop &&
            item.sourceRef?.kind === 'native-tsk' &&
            item.sourceRef.devicePath
          ) {
            const res = await readDetailed(
              item.sourceRef.devicePath,
              0,
              item.size,
              item.sourceRef.tskInode,
              item.sourceRef.tskOffset,
              item.sourceRef.sectorSize,
            );
            payload = res.bytes;
            itemBadSectors += res.badSectors;
          } else if (
            desktop &&
            item.ntfsCompressed &&
            item.sourceRef?.devicePath &&
            item.sourceRef.compressedRuns &&
            item.sourceRef.compressedRuns.length > 0 &&
            (item.sourceRef.clusterBytes ?? 0) > 0
          ) {
            payload = await desktop.readDiskBytes(
              item.sourceRef.devicePath,
              item.sourceRef.offset,
              Math.min(item.size || MAX_IN_MEMORY_ZIP_BYTES, MAX_IN_MEMORY_ZIP_BYTES),
              undefined,
              undefined,
              item.sourceRef.sectorSize,
              item.sourceRef.runs,
              true,
              item.sourceRef.compressedRuns,
              item.sourceRef.volStart,
              item.sourceRef.clusterBytes,
              item.sourceRef.compressionUnitClusters,
              item.size,
            );
            lznt1Decompressed = payload.length > 0;
          } else if (
            desktop &&
            item.sourceRef?.kind === 'native-runs' &&
            item.sourceRef.devicePath &&
            item.sourceRef.runs &&
            item.sourceRef.runs.length > 0
          ) {
            const runsTotal = item.sourceRef.runs.reduce(
              (s, r) => s + (Number.isFinite(r.length) && r.length > 0 ? Math.floor(r.length) : 0),
              0,
            );
            if (item.size > 0 && runsTotal < item.size) {
              zipFailures.push({
                filename: outName,
                reason: `Incomplete extent run list (${runsTotal} of ${item.size} B) — skipped.`,
              });
              continue;
            }
            const targetLen = Math.min(item.size, MAX_IN_MEMORY_ZIP_BYTES);
            const assembled = new Uint8Array(targetLen);
            let cursor = 0;
            let shortReadErr: string | null = null;
            for (const run of item.sourceRef.runs) {
              if (cursor >= targetLen) break;
              const want = Math.min(run.length, targetLen - cursor);
              if (want <= 0) continue;
              if (run.offset >= 0) {
                const partRes = await readDetailed(
                  item.sourceRef.devicePath,
                  run.offset,
                  want,
                  undefined,
                  undefined,
                  item.sourceRef.sectorSize,
                );
                itemBadSectors += partRes.badSectors;
                if (partRes.bytes.length < want) {
                  shortReadErr = `Short read assembling ${outName} (${partRes.bytes.length} < ${want} B).`;
                  break;
                }
                assembled.set(partRes.bytes.subarray(0, want), cursor);
              }
              cursor += want;
            }
            if (shortReadErr || cursor < targetLen) {
              zipFailures.push({
                filename: outName,
                reason: shortReadErr || `Incomplete extent assembly (${cursor} of ${targetLen} B) — skipped.`,
              });
              continue;
            }
            payload = assembled.subarray(0, cursor);
          } else if (
            desktop &&
            item.sourceRef?.kind === 'native-device' &&
            item.sourceRef.devicePath
          ) {
            const res = await readDetailed(
              item.sourceRef.devicePath,
              item.sourceRef.offset,
              item.size,
              undefined,
              undefined,
              item.sourceRef.sectorSize,
            );
            payload = res.bytes;
            itemBadSectors += res.badSectors;
          }
        } catch (readErr) {
          zipFailures.push({
            filename: outName,
            reason: readErr instanceof Error ? readErr.message : 'Read error while building ZIP entry',
          });
          continue;
        }

        if (item.size > 0 && payload.length < item.size) {
          zipFailures.push({
            filename: outName,
            reason: `Short read (${payload.length} of ${item.size} B) — skipped instead of packing truncated bytes.`,
          });
          continue;
        }

        if (
          item.discoveryCrc32 !== undefined &&
          item.discoveryCrc32 !== null &&
          !item.ntfsCompressed &&
          payload.length > 0
        ) {
          const actualHeadCrc = computeCrc32(payload, 0, Math.min(65536, payload.length)) >>> 0;
          if (actualHeadCrc !== (item.discoveryCrc32 >>> 0)) {
            zipFailures.push({
              filename: outName,
              reason: `64 KiB header CRC mismatch (expected 0x${(item.discoveryCrc32 >>> 0).toString(16)}, got 0x${actualHeadCrc.toString(16)}) — skipped.`,
            });
            continue;
          }
          if (itemBadSectors === 0) {
            verifiedCount++;
          }
        }

        if (itemBadSectors > 0) {
          partialCount++;
          zipFailures.push({
            filename: outName,
            reason: `Partial recovery: ${itemBadSectors} unreadable sector(s) zero-filled inside ZIP entry.`,
          });
        }

        if (item.ntfsEncrypted) {
          zipFailures.push({
            filename: outName,
            reason: 'Raw NTFS EFS encrypted stream packed without decryption (requires Windows EFS key).',
          });
        } else if (item.ntfsCompressed && !lznt1Decompressed) {
          zipFailures.push({
            filename: outName,
            reason: 'Raw NTFS compressed stream packed without LZNT1 decompression.',
          });
        }

        const untouchedPayload = payload;
        let finalPayload = untouchedPayload;
        let didRepair = false;

        if (
          enableFileRepair &&
          (item.status === 'OK_TRUNCATED' ||
            (item.status === 'HEADER_ONLY' && isNonMediaRepairableExtension(item.extension)))
        ) {
          const rep = repairFileBuffer(
            item.extension,
            untouchedPayload,
            referenceVideoBytes ?? undefined,
          );
          if (rep.repaired) {
            finalPayload = rep.data;
            didRepair = true;
            repairedCount++;
          }
        }

        const folder = resolveOutputFolder(item);
        const archivePath = makeUniqueArchivePath(folder, outName, usedArchivePaths);
        if (didRepair && keepOriginalOnRepair) {
          const dot = outName.lastIndexOf('.');
          const stem = dot > 0 ? outName.slice(0, dot) : outName;
          const ext = dot > 0 ? outName.slice(dot) : '';
          const origArchivePath = makeUniqueArchivePath(folder, `${stem}_original${ext}`, usedArchivePaths);
          archiveFiles.push({ name: origArchivePath, data: untouchedPayload });
          originalKeptCount++;
        }
        archiveFiles.push({ name: archivePath, data: finalPayload });
      }

      if (includeRepairedImg && repairedDiskBytes) {
        archiveFiles.push({
          name: appendFilenameSuffix(diskName, '_repaired', 'img'),
          data: repairedDiskBytes,
        });
      }

      if (zipFailures.length > 0) {
        setFailures(zipFailures);
      }

      if (archiveFiles.length === 0) {
        setErrorMessage('No valid files passed read/CRC checks to pack into Portable ZIP.');
        setSaving(false);
        return;
      }

      const zipBytes = createZipArchive(archiveFiles);
      const defaultZipName = `recovery_${archiveFiles.length}_files.zip`;
      let savedZipLabel = defaultZipName;

      if (desktop?.saveBinaryFile) {
        const zipSourcePaths = Array.from(
          new Set(
            [scannedDevicePath, ...filteredItems.map((i) => i.sourceRef?.devicePath)].filter(
              (x): x is string => Boolean(x),
            ),
          ),
        );
        setUnverifiedPrompt(false);
        const saveRes = await desktop.saveBinaryFile({
          defaultName: defaultZipName,
          title: 'Save Portable Recovery ZIP (Choose a Different Drive)',
          filters: [
            { name: 'ZIP Archive', extensions: ['zip'] },
            { name: 'All Files', extensions: ['*'] },
          ],
          bytes: zipBytes,
          sourcePaths: zipSourcePaths,
          allowUnverifiedDestination,
        });
        if (saveRes.unverifiedDestination) {
          setUnverifiedPrompt(true);
        }
        if (saveRes.error) {
          setErrorMessage(saveRes.error);
          setSaving(false);
          return;
        }
        if (saveRes.canceled) {
          setSaving(false);
          return;
        }
        savedZipLabel = saveRes.filePath || defaultZipName;
      } else {
        const blob = new Blob([zipBytes.slice().buffer], { type: 'application/zip' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = defaultZipName;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }

      const extras: string[] = [];
      if (verifiedCount > 0) extras.push(`${verifiedCount} header CRC-verified`);
      if (partialCount > 0) extras.push(`${partialCount} with zero-filled bad sectors`);
      if (repairedCount > 0) extras.push(`${repairedCount} repaired`);
      if (originalKeptCount > 0) extras.push(`${originalKeptCount} untouched originals preserved`);
      setResultMessage(
        `Saved ${archiveFiles.length} entry/entries into ${savedZipLabel}${extras.length > 0 ? ` (${extras.join(', ')})` : ''}.`,
      );
    } catch (err) {
      if ((err as { name?: string })?.name !== 'AbortError') {
        setErrorMessage('Could not write to local folder; try choosing another folder or ZIP.');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4 animate-backdrop-in"
      role="dialog"
      aria-modal="true"
      aria-labelledby="recovery-modal-title"
    >
      <div className="w-full max-w-[490px] rounded-lg bg-[#222630] border border-[#343A48] shadow-2xl overflow-hidden animate-modal-in relative">
        <button
          type="button"
          onClick={onClose}
          className="absolute top-3.5 right-3.5 text-slate-400 hover:text-white p-1 rounded transition-colors"
          aria-label="Close modal"
        >
          <X className="w-4 h-4" />
        </button>

        <div className="px-6 pt-6 pb-5 space-y-4">
          {/* Centered Save Icon & Summary (matches Screenshot 3) */}
          <div className="text-center space-y-1.5">
            <div className="mx-auto w-12 h-12 flex items-center justify-center mb-1">
              <svg viewBox="0 0 48 48" className="w-11 h-11" aria-hidden="true">
                <path
                  d="M8 6h26l8 8v26a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z"
                  fill="#3A7AFE"
                />
                <rect x="13" y="6" width="18" height="12" rx="1.5" fill="#DCE8FF" />
                <rect x="24" y="8.5" width="4" height="7" rx="1" fill="#3A7AFE" />
                <rect x="12" y="25" width="24" height="13" rx="2" fill="#1847B8" />
                <rect x="16" y="29" width="16" height="2" rx="1" fill="#93C5FD" />
              </svg>
            </div>
            <h3 id="recovery-modal-title" className="text-sm font-semibold text-slate-100">
              Choose a destination path to save the file:
            </h3>
            <p className="text-xs text-slate-400 tabular-nums">
              You have{' '}
              <span className="text-[#4C8DFF] font-medium">
                {items.length} file(s) ({formatBytes(totalBytes)})
              </span>{' '}
              to recover.
            </p>
          </div>

          {/* Destination Mode Tabs (Local Folder | Portable ZIP) */}
          <div className="grid grid-cols-2 border-b border-[#2F3544] text-xs">
            <button
              type="button"
              onClick={() => setDestinationMode('folder')}
              className={`py-2 font-medium border-b-2 transition-colors ${
                destinationMode === 'folder'
                  ? 'border-[#3A7AFE] text-slate-100 bg-[#282D39]'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              Local
            </button>
            <button
              type="button"
              onClick={() => setDestinationMode('zip')}
              className={`py-2 font-medium border-b-2 transition-colors ${
                destinationMode === 'zip'
                  ? 'border-[#3A7AFE] text-slate-100 bg-[#282D39]'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              Portable ZIP
            </button>
          </div>

          {/* Destination Selector List Box */}
          <div className="bg-[#181B22] border border-[#2D3342] rounded-md p-2.5 space-y-2 min-h-[156px]">
            {destinationMode === 'folder' ? (
              <div className="space-y-1.5">
                {volumes.map((vol) => {
                  const target = `${vol.rootPath}Recovered_Files`;
                  const isSel = selectedRootDir === target;
                  return (
                    <button
                      key={vol.driveLetter}
                      type="button"
                      onClick={() => setSelectedRootDir(target)}
                      className={`w-full flex items-center justify-between px-3 py-2.5 rounded text-left text-xs transition-colors ${
                        isSel
                          ? 'bg-[#2B3344] border border-[#3E4C66] text-white'
                          : 'hover:bg-[#222630] border border-transparent text-slate-200'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <span
                          className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0 ${
                            isSel ? 'border-[#3A7AFE] bg-[#3A7AFE]' : 'border-slate-500'
                          }`}
                        >
                          {isSel && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
                        </span>
                        <HardDrive className="w-5 h-5 text-[#4C8DFF] shrink-0" />
                        <div className="min-w-0">
                          <div className="font-medium truncate">
                            {vol.label} ({vol.driveLetter})
                          </div>
                          <div className="text-[11px] text-slate-400 font-mono tabular-nums">
                            {formatBytes(vol.freeBytes)} / {formatBytes(vol.totalBytes)} free
                          </div>
                        </div>
                      </div>
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    </button>
                  );
                })}

                <button
                  type="button"
                  onClick={() => setSelectedRootDir(null)}
                  className={`w-full flex items-center gap-3 px-3 py-2.5 rounded text-left text-xs transition-colors ${
                    selectedRootDir === null
                      ? 'bg-[#2B3344] border border-[#3E4C66] text-white'
                      : 'hover:bg-[#222630] border border-transparent text-slate-200'
                  }`}
                >
                  <span
                    className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0 ${
                      selectedRootDir === null
                        ? 'border-[#3A7AFE] bg-[#3A7AFE]'
                        : 'border-slate-500'
                    }`}
                  >
                    {selectedRootDir === null && (
                      <span className="w-1.5 h-1.5 rounded-full bg-white" />
                    )}
                  </span>
                  <Folder className="w-5 h-5 text-[#4C8DFF] fill-[#4C8DFF]/30 shrink-0" />
                  <div className="min-w-0">
                    <div className="font-medium">Choose folder...</div>
                    <div className="text-[11px] text-slate-400 truncate">
                      {supportsDirectoryPicker
                        ? 'Stream directly to a selected folder on another drive'
                        : 'Browser iframe sandbox — switch to Portable ZIP or Windows .exe'}
                    </div>
                  </div>
                </button>
              </div>
            ) : (
              <div className="p-2.5 flex items-start gap-3 text-xs text-slate-300">
                <Archive className="w-5 h-5 text-[#4C8DFF] shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <div className="font-medium text-slate-100">
                    Portable ZIP Package (recovery_{items.length}_files.zip)
                  </div>
                  <div className="text-[11px] text-slate-400 leading-relaxed">
                    Bundles recovered files cleanly offline with CRC32 verification. Recommended up
                    to 512 MiB; use Local Folder for multi-GB video streams.
                  </div>
                </div>
              </div>
            )}

            <div className="pt-2 mt-1 border-t border-[#262B36] flex items-center justify-between px-2 text-[11px] text-slate-400">
              <span>Folder layout:</span>
              <div className="flex items-center gap-3">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="radio"
                    name="folderLayout"
                    checked={folderLayout === 'type'}
                    onChange={() => setFolderLayout('type')}
                    className="accent-[#3A7AFE]"
                  />
                  <span className="text-slate-200">By Type</span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="radio"
                    name="folderLayout"
                    checked={folderLayout === 'path'}
                    onChange={() => setFolderLayout('path')}
                    className="accent-[#3A7AFE]"
                  />
                  <span className="text-slate-200">By Origin Path</span>
                </label>
              </div>
            </div>

            {repairedDiskBytes && (
              <label className="flex items-center justify-between px-2 pt-1 text-[11px] text-slate-300 cursor-pointer">
                <span>Include repaired partition table (.img)</span>
                <input
                  type="checkbox"
                  checked={includeRepairedImg}
                  onChange={(e) => setIncludeRepairedImg(e.target.checked)}
                  className="accent-[#3A7AFE]"
                />
              </label>
            )}

            {enableFileRepair && (
              <label className="flex items-center justify-between px-2 pt-1 text-[11px] text-slate-300 cursor-pointer">
                <span>Also keep untouched original (_original) alongside repaired copy</span>
                <input
                  type="checkbox"
                  checked={keepOriginalOnRepair}
                  onChange={(e) => setKeepOriginalOnRepair(e.target.checked)}
                  className="accent-[#3A7AFE]"
                />
              </label>
            )}

            {(hasBrokenVideo || hasBrokenJpeg) && enableFileRepair && (
              <div className="flex items-center justify-between gap-2 px-2 pt-1.5 border-t border-[#262B36] text-[11px] text-slate-300">
                <span className="truncate" title={referenceVideoName || undefined}>
                  {referenceVideoName
                    ? `Reference sample: ${referenceVideoName}`
                    : hasBrokenVideo
                      ? 'Optional healthy camera .mp4/.mov/.jpg for header/moov repair'
                      : 'Optional healthy camera .jpg for header repair'}
                </span>
                <label className="px-2 py-0.5 rounded bg-[#262B36] hover:bg-[#2F3644] border border-[#343A48] text-slate-200 cursor-pointer shrink-0">
                  Choose Sample
                  <input
                    type="file"
                    accept=".mp4,.mov,.m4v,.3gp,.jpg,.jpeg"
                    className="hidden"
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      const slice = new Uint8Array(await f.slice(0, 8 * 1024 * 1024).arrayBuffer());
                      setReferenceVideoName(f.name);
                      setReferenceVideoBytes(slice);
                      e.target.value = '';
                    }}
                  />
                </label>
              </div>
            )}
          </div>

          {sameDriveWarning && (
            <div className="flex items-start gap-2 text-xs text-amber-200 bg-amber-500/10 border border-amber-500/35 rounded-md px-3 py-2">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <span>
                Destination is on the same drive as the scanned source ({selectedDriveLetter}:) —
                saving here may overwrite unallocated clusters. Pick a different drive if possible.
              </span>
            </div>
          )}

          {zipSameDriveRisk && (
            <div className="flex items-start gap-2 text-xs text-amber-200 bg-amber-500/10 border border-amber-500/35 rounded-md px-3 py-2">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <span>
                Portable ZIP downloads to your browser Downloads folder (often on C:). If{' '}
                {Array.from(sourceDriveLetters).join(', ')} is the scanned drive, switch to Local
                Folder on a separate drive to avoid overwriting deleted data.
              </span>
            </div>
          )}

          {hasNtfsRawStreams && (
            <div className="flex items-start gap-2 text-[11px] text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-md px-3 py-2">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
              <span>
                Selection includes NTFS-compressed (LZNT1) or EFS-encrypted records — LZNT1
                streams decompress automatically on export (with live OS copy fallback when
                accessible), while locked EFS streams export raw with an audit warning.
              </span>
            </div>
          )}

          {scannedDevicePath && (
            <div className="flex items-start gap-2 text-[11px] text-slate-300 bg-[#181B22] border border-[#2D3342] rounded-md px-3 py-2">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
              <span>
                SSD / NVMe TRIM notice: Solid-state drives often reclaim deleted blocks shortly after
                TRIM/deallocate commands, though host-visible zeroes depend on SSD firmware and
                I/O errors or overwrites can produce similar zero-fill or CRC mismatches.
              </span>
            </div>
          )}

          {resultMessage && (
            <div className="space-y-1.5 text-xs text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded-md px-3 py-2 animate-slide-down">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{resultMessage}</span>
              </div>
              {reportPath && (
                <div className="text-[11px] font-mono text-emerald-200/85 pl-6 break-all">
                  Audit log: {reportPath}
                </div>
              )}
            </div>
          )}

          {failures.length > 0 && (
            <div className="text-xs text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-md px-3 py-2 space-y-1 max-h-28 overflow-y-auto">
              <div className="font-medium">
                {failures.length} item(s) had warnings/skipped writes:
              </div>
              {failures.slice(0, 6).map((f, idx) => (
                <div key={`${f.filename}-${idx}`} className="text-[11px] font-mono text-amber-200/85">
                  · {f.filename}: {f.reason}
                </div>
              ))}
              {failures.length > 6 && (
                <div className="text-[11px] text-amber-300">
                  +{failures.length - 6} more (see Recovery-Audit-Report.txt)
                </div>
              )}
            </div>
          )}

          {errorMessage && (
            <div className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-md px-3 py-2 space-y-2">
              <div>{errorMessage}</div>
              {unverifiedPrompt && (
                <label className="flex items-center gap-2 text-[11px] text-amber-100 cursor-pointer pt-1 border-t border-amber-500/25">
                  <input
                    type="checkbox"
                    checked={allowUnverifiedDestination}
                    onChange={(e) => setAllowUnverifiedDestination(e.target.checked)}
                    className="accent-[#3A7AFE]"
                  />
                  <span>I verified this destination is not on the scanned PhysicalDrive — allow write</span>
                </label>
              )}
            </div>
          )}

          {/* Bottom Bar: Enable file repair toggle + Save button (matches Screenshot 3) */}
          <div className="flex items-center justify-between pt-1">
            <label className="inline-flex items-center gap-2.5 text-xs text-slate-200 cursor-pointer select-none">
              <button
                type="button"
                role="switch"
                aria-checked={enableFileRepair}
                onClick={() => setEnableFileRepair((v) => !v)}
                className={`relative w-8 h-4.5 rounded-full transition-colors ${
                  enableFileRepair ? 'bg-[#3A7AFE]' : 'bg-[#363D4E]'
                }`}
              >
                <span
                  className={`block w-3.5 h-3.5 rounded-full bg-white transition-transform translate-y-[2px] ${
                    enableFileRepair ? 'translate-x-[16px]' : 'translate-x-[2px]'
                  }`}
                />
              </button>
              <span>
                Enable file repair
                {truncatedCount > 0 && (
                  <span className="text-slate-400 ml-1">({truncatedCount} fixable)</span>
                )}
              </span>
            </label>

            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={saving || items.length === 0}
              className="px-7 py-1.5 text-xs font-medium text-white bg-[#3A7AFE] hover:bg-[#2F6EEB] disabled:opacity-40 rounded-md transition-colors"
            >
              {saving ? 'Saving...' : 'Save'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
