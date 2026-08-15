const { Client } = require('basic-ftp');
const fs = require('fs');
const path = require('path');
const logger = require('./logger');

function joinRemote(...parts) {
  return path.posix.join(...parts.map((p) => String(p).replace(/\\/g, '/')));
}

async function connect(profile) {
  const client = new Client(30 * 1000);
  // Journalise le dialogue FTP brut (commandes envoyees + reponses du
  // serveur, ex: "> CWD sauve" / "< 553 User not allowed to change
  // directory") - indispensable pour diagnostiquer les erreurs serveur
  // (permissions, chemin invalide...) qui sont sinon reduites a un seul
  // message final peu explicite.
  client.ftp.verbose = true;
  client.ftp.log = (message) => logger.info(`[FTP ${profile.host}] ${message}`);
  try {
    await client.access({
      host: profile.host,
      port: profile.port || 21,
      user: profile.user,
      password: profile.password,
      secure: profile.secure ? true : false,
    });
  } catch (err) {
    client.close();
    throw err;
  }
  return client;
}

// Le login seul (PWD) ne suffit pas a garantir qu'une sauvegarde reussira :
// certains comptes FTP (ex: Pure-FTPd avec le flag "creation de repertoire
// interdite") se connectent et naviguent sans probleme, mais refusent tout
// MKD - une restriction qui ne se voyait sinon qu'au moment, bien plus genant,
// d'une vraie sauvegarde (voir buildManifest/uploadFile). On verifie donc ici
// la capacite reelle a creer un dossier, la ou la sauvegarde le fera
// vraiment : dans le "dossier distant de base" du profil (ou a la racine s'il
// est vide), via un dossier probe cree puis aussitot supprime.
async function testConnection(profile) {
  const client = await connect(profile);
  try {
    if (profile.remoteBasePath) {
      try {
        await client.cd(profile.remoteBasePath);
      } catch (err) {
        throw new Error(`Dossier de base "${profile.remoteBasePath}" introuvable ou inaccessible : ${err.message}`);
      }
    }
    const probeName = `.sauvegardes_test_${Date.now()}`;
    try {
      await client.ensureDir(probeName);
      await client.cdup();
      await client.removeDir(probeName);
    } catch (err) {
      throw new Error(
        `Connexion et navigation reussies, mais ce compte ne peut pas creer de dossier ici : ${err.message}. ` +
        `Renseigne un "dossier distant de base" pointant vers un dossier existant sur lequel ce compte a deja les droits d'ecriture.`
      );
    }
    return { ok: true };
  } finally {
    client.close();
  }
}

// ensureDir() deplace le repertoire de travail courant du client vers ce
// dossier (en le creant au besoin) - comportement documente de basic-ftp.
async function ensureRemoteDir(client, remoteDirPath) {
  await client.ensureDir(remoteDirPath);
}

async function uploadFile(client, localPath, remoteFullPath, onBytes) {
  const remoteDir = path.posix.dirname(remoteFullPath);
  const fileName = path.posix.basename(remoteFullPath);
  await ensureRemoteDir(client, remoteDir);
  if (onBytes) client.trackProgress((info) => onBytes(info.bytes));
  try {
    await client.uploadFrom(localPath, fileName);
  } finally {
    if (onBytes) client.trackProgress();
  }
}

async function downloadFile(client, remoteFullPath, localPath, onBytes) {
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  if (onBytes) client.trackProgress((info) => onBytes(info.bytes));
  try {
    await client.downloadTo(localPath, remoteFullPath);
  } finally {
    if (onBytes) client.trackProgress();
  }
}

async function removeRemoteDir(client, remoteDirPath) {
  await client.removeDir(remoteDirPath);
}

// Format uniforme entre les 3 transports (voir network-client.js/local-client.js) :
// { name, isFile, size }[] - size en octets pour les fichiers, null pour un
// dossier. basic-ftp fournit deja tout ca directement via FileInfo.
async function listRemoteDir(client, remoteDirPath) {
  const entries = await client.list(remoteDirPath);
  return entries.map((e) => ({ name: e.name, isFile: e.isFile, size: e.isFile ? e.size : null }));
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
