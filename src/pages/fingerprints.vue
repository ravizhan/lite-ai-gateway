<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import type { FingerprintTarget } from '../../shared/api'
import FingerprintResults from '@/components/FingerprintResults.vue'
import { useFingerprint } from '@/composables/useFingerprint'
import { api } from '@/lib/api'
import { formatLocalTs } from '@/lib/time'

const { t } = useI18n()
const toast = useToast()
const { bank, samples, result, phase, busy, downloadBytes, problem, run, stop, reset } = useFingerprint()
const targets = shallowRef<FingerprintTarget[]>([])
const loading = ref(true)
const loadError = ref('')
const providerId = ref<number>()
const modelId = ref<number>()
const protocol = ref<'chat' | 'responses'>('chat')
const stream = ref(true)
const providers = computed(() => {
  const names = new Map(targets.value.map(row => [row.provider_id, row.provider_name]))
  return Array.from(names, ([value, label]) => ({ value, label }))
})
const models = computed(() => targets.value.filter(row => row.provider_id === providerId.value))
const modelOptions = computed(() => models.value.map(row => ({
  value: row.id, label: row.alias ? `${row.model} (${row.alias})` : row.model,
})))
const target = computed(() => models.value.find(row => row.id === modelId.value))
const supportsResponses = computed(() => models.value[0]?.supports_responses === 1)
const protocols = [
  { label: 'Chat Completions', value: 'chat' as const },
  { label: 'Responses', value: 'responses' as const },
]

async function loadTargets() {
  loading.value = true
  loadError.value = ''
  try {
    targets.value = await api<FingerprintTarget[]>('/api/admin/fingerprints/targets')
    if (providers.value.length === 1) providerId.value = providers.value[0].value
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : t('common.operationFailed')
  } finally {
    loading.value = false
  }
}
onMounted(loadTargets)
watch(providerId, () => {
  modelId.value = models.value.length === 1 ? models.value[0].id : undefined
  if (!supportsResponses.value) protocol.value = 'chat'
})
watch([providerId, modelId, protocol, stream], reset)

function collect(index?: number) {
  if (target.value) void run({ target: target.value, protocol: protocol.value, stream: stream.value }, index)
}

async function checkBank() {
  const version = bank.value?.version
  await run()
  if (bank.value && !problem.value && !bank.value.incompatible && bank.value.source !== 'cache') {
    const changed = version && version !== bank.value.version
    toast.add({ title: t(changed ? 'fingerprint.updated' : 'fingerprint.checked'), color: 'success' })
  }
}

const bankStatus = computed(() => {
  if (phase.value === 'checking') {
    return downloadBytes.value
      ? t('fingerprint.downloading', { size: (downloadBytes.value / 1e6).toFixed(1) })
      : t('fingerprint.checking')
  }
  if (!bank.value) return t('fingerprint.autoUpdate')
  return t('fingerprint.libraryVersion', { date: formatLocalTs(bank.value.builtAt), count: bank.value.models })
})

const sampleRows = computed(() => samples.value.map((sample, index) => {
  const diagnostic = result.value?.analysis.diagnostics[index]
  const short = sample.state === 'done' && diagnostic && !diagnostic.accepted
  const state = short ? 'short' : sample.state
  const color = state === 'done' ? 'success' : state === 'rejected' || short ? 'warning'
    : state === 'requesting' || state === 'streaming' ? 'primary' : 'neutral'
  return { sample, state, color, minimum: diagnostic?.minimum_numbers } as const
}))
</script>

