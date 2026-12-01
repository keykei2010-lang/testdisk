import { EngineCapabilities } from './explorerTypes';

export interface WindowsDriveInfo {
  number: number;
  devicePath: string;
  name: string;
  sizeBytes: number;
  busType: string;
  partitionStyle: string;
  status: string;
  letters: string[];
}

export interface WindowsVolumeInfo {
  driveLetter: string; // e.g. 'C:'
  rootPath: string; // e.g. 'C:\\'
  label: string;
  fileSystem: string;
  freeBytes: number;
  totalBytes: number;
}

export interface NativeScannedEntry {
  id: string;
  filename: string;
  originalPath: string;
  extensionHint: string;
  size: number;
  modifiedAt?: number;
  sourceKind: 'recycle-bin' | 'folder' | 'carved' | 'ntfs-mft';
  isDeleted?: boolean;
  scanPhase?: 'quick' | 'deep' | 'vss' | 'usn';
  offset: number;
  sector: number;
  devicePath: string;
  headerSample: Uint8Array;
  calculatedSize?: number | null;
  truncated?: boolean;
  sizeEstimated?: boolean;
  ntfsCompressed?: boolean;
  ntfsEncrypted?: boolean;
  runs?: { offset: number; length: number }[];
  compressedRuns?: { lcn: number; clusterCount: number }[];
  compressionUnitClusters?: number;
  volStart?: number;
  clusterBytes?: number;
  needsHeaderSample?: boolean;
  tskInode?: string;
  tskOffset?: number;
  sectorSize?: number;
  discoveryCrc32?: number;
  mftResident?: boolean;
  mftOverwritten?: boolean;
  mftBitmapIntact?: boolean;
  partitionName?: string;
  isLostPartition?: boolean;
  details?: string;
}

export interface NativeScanProgressEvent {
  scanId: string;
  phase?: 'quick' | 'deep';
  currentBytes: number;
  totalBytes: number;
  percent: number;
  foundCount: number;
  foundBytes: number;
  latestName?: string;
  incomplete?: boolean;
  skippedSectors?: number;
  skippedBytes?: number;
  warnings?: string[];
}

export interface NativeScanBatchEvent {
  scanId: string;
  entries: NativeScannedEntry[];
}

export interface NativeScanCrcBatchEvent {
  scanId: string;
  updates: {
    id: string;
    discoveryCrc32?: number;
    headerSample?: Uint8Array;
  }[];
}

export interface LocationScanProgressEvent {
  scanId: string;
  foundCount: number;
  currentPath?: string;
  phase?: string;
}

export interface DriveScanResult {
  entries: NativeScannedEntry[];
  warnings: string[];
  incomplete: boolean;
  skippedSectors: number;
  skippedBytes: number;
}

export interface LostPartitionScanResponse {
  partitions: import('./partitions').PartitionEntry[];
  sectorSize: number;
  limitBytes: number;
  warnings: string[];
}

export interface LocationScanResponse {
  entries: NativeScannedEntry[];
  path?: string;
  deletedLookupStatus?: 'scanned' | 'partial' | 'needs-admin' | 'io-error' | 'unsupported';
  backingDrive?:
    | string
    | {
        devicePath: string;
        totalBytes: number;
        label: string;
        relPrefix?: string;
      };
  scannedVolumes?: string[];
  needsAdminVolumes?: string[];
  liveCount?: number;
  vssCount?: number;
  emptiedCount?: number;
  cancelled?: boolean;
  warnings?: string[];
}

export interface BitLockerVolumeInfo {
  mountPoint: string;
  encryptionMethod: string;
  volumeStatus: string;
  protectionStatus: string;
  lockStatus: string;
}

export interface VideoPreviewResult {
  thumbnailDataUrl?: string;
  codec?: string | null;
  width?: number | null;
  height?: number | null;
  durationSec?: number | null;
}

export interface NativeRecoverFailure {
  filename: string;
  reason: string;
}

export interface NativeRecoverRequestItem {
  filename: string;
  folder: string;
  sourceKind: 'memory' | 'native-device' | 'native-runs' | 'native-file' | 'native-tsk';
  devicePath?: string;
  offset: number;
  size: number;
  runs?: { offset: number; length: number }[];
  compressedRuns?: { lcn: number; clusterCount: number }[];
  compressionUnitClusters?: number;
  volStart?: number;
  clusterBytes?: number;
  tskInode?: string;
  tskOffset?: number;
  sectorSize?: number;
  discoveryCrc32?: number;
  ntfsCompressed?: boolean;
  ntfsEncrypted?: boolean;
  sizeEstimated?: boolean;
  memoryBytes?: Uint8Array;
  extension: string;
  repairIfTruncated: boolean;
  modifiedAtMs?: number;
}

