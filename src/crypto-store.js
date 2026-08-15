const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('./logger');

const WEEKDAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function jobsDataDir(jobId) {
  return path.join(app.getPath('userData'), 'jobs', jobId);
}

// Verrou anti-chevauchement (voir backup-engine.runBackup) : un fichier, pas
// une variable en memoire, car deux lancements peuvent venir de deux process
// Electron totalement separes (planification Windows = un nouveau process a
// chaque declenchement, voir app-invocation.js) - rien de partage entre eux
// sinon le systeme de fichiers.
function lockFilePath() {
  return path.join(app.getPath('userData'), 'backup.lock');
}

// Anciens jobs (avant le support multi-sources) : un seul "sourcePath" au
// lieu d'un tableau "sourcePaths". On migre a la lecture, et on persiste
// immediatement le resultat pour que l'id assigne a la source reste stable
// d'une lecture a l'autre (necessaire pour la comparaison des manifestes).
function migrateJobs(jobs) {
  let changed = false;
  const migrated = jobs.map((job) => {
    let next = job;
    if (!Array.isArray(next.sourcePaths)) {
      changed = true;
      const { sourcePath, ...rest } = next;
      next = { ...rest, sourcePaths: sourcePath ? [{ id: crypto.randomUUID(), path: sourcePath }] : [] };
    }
    // Jobs crees avant la planification automatique : pas de "schedule",
    // desactivee par defaut - comportement inchange tant que l'utilisateur
    // ne l'active pas explicitement.
    if (!next.schedule) {
      changed = true;
      next = {
        ...next,
        schedule: { enabled: false, triggers: [] },
        includeInShutdownBackup: Boolean(next.includeInShutdownBackup),
      };
    }
    // Jobs crees avant les dossiers (anciennement "chaines", voir
    // migrateChainsToFolders juste en dessous) : a la racine par defaut. Un
    // job qui appartenait a une chaine recoit son folderId juste apres,
    // dans migrateChainsToFolders - executee apres migrateJobs.
    if (next.folderId === undefined) {
      changed = true;
      next = { ...next, folderId: null };
    }
    return next;
  });
  return { jobs: migrated, changed };
}

// Anciennes chaines (avant les dossiers) : une chaine listait ses jobs
// (chain.jobIds, ordre explicite). Convertie une seule fois en dossier de
// meme id/nom/planification/favori/inclusion "Sauvegarder puis eteindre" -
// l'id est garde stable, pas besoin de le regenerer. Chaque job de la liste
// recoit folderId = l'id de la chaine. Si un job appartenait a plusieurs
// chaines (possible avec l'ancien modele ou une chaine n'etait qu'une liste
// de jobIds, plus possible avec les dossiers qui sont exclusifs), seule la
// premiere chaine rencontree le garde - les suivantes l'ignorent (avec un
// avertissement) plutot que de choisir en silence lequel gagne.
function migrateChainsToFolders(data) {
  const jobsById = new Map(data.jobs.map((j) => [j.id, j]));
  const claimed = new Set();
  const folders = [];

  for (const chain of data.chains) {
    folders.push({
      id: chain.id,
      name: chain.name,
      schedule: chain.schedule || { enabled: false, triggers: [] },
      favorite: Boolean(chain.favorite),
      includeInShutdownBackup: Boolean(chain.includeInShutdownBackup),
    });
    for (const jobId of chain.jobIds || []) {
      const job = jobsById.get(jobId);
      if (!job) continue;
      if (claimed.has(jobId)) {
        const keptIn = folders.find((f) => f.id === job.folderId)?.name;
        logger.warn(
          `Migration chaines vers dossiers : la sauvegarde "${job.name}" appartenait a plusieurs chaines - ` +
          `gardee uniquement dans "${keptIn}" (chaine "${chain.name}" ignoree pour cette sauvegarde).`
        );
        continue;
      }
      claimed.add(jobId);
      job.folderId = chain.id;
    }
  }

  data.folders = folders;
  delete data.chains;
}

function defaultSettings() {
  return { runScheduledTasksWhenLocked: false, windowsUser: '' };
}

