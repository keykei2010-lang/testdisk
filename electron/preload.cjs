const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('desktopBridge', {
  isDesktop: true,
  platform: process.platform,
  getPathForFile: (file) => {
    try {
      const resolved =
        webUtils && typeof webUtils.getPathForFile === 'function'
          ? webUtils.getPathForFile(file)
          : '';
      if (typeof resolved === 'string' && resolved.trim()) {
        try {
          ipcRenderer.sendSync('win:authorize-user-file', resolved);
        } catch {
          // ignore if running outside active main listener
        }
        return resolved;
      }
      return '';
    } catch {
      return '';
    }
  },
  getEngineCapabilities: () => ipcRenderer.invoke('win:get-engine-capabilities'),
  relaunchAsAdmin: () => ipcRenderer.invoke('win:relaunch-admin'),
  listWindowsDrives: () => ipcRenderer.invoke('win:list-drives'),
  listWindowsVolumes: () => ipcRenderer.invoke('win:list-volumes'),
  listBitLockerVolumes: () => ipcRenderer.invoke('win:list-bitlocker'),
  unlockBitLocker: (params) => ipcRenderer.invoke('win:unlock-bitlocker', params),
  readDiskBytes: (
    devicePath,
    startByte,
    maxBytes,
    tskInode,
    tskOffset,
    sectorSize,
    runs,
    ntfsCompressed,
    compressedRuns,
    volStart,
    clusterBytes,
    compressionUnitClusters,
    fileSize,
  ) =>
    ipcRenderer.invoke('win:read-disk-bytes', {
      devicePath,
      startByte,
      maxBytes,
      tskInode,
      tskOffset,
      sectorSize,
      runs,
      ntfsCompressed,
      compressedRuns,
      volStart,
      clusterBytes,
      compressionUnitClusters,
      fileSize,
    }),
  readDiskBytesDetailed: (devicePath, startByte, maxBytes, tskInode, tskOffset, sectorSize) =>
    ipcRenderer.invoke('win:read-disk-bytes-detailed', { devicePath, startByte, maxBytes, tskInode, tskOffset, sectorSize }),
  hydrateEntrySample: (params) => ipcRenderer.invoke('win:hydrate-entry-sample', params),
  probeVideoPreview: (params) => ipcRenderer.invoke('win:probe-video-preview', params),
  repairMediaFile: (params) => ipcRenderer.invoke('win:repair-media-file', params),
  identifyFilesNative: (filePaths) => ipcRenderer.invoke('win:identify-files', filePaths),
  pickDiskImage: () => ipcRenderer.invoke('win:pick-disk-image'),
  pickFolder: () => ipcRenderer.invoke('win:pick-folder'),
  scanFolder: (folderPath, scanMode, scanId) => ipcRenderer.invoke('win:scan-folder', folderPath, scanMode, scanId),
  scanRecycleBin: (scanMode, scanId) => ipcRenderer.invoke('win:scan-recycle-bin', scanMode, scanId),
  scanDesktop: (scanMode, scanId) => ipcRenderer.invoke('win:scan-desktop', scanMode, scanId),
  cancelLocationScan: (scanId) => ipcRenderer.invoke('win:cancel-location-scan', scanId),
  onLocationScanProgress: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on('win:location-scan-progress', listener);
    return () => ipcRenderer.removeListener('win:location-scan-progress', listener);
  },
  onLocationScanBatch: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on('win:location-scan-batch', listener);
    return () => ipcRenderer.removeListener('win:location-scan-batch', listener);
  },
  scanLostPartitions: (params) => ipcRenderer.invoke('win:scan-lost-partitions', params),
  startDriveScan: (params) => ipcRenderer.invoke('win:start-drive-scan', params),
  pauseDriveScan: (scanId) => ipcRenderer.invoke('win:pause-drive-scan', scanId),
  resumeDriveScan: (scanId) => ipcRenderer.invoke('win:resume-drive-scan', scanId),
  cancelDriveScan: (scanId) => ipcRenderer.invoke('win:cancel-drive-scan', scanId),
  onDriveScanProgress: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on('win:drive-scan-progress', listener);
    return () => ipcRenderer.removeListener('win:drive-scan-progress', listener);
  },
  onDriveScanBatch: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on('win:drive-scan-batch', listener);
    return () => ipcRenderer.removeListener('win:drive-scan-batch', listener);
  },
  onDriveScanCrcBatch: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on('win:drive-scan-crc-batch', listener);
    return () => ipcRenderer.removeListener('win:drive-scan-crc-batch', listener);
  },
  recoverFilesToFolder: (params) => ipcRenderer.invoke('win:recover-files', params),
  saveTextReport: (params) => ipcRenderer.invoke('win:save-text-report', params),
  saveBinaryFile: (params) => ipcRenderer.invoke('win:save-binary-file', params),
});
