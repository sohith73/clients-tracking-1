// Pure helpers for the WhatsApp mirror admin page (no React, no DOM).

const TONES = {
  green: { pill: 'bg-emerald-100 text-emerald-800', dot: 'bg-emerald-500' },
  amber: { pill: 'bg-amber-100 text-amber-800', dot: 'bg-amber-500' },
  blue: { pill: 'bg-sky-100 text-sky-800', dot: 'bg-sky-500' },
  red: { pill: 'bg-red-100 text-red-800', dot: 'bg-red-500' },
  slate: { pill: 'bg-slate-100 text-slate-700', dot: 'bg-slate-400' },
};

const STATE_TONE = {
  open: 'green',
  qr: 'amber',
  connecting: 'blue',
  conflict: 'red',
  error: 'red',
  logged_out: 'slate',
  disabled: 'slate',
};

export function stateTone(state) {
  return TONES[STATE_TONE[state] || 'slate'];
}

export function stateLabel(status) {
  const state = status?.state;
  if (state === 'open') {
    const name = status.me?.name || String(status.me?.id || '').split(/[:@]/)[0];
    return name ? `Connected as ${name}` : 'Connected';
  }
  const labels = {
    qr: 'Scan the QR code',
    connecting: 'Connecting...',
    logged_out: 'Not connected',
    conflict: 'Connected on another server',
    error: 'Connection error',
    disabled: 'Mirroring is turned off',
  };
  return labels[state] || 'Unknown state';
}

/** Poll fast only while a login is in progress. */
export function pollDelay(state) {
  return state === 'connecting' || state === 'qr' ? 2000 : 15000;
}

export function formatRelative(value, now = Date.now()) {
  if (!value) return 'Never';
  const then = new Date(value).getTime();
  if (Number.isNaN(then)) return 'Never';
  const seconds = Math.max(0, Math.floor((now - then) / 1000));
  if (seconds < 60) return 'Just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? '1 day ago' : `${days} days ago`;
}

/** Strips spaces, "+" and dashes. */
export function normalizePhone(input) {
  return String(input || '').replace(/[\s+-]/g, '');
}

/** Country code plus number: digits only, 10 to 15 of them. */
export function isValidPhone(input) {
  return /^\d{10,15}$/.test(normalizePhone(input));
}

/** "ABCD1234" and "ABCD-1234" both read as "ABCD-1234". */
export function formatPairingCode(code) {
  const raw = String(code || '').replace(/[\s-]/g, '');
  return raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
}

/** Only https links are rendered as links. */
export function safeHttpsUrl(url) {
  return typeof url === 'string' && url.startsWith('https://') ? url : null;
}
