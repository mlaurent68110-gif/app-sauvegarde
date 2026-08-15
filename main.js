const { app, BrowserWindow, Menu, ipcMain, dialog, shell, Notification } = require('electron');
const path = require('path');
const { execFile } = require('child_process');

const store = require('./src/crypto-store');
const transport = require('./src/transport');
const backupEngine = require('./src/backup-engine');
const retention = require('./src/retention');
const restoreEngine = require('./src/restore-engine');
const integrityCheck = require('./src/integrity-check');
const stats = require('./src/stats');
const logger = require('./src/logger');
const scheduler = require('./src/scheduler');
const taskScheduler = require('./src/task-scheduler');
const { getInvocation } = require('./src/app-invocation');

process.on('uncaughtException', (err) => {
  logger.error(`Exception non capturee (processus principal) : ${err.stack || err.message}`);
});

process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.stack || reason.message : String(reason);
  logger.error(`Promesse rejetee sans gestionnaire (processus principal) : ${message}`);
});

// Invocation depuis le Planificateur de taches Windows (sans fenetre) ou
// depuis le raccourci Bureau "Sauvegarder puis eteindre" (avec fenetre, pour
// afficher la modale d'avertissement et la progression comme dans l'appli).
const scheduledJobArg = process.argv.find((a) => a.startsWith('--run-scheduled-job='));
const scheduledJobId = scheduledJobArg ? scheduledJobArg.slice('--run-scheduled-job='.length) : null;
// Le flag CLI garde son nom historique "--run-scheduled-chain=" (les
// dossiers remplacent les chaines cote appli, mais ce flag est invoque par
// des taches planifiees Windows deja creees - le renommer casserait leur
// declenchement tant qu'elles n'ont pas ete resynchronisees, voir
// src/task-scheduler.js qui garde le meme prefixe de tache pour la meme
// raison).
const scheduledFolderArg = process.argv.find((a) => a.startsWith('--run-scheduled-chain='));
const scheduledFolderId = scheduledFolderArg ? scheduledFolderArg.slice('--run-scheduled-chain='.length) : null;
const isShutdownBackupRun = process.argv.includes('--run-shutdown-backup');

function notify(title, body) {
  if (!Notification.isSupported()) return;
  new Notification({ title, body }).show();
}

function shutdownComputer() {
  logger.info('Extinction du PC demandee (fin de "Sauvegarder puis eteindre").');
  execFile('shutdown', ['/s', '/t', '5'], (err) => {
    if (err) logger.error(`Commande d'extinction en echec : ${err.message}`);
  });
}

// Barre de menu par defaut d'Electron (File/Edit/View/Window/Help) : purement
// residuelle (raccourcis de dev - reload, devtools...), sans utilite ni
// coherence graphique pour cette appli grand public qui a sa propre UI. On la
// retire globalement plutot que de la masquer (setMenuBarVisibility) - sinon
// elle reste accessible via la touche Alt.
Menu.setApplicationMenu(null);

let mainWindow = null;

function createWindow(autoRunShutdownBackup = false) {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 750,
    icon: path.join(__dirname, 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Les erreurs JS du renderer (page blanche, bouton mort...) ne remontent
  // nulle part par defaut - on les journalise ici pour pouvoir diagnostiquer
  // sans avoir a rouvrir les DevTools a chaque fois.
  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    if (level >= 2) logger.error(`[renderer console] ${message} (${sourceId}:${line})`);
  });
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    logger.error(`[renderer did-fail-load] ${errorCode} ${errorDescription} ${validatedURL}`);
  });
  mainWindow.webContents.on('render-process-gone', (event, details) => {
    logger.error(`[renderer process gone] ${JSON.stringify(details)}`);
  });

  mainWindow.loadFile(
    path.join(__dirname, 'renderer', 'index.html'),
    // Signale au renderer de lancer automatiquement "Sauvegarder puis
    // eteindre" (avec sa modale d'avertissement et sa progression), pour que
    // le raccourci Bureau offre le meme retour visuel qu'un clic dans l'appli
    // plutot qu'un lancement silencieux en arriere-plan.
    autoRunShutdownBackup ? { query: { autorun: 'shutdown-backup' } } : undefined
  );
}

