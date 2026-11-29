import axios from 'axios';
import { createClient } from '@/utils/supabase/client';

const supabase = createClient();

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'https://trueupmedia-manager.onrender.com';
console.log('--- API_BASE_URL:', API_BASE_URL);

const api = axios.create({
    baseURL: API_BASE_URL,
});

const attachAuthInterceptor = (instance: typeof api) => {
    instance.interceptors.request.use(async (config) => {
        try {
            const { data: { session } } = await supabase.auth.getSession();
            let token = session?.access_token;
            if (session && session.expires_at && session.expires_at - Math.floor(Date.now() / 1000) < 60) {
                const { data: refreshed } = await supabase.auth.refreshSession();
                if (refreshed?.session?.access_token) {
                    token = refreshed.session.access_token;
                }
            }
            if (token) {
                config.headers.Authorization = `Bearer ${token}`;
            }
        } catch (err) {
            console.error('[API Interceptor] Auth session error:', err);
        }
        return config;
    });
};

attachAuthInterceptor(api);

export interface Client {
    id: string;
    company_name: string;
    phone?: string;
    email?: string;
    address?: string;
    is_active?: boolean;
    posts_per_month?: number;
    reels_per_month?: number;
    youtube_per_month?: number;
    batch_type?: '1-1' | '15-15';
    password?: string; // For adding/updating clients
    team_lead_id?: string | null;
    reel_employee_id?: string | null;
    post_employee_id?: string | null;
    writer_employee_id?: string | null;
    employee_id?: string | null;
    team_lead?: { name: string; role_identifier?: string };
    reel_employee?: { name: string; role_identifier?: string };
    post_employee?: { name: string; role_identifier?: string };
    writer_employee?: { name: string; role_identifier?: string };
    created_at?: string;
}

export interface ContentItem {
    id: string;
    title: string;
    description: string;
    content_type: 'Post' | 'Reel' | 'YouTube' | 'Special Poster' | 'Special Day Poster';
    scheduled_datetime: string;
    status: string;
    client_id: string;
    is_rescheduled?: boolean;
    original_scheduled_datetime?: string;
    is_cross_month_rescheduled?: boolean;
    reschedule_history?: { from: string; to: string; rescheduled_at: string }[];
    is_emergency?: boolean;
    emergency_marked_at?: string;
    clients?: { company_name: string; batch_type?: '1-1' | '15-15'; team_lead?: { name: string; role_identifier?: string } };
    assigned_to?: string;
    assigned_employee?: { name: string; role_identifier?: string };
    employee_task_status?: 'PENDING' | 'COMPLETED';
    freelancer_name?: string;
    freelancer_phone?: string;
    freelancer_email?: string;
    shoot_id?: string | null;
    shoot?: { id: string; shoot_datetime: string; comment?: string | null; status: ShootStatus; done_at?: string | null; done_comment?: string | null } | null;
}

export type ShootStatus = 'SCHEDULED' | 'DONE' | 'CANCELLED';

export interface ShootHistoryEntry {
    type: 'SCHEDULED' | 'MOVED' | 'EDITED' | 'DONE' | 'REELS_UPDATED' | 'CANCELLED';
    at: string;
    by?: string | null;
    by_name?: string;
    from?: string;
    to?: string;
    note?: string | null;
    added?: string[];
    removed?: string[];
    count?: number;
}

export interface ShootReel {
    id: string;
    title: string;
    content_type: ContentItem['content_type'];
    scheduled_datetime: string;
    status: string;
}

export interface Shoot {
    id: string;
    client_id: string;
    shoot_datetime: string;
    comment?: string | null;
    status: ShootStatus;
    history: ShootHistoryEntry[];
    done_at?: string | null;
    done_comment?: string | null;
    created_at: string;
    reels: ShootReel[];
}

export const shootApi = {
    list: (clientId: string, start?: string, end?: string) =>
        api.get<Shoot[]>(`/api/shoots?client_id=${clientId}${start ? `&start=${encodeURIComponent(start)}` : ''}${end ? `&end=${encodeURIComponent(end)}` : ''}`),
    get: (id: string) => api.get<Shoot>(`/api/shoots/${id}`),
    create: (data: { client_id: string; shoot_datetime: string; comment?: string }) => api.post<Shoot>('/api/shoots', data),
    updateComment: (id: string, comment: string) => api.patch<Shoot>(`/api/shoots/${id}`, { comment }),
    move: (id: string, shoot_datetime: string, reason?: string) => api.patch<Shoot>(`/api/shoots/${id}/move`, { shoot_datetime, reason }),
    cancel: (id: string, reason?: string) => api.post(`/api/shoots/${id}/cancel`, { reason }),
    setReels: (id: string, reel_ids: string[], comment?: string) => api.put<Shoot>(`/api/shoots/${id}/reels`, { reel_ids, comment }),
};

