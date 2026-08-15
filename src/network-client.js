const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');
const logger = require('./logger');

const execFileAsync = util.promisify(execFile);

// Sans ceci, "net use" peut rester bloque indefiniment si l'hote ne repond
// pas du tout (contrairement a un hote qui refuse activement la connexion,
// qui echoue vite) - observe en conditions reelles : ni le bouton "Arreter"
// ni la croix d'une chaine ne peuvent interrompre un appel systeme en cours,
// seul un timeout explicite peut le faire echouer proprement. 20s est deja
// tres large pour une operation reseau local (LAN) - au-dela, quelque chose
// ne va manifestement pas plutot que d'etre juste "lent".
const NET_USE_TIMEOUT_MS = 20 * 1000;

// Meme convention de chemin "logique" que ftp-client (segments separes par
// '/'), pour que backup-engine/retention/restore-engine restent identiques
// quel que soit le transport choisi.
function joinRemote(...parts) {
  return path.posix.join(...parts.map((p) => String(p).replace(/\\/g, '/')));
}

function uncBase(profile) {
  return `\\\\${profile.host}\\${profile.share}`;
}

// Convertit un chemin logique (posix, ex: "sau_ftp/test_sau/2026..._full")
// en chemin Windows reel sur le partage.
function toWindowsPath(profile, logicalPath) {
  const clean = String(logicalPath).replace(/^\/+/, '');
  const winRelative = clean ? clean.split('/').join('\\') : '';
  return winRelative ? `${uncBase(profile)}\\${winRelative}` : uncBase(profile);
}

// Ferme toute session SMB deja ouverte vers ce serveur. Necessaire car
// Windows met en cache l'etat d'authentification par session : si une
// premiere tentative echoue (mauvais identifiants, partage pas encore
// enregistre, etc.), les sessions suivantes reutilisent ce meme etat rate
// meme apres avoir ajoute les bons identifiants via cmdkey - jusqu'a ce que
// la session soit explicitement fermee. C'est ce qui fait croire a tort
// qu'il faut lancer l'appli en administrateur (qui, lui, repart d'une
// session neuve).
async function disconnectExisting(profile) {
  // On ne peut pas se contenter de deviner une ou deux formes de nom de
  // ressource ("\\hote\partage", "\\hote"...) : une session peut avoir ete
  // ouverte sous une toute autre forme (ex. connexion manuelle depuis
  // l'Explorateur avec un identifiant different). Tant qu'une session vers ce
  // serveur existe avec un identifiant different, Windows refuse la nouvelle
  // connexion (erreur systeme 1219 : "plusieurs connexions... plus d'un nom
  // utilisateur"). On enumere donc les connexions reellement ouvertes via
  // "net use" et on supprime toutes celles qui concernent ce serveur, quelle
  // que soit leur forme exacte.
  let listing = '';
  try {
    const { stdout } = await execFileAsync('net', ['use'], { timeout: NET_USE_TIMEOUT_MS });
    listing = stdout;
  } catch (err) {
    listing = err.stdout || '';
  }
  const hostLower = profile.host.toLowerCase();
  const targets = new Set();
  for (const line of listing.split(/\r?\n/)) {
    const match = line.match(/\\\\\S+/);
    if (match && match[0].toLowerCase().includes(hostLower)) {
      targets.add(match[0]);
    }
  }
  for (const target of targets) {
    try {
      await execFileAsync('net', ['use', target, '/delete', '/y'], { timeout: NET_USE_TIMEOUT_MS });
    } catch {
      // Deja deconnecte entre-temps (ou timeout) : pas grave, la connexion va
      // etre retentee juste apres de toute facon.
    }
  }
}