<template>
  <PageHeader :title="t('nav.fingerprints')" :description="t('fingerprint.description')">
    <UButton
      to="https://github.com/Ikaleio/dubias"
      target="_blank"
      color="neutral"
      variant="ghost"
      label="Dubias"
      trailing-icon="i-lucide-arrow-up-right"
    />
  </PageHeader>

  <USkeleton v-if="loading" class="h-40 w-full" />
  <div v-else-if="loadError" class="grid justify-items-start gap-3">
    <UAlert color="error" variant="subtle" :title="t('fingerprint.targetsFailed')" :description="loadError" />
    <UButton icon="i-lucide-refresh-cw" variant="outline" :label="t('fingerprint.retry')" @click="loadTargets" />
  </div>
  <UEmpty
    v-else-if="!targets.length"
    icon="i-lucide-box"
    :title="t('fingerprint.noTargets')"
    :description="t('fingerprint.noTargetsHelp')"
    :actions="[{ label: t('nav.providers'), to: '/providers' }, { label: t('nav.models'), to: '/models', color: 'neutral', variant: 'outline' }]"
  />
  <template v-else>
    <UCard>
      <form class="flex flex-col gap-5" method="post" @submit.prevent="collect()">
        <div class="grid items-end gap-4 sm:grid-cols-2 xl:grid-cols-[1fr_1.5fr_1fr_auto]">
          <UFormField :label="t('cols.provider')" class="min-w-0">
            <USelectMenu
              v-model="providerId" name="provider" value-key="value" :items="providers" class="w-full"
              :placeholder="t('models.selectProvider')" :disabled="busy" :search-input="{ placeholder: t('common.search') }"
            />
          </UFormField>
          <UFormField :label="t('cols.model')" class="min-w-0">
            <USelectMenu
              v-model="modelId" name="model" value-key="value" :items="modelOptions" class="w-full"
              :placeholder="t('routing.selectModel')" :disabled="busy || !providerId" :search-input="{ placeholder: t('common.search') }"
            />
          </UFormField>
          <UFormField :label="t('cols.protocol')" class="min-w-0">
            <USelect
              v-model="protocol" name="protocol" class="w-full" :items="supportsResponses ? protocols : [protocols[0]]"
              :disabled="busy || !supportsResponses"
            />
          </UFormField>
          <USwitch v-model="stream" name="stream" :label="t('fingerprint.streaming')" :disabled="busy" class="py-1.5" />
        </div>
        <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p class="text-sm text-(--ui-text-muted)">{{ t('fingerprint.cost') }}</p>
          <div class="flex shrink-0 items-center justify-end gap-2">
            <UButton v-if="busy" type="button" color="neutral" variant="outline" :label="t('common.cancel')" @click="stop" />
            <UButton
              type="submit" icon="i-lucide-fingerprint-pattern" :disabled="!target || busy" :loading="busy"
              class="flex-1 justify-center sm:flex-none" :label="t(busy ? `fingerprint.${phase}` : 'fingerprint.start')"
            />
          </div>
        </div>
      </form>
      <template #footer>
        <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-(--ui-text-muted)">
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1" role="status">
            <span class="inline-flex items-center gap-1.5 font-medium"><UIcon name="i-lucide-database" class="size-4" />{{ t('fingerprint.library') }}</span>
            <span :title="bank?.version">{{ bankStatus }}</span>
            <UBadge v-if="bank && phase !== 'checking' && bank.source !== 'official'" color="warning" variant="subtle" size="sm">
              {{ t(`fingerprint.${bank.source}`) }}
            </UBadge>
          </div>
          <UButton
            icon="i-lucide-refresh-cw" color="neutral" variant="ghost" size="xs" :disabled="busy"
            :label="t('fingerprint.check')" @click="checkBank"
          />
        </div>
      </template>
    </UCard>

    <UAlert
      v-if="bank && (bank.incompatible || bank.source === 'cache') && phase !== 'checking'"
      color="warning" variant="subtle" icon="i-lucide-triangle-alert"
      :title="t(bank.incompatible ? 'fingerprint.incompatibleCached' : 'fingerprint.cached')"
    />
    <UAlert
      v-if="problem" :color="problem === 'stopped' ? 'neutral' : 'error'" variant="subtle"
      :title="t(`fingerprint.${problem}`)"
    />

    <section v-if="samples.length" class="grid gap-3" aria-labelledby="fingerprint-samples">
      <div class="flex items-center justify-between gap-3">
        <h2 id="fingerprint-samples" class="text-sm font-semibold text-(--ui-text-highlighted)">{{ t('fingerprint.samples') }}</h2>
        <span v-if="result" class="text-xs text-(--ui-text-muted)" role="status">{{ t('fingerprint.used', { count: result.analysis.used_outputs }) }}</span>
      </div>
      <ol class="grid items-start gap-3 lg:grid-cols-3">
        <li v-for="({ sample, state, color, minimum }, i) in sampleRows" :key="i" class="min-w-0 rounded-lg border border-(--ui-border) p-3 text-sm">
          <div class="flex items-center justify-between gap-2">
            <span class="font-medium">{{ t('fingerprint.sample', { index: i + 1 }) }}</span>
            <UBadge size="sm" :color="color" variant="subtle">{{ t(state === 'streaming' ? 'fingerprint.streamingReply' : `fingerprint.${state}`) }}</UBadge>
          </div>
          <div v-if="sample.expected" class="mt-2 flex flex-wrap justify-between gap-2 text-xs tabular-nums text-(--ui-text-muted)">
            <span>{{ t('fingerprint.numbers', { count: sample.count, expected: sample.expected }) }}</span>
            <span v-if="sample.model" class="wrap-anywhere">{{ sample.model }}</span>
          </div>
          <p v-if="sample.error || state === 'short'" class="mt-2 text-xs text-(--ui-text-muted) wrap-anywhere">
            {{ sample.error ? t(`fingerprint.${sample.error}`) : t('fingerprint.minimum', { minimum }) }} {{ sample.detail }}
          </p>
          <details v-if="sample.text" class="mt-2 text-xs">
            <summary class="cursor-pointer text-(--ui-text-muted)">{{ t('fingerprint.reply') }}</summary>
            <pre class="mt-2 max-h-44 overflow-auto font-mono whitespace-pre-wrap wrap-anywhere">{{ sample.text }}</pre>
          </details>
          <UButton
            v-if="['short', 'rejected', 'stopped'].includes(state)" :disabled="busy" class="mt-2" variant="outline" size="xs"
            icon="i-lucide-refresh-cw" :label="t('fingerprint.resample')" @click="collect(i)"
          />
        </li>
      </ol>
    </section>
    <FingerprintResults v-if="result" :analysis="result.analysis" :anomalous="result.anomalous" />
    <UEmpty
      v-else-if="!samples.length && !problem && !busy"
      icon="i-lucide-fingerprint-pattern" :title="t('fingerprint.empty')" :description="t('fingerprint.emptyHelp')"
    />
  </template>
</template>
