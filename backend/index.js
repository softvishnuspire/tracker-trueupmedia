const express = require('express');
const cors = require('cors');
const compression = require('compression');
const bcrypt = require('bcryptjs');
const { registerShootRoutes } = require('./shoots');
const { createClient } = require('@supabase/supabase-js');
require('dotenv').config({ override: true });

// Passwords are authenticated via Supabase Auth (auth.users). We keep an
// optional bcrypt hash in public.users for reference only; never store plaintext.
const hashPassword = (plain) => (plain ? bcrypt.hashSync(String(plain), 10) : null);

const app = express();

app.use(compression());

// Performance Diagnostics & Request Duration Tracking
app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
        const duration = Date.now() - start;
        if (duration > 1000) {
            console.warn(`[SLOW_REQUEST] ${req.method} ${req.originalUrl} took ${duration}ms (Status: ${res.statusCode})`);
        }
    });
    next();
});

// Request Timeout Safeguard (15 seconds) to prevent hanging connections
app.use((req, res, next) => {
    res.setTimeout(15000, () => {
        if (!res.headersSent) {
            console.warn(`[TIMEOUT_WARNING] Server request timeout reached (15s): ${req.method} ${req.originalUrl}`);
            res.status(504).json({ error: 'Gateway Timeout: Request processing exceeded 15 second limit.' });
        }
    });
    next();
});

app.use(cors({
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json());

// Public health check
app.get('/api/ping', (req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

// Global error handler is at the end of the file (after all routes)

const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;

// Prefer SUPABASE_SERVICE_ROLE_KEY for server operations if present and distinct from publishable key
const envServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const envPublishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

let supabaseKey = (envServiceKey && envServiceKey !== envPublishableKey) 
    ? envServiceKey 
    : (envPublishableKey || envServiceKey);

if (!supabaseUrl || !supabaseKey) {
    console.error('❌ CRITICAL ERROR: Missing Supabase Environment Variables!');
    console.error('Please ensure SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY or NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY are set.');
    console.error('Current URL:', supabaseUrl ? 'Set' : 'MISSING');
    console.error('Current Key:', supabaseKey ? 'Set' : 'MISSING');
    process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: { autoRefreshToken: false, persistSession: false }
});

/**
 * Creates/returns a Supabase client with admin capabilities.
 * When a real service_role key is available, it bypasses RLS automatically — no Authorization header override needed.
 * Only falls back to the user's Bearer token when the service_role key is missing/identical to publishable key.
 */
function getAdminSupabaseClient(req = null) {
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const hasRealServiceKey = serviceKey && serviceKey !== publishableKey;

    const keyToUse = hasRealServiceKey ? serviceKey : supabaseKey;

    const options = {
        auth: { autoRefreshToken: false, persistSession: false }
    };

    // Only attach user's Bearer token if we DON'T have a real service_role key.
    // The service_role key already bypasses RLS; overriding Authorization with a
    // user JWT would cause Supabase to evaluate RLS under the user's limited role.
    if (!hasRealServiceKey) {
        const authHeader = req?.headers?.authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
            options.global = {
                headers: {
                    Authorization: authHeader
                }
            };
        }
    }

    return createClient(supabaseUrl, keyToUse, options);
}

/**
 * Robust Auth User Creation & Retrieval.
 * Fallback chain: admin.createUser -> signUp -> existing DB lookup -> fallback UUID.
 */
async function createOrFetchAuthUser(email, password, userMetadata = {}, req = null) {
    const crypto = require('crypto');
    const adminClient = getAdminSupabaseClient(req);

    // 1. Try auth.admin.createUser first (succeeds if service role key is active)
    try {
        const { data: authData, error: authErr } = await adminClient.auth.admin.createUser({
            email,
            password,
            email_confirm: true,
            user_metadata: userMetadata
        });
        if (!authErr && authData?.user?.id) {
            console.log(`[AuthHelper] admin.createUser succeeded for ${email}: ${authData.user.id}`);
            return { userId: authData.user.id, created: true, error: null };
        }
        if (authErr) {
            console.warn(`[AuthHelper] admin.createUser notice for ${email}: ${authErr.message}`);
        }
    } catch (e) {
        console.warn(`[AuthHelper] admin.createUser exception for ${email}: ${e.message}`);
    }

    // 2. Fallback to auth.signUp via publishable/anon client
    try {
        const { data: signUpData, error: signUpErr } = await supabase.auth.signUp({
            email,
            password,
            options: { data: userMetadata }
        });
        if (!signUpErr && signUpData?.user?.id) {
            console.log(`[AuthHelper] auth.signUp succeeded for ${email}: ${signUpData.user.id}`);
            return { userId: signUpData.user.id, created: true, error: null };
        }
        if (signUpErr) {
            console.warn(`[AuthHelper] auth.signUp notice for ${email}: ${signUpErr.message}`);
        }
    } catch (e) {
        console.warn(`[AuthHelper] auth.signUp exception for ${email}: ${e.message}`);
    }

    // 3. Fallback to checking existing user in public.users table
    try {
        const { data: existingDbUser } = await adminClient
            .from('users')
            .select('user_id')
            .eq('email', email)
            .single();

        if (existingDbUser?.user_id) {
            console.log(`[AuthHelper] Reusing existing DB user_id for ${email}: ${existingDbUser.user_id}`);
            return { userId: existingDbUser.user_id, created: false, error: null };
        }
    } catch (e) {
        console.warn(`[AuthHelper] DB user lookup exception for ${email}: ${e.message}`);
    }

    // 4. Final fallback: Generate UUID
    const fallbackUserId = crypto.randomUUID();
    console.log(`[AuthHelper] Generated fallback UUID for ${email}: ${fallbackUserId}`);
    return { userId: fallbackUserId, created: false, error: null };
}


// Schema/enum changes are applied via versioned migrations in backend/migrations
// (see migrations/*.sql), not at runtime. The previous startup code executed
// arbitrary SQL through an exec_sql RPC, which has been removed for security.
function enrichContentItem(item) {
    if (!item) return item;
    let is_cross_month_rescheduled = false;
    if (item.is_rescheduled && item.original_scheduled_datetime && item.scheduled_datetime) {
        const orig = new Date(item.original_scheduled_datetime);
        const sched = new Date(item.scheduled_datetime);
        if (!isNaN(orig.getTime()) && !isNaN(sched.getTime())) {
            const batch_type = item.clients?.batch_type || '1-1';
            if (batch_type === '15-15') {
                const get15PeriodStartMonth = (date) => {
                    const day = date.getUTCDate();
                    const month = date.getUTCMonth();
                    const year = date.getUTCFullYear();
                    if (day >= 15) {
                        return { year, month };
                    } else {
                        const prev = new Date(Date.UTC(year, month - 1, 15));
                        return { year: prev.getUTCFullYear(), month: prev.getUTCMonth() };
                    }
                };
                const origPeriod = get15PeriodStartMonth(orig);
                const schedPeriod = get15PeriodStartMonth(sched);
                is_cross_month_rescheduled = (origPeriod.year !== schedPeriod.year) || (origPeriod.month !== schedPeriod.month);
            } else {
                is_cross_month_rescheduled = (orig.getUTCFullYear() !== sched.getUTCFullYear()) || (orig.getUTCMonth() !== sched.getUTCMonth());
            }
        }
    }
    return {
        ...item,
        is_cross_month_rescheduled
    };
}

// ─── Upstash Redis Native REST Client ───
const UPSTASH_REDIS_REST_URL = process.env.UPSTASH_REDIS_REST_URL;
const UPSTASH_REDIS_REST_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

async function redisCommand(command, retries = 1) {
    if (!UPSTASH_REDIS_REST_URL || !UPSTASH_REDIS_REST_TOKEN) {
        console.warn('⚠️ Upstash Redis credentials not configured. Caching is disabled.');
        return null;
    }

    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), 2000); // 2 seconds timeout

    try {
        const response = await fetch(UPSTASH_REDIS_REST_URL, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(command),
            signal: controller.signal
        });
        clearTimeout(id);

        if (!response.ok) {
            const errText = await response.text();
            throw new Error(`Upstash Redis REST API error: ${errText}`);
        }
        const data = await response.json();
        return data.result;
    } catch (error) {
        clearTimeout(id);
        if (retries > 0) {
            console.warn(`⚠️ Upstash Redis error: ${error.message}. Retrying (Remaining: ${retries})...`);
            return redisCommand(command, retries - 1);
        } else {
            console.warn(`[REDIS_WARNING] Cache unavailable, falling back to PostgreSQL. Error: ${error.message}`);
            return null;
        }
    }
}

const RedisService = {
    getKey(key) {
        return `v1:${key}`;
    },

    async get(key) {
        const fullKey = this.getKey(key);
        const result = await redisCommand(["GET", fullKey]);
        if (result !== null && result !== undefined) {
            console.log(`CACHE HIT: ${key}`);
            try {
                return JSON.parse(result);
            } catch (e) {
                return result;
            }
        }
        console.log(`CACHE MISS: ${key}`);
        return null;
    },

    async set(key, value, ttlSeconds) {
        const fullKey = this.getKey(key);
        const stringified = JSON.stringify(value);
        if (ttlSeconds) {
            await redisCommand(["SET", fullKey, stringified, "EX", ttlSeconds]);
        } else {
            await redisCommand(["SET", fullKey, stringified]);
        }
    },

    async del(key) {
        const fullKey = this.getKey(key);
        await redisCommand(["DEL", fullKey]);
        console.log(`CACHE INVALIDATED: ${key}`);
    },

    async delMultiple(keys) {
        const filteredKeys = keys.filter(Boolean);
        if (filteredKeys.length > 0) {
            const fullKeys = filteredKeys.map(k => this.getKey(k));
            await redisCommand(["DEL", ...fullKeys]);
            filteredKeys.forEach(k => console.log(`CACHE INVALIDATED: ${k}`));
        }
    }
};

const NodeCache = require("node-cache");
const myCache = new NodeCache({ stdTTL: 300, checkperiod: 60 });

// System Settings Helper
async function getSystemSetting(key, defaultValue = null) {
    try {
        const { data, error } = await supabase
            .from('system_settings')
            .select('value')
            .eq('key', key)
            .single();

        if (error) {
            if (error.code === '42P01') {
                console.warn(`⚠️ Table system_settings does not exist. Using default for ${key}.`);
                return defaultValue;
            }
            console.error(`Error fetching setting ${key}:`, error.message);
            return defaultValue;
        }
        return data.value;
    } catch (err) {
        console.error(`Exception fetching setting ${key}:`, err);
        return defaultValue;
    }
}

const authenticateUser = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            console.warn(`⚠️  No token provided for ${req.method} ${req.url}`);
            return res.status(401).json({ error: 'Unauthorized: No token provided' });
        }

        const token = authHeader.split(' ')[1];

        // Fast path: Check cache first
        const cachedUser = myCache.get(`auth_${token}`);
        if (cachedUser) {
            req.user = cachedUser;
            return next();
        }

        const { data: { user }, error } = await supabase.auth.getUser(token);

        if (error || !user) {
            console.error('❌ Auth Error:', error?.message || 'User not found');
            return res.status(401).json({ error: 'Unauthorized: Invalid token' });
        }

        // Cache the user object for 60 seconds to avoid repeating network calls on subsequent requests
        myCache.set(`auth_${token}`, user, 60);

        console.log(`✅ Auth Success: ${user.email} (${req.method} ${req.url})`);
        req.user = user;
        next();
    } catch (err) {
        console.error('❌ Authentication Crash:', err.message);
        res.status(500).json({ error: 'Internal Authentication Error' });
    }
};

/**
 * Transformation layer for historical status
 * @param {Array} items - List of content items
 * @param {String} asOfDate - ISO date string
 */
async function applyHistoricalStatus(items, asOfDate) {
    if (!items || !items.length || !asOfDate) return items;
    try {
        const itemIds = Array.isArray(items) ? items.map(item => item.id) : [items.id];
        const { data: logs, error } = await supabase
            .from('status_logs')
            .select('item_id, new_status, changed_at')
            .in('item_id', itemIds)
            .lte('changed_at', asOfDate)
            .order('changed_at', { ascending: false });

        if (error) {
            console.error('[History] Error:', error.message);
            return items;
        }

        const statusMap = {};
        if (logs) {
            logs.forEach(log => {
                if (!statusMap[log.item_id]) statusMap[log.item_id] = log.new_status;
            });
        }

        if (Array.isArray(items)) {
            return items.map(item => {
                if (statusMap[item.id]) return { ...item, status: statusMap[item.id] };
                return item;
            });
        } else {
            if (statusMap[items.id]) return { ...items, status: statusMap[items.id] };
            return items;
        }
    } catch (err) {
        console.error('[History] Exception:', err);
        return items;
    }
}

app.get('/health', (req, res) => {
    res.json({ status: 'ok', time: new Date().toISOString() });
});

// Routes that must be reachable without a login (exact method + path).
// The public client-onboarding form posts here before the applicant has an account.
const PUBLIC_API_ROUTES = new Set([
    'POST /api/onboarding/submit',
]);

app.use('/api', (req, res, next) => {
    if (PUBLIC_API_ROUTES.has(`${req.method} ${req.baseUrl}${req.path}`.replace(/\/+$/, ''))) {
        return next();
    }
    return authenticateUser(req, res, next);
});

const normalizeRole = (role) => (role || '').toString().trim().toUpperCase().replace(/[_\s]+/g, ' ');

const getRequesterRole = async (user) => {
    const userId = user?.id;
    if (!userId) return null;

    // Fast path: Check cache
    const cachedRole = myCache.get(`role_${userId}`);
    if (cachedRole) return cachedRole;

    let profile = null;
    let profileErr = null;

    const byUserId = await supabase
        .from('users')
        .select('role, role_identifier')
        .eq('user_id', userId)
        .single();
    profile = byUserId.data;
    profileErr = byUserId.error;

    if ((!profile || profileErr) && user?.email) {
        const byEmail = await supabase
            .from('users')
            .select('role, role_identifier')
            .eq('email', user.email)
            .single();
        profile = byEmail.data;
        profileErr = byEmail.error;
    }

    const metadataRole = user?.user_metadata?.role || user?.user_metadata?.role_identifier || user?.app_metadata?.role;
    let resolvedRole = normalizeRole(profile?.role || metadataRole);
    const resolvedIdentifier = normalizeRole(profile?.role_identifier);

    console.log(`[RoleResolver] User: ${userId}, RawRole: ${profile?.role}, RawID: ${profile?.role_identifier}, MetaRole: ${metadataRole}`);

    // If role is generic or specific, resolve properly
    const upperId = resolvedIdentifier.toUpperCase();
    const upperRole = resolvedRole.toUpperCase();

    if (upperId === 'ADMIN' || upperRole === 'ADMIN') resolvedRole = 'ADMIN';
    else if (upperId === 'GM' || upperId === 'GENERAL MANAGER' || upperRole === 'GM' || upperRole === 'GENERAL MANAGER') resolvedRole = 'GM';
    else if (upperId.startsWith('TL') || upperId.startsWith('TEAM LEAD') || upperRole.startsWith('TL') || upperRole.startsWith('TEAM LEAD') || upperRole === 'TEAM LEAD') resolvedRole = 'TEAM LEAD';
    else if (upperId === 'PRODUCTION HEAD' || upperId === 'PH' || upperRole === 'PH' || upperRole === 'PRODUCTION HEAD') resolvedRole = 'PRODUCTION HEAD';
    else if (upperId === 'POSTING TEAM' || upperId === 'POSTING' || upperRole === 'POSTING' || upperRole === 'POSTING TEAM') resolvedRole = 'POSTING TEAM';
    else if (upperId === 'CLIENT' || upperRole === 'CLIENT') resolvedRole = 'CLIENT';
    else if (upperId === 'EMPLOYEE' || upperRole === 'EMPLOYEE') resolvedRole = 'EMPLOYEE';
    else if (upperId === 'CONTENT HEAD' || upperId === 'CONTENT_HEAD' || upperRole === 'CONTENT HEAD' || upperRole === 'CONTENT_HEAD') resolvedRole = 'CONTENT HEAD';
    else if (upperId === 'MANAGER' || upperRole === 'MANAGER') resolvedRole = 'MANAGER';

    console.log(`[RoleResolver] Final resolved role for ${userId}: "${resolvedRole}"`);

    // Cache the resolved role for 60 seconds
    if (resolvedRole) {
        myCache.set(`role_${userId}`, resolvedRole, 60);
    }

    return resolvedRole;
};

const ADMIN_ROLES = ['ADMIN', 'GM', 'GENERAL MANAGER', 'COO', 'PH', 'PRODUCTION HEAD', 'TEAM LEAD', 'TL', 'MANAGER'];
const GM_ROLES = ['GM', 'GENERAL MANAGER', 'ADMIN', 'CONTENT HEAD', 'COO', 'MANAGER'];
const COO_ROLES = ['COO', 'ADMIN'];
const PH_ROLES = ['PRODUCTION HEAD', 'PH', 'ADMIN', 'GM', 'GENERAL MANAGER', 'COO', 'MANAGER', 'TEAM LEAD', 'TL'];
const TL_ROLES = ['TEAM LEAD', 'TL', 'ADMIN', 'GM', 'GENERAL MANAGER', 'CONTENT HEAD', 'COO', 'MANAGER'];
const POSTING_ROLES = ['POSTING TEAM', 'ADMIN', 'GM', 'GENERAL MANAGER', 'COO', 'MANAGER', 'PRODUCTION HEAD', 'PH'];
const CLIENT_ROLES = ['CLIENT', 'ADMIN', 'COO'];
const EMPLOYEE_ROLES = ['EMPLOYEE', 'ADMIN', 'COO'];

const requireRoles = (allowedRoles) => {
    const normalizedAllowed = allowedRoles.map((role) => normalizeRole(role));

    return async (req, res, next) => {
        try {
            const resolvedRole = await getRequesterRole(req.user);
            console.log(`[Auth] User: ${req.user?.id}, Resolved Role: ${resolvedRole}, Allowed: ${normalizedAllowed.join(', ')}`);

            if (!resolvedRole) {
                console.warn(`[Auth] No profile/role found for user ${req.user?.id}`);
                return res.status(403).json({ error: 'User profile not found' });
            }

            const isMatch = normalizedAllowed.includes(resolvedRole) ||
                            (normalizedAllowed.includes('TEAM LEAD') && (resolvedRole.startsWith('TL') || resolvedRole.startsWith('TEAM LEAD')));

            if (!isMatch) {
                console.warn(`[Auth] Forbidden: User ${req.user?.id} with role ${resolvedRole} tried to access restricted route. Allowed: ${normalizedAllowed.join(', ')}`);
                return res.status(403).json({ 
                    error: 'Forbidden', 
                    details: `Your role (${resolvedRole}) does not have permission for this action. Required roles: ${normalizedAllowed.join(', ')}` 
                });
            }
            req.resolvedRole = resolvedRole;
            next();
        } catch (error) {
            console.error(`[Auth] Middleware Error: ${error.message}`);
            return res.status(500).json({ error: error.message });
        }
    };
};

const STATUS_FLOWS = {
    'Reel': [
        'PENDING',
        'CONTENT IN PROGRESS',
        'CONTENT READY',
        'WAITING FOR APPROVAL',
        'CONTENT APPROVED',
        'SHOOT DONE',
        'EDITING IN PROGRESS',
        'EDITED',
        'WAITING FOR FINAL APPROVAL',
        'APPROVED',
        'WAITING FOR POSTING',
        'POSTED'
    ],
    'YouTube': [
        'PENDING',
        'CONTENT IN PROGRESS',
        'CONTENT READY',
        'WAITING FOR APPROVAL',
        'CONTENT APPROVED',
        'SHOOT DONE',
        'EDITING IN PROGRESS',
        'EDITED',
        'WAITING FOR FINAL APPROVAL',
        'APPROVED',
        'WAITING FOR POSTING',
        'POSTED'
    ],
    'Post': [
        'PENDING',
        'CONTENT IN PROGRESS',
        'CONTENT READY',
        'WAITING FOR APPROVAL',
        'CONTENT APPROVED',
        'DESIGNING IN PROGRESS',
        'DESIGNING COMPLETED',
        'WAITING FOR FINAL APPROVAL',
        'APPROVED',
        'WAITING FOR POSTING',
        'POSTED'
    ],
    'Special Poster': [
        'PENDING',
        'CONTENT IN PROGRESS',
        'CONTENT READY',
        'WAITING FOR APPROVAL',
        'CONTENT APPROVED',
        'DESIGNING IN PROGRESS',
        'DESIGNING COMPLETED',
        'WAITING FOR FINAL APPROVAL',
        'APPROVED',
        'WAITING FOR POSTING',
        'POSTED'
    ],
    'Special Day Poster': [
        'PENDING',
        'CONTENT IN PROGRESS',
        'CONTENT READY',
        'WAITING FOR APPROVAL',
        'CONTENT APPROVED',
        'DESIGNING IN PROGRESS',
        'DESIGNING COMPLETED',
        'WAITING FOR FINAL APPROVAL',
        'APPROVED',
        'WAITING FOR POSTING',
        'POSTED'
    ]
};

/**
 * Utility to check if a client has reached their monthly content limit
 * for a specific content type (Post, Reel, YouTube) within their batch period.
 */
async function checkContentLimit(client_id, content_type, scheduled_datetime) {
    // Special Posters are exempt from monthly content limits
    if (content_type === 'Special Poster' || content_type === 'Special Day Poster') {
        return {
            allowed: true,
            limit: Infinity,
            count: 0,
            period: ''
        };
    }

    // 1. Fetch client's limits and batch type
    const { data: client, error: clientError } = await supabase
        .from('clients')
        .select('batch_type, posts_per_month, reels_per_month, youtube_per_month')
        .eq('id', client_id)
        .single();

    if (clientError || !client) {
        console.error('Error fetching client limits:', clientError);
        throw new Error('Could not verify client limits');
    }

    // 2. Determine the limit for the given content type
    let limit = 0;
    if (content_type === 'Post') limit = client.posts_per_month || 0;
    else if (content_type === 'Reel') limit = client.reels_per_month || 0;
    else if (content_type === 'YouTube') limit = client.youtube_per_month || 0;

    // 3. Calculate period boundaries based on batch_type
    const date = new Date(scheduled_datetime);
    let startDate, endDate;

    if (client.batch_type === '15-15') {
        const day = date.getUTCDate();
        const month = date.getUTCMonth();
        const year = date.getUTCFullYear();

        if (day >= 15) {
            // Current cycle: 15th of this month to 14th of next month
            startDate = new Date(Date.UTC(year, month, 15, 0, 0, 0));
            endDate = new Date(Date.UTC(year, month + 1, 14, 23, 59, 59));
        } else {
            // Current cycle: 15th of last month to 14th of this month
            startDate = new Date(Date.UTC(year, month - 1, 15, 0, 0, 0));
            endDate = new Date(Date.UTC(year, month, 14, 23, 59, 59));
        }
    } else {
        // Standard 1-1 cycle: 1st of the month to last day of the month
        const month = date.getUTCMonth();
        const year = date.getUTCFullYear();
        startDate = new Date(Date.UTC(year, month, 1, 0, 0, 0));
        endDate = new Date(Date.UTC(year, month + 1, 0, 23, 59, 59));
    }

    const startISO = startDate.toISOString();
    const endISO = endDate.toISOString();

    // 4. Fetch existing items in this period to count them (excluding cross-month rescheduled items)
    const { data: items, error: countError } = await supabase
        .from('content_items')
        .select('is_rescheduled, original_scheduled_datetime, scheduled_datetime')
        .eq('client_id', client_id)
        .eq('content_type', content_type)
        .gte('scheduled_datetime', startISO)
        .lte('scheduled_datetime', endISO);

    if (countError) {
        console.error('Error counting items for limit check:', countError);
        throw new Error('Failed to validate content limit');
    }

    const count = (items || []).filter(item => {
        if (item.is_rescheduled && item.original_scheduled_datetime && item.scheduled_datetime) {
            const orig = new Date(item.original_scheduled_datetime);
            const sched = new Date(item.scheduled_datetime);
            if (!isNaN(orig.getTime()) && !isNaN(sched.getTime())) {
                let is_cross_month_rescheduled = false;
                const batch_type = client.batch_type || '1-1';
                if (batch_type === '15-15') {
                    const get15PeriodStartMonth = (date) => {
                        const day = date.getUTCDate();
                        const month = date.getUTCMonth();
                        const year = date.getUTCFullYear();
                        if (day >= 15) {
                            return { year, month };
                        } else {
                            const prev = new Date(Date.UTC(year, month - 1, 15));
                            return { year: prev.getUTCFullYear(), month: prev.getUTCMonth() };
                        }
                    };
                    const origPeriod = get15PeriodStartMonth(orig);
                    const schedPeriod = get15PeriodStartMonth(sched);
                    is_cross_month_rescheduled = (origPeriod.year !== schedPeriod.year) || (origPeriod.month !== schedPeriod.month);
                } else {
                    is_cross_month_rescheduled = (orig.getUTCFullYear() !== sched.getUTCFullYear()) || (orig.getUTCMonth() !== sched.getUTCMonth());
                }
                if (is_cross_month_rescheduled) {
                    return false; // do not count
                }
            }
        }
        return true;
    }).length;

    const periodStr = `${startDate.getUTCDate()}/${startDate.getUTCMonth() + 1} to ${endDate.getUTCDate()}/${endDate.getUTCMonth() + 1}`;

    return {
        allowed: count < limit,
        limit,
        count,
        period: periodStr
    };
}


