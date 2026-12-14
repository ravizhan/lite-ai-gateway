import { z } from 'zod'
import { DEFAULT_GATEWAY_SETTINGS, type GatewaySettings } from '../shared/api.ts'
import type { Db } from './db/types.ts'

/** 亲和规则等网关配置文档所在行 */
const GATEWAY_SETTINGS_KEY = 'gateway'
/** 调试模式开关所在行，值为 '1' / '0' */
const DEBUG_MODE_KEY = 'debug_mode'

const MAX_TTL_SECONDS = 31_536_000
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/
const BODY_PATH_PATTERN = /^[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*$/
const RESERVED_BODY_SEGMENTS: Record<string, true> = {
  ['__proto__']: true as const,
  prototype: true as const,
  constructor: true as const,
}

const headerSourceSchema = z.object({
  type: z.literal('header'),
  key: z.string().min(1).max(256).regex(HEADER_NAME_PATTERN, 'invalid header name'),
}).strict()

const bodySourceSchema = z.object({
  type: z.literal('body'),
  key: z.string().min(1).max(256).regex(BODY_PATH_PATTERN, 'invalid body path'),
}).strict()

const derivedSourceSchema = z.object({
  type: z.literal('derived'),
  key: z.literal(''),
}).strict()

const affinityKeySourceSchema = z.discriminatedUnion('type', [
  headerSourceSchema,
  bodySourceSchema,
  derivedSourceSchema,
])

const affinityRuleSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    enabled: z.boolean(),
    modelPattern: z.string().max(4096),
    pathPattern: z.string().max(4096),
    userAgent: z.string().max(512),
    valuePattern: z.string().max(4096),
    ttlSeconds: z.number().int().min(0).max(MAX_TTL_SECONDS),
    keySources: z.array(affinityKeySourceSchema).max(128),
  })
  .strict()

const affinitySettingsSchema = z
  .object({
    enabled: z.boolean(),
    ttlSeconds: z.number().int().min(0).max(MAX_TTL_SECONDS),
    rules: z.array(affinityRuleSchema).max(256),
  })
  .strict()
  .superRefine((settings, ctx) => {
    const names = Object.create(null) as Record<string, true>
    settings.rules.forEach((rule, index) => {
      if (names[rule.name]) {
        ctx.addIssue({
          code: 'custom',
          path: ['rules', index, 'name'],
          message: 'rule names must be unique',
        })
      }
      names[rule.name] = true

      for (const field of ['modelPattern', 'pathPattern', 'valuePattern'] as const) {
        if (rule[field] === '') continue
        try {
          // Compile at validation time so malformed patterns cannot reach request handling.
          new RegExp(rule[field])
        } catch {
          ctx.addIssue({
            code: 'custom',
            path: ['rules', index, field],
            message: 'invalid regular expression',
          })
        }
      }

      for (const [sourceIndex, source] of rule.keySources.entries()) {
        if (source.type !== 'body') continue
        const segments = source.key.split('.')
        if (segments.some((segment) => RESERVED_BODY_SEGMENTS[segment] === true)) {
          ctx.addIssue({
            code: 'custom',
            path: ['rules', index, 'keySources', sourceIndex, 'key'],
            message: 'body path contains a reserved segment',
          })
        }
      }
    })
  })

export const gatewaySettingsSchema = z
  .object({
    affinity: affinitySettingsSchema,
  })
  .strict()

/** PUT /api/admin/settings/debug 的严格 body：只接受 debugMode。 */
export const debugModeSchema = z.object({ debugMode: z.boolean() }).strict()

/** 默认设置只读共享（写入方是唯一校验点）：调用方只读，禁止修改。 */
const DEFAULT_SETTINGS: GatewaySettings = deepFreeze(DEFAULT_GATEWAY_SETTINGS)

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

/**
 * 写入方用 gatewaySettingsSchema 校验后才落库，读取只做 JSON.parse，避免热路径跑完整 schema。
 * 只取 affinity：旧版本文档里的 debugMode 已迁到独立键，读取时丢弃。
 */
function parseGatewaySettings(value: string): GatewaySettings {
  try {
    return { affinity: (JSON.parse(value) as GatewaySettings).affinity }
  } catch {
    throw new Error('invalid persisted gateway settings')
  }
}

/** Load persisted settings; an absent row intentionally resolves to the legacy defaults. */
export async function loadGatewaySettings(db: Db): Promise<GatewaySettings> {
  const row = await db.get<{ value: string }>(
    'SELECT value FROM settings WHERE key = ?',
    GATEWAY_SETTINGS_KEY,
  )
  return row ? parseGatewaySettings(row.value) : DEFAULT_SETTINGS
}

/** 调试模式开关；无记录视为关闭 */
export async function loadDebugMode(db: Db): Promise<boolean> {
  const row = await db.get<{ value: string }>(
    'SELECT value FROM settings WHERE key = ?',
    DEBUG_MODE_KEY,
  )
  return row?.value === '1'
}

export interface RelaySettings extends GatewaySettings {
  debugMode: boolean
}

/** chat/responses 热路径：一次查询同时读亲和设置与调试开关 */
export async function loadRelaySettings(db: Db): Promise<RelaySettings> {
  const rows = await db.all<{ key: string; value: string }>(
    'SELECT key, value FROM settings WHERE key IN (?, ?)',
    GATEWAY_SETTINGS_KEY,
    DEBUG_MODE_KEY,
  )
  let affinity = DEFAULT_SETTINGS.affinity
  let debugMode = false
  for (const row of rows) {
    if (row.key === DEBUG_MODE_KEY) debugMode = row.value === '1'
    else affinity = parseGatewaySettings(row.value).affinity
  }
  return { affinity, debugMode }
}

/**
 * Persist the complete settings document and invalidate every existing sticky binding.
 * Clearing the binding table prevents a changed rule/TTL from reusing an old winner.
 * 调用方负责用 gatewaySettingsSchema 校验。
 */
export async function saveGatewaySettings(db: Db, settings: GatewaySettings): Promise<GatewaySettings> {
  await db.run(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    GATEWAY_SETTINGS_KEY,
    JSON.stringify(settings),
  )
  await db.run('DELETE FROM llm_session_affinity')
  return settings
}

/** 调试开关独立存键：不动亲和规则，也不清空亲和绑定 */
export async function saveDebugMode(db: Db, debugMode: boolean): Promise<void> {
  await db.run(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    DEBUG_MODE_KEY,
    debugMode ? '1' : '0',
  )
}

