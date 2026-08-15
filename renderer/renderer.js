let profiles = [];
let jobs = [];
let folders = [];
// Reglage global "executer meme poste deconnecte" (voir loadSettings /
// #schedule-config-modal) - jamais le mot de passe Windows lui-meme, juste
// hasWindowsPassword (meme logique que hasPassword pour un profil FTP).
let appSettings = { runScheduledTasksWhenLocked: false, windowsUser: '', hasWindowsPassword: false };
// Derniers stats.attentionJobs recus (voir loadDashboard/openAttentionModal) -
// evite un aller-retour IPC supplementaire juste pour ouvrir la modale, la
// carte "A corriger" venant d'etre calculee a l'instant par le meme appel.
let lastDashboardStats = null;
let editingProfileId = null;
let editingJobId = null;
let editingFolderId = null;
let isRunning = false;
let formSourcePaths = [];
let lastSourceRemoveAt = 0;
let currentRunTarget = null;
let formScheduleTriggers = [];
let isRunningShutdownBackup = false;
// Etat du formulaire au moment de l'ouverture (openJobForm/openFolderForm),
// sous forme serialisee - permet de detecter au clic sur "Annuler" si des
// modifications non enregistrees seraient perdues, pour demander confirmation
// avant de fermer silencieusement (voir requestCloseJobForm/requestCloseFolderForm).
let jobFormSnapshot = null;
let folderFormSnapshot = null;
// Id du job en cours de glisser-depose (voir wireJobCardDragSource/
// setupDropZone) - une variable module plutot que de relire dataTransfer
// pendant dragover/drop, plus fiable selon les navigateurs/OS.
let draggedJobId = null;
// Dossiers actuellement replies (voir renderFolderGroup) - un Set d'ids
// plutot qu'un simple etat DOM : renderJobs() reconstruit toute l'arborescence
// a chaque rafraichissement (favori, suppression, glisser-depose...), sans
// memoire externe l'etat plie/deplie serait perdu a chaque fois. Persiste en
// localStorage (voir loadCollapsedFolderIds/saveCollapsedFolderIds), meme
// principe que THEME_STORAGE_KEY plus bas : une preference d'affichage pure,
// propre a cette machine, pas une donnee metier a synchroniser via le
// backend (contrairement au reste d'un dossier - nom, planification...).
function loadCollapsedFolderIds() {
  try {
    const raw = localStorage.getItem('app-sauvegardes-collapsed-folders');
    return new Set(raw ? JSON.parse(raw) : []);
  } catch {
    return new Set();
  }
}
function saveCollapsedFolderIds() {
  localStorage.setItem('app-sauvegardes-collapsed-folders', JSON.stringify([...collapsedFolderIds]));
}
let collapsedFolderIds = loadCollapsedFolderIds();
// Throttle du defilement des fichiers scannes dans le journal (voir
// onBackupProgress, phase "scan") : contrairement a l'envoi ou chaque fichier
// prend un temps notable, un fichier deja en cache se scanne en une fraction
// de milliseconde - sans throttle, une bibliotheque de plusieurs milliers de
// fichiers inchanges noierait le journal (et ralentirait l'UI) en une
// fraction de seconde pour une info sans valeur ajoutee.
let lastScanLogAt = 0;
const SCAN_LOG_INTERVAL_MS = 300;

const TYPE_LABELS = {
  complete: 'Complete',
  incremental: 'Incrementielle',
  differential: 'Differentielle',
  cycle: 'Cycle',
};

const DAY_LABELS = [
  ['MON', 'L'], ['TUE', 'M'], ['WED', 'M'], ['THU', 'J'],
  ['FRI', 'V'], ['SAT', 'S'], ['SUN', 'D'],
];

// Abreviations lisibles pour decrire un horaire sur une carte de sauvegarde
// (voir renderJobCard) - meme information que DAY_LABELS (jours de la
// semaine), juste en 3 lettres plutot qu'une seule pour rester lisible en
// dehors des puces cochables du formulaire.
const DAY_SHORT_LABELS = { MON: 'Lun', TUE: 'Mar', WED: 'Mer', THU: 'Jeu', FRI: 'Ven', SAT: 'Sam', SUN: 'Dim' };

// Meme logique que describeTrigger cote backend (src/task-scheduler.js),
// reimplementee ici : le renderer n'a pas acces aux modules Node (pas
// d'integration Node/contextIsolation, voir preload.js), donc pas de
// require() partage possible pour un si petit utilitaire.
function describeScheduleTrigger(t) {
  const days = t.days.map((d) => DAY_SHORT_LABELS[d] || d).join(', ');
  return t.mode === 'interval'
    ? `${days} toutes les ${t.intervalMinutes} min de ${t.startTime} a ${t.endTime}`
    : `${days} a ${t.time}`;
}

function describeSchedule(schedule) {
  if (!schedule?.enabled || !schedule.triggers?.length) return 'Planification desactivee';
  return `Planifie : ${schedule.triggers.map(describeScheduleTrigger).join(' ; ')}`;
}

// Indicateur compact (badges), pour toute carte de job/dossier (onglet
// Sauvegardes ou favoris de l'accueil) - le detail complet reste derriere le
// bouton "Details" (voir openDetailsModal), une carte reste lisible d'un
// coup d'oeil plutot que d'y etaler tout le texte de describeSchedule.
function schedulePillsHtml(entity) {
  const scheduled = Boolean(entity?.schedule?.enabled);
  return `
    <span>
      ${scheduled ? '<span class="recap-pill recap-pill-on">Planifie</span>' : '<span class="recap-pill recap-pill-off">Non planifie</span>'}
      ${entity?.includeInShutdownBackup ? '<span class="recap-pill recap-pill-on">Sauvegarder puis eteindre</span>' : ''}
    </span>
  `;
}

// --------------------------------------------------------------------------
// Modale "Details" (job ou dossier, ouverte depuis n'importe quelle carte) -
// tache/dossier + planification + cycles effectues, avec un bouton
// "Modifier" qui ouvre directement le formulaire d'edition correspondant.
// --------------------------------------------------------------------------

// Resume des cycles d'un job (voir window.backupAPI.getCycles, deja utilise
// par l'onglet Historique) - juste un compte + le dernier statut ici, le
// detail complet ligne par ligne reste dans l'historique (pas duplique).
async function summarizeCycles(jobId) {
  const cycles = await window.backupAPI.getCycles(jobId);
  if (cycles.length === 0) return 'Aucune sauvegarde effectuee pour le moment.';
  const last = cycles[cycles.length - 1];
  const successCount = cycles.filter((c) => c.fullRun.status === 'success').length;
  return `${cycles.length} cycle(s) au total (${successCount} reussi(s)) — dernier le ${formatDate(last.fullRun.createdAt)} : ${statusBadge(last.fullRun)}`;
}

function buildJobDetailsHtml(job, cyclesSummaryHtml) {
  const sourcesText = job.sourcePaths.map((s) => s.path).join(', ');
  const destText = job.localBackup
    ? `Local : ${job.localDestPath}`
    : `Connexion : ${profileName(job.profileId)}${job.remotePath ? ` / ${job.remotePath}` : ''}`;
  const retentionText = `${job.retention.keepCycles} cycle(s), ${job.retention.keepIntermediates} intermediaire(s)/cycle${job.retention.maxAgeDays ? `, max ${job.retention.maxAgeDays}j` : ''}`;
  return `
    <dl class="job-recap-list">
      <div class="recap-row"><dt>Sources</dt><dd>${escapeHtml(sourcesText)}</dd></div>
      <div class="recap-row"><dt>Destination</dt><dd>${escapeHtml(destText)}</dd></div>
      <div class="recap-row"><dt>Type par defaut</dt><dd>${TYPE_LABELS[job.defaultBackupType] || job.defaultBackupType}</dd></div>
      <div class="recap-row"><dt>Retention</dt><dd>${retentionText}</dd></div>
      <div class="recap-row"><dt>Planification</dt><dd>${describeSchedule(job.schedule)}</dd></div>
      <div class="recap-row"><dt>Sauvegarder puis eteindre</dt><dd>${job.includeInShutdownBackup ? 'Incluse' : 'Non incluse'}</dd></div>
      <div class="recap-row"><dt>Cycles effectues</dt><dd>${cyclesSummaryHtml}</dd></div>
    </dl>
  `;
}

// Un dossier n'a pas d'historique propre (voir crypto-store.js) - chaque job
// qu'il contient garde le sien. On liste donc chaque job avec sa derniere
// sauvegarde (reprise de lastDashboardStats.perJob, deja charge par
// loadDashboard - evite de relancer un aller-retour getCycles par job).
function buildFolderDetailsHtml(folder) {
  const memberJobs = jobs.filter((j) => j.folderId === folder.id);
  const membersHtml = memberJobs.length > 0
    ? memberJobs
        .map((j) => {
          const stat = lastDashboardStats?.perJob?.find((p) => p.id === j.id);
          const lastText = stat?.lastBackupAt ? formatDate(stat.lastBackupAt) : 'jamais';
          return `<div class="recap-row"><dt>${escapeHtml(j.name)}</dt><dd>derniere : ${lastText}</dd></div>`;
        })
        .join('')
    : '<div class="recap-row"><dt>Contenu</dt><dd>(vide)</dd></div>';
  return `
    <dl class="job-recap-list">
      <div class="recap-row"><dt>Planification</dt><dd>${describeSchedule(folder.schedule)}</dd></div>
      <div class="recap-row"><dt>Sauvegarder puis eteindre</dt><dd>${folder.includeInShutdownBackup ? 'Inclus' : 'Non inclus'}</dd></div>
    </dl>
    <p class="hint">Sauvegardes du dossier, dans l'ordre d'execution (derniere sauvegarde de chacune) :</p>
    <dl class="job-recap-list">${membersHtml}</dl>
  `;
}

let currentDetailsEntity = null;

async function openDetailsModal(type, entity) {
  if (!entity) return;
  currentDetailsEntity = { type, entity };
  el('details-modal-title').textContent = type === 'job'
    ? `Detail de la sauvegarde ${entity.name}`
    : `Detail du dossier ${entity.name}`;
  el('details-modal-body').innerHTML = '<p class="hint">Chargement…</p>';
  el('details-modal').classList.remove('hidden');

  if (type === 'job') {
    const cyclesSummaryHtml = await summarizeCycles(entity.id);
    // La modale a pu etre refermee (ou rouverte sur une autre carte) pendant
    // l'attente de l'IPC - ne pas ecraser un contenu qui ne correspond plus.
    if (currentDetailsEntity?.entity !== entity) return;
    el('details-modal-body').innerHTML = buildJobDetailsHtml(entity, cyclesSummaryHtml);
  } else {
    el('details-modal-body').innerHTML = buildFolderDetailsHtml(entity);
  }
}

function closeDetailsModal() {
  el('details-modal').classList.add('hidden');
  currentDetailsEntity = null;
}

el('btn-close-details-modal').addEventListener('click', closeDetailsModal);
el('btn-details-close').addEventListener('click', closeDetailsModal);
el('btn-details-edit').addEventListener('click', () => {
  if (!currentDetailsEntity) return;
  const { type, entity } = currentDetailsEntity;
  closeDetailsModal();
  if (type === 'job') openJobForm(entity);
  else openFolderForm(entity);
});

// --------------------------------------------------------------------------
// Utilitaires
// --------------------------------------------------------------------------

// Les messages d'erreur bruts viennent du serveur FTP/reseau ou de Node
// (codes FTP numeriques, codes systeme type ENOENT) et restent en anglais
// ou illisibles pour l'utilisateur. On accole une explication en francais
// quand le motif est reconnu, sans perdre le message d'origine (utile pour
// le support/diagnostic). Si rien n'est reconnu, le message brut est
// affiche tel quel (c'est deja le cas pour les erreurs qu'on ecrit
// nous-memes en francais ailleurs dans le code).
const ERROR_TRANSLATIONS = [
  { pattern: /^450\b/, label: 'Fichier temporairement indisponible sur le serveur' },
  { pattern: /^530\b/, label: 'Identifiants de connexion incorrects' },
  { pattern: /^553\b/, label: 'Action refusee par le serveur (autorisation insuffisante)' },
  { pattern: /^550\b/, label: 'Dossier ou fichier introuvable, ou acces refuse par le serveur' },
  { pattern: /^(421|425|426)\b/, label: 'Connexion au serveur interrompue' },
  { pattern: /\bETIMEDOUT\b/, label: 'Le serveur ne repond pas (delai depasse)' },
  { pattern: /\bECONNREFUSED\b/, label: 'Connexion refusee par le serveur' },
  { pattern: /\bECONNRESET\b/, label: 'La connexion a ete coupee par le serveur' },
  { pattern: /\b(ENOTFOUND|EAI_AGAIN)\b/, label: 'Serveur introuvable (adresse incorrecte)' },
  { pattern: /\b(EHOSTUNREACH|ENETUNREACH)\b/, label: 'Serveur inaccessible sur le reseau' },
  { pattern: /\bENOENT\b/, label: 'Fichier ou dossier introuvable' },
  { pattern: /\bEACCES\b/, label: 'Acces refuse (permissions insuffisantes)' },
  { pattern: /\b(EBUSY|EPERM)\b/, label: 'Fichier ou dossier verrouille temporairement (souvent un antivirus) - reessaie dans un instant' },
];

function translateError(message) {
  if (!message) return message;
  const match = ERROR_TRANSLATIONS.find((e) => e.pattern.test(message));
  return match ? `${match.label} — ${message}` : message;
}

