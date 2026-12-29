// WhatsApp mirror (admin only): log the company number in to WhatsApp Web, then
// every group's new messages are copied into Discord, one channel per group.
// This page shows the connection, the login QR or pairing code, and a per-group
// on/off switch. All data comes from /api/whatsapp/* (admin only on the server).

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { apiFetch, isAbortError } from '../utils/apiClient';
import {
  formatPairingCode,
  formatRelative,
  isValidPhone,
  normalizePhone,
  pollDelay,
  safeHttpsUrl,
  stateLabel,
  stateTone,
} from '../utils/whatsappMirror';

const GROUPS_REFRESH_MS = 30_000;
const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2';
const PRIMARY = `rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50 ${FOCUS}`;
const SECONDARY = `rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 ${FOCUS}`;
const CARD = 'rounded-xl border border-slate-200 bg-white p-5 shadow-sm';

/**
 * Runs `load(signal)` now and then again after the delay it resolves to.
 * Pauses while the tab is hidden and aborts on unmount. The returned function
 * refetches immediately, cancelling any request already in flight.
 * `load` must be stable (useCallback).
 */
function usePolling(load) {
  const runRef = useRef(() => {});

  useEffect(() => {
    let timer;
    let ctl;
    let stopped = false;
    const run = async () => {
      clearTimeout(timer);
      ctl?.abort();
      if (stopped || document.hidden) return;
      const current = new AbortController();
      ctl = current;
      const delay = await load(current.signal);
      if (!stopped && !current.signal.aborted) timer = setTimeout(run, delay);
    };
    runRef.current = run;
    // Hiding the tab aborts and clears the timer, showing it again refetches.
    document.addEventListener('visibilitychange', run);
    run();
    return () => {
      stopped = true;
      clearTimeout(timer);
      ctl?.abort();
      document.removeEventListener('visibilitychange', run);
    };
  }, [load]);

  return useCallback(() => runRef.current(), []);
}

function ErrorNote({ children }) {
  return <p role="alert" className="mt-3 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">{children}</p>;
}

function Stat({ label, value, alert }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3">
      <dt className="text-xs font-semibold text-slate-500">{label}</dt>
      <dd className={`mt-1 text-2xl font-bold tabular-nums ${alert && value > 0 ? 'text-red-600' : 'text-slate-900'}`}>{value ?? 0}</dd>
    </div>
  );
}

function PairingForm() {
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    if (!isValidPhone(phone)) {
      setError('Enter the number with its country code: 10 to 15 digits.');
      return;
    }
    setBusy(true);
    setError('');
    setCode('');
    try {
      const res = await apiFetch('/api/whatsapp/pairing-code', { method: 'POST', body: { phone: normalizePhone(phone) } });
      setCode(res.pairingCode || '');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="mt-4 rounded-lg border border-slate-200 px-4 py-3">
      <summary className={`cursor-pointer rounded text-sm font-semibold text-indigo-700 ${FOCUS}`}>Link with phone number instead</summary>
      <form onSubmit={submit} className="mt-3 flex flex-wrap items-end gap-2" noValidate>
        <div>
          <label htmlFor="wa-phone" className="mb-1 block text-xs font-semibold text-slate-600">Company number with country code</label>
          <input id="wa-phone" type="tel" inputMode="tel" autoComplete="off" value={phone} onChange={(e) => setPhone(e.target.value)}
            placeholder="91 98765 43210" className={`rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 ${FOCUS}`} />
        </div>
        <button type="submit" disabled={busy} className={PRIMARY}>{busy ? 'Getting code...' : 'Get pairing code'}</button>
      </form>
      {error ? <ErrorNote>{error}</ErrorNote> : null}
      {code ? <PairingCode code={code} /> : null}
    </details>
  );
}

function PairingCode({ code }) {
  return (
    <div role="status" className="mt-4">
      <p className="font-mono text-4xl font-bold tracking-widest text-slate-900">{formatPairingCode(code)}</p>
      <p className="mt-1 text-sm text-slate-600">Enter this on the phone: Linked devices, Link with phone number</p>
    </div>
  );
}