export interface ContentDetails {
    item: ContentItem;
    history: StatusHistoryItem[];
}

export interface StatusHistoryItem {
    id: string;
    changed_at: string;
    new_status: string;
    note?: string;
    changed_by?: string;
    users?: {
        name?: string;
        role_identifier?: string;
    };
    [key: string]: unknown;
}

export interface PocNote {
    id: string;
    team_lead_id: string;
    client_id?: string;
    note_date: string;
    note_text: string;
    created_at: string;
    updated_at?: string;
    updated_by?: string;
    history?: { note_text: string; updated_at: string; updated_by: string }[];
    users?: { name?: string; role_identifier?: string };
    clients?: { company_name?: string };
}

export const gmApi = {
    getClients: () => api.get<Client[]>('/api/gm/clients'),
    addClient: (data: Partial<Client>) => api.post('/api/admin/clients', data),
    updateClient: (id: string, data: Partial<Client>) => api.put(`/api/admin/clients/${id}`, data),
    deleteClient: (id: string) => api.delete(`/api/admin/clients/${id}`),
    getCalendar: (clientId: string, month: string) => api.get(`/api/gm/calendar?client_id=${clientId}&month=${month}`),
    getMasterCalendar: (month: string, clientId?: string, contentType?: string, asOfDate?: string) =>
        api.get<ContentItem[]>(`/api/gm/master-calendar?month=${month}${clientId ? `&client_id=${clientId}` : ''}${contentType ? `&content_type=${contentType}` : ''}${asOfDate ? `&asOfDate=${asOfDate}` : ''}`),
    getContentDetails: (id: string, asOfDate?: string) => api.get<ContentDetails>(`/api/gm/content/${id}${asOfDate ? `?asOfDate=${asOfDate}` : ''}`),
    addContent: (data: Partial<ContentItem>) => api.post('/api/gm/content', data),
    updateContent: (id: string, data: Partial<ContentItem>) => api.put(`/api/gm/content/${id}`, data),
    deleteContent: (id: string) => api.delete(`/api/gm/content/${id}`),
    updateStatus: (id: string, new_status: string, note?: string, changed_by?: string) =>
        api.patch(`/api/gm/content/${id}/status`, { new_status, note, changed_by }),
    addReviewNote: (id: string, note: string, changed_by?: string) =>
        api.post(`/api/gm/content/${id}/review-note`, { note, changed_by }),
    getTeamLeads: () => api.get('/api/gm/team-leads'),
    assignClient: (clientId: string, teamLeadId: string) => api.patch(`/api/gm/clients/${clientId}/assign`, { team_lead_id: teamLeadId }),
    getTeamLeadClients: (teamLeadId: string) => api.get(`/api/gm/team-leads/${teamLeadId}/clients`),
    undoStatus: (contentId: string) => api.post(`/api/gm/content/${contentId}/undo-status`),
    getPocNotes: (month: string, teamLeadId?: string, clientId?: string) =>
        api.get<PocNote[]>(`/api/gm/poc-notes?month=${month}${teamLeadId ? `&team_lead_id=${teamLeadId}` : ''}${clientId ? `&client_id=${clientId}` : ''}`),
};

const adminBase = axios.create({
    baseURL: API_BASE_URL,
});

attachAuthInterceptor(adminBase);

export interface TeamMember {
    user_id: string; // The primary key from Supabase 'users' table
    id?: string;     // Legacy/fallback
    name: string;
    email: string;
    role: string;
    role_identifier?: string;
    created_at: string;
}

export interface OnboardingRequest {
    id: string;
    full_name: string;
    email: string;
    phone_number: string;
    status: 'PENDING' | 'ACCEPTED' | 'REJECTED';
    created_at: string;
}

export interface TlTrackingStats {
    id: string;
    name: string;
    email: string;
    totalClients: number;
    talkedToday: number;
    progress: number;
    todayContentTotal: number;
    todayContentDone: number;
    assignedClients: {
        id: string;
        name: string;
        talkedToday: boolean;
    }[];
}

