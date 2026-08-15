const { app } = require('electron');

// Comment relancer CETTE appli en arriere-plan (sans fenetre) pour executer
// une action planifiee, depuis le Planificateur de taches Windows ou un
// raccourci Bureau. En developpement, l'executable est electron.exe generique
// (node_modules/electron/dist/electron.exe) : il faut lui preciser le
// dossier de l'appli en premier argument. Une fois empaquetee (build
// portable), l'executable EST l'appli - inutile de repreciser son propre
// chemin.
//
// BUG CORRIGE : pour un build "portable" (electron-builder, cible utilisee
// par ce projet - voir package.json), process.execPath ne pointe PAS vers
// l'exe portable lui-meme, mais vers une copie auto-extraite dans un dossier
// TEMPORAIRE cree a chaque lancement (ex: %TEMP%\<id-aleatoire>\App
// Sauvegardes.exe) et supprimee ensuite. Une tache planifiee enregistree
// avec ce chemin devenait donc invalide des la fin de la session qui l'avait
// creee - d'ou "Le fichier specifie introuvable" au declenchement suivant,
// meme si la tache avait ete creee sans erreur. electron-builder expose le
// vrai chemin stable de l'exe portable (celui que l'utilisateur a
// effectivement lance) via la variable d'environnement
// PORTABLE_EXECUTABLE_FILE, justement pour ce genre de cas - a utiliser en
// priorite quand elle existe.
function getInvocation(...flags) {
  const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
  const args = app.isPackaged ? [...flags] : [app.getAppPath(), ...flags];
  return { exe, args };
}

// Ligne de commande complete (executable + arguments, chacun entre
// guillemets) - utilisee telle quelle comme valeur de /tr pour schtasks.exe,
// qui l'attend comme une seule chaine.
function getInvocationCommandLine(...flags) {
  const { exe, args } = getInvocation(...flags);
  return [exe, ...args].map((part) => `"${part}"`).join(' ');
}

module.exports = { getInvocation, getInvocationCommandLine };
