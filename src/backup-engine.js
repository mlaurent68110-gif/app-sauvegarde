const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const store = require('./crypto-store');
const transport = require('./transport');
const retention = require('./retention');
const { runWithConcurrency, openClientPool } = require('./concurrency');
const logger = require('./logger');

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
  fs.mkdirSync(store.jobsDataDir(jobId), { recursive: true });
  fs.writeFileSync(historyPath(jobId), JSON.stringify(history, null, 2), 'utf-8');
}

function manifestPath(jobId, runId) {
  return path.join(store.jobsDataDir(jobId), 'manifests', `${runId}.json`);
}

function readManifest(jobId, runId) {
  return JSON.parse(fs.readFileSync(manifestPath(jobId, runId), 'utf-8'));
}

function writeManifest(jobId, runId, manifest) {
  fs.mkdirSync(path.join(store.jobsDataDir(jobId), 'manifests'), { recursive: true });
  fs.writeFileSync(manifestPath(jobId, runId), JSON.stringify(manifest, null, 2), 'utf-8');
}

// Manifeste "partiel" : ecrit progressivement PENDANT l'envoi (contrairement
// au manifeste complet ci-dessus, qui n'est ecrit qu'a la toute fin d'un run
// reussi) - la liste des fichiers deja confirmes envoyes. Sert uniquement a
// permettre une reprise si le run est interrompu ; n'est jamais lu par
// restore-engine.
function partialManifestPath(jobId, runId) {
  return path.join(store.jobsDataDir(jobId), 'manifests', `${runId}.partial.json`);
}

function readPartialManifest(jobId, runId) {
  const p = partialManifestPath(jobId, runId);
  if (!fs.existsSync(p)) return { files: {} };
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf-8'));
    return { files: data.files || {} };
  } catch {
    return { files: {} };
  }
}

function writePartialManifest(jobId, runId, files) {
  fs.mkdirSync(path.join(store.jobsDataDir(jobId), 'manifests'), { recursive: true });
  fs.writeFileSync(partialManifestPath(jobId, runId), JSON.stringify({ files }, null, 2), 'utf-8');
}

function removePartialManifest(jobId, runId) {
  fs.rmSync(partialManifestPath(jobId, runId), { force: true });
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// Fichiers generes par l'OS (pas des donnees utilisateur) : sans interet a
// sauvegarder, et desktop.ini en particulier a souvent des attributs
// systeme/lecture-seule qui font echouer sa restauration (EPERM) - ce qui
// faisait jusque-la echouer toute la restauration pour un fichier qui n'a
// aucune valeur.
const IGNORED_FILE_NAMES = new Set(['desktop.ini', 'thumbs.db', '.ds_store']);

// Electron patche le module fs global pour intercepter tout chemin se
// terminant par ".asar" et le traiter comme une archive virtuelle plutot que
// comme un fichier binaire normal. Si une source de sauvegarde contient un
// ".asar" (ex: le propre dossier "dist" d'une build Electron faite dans un
// sous-dossier de la source, comme app-sauvegardes lui-meme sous
// C:\xampp\htdocs), ouvrir un ReadStream dessus echoue avec une erreur
// "ENOENT, not found in ...app.asar" au lieu de simplement lire le fichier -
// on l'ignore donc explicitement, comme les autres fichiers sans interet.
function isIgnoredFile(name) {
  const lower = name.toLowerCase();
  return IGNORED_FILE_NAMES.has(lower) || lower.endsWith('.asar');
}

async function walk(dir, baseDir = dir, out = []) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && isIgnoredFile(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(full, baseDir, out);
    } else if (entry.isFile()) {
      out.push(path.relative(baseDir, full));
    }
  }
  return out;
}

function fileKey(sourceId, relPath) {
  return `${sourceId}::${relPath}`;
}

// Un job peut avoir plusieurs dossiers sources. Chaque source garde un id
// stable (assigne a la creation) : le manifeste est indexe par
// "sourceId::cheminRelatif", pour que la comparaison avec la baseline reste
// correcte meme si les sources sont reordonnees/ajoutees/retirees plus tard.
//
// Nombre de fichiers dont on lit/hash le contenu en parallele pendant le
// scan. Le scan etait jusque-la strictement sequentiel (comme l'etait
// l'envoi avant sa parallelisation) - or ce sont des lectures disque locales
// independantes les unes des autres, qui profitent largement d'etre menees
// de front. Mesure faite (benchmark direct dans le runtime Electron de
// l'appli, buffer 200 Mo) : SHA-256 tourne a ~2.6 Go/s sur cette machine
// (acceleration materielle du CPU) - le calcul du hash n'est PAS le facteur
// limitant du scan, c'est bien l'attente d'E/S (stat/lecture disque) qui en
// profite. D'ou une concurrence volontairement plus haute que pour l'envoi
// (UPLOAD_CONCURRENCY, limite par la bande passante reseau) : un cout memoire
// negligeable (quelques flux de lecture simultanes) contre un net gain de
// recouvrement d'E/S.
const SCAN_CONCURRENCY = 16;