export interface EmployeeTrackingStats {
    id: string;
    name: string;
    email: string;
    role: string;
    assignedTasks: number;
    completedTasks: number;
    completionRate: number;
    monthlyTotal: number;
    monthlyCompleted: number;
    monthlyRate: number;
    assignedClients?: {
        id: string;
        name: string;
        role: string;
        dailyCompleted?: number;
        dailyTotal?: number;
        monthlyCompleted?: number;
        monthlyTotal?: number;
    }[];
    tasks?: {
        id: string;
        title: string;
        description?: string;
        clientName: string;
        status: string;
        employeeStatus?: string;
        scheduledDate: string;
        assignedDate?: string;
        isEmergency?: boolean;
        isRescheduled?: boolean;
        comments?: {
            note?: string | null;
            status: string;
            changedAt: string;
            changedBy: string;
        }[];
    }[];
    activeWorkload?: {
        id: string;
        title: string;
        description?: string;
        clientName: string;
        status: string;
        employeeStatus?: string;
        scheduledDate: string;
        assignedDate?: string;
        isEmergency?: boolean;
        isRescheduled?: boolean;
        comments?: {
            note?: string | null;
            status: string;
            changedAt: string;
            changedBy: string;
        }[];
    }[];
    recentlyCompleted?: {
        id: string;
        title: string;
        description?: string;
        clientName: string;
        status: string;
        employeeStatus?: string;
        scheduledDate: string;
        assignedDate?: string;
        isEmergency?: boolean;
        isRescheduled?: boolean;
        comments?: {
            note?: string | null;
            status: string;
            changedAt: string;
            changedBy: string;
        }[];
    }[];
}

export interface TrackingProductivityResponse {
    date: string;
    teamLeads: TlTrackingStats[];
    employees: EmployeeTrackingStats[];
}

export const adminApi = {
    getClients: () => adminBase.get<Client[]>('/api/admin/clients'),
    addClient: (data: Partial<Client>) => adminBase.post('/api/admin/clients', data),
    updateClient: (id: string, data: Partial<Client>) => adminBase.put(`/api/admin/clients/${id}`, data),
    deleteClient: (id: string) => adminBase.delete(`/api/admin/clients/${id}`),
    getStats: () => adminBase.get('/api/admin/stats'),
    getTeam: () => adminBase.get<TeamMember[]>('/api/admin/team'),
    addTeamMember: (data: Partial<TeamMember>) => adminBase.post('/api/admin/team', data),
    updateTeamMember: (id: string, data: Record<string, unknown>) => adminBase.put(`/api/admin/team/${id}`, data),
    deleteTeamMember: (id: string) => adminBase.delete(`/api/admin/team/${id}`),
    getMasterCalendar: (month: string, clientId?: string, contentType?: string, asOfDate?: string) =>
        adminBase.get<ContentItem[]>(`/api/admin/master-calendar?month=${month}${clientId ? `&client_id=${clientId}` : ''}${contentType ? `&content_type=${contentType}` : ''}${asOfDate ? `&asOfDate=${asOfDate}` : ''}`),
    getContentDetails: (id: string, asOfDate?: string) => adminBase.get<ContentDetails>(`/api/admin/content/${id}${asOfDate ? `?asOfDate=${asOfDate}` : ''}`),
    updateStatus: (id: string, newStatus: string, note?: string, changedBy?: string) =>
        adminBase.patch(`/api/admin/content/${id}/status`, { new_status: newStatus, note, changed_by: changedBy }),
    undoStatus: (contentId: string) => adminBase.post(`/api/admin/content/${contentId}/undo-status`),
    addContent: (data: Partial<ContentItem>) => adminBase.post('/api/admin/content', data),
    updateContent: (id: string, data: Partial<ContentItem>) => adminBase.put(`/api/admin/content/${id}`, data),
    deleteContent: (id: string) => adminBase.delete(`/api/admin/content/${id}`),
    getOnboardingRequests: () => adminBase.get<OnboardingRequest[]>('/api/admin/onboarding-requests'),
    acceptOnboarding: (id: string, password: string) => adminBase.post(`/api/admin/onboarding-requests/${id}/accept`, { password }),
    rejectOnboarding: (id: string) => adminBase.post(`/api/admin/onboarding-requests/${id}/reject`),
    getTrackingStats: (date?: string) => adminBase.get<TrackingProductivityResponse>(`/api/admin/tracking/productivity${date ? `?date=${date}` : ''}`),
    getStreaks: (month?: string) => adminBase.get<any>(`/api/admin/streaks${month ? `?month=${month}` : ''}`),
};


const cooBase = axios.create({
    baseURL: API_BASE_URL,
});

