const backupEngine = require('./backup-engine');
const retention = require('./retention');
const store = require('./crypto-store');
const logger = require('./logger');

// Determine le type de sauvegarde a jouer pour le prochain declenchement
// AUTOMATIQUE d'un job (horaire planifie ou "Sauvegarder puis eteindre") :
// le type de sauvegarde par defaut du job, sauf dans deux cas ou une
// complete est forcee pour demarrer/redemarrer un cycle :
//   1. Aucune complete n'existe encore (premier lancement, ou historique
//      remis a zero) - une incrementielle/differentielle n'a alors rien a
//      referencer.
//   2. Le cycle en cours a deja atteint son nombre d'intermediaires a
//      conserver (job.retention.keepIntermediates) - le cycle est considere
//      termine, on en redemarre un nouveau (l'ancien sera purge par
//      retention.cleanupOldCycles s'il depasse keepCycles, voir
//      backup-engine.runBackup).
// Les lancements manuels (boutons Complete/Incrementielle/Differentielle)
// ne passent jamais par cette fonction : ils gardent leur type explicitement
// choisi (et echouent avec un message clair dans le cas 1, voir
// backup-engine.runBackup).
function nextBackupTypeForJob(job) {
  const type = job.defaultBackupType || 'complete';
  if (type === 'complete') return type;

  const history = backupEngine.getHistory(job.id);
  const cycles = retention.buildCycles(history);
  if (cycles.length === 0) return 'complete';

  const currentCycle = cycles[cycles.length - 1];
  const keepIntermediates = job.retention?.keepIntermediates || 6;
  if (currentCycle.dependents.length >= keepIntermediates) return 'complete';

  return type;
}

// Enchaine une liste de jobs deja resolus, dans l'ordre. Ne s'arrete pas au
// premier echec (les autres jobs restent utiles a essayer - un souci sur
// l'un n'a a priori rien a voir avec la capacite des autres a reussir), mais
// rien ne doit passer inapercu : un resultat consolide `{ ok, results }` a
// la fin, ok=true seulement si TOUT a reussi. Partagee entre
// runShutdownBackupJobs (selection par "includeInShutdownBackup") et
// runFolder (selection par les jobs d'un dossier, dans leur ordre de
// stockage) - c'est la meme logique d'enchainement/isolation des echecs dans
// les deux cas.
//
// folderCancelToken (optionnel) : verifie AVANT chaque job - permet d'arreter
// toute la sequence (pas juste le job en cours) suite a une demande d'arret
// explicite (voir requestFolderCancel). Simplement annuler le job en cours
// (backupEngine.requestCancel) ne suffirait pas : sans ce controle, la boucle
// enchainerait quand meme sur le job suivant juste apres, puisqu'un echec de
// job (annulation comprise) est deja normalement absorbe pour continuer la
// sequence.
async function runJobSequence(jobs, onProgress = () => {}, folderCancelToken = null) {
  const results = [];
  let stopped = false;
  for (const job of jobs) {
    if (folderCancelToken?.cancelled) {
      stopped = true;
      logger.warn(`Sequence arretee par l'utilisateur - ${jobs.length - results.length} job(s) restant(s) non lance(s).`);
      break;
    }
    const backupType = nextBackupTypeForJob(job);
    onProgress({ phase: 'job-start', jobId: job.id, jobName: job.name, backupType });
    try {
      const result = await backupEngine.runBackup(job.id, backupType, (progress) => {
        onProgress({ phase: 'job-progress', jobId: job.id, jobName: job.name, progress });
      });
      results.push({ jobId: job.id, jobName: job.name, backupType, ok: true, ...result });
    } catch (err) {
      results.push({ jobId: job.id, jobName: job.name, backupType, ok: false, error: err.message });
    }
    onProgress({ phase: 'job-done', jobId: job.id, jobName: job.name });
  }

  return { ok: !stopped && results.every((r) => r.ok), stopped, results };
}

// Selectionne les jobs a lancer : ceux coches individuellement, plus ceux
// des dossiers coches (dans l'ordre de chaque dossier - un dossier existe
// justement pour imposer un ordre entre ses jobs, ex: dump de base avant les
// fichiers qui en dependent). Les dossiers sont resolus en premier pour que
// leur ordre interne prime ; un job present dans un dossier coche ET coche
// individuellement n'est lance qu'une fois (a sa premiere occurrence) - un
// job ne peut plus appartenir qu'a un seul dossier a la fois (contrairement
// a l'ancien modele de chaines), donc le seul doublon possible est celui-ci.
function collectShutdownBackupJobs() {
  const allJobs = store.listJobs();
  const folders = store.listFolders().filter((f) => f.includeInShutdownBackup);

  const seen = new Set();
  const jobs = [];
  for (const folder of folders) {
    for (const job of allJobs) {
      if (job.folderId === folder.id && !seen.has(job.id)) {
        seen.add(job.id);
        jobs.push(job);
      }
    }
  }
  for (const job of allJobs) {
    if (job.includeInShutdownBackup && !seen.has(job.id)) {
      seen.add(job.id);
      jobs.push(job);
    }
  }
  return jobs;
}

async function runShutdownBackupJobs(onProgress = () => {}) {
  const jobs = collectShutdownBackupJobs();
  if (jobs.length === 0) {
    return { ok: false, error: 'Aucune sauvegarde ni dossier n\'est inclus dans "Sauvegarder puis eteindre".', results: [] };
  }
  return runJobSequence(jobs, onProgress);
}

// Jeton d'arret dedie aux dossiers, separe de activeCancelToken (backup-engine,
// un seul job a la fois) : arreter un dossier doit interrompre non seulement
// le job en cours mais aussi empecher les suivants de demarrer - deux choses
// que le jeton d'un seul job ne peut pas exprimer a lui seul.
let activeFolderCancelToken = null;

function requestFolderCancel() {
  if (activeFolderCancelToken) activeFolderCancelToken.cancelled = true;
  // Interrompt tout de suite le job actuellement en cours (meme mecanisme
  // qu'un arret de job seul) - sinon "arreter le dossier" attendrait la fin
  // complete du transfert en cours avant de s'arreter, ce qui peut prendre
  // tres longtemps sur un gros job.
  backupEngine.requestCancel();
}

// Enchaine les jobs d'un dossier, dans leur ordre de stockage (voir
// crypto-store.moveJob). Un dossier vide (plus aucun job ne le reference,
// ex: tous deplaces ailleurs depuis) echoue proprement plutot que de
// "reussir" sans avoir rien fait.
async function runFolder(folderId, onProgress = () => {}) {
  store.getFolder(folderId); // leve "Dossier introuvable" si supprime depuis
  const jobs = store.listJobs().filter((j) => j.folderId === folderId);
  if (jobs.length === 0) {
    return { ok: false, error: 'Ce dossier ne contient plus aucune sauvegarde.', results: [] };
  }
  const folderCancelToken = { cancelled: false };
  activeFolderCancelToken = folderCancelToken;
  try {
    return await runJobSequence(jobs, onProgress, folderCancelToken);
  } finally {
    if (activeFolderCancelToken === folderCancelToken) activeFolderCancelToken = null;
  }
}

module.exports = { nextBackupTypeForJob, runShutdownBackupJobs, runFolder, requestFolderCancel };
