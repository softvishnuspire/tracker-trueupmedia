"use client";

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { isSameDay } from 'date-fns';
import { CalendarClock, Check, Clapperboard, Loader2, Pencil, X, XCircle } from 'lucide-react';
import { shootApi, Shoot, ContentItem, ShootHistoryEntry } from '@/lib/api';
import { formatIST, formatISTForm, convertISTToUTC, getISTDate } from '@/lib/utils';
import { useToast } from '@/components/ui/ToastProvider';

export const SHOOT_REEL_TYPES = ['Reel', 'YouTube'];

export const formatShootDate = (iso?: string | null) =>
    iso ? `${formatIST(iso, 'MMM d, yyyy')}, ${formatIST(iso, 'h:mm a')}` : '';

const errorMessage = (err: unknown, fallback: string) =>
    (err as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;

/**
 * Shoots for one client inside the visible calendar period.
 * `reloadKey` (pass the calendar items) makes shoots reload whenever the
 * calendar does, so an Undo on a reel's timeline also updates its shoot.
 */
export function useClientShoots(clientId: string, periodStart: Date, periodEnd: Date, reloadKey?: unknown) {
    const [shoots, setShoots] = useState<Shoot[]>([]);
    const startKey = periodStart.toISOString().slice(0, 10);
    const endKey = periodEnd.toISOString().slice(0, 10);

    const refresh = useCallback(async () => {
        if (!clientId) return;
        try {
            // Pad by a day each side so IST/UTC boundaries never drop a shoot.
            const start = new Date(`${startKey}T00:00:00+05:30`);
            start.setDate(start.getDate() - 1);
            const end = new Date(`${endKey}T23:59:59+05:30`);
            end.setDate(end.getDate() + 1);
            const res = await shootApi.list(clientId, start.toISOString(), end.toISOString());
            setShoots(res.data || []);
        } catch (err) {
            console.error('[Shoots] Failed to load shoots', err);
        }
    }, [clientId, startKey, endKey]);

    useEffect(() => { refresh(); }, [refresh, reloadKey]);

    return { shoots, refresh };
}

export const shootsOnDay = (shoots: Shoot[], day: Date) =>
    shoots.filter(s => isSameDay(getISTDate(s.shoot_datetime), day));

/* ───────────────────────── Calendar pieces ───────────────────────── */

export function ShootDayChip({ shoot, onClick }: { shoot: Shoot; onClick: (shoot: Shoot) => void }) {
    const done = shoot.status === 'DONE';
    return (
        <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onClick(shoot); }}
            title={shoot.comment || (done ? 'Shoot done' : 'Shoot scheduled')}
            style={{
                display: 'flex', alignItems: 'center', gap: '4px', width: '100%',
                padding: '3px 6px', marginBottom: '4px', borderRadius: '6px', cursor: 'pointer',
                fontSize: '10px', fontWeight: 800, textAlign: 'left',
                background: done ? 'rgba(16, 185, 129, 0.15)' : 'rgba(99, 102, 241, 0.15)',
                border: done ? '1px solid rgba(16, 185, 129, 0.6)' : '1px dashed rgba(129, 140, 248, 0.8)',
                color: done ? '#10b981' : '#818cf8'
            }}
        >
            {done ? <Check size={10} /> : <Clapperboard size={10} />}
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {done ? `Shoot done · ${shoot.reels.length}` : `Shoot · ${formatIST(shoot.shoot_datetime, 'h:mm a')}`}
            </span>
        </button>
    );
}