// ─── GM: Clients ───
app.get('/api/gm/clients', requireRoles(GM_ROLES), async (req, res) => {
    const cached = myCache.get("gm_clients");
    if (cached) return res.json(cached);

    const { data, error } = await supabase
        .from('clients')
        .select('id, company_name, batch_type, posts_per_month, reels_per_month, employee_id, reel_employee_id, post_employee_id, writer_employee_id, team_lead:team_lead_id (name)')
        .eq('is_active', true)
        .eq('is_deleted', false);

    if (error) return res.status(500).json({ error: error.message });
    myCache.set("gm_clients", data);
    res.json(data);
});

// ─── GM: Calendar ───
app.get('/api/gm/calendar', requireRoles(GM_ROLES), async (req, res) => {
    const { client_id, month } = req.query;
    if (!client_id || !month) return res.status(400).json({ error: 'Missing client_id or month' });

    try {
        const data = await fetchClientCalendarData(client_id, month);
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ─── GM: Master Calendar ───
app.get('/api/gm/master-calendar', requireRoles(GM_ROLES), async (req, res) => {
    const { month, client_id, content_type, asOfDate } = req.query;
    if (!month) return res.status(400).json({ error: 'Missing month' });

    const [year, mon] = String(month).split('-');
    const startDate = `${year}-${mon}-01T00:00:00`;
    const lastDay = new Date(parseInt(year), parseInt(mon), 0).getDate();
    const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}T23:59:59`;

    try {
        const data = await fetchCombinedCalendarData(startDate, endDate, client_id, content_type);
        const transformedData = await applyHistoricalStatus(data, asOfDate);
        res.json(transformedData);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ─── GM: Content CRUD ───
app.post('/api/gm/content', requireRoles(GM_ROLES), async (req, res) => {
    const { client_id, title, description, content_type, scheduled_datetime } = req.body;
    const initial_status = 'PENDING';

    try {
        // Check monthly limit
        const limitCheck = await checkContentLimit(client_id, content_type, scheduled_datetime);
        if (!limitCheck.allowed) {
            return res.status(400).json({
                error: `Monthly ${content_type} limit reached (${limitCheck.limit}). Already have ${limitCheck.count} items for the period ${limitCheck.period}.`
            });
        }

        // Get client's assigned employee
        const { data: clientData } = await supabase
            .from('clients')
            .select('employee_id, reel_employee_id, post_employee_id, writer_employee_id')
            .eq('id', client_id)
            .single();

        let employeeId = null;
        if (clientData) {
            if (clientData.writer_employee_id) {
                employeeId = clientData.writer_employee_id;
            } else if (['Reel', 'YouTube'].includes(content_type)) {
                employeeId = clientData.reel_employee_id || clientData.employee_id;
            } else if (content_type === 'Post') {
                employeeId = clientData.post_employee_id || clientData.employee_id;
            } else {
                employeeId = clientData.employee_id;
            }
        }

        const { data, error } = await supabase
            .from('content_items')
            .insert([{ 
                client_id, 
                title, 
                description, 
                content_type, 
                scheduled_datetime, 
                original_scheduled_datetime: scheduled_datetime,
                status: initial_status,
                assigned_to: employeeId || null,
                assigned_at: employeeId ? new Date().toISOString() : null,
                employee_task_status: employeeId ? 'PENDING' : null
            }])
            .select();

        if (error) return res.status(500).json({ error: error.message });
        await invalidateContentCaches(data[0]);
        res.json(data[0]);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

app.post('/api/ph/freelancer-content', requireRoles(PH_ROLES), async (req, res) => {
    const { freelancer_name, freelancer_phone, freelancer_email, content_type, scheduled_datetime, title, description } = req.body;
    const initial_status = 'PENDING';

    try {
        const { data, error } = await supabase
            .from('freelancer_tasks')
            .insert([{ 
                freelancer_name, 
                freelancer_phone, 
                freelancer_email, 
                content_type, 
                scheduled_datetime, 
                title: title || `Freelancer: ${freelancer_name}`,
                description: description || `Task for ${freelancer_name}`,
                status: initial_status 
            }])
            .select();

        if (error) return res.status(500).json({ error: error.message });
        const newItem = data[0];

        // Trigger internal notification for Admins and GMs
        try {
            const { data: recipients } = await supabase
                .from('users')
                .select('user_id')
                .in('role_identifier', ['ADMIN', 'GM']);

            if (recipients && recipients.length > 0) {
                const { data: notif, error: notifError } = await supabase
                    .from('notifications')
                    .insert([{
                        title: 'New Freelancer Task',
                        message: `New ${content_type} created for ${freelancer_name} scheduled on ${new Date(scheduled_datetime).toLocaleDateString()}`,
                        type: 'INFO',
                        sender_id: req.user.id
                    }])
                    .select()
                    .single();

                if (notif) {
                    const recipientInserts = recipients.map(r => ({
                        notification_id: notif.notification_id,
                        user_id: r.user_id
                    }));
                    await supabase.from('notification_recipients').insert(recipientInserts);
                }
            }
        } catch (notifErr) {
            console.error('Failed to trigger freelancer notification:', notifErr);
        }
        await invalidateContentCaches(newItem);
        res.json(newItem);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});


app.put('/api/gm/content/:id', requireRoles(GM_ROLES), async (req, res) => {
    const { id } = req.params;
    const { title, description, scheduled_datetime, is_rescheduled } = req.body;
    try {
        const { data: existingItem, error: fetchError, table } = await fetchContentOrFreelancerItem(id);
        if (fetchError || !existingItem) {
            return res.status(404).json({ error: 'Content item not found' });
        }

        let original_scheduled_datetime = existingItem.original_scheduled_datetime;
        let reschedule_history = existingItem.reschedule_history || [];

        if (scheduled_datetime) {
            const oldDateStr = new Date(existingItem.scheduled_datetime).toISOString();
            const newDateStr = new Date(scheduled_datetime).toISOString();

            if (is_rescheduled && oldDateStr !== newDateStr) {
                if (!existingItem.is_rescheduled) {
                    original_scheduled_datetime = existingItem.scheduled_datetime;
                    reschedule_history = [
                        {
                            from: existingItem.scheduled_datetime,
                            to: scheduled_datetime,
                            rescheduled_at: new Date().toISOString()
                        }
                    ];
                } else {
                    if (!original_scheduled_datetime) {
                        original_scheduled_datetime = existingItem.scheduled_datetime;
                    }
                    reschedule_history = [
                        ...reschedule_history,
                        {
                            from: existingItem.scheduled_datetime,
                            to: scheduled_datetime,
                            rescheduled_at: new Date().toISOString()
                        }
                    ];
                }
            }
        }

        const updatePayload = {
            title,
            description,
            scheduled_datetime,
            is_rescheduled: is_rescheduled || existingItem.is_rescheduled || false,
            original_scheduled_datetime,
            reschedule_history
        };

        const { data, error } = await supabase
            .from(table)
            .update(updatePayload)
            .eq('id', id)
            .select();

        if (error) return res.status(500).json({ error: error.message });
        await invalidateContentCaches(data[0], existingItem);
        res.json(data[0]);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

app.delete('/api/gm/content/:id', requireRoles(GM_ROLES), async (req, res) => {
    const { id } = req.params;
    try {
        const { data: existingItem } = await fetchContentOrFreelancerItem(id);
        const { error } = await supabase.from('content_items').delete().eq('id', id);
        if (error) return res.status(500).json({ error: error.message });
        if (existingItem) {
            await invalidateContentCaches(existingItem);
        }
        res.json({ message: 'Deleted successfully' });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

app.get('/api/gm/content/:id', async (req, res) => {
    const { id } = req.params;
    const { asOfDate } = req.query;
    try {
        const { data: itemData, error: itemError } = await fetchContentOrFreelancerItem(id);
        
        if (itemError || !itemData) {
            return res.status(500).json({ error: itemError?.message || 'Item not found' });
        }

        const { data: logsData } = await supabase
            .from('status_logs')
            .select(`*, users:changed_by (name, role_identifier)`)
            .eq('item_id', id)
            .order('changed_at', { ascending: false });

        const transformedItem = await applyHistoricalStatus(itemData, asOfDate);
        res.json({ item: transformedItem, history: logsData || [] });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.patch('/api/gm/content/:id/status', requireRoles(TL_ROLES), async (req, res) => {
    const { id } = req.params;
    const { new_status, note, changed_by } = req.body;

    console.log(`[StatusUpdate] ID: ${id}, New: ${new_status}, Note: ${note}, User: ${changed_by}`);

    const { data: item, error: fetchError } = await supabase
        .from('content_items')
        .select('status, content_type, client_id, assigned_to, scheduled_datetime, original_scheduled_datetime')
        .eq('id', id)
        .single();

    if (fetchError || !item) {
        console.error('[StatusUpdate] Fetch error:', fetchError);
        return res.status(404).json({ error: 'Item not found' });
    }

    const flow = STATUS_FLOWS[item.content_type];
    const currentIndex = flow.indexOf(item.status);
    const newIndex = flow.indexOf(new_status);

    const isManager = ['ADMIN', 'GM', 'GENERAL MANAGER', 'CONTENT HEAD', 'COO', 'MANAGER'].includes(req.resolvedRole);
    if (!isManager && newIndex !== currentIndex + 1) {
        return res.status(400).json({
            error: `Invalid status transition. Next status should be: ${flow[currentIndex + 1] || 'None'}`
        });
    }

    // Auto-assign employee if transitioning to production work
    let autoAssignedId = null;
    const employeeThresholds = { 'Reel': 'SHOOT DONE', 'YouTube': 'SHOOT DONE', 'Post': 'CONTENT APPROVED' };
    const threshold = employeeThresholds[item.content_type];
    
    if (threshold && new_status === threshold) {
        const { data: client } = await supabase
            .from('clients')
            .select('employee_id, reel_employee_id, post_employee_id')
            .eq('id', item.client_id)
            .single();
        let employeeId = null;
        if (client) {
            if (['Reel', 'YouTube'].includes(item.content_type)) {
                employeeId = client.reel_employee_id || client.employee_id;
            } else if (item.content_type === 'Post') {
                employeeId = client.post_employee_id || client.employee_id;
            } else {
                employeeId = client.employee_id;
            }
        }
        if (employeeId) {
            autoAssignedId = employeeId;
            console.log(`[StatusUpdate] Auto-assigning item ${id} to employee ${autoAssignedId}`);
        }
    }

    const updatePayload = { status: new_status, updated_at: new Date().toISOString() };
    if (autoAssignedId) {
        updatePayload.assigned_to = autoAssignedId;
        updatePayload.assigned_at = new Date().toISOString();
        updatePayload.employee_task_status = 'PENDING';
    }

    // Update status
    const { data: updatedData, error: updateError } = await supabase
        .from('content_items')
        .update(updatePayload)
        .eq('id', id)
        .select();

    if (updateError || !updatedData || updatedData.length === 0) {
        console.error('[StatusUpdate] Update error:', updateError);
        return res.status(500).json({ error: 'Failed to update status' });
    }

    // Log the change
    const logData = {
        item_id: id,
        old_status: item.status,
        new_status: new_status,
        note: note || null,
        changed_by: changed_by || req.user?.id || null
    };

    const { error: logError } = await supabase.from('status_logs').insert([logData]);

    if (logError) {
        console.error('[StatusUpdate] Log error:', logError);
    } else {
        console.log('[StatusUpdate] Success logging change');
    }

    await invalidateContentCaches(updatedData[0], item);

    res.json({ message: 'Status updated successfully' });
});

app.post('/api/gm/content/:id/review-note', requireRoles(TL_ROLES), async (req, res) => {
    const { id } = req.params;
    const { note, changed_by } = req.body;

    if (!note || typeof note !== 'string' || !note.trim()) {
        return res.status(400).json({ error: 'Review note text cannot be empty' });
    }

    try {
        const { data: itemData, error: itemError } = await fetchContentOrFreelancerItem(id);
        if (itemError || !itemData) {
            return res.status(404).json({ error: 'Item not found' });
        }

        const logData = {
            item_id: id,
            old_status: itemData.status,
            new_status: itemData.status,
            note: note.trim(),
            changed_by: changed_by || req.user?.id || null
        };

        const { error: logError } = await supabase.from('status_logs').insert([logData]);
        if (logError) {
            console.error('[ReviewNote] Log error:', logError);
            return res.status(500).json({ error: 'Failed to save review note log' });
        }

        await invalidateContentCaches(itemData);
        res.json({ message: 'Review note saved successfully' });
    } catch (err) {
        console.error('[ReviewNote] Exception:', err);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/gm/content/:id/undo-status', requireRoles(TL_ROLES), async (req, res) => {
    const { id } = req.params;
    try {
        // Fetch current item first
        const { data: currentItem, error: itemError } = await supabase
            .from('content_items')
            .select('status, content_type')
            .eq('id', id)
            .single();

        if (itemError || !currentItem) {
            return res.status(404).json({ error: 'Content item not found' });
        }

        // Try to get the latest log entry
        const { data: latestLog, error: logFetchError } = await supabase
            .from('status_logs')
            .select('*')
            .eq('item_id', id)
            .order('changed_at', { ascending: false })
            .limit(1)
            .single();

        let previousStatus;
        let hasLog = !logFetchError && latestLog;

        if (hasLog) {
            // Prefer the recorded old_status from history log
            previousStatus = latestLog.old_status;
        } else {
            // Fallback: step back one position in the STATUS_FLOWS array
            const flow = STATUS_FLOWS[currentItem.content_type];
            const currentIndex = flow ? flow.indexOf(currentItem.status) : -1;

            if (!flow || currentIndex <= 0) {
                return res.status(400).json({ error: 'Already at the initial status. Nothing to undo.' });
            }
            previousStatus = flow[currentIndex - 1];
        }

        // Revert status in content_items
        const { error: revertError } = await supabase
            .from('content_items')
            .update({ status: previousStatus, updated_at: new Date().toISOString() })
            .eq('id', id);

        if (revertError) {
            return res.status(500).json({ error: 'Failed to revert status' });
        }

        // Delete the log entry if one was used
        if (hasLog) {
            await supabase.from('status_logs').delete().eq('log_id', latestLog.log_id);
        }

        res.json({ message: 'Status reverted successfully', previous_status: previousStatus });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ─── Admin: Client Management ───
app.get('/api/admin/clients', async (req, res) => {
    const cached = myCache.get("admin_clients");
    if (cached) return res.json(cached);

    const { data, error } = await supabase.from('clients')
        .select('*, team_lead:team_lead_id (name), reel_employee:reel_employee_id (name), post_employee:post_employee_id (name), writer_employee:writer_employee_id (name)')
        .eq('is_deleted', false)
        .order('company_name');
    if (error) return res.status(500).json({ error: error.message });
    myCache.set("admin_clients", data);
    res.json(data);
});

app.post('/api/admin/clients', requireRoles(ADMIN_ROLES), async (req, res) => {
    console.log('POST /api/admin/clients - Body:', req.body);
    const { company_name, phone, email, address, posts_per_month, reels_per_month, youtube_per_month, batch_type, password, team_lead_id, reel_employee_id, post_employee_id, writer_employee_id } = req.body;

    if (!company_name) return res.status(400).json({ error: 'Company Name is mandatory' });
    if (!email) return res.status(400).json({ error: 'Email is mandatory' });
    if (!password) return res.status(400).json({ error: 'Password is mandatory' });

    const validBatchTypes = ['1-1', '15-15'];
    const resolvedBatch = validBatchTypes.includes(batch_type) ? batch_type : '1-1';

    const adminClient = getAdminSupabaseClient(req);

    try {
        // 1. Create or retrieve Auth User using robust fallback chain
        const { userId: authUserId, created: createdNewAuthUser } = await createOrFetchAuthUser(
            email,
            password,
            { role: 'CLIENT', name: company_name },
            req
        );

        if (!authUserId) {
            return res.status(500).json({ error: 'Failed to generate or retrieve user account' });
        }

        // 2. Insert into users table
        const { error: userError } = await adminClient.from('users').upsert([{
            user_id: authUserId,
            name: company_name,
            email,
            password_hash: hashPassword(password),
            role: 'CLIENT',
            role_identifier: 'CLIENT'
        }], { onConflict: 'user_id' });

        if (userError) {
            console.error(`[Admin] DB insertion error for user ${email}:`, userError.message);
            if (createdNewAuthUser && authUserId) {
                await adminClient.auth.admin.deleteUser(authUserId).catch(() => {});
            }
            return res.status(500).json({ error: userError.message });
        }

        // 3. Insert into clients table
        const { data, error: clientError } = await adminClient.from('clients').insert([{
            company_name,
            phone,
            email,
            address,
            posts_per_month: parseInt(posts_per_month) || 0,
            reels_per_month: parseInt(reels_per_month) || 0,
            youtube_per_month: parseInt(youtube_per_month) || 0,
            batch_type: resolvedBatch,
            team_lead_id: team_lead_id || null,
            reel_employee_id: reel_employee_id || null,
            post_employee_id: post_employee_id || null,
            writer_employee_id: writer_employee_id || null,
            is_active: true,
            is_deleted: false,
            password_hash: hashPassword(password)
        }]).select('*, team_lead:team_lead_id (name), reel_employee:reel_employee_id (name), post_employee:post_employee_id (name), writer_employee:writer_employee_id (name)');

        if (clientError) {
            console.error(`[Admin] DB insertion error for client ${email}:`, clientError.message);
            return res.status(500).json({ error: clientError.message });
        }

        myCache.del(["gm_clients", "admin_clients", "coo_clients"]);
        await invalidateClientCaches(data[0].id);
        res.json(data[0]);
    } catch (error) {
        console.error(`[Admin] Crash during client creation of ${email}:`, error);
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/admin/clients/:id', requireRoles(ADMIN_ROLES), async (req, res) => {
    const { id } = req.params;
    console.log(`PUT /api/admin/clients/${id} - Body:`, req.body);
    const { company_name, phone, email, address, is_active, posts_per_month, reels_per_month, youtube_per_month, batch_type, password, team_lead_id, reel_employee_id, post_employee_id, writer_employee_id } = req.body;

    const updateObj = {
        company_name,
        phone,
        email,
        address,
        posts_per_month: parseInt(posts_per_month),
        reels_per_month: parseInt(reels_per_month),
        youtube_per_month: parseInt(youtube_per_month),
        batch_type,
        is_active,
        team_lead_id: team_lead_id !== undefined ? (team_lead_id || null) : undefined,
        reel_employee_id: reel_employee_id !== undefined ? (reel_employee_id || null) : undefined,
        post_employee_id: post_employee_id !== undefined ? (post_employee_id || null) : undefined,
        writer_employee_id: writer_employee_id !== undefined ? (writer_employee_id || null) : undefined,
        updated_at: new Date().toISOString()
    };

    // Clean undefined fields
    Object.keys(updateObj).forEach(key => updateObj[key] === undefined && delete updateObj[key]);

    if (password) {
        updateObj.password_hash = hashPassword(password);

        try {
            const adminClient = getAdminSupabaseClient(req);
            const { data: dbUser } = await supabase.from('users').select('user_id').eq('email', email).single();
            if (dbUser) {
                await adminClient.auth.admin.updateUserById(dbUser.user_id, { password }).catch(err => console.warn('[Admin] Password update warning:', err.message));
                await supabase.from('users').update({ password_hash: hashPassword(password) }).eq('user_id', dbUser.user_id);
            }
        } catch (err) {
            console.error('[Admin] Error updating client password in auth/users:', err);
        }
    }

    const { data, error } = await supabase.from('clients').update(updateObj).eq('id', id).select('*, team_lead:team_lead_id (name), reel_employee:reel_employee_id (name), post_employee:post_employee_id (name), writer_employee:writer_employee_id (name)');

    if (error) {
        console.error(`[Admin] Error updating client ${id}:`, error.message);
        return res.status(500).json({ error: error.message });
    }

    // Cascade assignments to content_items for matching content types if assigned
    if (reel_employee_id) {
        await supabase.from('content_items').update({ assigned_to: reel_employee_id }).eq('client_id', id).in('content_type', ['Reel', 'YouTube']);
    }
    if (post_employee_id) {
        await supabase.from('content_items').update({ assigned_to: post_employee_id }).eq('client_id', id).eq('content_type', 'Post');
    }

    myCache.del(["gm_clients", "admin_clients", "coo_clients"]);
    await invalidateClientCaches(id);
    res.json(data[0]);
});

app.delete('/api/admin/clients/:id', requireRoles(ADMIN_ROLES), async (req, res) => {
    const { id } = req.params;
    console.log(`[Admin] Hard delete request for client: ${id}`);

    try {
        // 1. Fetch client details to get email for user cleanup
        const { data: client, error: fetchError } = await supabase
            .from('clients')
            .select('email, company_name')
            .eq('id', id)
            .single();

        if (fetchError || !client) {
            console.error(`[Admin] Delete failed: Client ${id} not found`);
            return res.status(404).json({ error: 'Client not found' });
        }

        console.log(`[Admin] Starting comprehensive cleanup for ${client.company_name} (${client.email})`);

        // 2. Fetch all content items for this client to clean up their logs
        const { data: items, error: itemsFetchError } = await supabase
            .from('content_items')
            .select('id')
            .eq('client_id', id);
        
        if (itemsFetchError) {
            console.warn('[Admin] Items fetch warning:', itemsFetchError.message);
        }

        const itemIds = items?.map(i => i.id) || [];

        // 3. Delete status logs for those items (Constraints: status_logs -> content_items)
        if (itemIds.length > 0) {
            console.log(`[Admin] Deleting status logs for ${itemIds.length} items`);
            const { error: logDelError } = await supabase
                .from('status_logs')
                .delete()
                .in('item_id', itemIds);
            if (logDelError) console.warn('[Admin] Status logs deletion warning:', logDelError.message);
        }

        // 4. Delete content items (Constraints: content_items -> clients)
        console.log('[Admin] Deleting content items');
        const { error: itemDelError } = await supabase
            .from('content_items')
            .delete()
            .eq('client_id', id);
        if (itemDelError) console.warn('[Admin] Content items deletion warning:', itemDelError.message);

        // 5. Delete POC communications (Constraints: poc_communications -> clients)
        console.log('[Admin] Deleting POC communications');
        const { error: pocDelError } = await supabase
            .from('poc_communications')
            .delete()
            .eq('client_id', id);
        if (pocDelError) console.warn('[Admin] POC communications deletion warning:', pocDelError.message);

        // 6. Cleanup User Accounts (Auth + DB Users)
        const { data: dbUser } = await supabase
            .from('users')
            .select('user_id')
            .eq('email', client.email)
            .single();

        if (dbUser) {
            const userId = dbUser.user_id;
            console.log(`[Admin] Deleting associated user account: ${userId}`);
            
            // Delete user notifications
            await supabase.from('notification_recipients').delete().eq('user_id', userId);
            
            // Delete from Auth (Supabase service role / admin client required)
            const adminClient = getAdminSupabaseClient(req);
            const { error: authError } = await adminClient.auth.admin.deleteUser(userId);
            if (authError) console.warn('[Admin] Auth deletion warning:', authError.message);

            // Delete from users table
            const { error: userTableError } = await supabase.from('users').delete().eq('user_id', userId);
            if (userTableError) console.warn('[Admin] Users table deletion warning:', userTableError.message);
        }

        // 7. Finally delete the client record
        console.log(`[Admin] Executing final client deletion for ID: ${id}`);
        const { error: clientDelError } = await supabase
            .from('clients')
            .delete()
            .eq('id', id);

        if (clientDelError) {
            console.error(`[Admin] Final client deletion error for ${id}:`, clientDelError.message);
            return res.status(500).json({ error: `Final deletion failed: ${clientDelError.message}` });
        }

        console.log(`[Admin] Successfully hard-deleted client ${id} and all associated records.`);
        myCache.del(["gm_clients", "admin_clients", "admin_team"]);
        await invalidateClientCaches(id);
        res.json({ message: 'Client and all associated data removed successfully' });

    } catch (error) {
        console.error(`[Admin] Crash during client deletion of ${id}:`, error);
        res.status(500).json({ error: `Unexpected server error: ${error.message}` });
    }
});

// ─── Admin: Team Management ───
app.get('/api/admin/team', async (req, res) => {
    // const cached = myCache.get("admin_team");
    // if (cached) return res.json(cached);

    const { data, error } = await supabase
        .from('users')
        .select('*')
        .order('created_at', { ascending: false });

    if (error) return res.status(500).json({ error: error.message });

    console.log(`[Admin Team] Total users in DB: ${data?.length || 0}`);
    data.forEach(u => console.log(`  - ${u.email} | Role: "${u.role}"`));

    const teamMembers = (data || []).filter(u => {
        const normalizedRole = (u.role || '').toUpperCase().trim().replace(/_/g, ' ');
        const normalizedId = (u.role_identifier || '').toUpperCase().trim().replace(/_/g, ' ');
        const isMatch = normalizedRole.startsWith('TL') || normalizedId.startsWith('TL') || ['TL', 'TEAM LEAD', 'PRODUCTION HEAD', 'POSTING TEAM', 'EMPLOYEE', 'GM', 'GENERAL MANAGER', 'COO', 'ADMIN', 'CONTENT HEAD', 'MANAGER'].includes(normalizedRole) || ['TL', 'TEAM LEAD'].includes(normalizedId);
        if (isMatch) console.log(`    MATCH: ${u.email} | Role: ${normalizedRole}`);
        return isMatch;
    });

    res.json(teamMembers);
});

app.post('/api/admin/team', requireRoles(ADMIN_ROLES), async (req, res) => {
    const { name, email, password, role, role_identifier } = req.body;
    if (!name || !email || !password || !role) return res.status(400).json({ error: 'Missing fields' });

    console.log(`[Admin] Creating new user: ${email} (${role})`);
    const adminClient = getAdminSupabaseClient(req);

    try {
        const { userId: authUserId, created: createdNewAuthUser } = await createOrFetchAuthUser(
            email,
            password,
            { role, name, role_identifier },
            req
        );

        const { data, error } = await adminClient.from('users').upsert([{
            user_id: authUserId,
            name,
            email,
            password_hash: hashPassword(password),
            role,
            role_identifier: role_identifier || role
        }], { onConflict: 'user_id' }).select();

        if (error) {
            console.error(`[Admin] DB insertion error for ${email}:`, error.message);
            if (createdNewAuthUser && authUserId) {
                const adminClient = getAdminSupabaseClient(req);
                await adminClient.auth.admin.deleteUser(authUserId).catch(() => {});
            }
            return res.status(500).json({ error: error.message });
        }

        myCache.del("admin_team");
        res.json(data[0]);
    } catch (error) {
        console.error(`[Admin] Crash during creation of ${email}:`, error);
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/admin/team/:id', requireRoles(ADMIN_ROLES), async (req, res) => {
    const { id } = req.params;
    const { name, email, password, role_identifier } = req.body;

    console.log(`[Admin] Update request for ID: ${id}, Email: ${email}`);
    const adminClient = getAdminSupabaseClient(req);

    try {
        const updateData = {
            email,
            user_metadata: { name, role_identifier }
        };
        if (password) updateData.password = password;

        const { error: authError } = await adminClient.auth.admin.updateUserById(id, updateData);

        if (authError) {
            console.warn(`[Admin] Auth update warning for ${id}:`, authError.message);
            // If user doesn't exist in Auth, create them!
            if (authError.message.includes('not found')) {
                console.log(`[Admin] Creating missing auth user for ${email}`);
                const { error: createError } = await adminClient.auth.admin.createUser({
                    email,
                    password: password || 'Trueup@123',
                    email_confirm: true,
                    user_metadata: { name, role_identifier }
                });
                if (createError) return res.status(500).json({ error: createError.message });
            } else {
                return res.status(500).json({ error: authError.message });
            }
        }

        const updatePayload = { name, email, role_identifier };
        if (password) updatePayload.password_hash = hashPassword(password);

        const { data, error } = await supabase
            .from('users')
            .update(updatePayload)
            .eq('user_id', id)
            .select();

        if (error) {
            console.error(`[Admin] DB update error for ${id}:`, error.message);
            return res.status(500).json({ error: error.message });
        }

        myCache.del("admin_team");
        res.json(data[0]);
    } catch (error) {
        console.error(`[Admin] Crash during update for ${id}:`, error);
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/admin/team/:id', requireRoles(ADMIN_ROLES), async (req, res) => {
    const { id } = req.params;
    console.log(`[Admin] Delete request for user: ${id}`);

    try {
        console.log(`[Admin] Starting deletion sequence for ${id}`);

        // 1. Unassign from clients across all role fields
        await supabase.from('clients').update({ team_lead_id: null }).eq('team_lead_id', id);
        await supabase.from('clients').update({ employee_id: null }).eq('employee_id', id);
        await supabase.from('clients').update({ reel_employee_id: null }).eq('reel_employee_id', id);
        await supabase.from('clients').update({ post_employee_id: null }).eq('post_employee_id', id);
        await supabase.from('clients').update({ writer_employee_id: null }).eq('writer_employee_id', id);
        await supabase.from('clients').update({ created_by: null }).eq('created_by', id);

        // 2. Clear assigned_to and created_by in content_items & freelancer_tasks
        await supabase.from('content_items').update({ assigned_to: null, assigned_at: null }).eq('assigned_to', id);
        await supabase.from('content_items').update({ created_by: null }).eq('created_by', id);
        
        await supabase.from('freelancer_tasks').update({ assigned_to: null }).eq('assigned_to', id);
        await supabase.from('freelancer_tasks').update({ created_by: null }).eq('created_by', id);
        await supabase.from('freelancer_tasks').update({ emergency_marked_by: null }).eq('emergency_marked_by', id);

        // 3. Clear references in status_logs & notifications
        await supabase.from('status_logs').update({ changed_by: null }).eq('changed_by', id);
        await supabase.from('notifications').update({ sender_id: null }).eq('sender_id', id);

        // 4. Delete user notifications & notification recipients
        await supabase.from('user_notifications').delete().eq('user_id', id);
        await supabase.from('notification_recipients').delete().eq('user_id', id);

        // 5. Clear emergency logs & user streaks
        await supabase.from('emergency_logs').delete().eq('user_id', id);
        try {
            await supabase.from('user_streaks').delete().eq('user_id', id);
        } catch (sErr) {
            console.warn('[Admin] user_streaks deletion warning:', sErr.message);
        }

        // 6. Clear POC communications
        await supabase.from('poc_communications').update({ team_lead_id: null }).eq('team_lead_id', id);
        await supabase.from('poc_communications').update({ updated_by: null }).eq('updated_by', id);

        // 7. Delete from Auth (prevents future logins)
        const adminClient = getAdminSupabaseClient(req);
        const { error: authError } = await adminClient.auth.admin.deleteUser(id);
        if (authError && authError.message !== 'User not found') {
            console.warn(`[Admin] Auth deletion notice for ${id}:`, authError.message);
        }

        // 8. Finally delete from users table
        const { error: dbError } = await supabase.from('users').delete().eq('user_id', id);
        if (dbError) {
            console.error(`[Admin] DB deletion error for ${id}:`, dbError.message);
            return res.status(500).json({ error: `Database error: ${dbError.message}` });
        }

        console.log(`[Admin] Successfully deleted user ${id}`);
        myCache.flushAll();
        res.json({ message: 'User deleted successfully' });
    } catch (error) {
        console.error(`[Admin] Crash during deletion of ${id}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// ─── Admin: Employee & TL Tracking ───
app.get('/api/admin/tracking/productivity', requireRoles([...ADMIN_ROLES, 'EMPLOYEE', 'POSTING TEAM', 'POSTING', 'CONTENT HEAD']), async (req, res) => {
    try {
        const today = req.query.date || new Date().toISOString().split('T')[0]; // YYYY-MM-DD

        // 1. Fetch all Team Leads and Employees
        const { data: users, error: userError } = await supabase
            .from('users')
            .select('user_id, name, email, role, role_identifier');

        if (userError) throw userError;

        const teamLeads = users.filter(u => {
            const r = normalizeRole(u.role);
            const ri = normalizeRole(u.role_identifier);
            return ri.startsWith('TL') || r.startsWith('TL') || ['TEAM LEAD', 'TL'].includes(r) || ['TEAM LEAD', 'TL'].includes(ri);
        });

        const employees = users.filter(u => {
            const r = normalizeRole(u.role);
            const ri = normalizeRole(u.role_identifier);
            return ['EMPLOYEE'].includes(r) || ['EMPLOYEE'].includes(ri);
        });

        // 2. Fetch Client Assignments for TLs
        const { data: clients, error: clientError } = await supabase
            .from('clients')
            .select('id, company_name, team_lead_id, employee_id, reel_employee_id, post_employee_id, writer_employee_id')
            .eq('is_active', true)
            .eq('is_deleted', false);

        if (clientError) throw clientError;

        // 3. Fetch Today's POC Communications
        const { data: pocComms, error: pocError } = await supabase
            .from('poc_communications')
            .select('client_id, team_lead_id')
            .eq('note_date', today);

        if (pocError) throw pocError;

        // 4. Fetch Relevant Content Items & Freelancer Tasks
        const dayStart = `${today}T00:00:00Z`;
        const dayEnd = `${today}T23:59:59Z`;

        const [
            contentTodayRes,
            contentActiveRes,
            contentAssignedRes,
            contentUpdatedRes,
            freelanceTodayRes,
            freelanceActiveRes,
            freelanceAssignedRes,
            freelanceUpdatedRes
        ] = await Promise.all([
            // Content Items
            supabase.from('content_items').select('id, title, description, client_id, assigned_to, employee_task_status, status, scheduled_datetime, assigned_at, is_emergency, is_rescheduled, clients(company_name)').gte('scheduled_datetime', dayStart).lte('scheduled_datetime', dayEnd),
            supabase.from('content_items').select('id, title, description, client_id, assigned_to, employee_task_status, status, scheduled_datetime, assigned_at, is_emergency, is_rescheduled, clients(company_name)').not('status', 'in', '("POSTED","APPROVED")'),
            supabase.from('content_items').select('id, title, description, client_id, assigned_to, employee_task_status, status, scheduled_datetime, assigned_at, is_emergency, is_rescheduled, clients(company_name)').gte('assigned_at', dayStart).lte('assigned_at', dayEnd),
            supabase.from('content_items').select('id, title, description, client_id, assigned_to, employee_task_status, status, scheduled_datetime, assigned_at, is_emergency, is_rescheduled, clients(company_name)').gte('updated_at', dayStart).lte('updated_at', dayEnd),
            // Freelancer Tasks
            supabase.from('freelancer_tasks').select('id, title, description, assigned_to, employee_task_status, status, scheduled_datetime, assigned_at, is_emergency, is_rescheduled').gte('scheduled_datetime', dayStart).lte('scheduled_datetime', dayEnd),
            supabase.from('freelancer_tasks').select('id, title, description, assigned_to, employee_task_status, status, scheduled_datetime, assigned_at, is_emergency, is_rescheduled').not('status', 'in', '("POSTED","APPROVED")'),
            supabase.from('freelancer_tasks').select('id, title, description, assigned_to, employee_task_status, status, scheduled_datetime, assigned_at, is_emergency, is_rescheduled').gte('assigned_at', dayStart).lte('assigned_at', dayEnd),
            supabase.from('freelancer_tasks').select('id, title, description, assigned_to, employee_task_status, status, scheduled_datetime, assigned_at, is_emergency, is_rescheduled').gte('updated_at', dayStart).lte('updated_at', dayEnd)
        ]);

        const taskMap = new Map();
        
        const processContentTask = (t) => {
            if (!taskMap.has(t.id)) taskMap.set(t.id, { ...t, clientName: t.clients?.company_name || 'Direct' });
        };
        const processFreelanceTask = (t) => {
            if (!taskMap.has(t.id)) taskMap.set(t.id, { ...t, clientName: 'Freelancer Task' });
        };

        [contentTodayRes, contentActiveRes, contentAssignedRes, contentUpdatedRes].forEach(res => {
            if (!res.error && res.data) res.data.forEach(processContentTask);
        });
        
        [freelanceTodayRes, freelanceActiveRes, freelanceAssignedRes, freelanceUpdatedRes].forEach(res => {
            if (!res.error && res.data) res.data.forEach(processFreelanceTask);
        });

        const todayTasks = Array.from(taskMap.values());

        // --- Aggregate TL Stats ---
        const tlStats = teamLeads.map(tl => {
            const assignedClients = clients.filter(c => c.team_lead_id === tl.user_id);
            const assignedClientIds = assignedClients.map(c => c.id);
            const totalAssigned = assignedClients.length;
            
            // Count unique clients talked to today
            const talkedToClientIds = new Set(
                pocComms
                    .filter(p => p.team_lead_id === tl.user_id)
                    .map(p => p.client_id)
            );
            
            const talkedCount = assignedClients.filter(c => talkedToClientIds.has(c.id)).length;

            // Content Flow for TL's Clients
            const tlClientsContent = todayTasks.filter(t => t.client_id && assignedClientIds.includes(t.client_id));
            const todayContentTotal = tlClientsContent.length;
            const todayContentDone = tlClientsContent.filter(t => 
                ['WAITING FOR POSTING', 'POSTED', 'APPROVED'].includes((t.status || '').toUpperCase())
            ).length;

            return {
                id: tl.user_id,
                name: tl.name,
                email: tl.email,
                totalClients: totalAssigned,
                talkedToday: talkedCount,
                progress: totalAssigned > 0 ? (talkedCount / totalAssigned) : 0,
                todayContentTotal,
                todayContentDone,
                assignedClients: assignedClients.map(c => ({
                    id: c.id,
                    name: c.company_name,
                    talkedToday: talkedToClientIds.has(c.id)
                }))
            };
        });

        // --- Aggregate Employee Stats ---
        const employeeIds = employees.map(e => e.user_id).filter(Boolean);
        let employeeTaskPool = [];

        if (employeeIds.length > 0) {
            const [year, month] = String(today).split('-');
            const startOfMonth = `${year}-${month}-01T00:00:00`;
            const lastDay = new Date(parseInt(year), parseInt(month), 0).getDate();
            const endOfMonth = `${year}-${month}-${String(lastDay).padStart(2, '0')}T23:59:59`;

            const [contentRes, freelancerRes] = await Promise.all([
                supabase
                    .from('content_items')
                    .select('id, title, description, client_id, assigned_to, employee_task_status, status, scheduled_datetime, assigned_at, is_emergency, is_rescheduled, clients(company_name)')
                    .in('assigned_to', employeeIds)
                    .or(`scheduled_datetime.gte.${startOfMonth},employee_task_status.eq.PENDING`),
                supabase
                    .from('freelancer_tasks')
                    .select('id, title, description, assigned_to, employee_task_status, status, scheduled_datetime, assigned_at, is_emergency, is_rescheduled')
                    .in('assigned_to', employeeIds)
                    .or(`scheduled_datetime.gte.${startOfMonth},employee_task_status.eq.PENDING`)
            ]);

            if (contentRes.error) throw contentRes.error;
            if (freelancerRes.error) throw freelancerRes.error;

            employeeTaskPool = [
                ...(contentRes.data || []).map(t => ({ ...t, clientName: t.clients?.company_name || 'Direct' })),
                ...(freelancerRes.data || []).map(t => ({ ...t, clientName: 'Freelancer Task' }))
            ];
        }

        const toUtcDateKey = (dateLike) => {
            if (!dateLike) return null;
            const d = new Date(dateLike);
            if (Number.isNaN(d.getTime())) return null;
            const y = d.getUTCFullYear();
            const m = String(d.getUTCMonth() + 1).padStart(2, '0');
            const day = String(d.getUTCDate()).padStart(2, '0');
            return `${y}-${m}-${day}`;
        };

        const selectedDateKey = String(today);

        // Fetch all status logs for these tasks to extract comments/updates
        const poolTaskIds = employeeTaskPool.map(t => t.id);
        let statusLogsMap = {};
        if (poolTaskIds.length > 0) {
            const { data: logsData, error: logsError } = await supabase
                .from('status_logs')
                .select('item_id, old_status, new_status, note, changed_at, users:changed_by(name)')
                .in('item_id', poolTaskIds)
                .order('changed_at', { ascending: false });
            
            if (logsError) {
                console.error('[ProductivityAggregation] Error fetching status logs:', logsError.message);
            } else if (logsData) {
                logsData.forEach(log => {
                    if (!statusLogsMap[log.item_id]) {
                        statusLogsMap[log.item_id] = [];
                    }
                    statusLogsMap[log.item_id].push({
                        note: log.note,
                        status: log.new_status,
                        changedAt: log.changed_at,
                        changedBy: log.users?.name || 'Employee'
                    });
                });
            }
        }

        const empStats = employees.map(emp => {
            const empTaskCandidates = employeeTaskPool.filter(t => t.assigned_to === emp.user_id);

            // Daily Tasks (Scheduled for the selected day)
            const dailyTasks = empTaskCandidates.filter(t => {
                const dateRef = t.scheduled_datetime || t.assigned_at;
                const taskDateKey = toUtcDateKey(dateRef);
                return taskDateKey === selectedDateKey;
            });

            // Monthly Tasks (Scheduled for the current month)
            const [year, month] = String(today).split('-');
            const monthPrefix = `${year}-${month}`;
            const monthlyTasks = empTaskCandidates.filter(t => {
                const dateRef = t.scheduled_datetime || t.assigned_at;
                const dateKey = toUtcDateKey(dateRef);
                return dateKey && dateKey.startsWith(monthPrefix);
            });

            const dailyTotal = dailyTasks.length;
            const dailyCompleted = dailyTasks.filter(t => (t.employee_task_status || '').toUpperCase() === 'COMPLETED').length;

            const monthlyTotal = monthlyTasks.length;
            const monthlyCompleted = monthlyTasks.filter(t => (t.employee_task_status || '').toUpperCase() === 'COMPLETED').length;

            const empClients = clients.filter(c => 
                c.employee_id === emp.user_id || 
                c.reel_employee_id === emp.user_id || 
                c.post_employee_id === emp.user_id || 
                c.writer_employee_id === emp.user_id
            );

            return {
                id: emp.user_id,
                name: emp.name,
                email: emp.email,
                role: emp.role_identifier || emp.role,
                assignedTasks: dailyTotal,
                completedTasks: dailyCompleted,
                completionRate: dailyTotal > 0 ? (dailyCompleted / dailyTotal) : 0,
                monthlyTotal,
                monthlyCompleted,
                monthlyRate: monthlyTotal > 0 ? (monthlyCompleted / monthlyTotal) : 0,
                assignedClients: empClients.map(c => {
                    const roles = [];
                    if (c.employee_id === emp.user_id) roles.push('Employee');
                    if (c.reel_employee_id === emp.user_id) roles.push('Reel Editor');
                    if (c.post_employee_id === emp.user_id) roles.push('Post Editor');
                    if (c.writer_employee_id === emp.user_id) roles.push('Writer');

                    const clientDailyTasks = dailyTasks.filter(t => t.client_id === c.id);
                    const clientDailyTotal = clientDailyTasks.length;
                    const clientDailyCompleted = clientDailyTasks.filter(t => (t.employee_task_status || '').toUpperCase() === 'COMPLETED').length;

                    const clientMonthlyTasks = monthlyTasks.filter(t => t.client_id === c.id);
                    const clientMonthlyTotal = clientMonthlyTasks.length;
                    const clientMonthlyCompleted = clientMonthlyTasks.filter(t => (t.employee_task_status || '').toUpperCase() === 'COMPLETED').length;

                    return {
                        id: c.id,
                        name: c.company_name,
                        role: roles.join(', ') || 'Assigned',
                        dailyCompleted: clientDailyCompleted,
                        dailyTotal: clientDailyTotal,
                        monthlyCompleted: clientMonthlyCompleted,
                        monthlyTotal: clientMonthlyTotal
                    };
                }),
                tasks: dailyTasks.map(t => ({
                    id: t.id,
                    title: t.title,
                    clientName: t.clientName,
                    status: t.status,
                    employeeStatus: t.employee_task_status,
                    scheduledDate: t.scheduled_datetime,
                    assignedDate: t.assigned_at
                }))
            };
        });

        res.json({
            date: today,
            teamLeads: tlStats,
            employees: empStats
        });

    } catch (error) {
        console.error('[Tracking API] Error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ─── Admin: Dashboard Stats ───
// ─── Admin: Dashboard Stats ───
app.get('/api/admin/stats', async (req, res) => {
    const cacheKey = 'analytics:admin:current';
    try {
        const cached = await RedisService.get(cacheKey);
        if (cached !== null && cached !== undefined) {
            return res.json(cached);
        }

        const now = new Date();
        const year = now.getFullYear();
        const mon = String(now.getMonth() + 1).padStart(2, '0');
        const startDate = `${year}-${mon}-01T00:00:00`;
        const lastDay = new Date(year, now.getMonth() + 1, 0).getDate();
        const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}T23:59:59`;

        // Run detailed queries
        const [
            allClientsRes,
            activeClientsRes,
            itemsRes,
            emergencyRes
        ] = await Promise.all([
            supabase.from('clients').select('id').eq('is_deleted', false),
            supabase.from('clients').select('id').eq('is_active', true).eq('is_deleted', false),
            supabase.from('content_items').select('status, content_type, scheduled_datetime').gte('scheduled_datetime', startDate).lte('scheduled_datetime', endDate),
            supabase.from('content_items').select('id').eq('is_emergency', true).not('status', 'eq', 'POSTED')
        ]);

        if (allClientsRes.error) throw allClientsRes.error;
        if (activeClientsRes.error) throw activeClientsRes.error;
        if (itemsRes.error) throw itemsRes.error;
        if (emergencyRes.error) throw emergencyRes.error;

        const items = itemsRes.data || [];
        const completedStatuses = ['POSTED', 'WAITING FOR POSTING', 'COMPLETED', 'SCHEDULED'];

        const postsThisMonth = items.filter(item => ['POST', 'SPECIAL POSTER', 'SPECIAL DAY POSTER'].includes((item.content_type || '').toUpperCase())).length;
        const reelsThisMonth = items.filter(item => ['REEL', 'YOUTUBE'].includes((item.content_type || '').toUpperCase())).length;
        const completedTasks = items.filter(item => completedStatuses.includes((item.status || '').toUpperCase())).length;
        const pendingTasks = items.length - completedTasks;

        const statusSummary = {};
        items.forEach(item => {
            const s = item.status;
            statusSummary[s] = (statusSummary[s] || 0) + 1;
        });

        const statsData = {
            totalClients: allClientsRes.data.length,
            totalActiveClients: activeClientsRes.data.length,
            totalItemsThisMonth: items.length, // keep legacy field name
            totalContentItems: items.length, // add spec field name
            postsThisMonth,
            reelsThisMonth,
            emergencyTasks: emergencyRes.data.length,
            completedTasks,
            pendingTasks,
            statusSummary
        };

        await RedisService.set(cacheKey, statsData, 300); // 5 mins TTL
        res.json(statsData);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ─── GM: Dashboard Stats (Analytics) ───
app.get('/api/gm/stats', requireRoles(GM_ROLES), async (req, res) => {
    const cacheKey = 'analytics:gm:current';
    try {
        const cached = await RedisService.get(cacheKey);
        if (cached !== null && cached !== undefined) {
            return res.json(cached);
        }

        const now = new Date();
        const year = now.getFullYear();
        const mon = String(now.getMonth() + 1).padStart(2, '0');
        const startDate = `${year}-${mon}-01T00:00:00`;
        const lastDay = new Date(year, now.getMonth() + 1, 0).getDate();
        const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}T23:59:59`;

        // Today start and end
        const todayStr = now.toISOString().split('T')[0];
        const todayStart = `${todayStr}T00:00:00`;
        const todayEnd = `${todayStr}T23:59:59`;

        // Next 7 days end
        const next7Days = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
        const next7DaysStr = next7Days.toISOString().split('T')[0];
        const next7DaysEnd = `${next7DaysStr}T23:59:59`;

        const [clientsRes, monthlyItemsRes, todayItemsRes, upcomingItemsRes] = await Promise.all([
            supabase.from('clients').select('id').eq('is_active', true).eq('is_deleted', false),
            supabase.from('content_items').select('status').gte('scheduled_datetime', startDate).lte('scheduled_datetime', endDate),
            supabase.from('content_items').select('id', { count: 'exact', head: true }).gte('scheduled_datetime', todayStart).lte('scheduled_datetime', todayEnd),
            supabase.from('content_items').select('status').gte('scheduled_datetime', todayStart).lte('scheduled_datetime', next7DaysEnd)
        ]);

        if (clientsRes.error) throw clientsRes.error;
        if (monthlyItemsRes.error) throw monthlyItemsRes.error;
        if (todayItemsRes.error) throw todayItemsRes.error;
        if (upcomingItemsRes.error) throw upcomingItemsRes.error;

        const completedStatuses = ['POSTED', 'WAITING FOR POSTING', 'COMPLETED', 'SCHEDULED'];
        
        // Status distribution
        const statusDistribution = {};
        (monthlyItemsRes.data || []).forEach(item => {
            statusDistribution[item.status] = (statusDistribution[item.status] || 0) + 1;
        });

        // Upcoming deadlines (next 7 days, not completed)
        const upcomingDeadlines = (upcomingItemsRes.data || []).filter(item => 
            !completedStatuses.includes((item.status || '').toUpperCase())
        ).length;

        const statsData = {
            clientCount: clientsRes.data.length,
            monthlyContentCount: (monthlyItemsRes.data || []).length,
            statusDistribution,
            todayWorkload: todayItemsRes.count || 0,
            upcomingDeadlines
        };

        await RedisService.set(cacheKey, statsData, 300); // 5 mins TTL
        res.json(statsData);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});
// ─── Helper: Hydrated Client Calendar Fetch with Caching ───
async function fetchClientCalendarData(clientId, month) {
    const cacheKey = `client_calendar:${clientId}:${month}`;
    const cached = await RedisService.get(cacheKey);
    if (cached !== null && cached !== undefined) {
        return cached;
    }

    const [year, mon] = String(month).split('-');
    const startDate = `${year}-${mon}-01T00:00:00`;
    const lastDay = new Date(parseInt(year), parseInt(mon), 0).getDate();
    const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}T23:59:59`;

    const { data, error } = await supabase
        .from('content_items')
        .select(`*, clients (company_name, batch_type, team_lead:team_lead_id (name)), assigned_employee:assigned_to (name, role_identifier)`)
        .eq('client_id', clientId)
        .gte('scheduled_datetime', startDate)
        .lte('scheduled_datetime', endDate)
        .order('scheduled_datetime');

    if (error) throw error;

    const enriched = (data || []).map(enrichContentItem);
    await RedisService.set(cacheKey, enriched, 900); // 15 mins TTL
    return enriched;
}

// ─── Helper: Combined Calendar Fetch from Database (Unfiltered Monthly workload) ───
async function fetchCombinedCalendarDataFromDB(startDate, endDate) {
    let contentItemsData = [];
    let freelancerTasksData = [];

    // 1. Fetch ALL content_items for the month
    const q1 = supabase
        .from('content_items')
        .select(`*, clients (company_name, batch_type, team_lead:team_lead_id (name)), assigned_employee:assigned_to (name, role_identifier)`)
        .gte('scheduled_datetime', startDate)
        .lte('scheduled_datetime', endDate);

    const { data: d1, error: e1 } = await q1;
    if (e1) throw e1;
    contentItemsData = (d1 || []).map(enrichContentItem);

    // 2. Fetch ALL freelancer_tasks for the month
    const q2 = supabase
        .from('freelancer_tasks')
        .select(`*, assigned_employee:assigned_to (name, role_identifier)`)
        .gte('scheduled_datetime', startDate)
        .lte('scheduled_datetime', endDate);

    const { data: d2, error: e2 } = await q2;
    if (e2) throw e2;
    
    freelancerTasksData = (d2 || []).map(task => ({
        ...task,
        clients: null, 
        client_id: null,
        is_freelancer_table: true
    }));

    const combined = [...contentItemsData, ...freelancerTasksData];
    combined.sort((a, b) => new Date(a.scheduled_datetime) - new Date(b.scheduled_datetime));
    return combined;
}

// ─── Helper: Combined Calendar Fetch with Cache-Aside & In-Memory Filtering ───
async function fetchCombinedCalendarData(startDate, endDate, client_id, content_type, extraClientIds = null, statuses = null) {
    const monthKey = startDate.substring(0, 7); // YYYY-MM
    const cacheKey = `master_calendar:${monthKey}`;

    let allItems = await RedisService.get(cacheKey);
    if (allItems === null || allItems === undefined) {
        // Fetch raw full month data from DB
        allItems = await fetchCombinedCalendarDataFromDB(startDate, endDate);
        // Cache it for 10 minutes (600 seconds)
        await RedisService.set(cacheKey, allItems, 600);
    }

    // Perform in-memory filtering matching database behavior
    let filtered = allItems;

    // Filter content items and freelancer tasks separately based on client_id criteria
    filtered = filtered.filter(item => {
        const isFreelancer = item.is_freelancer_table;

        if (isFreelancer) {
            // Freelancer tasks filters
            const isAllowedClient = (!client_id || client_id === 'all' || client_id === 'freelancer') && (!extraClientIds || client_id === 'freelancer');
            if (!isAllowedClient) return false;
        } else {
            // Content items filters
            if (client_id === 'freelancer') return false;

            if (client_id && client_id !== 'all') {
                if (String(item.client_id) !== String(client_id)) return false;
            }
            if (extraClientIds) {
                const extraIdsStr = extraClientIds.map(String);
                if (!extraIdsStr.includes(String(item.client_id))) return false;
            }
        }

        // Common filters
        if (content_type) {
            if (item.content_type !== content_type) return false;
        }
        if (statuses) {
            if (!statuses.includes(item.status)) return false;
        }

        return true;
    });

    return filtered;
}

// ─── Centralized Cache Invalidation Helper ───
async function invalidateContentCaches(contentItem, oldContentItem = null) {
    const keysToInvalidate = new Set();

    const addKeysForItem = (item) => {
        if (!item) return;

        // Invalidate Client Calendar & Master Calendar for scheduled month
        if (item.scheduled_datetime) {
            const month = item.scheduled_datetime.substring(0, 7);
            if (item.client_id) {
                keysToInvalidate.add(`client_calendar:${item.client_id}:${month}`);
            }
            keysToInvalidate.add(`master_calendar:${month}`);
        }

        // Invalidate Client Calendar & Master Calendar for original scheduled month (reschedules)
        if (item.original_scheduled_datetime) {
            const month = item.original_scheduled_datetime.substring(0, 7);
            if (item.client_id) {
                keysToInvalidate.add(`client_calendar:${item.client_id}:${month}`);
            }
            keysToInvalidate.add(`master_calendar:${month}`);
        }

        // Invalidate Employee dashboard pending queue
        const empId = item.assigned_to || item.employee_id || item.reel_employee_id || item.post_employee_id || item.writer_employee_id;
        if (empId) {
            keysToInvalidate.add(`dashboard:employee:${empId}:pending`);
        }
    };

    addKeysForItem(contentItem);
    addKeysForItem(oldContentItem);

    // Always invalidate GM & Production Head pending task dashboard caches
    keysToInvalidate.add('dashboard:gm:pending');
    keysToInvalidate.add('dashboard:production_head:pending');

    // Always invalidate analytics caches
    keysToInvalidate.add('analytics:admin:current');
    keysToInvalidate.add('analytics:gm:current');
    keysToInvalidate.add('analytics:production_head:current');

    const keysArray = Array.from(keysToInvalidate);
    try {
        await RedisService.delMultiple(keysArray);
    } catch (err) {
        console.error('⚠️ Cache invalidation failed:', err.message);
    }
}

async function invalidateClientCaches(clientId, employeeIds = []) {
    const keysToInvalidate = new Set([
        'analytics:admin:current',
        'analytics:gm:current',
        'analytics:production_head:current',
        'dashboard:gm:pending',
        'dashboard:production_head:pending'
    ]);

    const now = new Date();
    const getMonthStr = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const currentMonth = getMonthStr(now);
    const prevMonth = getMonthStr(new Date(now.getFullYear(), now.getMonth() - 1, 1));
    const nextMonth = getMonthStr(new Date(now.getFullYear(), now.getMonth() + 1, 1));

    if (clientId) {
        keysToInvalidate.add(`client_calendar:${clientId}:${currentMonth}`);
        keysToInvalidate.add(`client_calendar:${clientId}:${prevMonth}`);
        keysToInvalidate.add(`client_calendar:${clientId}:${nextMonth}`);

        keysToInvalidate.add(`master_calendar:${currentMonth}`);
        keysToInvalidate.add(`master_calendar:${prevMonth}`);
        keysToInvalidate.add(`master_calendar:${nextMonth}`);
    } else {
        keysToInvalidate.add(`master_calendar:${currentMonth}`);
        keysToInvalidate.add(`master_calendar:${prevMonth}`);
        keysToInvalidate.add(`master_calendar:${nextMonth}`);
    }

    if (Array.isArray(employeeIds)) {
        employeeIds.forEach(empId => {
            if (empId) {
                keysToInvalidate.add(`dashboard:employee:${empId}:pending`);
            }
        });
    }

    try {
        await RedisService.delMultiple(Array.from(keysToInvalidate));
    } catch (err) {
        console.warn(`[REDIS_WARNING] Cache unavailable, falling back to PostgreSQL. Error: ${err.message}`);
    }
}

// ─── Helper: Fetch Single Item (Content or Freelancer) ───
async function fetchContentOrFreelancerItem(id) {
    // 1. Try content_items first
    const { data: item, error } = await supabase
        .from('content_items')
        .select(`*, clients (company_name, batch_type, employee_id, reel_employee_id, post_employee_id, writer_employee_id, team_lead:team_lead_id (name)), assigned_employee:assigned_to (name, role_identifier), shoot:shoot_id (id, shoot_datetime, comment, status, done_at, done_comment)`)
        .eq('id', id)
        .single();
        
    if (item && !error) {
        return { data: enrichContentItem(item), error: null, table: 'content_items' };
    }

    console.log(`[fetchContentOrFreelancerItem] Not in content_items (id: ${id}), trying freelancer_tasks...`);

    // 2. Try freelancer_tasks — use simple select (no FK join) for maximum compatibility
    const { data: fItem, error: fError } = await supabase
        .from('freelancer_tasks')
        .select(`*`)
        .eq('id', id)
        .single();
        
    if (fItem && !fError) {
        return { 
            data: { 
                ...fItem, 
                clients: null, 
                client_id: null, 
                is_freelancer_table: true,
                assigned_employee: null 
            }, 
            error: null, 
            table: 'freelancer_tasks' 
        };
    }

    console.error(`[fetchContentOrFreelancerItem] Not found in either table (id: ${id}). content_items error:`, error?.message, '| freelancer_tasks error:', fError?.message);
    return { data: null, error: fError || error, table: null };
}

// ─── Admin: Master Calendar ───
app.get('/api/admin/master-calendar', async (req, res) => {
    const { month, client_id, content_type, asOfDate } = req.query;
    if (!month) return res.status(400).json({ error: 'Missing month' });

    const [year, mon] = String(month).split('-');
    const startDate = `${year}-${mon}-01T00:00:00`;
    const lastDay = new Date(parseInt(year), parseInt(mon), 0).getDate();
    const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}T23:59:59`;

    try {
        const data = await fetchCombinedCalendarData(startDate, endDate, client_id, content_type);
        const transformedData = await applyHistoricalStatus(data, asOfDate);
        res.json(transformedData);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/admin/content/:id', async (req, res) => {
    const { id } = req.params;
    const { asOfDate } = req.query;
    try {
        const { data: itemData, error: itemError } = await fetchContentOrFreelancerItem(id);
        
        if (itemError || !itemData) {
            return res.status(500).json({ error: itemError?.message || 'Item not found' });
        }

        // status_logs might fail if it's a freelancer task and item_id is missing, but it returns empty array safely
        const { data: logsData } = await supabase
            .from('status_logs')
            .select(`*, users:changed_by (name, role_identifier)`)
            .eq('item_id', id)
            .order('changed_at', { ascending: false });

        const transformedItem = await applyHistoricalStatus(itemData, asOfDate);
        res.json({ item: transformedItem, history: logsData || [] });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ─── COO: Read-only Monitoring ───
app.get('/api/coo/clients', requireRoles(COO_ROLES), async (req, res) => {
    const { data, error } = await supabase.from('clients').select('*, team_lead:team_lead_id (name)').eq('is_deleted', false).order('company_name');
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

app.get('/api/coo/team', requireRoles(COO_ROLES), async (req, res) => {
    const { data, error } = await supabase
        .from('users')
        .select('*')
        .order('created_at', { ascending: false });

    if (error) return res.status(500).json({ error: error.message });

    const teamMembers = (data || []).filter(u => {
        const normalizedRole = (u.role || '').toUpperCase().trim().replace(/_/g, ' ');
        const normalizedId = (u.role_identifier || '').toUpperCase().trim().replace(/_/g, ' ');
        return normalizedRole.startsWith('TL') || normalizedId.startsWith('TL') || ['TL', 'TEAM LEAD', 'PRODUCTION HEAD', 'POSTING TEAM', 'EMPLOYEE', 'GM', 'GENERAL MANAGER', 'COO', 'ADMIN', 'CONTENT HEAD', 'MANAGER'].includes(normalizedRole) || ['TL', 'TEAM LEAD'].includes(normalizedId);
    });

    res.json(teamMembers);
});

app.get('/api/coo/stats', requireRoles(COO_ROLES), async (req, res) => {
    const now = new Date();
    const year = now.getFullYear();
    const mon = String(now.getMonth() + 1).padStart(2, '0');
    const startDate = `${year}-${mon}-01T00:00:00`;
    const lastDay = new Date(year, now.getMonth() + 1, 0).getDate();
    const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}T23:59:59`;

    try {
        const [clientRes, itemRes, statusRes] = await Promise.all([
            supabase.from('clients').select('*', { count: 'exact', head: true }).eq('is_active', true).eq('is_deleted', false),
            supabase.from('content_items').select('*', { count: 'exact', head: true }).gte('scheduled_datetime', startDate).lte('scheduled_datetime', endDate),
            supabase.from('content_items').select('status')
        ]);

        const statusSummary = {};
        if (statusRes.data) {
            statusRes.data.forEach(item => { statusSummary[item.status] = (statusSummary[item.status] || 0) + 1; });
        }

        res.json({
            totalClients: clientRes.count,
            totalItemsThisMonth: itemRes.count,
            statusSummary
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/coo/master-calendar', requireRoles(COO_ROLES), async (req, res) => {
    const { month, client_id, content_type, asOfDate } = req.query;
    if (!month) return res.status(400).json({ error: 'Missing month' });

    const [year, mon] = String(month).split('-');
    const startDate = `${year}-${mon}-01T00:00:00`;
    const lastDay = new Date(parseInt(year), parseInt(mon), 0).getDate();
    const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}T23:59:59`;

    try {
        const data = await fetchCombinedCalendarData(startDate, endDate, client_id, content_type);
        const transformedData = await applyHistoricalStatus(data, asOfDate);
        res.json(transformedData);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});


// ─── Shoots (Client Calendar: schedule / move / mark done) ───
registerShootRoutes(app, { supabase, requireRoles, roles: ADMIN_ROLES, invalidateContentCaches });

app.patch('/api/admin/content/:id/status', requireRoles(ADMIN_ROLES), async (req, res) => {
    const { id } = req.params;
    const { new_status, note, changed_by } = req.body;
    try {
        const { data: itemData, error: itemError, table } = await fetchContentOrFreelancerItem(id);
        if (itemError || !itemData) return res.status(404).json({ error: 'Item not found' });

        const { data: updated, error: updateError } = await supabase.from(table).update({ status: new_status, updated_at: new Date().toISOString() }).eq('id', id).select();
        if (updateError || !updated || updated.length === 0) return res.status(500).json({ error: 'Failed to update status' });

        const { error: logError } = await supabase.from('status_logs').insert([{ item_id: id, old_status: itemData.status, new_status: new_status, note: note || null, changed_by: changed_by || req.user.id }]);
        if (logError) console.warn('[Admin] Failed to log status:', logError.message);

        await invalidateContentCaches(updated[0], itemData);
        res.json({ message: 'Status updated successfully' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/admin/content/:id/undo-status', requireRoles(ADMIN_ROLES), async (req, res) => {
    const { id } = req.params;
    try {
        const { data: itemData, error: itemError, table } = await fetchContentOrFreelancerItem(id);
        if (itemError || !itemData) return res.status(404).json({ error: 'Item not found' });

        const { data: latestLog, error: logFetchError } = await supabase.from('status_logs').select('*').eq('item_id', id).order('changed_at', { ascending: false }).limit(1).single();
        if (logFetchError || !latestLog) return res.status(404).json({ error: 'No history found' });

        const { data: updated, error: revertError } = await supabase.from(table).update({ status: latestLog.old_status, updated_at: new Date().toISOString() }).eq('id', id).select();
        if (revertError || !updated || updated.length === 0) return res.status(500).json({ error: 'Failed to revert' });

        await supabase.from('status_logs').delete().eq('log_id', latestLog.log_id);

        await invalidateContentCaches(updated[0], itemData);
        res.json({ message: 'Success', status: latestLog.old_status });
    } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/coo/content/:id', requireRoles(COO_ROLES), async (req, res) => {
    const { id } = req.params;
    const { asOfDate } = req.query;
    try {
        const { data: itemData, error: itemError } = await fetchContentOrFreelancerItem(id);
        
        if (itemError || !itemData) {
            return res.status(500).json({ error: itemError?.message || 'Item not found' });
        }

        const { data: logsData } = await supabase
            .from('status_logs')
            .select(`*, users:changed_by (name, role_identifier)`)
            .eq('item_id', id)
            .order('changed_at', { ascending: false });

        const transformedItem = await applyHistoricalStatus(itemData, asOfDate);
        res.json({ item: transformedItem, currentItem: itemData, history: logsData || [] });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.patch('/api/coo/content/:id/status', requireRoles(COO_ROLES), async (req, res) => {
    const { id } = req.params;
    const { new_status, note, changed_by } = req.body;
    try {
        const { data: itemData, error: itemError, table } = await fetchContentOrFreelancerItem(id);
        if (itemError || !itemData) return res.status(404).json({ error: 'Item not found' });

        const { data: updated, error: updateError } = await supabase.from(table).update({ status: new_status, updated_at: new Date().toISOString() }).eq('id', id).select();
        if (updateError || !updated || updated.length === 0) return res.status(500).json({ error: 'Failed to update status' });

        const { error: logError } = await supabase.from('status_logs').insert([{ item_id: id, old_status: itemData.status, new_status: new_status, note: note || null, changed_by: changed_by || req.user.id }]);
        if (logError) console.warn('[COO] Failed to log status:', logError.message);

        await invalidateContentCaches(updated[0], itemData);
        res.json({ message: 'Status updated successfully' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/coo/content/:id/undo', requireRoles(COO_ROLES), async (req, res) => {
    const { id } = req.params;
    try {
        const { data: itemData, error: itemError, table } = await fetchContentOrFreelancerItem(id);
        if (itemError || !itemData) return res.status(404).json({ error: 'Item not found' });

        const { data: latestLog, error: logFetchError } = await supabase.from('status_logs').select('*').eq('item_id', id).order('changed_at', { ascending: false }).limit(1).single();
        if (logFetchError || !latestLog) return res.status(404).json({ error: 'No history found' });

        const { data: updated, error: revertError } = await supabase.from(table).update({ status: latestLog.old_status, updated_at: new Date().toISOString() }).eq('id', id).select();
        if (revertError || !updated || updated.length === 0) return res.status(500).json({ error: 'Failed to revert' });

        await supabase.from('status_logs').delete().eq('log_id', latestLog.log_id);

        await invalidateContentCaches(updated[0], itemData);
        res.json({ message: 'Success', status: latestLog.old_status });
    } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/api/coo/content', requireRoles(COO_ROLES), async (req, res) => {
    const { client_id, title, description, content_type, scheduled_datetime } = req.body;
    const initial_status = 'PENDING';

    try {
        // Check monthly limit
        const limitCheck = await checkContentLimit(client_id, content_type, scheduled_datetime);
        if (!limitCheck.allowed) {
            return res.status(400).json({
                error: `Monthly ${content_type} limit reached (${limitCheck.limit}). Already have ${limitCheck.count} items for the period ${limitCheck.period}.`
            });
        }

        // Get client's assigned employee
        const { data: clientData } = await supabase
            .from('clients')
            .select('employee_id, reel_employee_id, post_employee_id, writer_employee_id')
            .eq('id', client_id)
            .single();

        let employeeId = null;
        if (clientData) {
            if (clientData.writer_employee_id) {
                employeeId = clientData.writer_employee_id;
            } else if (['Reel', 'YouTube'].includes(content_type)) {
                employeeId = clientData.reel_employee_id || clientData.employee_id;
            } else if (content_type === 'Post') {
                employeeId = clientData.post_employee_id || clientData.employee_id;
            } else {
                employeeId = clientData.employee_id;
            }
        }

        const { data, error } = await supabase
            .from('content_items')
            .insert([{ 
                client_id, 
                title, 
                description, 
                content_type, 
                scheduled_datetime, 
                original_scheduled_datetime: scheduled_datetime,
                status: initial_status,
                assigned_to: employeeId || null,
                assigned_at: employeeId ? new Date().toISOString() : null,
                employee_task_status: employeeId ? 'PENDING' : null
            }])
            .select();

        if (error) return res.status(500).json({ error: error.message });
        await invalidateContentCaches(data[0]);
        res.json(enrichContentItem(data[0]));
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

app.put('/api/coo/content/:id', requireRoles(COO_ROLES), async (req, res) => {
    const { id } = req.params;
    const { title, description, scheduled_datetime, is_rescheduled, content_type } = req.body;
    try {
        const { data: existingItem, error: fetchError, table } = await fetchContentOrFreelancerItem(id);
        if (fetchError || !existingItem) {
            return res.status(404).json({ error: 'Content item not found' });
        }

        let original_scheduled_datetime = existingItem.original_scheduled_datetime;
        let reschedule_history = existingItem.reschedule_history || [];

        if (scheduled_datetime) {
            const oldDateStr = new Date(existingItem.scheduled_datetime).toISOString();
            const newDateStr = new Date(scheduled_datetime).toISOString();

            if (is_rescheduled && oldDateStr !== newDateStr) {
                if (!existingItem.is_rescheduled) {
                    original_scheduled_datetime = existingItem.scheduled_datetime;
                    reschedule_history = [
                        {
                            from: existingItem.scheduled_datetime,
                            to: scheduled_datetime,
                            rescheduled_at: new Date().toISOString()
                        }
                    ];
                } else {
                    if (!original_scheduled_datetime) {
                        original_scheduled_datetime = existingItem.scheduled_datetime;
                    }
                    reschedule_history = [
                        ...reschedule_history,
                        {
                            from: existingItem.scheduled_datetime,
                            to: scheduled_datetime,
                            rescheduled_at: new Date().toISOString()
                        }
                    ];
                }
            }
        }

        const updatePayload = {
            title,
            description,
            scheduled_datetime,
            is_rescheduled: is_rescheduled || existingItem.is_rescheduled || false,
            original_scheduled_datetime,
            reschedule_history
        };

        if (content_type) {
            updatePayload.content_type = content_type;
        }

        const { data, error } = await supabase
            .from(table)
            .update(updatePayload)
            .eq('id', id)
            .select();

        if (error) return res.status(500).json({ error: error.message });
        await invalidateContentCaches(data[0], existingItem);
        res.json(data[0]);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

app.delete('/api/coo/content/:id', requireRoles(COO_ROLES), async (req, res) => {
    const { id } = req.params;
    try {
        const { data: item } = await fetchContentOrFreelancerItem(id);
        const { error } = await supabase.from('content_items').delete().eq('id', id);
        if (error) return res.status(500).json({ error: error.message });
        if (item) {
            await invalidateContentCaches(item);
        }
        res.json({ message: 'Deleted successfully' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


app.post('/api/admin/content', requireRoles(ADMIN_ROLES), async (req, res) => {
    const { client_id, title, description, content_type, scheduled_datetime } = req.body;
    const initial_status = 'PENDING';

    try {
        // Check monthly limit
        const limitCheck = await checkContentLimit(client_id, content_type, scheduled_datetime);
        if (!limitCheck.allowed) {
            return res.status(400).json({
                error: `Monthly ${content_type} limit reached (${limitCheck.limit}). Already have ${limitCheck.count} items for the period ${limitCheck.period}.`
            });
        }

        // Get client's assigned employee
        const { data: clientData } = await supabase
            .from('clients')
            .select('employee_id, reel_employee_id, post_employee_id, writer_employee_id')
            .eq('id', client_id)
            .single();

        let employeeId = null;
        if (clientData) {
            if (clientData.writer_employee_id) {
                employeeId = clientData.writer_employee_id;
            } else if (['Reel', 'YouTube'].includes(content_type)) {
                employeeId = clientData.reel_employee_id || clientData.employee_id;
            } else if (content_type === 'Post') {
                employeeId = clientData.post_employee_id || clientData.employee_id;
            } else {
                employeeId = clientData.employee_id;
            }
        }

        const { data, error } = await supabase
            .from('content_items')
            .insert([{ 
                client_id, 
                title, 
                description, 
                content_type, 
                scheduled_datetime, 
                original_scheduled_datetime: scheduled_datetime,
                status: initial_status,
                assigned_to: employeeId || null,
                assigned_at: employeeId ? new Date().toISOString() : null,
                employee_task_status: employeeId ? 'PENDING' : null
            }])
            .select();

        if (error) return res.status(500).json({ error: error.message });
        await invalidateContentCaches(data[0]);
        res.json(enrichContentItem(data[0]));
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

app.put('/api/admin/content/:id', requireRoles(ADMIN_ROLES), async (req, res) => {
    const { id } = req.params;
    const { title, description, scheduled_datetime, is_rescheduled, content_type } = req.body;
    try {
        const { data: existingItem, error: fetchError, table } = await fetchContentOrFreelancerItem(id);
        if (fetchError || !existingItem) {
            return res.status(404).json({ error: 'Content item not found' });
        }

        let original_scheduled_datetime = existingItem.original_scheduled_datetime;
        let reschedule_history = existingItem.reschedule_history || [];

        if (scheduled_datetime) {
            const oldDateStr = new Date(existingItem.scheduled_datetime).toISOString();
            const newDateStr = new Date(scheduled_datetime).toISOString();

            if (is_rescheduled && oldDateStr !== newDateStr) {
                if (!existingItem.is_rescheduled) {
                    original_scheduled_datetime = existingItem.scheduled_datetime;
                    reschedule_history = [
                        {
                            from: existingItem.scheduled_datetime,
                            to: scheduled_datetime,
                            rescheduled_at: new Date().toISOString()
                        }
                    ];
                } else {
                    if (!original_scheduled_datetime) {
                        original_scheduled_datetime = existingItem.scheduled_datetime;
                    }
                    reschedule_history = [
                        ...reschedule_history,
                        {
                            from: existingItem.scheduled_datetime,
                            to: scheduled_datetime,
                            rescheduled_at: new Date().toISOString()
                        }
                    ];
                }
            }
        }

        const updatePayload = {
            title,
            description,
            scheduled_datetime,
            is_rescheduled: is_rescheduled || existingItem.is_rescheduled || false,
            original_scheduled_datetime,
            reschedule_history
        };

        if (content_type) {
            updatePayload.content_type = content_type;
        }

        const { data, error } = await supabase
            .from(table)
            .update(updatePayload)
            .eq('id', id)
            .select();

        if (error) return res.status(500).json({ error: error.message });
        await invalidateContentCaches(data[0], existingItem);
        res.json(data[0]);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

app.delete('/api/admin/content/:id', requireRoles(ADMIN_ROLES), async (req, res) => {
    const { id } = req.params;
    try {
        const { data: item } = await fetchContentOrFreelancerItem(id);
        const { error } = await supabase.from('content_items').delete().eq('id', id);
        if (error) return res.status(500).json({ error: error.message });
        if (item) {
            await invalidateContentCaches(item);
        }
        res.json({ message: 'Deleted successfully' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


// ─── Team Leads ───
app.get('/api/gm/team-leads', async (req, res) => {
    const { data, error } = await supabase
        .from('users')
        .select('user_id, name, email, role, role_identifier');

    if (error) return res.status(500).json({ error: error.message });

    // Filter in JS to avoid enum-space matching issues
    const teamLeads = (data || []).filter(u => {
        const r = (u.role || '').toUpperCase().trim();
        const ri = (u.role_identifier || '').toUpperCase().trim();
        return r.startsWith('TL') || ri.startsWith('TL') || ['TEAM LEAD', 'TL'].includes(r) || ['TEAM LEAD', 'TL'].includes(ri);
    });
    res.json(teamLeads);
});

// ─── Assign Client to Team Lead ───
app.patch('/api/gm/clients/:id/assign', async (req, res) => {
    const { id } = req.params;
    let { team_lead_id } = req.body;

    // Convert empty string to null for unassignment
    if (team_lead_id === '') team_lead_id = null;

    try {
        // Fetch current assignment to clear old lead's cache
        const { data: currentClient } = await supabase
            .from('clients')
            .select('team_lead_id')
            .eq('id', id)
            .single();

        const { data, error } = await supabase
            .from('clients')
            .update({ team_lead_id })
            .eq('id', id)
            .select();

        if (error) return res.status(500).json({ error: error.message });

        // Clear caches
        if (currentClient?.team_lead_id) {
            myCache.del(`tl_clients_${currentClient.team_lead_id}`);
        }
        if (team_lead_id) {
            myCache.del(`tl_clients_${team_lead_id}`);
        }
        myCache.del(["gm_clients", "admin_clients"]);
        await invalidateClientCaches(id);

        res.json(data[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ─── Get Clients for a Team Lead ───
app.get('/api/gm/team-leads/:id/clients', async (req, res) => {
    const { id } = req.params;
    const cacheKey = `tl_clients_${id}`;
    const cached = myCache.get(cacheKey);
    if (cached) return res.json(cached);

    const { data, error } = await supabase
        .from('clients')
        .select('id, company_name')
        .eq('team_lead_id', id)
        .eq('is_active', true)
        .eq('is_deleted', false);

    if (error) return res.status(500).json({ error: error.message });
    myCache.set(cacheKey, data);
    res.json(data);
});

// ─── Production Head: Endpoints ───
// PH: Monthly Stats
app.get('/api/ph/stats', requireRoles(PH_ROLES), async (req, res) => {
    const { month } = req.query;
    const isCurrent = !month || month === new Date().toISOString().substring(0, 7);
    const cacheKey = isCurrent ? 'analytics:production_head:current' : null;

    try {
        if (cacheKey) {
            const cached = await RedisService.get(cacheKey);
            if (cached !== null && cached !== undefined) {
                return res.json(cached);
            }
        }

        const now = new Date();
        const year = month ? parseInt(String(month).split('-')[0]) : now.getFullYear();
        const mon = month ? parseInt(String(month).split('-')[1]) : now.getMonth() + 1;

        const startDate = `${year}-${String(mon).padStart(2, '0')}-01T00:00:00`;
        const lastDay = new Date(year, mon, 0).getDate();
        const endDate = `${year}-${String(mon).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}T23:59:59`;

        // Today bounds
        const todayStr = now.toISOString().split('T')[0];
        const todayStart = `${todayStr}T00:00:00`;
        const todayEnd = `${todayStr}T23:59:59`;

        // 1. Fetch all employees
        const { data: users, error: userError } = await supabase
            .from('users')
            .select('user_id, name, email, role, role_identifier');

        if (userError) throw userError;

        const employees = users.filter(u => {
            const r = normalizeRole(u.role);
            const ri = normalizeRole(u.role_identifier);
            return ['EMPLOYEE'].includes(r) || ['EMPLOYEE'].includes(ri);
        });

        const employeeIds = employees.map(e => e.user_id).filter(Boolean);

        if (employeeIds.length === 0) {
            const emptyStats = {
                employeeProductivity: [],
                pendingTasks: 0,
                completedTasks: 0,
                assignmentCount: 0,
                tasksAssignedToday: 0,
                tasksCompletedToday: 0,
                overdueTasks: 0,
                workloadDistribution: {},
                topPerformer: 'None',
                leastUtilized: 'None',
                reelsCount: 0,
                postsCount: 0,
                youtubeCount: 0
            };
            return res.json(emptyStats);
        }

        // 2. Fetch all tasks for these employees in this month
        const [monthlyContentRes, monthlyFreelanceRes, todayContentRes, todayFreelanceRes] = await Promise.all([
            supabase.from('content_items').select('*').in('assigned_to', employeeIds).gte('scheduled_datetime', startDate).lte('scheduled_datetime', endDate),
            supabase.from('freelancer_tasks').select('*').in('assigned_to', employeeIds).gte('scheduled_datetime', startDate).lte('scheduled_datetime', endDate),
            supabase.from('content_items').select('*').in('assigned_to', employeeIds).gte('scheduled_datetime', todayStart).lte('scheduled_datetime', todayEnd),
            supabase.from('freelancer_tasks').select('*').in('assigned_to', employeeIds).gte('scheduled_datetime', todayStart).lte('scheduled_datetime', todayEnd)
        ]);

        if (monthlyContentRes.error) throw monthlyContentRes.error;
        if (monthlyFreelanceRes.error) throw monthlyFreelanceRes.error;
        if (todayContentRes.error) throw todayContentRes.error;
        if (todayFreelanceRes.error) throw todayFreelanceRes.error;

        const monthlyTasks = [
            ...(monthlyContentRes.data || []).map(t => ({ ...t, is_freelancer: false })),
            ...(monthlyFreelanceRes.data || []).map(t => ({ ...t, is_freelancer: true }))
        ];

        const todayTasks = [
            ...(todayContentRes.data || []).map(t => ({ ...t, is_freelancer: false })),
            ...(todayFreelanceRes.data || []).map(t => ({ ...t, is_freelancer: true }))
        ];

        const isTaskCompleted = (t) => {
            return (t.employee_task_status || '').toUpperCase() === 'COMPLETED' || 
                   ['POSTED', 'WAITING FOR POSTING', 'COMPLETED', 'SCHEDULED'].includes((t.status || '').toUpperCase());
        };

        const isTaskPending = (t) => !isTaskCompleted(t);

        // Calculations
        const completedTasksCount = monthlyTasks.filter(isTaskCompleted).length;
        const pendingTasksCount = monthlyTasks.filter(isTaskPending).length;
        const assignmentCount = monthlyTasks.length;

        const tasksAssignedToday = todayTasks.length;
        const tasksCompletedToday = todayTasks.filter(isTaskCompleted).length;

        // Overdue tasks: scheduled before today and pending
        const overdueTasksCount = monthlyTasks.filter(t => {
            if (!isTaskPending(t)) return false;
            const sched = new Date(t.scheduled_datetime);
            return !isNaN(sched.getTime()) && sched < now;
        }).length;

        // Employee Productivity & Workload details
        const employeeProductivity = [];
        const workloadDistribution = {};
        let topPerformer = 'None';
        let topCompletedCount = -1;
        let leastUtilized = 'None';
        let leastAssignedCount = Infinity;

        employees.forEach(emp => {
            const empTasks = monthlyTasks.filter(t => t.assigned_to === emp.user_id);
            const empCompleted = empTasks.filter(isTaskCompleted).length;
            const empTotal = empTasks.length;
            const rate = empTotal > 0 ? (empCompleted / empTotal) : 0;

            employeeProductivity.push({
                employeeId: emp.user_id,
                name: emp.name,
                role: emp.role_identifier || emp.role,
                assignedTasks: empTotal,
                completedTasks: empCompleted,
                completionRate: rate
            });

            workloadDistribution[emp.name] = empTotal;

            if (empCompleted > topCompletedCount) {
                topCompletedCount = empCompleted;
                topPerformer = emp.name;
            }

            if (empTotal < leastAssignedCount) {
                leastAssignedCount = empTotal;
                leastUtilized = emp.name;
            }
        });

        // Fallback for top performer / least utilized if no tasks exist
        if (monthlyTasks.length === 0) {
            topPerformer = 'None';
            leastUtilized = employees[0]?.name || 'None';
        }

        const statsData = {
            employeeProductivity,
            pendingTasks: pendingTasksCount,
            completedTasks: completedTasksCount,
            assignmentCount,
            tasksAssignedToday,
            tasksCompletedToday,
            overdueTasks: overdueTasksCount,
            workloadDistribution,
            topPerformer,
            leastUtilized,
            reelsCount: monthlyTasks.filter(t => t.content_type === 'Reel').length,
            postsCount: monthlyTasks.filter(t => t.content_type === 'Post').length,
            youtubeCount: monthlyTasks.filter(t => t.content_type === 'YouTube').length
        };

        if (cacheKey) {
            await RedisService.set(cacheKey, statsData, 300); // 5 mins TTL
        }

        res.json(statsData);
    } catch (err) {
        console.error('[PH Stats] Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// PH: Master Calendar
app.get('/api/ph/master-calendar', requireRoles(PH_ROLES), async (req, res) => {
    const { month, client_id, content_type, asOfDate } = req.query;
    if (!month) return res.status(400).json({ error: 'Missing month' });

    try {
        const [year, mon] = String(month).split('-');
        const lastDay = new Date(parseInt(year), parseInt(mon), 0).getDate();
        const startDate = `${year}-${mon}-01T00:00:00`;
        const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}T23:59:59`;

        const statuses = ['WAITING FOR APPROVAL', 'CONTENT APPROVED', 'SHOOT DONE', 'EDITING IN PROGRESS', 'EDITED', 'DESIGNING IN PROGRESS', 'DESIGNING COMPLETED', 'WAITING FOR FINAL APPROVAL', 'APPROVED', 'WAITING FOR POSTING', 'POSTED'];
        const data = await fetchCombinedCalendarData(startDate, endDate, client_id, content_type, null, statuses);

        const transformedData = await applyHistoricalStatus(data, asOfDate);
        res.json(transformedData);
    } catch (err) {
        console.error(`[PH Master Calendar] ERROR:`, err.stack || err.message);
        res.status(500).json({ error: err.message });
    }
});

// PH: Today's Queue
app.get('/api/ph/today', requireRoles(PH_ROLES), async (req, res) => {
    try {
        const now = new Date();
        const year = now.getFullYear();
        const mon = String(now.getMonth() + 1).padStart(2, '0');
        const day = String(now.getDate()).padStart(2, '0');
        const startDate = `${year}-${mon}-${day}T00:00:00`;
        const endDate = `${year}-${mon}-${day}T23:59:59`;

        const { data, error } = await supabase
            .from('content_items')
            .select(`*, clients (company_name, team_lead:team_lead_id (name)), assigned_employee:assigned_to (name, role_identifier)`)
            .in('status', ['WAITING FOR APPROVAL', 'CONTENT APPROVED', 'SHOOT DONE', 'EDITING IN PROGRESS', 'EDITED', 'DESIGNING IN PROGRESS', 'DESIGNING COMPLETED', 'WAITING FOR FINAL APPROVAL', 'APPROVED', 'WAITING FOR POSTING', 'POSTED'])
            .lte('scheduled_datetime', endDate)
            .order('scheduled_datetime');

        if (error) return res.status(500).json({ error: error.message });
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// PH: Client Calendar
app.get('/api/ph/calendar', requireRoles(PH_ROLES), async (req, res) => {
    const { client_id, month, status, all, view_all } = req.query;
    if (!client_id || !month) return res.status(400).json({ error: 'Missing client_id or month' });

    try {
        const data = await fetchClientCalendarData(client_id, month);

        let filteredData = data;
        if (view_all === 'true') {
            // No status filter — all tasks for the client
        } else if (all === 'true') {
            const allowedStatuses = ['WAITING FOR APPROVAL', 'CONTENT APPROVED', 'SHOOT DONE', 'EDITING IN PROGRESS', 'EDITED', 'DESIGNING IN PROGRESS', 'DESIGNING COMPLETED', 'WAITING FOR FINAL APPROVAL', 'APPROVED', 'WAITING FOR POSTING', 'POSTED'];
            filteredData = filteredData.filter(item => allowedStatuses.includes(item.status));
        } else if (status) {
            filteredData = filteredData.filter(item => item.status === status);
        } else {
            filteredData = filteredData.filter(item => item.status === 'CONTENT APPROVED');
        }

        res.json(filteredData);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// PH: Clients list
app.get('/api/ph/clients', requireRoles(PH_ROLES), async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('clients')
            .select('id, company_name, employee_id, reel_employee_id, post_employee_id, writer_employee_id, batch_type, team_lead:team_lead_id (name)')
            .eq('is_active', true)
            .eq('is_deleted', false)
            .order('company_name');

        if (error) return res.status(500).json({ error: error.message });
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// PH: Content Details
app.get('/api/ph/content/:id', requireRoles(PH_ROLES), async (req, res) => {
    const { id } = req.params;
    const { asOfDate, view_only } = req.query;
    try {
        const { data: itemData, error: itemError } = await fetchContentOrFreelancerItem(id);
        
        if (itemError || !itemData) {
            return res.status(500).json({ error: itemError?.message || 'Item not found' });
        }

        const productionStatuses = ['WAITING FOR APPROVAL', 'CONTENT APPROVED', 'SHOOT DONE', 'EDITING IN PROGRESS', 'EDITED', 'DESIGNING IN PROGRESS', 'DESIGNING COMPLETED', 'WAITING FOR FINAL APPROVAL', 'APPROVED', 'WAITING FOR POSTING', 'POSTED'];
        if (view_only !== 'true' && !productionStatuses.includes(itemData.status)) {
            return res.status(403).json({ error: 'Access denied: Content is not yet in production phase.' });
        }

        const { data: logsData } = await supabase
            .from('status_logs')
            .select(`*, users:changed_by (name, role_identifier)`)
            .eq('item_id', id)
            .order('changed_at', { ascending: false });

        const transformedItem = await applyHistoricalStatus(itemData, asOfDate);
        res.json({ item: transformedItem, currentItem: itemData, history: logsData || [] });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// PH: Update Content Status (Now with expanded powers up to WAITING FOR APPROVAL)
app.patch('/api/ph/content/:id/status', requireRoles(PH_ROLES), async (req, res) => {
    const { id } = req.params;
    const { status, new_status, note, changed_by } = req.body;
    const finalStatus = new_status || status;

    if (!finalStatus) {
        return res.status(400).json({ error: 'Missing new status' });
    }

    try {
        // Support both standard content and freelancer tasks
        const { data: item, error: fetchError, table } = await fetchContentOrFreelancerItem(id);

        if (fetchError || !item) {
            console.error('[PH StatusUpdate] Fetch error:', fetchError);
            return res.status(404).json({ error: 'Item not found' });
        }

        const flow = STATUS_FLOWS[item.content_type] || [];
        const currentIndex = flow.indexOf(item.status);
        const targetIdx = flow.indexOf(finalStatus);
        
        const startIdx = flow.indexOf('CONTENT APPROVED');
        const limitIdx = flow.indexOf('WAITING FOR FINAL APPROVAL');

        // 1. Basic transition validation
        if (targetIdx === -1) {
            return res.status(400).json({ error: `Invalid status "${finalStatus}" for content type ${item.content_type}` });
        }

        if (targetIdx !== currentIndex + 1) {
            return res.status(400).json({ 
                error: `Invalid transition. PH can only advance one step at a time. Next status should be: ${flow[currentIndex + 1] || 'None'}` 
            });
        }

        // 2. PH Authority Boundaries
        // PH job starts only after "CONTENT APPROVED" (Stage 1 Approval)
        if (currentIndex < startIdx) {
            return res.status(403).json({ error: 'Production Head authority starts only after CONTENT APPROVED' });
        }

        // PH job ends at "WAITING FOR FINAL APPROVAL" (Stage 2 Approval)
        // Exception: Allow PH to transition from WAITING FOR POSTING to POSTED
        const isWaitingForPostingTransition = item.status === 'WAITING FOR POSTING' && finalStatus === 'POSTED';
        if (!isWaitingForPostingTransition && targetIdx > limitIdx && limitIdx !== -1) {
            return res.status(403).json({ error: 'Production Head authority ends at WAITING FOR FINAL APPROVAL' });
        }

        // 2.5 Auto-assign employee if transitioning to production work
        let autoAssignedId = null;
        const employeeThresholds = { 'Reel': 'SHOOT DONE', 'YouTube': 'SHOOT DONE', 'Post': 'CONTENT APPROVED' };
        const threshold = employeeThresholds[item.content_type];
        
        if (threshold && finalStatus === threshold) {
            const { data: client } = await supabase
                .from('clients')
                .select('employee_id, reel_employee_id, post_employee_id')
                .eq('id', item.client_id)
                .single();
            let employeeId = null;
            if (client) {
                if (['Reel', 'YouTube'].includes(item.content_type)) {
                    employeeId = client.reel_employee_id || client.employee_id;
                } else if (item.content_type === 'Post') {
                    employeeId = client.post_employee_id || client.employee_id;
                } else {
                    employeeId = client.employee_id;
                }
            }
            if (employeeId) {
                autoAssignedId = employeeId;
                console.log(`[PH StatusUpdate] Auto-assigning item ${id} to employee ${autoAssignedId}`);
            }
        }

        // 3. Perform update in the correct table
        const updatePayload = { status: finalStatus, updated_at: new Date().toISOString() };
        if (autoAssignedId) {
            updatePayload.assigned_to = autoAssignedId;
            updatePayload.assigned_at = new Date().toISOString();
            updatePayload.employee_task_status = 'PENDING';
        }

        const { data: updatedData, error: updateError } = await supabase
            .from(table)
            .update(updatePayload)
            .eq('id', id)
            .select();

        if (updateError || !updatedData || updatedData.length === 0) {
            console.error('[PH StatusUpdate] Update error:', updateError);
            return res.status(500).json({ error: 'Failed to update status' });
        }

        // 4. Log the change
        const { error: logError } = await supabase.from('status_logs').insert([{
            item_id: id,
            old_status: item.status,
            new_status: finalStatus,
            note: note || `Updated to ${finalStatus} by Production Head`,
            changed_by: changed_by || req.user.id
        }]);

        if (logError) console.warn('[PH StatusUpdate] Log error:', logError.message);

        await invalidateContentCaches(updatedData[0], item);

        res.json({ message: 'Success', status: finalStatus });
    } catch (err) {
        console.error('[PH StatusUpdate] Exception:', err);
        res.status(500).json({ error: err.message });
    }
});

// PH: Undo Status Change (Generalized)
app.post('/api/ph/content/:id/undo', requireRoles(PH_ROLES), async (req, res) => {
    const { id } = req.params;
    try {
        const { data: item, error: fetchError, table } = await fetchContentOrFreelancerItem(id);
        if (fetchError || !item) return res.status(404).json({ error: 'Item not found' });

        const { data: latestLog, error: logFetchError } = await supabase
            .from('status_logs')
            .select('*')
            .eq('item_id', id)
            .order('changed_at', { ascending: false })
            .limit(1)
            .single();

        if (logFetchError || !latestLog) return res.status(404).json({ error: 'No history found' });

        const { data: updatedData, error: revertError } = await supabase
            .from(table)
            .update({ status: latestLog.old_status, updated_at: new Date().toISOString() })
            .eq('id', id)
            .select();

        if (revertError || !updatedData || updatedData.length === 0) return res.status(500).json({ error: 'Failed to revert status' });

        await supabase.from('status_logs').delete().eq('log_id', latestLog.log_id);
        await invalidateContentCaches(updatedData[0], item);
        res.json({ message: 'Success', status: latestLog.old_status });
    } catch (error) { res.status(500).json({ error: error.message }); }
});

// PH: Get Employees for Assignment
app.get('/api/ph/employees', requireRoles(PH_ROLES), async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('users')
            .select('user_id, name, email, role_identifier')
            .eq('role', 'EMPLOYEE')
            .order('name');

        if (error) return res.status(500).json({ error: error.message });
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// PH: Assign Employee to Content Item
app.patch('/api/ph/content/:id/assign', requireRoles(PH_ROLES), async (req, res) => {
    const { id } = req.params;
    const { assigned_to } = req.body;

    console.log(`[PH Assign] Request for content ${id}, assign to ${assigned_to}`);

    try {
        const { data: item, error: fetchError } = await supabase
            .from('content_items')
            .select('*')
            .eq('id', id)
            .single();

        if (fetchError || !item) {
            return res.status(404).json({ error: 'Content item not found' });
        }

        const { data, error } = await supabase
            .from('content_items')
            .update({
                assigned_to: assigned_to || null,
                assigned_at: assigned_to ? new Date().toISOString() : null,
                employee_task_status: assigned_to ? 'PENDING' : null
            })
            .eq('id', id)
            .select();

        if (error) {
            console.error('[PH Assign] Supabase Error:', error);
            return res.status(500).json({ error: error.message });
        }

        if (!data || data.length === 0) {
            console.warn(`[PH Assign] No rows updated for ID ${id}`);
            return res.status(404).json({ error: 'Content item not found' });
        }

        console.log(`[PH Assign] Successfully assigned ${id} to ${assigned_to}`);
        await invalidateContentCaches(data[0], item);
        res.json(data[0]);
    } catch (err) {
        console.error('[PH Assign] Exception:', err);
        res.status(500).json({ error: err.message });
    }
});


// PH: Assign Employee to Client (Default Assignment)
app.patch('/api/ph/clients/:id/assign-employee', requireRoles(PH_ROLES), async (req, res) => {
    const { id } = req.params;
    const { employee_id, unassign_id } = req.body;

    console.log(`[PH ClientAssign] Client: ${id}, assign: ${employee_id}, unassign: ${unassign_id}`);

    try {
        let updatePayload = {};
        let targetContentType = null;
        let targetEmployeeId = null;

        if (unassign_id) {
            const { data: user } = await supabase
                .from('users')
                .select('role_identifier')
                .eq('user_id', unassign_id)
                .single();

            const role_identifier = user?.role_identifier;
            if (role_identifier === 'REEL') {
                updatePayload = { reel_employee_id: null };
                targetContentType = ['Reel', 'YouTube'];
            } else if (role_identifier === 'POST') {
                updatePayload = { post_employee_id: null };
                targetContentType = ['Post'];
            } else {
                updatePayload = { employee_id: null };
                targetContentType = null;
            }
            targetEmployeeId = null;
        } else if (employee_id) {
            const { data: user } = await supabase
                .from('users')
                .select('role_identifier')
                .eq('user_id', employee_id)
                .single();

            const role_identifier = user?.role_identifier;
            if (role_identifier === 'REEL') {
                updatePayload = { reel_employee_id: employee_id };
                targetContentType = ['Reel', 'YouTube'];
            } else if (role_identifier === 'POST') {
                updatePayload = { post_employee_id: employee_id };
                targetContentType = ['Post'];
            } else {
                updatePayload = { employee_id: employee_id };
                targetContentType = null;
            }
            targetEmployeeId = employee_id;
        } else {
            return res.status(400).json({ error: 'Either employee_id or unassign_id is required' });
        }

        // 1. Update the client
        const { data, error } = await supabase
            .from('clients')
            .update(updatePayload)
            .eq('id', id)
            .select();

        if (error) {
            console.error('[PH ClientAssign] Supabase Error:', error);
            return res.status(500).json({ error: error.message });
        }

        if (!data || data.length === 0) {
            return res.status(404).json({ error: 'Client not found' });
        }

        // 2. Cascade assignment to content_items of matching content_type
        if (targetContentType) {
            const cascadePayload = {
                assigned_to: targetEmployeeId,
                assigned_at: targetEmployeeId ? new Date().toISOString() : null,
                employee_task_status: targetEmployeeId ? 'PENDING' : null
            };

            const { error: cascadeError } = await supabase
                .from('content_items')
                .update(cascadePayload)
                .eq('client_id', id)
                .in('content_type', targetContentType);

            if (cascadeError) {
                console.error('[PH ClientAssign] Cascade task assignment error:', cascadeError.message);
            } else {
                console.log(`[PH ClientAssign] Cascaded assignments to tasks for client ${id} of types ${targetContentType}`);
            }
        }

        myCache.del(["gm_clients", "admin_clients", "ph_clients"]);
        await invalidateClientCaches(id, [employee_id, unassign_id]);
        res.json(data[0]);
    } catch (err) {
        console.error('[PH ClientAssign] Exception:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── Content Head Endpoints ───
const CONTENT_HEAD_ROLES = ['CONTENT HEAD', 'ADMIN', 'GM', 'GENERAL MANAGER', 'COO'];

// CH: Get Content Writers
app.get('/api/content-head/writers', requireRoles(CONTENT_HEAD_ROLES), async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('users')
            .select('user_id, name, email, role_identifier')
            .eq('role', 'EMPLOYEE')
            .eq('role_identifier', 'WRITER')
            .order('name');

        if (error) return res.status(500).json({ error: error.message });
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// CH: Create Content Writer
app.post('/api/content-head/writers', requireRoles(CONTENT_HEAD_ROLES), async (req, res) => {
    const { name, email, password } = req.body;
    if (!name || !email || !password) return res.status(400).json({ error: 'Missing fields' });

    console.log(`[Content Head] Creating new Content Writer: ${email}`);
    const adminClient = getAdminSupabaseClient(req);

    try {
        const { userId: authUserId, created: createdNewAuthUser } = await createOrFetchAuthUser(
            email,
            password,
            { role: 'EMPLOYEE', name, role_identifier: 'WRITER' },
            req
        );

        const { data, error } = await adminClient.from('users').upsert([{
            user_id: authUserId,
            name,
            email,
            password_hash: hashPassword(password),
            role: 'EMPLOYEE',
            role_identifier: 'WRITER'
        }], { onConflict: 'user_id' }).select();

        if (error) {
            console.error(`[Content Head] DB insertion error for ${email}:`, error.message);
            if (createdNewAuthUser && authUserId) {
                const adminClient = getAdminSupabaseClient(req);
                await adminClient.auth.admin.deleteUser(authUserId).catch(() => {});
            }
            return res.status(500).json({ error: error.message });
        }

        myCache.del(["admin_team", "writers_list"]);
        res.json(data[0]);
    } catch (error) {
        console.error(`[Content Head] Crash during creation of ${email}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// CH: Assign Content Writer to Client (and cascade tasks in writing phase)
app.patch('/api/content-head/clients/:id/assign-writer', requireRoles(CONTENT_HEAD_ROLES), async (req, res) => {
    const { id } = req.params;
    const { employee_id, unassign_id } = req.body;

    console.log(`[Content Head ClientAssign] Client: ${id}, assign: ${employee_id}, unassign: ${unassign_id}`);

    try {
        let updatePayload = {};
        let targetEmployeeId = null;

        if (unassign_id) {
            updatePayload = { writer_employee_id: null };
            targetEmployeeId = null;
        } else if (employee_id) {
            updatePayload = { writer_employee_id: employee_id };
            targetEmployeeId = employee_id;
        } else {
            return res.status(400).json({ error: 'Either employee_id or unassign_id is required' });
        }

        // 1. Update the client
        const { data, error } = await supabase
            .from('clients')
            .update(updatePayload)
            .eq('id', id)
            .select();

        if (error) {
            console.error('[Content Head ClientAssign] Supabase Error:', error);
            return res.status(500).json({ error: error.message });
        }

        if (!data || data.length === 0) {
            return res.status(404).json({ error: 'Client not found' });
        }

        // 2. Cascade assignment to content_items in writing phase
        const writingStatuses = ['PENDING', 'CONTENT IN PROGRESS', 'CONTENT READY', 'WAITING FOR APPROVAL'];
        const cascadePayload = {
            assigned_to: targetEmployeeId,
            assigned_at: targetEmployeeId ? new Date().toISOString() : null,
            employee_task_status: targetEmployeeId ? 'PENDING' : null
        };

        const { error: cascadeError } = await supabase
            .from('content_items')
            .update(cascadePayload)
            .eq('client_id', id)
            .in('status', writingStatuses);

        if (cascadeError) {
            console.error('[Content Head ClientAssign] Cascade task assignment error:', cascadeError.message);
        } else {
            console.log(`[Content Head ClientAssign] Cascaded assignments to tasks for client ${id} in writing phase`);
        }

        myCache.del(["gm_clients", "admin_clients", "ph_clients"]);
        await invalidateClientCaches(id, [employee_id, unassign_id]);
        res.json(data[0]);
    } catch (err) {
        console.error('[Content Head ClientAssign] Exception:', err);
        res.status(500).json({ error: err.message });
    }
});

// CH: Delete Content Writer
app.delete('/api/content-head/writers/:id', requireRoles(CONTENT_HEAD_ROLES), async (req, res) => {
    const { id } = req.params;
    console.log(`[Content Head] Delete request for content writer: ${id}`);
    const adminClient = getAdminSupabaseClient(req);

    try {
        // 1. Check if the user is indeed a WRITER to avoid arbitrary deletion
        const { data: userToCheck, error: checkError } = await supabase
            .from('users')
            .select('role, role_identifier')
            .eq('user_id', id)
            .single();

        if (checkError || !userToCheck) {
            return res.status(404).json({ error: 'User not found' });
        }

        if (userToCheck.role !== 'EMPLOYEE' || userToCheck.role_identifier !== 'WRITER') {
            return res.status(403).json({ error: 'Content Head can only delete Content Writers' });
        }

        // 2. Unassign writer from clients across all fields
        await supabase.from('clients').update({ writer_employee_id: null }).eq('writer_employee_id', id);
        await supabase.from('clients').update({ employee_id: null }).eq('employee_id', id);
        await supabase.from('clients').update({ reel_employee_id: null }).eq('reel_employee_id', id);
        await supabase.from('clients').update({ post_employee_id: null }).eq('post_employee_id', id);
        await supabase.from('clients').update({ created_by: null }).eq('created_by', id);

        // 3. Clear assigned_to and created_by in content_items & freelancer_tasks
        await supabase.from('content_items').update({ assigned_to: null, assigned_at: null }).eq('assigned_to', id);
        await supabase.from('content_items').update({ created_by: null }).eq('created_by', id);
        
        await supabase.from('freelancer_tasks').update({ assigned_to: null }).eq('assigned_to', id);
        await supabase.from('freelancer_tasks').update({ created_by: null }).eq('created_by', id);
        await supabase.from('freelancer_tasks').update({ emergency_marked_by: null }).eq('emergency_marked_by', id);

        // 4. Clear references in status_logs & notifications
        await supabase.from('status_logs').update({ changed_by: null }).eq('changed_by', id);
        await supabase.from('notifications').update({ sender_id: null }).eq('sender_id', id);

        // 5. Delete user notifications & notification recipients
        await supabase.from('user_notifications').delete().eq('user_id', id);
        await supabase.from('notification_recipients').delete().eq('user_id', id);

        // 6. Clear emergency logs & user streaks
        await supabase.from('emergency_logs').delete().eq('user_id', id);
        try {
            await supabase.from('user_streaks').delete().eq('user_id', id);
        } catch (sErr) {
            console.warn('[Content Head] user_streaks deletion warning:', sErr.message);
        }

        // Added POC communications cleanup
        await supabase.from('poc_communications').update({ team_lead_id: null }).eq('team_lead_id', id);
        await supabase.from('poc_communications').update({ updated_by: null }).eq('updated_by', id);

        // 7. Delete from Auth (prevents future logins)
        const { error: authError } = await adminClient.auth.admin.deleteUser(id);
        if (authError && authError.message !== 'User not found') {
            console.warn(`[Content Head] Auth deletion notice for ${id}:`, authError.message);
        }

        // 8. Finally delete from users table
        const { error: dbError } = await supabase.from('users').delete().eq('user_id', id);
        if (dbError) {
            console.error(`[Content Head] DB deletion error for ${id}:`, dbError.message);
            return res.status(500).json({ error: `Database error: ${dbError.message}` });
        }

        console.log(`[Content Head] Successfully deleted writer ${id}`);
        myCache.flushAll();
        res.json({ message: 'Content Writer deleted successfully' });
    } catch (error) {
        console.error(`[Content Head] Crash during deletion of ${id}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// ─── Employee Endpoints ───
app.get('/api/employee/tasks', requireRoles(EMPLOYEE_ROLES), async (req, res) => {
    const userId = req.user.id;
    const { month } = req.query;

    const cacheKey = !month ? `dashboard:employee:${userId}:pending` : null;

    try {
        if (cacheKey) {
            const cached = await RedisService.get(cacheKey);
            if (cached !== null && cached !== undefined) {
                return res.json(cached);
            }
        }

        let startDate, endDate;
        if (month) {
            const [year, mon] = String(month).split('-');
            startDate = `${year}-${mon}-01T00:00:00`;
            const lastDay = new Date(parseInt(year), parseInt(mon), 0).getDate();
            endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}T23:59:59`;
        } else {
            const now = new Date();
            const currentYear = now.getFullYear();
            const currentMonth = now.getMonth() + 1;
            startDate = `${currentYear}-${String(currentMonth).padStart(2, '0')}-01T00:00:00`;
            endDate = null; // For dashboard, we want current month + pending
        }

        // Get employee's specialization
        const { data: user } = await supabase
            .from('users')
            .select('role_identifier')
            .eq('user_id', userId)
            .single();

        const role_identifier = user?.role_identifier;

        const employeeTriggerStatuses = (role_identifier === 'WRITER') 
            ? ['PENDING', 'CONTENT IN PROGRESS', 'CONTENT READY', 'WAITING FOR APPROVAL']
            : [
                'CONTENT APPROVED', 'SHOOT DONE', 'EDITING IN PROGRESS', 'EDITED', 
                'DESIGNING IN PROGRESS', 'DESIGNING COMPLETED',
                'WAITING FOR FINAL APPROVAL', 'APPROVED', 
                'WAITING FOR POSTING', 'POSTED'
            ];

        // Step 1: Fetch clients assigned to this employee
        let clientQuery = supabase.from('clients').select('id');
        if (role_identifier === 'REEL') {
            clientQuery = clientQuery.eq('reel_employee_id', userId);
        } else if (role_identifier === 'POST') {
            clientQuery = clientQuery.eq('post_employee_id', userId);
        } else if (role_identifier === 'WRITER') {
            clientQuery = clientQuery.eq('writer_employee_id', userId);
        } else {
            clientQuery = clientQuery.or(`employee_id.eq.${userId},reel_employee_id.eq.${userId},post_employee_id.eq.${userId},writer_employee_id.eq.${userId}`);
        }

        const { data: clients, error: clientsError } = await clientQuery;

        if (clientsError) {
            console.error('[EmployeeTasks] Clients Query Error:', clientsError.message);
            return res.status(500).json({ error: clientsError.message });
        }

        const clientIds = (clients || []).map(c => c.id);

        // Step 2: Fetch Content Items
        let contentQuery = supabase
            .from('content_items')
            .select(`*, clients!inner(company_name, employee_id, reel_employee_id, post_employee_id, writer_employee_id)`)
            .in('status', employeeTriggerStatuses);

        if (role_identifier === 'REEL') {
            contentQuery = contentQuery.in('content_type', ['Reel', 'YouTube']);
        } else if (role_identifier === 'POST') {
            contentQuery = contentQuery.eq('content_type', 'Post');
        }

        if (clientIds.length > 0) {
            contentQuery = contentQuery.in('client_id', clientIds);
        } else {
            contentQuery = contentQuery.eq('assigned_to', userId);
        }

        if (month) {
            contentQuery = contentQuery.gte('scheduled_datetime', startDate).lte('scheduled_datetime', endDate);
        } else {
            contentQuery = contentQuery.or(`scheduled_datetime.gte.${startDate},employee_task_status.eq.PENDING`);
        }

        const { data: contentData, error: contentError } = await contentQuery;
        if (contentError) throw contentError;

        // Fetch Freelancer Tasks
        let freelancerQuery = supabase
            .from('freelancer_tasks')
            .select(`*`)
            .eq('assigned_to', userId);

        if (month) {
            freelancerQuery = freelancerQuery.gte('scheduled_datetime', startDate).lte('scheduled_datetime', endDate);
        } else {
            freelancerQuery = freelancerQuery.or(`scheduled_datetime.gte.${startDate},employee_task_status.eq.PENDING`);
        }

        const { data: freelancerData, error: freelancerError } = await freelancerQuery;
        if (freelancerError) throw freelancerError;

        // Merge and normalize
        const combined = [
            ...(contentData || []).map(item => ({ ...item, is_freelancer_task: false })),
            ...(freelancerData || []).map(item => ({ ...item, is_freelancer_task: true, clients: { company_name: 'Freelancer Task' } }))
        ];

        // Final Sort
        combined.sort((a, b) => new Date(a.scheduled_datetime).getTime() - new Date(b.scheduled_datetime).getTime());

        if (cacheKey) {
            await RedisService.set(cacheKey, combined, 300); // 5 minutes TTL
        }
        res.json(combined);
    } catch (err) {
        console.error('[EmployeeTasks] Combined Fetch Error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

app.patch('/api/employee/tasks/:id/status', requireRoles(EMPLOYEE_ROLES), async (req, res) => {
    const { id } = req.params;
    const { status, general_status, note } = req.body;
    const userId = req.user.id;

    try {
        const { data: item, error: fetchError, table } = await fetchContentOrFreelancerItem(id);

        if (fetchError || !item) return res.status(404).json({ error: 'Task not found' });
        
        // Authorization check
        // Allow if: directly assigned, OR client-level assignment matches (reel/post/writer employee), OR admin
        const isDirectlyAssigned = item.assigned_to === userId;
        const clientData = item.clients;
        const contentType = (item.content_type || '').toUpperCase();
        const isReelEmployee = clientData?.reel_employee_id === userId && (contentType === 'REEL' || contentType === 'YOUTUBE');
        const isPostEmployee = clientData?.post_employee_id === userId && contentType === 'POST';
        const isWriterEmployee = clientData?.writer_employee_id === userId;
        const isClientEmployee = clientData?.employee_id === userId;
        const isAdmin = req.resolvedRole === 'ADMIN';

        if (!isDirectlyAssigned && !isReelEmployee && !isPostEmployee && !isWriterEmployee && !isClientEmployee && !isAdmin) {
            console.warn(`[EmployeeTasks] Auth denied: user ${userId} tried to update task ${id} (assigned_to: ${item.assigned_to}, reel_emp: ${clientData?.reel_employee_id}, post_emp: ${clientData?.post_employee_id}, writer_emp: ${clientData?.writer_employee_id})`);
            return res.status(403).json({ error: 'Unauthorized' });
        }

        const updatePayload = {};
        if (status !== undefined) {
            updatePayload.employee_task_status = status;
        }
        if (general_status !== undefined) {
            updatePayload.status = general_status;
        }

        const { data, error } = await supabase
            .from(table)
            .update(updatePayload)
            .eq('id', id)
            .select();

        if (error) return res.status(500).json({ error: error.message });

        const updatedItem = data[0];

        // Insert to status_logs if table is content_items AND (note is provided OR general_status changed)
        if (table === 'content_items') {
            const oldStatus = item.status;
            const newStatus = general_status || item.status;
            if (note || oldStatus !== newStatus) {
                const logData = {
                    item_id: id,
                    old_status: oldStatus,
                    new_status: newStatus,
                    note: note || null,
                    changed_by: userId,
                    changed_at: new Date().toISOString()
                };
                await supabase.from('status_logs').insert([logData]);
            }
        }

        await invalidateContentCaches(updatedItem, item);
        res.json(updatedItem);
    } catch (err) {
        console.error('[EmployeeTasks] Status Update Error:', err.message);
        res.status(500).json({ error: err.message });
    }
});
// ─── Team Lead Endpoints ───
app.get('/api/tl/clients', requireRoles(TL_ROLES), async (req, res) => {
    const { tlId } = req.query;
    console.log('Fetching TL clients for ID:', tlId);

    if (!tlId) return res.status(400).json({ error: 'Missing tlId' });

    const { data, error } = await supabase
        .from('clients')
        .select('*, team_lead:team_lead_id (name)')
        .eq('team_lead_id', tlId)
        .eq('is_active', true)
        .eq('is_deleted', false)
        .order('company_name');

    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

app.get('/api/tl/calendar', requireRoles(TL_ROLES), async (req, res) => {
    const { client_id, month, tlId } = req.query;
    const requesterRole = req.resolvedRole;

    console.log(`[TL Calendar] Fetching for client ${client_id}, month ${month}, TL ${tlId} | Requested by: ${req.user.id} (${requesterRole})`);

    if (!client_id || !month || !tlId) {
        return res.status(400).json({ error: 'Missing client_id, month, or tlId' });
    }

    if (client_id === 'all') {
        return res.json([]);
    }

    // Verify TL manages this client (bypass for Admin, GM, COO)
    const isAdminOrManagement = ['ADMIN', 'GM', 'GENERAL MANAGER', 'COO'].includes(requesterRole);
    
    if (!isAdminOrManagement) {
        const { data: client, error: clientError } = await supabase
            .from('clients')
            .select('id')
            .eq('id', client_id)
            .eq('team_lead_id', tlId)
            .single();

        if (clientError || !client) {
            console.warn(`[TL Calendar] Access denied for TL ${tlId} on client ${client_id}`);
            return res.status(403).json({ error: 'Access denied: You do not manage this client' });
        }
    }

    try {
        const data = await fetchClientCalendarData(client_id, month);
        res.json(data);
    } catch (error) {
        console.error('[TL Calendar] Error:', error.message);
        return res.status(500).json({ error: error.message });
    }
});

// ─── Team Lead: Content Management ───
app.get('/api/tl/clients-duplicate', requireRoles(TL_ROLES), async (req, res) => {
    const { tlId } = req.query;
    if (!tlId) return res.status(400).json({ error: 'tlId is required' });

    const { data, error } = await supabase
        .from('clients')
        .select('*')
        .eq('team_lead_id', tlId)
        .eq('is_deleted', false);

    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

app.get('/api/tl/calendar-duplicate', requireRoles(TL_ROLES), async (req, res) => {
    const { client_id, month, tlId } = req.query;
    const requesterRole = req.resolvedRole;

    if (!client_id || !month || !tlId) return res.status(400).json({ error: 'Missing parameters' });

    if (client_id === 'all') return res.json([]);

    const isAdminOrManagement = ['ADMIN', 'GM', 'GENERAL MANAGER', 'COO'].includes(requesterRole);

    if (!isAdminOrManagement) {
        // Verify client belongs to this TL
        const { data: client, error: clientError } = await supabase
            .from('clients')
            .select('id')
            .eq('id', client_id)
            .eq('team_lead_id', tlId)
            .single();

        if (clientError || !client) {
            return res.status(403).json({ error: 'Unauthorized or client not found' });
        }
    }

    const [year, mon] = String(month).split('-');
    const startDate = `${year}-${mon}-01T00:00:00`;
    const lastDay = new Date(parseInt(year), parseInt(mon), 0).getDate();
    const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}T23:59:59`;

    const { data, error } = await supabase
        .from('content_items')
        .select('*')
        .eq('client_id', client_id)
        .gte('scheduled_datetime', startDate)
        .lte('scheduled_datetime', endDate)
        .order('scheduled_datetime');

    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

app.get('/api/tl/master-calendar', requireRoles(TL_ROLES), async (req, res) => {
    const { month, tlId, client_id, content_type, asOfDate } = req.query;
    console.log(`Fetching master calendar for month ${month}, TL ${tlId}, Client ${client_id}`);

    if (!month || !tlId) return res.status(400).json({ error: 'Missing month or tlId' });

    // Get all clients for this TL
    const { data: clients, error: clientsError } = await supabase
        .from('clients')
        .select('id')
        .eq('team_lead_id', tlId);

    if (clientsError) return res.status(500).json({ error: clientsError.message });
    
    // We continue even if clients is empty, as we might want to see freelancers
    const clientIds = (clients || []).map(c => c.id);

    const [year, mon] = String(month).split('-');
    const startDate = `${year}-${mon}-01T00:00:00`;
    const lastDay = new Date(parseInt(year), parseInt(mon), 0).getDate();
    const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}T23:59:59`;

    try {
        const data = await fetchCombinedCalendarData(startDate, endDate, client_id, content_type, clientIds);
        const transformedData = await applyHistoricalStatus(data, asOfDate);
        res.json(transformedData);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ─── POC Communication (Team Lead + GM) ───
const POC_SELECT_BASE = 'id, team_lead_id, note_date, note_text, created_at, users:team_lead_id (name, role_identifier)';
const POC_SELECT_WITH_CLIENT = `${POC_SELECT_BASE}, client_id, clients:client_id (company_name)`;
const isMissingPocClientColumn = (error) => {
    const message = `${error?.message || ''} ${error?.details || ''}`.toLowerCase();
    return message.includes('client_id') && (
        message.includes('does not exist') ||
        message.includes('could not find') ||
        message.includes('relationship')
    );
};

app.get('/api/tl/poc-notes', requireRoles(TL_ROLES), async (req, res) => {
    const { month, tlId, client_id } = req.query;
    if (!month || !tlId) return res.status(400).json({ error: 'Missing month or tlId' });

    const [year, mon] = String(month).split('-');
    const startDate = `${year}-${mon}-01`;
    const lastDay = new Date(parseInt(year), parseInt(mon), 0).getDate();
    const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}`;

    let query = supabase
        .from('poc_communications')
        .select(POC_SELECT_WITH_CLIENT)
        .eq('team_lead_id', tlId)
        .gte('note_date', startDate)
        .lte('note_date', endDate)
        .order('note_date', { ascending: true })
        .order('created_at', { ascending: false });

    if (client_id) {
        query = query.eq('client_id', client_id);
    }

    const { data, error } = await query;
    if (error) {
        if (isMissingPocClientColumn(error)) {
            if (client_id) return res.json([]);

            const { data: fallbackData, error: fallbackError } = await supabase
                .from('poc_communications')
                .select(POC_SELECT_BASE)
                .eq('team_lead_id', tlId)
                .gte('note_date', startDate)
                .lte('note_date', endDate)
                .order('note_date', { ascending: true })
                .order('created_at', { ascending: false });

            if (fallbackError) return res.status(500).json({ error: fallbackError.message });
            return res.json(fallbackData || []);
        }

        return res.status(500).json({ error: error.message });
    }
    res.json(data || []);
});

app.post('/api/tl/poc-notes', requireRoles(TL_ROLES), async (req, res) => {
    const { tlId, client_id, note_date, note_text } = req.body;
    if (!tlId || !client_id || !note_date || !note_text?.trim()) {
        return res.status(400).json({ error: 'tlId, client_id, note_date and note_text are required' });
    }

    const { data: client, error: clientError } = await supabase
        .from('clients')
        .select('id')
        .eq('id', client_id)
        .eq('team_lead_id', tlId)
        .eq('is_deleted', false)
        .single();

    if (clientError || !client) {
        return res.status(403).json({ error: 'Client is not assigned to this team lead' });
    }

    const insertPayload = {
        team_lead_id: tlId,
        client_id,
        note_date,
        note_text: note_text.trim()
    };

    const { data, error } = await supabase
        .from('poc_communications')
        .insert([insertPayload])
        .select(POC_SELECT_WITH_CLIENT)
        .single();

    if (error) {
        if (isMissingPocClientColumn(error)) {
            const { client_id: _clientId, ...legacyPayload } = insertPayload;
            const { data: fallbackData, error: fallbackError } = await supabase
                .from('poc_communications')
                .insert([legacyPayload])
                .select(POC_SELECT_BASE)
                .single();

            if (fallbackError) return res.status(500).json({ error: fallbackError.message });
            return res.json(fallbackData);
        }

        return res.status(500).json({ error: error.message });
    }
    res.json(data);
});

app.put('/api/tl/poc-notes/:id', requireRoles(TL_ROLES), async (req, res) => {
    const { id } = req.params;
    const { note_text, actor_id } = req.body;
    if (!note_text?.trim()) {
        return res.status(400).json({ error: 'note_text is required' });
    }

    try {
        // 1. Fetch current note to build history log
        const { data: currentNote, error: fetchError } = await supabase
            .from('poc_communications')
            .select('*')
            .eq('id', id)
            .single();

        if (fetchError || !currentNote) {
            return res.status(404).json({ error: 'POC note not found' });
        }

        // 2. Build history payload
        const oldHistory = Array.isArray(currentNote.history) ? currentNote.history : [];
        const newHistoryItem = {
            note_text: currentNote.note_text,
            updated_at: currentNote.updated_at || currentNote.created_at,
            updated_by: currentNote.updated_by || currentNote.team_lead_id
        };
        const updatedHistory = [...oldHistory, newHistoryItem];

        // 3. Update the note
        const { data, error } = await supabase
            .from('poc_communications')
            .update({
                note_text: note_text.trim(),
                updated_at: new Date().toISOString(),
                updated_by: actor_id || currentNote.team_lead_id,
                history: updatedHistory
            })
            .eq('id', id)
            .select(POC_SELECT_WITH_CLIENT)
            .single();

        if (error) {
            if (isMissingPocClientColumn(error)) {
                // Try fallback select if client column select fails
                const { data: fallbackData, error: fallbackError } = await supabase
                    .from('poc_communications')
                    .update({
                        note_text: note_text.trim(),
                        updated_at: new Date().toISOString(),
                        updated_by: actor_id || currentNote.team_lead_id,
                        history: updatedHistory
                    })
                    .eq('id', id)
                    .select(POC_SELECT_BASE)
                    .single();
                if (fallbackError) return res.status(500).json({ error: fallbackError.message });
                return res.json(fallbackData);
            }
            return res.status(500).json({ error: error.message });
        }

        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/tl/poc-notes/:id', requireRoles(TL_ROLES), async (req, res) => {
    const { id } = req.params;
    try {
        const { error } = await supabase
            .from('poc_communications')
            .delete()
            .eq('id', id);

        if (error) {
            return res.status(500).json({ error: error.message });
        }
        res.json({ message: 'POC note deleted successfully' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/tl/content/:id/undo-status', requireRoles(TL_ROLES), async (req, res) => {
    const { id } = req.params;
    try {
        const { data: latestLog, error: logFetchError } = await supabase
            .from('status_logs')
            .select('*')
            .eq('item_id', id)
            .order('changed_at', { ascending: false })
            .limit(1)
            .single();

        if (logFetchError || !latestLog) {
            return res.status(404).json({ error: 'No status history found to undo' });
        }

        const { error: revertError } = await supabase
            .from('content_items')
            .update({ status: latestLog.old_status, updated_at: new Date().toISOString() })
            .eq('id', id);

        if (revertError) {
            return res.status(500).json({ error: 'Failed to revert status' });
        }

        await supabase.from('status_logs').delete().eq('log_id', latestLog.log_id);

        res.json({ message: 'Status reverted successfully', previous_status: latestLog.old_status });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/gm/poc-notes', requireRoles(GM_ROLES), async (req, res) => {
    const { month, team_lead_id, client_id } = req.query;
    if (!month) return res.status(400).json({ error: 'Missing month' });

    const [year, mon] = String(month).split('-');
    const startDate = `${year}-${mon}-01`;
    const lastDay = new Date(parseInt(year), parseInt(mon), 0).getDate();
    const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}`;

    let query = supabase
        .from('poc_communications')
        .select(POC_SELECT_WITH_CLIENT)
        .gte('note_date', startDate)
        .lte('note_date', endDate)
        .order('note_date', { ascending: true })
        .order('created_at', { ascending: false });

    if (team_lead_id) {
        query = query.eq('team_lead_id', team_lead_id);
    }

    if (client_id) {
        query = query.eq('client_id', client_id);
    }

    const { data, error } = await query;
    if (error) {
        if (isMissingPocClientColumn(error)) {
            if (client_id) return res.json([]);

            let fallbackQuery = supabase
                .from('poc_communications')
                .select(POC_SELECT_BASE)
                .gte('note_date', startDate)
                .lte('note_date', endDate)
                .order('note_date', { ascending: true })
                .order('created_at', { ascending: false });

            if (team_lead_id) {
                fallbackQuery = fallbackQuery.eq('team_lead_id', team_lead_id);
            }

            const { data: fallbackData, error: fallbackError } = await fallbackQuery;
            if (fallbackError) return res.status(500).json({ error: fallbackError.message });
            return res.json(fallbackData || []);
        }

        return res.status(500).json({ error: error.message });
    }
    res.json(data || []);
});

// ─── Posting Team Endpoints ───

app.get('/api/posting/today', requireRoles(POSTING_ROLES), async (req, res) => {
    try {
        const now = new Date();
        const year = now.getFullYear();
        const mon = String(now.getMonth() + 1).padStart(2, '0');
        const day = String(now.getDate()).padStart(2, '0');
        const startDate = `${year}-${mon}-${day}T00:00:00`;
        const endDate = `${year}-${mon}-${day}T23:59:59`;

        const { data, error } = await supabase
            .from('content_items')
            .select(`*, clients (company_name, team_lead:team_lead_id (name))`)
            .in('status', ['WAITING FOR POSTING', 'POSTED'])
            .gte('scheduled_datetime', startDate)
            .lte('scheduled_datetime', endDate)
            .order('scheduled_datetime');

        if (error) return res.status(500).json({ error: error.message });
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Posting Team: Client Calendar (filtered to WAITING FOR POSTING only)
app.get('/api/posting/calendar', requireRoles(POSTING_ROLES), async (req, res) => {
    const { client_id, month, status, all } = req.query;
    if (!client_id || !month) return res.status(400).json({ error: 'Missing client_id or month' });

    try {
        const data = await fetchClientCalendarData(client_id, month);

        let filteredData = data;
        // Strictly filter by status unless 'all' is explicitly requested
        if (all === 'true') {
            // No status filter
        } else if (status) {
            filteredData = filteredData.filter(item => item.status === status);
        } else {
            filteredData = filteredData.filter(item => item.status === 'WAITING FOR POSTING');
        }

        res.json(filteredData);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Posting Team: Master Calendar (filtered to WAITING FOR POSTING only)
app.get('/api/posting/master-calendar', requireRoles(POSTING_ROLES), async (req, res) => {
    const { month, client_id, status, all, asOfDate } = req.query;
    if (!month) return res.status(400).json({ error: 'Missing month' });

    const [year, mon] = String(month).split('-');
    const startDate = `${year}-${mon}-01T00:00:00`;
    const lastDay = new Date(parseInt(year), parseInt(mon), 0).getDate();
    const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}T23:59:59`;

    try {
        let statuses = null;
        if (all === 'true') {
            statuses = null; // No status filter
        } else if (status) {
            statuses = [status];
        } else {
            statuses = ['WAITING FOR POSTING'];
        }

        const data = await fetchCombinedCalendarData(startDate, endDate, client_id, null, null, statuses);
        const transformedData = await applyHistoricalStatus(data, asOfDate);
        res.json(transformedData);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Posting Team: Clients list (for calendar dropdown)
app.get('/api/posting/clients', requireRoles(POSTING_ROLES), async (req, res) => {
    const { data, error } = await supabase
        .from('clients')
        .select('id, company_name, posts_per_month, reels_per_month, team_lead:team_lead_id (name)')
        .eq('is_active', true)
        .eq('is_deleted', false)
        .order('company_name');

    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

// Posting Team: Content Details (for status history)
app.get('/api/posting/content/:id', requireRoles(POSTING_ROLES), async (req, res) => {
    const { id } = req.params;
    const { asOfDate } = req.query;
    try {
        const { data: itemData, error: itemError } = await fetchContentOrFreelancerItem(id);
        
        if (itemError || !itemData) {
            return res.status(500).json({ error: itemError?.message || 'Item not found' });
        }

        const { data: logsData } = await supabase
            .from('status_logs')
            .select(`*, users:changed_by (name, role_identifier)`)
            .eq('item_id', id)
            .order('changed_at', { ascending: false });

        const transformedItem = await applyHistoricalStatus(itemData, asOfDate);
        res.json({ item: transformedItem, currentItem: itemData, history: logsData || [] });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.patch('/api/posting/content/:id/status', requireRoles(POSTING_ROLES), async (req, res) => {
    const { id } = req.params;
    const { new_status, note, changed_by } = req.body;
    try {
        const { data: item, error: fetchError } = await supabase.from('content_items').select('*').eq('id', id).single();
        if (fetchError || !item) return res.status(404).json({ error: 'Item not found' });

        const { data: updatedData, error: updateError } = await supabase.from('content_items').update({ status: new_status, updated_at: new Date().toISOString() }).eq('id', id).select();
        if (updateError || !updatedData || updatedData.length === 0) return res.status(500).json({ error: 'Failed to update status' });

        await supabase.from('status_logs').insert([{ item_id: id, old_status: item.status, new_status: new_status, note: note || null, changed_by: changed_by || req.user.id }]);
        await invalidateContentCaches(updatedData[0], item);
        res.json({ message: 'Status updated successfully' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Posting Team: Mark as Posted (ONLY allowed transition)
app.patch('/api/posting/content/:id/post', requireRoles(POSTING_ROLES), async (req, res) => {
    const { id } = req.params;
    const { changed_by } = req.body;

    try {
        // Fetch current item
        const { data: item, error: fetchError } = await supabase
            .from('content_items')
            .select('*')
            .eq('id', id)
            .single();

        if (fetchError || !item) {
            return res.status(404).json({ error: 'Item not found' });
        }

        // CRITICAL: Only allow WAITING FOR POSTING → POSTED
        if (item.status !== 'WAITING FOR POSTING') {
            return res.status(400).json({
                error: `Invalid transition. Current status is "${item.status}". Only items with "WAITING FOR POSTING" can be marked as posted.`
            });
        }

        // Update status to POSTED with timestamp
        const { data: updatedData, error: updateError } = await supabase
            .from('content_items')
            .update({
                status: 'POSTED',
                updated_at: new Date().toISOString()
            })
            .eq('id', id)
            .select();

        if (updateError || !updatedData || updatedData.length === 0) {
            return res.status(500).json({ error: 'Failed to update status' });
        }

        // Log the status change
        const { error: logError } = await supabase.from('status_logs').insert([{
            item_id: id,
            old_status: 'WAITING FOR POSTING',
            new_status: 'POSTED',
            changed_by: changed_by || null,
            note: 'Marked as posted by Posting Team'
        }]);

        if (logError) {
            console.error('[PostingTeam] Log error:', logError);
        }

        await invalidateContentCaches(updatedData[0], item);

        res.json({ message: 'Content marked as POSTED successfully' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Posting Team: Undo Posted (Rollback)
app.post('/api/posting/content/:id/undo', requireRoles(POSTING_ROLES), async (req, res) => {
    const { id } = req.params;
    try {
        const { data: item, error: fetchError } = await supabase.from('content_items').select('*').eq('id', id).single();
        if (fetchError || !item) return res.status(404).json({ error: 'Item not found' });

        const { data: latestLog, error: logFetchError } = await supabase
            .from('status_logs')
            .select('*')
            .eq('item_id', id)
            .eq('new_status', 'POSTED')
            .order('changed_at', { ascending: false })
            .limit(1)
            .single();

        if (logFetchError || !latestLog) return res.status(404).json({ error: 'No recent posting history found' });

        const { data: updatedData, error: revertError } = await supabase
            .from('content_items')
            .update({ status: 'WAITING FOR POSTING', updated_at: new Date().toISOString() })
            .eq('id', id)
            .select();

        if (revertError || !updatedData || updatedData.length === 0) return res.status(500).json({ error: 'Failed to revert status' });

        await supabase.from('status_logs').delete().eq('log_id', latestLog.log_id);
        await invalidateContentCaches(updatedData[0], item);
        res.json({ message: 'Success', status: 'WAITING FOR POSTING' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ─── Notifications ───

// Send Notification (Admin or GM only)
app.post('/api/notifications/send', async (req, res) => {
    try {
        const { title, message, type, target } = req.body;
        const sender = req.user; // from authenticateUser
        const normalizedType = (type || 'INFO').toString().toUpperCase();

        if (!title || !message || !target?.type) {
            return res.status(400).json({ error: 'title, message and target are required' });
        }
        if (!['INFO', 'WARNING', 'URGENT'].includes(normalizedType)) {
            return res.status(400).json({ error: 'Invalid notification type' });
        }

        // Check sender role
        const { data: senderData, error: senderError } = await supabase
            .from('users')
            .select('role, role_identifier')
            .eq('user_id', sender.id)
            .single();

        if (senderError || !senderData) {
            return res.status(401).json({ error: 'Sender role not found' });
        }

        const senderRole = normalizeRole(senderData.role);
        const senderRoleIdentifier = normalizeRole(senderData.role_identifier);
        const isAdmin = senderRole === 'ADMIN';
        const isGM = senderRole === 'GENERAL MANAGER' || senderRole === 'GM' || senderRoleIdentifier === 'GM' || senderRoleIdentifier === 'GENERAL MANAGER' || senderRole === 'COO' || senderRoleIdentifier === 'COO' || senderRole === 'MANAGER' || senderRoleIdentifier === 'MANAGER';

        if (!isAdmin && !isGM) {
            return res.status(403).json({ error: 'Unauthorized to send notifications' });
        }

        const targetType = target.type.toString().toUpperCase();
        const targetValue = target.value;

        if (isGM) {
            if (targetType === 'ROLE') {
                const normalizedTargetRole = normalizeRole(targetValue);
                const allowedRoles = ['TEAM LEAD', 'POSTING TEAM'];
                if (!allowedRoles.includes(normalizedTargetRole)) {
                    return res.status(403).json({ error: 'GM can only notify Team Leads and Posting Team' });
                }
            } else if (targetType === 'ROLE_IDENTIFIER') {
                const normalizedIdentifier = normalizeRole(targetValue);
                if (!normalizedIdentifier.startsWith('TL') && !['TEAM LEAD', 'TL'].includes(normalizedIdentifier)) {
                    return res.status(403).json({ error: 'GM can only target Team Lead role identifiers' });
                }
            } else if (targetType === 'USER') {
                const { data: receiver } = await supabase
                    .from('users')
                    .select('role, role_identifier')
                    .eq('user_id', targetValue)
                    .single();
                const receiverRole = normalizeRole(receiver?.role);
                const receiverIdentifier = normalizeRole(receiver?.role_identifier);
                const allowedDirectTargets = receiverRole === 'TEAM LEAD'
                    || receiverRole === 'POSTING TEAM'
                    || receiverRole.startsWith('TL')
                    || receiverIdentifier.startsWith('TL')
                    || ['TEAM LEAD', 'TL'].includes(receiverIdentifier);

                if (!allowedDirectTargets) {
                    return res.status(403).json({ error: 'GM can only message TL1/TL2/Posting Team users' });
                }
            } else if (targetType === 'ALL') {
                // Allowed for GM
            } else {
                return res.status(400).json({ error: 'Invalid target type' });
            }
        }

        // Insert Notification
        const { data: notification, error: notifError } = await supabase
            .from('notifications')
            .insert([{
                title,
                message,
                type: normalizedType,
                sender_id: sender.id
            }])
            .select()
            .single();

        if (notifError) {
            return res.status(500).json({ error: 'Failed to create notification', details: notifError.message });
        }

        // Determine Recipients
        let recipientQuery = supabase.from('users').select('user_id');
        if (targetType === 'ROLE') {
            const normalizedTargetRole = normalizeRole(targetValue);
            if (normalizedTargetRole === 'POSTING TEAM') {
                recipientQuery = recipientQuery.in('role', ['POSTING TEAM', 'POSTING_TEAM']);
            } else if (normalizedTargetRole === 'GENERAL MANAGER') {
                recipientQuery = recipientQuery.in('role', ['GENERAL MANAGER', 'GM']);
            } else if (normalizedTargetRole === 'MANAGER') {
                recipientQuery = recipientQuery.eq('role', 'MANAGER');
            } else {
                recipientQuery = recipientQuery.eq('role', normalizedTargetRole);
            }
        } else if (targetType === 'ROLE_IDENTIFIER') {
            recipientQuery = recipientQuery.eq('role_identifier', targetValue);
        } else if (targetType === 'USER') {
            recipientQuery = recipientQuery.eq('user_id', targetValue);
        } else if (targetType === 'ALL') {
            // keep default recipientQuery (all users)
        } else {
            return res.status(400).json({ error: 'Invalid target type' });
        }

        const { data: users, error: usersError } = await recipientQuery;
        if (usersError || !users.length) {
            return res.status(400).json({ error: 'No recipients found' });
        }

        // Insert Recipients
        const recipientInserts = users.map(u => ({
            notification_id: notification.notification_id,
            user_id: u.user_id
        }));

        const { error: recipError } = await supabase
            .from('notification_recipients')
            .insert(recipientInserts);

        if (recipError) {
            return res.status(500).json({ error: 'Failed to assign recipients', details: recipError.message });
        }

        res.json({ message: 'Notification sent successfully', notification });
    } catch (err) {
        console.error('Send notification error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Get User Notifications
app.get('/api/notifications', async (req, res) => {
    try {
        const userId = req.user.id;

        const { data, error } = await supabase
            .from('notification_recipients')
            .select('id, is_read, read_at, notification_id, notifications(title, message, type, created_at, sender_id)')
            .eq('user_id', userId);

        if (error) {
            console.error('Failed to fetch notifications:', error);
            return res.status(500).json({ error: 'Failed to fetch notifications', details: error.message });
        }

        // Sort by notification created_at descending
        const sortedData = [...(data || [])].sort((a, b) => {
            const dateA = a?.notifications?.created_at ? new Date(a.notifications.created_at).getTime() : 0;
            const dateB = b?.notifications?.created_at ? new Date(b.notifications.created_at).getTime() : 0;
            return dateB - dateA;
        });

        res.json(sortedData);
    } catch (err) {
        console.error('Notification fetch error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Mark as Read
app.patch('/api/notifications/:id/read', async (req, res) => {
    try {
        const userId = req.user.id;
        const notificationId = req.params.id; // From URL, user gives the notification_id

        const { error } = await supabase
            .from('notification_recipients')
            .update({
                is_read: true,
                read_at: new Date().toISOString()
            })
            .eq('notification_id', notificationId)
            .eq('user_id', userId);

        if (error) {
            return res.status(500).json({ error: 'Failed to mark as read', details: error.message });
        }
        res.json({ message: 'Marked as read' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Unread Count
app.get('/api/notifications/unread-count', async (req, res) => {
    try {
        const userId = req.user.id;
        const { count, error } = await supabase
            .from('notification_recipients')
            .select('*', { count: 'exact', head: true })
            .eq('user_id', userId)
            .eq('is_read', false);

        if (error) {
            console.error('Failed to get unread count:', error);
            return res.status(500).json({ error: 'Failed to get unread count', details: error.message });
        }
        res.json({ count });
    } catch (err) {
        console.error('Unread count error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── Emergency Tasks ───
app.post('/api/emergency/:id/toggle', async (req, res) => {
    const { id } = req.params;
    const userId = req.user.id;

    try {
        const resolvedRole = await getRequesterRole(req.user);

        if (!resolvedRole) {
            return res.status(403).json({ error: 'User profile not found' });
        }

        const allowed = ['ADMIN', 'GENERAL MANAGER', 'GM', 'COO'].includes(resolvedRole);
        if (!allowed) {
            return res.status(403).json({ error: 'Only Admin, GM, and COO can toggle emergency status' });
        }

        // Get current state
        const { data: item, error: fetchErr } = await supabase
            .from('content_items')
            .select('*')
            .eq('id', id)
            .single();

        if (fetchErr || !item) return res.status(500).json({ error: fetchErr?.message || 'Item not found' });

        const newState = !item.is_emergency;
        const updateData = {
            is_emergency: newState,
            emergency_marked_by: newState ? userId : null,
            emergency_marked_at: newState ? new Date().toISOString() : null
        };

        const { data: updatedData, error } = await supabase
            .from('content_items')
            .update(updateData)
            .eq('id', id)
            .select();

        if (error) return res.status(500).json({ error: error.message });
        await invalidateContentCaches(updatedData[0], item);
        res.json({ success: true, is_emergency: newState });
    } catch (err) {
        console.error('Emergency toggle error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Emergency API: All emergency items (Role-Aware)
app.get('/api/emergency/all', authenticateUser, async (req, res) => {
    try {
        const resolvedRole = await getRequesterRole(req.user);
        const userId = req.user.id;

        let query = supabase
            .from('content_items')
            .select('*, clients(company_name, team_lead_id)')
            .eq('is_emergency', true);

        // Role-completion filtering
        if (resolvedRole === 'PRODUCTION HEAD') {
            query = query.not('status', 'in', '("WAITING FOR APPROVAL","APPROVED","WAITING FOR POSTING","POSTED")');
        } else {
            query = query.not('status', 'eq', 'POSTED');
        }

        // Team Lead scoping
        if (resolvedRole === 'TEAM LEAD') {
            const { data: clients, error: clientError } = await supabase
                .from('clients')
                .select('id')
                .eq('team_lead_id', userId);
            
            if (clientError) throw clientError;
            const clientIds = clients.map(c => c.id);
            if (clientIds.length === 0) return res.json([]);
            query = query.in('client_id', clientIds);
        }

        const { data, error } = await query.order('scheduled_datetime');
        if (error) throw error;
        res.json(data);
    } catch (err) {
        console.error('[Emergency API] Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// New Endpoint: Pending Important Tasks (Overdue & Today)
app.get('/api/dashboard/pending-important', authenticateUser, async (req, res) => {
    try {
        const resolvedRole = await getRequesterRole(req.user);
        const userId = req.user.id;

        let cacheKey = null;
        if (resolvedRole === 'GENERAL MANAGER' || resolvedRole === 'GM') {
            cacheKey = 'dashboard:gm:pending';
        } else if (resolvedRole === 'PRODUCTION HEAD') {
            cacheKey = 'dashboard:production_head:pending';
        }

        if (cacheKey) {
            const cached = await RedisService.get(cacheKey);
            if (cached !== null && cached !== undefined) {
                return res.json(cached);
            }
        }
        
        const now = new Date();
        const endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59).toISOString();

        let query = supabase
            .from('content_items')
            .select('*, clients(company_name, team_lead_id)')
            .lte('scheduled_datetime', endDate);

        // Role-completion filtering
        if (resolvedRole === 'PRODUCTION HEAD') {
            query = query.in('status', ['CONTENT APPROVED', 'SHOOT DONE', 'EDITING IN PROGRESS', 'EDITED', 'DESIGNING IN PROGRESS', 'DESIGNING COMPLETED', 'WAITING FOR APPROVAL']);
        } else {
            query = query.not('status', 'eq', 'POSTED');
        }

        // Team Lead scoping
        if (resolvedRole === 'TEAM LEAD') {
            const { data: clients, error: clientError } = await supabase
                .from('clients')
                .select('id')
                .eq('team_lead_id', userId);
            
            if (clientError) throw clientError;
            const clientIds = clients.map(c => c.id);
            if (clientIds.length === 0) return res.json([]);
            query = query.in('client_id', clientIds);
        }

        const { data, error } = await query.order('scheduled_datetime', { ascending: false });
        if (error) throw error;

        if (cacheKey) {
            await RedisService.set(cacheKey, data, 300); // 5 minutes TTL
        }
        res.json(data);
    } catch (err) {
        console.error('[Pending Important API] Error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/emergency/all', authenticateUser, async (req, res) => {
    try {
        const resolvedRole = await getRequesterRole(req.user);
        const userId = req.user.id;

        let query = supabase
            .from('content_items')
            .select('*, clients(company_name, team_lead_id)')
            .eq('is_emergency', true);

        // Role-completion filtering
        if (resolvedRole === 'PRODUCTION HEAD') {
            query = query.in('status', ['CONTENT APPROVED', 'SHOOT DONE', 'EDITING IN PROGRESS', 'EDITED', 'DESIGNING IN PROGRESS', 'DESIGNING COMPLETED', 'WAITING FOR APPROVAL']);
        } else {
            query = query.not('status', 'eq', 'POSTED');
        }

        // Team Lead scoping
        if (resolvedRole === 'TEAM LEAD') {
            const { data: clients, error: clientError } = await supabase
                .from('clients')
                .select('id')
                .eq('team_lead_id', userId);
            
            if (clientError) throw clientError;
            const clientIds = clients.map(c => c.id);
            if (clientIds.length === 0) return res.json([]);
            query = query.in('client_id', clientIds);
        }

        const { data, error } = await query.order('scheduled_datetime', { ascending: true });
        if (error) throw error;
        res.json(data);
    } catch (err) {
        console.error('[Emergency All API] Error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/emergency/today', async (req, res) => {
    try {
        const today = new Date();
        const yyyy = today.getFullYear();
        const mm = String(today.getMonth() + 1).padStart(2, '0');
        const dd = String(today.getDate()).padStart(2, '0');
        const dayStart = `${yyyy}-${mm}-${dd}T00:00:00`;
        const dayEnd = `${yyyy}-${mm}-${dd}T23:59:59`;

        const { data, error } = await supabase
            .from('content_items')
            .select(`*, clients (company_name)`)
            .eq('is_emergency', true)
            .order('scheduled_datetime');

        if (error) return res.status(500).json({ error: error.message });
        const activeEmergencyTasks = (data || []).filter(
            (item) => (item.status || '').toUpperCase() !== 'POSTED'
        );
        res.json(activeEmergencyTasks);
    } catch (err) {
        console.error('Emergency today error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/emergency/month', async (req, res) => {
    try {
        const { month } = req.query;
        if (!month) return res.status(400).json({ error: 'Missing month parameter (YYYY-MM)' });

        const [year, mon] = String(month).split('-');
        const startDate = `${year}-${mon}-01T00:00:00`;
        const lastDay = new Date(parseInt(year), parseInt(mon), 0).getDate();
        const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}T23:59:59`;

        const { data, error } = await supabase
            .from('content_items')
            .select(`*, clients (company_name)`)
            .eq('is_emergency', true)
            .gte('scheduled_datetime', startDate)
            .lte('scheduled_datetime', endDate)
            .order('scheduled_datetime');

        if (error) return res.status(500).json({ error: error.message });
        const activeEmergencyTasks = (data || []).filter(
            (item) => (item.status || '').toUpperCase() !== 'POSTED'
        );
        res.json(activeEmergencyTasks);
    } catch (err) {
        console.error('Emergency month error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── Public: Client Onboarding Submission ───
app.post('/api/onboarding/submit', async (req, res) => {
    const full_name = typeof req.body?.full_name === 'string' ? req.body.full_name.trim() : '';
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const phone_number = typeof req.body?.phone_number === 'string' ? req.body.phone_number.trim() : '';
    if (!full_name || !email) {
        return res.status(400).json({ error: 'Full name and email are required.' });
    }
    // Public endpoint: basic shape/size validation.
    if (full_name.length > 200 || email.length > 254 || phone_number.length > 40 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Please enter a valid name, email and phone number.' });
    }

    try {
        // Check if email already exists in onboarding_requests
        const { data: existing } = await supabase
            .from('onboarding_requests')
            .select('id')
            .eq('email', email)
            .eq('status', 'PENDING')
            .single();

        if (existing) {
            return res.status(400).json({ error: 'You already have a pending application with this email.' });
        }

        const { data, error } = await supabase
            .from('onboarding_requests')
            .insert([{
                full_name,
                email,
                phone_number: phone_number || '',
                status: 'PENDING'
            }]);

        if (error) throw error;
        res.json({ message: 'Application submitted successfully! Our team will review it shortly.' });
    } catch (err) {
        console.error('Onboarding submission error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── Admin: Onboarding Requests ───
app.get('/api/admin/onboarding-requests', requireRoles(ADMIN_ROLES), async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('onboarding_requests')
            .select('*')
            .order('created_at', { ascending: false });

        if (error) {
            console.error('[Onboarding] Fetch error:', error.message);
            return res.status(500).json({ error: error.message });
        }

        // Normalize status to uppercase for frontend consistency
        const normalizedData = (data || []).map(req => ({
            ...req,
            status: (req.status || 'PENDING').toUpperCase()
        }));

        res.json(normalizedData);
    } catch (err) {
        console.error('[Onboarding] Crash:', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

app.post('/api/admin/onboarding-requests/:id/accept', requireRoles(ADMIN_ROLES), async (req, res) => {
    const { id } = req.params;
    const { password } = req.body;

    if (!password) return res.status(400).json({ error: 'Password is required to create client account' });
    const adminClient = getAdminSupabaseClient(req);

    try {
        // 1. Fetch request details
        const { data: request, error: fetchError } = await supabase
            .from('onboarding_requests')
            .select('*')
            .eq('id', id)
            .single();

        if (fetchError || !request) return res.status(404).json({ error: 'Onboarding request not found' });
        if (request.status === 'ACCEPTED') return res.status(400).json({ error: 'Request already accepted' });

        // 2. Create or retrieve Supabase Auth User
        const { userId: authUserId, created: createdNewAuthUser } = await createOrFetchAuthUser(
            request.email,
            password,
            { role: 'CLIENT', name: request.full_name },
            req
        );

        // 3. Create record in public.users
        const { error: userError } = await adminClient.from('users').upsert([{
            user_id: authUserId,
            name: request.full_name,
            email: request.email,
            password_hash: hashPassword(password),
            role: 'CLIENT',
            role_identifier: 'CLIENT'
        }], { onConflict: 'user_id' });

        if (userError) {
            console.error(`[Onboarding] DB insertion error for user ${request.email}:`, userError.message);
            if (createdNewAuthUser && authUserId) {
                await adminClient.auth.admin.deleteUser(authUserId).catch(() => {});
            }
            return res.status(500).json({ error: userError.message });
        }

        // 4. Create record in public.clients
        const { error: clientError } = await adminClient.from('clients').insert([{
            company_name: request.full_name, // Using full_name as company name initially
            email: request.email,
            phone: request.phone_number,
            password_hash: hashPassword(password),
            is_active: true,
            is_deleted: false,
            batch_type: '1-1'
        }]);

        if (clientError) {
            console.error(`[Onboarding] DB insertion error for client ${request.email}:`, clientError.message);
            // Rollback the public.users record, and the auth user only if we created it here
            try {
                await adminClient.from('users').delete().eq('user_id', authUserId);
                if (createdNewAuthUser && authUserId) {
                    await adminClient.auth.admin.deleteUser(authUserId);
                }
            } catch (rollbackErr) {
                console.error('[Onboarding] Rollback failed:', rollbackErr.message);
            }

            // Provide specific error for duplicate company name which is common
            if (clientError.code === '23505' || /duplicate key|unique_violation|already exists/i.test(clientError.message)) {
                return res.status(400).json({ error: `A client with company name "${request.full_name}" already exists.` });
            }
            return res.status(500).json({ error: clientError.message });
        }

        // 5. Update request status
        const { error: updateError } = await supabase
            .from('onboarding_requests')
            .update({ status: 'ACCEPTED' })
            .eq('id', id);

        if (updateError) {
            console.error(`[Onboarding] Status update error for request ${id}:`, updateError.message);
        }

        myCache.del("admin_clients");
        myCache.del("gm_clients");
        await invalidateClientCaches();

        res.json({ message: 'Client onboarded successfully', client_email: request.email });

    } catch (error) {
        console.error(`[Onboarding] Crash during acceptance of ${id}:`, error);
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/admin/onboarding-requests/:id/reject', requireRoles(ADMIN_ROLES), async (req, res) => {
    const { id } = req.params;
    const { error } = await supabase
        .from('onboarding_requests')
        .update({ status: 'REJECTED' })
        .eq('id', id);

    if (error) return res.status(500).json({ error: error.message });
    res.json({ message: 'Request rejected' });
});

// ─── System Settings ───
app.get('/api/settings', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('system_settings')
            .select('*');

        if (error) {
            if (error.code === '42P01') return res.json([]);
            return res.status(500).json({ error: error.message });
        }
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch('/api/admin/settings', requireRoles(ADMIN_ROLES), async (req, res) => {
    const { key, value } = req.body;
    if (!key) return res.status(400).json({ error: 'Key is required' });

    try {
        const { data, error } = await supabase
            .from('system_settings')
            .upsert([{ key, value, updated_at: new Date().toISOString() }], { onConflict: 'key' })
            .select();

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        myCache.del(`setting_${key}`);
        res.json(data[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── Streaks System Helper & Endpoint ───
const toIstDateString = (dateLike) => {
    if (!dateLike) return null;
    try {
        if (typeof dateLike === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateLike)) {
            return dateLike;
        }
        const d = new Date(dateLike);
        if (isNaN(d.getTime())) return null;
        const formatter = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Kolkata',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        });
        return formatter.format(d); // YYYY-MM-DD
    } catch (e) {
        return null;
    }
};

async function syncMonthlyStreaks(monthStr) {
    if (!monthStr || !/^\d{4}-\d{2}$/.test(monthStr)) {
        throw new Error('Invalid month format, expected YYYY-MM');
    }

    const [year, mon] = monthStr.split('-');
    const startDate = `${year}-${mon}-01`;
    const lastDay = new Date(parseInt(year), parseInt(mon), 0).getDate();
    const endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}`;

    console.log(`[StreakSync] Syncing streaks for ${monthStr} (${startDate} to ${endDate})`);

    // 1. Fetch all users
    const { data: users, error: usersError } = await supabase
        .from('users')
        .select('user_id, name, email, role, role_identifier');
    if (usersError) throw usersError;

    // Filter TLs and Employees
    const teamLeads = users.filter(u => {
        const r = normalizeRole(u.role);
        const ri = normalizeRole(u.role_identifier);
        return ri.startsWith('TL') || r.startsWith('TL') || ['TEAM LEAD', 'TL'].includes(r) || ['TEAM LEAD', 'TL'].includes(ri);
    });

    const employees = users.filter(u => {
        const r = normalizeRole(u.role);
        const ri = normalizeRole(u.role_identifier);
        return ['EMPLOYEE'].includes(r) || ['EMPLOYEE'].includes(ri);
    });

    // 2. Fetch all active, non-deleted clients
    const { data: clients, error: clientsError } = await supabase
        .from('clients')
        .select('id, company_name, team_lead_id')
        .eq('is_active', true)
        .eq('is_deleted', false);
    if (clientsError) throw clientsError;

    // 3. Fetch all POC communications for the month
    const { data: pocComms, error: pocError } = await supabase
        .from('poc_communications')
        .select('client_id, team_lead_id, note_date')
        .gte('note_date', startDate)
        .lte('note_date', endDate);
    if (pocError) throw pocError;

    // 4. Fetch all tasks (content_items and freelancer_tasks) assigned to employees in the month
    const startOfMonthTS = `${startDate}T00:00:00.000Z`;
    const endOfMonthTS = `${endDate}T23:59:59.999Z`;

    const [contentItemsRes, freelancerTasksRes] = await Promise.all([
        supabase
            .from('content_items')
            .select('id, assigned_to, status, assigned_at')
            .not('assigned_to', 'is', null)
            .gte('assigned_at', startOfMonthTS)
            .lte('assigned_at', endOfMonthTS),
        supabase
            .from('freelancer_tasks')
            .select('id, assigned_to, status, assigned_at')
            .not('assigned_to', 'is', null)
            .gte('assigned_at', startOfMonthTS)
            .lte('assigned_at', endOfMonthTS)
    ]);

    if (contentItemsRes.error) throw contentItemsRes.error;
    if (freelancerTasksRes.error) throw freelancerTasksRes.error;

    const allTasks = [
        ...(contentItemsRes.data || []),
        ...(freelancerTasksRes.data || [])
    ];

    // Calculate dates in month
    const monthDates = [];
    for (let day = 1; day <= lastDay; day++) {
        monthDates.push(`${year}-${mon}-${String(day).padStart(2, '0')}`);
    }

    const streaksToUpsert = [];
    const streaksToDelete = [];

    // --- Process Team Leads ---
    for (const tl of teamLeads) {
        const tlClients = clients.filter(c => c.team_lead_id === tl.user_id);
        const tlClientIds = tlClients.map(c => c.id);

        if (tlClientIds.length === 0) {
            for (const d of monthDates) {
                streaksToDelete.push({ user_id: tl.user_id, streak_date: d, streak_type: 'TL_COMMUNICATION' });
            }
            continue;
        }

        const tlComms = pocComms.filter(p => p.team_lead_id === tl.user_id);

        for (const d of monthDates) {
            const communicatedClientIds = new Set(
                tlComms
                    .filter(p => toIstDateString(p.note_date) === d)
                    .map(p => p.client_id)
            );

            // Check if all assigned clients are communicated with
            const allCommunicated = tlClientIds.every(cid => communicatedClientIds.has(cid));

            if (allCommunicated) {
                streaksToUpsert.push({ user_id: tl.user_id, streak_date: d, streak_type: 'TL_COMMUNICATION' });
            } else {
                streaksToDelete.push({ user_id: tl.user_id, streak_date: d, streak_type: 'TL_COMMUNICATION' });
            }
        }
    }

    // --- Process Employees ---
    for (const emp of employees) {
        const empTasks = allTasks.filter(t => t.assigned_to === emp.user_id);

        const tasksByDate = {};
        for (const t of empTasks) {
            const dateStr = toIstDateString(t.assigned_at);
            if (!dateStr || !dateStr.startsWith(monthStr)) continue;
            if (!tasksByDate[dateStr]) tasksByDate[dateStr] = [];
            tasksByDate[dateStr].push(t);
        }

        for (const d of monthDates) {
            const dayTasks = tasksByDate[d] || [];
            
            if (dayTasks.length === 0) {
                streaksToDelete.push({ user_id: emp.user_id, streak_date: d, streak_type: 'EMPLOYEE_TASKS' });
                continue;
            }

            const allApproved = dayTasks.every(t => 
                ['APPROVED', 'WAITING FOR POSTING', 'POSTED'].includes((t.status || '').toUpperCase())
            );

            if (allApproved) {
                streaksToUpsert.push({ user_id: emp.user_id, streak_date: d, streak_type: 'EMPLOYEE_TASKS' });
            } else {
                streaksToDelete.push({ user_id: emp.user_id, streak_date: d, streak_type: 'EMPLOYEE_TASKS' });
            }
        }
    }

    try {
        // Fetch existing streaks for this month
        const { data: existingStreaks, error: existError } = await supabase
            .from('user_streaks')
            .select('id, user_id, streak_date, streak_type')
            .gte('streak_date', startDate)
            .lte('streak_date', endDate);

        if (existError) {
            console.error('[StreakSync] Error fetching existing streaks. Table might not exist:', existError.message);
            return;
        }

        const existingMap = new Map();
        existingStreaks.forEach(s => {
            const key = `${s.user_id}_${toIstDateString(s.streak_date)}_${s.streak_type}`;
            existingMap.set(key, s.id);
        });

        const toInsert = [];
        const toDeleteIds = [];

        streaksToUpsert.forEach(s => {
            const key = `${s.user_id}_${s.streak_date}_${s.streak_type}`;
            if (!existingMap.has(key)) {
                toInsert.push(s);
            }
        });

        streaksToDelete.forEach(s => {
            const key = `${s.user_id}_${s.streak_date}_${s.streak_type}`;
            if (existingMap.has(key)) {
                toDeleteIds.push(existingMap.get(key));
            }
        });

        console.log(`[StreakSync] Deleting ${toDeleteIds.length} obsolete streaks and inserting ${toInsert.length} new streaks.`);

        if (toDeleteIds.length > 0) {
            await supabase.from('user_streaks').delete().in('id', toDeleteIds);
        }

        if (toInsert.length > 0) {
            await supabase.from('user_streaks').insert(toInsert);
        }
    } catch (e) {
        console.error('[StreakSync] Table user_streaks might not exist. Run migration first.', e.message);
    }
}

app.get('/api/admin/streaks', requireRoles(ADMIN_ROLES), async (req, res) => {
    const { month } = req.query;
    
    let selectedMonth = month;
    if (!selectedMonth) {
        const now = new Date();
        const formatter = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Kolkata',
            year: 'numeric',
            month: '2-digit'
        });
        selectedMonth = formatter.format(now).substring(0, 7);
    }

    try {
        await syncMonthlyStreaks(selectedMonth);

        const { data: users, error: usersError } = await supabase
            .from('users')
            .select('user_id, name, email, role, role_identifier');
        if (usersError) throw usersError;

        const { data: clients, error: clientsError } = await supabase
            .from('clients')
            .select('id, company_name, team_lead_id')
            .eq('is_active', true)
            .eq('is_deleted', false);
        if (clientsError) throw clientsError;

        const { data: streaks, error: streaksError } = await supabase
            .from('user_streaks')
            .select('*')
            .gte('streak_date', `${selectedMonth}-01`)
            .lte('streak_date', `${selectedMonth}-31`);

        const streaksData = streaksError ? [] : (streaks || []);

        const teamLeads = users.filter(u => {
            const r = normalizeRole(u.role);
            const ri = normalizeRole(u.role_identifier);
            return ri.startsWith('TL') || r.startsWith('TL') || ['TEAM LEAD', 'TL'].includes(r) || ['TEAM LEAD', 'TL'].includes(ri);
        });

        const employees = users.filter(u => {
            const r = normalizeRole(u.role);
            const ri = normalizeRole(u.role_identifier);
            return ['EMPLOYEE'].includes(r) || ['EMPLOYEE'].includes(ri);
        });

        const tlResponse = teamLeads.map(tl => {
            const tlClients = clients.filter(c => c.team_lead_id === tl.user_id);
            const tlStreaks = streaksData.filter(s => s.user_id === tl.user_id && s.streak_type === 'TL_COMMUNICATION');
            return {
                id: tl.user_id,
                name: tl.name,
                email: tl.email,
                role: tl.role_identifier || tl.role,
                streakCount: tlStreaks.length,
                streakDays: tlStreaks.map(s => toIstDateString(s.streak_date)),
                assignedClients: tlClients.map(c => c.company_name)
            };
        });

        const empResponse = employees.map(emp => {
            const empStreaks = streaksData.filter(s => s.user_id === emp.user_id && s.streak_type === 'EMPLOYEE_TASKS');
            return {
                id: emp.user_id,
                name: emp.name,
                email: emp.email,
                role: emp.role_identifier || emp.role,
                streakCount: empStreaks.length,
                streakDays: empStreaks.map(s => toIstDateString(s.streak_date))
            };
        });

        res.json({
            month: selectedMonth,
            teamLeads: tlResponse,
            employees: empResponse
        });

    } catch (error) {
        console.error('[Streaks API] Error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

async function backfillAllStreaks() {
    try {
        console.log('🔄 Running historical streaks backfill...');
        // Fetch all assigned_at dates from content_items and freelancer_tasks, and note_date from poc_communications
        const [contentRes, freelanceRes, pocRes] = await Promise.all([
            supabase.from('content_items').select('assigned_at').not('assigned_at', 'is', null),
            supabase.from('freelancer_tasks').select('assigned_at').not('assigned_at', 'is', null),
            supabase.from('poc_communications').select('note_date')
        ]);

        const months = new Set();
        const addMonth = (dateStr) => {
            if (!dateStr) return;
            const month = toIstDateString(dateStr)?.substring(0, 7); // YYYY-MM
            if (month && /^\d{4}-\d{2}$/.test(month)) {
                months.add(month);
            }
        };

        if (contentRes.data) contentRes.data.forEach(x => addMonth(x.assigned_at));
        if (freelanceRes.data) freelanceRes.data.forEach(x => addMonth(x.assigned_at));
        if (pocRes.data) pocRes.data.forEach(x => addMonth(x.note_date));

        // Also ensure current month is added
        const now = new Date();
        const formatter = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Kolkata',
            year: 'numeric',
            month: '2-digit'
        });
        months.add(formatter.format(now).substring(0, 7));

        console.log(`[StreakBackfill] Found ${months.size} distinct months containing data to backfill:`, Array.from(months));

        // Sync each month
        for (const month of months) {
            await syncMonthlyStreaks(month);
        }
        console.log('✅ Historical streaks backfill completed successfully.');
    } catch (err) {
        console.error('⚠️ Warning: Historical streaks backfill failed (probably user_streaks table doesn\'t exist yet):', err.message);
    }
}

// Trigger backfill asynchronously on startup (wait 3 seconds to let database connection initialize)
setTimeout(backfillAllStreaks, 3000);

app.use((err, req, res, next) => {
    console.error('Unhandled Error:', err.message || err);
    if (!res.headersSent) {
        res.status(500).json({ error: 'Internal Server Error', message: err.message });
    }
});

const PORT = process.env.PORT || 3001;
// Express 5 passes listen errors (e.g. EADDRINUSE) to this callback; without
// checking it the process prints "running" and then silently exits.
const server = app.listen(PORT, (err) => {
    if (err) {
        console.error(`❌ Failed to start server on port ${PORT}: ${err.message}`);
        process.exit(1);
    }
    console.log(`🚀 Server running on port ${PORT}`);
});

// Graceful process shutdown handling
const gracefulShutdown = (signal) => {
    console.log(`Received ${signal}. Shutting down HTTP server gracefully...`);
    server.close(() => {
        console.log('HTTP server closed cleanly. Process exiting.');
        process.exit(0);
    });
    setTimeout(() => {
        console.error('Forced shutdown after 10s timeout.');
        process.exit(1);
    }, 10000).unref();
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