// hashReference (optionnel) : fichiers de la derniere sauvegarde connue. Si
// un fichier a la meme taille et la meme date de modification que dans
// cette reference, on reutilise son hash deja calcule au lieu de relire tout
// son contenu - sans ca, chaque sauvegarde (meme incrementielle) relit et
// rehash l'intergalite de la bibliotheque, ce qui devient tres lourd (disque
// + CPU) des que le volume grossit.
// scanStats (optionnel) : objet mutable { reused, rehashed } rempli au fil du
// scan - permet a l'appelant de journaliser l'efficacite reelle du cache
// (voir SCAN_CONCURRENCY ci-dessus) au lieu de regler la concurrence a
// l'aveugle. Parametre additif : les appels existants sans cet argument ne
// changent pas de comportement.
async function buildManifest(sources, onProgress, hashReference = {}, cancelToken = null, scanStats = null) {
  const perSource = await Promise.all(
    sources.map(async (source) => ({ source, relFiles: await walk(source.path) }))
  );
  const entries = perSource.flatMap(({ source, relFiles }) => relFiles.map((rel) => ({ source, rel })));

  const files = {};
  let done = 0;
  await runWithConcurrency(entries, SCAN_CONCURRENCY, async ({ source, rel }) => {
    if (cancelToken) throwIfCancelled(cancelToken);
    const relPosix = rel.split(path.sep).join('/');
    const full = path.join(source.path, rel);
    const stat = await fs.promises.stat(full);
    const key = fileKey(source.id, relPosix);
    const previous = hashReference[key];
    const unchanged = previous && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs;
    const hash = unchanged ? previous.hash : await hashFile(full);
    if (scanStats) {
      if (unchanged) scanStats.reused++;
      else scanStats.rehashed++;
    }
    files[key] = {
      sourceId: source.id,
      relPath: relPosix,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      hash,
    };
    done++;
    if (onProgress) onProgress({ phase: 'scan', current: done, total: entries.length, fileName: relPosix });
  });
  return files;
}

function formatDurationSeconds(startIso, endIso) {
  const seconds = Math.round((new Date(endIso) - new Date(startIso)) / 1000);
  return `${seconds}s`;
}

function findLastRun(history, { onlyType } = {}) {
  for (let i = history.length - 1; i >= 0; i--) {
    const run = history[i];
    if (run.status !== 'success') continue;
    if (onlyType && run.type !== onlyType) continue;
    return run;
  }
  return null;
}

// Nom du dossier distant d'un run : "NomDuJob_AAAA-MM-JJ_HH-mm-ss_suffixe" -
// plus lisible cote serveur qu'un ISO brut, et identifiable au premier coup
// d'oeil meme avec plusieurs jobs sur la meme destination. Heure LOCALE du
// poste (getFullYear/getHours/... - pas getUTCHours/toISOString, qui sont en
// UTC) : runId, lui, reste en UTC en interne (identifiant opaque, jamais
// affiche tel quel a l'utilisateur) - seul ce nom de dossier, cree pour etre
// lu par un humain, doit correspondre a l'heure affichee sur la machine. Le
// nom du job est nettoye avec sanitizeRemoteLabel (meme fonction que pour
// les etiquettes de source) - un nom de job contient du texte libre
// (espaces, accents...), pas forcement valide tel quel comme nom de dossier.
function formatRunFolderName(jobName, suffix, when = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const datePart = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
  const timePart = `${pad(when.getHours())}-${pad(when.getMinutes())}-${pad(when.getSeconds())}`;
  return `${sanitizeRemoteLabel(jobName)}_${datePart}_${timePart}_${suffix}`;
}

function diffAgainstBaseline(newFiles, baselineFiles) {
  const changed = [];
  for (const [key, info] of Object.entries(newFiles)) {
    const before = baselineFiles[key];
    if (!before || before.hash !== info.hash) {
      changed.push(key);
    }
  }
  return changed;
}

