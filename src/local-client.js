const fs = require('fs');
const path = require('path');

// Meme convention de chemin "logique" que ftp-client/network-client (segments
// separes par '/'), pour que backup-engine/retention/restore-engine restent
// identiques quel que soit le transport choisi.
function joinRemote(...parts) {
  return path.posix.join(...parts.map((p) => String(p).replace(/\\/g, '/')));
}

// Convertit un chemin logique (posix) en chemin reel. Le dossier de
// destination du profil (remoteBasePath) est deja inclus au debut de ce
// chemin logique par joinRemote() - il ne reste qu'a reconvertir les
// separateurs vers le format natif, sans re-prefixer la base (sinon on
// obtient un chemin invalide du type "D:\dest\D:\dest\...\fichier").
function toLocalPath(logicalPath) {
  return String(logicalPath).split('/').join(path.sep);
}

// Pas de session a etablir : le dossier de destination est directement
// accessible sur ce PC, sans identifiants reseau.
async function connect(profile) {
  return { profile, close() {} };
}

async function testConnection(profile) {
  if (!profile.remoteBasePath) {
    throw new Error('Choisis un dossier de destination.');
  }
  await fs.promises.mkdir(profile.remoteBasePath, { recursive: true });
  await fs.promises.access(profile.remoteBasePath, fs.constants.W_OK);
  return { ok: true };
}

async function ensureRemoteDir(client, remoteDirPath) {
  await fs.promises.mkdir(toLocalPath(remoteDirPath), { recursive: true });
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
  await copyFileWithProgress(localPath, toLocalPath(remoteFullPath), onBytes);
}

async function downloadFile(client, remoteFullPath, localPath, onBytes) {
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  await copyFileWithProgress(toLocalPath(remoteFullPath), localPath, onBytes);
}

// maxRetries/retryDelay : sous Windows, un antivirus (Defender...) peut
// verrouiller brievement un fichier tout juste ecrit pendant son scan, ce qui
// fait echouer le lstat/unlink sous-jacent avec EPERM - une erreur purement
// transitoire, sans rapport avec les droits de l'utilisateur. Node reessaie
// alors automatiquement au lieu d'abandonner des la premiere collision.
async function removeRemoteDir(client, remoteDirPath) {
  await fs.promises.rm(toLocalPath(remoteDirPath), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 300,
  });
}

// Format uniforme entre les 3 transports (voir ftp-client.js/network-client.js) :
// { name, isFile, size }[]. Meme complement de taille par stat() que
// network-client.js - voir son commentaire.
async function listRemoteDir(client, remoteDirPath) {
  const dirPath = toLocalPath(remoteDirPath);
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  return Promise.all(entries.map(async (entry) => {
    const isFile = entry.isFile();
    let size = null;
    if (isFile) {
      try {
        size = (await fs.promises.stat(path.join(dirPath, entry.name))).size;
      } catch {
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