// Etablit directement la session SMB vers le partage avec "net use", plutot
// que d'enregistrer les identifiants via cmdkey et d'esperer que Windows
// s'authentifie tout seul au prochain acces au chemin UNC. Cette approche
// passive echouait de facon peu fiable et masquee : fs.readdir sur un chemin
// UNC remonte un code d'erreur Windows non traduit par libuv ("UNKNOWN")
// des que l'auth echoue, quelle qu'en soit la cause reelle (mauvais mot de
// passe, partage inexistant, acces refuse...). En authentifiant nous-memes
// via "net use", on obtient le vrai message d'erreur de net.exe.
//
// Le mot de passe est passe directement comme argument de la ligne de
// commande, plutot que via le place-holder "*" (qui declenche un prompt lu
// sur l'entree standard). C'etait plus prudent en apparence (evite d'exposer
// le mot de passe en argument), mais net.exe lit alors ce prompt via la page
// de code OEM de la console (ex. cp850 en France), alors que Node ecrit la
// chaine en UTF-8 sur stdin : tout mot de passe contenant un caractere non-
// ASCII (accent, symbole...) est alors corrompu silencieusement, et
// l'authentification echoue avec l'erreur systeme 1326 ("mot de passe
// incorrect") meme quand le mot de passe est correct. En le passant en
// argument, Windows le transmet a net.exe via la ligne de commande en UTF-16
// (CreateProcess/CommandLineToArgvW), sans conversion foireuse - et comme on
// utilise execFile avec un tableau d'arguments (jamais une chaine shell),
// il n'y a pas de risque d'injection de commande.
async function connectShare(profile) {
  const userArg = profile.domain ? `${profile.domain}\\${profile.user}` : profile.user;
  try {
    await execFileAsync(
      'net',
      ['use', uncBase(profile), profile.password, `/user:${userArg}`, '/persistent:no'],
      { timeout: NET_USE_TIMEOUT_MS }
    );
  } catch (err) {
    if (err.killed) {
      throw new Error(
        `Aucune reponse de "${profile.host}" apres ${NET_USE_TIMEOUT_MS / 1000}s - hote injoignable ou reseau tres lent (pas un refus de connexion, qui aurait echoue immediatement).`
      );
    }
    const output = `${err.stdout || ''}${err.stderr || ''}`.trim();
    throw new Error(`net use a echoue (code ${err.code}) : ${output || err.message}`);
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connect(profile) {
  logger.info(`[SMB ${profile.host}] Connexion au partage "${profile.share}" (utilisateur=${profile.user})...`);
  await disconnectExisting(profile);
  try {
    await connectShare(profile);
  } catch (err) {
    // Certains serveurs (NAS grand public notamment) ne liberent pas la
    // ressource instantanement apres la fermeture de session ci-dessus : une
    // reconnexion immediate echoue alors avec "nom de reseau introuvable"
    // meme si le partage et les identifiants sont corrects. Un court delai
    // puis une seconde tentative absorbe ce cas sans affecter le cas normal.
    logger.warn(`[SMB ${profile.host}] Premiere tentative "net use" en echec, nouvel essai dans 1s : ${err.message}`);
    await delay(1000);
    await connectShare(profile);
  }
  logger.info(`[SMB ${profile.host}] Connexion au partage "${profile.share}" reussie.`);
  return { profile, close() {} };
}

// Comme pour ftp-client : lister le dossier ne garantit pas qu'on peut y
// creer un dossier (ACL en lecture seule sur le partage ou un sous-dossier
// precis). On verifie la capacite d'ecriture reelle, au meme endroit que la
// sauvegarde l'utilisera (le "dossier distant de base" du profil), via un
// dossier probe cree puis aussitot supprime.
async function testConnection(profile) {
  const client = await connect(profile);
  try {
    const basePath = toWindowsPath(profile, profile.remoteBasePath || '');
    try {
      await fs.promises.readdir(basePath);
    } catch (err) {
      throw new Error(`Dossier de base introuvable ou inaccessible (${basePath}) : ${err.message}`);
    }
    const probePath = path.join(basePath, `.sauvegardes_test_${Date.now()}`);
    try {
      await fs.promises.mkdir(probePath);
      await fs.promises.rmdir(probePath);
    } catch (err) {
      throw new Error(
        `Connexion et acces au dossier reussis, mais impossible d'y creer un dossier (droits d'ecriture insuffisants) : ${err.message}`
      );
    }
    return { ok: true };
  } finally {
    client.close();
  }
}

async function ensureRemoteDir(client, remoteDirPath) {
  const winPath = toWindowsPath(client.profile, remoteDirPath);
  await fs.promises.mkdir(winPath, { recursive: true });
}

// Copie en flux plutot que fs.copyFile (copie atomique sans etape
// intermediaire) : pour un fichier de plusieurs Go, copyFile ne rend la main
// qu'une fois termine, sans aucune progression possible entre-temps.
function copyFileWithProgress(src, dest, onBytes) {
  return new Promise((resolve, reject) => {
    const readStream = fs.createReadStream(src);
    const writeStream = fs.createWriteStream(dest);
    let transferred = 0;
    if (onBytes) {
      readStream.on('data', (chunk) => {
        transferred += chunk.length;
        onBytes(transferred);
      });
    }
    readStream.on('error', reject);
    writeStream.on('error', reject);
    writeStream.on('finish', resolve);
    readStream.pipe(writeStream);
  });
}

async function uploadFile(client, localPath, remoteFullPath, onBytes) {
  const remoteDir = path.posix.dirname(remoteFullPath);
  await ensureRemoteDir(client, remoteDir);
  const winPath = toWindowsPath(client.profile, remoteFullPath);
  await copyFileWithProgress(localPath, winPath, onBytes);
}

async function downloadFile(client, remoteFullPath, localPath, onBytes) {
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  const winPath = toWindowsPath(client.profile, remoteFullPath);
  await copyFileWithProgress(winPath, localPath, onBytes);
}

// maxRetries/retryDelay : voir le meme commentaire dans local-client.js -
// un verrou transitoire (antivirus, indexeur...) sur un fichier du partage
// declenche un EPERM/EBUSY que Node reessaie plutot que d'abandonner tout de
// suite.
async function removeRemoteDir(client, remoteDirPath) {
  const winPath = toWindowsPath(client.profile, remoteDirPath);
  await fs.promises.rm(winPath, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 300,
  });
}

// Format uniforme entre les 3 transports (voir ftp-client.js/local-client.js) :
// { name, isFile, size }[]. readdir() ne donne que le nom/type (Dirent), pas
// la taille - un stat() complementaire par fichier (pas les dossiers) la
// complete. Cout negligeable : lecture locale/LAN, pas un aller-retour FTP.
async function listRemoteDir(client, remoteDirPath) {
  const winPath = toWindowsPath(client.profile, remoteDirPath);
  const entries = await fs.promises.readdir(winPath, { withFileTypes: true });
  return Promise.all(entries.map(async (entry) => {
    const isFile = entry.isFile();
    let size = null;
    if (isFile) {
      try {
        size = (await fs.promises.stat(path.join(winPath, entry.name))).size;
      } catch {
        // Fichier disparu entre le readdir et le stat (rare) : on le laisse
        // remonter comme present (trouve par le readdir) mais sans taille
        // verifiable, plutot que de faire echouer tout le listing pour ca.
        size = null;
      }
    }
    return { name: entry.name, isFile, size };
  }));
}

module.exports = {
  joinRemote,
  connect,
  testConnection,
  ensureRemoteDir,
  uploadFile,
  downloadFile,
  removeRemoteDir,
  listRemoteDir,
};
