// Admin AI Resume page.
//
// Per client: which engine optimizes their resumes (Gemini runs server-side,
// Claude and Codex run as a CLI agent an operator starts), the optimization
// prompt, and the state of their queue. Same master/detail layout as
// AI Summaries.
//
// Talks ONLY to this portal's backend, which relays to the dashboard backend's
// ops-gated /ops/ai-resume routes so the ops key never reaches the browser:
//   GET /api/ai-resume/overview        list + totals
//   GET /api/ai-resume/config/:email   one client's config + recent jobs
//   PUT /api/ai-resume/config/:email   save { prompt } or { engine }

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { buildAgentInstructions, AI_RESUME_AGENT_ENGINES } from '../utils/aiResumeAgentInstructions.js';

const API_BASE = import.meta.env.VITE_BASE || 'https://clients-tracking-backend.onrender.com';
// Same default as AdminSummariesPage. Only used to fill the agent
// instructions; this page never calls the dashboard directly.
const DASHBOARD_BASE = (import.meta.env.VITE_DASHBOARD_BASE || 'http://localhost:8086').replace(/\/+$/, '');
const AUTH_HEADERS = () => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${localStorage.getItem('authToken') || ''}`,
});

const PROMPT_MAX = 6000;

const ENGINES = [
    { id: 'gemini', label: 'Gemini' },
    { id: 'claude', label: 'Claude' },
    { id: 'codex', label: 'Codex' },
];
const ENGINE_BADGE = {
    gemini: 'bg-sky-100 text-sky-800 border-sky-200',
    claude: 'bg-orange-100 text-orange-800 border-orange-200',
    codex: 'bg-emerald-100 text-emerald-800 border-emerald-200',
};
const ENGINE_ACTIVE = {
    gemini: 'bg-sky-600 text-white',
    claude: 'bg-orange-600 text-white',
    codex: 'bg-emerald-600 text-white',
};
const engineLabel = (id) => ENGINES.find((e) => e.id === id)?.label || id || 'Gemini';

const FILTER_LABELS = {
    all: 'All',
    gemini: 'Gemini',
    claude: 'Claude',
    codex: 'Codex',
    prompt: 'Custom prompt',
    queue: 'Has queue',
};

const JOB_STATUS_STYLE = {
    pending: 'bg-slate-100 text-slate-700',
    processing: 'bg-blue-100 text-blue-800',
    completed: 'bg-emerald-100 text-emerald-800',
    failed: 'bg-red-100 text-red-800',
};

const ERROR_TEXT = {
    dashboard_unreachable: 'The dashboard backend did not answer. Try again in a moment.',
    dashboard_rejected_ops_key: 'The dashboard refused this portal. OPS_SECRET_KEY must match on both services.',
    dashboard_bad_response: 'The dashboard sent back something unexpected. Try again.',
};

/** One readable message out of whatever error body came back. */
function errorMessage(status, body) {
    const code = body?.error;
    if (code && ERROR_TEXT[code]) return ERROR_TEXT[code];
    if (status === 401) return 'Your session expired. Log in again.';
    if (status === 403) return 'Admins only.';
    return body?.message || (typeof code === 'string' && code) || `Request failed (HTTP ${status})`;
}

async function api(path, init = {}) {
    let resp;
    try {
        resp = await fetch(`${API_BASE}${path}`, { ...init, headers: AUTH_HEADERS() });
    } catch (e) {
        throw new Error(`Could not reach the portal backend (${e.message || 'network error'})`);
    }
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok || body.success === false) {
        const err = new Error(errorMessage(resp.status, body));
        err.status = resp.status;
        throw err;
    }
    return body;
}

function formatTime(value) {
    if (!value) return '';
    const d = new Date(value);
    // "11 Dec, 3:32 pm": short enough for the jobs table to fit the card.
    return Number.isNaN(d.getTime())
        ? ''
        : d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

function isAdmin() {
    try {
        return JSON.parse(localStorage.getItem('user') || '{}')?.role === 'admin';
    } catch {
        return false;
    }
}

export default function AiResumePage() {
    const admin = isAdmin();
    const [overview, setOverview] = useState(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [search, setSearch] = useState('');
    const [filter, setFilter] = useState('all');
    const [selectedEmail, setSelectedEmail] = useState('');

    const loadOverview = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            setOverview(await api('/api/ai-resume/overview'));
        } catch (e) {
            setError(e.message);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (admin) loadOverview();
    }, [admin, loadOverview]);

    const rows = useMemo(() => overview?.rows || [], [overview]);
    const totals = overview?.totals || { clients: 0, gemini: 0, claude: 0, codex: 0, pending: 0 };

    const filtered = useMemo(() => {
        const q = search.trim().toLowerCase();
        const out = rows.filter((r) => {
            if (q && !`${r.name || ''} ${r.email}`.toLowerCase().includes(q)) return false;
            const queued = (r.queue?.pending || 0) + (r.queue?.processing || 0);
            switch (filter) {
                case 'gemini':
                case 'claude':
                case 'codex':
                    return (r.engine || 'gemini') === filter;
                case 'prompt':
                    return !!r.hasPrompt;
                case 'queue':
                    return queued > 0;
                default:
                    return true;
            }
        });
        // Live clients first, then the busiest queues, then by name.
        return out.sort((a, b) =>
            Number(!!b.live) - Number(!!a.live)
            || ((b.queue?.pending || 0) + (b.queue?.processing || 0)) - ((a.queue?.pending || 0) + (a.queue?.processing || 0))
            || String(a.name || a.email).localeCompare(String(b.name || b.email)));
    }, [rows, search, filter]);

    const selected = useMemo(() => rows.find((r) => r.email === selectedEmail) || null, [rows, selectedEmail]);

    // A save in the detail pane updates the matching row so the list, badges
    // and totals agree without a refetch of every client.
    const patchRow = useCallback((email, config) => {
        setOverview((prev) => {
            if (!prev) return prev;
            const nextRows = prev.rows.map((r) => {
                if (r.email !== email) return r;
                const prompt = typeof config.prompt === 'string' ? config.prompt : null;
                return {
                    ...r,
                    engine: config.engine || r.engine,
                    hasPrompt: prompt === null ? r.hasPrompt : prompt.trim().length > 0,
                    promptChars: prompt === null ? r.promptChars : prompt.length,
                    updatedAt: config.updatedAt || r.updatedAt,
                    updatedBy: config.updatedBy || r.updatedBy,
                };
            });
            const count = (id) => nextRows.filter((r) => (r.engine || 'gemini') === id).length;
            return {
                ...prev,
                rows: nextRows,
                totals: { ...prev.totals, gemini: count('gemini'), claude: count('claude'), codex: count('codex') },
            };
        });
    }, []);

    if (!admin) {
        return (
            <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
                <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-10 text-center max-w-md">
                    <h1 className="text-xl font-bold text-slate-900 mb-2">Admins only</h1>
                    <p className="text-sm text-slate-500">The AI Resume settings are limited to admin accounts.</p>
                </div>
            </div>
        );
    }

    return (
        <div className="min-h-screen bg-slate-50">
            {/* HEADER */}
            <div className="bg-white border-b border-slate-200">
                <div className="max-w-7xl mx-auto px-6 py-5">
                    <div className="flex items-start justify-between gap-4">
                        <div>
                            <h1 className="text-2xl font-bold text-slate-900">AI Resume</h1>
                            <p className="text-sm text-slate-500 mt-1">
                                Choose the engine that tailors each client's resume per job, and the prompt it follows.
                            </p>
                        </div>
                        <button
                            type="button"
                            onClick={loadOverview}
                            disabled={loading}
                            className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            {loading ? 'Refreshing…' : 'Refresh'}
                        </button>
                    </div>

                    <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mt-5">
                        <StatTile label="Clients" value={totals.clients} />
                        <StatTile label="Gemini" value={totals.gemini} accent="sky" />
                        <StatTile label="Claude" value={totals.claude} accent="orange" />
                        <StatTile label="Codex" value={totals.codex} accent="emerald" />
                        <StatTile label="Pending jobs" value={totals.pending} sub="across all clients" accent="amber" />
                    </div>
                </div>
            </div>

            {/* BODY */}
            <div className="max-w-7xl mx-auto px-6 py-6">
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                    <aside className="lg:col-span-4 lg:sticky lg:top-6 lg:self-start lg:max-h-[calc(100vh-3rem)] flex flex-col bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
                        <div className="p-4 border-b border-slate-200 bg-slate-50">
                            <label className="relative block">
                                <span className="sr-only">Search clients</span>
                                <input
                                    type="search"
                                    value={search}
                                    onChange={(e) => setSearch(e.target.value)}
                                    placeholder="Search name or email…"
                                    className="w-full pl-9 pr-3 py-2 border border-slate-300 rounded-lg bg-white text-sm focus:outline-none focus:ring-2 focus:ring-slate-400"
                                />
                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" aria-hidden="true">🔍</span>
                            </label>
                            <div className="flex gap-1.5 flex-wrap mt-3" role="group" aria-label="Filter clients">
                                {Object.keys(FILTER_LABELS).map((k) => (
                                    <button
                                        key={k}
                                        type="button"
                                        onClick={() => setFilter(k)}
                                        aria-pressed={filter === k}
                                        className={`px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                                            filter === k ? 'bg-slate-900 text-white' : 'bg-slate-200 text-slate-700 hover:bg-slate-300'
                                        }`}
                                    >
                                        {FILTER_LABELS[k]}
                                    </button>
                                ))}
                            </div>
                        </div>

                        <div className="flex-1 overflow-y-auto">
                            {loading && !overview && (
                                <div className="p-6 text-center text-slate-500 text-sm">Loading clients…</div>
                            )}
                            {error && (
                                <div className="p-6 text-center">
                                    <div className="text-red-700 text-sm font-medium">Failed to load</div>
                                    <div className="text-xs text-red-600 mt-1">{error}</div>
                                </div>
                            )}
                            {overview && filtered.length === 0 && (
                                <div className="p-6 text-center text-slate-500 text-sm">No clients match.</div>
                            )}
                            {filtered.map((r) => (
                                <ClientRow
                                    key={r.email}
                                    row={r}
                                    selected={r.email === selectedEmail}
                                    onClick={() => setSelectedEmail(r.email)}
                                />
                            ))}
                        </div>

                        <div className="p-3 border-t border-slate-200 bg-slate-50 text-xs text-slate-500 text-center">
                            Showing {filtered.length} of {rows.length}
                        </div>
                    </aside>

                    <main className="lg:col-span-8">
                        {!selected ? (
                            <EmptyState rowCount={rows.length} />
                        ) : (
                            <ClientDetail key={selected.email} row={selected} onSaved={patchRow} />
                        )}
                    </main>
                </div>
            </div>
        </div>
    );
}

// -------------------------------------------------------------------------
// LEFT: list row
// -------------------------------------------------------------------------

function EngineBadge({ engine }) {
    const id = engine || 'gemini';
    return (
        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide border ${ENGINE_BADGE[id] || 'bg-slate-100 text-slate-700 border-slate-200'}`}>
            {engineLabel(id)}
        </span>
    );
}