export function ShootSummary({ reels, shotReels, approvedNotShot, shoots, periodLabel }: {
    reels: number; shotReels: number; approvedNotShot: number; shoots: Shoot[]; periodLabel: string;
}) {
    const doneShoots = shoots.filter(s => s.status === 'DONE');
    const now = Date.now();
    const nextShoot = shoots
        .filter(s => s.status === 'SCHEDULED' && new Date(s.shoot_datetime).getTime() >= now - 12 * 3600 * 1000)
        .sort((a, b) => new Date(a.shoot_datetime).getTime() - new Date(b.shoot_datetime).getTime())[0];
    const pct = reels > 0 ? Math.round((shotReels / reels) * 100) : 0;

    const tile = (label: string, value: string, sub: string, dot: string) => (
        <div style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: '12px', padding: '10px 14px', minWidth: '120px' }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', fontWeight: 700, color: 'var(--text-secondary)', textTransform: 'uppercase' }}>
                <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: dot }} />{label}
            </span>
            <span style={{ display: 'block', fontSize: '18px', fontWeight: 900, color: 'var(--text-primary)', marginTop: '2px' }}>{value}</span>
            <span style={{ display: 'block', fontSize: '11px', color: 'var(--text-secondary)' }}>{sub}</span>
        </div>
    );

    return (
        <section aria-label="Shoots this period" style={{
            display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '20px',
            background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: '16px',
            padding: '16px 20px', margin: '0 0 16px'
        }}>
            <div style={{ flex: '1 1 260px', minWidth: 0 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '12px' }}>
                    <span style={{ fontSize: '11px', fontWeight: 800, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--text-secondary)' }}>
                        Shoots · {periodLabel}
                    </span>
                    <span style={{ fontSize: '13px', fontWeight: 800, color: '#10b981' }}>{pct}%</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px', margin: '4px 0 8px' }}>
                    <span style={{ fontSize: '28px', fontWeight: 900, color: 'var(--text-primary)' }}>{shotReels}</span>
                    <span style={{ fontSize: '14px', fontWeight: 700, color: 'var(--text-secondary)' }}>/ {reels} reels shot</span>
                </div>
                <div style={{ height: '8px', borderRadius: '999px', background: 'var(--bg-hover)', overflow: 'hidden' }}>
                    <div style={{ width: `${pct}%`, height: '100%', background: '#10b981', transition: 'width 0.3s' }} />
                </div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                {tile('Shoots done', String(doneShoots.length), `${doneShoots.reduce((n, s) => n + s.reels.length, 0)} reels completed`, '#10b981')}
                {tile('Next shoot', nextShoot ? formatIST(nextShoot.shoot_datetime, 'MMM d, yyyy').replace(/, \d{4}$/, '') : '—',
                    nextShoot ? formatIST(nextShoot.shoot_datetime, 'h:mm a') : 'None scheduled', '#818cf8')}
                {tile('Not shot yet', `${approvedNotShot} reels`, 'Approved, waiting', '#f59e0b')}
            </div>
        </section>
    );
}

