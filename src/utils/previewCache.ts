import { DesktopBridge, getDesktopBridge } from '../engine/desktopBridge';
import { ExtentRun } from '../engine/explorerTypes';

export type PreviewPriority = 'inspector' | 'thumbnail';

export interface PreviewFetchParams {
  priority: PreviewPriority;
  devicePath: string;
  offset: number;
  maxBytes: number;
  kind?: string;
  runs?: ExtentRun[];
  tskInode?: string;
  tskOffset?: number;
  sectorSize?: number;
  ntfsCompressed?: boolean;
  compressedRuns?: { lcn: number; clusterCount: number }[];
  volStart?: number;
  clusterBytes?: number;
  compressionUnitClusters?: number;
  fileSize?: number;
}

const DEFAULT_MAX_CACHE_BYTES = 128 * 1024 * 1024; // 128 MiB bounded LRU
const MAX_CONCURRENT_IPC_READS = 2;

interface CacheEntry {
  key: string;
  bytes: Uint8Array;
  byteLength: number;
}

interface PendingJob {
  priority: PreviewPriority;
  seq: number;
  run: () => void;
}

let maxCacheBytes = DEFAULT_MAX_CACHE_BYTES;
let currentCacheBytes = 0;
const cacheMap = new Map<string, CacheEntry>();
const inFlightMap = new Map<string, { promise: Promise<Uint8Array>; priority: PreviewPriority; job?: PendingJob }>();
const waitQueue: PendingJob[] = [];
let activeReads = 0;
let seqCounter = 0;

function hashRuns(runs?: { offset?: number; length?: number; lcn?: number; clusterCount?: number }[]): string {
  if (!runs || runs.length === 0) return '0';
  let acc = 2166136261;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    const a = r.offset ?? r.lcn ?? 0;
    const b = r.length ?? r.clusterCount ?? 0;
    acc = Math.imul(acc ^ (a & 0xffffffff), 16777619);
    acc = Math.imul(acc ^ (b & 0xffffffff), 16777619);
  }
  return `${runs.length}:${(acc >>> 0).toString(16)}`;
}

export function buildPreviewCacheKey(p: Omit<PreviewFetchParams, 'priority'>): string {
  const effOffset = p.kind === 'native-file' ? 0 : p.offset;
  const runsSig = p.ntfsCompressed ? hashRuns(p.compressedRuns) : hashRuns(p.runs);
  return [
    p.kind || 'raw',
    p.devicePath,
    effOffset,
    p.maxBytes,
    p.tskInode || '',
    p.tskOffset || 0,
    p.sectorSize || 0,
    p.ntfsCompressed ? '1' : '0',
    p.volStart || 0,
    p.clusterBytes || 0,
    p.compressionUnitClusters || 0,
    p.fileSize || 0,
    runsSig,
  ].join('|');
}

function evictToFit(incomingBytes: number): void {
  if (incomingBytes > maxCacheBytes) return;
  while (currentCacheBytes + incomingBytes > maxCacheBytes && cacheMap.size > 0) {
    const oldestKey = cacheMap.keys().next().value;
    if (oldestKey === undefined) break;
    const entry = cacheMap.get(oldestKey);
    cacheMap.delete(oldestKey);
    if (entry) currentCacheBytes -= entry.byteLength;
  }
}

function setCachedBytes(key: string, bytes: Uint8Array): void {
  const len = bytes.byteLength;
  if (len === 0 || len > maxCacheBytes) return;
  const existing = cacheMap.get(key);
  if (existing) {
    cacheMap.delete(key);
    currentCacheBytes -= existing.byteLength;
  }
  evictToFit(len);
  cacheMap.set(key, { key, bytes, byteLength: len });
  currentCacheBytes += len;
}

export function peekPreviewCache(params: Omit<PreviewFetchParams, 'priority'>): Uint8Array | null {
  const key = buildPreviewCacheKey(params);
  const hit = cacheMap.get(key);
  if (!hit) return null;
  // Refresh LRU order
  cacheMap.delete(key);
  cacheMap.set(key, hit);
  return hit.bytes;
}