function readConfig() {
  const p = configPath();
  if (!fs.existsSync(p)) {
    return { profiles: [], jobs: [], folders: [], settings: defaultSettings() };
  }
  try {
    const raw = fs.readFileSync(p, 'utf-8');
    const data = JSON.parse(raw);
    if (!Array.isArray(data.profiles)) data.profiles = [];
    if (!Array.isArray(data.jobs)) data.jobs = [];
    if (!data.settings || typeof data.settings !== 'object') data.settings = defaultSettings();

    let changed = false;

    const { jobs, changed: jobsChanged } = migrateJobs(data.jobs);
    if (jobsChanged) {
      data.jobs = jobs;
      changed = true;
    }

    // Doit tourner apres migrateJobs (les jobs doivent deja avoir leur forme
    // definitive, folderId par defaut inclus, avant qu'on le leur reassigne
    // selon leur ancienne chaine).
    if (Array.isArray(data.chains)) {
      migrateChainsToFolders(data);
      changed = true;
    } else if (!Array.isArray(data.folders)) {
      data.folders = [];
    }

    if (changed) writeConfig(data);
    return data;
  } catch {
    return { profiles: [], jobs: [], folders: [], settings: defaultSettings() };
  }
}

function writeConfig(data) {
  const p = configPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf-8');
}

function encryptSecret(plainText) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("Le chiffrement securise (safeStorage) n'est pas disponible sur ce systeme.");
  }
  return safeStorage.encryptString(plainText).toString('base64');
}

function decryptSecret(encoded) {
  if (!encoded) return '';
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("Le chiffrement securise (safeStorage) n'est pas disponible sur ce systeme.");
  }
  return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
}

// ---------------------------------------------------------------------------
// Profils FTP
// ---------------------------------------------------------------------------

// Renvoyee au renderer : jamais le mot de passe, meme chiffre.
function sanitizeProfile(profile) {
  const { passwordEncrypted, ...rest } = profile;
  return { ...rest, hasPassword: Boolean(passwordEncrypted) };
}

function listProfiles() {
  return readConfig().profiles.map(sanitizeProfile);
}

function getProfileWithPassword(profileId) {
  const profile = readConfig().profiles.find((p) => p.id === profileId);
  if (!profile) throw new Error('Profil FTP introuvable.');
  return { ...profile, password: decryptSecret(profile.passwordEncrypted) };
}

function saveProfile(input) {
  const data = readConfig();
  const id = input.id || crypto.randomUUID();
  const existing = data.profiles.find((p) => p.id === id);

  const passwordEncrypted =
    input.password !== undefined && input.password !== ''
      ? encryptSecret(input.password)
      : existing
        ? existing.passwordEncrypted
        : undefined;

  const type = input.type === 'network' ? 'network' : 'ftp';

  const profile = {
    id,
    type,
    name: input.name,
    host: input.host,
    user: input.user,
    passwordEncrypted,
    // Relatif au dossier d'accueil FTP/partage par defaut : un "/" absolu
    // echoue sur les serveurs FTP (souvent Windows) qui ne chrootent pas
    // l'utilisateur et renvoient "553 User not allowed to change directory".
    remoteBasePath: input.remoteBasePath ?? '',
    ...(type === 'ftp'
      ? {
          port: input.port || 21,
          secure: Boolean(input.secure), // true = FTPS explicite
        }
      : {
          share: input.share,
          domain: input.domain || '',
        }),
  };

  data.profiles = existing
    ? data.profiles.map((p) => (p.id === id ? profile : p))
    : [...data.profiles, profile];

  writeConfig(data);
  return sanitizeProfile(profile);
}

function deleteProfile(profileId) {
  const data = readConfig();
  const inUse = data.jobs.some((j) => j.profileId === profileId);
  if (inUse) {
    throw new Error('Ce profil FTP est utilise par au moins une sauvegarde et ne peut pas etre supprime.');
  }
  data.profiles = data.profiles.filter((p) => p.id !== profileId);
  writeConfig(data);
}

// Normalise une liste de declencheurs d'horaire (mode "once" ou "interval",
// jours, heures) - partagee entre saveJob et saveFolder, pour qu'un job et un
// dossier se planifient exactement de la meme facon plutot que d'avoir deux
// implementations qui pourraient diverger avec le temps.
function normalizeScheduleTriggers(triggers) {
  return (triggers || []).map((t) => {
    const isTime = (v) => /^\d{2}:\d{2}$/.test(v);
    const days = Array.isArray(t.days) && t.days.length > 0
      ? t.days.filter((d) => WEEKDAYS.includes(d))
      : [...WEEKDAYS];
    if (t.mode === 'interval') {
      return {
        id: t.id || crypto.randomUUID(),
        mode: 'interval',
        days,
        startTime: isTime(t.startTime) ? t.startTime : '08:00',
        endTime: isTime(t.endTime) ? t.endTime : '18:00',
        intervalMinutes: Math.max(1, Number(t.intervalMinutes) || 60),
      };
    }
    return {
      id: t.id || crypto.randomUUID(),
      mode: 'once',
      days,
      time: isTime(t.time) ? t.time : '20:00',
    };
  });
}

