/**
 * PulseHUD Floating Overlay Launcher
 * Uses the Chromium Document Picture-in-Picture API (`window.documentPictureInPicture`)
 * so the HUD genuinely floats always-on-top over games (borderless/windowed) and apps.
 * Falls back cleanly to a compact frameless popup window when PiP is unavailable.
 */

export function isDocumentPipSupported() {
  return typeof window !== 'undefined' && 'documentPictureInPicture' in window;
}

let activePipWindow = null;

export function getActivePipWindow() {
  return activePipWindow && !activePipWindow.closed ? activePipWindow : null;
}

export function closeActivePip() {
  if (activePipWindow && !activePipWindow.closed) {
    activePipWindow.close();
  }
  activePipWindow = null;
}

function getDimensionsForLayout(layout, scale = 1) {
  const base = {
    pill: { width: 340, height: 74 },
    bar: { width: 520, height: 78 },
    stack: { width: 245, height: 295 },
    card: { width: 325, height: 265 },
  }[layout] || { width: 325, height: 265 };
  return {
    width: Math.max(210, Math.round(base.width * scale)),
    height: Math.max(66, Math.round(base.height * scale)),
  };
}

export async function launchFloatingOverlay(overlayUrl, config = {}) {
  const scale = Number(config.scale) || 1;
  const dims = getDimensionsForLayout(config.layout || 'card', scale);
  const sep = overlayUrl.includes('?') ? '&' : '?';
  const pipUrl = `${overlayUrl}${sep}pip=1&solid=1`;

  // Use native Always-On-Top Document Picture-in-Picture when supported
  if (isDocumentPipSupported()) {
    try {
      closeActivePip();
      const pipWin = await window.documentPictureInPicture.requestWindow({
        width: dims.width,
        height: dims.height,
        disallowReturnToOpener: false,
      });
      activePipWindow = pipWin;

      pipWin.document.title = 'PulseHUD Overlay';
      const style = pipWin.document.createElement('style');
      style.textContent = `
        html, body {
          margin: 0;
          padding: 0;
          width: 100%;
          height: 100%;
          overflow: hidden;
          background: #080a0f;
        }
        iframe {
          width: 100%;
          height: 100%;
          border: 0;
          display: block;
          background: #080a0f;
        }
      `;
      pipWin.document.head.appendChild(style);

      const frame = pipWin.document.createElement('iframe');
      frame.src = pipUrl;
      frame.title = 'PulseHUD Always-On-Top Overlay';
      pipWin.document.body.appendChild(frame);

      pipWin.addEventListener('pagehide', () => {
        activePipWindow = null;
      });

      return { mode: 'pip', window: pipWin };
    } catch (err) {
      console.warn('Document PiP failed, falling back to popup:', err);
    }
  }

  // Graceful fallback: compact frameless popup window
  const left = Math.max(0, window.screen.availWidth - dims.width - 24);
  const top = 24;
  const features = `popup=yes,width=${dims.width},height=${dims.height},left=${left},top=${top},menubar=no,toolbar=no,location=no,status=no,resizable=yes`;
  const popup = window.open(overlayUrl, 'PulseHUDOverlay', features);
  if (!popup) {
    return { mode: 'blocked', window: null };
  }
  return { mode: 'popup', window: popup };
}

export function updateActivePipUrl(overlayUrl) {
  const win = getActivePipWindow();
  if (!win) return;
  const frame = win.document.querySelector('iframe');
  if (!frame) return;
  const sep = overlayUrl.includes('?') ? '&' : '?';
  const next = `${overlayUrl}${sep}pip=1&solid=1`;
  if (frame.src !== new URL(next, location.origin).href) {
    frame.src = next;
  }
}
