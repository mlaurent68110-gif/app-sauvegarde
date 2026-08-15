const { execFile } = require('child_process');
const util = require('util');
const { getInvocationCommandLine } = require('./app-invocation');
const logger = require('./logger');
const store = require('./crypto-store');

const execFileAsync = util.promisify(execFile);

// Ne jamais reutiliser err.message/err.cmd tels quels pour logguer/remonter
// une erreur schtasks : ces champs contiennent la commande complete telle
// qu'executee, donc le mot de passe Windows en clair si /RP a ete utilise
// (voir credentialArgs) - execFile les construit a partir des arguments
// bruts des qu'un code de sortie non nul est renvoye. Seuls stdout/stderr
// (jamais un echo de la commande elle-meme) sont surs a reutiliser.
function sanitizeExecError(err) {
  const output = `${err.stderr || ''}${err.stdout || ''}`.trim();
  return output || 'La commande schtasks a echoue (aucun detail disponible).';
}

// Args /RU (utilisateur) /RP (mot de passe) optionnels, ajoutes seulement si
// l'utilisateur a active et renseigne un compte Windows dans les parametres
// (voir crypto-store.getSettings, reglage unique pour toute l'appli) - sans
// eux, Windows peut ne pas declencher la tache si le poste est verrouille ou
// l'utilisateur deconnecte ; avec, elle s'execute dans tous les cas. Jamais
// de /Z ("ne pas enregistrer le mot de passe") : ce flag limiterait la
// tache aux ressources locales, cassant les sauvegardes reseau/FTP.
function credentialArgs() {
  const settings = store.getSettings();
  if (!settings.runScheduledTasksWhenLocked || !settings.windowsUser || !settings.hasWindowsPassword) return [];
  const password = store.getWindowsPasswordPlain();
  if (!password) return [];
  return ['/RU', settings.windowsUser, '/RP', password];
}

function taskName(jobId, triggerId) {
  return `AppSauvegardes_${jobId}_${triggerId}`;
}

async function deleteTask(name) {
  try {
    await execFileAsync('schtasks', ['/delete', '/tn', name, '/f']);
  } catch (err) {
    const output = `${err.stdout || ''}${err.stderr || ''}`;
    // Deja absente (jamais creee, ou supprimee manuellement) : c'est
    // exactement l'etat qu'on cherchait a obtenir, pas une vraie erreur.
    if (!/cannot find|ERROR: The system cannot find/i.test(output)) {
      logger.warn(`Suppression de la tache planifiee "${name}" en echec : ${err.message}`);
    }
  }
}

// Supprime toutes les taches Windows existantes pour ce job. schtasks ne
// permet pas de filtrer par prefixe a la requete : on liste tout et on
// filtre nous-memes sur le prefixe de nom qu'on utilise pour ce job.
async function removeAllTriggersForJob(jobId) {
  let stdout = '';
  try {
    const result = await execFileAsync('schtasks', ['/query', '/fo', 'CSV', '/nh']);
    stdout = result.stdout;
  } catch {
    return;
  }
  const prefix = `AppSauvegardes_${jobId}_`;
  const names = stdout
    .split(/\r?\n/)
    .map((line) => line.split(',')[0]?.replace(/^"|"$/g, '').replace(/^\\+/, ''))
    .filter((name) => name && name.startsWith(prefix));
  for (const name of names) {
    await deleteTask(name);
  }
}