// ---------------------------------------------------------------------------
// Jobs de sauvegarde
// ---------------------------------------------------------------------------

function listJobs() {
  return readConfig().jobs;
}

function getJob(jobId) {
  const job = readConfig().jobs.find((j) => j.id === jobId);
  if (!job) throw new Error('Sauvegarde introuvable.');
  return job;
}

// Resout le "profil" de transport a utiliser pour ce job : soit la connexion
// FTP/reseau enregistree, soit un profil local virtuel (jamais persiste dans
// la liste des connexions) quand le job est configure en sauvegarde locale.
function getJobProfile(job) {
  if (job.localBackup) {
    return { id: null, type: 'local', name: 'Sauvegarde locale', remoteBasePath: job.localDestPath || '' };
  }
  return getProfileWithPassword(job.profileId);
}

function saveJob(input) {
  const data = readConfig();
  const id = input.id || crypto.randomUUID();
  const existing = data.jobs.find((j) => j.id === id);

  const sourcePaths = (input.sourcePaths || []).map((s) => ({
    id: s.id || crypto.randomUUID(),
    path: s.path,
  }));
  if (sourcePaths.length === 0) {
    throw new Error('Ajoute au moins un dossier source.');
  }

  const localBackup = Boolean(input.localBackup);
  if (localBackup && !input.localDestPath) {
    throw new Error('Choisis un dossier de destination.');
  }
  if (!localBackup && !input.profileId) {
    throw new Error('Choisis une connexion.');
  }

  const job = {
    id,
    name: input.name,
    // Sauvegarde locale : pas de connexion, juste un dossier de destination
    // sur ce PC (ou un disque connecte).
    localBackup,
    localDestPath: localBackup ? input.localDestPath : '',
    profileId: localBackup ? null : input.profileId,
    sourcePaths,
    remotePath: input.remotePath || '',
    defaultBackupType: input.defaultBackupType || 'complete',
    // Le formulaire d'edition ne touche pas au favori - on garde la valeur
    // existante, faux par defaut pour une nouvelle sauvegarde.
    favorite: existing ? Boolean(existing.favorite) : false,
    // Dossier auquel appartient le job (voir listFolders/moveJob), null =
    // a la racine. Meme logique que le favori : le formulaire de sauvegarde
    // ne le touche jamais, seul le glisser-deposer dans l'arborescence en
    // change la valeur.
    folderId: existing ? (existing.folderId ?? null) : null,
    retention: {
      keepCycles: Number(input.retention?.keepCycles) || 3,
      // Nombre d'incrementielles/differentielles jouees dans un cycle avant
      // qu'une nouvelle complete ne soit forcee automatiquement (voir
      // scheduler.nextBackupTypeForJob) - au-dela, le cycle est considere
      // termine.
      keepIntermediates: Number(input.retention?.keepIntermediates) || 6,
      maxAgeDays: input.retention?.maxAgeDays ? Number(input.retention.maxAgeDays) : null,
    },
    // Planification automatique (Planificateur de taches Windows) : une liste
    // d'horaires (jour(s) + heure) qui declenchent le type de sauvegarde par
    // defaut du job.
    schedule: {
      enabled: Boolean(input.schedule?.enabled),
      // Deux modes de declenchement par horaire : "once" (une heure fixe par
      // jour coche) ou "interval" (repete toutes les N minutes entre une
      // heure de debut et de fin, les jours coches) - couvre aussi bien "une
      // sauvegarde a 20h" que "toutes les 10 min de 8h a 18h".
      triggers: normalizeScheduleTriggers(input.schedule?.triggers),
    },
    // Inclus ou non dans l'action manuelle "Sauvegarder puis eteindre".
    includeInShutdownBackup: Boolean(input.includeInShutdownBackup),
  };

  data.jobs = existing ? data.jobs.map((j) => (j.id === id ? job : j)) : [...data.jobs, job];
  writeConfig(data);

  fs.mkdirSync(path.join(jobsDataDir(id), 'manifests'), { recursive: true });

  return job;
}