attachAuthInterceptor(cooBase);

export const cooApi = {
    getClients: () => cooBase.get<Client[]>('/api/coo/clients'),
    addClient: (data: Partial<Client>) => cooBase.post('/api/admin/clients', data),
    updateClient: (id: string, data: Partial<Client>) => cooBase.put(`/api/admin/clients/${id}`, data),
    deleteClient: (id: string) => cooBase.delete(`/api/admin/clients/${id}`),
    getStats: () => cooBase.get('/api/coo/stats'),
    getTeam: () => cooBase.get<TeamMember[]>('/api/coo/team'),
    getMasterCalendar: (month: string, clientId?: string, contentType?: string, asOfDate?: string) =>
        cooBase.get<ContentItem[]>(`/api/coo/master-calendar?month=${month}${clientId ? `&client_id=${clientId}` : ''}${contentType ? `&content_type=${contentType}` : ''}${asOfDate ? `&asOfDate=${asOfDate}` : ''}`),
    getContentDetails: (id: string, asOfDate?: string) => cooBase.get<ContentDetails>(`/api/coo/content/${id}${asOfDate ? `?asOfDate=${asOfDate}` : ''}`),
    updateStatus: (id: string, newStatus: string, note?: string, changedBy?: string) =>
        cooBase.patch(`/api/coo/content/${id}/status`, { new_status: newStatus, note, changed_by: changedBy }),
    undoStatus: (id: string) => cooBase.post(`/api/coo/content/${id}/undo`),
    addContent: (data: Partial<ContentItem>) => cooBase.post('/api/coo/content', data),
    updateContent: (id: string, data: Partial<ContentItem>) => cooBase.put(`/api/coo/content/${id}`, data),
    deleteContent: (id: string) => cooBase.delete(`/api/coo/content/${id}`),
};

export const managerApi = {
    getClients: () => api.get<Client[]>('/api/admin/clients'),
    addClient: (data: Partial<Client>) => api.post('/api/admin/clients', data),
    updateClient: (id: string, data: Partial<Client>) => api.put(`/api/admin/clients/${id}`, data),
    deleteClient: (id: string) => api.delete(`/api/admin/clients/${id}`),
    getTeam: () => api.get<TeamMember[]>('/api/admin/team'),
};

const phBase = axios.create({
    baseURL: API_BASE_URL,
});

attachAuthInterceptor(phBase);

export const phApi = {
    getToday: () => phBase.get<ContentItem[]>('/api/ph/today'),
    getClients: () => phBase.get<Client[]>('/api/ph/clients'),
    getCalendar: (clientId: string, month: string, status?: string, all?: boolean) =>
        phBase.get<ContentItem[]>('/api/ph/calendar', { params: { client_id: clientId, month, status, all: all ? 'true' : undefined } }),
    getViewAllClientCalendar: (clientId: string, month: string) =>
        phBase.get<ContentItem[]>('/api/ph/calendar', { params: { client_id: clientId, month, view_all: 'true' } }),
    getStats: (month?: string) => phBase.get(`/api/ph/stats${month ? `?month=${month}` : ''}`),
    getMasterCalendar: (month: string, clientId?: string, contentType?: string, asOfDate?: string) =>
        phBase.get<ContentItem[]>(`/api/ph/master-calendar?month=${month}${clientId ? `&client_id=${clientId}` : ''}${contentType ? `&content_type=${contentType}` : ''}${asOfDate ? `&asOfDate=${asOfDate}` : ''}`),
    getContentDetails: (id: string, asOfDate?: string, viewOnly?: boolean) => {
        const params = new URLSearchParams();
        if (asOfDate) params.set('asOfDate', asOfDate);
        if (viewOnly) params.set('view_only', 'true');
        const qs = params.toString();
        return phBase.get<ContentDetails>(`/api/ph/content/${id}${qs ? `?${qs}` : ''}`);
    },
    updateStatus: (id: string, newStatus: string, note?: string, changedBy?: string) =>
        phBase.patch(`/api/ph/content/${id}/status`, { new_status: newStatus, note, changed_by: changedBy }),
    undoStatus: (id: string) => phBase.post(`/api/ph/content/${id}/undo`),
    getEmployees: () => phBase.get<TeamMember[]>('/api/ph/employees'),
    assignEmployee: (id: string, employeeId: string | null) =>
        phBase.patch(`/api/ph/content/${id}/assign`, { assigned_to: employeeId }),
    assignEmployeeToClient: (clientId: string, employeeId: string | null, unassignId?: string | null) =>
        phBase.patch(`/api/ph/clients/${clientId}/assign-employee`, { employee_id: employeeId, unassign_id: unassignId }),
    addFreelancerContent: (data: any) => phBase.post('/api/ph/freelancer-content', data),
};

