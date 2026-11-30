/**
 * EduPlay — Application startup and presence heartbeat; load this script last.
 */

publishBattlePresence();
setInterval(() => publishBattlePresence(), 15000);
window.addEventListener('pagehide', () => {
  publishBattlePresence();
  const presence = readStorage('eduplay-battle-presence', {});
  delete presence[battleSessionId];
  localStorage.setItem('eduplay-battle-presence', JSON.stringify(presence));
});
render();
if (battleInviteCode && currentEmail) openBattleInviteLink();
