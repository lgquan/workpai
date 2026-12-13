(() => {
  if (window.screenVoiceNative) return;
  const cardSelector = '[data-slot="conversation.composer.bar"] [data-composer-card]';
  const contentSelector = '[data-conversation-content]';
  let activeSessionId = null;

  function updateVoiceState(card) {
    const composerSessionId = card.closest(contentSelector)?.dataset.conversationSession;
    card.toggleAttribute('data-workpai-voice-active', activeSessionId !== null && activeSessionId === composerSessionId);
  }

  function mount(card) {
    if (!card.isConnected) return;
    updateVoiceState(card);
    // DSH renders its primary action inside the composer; it has no action slot.
    const send = card.querySelector('button[aria-busy]:not([aria-haspopup]):has(> svg)');
    if (!send || send.nextElementSibling?.hasAttribute('data-workpai-voice-start')) return;

    card.querySelector('[data-workpai-voice-start]')?.remove();
    card.querySelector('[data-workpai-send]')?.removeAttribute('data-workpai-send');
    send.setAttribute('data-workpai-send', '');

    const start = document.createElement('button');
    start.type = 'button';
    // Reuse the native action's sizing and alignment across layouts.
    start.className = send.className;
    start.setAttribute('data-workpai-voice-start', '');
    start.setAttribute('aria-label', '发起语音通话');
    const wave = document.createElement('span');
    wave.className = 'workpai-voice-wave';
    wave.setAttribute('aria-hidden', 'true');
    for (let index = 0; index < 5; index++) wave.append(document.createElement('i'));
    start.append(wave);

    start.addEventListener('click', () => {
      start.dispatchEvent(new CustomEvent('workpai-voice-start', { bubbles: true }));
    });
    send.after(start);
    updateVoiceState(card);
  }

  const app = document.getElementById('root');
  if (!app) return;
  app.querySelectorAll(cardSelector).forEach(mount);
  const observer = new MutationObserver(records => {
    const cards = new Set();
    for (const { target, addedNodes, type } of records) {
      if (type === 'attributes') {
        target.querySelectorAll(cardSelector).forEach(card => cards.add(card));
        continue;
      }
      const card = target instanceof Element ? target.closest(cardSelector) : null;
      if (card) {
        cards.add(card);
        continue;
      }
      for (const node of addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches(cardSelector)) cards.add(node);
        node.querySelectorAll(cardSelector).forEach(card => cards.add(card));
      }
    }
    cards.forEach(mount);
  });
  observer.observe(app, { childList: true, subtree: true, attributeFilter: ['data-conversation-session'] });
  const unsubscribe = window.officialDesktop?.onVoiceSession(sessionId => {
    activeSessionId = sessionId;
    app.querySelectorAll(cardSelector).forEach(updateVoiceState);
  });
  window.addEventListener('pagehide', () => {
    observer.disconnect();
    unsubscribe?.();
  }, { once: true });
})();
