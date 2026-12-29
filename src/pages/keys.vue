<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { api } from '../lib/api'
import { formatLocalTs } from '../lib/time'
import { displayModel } from '../lib/models'
import {
  parseAllowedModels,
  type ApiKeyRow,
  type ModelRow,
  type ModelRouteRow,
} from '../../shared/api'
import { useI18n } from 'vue-i18n'

const toast = useToast()
const { t } = useI18n()
/** 列表行带上解析后的可用模型，避免模板里反复 JSON.parse */
type KeyRow = ApiKeyRow & { allowed: string[] }
const rows = ref<KeyRow[]>([])
const loading = ref(false)
const showForm = ref(false)
const editing = ref<ApiKeyRow | null>(null)
const saving = ref(false)
const newKeyResult = ref<ApiKeyRow | null>(null)
const deleting = ref<ApiKeyRow | null>(null)
const deleteLoading = ref(false)
const showDelete = computed({
  get: () => deleting.value !== null,
  set: (v: boolean) => {
    if (!v) deleting.value = null
  },
})
const showResult = computed({
  get: () => newKeyResult.value !== null,
  set: (v: boolean) => {
    if (!v) newKeyResult.value = null
  },
})

const name = ref('')
const nameError = ref('')
const formModels = ref<string[]>([])
const modelOptions = ref<string[]>([])

const formTitle = computed(() => (editing.value ? t('keys.editTitle') : t('keys.createTitle')))
const formDesc = computed(() => (editing.value ? t('keys.editDesc') : t('keys.createDesc')))
/** 选项 = 网关可调用的对外模型 id（与 /v1/models 一致）；编辑中的历史值即使已下线也保留在选项里 */
const formModelOptions = computed(() => {
  const set = new Set(modelOptions.value)
  for (const model of formModels.value) set.add(model)
  return [...set].sort((a, b) => a.localeCompare(b))
})

async function load() {
  loading.value = true
  try {
    const list = await api<ApiKeyRow[]>('/api/admin/keys')
    rows.value = list.map((row) => ({ ...row, allowed: parseAllowedModels(row.allowed_models) }))
  } finally {
    loading.value = false
  }
}
async function loadModelOptions() {
  const [models, routes] = await Promise.all([
    api<(ModelRow & { provider_name: string })[]>('/api/admin/models'),
    api<(ModelRouteRow & { provider_name: string })[]>('/api/admin/routes'),
  ])
  const set = new Set<string>()
  for (const model of models) if (model.enabled === 1) set.add(displayModel(model))
  for (const route of routes) set.add(route.model)
  modelOptions.value = [...set].sort((a, b) => a.localeCompare(b))
}
onMounted(() => {
  void load()
  void loadModelOptions()
})

function maskKey(key: string) {
  return key.length > 4 ? `sk-••••${key.slice(-4)}` : 'sk-••••'
}

function openCreate() {
  editing.value = null
  name.value = ''
  nameError.value = ''
  formModels.value = []
  showForm.value = true
}

function openEdit(row: KeyRow) {
  editing.value = row
  name.value = row.name
  nameError.value = ''
  formModels.value = [...row.allowed]
  showForm.value = true
}

async function saveKey() {
  nameError.value = name.value.trim() ? '' : t('validation.nameRequired')
  if (nameError.value) return
  saving.value = true
  const body = { name: name.value.trim(), allowed_models: formModels.value }
  try {
    if (editing.value) {
      await api(`/api/admin/keys/${editing.value.id}`, { method: 'PUT', body })
      toast.add({ title: t('keys.updated'), color: 'success' })
      showForm.value = false
      await load()
    } else {
      const created = await api<ApiKeyRow>('/api/admin/keys', { method: 'POST', body })
      toast.add({ title: t('keys.created'), color: 'success' })
      showForm.value = false
      name.value = ''
      formModels.value = []
      newKeyResult.value = created
      await load()
    }
  } catch (e) {
    toast.add({ title: e instanceof Error ? e.message : t('keys.saveFailed'), color: 'error' })
  } finally {
    saving.value = false
  }
}

async function toggleEnabled(row: ApiKeyRow) {
  try {
    await api(`/api/admin/keys/${row.id}`, { method: 'PUT', body: { enabled: row.enabled ? 0 : 1 } })
    row.enabled = row.enabled ? 0 : 1
    toast.add({ title: row.enabled ? t('keys.enabledToast') : t('keys.disabledToast'), color: 'success' })
  } catch (e) {
    toast.add({ title: e instanceof Error ? e.message : t('common.operationFailed'), color: 'error' })
  }
}

async function confirmDelete() {
  if (!deleting.value) return
  deleteLoading.value = true
  try {
    await api(`/api/admin/keys/${deleting.value.id}`, { method: 'DELETE' })
    toast.add({ title: t('keys.deleted'), color: 'success' })
    deleting.value = null
    await load()
  } catch (e) {
    toast.add({ title: e instanceof Error ? e.message : t('common.deleteFailed'), color: 'error' })
  } finally {
    deleteLoading.value = false
  }
}

