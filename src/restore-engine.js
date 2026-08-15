const os = require('os');
const path = require('path');

const store = require('./crypto-store');
const transport = require('./transport');
const backupEngine = require('./backup-engine');
const { runWithConcurrency, openClientPool } = require('./concurrency');
const logger = require('./logger');

const DOWNLOAD_CONCURRENCY = 4;

// Meme logique que backup-engine.js pour l'envoi : au-dela de ce poids, un
// fichier est telecharge seul (pas en parallele avec d'autres gros
// fichiers) - la bande passante est deja le facteur limitant, les mettre en
// concurrence ne fait que se la disputer entre connexions sans gain reel.
const LARGE_FILE_THRESHOLD = 500 * 1024 * 1024;
const DOWNLOAD_MAX_ATTEMPTS = 3;
const DOWNLOAD_RETRY_DELAY_MS = 2000;
const PROGRESS_EMIT_INTERVAL_MS = 300;

async function downloadWithRetry(ftp, client, remoteFull, localPath, onBytes, label) {
  for (let attempt = 1; attempt <= DOWNLOAD_MAX_ATTEMPTS; attempt++) {
    try {
      await ftp.downloadFile(client, remoteFull, localPath, onBytes);
      return;
    } catch (err) {
      if (attempt === DOWNLOAD_MAX_ATTEMPTS) throw err;
      logger.warn(`Telechargement de "${label}" en echec (tentative ${attempt}/${DOWNLOAD_MAX_ATTEMPTS}) : ${err.message}. Nouvel essai dans ${DOWNLOAD_RETRY_DELAY_MS / 1000}s...`);
      await new Promise((resolve) => setTimeout(resolve, DOWNLOAD_RETRY_DELAY_MS));
    }
  }
}

// Les sauvegardes faites avant le support multi-sources ont un manifeste au
// format "cheminRelatif -> {size, mtimeMs, hash}" (pas de sourceId/relPath par
// fichier), et les fichiers etaient uploades directement sous le dossier du
// run, sans sous-dossier par source. On normalise ici vers le format actuel
// pour que la restauration fonctionne aussi sur ces anciens runs.
//
// Autre cas transitoire : des runs multi-sources faits avant que le manifeste
// ne memorise lui-meme les etiquettes de dossier utilisees (sourceLabels). On
// les recalcule alors a partir des sources actuelles du job - fiable tant que
// les sources n'ont pas ete reordonnees depuis.
function normalizeRun(run, job, legacySourceId, fallbackLabels) {
  const isLegacy = Object.values(run.files).some((info) => info.relPath === undefined);
  if (isLegacy) {
    const files = {};
    for (const [relPath, info] of Object.entries(run.files)) {
      files[`${legacySourceId}::${relPath}`] = { sourceId: legacySourceId, relPath, ...info };
    }
    return { ...run, files, sourceLabels: { [legacySourceId]: '' } };
  }
  if (!run.sourceLabels) {
    return { ...run, sourceLabels: fallbackLabels };
  }
  return run;
}

// Reconstitue, pour un run cible (complete, differentielle ou incrementielle),
// la liste des fichiers qui doivent exister a ce moment-la et le run distant
// qui contient reellement leurs octets (une differentielle/incrementielle ne
// reuploade que ce qui a change, le reste vient d'un run plus ancien).
function buildOwnership(jobId, targetRunId) {
  const job = store.getJob(jobId);
  const legacySourceId = job.sourcePaths[0]?.id;
  const fallbackLabels = Object.fromEntries(backupEngine.buildSourceLabels(job.sourcePaths));
  const readAndNormalize = (runId) =>
    normalizeRun(backupEngine.readManifest(jobId, runId), job, legacySourceId, fallbackLabels);

  const target = readAndNormalize(targetRunId);

  // Remonte la chaine jusqu'a la complete d'origine, puis la rejoue de la
  // plus ancienne a la plus recente.
  const chain = [];
  let current = target;
  while (current) {
    chain.unshift(current);
    current = current.dependsOn ? readAndNormalize(current.dependsOn) : null;
  }

  const ownership = {};
  for (const run of chain) {
    const baselineFiles = run.dependsOn ? readAndNormalize(run.dependsOn).files : {};
    const uploadedKeys = run.type === 'complete'
      ? Object.keys(run.files)
      : backupEngine.diffAgainstBaseline(run.files, baselineFiles);
    for (const key of uploadedKeys) {
      const info = run.files[key];
      ownership[key] = {
        remoteFolder: run.remoteFolder,
        label: run.sourceLabels?.[info.sourceId] ?? info.sourceId,
        sourceId: info.sourceId,
        relPath: info.relPath,
      };
    }
  }

  const result = {};
  for (const key of Object.keys(target.files)) {
    const owner = ownership[key];
    if (!owner) {
      throw new Error(`Fichier introuvable dans l'historique des sauvegardes : ${target.files[key].relPath}`);
    }
    // La taille/date affichees viennent de l'etat du fichier au moment du run
    // cible (target), pas forcement du run qui a effectivement uploade ses
    // octets.
    result[key] = { ...owner, size: target.files[key].size, mtimeMs: target.files[key].mtimeMs };
  }
  return result;
}