function QrLogin({ status }) {
  return (
    <div className="mt-5 border-t border-slate-100 pt-5">
      <div className="flex flex-col gap-5 sm:flex-row">
        {status.qrDataUrl ? (
          <img src={status.qrDataUrl} alt="WhatsApp login QR code" className="h-64 w-64 shrink-0 rounded-lg border border-slate-200 bg-white p-2" />
        ) : (
          <div className="flex h-64 w-64 shrink-0 items-center justify-center rounded-lg border border-dashed border-slate-300 text-sm text-slate-500">
            Waiting for the QR code...
          </div>
        )}
        <div className="text-sm text-slate-700">
          <p className="font-semibold">On the company phone:</p>
          <ol className="mt-2 list-decimal space-y-1 pl-5">
            <li>Open WhatsApp</li>
            <li>Go to Settings, then Linked devices</li>
            <li>Tap Link a device, then scan this code</li>
          </ol>
          <p className="mt-3 text-slate-500">The QR code refreshes by itself.</p>
        </div>
      </div>
      <PairingForm />
    </div>
  );
}

function LogoutControl({ busy, onLogout }) {
  const [confirming, setConfirming] = useState(false);
  const triggerRef = useRef(null);
  const restoreFocus = useRef(false);

  useEffect(() => {
    if (!confirming && restoreFocus.current) {
      restoreFocus.current = false;
      triggerRef.current?.focus();
    }
  }, [confirming]);

  if (!confirming) {
    return <button ref={triggerRef} type="button" onClick={() => setConfirming(true)} className={SECONDARY}>Log out</button>;
  }
  const cancel = () => {
    restoreFocus.current = true;
    setConfirming(false);
  };
  return (
    <div role="group" aria-label="Confirm log out" className="rounded-lg border border-red-200 bg-red-50 p-3">
      <p className="text-sm text-red-800">Log out? Mirroring stops until someone scans the QR code again.</p>
      <div className="mt-2 flex gap-2">
        <button type="button" disabled={busy} onClick={onLogout}
          className={`rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50 ${FOCUS}`}>
          {busy ? 'Logging out...' : 'Yes, log out'}
        </button>
        <button type="button" autoFocus disabled={busy} onClick={cancel} className={SECONDARY}>Cancel</button>
      </div>
    </div>
  );
}