app.whenReady().then(async () => {
  if (scheduledJobId) {
    logger.info(`Lancement planifie (Planificateur de taches Windows) - jobId=${scheduledJobId}.`);
    await runScheduledJobHeadless(scheduledJobId);
    app.quit();
    return;
  }

  if (scheduledFolderId) {
    logger.info(`Lancement planifie (dossier, Planificateur de taches Windows) - folderId=${scheduledFolderId}.`);
    await runScheduledFolderHeadless(scheduledFolderId);
    app.quit();
    return;
  }

  logger.info(isShutdownBackupRun
    ? 'Lancement de "Sauvegarder puis eteindre" (raccourci Bureau).'
    : 'Application demarree.');
  backupEngine.reconcileInterruptedRuns();
  createWindow(isShutdownBackupRun);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// ---------------------------------------------------------------------------
// Lancement en arriere-plan (Planificateur de taches Windows) - pas de
// fenetre, feedback via notification systeme uniquement.
// ---------------------------------------------------------------------------

async function runScheduledJobHeadless(jobId) {
  try {
    const job = store.getJob(jobId);
    const backupType = scheduler.nextBackupTypeForJob(job);
    const result = await backupEngine.runBackup(jobId, backupType, () => {});
    notify('Sauvegarde planifiee terminee', `"${job.name}" (${backupType}) - ${result.run.fileCount} fichier(s).`);
  } catch (err) {
    logger.error(`Sauvegarde planifiee en echec - jobId=${jobId} : ${err.stack || err.message}`);
    notify('Sauvegarde planifiee en echec', err.message);
  }
}

// Une seule notification consolidee pour tout le dossier (pas une par job) -
// voir scheduler.runFolder : un echec sur un job n'interrompt pas les
// suivants, donc le seul moment ou rien ne doit passer inapercu, c'est ce
// resume final.
async function runScheduledFolderHeadless(folderId) {
  try {
    const folder = store.getFolder(folderId);
    const outcome = await scheduler.runFolder(folderId, () => {});
    const okCount = outcome.results.filter((r) => r.ok).length;
    const total = outcome.results.length;
    if (outcome.ok) {
      notify('Dossier de sauvegardes termine', `"${folder.name}" : ${okCount}/${total} reussie(s).`);
    } else {
      const failedNames = outcome.results.filter((r) => !r.ok).map((r) => r.jobName).join(', ');
      notify('Dossier de sauvegardes - echec partiel', `"${folder.name}" : ${okCount}/${total} reussie(s). Echec(s) : ${failedNames}.`);
    }
  } catch (err) {
    logger.error(`Dossier planifie en echec - folderId=${folderId} : ${err.stack || err.message}`);
    notify('Dossier de sauvegardes en echec', err.message);
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ---------------------------------------------------------------------------
// Profils FTP
// ---------------------------------------------------------------------------

ipcMain.handle('list-profiles', () => store.listProfiles());

ipcMain.handle('save-profile', (event, input) => store.saveProfile(input));

ipcMain.handle('delete-profile', (event, profileId) => store.deleteProfile(profileId));

ipcMain.handle('test-connection', async (event, input) => {
  try {
    const profileId = input.profileId || input.id;
    const profile = profileId && !input.password
      ? store.getProfileWithPassword(profileId)
      : input;
    logger.info(`Test de connexion demande - profil="${profile.name || profile.host}" (${profile.type}).`);
    await transport.forProfile(profile).testConnection(profile);
    logger.info(`Test de connexion reussi - profil="${profile.name || profile.host}".`);
    return { ok: true };
  } catch (err) {
    logger.error(`Test de connexion en echec : ${err.stack || err.message}`);
    return { ok: false, error: err.message };
  }
});

// ---------------------------------------------------------------------------
// Parametres globaux
// ---------------------------------------------------------------------------

ipcMain.handle('get-settings', () => store.getSettings());

// "Executer meme poste verrouille/deconnecte" est un reglage unique pour
// toute l'appli (un seul compte Windows sur la machine) - l'enregistrer
// resynchronise donc aussitot TOUTES les sauvegardes/tous les dossiers deja
// planifies (pas seulement celui qu'on est en train d'editer, si on vient de
// #tab-settings) : sinon les taches deja creees garderaient l'ancien
// comportement jusqu'a ce qu'on rouvre et ré-enregistre chacune a la main.
ipcMain.handle('save-settings', async (event, input) => {
  const settings = store.saveSettings(input);
  const resyncErrors = [];
  for (const job of store.listJobs()) {
    if (!job.schedule?.enabled) continue;
    try {
      await taskScheduler.syncJobSchedule(job);
    } catch (err) {
      logger.error(`Resynchronisation de la planification en echec - job="${job.name}" : ${err.stack || err.message}`);
      resyncErrors.push(`${job.name} : ${err.message}`);
    }
  }
  for (const folder of store.listFolders()) {
    if (!folder.schedule?.enabled) continue;
    try {
      await taskScheduler.syncChainSchedule(folder);
    } catch (err) {
      logger.error(`Resynchronisation de la planification en echec - dossier="${folder.name}" : ${err.stack || err.message}`);
      resyncErrors.push(`${folder.name} : ${err.message}`);
    }
  }
  return { settings, resyncErrors };
});

ipcMain.handle('test-windows-credentials', async (event, { windowsUser, windowsPassword }) => {
  try {
    await taskScheduler.testWindowsCredentials(windowsUser, windowsPassword);
    return { ok: true };
  } catch (err) {
    // err.message est deja assaini par task-scheduler.sanitizeExecError -
    // jamais le mot de passe dedans, sur a logguer/remonter tel quel.
    logger.error(`Test des identifiants Windows en echec : ${err.message}`);
    return { ok: false, error: err.message };
  }
});

// ---------------------------------------------------------------------------
// Jobs de sauvegarde
// ---------------------------------------------------------------------------

ipcMain.handle('list-jobs', () => store.listJobs());

ipcMain.handle('save-job', async (event, input) => {
  const job = store.saveJob(input);
  // La synchronisation des taches Windows ne doit pas faire echouer
  // l'enregistrement du job lui-meme : une erreur ici est logguee et
  // renvoyee a part, pas fatale pour le formulaire.
  try {
    await taskScheduler.syncJobSchedule(job);
  } catch (err) {
    logger.error(`Synchronisation de la planification en echec - job="${job.name}" : ${err.stack || err.message}`);
    return { ...job, scheduleSyncError: err.message };
  }
  return job;
});

ipcMain.handle('delete-job', async (event, jobId, options = {}) => {
  await taskScheduler.removeAllTriggersForJob(jobId);
  // Nettoyage optionnel des fichiers deja envoyes sur la destination, avant
  // de retirer le job (et donc son historique/manifestes) - voir
  // retention.deleteAllCycles. Meme evenement de progression que pour
  // delete-cycle (voir plus bas) : cote renderer, le bouton "Supprimer"
  // affiche la progression pendant que l'operation FTP tourne, au lieu de
  // sembler fige.
  const cleanup = options?.deleteBackups
    ? await retention.deleteAllCycles(jobId, { keepMostRecent: Boolean(options.keepLastBackup) }, (progress) => {
        mainWindow?.webContents.send('delete-job-progress', progress);
      })
    : null;
  store.deleteJob(jobId);
  return cleanup;
});

ipcMain.handle('toggle-favorite', (event, jobId) => store.toggleJobFavorite(jobId));

ipcMain.handle('duplicate-job', (event, jobId) => store.duplicateJob(jobId));

ipcMain.handle('move-job', (event, jobId, options) => store.moveJob(jobId, options));

// ---------------------------------------------------------------------------
// Dossiers de sauvegardes
// ---------------------------------------------------------------------------

ipcMain.handle('list-folders', () => store.listFolders());

ipcMain.handle('save-folder', async (event, input) => {
  const folder = store.saveFolder(input);
  // syncChainSchedule/removeAllTriggersForChain (src/task-scheduler.js)
  // gardent leur nom "chain" : ce sont les memes taches Windows qu'avant,
  // meme prefixe, seul l'objet appele "folder" cote appli change de forme
  // (voir la note sur scheduledFolderId plus haut).
  try {
    await taskScheduler.syncChainSchedule(folder);
  } catch (err) {
    logger.error(`Synchronisation de la planification en echec - dossier="${folder.name}" : ${err.stack || err.message}`);
    return { ...folder, scheduleSyncError: err.message };
  }
  return folder;
});

ipcMain.handle('delete-folder', async (event, folderId) => {
  await taskScheduler.removeAllTriggersForChain(folderId);
  store.deleteFolder(folderId);
});

ipcMain.handle('toggle-folder-favorite', (event, folderId) => store.toggleFolderFavorite(folderId));

ipcMain.handle('run-folder', async (event, folderId) => {
  return scheduler.runFolder(folderId, (progress) => {
    mainWindow?.webContents.send('folder-progress', progress);
  });
});

ipcMain.handle('cancel-folder', () => scheduler.requestFolderCancel());

ipcMain.handle('get-dashboard-stats', () => stats.getDashboardStats());

ipcMain.handle('choose-source-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('cancel-backup', () => backupEngine.requestCancel());

ipcMain.handle('run-backup', async (event, { jobId, backupType }) => {
  try {
    const resolvedType = backupType === 'cycle'
      ? scheduler.nextBackupTypeForJob(store.getJob(jobId))
      : backupType;
    const result = await backupEngine.runBackup(jobId, resolvedType, (progress) => {
      mainWindow?.webContents.send('backup-progress', progress);
    });
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: err.message, interrupted: !!err.interrupted };
  }
});

// ---------------------------------------------------------------------------
// Sauvegarder puis eteindre
// ---------------------------------------------------------------------------

ipcMain.handle('run-shutdown-backup', async () => {
  const outcome = await scheduler.runShutdownBackupJobs((progress) => {
    mainWindow?.webContents.send('shutdown-backup-progress', progress);
  });
  if (outcome.ok) shutdownComputer();
  return outcome;
});

ipcMain.handle('create-shutdown-shortcut', () => {
  const { exe, args } = getInvocation('--run-shutdown-backup');
  const argsStr = args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ');
  const shortcutPath = path.join(app.getPath('desktop'), 'Sauvegarder puis eteindre.lnk');
  const created = shell.writeShortcutLink(shortcutPath, 'create', {
    target: exe,
    args: argsStr,
    description: 'Lance les sauvegardes incluses puis eteint le PC',
    icon: exe,
    iconIndex: 0,
  });
  if (!created) throw new Error('La creation du raccourci a echoue.');
  return { ok: true, path: shortcutPath };
});

ipcMain.handle('get-history', (event, jobId) => backupEngine.getHistory(jobId));

ipcMain.handle('get-cycles', (event, jobId) => retention.buildDisplayCycles(backupEngine.getHistory(jobId)));

ipcMain.handle('delete-cycle', async (event, { jobId, fullRunId }) => {
  try {
    const result = await retention.deleteCycle(jobId, fullRunId, (progress) => {
      mainWindow?.webContents.send('delete-cycle-progress', progress);
    });
    return { ok: true, ...result };
  } catch (err) {
    logger.error(`Suppression du cycle en echec - jobId=${jobId}, runId=${fullRunId} : ${err.stack || err.message}`);
    return { ok: false, error: err.message };
  }
});

// ---------------------------------------------------------------------------
// Restauration
// ---------------------------------------------------------------------------

ipcMain.handle('get-restore-tree', (event, { jobId, runId }) => {
  try {
    return { ok: true, tree: restoreEngine.buildRestoreTree(jobId, runId) };
  } catch (err) {
    // Chaine cassee : un run intermediaire dont depend celui-ci a ete
    // retire de l'historique (ex: suppression de cycle partiellement en
    // echec - voir retention.forgetRuns) et son manifeste local n'existe
    // plus. Sans ce catch, l'erreur remontait non geree jusqu'au clic
    // "Restaurer" cote renderer, qui restait bloque indefiniment sur
    // "Chargement de l'arborescence…" sans aucun message.
    logger.error(`Chargement de l'arborescence de restauration en echec - jobId=${jobId}, runId=${runId} : ${err.stack || err.message}`);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('check-integrity', async (event, { jobId, runId }) => {
  try {
    const result = await integrityCheck.checkIntegrity(jobId, runId);
    return { ok: true, ...result };
  } catch (err) {
    logger.error(`Verification d'integrite en echec - jobId=${jobId}, runId=${runId} : ${err.stack || err.message}`);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('restore-run', async (event, { jobId, runId, mode, fileKeys }) => {
  try {
    const result = await restoreEngine.restoreRun(jobId, runId, mode, fileKeys, (progress) => {
      mainWindow?.webContents.send('restore-progress', progress);
    });
    if (result.destinationRoot) {
      shell.openPath(result.destinationRoot);
    }
    return { ok: true, ...result };
  } catch (err) {
    logger.error(`Restauration en echec - jobId=${jobId}, runId=${runId} : ${err.stack || err.message}`);
    return { ok: false, error: err.message };
  }
});
