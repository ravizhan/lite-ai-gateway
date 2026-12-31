<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import type { Analysis } from '@lmfpd/shared/types'

const props = defineProps<{ analysis: Analysis; anomalous: number[] }>()
const { t } = useI18n()
const previewCount = 5
const showAll = ref(false)
watch(() => props.analysis, () => { showAll.value = false })
const rows = computed(() => showAll.value ? props.analysis.results : props.analysis.results.slice(0, previewCount))
const notice = computed(() => {
  const { decision, probability } = props.analysis
  if (decision === 'partial') return 'partial'
  if (probability === null) return 'uncalibrated'
  if (probability < 0.75) return 'lowConfidence'
  return null
})

// 置信度只在库内校准。接近边界时不要把非零概率舍入成 0% 或 100%。
function confidence(value: number | null) {
  if (value === null) return '—'
  if (value > 0 && value < 0.001) return '<0.1%'
  if (value > 0.999) return '>99.9%'
  return `${(value * 100).toFixed(1)}%`
}
</script>

<template>
  <UCard :ui="{ body: 'p-0 sm:p-0' }">
    <template #header>
      <h2 class="text-sm font-semibold text-(--ui-text-highlighted)">{{ t('fingerprint.results.title') }}</h2>
      <p v-if="rows.length" class="mt-1 text-xs text-(--ui-text-muted)">{{ t('fingerprint.results.referenceNote') }}</p>
    </template>
    <div v-if="anomalous.length || (rows.length && notice)" class="grid gap-2 p-4 sm:px-6">
      <UAlert
        v-if="anomalous.length"
        color="warning"
        variant="subtle"
        icon="i-lucide-triangle-alert"
        :title="t('fingerprint.results.abnormal', { samples: anomalous.map(i => i + 1).join(t('fingerprint.results.separator')) })"
      />
      <UAlert
        v-if="rows.length && notice"
        :color="notice === 'uncalibrated' ? 'info' : 'warning'"
        variant="subtle"
        icon="i-lucide-triangle-alert"
        :title="t(`fingerprint.results.${notice}`, { used: analysis.used_outputs })"
      />
    </div>
    <UEmpty
      v-if="!rows.length"
      icon="i-lucide-hash"
      variant="naked"
      :title="t('fingerprint.results.noRanking')"
      :description="t(analysis.decision === 'not_model' ? 'fingerprint.results.notModel' : 'fingerprint.results.unscorable')"
    />
    <template v-else>
      <table class="w-full text-sm tabular-nums" :aria-label="t('fingerprint.results.title')">
        <thead class="bg-(--ui-bg-muted) text-xs text-(--ui-text-muted)">
          <tr>
            <th scope="col" class="w-10 py-2 font-medium sm:w-16">#</th>
            <th scope="col" class="py-2 text-left font-medium">{{ t('cols.model') }}</th>
            <th scope="col" class="px-2 py-2 text-right font-medium sm:px-6">{{ t('fingerprint.results.score') }}</th>
            <th scope="col" class="pr-3 text-right font-medium sm:pr-6">{{ t('fingerprint.results.confidence') }}</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-(--ui-border)">
          <tr v-for="(row, i) in rows" :key="row.model" class="first:bg-(--ui-primary)/5 first:font-semibold first:text-(--ui-text-highlighted)">
            <td class="text-center text-xs" :class="i === 0 ? 'text-(--ui-primary)' : 'text-(--ui-text-muted)'">{{ i + 1 }}</td>
            <th scope="row" class="py-3 text-left wrap-anywhere" :class="i === 0 ? 'font-semibold' : 'font-normal'">
              {{ row.display_name }}
              <span class="block text-xs font-normal text-(--ui-text-muted) sm:ml-2 sm:inline">{{ row.family_name }}</span>
            </th>
            <td class="px-2 text-right text-xs whitespace-nowrap sm:px-6 sm:text-sm">{{ Math.abs(row.score) < 0.0005 ? '0.000' : row.score.toFixed(3) }}</td>
            <td class="pr-3 text-right whitespace-nowrap sm:pr-6">{{ confidence(row.probability) }}</td>
          </tr>
        </tbody>
      </table>
      <div v-if="analysis.results.length > previewCount" class="border-t border-(--ui-border) p-1">
        <UButton
          block
          size="sm"
          color="neutral"
          variant="ghost"
          :aria-expanded="showAll"
          :label="showAll ? t('fingerprint.results.showTop', { count: previewCount }) : t('fingerprint.results.showAll', { count: analysis.results.length })"
          trailing-icon="i-lucide-chevron-down"
          :ui="{ trailingIcon: showAll ? 'rotate-180' : '' }"
          @click="showAll = !showAll"
        />
      </div>
    </template>
  </UCard>
</template>
