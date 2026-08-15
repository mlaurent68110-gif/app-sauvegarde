const store = require('./crypto-store');
const backupEngine = require('./backup-engine');

// Statistiques du tableau de bord d'accueil : etat actuel de chaque
// sauvegarde (base sur son dernier run reussi), agrege pour une vue globale.
//
// "A corriger" ne compte que le DERNIER run de chaque job (pas tout
// l'historique) : un echec ponctuel d'il y a un mois, depuis corrige par des
// runs reussis, n'a plus rien a "corriger" - seul l'etat actuel compte. On
// distingue aussi deux niveaux de gravite tres differents :
//   - "error" : le run a reellement echoue (reseau, permissions, exception...).
//   - "interrupted" : arret volontaire de l'utilisateur ou coupure de
//     l'appli en cours de transfert (voir backup-engine.reconcileInterruptedRuns) -
//     pas un echec a proprement parler, juste une reprise a relancer.
function getDashboardStats() {
  const jobs = store.listJobs();

  let totalBytes = 0;
  let lastBackupAt = null;
  let failedJobs = 0;
  let interruptedJobs = 0;
  const attentionJobs = [];
  const perJob = [];

  for (const job of jobs) {
    const history = backupEngine.getHistory(job.id);
    const lastSuccess = [...history].reverse().find((r) => r.status === 'success');
    const lastRun = history[history.length - 1];

    let jobBytes = 0;
    let jobLastAt = null;
    if (lastSuccess) {
      const manifest = backupEngine.readManifest(job.id, lastSuccess.runId);
      const files = Object.values(manifest.files);
      jobBytes = files.reduce((sum, f) => sum + f.size, 0);
      jobLastAt = lastSuccess.createdAt;
      if (!lastBackupAt || jobLastAt > lastBackupAt) lastBackupAt = jobLastAt;
    }

    if (lastRun && (lastRun.status === 'error' || lastRun.status === 'interrupted')) {
      if (lastRun.status === 'error') failedJobs++;
      else interruptedJobs++;
      attentionJobs.push({
        jobId: job.id,
        jobName: job.name,
        status: lastRun.status,
        error: lastRun.error || null,
      });
    }

    totalBytes += jobBytes;

    perJob.push({
      id: job.id,
      name: job.name,
      favorite: Boolean(job.favorite),
      lastBackupAt: jobLastAt,
      totalBytes: jobBytes,
    });
  }

  return {
    totalJobs: jobs.length,
    totalBytes,
    lastBackupAt,
    failedJobs,
    interruptedJobs,
    attentionJobs,
    perJob,
  };
}

module.exports = { getDashboardStats };
