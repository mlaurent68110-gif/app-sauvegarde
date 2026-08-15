// Execute jusqu'a `concurrency` appels de worker() en parallele sur `items`,
// chaque "emplacement" (slot 0..concurrency-1) traitant ses items les uns
// apres les autres - utilise pour qu'un meme slot reutilise toujours la meme
// connexion FTP (qui a un etat de repertoire courant, donc pas partageable
// entre appels concurrents). S'arrete au premier echec, sans lancer de
// nouveaux items, puis propage cette erreur.
async function runWithConcurrency(items, concurrency, worker) {
  let index = 0;
  let firstError = null;

  async function runSlot(slot) {
    while (index < items.length && !firstError) {
      const current = index++;
      try {
        await worker(items[current], current, slot);
      } catch (err) {
        if (!firstError) firstError = err;
        break;
      }
    }
  }

  const slotCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: slotCount }, (_, slot) => runSlot(slot)));
  if (firstError) throw firstError;
}

// Ouvre jusqu'a `desiredCount` connexions. Si le serveur refuse au-dela d'un
// certain nombre (limite de connexions simultanees, frequente sur FTP), on
// continue avec moins plutot que de faire echouer toute l'operation - tant
// qu'au moins une connexion a reussi.
async function openClientPool(transportClient, profile, desiredCount) {
  const clients = [];
  for (let i = 0; i < desiredCount; i++) {
    try {
      clients.push(await transportClient.connect(profile));
    } catch (err) {
      if (clients.length === 0) throw err;
      break;
    }
  }
  return clients;
}

module.exports = { runWithConcurrency, openClientPool };