function ClientRow({ row, selected, onClick }) {
    const initials = (row.name || row.email).split(' ').map((p) => p[0]).join('').slice(0, 2).toUpperCase();
    const pending = row.queue?.pending || 0;
    const processing = row.queue?.processing || 0;
    return (
        <button
            type="button"
            onClick={onClick}
            aria-current={selected ? 'true' : undefined}
            className={`w-full text-left px-4 py-3 border-b border-slate-100 transition-colors ${
                selected ? 'bg-blue-50 border-l-4 border-l-blue-500 -ml-1 pl-3' : 'hover:bg-slate-50'
            } ${row.live ? '' : 'opacity-60'}`}
        >
            <div className="flex items-start gap-3">
                <div className={`w-9 h-9 rounded-full flex items-center justify-center text-xs font-bold flex-shrink-0 ${
                    selected ? 'bg-blue-100 text-blue-900' : 'bg-slate-200 text-slate-700'
                }`}>
                    {initials}
                </div>
                <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900 text-sm truncate">{row.name || row.email}</span>
                        <span className="flex items-center gap-1 flex-shrink-0">
                            {row.hasPrompt && (
                                <span
                                    className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-violet-100 text-violet-800"
                                    title={`Custom prompt, ${row.promptChars || 0} chars`}
                                >
                                    PROMPT
                                </span>
                            )}
                            <EngineBadge engine={row.engine} />
                        </span>
                    </div>
                    <div className="text-xs text-slate-500 truncate">{row.email}</div>
                    <div className="mt-1.5 flex items-center gap-3 text-[11px] text-slate-600">
                        <span className={pending ? 'text-amber-700 font-semibold' : ''}>{pending} pending</span>
                        <span className={processing ? 'text-blue-700 font-semibold' : ''}>{processing} processing</span>
                        {!row.live && (
                            <span className="ml-auto px-1.5 py-0.5 rounded bg-slate-200 text-slate-600 text-[10px] font-semibold uppercase tracking-wide">
                                Not live
                            </span>
                        )}
                    </div>
                </div>
            </div>
        </button>
    );
}