function StatusCard() {
  const [status, setStatus] = useState(null);
  const [pollError, setPollError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const lastState = useRef(null);

  const apply = useCallback((next) => {
    lastState.current = next.state;
    setStatus(next);
  }, []);

  const load = useCallback(async (signal) => {
    try {
      const res = await apiFetch('/api/whatsapp/status', { signal });
      if (!signal.aborted) {
        apply(res);
        setPollError('');
      }
    } catch (e) {
      if (!isAbortError(e)) setPollError(e.message || 'Could not load the status');
    }
    return pollDelay(lastState.current);
  }, [apply]);

  const refresh = usePolling(load);

  const act = async (path) => {
    setBusy(true);
    setActionError('');
    try {
      const res = await apiFetch(path, { method: 'POST' });
      if (res.state) apply(res);
    } catch (e) {
      setActionError(e.message);
    } finally {
      setBusy(false);
      refresh();
    }
  };

  if (!status) {
    return (
      <section className={CARD} aria-label="Connection">
        {pollError ? (
          <>
            <ErrorNote>{pollError}</ErrorNote>
            <button type="button" onClick={refresh} className={`mt-3 ${SECONDARY}`}>Retry</button>
          </>
        ) : <p className="text-sm text-slate-500">Loading connection status...</p>}
      </section>
    );
  }

  const state = status.enabled === false ? 'disabled' : status.state;
  const tone = stateTone(state);
  const pairing = status.pairingCode && (state === 'qr' || state === 'connecting');

  return (
    <section className={CARD} aria-label="Connection">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p role="status" className={`inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-sm font-semibold ${tone.pill}`}>
          <span aria-hidden="true" className={`h-2 w-2 rounded-full ${tone.dot}`} />
          {stateLabel({ ...status, state })}
        </p>
        {state === 'logged_out' || state === 'error' ? (
          <button type="button" disabled={busy} onClick={() => act('/api/whatsapp/connect')} className={PRIMARY}>
            {busy ? 'Connecting...' : 'Connect WhatsApp'}
          </button>
        ) : null}
        {state === 'open' ? <LogoutControl busy={busy} onLogout={() => act('/api/whatsapp/logout')} /> : null}
      </div>

      {state === 'disabled' ? (
        <p className="mt-3 text-sm text-slate-600">
          Set <code className="rounded bg-slate-100 px-1">WHATSAPP_MIRROR_ENABLED=true</code> on the server and restart it to use the mirror.
        </p>
      ) : null}
      {state === 'conflict' ? (
        <p className="mt-3 text-sm text-slate-600">
          Another server holds the connection{status.lockHolder ? <>: <span className="font-mono">{status.lockHolder}</span></> : null}.
        </p>
      ) : null}
      {state === 'error' && status.lastError ? <p className="mt-3 text-sm text-red-700">{status.lastError}</p> : null}
      {actionError ? <ErrorNote>{actionError}</ErrorNote> : null}
      {pollError ? <ErrorNote>Status may be out of date: {pollError}</ErrorNote> : null}

      {state === 'qr' ? <QrLogin status={status} /> : null}
      {pairing ? <PairingCode code={status.pairingCode} /> : null}

      <dl className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Stat label="Groups mirrored" value={status.stats?.groups} />
        <Stat label="Messages mirrored today" value={status.stats?.mirroredToday} />
        <Stat label="Failed today" value={status.stats?.failedToday} alert />
      </dl>
    </section>
  );
}

const GroupRow = React.memo(function GroupRow({ group, saving, onToggle }) {
  const name = group.subject || group.jid;
  const url = safeHttpsUrl(group.discordChannelUrl);
  return (
    <tr className="align-top">
      <th scope="row" className="px-4 py-3 text-left font-semibold text-slate-800">
        <span className="break-words">{name}</span>
        {group.lastError ? <span className="mt-1 block break-words text-xs font-normal text-red-600">{group.lastError}</span> : null}
      </th>
      <td className="px-4 py-3 tabular-nums">{group.messages ?? 0}</td>
      <td className="px-4 py-3" title={group.lastMessageAt ? new Date(group.lastMessageAt).toLocaleString('en-IN') : undefined}>
        {formatRelative(group.lastMessageAt)}
      </td>
      <td className="px-4 py-3">
        {url ? (
          <a href={url} target="_blank" rel="noopener noreferrer" aria-label={`Open Discord channel for ${name}`}
            className={`rounded font-semibold text-indigo-700 hover:underline ${FOCUS}`}>
            Open channel
          </a>
        ) : <span className="text-slate-400">Channel not created yet</span>}
      </td>
      <td className="px-4 py-3">
        {/* aria-disabled rather than disabled, so keyboard focus stays on the switch while saving. */}
        <button type="button" role="switch" aria-checked={Boolean(group.enabled)} aria-label={`Mirror ${name}`} aria-disabled={saving}
          onClick={() => { if (!saving) onToggle(group); }}
          className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${group.enabled ? 'bg-indigo-600' : 'bg-slate-300'} ${saving ? 'opacity-60' : ''} ${FOCUS}`}>
          <span aria-hidden="true" className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${group.enabled ? 'translate-x-5' : 'translate-x-0.5'}`} />
        </button>
      </td>
    </tr>
  );
});

