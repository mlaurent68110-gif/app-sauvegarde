const ftpClient = require('./ftp-client');
const networkClient = require('./network-client');
const localClient = require('./local-client');

// Les trois clients exposent la meme interface (connect/testConnection/
// ensureRemoteDir/uploadFile/downloadFile/removeRemoteDir/listRemoteDir/
// joinRemote), donc le reste du code n'a pas besoin de savoir lequel est
// utilise - seul le profil determine le transport.
function forProfile(profile) {
  if (profile.type === 'network') return networkClient;
  if (profile.type === 'local') return localClient;
  return ftpClient;
}

module.exports = { forProfile };