/** Shown inside a reel's details modal, next to its timeline. */
export function ReelShootInfo({ item, shoots, onOpenShoot }: { item: ContentItem; shoots: Shoot[]; onOpenShoot: (shoot: Shoot) => void }) {
    if (!SHOOT_REEL_TYPES.includes(item.content_type)) return null;
    const linked = item.shoot && item.shoot.status !== 'CANCELLED' ? item.shoot : null;
    const upcoming = !linked && item.status === 'CONTENT APPROVED'
        ? shoots.filter(s => s.status === 'SCHEDULED').sort((a, b) => new Date(a.shoot_datetime).getTime() - new Date(b.shoot_datetime).getTime())[0]
        : null;
    if (!linked && !upcoming) return null;

    const target = linked ? shoots.find(s => s.id === linked.id) : upcoming;
    const done = linked?.status === 'DONE';
    return (
        <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px',
            padding: '12px 16px', borderRadius: '12px', marginBottom: '24px',
            background: done ? 'rgba(16, 185, 129, 0.08)' : 'rgba(99, 102, 241, 0.08)',
            border: `1px solid ${done ? 'rgba(16, 185, 129, 0.3)' : 'rgba(99, 102, 241, 0.3)'}`
        }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                <Clapperboard size={18} color={done ? '#10b981' : '#818cf8'} />
                <div style={{ minWidth: 0 }}>
                    <p style={{ fontSize: '11px', fontWeight: 800, textTransform: 'uppercase', color: done ? '#10b981' : '#818cf8' }}>
                        {done ? 'Shot in shoot' : linked ? 'Shoot' : 'Next shoot for this client'}
                    </p>
                    <p style={{ fontSize: '14px', fontWeight: 700, color: 'var(--text-primary)' }}>
                        {formatShootDate(linked?.shoot_datetime || upcoming?.shoot_datetime)}
                    </p>
                    {(linked?.comment || upcoming?.comment) && (
                        <p style={{ fontSize: '12px', color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {linked?.comment || upcoming?.comment}
                        </p>
                    )}
                </div>
            </div>
            {target && (
                <button type="button" className="btn-secondary" style={{ padding: '6px 12px', fontSize: '12px', whiteSpace: 'nowrap' }} onClick={() => onOpenShoot(target)}>
                    View shoot
                </button>
            )}
        </div>
    );
}

/* ───────────────────────── Modals ───────────────────────── */

export type ShootModalState =
    | { mode: 'schedule'; date?: Date }
    | { mode: 'details'; shoot: Shoot }
    | null;

type InnerMode = 'view' | 'move' | 'editComment' | 'markDone';

const labelStyle: React.CSSProperties = { fontSize: '11px', fontWeight: 800, letterSpacing: '0.05em', textTransform: 'uppercase', color: 'var(--text-secondary)' };

const historyText = (h: ShootHistoryEntry) => {
    switch (h.type) {
        case 'SCHEDULED': return `Shoot scheduled for ${formatShootDate(h.to)}`;
        case 'MOVED': return `Moved ${formatShootDate(h.from)} → ${formatShootDate(h.to)}`;
        case 'EDITED': return 'Comment updated';
        case 'DONE': return `Shoot done · ${h.count ?? h.added?.length ?? 0} reels completed`;
        case 'REELS_UPDATED': {
            const parts = [];
            if (h.added?.length) parts.push(`added ${h.added.join(', ')}`);
            if (h.removed?.length) parts.push(`removed ${h.removed.join(', ')}`);
            return `Completed reels updated${parts.length ? `: ${parts.join('; ')}` : ''}`;
        }
        case 'CANCELLED': return 'Shoot cancelled';
        default: return h.type;
    }
};

const historyColor: Record<string, string> = { SCHEDULED: '#818cf8', MOVED: '#f59e0b', EDITED: '#94a3b8', DONE: '#10b981', REELS_UPDATED: '#10b981', CANCELLED: '#ef4444' };

export function ShootModals({ clientId, clientName, state, calendarItems, onClose, onChanged }: {
    clientId: string;
    clientName?: string;
    state: ShootModalState;
    /** Items of the visible period (used to list approved reels to tick). */
    calendarItems: ContentItem[];
    onClose: () => void;
    /** Called after any change so the page can refetch shoots + calendar. */
    onChanged: (shoot?: Shoot | null) => void;
}) {
    const { success: toastSuccess, error: toastError } = useToast();
    const [inner, setInner] = useState<InnerMode>('view');
    const [shoot, setShoot] = useState<Shoot | null>(null);
    const [busy, setBusy] = useState(false);
    const [date, setDate] = useState('');
    const [time, setTime] = useState('10:00');
    const [text, setText] = useState('');
    const [selected, setSelected] = useState<string[]>([]);

    useEffect(() => {
        setInner('view');
        setBusy(false);
        if (state?.mode === 'schedule') {
            setShoot(null);
            setDate(formatISTForm(state.date || new Date(), 'yyyy-MM-dd'));
            setTime('10:00');
            setText('');
        } else if (state?.mode === 'details') {
            setShoot(state.shoot);
            // Pull the freshest copy (reels may have moved on since the list loaded).
            shootApi.get(state.shoot.id).then(r => setShoot(r.data)).catch(() => {});
        }
    }, [state]);

    const tickable = useMemo(() => {
        if (!shoot) return [];
        const inShoot = shoot.reels.map(r => ({ ...r, locked: r.status !== 'SHOOT DONE' }));
        const ids = new Set(inShoot.map(r => r.id));
        const approved = calendarItems
            .filter(i => SHOOT_REEL_TYPES.includes(i.content_type) && i.status === 'CONTENT APPROVED' && !ids.has(i.id) && !i.freelancer_name)
            .map(i => ({ id: i.id, title: i.title, content_type: i.content_type, scheduled_datetime: i.scheduled_datetime, status: i.status, locked: false }));
        return [...inShoot, ...approved].sort((a, b) => new Date(a.scheduled_datetime).getTime() - new Date(b.scheduled_datetime).getTime());
    }, [shoot, calendarItems]);

    if (!state) return null;

    const run = async (fn: () => Promise<Shoot | null | void>, ok: string, fail: string, after?: (s: Shoot | null) => void) => {
        setBusy(true);
        try {
            const result = (await fn()) || null;
            toastSuccess(ok);
            onChanged(result);
            if (after) after(result);
        } catch (err) {
            toastError(errorMessage(err, fail));
        } finally {
            setBusy(false);
        }
    };

    const close = () => { if (!busy) onClose(); };

    const header = (title: string, sub?: string, done?: boolean) => (
        <div className="modal-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <span style={{
                    width: '38px', height: '38px', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center',
                    background: done ? 'rgba(16, 185, 129, 0.15)' : 'rgba(99, 102, 241, 0.15)', color: done ? '#10b981' : '#818cf8'
                }}>
                    {done ? <Check size={18} /> : <Clapperboard size={18} />}
                </span>
                <div>
                    <h3 className="modal-title">{title}</h3>
                    {sub && <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: '2px' }}>{sub}</p>}
                </div>
            </div>
            <button type="button" onClick={close} className="modal-close" aria-label="Close" disabled={busy}><X size={20} /></button>
        </div>
    );

    const dateTimeFields = (dateLabel: string, timeLabel: string) => (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
            <div className="form-group">
                <label className="form-label" htmlFor="shoot-date">{dateLabel} *</label>
                <input id="shoot-date" type="date" className="form-input" required value={date} onChange={e => setDate(e.target.value)} />
            </div>
            <div className="form-group">
                <label className="form-label" htmlFor="shoot-time">{timeLabel} *</label>
                <input id="shoot-time" type="time" className="form-input" required value={time} onChange={e => setTime(e.target.value)} />
            </div>
        </div>
    );

    const footer = (primary: React.ReactNode, onBack?: () => void) => (
        <div className="modal-footer">
            <button type="button" className="btn-secondary" onClick={onBack || close} disabled={busy}>{onBack ? 'Back' : 'Cancel'}</button>
            {primary}
        </div>
    );

    const primaryBtn = (label: string, color?: string, disabled?: boolean) => (
        <button type="submit" className="btn-primary" disabled={busy || disabled}
            style={{ width: 'auto', padding: '10px 22px', display: 'flex', alignItems: 'center', gap: '8px', ...(color ? { background: color } : {}) }}>
            {busy && <Loader2 size={14} className="spinner-btn-icon" />}{label}
        </button>
    );

    let body: React.ReactNode = null;

    if (state.mode === 'schedule') {
        body = (
            <>
                {header('Schedule Shoot', clientName)}
                <form onSubmit={e => {
                    e.preventDefault();
                    run(async () => (await shootApi.create({ client_id: clientId, shoot_datetime: convertISTToUTC(date, time), comment: text })).data,
                        'Shoot scheduled.', 'Failed to schedule shoot.', () => onClose());
                }}>
                    {dateTimeFields('Shoot date', 'Time')}
                    <div className="form-group">
                        <label className="form-label" htmlFor="shoot-comment">Comment</label>
                        <textarea id="shoot-comment" className="form-input" rows={4} value={text} onChange={e => setText(e.target.value)}
                            placeholder="Location, what to bring, who's coming…" style={{ resize: 'vertical' }} />
                    </div>
                    <p style={{ fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                        You&apos;ll pick which reels were completed after the shoot is done.
                    </p>
                    {footer(primaryBtn('Schedule Shoot'))}
                </form>
            </>
        );
    } else if (shoot) {
        const done = shoot.status === 'DONE';
        const title = `Shoot · ${formatShootDate(shoot.shoot_datetime)}`;

        if (inner === 'move') {
            body = (
                <>
                    {header('Move Shoot', `Currently ${formatShootDate(shoot.shoot_datetime)}`)}
                    <form onSubmit={e => {
                        e.preventDefault();
                        run(async () => (await shootApi.move(shoot.id, convertISTToUTC(date, time), text)).data,
                            'Shoot moved.', 'Failed to move shoot.', s => { if (s) setShoot(s); setInner('view'); });
                    }}>
                        {dateTimeFields('New date', 'New time')}
                        <div className="form-group">
                            <label className="form-label" htmlFor="shoot-reason">Reason (optional)</label>
                            <input id="shoot-reason" className="form-input" value={text} onChange={e => setText(e.target.value)} placeholder="e.g. Client unavailable" />
                        </div>
                        {footer(primaryBtn('Move Shoot'), () => setInner('view'))}
                    </form>
                </>
            );
        } else if (inner === 'editComment') {
            body = (
                <>
                    {header('Edit Comment', title)}
                    <form onSubmit={e => {
                        e.preventDefault();
                        run(async () => (await shootApi.updateComment(shoot.id, text)).data,
                            'Comment updated.', 'Failed to update comment.', s => { if (s) setShoot(s); setInner('view'); });
                    }}>
                        <div className="form-group">
                            <label className="form-label" htmlFor="shoot-comment-edit">Comment</label>
                            <textarea id="shoot-comment-edit" className="form-input" rows={4} value={text} onChange={e => setText(e.target.value)} style={{ resize: 'vertical' }} />
                        </div>
                        {footer(primaryBtn('Save'), () => setInner('view'))}
                    </form>
                </>
            );
        } else if (inner === 'markDone') {
            const toggle = (id: string) => setSelected(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
            const newCount = selected.filter(id => !shoot.reels.some(r => r.id === id)).length;
            body = (
                <>
                    {header(done ? 'Edit Completed Reels' : 'Mark Shoot Done', title, true)}
                    <form onSubmit={e => {
                        e.preventDefault();
                        run(async () => (await shootApi.setReels(shoot.id, selected, text)).data,
                            done ? 'Completed reels updated.' : 'Shoot marked done.', 'Failed to save completed reels.',
                            s => { if (s) setShoot(s); setInner('view'); });
                    }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                            <span style={labelStyle}>Which reels were completed?</span>
                            <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>Approved reels in this period</span>
                        </div>
                        <div style={{ border: '1px solid var(--border)', borderRadius: '12px', maxHeight: '320px', overflowY: 'auto', marginBottom: '16px' }}>
                            {tickable.length === 0 && (
                                <p style={{ padding: '16px', fontSize: '13px', color: 'var(--text-secondary)' }}>
                                    No reels in CONTENT APPROVED for this period. Reels must be approved before they can be marked shot.
                                </p>
                            )}
                            {tickable.map((r, idx) => {
                                const checked = selected.includes(r.id);
                                return (
                                    <label key={r.id} style={{
                                        display: 'flex', alignItems: 'center', gap: '12px', padding: '10px 14px', minHeight: '48px',
                                        borderTop: idx ? '1px solid var(--border)' : 'none',
                                        background: checked ? 'rgba(16, 185, 129, 0.08)' : 'transparent',
                                        cursor: r.locked ? 'not-allowed' : 'pointer', opacity: r.locked ? 0.7 : 1
                                    }}>
                                        <input type="checkbox" checked={checked} disabled={r.locked || busy} onChange={() => toggle(r.id)}
                                            style={{ width: '18px', height: '18px', accentColor: '#10b981' }} />
                                        <span className={`type-badge ${r.content_type.toLowerCase()}`} style={{ fontSize: '10px' }}>{r.content_type}</span>
                                        <span style={{ flex: 1, minWidth: 0 }}>
                                            <span style={{ display: 'block', fontSize: '14px', fontWeight: 700, color: 'var(--text-primary)' }}>{r.title || r.content_type}</span>
                                            {r.locked && <span style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>Now {r.status} — undo on its timeline to remove</span>}
                                        </span>
                                        <span style={{ fontSize: '12px', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>Posts {formatIST(r.scheduled_datetime, 'MMM d, yyyy')}</span>
                                    </label>
                                );
                            })}
                        </div>
                        <div className="form-group">
                            <label className="form-label" htmlFor="shoot-done-comment">Comment (optional)</label>
                            <input id="shoot-done-comment" className="form-input" value={text} onChange={e => setText(e.target.value)} placeholder="Shown on each reel's SHOOT DONE step" />
                        </div>
                        <p style={{ fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                            {selected.length} selected{newCount ? ` · ${newCount} will move to SHOOT DONE and go to the reel editor` : ''}
                        </p>
                        {footer(primaryBtn(done ? 'Save' : 'Confirm Shoot Done', '#10b981', selected.length === 0), () => setInner('view'))}
                    </form>
                </>
            );
        } else {
            body = (
                <>
                    {header(title, done ? 'Done' : 'Scheduled', done)}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '18px', padding: '4px 0 8px' }}>
                        <div>
                            <span style={labelStyle}>Comment</span>
                            <p style={{ marginTop: '6px', padding: '10px 12px', borderRadius: '10px', background: 'var(--bg-elevated)', fontSize: '14px', color: 'var(--text-primary)', whiteSpace: 'pre-wrap' }}>
                                {shoot.comment || <span style={{ color: 'var(--text-secondary)' }}>No comment</span>}
                            </p>
                        </div>
                        {done && (
                            <div>
                                <span style={labelStyle}>Reels completed in this shoot ({shoot.reels.length})</span>
                                <div style={{ marginTop: '6px', border: '1px solid var(--border)', borderRadius: '12px', overflow: 'hidden' }}>
                                    {shoot.reels.map((r, idx) => (
                                        <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px', borderTop: idx ? '1px solid var(--border)' : 'none' }}>
                                            <span className={`type-badge ${r.content_type.toLowerCase()}`} style={{ fontSize: '10px' }}>{r.content_type}</span>
                                            <span style={{ flex: 1, fontSize: '14px', fontWeight: 700, color: 'var(--text-primary)' }}>{r.title || r.content_type}</span>
                                            <span style={{ fontSize: '11px', fontWeight: 800, color: r.status === 'SHOOT DONE' ? '#10b981' : 'var(--text-secondary)' }}>{r.status}</span>
                                        </div>
                                    ))}
                                    {shoot.reels.length === 0 && <p style={{ padding: '12px 14px', fontSize: '13px', color: 'var(--text-secondary)' }}>No reels linked any more.</p>}
                                </div>
                                {shoot.done_comment && <p style={{ marginTop: '6px', fontSize: '12px', color: 'var(--text-secondary)' }}>“{shoot.done_comment}”</p>}
                            </div>
                        )}
                        <div>
                            <span style={labelStyle}>Activity</span>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '8px' }}>
                                {[...(shoot.history || [])].reverse().map((h, idx) => (
                                    <div key={idx} style={{ display: 'flex', gap: '10px' }}>
                                        <span style={{ width: '9px', height: '9px', borderRadius: '50%', marginTop: '5px', flexShrink: 0, background: historyColor[h.type] || '#94a3b8' }} />
                                        <div>
                                            <p style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)' }}>{historyText(h)}</p>
                                            <p style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                                                {h.note ? `“${h.note}” · ` : ''}by {h.by_name || 'Unknown'} · {formatShootDate(h.at)}
                                            </p>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    </div>
                    <div className="modal-footer" style={{ flexWrap: 'wrap', justifyContent: 'space-between' }}>
                        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                            {!done && (
                                <button type="button" className="btn-secondary" disabled={busy} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}
                                    onClick={() => {
                                        setDate(formatISTForm(shoot.shoot_datetime, 'yyyy-MM-dd'));
                                        setTime(formatISTForm(shoot.shoot_datetime, 'HH:mm'));
                                        setText('');
                                        setInner('move');
                                    }}>
                                    <CalendarClock size={14} /> Move Shoot
                                </button>
                            )}
                            <button type="button" className="btn-secondary" disabled={busy} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}
                                onClick={() => { setText(shoot.comment || ''); setInner('editComment'); }}>
                                <Pencil size={14} /> Edit Comment
                            </button>
                            {!done && (
                                <button type="button" className="btn-secondary" disabled={busy}
                                    style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#ef4444', borderColor: 'rgba(239, 68, 68, 0.4)' }}
                                    onClick={() => {
                                        if (!window.confirm('Cancel this shoot?')) return;
                                        run(async () => { await shootApi.cancel(shoot.id); return null; }, 'Shoot cancelled.', 'Failed to cancel shoot.', () => onClose());
                                    }}>
                                    <XCircle size={14} /> Cancel Shoot
                                </button>
                            )}
                        </div>
                        <button type="button" className="btn-primary" disabled={busy}
                            style={{ width: 'auto', padding: '10px 18px', background: '#10b981', display: 'flex', alignItems: 'center', gap: '6px' }}
                            onClick={() => { setSelected(shoot.reels.map(r => r.id)); setText(''); setInner('markDone'); }}>
                            <Check size={14} /> {done ? 'Edit Completed Reels' : 'Mark Shoot Done'}
                        </button>
                    </div>
                </>
            );
        }
    }

    return (
        <div className="modal-overlay" onClick={close}>
            <div className="modal-content" onClick={e => e.stopPropagation()} style={{ maxWidth: '620px', width: '100%' }} role="dialog" aria-modal="true">
                {body}
            </div>
        </div>
    );
}
