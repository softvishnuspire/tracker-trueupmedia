/**
 * Shoot scheduling for the Client Calendar.
 *
 * Interconnection with the reel timeline (content_items.status + status_logs):
 *  - Marking a shoot done moves each ticked reel CONTENT APPROVED -> SHOOT DONE,
 *    exactly like advancing it one step on its timeline: the status changes,
 *    a status_logs row is written (so the SHOOT DONE step of the reel's
 *    timeline shows who/when plus the shoot note), and the reel is
 *    auto-assigned to the client's reel editor (the same rule the TL/PH
 *    status routes apply when a Reel/YouTube reaches SHOOT DONE).
 *  - content_items.shoot_id links the reel to the shoot it was completed in.
 *  - Removing a reel from a done shoot reverts it to CONTENT APPROVED and
 *    deletes that SHOOT DONE log entry, the same way "Undo Last Step" does.
 *  - Moving a reel back before SHOOT DONE anywhere else (Undo, manager reset)
 *    clears shoot_id via the DB trigger in migrations/103_add_shoots.sql.
 */

const REEL_TYPES = ['Reel', 'YouTube'];
const SHOOT_SELECT = '*, reels:content_items(id, title, content_type, scheduled_datetime, status, is_deleted)';

function formatIST(iso) {
    try {
        return new Intl.DateTimeFormat('en-IN', {
            timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
            hour: 'numeric', minute: '2-digit', hour12: true
        }).format(new Date(iso));
    } catch {
        return iso;
    }
}

function isValidDate(value) {
    return typeof value === 'string' && !Number.isNaN(new Date(value).getTime());
}

function cleanText(value, max = 2000) {
    if (value === undefined || value === null) return null;
    const text = String(value).trim();
    return text ? text.slice(0, max) : null;
}

function shapeShoot(shoot) {
    if (!shoot) return shoot;
    const reels = (shoot.reels || []).filter(r => !r.is_deleted);
    reels.sort((a, b) => new Date(a.scheduled_datetime) - new Date(b.scheduled_datetime));
    return { ...shoot, reels };
}