// -------------------------------------------------------------------------
// RIGHT: client detail
// -------------------------------------------------------------------------

function ClientDetail({ row, onSaved }) {
    const email = row.email;
    const [config, setConfig] = useState(null);
    const [recentJobs, setRecentJobs] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [draft, setDraft] = useState('');
    const [savingPrompt, setSavingPrompt] = useState(false);
    const [savingEngine, setSavingEngine] = useState(false);
    const [reloadKey, setReloadKey] = useState(0);

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setError('');
        api(`/api/ai-resume/config/${encodeURIComponent(email)}`)
            .then((body) => {
                if (cancelled) return;
                setConfig(body.config || {});
                setRecentJobs(Array.isArray(body.recentJobs) ? body.recentJobs : []);
                setDraft(body.config?.prompt || '');
            })
            .catch((e) => { if (!cancelled) setError(e.message); })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [email, reloadKey]);

    const engine = config?.engine || row.engine || 'gemini';
    const savedPrompt = config?.prompt || '';
    const dirty = draft !== savedPrompt;
    const overLimit = draft.length > PROMPT_MAX;

    const save = async (input) => {
        const body = await api(`/api/ai-resume/config/${encodeURIComponent(email)}`, {
            method: 'PUT',
            body: JSON.stringify(input),
        });
        const next = { ...(config || {}), ...input, ...(body.config || {}) };
        setConfig(next);
        onSaved(email, next);
        return next;
    };

    const changeEngine = async (id) => {
        if (id === engine || savingEngine) return;
        setSavingEngine(true);
        try {
            await save({ engine: id });
            toast.success(`${row.name || email} now uses ${engineLabel(id)}`);
        } catch (e) {
            toast.error(e.message);
        } finally {
            setSavingEngine(false);
        }
    };

    const savePrompt = async () => {
        if (!dirty || overLimit || savingPrompt) return;
        setSavingPrompt(true);
        try {
            const next = await save({ prompt: draft });
            setDraft(next.prompt ?? draft);
            toast.success('Prompt saved');
        } catch (e) {
            toast.error(e.message);
        } finally {
            setSavingPrompt(false);
        }
    };

    const queue = row.queue || {};

    return (
        <div className="space-y-5">
            {/* Header */}
            <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-5">
                <div className="flex items-start justify-between gap-4 flex-wrap">
                    <div className="min-w-0">
                        <h2 className="text-xl font-bold text-slate-900 truncate flex items-center gap-2">
                            {row.name || email}
                            {!row.live && (
                                <span className="px-2 py-0.5 rounded bg-slate-200 text-slate-600 text-[10px] font-semibold uppercase tracking-wide">
                                    Not live
                                </span>
                            )}
                        </h2>
                        <div className="text-sm text-slate-500 truncate">{email}</div>
                        {config?.updatedAt && (
                            <div className="text-[11px] text-slate-500 mt-1 font-mono">
                                Last changed {formatTime(config.updatedAt)}{config.updatedBy ? ` by ${config.updatedBy}` : ''}
                            </div>
                        )}
                    </div>
                    <div>
                        <div className="text-[10px] uppercase tracking-wider text-slate-500 font-medium mb-1" id="ai-resume-engine-label">Engine</div>
                        <div className="inline-flex rounded-lg border border-slate-300 bg-slate-100 p-0.5" role="group" aria-labelledby="ai-resume-engine-label">
                            {ENGINES.map((e) => (
                                <button
                                    key={e.id}
                                    type="button"
                                    onClick={() => changeEngine(e.id)}
                                    disabled={savingEngine || loading || !!error}
                                    aria-pressed={engine === e.id}
                                    className={`px-4 py-1.5 rounded-md text-sm font-semibold transition-colors disabled:cursor-not-allowed ${
                                        engine === e.id ? ENGINE_ACTIVE[e.id] : 'text-slate-700 hover:bg-white disabled:opacity-50'
                                    }`}
                                >
                                    {e.label}
                                </button>
                            ))}
                        </div>
                    </div>
                </div>
            </div>

            {error && (
                <div className="bg-red-50 border border-red-200 rounded-2xl p-4 flex items-center justify-between gap-3">
                    <div className="text-sm text-red-700">{error}</div>
                    <button
                        type="button"
                        onClick={() => setReloadKey((k) => k + 1)}
                        className="px-3 py-1.5 bg-white border border-red-200 text-red-700 rounded-lg text-sm font-medium hover:bg-red-100"
                    >
                        Retry
                    </button>
                </div>
            )}

            {/* Queue */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <StatTile label="Pending" value={queue.pending || 0} accent="amber" />
                <StatTile label="Processing" value={queue.processing || 0} accent="blue" />
                <StatTile label="Completed today" value={queue.completedToday || 0} accent="emerald" />
                <StatTile label="Failed" value={queue.failed || 0} accent="rose" />
            </div>

            {/* Prompt editor */}
            <div className="bg-gradient-to-br from-violet-50 to-fuchsia-50 rounded-2xl shadow-sm border-2 border-violet-300 overflow-hidden">
                <div className="px-5 py-3 border-b border-violet-200 bg-violet-100/60">
                    <h3 className="font-bold text-violet-900 flex items-center gap-2">
                        Optimization prompt
                        {savedPrompt ? (
                            <span className="text-[10px] uppercase tracking-wide font-bold px-2 py-0.5 rounded-full bg-violet-200 text-violet-900">
                                {savedPrompt.length} chars · active
                            </span>
                        ) : (
                            <span className="text-[10px] uppercase tracking-wide font-bold px-2 py-0.5 rounded-full bg-slate-200 text-slate-600">
                                empty
                            </span>
                        )}
                    </h3>
                    <p className="text-xs text-violet-800 mt-1 leading-relaxed">
                        Client-specific guidance the engine follows on top of the standard resume rules,
                        e.g. which experience to lead with, keywords to favour, or tone.
                    </p>
                </div>
                <div className="p-4">
                    <label htmlFor="ai-resume-prompt" className="sr-only">Optimization prompt</label>
                    <textarea
                        id="ai-resume-prompt"
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        rows={8}
                        disabled={loading || !!error}
                        placeholder={'Examples:\n• Lead with the payments platform work; it matches most fintech roles.\n• Keep the summary to two lines.\n• Prefer "built" and "shipped" over "responsible for".'}
                        className="w-full p-3 border border-violet-300 rounded-lg bg-white text-sm font-mono text-slate-800 leading-relaxed focus:outline-none focus:ring-2 focus:ring-violet-400 focus:border-violet-500 disabled:bg-slate-50"
                    />
                    <div className="flex justify-between items-center mt-3 gap-3 flex-wrap">
                        <span className={`text-xs ${overLimit ? 'text-red-700 font-semibold' : 'text-violet-700'}`}>
                            {draft.length} / {PROMPT_MAX} chars
                            {overLimit && <span className="ml-2">· {draft.length - PROMPT_MAX} over the limit</span>}
                            {dirty && <span className="ml-2 text-amber-700 font-semibold">· unsaved changes</span>}
                        </span>
                        <div className="flex gap-2">
                            {dirty && (
                                <button
                                    type="button"
                                    onClick={() => setDraft(savedPrompt)}
                                    className="px-3 py-1.5 bg-slate-200 text-slate-700 rounded-lg text-sm font-medium hover:bg-slate-300"
                                >
                                    Revert
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={savePrompt}
                                disabled={savingPrompt || !dirty || overLimit}
                                className="px-4 py-1.5 bg-violet-600 text-white rounded-lg text-sm font-semibold hover:bg-violet-700 disabled:opacity-50 disabled:cursor-not-allowed shadow-sm"
                            >
                                {savingPrompt ? 'Saving…' : 'Save prompt'}
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            {AI_RESUME_AGENT_ENGINES.includes(engine) && (
                <AgentInstructionsCard email={email} engine={engine} />
            )}

            {/* Recent jobs */}
            <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
                <div className="px-5 py-3 border-b border-slate-200 bg-slate-50">
                    <h3 className="font-bold text-slate-900">Recent optimized jobs</h3>
                </div>
                {loading ? (
                    <div className="p-6 text-center text-sm text-slate-500">Loading…</div>
                ) : recentJobs.length === 0 ? (
                    <div className="p-6 text-center text-sm text-slate-500">No optimized jobs yet.</div>
                ) : (
                    <div className="overflow-x-auto">
                        <table className="w-full text-sm">
                            <thead className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                                <tr>
                                    <th scope="col" className="text-left px-4 py-2 font-medium">Job</th>
                                    <th scope="col" className="text-left px-4 py-2 font-medium">Company</th>
                                    <th scope="col" className="text-left px-4 py-2 font-medium">Status</th>
                                    <th scope="col" className="text-left px-4 py-2 font-medium">Engine</th>
                                    <th scope="col" className="text-left px-4 py-2 font-medium">Completed</th>
                                    <th scope="col" className="text-left px-4 py-2 font-medium">Error</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                                {recentJobs.map((j) => (
                                    <tr key={j._id}>
                                        <td className="px-4 py-2 text-slate-900 max-w-[14rem] truncate" title={j.jobTitle}>{j.jobTitle || '-'}</td>
                                        <td className="px-4 py-2 text-slate-700 max-w-[10rem] truncate" title={j.companyName}>{j.companyName || '-'}</td>
                                        <td className="px-4 py-2">
                                            <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${JOB_STATUS_STYLE[j.status] || 'bg-slate-100 text-slate-700'}`}>
                                                {j.status || 'unknown'}
                                            </span>
                                        </td>
                                        <td className="px-4 py-2">{j.engine ? <EngineBadge engine={j.engine} /> : '-'}</td>
                                        <td className="px-4 py-2 text-slate-600 whitespace-nowrap">{formatTime(j.completedAt) || '-'}</td>
                                        <td className="px-4 py-2 text-red-700 max-w-[10rem] truncate" title={j.error || ''}>{j.error || ''}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
        </div>
    );
}

function AgentInstructionsCard({ email, engine }) {
    const text = useMemo(
        () => buildAgentInstructions({ email, engine, dashboardApiUrl: DASHBOARD_BASE }),
        [email, engine],
    );
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(text);
            toast.success('Agent instructions copied');
        } catch (e) {
            toast.error(`Could not copy: ${e.message || 'clipboard unavailable'}. Select the text and copy it by hand.`);
        }
    };
    return (
        <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
            <div className="px-5 py-3 border-b border-slate-200 bg-slate-50 flex items-start justify-between gap-3">
                <div>
                    <h3 className="font-bold text-slate-900">Run with {engineLabel(engine)}</h3>
                    <p className="text-xs text-slate-500 mt-1">
                        {engineLabel(engine)} jobs wait in the queue until an agent claims them.
                        Paste this into a {engineLabel(engine)} CLI session to work through this client's queue.
                    </p>
                </div>
                <button
                    type="button"
                    onClick={copy}
                    className="px-3 py-1.5 bg-slate-900 text-white rounded-lg text-sm font-medium hover:bg-slate-800 flex-shrink-0"
                >
                    Copy agent instructions
                </button>
            </div>
            <pre className="p-4 text-xs font-mono text-slate-800 bg-slate-50 whitespace-pre-wrap break-words max-h-96 overflow-y-auto">{text}</pre>
        </div>
    );
}

// -------------------------------------------------------------------------
// Empty state + stat tile
// -------------------------------------------------------------------------

function EmptyState({ rowCount }) {
    return (
        <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-12 text-center">
            <div className="text-6xl mb-4" aria-hidden="true">👈</div>
            <h2 className="text-xl font-bold text-slate-900 mb-2">Pick a client</h2>
            <p className="text-sm text-slate-500">
                {rowCount === 0
                    ? 'No clients found.'
                    : 'Select a client to set their engine and prompt, and to see their queue.'}
            </p>
        </div>
    );
}

function StatTile({ label, value, sub, accent = 'slate' }) {
    const accentMap = {
        slate: 'text-slate-900',
        emerald: 'text-emerald-700',
        amber: 'text-amber-700',
        orange: 'text-orange-700',
        blue: 'text-blue-700',
        rose: 'text-rose-700',
        sky: 'text-sky-700',
    };
    return (
        <div className="rounded-lg border border-slate-200 bg-white px-4 py-3">
            <div className="text-[10px] uppercase tracking-wider text-slate-500 font-medium">{label}</div>
            <div className={`text-2xl font-bold mt-1 ${accentMap[accent]}`}>{value ?? 0}</div>
            {sub && <div className="text-xs text-slate-500 mt-0.5">{sub}</div>}
        </div>
    );
}
