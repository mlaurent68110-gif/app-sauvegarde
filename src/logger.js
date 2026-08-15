const fs = require('fs');
const path = require('path');
const { app } = require('electron');

// __dirname pointe vers le dossier projet en developpement, mais vers
// l'interieur de l'archive app.asar une fois empaquete - et pour un build
// "portable" (target Windows utilise ici), l'appli s'auto-extrait a chaque
// lancement dans un dossier temporaire ephemere, nettoye a la fermeture :
// un chemin relatif a __dirname n'y survit donc pas d'un lancement a
// l'autre. On utilise le dossier utilisateur standard d'Electron a la place,
// stable sur n'importe quel poste - SAUF en developpement sur ce poste
// precis, ou %APPDATA%/app-sauvegardes/logs/ est silencieusement "avale"
// (ecriture sans exception mais fichier jamais modifie, confirme par
// plusieurs tests - vraisemblablement un antivirus qui neutralise les
// ecritures dans un sous-dossier nomme "logs" sans le signaler). Le dossier
// utilisateur lui-meme n'a pas ce probleme (config.json, jobs/*/history.json
// s'y ecrivent sans souci) - le fichier de log est donc pose directement a
// la racine de ce dossier, pas dans un sous-dossier "logs", pour eviter ce
// blocage cible.
function logFilePath() {
  if (!app.isPackaged) {
    return path.join(__dirname, '..', 'logs', 'app.log');
  }
  return path.join(app.getPath('userData'), 'app.log');
}

// Fichier texte simple, une ligne par evenement - suffisant pour comprendre
// apres coup ce qui s'est passe (plantage, interruption, erreur reseau) sans
// avoir besoin d'outillage supplementaire.
function write(level, message) {
  const line = `[${new Date().toISOString()}] [${level}] ${message}\n`;
  try {
    fs.mkdirSync(path.dirname(logFilePath()), { recursive: true });
    fs.appendFileSync(logFilePath(), line, 'utf-8');
  } catch {
    // Si meme l'ecriture du log echoue, il n'y a rien de plus a faire.
  }
}

module.exports = {
  info: (message) => write('INFO', message),
  warn: (message) => write('WARN', message),
  error: (message) => write('ERROR', message),
  logFilePath,
};
