<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { api } from '../lib/api'
import type { ProviderRow } from '../../shared/api'
import { useI18n } from 'vue-i18n'

type ProviderType = ProviderRow['type']

interface HeaderRow {
  key: string
  value: string
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

const props = defineProps<{ provider?: ProviderRow | null }>()
const emit = defineEmits<{ saved: [] }>()
const open = defineModel<boolean>('open', { default: false })

const toast = useToast()
const { t } = useI18n()
const saving = ref(false)
const form = reactive({
  type: 'llm' as ProviderType,
  name: '',
  base_url: '',
  api_key: '',
  supports_responses: false,
  mistral_vibe: false,
  timeout_ms: 0,
  max_concurrency: 0,
  transform_code: '',
  headers: [] as HeaderRow[],
  extra_body: '',
  enabled: true,
})
const errors = reactive({
  name: '',
  base_url: '',
  api_key: '',
  transform_code: '',
  headers: '',
  extra_body: '',
})
const advancedOpen = ref(false)
const typeOptions = computed(() => [
  { label: t('providerForm.llm'), value: 'llm' as ProviderType },
  { label: t('providerForm.embedding'), value: 'embedding' as ProviderType },
])
const isEmbedding = computed(() => form.type === 'embedding')

/** 把存储的 JSON 请求头转成编辑行；没有配置时给一行空输入 */
function headerRows(raw?: string): HeaderRow[] {
  let parsed: Record<string, string>
  try {
    parsed = raw ? (JSON.parse(raw) as Record<string, string>) : {}
  } catch {
    parsed = {}
  }
  const rows = Object.entries(parsed).map(([key, value]) => ({ key, value }))
  return rows.length > 0 ? rows : [{ key: '', value: '' }]
}

/** 收集有效编辑行：全空行忽略，非法名称或重复名称给出表单错误 */
function collectHeaders(): Record<string, string> | null {
  const headers: Record<string, string> = {}
  const seen = new Set<string>()
  errors.headers = ''
  for (const row of form.headers) {
    const name = row.key.trim()
    if (!name) {
      if (row.value.trim()) {
        errors.headers = t('validation.headerNameRequired')
        return null
      }
      continue
    }
    if (!HEADER_NAME_RE.test(name)) {
      errors.headers = t('validation.headerNameInvalid')
      return null
    }
    const key = name.toLowerCase()
    if (seen.has(key)) {
      errors.headers = t('validation.headerDuplicate')
      return null
    }
    seen.add(key)
    headers[name] = row.value
  }
  return headers
}

/** 附加请求体在表单里的展示值：合法且非空的对象才格式化缩进，其余留空 */
function formatExtraBody(raw?: string): string {
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
      return JSON.stringify(parsed, null, 2)
    }
  } catch {
    // 存量脏数据按空处理，保存时由校验兜底
  }
  return ''
}

/** 附加请求体必须是 JSON 对象，且不能设置网关控制的 model/stream */
function validateExtraBody(): boolean {
  errors.extra_body = ''
  const text = form.extra_body.trim()
  if (!text) return true
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    errors.extra_body = t('validation.invalidJson')
    return false
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    errors.extra_body = t('validation.extraBodyObject')
    return false
  }
  if ('model' in parsed || 'stream' in parsed) {
    errors.extra_body = t('validation.extraBodyReserved')
    return false
  }
  return true
}

watch(open, (v) => {
  if (!v) return
  form.type = props.provider?.type === 'embedding' ? 'embedding' : 'llm'
  form.name = props.provider?.name ?? ''
  form.base_url = props.provider?.base_url ?? ''
  form.api_key = ''
  form.supports_responses = (props.provider?.supports_responses ?? 0) === 1
  form.mistral_vibe = (props.provider?.mistral_vibe ?? 0) === 1
  form.timeout_ms = props.provider?.timeout_ms ?? 0
  form.max_concurrency = props.provider?.max_concurrency ?? 0
  form.transform_code = props.provider?.transform_code ?? ''
  form.headers = headerRows(props.provider?.headers)
  form.extra_body = formatExtraBody(props.provider?.extra_body)
  form.enabled = (props.provider?.enabled ?? 1) === 1
  advancedOpen.value = false
  errors.name = errors.base_url = errors.api_key = errors.transform_code = errors.headers = errors.extra_body = ''
})

