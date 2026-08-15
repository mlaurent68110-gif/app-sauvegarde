const path = require('path');

const store = require('./crypto-store');
const transport = require('./transport');
const restoreEngine = require('./restore-engine');
const logger = require('./logger');

// Controle "leger" d'une sauvegarde deja effectuee : existence + taille de
// chaque fichier attendu cote distant, comparees a ce que le manifeste
// enregistre - pas de retelechargement/re-hash du contenu (aussi couteux
// qu'une restauration complete, volontairement hors scope ici). Suffit a
// detecter l'essentiel : suppression accidentelle cote serveur, transfert
// tronque passe inapercu.
//
// buildOwnership() (restore-engine.js) donne deja, pour n'importe quel run
// (complet, differentiel ou incremental), la liste exacte des fichiers
// attendus avec leur taille et leur emplacement distant reel - c'est la
// meme fonction qui sert a la restauration.
async function checkIntegrity(jobId, runId) {
  const job = store.getJob(jobId);
  const profile = store.getJobProfile(job);
  const ftp = transport.forProfile(profile);
  const ownership = restoreEngine.buildOwnership(jobId, runId);

  // Regroupe les fichiers attendus par dossier distant reel (remoteFolder +
  // label + sous-dossier deduit de relPath), pour ne lister chaque dossier
  // qu'une seule fois plutot qu'un aller-retour par fichier.
  const byDir = new Map();
  for (const owner of Object.values(ownership)) {
    const relDir = path.posix.dirname(owner.relPath);
    const dir = ftp.joinRemote(owner.remoteFolder, owner.label || '', relDir === '.' ? '' : relDir);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(owner);
  }

  const missing = [];
  const sizeMismatch = [];
  let checkedCount = 0;

  const client = await ftp.connect(profile);
  try {
    for (const [dir, owners] of byDir.entries()) {
      let listing;
      try {
        listing = await ftp.listRemoteDir(client, dir);
      } catch (err) {
        // Dossier distant introuvable (supprime cote serveur, cycle purge
        // manuellement...) : tous les fichiers qui devaient s'y trouver sont
        // manquants, plutot que de faire echouer tout le controle pour un
        // seul dossier absent.
        for (const owner of owners) missing.push(owner.relPath);
        checkedCount += owners.length;
        logger.warn(`Verification d'integrite : dossier distant introuvable "${dir}" - ${err.message}`);
        continue;
      }
      const byName = new Map(listing.filter((e) => e.isFile).map((e) => [e.name, e]));
      for (const owner of owners) {
        checkedCount++;
        const baseName = path.posix.basename(owner.relPath);
        const remoteEntry = byName.get(baseName);
        if (!remoteEntry) {
          missing.push(owner.relPath);
        } else if (remoteEntry.size !== null && remoteEntry.size !== owner.size) {
          sizeMismatch.push({ relPath: owner.relPath, expected: owner.size, actual: remoteEntry.size });
        }
      }
    }
  } finally {
    client.close();
  }

  // Nomme "intact" (pas "ok") : le handler IPC (main.js) fait deja
  // { ok: true, ...result } pour signaler que L'APPEL a reussi - un champ
  // "ok" ici entrerait en collision avec lui (et l'ecraserait via le spread)
  // au lieu de porter un sens distinct ("l'appel a marche" vs "la sauvegarde
  // est intacte").
  const intact = missing.length === 0 && sizeMismatch.length === 0;
  logger.info(
    `Verification d'integrite "${job.name}" - runId=${runId} : ${checkedCount} fichier(s) controle(s), ` +
    `${missing.length} manquant(s), ${sizeMismatch.length} taille(s) incoherente(s).`
  );
  return { checkedCount, missing, sizeMismatch, intact };
}

module.exports = { checkIntegrity };
