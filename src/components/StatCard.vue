<script setup lang="ts">
defineProps<{ label: string; value: string | number; icon?: string; title?: string }>()
</script>

<template>
  <UCard :ui="{ body: 'sm:p-4' }">
    <div class="flex items-center justify-between gap-2">
      <span class="truncate text-xs font-medium tracking-wide text-(--ui-text-muted) uppercase">{{ label }}</span>
      <UIcon v-if="icon" :name="icon" class="size-4 shrink-0 text-(--ui-text-dimmed)" />
    </div>
    <div class="mt-2 truncate text-2xl font-semibold tabular-nums text-(--ui-text-highlighted)" :title="title">{{ value }}</div>
  </UCard>
</template>
