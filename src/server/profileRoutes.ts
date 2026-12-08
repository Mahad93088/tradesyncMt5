import type { Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { writeAuditLog } from './billingService.ts';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  DEFAULT_TIMEZONE,
  normalizeNotificationPreferences,
  resolveProfileSettings,
  validateProfileSettingsInput,
} from '../lib/profileSettings.ts';

export interface ProfileRouteContext {
  registerRoute: (
    method: 'get' | 'post' | 'put' | 'delete',
    pathWithApi: string,
    handler: (req: Request, res: Response) => any
  ) => void;
  authenticateSupabaseCaller: (
    req: Request,
    res: Response,
    options?: { requireAdmin?: boolean; requireServiceRole?: boolean }
  ) => Promise<any>;
  getServiceRoleClient: () => SupabaseClient | null;
  supabaseUrl: string;
  publishableKey: string;
}

const PROFILE_SELECT_COLUMNS =
  'id, email, full_name, avatar_url, role, status, phone, created_at, updated_at';

export function registerProfileRoutes(ctx: ProfileRouteContext): void {
  const {
    registerRoute,
    authenticateSupabaseCaller,
    getServiceRoleClient,
    supabaseUrl,
    publishableKey,
  } = ctx;

  const readLatestUserMetadata = async (params: {
    userId: string;
    token: string;
    fallbackMetadata?: Record<string, any> | null;
    serviceClient: SupabaseClient | null;
  }): Promise<{ metadata: Record<string, any>; error: string | null; unavailable?: boolean }> => {
    const { userId, token, fallbackMetadata, serviceClient } = params;

    const adminAuth = (serviceClient as any)?.auth?.admin;
    if (adminAuth && typeof adminAuth.getUserById === 'function') {
      try {
        const res = await adminAuth.getUserById(userId);
        if (res?.error) {
          return { metadata: fallbackMetadata || {}, error: res.error.message || 'Failed to load user metadata.' };
        }
        return {
          metadata: (res?.data?.user?.user_metadata as Record<string, any>) || fallbackMetadata || {},
          error: null,
        };
      } catch (err: any) {
        return {
          metadata: fallbackMetadata || {},
          error: err?.message || 'Failed to load user metadata.',
        };
      }
    }

    if (supabaseUrl && publishableKey && token) {
      try {
        const resp = await fetch(`${supabaseUrl}/auth/v1/user`, {
          method: 'GET',
          headers: {
            apikey: publishableKey,
            Authorization: `Bearer ${token}`,
          },
        });
        if (!resp.ok) {
          const errJson = await resp.json().catch(() => null);
          return {
            metadata: fallbackMetadata || {},
            error: errJson?.msg || errJson?.error_description || errJson?.error || `HTTP ${resp.status} loading user metadata.`,
          };
        }
        const userJson: any = await resp.json().catch(() => null);
        return {
          metadata: (userJson?.user_metadata as Record<string, any>) || fallbackMetadata || {},
          error: null,
        };
      } catch (err: any) {
        return {
          metadata: fallbackMetadata || {},
          error: err?.message || 'Network error loading user metadata.',
        };
      }
    }

    return {
      metadata: fallbackMetadata || {},
      error: null,
      unavailable: !fallbackMetadata,
    };
  };

  const persistUserMetadata = async (params: {
    userId: string;
    token: string;
    nextMetadata: Record<string, any>;
    serviceClient: SupabaseClient | null;
  }): Promise<{ ok: boolean; statusCode?: number; error?: string }> => {
    const { userId, token, nextMetadata, serviceClient } = params;

    const adminAuth = (serviceClient as any)?.auth?.admin;
    if (adminAuth && typeof adminAuth.updateUserById === 'function') {
      try {
        const res = await adminAuth.updateUserById(userId, { user_metadata: nextMetadata });
        if (res?.error) {
          return { ok: false, statusCode: 500, error: res.error.message || 'Failed to persist user preferences.' };
        }
        return { ok: true };
      } catch (err: any) {
        return { ok: false, statusCode: 500, error: err?.message || 'Failed to persist user preferences.' };
      }
    }

    if (supabaseUrl && publishableKey && token) {
      try {
        const resp = await fetch(`${supabaseUrl}/auth/v1/user`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            apikey: publishableKey,
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ data: nextMetadata }),
        });
        if (!resp.ok) {
          const errJson = await resp.json().catch(() => null);
          return {
            ok: false,
            statusCode: resp.status >= 400 ? resp.status : 502,
            error:
              errJson?.msg ||
              errJson?.error_description ||
              errJson?.error ||
              `HTTP ${resp.status} persisting user preferences.`,
          };
        }
        return { ok: true };
      } catch (err: any) {
        return { ok: false, statusCode: 502, error: err?.message || 'Network error persisting user preferences.' };
      }
    }

    return {
      ok: false,
      statusCode: 503,
      error: 'Server Auth Admin capability is unavailable; unable to persist profile preferences durably.',
    };
  };

  const formatProfileResponse = (profileRow: Record<string, any>, userMetadata: Record<string, any>) => {
    const resolved = resolveProfileSettings({
      profileRow,
      userMetadata,
      fallbackEmail: profileRow.email,
    });
    return {
      id: profileRow.id,
      email: profileRow.email || '',
      fullName: resolved.fullName,
      phone: resolved.phone,
      avatarUrl: resolved.avatarUrl,
      role: profileRow.role || 'trader',
      status: profileRow.status || 'active',
      timezone: resolved.timezone || DEFAULT_TIMEZONE,
      notificationPreferences: normalizeNotificationPreferences(
        resolved.notificationPreferences,
        DEFAULT_NOTIFICATION_PREFERENCES
      ),
      createdAt: profileRow.created_at || new Date().toISOString(),
      updatedAt: profileRow.updated_at || new Date().toISOString(),
    };
  };

  // GET /api/v1/profile/me — Load authenticated caller's own profile & notification preferences
  registerRoute('get', '/api/v1/profile/me', async (req: Request, res: Response) => {
    const caller = await authenticateSupabaseCaller(req, res);
    if (!caller) return;

    const serviceClient = getServiceRoleClient();
    const dbClient = serviceClient || caller.authClient;

    try {
      const { data: profileRow, error: profileErr } = await dbClient
        .from('profiles')
        .select(PROFILE_SELECT_COLUMNS)
        .eq('id', caller.user.id)
        .maybeSingle();

      if (profileErr) {
        return res.status(500).json({
          success: false,
          error: profileErr.message || 'Failed to load profile from database.',
        });
      }

      if (!profileRow) {
        return res.status(404).json({
          success: false,
          code: 'PROFILE_NOT_FOUND',
          error: 'Profile record not found in public.profiles.',
        });
      }

      const metaRes = await readLatestUserMetadata({
        userId: caller.user.id,
        token: caller.token,
        fallbackMetadata: (caller.user as any).user_metadata || {},
        serviceClient,
      });

      if (metaRes.error && !caller.user?.user_metadata) {
        return res.status(502).json({
          success: false,
          error: metaRes.error,
        });
      }

      return res.status(200).json({
        success: true,
        profile: formatProfileResponse(profileRow, metaRes.metadata),
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to load authenticated user profile.',
      });
    }
  });

  // PUT /api/v1/profile/me — Persist authenticated caller's own profile & notification preferences
  registerRoute('put', '/api/v1/profile/me', async (req: Request, res: Response) => {
    const caller = await authenticateSupabaseCaller(req, res);
    if (!caller) return;

    const serviceClient = getServiceRoleClient();
    const dbClient = serviceClient || caller.authClient;
    const body = req.body || {};

    // Strict ownership enforcement: reject any cross-user targeting attempt
    if (
      (body.userId !== undefined && String(body.userId).trim() !== caller.user.id) ||
      (body.id !== undefined && String(body.id).trim() !== caller.user.id)
    ) {
      await writeAuditLog(serviceClient, {
        actorId: caller.user.id,
        actorRole: (caller.profile?.role as any) || 'trader',
        action: 'PROFILE_CROSS_USER_UPDATE_DENIED',
        targetType: 'profiles',
        targetId: String(body.userId || body.id || ''),
        result: 'denied',
        details: `Blocked attempt by ${caller.user.id} to modify another user's profile settings.`,
      });
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN_CROSS_USER_PROFILE',
        error: 'Forbidden: You may only modify your own authenticated profile and notification settings.',
      });
    }

    // Strict anti-privilege-escalation guard: block role/status/email tampering
    if (body.role !== undefined || body.status !== undefined || body.email !== undefined) {
      await writeAuditLog(serviceClient, {
        actorId: caller.user.id,
        actorRole: (caller.profile?.role as any) || 'trader',
        action: 'PROFILE_PRIVILEGE_TAMPER_DENIED',
        targetType: 'profiles',
        targetId: caller.user.id,
        result: 'denied',
        details: `Blocked attempt by ${caller.user.id} to mutate privileged fields (role/status/email) via self-profile endpoint.`,
      });
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN_PRIVILEGED_FIELD',
        error: 'Forbidden: Account role, status, and email cannot be modified via profile settings.',
      });
    }

    const validation = validateProfileSettingsInput(body);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_PROFILE_INPUT',
        error: validation.error || 'Invalid profile settings payload.',
      });
    }

    try {
      const { data: existingProfile, error: existingErr } = await dbClient
        .from('profiles')
        .select(PROFILE_SELECT_COLUMNS)
        .eq('id', caller.user.id)
        .maybeSingle();

      if (existingErr) {
        return res.status(500).json({
          success: false,
          error: existingErr.message || 'Failed to read existing profile record.',
        });
      }

      if (!existingProfile) {
        return res.status(404).json({
          success: false,
          code: 'PROFILE_NOT_FOUND',
          error: 'Profile record not found in public.profiles.',
        });
      }

      const metaRead = await readLatestUserMetadata({
        userId: caller.user.id,
        token: caller.token,
        fallbackMetadata: (caller.user as any).user_metadata || {},
        serviceClient,
      });

      if (metaRead.error) {
        return res.status(502).json({
          success: false,
          error: metaRead.error,
        });
      }

      const existingMeta = metaRead.metadata || {};
      const resolvedExisting = resolveProfileSettings({
        profileRow: existingProfile,
        userMetadata: existingMeta,
        fallbackEmail: existingProfile.email,
      });

      const nextFullName = validation.fullName !== undefined ? validation.fullName : resolvedExisting.fullName;
      const nextPhone = validation.phone !== undefined ? validation.phone : resolvedExisting.phone;
      const nextTimezone = validation.timezone !== undefined ? validation.timezone : resolvedExisting.timezone;
      const nextNotificationPrefs = normalizeNotificationPreferences(
        {
          ...resolvedExisting.notificationPreferences,
          ...(validation.notificationPreferences || {}),
        },
        DEFAULT_NOTIFICATION_PREFERENCES
      );

      const nowIso = new Date().toISOString();
      let updatedProfileRow = existingProfile;
      let updatedProfilesTable = false;

      if (validation.fullName !== undefined || validation.phone !== undefined) {
        const profileUpdatePayload: Record<string, any> = {
          updated_at: nowIso,
        };
        if (validation.fullName !== undefined) {
          profileUpdatePayload.full_name = nextFullName;
        }
        if (validation.phone !== undefined) {
          profileUpdatePayload.phone = nextPhone;
        }

        const { data: savedProfile, error: saveProfileErr } = await dbClient
          .from('profiles')
          .update(profileUpdatePayload)
          .eq('id', caller.user.id)
          .select(PROFILE_SELECT_COLUMNS)
          .maybeSingle();

        if (saveProfileErr) {
          return res.status(saveProfileErr.message?.includes('Security error') ? 403 : 500).json({
            success: false,
            error: saveProfileErr.message || 'Failed to update profile record in PostgreSQL.',
          });
        }

        if (!savedProfile) {
          return res.status(404).json({
            success: false,
            code: 'PROFILE_NOT_FOUND',
            error: 'Profile record not found during update.',
          });
        }

        updatedProfileRow = savedProfile;
        updatedProfilesTable = true;
      }

      const nextUserMetadata = {
        ...existingMeta,
        full_name: nextFullName,
        phone: nextPhone,
        timezone: nextTimezone,
        notification_preferences: nextNotificationPrefs,
      };

      const metaPersist = await persistUserMetadata({
        userId: caller.user.id,
        token: caller.token,
        nextMetadata: nextUserMetadata,
        serviceClient,
      });

      if (!metaPersist.ok) {
        // Best-effort rollback of public.profiles columns if metadata persistence failed so DB/Auth remain consistent
        if (updatedProfilesTable) {
          try {
            await dbClient
              .from('profiles')
              .update({
                full_name: existingProfile.full_name ?? null,
                phone: existingProfile.phone ?? null,
                updated_at: existingProfile.updated_at || nowIso,
              })
              .eq('id', caller.user.id);
          } catch {
            // ignore rollback error
          }
        }

        await writeAuditLog(serviceClient, {
          actorId: caller.user.id,
          actorRole: (caller.profile?.role as any) || 'trader',
          action: 'PROFILE_SETTINGS_UPDATED',
          targetType: 'profiles',
          targetId: caller.user.id,
          result: 'failed',
          details: `Failed to persist profile/notification settings for ${caller.user.id}: ${metaPersist.error}`,
        });

        return res.status(metaPersist.statusCode || 500).json({
          success: false,
          persisted: false,
          error: metaPersist.error || 'Failed to persist profile preferences.',
        });
      }

      await writeAuditLog(serviceClient, {
        actorId: caller.user.id,
        actorRole: (caller.profile?.role as any) || 'trader',
        action: 'PROFILE_SETTINGS_UPDATED',
        targetType: 'profiles',
        targetId: caller.user.id,
        result: 'success',
        details: `Updated personal settings for ${existingProfile.email || caller.user.id} (${existingProfile.role}).`,
      });

      return res.status(200).json({
        success: true,
        persisted: true,
        profile: formatProfileResponse(updatedProfileRow, nextUserMetadata),
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        persisted: false,
        error: err?.message || 'Unexpected error while saving profile settings.',
      });
    }
  });
}