const employeeBase = axios.create({
    baseURL: API_BASE_URL,
});

attachAuthInterceptor(employeeBase);

export const employeeApi = {
    getTasks: (month?: string) => employeeBase.get<ContentItem[]>(`/api/employee/tasks${month ? `?month=${month}` : ''}`),
    updateTaskStatus: (id: string, status: 'PENDING' | 'COMPLETED', generalStatus?: string, note?: string) =>
        employeeBase.patch(`/api/employee/tasks/${id}/status`, { status, general_status: generalStatus, note }),
};

const tlBase = axios.create({
    baseURL: `${API_BASE_URL}/api/tl/`,
});

attachAuthInterceptor(tlBase);

export const tlApi = {
    getClients: (tlId: string) => tlBase.get<Client[]>(`clients?tlId=${tlId}`),
    getCalendar: (clientId: string, month: string, tlId: string) => tlBase.get(`calendar?client_id=${clientId}&month=${month}&tlId=${tlId}`),
    getMasterCalendar: (month: string, tlId: string, clientId?: string, contentType?: string, asOfDate?: string) =>
        tlBase.get<ContentItem[]>(`master-calendar?month=${month}&tlId=${tlId}${clientId ? `&client_id=${clientId}` : ''}${contentType ? `&content_type=${contentType}` : ''}${asOfDate ? `&asOfDate=${asOfDate}` : ''}`),
    getPocNotes: (month: string, tlId: string, clientId?: string) =>
        tlBase.get<PocNote[]>(`poc-notes?month=${month}&tlId=${tlId}${clientId ? `&client_id=${clientId}` : ''}`),
    addPocNote: (data: { tlId: string; client_id: string; note_date: string; note_text: string }) =>
        tlBase.post<PocNote>('poc-notes', data),
    updatePocNote: (id: string, data: { note_text: string; actor_id?: string }) =>
        tlBase.put<PocNote>(`poc-notes/${id}`, data),
    deletePocNote: (id: string) =>
        tlBase.delete<{ message: string }>(`poc-notes/${id}`),
    undoStatus: (id: string) => tlBase.post(`content/${id}/undo-status`),
};

// ─── Posting Team API ───
const postingBase = axios.create({
    baseURL: `${API_BASE_URL}/api/posting/`,
});

attachAuthInterceptor(postingBase);

export const postingApi = {
    getToday: () => postingBase.get<ContentItem[]>('today'),
    getClients: () => postingBase.get<Client[]>('clients'),
    getCalendar: (clientId: string, month: string, status?: string, all?: boolean) =>
        postingBase.get<ContentItem[]>('calendar', { params: { client_id: clientId, month, status, all: all ? 'true' : undefined } }),
    getMasterCalendar: (month: string, client_id?: string, status?: string, all?: boolean, asOfDate?: string) =>
        postingBase.get<ContentItem[]>('master-calendar', { params: { month, client_id, status, all: all ? 'true' : undefined, asOfDate } }),
    getContentDetails: (id: string, asOfDate?: string) =>
        postingBase.get<ContentDetails>(`content/${id}${asOfDate ? `?asOfDate=${asOfDate}` : ''}`),
    updateStatus: (id: string, newStatus: string, note?: string, changedBy?: string) =>
        postingBase.patch(`content/${id}/status`, { new_status: newStatus, note, changed_by: changedBy }),
    markAsPosted: (id: string, changedBy?: string) =>
        postingBase.patch(`content/${id}/post`, { changed_by: changedBy }),
    undoStatus: (id: string) =>
        postingBase.post(`content/${id}/undo`),
};

// ─── Content Head API ───
const contentHeadBase = axios.create({
    baseURL: API_BASE_URL,
});

attachAuthInterceptor(contentHeadBase);

export const contentHeadApi = {
    getWriters: () => contentHeadBase.get<TeamMember[]>('/api/content-head/writers'),
    createWriter: (data: any) => contentHeadBase.post('/api/content-head/writers', data),
    deleteWriter: (id: string) => contentHeadBase.delete(`/api/content-head/writers/${id}`),
    assignWriterToClient: (clientId: string, employeeId: string | null, unassignId?: string | null) =>
        contentHeadBase.patch(`/api/content-head/clients/${clientId}/assign-writer`, { employee_id: employeeId, unassign_id: unassignId }),
};


