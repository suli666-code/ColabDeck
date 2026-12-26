import { THEME_IDS, UpdateSettingsSchema } from '@colab-deck/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';

const DesktopThemeSchema = z.object({
  theme: z.enum(THEME_IDS),
});

export function registerSettingsRoutes(fastify: FastifyInstance, ctx: AppContext): void {
  fastify.get('/api/settings', async () => {
    return { settings: ctx.db.getSettings() };
  });

  fastify.put('/api/settings', async (req) => {
    const patch = UpdateSettingsSchema.parse(req.body ?? {});
    const prev = ctx.db.getSettings();
    const settings = ctx.db.updateSettings(patch);

    if (patch.ccuPollIntervalSec && patch.ccuPollIntervalSec !== prev.ccuPollIntervalSec) {
      ctx.ccuPoller.restart();
    }
    if (patch.telemetryIntervalSec && patch.telemetryIntervalSec !== prev.telemetryIntervalSec) {
      ctx.telemetryService.restart();
    }
    if (
      (patch.colabOAuthClientId !== undefined || patch.colabOAuthClientSecret !== undefined) &&
      settings.colabOAuthConfigured
    ) {
      void ctx.ccuPoller.refreshAllNow().catch(() => undefined);
    }

    return { settings };
  });

  fastify.post('/api/desktop/theme', async (req) => {
    const parsed = DesktopThemeSchema.parse(req.body ?? {});
    ctx.desktopHooks?.onThemeChanged?.(parsed.theme);
    return {
      ok: true,
      frameless: Boolean(ctx.desktopHooks?.isFramelessWindow),
    };
  });
}
