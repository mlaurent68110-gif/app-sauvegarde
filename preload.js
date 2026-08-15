const { contextBridge, ipcRenderer } = require('electron');

// -----------------------------------------------------------------------
// API exposee au renderer de maniere securisee (pas d'acces direct a
// Node/Electron depuis renderer.js).
// -----------------------------------------------------------------------
contextBridge.exposeInMainWorld('backupAPI', {
  listProfiles: () => ipcRenderer.invoke('list-profiles'),
  saveProfile: (profile) => ipcRenderer.invoke('save-profile', profile),
  deleteProfile: (profileId) => ipcRenderer.invoke('delete-profile', profileId),
  testConnection: (profile) => ipcRenderer.invoke('test-connection', profile),

  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  testWindowsCredentials: (windowsUser, windowsPassword) =>
    ipcRenderer.invoke('test-windows-credentials', { windowsUser, windowsPassword }),

  listJobs: () => ipcRenderer.invoke('list-jobs'),
  saveJob: (job) => ipcRenderer.invoke('save-job', job),
  deleteJob: (jobId, options) => ipcRenderer.invoke('delete-job', jobId, options),
  onDeleteJobProgress: (callback) => {
    ipcRenderer.on('delete-job-progress', (event, data) => callback(data));
  },
  toggleFavorite: (jobId) => ipcRenderer.invoke('toggle-favorite', jobId),
  duplicateJob: (jobId) => ipcRenderer.invoke('duplicate-job', jobId),
  moveJob: (jobId, options) => ipcRenderer.invoke('move-job', jobId, options),
  chooseSourceFolder: () => ipcRenderer.invoke('choose-source-folder'),
  getDashboardStats: () => ipcRenderer.invoke('get-dashboard-stats'),

  runBackup: (jobId, backupType) => ipcRenderer.invoke('run-backup', { jobId, backupType }),
  cancelBackup: () => ipcRenderer.invoke('cancel-backup'),
  getHistory: (jobId) => ipcRenderer.invoke('get-history', jobId),
  getCycles: (jobId) => ipcRenderer.invoke('get-cycles', jobId),
  deleteCycle: (jobId, fullRunId) => ipcRenderer.invoke('delete-cycle', { jobId, fullRunId }),
  onDeleteCycleProgress: (callback) => {
    ipcRenderer.on('delete-cycle-progress', (event, data) => callback(data));
  },

  getRestoreTree: (jobId, runId) => ipcRenderer.invoke('get-restore-tree', { jobId, runId }),
  checkIntegrity: (jobId, runId) => ipcRenderer.invoke('check-integrity', { jobId, runId }),
  restoreRun: (jobId, runId, mode, fileKeys) => ipcRenderer.invoke('restore-run', { jobId, runId, mode, fileKeys }),
  onRestoreProgress: (callback) => {
    ipcRenderer.on('restore-progress', (event, data) => callback(data));
  },

  onBackupProgress: (callback) => {
    ipcRenderer.on('backup-progress', (event, data) => callback(data));
  },

  runShutdownBackup: () => ipcRenderer.invoke('run-shutdown-backup'),
  createShutdownShortcut: () => ipcRenderer.invoke('create-shutdown-shortcut'),
  onShutdownBackupProgress: (callback) => {
    ipcRenderer.on('shutdown-backup-progress', (event, data) => callback(data));
  },

  listFolders: () => ipcRenderer.invoke('list-folders'),
  saveFolder: (folder) => ipcRenderer.invoke('save-folder', folder),
  deleteFolder: (folderId) => ipcRenderer.invoke('delete-folder', folderId),
  toggleFolderFavorite: (folderId) => ipcRenderer.invoke('toggle-folder-favorite', folderId),
  runFolder: (folderId) => ipcRenderer.invoke('run-folder', folderId),
  cancelFolder: () => ipcRenderer.invoke('cancel-folder'),
  onFolderProgress: (callback) => {
    ipcRenderer.on('folder-progress', (event, data) => callback(data));
  },
});