const notificationBase = axios.create({
    baseURL: API_BASE_URL,
});

attachAuthInterceptor(notificationBase);

export interface NotificationItem {
    id: string;
    is_read: boolean;
    read_at: string | null;
    notification_id: string;
    notifications: {
        title: string;
        message: string;
        type: 'INFO' | 'WARNING' | 'URGENT';
        created_at: string;
        sender_id: string;
    };
}

export interface NotificationTarget {
    type: 'ALL' | 'ROLE' | 'ROLE_IDENTIFIER' | 'USER';
    value?: string;
}

export const notificationApi = {
    getNotifications: () => notificationBase.get<NotificationItem[]>('/api/notifications'),
    getUnreadCount: () => notificationBase.get<{ count: number }>('/api/notifications/unread-count'),
    markAsRead: (notificationId: string) => notificationBase.patch(`/api/notifications/${notificationId}/read`),
    sendNotification: (payload: {
        title: string;
        message: string;
        type: 'INFO' | 'WARNING' | 'URGENT';
        target: NotificationTarget;
    }) => notificationBase.post('/api/notifications/send', payload),
};

export interface SystemSetting {
    key: string;
    value: any;
    updated_at: string;
}

export const settingsApi = {
    getSettings: () => api.get<SystemSetting[]>('/api/settings'),
    updateSetting: (key: string, value: any) => adminBase.patch<SystemSetting>('/api/admin/settings', { key, value }),
};

// ─── Emergency Tasks API ───
export const emergencyApi = {
    getToday: () => api.get<ContentItem[]>('/api/emergency/today'),
    getAll: () => api.get<ContentItem[]>('/api/emergency/all'),
    getMonth: (month: string) => api.get<ContentItem[]>(`/api/emergency/month?month=${month}`),
    toggle: (id: string) => api.post(`/api/emergency/${id}/toggle`),
};

const ROLE_PATHS: Record<string, string[]> = {
    '/ph/': ['ph', 'production head', 'admin', 'gm', 'manager', 'coo'],
    '/admin/': ['admin'],
    '/gm/': ['gm', 'general manager', 'admin'],
    '/manager/': ['manager', 'admin'],
    '/coo/': ['coo', 'admin'],
    '/tl/': ['tl', 'team lead', 'admin'],
    '/posting/': ['posting', 'posting team', 'admin'],
    '/employee/': ['employee', 'admin'],
    '/content-head/': ['content head', 'admin'],
};

const handleAuthError = (error: any) => {
    if (typeof window === 'undefined') return Promise.reject(error);
    const status = error.response?.status;
    const pathname = window.location.pathname;

    if (status === 401) {
        if (pathname !== '/') window.location.href = '/';
    } else if (status === 403) {
        // Detect if we're on a role-restricted page that this user can't access
        // This usually means a session conflict (another user logged in on the same browser)
        const isRolePage = Object.keys(ROLE_PATHS).some(prefix => pathname.startsWith(prefix));
        if (isRolePage && pathname !== '/') {
            console.warn('[API] 403 on role-restricted page — possible session conflict. Redirecting to login.');
            // Sign out via supabase to clear the conflicting session
            import('@/utils/supabase/client').then(({ createClient }) => {
                createClient().auth.signOut().finally(() => {
                    window.location.href = '/?error=session_conflict';
                });
            });
        }
    }
    return Promise.reject(error);
};


api.interceptors.response.use((r) => r, handleAuthError);
adminBase.interceptors.response.use((r) => r, handleAuthError);
cooBase.interceptors.response.use((r) => r, handleAuthError);
phBase.interceptors.response.use((r) => r, handleAuthError);
employeeBase.interceptors.response.use((r) => r, handleAuthError);
tlBase.interceptors.response.use((r) => r, handleAuthError);
postingBase.interceptors.response.use((r) => r, handleAuthError);
contentHeadBase.interceptors.response.use((r) => r, handleAuthError);
notificationBase.interceptors.response.use((r) => r, handleAuthError);

// ─── Dashboard APIs (Role-Aware) ───
export const dashboardApi = {
    getPendingImportant: () => api.get<ContentItem[]>('/api/dashboard/pending-important'),
};

export const publicApi = {
    submitOnboarding: (data: { full_name: string; email: string; phone_number?: string }) =>
        axios.post(`${API_BASE_URL}/api/onboarding/submit`, data),
};

export default api;