const columns = computed(() => [
  { accessorKey: 'name', header: t('cols.name') },
  { accessorKey: 'key', header: t('cols.key') },
  { accessorKey: 'allowed_models', header: t('keys.allowedModels') },
  { accessorKey: 'enabled', header: t('cols.enabled') },
  { accessorKey: 'created_at', header: t('cols.created') },
  { id: 'actions', header: '' },
])
</script>

<template>
  <PageHeader :title="t('keys.title')" :description="t('keys.description')">
    <UButton icon="i-lucide-plus" :label="t('keys.create')" @click="openCreate" />
  </PageHeader>

  <UCard :ui="{ body: 'p-0 sm:p-0' }">
    <UTable :data="rows" :columns="columns" :loading="loading" :empty="t('keys.empty')">
      <template #name-cell="{ row }">
        <span class="font-medium text-(--ui-text-highlighted)">{{ row.original.name }}</span>
      </template>
      <template #key-cell="{ row }">
        <div class="flex items-center gap-1">
          <span class="font-mono text-sm">{{ maskKey(row.original.key) }}</span>
          <CopyButton :text="row.original.key" />
        </div>
      </template>
      <template #allowed_models-cell="{ row }">
        <UBadge
          v-if="!row.original.allowed.length"
          color="neutral"
          variant="subtle"
          size="sm"
          :label="t('keys.allModels')"
        />
        <UTooltip v-else :text="row.original.allowed.join(', ')">
          <UBadge
            color="primary"
            variant="subtle"
            size="sm"
            :label="t('keys.modelCount', { count: row.original.allowed.length })"
          />
        </UTooltip>
      </template>
      <template #enabled-cell="{ row }">
        <USwitch
          :model-value="row.original.enabled === 1"
          :aria-label="t('common.toggle', { name: row.original.name })"
          @update:model-value="() => toggleEnabled(row.original)"
        />
      </template>
      <template #created_at-cell="{ row }">
        <span class="whitespace-nowrap tabular-nums">{{ formatLocalTs(row.original.created_at, 'date') }}</span>
      </template>
      <template #actions-cell="{ row }">
        <div class="flex items-center justify-end gap-1">
          <UTooltip :text="t('common.edit')">
            <UButton
              size="sm"
              color="neutral"
              variant="ghost"
              icon="i-lucide-pencil"
              :aria-label="t('common.edit')"
              @click="openEdit(row.original)"
            />
          </UTooltip>
          <UTooltip :text="t('common.delete')">
            <UButton
              size="sm"
              color="error"
              variant="ghost"
              icon="i-lucide-trash-2"
              :aria-label="t('common.delete')"
              @click="deleting = row.original"
            />
          </UTooltip>
        </div>
      </template>
    </UTable>
  </UCard>

  <UModal v-model:open="showForm" :title="formTitle" :description="formDesc" :ui="{ footer: 'justify-end gap-2' }">
    <template #body>
      <div class="flex flex-col gap-4">
        <UFormField :label="t('common.name')" :required="true" :error="nameError || undefined">
          <UInput v-model="name" :placeholder="t('keys.namePlaceholder')" class="w-full" @keyup.enter="saveKey" />
        </UFormField>
        <UFormField :label="t('keys.allowedModels')" :hint="t('keys.allowedModelsHint')">
          <USelectMenu
            v-model="formModels"
            :items="formModelOptions"
            multiple
            class="w-full"
            :placeholder="t('keys.selectModels')"
          />
        </UFormField>
      </div>
    </template>
    <template #footer>
      <UButton color="neutral" variant="outline" :label="t('common.cancel')" @click="showForm = false" />
      <UButton :label="editing ? t('common.save') : t('common.create')" :loading="saving" @click="saveKey" />
    </template>
  </UModal>

  <UModal v-model:open="showResult" :title="t('keys.resultTitle')" :ui="{ footer: 'justify-end' }">
    <template #body>
      <div class="flex flex-col gap-3">
        <UAlert
          color="warning"
          variant="subtle"
          icon="i-lucide-triangle-alert"
          :title="t('keys.shownOnce')"
          :description="t('keys.resultDesc')"
        />
        <div class="flex items-center gap-2 rounded-md border border-(--ui-border) bg-(--ui-bg-elevated) px-3 py-2">
          <span class="min-w-0 flex-1 break-all font-mono text-sm">{{ newKeyResult?.key }}</span>
          <CopyButton :text="newKeyResult?.key ?? ''" />
        </div>
      </div>
    </template>
    <template #footer>
      <UButton :label="t('common.done')" @click="newKeyResult = null" />
    </template>
  </UModal>

  <ConfirmModal
    v-model:open="showDelete"
    :title="t('keys.deleteTitle')"
    :name="deleting?.name"
    :detail="t('keys.deleteDetail')"
    :loading="deleteLoading"
    @confirm="confirmDelete"
  />
</template>