function drainQueue(): void {
  while (activeReads < MAX_CONCURRENT_IPC_READS && waitQueue.length > 0) {
    // Service all 'inspector' jobs ahead of 'thumbnail' jobs, FIFO within each tier
    let bestIdx = 0;
    for (let i = 1; i < waitQueue.length; i++) {
      const a = waitQueue[bestIdx];
      const b = waitQueue[i];
      if (b.priority === 'inspector' && a.priority !== 'inspector') {
        bestIdx = i;
      } else if (b.priority === a.priority && b.seq < a.seq) {
        bestIdx = i;
      }
    }
    const [next] = waitQueue.splice(bestIdx, 1);
    activeReads++;
    next.run();
  }
}

function scheduleWithSemaphore<T>(
  priority: PreviewPriority,
  task: () => Promise<T>,
  onJobCreated?: (job: PendingJob) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const job: PendingJob = {
      priority,
      seq: seqCounter++,
      run: () => {
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            activeReads = Math.max(0, activeReads - 1);
            drainQueue();
          });
      },
    };
    onJobCreated?.(job);
    waitQueue.push(job);
    drainQueue();
  });
}

export async function fetchPreviewBytes(
  params: PreviewFetchParams,
  bridgeOverride?: Pick<DesktopBridge, 'readDiskBytes'> | null,
): Promise<Uint8Array> {
  const bridge = bridgeOverride ?? getDesktopBridge();
  if (!bridge) return new Uint8Array(0);

  const key = buildPreviewCacheKey(params);
  const cached = cacheMap.get(key);
  if (cached) {
    cacheMap.delete(key);
    cacheMap.set(key, cached);
    return cached.bytes;
  }

  const existingFlight = inFlightMap.get(key);
  if (existingFlight) {
    // Upgrade priority in both flight metadata and queued waitQueue job when an inspector request coalesces
    if (params.priority === 'inspector' && existingFlight.priority !== 'inspector') {
      existingFlight.priority = 'inspector';
      if (existingFlight.job) {
        existingFlight.job.priority = 'inspector';
      }
    }
    return existingFlight.promise;
  }

  const flight: { promise: Promise<Uint8Array>; priority: PreviewPriority; job?: PendingJob } = {
    priority: params.priority,
    promise: Promise.resolve(new Uint8Array(0)),
  };

  flight.promise = scheduleWithSemaphore(
    params.priority,
    async () => {
      const effOffset = params.kind === 'native-file' ? 0 : params.offset;
      const bytes = await bridge.readDiskBytes(
        params.devicePath,
        effOffset,
        params.maxBytes,
        params.tskInode,
        params.tskOffset,
        params.sectorSize,
        params.runs,
        params.ntfsCompressed,
        params.compressedRuns,
        params.volStart,
        params.clusterBytes,
        params.compressionUnitClusters,
        params.fileSize,
      );
      if (bytes && bytes.byteLength > 0) {
        setCachedBytes(key, bytes);
      }
      return bytes ?? new Uint8Array(0);
    },
    (job) => {
      flight.job = job;
    },
  ).finally(() => {
    inFlightMap.delete(key);
  });

  inFlightMap.set(key, flight);
  return flight.promise;
}

export function clearPreviewCache(nextMaxBytes = DEFAULT_MAX_CACHE_BYTES): void {
  cacheMap.clear();
  currentCacheBytes = 0;
  maxCacheBytes = Math.max(1024, nextMaxBytes);
}

export function getPreviewCacheStats(): {
  entries: number;
  bytes: number;
  maxBytes: number;
  activeReads: number;
  queuedReads: number;
} {
  return {
    entries: cacheMap.size,
    bytes: currentCacheBytes,
    maxBytes: maxCacheBytes,
    activeReads,
    queuedReads: waitQueue.length,
  };
}