function deleteJob(jobId) {
  const data = readConfig();
  data.jobs = data.jobs.filter((j) => j.id !== jobId);
  writeConfig(data);
  fs.rmSync(jobsDataDir(jobId), { recursive: true, force: true });
}

function toggleJobFavorite(jobId) {
  const data = readConfig();
  const job = data.jobs.find((j) => j.id === jobId);
  if (!job) throw new Error('Sauvegarde introuvable.');
  job.favorite = !job.favorite;
  writeConfig(data);
  return job;
}

// Trouve un nom de copie libre ("Copie de X", puis "Copie de X (2)", (3)...)
// pour que deux duplications successives du meme job ne se retrouvent jamais
// avec le meme nom - la carte/le formulaire n'ont alors aucun moyen de les
// distinguer a l'oeil.
function nextCopyName(jobs, originalName) {
  const base = `Copie de ${originalName}`;
  const taken = new Set(jobs.map((j) => j.name));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base} (${n})`)) n++;
  return `${base} (${n})`;
}

// Duplique un job existant : meme configuration (sources, destination,
// retention, planification...), mais avec un nouvel id et sans rien de son
// historique - c'est une nouvelle sauvegarde independante, qui devra refaire
// sa propre complete initiale. Sert notamment a obtenir "la meme sauvegarde
// vers une autre destination" : on duplique puis on modifie juste la
// destination de la copie (voir openJobForm cote renderer).
//
// La planification et l'inclusion dans "Sauvegarder puis eteindre" ne sont
// PAS reprises (mises a false/desactivee) : reprendre ces reglages tel quel
// creerait silencieusement une deuxieme sauvegarde planifiee vers la meme
// destination que l'originale, avant meme que l'utilisateur n'ait eu la
// main pour l'ajuster.
function duplicateJob(jobId) {
  const data = readConfig();
  const original = data.jobs.find((j) => j.id === jobId);
  if (!original) throw new Error('Sauvegarde introuvable.');

  const id = crypto.randomUUID();
  const job = {
    ...original,
    id,
    name: nextCopyName(data.jobs, original.name),
    favorite: false,
    sourcePaths: original.sourcePaths.map((s) => ({ id: crypto.randomUUID(), path: s.path })),
    retention: { ...original.retention },
    schedule: { enabled: false, triggers: normalizeScheduleTriggers(original.schedule?.triggers) },
    includeInShutdownBackup: false,
  };

  // Inseree juste apres l'original dans data.jobs, meme dossier - la copie
  // apparait immediatement a cote de la sauvegarde dont elle vient plutot
  // qu'en fin de liste, plus simple a retrouver pour l'ajuster.
  const originalIndex = data.jobs.findIndex((j) => j.id === jobId);
  data.jobs.splice(originalIndex + 1, 0, job);
  writeConfig(data);

  fs.mkdirSync(path.join(jobsDataDir(id), 'manifests'), { recursive: true });

  return job;
}

// ---------------------------------------------------------------------------
// Dossiers de sauvegardes (plusieurs jobs enchaines dans un ordre choisi -
// voir scheduler.runFolder). Un job appartient a au plus un dossier a la
// fois (job.folderId, voir saveJob/moveJob) - contrairement a l'ancien
// modele de chaines, un dossier ne porte donc pas lui-meme la liste de ses
// jobs, juste ses reglages propres (planification, favori, shutdown-backup).
// ---------------------------------------------------------------------------

function listFolders() {
  return readConfig().folders;
}

function getFolder(folderId) {
  const folder = readConfig().folders.find((f) => f.id === folderId);
  if (!folder) throw new Error('Dossier introuvable.');
  return folder;
}

function saveFolder(input) {
  const data = readConfig();
  const id = input.id || crypto.randomUUID();
  const existing = data.folders.find((f) => f.id === id);

  if (!input.name || !input.name.trim()) {
    throw new Error('Donne un nom au dossier.');
  }

  const folder = {
    id,
    name: input.name,
    // Meme forme que le "schedule" d'un job (voir normalizeScheduleTriggers) -
    // un dossier se planifie exactement comme un job, juste avec plusieurs
    // sauvegardes enchainees au lieu d'une seule.
    schedule: {
      enabled: Boolean(input.schedule?.enabled),
      triggers: normalizeScheduleTriggers(input.schedule?.triggers),
    },
    // Le formulaire d'edition ne touche pas au favori - meme logique que pour
    // un job (voir saveJob) : on garde la valeur existante, faux par defaut.
    favorite: existing ? Boolean(existing.favorite) : false,
    // Inclus ou non dans l'action manuelle "Sauvegarder puis eteindre" -
    // meme champ que pour un job (voir saveJob), un dossier peut aussi y
    // etre ajoute directement plutot que de cocher chacune des sauvegardes
    // qu'il contient.
    includeInShutdownBackup: Boolean(input.includeInShutdownBackup),
  };

  data.folders = existing ? data.folders.map((f) => (f.id === id ? folder : f)) : [...data.folders, folder];
  writeConfig(data);
  return folder;
}

// Supprimer un dossier ne supprime jamais les jobs qu'il contient - ils
// remontent a la racine (folderId: null), un dossier n'est qu'un
// regroupement/ordre d'execution, pas un conteneur qui possede ses jobs.
function deleteFolder(folderId) {
  const data = readConfig();
  data.folders = data.folders.filter((f) => f.id !== folderId);
  data.jobs = data.jobs.map((j) => (j.folderId === folderId ? { ...j, folderId: null } : j));
  writeConfig(data);
}

function toggleFolderFavorite(folderId) {
  const data = readConfig();
  const folder = data.folders.find((f) => f.id === folderId);
  if (!folder) throw new Error('Dossier introuvable.');
  folder.favorite = !folder.favorite;
  writeConfig(data);
  return folder;
}

// Deplace un job vers un autre dossier (ou la racine si folderId est
// null/absent), et le repositionne dans data.jobs juste apres afterJobId -
// ou en fin de tableau si absent. Toujours correct : l'ordre affiche/execute
// pour un dossier (ou la racine) donne ne depend que de la position relative
// entre jobs de meme folderId, peu importe leur position par rapport aux
// jobs des autres dossiers.
function moveJob(jobId, { folderId = null, afterJobId } = {}) {
  const data = readConfig();
  const index = data.jobs.findIndex((j) => j.id === jobId);
  if (index === -1) throw new Error('Sauvegarde introuvable.');

  const [job] = data.jobs.splice(index, 1);
  job.folderId = folderId || null;

  const afterIndex = afterJobId ? data.jobs.findIndex((j) => j.id === afterJobId) : -1;
  if (afterIndex === -1) {
    data.jobs.push(job);
  } else {
    data.jobs.splice(afterIndex + 1, 0, job);
  }

  writeConfig(data);
  return job;
}

// ---------------------------------------------------------------------------
// Parametres globaux (pour l'instant : compte Windows optionnel pour que les
// taches planifiees puissent s'executer meme poste deconnecte - voir
// task-scheduler.js. Un seul reglage pour toute l'appli, pas par job/dossier,
// puisqu'un seul compte Windows existe sur la machine.)
// ---------------------------------------------------------------------------

// Renvoyee au renderer : jamais le mot de passe, meme chiffre - meme logique
// que sanitizeProfile pour un profil FTP.
function getSettings() {
  const { windowsPasswordEncrypted, ...settings } = readConfig().settings;
  return { ...settings, hasWindowsPassword: Boolean(windowsPasswordEncrypted) };
}

// Reservee a task-scheduler.js (jamais exposee via IPC/preload) : seul
// endroit ou le mot de passe Windows est dechiffre, juste avant de l'inserer
// dans l'appel schtasks.
function getWindowsPasswordPlain() {
  const { settings } = readConfig();
  return decryptSecret(settings.windowsPasswordEncrypted);
}

function saveSettings(input) {
  const data = readConfig();
  const existing = data.settings;

  const windowsPasswordEncrypted =
    input.windowsPassword !== undefined && input.windowsPassword !== ''
      ? encryptSecret(input.windowsPassword)
      : existing.windowsPasswordEncrypted;

  data.settings = {
    runScheduledTasksWhenLocked: Boolean(input.runScheduledTasksWhenLocked),
    windowsUser: input.windowsUser || '',
    windowsPasswordEncrypted,
  };
  writeConfig(data);
  return getSettings();
}

module.exports = {
  listProfiles,
  getProfileWithPassword,
  saveProfile,
  deleteProfile,
  listJobs,
  getJob,
  getJobProfile,
  saveJob,
  toggleJobFavorite,
  duplicateJob,
  deleteJob,
  jobsDataDir,
  lockFilePath,
  listFolders,
  getFolder,
  saveFolder,
  deleteFolder,
  toggleFolderFavorite,
  moveJob,
  getSettings,
  getWindowsPasswordPlain,
  saveSettings,
  WEEKDAYS,
};