function validate(): boolean {
  errors.name = form.name.trim() ? '' : t('validation.nameRequired')
  errors.base_url = form.base_url.trim() ? '' : t('validation.baseUrlRequired')
  errors.api_key = !props.provider && !form.api_key.trim() ? t('validation.apiKeyRequired') : ''
  return !errors.name && !errors.base_url && !errors.api_key
}

async function submit() {
  if (!validate()) return
  const headers = collectHeaders()
  if (!headers) {
    advancedOpen.value = true
    return
  }
  if (!validateExtraBody()) {
    advancedOpen.value = true
    return
  }
  errors.transform_code = ''
  saving.value = true
  try {
    const body: Record<string, unknown> = {
      type: form.type,
      name: form.name.trim(),
      base_url: form.base_url.trim(),
      supports_responses: isEmbedding.value ? 0 : form.supports_responses ? 1 : 0,
      mistral_vibe: isEmbedding.value ? 0 : form.mistral_vibe ? 1 : 0,
      timeout_ms: Number(form.timeout_ms) || 0,
      max_concurrency: Number(form.max_concurrency) || 0,
      transform_code: isEmbedding.value ? form.transform_code : '',
      headers: JSON.stringify(headers),
      extra_body: form.extra_body.trim() || '{}',
    }
    if (props.provider) {
      body.enabled = form.enabled ? 1 : 0
      if (form.api_key.trim()) body.api_key = form.api_key.trim()
      await api(`/api/admin/providers/${props.provider.id}`, { method: 'PUT', body })
      toast.add({ title: t('providerForm.updated'), color: 'success' })
    } else {
      body.api_key = form.api_key.trim()
      await api('/api/admin/providers', { method: 'POST', body })
      toast.add({ title: t('providerForm.created'), color: 'success' })
    }
    open.value = false
    emit('saved')
  } catch (e) {
    const message = e instanceof Error ? e.message : t('providerForm.saveFailed')
    if (message.includes('transform_code')) errors.transform_code = message
    if (message.includes('extra_body')) {
      errors.extra_body = message
      advancedOpen.value = true
    }
    toast.add({ title: message, color: 'error' })
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UModal
    v-model:open="open"
    :title="props.provider ? t('providerForm.editTitle') : t('providerForm.addTitle')"
    :description="t('providerForm.description')"
    :ui="{ content: 'sm:max-w-2xl', footer: 'justify-end gap-2' }"
  >
    <template #body>
      <div class="flex flex-col gap-4">
        <UFormField :label="t('providerForm.type')">
          <UTabs
            v-model="form.type"
            :items="typeOptions"
            :content="false"
            class="w-full"
            :ui="{ list: 'w-full', trigger: 'flex-1 justify-center' }"
          />
        </UFormField>
        <UFormField :label="t('common.name')" :required="true" :error="errors.name || undefined">
          <UInput v-model="form.name" placeholder="e.g. DeepSeek" class="w-full" />
        </UFormField>
        <UFormField :label="t('providerForm.baseUrl')" :required="true" :error="errors.base_url || undefined">
          <UInput v-model="form.base_url" placeholder="https://api.deepseek.com" class="w-full" />
        </UFormField>
        <UFormField
          :label="t('providerForm.apiKey')"
          :required="!props.provider"
          :error="errors.api_key || undefined"
          :help="props.provider ? t('providerForm.keepKey') : undefined"
        >
          <UInput v-model="form.api_key" type="password" placeholder="sk-..." class="w-full" />
        </UFormField>
        <UCollapsible v-model:open="advancedOpen" class="rounded-lg border border-(--ui-border)">
          <button
            type="button"
            class="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2.5 text-left"
          >
            <span class="flex items-center gap-2 text-sm font-medium text-(--ui-text-highlighted)">
              <UIcon
                name="i-lucide-chevron-right"
                class="size-4 text-(--ui-text-dimmed) transition-transform [[data-state=open]_&]:rotate-90"
              />
              {{ t('providerForm.advanced') }}
            </span>
          </button>
          <template #content>
            <div class="flex flex-col gap-4 border-t border-(--ui-border) px-3 py-4">
              <UFormField
                :label="t('providerForm.headers')"
                :help="t('providerForm.headersHelp')"
                :error="errors.headers || undefined"
              >
                <div class="flex flex-col gap-2">
                  <div
                    v-for="(row, index) in form.headers"
                    :key="index"
                    class="flex flex-col gap-2 sm:flex-row sm:items-center"
                  >
                    <UInput
                      v-model="row.key"
                      :aria-label="t('providerForm.headerName')"
                      :placeholder="t('providerForm.headerName')"
                      class="w-full font-mono sm:flex-1"
                    />
                    <UInput
                      v-model="row.value"
                      :aria-label="t('providerForm.headerValue')"
                      :placeholder="t('providerForm.headerValue')"
                      class="w-full font-mono sm:flex-[2]"
                    />
                    <UButton
                      icon="i-lucide-x"
                      color="neutral"
                      variant="ghost"
                      :aria-label="t('common.delete')"
                      class="self-end sm:self-auto"
                      @click="form.headers.splice(index, 1)"
                    />
                  </div>
                  <UButton
                    icon="i-lucide-plus"
                    color="neutral"
                    variant="outline"
                    size="sm"
                    :label="t('providerForm.addHeader')"
                    class="self-start"
                    @click="form.headers.push({ key: '', value: '' })"
                  />
                </div>
              </UFormField>
              <UFormField
                :label="t('providerForm.extraBody')"
                :help="t('providerForm.extraBodyHelp')"
                :error="errors.extra_body || undefined"
              >
                <UTextarea
                  v-model="form.extra_body"
                  :rows="5"
                  placeholder='{"reasoning": {"effort": "high"}}'
                  class="w-full font-mono text-sm"
                />
              </UFormField>
            </div>
          </template>
        </UCollapsible>
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <UFormField :label="t('providerForm.timeout')" :help="t('providerForm.timeoutHelp')">
            <UInput v-model.number="form.timeout_ms" type="number" min="0" class="w-full" />
          </UFormField>
          <UFormField :label="t('providerForm.maxConcurrency')" :help="t('providerForm.maxConcurrencyHelp')">
            <UInput v-model.number="form.max_concurrency" type="number" min="0" step="1" class="w-full" />
          </UFormField>
        </div>
        <UFormField
          v-if="isEmbedding"
          :label="t('providerForm.transformCode')"
          :help="t('providerForm.transformCodeHelp')"
          :error="errors.transform_code || undefined"
        >
          <UTextarea v-model="form.transform_code" :rows="6" class="w-full font-mono text-sm" />
        </UFormField>
        <UFormField v-else :label="t('providerForm.supportsResponses')" :help="t('providerForm.supportsResponsesHelp')">
          <USwitch v-model="form.supports_responses" />
        </UFormField>
        <UFormField
          v-if="!isEmbedding"
          :label="t('providerForm.mistralVibe')"
          :help="t('providerForm.mistralVibeHelp')"
        >
          <USwitch v-model="form.mistral_vibe" />
        </UFormField>
        <UFormField v-if="props.provider" :label="t('common.enabled')">
          <USwitch v-model="form.enabled" />
        </UFormField>
      </div>
    </template>
    <template #footer>
      <UButton color="neutral" variant="outline" :label="t('common.cancel')" @click="open = false" />
      <UButton :loading="saving" :label="t('common.save')" @click="submit" />
    </template>
  </UModal>
</template>
