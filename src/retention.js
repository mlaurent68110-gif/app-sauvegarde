const fs = require('fs');
const path = require('path');

const store = require('./crypto-store');
const transport = require('./transport');

function historyPath(jobId) {
  return path.join(store.jobsDataDir(jobId), 'history.json');
}

function readHistory(jobId) {
  const p = historyPath(jobId);
  if (!fs.existsSync(p)) return [];
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {
    return [];
  }
}

function writeHistory(jobId, history) {
  fs.writeFileSync(historyPath(jobId), JSON.stringify(history, null, 2), 'utf-8');
}

// Un cycle = une sauvegarde complete + toutes les differentielles/incrementielles
// qui en dependent, jusqu'a la complete suivante. N'utilise que les runs reussis
// - sert de base a la politique de retention automatique.
function buildCycles(history) {
  const cycles = [];
  let current = null;
  for (const run of history) {
    if (run.status !== 'success') continue;
    if (run.type === 'complete') {
      current = { fullRun: run, dependents: [] };
      cycles.push(current);
    } else if (current) {
      current.dependents.push(run);
    }
  }
  return cycles;
}

// Meme regroupement, mais garde aussi les runs en erreur - utilise pour
// l'affichage dans l'historique et pour la suppression manuelle d'un cycle.
function buildDisplayCycles(history) {
  const cycles = [];
  let current = null;
  for (const run of history) {
    if (run.type === 'complete') {
      current = { fullRun: run, dependents: [] };
      cycles.push(current);
    } else if (current) {
      current.dependents.push(run);
    } else {
      cycles.push({ fullRun: run, dependents: [], orphan: true });
    }
  }
  return cycles;
}

// Un dossier distant deja absent (supprime a la main, via un client FTP ou
// l'explorateur de fichiers par exemple) n'est pas une erreur : on considere
// que le resultat souhaite est deja atteint. Les deux transports remontent
// des formes d'erreur differentes : codes FTP numeriques (550/450), ou code
// Node "ENOENT" pour le transport reseau (fs).
function isAlreadyGoneError(err) {
  if (err.code === 'ENOENT') return true;
  return typeof err.code === 'number' && (err.code === 550 || err.code === 450);
}

// onProgress (optionnel) : appele avant chaque dossier, pour que l'UI
// puisse afficher qu'un travail est en cours (voir deleteCycle) - supprimer
// plusieurs dossiers distants un par un peut prendre un moment, surtout en
// FTP ou chaque dossier implique de lister puis supprimer ses fichiers un a
// un ; sans ca, l'appli semble figee pendant l'operation, comme c'etait deja
// le cas pour l'ouverture de connexion (voir onProgress 'connect-start').
async function removeCycleFolders(ftp, client, runs, onProgress = () => {}) {
  const removedRunIds = new Set();
  const errors = [];
  let done = 0;
  for (const run of runs) {
    onProgress({ current: done, total: runs.length, remoteFolder: run.remoteFolder });
    try {
      await ftp.removeRemoteDir(client, run.remoteFolder);
      removedRunIds.add(run.runId);
    } catch (err) {
      if (isAlreadyGoneError(err)) {
        removedRunIds.add(run.runId);
      } else {
        errors.push(`${run.remoteFolder} : ${err.message}`);
      }
    }
    done++;
    onProgress({ current: done, total: runs.length, remoteFolder: run.remoteFolder });
  }
  return { removedRunIds, errors };
}

function forgetRuns(jobId, history, removedRunIds) {
  if (removedRunIds.size === 0) return;
  writeHistory(jobId, history.filter((run) => !removedRunIds.has(run.runId)));
  for (const runId of removedRunIds) {
    fs.rmSync(path.join(store.jobsDataDir(jobId), 'manifests', `${runId}.json`), { force: true });
  }
}