// Arborescence (dossiers/fichiers) telle qu'elle existe reellement dans la
// sauvegarde a ce point dans le temps - independante des sources locales
// actuelles du job (une source supprimee depuis apparait quand meme, sous
// son etiquette d'origine). Sert a la selection dans l'interface.
// Dossiers d'abord (ordre alphabetique), puis fichiers (ordre alphabetique),
// recursivement - pour un affichage previsible dans l'interface.
function sortTree(nodes) {
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
    return a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' });
  });
  for (const node of nodes) {
    if (node.type === 'folder') sortTree(node.children);
  }
  return nodes;
}

function buildRestoreTree(jobId, targetRunId) {
  const ownership = buildOwnership(jobId, targetRunId);
  const roots = new Map();

  for (const [key, owner] of Object.entries(ownership)) {
    const rootName = owner.label || 'source';
    if (!roots.has(rootName)) {
      roots.set(rootName, { name: rootName, type: 'folder', children: [] });
    }
    let node = roots.get(rootName);
    const segments = owner.relPath.split('/');
    segments.forEach((seg, i) => {
      if (i === segments.length - 1) {
        node.children.push({ name: seg, type: 'file', key, size: owner.size, mtimeMs: owner.mtimeMs });
        return;
      }
      let child = node.children.find((c) => c.type === 'folder' && c.name === seg);
      if (!child) {
        child = { name: seg, type: 'folder', children: [] };
        node.children.push(child);
      }
      node = child;
    });
  }
  return sortTree(Array.from(roots.values()));
}