function registerShootRoutes(app, { supabase, requireRoles, roles, invalidateContentCaches }) {
    const guard = requireRoles(roles);

    async function getActor(req) {
        const id = req.user?.id || null;
        let name = req.user?.email || 'Unknown';
        if (id) {
            const { data } = await supabase.from('users').select('name, role_identifier').eq('user_id', id).maybeSingle();
            if (data?.name) name = data.name;
        }
        return { id, name };
    }

    async function loadShoot(id) {
        const { data, error } = await supabase.from('shoots').select(SHOOT_SELECT).eq('id', id).maybeSingle();
        if (error) throw new Error(error.message);
        return shapeShoot(data);
    }

    function historyEntry(type, actor, extra = {}) {
        return { type, at: new Date().toISOString(), by: actor.id, by_name: actor.name, ...extra };
    }

    // List shoots for a client in a date range (cancelled ones are hidden).
    app.get('/api/shoots', guard, async (req, res) => {
        const { client_id, start, end } = req.query;
        if (!client_id) return res.status(400).json({ error: 'client_id is required' });
        try {
            let query = supabase.from('shoots').select(SHOOT_SELECT)
                .eq('client_id', client_id)
                .neq('status', 'CANCELLED')
                .order('shoot_datetime', { ascending: true });
            if (start && isValidDate(start)) query = query.gte('shoot_datetime', start);
            if (end && isValidDate(end)) query = query.lte('shoot_datetime', end);
            const { data, error } = await query;
            if (error) return res.status(500).json({ error: error.message });
            res.json((data || []).map(shapeShoot));
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/shoots/:id', guard, async (req, res) => {
        try {
            const shoot = await loadShoot(req.params.id);
            if (!shoot) return res.status(404).json({ error: 'Shoot not found' });
            res.json(shoot);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Schedule a shoot: just a date/time and a comment.
    app.post('/api/shoots', guard, async (req, res) => {
        const { client_id, shoot_datetime } = req.body || {};
        const comment = cleanText(req.body?.comment);
        if (!client_id) return res.status(400).json({ error: 'client_id is required' });
        if (!isValidDate(shoot_datetime)) return res.status(400).json({ error: 'A valid shoot date and time is required' });
        try {
            const { data: client } = await supabase.from('clients').select('id').eq('id', client_id).maybeSingle();
            if (!client) return res.status(404).json({ error: 'Client not found' });

            const actor = await getActor(req);
            const { data, error } = await supabase.from('shoots').insert([{
                client_id,
                shoot_datetime,
                comment,
                status: 'SCHEDULED',
                created_by: actor.id,
                history: [historyEntry('SCHEDULED', actor, { to: shoot_datetime })]
            }]).select(SHOOT_SELECT).single();
            if (error) return res.status(500).json({ error: error.message });
            res.status(201).json(shapeShoot(data));
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Edit the comment (scheduled or done shoots).
    app.patch('/api/shoots/:id', guard, async (req, res) => {
        const comment = cleanText(req.body?.comment);
        try {
            const shoot = await loadShoot(req.params.id);
            if (!shoot) return res.status(404).json({ error: 'Shoot not found' });
            if (shoot.status === 'CANCELLED') return res.status(400).json({ error: 'This shoot was cancelled' });

            const actor = await getActor(req);
            const history = [...(shoot.history || []), historyEntry('EDITED', actor, { note: comment })];
            const { error } = await supabase.from('shoots')
                .update({ comment, history, updated_at: new Date().toISOString() })
                .eq('id', shoot.id);
            if (error) return res.status(500).json({ error: error.message });
            res.json(await loadShoot(shoot.id));
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Move a scheduled shoot to another date/time.
    app.patch('/api/shoots/:id/move', guard, async (req, res) => {
        const { shoot_datetime } = req.body || {};
        const reason = cleanText(req.body?.reason, 500);
        if (!isValidDate(shoot_datetime)) return res.status(400).json({ error: 'A valid new date and time is required' });
        try {
            const shoot = await loadShoot(req.params.id);
            if (!shoot) return res.status(404).json({ error: 'Shoot not found' });
            if (shoot.status !== 'SCHEDULED') return res.status(400).json({ error: 'Only a scheduled shoot can be moved' });

            const actor = await getActor(req);
            const history = [...(shoot.history || []), historyEntry('MOVED', actor, { from: shoot.shoot_datetime, to: shoot_datetime, note: reason })];
            const { error } = await supabase.from('shoots')
                .update({ shoot_datetime, history, updated_at: new Date().toISOString() })
                .eq('id', shoot.id);
            if (error) return res.status(500).json({ error: error.message });
            res.json(await loadShoot(shoot.id));
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Cancel a scheduled shoot.
    app.post('/api/shoots/:id/cancel', guard, async (req, res) => {
        const reason = cleanText(req.body?.reason, 500);
        try {
            const shoot = await loadShoot(req.params.id);
            if (!shoot) return res.status(404).json({ error: 'Shoot not found' });
            if (shoot.status !== 'SCHEDULED') return res.status(400).json({ error: 'Only a scheduled shoot can be cancelled' });

            const actor = await getActor(req);
            const history = [...(shoot.history || []), historyEntry('CANCELLED', actor, { note: reason })];
            const { error } = await supabase.from('shoots')
                .update({ status: 'CANCELLED', history, updated_at: new Date().toISOString() })
                .eq('id', shoot.id);
            if (error) return res.status(500).json({ error: error.message });
            res.json({ message: 'Shoot cancelled' });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    /**
     * Mark a shoot done / edit its completed reels.
     * Body: { reel_ids: string[], comment?: string }
     * reel_ids is the full set of reels completed in this shoot. Newly ticked
     * reels move CONTENT APPROVED -> SHOOT DONE; unticked ones that were in the
     * shoot move back to CONTENT APPROVED.
     */
    app.put('/api/shoots/:id/reels', guard, async (req, res) => {
        const reelIds = Array.isArray(req.body?.reel_ids) ? [...new Set(req.body.reel_ids.map(String))] : null;
        const doneComment = cleanText(req.body?.comment, 1000);
        if (!reelIds) return res.status(400).json({ error: 'reel_ids must be a list' });
        if (reelIds.length === 0) return res.status(400).json({ error: 'Select at least one completed reel' });

        try {
            const shoot = await loadShoot(req.params.id);
            if (!shoot) return res.status(404).json({ error: 'Shoot not found' });
            if (shoot.status === 'CANCELLED') return res.status(400).json({ error: 'This shoot was cancelled' });

            const currentIds = new Set((shoot.reels || []).map(r => r.id));
            const toAdd = reelIds.filter(id => !currentIds.has(id));
            const toRemove = [...currentIds].filter(id => !reelIds.includes(id));

            // Validate reels being added.
            let addItems = [];
            if (toAdd.length) {
                const { data, error } = await supabase.from('content_items')
                    .select('id, title, content_type, status, client_id, is_deleted, scheduled_datetime, original_scheduled_datetime, assigned_to')
                    .in('id', toAdd);
                if (error) return res.status(500).json({ error: error.message });
                addItems = data || [];
                if (addItems.length !== toAdd.length) return res.status(400).json({ error: 'Some selected reels were not found' });
                const bad = addItems.find(i =>
                    i.is_deleted || i.client_id !== shoot.client_id || !REEL_TYPES.includes(i.content_type) || i.status !== 'CONTENT APPROVED'
                );
                if (bad) {
                    return res.status(400).json({
                        error: `"${bad.title || bad.content_type}" can't be marked shot: only this client's Reels/YouTube in CONTENT APPROVED can be selected (it is ${bad.status}).`
                    });
                }
            }

            // Validate reels being removed: they must still be at SHOOT DONE.
            const removeItems = (shoot.reels || []).filter(r => toRemove.includes(r.id));
            const advanced = removeItems.find(r => r.status !== 'SHOOT DONE');
            if (advanced) {
                return res.status(400).json({
                    error: `"${advanced.title || advanced.content_type}" has already moved on to ${advanced.status}, so it can't be removed from this shoot. Use Undo on its timeline instead.`
                });
            }

            const actor = await getActor(req);
            const now = new Date().toISOString();
            const shootLabel = formatIST(shoot.shoot_datetime);

            // Production employee for reels (same rule as TL/PH routes at SHOOT DONE).
            let reelEditorId = null;
            if (addItems.length) {
                const { data: client } = await supabase.from('clients')
                    .select('employee_id, reel_employee_id').eq('id', shoot.client_id).maybeSingle();
                reelEditorId = client?.reel_employee_id || client?.employee_id || null;
            }

            for (const item of addItems) {
                const payload = { status: 'SHOOT DONE', shoot_id: shoot.id, updated_at: now };
                if (reelEditorId) {
                    payload.assigned_to = reelEditorId;
                    payload.assigned_at = now;
                    payload.employee_task_status = 'PENDING';
                }
                const { data: updated, error: updErr } = await supabase.from('content_items')
                    .update(payload).eq('id', item.id).eq('status', 'CONTENT APPROVED').select();
                if (updErr) return res.status(500).json({ error: updErr.message });
                if (!updated || !updated.length) continue; // status changed meanwhile; skip

                const note = `Shoot done · ${shootLabel}${doneComment ? ` — ${doneComment}` : (shoot.comment ? ` — ${shoot.comment}` : '')}`;
                const { error: logErr } = await supabase.from('status_logs').insert([{
                    item_id: item.id, old_status: 'CONTENT APPROVED', new_status: 'SHOOT DONE', note, changed_by: actor.id
                }]);
                if (logErr) console.warn('[Shoots] Failed to log status:', logErr.message);
                await invalidateContentCaches(updated[0], item);
            }

            for (const item of removeItems) {
                const { data: full } = await supabase.from('content_items')
                    .select('id, client_id, scheduled_datetime, original_scheduled_datetime, assigned_to')
                    .eq('id', item.id).maybeSingle();
                const { data: updated, error: updErr } = await supabase.from('content_items')
                    .update({ status: 'CONTENT APPROVED', shoot_id: null, updated_at: now })
                    .eq('id', item.id).eq('status', 'SHOOT DONE').select();
                if (updErr) return res.status(500).json({ error: updErr.message });
                if (!updated || !updated.length) continue;

                // Like Undo: drop the SHOOT DONE step from the reel's timeline.
                await supabase.from('status_logs').delete()
                    .eq('item_id', item.id).eq('old_status', 'CONTENT APPROVED').eq('new_status', 'SHOOT DONE');
                await invalidateContentCaches(updated[0], full);
            }

            const wasDone = shoot.status === 'DONE';
            const history = [...(shoot.history || []), historyEntry(wasDone ? 'REELS_UPDATED' : 'DONE', actor, {
                note: doneComment,
                added: addItems.map(i => i.title || i.content_type),
                removed: removeItems.map(i => i.title || i.content_type),
                count: reelIds.length
            })];
            const shootUpdate = { status: 'DONE', history, updated_at: now };
            if (!wasDone) {
                shootUpdate.done_at = now;
                shootUpdate.done_by = actor.id;
            }
            if (doneComment !== null || !wasDone) shootUpdate.done_comment = doneComment;

            const { error: shootErr } = await supabase.from('shoots').update(shootUpdate).eq('id', shoot.id);
            if (shootErr) return res.status(500).json({ error: shootErr.message });

            res.json(await loadShoot(shoot.id));
        } catch (err) {
            console.error('[Shoots] Mark done error:', err);
            res.status(500).json({ error: err.message });
        }
    });
}

module.exports = { registerShootRoutes };
