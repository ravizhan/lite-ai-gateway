import type { H3 } from 'h3'
import { readBody } from 'h3'
import type { DebugModeSettings } from '../../shared/api.ts'
import { requireAdmin } from '../auth.ts'
import { getDb } from '../db/index.ts'
import {
  debugModeSchema,
  gatewaySettingsSchema,
  loadDebugMode,
  loadGatewaySettings,
  saveDebugMode,
  saveGatewaySettings,
} from '../settings.ts'
import { parseBody } from './common.ts'

/** 网关设置（亲和规则）与调试模式开关的读写 API；两者分键存储，互不覆盖。 */
export function registerSettings(app: H3): void {
  app.get('/api/admin/settings', async (event) => {
    requireAdmin(event)
    return loadGatewaySettings(getDb(event))
  })

  app.put('/api/admin/settings', async (event) => {
    requireAdmin(event)
    const settings = parseBody(gatewaySettingsSchema, await readBody(event))
    return saveGatewaySettings(getDb(event), settings)
  })

  app.get('/api/admin/settings/debug', async (event): Promise<DebugModeSettings> => {
    requireAdmin(event)
    return { debugMode: await loadDebugMode(getDb(event)) }
  })

  app.put('/api/admin/settings/debug', async (event): Promise<DebugModeSettings> => {
    requireAdmin(event)
    const { debugMode } = parseBody(debugModeSchema, await readBody(event))
    await saveDebugMode(getDb(event), debugMode)
    return { debugMode }
  })
}