function GroupsCard() {
  const [groups, setGroups] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [toggleError, setToggleError] = useState('');
  const [saving, setSaving] = useState({});
  // jid -> value being saved, so a refetch cannot flip the switch back mid-save.
  const pending = useRef(new Map());

  const load = useCallback(async (signal) => {
    try {
      const res = await apiFetch('/api/whatsapp/groups', { signal });
      if (!signal.aborted) {
        setGroups((res.groups || []).map((g) => (pending.current.has(g.jid) ? { ...g, enabled: pending.current.get(g.jid) } : g)));
        setLoadError('');
      }
    } catch (e) {
      if (!isAbortError(e)) setLoadError(e.message || 'Could not load the groups');
    }
    return GROUPS_REFRESH_MS;
  }, []);

  const refresh = usePolling(load);

  const toggle = useCallback(async ({ jid, enabled, subject }) => {
    const next = !enabled;
    const patch = (values) => setGroups((list) => list?.map((g) => (g.jid === jid ? { ...g, ...values } : g)));
    pending.current.set(jid, next);
    setSaving((s) => ({ ...s, [jid]: true }));
    setToggleError('');
    patch({ enabled: next });
    try {
      const res = await apiFetch(`/api/whatsapp/groups/${encodeURIComponent(jid)}`, { method: 'PATCH', body: { enabled: next } });
      patch(res.group || {});
    } catch (e) {
      patch({ enabled });
      setToggleError(`Could not ${next ? 'resume' : 'pause'} ${subject || jid}: ${e.message}`);
    } finally {
      pending.current.delete(jid);
      setSaving((s) => ({ ...s, [jid]: false }));
      refresh();
    }
  }, [refresh]);

  return (
    <section className="mt-5" aria-labelledby="wa-groups-title">
      <h2 id="wa-groups-title" className="text-base font-bold text-slate-900">Groups</h2>
      {toggleError ? <ErrorNote>{toggleError}</ErrorNote> : null}
      {loadError ? (
        <div className="flex flex-wrap items-end gap-3">
          <ErrorNote>{loadError}</ErrorNote>
          <button type="button" onClick={refresh} className={SECONDARY}>Retry</button>
        </div>
      ) : null}
      <div className="mt-3 overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
        {groups === null ? (
          <p className="px-4 py-10 text-center text-sm text-slate-500">{loadError ? 'Groups could not be loaded.' : 'Loading groups...'}</p>
        ) : groups.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm font-semibold text-slate-700">No groups yet. Groups appear here after their first new message.</p>
        ) : (
          <table className="w-full min-w-[720px] border-collapse text-left text-sm text-slate-600">
            <caption className="sr-only">Mirrored WhatsApp groups</caption>
            <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
              <tr>
                {['Group', 'Messages', 'Last message', 'Discord', 'Mirroring'].map((h) => (
                  <th key={h} scope="col" className="px-4 py-2.5 font-semibold">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {groups.map((g) => <GroupRow key={g.jid} group={g} saving={Boolean(saving[g.jid])} onToggle={toggle} />)}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

function WhatsAppMirrorView() {
  return (
    <div className="mx-auto max-w-[1100px] px-4 py-6">
      <h1 className="text-xl font-bold text-slate-900">WhatsApp mirror</h1>
      <p className="mt-1 text-sm text-slate-500">New messages from every WhatsApp group are copied into Discord, one channel per group.</p>
      <p className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs text-amber-900">
        Use a dedicated company number. WhatsApp can ban numbers used with unofficial clients. This mirror only reads; it never sends.
      </p>
      <div className="mt-4"><StatusCard /></div>
      <GroupsCard />
    </div>
  );
}

export default function WhatsAppMirrorPage() {
  let role = '';
  try {
    role = JSON.parse(localStorage.getItem('user') || '{}').role;
  } catch (e) {
    console.warn('[WhatsAppMirror] could not read the saved user', e);
  }
  // The API enforces admin too; this just keeps other roles off an empty page.
  if (role !== 'admin') return <Navigate to="/" replace />;
  return <WhatsAppMirrorView />;
}