function formatBytes(bytes) {
  if (!bytes) return '0 o';
  const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${value.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function formatDate(iso) {
  const d = new Date(iso);
  return d.toLocaleString('fr-FR');
}

// null si finishedAt est absent (run encore en cours, ou interrompu sans
// qu'on connaisse sa fin reelle - voir reconcileInterruptedRuns).
function formatDuration(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const totalSeconds = Math.max(0, Math.round((new Date(endIso) - new Date(startIso)) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}min ${String(seconds).padStart(2, '0')}s`;
  if (minutes > 0) return `${minutes} min ${seconds}s`;
  return `${seconds}s`;
}

function el(id) {
  return document.getElementById(id);
}

// --------------------------------------------------------------------------
// Theme (sombre par defaut / clair pastel en option)
// --------------------------------------------------------------------------

const THEME_STORAGE_KEY = 'app-sauvegardes-theme';

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  el('btn-theme-toggle').textContent = theme === 'light' ? '☀' : '☾';
}

el('btn-theme-toggle').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  localStorage.setItem(THEME_STORAGE_KEY, next);
  applyTheme(next);
});

applyTheme(localStorage.getItem(THEME_STORAGE_KEY) || 'dark');

el('btn-cancel-backup').addEventListener('click', async () => {
  el('btn-cancel-backup').textContent = 'Annulation en cours…';
  await window.backupAPI.cancelBackup();
});

// Meme effet que le bouton "X" natif de la fenetre (aucune confirmation ici
// non plus, pour rester coherent) : rien a perdre a fermer, meme en pleine
// sauvegarde - elle reprendra au prochain lancement (voir
// backupEngine.reconcileInterruptedRuns). window-all-closed (main.js) quitte
// l'appli des que la fenetre se ferme (pas de mac ici, comportement Windows).
el('btn-quit').addEventListener('click', () => window.close());

// Modale de confirmation/alerte stylee, en remplacement de confirm()/alert()
// natifs du navigateur.
function showModal(message, buttons) {
  return new Promise((resolve) => {
    el('modal-message').textContent = message;
    const actions = el('modal-actions');
    actions.innerHTML = '';
    buttons.forEach((b) => {
      const btn = document.createElement('button');
      btn.className = b.className;
      btn.textContent = b.label;
      btn.addEventListener('click', () => {
        el('modal-overlay').classList.add('hidden');
        resolve(b.value);
      });
      actions.appendChild(btn);
    });
    el('modal-overlay').classList.remove('hidden');
  });
}

function showConfirm(message, { danger = false } = {}) {
  return showModal(message, [
    { label: 'Annuler', value: false, className: 'btn btn-secondary' },
    { label: 'OK', value: true, className: danger ? 'btn btn-danger' : 'btn btn-primary' },
  ]);
}

function showAlert(message) {
  return showModal(message, [{ label: 'OK', value: true, className: 'btn btn-primary' }]);
}

// --------------------------------------------------------------------------
// Onglets
// --------------------------------------------------------------------------

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    switchTab(btn.dataset.tab);
    el('tabs-menu').classList.remove('open');
  });
});

el('btn-hamburger').addEventListener('click', (e) => {
  e.stopPropagation();
  el('tabs-menu').classList.toggle('open');
});

document.addEventListener('click', (e) => {
  const menu = el('tabs-menu');
  if (menu.classList.contains('open') && !menu.contains(e.target) && e.target !== el('btn-hamburger')) {
    menu.classList.remove('open');
  }
});

function switchTab(tab) {
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tab}`));
  if (tab === 'home') loadDashboard();
  if (tab === 'settings') renderSettingsTab();
}

// --------------------------------------------------------------------------
// Accueil (tableau de bord)
// --------------------------------------------------------------------------

// Deux niveaux de gravite bien distincts pour la carte "A corriger" (voir
// stats.getDashboardStats) : un vrai echec (rouge, "alert") a la priorite
// d'affichage sur une simple interruption utilisateur/coupure resumable
// (orange, "warning") - si les deux existent, le rouge l'emporte puisque
// c'est le plus urgent des deux.
function attentionSeverityClass(stats) {
  if (stats.failedJobs > 0) return 'alert';
  if (stats.interruptedJobs > 0) return 'warning';
  return '';
}

async function loadDashboard() {
  const stats = await window.backupAPI.getDashboardStats();
  lastDashboardStats = stats;

  const attentionCount = stats.failedJobs + stats.interruptedJobs;
  const attentionClass = attentionSeverityClass(stats);
  const statCards = [
    { label: 'Sauvegardes configurees', value: stats.totalJobs },
    { label: 'Volume total sauvegarde', value: formatBytes(stats.totalBytes) },
    { label: 'Derniere sauvegarde', value: stats.lastBackupAt ? formatDate(stats.lastBackupAt) : 'Aucune' },
    {
      label: 'A corriger',
      value: attentionCount,
      className: attentionClass,
      clickable: attentionCount > 0,
    },
  ];
  el('dashboard-stats').innerHTML = statCards
    .map(
      (c) => `
        <div class="stat-card${c.className ? ` ${c.className}` : ''}${c.clickable ? ' stat-card-clickable' : ''}" ${c.clickable ? 'data-action="show-attention"' : ''}>
          <div class="stat-value">${c.value}</div>
          <div class="stat-label">${c.label}</div>
        </div>
      `
    )
    .join('');
  const attentionCard = el('dashboard-stats').querySelector('[data-action="show-attention"]');
  if (attentionCard) attentionCard.addEventListener('click', openAttentionModal);

  const favoriteJobs = stats.perJob.filter((j) => j.favorite);
  // "folders" (variable globale, chargee via loadFolders a l'init) plutot
  // qu'une extension de getDashboardStats : un dossier n'a pas de
  // fichiers/octets/derniere date qui lui soient propres (c'est ses jobs qui
  // en ont), pas besoin de faire porter ca au backend pour un simple filtre
  // sur le favori.
  const favoriteFolders = folders.filter((f) => f.favorite);
  const favContainer = el('dashboard-favorites');
  if (favoriteJobs.length === 0 && favoriteFolders.length === 0) {
    favContainer.innerHTML = '<p class="hint">Aucune sauvegarde ni dossier en favori. Marque-en un depuis l\'onglet Sauvegardes (etoile).</p>';
    return;
  }

  const jobCardsHtml = favoriteJobs
    .map((j) => {
      // stats.perJob (agrege pour l'accueil) ne porte pas schedule/
      // includeInShutdownBackup - on relit le job complet dans la liste
      // globale "jobs", meme source que le bouton "Modifier".
      const fullJob = jobs.find((x) => x.id === j.id);
      return `
        <div class="card" data-job-id="${j.id}">
          <div class="card-info">
            <strong>${j.name}</strong>
            <span>${formatBytes(j.totalBytes)} — derniere : ${j.lastBackupAt ? formatDate(j.lastBackupAt) : 'jamais'}</span>
            ${schedulePillsHtml(fullJob)}
            <div class="progress-bar mini hidden"><div class="progress-fill"></div></div>
          </div>
          <div class="card-actions">
            <button class="btn" data-action="run-complete">Complete</button>
            <button class="btn" data-action="run-cycle">Cycle</button>
            <div class="card-menu">
              <button type="button" class="btn card-menu-btn" data-action="menu" title="Plus d'options" aria-label="Plus d'options">⋮</button>
              <div class="card-menu-dropdown hidden">
                <button type="button" data-action="history">Historique</button>
                <button type="button" data-action="details">Details</button>
                <button type="button" data-action="edit">Modifier</button>
              </div>
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  const folderCardsHtml = favoriteFolders
    .map((f) => {
      const jobNames = jobs.filter((j) => j.folderId === f.id).map((j) => j.name);
      return `
        <div class="card" data-folder-id="${f.id}">
          <div class="card-info">
            <strong>📁 ${f.name}</strong>
            <span>Dossier : ${jobNames.length > 0 ? jobNames.join(' → ') : '(vide)'}</span>
            ${schedulePillsHtml(f)}
          </div>
          <div class="card-actions">
            <button class="btn" data-action="run-folder">Lancer maintenant</button>
            <div class="card-menu">
              <button type="button" class="btn card-menu-btn" data-action="menu" title="Plus d'options" aria-label="Plus d'options">⋮</button>
              <div class="card-menu-dropdown hidden">
                <button type="button" data-action="details">Details</button>
                <button type="button" data-action="edit">Modifier</button>
              </div>
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  favContainer.innerHTML = jobCardsHtml + folderCardsHtml;

  favContainer.querySelectorAll('[data-job-id]').forEach((card) => {
    const jobId = card.dataset.jobId;
    // Lancee depuis l'accueil : en sous-marin, pas de bascule d'onglet ni de
    // panneau de progression affiche.
    card.querySelector('[data-action="run-complete"]').addEventListener('click', () => runBackup(jobId, 'complete', { silent: true }));
    card.querySelector('[data-action="run-cycle"]').addEventListener('click', () => runBackup(jobId, 'cycle', { silent: true }));
    card.querySelector('[data-action="history"]').addEventListener('click', () => openHistory(jobId));
    // "favoriteJobs" (stats.perJob) n'a que des chiffres agreges - pas la
    // forme complete attendue par openJobForm (sourcePaths, retention...) -
    // on relit le job complet dans la liste globale "jobs" (chargee via
    // loadJobs), meme source que le bouton "Modifier" de l'onglet Sauvegardes.
    card.querySelector('[data-action="edit"]').addEventListener('click', () => {
      const job = jobs.find((j) => j.id === jobId);
      if (job) openJobForm(job);
    });
    card.querySelector('[data-action="details"]').addEventListener('click', () => {
      openDetailsModal('job', jobs.find((j) => j.id === jobId));
    });
    wireCardMenu(card);
  });
  // Un dossier a deja son propre modal de progression (voir runFolderFlow) -
  // contrairement aux jobs favoris, pas de mini-barre en sous-marin ici : ca
  // n'aurait pas de sens pour plusieurs sauvegardes enchainees.
  favContainer.querySelectorAll('[data-folder-id]').forEach((card) => {
    const folder = favoriteFolders.find((f) => f.id === card.dataset.folderId);
    card.querySelector('[data-action="run-folder"]').addEventListener('click', () => runFolderFlow(folder.id, folder.name));
    card.querySelector('[data-action="details"]').addEventListener('click', () => openDetailsModal('folder', folder));
    card.querySelector('[data-action="edit"]').addEventListener('click', () => openFolderForm(folder));
    wireCardMenu(card);
  });
}

// --------------------------------------------------------------------------
// Sauvegardes a corriger (carte "A corriger" de l'accueil)
// --------------------------------------------------------------------------
// Liste les jobs dont le DERNIER run est en echec ou interrompu (voir
// stats.getDashboardStats/attentionSeverityClass) - avec un bouton pour
// relancer directement chacun, sans devoir aller le chercher dans l'onglet
// Sauvegardes.

function renderAttentionList() {
  const container = el('attention-list');
  const attentionJobs = lastDashboardStats?.attentionJobs || [];
  container.innerHTML = '';
  if (attentionJobs.length === 0) {
    container.innerHTML = '<p class="hint">Plus rien a corriger.</p>';
    return;
  }
  attentionJobs.forEach((a) => {
    const label = a.status === 'error' ? 'Echec' : 'Interrompue';
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <div class="card-info">
        <strong>${a.jobName}</strong>
        <span class="status-${a.status}">${label}${a.error ? ` : ${translateError(a.error)}` : ''}</span>
      </div>
      <div class="card-actions">
        <button class="btn btn-primary" data-action="relaunch">Relancer</button>
      </div>
    `;
    // Meme bouton "Cycle" que dans l'onglet Sauvegardes : reprend le run
    // interrompu s'il y a une progression a continuer, ou relance simplement
    // le type de sauvegarde approprie sinon (voir scheduler.nextBackupTypeForJob).
    card.querySelector('[data-action="relaunch"]').addEventListener('click', async () => {
      closeAttentionModal();
      switchTab('jobs');
      await runBackup(a.jobId, 'cycle');
    });
    container.appendChild(card);
  });
}

function openAttentionModal() {
  renderAttentionList();
  el('attention-modal').classList.remove('hidden');
}

function closeAttentionModal() {
  el('attention-modal').classList.add('hidden');
}

el('btn-close-attention-modal').addEventListener('click', closeAttentionModal);

// --------------------------------------------------------------------------
// Profils FTP
// --------------------------------------------------------------------------

async function loadProfiles() {
  profiles = await window.backupAPI.listProfiles();
  renderProfiles();
  populateJobProfileSelect();
}

function renderProfiles() {
  const container = el('profiles-list');
  container.innerHTML = '';
  if (profiles.length === 0) {
    container.innerHTML = '<p class="hint">Aucune connexion enregistree.</p>';
    return;
  }
  for (const profile of profiles) {
    const card = document.createElement('div');
    card.className = 'card';
    const summary = profile.type === 'network'
      ? `\\\\${profile.host}\\${profile.share} — ${profile.user}${profile.domain ? ` (${profile.domain})` : ''}`
      : `${profile.host}:${profile.port} — ${profile.user} ${profile.secure ? '(FTPS)' : ''}`;
    card.innerHTML = `
      <div class="card-info">
        <strong>${profile.name}</strong>
        <span>${summary}</span>
      </div>
      <div class="card-actions">
        <button class="btn" data-action="edit">Modifier</button>
        <button class="btn btn-danger" data-action="delete">Supprimer</button>
      </div>
    `;
    card.querySelector('[data-action="edit"]').addEventListener('click', () => openProfileForm(profile));
    card.querySelector('[data-action="delete"]').addEventListener('click', () => deleteProfile(profile.id));
    container.appendChild(card);
  }
}

// Bascule les champs specifiques FTP/reseau selon le type choisi.
function applyProfileTypeUI() {
  const isNetwork = el('profile-type').value === 'network';
  el('profile-ftp-fields').classList.toggle('hidden', isNetwork);
  el('profile-network-fields').classList.toggle('hidden', !isNetwork);
  el('profile-host').placeholder = isNetwork ? 'ex: 192.168.1.34 ou NOM-PC' : 'ftp.exemple.com';
  el('profile-host-hint').textContent = isNetwork ? '(nom ou IP du PC/serveur sur le reseau)' : '';
  el('profile-remote-base-hint').textContent = isNetwork
    ? "(laisser vide = racine du partage — \"Tester la connexion\" verifie que ce compte peut y creer un dossier)"
    : "(laisser vide = racine du compte FTP — \"Tester la connexion\" verifie que ce compte peut y creer un dossier)";
}

el('profile-type').addEventListener('change', applyProfileTypeUI);

function openProfileForm(profile = null) {
  editingProfileId = profile ? profile.id : null;
  el('profile-form-title').textContent = profile ? 'Modifier la connexion' : 'Nouvelle connexion';
  el('profile-id').value = profile ? profile.id : '';
  el('profile-name').value = profile ? profile.name : '';
  el('profile-type').value = profile ? (profile.type || 'ftp') : 'ftp';
  el('profile-host').value = profile ? profile.host : '';
  el('profile-port').value = profile ? profile.port || 21 : 21;
  el('profile-secure').checked = profile ? Boolean(profile.secure) : false;
  el('profile-share').value = profile ? profile.share || '' : '';
  el('profile-domain').value = profile ? profile.domain || '' : '';
  el('profile-user').value = profile ? profile.user : '';
  el('profile-password').value = '';
  el('profile-password-hint').textContent = profile && profile.hasPassword ? '(laisser vide pour conserver l\'actuel)' : '';
  el('profile-remote-base').value = profile ? profile.remoteBasePath : '';
  el('profile-test-result').textContent = '';
  applyProfileTypeUI();
  el('profile-form').classList.remove('hidden');
}

function closeProfileForm() {
  el('profile-form').classList.add('hidden');
  editingProfileId = null;
}

function gatherProfileFormData() {
  return {
    id: editingProfileId || undefined,
    name: el('profile-name').value.trim(),
    type: el('profile-type').value,
    host: el('profile-host').value.trim(),
    port: Number(el('profile-port').value) || 21,
    secure: el('profile-secure').checked,
    share: el('profile-share').value.trim(),
    domain: el('profile-domain').value.trim(),
    user: el('profile-user').value.trim(),
    password: el('profile-password').value,
    remoteBasePath: el('profile-remote-base').value.trim(),
  };
}

el('btn-new-profile').addEventListener('click', () => openProfileForm());
el('btn-cancel-profile').addEventListener('click', closeProfileForm);

el('profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await window.backupAPI.saveProfile(gatherProfileFormData());
  closeProfileForm();
  await loadProfiles();
});

el('btn-test-profile').addEventListener('click', async () => {
  const resultEl = el('profile-test-result');
  resultEl.textContent = 'Connexion en cours…';
  resultEl.className = 'test-result';
  const data = gatherProfileFormData();
  const result = await window.backupAPI.testConnection(data);
  if (result.ok) {
    resultEl.textContent = 'Connexion reussie.';
    resultEl.className = 'test-result ok';
  } else {
    resultEl.textContent = `Echec : ${translateError(result.error)}`;
    resultEl.className = 'test-result error';
  }
});

async function deleteProfile(id) {
  const name = profiles.find((p) => p.id === id)?.name;
  if (!(await showConfirm(`Supprimer la connexion "${name}" ?`, { danger: true }))) return;
  try {
    await window.backupAPI.deleteProfile(id);
    await loadProfiles();
  } catch (err) {
    await showAlert(translateError(err.message));
  }
}

// --------------------------------------------------------------------------
// Sauvegardes (jobs)
// --------------------------------------------------------------------------

async function loadJobs() {
  jobs = await window.backupAPI.listJobs();
  renderJobs();
  updateShutdownBackupSummary();
  // Le tableau de bord (favoris) affiche aussi nom/favori/fichiers/derniere
  // date par job - sans ca, un renommage, un retrait des favoris ou une
  // sauvegarde tout juste lancee depuis l'onglet Sauvegardes n'y apparaissait
  // qu'apres avoir quitte puis rouvert l'onglet Accueil (voir switchTab).
  // Reste sans effet visible si l'onglet Accueil n'est pas affiche.
  await loadDashboard();
}

async function loadFolders() {
  folders = await window.backupAPI.listFolders();
  renderJobs();
  // Le resume "Sauvegarder puis eteindre" (accueil) inclut aussi les
  // dossiers coches - a rafraichir ici en plus de loadJobs() (voir plus
  // haut), sinon un dossier tout juste coche/decoche ou l'etat initial au
  // chargement (loadJobs() tourne avant loadFolders(), voir init()) resterait
  // absent du resume tant qu'un job n'est pas modifie a son tour.
  updateShutdownBackupSummary();
  // Meme raison que dans loadJobs() : le tableau de bord affiche aussi les
  // dossiers favoris (nom, contenu).
  await loadDashboard();
}

// --------------------------------------------------------------------------
// Sauvegarder puis eteindre
// --------------------------------------------------------------------------

// Meme logique de selection/deduplication que scheduler.collectShutdownBackupJobs
// cote backend (seule source de verite pour l'execution reelle) : reproduite
// ici juste pour que le resume et la confirmation avant lancement annoncent
// le bon nombre/la bonne liste de sauvegardes, sans devoir attendre un
// aller-retour IPC juste pour ca.
function collectShutdownBackupJobsPreview() {
  const seen = new Set();
  const result = [];
  for (const folder of folders.filter((f) => f.includeInShutdownBackup)) {
    for (const job of jobs) {
      if (job.folderId === folder.id && !seen.has(job.id)) {
        seen.add(job.id);
        result.push(job);
      }
    }
  }
  for (const job of jobs) {
    if (job.includeInShutdownBackup && !seen.has(job.id)) {
      seen.add(job.id);
      result.push(job);
    }
  }
  return result;
}

function updateShutdownBackupSummary() {
  const includedJobs = jobs.filter((j) => j.includeInShutdownBackup);
  const includedFolders = folders.filter((f) => f.includeInShutdownBackup);
  const parts = [
    ...includedJobs.map((j) => j.name),
    ...includedFolders.map((f) => `${f.name} (dossier)`),
  ];
  el('shutdown-backup-summary').textContent = parts.length === 0
    ? 'Rien d\'inclus pour l\'instant - coche "Inclure dans Sauvegarder puis eteindre" sur une sauvegarde ou un dossier pour l\'ajouter ici.'
    : `${parts.length} element(s) inclus : ${parts.join(', ')}.`;
  el('btn-run-shutdown-backup').disabled = parts.length === 0;
}

function appendShutdownBackupLog(line) {
  const t = el('shutdown-backup-log-text');
  t.textContent += `${line}\n`;
  t.scrollTop = t.scrollHeight;
}

el('btn-create-shutdown-shortcut').addEventListener('click', async () => {
  try {
    const result = await window.backupAPI.createShutdownShortcut();
    await showAlert(`Raccourci cree sur le Bureau : ${result.path}`);
  } catch (err) {
    await showAlert(`Erreur lors de la creation du raccourci : ${translateError(err.message)}`);
  }
});

// Facteur commun entre le clic sur "Lancer maintenant" et le lancement
// automatique depuis le raccourci Bureau (--run-shutdown-backup) : meme
// modale d'avertissement, meme affichage de la progression.
async function startShutdownBackupFlow() {
  if (isRunningShutdownBackup) return;
  const included = collectShutdownBackupJobsPreview();
  if (included.length === 0) return;
  const confirmed = await showConfirm(
    `Ceci va lancer ${included.length} sauvegarde(s) (${included.map((j) => j.name).join(', ')}) puis eteindre ce PC si tout reussit. Continuer ?`,
    { danger: true }
  );
  if (!confirmed) return;

  isRunningShutdownBackup = true;
  el('btn-run-shutdown-backup').disabled = true;
  el('shutdown-backup-log-text').textContent = '';
  el('shutdown-backup-progress-fill').style.width = '0%';
  el('shutdown-backup-modal').classList.remove('hidden');
  appendShutdownBackupLog(`Demarrage de ${included.length} sauvegarde(s)...`);

  try {
    const outcome = await window.backupAPI.runShutdownBackup();
    if (outcome.ok) {
      appendShutdownBackupLog('Toutes les sauvegardes ont reussi. Extinction du PC dans 5 secondes...');
    } else {
      appendShutdownBackupLog(`Extinction annulee : ${translateError(outcome.error) || 'au moins une sauvegarde a echoue.'}`);
      for (const r of outcome.results || []) {
        if (!r.ok) appendShutdownBackupLog(`  - ${r.jobName} : ${translateError(r.error)}`);
      }
    }
  } catch (err) {
    appendShutdownBackupLog(`Erreur : ${translateError(err.message)}`);
  } finally {
    isRunningShutdownBackup = false;
    el('btn-run-shutdown-backup').disabled = false;
    // Meme raison que pour runFolderFlow : une purge automatique de retention
    // a pu avoir lieu pendant l'un des jobs enchaines - sans ca, un
    // historique deja ouvert resterait perime jusqu'au prochain
    // rafraichissement manuel (surtout utile si l'extinction est annulee et
    // que le PC reste allume).
    await loadJobs();
    await refreshHistoryTab();
  }
}

el('btn-run-shutdown-backup').addEventListener('click', startShutdownBackupFlow);

el('btn-close-shutdown-backup-modal').addEventListener('click', () => {
  if (isRunningShutdownBackup) return;
  el('shutdown-backup-modal').classList.add('hidden');
});

window.backupAPI.onShutdownBackupProgress((p) => {
  if (p.phase === 'job-start') {
    appendShutdownBackupLog(`-> ${p.jobName} (${TYPE_LABELS[p.backupType]})...`);
  } else if (p.phase === 'job-progress' && p.progress.phase === 'connect-start') {
    appendShutdownBackupLog(`   connexion a "${p.progress.target}"…`);
  } else if (p.phase === 'job-progress' && p.progress.phase === 'upload' && p.progress.overallBytesTotal) {
    const pct = Math.round((p.progress.overallBytesDone / p.progress.overallBytesTotal) * 100);
    el('shutdown-backup-progress-fill').style.width = `${pct}%`;
  } else if (p.phase === 'job-done') {
    appendShutdownBackupLog(`   ${p.jobName} terminee.`);
  }
});

async function toggleFavorite(jobId) {
  await window.backupAPI.toggleFavorite(jobId);
  await loadJobs();
}

// Duplique une sauvegarde (meme sources, destination, retention...) sous un
// nouveau nom "Copie de X", sans planification/inclusion "Sauvegarder puis
// eteindre" (voir crypto-store.duplicateJob) ni historique. Ouvre directement
// le formulaire d'edition de la copie : le cas d'usage vise est "je veux la
// meme sauvegarde vers une autre destination", donc l'utilisateur va
// immediatement modifier la destination de la copie.
async function duplicateJob(jobId) {
  try {
    const copy = await window.backupAPI.duplicateJob(jobId);
    await loadJobs();
    openJobForm(copy);
  } catch (err) {
    await showAlert(err.message);
  }
}

function profileName(profileId) {
  const p = profiles.find((x) => x.id === profileId);
  return p ? p.name : '(profil supprime)';
}

// Menu "..." des actions secondaires d'une carte (job ou dossier, onglet
// Sauvegardes ou favoris de l'accueil - voir renderJobCard/renderFolderGroup/
// loadDashboard) : seule l'action principale reste un bouton visible, le
// reste vit dans #cardEl .card-menu-dropdown. Cette fonction se contente de
// cabler l'ouverture/fermeture - les boutons de la liste elle-meme gardent
// leurs data-action habituels et sont cables normalement par l'appelant,
// meme s'ils sont maintenant nichés dans le menu plutot qu'a plat sur la carte.
function wireCardMenu(cardEl) {
  const btn = cardEl.querySelector('[data-action="menu"]');
  const dropdown = cardEl.querySelector('.card-menu-dropdown');
  if (!btn || !dropdown) return;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const wasHidden = dropdown.classList.contains('hidden');
    document.querySelectorAll('.card-menu-dropdown').forEach((d) => d.classList.add('hidden'));
    dropdown.classList.toggle('hidden', !wasHidden);
  });
  // Choisir une action dans le menu le referme - sinon il resterait ouvert
  // par-dessus la carte suivante apres un re-rendu (loadJobs/loadFolders).
  dropdown.querySelectorAll('button').forEach((b) => {
    b.addEventListener('click', () => dropdown.classList.add('hidden'));
  });
}

// Un seul endroit pour fermer tous les menus ouverts au clic ailleurs sur la
// page - plus simple que de le refaire dans chaque wireCardMenu.
document.addEventListener('click', () => {
  document.querySelectorAll('.card-menu-dropdown').forEach((d) => d.classList.add('hidden'));
});

// Glisser-deposer natif (HTML5 drag-and-drop, pas de librairie) : source =
// n'importe quelle carte de job (wireJobCardDragSource), cibles = l'en-tete
// d'un dossier, sa zone "vide", la zone racine, ou une autre carte de job
// (setupDropZone/wireJobCardDropTarget). Deposer sur une carte de job
// insere juste apres elle (dans le meme conteneur qu'elle, dossier ou
// racine) - deposer sur un en-tete/une zone vide ajoute en fin de liste.
function setupDropZone(zoneEl, folderId) {
  zoneEl.addEventListener('dragover', (e) => {
    if (!draggedJobId) return;
    e.preventDefault();
    zoneEl.classList.add('drag-over');
  });
  zoneEl.addEventListener('dragleave', () => zoneEl.classList.remove('drag-over'));
  zoneEl.addEventListener('drop', async (e) => {
    e.preventDefault();
    zoneEl.classList.remove('drag-over');
    const jobId = draggedJobId;
    draggedJobId = null;
    if (!jobId) return;
    await window.backupAPI.moveJob(jobId, { folderId });
    await loadJobs();
  });
}

function wireJobCardDragSource(cardEl, job) {
  cardEl.draggable = true;
  cardEl.addEventListener('dragstart', (e) => {
    draggedJobId = job.id;
    cardEl.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
  });
  cardEl.addEventListener('dragend', () => {
    cardEl.classList.remove('dragging');
    draggedJobId = null;
  });
}

// Deposer directement sur une carte de job l'insere juste apres elle plutot
// qu'en fin de dossier/racine - stopPropagation empeche le meme depot de
// aussi declencher la zone parente (dossier ou racine) qui l'enverrait en
// fin de liste a la place.
function wireJobCardDropTarget(cardEl, job) {
  cardEl.addEventListener('dragover', (e) => {
    if (!draggedJobId || draggedJobId === job.id) return;
    e.preventDefault();
    e.stopPropagation();
    cardEl.classList.add('drag-over');
  });
  cardEl.addEventListener('dragleave', () => cardEl.classList.remove('drag-over'));
  cardEl.addEventListener('drop', async (e) => {
    if (!draggedJobId || draggedJobId === job.id) return;
    e.preventDefault();
    e.stopPropagation();
    cardEl.classList.remove('drag-over');
    const jobId = draggedJobId;
    draggedJobId = null;
    await window.backupAPI.moveJob(jobId, { folderId: job.folderId || null, afterJobId: job.id });
    await loadJobs();
  });
}

function renderJobCard(job) {
  const card = document.createElement('div');
  card.className = 'card';
  card.dataset.jobId = job.id;
  const sourcesSummary = job.sourcePaths.length === 1
    ? job.sourcePaths[0].path
    : `${job.sourcePaths[0].path} (+${job.sourcePaths.length - 1} autre${job.sourcePaths.length > 2 ? 's' : ''})`;
  card.innerHTML = `
    <div class="card-info">
      <strong>
        <button class="favorite-btn${job.favorite ? ' active' : ''}" data-action="favorite" title="Marquer en favori">${job.favorite ? '★' : '☆'}</button>
        ${job.name}
      </strong>
      <span>${sourcesSummary}</span>
      <span>${job.localBackup ? `Destination : ${job.localDestPath}` : `Connexion : ${profileName(job.profileId)}`} — garde ${job.retention.keepCycles} cycle(s)${job.retention.maxAgeDays ? `, max ${job.retention.maxAgeDays}j` : ''}</span>
      ${schedulePillsHtml(job)}
    </div>
    <div class="card-actions">
      <button class="btn" data-action="run-complete">Complete</button>
      <button class="btn" data-action="run-cycle" title="Lance le type de sauvegarde par defaut du job (incrementielle/differentielle), ou une complete si aucun cycle n'est en cours">Cycle</button>
      <div class="card-menu">
        <button type="button" class="btn card-menu-btn" data-action="menu" title="Plus d'options" aria-label="Plus d'options">⋮</button>
        <div class="card-menu-dropdown hidden">
          <button type="button" data-action="history">Historique</button>
          <button type="button" data-action="details">Details</button>
          <button type="button" data-action="edit">Modifier</button>
          <button type="button" data-action="duplicate">Dupliquer</button>
          <button type="button" class="danger" data-action="delete">Supprimer</button>
        </div>
      </div>
    </div>
  `;
  card.querySelector('[data-action="favorite"]').addEventListener('click', () => toggleFavorite(job.id));
  card.querySelector('[data-action="run-complete"]').addEventListener('click', () => runBackup(job.id, 'complete'));
  card.querySelector('[data-action="run-cycle"]').addEventListener('click', () => runBackup(job.id, 'cycle'));
  card.querySelector('[data-action="history"]').addEventListener('click', () => openHistory(job.id));
  card.querySelector('[data-action="details"]').addEventListener('click', () => openDetailsModal('job', job));
  card.querySelector('[data-action="edit"]').addEventListener('click', () => openJobForm(job));
  card.querySelector('[data-action="duplicate"]').addEventListener('click', () => duplicateJob(job.id));
  card.querySelector('[data-action="delete"]').addEventListener('click', (e) => deleteJob(job.id, e.target));
  wireCardMenu(card);

  wireJobCardDragSource(card, job);
  wireJobCardDropTarget(card, job);

  return card;
}

function renderFolderGroup(folder) {
  const group = document.createElement('div');
  group.className = 'folder-group';
  const collapsed = collapsedFolderIds.has(folder.id);

  const header = document.createElement('div');
  header.className = 'card folder-header';
  header.innerHTML = `
    <div class="card-info">
      <strong>
        <button class="folder-toggle-btn" data-action="toggle" title="${collapsed ? 'Deplier' : 'Replier'}">${collapsed ? '▸' : '▾'}</button>
        <button class="favorite-btn${folder.favorite ? ' active' : ''}" data-action="favorite" title="Marquer en favori">${folder.favorite ? '★' : '☆'}</button>
        📁 ${folder.name}
      </strong>
      ${schedulePillsHtml(folder)}
    </div>
    <div class="card-actions">
      <button class="btn" data-action="run">Lancer maintenant</button>
      <div class="card-menu">
        <button type="button" class="btn card-menu-btn" data-action="menu" title="Plus d'options" aria-label="Plus d'options">⋮</button>
        <div class="card-menu-dropdown hidden">
          <button type="button" data-action="details">Details</button>
          <button type="button" data-action="edit">Modifier</button>
          <button type="button" class="danger" data-action="delete">Supprimer</button>
        </div>
      </div>
    </div>
  `;
  header.querySelector('[data-action="favorite"]').addEventListener('click', () => toggleFolderFavorite(folder.id));
  header.querySelector('[data-action="run"]').addEventListener('click', () => runFolderFlow(folder.id, folder.name));
  header.querySelector('[data-action="details"]').addEventListener('click', () => openDetailsModal('folder', folder));
  header.querySelector('[data-action="edit"]').addEventListener('click', () => openFolderForm(folder));
  header.querySelector('[data-action="delete"]').addEventListener('click', () => deleteFolder(folder.id));
  wireCardMenu(header);
  setupDropZone(header, folder.id);
  group.appendChild(header);

  const childrenWrap = document.createElement('div');
  childrenWrap.className = `folder-children${collapsed ? ' hidden' : ''}`;
  const folderJobs = jobs.filter((j) => j.folderId === folder.id);
  if (folderJobs.length === 0) {
    childrenWrap.innerHTML = '<p class="hint folder-empty-hint">Dossier vide - glisse-depose une sauvegarde ici.</p>';
    setupDropZone(childrenWrap, folder.id);
  } else {
    folderJobs.forEach((job) => childrenWrap.appendChild(renderJobCard(job)));
  }
  group.appendChild(childrenWrap);

  // Purement visuel (Set collapsedFolderIds + classe .hidden) : pas besoin
  // de re-rendre toute l'arborescence pour ca, contrairement aux autres
  // actions du dossier (favori, suppression...) qui changent une donnee et
  // rechargent depuis le backend.
  const toggleBtn = header.querySelector('[data-action="toggle"]');
  toggleBtn.addEventListener('click', () => {
    const nowCollapsed = childrenWrap.classList.toggle('hidden');
    if (nowCollapsed) {
      collapsedFolderIds.add(folder.id);
    } else {
      collapsedFolderIds.delete(folder.id);
    }
    saveCollapsedFolderIds();
    toggleBtn.textContent = nowCollapsed ? '▸' : '▾';
    toggleBtn.title = nowCollapsed ? 'Deplier' : 'Replier';
  });

  return group;
}

function renderJobs() {
  const container = el('jobs-list');
  container.innerHTML = '';
  if (jobs.length === 0 && folders.length === 0) {
    container.innerHTML = '<p class="hint">Aucune sauvegarde configuree.</p>';
    return;
  }

  folders.forEach((folder) => container.appendChild(renderFolderGroup(folder)));

  const rootZone = document.createElement('div');
  rootZone.className = 'root-jobs-zone';
  const rootJobs = jobs.filter((j) => !j.folderId);
  if (rootJobs.length === 0) {
    // Zone toujours presente (meme vide) pour rester une cible de depot -
    // sinon impossible de ressortir une sauvegarde d'un dossier une fois
    // qu'il n'y a plus aucune carte a la racine sur laquelle la deposer.
    if (folders.length > 0) rootZone.innerHTML = '<p class="hint">Aucune sauvegarde a la racine.</p>';
  } else {
    rootJobs.forEach((job) => rootZone.appendChild(renderJobCard(job)));
  }
  setupDropZone(rootZone, null);
  container.appendChild(rootZone);
}

function populateJobProfileSelect() {
  const select = el('job-profile');
  const current = select.value;
  select.innerHTML = profiles.map((p) => `<option value="${p.id}">${p.name}</option>`).join('');
  if (current) select.value = current;
}

function renderSourcesList() {
  const container = el('job-sources-list');
  if (formSourcePaths.length === 0) {
    container.innerHTML = '<p class="hint">Aucun dossier ajoute.</p>';
    updateJobRecap();
    return;
  }
  container.innerHTML = formSourcePaths
    .map(
      (s, index) => `
        <div class="source-item">
          <span>${s.path}</span>
          <button type="button" data-index="${index}">Retirer</button>
        </div>
      `
    )
    .join('');
  container.querySelectorAll('button[data-index]').forEach((btn) => {
    btn.addEventListener('click', () => {
      // Apres un retrait, la ligne suivante remonte exactement a la place du
      // bouton clique - un double-clic (ou deux clics tres rapproches) au
      // meme endroit retirerait alors deux dossiers a la suite. On ignore un
      // second clic trop proche du precedent.
      const now = Date.now();
      if (now - lastSourceRemoveAt < 400) return;
      lastSourceRemoveAt = now;
      formSourcePaths.splice(Number(btn.dataset.index), 1);
      renderSourcesList();
    });
  });
  updateJobRecap();
}

// Selecteur d'heure : popover compact qui heberge le composant partage
// time-picker.js/time-picker.css (cadran 24h a deux anneaux - voir
// /time-picker/demo.php pour la version autonome). Un seul popover est cree
// et reutilise/repositionne pour tous les boutons .time-btn de la page.
const TimePicker = (() => {
  let pop, body, anchor, onApplyCb, instance;

  function build() {
    pop = document.createElement('div');
    pop.className = 'tpp-pop hidden';
    pop.innerHTML = `
      <div class="tpp-body"></div>
      <div class="tpp-footer">
        <button type="button" class="btn btn-secondary tpp-cancel">Annuler</button>
        <button type="button" class="btn btn-primary tpp-ok">OK</button>
      </div>`;
    document.body.appendChild(pop);
    body = pop.querySelector('.tpp-body');

    pop.querySelector('.tpp-cancel').addEventListener('click', close);
    pop.querySelector('.tpp-ok').addEventListener('click', () => {
      const value = instance.getValue().formatted;
      const cb = onApplyCb;
      close();
      cb(value);
    });
    document.addEventListener('mousedown', (e) => {
      if (!pop.classList.contains('hidden') && !pop.contains(e.target) && anchor && !anchor.contains(e.target)) close();
    });
    document.addEventListener('keydown', (e) => { if (!pop.classList.contains('hidden') && e.key === 'Escape') close(); });
  }

  function position(anchorEl) {
    const r = anchorEl.getBoundingClientRect();
    const popW = 300, popH = 460;
    let left = r.left;
    let top = r.bottom + 8;
    if (left + popW > window.innerWidth - 12) left = window.innerWidth - popW - 12;
    if (top + popH > window.innerHeight - 12) top = r.top - popH - 8;
    pop.style.left = `${Math.max(12, left)}px`;
    pop.style.top = `${Math.max(12, top)}px`;
  }

  function open(anchorEl, value24, onApply) {
    if (!pop) build();
    anchor = anchorEl;
    onApplyCb = onApply;
    const [h, m] = (value24 || '20:00').split(':').map(Number);
    instance = initTimePicker(body, { hour: h, minute: m });
    // initTimePicker ajoute la classe .tp-widget directement sur le
    // conteneur passe (body devient le widget, ce n'est pas un enfant) - le
    // composant suit son propre attribut data-theme (voir time-picker.css),
    // on le fait donc suivre le theme choisi dans l'appli plutot que
    // seulement les preferences systeme.
    body.dataset.theme = document.documentElement.dataset.theme || 'dark';
    position(anchorEl);
    pop.classList.remove('hidden');
  }

  function close() {
    if (pop) pop.classList.add('hidden');
    instance = null;
  }

  return { open };
})();

function timeBtnHtml(cls, value) {
  return `<button type="button" class="time-btn ${cls}" data-value="${value}"><span class="clock-icon">&#128340;</span><span class="time-btn-val">${value}</span></button>`;
}

function wireTimeBtn(btn, onApply) {
  btn.addEventListener('click', () => {
    TimePicker.open(btn, btn.dataset.value, (val) => {
      btn.dataset.value = val;
      btn.querySelector('.time-btn-val').textContent = val;
      onApply(val);
    });
  });
}

function renderScheduleTriggers() {
  updateScheduleSummary();
  const container = el('job-schedule-triggers-list');
  if (formScheduleTriggers.length === 0) {
    container.innerHTML = '<p class="hint">Aucun horaire ajoute.</p>';
    return;
  }
  container.innerHTML = formScheduleTriggers
    .map((t, index) => {
      const isInterval = t.mode === 'interval';
      return `
        <div class="trigger-card" data-index="${index}">
          <div class="trigger-card-header">
            <div class="day-chips">
              ${DAY_LABELS.map(
                ([code, label]) => `
                  <button type="button" class="day-chip${t.days.includes(code) ? ' selected' : ''}" data-day="${code}" title="${code}">${label}</button>
                `
              ).join('')}
            </div>
            <button type="button" class="btn btn-danger trigger-remove" data-remove-trigger="${index}">Retirer</button>
          </div>
          <div class="trigger-mode-row">
            <label class="checkbox-label">
              <input type="radio" name="trigger-mode-${index}" class="trigger-mode" value="once" ${!isInterval ? 'checked' : ''} />
              Heure fixe
            </label>
            <label class="checkbox-label">
              <input type="radio" name="trigger-mode-${index}" class="trigger-mode" value="interval" ${isInterval ? 'checked' : ''} />
              Intervalle (redondance)
            </label>
          </div>
          <div class="trigger-once-fields${isInterval ? ' hidden' : ''}">
            ${timeBtnHtml('trigger-time', t.time || '20:00')}
          </div>
          <div class="trigger-interval-fields${isInterval ? '' : ' hidden'}">
            <label>Tous les
              <div class="row">
                <input type="number" class="trigger-interval-value" min="1" value="${isInterval ? intervalToDisplay(t.intervalMinutes).value : 10}" />
                <select class="trigger-interval-unit">
                  <option value="minutes" ${isInterval && intervalToDisplay(t.intervalMinutes).unit === 'minutes' ? 'selected' : ''}>minutes</option>
                  <option value="hours" ${isInterval && intervalToDisplay(t.intervalMinutes).unit === 'hours' ? 'selected' : ''}>heures</option>
                </select>
              </div>
            </label>
            <span class="trigger-connector">de</span>
            ${timeBtnHtml('trigger-start-time', t.startTime || '08:00')}
            <span class="trigger-connector">a</span>
            ${timeBtnHtml('trigger-end-time', t.endTime || '18:00')}
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.trigger-card').forEach((cardEl) => {
    const index = Number(cardEl.dataset.index);
    const trigger = formScheduleTriggers[index];

    cardEl.querySelectorAll('.day-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const day = chip.dataset.day;
        chip.classList.toggle('selected');
        trigger.days = chip.classList.contains('selected')
          ? [...trigger.days, day]
          : trigger.days.filter((d) => d !== day);
      });
    });

    cardEl.querySelectorAll('.trigger-mode').forEach((radio) => {
      radio.addEventListener('change', () => {
        trigger.mode = radio.value;
        cardEl.querySelector('.trigger-once-fields').classList.toggle('hidden', trigger.mode !== 'once');
        cardEl.querySelector('.trigger-interval-fields').classList.toggle('hidden', trigger.mode !== 'interval');
      });
    });

    wireTimeBtn(cardEl.querySelector('.trigger-time'), (val) => { trigger.time = val; });
    wireTimeBtn(cardEl.querySelector('.trigger-start-time'), (val) => { trigger.startTime = val; });
    wireTimeBtn(cardEl.querySelector('.trigger-end-time'), (val) => { trigger.endTime = val; });
    const updateIntervalMinutes = () => {
      const value = Number(cardEl.querySelector('.trigger-interval-value').value) || 1;
      const unit = cardEl.querySelector('.trigger-interval-unit').value;
      trigger.intervalMinutes = unit === 'hours' ? value * 60 : value;
    };
    cardEl.querySelector('.trigger-interval-value').addEventListener('change', updateIntervalMinutes);
    cardEl.querySelector('.trigger-interval-unit').addEventListener('change', updateIntervalMinutes);
  });

  container.querySelectorAll('[data-remove-trigger]').forEach((btn) => {
    btn.addEventListener('click', () => {
      formScheduleTriggers.splice(Number(btn.dataset.removeTrigger), 1);
      renderScheduleTriggers();
    });
  });
}

// Choisit l'unite (minutes/heures) la plus lisible pour afficher un nombre
// de minutes deja enregistre (ex: 120 -> "2 heures" plutot que "120 minutes").
function intervalToDisplay(minutes) {
  const m = minutes || 60;
  return m % 60 === 0 ? { value: m / 60, unit: 'hours' } : { value: m, unit: 'minutes' };
}

el('btn-add-trigger').addEventListener('click', () => {
  formScheduleTriggers.push({
    mode: 'once', time: '20:00', days: DAY_LABELS.map(([code]) => code),
    startTime: '08:00', endTime: '18:00', intervalMinutes: 60,
  });
  renderScheduleTriggers();
});

function applyScheduleUI() {
  const scheduleEnabled = el('job-schedule-enabled').checked;
  el('job-triggers-wrapper').classList.toggle('hidden', !scheduleEnabled);
  updateScheduleSummary();
}

function updateScheduleSummary() {
  const scheduleEnabled = el('job-schedule-enabled').checked;
  el('job-schedule-summary').textContent =
    `Planification : ${scheduleEnabled ? `activee (${formScheduleTriggers.length} horaire(s))` : 'desactivee'}`;
  updateJobRecap();
}

// Fiche recapitulative du formulaire de sauvegarde : reflete en direct ce
// qui est en train d'etre configure, sans avoir a rouvrir les differents
// panneaux (destination, retention, planification...) pour verifier.
function updateJobRecap() {
  const name = el('job-name').value.trim();
  el('recap-name').textContent = name || 'Nouvelle sauvegarde';

  const sourceCount = formSourcePaths.length;
  el('recap-sources').textContent = sourceCount === 0 ? 'aucun dossier' : `${sourceCount} dossier${sourceCount > 1 ? 's' : ''}`;

  if (el('job-local-backup').checked) {
    el('recap-dest').textContent = el('job-local-dest').value.trim() || 'dossier local a choisir';
  } else {
    const profile = profiles.find((p) => p.id === el('job-profile').value);
    el('recap-dest').textContent = profile ? profile.name : '—';
  }

  el('recap-type').textContent = TYPE_LABELS[el('job-default-type').value] || el('job-default-type').value;

  const cycles = Number(el('job-keep-cycles').value) || 3;
  const intermediates = Number(el('job-keep-intermediates').value) || 6;
  const maxAge = el('job-max-age').value;
  el('recap-retention').textContent =
    `${cycles} cycle${cycles > 1 ? 's' : ''}, ${intermediates} interm./cycle${maxAge ? `, ${maxAge}j max` : ''}`;

  el('recap-shutdown').innerHTML = el('job-include-shutdown').checked
    ? '<span class="recap-pill recap-pill-on">Inclus</span>'
    : '<span class="recap-pill recap-pill-off">Non inclus</span>';

  const scheduleEnabled = el('job-schedule-enabled').checked;
  el('recap-schedule').innerHTML = scheduleEnabled
    ? `<span class="recap-pill recap-pill-on">${formScheduleTriggers.length} horaire${formScheduleTriggers.length > 1 ? 's' : ''}</span>`
    : '<span class="recap-pill recap-pill-off">Desactivee</span>';
}

// --------------------------------------------------------------------------
// Parametres (onglet dedie) : executer les taches planifiees meme poste
// verrouille/deconnecte - un seul reglage pour toute l'appli (un seul
// compte Windows sur la machine), pas un reglage par job/dossier (voir
// task-scheduler.credentialArgs). Enregistrer ici resynchronise aussitot
// TOUTES les sauvegardes/dossiers deja planifies (voir main.js), pas
// seulement celui qu'on est en train d'editer.

async function loadSettings() {
  appSettings = await window.backupAPI.getSettings();
  renderSettingsTab();
}

function applyWindowsAccountUI() {
  el('settings-windows-account-wrapper').classList.toggle('hidden', !el('settings-run-when-locked').checked);
}

// Reaffiche l'etat actuellement enregistre - le mot de passe lui-meme n'est
// jamais renvoye par le backend (voir crypto-store.getSettings), meme
// logique que le mot de passe FTP d'un profil (hasPassword/
// hasWindowsPassword, jamais la valeur).
function renderSettingsTab() {
  el('settings-run-when-locked').checked = Boolean(appSettings.runScheduledTasksWhenLocked);
  el('settings-windows-user').value = appSettings.windowsUser || '';
  el('settings-windows-password').value = '';
  el('settings-windows-password-hint').textContent = appSettings.hasWindowsPassword
    ? '(laisser vide pour conserver l\'actuel)'
    : '';
  el('settings-test-result').textContent = '';
  el('settings-test-result').className = 'test-result';
  applyWindowsAccountUI();
}

el('settings-run-when-locked').addEventListener('change', applyWindowsAccountUI);

el('btn-test-windows-credentials').addEventListener('click', async () => {
  const resultEl = el('settings-test-result');
  const windowsUser = el('settings-windows-user').value.trim();
  const windowsPassword = el('settings-windows-password').value;
  if (!windowsUser || !windowsPassword) {
    resultEl.textContent = 'Renseigne le compte et le mot de passe avant de tester.';
    resultEl.className = 'test-result error';
    return;
  }
  resultEl.textContent = 'Test en cours…';
  resultEl.className = 'test-result';
  const result = await window.backupAPI.testWindowsCredentials(windowsUser, windowsPassword);
  if (result.ok) {
    resultEl.textContent = 'Identifiants valides.';
    resultEl.className = 'test-result ok';
  } else {
    resultEl.textContent = `Echec : ${translateError(result.error)}`;
    resultEl.className = 'test-result error';
  }
});

el('btn-save-settings').addEventListener('click', async () => {
  const runScheduledTasksWhenLocked = el('settings-run-when-locked').checked;
  const windowsUser = el('settings-windows-user').value.trim();
  const windowsPassword = el('settings-windows-password').value;
  if (runScheduledTasksWhenLocked && !windowsUser) {
    await showAlert('Renseigne le compte Windows, ou desactive ce reglage.');
    return;
  }
  if (runScheduledTasksWhenLocked && !windowsPassword && !appSettings.hasWindowsPassword) {
    await showAlert('Renseigne le mot de passe Windows, ou desactive ce reglage.');
    return;
  }
  const result = await window.backupAPI.saveSettings({ runScheduledTasksWhenLocked, windowsUser, windowsPassword });
  appSettings = result.settings;
  renderSettingsTab();
  if (result.resyncErrors && result.resyncErrors.length > 0) {
    await showAlert(
      `Reglage enregistre, mais la resynchronisation de certaines planifications a echoue :\n${result.resyncErrors.join('\n')}`
    );
  } else {
    await showAlert('Reglage enregistre - toutes les sauvegardes et dossiers deja planifies ont ete resynchronises.');
  }
});

// "kind" indique quel formulaire a ouvert cette modale (job ou dossier) -
// tous deux partagent #schedule-config-modal, seul le titre differe pour
// que l'utilisateur sache toujours pour quelle sauvegarde/dossier il est en
// train de regler les horaires.
function openScheduleConfigModal(kind) {
  const name = (kind === 'folder' ? el('folder-name').value : el('job-name').value).trim();
  el('schedule-config-title').textContent = name
    ? `Planification : ${name}`
    : 'Planification';
  el('schedule-config-modal').classList.remove('hidden');
}
function closeScheduleConfig() {
  el('schedule-config-modal').classList.add('hidden');
  updateScheduleSummary();
}
el('btn-open-schedule-config').addEventListener('click', () => openScheduleConfigModal('job'));
el('btn-close-schedule-config').addEventListener('click', closeScheduleConfig);
el('btn-done-schedule-config').addEventListener('click', closeScheduleConfig);

el('job-schedule-enabled').addEventListener('change', applyScheduleUI);

// Bascule connexion/dossier local selon la case cachee "Sauvegarde en local"
// (pilotee par la bascule segmentee Destination).
function applyJobLocalUI() {
  const isLocal = el('job-local-backup').checked;
  el('job-profile-wrapper').classList.toggle('hidden', isLocal);
  el('job-local-dest-wrapper').classList.toggle('hidden', !isLocal);
  el('job-profile').required = !isLocal;
  document.querySelectorAll('.dest-segmented-btn').forEach((b) => {
    b.classList.toggle('active', (b.dataset.dest === 'local') === isLocal);
  });
  updateJobRecap();
}

el('job-local-backup').addEventListener('change', applyJobLocalUI);

document.querySelectorAll('.dest-segmented-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    el('job-local-backup').checked = btn.dataset.dest === 'local';
    applyJobLocalUI();
  });
});

el('btn-choose-local-dest').addEventListener('click', async () => {
  const folder = await window.backupAPI.chooseSourceFolder();
  if (folder) el('job-local-dest').value = folder;
  updateJobRecap();
});

// Type de sauvegarde par defaut : cartes cliquables synchronisees avec le
// <select id="job-default-type"> cache, qui reste la source de verite lue
// par le reste du code (soumission, ouverture d'un job existant...).
function syncTypeCards() {
  const val = el('job-default-type').value;
  document.querySelectorAll('.type-card').forEach((c) => c.classList.toggle('active', c.dataset.type === val));
}

document.querySelectorAll('.type-card').forEach((card) => {
  card.addEventListener('click', () => {
    el('job-default-type').value = card.dataset.type;
    syncTypeCards();
    updateJobRecap();
  });
});

// Retention : stepper +/- generique, agit sur le champ numerique du meme
// bloc ".stepper" (utilise a la fois par "Cycles a conserver" et
// "Intermediaires a conserver par cycle").
document.querySelectorAll('.stepper-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = btn.parentElement.querySelector('input[type="number"]');
    const fallback = Number(input.min) || 1;
    const next = Math.max(Number(input.min) || 1, (Number(input.value) || fallback) + Number(btn.dataset.step));
    input.value = next;
    input.dispatchEvent(new Event('change'));
  });
});

['job-name', 'job-local-dest', 'job-profile', 'job-default-type', 'job-keep-cycles', 'job-keep-intermediates', 'job-max-age', 'job-include-shutdown'].forEach((id) => {
  el(id).addEventListener('input', updateJobRecap);
  el(id).addEventListener('change', updateJobRecap);
});

function openJobForm(job = null) {
  editingJobId = job ? job.id : null;
  el('job-form-title').textContent = job ? `Modifier la sauvegarde : ${job.name}` : 'Nouvelle sauvegarde';
  el('job-id').value = job ? job.id : '';
  el('job-name').value = job ? job.name : '';
  formSourcePaths = job ? job.sourcePaths.map((s) => ({ ...s })) : [];
  renderSourcesList();
  populateJobProfileSelect();
  el('job-local-backup').checked = job ? Boolean(job.localBackup) : false;
  if (job && !job.localBackup) el('job-profile').value = job.profileId;
  el('job-local-dest').value = job ? job.localDestPath || '' : '';
  applyJobLocalUI();
  el('job-remote-path').value = job ? job.remotePath : '';
  el('job-default-type').value = job ? job.defaultBackupType : 'complete';
  syncTypeCards();
  el('job-keep-cycles').value = job ? job.retention.keepCycles : 3;
  el('job-keep-intermediates').value = job ? job.retention.keepIntermediates : 6;
  el('job-max-age').value = job && job.retention.maxAgeDays ? job.retention.maxAgeDays : '';

  const schedule = job?.schedule || { enabled: false, triggers: [] };
  el('job-schedule-enabled').checked = schedule.enabled;
  formScheduleTriggers = schedule.triggers.map((t) => ({ ...t, days: [...t.days] }));
  renderScheduleTriggers();
  el('job-include-shutdown').checked = job ? Boolean(job.includeInShutdownBackup) : false;
  applyScheduleUI();

  jobFormSnapshot = snapshotJobForm();
  el('job-form-modal').classList.remove('hidden');
}

// Capture les champs pertinents du formulaire (y compris ceux du modal de
// planification, qui est un frere de #job-form dans le DOM et non un
// descendant - un simple ecouteur delegue sur le formulaire ne verrait donc
// pas ses changements). La comparaison se fait par egalite de chaine JSON,
// suffisant ici (pas de cas ou l'ordre des cles varierait entre deux appels).
function snapshotJobForm() {
  return JSON.stringify({
    name: el('job-name').value,
    sourcePaths: formSourcePaths,
    localBackup: el('job-local-backup').checked,
    profileId: el('job-profile').value,
    localDest: el('job-local-dest').value,
    remotePath: el('job-remote-path').value,
    defaultType: el('job-default-type').value,
    keepCycles: el('job-keep-cycles').value,
    keepIntermediates: el('job-keep-intermediates').value,
    maxAge: el('job-max-age').value,
    scheduleEnabled: el('job-schedule-enabled').checked,
    scheduleTriggers: formScheduleTriggers,
    includeShutdown: el('job-include-shutdown').checked,
  });
}

function closeJobForm() {
  el('job-form-modal').classList.add('hidden');
  editingJobId = null;
}

// Demande confirmation avant de fermer si le formulaire a ete modifie depuis
// son ouverture - sinon (aucun changement, ou nouveau formulaire jamais
// touche) ferme directement comme avant.
async function requestCloseJobForm() {
  if (jobFormSnapshot !== null && snapshotJobForm() !== jobFormSnapshot) {
    if (!(await showConfirm('Des modifications non enregistrees seront perdues. Annuler quand meme ?', { danger: true }))) return;
  }
  closeJobForm();
}

el('btn-new-job').addEventListener('click', () => openJobForm());
el('btn-cancel-job').addEventListener('click', requestCloseJobForm);

el('btn-choose-source').addEventListener('click', async () => {
  const folder = await window.backupAPI.chooseSourceFolder();
  if (folder && !formSourcePaths.some((s) => s.path === folder)) {
    formSourcePaths.push({ path: folder });
    renderSourcesList();
  }
});

el('job-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (formSourcePaths.length === 0) {
    await showAlert('Ajoute au moins un dossier source.');
    return;
  }
  const localBackup = el('job-local-backup').checked;
  if (localBackup && !el('job-local-dest').value.trim()) {
    await showAlert('Choisis un dossier de destination.');
    return;
  }
  if (!localBackup && !el('job-profile').value) {
    await showAlert('Choisis une connexion, ou coche "Sauvegarde en local".');
    return;
  }
  const scheduleEnabled = el('job-schedule-enabled').checked;
  if (scheduleEnabled && formScheduleTriggers.length === 0) {
    await showAlert('Ajoute au moins un horaire, ou desactive la planification.');
    return;
  }
  for (const t of formScheduleTriggers) {
    if (t.days.length === 0) {
      await showAlert('Coche au moins un jour pour chaque horaire.');
      return;
    }
    if (t.mode === 'interval' && t.startTime >= t.endTime) {
      await showAlert(`L'heure de fin (${t.endTime}) doit etre apres l'heure de debut (${t.startTime}).`);
      return;
    }
  }
  const job = {
    id: editingJobId || undefined,
    name: el('job-name').value.trim(),
    sourcePaths: formSourcePaths,
    localBackup,
    localDestPath: el('job-local-dest').value.trim(),
    profileId: localBackup ? undefined : el('job-profile').value,
    remotePath: el('job-remote-path').value.trim(),
    defaultBackupType: el('job-default-type').value,
    retention: {
      keepCycles: Number(el('job-keep-cycles').value) || 3,
      keepIntermediates: Number(el('job-keep-intermediates').value) || 6,
      maxAgeDays: el('job-max-age').value ? Number(el('job-max-age').value) : null,
    },
    schedule: {
      enabled: scheduleEnabled,
      triggers: formScheduleTriggers,
    },
    includeInShutdownBackup: el('job-include-shutdown').checked,
  };
  const saved = await window.backupAPI.saveJob(job);
  closeJobForm();
  await loadJobs();
  if (saved?.scheduleSyncError) {
    await showAlert(`Sauvegarde enregistree, mais la planification Windows n'a pas pu etre synchronisee : ${saved.scheduleSyncError}`);
  }
});

// Supprimer un job retire toujours son historique/planification local, mais
// les fichiers deja envoyes sur la destination (FTP/reseau/local) restent
// question ouverte : on demande explicitement si on garde la derniere
// sauvegarde (copie de secours), tout garde, ou si on nettoie completement.
// Bouton actuellement en cours de suppression - meme principe que
// activeDeleteCycleButton (voir plus bas) : le canal de progression ne
// porte pas d'id de job, ce n'est pas necessaire vu qu'une seule
// suppression peut etre en cours a la fois (la confirmation bloque toute
// autre interaction entre-temps).
let activeDeleteJobButton = null;

window.backupAPI.onDeleteJobProgress((progress) => {
  if (!activeDeleteJobButton) return;
  activeDeleteJobButton.textContent = `Suppression en cours… (${progress.current}/${progress.total})`;
});

async function deleteJob(id, btn) {
  const name = jobs.find((j) => j.id === id)?.name;
  const choice = await showModal(
    `Supprimer la sauvegarde "${name}" ? Son historique local sera retire dans tous les cas. ` +
    'Que faire des fichiers deja envoyes sur la destination ?',
    [
      { label: 'Annuler', value: 'cancel', className: 'btn btn-secondary' },
      { label: 'Tout garder', value: 'keep-all', className: 'btn btn-secondary' },
      { label: 'Garder la derniere sauvegarde', value: 'keep-last', className: 'btn btn-danger' },
      { label: 'Tout supprimer', value: 'delete-all', className: 'btn btn-danger' },
    ]
  );
  if (!choice || choice === 'cancel') return;

  const options = choice === 'keep-all'
    ? {}
    : { deleteBackups: true, keepLastBackup: choice === 'keep-last' };

  // Retour visuel pendant l'operation, comme pour la suppression d'un
  // cycle : "Tout garder" ne touche pas la destination donc c'est quasi
  // instantane, mais "Tout supprimer"/"Garder la derniere" peuvent prendre
  // un moment (plusieurs dossiers distants a supprimer un par un). Les
  // autres boutons de la carte (Complete, Cycle, Historique, Modifier,
  // favori) sont desactives le temps de l'operation : lancer une sauvegarde
  // ou rouvrir le formulaire d'edition pendant que le job est en train
  // d'etre supprime n'a pas de sens.
  const card = btn.closest('.card');
  const otherButtons = card
    ? [...card.querySelectorAll('button')].filter((b) => b !== btn)
    : [];
  otherButtons.forEach((b) => { b.disabled = true; });

  const originalLabel = btn.textContent;
  btn.disabled = true;
  activeDeleteJobButton = btn;
  btn.textContent = 'Suppression en cours…';

  let cleanup;
  try {
    cleanup = await window.backupAPI.deleteJob(id, options);
  } finally {
    activeDeleteJobButton = null;
    btn.disabled = false;
    btn.textContent = originalLabel;
    // Sans effet si la carte a deja ete remplacee par loadJobs() (cas
    // normal, succes) - ne reactive que si elle est toujours affichee,
    // c'est-a-dire en cas d'echec.
    otherButtons.forEach((b) => { b.disabled = false; });
  }

  if (cleanup?.errors?.length > 0) {
    const partial = cleanup.deletedRuns > 0
      ? `${cleanup.deletedRuns}/${cleanup.totalRuns} dossier(s) supprime(s) sur la destination. `
      : `Aucun dossier supprime sur la destination. `;
    await showAlert(
      `Sauvegarde retiree de l'application. ${partial}Impossible de confirmer la suppression du/des dossier(s) ` +
      `suivant(s) (reste peut-etre a nettoyer manuellement) :\n${cleanup.errors.map(translateError).join('\n')}`
    );
  }
  await loadJobs();
}

// --------------------------------------------------------------------------
// Dossiers de sauvegardes
// --------------------------------------------------------------------------
// Contrairement aux anciennes chaines, un dossier ne porte pas lui-meme la
// liste de ses jobs (voir renderJobCard/setupDropZone plus haut - c'est le
// glisser-depose dans l'arborescence de l'onglet Sauvegardes qui gere
// l'appartenance, via job.folderId). Le formulaire ici ne s'occupe donc que
// des reglages propres au dossier : nom, planification, inclusion dans
// "Sauvegarder puis eteindre".

async function toggleFolderFavorite(folderId) {
  await window.backupAPI.toggleFolderFavorite(folderId);
  await loadFolders();
}

// Reutilise directement le meme modal/etat de planification que le
// formulaire de sauvegarde (formScheduleTriggers, #schedule-config-modal) -
// un dossier se planifie exactement comme une sauvegarde, pas de composant
// separe a maintenir. Le seul effet de bord inoffensif : la fiche
// recapitulative du formulaire de sauvegarde (invisible pendant l'edition
// d'un dossier) se met a jour avec des donnees qui ne la concernent pas -
// sans consequence visible puisqu'elle n'est pas affichee dans ce contexte.
function openFolderForm(folder = null) {
  editingFolderId = folder ? folder.id : null;
  el('folder-form-title').textContent = folder ? `Modifier le dossier : ${folder.name}` : 'Nouveau dossier';
  el('folder-id').value = folder ? folder.id : '';
  el('folder-name').value = folder ? folder.name : '';
  el('folder-include-shutdown').checked = folder ? Boolean(folder.includeInShutdownBackup) : false;

  const schedule = folder?.schedule || { enabled: false, triggers: [] };
  el('job-schedule-enabled').checked = schedule.enabled;
  formScheduleTriggers = schedule.triggers.map((t) => ({ ...t, days: [...t.days] }));
  renderScheduleTriggers();
  applyScheduleUI();

  folderFormSnapshot = snapshotFolderForm();
  el('folder-form-modal').classList.remove('hidden');
}

// Meme principe que snapshotJobForm : capture aussi la planification
// (partagee avec le formulaire de sauvegarde via formScheduleTriggers/
// #schedule-config-modal, egalement hors de #folder-form dans le DOM).
function snapshotFolderForm() {
  return JSON.stringify({
    name: el('folder-name').value,
    includeShutdown: el('folder-include-shutdown').checked,
    scheduleEnabled: el('job-schedule-enabled').checked,
    scheduleTriggers: formScheduleTriggers,
  });
}

function closeFolderForm() {
  el('folder-form-modal').classList.add('hidden');
  editingFolderId = null;
}

async function requestCloseFolderForm() {
  if (folderFormSnapshot !== null && snapshotFolderForm() !== folderFormSnapshot) {
    if (!(await showConfirm('Des modifications non enregistrees seront perdues. Annuler quand meme ?', { danger: true }))) return;
  }
  closeFolderForm();
}

el('btn-new-folder').addEventListener('click', () => openFolderForm());
el('btn-cancel-folder').addEventListener('click', requestCloseFolderForm);
el('btn-open-folder-schedule-config').addEventListener('click', () => openScheduleConfigModal('folder'));

el('folder-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const scheduleEnabled = el('job-schedule-enabled').checked;
  if (scheduleEnabled && formScheduleTriggers.length === 0) {
    await showAlert('Ajoute au moins un horaire, ou desactive la planification.');
    return;
  }
  for (const t of formScheduleTriggers) {
    if (t.days.length === 0) {
      await showAlert('Coche au moins un jour pour chaque horaire.');
      return;
    }
    if (t.mode === 'interval' && t.startTime >= t.endTime) {
      await showAlert(`L'heure de fin (${t.endTime}) doit etre apres l'heure de debut (${t.startTime}).`);
      return;
    }
  }
  const folder = {
    id: editingFolderId || undefined,
    name: el('folder-name').value.trim(),
    schedule: {
      enabled: scheduleEnabled,
      triggers: formScheduleTriggers,
    },
    includeInShutdownBackup: el('folder-include-shutdown').checked,
  };
  const saved = await window.backupAPI.saveFolder(folder);
  closeFolderForm();
  await loadFolders();
  if (saved?.scheduleSyncError) {
    await showAlert(`Dossier enregistre, mais la planification Windows n'a pas pu etre synchronisee : ${saved.scheduleSyncError}`);
  }
});

async function deleteFolder(id) {
  const name = folders.find((f) => f.id === id)?.name;
  if (!(await showConfirm(`Supprimer le dossier "${name}" ? Les sauvegardes qu'il contient remontent a la racine, rien n'est supprime.`, { danger: true }))) return;
  await window.backupAPI.deleteFolder(id);
  await loadJobs();
  await loadFolders();
}

// Meme structure que startShutdownBackupFlow : modale + barre de progression
// + journal, mais sans la partie extinction du PC, propre a l'autre flux.
let isRunningFolder = false;
let folderStopRequested = false;
// Meme throttle que lastScanLogAt/SCAN_LOG_INTERVAL_MS pour le panneau d'une
// sauvegarde seule, mais une variable dediee : les deux flux peuvent tourner
// sur des minuteurs independants (chaque panneau a son propre journal).
let lastFolderScanLogAt = 0;

function appendFolderRunLog(line) {
  const t = el('folder-run-log-text');
  t.textContent += `${line}\n`;
  t.scrollTop = t.scrollHeight;
}

async function runFolderFlow(folderId, folderName) {
  if (isRunningFolder) return;
  isRunningFolder = true;
  folderStopRequested = false;
  lastFolderScanLogAt = 0;
  el('folder-run-title').textContent = folderName;
  el('folder-run-log-text').textContent = '';
  el('folder-run-eta').textContent = '';
  el('folder-run-current-file').textContent = '';
  el('folder-run-progress-fill').style.width = '0%';
  el('folder-run-modal').classList.remove('hidden');
  folderRunClock.start();
  appendFolderRunLog(`Demarrage du dossier "${folderName}"...`);

  try {
    const outcome = await window.backupAPI.runFolder(folderId);
    const okCount = outcome.results.filter((r) => r.ok).length;
    const total = outcome.results.length;
    if (total === 0) {
      appendFolderRunLog(`Erreur : ${translateError(outcome.error) || 'aucune sauvegarde a lancer.'}`);
    } else if (outcome.stopped) {
      appendFolderRunLog(`Dossier arrete : ${okCount}/${total} sauvegarde(s) effectuee(s) avant l'arret.`);
    } else if (outcome.ok) {
      appendFolderRunLog(`Dossier termine : ${okCount}/${total} reussie(s).`);
    } else {
      appendFolderRunLog(`Dossier termine avec des echecs : ${okCount}/${total} reussie(s).`);
      for (const r of outcome.results) {
        if (!r.ok) appendFolderRunLog(`  - ${r.jobName} : ${translateError(r.error)}`);
      }
    }
  } catch (err) {
    appendFolderRunLog(`Erreur : ${translateError(err.message)}`);
  } finally {
    isRunningFolder = false;
    folderRunClock.stop();
    el('folder-run-current-file').textContent = '';
    await loadJobs();
    // Comme apres un job seul (voir runBackup) : une sauvegarde "complete"
    // declenche une purge automatique de retention en fin de run (voir
    // backup-engine.js/retention.cleanupOldCycles) - sans ca, un cycle purge
    // automatiquement pendant un dossier restait affiche a tort dans
    // l'onglet Historique s'il etait deja ouvert, jusqu'au prochain
    // rafraichissement manuel. Sans effet si aucun historique n'est ouvert.
    await refreshHistoryTab();
    // Comme le panneau de progression d'une sauvegarde seule : affiche le
    // resultat un instant puis se referme tout seul, plutot que de rester
    // ouvert indefiniment en attendant un clic sur la croix.
    setTimeout(() => {
      el('folder-run-modal').classList.add('hidden');
    }, 4000);
  }
}

el('btn-close-folder-run-modal').addEventListener('click', () => {
  if (isRunningFolder) {
    // Comme le bouton "Arreter" d'une sauvegarde seule : demande l'arret,
    // n'attend pas de confirmation (une sauvegarde arretee reste reprenable
    // au prochain lancement, voir la reprise apres interruption - rien a
    // perdre a arreter). Le job en cours va jusqu'au bout de son fichier
    // courant avant de s'arreter reellement, donc la fermeture n'est pas
    // instantanee.
    if (!folderStopRequested) {
      folderStopRequested = true;
      appendFolderRunLog('Arret demande - le dossier va s\'arreter des que le job en cours aura ete interrompu proprement...');
      window.backupAPI.cancelFolder();
    }
    return;
  }
  el('folder-run-modal').classList.add('hidden');
});

// Meme detail que window.backupAPI.onBackupProgress pour une sauvegarde
// seule (voir plus bas) - un dossier n'est qu'un enchainement de ces memes
// runs, il emet donc exactement les memes phases par job (p.progress),
// juste enveloppees dans job-start/job-progress/job-done. Avant ce
// changement, seules les connexions et l'avancement de l'envoi (en octets
// bruts, sans pourcentage fiable ni ETA) etaient visibles - le scan, la
// reprise, le nom du fichier en cours et la retention restaient muets,
// donnant l'impression a tort qu'un dossier ne montre "rien" par rapport a
// une sauvegarde lancee seule.
window.backupAPI.onFolderProgress((p) => {
  if (p.phase === 'job-start') {
    lastFolderScanLogAt = 0;
    el('folder-run-progress-fill').style.width = '0%';
    el('folder-run-current-file').textContent = '';
    folderRunClock.setPercent(0);
    appendFolderRunLog(`-> ${p.jobName} (${TYPE_LABELS[p.backupType]})...`);
    return;
  }
  if (p.phase === 'job-done') {
    el('folder-run-current-file').textContent = '';
    appendFolderRunLog(`   ${p.jobName} terminee.`);
    return;
  }
  if (p.phase !== 'job-progress') return;

  const progress = p.progress;
  const pct = overallPercent(progress);

  if (progress.phase === 'scan-start') {
    appendFolderRunLog('   Analyse du dossier source…');
  } else if (progress.phase === 'scan' && progress.total) {
    el('folder-run-progress-fill').style.width = `${pct}%`;
    folderRunClock.setPercent(pct);
    el('folder-run-current-file').textContent = `Analyse en cours : ${progress.fileName}`;
    const now = Date.now();
    if (now - lastFolderScanLogAt >= SCAN_LOG_INTERVAL_MS || progress.current === progress.total) {
      lastFolderScanLogAt = now;
      appendFolderRunLog(`   Scan ${progress.current}/${progress.total} : ${progress.fileName}`);
    }
  } else if (progress.phase === 'resume-info') {
    appendFolderRunLog(`   Reprise d'une sauvegarde interrompue : ${progress.alreadyDone} fichier(s) deja envoye(s), ${progress.remaining} restant(s).`);
  } else if (progress.phase === 'connect-start') {
    // Comme pour le panneau d'une sauvegarde seule : l'ouverture des
    // connexions etait totalement silencieuse cote UI - sur un profil
    // reseau/FTP lent, le dossier semblait fige sans aucun signe de vie.
    appendFolderRunLog(`   Connexion a "${progress.target}"…`);
    el('folder-run-current-file').textContent = `Connexion en cours : ${progress.target}…`;
  } else if (progress.phase === 'connect-done') {
    el('folder-run-current-file').textContent = '';
  } else if (progress.phase === 'upload') {
    el('folder-run-progress-fill').style.width = `${pct}%`;
    folderRunClock.setPercent(pct);
    if (progress.fileDone) {
      el('folder-run-current-file').textContent = '';
      const sizeLabel = progress.fileBytesTotal ? ` (${formatBytes(progress.fileBytesTotal)})` : '';
      appendFolderRunLog(`   Envoi ${progress.current}/${progress.total} : ${progress.fileName}${sizeLabel}`);
    } else {
      const filePct = progress.fileBytesTotal ? Math.round((progress.fileBytesDone / progress.fileBytesTotal) * 100) : 0;
      el('folder-run-current-file').textContent =
        `Envoi en cours : ${progress.fileName} — ${formatBytes(progress.fileBytesDone)} / ${formatBytes(progress.fileBytesTotal)} (${filePct}%)`;
    }
  } else if (progress.phase === 'retention-start') {
    el('folder-run-current-file').textContent = '';
    appendFolderRunLog('   Verification de la retention…');
    el('folder-run-progress-fill').style.width = `${pct}%`;
    folderRunClock.setPercent(pct);
  } else if (progress.phase === 'done') {
    el('folder-run-progress-fill').style.width = '100%';
    folderRunClock.setPercent(100);
  }
});

// --------------------------------------------------------------------------
// Execution d'une sauvegarde
// --------------------------------------------------------------------------

function setRunButtonsDisabled(disabled) {
  document.querySelectorAll('#jobs-list button').forEach((b) => (b.disabled = disabled));
}

function appendLog(line) {
  const logText = el('run-log-text');
  logText.textContent += `${line}\n`;
  logText.scrollTop = logText.scrollHeight;
}

// Positionne le panneau de progression juste apres la carte de la sauvegarde
// concernee, plutot que fixe en bas de la page.
function placeRunLogPanelAfter(jobId) {
  const panel = el('run-log-panel');
  const card = document.querySelector(`#jobs-list .card[data-job-id="${jobId}"]`);
  if (card) card.insertAdjacentElement('afterend', panel);
  return panel;
}

// Remet le panneau a sa place stable (fin de l'onglet Sauvegardes), en
// dehors de #jobs-list, pour ne pas etre efface par le prochain re-rendu des
// cartes (renderJobs() vide #jobs-list a chaque appel).
function parkRunLogPanel() {
  el('tab-jobs').appendChild(el('run-log-panel'));
}

function silentProgressFill(jobId) {
  return document.querySelector(`#dashboard-favorites .card[data-job-id="${jobId}"] .progress-fill`);
}

async function runBackup(jobId, backupType, { silent = false } = {}) {
  if (isRunning) return;
  isRunning = true;
  setRunButtonsDisabled(true);
  currentRunTarget = { jobId, silent };
  lastScanLogAt = 0;
  el('btn-cancel-backup').classList.remove('hidden');

  let panel = null;
  if (!silent) {
    panel = placeRunLogPanelAfter(jobId);
    panel.classList.remove('hidden');
    el('run-log-text').textContent = '';
    el('run-log-current-file').textContent = '';
    el('run-log-eta').textContent = '';
    el('progress-fill').style.width = '0%';
    runClock.start();
    appendLog(`Demarrage sauvegarde ${TYPE_LABELS[backupType]}…`);
  } else {
    const fill = silentProgressFill(jobId);
    if (fill) {
      fill.style.width = '0%';
      fill.closest('.progress-bar').classList.remove('hidden');
    }
  }

  try {
    const result = await window.backupAPI.runBackup(jobId, backupType);
    if (result.ok) {
      if (!silent) {
        appendLog(`Termine : ${result.run.fileCount} fichier(s), ${formatBytes(result.run.totalBytes)}.`);
        if (result.cleanup && result.cleanup.purgedCycles > 0) {
          appendLog(`Retention : ${result.cleanup.purgedCycles} ancien(s) cycle(s) supprime(s) (${result.cleanup.purgedRuns} dossier(s)).`);
        }
        if (result.cleanup && result.cleanup.errors && result.cleanup.errors.length > 0) {
          appendLog(`Attention : la retention n'a pas pu supprimer ${result.cleanup.errors.length} dossier(s) distant(s) :`);
          for (const errLine of result.cleanup.errors) appendLog(`  - ${translateError(errLine)}`);
          await showAlert(
            `Sauvegarde reussie, mais la retention n'a pas pu supprimer ${result.cleanup.errors.length} dossier(s) distant(s) :\n` +
            result.cleanup.errors.map(translateError).join('\n')
          );
        }
      }
    } else if (result.interrupted) {
      // Annulation volontaire ou coupure avec progres deja sauvegarde : ce
      // n'est pas un echec, juste une pause - la reprise se fera toute seule
      // au prochain lancement de cette meme sauvegarde.
      const msg = `Sauvegarde interrompue : ${translateError(result.error)}\nElle reprendra automatiquement au prochain lancement.`;
      if (silent) {
        await showAlert(msg);
      } else {
        appendLog(`Interrompue : ${translateError(result.error)}`);
        await showAlert(msg);
      }
    } else if (silent) {
      await showAlert(`Erreur lors de la sauvegarde "${TYPE_LABELS[backupType]}" : ${translateError(result.error)}`);
    } else {
      appendLog(`Erreur : ${translateError(result.error)}`);
      await showAlert(`La sauvegarde a echoue :\n${translateError(result.error)}`);
    }
  } catch (err) {
    if (silent) {
      await showAlert(`Erreur lors de la sauvegarde : ${translateError(err.message)}`);
    } else {
      appendLog(`Erreur : ${translateError(err.message)}`);
      await showAlert(`La sauvegarde a echoue :\n${translateError(err.message)}`);
    }
  } finally {
    isRunning = false;
    currentRunTarget = null;
    if (!silent) runClock.stop();
    el('btn-cancel-backup').classList.add('hidden');
    el('btn-cancel-backup').textContent = 'Arreter sauvegarde en cours';
    if (!silent) parkRunLogPanel();
    // Re-rend les cartes (plutot qu'un simple re-activation globale) pour que
    // Incrementielle/Differentielle restent desactivees la ou il le faut
    // encore, et s'activent la ou une complete vient de reussir.
    await loadJobs();
    await refreshHistoryTab();
    if (!silent) {
      // Repositionne sous la carte (fraichement redessinee), affiche le
      // resultat un instant puis se referme tout seul.
      panel = placeRunLogPanelAfter(jobId);
      panel.classList.remove('hidden');
      setTimeout(() => {
        panel.classList.add('hidden');
        parkRunLogPanel();
      }, 4000);
    } else {
      await loadDashboard();
    }
  }
}

// Pourcentage d'upload : pondere par octets quand on les connait (melange de
// gros et petits fichiers, sinon un unique fichier de plusieurs Go ferait
// croire que la sauvegarde est bloquee alors qu'il progresse), sinon par
// nombre de fichiers en repli.
function uploadFraction(progress) {
  if (progress.overallBytesTotal) return progress.overallBytesDone / progress.overallBytesTotal;
  if (progress.total) return progress.current / progress.total;
  return 0;
}

// Pourcentage global fiable, calcule cote backend (voir createProgressEstimator
// dans backup-engine.js) a partir de la duree reelle de chaque phase lors du
// dernier run du meme type - remplace l'ancien decoupage arbitraire 50/50
// entre scan et envoi. Repli sur l'ancien calcul si l'evenement ne le porte
// pas (defensif, ne devrait plus arriver).
function overallPercent(progress) {
  if (typeof progress.overallPercent === 'number') return progress.overallPercent;
  if (progress.phase === 'scan' && progress.total) return Math.round((progress.current / progress.total) * 50);
  if (progress.phase === 'upload') return 50 + Math.round(uploadFraction(progress) * 50);
  if (progress.phase === 'retention-start' || progress.phase === 'done') return 100;
  return 0;
}

// "3 min 12 s" / "45 s" / "1 h 05 min". Un temps ecoule est toujours exact
// (juste un chronometre) contrairement a une estimation du temps restant,
// qui s'est averee peu fiable ici (debit tres variable selon la phase - gros
// fichiers envoyes un par un puis plein de petits en parallele) et a ete
// abandonnee au profit de ce simple compteur.
function formatElapsed(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  if (h > 0) return `${h} h ${String(m).padStart(2, '0')} min`;
  if (m > 0) return `${m} min ${String(s).padStart(2, '0')} s`;
  return `${s} s`;
}

// Tick independant des evenements de progression (setInterval, pas juste "a
// chaque progress") : certaines phases (verification de la retention) n'en
// emettent aucun pendant plusieurs secondes - sans ca, le compteur semblerait
// fige alors que la sauvegarde continue bel et bien.
// Fabrique plutot qu'une paire de variables module-level : le meme
// chronometre "% — Ecoule : ..." sert au panneau d'une sauvegarde seule ET
// au panneau de dossier (voir onFolderProgress) - deux instances independantes
// (cible DOM differente), meme calcul/format, pas de copie du code.
function createRunClock(targetElId) {
  let interval = null;
  let startedAt = null;
  let percent = 0;
  function update() {
    if (!startedAt) return;
    el(targetElId).textContent = `${percent} % — Ecoule : ${formatElapsed(Date.now() - startedAt)}`;
  }
  return {
    start() {
      startedAt = Date.now();
      percent = 0;
      update();
      interval = setInterval(update, 1000);
    },
    stop() {
      if (interval) clearInterval(interval);
      interval = null;
      startedAt = null;
    },
    setPercent(p) {
      percent = p;
      update();
    },
  };
}

const runClock = createRunClock('run-log-eta');
const folderRunClock = createRunClock('folder-run-eta');

window.backupAPI.onBackupProgress((progress) => {
  if (!currentRunTarget) return;
  const pct = overallPercent(progress);

  if (currentRunTarget.silent) {
    const fill = silentProgressFill(currentRunTarget.jobId);
    if (!fill) return;
    if (['scan', 'upload', 'retention-start', 'done'].includes(progress.phase)) {
      fill.style.width = `${pct}%`;
    }
    return;
  }

  if (progress.phase === 'scan-start') {
    appendLog('Analyse du dossier source…');
  } else if (progress.phase === 'scan' && progress.total) {
    el('progress-fill').style.width = `${pct}%`;
    runClock.setPercent(pct);
    el('run-log-current-file').textContent = `Analyse en cours : ${progress.fileName}`;
    // Defile dans le journal comme pour l'envoi, mais throttle (voir
    // lastScanLogAt) - toujours forcer le tout dernier fichier pour que le
    // journal se termine bien sur "N/N" plutot que de s'arreter en cours de
    // route a cause du throttle.
    const now = Date.now();
    if (now - lastScanLogAt >= SCAN_LOG_INTERVAL_MS || progress.current === progress.total) {
      lastScanLogAt = now;
      appendLog(`Scan ${progress.current}/${progress.total} : ${progress.fileName}`);
    }
  } else if (progress.phase === 'resume-info') {
    appendLog(`Reprise d'une sauvegarde interrompue : ${progress.alreadyDone} fichier(s) deja envoye(s), ${progress.remaining} restant(s).`);
  } else if (progress.phase === 'connect-start') {
    // Etape auparavant totalement silencieuse cote UI (voir backup-engine.js) -
    // sur un profil reseau/FTP lent a repondre, l'appli semblait figee sans
    // aucun signe de vie pendant l'ouverture des connexions.
    appendLog(`Connexion a "${progress.target}"…`);
    el('run-log-current-file').textContent = `Connexion en cours : ${progress.target}…`;
  } else if (progress.phase === 'connect-done') {
    el('run-log-current-file').textContent = '';
  } else if (progress.phase === 'upload') {
    el('progress-fill').style.width = `${pct}%`;
    runClock.setPercent(pct);
    if (progress.fileDone) {
      el('run-log-current-file').textContent = '';
      const sizeLabel = progress.fileBytesTotal ? ` (${formatBytes(progress.fileBytesTotal)})` : '';
      appendLog(`Envoi ${progress.current}/${progress.total} : ${progress.fileName}${sizeLabel}`);
    } else {
      const filePct = progress.fileBytesTotal ? Math.round((progress.fileBytesDone / progress.fileBytesTotal) * 100) : 0;
      el('run-log-current-file').textContent =
        `Envoi en cours : ${progress.fileName} — ${formatBytes(progress.fileBytesDone)} / ${formatBytes(progress.fileBytesTotal)} (${filePct}%)`;
    }
  } else if (progress.phase === 'retention-start') {
    el('run-log-current-file').textContent = '';
    appendLog('Verification de la retention…');
    el('progress-fill').style.width = `${pct}%`;
    runClock.setPercent(pct);
  } else if (progress.phase === 'done') {
    el('progress-fill').style.width = '100%';
    runClock.setPercent(100);
  }
});

// --------------------------------------------------------------------------
// Historique
// --------------------------------------------------------------------------

// Point d'entree unique vers l'historique : une modale figee sur le job
// d'origine (carte Sauvegardes ou Favoris) plutot qu'un onglet avec une liste
// deroulante de tous les jobs, pour eviter de supprimer un cycle dans la
// mauvaise sauvegarde apres une selection hative.
let currentHistoryJobId = null;

function openHistory(jobId) {
  currentHistoryJobId = jobId;
  const job = jobs.find((j) => j.id === jobId);
  el('history-modal-title').textContent = `Historique de la sauvegarde ${job ? job.name : ''}`;
  el('history-modal').classList.remove('hidden');
  refreshHistoryTab();
}

function closeHistoryModal() {
  el('history-modal').classList.add('hidden');
  currentHistoryJobId = null;
}
el('btn-close-history-modal').addEventListener('click', closeHistoryModal);

const STATUS_LABELS = { success: 'Reussi', running: 'En cours', error: 'Echec', interrupted: 'Interrompue' };

// Libelle clair du statut d'un run, avec le message d'erreur reel accole
// quand il y en a un (pas juste "(error)", qui ne dit rien a l'utilisateur
// sur ce qui a concretement echoue - permissions FTP, dossier introuvable...).
// "interrupted" (annulation ou coupure avec progres sauvegarde) beneficie du
// meme traitement : le message precise combien de fichiers sont deja
// envoyes et que la reprise est prevue au prochain lancement.
function statusBadge(run) {
  const label = STATUS_LABELS[run.status] || run.status;
  if ((run.status === 'error' || run.status === 'interrupted') && run.error) {
    return `<span class="status-${run.status}" title="${run.error}">${label} : ${translateError(run.error)}</span>`;
  }
  return `<span class="status-${run.status}">${label}</span>`;
}

function runLine(run) {
  const duration = formatDuration(run.createdAt, run.finishedAt);
  return `
    <li>
      <span>${formatDate(run.createdAt)}${duration ? ` (durée : ${duration})` : ''} — ${TYPE_LABELS[run.type] || run.type} — ${run.fileCount} fichier(s), ${formatBytes(run.totalBytes)} — ${statusBadge(run)} <span class="cycle-tag">${run.remoteFolder}</span></span>
      ${run.status === 'success' ? `
        <button class="btn" data-action="restore-run" data-run-id="${run.runId}">Restaurer</button>
        <button class="btn" data-action="check-integrity" data-run-id="${run.runId}">Verifier l'integrite</button>
      ` : ''}
    </li>
  `;
}

async function refreshHistoryTab() {
  const container = el('cycles-list');
  if (!currentHistoryJobId) {
    container.innerHTML = '';
    return;
  }
  const cycles = await window.backupAPI.getCycles(currentHistoryJobId);
  container.innerHTML = '';
  if (cycles.length === 0) {
    container.innerHTML = '<p class="hint">Aucune sauvegarde effectuee pour le moment.</p>';
    return;
  }
  [...cycles].reverse().forEach((cycle, reversedIndex) => {
    const isMostRecent = reversedIndex === 0;
    const card = document.createElement('div');
    card.className = 'cycle-card';
    const cycleDuration = formatDuration(cycle.fullRun.createdAt, cycle.fullRun.finishedAt);
    // "orphan" : run reste dans l'historique mais la complete dont il
    // dependait a ete retiree (suppression de cycle partiellement en echec -
    // voir retention.forgetRuns). Sans son manifeste local, la restauration
    // est impossible : on ne propose pas le bouton plutot que de laisser
    // l'utilisateur tomber sur l'erreur au clic.
    const canRestore = cycle.fullRun.status === 'success' && !cycle.orphan;
    card.innerHTML = `
      <div class="cycle-header">
        <div class="card-info">
          <strong>${cycle.orphan ? 'Sauvegarde orpheline du' : 'Cycle du'} ${formatDate(cycle.fullRun.createdAt)}${cycleDuration ? ` (durée : ${cycleDuration})` : ''}</strong>
          <span>${TYPE_LABELS[cycle.fullRun.type] || cycle.fullRun.type} : ${cycle.fullRun.fileCount} fichier(s), ${formatBytes(cycle.fullRun.totalBytes)} — ${statusBadge(cycle.fullRun)}</span>
          ${cycle.orphan ? '<span class="hint">La sauvegarde complete dont elle dependait a ete supprimee (suppression partielle) — restauration impossible.</span>' : ''}
        </div>
        <div class="card-actions">
          ${canRestore ? `
            <button class="btn" data-action="restore-run" data-run-id="${cycle.fullRun.runId}">Restaurer</button>
            <button class="btn" data-action="check-integrity" data-run-id="${cycle.fullRun.runId}">Verifier l'integrite</button>
          ` : ''}
          <button class="btn btn-danger" data-action="delete-cycle">Supprimer ce cycle</button>
        </div>
      </div>
      ${cycle.dependents.length > 0 ? `<ul class="cycle-dependents">${cycle.dependents.map(runLine).join('')}</ul>` : ''}
    `;
    card.querySelector('[data-action="delete-cycle"]').addEventListener('click', (e) =>
      deleteCycle(currentHistoryJobId, cycle.fullRun.runId, isMostRecent, e.target, cycle.fullRun.createdAt)
    );
    card.querySelectorAll('[data-action="restore-run"]').forEach((btn) => {
      btn.addEventListener('click', () => restoreRun(currentHistoryJobId, btn.dataset.runId));
    });
    card.querySelectorAll('[data-action="check-integrity"]').forEach((btn) => {
      btn.addEventListener('click', () => checkIntegrity(currentHistoryJobId, btn.dataset.runId, btn));
    });
    container.appendChild(card);
  });
}

// Bouton actuellement en cours de suppression (un seul a la fois possible -
// la confirmation bloque toute autre interaction entre-temps) : le canal de
// progression (voir onDeleteCycleProgress plus bas) ne porte pas d'id de
// cycle, ce n'est pas necessaire vu qu'une seule suppression peut etre en
// cours a la fois.
let activeDeleteCycleButton = null;

window.backupAPI.onDeleteCycleProgress((progress) => {
  if (!activeDeleteCycleButton) return;
  activeDeleteCycleButton.textContent = `Suppression en cours… (${progress.current}/${progress.total})`;
});

async function deleteCycle(jobId, fullRunId, isMostRecent, btn, createdAt) {
  const jobName = jobs.find((j) => j.id === jobId)?.name;
  const cycleLabel = createdAt ? `du ${formatDate(createdAt)}` : '';
  const warning = isMostRecent
    ? 'Ce cycle est le plus recent : le supprimer effacera aussi la sauvegarde en cours, la prochaine incrementielle/differentielle echouera tant qu\'une nouvelle complete n\'aura pas ete relancee. '
    : '';
  if (!(await showConfirm(`${warning}Supprimer definitivement le cycle ${cycleLabel} de "${jobName}" et tous ses fichiers sur le serveur FTP ?`, { danger: true }))) return;

  // Retour visuel pendant l'operation (peut prendre un moment - plusieurs
  // dossiers distants a supprimer un par un) - meme principe que pour une
  // sauvegarde ou un dossier de sauvegardes, plutot que de laisser l'appli
  // sembler figee.
  const originalLabel = btn.textContent;
  btn.disabled = true;
  activeDeleteCycleButton = btn;
  btn.textContent = 'Suppression en cours…';

  // Restaurer/verifier n'a plus de sens pendant qu'on supprime le cycle -
  // masques le temps de l'operation (pas juste desactives : ca n'a aucun
  // sens de les laisser visibles la, contrairement a "Supprimer" qui reste
  // affiche pour montrer la progression). Le run complet ET ses eventuels
  // intermediaires (differentiel/incremental) sont tous dans cette carte -
  // tout supprimer d'un coup, on masque donc tous leurs boutons.
  const card = btn.closest('.cycle-card');
  const hiddenButtons = card
    ? [...card.querySelectorAll('[data-action="restore-run"], [data-action="check-integrity"]')]
    : [];
  hiddenButtons.forEach((b) => b.classList.add('hidden'));

  try {
    const result = await window.backupAPI.deleteCycle(jobId, fullRunId);
    if (!result.ok) {
      await showAlert(`Erreur : ${translateError(result.error)}`);
      return;
    }
    if (result.errors && result.errors.length > 0) {
      const partial = result.deletedRuns > 0
        ? `${result.deletedRuns}/${result.totalRuns} dossier(s) supprime(s) et retire(s) de l'historique. `
        : `Aucun dossier supprime : le cycle reste dans l'historique. `;
      await showAlert(
        `${partial}Impossible de confirmer la suppression du/des dossier(s) suivant(s) sur le serveur ` +
        `(reste peut-etre a nettoyer manuellement) :\n${result.errors.map(translateError).join('\n')}`
      );
    }
    await refreshHistoryTab();
  } finally {
    activeDeleteCycleButton = null;
    btn.disabled = false;
    btn.textContent = originalLabel;
    // Sans effet si la carte a deja ete remplacee par refreshHistoryTab()
    // (cas normal, succes) - ne remet en visible que si elle est toujours
    // affichee, c'est-a-dire en cas d'echec.
    hiddenButtons.forEach((b) => b.classList.remove('hidden'));
  }
}

function appendRestoreLog(line) {
  const logText = el('restore-log-text');
  logText.textContent += `${line}\n`;
  logText.scrollTop = logText.scrollHeight;
}

let pendingRestore = null;

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

let currentRestoreTree = [];
// Fichiers explicitement decoches. On garde une exclusion plutot qu'une
// selection pour ne pas devoir "connaitre" tous les fichiers d'un coup - vu
// que l'arbre peut representer des centaines de milliers de fichiers, on ne
// construit jamais tout son DOM en une fois (voir createTreeNodeElement).
let restoreExcludedKeys = new Set();

function collectKeys(node, out) {
  if (node.type === 'file') {
    out.push(node.key);
    return out;
  }
  for (const child of node.children) collectKeys(child, out);
  return out;
}

function folderCheckState(node) {
  const keys = collectKeys(node, []);
  if (keys.length === 0) return 'checked';
  const excluded = keys.filter((k) => restoreExcludedKeys.has(k)).length;
  if (excluded === 0) return 'checked';
  if (excluded === keys.length) return 'unchecked';
  return 'indeterminate';
}

// Met a jour l'etat coche/indetermine des dossiers ancetres apres un
// changement plus bas dans l'arbre.
function updateAncestorFolderStates(changedCheckbox) {
  let li = changedCheckbox.closest('li.tree-folder');
  if (changedCheckbox.classList.contains('tree-folder-check')) {
    li = li?.parentElement?.closest('li.tree-folder');
  }
  while (li) {
    const node = li.__node;
    const state = folderCheckState(node);
    const checkbox = li.querySelector(':scope > details > summary input.tree-folder-check');
    if (checkbox) {
      checkbox.checked = state !== 'unchecked';
      checkbox.indeterminate = state === 'indeterminate';
    }
    li = li.parentElement?.closest('li.tree-folder');
  }
}

// Rend un noeud de l'arborescence telle qu'elle existe reellement sur le FTP
// pour ce run (dossiers/fichiers), pas les sources locales actuelles. Deja
// triee cote backend : dossiers puis fichiers, ordre alphabetique.
//
// Un dossier ne construit le DOM de son contenu que lorsqu'on le deplie
// (sauf autoExpand, utilise pour les resultats - deja restreints - d'un
// filtre) : avec des sauvegardes de plusieurs centaines de milliers de
// fichiers, tout construire d'un coup faisait planter le renderer.
function createTreeNodeElement(node, autoExpand = false) {
  const li = document.createElement('li');

  if (node.type === 'file') {
    li.className = 'tree-file';
    const dateLabel = node.mtimeMs ? formatDate(new Date(node.mtimeMs).toISOString()) : '';
    const checked = !restoreExcludedKeys.has(node.key);
    li.innerHTML = `
      <label>
        <input type="checkbox" class="tree-check" data-key="${escapeHtml(node.key)}" ${checked ? 'checked' : ''} />
        ${escapeHtml(node.name)}
        <span class="cycle-tag">${dateLabel}</span>
      </label>
    `;
    return li;
  }

  li.className = 'tree-folder';
  li.__node = node;
  const fileCount = collectKeys(node, []).length;
  const state = folderCheckState(node);

  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.innerHTML = `<label><input type="checkbox" class="tree-check tree-folder-check" ${state === 'checked' ? 'checked' : ''} /> ${escapeHtml(node.name)} <span class="cycle-tag">${fileCount} fichier${fileCount > 1 ? 's' : ''}</span></label>`;
  const folderCheckbox = summary.querySelector('input');
  if (state === 'indeterminate') folderCheckbox.indeterminate = true;
  details.appendChild(summary);

  const ul = document.createElement('ul');
  details.appendChild(ul);
  li.appendChild(details);

  let expanded = false;
  const expand = () => {
    if (expanded) return;
    expanded = true;
    node.children.forEach((child) => ul.appendChild(createTreeNodeElement(child, autoExpand)));
  };
  if (autoExpand) {
    details.open = true;
    expand();
  } else {
    details.addEventListener('toggle', () => {
      if (details.open) expand();
    });
  }
  return li;
}

function parseFilterDate(text) {
  let m = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m) return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  m = text.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return null;
}

function nodeMatchesFilter(node, filterText, filterDate) {
  if (filterDate) {
    // Une date ne concerne que les fichiers (un dossier n'a pas de date propre).
    if (node.type !== 'file') return false;
    const d = new Date(node.mtimeMs);
    return d.getFullYear() === filterDate.getFullYear() &&
      d.getMonth() === filterDate.getMonth() &&
      d.getDate() === filterDate.getDate();
  }
  return node.name.toLowerCase().includes(filterText);
}

function filterTree(nodes, filterText, filterDate) {
  const result = [];
  for (const node of nodes) {
    if (nodeMatchesFilter(node, filterText, filterDate)) {
      // Un dossier qui correspond est garde en entier, avec tout son contenu.
      result.push(node);
      continue;
    }
    if (node.type === 'folder') {
      const filteredChildren = filterTree(node.children, filterText, filterDate);
      if (filteredChildren.length > 0) result.push({ ...node, children: filteredChildren });
    }
  }
  return result;
}

function renderRestoreTree(tree, autoExpand = false) {
  const container = el('restore-sources-list');
  container.innerHTML = '';
  const ul = document.createElement('ul');
  ul.className = 'tree-root';
  tree.forEach((node) => ul.appendChild(createTreeNodeElement(node, autoExpand)));
  container.appendChild(ul);
}

el('restore-filter-input').addEventListener('input', (e) => {
  const raw = e.target.value.trim();
  if (!raw) {
    renderRestoreTree(currentRestoreTree);
    return;
  }
  const filterDate = parseFilterDate(raw);
  // Un filtre restreint deja fortement le nombre de resultats : on peut se
  // permettre de tout deplier directement.
  renderRestoreTree(filterTree(currentRestoreTree, raw.toLowerCase(), filterDate), true);
});

// Controle "leger" (existence + taille cote distant, pas de re-hash du
// contenu - voir src/integrity-check.js) declenche manuellement depuis
// l'historique. Le bouton lui-meme sert d'indicateur d'etat, pas de modale
// dediee - c'est une action ponctuelle, pas un flux a part entiere comme la
// restauration.
async function checkIntegrity(jobId, runId, btn) {
  const originalLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Verification en cours…';
  try {
    const result = await window.backupAPI.checkIntegrity(jobId, runId);
    if (!result.ok) {
      await showAlert(`Impossible de verifier cette sauvegarde : ${translateError(result.error)}`);
      return;
    }
    if (result.intact) {
      await showAlert(`Verification terminee : ${result.checkedCount} fichier(s) controle(s), tout est en ordre.`);
      return;
    }
    const MAX_LINES = 20;
    const lines = [];
    if (result.missing.length > 0) {
      lines.push(`${result.missing.length} fichier(s) manquant(s) :`);
      lines.push(...result.missing.slice(0, MAX_LINES).map((p) => `  - ${p}`));
      if (result.missing.length > MAX_LINES) lines.push(`  ... et ${result.missing.length - MAX_LINES} de plus.`);
    }
    if (result.sizeMismatch.length > 0) {
      lines.push(`${result.sizeMismatch.length} taille(s) incoherente(s) :`);
      lines.push(...result.sizeMismatch.slice(0, MAX_LINES).map(
        (m) => `  - ${m.relPath} (attendu ${formatBytes(m.expected)}, trouve ${formatBytes(m.actual)})`
      ));
      if (result.sizeMismatch.length > MAX_LINES) lines.push(`  ... et ${result.sizeMismatch.length - MAX_LINES} de plus.`);
    }
    await showAlert(`Verification terminee sur ${result.checkedCount} fichier(s) - probleme(s) detecte(s) :\n${lines.join('\n')}`);
  } catch (err) {
    await showAlert(`Impossible de verifier cette sauvegarde : ${translateError(err.message)}`);
  } finally {
    btn.disabled = false;
    btn.textContent = originalLabel;
  }
}

async function restoreRun(jobId, runId) {
  pendingRestore = { jobId, runId };
  restoreExcludedKeys = new Set();

  // Meme sauvegarde des deux titres (choix puis progression) - pour que
  // l'utilisateur sache toujours quelle sauvegarde il est en train de
  // restaurer, meme apres avoir lance la restauration.
  const jobName = jobs.find((j) => j.id === jobId)?.name;
  el('restore-modal-title').textContent = jobName ? `Restaurer : ${jobName}` : 'Restaurer';
  el('restore-log-title').textContent = jobName ? `Restauration : ${jobName}` : 'Restauration';

  const container = el('restore-sources-list');
  container.innerHTML = '<p class="hint">Chargement de l\'arborescence depuis l\'historique…</p>';
  el('restore-filter-input').value = '';
  el('restore-select-panel').classList.remove('hidden');
  el('restore-log-panel').classList.add('hidden');
  el('restore-modal').classList.remove('hidden');

  const result = await window.backupAPI.getRestoreTree(jobId, runId);
  if (!result.ok) {
    closeRestoreModal();
    await showAlert(
      `Impossible de charger cette sauvegarde pour restauration : ${translateError(result.error)}\n` +
      `Un cycle dont elle depend a probablement ete supprime (ou n'a ete que partiellement supprime, voir l'historique).`
    );
    return;
  }
  currentRestoreTree = result.tree;
  renderRestoreTree(currentRestoreTree);
}

el('restore-sources-list').addEventListener('change', (e) => {
  const cb = e.target;
  if (!cb.matches('input[type="checkbox"]')) return;

  if (cb.classList.contains('tree-folder-check')) {
    cb.indeterminate = false;
    const li = cb.closest('li.tree-folder');
    const keys = collectKeys(li.__node, []);
    if (cb.checked) keys.forEach((k) => restoreExcludedKeys.delete(k));
    else keys.forEach((k) => restoreExcludedKeys.add(k));
    // Met a jour visuellement ce qui est deja rendu sous ce dossier (le
    // reste sera correct de toute facon au moment de son propre rendu, via
    // restoreExcludedKeys).
    li.querySelectorAll('input[type="checkbox"]').forEach((child) => {
      child.checked = cb.checked;
      child.indeterminate = false;
    });
  } else if (cb.dataset.key) {
    if (cb.checked) restoreExcludedKeys.delete(cb.dataset.key);
    else restoreExcludedKeys.add(cb.dataset.key);
  }
  updateAncestorFolderStates(cb);
});

function closeRestoreModal() {
  pendingRestore = null;
  el('restore-modal').classList.add('hidden');
}

el('btn-cancel-restore').addEventListener('click', closeRestoreModal);
el('btn-close-restore-modal').addEventListener('click', closeRestoreModal);

el('btn-launch-restore').addEventListener('click', async () => {
  if (!pendingRestore) return;
  const { jobId, runId } = pendingRestore;

  // Base sur restoreExcludedKeys plutot que sur les cases cochees dans le
  // DOM : un sous-dossier jamais deplie n'a pas de checkbox dans le DOM mais
  // doit quand meme etre inclus par defaut.
  //
  // Si une recherche/filtre est active, on ne restaure QUE ce qui est
  // actuellement affiche - meme si d'autres elements ailleurs dans l'arbre
  // sont aussi coches. Sans ca, une recherche pour retrouver un fichier
  // precis restaurait silencieusement tout le reste de la sauvegarde en
  // meme temps (tout est coche par defaut) - piege pour quelqu'un qui a
  // filtre justement pour cibler un seul fichier.
  const filterRaw = el('restore-filter-input').value.trim();
  const visibleTree = filterRaw
    ? filterTree(currentRestoreTree, filterRaw.toLowerCase(), parseFilterDate(filterRaw))
    : currentRestoreTree;
  const allKeys = visibleTree.flatMap((node) => collectKeys(node, []));
  const fileKeys = allKeys.filter((k) => !restoreExcludedKeys.has(k));
  if (fileKeys.length === 0) {
    await showAlert('Choisis au moins un fichier ou dossier a restaurer.');
    return;
  }
  const mode = document.querySelector('input[name="restore-mode"]:checked').value;
  if (mode === 'overwrite' && !(await showConfirm('Ceci va ECRASER les fichiers actuels des dossiers sources selectionnes avec la version sauvegardee. Continuer ?', { danger: true }))) {
    return;
  }

  el('restore-select-panel').classList.add('hidden');
  pendingRestore = null;

  const panel = el('restore-log-panel');
  panel.classList.remove('hidden');
  el('restore-log-text').textContent = '';
  el('restore-log-current-file').textContent = '';
  el('restore-progress-fill').style.width = '0%';
  appendRestoreLog('Preparation de la restauration…');

  const result = await window.backupAPI.restoreRun(jobId, runId, mode, fileKeys);
  if (result.ok) {
    appendRestoreLog(`Termine : ${result.fileCount} fichier(s) restaure(s).`);
    if (result.failures && result.failures.length > 0) {
      appendRestoreLog(`Attention : ${result.failures.length} fichier(s) n'ont pas pu etre restaures :`);
      for (const f of result.failures) appendRestoreLog(`  - ${f.relPath} : ${translateError(f.error)}`);
      await showAlert(
        `Restauration terminee (${result.fileCount} fichier(s)), mais ${result.failures.length} fichier(s) n'ont pas pu etre restaures :\n` +
        result.failures.map((f) => `${f.relPath} : ${translateError(f.error)}`).join('\n')
      );
    }
    if (result.destinationRoot) {
      appendRestoreLog(`Dossier ouvert : ${result.destinationRoot}`);
    }
  } else {
    appendRestoreLog(`Erreur : ${translateError(result.error)}`);
    await showAlert(`La restauration a echoue :\n${translateError(result.error)}`);
  }
});

window.backupAPI.onRestoreProgress((progress) => {
  if (progress.phase === 'plan-start') {
    appendRestoreLog('Analyse de l\'historique des sauvegardes…');
  } else if (progress.phase === 'download') {
    el('restore-progress-fill').style.width = `${Math.round(uploadFraction(progress) * 100)}%`;
    if (progress.fileDone) {
      el('restore-log-current-file').textContent = '';
      const sizeLabel = progress.fileBytesTotal ? ` (${formatBytes(progress.fileBytesTotal)})` : '';
      appendRestoreLog(`Telechargement ${progress.current}/${progress.total} : ${progress.fileName}${sizeLabel}`);
    } else {
      const pct = progress.fileBytesTotal ? Math.round((progress.fileBytesDone / progress.fileBytesTotal) * 100) : 0;
      el('restore-log-current-file').textContent =
        `Telechargement en cours : ${progress.fileName} — ${formatBytes(progress.fileBytesDone)} / ${formatBytes(progress.fileBytesTotal)} (${pct}%)`;
    }
  }
});

// --------------------------------------------------------------------------
// Rafraichissement de l'accueil depuis l'exterieur de cette fenetre
// --------------------------------------------------------------------------
// Un backup planifie (Planificateur de taches Windows, --run-scheduled-job=/
// --run-scheduled-chain=, voir main.js) tourne dans un process Electron
// totalement separe, headless, sans fenetre - ce n'est pas cette fenetre-ci
// qui l'execute. Si l'appli est deja ouverte pendant qu'un tel backup se
// declenche en arriere-plan, rien ne previent cette fenetre : loadJobs()/
// loadFolders() (qui rafraichissent l'accueil, voir plus haut) ne tournent
// qu'apres une action faite DANS cette fenetre. On rafraichit donc aussi :
// - au retour du focus (l'utilisateur revient sur l'appli, cas le plus
//   courant : il l'avait laissee ouverte en arriere-plan) ;
// - toutes les minutes en filet de securite tant que la fenetre reste
//   ouverte et au premier plan (le focus peut ne pas se redeclencher sur
//   certaines configurations multi-ecrans/bureaux virtuels).
window.addEventListener('focus', () => { loadDashboard(); });
setInterval(() => { loadDashboard(); }, 60000);

// --------------------------------------------------------------------------
// Initialisation
// --------------------------------------------------------------------------

(async function init() {
  await loadProfiles();
  await loadSettings();
  await loadJobs();
  // loadJobs()/loadFolders() rafraichissent deja l'accueil elles-memes (voir
  // plus haut) - pas besoin d'un troisieme appel explicite ici.
  await loadFolders();

  // Lance depuis le raccourci Bureau "Sauvegarder puis eteindre" : on
  // declenche automatiquement le meme flux que le bouton "Lancer
  // maintenant" (modale d'avertissement puis progression), plutot que de
  // demarrer la sauvegarde en silence.
  if (new URLSearchParams(window.location.search).get('autorun') === 'shutdown-backup') {
    startShutdownBackupFlow();
  }
})();