function minutesSinceMidnight(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

// Duree au format attendu par /du : HHHH:MM.
function formatDuration(totalMinutes) {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${String(hours).padStart(4, '0')}:${String(minutes).padStart(2, '0')}`;
}

async function createTask(name, commandLine, trigger) {
  const base = ['/create', '/f', '/tn', name, '/tr', commandLine, '/sc', 'WEEKLY', '/d', trigger.days.join(',')];

  let scheduleArgs;
  if (trigger.mode === 'interval') {
    const totalMinutes = minutesSinceMidnight(trigger.endTime) - minutesSinceMidnight(trigger.startTime);
    if (totalMinutes <= 0) {
      throw new Error(`L'heure de fin (${trigger.endTime}) doit etre apres l'heure de debut (${trigger.startTime}).`);
    }
    scheduleArgs = ['/st', trigger.startTime, '/du', formatDuration(totalMinutes), '/ri', String(trigger.intervalMinutes)];
  } else {
    scheduleArgs = ['/st', trigger.time];
  }

  try {
    await execFileAsync('schtasks', [...base, ...scheduleArgs, ...credentialArgs()]);
  } catch (err) {
    throw new Error(sanitizeExecError(err));
  }
}

// Cree une tache Windows factice (jamais destinee a se declencher - inerte,
// supprimee juste apres) avec les identifiants fournis, pour verifier qu'ils
// sont valides aupres de schtasks sans attendre le prochain vrai
// declenchement planifie pour le decouvrir. Meme esprit que
// transport.testConnection pour un profil FTP.
async function testWindowsCredentials(windowsUser, windowsPassword) {
  const name = `AppSauvegardesTest_${Date.now()}`;
  const inOneHour = new Date(Date.now() + 60 * 60000);
  const time = `${String(inOneHour.getHours()).padStart(2, '0')}:${String(inOneHour.getMinutes()).padStart(2, '0')}`;
  try {
    await execFileAsync('schtasks', [
      '/create', '/f', '/tn', name, '/tr', 'cmd.exe /c exit',
      '/sc', 'ONCE', '/st', time,
      '/RU', windowsUser, '/RP', windowsPassword,
    ]);
  } catch (err) {
    throw new Error(sanitizeExecError(err));
  } finally {
    await deleteTask(name);
  }
}

function describeTrigger(trigger) {
  const days = trigger.days.join(',');
  return trigger.mode === 'interval'
    ? `${days} toutes les ${trigger.intervalMinutes} min de ${trigger.startTime} a ${trigger.endTime}`
    : `${days} a ${trigger.time}`;
}

// Recree entierement les taches planifiees d'un job a partir de sa
// configuration actuelle (plus simple et plus sur qu'un diff fin
// trigger par trigger, et les triggers sont peu nombreux).
async function syncJobSchedule(job) {
  await removeAllTriggersForJob(job.id);
  if (!job.schedule?.enabled || job.schedule.triggers.length === 0) return;

  const commandLine = getInvocationCommandLine(`--run-scheduled-job=${job.id}`);
  for (const trigger of job.schedule.triggers) {
    const name = taskName(job.id, trigger.id);
    try {
      await createTask(name, commandLine, trigger);
      logger.info(`Tache planifiee "${name}" creee - ${describeTrigger(trigger)}.`);
    } catch (err) {
      logger.error(`Creation de la tache planifiee "${name}" en echec : ${err.message}`);
      throw new Error(`Impossible de programmer l'horaire (${describeTrigger(trigger)}) : ${err.message}`);
    }
  }
}

// Meme mecanique que pour un job (voir syncJobSchedule ci-dessus), mais avec
// un prefixe de nom de tache distinct (AppSauvegardesChain_ au lieu de
// AppSauvegardes_) - jobs et chaines ont chacun leur propre espace de noms,
// jamais melanges au listing/nettoyage meme si un id de chaine ressemblait a
// un id de job.
function taskNameForChain(chainId, triggerId) {
  return `AppSauvegardesChain_${chainId}_${triggerId}`;
}

async function removeAllTriggersForChain(chainId) {
  let stdout = '';
  try {
    const result = await execFileAsync('schtasks', ['/query', '/fo', 'CSV', '/nh']);
    stdout = result.stdout;
  } catch {
    return;
  }
  const prefix = `AppSauvegardesChain_${chainId}_`;
  const names = stdout
    .split(/\r?\n/)
    .map((line) => line.split(',')[0]?.replace(/^"|"$/g, '').replace(/^\\+/, ''))
    .filter((name) => name && name.startsWith(prefix));
  for (const name of names) {
    await deleteTask(name);
  }
}

async function syncChainSchedule(chain) {
  await removeAllTriggersForChain(chain.id);
  if (!chain.schedule?.enabled || chain.schedule.triggers.length === 0) return;

  const commandLine = getInvocationCommandLine(`--run-scheduled-chain=${chain.id}`);
  for (const trigger of chain.schedule.triggers) {
    const name = taskNameForChain(chain.id, trigger.id);
    try {
      await createTask(name, commandLine, trigger);
      logger.info(`Tache planifiee "${name}" creee - ${describeTrigger(trigger)}.`);
    } catch (err) {
      logger.error(`Creation de la tache planifiee "${name}" en echec : ${err.message}`);
      throw new Error(`Impossible de programmer l'horaire (${describeTrigger(trigger)}) : ${err.message}`);
    }
  }
}

module.exports = {
  syncJobSchedule,
  removeAllTriggersForJob,
  syncChainSchedule,
  removeAllTriggersForChain,
  testWindowsCredentials,
};
