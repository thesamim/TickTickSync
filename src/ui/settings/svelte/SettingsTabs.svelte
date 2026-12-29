<script lang="ts">
	import { App } from 'obsidian';
	import type TickTickSync from '@/main';
	import './SettingsStyles.css';
	import AccessControlLogin from './AccessControlLogin.svelte';
	import ManualSyncOperations from './ManualSyncOperations.svelte';
	import DebugOptionsSettings from './DebugOptionsSettings.svelte';
	import NotesSettings from './NotesSettings.svelte';
	import SyncControlSettings from './sections/SyncControlSettings.svelte';
	import TasksSettings from './TasksSettings.svelte';
	import { getSettings } from '@/settings';


	export let app: App;
	export let plugin: TickTickSync;
	export let initialTab: string = 'access';
	export let showNav: boolean = true;

	const vaultName = app.vault.getName();
	const version = getSettings().version;

	let activeTab = initialTab;

	const tabs = {
		access: 'Access Control',
		sync: 'Sync Control',
		manual: 'Maintenance',
		debug: 'Debug Options',
		tasks: 'Task Settings',
		notes: 'Notes',
	};

	const tabIds = Object.keys(tabs);

	function handleTabKeydown(event: KeyboardEvent, id: string) {
		const index = tabIds.indexOf(id);
		let nextIndex: number | null = null;
		if (event.key === 'ArrowRight') {
			nextIndex = (index + 1) % tabIds.length;
		} else if (event.key === 'ArrowLeft') {
			nextIndex = (index - 1 + tabIds.length) % tabIds.length;
		} else if (event.key === 'Home') {
			nextIndex = 0;
		} else if (event.key === 'End') {
			nextIndex = tabIds.length - 1;
		}
		if (nextIndex === null) return;
		event.preventDefault();
		const nextId = tabIds[nextIndex];
		activeTab = nextId;
		const nextButton = app.workspace.containerEl.ownerDocument.getElementById(`tts-tab-${nextId}`);
		nextButton?.focus();
	}
</script>
<div class="ticktick-settings">
	{vaultName} -- {version}
</div>

<div class="ticktick-settings">
	{#if showNav}
		<div class="settings-tabs" role="tablist" aria-label="TickTickSync settings tabs">
			{#each Object.entries(tabs) as [id, label]}
				<button
					id="tts-tab-{id}"
					type="button"
					role="tab"
					class="tab-button {activeTab === id ? 'active' : ''}"
					aria-selected={activeTab === id}
					aria-controls="tts-tab-panel"
					tabindex={activeTab === id ? 0 : -1}
					on:click={() => activeTab = id}
					on:keydown={(e) => handleTabKeydown(e, id)}>
					{label}
				</button>
			{/each}
		</div>
	{/if}


	<div class="TTS-tab-content" id={showNav ? 'tts-tab-panel' : undefined} role={showNav ? 'tabpanel' : undefined} aria-labelledby={showNav ? `tts-tab-${activeTab}` : undefined}>
		{#if activeTab === 'access'}
			<AccessControlLogin {plugin} />
		{:else if activeTab === 'sync'}
			<SyncControlSettings {plugin} {app} />
		{:else if activeTab === 'manual'}
			<ManualSyncOperations {plugin} />
		{:else if activeTab === 'debug'}
			<DebugOptionsSettings {plugin} />
		{:else if activeTab === 'notes'}
			<NotesSettings {plugin} />
		{:else if activeTab === 'tasks'}
			<TasksSettings {plugin} />
		{/if}
	</div>
</div>