export interface RepairMediaFileParams {
  filename: string;
  extension: string;
  filePath?: string;
  scannedDevicePath?: string;
  buffer?: Uint8Array;
  sourceKind?: 'memory' | 'native-device' | 'native-runs' | 'native-file' | 'native-tsk';
  devicePath?: string;
  offset?: number;
  size?: number;
  runs?: { offset: number; length: number }[];
  compressedRuns?: { lcn: number; clusterCount: number }[];
  compressionUnitClusters?: number;
  volStart?: number;
  clusterBytes?: number;
  ntfsCompressed?: boolean;
  tskInode?: string;
  tskOffset?: number;
  sectorSize?: number;
  referenceBuffer?: Uint8Array;
  allowTranscodeFallback?: boolean;
  saveWithDialog?: boolean;
  saveWithDialogIfLarge?: boolean;
  allowUnverifiedDestination?: boolean;
}

export interface RepairMediaFileResult {
  ok: boolean;
  canceled?: boolean;
  tier: string;
  repairedSize: number;
  note: string;
  previewDataUrl?: string;
  outputPath?: string;
  repairedBytes?: Uint8Array;
  salvagedPreviewBytes?: Uint8Array;
  unverifiedDestination?: boolean;
  error?: string;
}

export interface DesktopBridge {
  isDesktop: boolean;
  platform: string;
  getPathForFile?: (file: File) => string | undefined;
  getEngineCapabilities: () => Promise<EngineCapabilities>;
  relaunchAsAdmin: () => Promise<{ ok: boolean; error?: string }>;
  listWindowsDrives: () => Promise<WindowsDriveInfo[]>;
  listWindowsVolumes: () => Promise<WindowsVolumeInfo[]>;
  listBitLockerVolumes: () => Promise<BitLockerVolumeInfo[]>;
  unlockBitLocker: (params: {
    driveLetter: string;
    recoveryKey?: string;
    password?: string;
  }) => Promise<{ ok: boolean; message?: string; error?: string }>;
  readDiskBytes: (
    devicePath: string,
    startByte?: number,
    maxBytes?: number,
    tskInode?: string,
    tskOffset?: number,
    sectorSize?: number,
    runs?: { offset: number; length: number }[],
    ntfsCompressed?: boolean,
    compressedRuns?: { lcn: number; clusterCount: number }[],
    volStart?: number,
    clusterBytes?: number,
    compressionUnitClusters?: number,
    fileSize?: number,
  ) => Promise<Uint8Array>;
  hydrateEntrySample?: (params: {
    devicePath: string;
    offset?: number;
    size?: number;
    runs?: { offset: number; length: number }[];
    ntfsCompressed?: boolean;
    compressedRuns?: { lcn: number; clusterCount: number }[];
    compressionUnitClusters?: number;
    volStart?: number;
    clusterBytes?: number;
    sectorSize?: number;
    tskInode?: string;
    tskOffset?: number;
  }) => Promise<{ headerSample: Uint8Array; discoveryCrc32?: number }>;
  readDiskBytesDetailed?: (
    devicePath: string,
    startByte?: number,
    maxBytes?: number,
    tskInode?: string,
    tskOffset?: number,
    sectorSize?: number,
  ) => Promise<{ bytes: Uint8Array; badSectors: number; badBytes: number; shortRead: boolean }>;
  probeVideoPreview: (params: {
    filePath?: string;
    buffer?: Uint8Array;
    tskInode?: string;
    tskOffset?: number;
    sectorSize?: number;
    devicePath?: string;
    scannedDevicePath?: string;
  }) => Promise<VideoPreviewResult | null>;
  repairMediaFile: (params: RepairMediaFileParams) => Promise<RepairMediaFileResult>;
  identifyFilesNative: (filePaths: string[]) => Promise<Record<string, string>>;
  pickDiskImage: () => Promise<{ path: string; name: string; sizeBytes: number } | null>;
  pickFolder: () => Promise<string | null>;
  scanFolder: (
    folderPath: string,
    scanMode?: 'quick' | 'full',
    scanId?: string,
  ) => Promise<LocationScanResponse>;
  scanRecycleBin: (scanMode?: 'quick' | 'full', scanId?: string) => Promise<LocationScanResponse>;
  scanDesktop: (scanMode?: 'quick' | 'full', scanId?: string) => Promise<LocationScanResponse>;
  cancelLocationScan?: (scanId: string) => Promise<void>;
  onLocationScanProgress?: (cb: (ev: LocationScanProgressEvent) => void) => () => void;
  onLocationScanBatch?: (cb: (ev: NativeScanBatchEvent) => void) => () => void;
  scanLostPartitions: (params: {
    devicePath: string;
    totalBytes?: number;
    lostScanMode?: 'adaptive' | 'full';
  }) => Promise<LostPartitionScanResponse>;
  startDriveScan: (params: {
    scanId: string;
    devicePath: string;
    totalBytes: number;
    blockSize: number;
    scanMode?: 'quick' | 'full';
    startPhase?: 'quick' | 'deep';
    unallocatedOnly?: boolean;
    includeExisting?: boolean;
    lostScanMode?: 'adaptive' | 'full';
    pathFilter?: string;
    resumeOffset?: number;
  }) => Promise<DriveScanResult>;
  pauseDriveScan: (scanId: string) => Promise<void>;
  resumeDriveScan: (scanId: string) => Promise<void>;
  cancelDriveScan: (scanId: string) => Promise<void>;
  onDriveScanProgress: (cb: (ev: NativeScanProgressEvent) => void) => () => void;
  onDriveScanBatch: (cb: (ev: NativeScanBatchEvent) => void) => () => void;
  onDriveScanCrcBatch?: (cb: (ev: NativeScanCrcBatchEvent) => void) => () => void;
  recoverFilesToFolder: (params: {
    destinationDir: string | null;
    items: NativeRecoverRequestItem[];
    scannedDevicePath?: string;
    keepOriginalOnRepair?: boolean;
    allowUnverifiedDestination?: boolean;
  }) => Promise<{
    canceled?: boolean;
    savedCount: number;
    verifiedCount?: number;
    partialCount?: number;
    originalKeptCount?: number;
    destinationDir: string;
    repairedCount: number;
    reportPath?: string;
    failures?: NativeRecoverFailure[];
    unverifiedDestination?: boolean;
    error?: string;
  }>;
  saveTextReport: (params: {
    defaultName: string;
    title: string;
    filters: { name: string; extensions: string[] }[];
    content: string;
    scannedDevicePath?: string;
    allowUnverifiedDestination?: boolean;
  }) => Promise<{
    canceled: boolean;
    filePath?: string;
    unverifiedDestination?: boolean;
    error?: string;
  }>;
  saveBinaryFile?: (params: {
    defaultName: string;
    title?: string;
    filters?: { name: string; extensions: string[] }[];
    bytes: Uint8Array;
    sourcePaths?: string[];
    allowUnverifiedDestination?: boolean;
  }) => Promise<{
    ok?: boolean;
    canceled: boolean;
    filePath?: string;
    unverifiedDestination?: boolean;
    error?: string;
  }>;
}