// Supprime les cycles complets les plus anciens qui depassent la politique de
// retention du job (nombre de cycles a garder et/ou age max). Ne supprime
// jamais a l'interieur d'un cycle, et jamais le cycle le plus recent.
async function cleanupOldCycles(jobId) {
  const job = store.getJob(jobId);
  const profile = store.getJobProfile(job);
  const ftp = transport.forProfile(profile);
  const history = readHistory(jobId);
  const cycles = buildCycles(history);

  const keepCycles = Math.max(1, job.retention?.keepCycles || 3);
  const maxAgeDays = job.retention?.maxAgeDays || null;
  const now = Date.now();

  const toPurge = cycles.filter((cycle, index) => {
    const isMostRecent = index === cycles.length - 1;
    if (isMostRecent) return false;
    const isBeyondCount = index < cycles.length - keepCycles;
    const ageDays = (now - new Date(cycle.fullRun.createdAt).getTime()) / (1000 * 60 * 60 * 24);
    const isTooOld = maxAgeDays ? ageDays > maxAgeDays : false;
    return isBeyondCount || isTooOld;
  });

  if (toPurge.length === 0) return { purgedCycles: 0, purgedRuns: 0, errors: [] };

  // Chaque dossier est supprime independamment : si l'un echoue (ex: compte
  // FTP sans droit de suppression), on ne bloque pas les autres et on ne fait
  // pas echouer toute la sauvegarde pour autant - l'upload, lui, a reussi.
  const client = await ftp.connect(profile);
  let removedRunIds, errors;
  try {
    const allRuns = toPurge.flatMap((c) => [c.fullRun, ...c.dependents]);
    ({ removedRunIds, errors } = await removeCycleFolders(ftp, client, allRuns));
  } finally {
    client.close();
  }

  forgetRuns(jobId, history, removedRunIds);

  const purgedCycles = toPurge.filter((cycle) =>
    [cycle.fullRun, ...cycle.dependents].every((r) => removedRunIds.has(r.runId))
  ).length;

  return { purgedCycles, purgedRuns: removedRunIds.size, errors };
}

// Suppression manuelle d'un cycle choisi par l'utilisateur depuis l'historique.
// Principe : on ne retire un run de l'historique que si on a la certitude que
// son dossier distant est reellement supprime ou deja absent (voir
// isAlreadyGoneError). Si cette verification est impossible (connexion
// injoignable, erreur ambigue renvoyee par le serveur...), on prefere
// bloquer plutot que de faire disparaitre la seule trace qui rappelle qu'un
// dossier distant reste peut-etre a nettoyer manuellement.
async function deleteCycle(jobId, fullRunId, onProgress = () => {}) {
  const job = store.getJob(jobId);
  const profile = store.getJobProfile(job);
  const ftp = transport.forProfile(profile);
  const history = readHistory(jobId);
  const cycles = buildDisplayCycles(history);
  const cycle = cycles.find((c) => c.fullRun.runId === fullRunId);
  if (!cycle) throw new Error('Cycle introuvable.');

  const runs = [cycle.fullRun, ...cycle.dependents];

  let client;
  try {
    client = await ftp.connect(profile);
  } catch (err) {
    throw new Error(
      `Connexion impossible : on ne peut pas verifier si le(s) dossier(s) distant(s) existe(nt) encore. ` +
      `Rien n'a ete supprime. (${err.message})`
    );
  }

  let removedRunIds, errors;
  try {
    ({ removedRunIds, errors } = await removeCycleFolders(ftp, client, runs, onProgress));
  } finally {
    client.close();
  }

  forgetRuns(jobId, history, removedRunIds);

  return { deletedRuns: removedRunIds.size, totalRuns: runs.length, errors };
}

// Suppression de tous les cycles d'un job en une fois, avec la possibilite de
// garder le plus recent - utilisee quand l'utilisateur supprime le job
// lui-meme et choisit s'il veut conserver une derniere copie de secours sur
// la destination ou tout nettoyer. Contrairement a deleteCycle(), une
// connexion injoignable ne bloque pas l'operation (le job est de toute facon
// sur le point d'etre retire de l'appli) : on remonte simplement l'erreur
// pour que l'utilisateur sache qu'il reste peut-etre des dossiers a nettoyer
// manuellement.
async function deleteAllCycles(jobId, { keepMostRecent = false } = {}, onProgress = () => {}) {
  const job = store.getJob(jobId);
  const profile = store.getJobProfile(job);
  const ftp = transport.forProfile(profile);
  const history = readHistory(jobId);
  const cycles = buildDisplayCycles(history);

  // Le cycle le plus recent est toujours le dernier de la liste (voir
  // cleanupOldCycles).
  const toPurge = keepMostRecent ? cycles.slice(0, -1) : cycles;
  const runs = toPurge.flatMap((c) => [c.fullRun, ...c.dependents]);
  if (runs.length === 0) return { deletedRuns: 0, totalRuns: 0, errors: [] };

  let client;
  try {
    client = await ftp.connect(profile);
  } catch (err) {
    return {
      deletedRuns: 0,
      totalRuns: runs.length,
      errors: [`Connexion impossible, rien n'a ete supprime sur la destination : ${err.message}`],
    };
  }

  let removedRunIds, errors;
  try {
    ({ removedRunIds, errors } = await removeCycleFolders(ftp, client, runs, onProgress));
  } finally {
    client.close();
  }

  forgetRuns(jobId, history, removedRunIds);

  return { deletedRuns: removedRunIds.size, totalRuns: runs.length, errors };
}

module.exports = { cleanupOldCycles, buildCycles, buildDisplayCycles, deleteCycle, deleteAllCycles };
