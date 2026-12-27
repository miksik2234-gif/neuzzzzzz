import { ipcRenderer } from 'electron';

// Runs inside the game webview before the page scripts.
// Listens for keydown events and forwards them to the embedder renderer
// via ipcRenderer.sendToHost, which fires an 'ipc-message' event on the
// <webview> element in the parent renderer.
document.addEventListener('keydown', (e) => {
  ipcRenderer.sendToHost('keydown', e.key);
}, true);

let hoverReported = false;
const reportSessionHover = () => {
  if (hoverReported) return;
  hoverReported = true;
  ipcRenderer.sendToHost('sessionhover');
};

document.addEventListener('mousemove', reportSessionHover, true);
document.addEventListener('mouseleave', () => {
  hoverReported = false;
}, true);
window.addEventListener('blur', () => {
  hoverReported = false;
});

const mouseBindButtonMap: Record<number, string> = {
  1: 'middle',
  3: 'mouse4',
  4: 'mouse5'
};

function suppressMouseBindDefault(event: MouseEvent): void {
  if (!mouseBindButtonMap[event.button]) return;
  event.preventDefault();
  event.stopPropagation();
}

document.addEventListener('mousedown', (event) => {
  if (event.button === 0) {
    ipcRenderer.sendToHost('sessionfocus');
    ipcRenderer.sendToHost('sessionclick', {
      x: event.clientX,
      y: event.clientY,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight
    });
    return;
  }

  const key = mouseBindButtonMap[event.button];
  if (!key) return;

  suppressMouseBindDefault(event);
  ipcRenderer.sendToHost('mousebind', key);
}, true);

document.addEventListener('mouseup', suppressMouseBindDefault, true);
document.addEventListener('auxclick', suppressMouseBindDefault, true);

const captchaSelectors = [
  'iframe[src*="recaptcha" i]',
  'iframe[src*="hcaptcha" i]',
  'iframe[src*="challenges.cloudflare.com" i]',
  '.g-recaptcha',
  '.h-captcha',
  '[data-sitekey]',
  '[id*="captcha" i]',
  '[class*="captcha" i]'
];

const captchaTextMarkers = [
  'verify you are human',
  'verify that you are human',
  "i'm not a robot",
  'complete the security check',
  'please complete the captcha'
];

let captchaReported = false;
let captchaCheckTimer: ReturnType<typeof setTimeout> | null = null;

function isVisibleCaptchaElement(element: Element): boolean {
  if (!(element instanceof HTMLElement) || !element.isConnected) return false;
  const style = window.getComputedStyle(element);
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
  const rect = element.getBoundingClientRect();
  return rect.width >= 20 && rect.height >= 20;
}

function hasVisibleCaptcha(): boolean {
  const selectorMatch = document.querySelectorAll(captchaSelectors.join(','));
  if (Array.from(selectorMatch).some(isVisibleCaptchaElement)) return true;

  const visibleText = document.body?.innerText?.toLowerCase() ?? '';
  return captchaTextMarkers.some(marker => visibleText.includes(marker));
}

function checkForCaptcha(): void {
  captchaCheckTimer = null;
  const detected = hasVisibleCaptcha();
  if (detected && !captchaReported) {
    captchaReported = true;
    ipcRenderer.sendToHost('captcha-detected');
  } else if (!detected) {
    captchaReported = false;
  }
}

function scheduleCaptchaCheck(): void {
  if (captchaCheckTimer !== null) return;
  captchaCheckTimer = setTimeout(checkForCaptcha, 250);
}

const captchaObserver = new MutationObserver(scheduleCaptchaCheck);

function startCaptchaDetection(): void {
  scheduleCaptchaCheck();
  if (!document.documentElement) return;
  captchaObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'id', 'src', 'style']
  });
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', startCaptchaDetection, {once: true});
} else {
  startCaptchaDetection();
}