export function sortWindowsDrivesLikeThisPc(drives: WindowsDriveInfo[]): WindowsDriveInfo[] {
  const normalizeLetter = (raw: string): string => {
    const cleaned = String(raw || '')
      .split('')
      .filter((ch) => ch.charCodeAt(0) >= 0x20)
      .join('')
      .trim()
      .toUpperCase();
    const m = cleaned.match(/([A-Z]):?/);
    return m ? `${m[1]}:` : '';
  };

  return drives
    .map((d) => ({
      ...d,
      letters: Array.from(new Set((d.letters || []).map(normalizeLetter).filter(Boolean))).sort((a, b) =>
        a.localeCompare(b),
      ),
    }))
    .sort((a, b) => {
      const aLetter = a.letters[0] || '';
      const bLetter = b.letters[0] || '';
      if (aLetter && !bLetter) return -1;
      if (!aLetter && bLetter) return 1;
      if (aLetter && bLetter && aLetter !== bLetter) {
        return aLetter.localeCompare(bLetter);
      }
      if (a.number !== b.number) return a.number - b.number;
      return a.devicePath.localeCompare(b.devicePath);
    });
}

export function getDesktopBridge(): DesktopBridge | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as { desktopBridge?: DesktopBridge };
  return win.desktopBridge?.isDesktop ? win.desktopBridge : null;
}