// Les espaces dans un nom de dossier distant font echouer certains serveurs
// FTP de facon confuse (ex: "550 File name too long" sur un nom pourtant
// court, faute de gerer correctement les espaces dans CWD/MKD) : on les
// remplace systematiquement, ainsi que les quelques caracteres invalides
// dans un nom de fichier Windows (source frequente d'un autre type
// d'incompatibilite). On garde en revanche les accents et le reste de
// l'unicode (noms de dossiers en francais notamment) - inutile de les
// sacrifier, la grande majorite des serveurs FTP modernes les gerent tres
// bien en UTF-8.
function sanitizeRemoteLabel(name) {
  const cleaned = name.trim().replace(/\s+/g, '_').replace(/[\x00-\x1f"'`\\/:*?<>|]/g, '_');
  return cleaned || 'source';
}

// Calcule une etiquette distante lisible et unique pour chaque source de ce
// run (base sur le nom du dossier, desambiguise en cas de doublon).
function buildSourceLabels(sources) {
  const labels = new Map();
  const seen = new Map();
  for (const source of sources) {
    const base = sanitizeRemoteLabel(path.basename(source.path) || 'source');
    const count = (seen.get(base) || 0) + 1;
    seen.set(base, count);
    labels.set(source.id, count === 1 ? base : `${base}_${count}`);
  }
  return labels;
}

// Nombre de transferts menes en parallele. Les envois etaient jusque-la
// strictement sequentiels (un fichier a la fois) : pour une bibliotheque de
// nombreux petits fichiers, le cout fixe par fichier (ouverture/fermeture,
// commandes du protocole) dominait largement le temps de transfert reel.
const UPLOAD_CONCURRENCY = 4;

// Au-dela de ce poids, un fichier est transfere seul (pas en parallele avec
// d'autres gros fichiers) : pour des fichiers de plusieurs Go (catalogues
// Lightroom...), la bande passante est deja le facteur limitant - les
// envoyer en concurrence ne fait que se la disputer entre connexions sans
// gain reel, et immobilise plusieurs connexions FTP pendant tres longtemps.
// Les petits fichiers (photos...) restent envoyes en parallele comme avant.
const LARGE_FILE_THRESHOLD = 500 * 1024 * 1024;

// Un gros fichier interrompu par un incident reseau passager devrait pouvoir
// etre retente sans faire echouer toute la sauvegarde - le cout de repartir
// de zero sur plusieurs Go est trop eleve pour abandonner au premier accroc.
// Pas de reprise a l'octet pres (ca demanderait un support serveur qu'on ne
// peut pas garantir) : on relance simplement le fichier en entier.
const UPLOAD_MAX_ATTEMPTS = 3;
const UPLOAD_RETRY_DELAY_MS = 2000;

// Frequence minimale entre deux notifications de progression EN COURS de
// transfert d'un meme fichier (l'evenement natif peut se declencher a chaque
// bloc lu, soit potentiellement des centaines de fois par seconde) - on
// journalise/emet trop souvent sinon pour un gain d'affichage nul.
const PROGRESS_EMIT_INTERVAL_MS = 300;

async function uploadWithRetry(ftp, client, localFull, remoteFull, onBytes, label) {
  for (let attempt = 1; attempt <= UPLOAD_MAX_ATTEMPTS; attempt++) {
    try {
      await ftp.uploadFile(client, localFull, remoteFull, onBytes);
      return;
    } catch (err) {
      if (attempt === UPLOAD_MAX_ATTEMPTS) throw err;
      logger.warn(`Envoi de "${label}" en echec (tentative ${attempt}/${UPLOAD_MAX_ATTEMPTS}) : ${err.message}. Nouvel essai dans ${UPLOAD_RETRY_DELAY_MS / 1000}s...`);
      await new Promise((resolve) => setTimeout(resolve, UPLOAD_RETRY_DELAY_MS));
    }
  }
}

const TYPE_SUFFIX = { complete: 'full', differential: 'diff', incremental: 'incr' };

// Un seul backup peut tourner a la fois depuis l'interface : un jeton
// partage suffit. requestCancel() est appelable a tout moment (IPC) pendant
// que runBackup() est en cours - les boucles de scan/envoi le verifient
// entre chaque fichier et s'arretent proprement des que possible.
let activeCancelToken = null;

function requestCancel() {
  if (activeCancelToken) activeCancelToken.cancelled = true;
}

function throwIfCancelled(cancelToken) {
  if (cancelToken.cancelled) throw new Error('Sauvegarde annulee par l\'utilisateur.');
}

// Calcule un pourcentage global fiable (pas un decoupage arbitraire 50/50
// entre scan et envoi), a partir de la duree de chaque phase lors du DERNIER
// run reussi du meme job et du meme type (le plus proche indicateur du temps
// que prendra chaque phase cette fois-ci - un differentiel n'a pas du tout le
// meme profil qu'un complet). Sans historique (premier run de ce type pour ce
// job), on retombe sur un decoupage 50/50 par defaut.
//
// Note : une premiere version calculait aussi une estimation du temps
// restant (debit mesure sur une fenetre glissante). Abandonnee - le debit
// change trop selon la phase (gros fichiers envoyes un par un puis plein de
// petits en parallele) pour donner une estimation stable, elle sautait dans
// tous les sens sans etre plus utile qu'un chronometre du temps ecoule cote
// UI (voir renderer.js).
function createProgressEstimator({ scanMs = 0, uploadMs = 0, retentionMs = 0 }) {
  const totalCalibMs = scanMs + uploadMs + retentionMs;
  const weights = totalCalibMs > 0
    ? { scan: scanMs / totalCalibMs, upload: uploadMs / totalCalibMs, retention: retentionMs / totalCalibMs }
    : { scan: 0.5, upload: 0.5, retention: 0 };

  return {
    onScan({ current, total }) {
      const fraction = total > 0 ? current / total : 0;
      return { overallPercent: Math.round(weights.scan * fraction * 100) };
    },
    onUpload({ overallBytesDone, overallBytesTotal }) {
      const fraction = overallBytesTotal > 0 ? overallBytesDone / overallBytesTotal : 1;
      return { overallPercent: Math.round((weights.scan + weights.upload * fraction) * 100) };
    },
    onRetentionStart() {
      return { overallPercent: Math.round((weights.scan + weights.upload) * 100) };
    },
  };
}

function isProcessAlive(pid) {
  if (!pid) return false;
  try {
    // N'envoie aucun signal (0) - sert juste a verifier que le PID existe
    // toujours. Leve ESRCH si le process est mort.
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Verrou anti-chevauchement CROSS-PROCESS (voir store.lockFilePath) :
// activeCancelToken ci-dessus ne protege que dans un seul process, or un
// declenchement planifie (Planificateur de taches Windows) demarre un
// nouveau process a chaque fois - deux jobs/chaines qui se chevauchent dans
// le temps peuvent donc tourner dans deux process distincts sans qu'aucun
// des deux ne le sache. Le fichier, lui, est partage entre tous.
function acquireLock(jobId) {
  const lockPath = store.lockFilePath();
  try {
    const fd = fs.openSync(lockPath, 'wx'); // echoue (EEXIST) si deja present
    fs.writeFileSync(fd, JSON.stringify({ jobId, pid: process.pid, startedAt: new Date().toISOString() }));
    fs.closeSync(fd);
    return;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }

  // Le verrou existe deja : avant de refuser, verifier qu'il n'est pas
  // perime - un crash en cours de run (voir le diagnostic memoire/finalisation
  // synchrone) laisse le fichier derriere lui sans jamais passer par le
  // "finally" qui le supprime normalement.
  let holder = null;
  try {
    holder = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
  } catch {
    // Verrou illisible/corrompu : traite comme perime plutot que de bloquer
    // indefiniment sur un fichier qu'on ne peut meme pas interpreter.
  }
  const stale = !holder || !isProcessAlive(holder.pid);
  if (!stale) {
    throw new Error(
      `Une autre sauvegarde est deja en cours (job "${holder.jobId}", demarree a ${holder.startedAt}) - celle-ci n'a pas demarre.`
    );
  }
  logger.warn(`Verrou de sauvegarde perime detecte (process ${holder?.pid} disparu) - nettoyage et poursuite.`);
  fs.rmSync(lockPath, { force: true });
  acquireLock(jobId); // le verrou est maintenant libre, une seule autre tentative suffit
}

function releaseLock() {
  fs.rmSync(store.lockFilePath(), { force: true });
}

async function runBackup(jobId, backupType, onProgress = () => {}) {
  acquireLock(jobId);
  const cancelToken = { cancelled: false };
  activeCancelToken = cancelToken;
  try {
    return await runBackupInternal(jobId, backupType, onProgress, cancelToken);
  } finally {
    if (activeCancelToken === cancelToken) activeCancelToken = null;
    releaseLock();
  }
}

async function runBackupInternal(jobId, backupType, onProgress, cancelToken) {
  let job, profile, ftp, history, runId, suffix, newFiles, changedKeys, remoteFolder, sourceLabels, sourceById, manifest, run;
  let lastRun, isResume, resumedFiles, keysToUpload, alreadyDoneKeys, estimator, scanDurationMs;
  try {
  job = store.getJob(jobId);
  profile = store.getJobProfile(job);
  ftp = transport.forProfile(profile);
  history = readHistory(jobId);

  // Reprise : si le dernier run de ce job a ete interrompu (annulation ou
  // coupure) et etait du meme type, on continue CE run (meme runId, meme
  // dossier distant) plutot que d'en creer un nouveau - voir plus bas
  // (resumedFiles) pour l'exploitation de son manifeste partiel.
  lastRun = history[history.length - 1];
  isResume = Boolean(lastRun && lastRun.status === 'interrupted' && lastRun.type === backupType);

  runId = isResume ? lastRun.runId : `${new Date().toISOString().replace(/[:.]/g, '-')}`;
  suffix = TYPE_SUFFIX[backupType];
  if (!suffix) throw new Error(`Type de sauvegarde inconnu: ${backupType}`);

  // Reference pour eviter de rehasher les fichiers inchanges (voir
  // buildManifest) : la plus recente sauvegarde connue, quel que soit son
  // type - c'est la plus susceptible de refleter l'etat actuel des fichiers.
  const lastAnyForHash = findLastRun(history);
  const hashReference = lastAnyForHash ? readManifest(jobId, lastAnyForHash.runId).files : {};

  // Calibration de la progression/estimation de temps sur le dernier run
  // REUSSI du meme type (pas "any" comme ci-dessus : la duree de chaque phase
  // depend fortement du type - un differentiel n'a presque pas d'envoi la ou
  // un complet passe le plus clair de son temps a envoyer).
  const calibSource = findLastRun(history, { onlyType: backupType });
  estimator = createProgressEstimator({
    scanMs: calibSource?.scanDurationMs || 0,
    uploadMs: calibSource?.uploadDurationMs || 0,
    retentionMs: calibSource?.retentionDurationMs || 0,
  });

  onProgress({ phase: 'scan-start' });
  const scanStats = { reused: 0, rehashed: 0 };
  const scanStartedAt = Date.now();
  newFiles = await buildManifest(
    job.sourcePaths,
    (p) => onProgress({ phase: 'scan', ...p, ...estimator.onScan(p) }),
    hashReference,
    cancelToken,
    scanStats
  );
  scanDurationMs = Date.now() - scanStartedAt;
  logger.info(
    `Scan termine en ${scanDurationMs} ms - ${scanStats.reused + scanStats.rehashed} fichier(s) ` +
    `(${scanStats.reused} inchange(s) via cache, ${scanStats.rehashed} rehashe(s)).`
  );

  let baselineFiles = {};
  let dependsOn = null;
  if (backupType === 'differential') {
    const lastFull = findLastRun(history, { onlyType: 'complete' });
    if (!lastFull) throw new Error('Aucune sauvegarde complete existante : impossible de faire une differentielle.');
    baselineFiles = readManifest(jobId, lastFull.runId).files;
    dependsOn = lastFull.runId;
  } else if (backupType === 'incremental') {
    const lastAny = findLastRun(history);
    if (!lastAny) throw new Error('Aucune sauvegarde existante : impossible de faire une incrementielle.');
    baselineFiles = readManifest(jobId, lastAny.runId).files;
    dependsOn = lastAny.runId;
  }

  changedKeys = backupType === 'complete'
    ? Object.keys(newFiles)
    : diffAgainstBaseline(newFiles, baselineFiles);

  // Reutilise le dossier distant EXACT de la tentative interrompue (pas
  // recalcule) : si le profil/chemin distant a change entre-temps, on doit
  // quand meme pointer vers l'endroit ou les fichiers deja envoyes se
  // trouvent reellement.
  remoteFolder = isResume
    ? lastRun.remoteFolder
    : ftp.joinRemote(profile.remoteBasePath, job.remotePath || '', formatRunFolderName(job.name, suffix));
  sourceLabels = buildSourceLabels(job.sourcePaths);
  sourceById = new Map(job.sourcePaths.map((s) => [s.id, s]));

  // Fichiers deja confirmes envoyes lors de la tentative interrompue (manifeste
  // partiel) - a exclure du transfert s'ils n'ont pas change depuis (meme
  // test taille+date que pour la reutilisation du hash, voir buildManifest).
  resumedFiles = isResume ? readPartialManifest(jobId, runId).files : {};
  keysToUpload = [];
  alreadyDoneKeys = [];
  for (const key of changedKeys) {
    const prev = resumedFiles[key];
    const cur = newFiles[key];
    const stillMatches = prev && cur && prev.size === cur.size && prev.mtimeMs === cur.mtimeMs;
    (stillMatches ? alreadyDoneKeys : keysToUpload).push(key);
  }

  const runCreatedAt = isResume ? lastRun.createdAt : new Date().toISOString();

  manifest = {
    runId,
    jobId,
    type: backupType,
    createdAt: runCreatedAt,
    dependsOn,
    remoteFolder,
    fileCount: changedKeys.length,
    // Les etiquettes de dossier utilisees pour CE run - conservees telles
    // quelles pour que la restauration retrouve les bons chemins distants
    // meme si les sources du job sont reordonnees/renommees plus tard.
    sourceLabels: Object.fromEntries(sourceLabels),
    files: newFiles,
  };

  if (isResume) {
    // On continue le meme run : on met a jour l'entree d'historique existante
    // plutot que d'en pousser une nouvelle (sinon deux entrees partageraient
    // le meme runId).
    run = lastRun;
    run.status = 'running';
    run.fileCount = changedKeys.length;
    run.totalBytes = changedKeys.reduce((sum, key) => sum + (newFiles[key]?.size || 0), 0);
    delete run.error;
    delete run.finishedAt;
  } else {
    run = {
      runId,
      type: backupType,
      createdAt: manifest.createdAt,
      dependsOn,
      remoteFolder,
      fileCount: changedKeys.length,
      totalBytes: changedKeys.reduce((sum, key) => sum + (newFiles[key]?.size || 0), 0),
      status: 'running',
    };
    history.push(run);
  }
  run.scanDurationMs = scanDurationMs;
  writeHistory(jobId, history);
  logger.info(
    isResume
      ? `Sauvegarde "${job.name}" (${backupType}) reprise - runId=${runId}, ${alreadyDoneKeys.length} fichier(s) deja envoye(s), ${keysToUpload.length} restant(s), destination=${remoteFolder}.`
      : `Sauvegarde "${job.name}" (${backupType}) demarree - runId=${runId}, ${changedKeys.length} fichier(s) a transferer, destination=${remoteFolder}.`
  );
  } catch (err) {
    // Echec avant meme la creation du run (job/profil invalide, erreur de
    // scan des sources...) : aucune entree d'historique n'existe encore pour
    // porter l'erreur, donc on la journalise ici pour ne pas la perdre.
    logger.error(`Preparation de la sauvegarde (job=${jobId}, type=${backupType}) en echec : ${err.stack || err.message}`);
    throw err;
  }

  // Ouverture des connexions et transfert dans le meme try/catch que le
  // reste : sinon un echec de connexion (identifiants invalides, hote
  // injoignable...) laissait le run bloque sur "running", jamais journalise
  // comme erreur reelle - seulement requalifie en "interrompue" generique au
  // prochain demarrage de l'appli (reconcileInterruptedRuns), ce qui masquait
  // la cause d'origine.
  let clients = [];
  const uploadStartedAt = Date.now();
  // Accumulateur du manifeste partiel (pre-rempli avec ce qui etait deja
  // confirme lors d'une eventuelle reprise) - declares ici (pas dans le try
  // ci-dessous) pour rester accessibles depuis son catch, comme "clients".
  const partialFiles = { ...resumedFiles };
  let lastPartialFlush = 0;
  const PARTIAL_FLUSH_INTERVAL_MS = 2000;
  const flushPartialManifest = (force = false) => {
    const now = Date.now();
    if (!force && now - lastPartialFlush < PARTIAL_FLUSH_INTERVAL_MS) return;
    lastPartialFlush = now;
    writePartialManifest(jobId, runId, partialFiles);
  };
  try {
    // Avant ce point, aucun evenement de progression n'est emis pendant
    // l'ouverture des connexions - jusque-la seulement journalise
    // (logger.info), jamais remonte a l'UI. Pour un profil reseau/FTP lent a
    // repondre (net use en particulier peut prendre plusieurs secondes par
    // connexion, x UPLOAD_CONCURRENCY connexions ouvertes l'une apres
    // l'autre), l'appli semblait alors figee sans aucun signe de vie pendant
    // cette attente, avant meme le premier octet envoye.
    onProgress({ phase: 'connect-start', target: profile.name || profile.type });
    logger.info(`Ouverture de ${UPLOAD_CONCURRENCY} connexion(s) vers "${profile.name || profile.type}" (${profile.type})...`);
    clients = await openClientPool(ftp, profile, UPLOAD_CONCURRENCY);
    logger.info(`${clients.length} connexion(s) etablie(s) - runId=${runId}.`);
    onProgress({ phase: 'connect-done' });

    const largeKeys = keysToUpload.filter((key) => (newFiles[key].size || 0) >= LARGE_FILE_THRESHOLD);
    const smallKeys = keysToUpload.filter((key) => (newFiles[key].size || 0) < LARGE_FILE_THRESHOLD);
    if (largeKeys.length > 0) {
      logger.info(`${largeKeys.length} gros fichier(s) (>= ${Math.round(LARGE_FILE_THRESHOLD / 1024 / 1024)} Mo) seront envoyes un par un, separement des ${smallKeys.length} autre(s).`);
    }

    // En reprise, les fichiers deja envoyes lors de la tentative interrompue
    // comptent des le depart dans la progression - la barre ne repart pas de
    // 0 pour un travail deja fait.
    let completed = alreadyDoneKeys.length;
    let bytesCompleted = alreadyDoneKeys.reduce((sum, key) => sum + (newFiles[key]?.size || 0), 0);
    const totalBytesAll = changedKeys.reduce((sum, key) => sum + (newFiles[key]?.size || 0), 0);
    const inFlightBytes = new Map();

    if (isResume && alreadyDoneKeys.length > 0) {
      onProgress({ phase: 'resume-info', alreadyDone: alreadyDoneKeys.length, remaining: keysToUpload.length });
    }

    const emitUploadProgress = (label, fileDone, fileBytesDone, fileBytesTotal) => {
      const inFlightSum = [...inFlightBytes.values()].reduce((a, b) => a + b, 0);
      const overallBytesDone = bytesCompleted + inFlightSum;
      onProgress({
        phase: 'upload',
        current: completed,
        total: changedKeys.length,
        fileName: label,
        fileDone,
        fileBytesDone,
        fileBytesTotal,
        overallBytesDone,
        overallBytesTotal: totalBytesAll,
        ...estimator.onUpload({ overallBytesDone, overallBytesTotal: totalBytesAll }),
      });
    };

    const uploadOne = async (key, slot) => {
      throwIfCancelled(cancelToken);
      const { sourceId, relPath, size } = newFiles[key];
      const source = sourceById.get(sourceId);
      const localFull = path.join(source.path, ...relPath.split('/'));
      const remoteFull = ftp.joinRemote(remoteFolder, sourceLabels.get(sourceId), relPath);
      const label = `${sourceLabels.get(sourceId)}/${relPath}`;

      // La progression "en cours" (avant la fin du fichier) n'est affichee
      // que pour les gros fichiers : pour un lot de petits fichiers qui
      // terminent en quelques millisecondes chacun, cette ligne apparaitrait
      // et disparaitrait en boucle tres rapidement - un scintillement
      // visuel gratuit, sans aucune info utile vu leur vitesse.
      let lastEmit = 0;
      const onBytes = size >= LARGE_FILE_THRESHOLD
        ? (bytesDone) => {
            inFlightBytes.set(key, bytesDone);
            const now = Date.now();
            if (now - lastEmit < PROGRESS_EMIT_INTERVAL_MS && bytesDone < size) return;
            lastEmit = now;
            emitUploadProgress(label, false, bytesDone, size);
          }
        : (bytesDone) => inFlightBytes.set(key, bytesDone);

      await uploadWithRetry(ftp, clients[slot], localFull, remoteFull, onBytes, label);

      inFlightBytes.delete(key);
      bytesCompleted += size;
      completed++;
      partialFiles[key] = newFiles[key];
      flushPartialManifest();
      emitUploadProgress(label, true, size, size);
    };

    // Gros fichiers d'abord, un par un (une seule connexion) : ils dominent
    // le temps total, autant les sortir du chemin avant les nombreux petits
    // fichiers qui, eux, terminent vite et donnent une impression de
    // sauvegarde qui accelere en fin de parcours.
    await runWithConcurrency(largeKeys, 1, async (key) => uploadOne(key, 0));
    await runWithConcurrency(smallKeys, clients.length, async (key, _itemIndex, slot) => uploadOne(key, slot));

    const manifestTmpPath = manifestPath(jobId, runId);
    writeManifest(jobId, runId, manifest);
    await ftp.uploadFile(clients[0], manifestTmpPath, ftp.joinRemote(remoteFolder, 'manifest.json'));
    removePartialManifest(jobId, runId);

    run.status = 'success';
    run.uploadDurationMs = Date.now() - uploadStartedAt;
    run.finishedAt = new Date().toISOString();
    writeHistory(jobId, history);
    logger.info(`Sauvegarde "${job.name}" (${backupType}) terminee - runId=${runId}, ${changedKeys.length} fichier(s), duree=${formatDurationSeconds(run.createdAt, run.finishedAt)}.`);
  } catch (err) {
    // Un vrai progres a ete sauvegarde (annulation volontaire, ou coupure
    // apres au moins un fichier envoye) : le prochain lancement pourra
    // reprendre ce run plutot que de repartir de zero. Sinon (echec avant
    // tout transfert - identifiants invalides, hote injoignable...), rien a
    // reprendre : comportement inchange ("error").
    flushPartialManifest(true);
    const hasProgress = Object.keys(partialFiles).length > 0;
    const canResume = cancelToken.cancelled || hasProgress;
    run.status = canResume ? 'interrupted' : 'error';
    run.error = canResume
      ? `${err.message} (${Object.keys(partialFiles).length} fichier(s) deja envoye(s) - reprise prevue au prochain lancement.)`
      : err.message;
    run.finishedAt = new Date().toISOString();
    writeHistory(jobId, history);
    logger.error(`Sauvegarde "${job.name}" (${backupType}) ${canResume ? 'interrompue' : 'en echec'} - runId=${runId} : ${err.stack || err.message}`);
    if (canResume) err.interrupted = true;
    throw err;
  } finally {
    for (const c of clients) c.close();
  }

  let cleanup = null;
  if (backupType === 'complete') {
    const retentionStartedAt = Date.now();
    onProgress({ phase: 'retention-start', ...estimator.onRetentionStart() });
    try {
      cleanup = await retention.cleanupOldCycles(jobId);
    } catch (err) {
      // La sauvegarde elle-meme a reussi : un souci de purge (ex: connexion
      // FTP impossible pour le nettoyage) ne doit pas la faire echouer.
      cleanup = { purgedCycles: 0, purgedRuns: 0, errors: [err.message] };
    }
    run.retentionDurationMs = Date.now() - retentionStartedAt;
    // BUG CORRIGE : ecrire ici avec la variable locale "history" (chargee en
    // tout debut de run, donc perimee) effacait silencieusement la purge que
    // cleanupOldCycles vient de faire - celui-ci relit l'historique a neuf en
    // interne, purge les cycles perimes, et ecrit CE resultat sur disque ;
    // reecrire par-dessus avec l'ancienne copie en memoire annulait la purge
    // a chaque sauvegarde complete. On relit donc a neuf ici (deja a jour
    // suite a cleanupOldCycles) pour n'y reporter que la duree de retention
    // du run courant, sans perdre la purge.
    const freshHistory = readHistory(jobId);
    const freshRun = freshHistory.find((r) => r.runId === runId);
    if (freshRun) {
      freshRun.retentionDurationMs = run.retentionDurationMs;
      writeHistory(jobId, freshHistory);
    }
  }

  // Signal final pour que l'UI referme la barre a 100% pile - la derniere
  // valeur reelle (retention-start ou fin d'envoi) peut rester en-dessous si
  // la calibration attribuait un poids a la retention/etait imprecise.
  onProgress({ phase: 'done', overallPercent: 100 });

  return { run, cleanup };
}

function getHistory(jobId) {
  return readHistory(jobId);
}

// Marque comme "error" tout run reste bloque sur "running" (ex: appli
// fermee/interrompue en plein transfert, ou plantage). A appeler une fois au
// demarrage : si l'appli redemarre, aucun run ne peut legitimement etre
// encore "running" d'une session precedente.
function reconcileInterruptedRuns() {
  for (const job of store.listJobs()) {
    const history = readHistory(job.id);
    let changed = false;
    for (const run of history) {
      if (run.status === 'running') {
        // Si un manifeste partiel non vide existe, des fichiers ont deja ete
        // confirmes envoyes avant la coupure : le prochain lancement pourra
        // reprendre ce run plutot que de repartir de zero. Sinon, rien a
        // reprendre - comportement inchange ("error").
        const partial = readPartialManifest(job.id, run.runId).files;
        const hasProgress = Object.keys(partial).length > 0;
        run.status = hasProgress ? 'interrupted' : 'error';
        run.error = hasProgress
          ? `Sauvegarde interrompue (l'application a ete fermee ou a plante pendant le transfert) - ${Object.keys(partial).length} fichier(s) deja envoye(s), reprise prevue au prochain lancement.`
          : "Sauvegarde interrompue (l'application a ete fermee ou a plante pendant le transfert).";
        changed = true;
        logger.warn(`Run bloque sur "running" detecte et marque ${hasProgress ? 'interrompu (reprise possible)' : 'en erreur'} - job="${job.name}", runId=${run.runId}.`);
      }
    }
    if (changed) writeHistory(job.id, history);
  }
}

module.exports = {
  runBackup,
  requestCancel,
  getHistory,
  readHistory,
  readManifest,
  reconcileInterruptedRuns,
  diffAgainstBaseline,
  buildSourceLabels,
  buildManifest,
};
