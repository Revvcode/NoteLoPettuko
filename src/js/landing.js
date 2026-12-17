/**
 * NoteLoPettuko — landing-page extras: the "Copy prompt" button of the
 * self-host section and the hero's paired laptop + phone clips.
 *
 * The two clips were recorded from one session and have the same length, so
 * they play as one: started together, restarted together on `ended`
 * (no loop attributes), nudged back in line only if they drift past 0.35 s (never
 * seeking otherwise), and both pause off-screen or in a hidden tab.
 *
 * They are a short, muted, silent product demo, so they play even when the OS
 * reports prefers-reduced-motion (Windows "Animation effects" off sets it for
 * many people who never chose it). The canvas app itself still honours it. The
 * corner toggle pauses the clips and the link dot in one click instead.
 */

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) { /* fall back below (permissions, insecure context) */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
  ta.remove();
  return ok;
}

function setupCopyPrompt() {
  const btn = document.getElementById('copy-agent-prompt');
  const code = document.getElementById('agent-prompt-text');
  const status = document.getElementById('agent-prompt-status');
  if (!btn || !code) return;
  const label = btn.textContent;
  let timer = 0;
  btn.addEventListener('click', async () => {
    const ok = await copyText(code.textContent.trim());
    btn.textContent = ok ? 'Copied!' : 'Press Ctrl+C';
    btn.classList.toggle('is-copied', ok);
    if (status) status.textContent = ok ? 'Prompt copied to clipboard' : 'Copy failed, select the prompt and copy it manually';
    if (!ok) {
      const range = document.createRange();
      range.selectNodeContents(code);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      btn.textContent = label;
      btn.classList.remove('is-copied');
    }, 1800);
  });
}

const DRIFT_MAX_S = 0.35;     // resync the phone only when it is further off than this
const SYNC_EVERY_MS = 1000;

function setupHeroDevices() {
  const lead = document.getElementById('hero-video-desktop');
  const follow = document.getElementById('hero-video-mobile');
  if (!lead || !follow) return;
  const videos = [lead, follow];
  const showcase = lead.closest('.hero-showcase') || lead.closest('.hero-devices');
  const toggle = document.getElementById('hero-demo-toggle');
  let onScreen = true;
  let userPaused = false;
  let syncTimer = 0;
  let restarting = false;
  let starting = false;

  // Autoplay policies only waive the gesture for muted inline video: set both
  // the attributes and the properties before any play() call.
  videos.forEach((v) => {
    v.muted = true;
    v.defaultMuted = true;
    v.setAttribute('muted', '');
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.loop = false;
  });

  const ready = () => videos.every((v) => v.readyState >= 2); // HAVE_CURRENT_DATA
  const wanted = () => !userPaused && onScreen && !document.hidden;

  // Never seeks while the clips agree: a seek only happens past DRIFT_MAX_S.
  const resync = () => {
    if (lead.paused || follow.paused || lead.seeking || follow.seeking) return;
    if (Math.abs(follow.currentTime - lead.currentTime) > DRIFT_MAX_S) follow.currentTime = lead.currentTime;
  };

  const stopSync = () => { clearInterval(syncTimer); syncTimer = 0; };
  const pauseAll = () => { stopSync(); videos.forEach((v) => v.pause()); };

  // If autoplay is refused (rare for muted clips; some data-saver modes), the
  // first interaction anywhere on the page starts them.
  let retryArmed = false;
  const armRetry = () => {
    if (retryArmed) return;
    retryArmed = true;
    const retry = () => {
      retryArmed = false;
      ['pointerdown', 'keydown', 'touchstart'].forEach((t) => document.removeEventListener(t, retry, true));
      playAll();
    };
    ['pointerdown', 'keydown', 'touchstart'].forEach((t) => document.addEventListener(t, retry, { capture: true, passive: true }));
  };

  // Start (or continue) both together, and only once both have data.
  const playAll = () => {
    if (!wanted()) return pauseAll();
    if (!ready()) {
      // 'loadeddata'/'canplay' call back in; nudge a stalled load so they fire.
      videos.forEach((v) => { if (v.readyState === 0 && v.networkState === 3) v.load(); }); // NETWORK_NO_SOURCE
      return;
    }
    if (starting || videos.every((v) => !v.paused)) return;
    starting = true;
    Promise.all(videos.map((v) => {
      v.muted = true;
      const p = v.play();
      return p && typeof p.then === 'function' ? p : Promise.resolve();
    })).then(() => {
      starting = false;
      if (!wanted()) return pauseAll(); // paused/scrolled away while play() was pending
      if (!syncTimer) syncTimer = setInterval(resync, SYNC_EVERY_MS);
    }).catch((err) => {
      starting = false;
      pauseAll();
      // AbortError = a pause()/load() interrupted play(); if we still want
      // playback (e.g. pause then play in quick succession), try again.
      if (err?.name === 'AbortError') { if (wanted()) setTimeout(playAll, 0); } else armRetry();
    });
  };

  // The clips have no loop attribute (two independent loops would drift apart):
  // whichever ends first, both restart from 0 together.
  const restart = () => {
    if (restarting) return;
    restarting = true;
    stopSync();
    videos.forEach((v) => { v.pause(); v.currentTime = 0; });
    const go = () => { restarting = false; playAll(); };
    if (ready()) go(); else lead.addEventListener('canplay', go, { once: true });
  };
  videos.forEach((v) => {
    v.addEventListener('loadeddata', playAll);
    v.addEventListener('canplay', playAll);
    v.addEventListener('ended', restart);
  });

  const render = () => {
    showcase?.classList.toggle('is-paused', userPaused);
    if (!toggle) return;
    toggle.setAttribute('aria-pressed', String(userPaused));
    const label = userPaused ? 'Play demo animation' : 'Pause demo animation';
    toggle.setAttribute('aria-label', label);
    toggle.title = userPaused ? 'Play demo' : 'Pause demo';
  };
  toggle?.addEventListener('click', () => {
    userPaused = !userPaused;
    render();
    if (userPaused) pauseAll(); else playAll();
  });
  render();

  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      onScreen = entries.some((e) => e.isIntersecting);
      if (onScreen) playAll(); else pauseAll();
    }, { threshold: 0.15 }).observe(showcase || lead);
  }
  document.addEventListener('visibilitychange', () => (document.hidden ? pauseAll() : playAll()));
  playAll();
}

setupCopyPrompt();
setupHeroDevices();
