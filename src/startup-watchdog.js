// Démarrage : il arrive que la page du moteur s'ouvre avant que le moteur soit tout à fait
// prêt, et reste vide jusqu'à un F5. Tant que l'interface n'a jamais affiché sa zone de
// saisie dans cette fenêtre, on recharge la page nous-mêmes (3 essais au plus).
(() => {
  if (!/^http:\/\/127\.0\.0\.1:/.test(location.href)) return;
  const BOOTED = 'dh-booted';
  const TRIES = 'dh-boot-tries';
  if (sessionStorage.getItem(BOOTED)) return;
  const ready = () => document.querySelector('[data-composer-input], [data-chat-flow-kind]');
  const started = Date.now();
  const timer = setInterval(() => {
    if (ready()) {
      sessionStorage.setItem(BOOTED, '1');
      sessionStorage.removeItem(TRIES);
      clearInterval(timer);
      return;
    }
    if (Date.now() - started < 12000) return;
    clearInterval(timer);
    const tries = Number(sessionStorage.getItem(TRIES) || 0);
    if (tries >= 3) return;
    sessionStorage.setItem(TRIES, String(tries + 1));
    location.reload();
  }, 500);
})();