async function restoreRun(jobId, targetRunId, mode, fileKeys, onProgress = () => {}) {
  const job = store.getJob(jobId);
  const profile = store.getJobProfile(job);
  const ftp = transport.forProfile(profile);
  const sourceById = new Map(job.sourcePaths.map((s) => [s.id, s]));

  onProgress({ phase: 'plan-start' });
  const ownership = buildOwnership(jobId, targetRunId);
  const selectedKeys = fileKeys && fileKeys.length > 0 ? new Set(fileKeys) : null;
  const keys = Object.keys(ownership).filter((key) => !selectedKeys || selectedKeys.has(key));

  // Sert de destination si mode === 'new-folder', et de repli pour toute
  // source dont le dossier d'origine a ete retire du job depuis.
  const destinationRoot = path.join(os.tmpdir(), 'app-sauvegardes-restore', jobId, targetRunId);

  function localDestinationFor(owner) {
    if (mode === 'overwrite' && sourceById.has(owner.sourceId)) {
      return path.join(sourceById.get(owner.sourceId).path, ...owner.relPath.split('/'));
    }
    // Mode "nouveau dossier", ou source d'origine supprimee depuis : on
    // restaure quand meme, range par etiquette de source, sans toucher a
    // rien de reel.
    return path.join(destinationRoot, owner.label || 'source', ...owner.relPath.split('/'));
  }

  logger.info(`Restauration "${job.name}" demarree - runId=${targetRunId}, mode=${mode}, ${keys.length} fichier(s).`);
  const clients = await openClientPool(ftp, profile, DOWNLOAD_CONCURRENCY);
  const failures = [];
  try {
    const largeKeys = keys.filter((key) => (ownership[key].size || 0) >= LARGE_FILE_THRESHOLD);
    const smallKeys = keys.filter((key) => (ownership[key].size || 0) < LARGE_FILE_THRESHOLD);
    if (largeKeys.length > 0) {
      logger.info(`${largeKeys.length} gros fichier(s) (>= ${Math.round(LARGE_FILE_THRESHOLD / 1024 / 1024)} Mo) seront restaures un par un, separement des ${smallKeys.length} autre(s).`);
    }

    let completed = 0;
    let bytesCompleted = 0;
    const totalBytesAll = keys.reduce((sum, key) => sum + (ownership[key].size || 0), 0);
    const inFlightBytes = new Map();

    const emitProgress = (label, fileDone, fileBytesDone, fileBytesTotal) => {
      const inFlightSum = [...inFlightBytes.values()].reduce((a, b) => a + b, 0);
      onProgress({
        phase: 'download',
        current: completed,
        total: keys.length,
        fileName: label,
        fileDone,
        fileBytesDone,
        fileBytesTotal,
        overallBytesDone: bytesCompleted + inFlightSum,
        overallBytesTotal: totalBytesAll,
      });
    };

    const downloadOne = async (key, slot) => {
      const owner = ownership[key];
      const localPath = localDestinationFor(owner);
      const remoteFull = ftp.joinRemote(owner.remoteFolder, owner.label || '', owner.relPath);
      const size = owner.size || 0;

      // Comme a l'envoi : la progression "en cours" n'est affichee que pour
      // les gros fichiers, sinon la ligne clignote a chaque petit fichier
      // termine en quelques millisecondes (scintillement sans interet).
      let lastEmit = 0;
      const onBytes = size >= LARGE_FILE_THRESHOLD
        ? (bytesDone) => {
            inFlightBytes.set(key, bytesDone);
            const now = Date.now();
            if (now - lastEmit < PROGRESS_EMIT_INTERVAL_MS && bytesDone < size) return;
            lastEmit = now;
            emitProgress(owner.relPath, false, bytesDone, size);
          }
        : (bytesDone) => inFlightBytes.set(key, bytesDone);

      // Un fichier verrouille/protege par l'OS (ex: desktop.ini avec
      // attribut systeme) ne doit pas faire echouer TOUTE la restauration -
      // les 2000 autres fichiers demandes restent recuperables. On le note
      // et on continue plutot que de tout interrompre pour un seul fichier
      // sans valeur reelle.
      try {
        await downloadWithRetry(ftp, clients[slot], remoteFull, localPath, onBytes, owner.relPath);
      } catch (err) {
        logger.error(`Restauration : echec sur "${owner.relPath}" (ignore, suite de la restauration) : ${err.message}`);
        failures.push({ relPath: owner.relPath, error: err.message });
      }

      inFlightBytes.delete(key);
      bytesCompleted += size;
      completed++;
      emitProgress(owner.relPath, true, size, size);
    };

    await runWithConcurrency(largeKeys, 1, async (key) => downloadOne(key, 0));
    await runWithConcurrency(smallKeys, clients.length, async (key, _itemIndex, slot) => downloadOne(key, slot));
  } catch (err) {
    logger.error(`Restauration "${job.name}" en echec - runId=${targetRunId} : ${err.stack || err.message}`);
    throw err;
  } finally {
    for (const c of clients) c.close();
  }
  const okCount = keys.length - failures.length;
  logger.info(
    `Restauration "${job.name}" terminee - runId=${targetRunId}, ${okCount}/${keys.length} fichier(s)` +
    (failures.length > 0 ? `, ${failures.length} echec(s) : ${failures.map((f) => f.relPath).join(', ')}` : '') + '.'
  );

  return {
    fileCount: okCount,
    failures,
    destinationRoot: mode === 'new-folder' ? destinationRoot : null,
  };
}

module.exports = { restoreRun, buildOwnership, buildRestoreTree };
