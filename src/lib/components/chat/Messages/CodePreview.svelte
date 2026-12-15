<script lang="ts">
	import { highlightCodeBlock } from '$lib/utils/codeHighlight';

	export let code = '';
	export let lang = '';

	let highlightedHtml: string | null = null;
	let highlightGeneration = 0;

	async function highlight(source: string, language: string) {
		const generation = ++highlightGeneration;
		if (!language.trim()) {
			highlightedHtml = null;
			return;
		}
		try {
			const html = await highlightCodeBlock(source, language);
			if (generation === highlightGeneration) highlightedHtml = html;
		} catch {
			if (generation === highlightGeneration) highlightedHtml = null;
		}
	}

	$: void highlight(code, lang);

	$: lineCount = countLines(code);
	$: gutterWidth = `${String(lineCount).length + 1}ch`;

	function countLines(text: string): number {
		let count = 1;
		for (let i = 0; i < text.length; i++) {
			if (text.charCodeAt(i) === 10) count++;
		}
		return count;
	}
</script>

<div class="code-preview" dir="ltr">
	<div class="gutter" aria-hidden="true" style:--gutter-width={gutterWidth}>
		{#each { length: lineCount } as _, index}
			<span class="number">{index + 1}</span>
		{/each}
	</div>
	{#if highlightedHtml}
		{@html highlightedHtml}
	{:else}
		<pre><code>{code}</code></pre>
	{/if}
</div>

<style>
	.code-preview {
		display: flex;
		align-items: stretch;
		width: 100%;
		overflow-x: auto;
		background: #ffffff;
		color: #1f2328;
		font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
		font-size: 0.916667em;
		line-height: 1.636364;
	}

	.gutter {
		position: sticky;
		left: 0;
		/* deliberately no z-index: keeps the gutter above scrolled code content via
		   positioning alone, while staying below positioned overlays of ancestors
		   (e.g. the collapsed-message fade) so it fades like the rest of the code */
		flex: 0 0 auto;
		display: flex;
		flex-direction: column;
		min-width: var(--gutter-width);
		padding: 0.5rem 0;
		background: #ffffff;
		user-select: none;
	}

	.number {
		padding: 0 0.5rem;
		text-align: right;
		color: #6e7781;
		border-right: 1px solid rgb(0 0 0 / 0.05);
	}

	pre {
		flex: 0 0 auto;
		margin: 0;
		padding: 0.5rem 1rem 0.5rem 0.5rem;
		background: transparent;
		color: inherit;
		border-radius: 0;
		font: inherit;
		font-family: inherit;
		line-height: inherit;
		white-space: pre;
		tab-size: 4;
	}

	code {
		display: block;
		padding: 0;
		background: transparent;
		color: inherit;
		font: inherit;
		font-family: inherit;
		white-space: pre;
	}

	.code-preview :global(pre.shiki) {
		flex: 0 0 auto;
		margin: 0;
		padding: 0.5rem 1rem 0.5rem 0.5rem;
		background: transparent !important;
		border-radius: 0;
		font: inherit;
		font-family: inherit;
		line-height: inherit;
		white-space: pre;
		tab-size: 4;
		overflow: visible;
	}

	.code-preview :global(pre.shiki code) {
		display: block;
		padding: 0;
		background: transparent;
		color: inherit;
		font: inherit;
		font-family: inherit;
		font-weight: inherit;
		white-space: pre;
	}

	:global(.dark) .code-preview {
		background: #000000;
		color: #c9d1d9;
	}

	:global(.dark) .code-preview :global(pre.shiki),
	:global(.dark) .code-preview :global(pre.shiki span) {
		color: var(--shiki-dark) !important;
		font-style: var(--shiki-dark-font-style) !important;
		font-weight: var(--shiki-dark-font-weight) !important;
		text-decoration: var(--shiki-dark-text-decoration) !important;
	}

	:global(.dark) .gutter {
		background: #000000;
	}

	:global(.dark) .number {
		border-color: rgb(255 255 255 / 0.04);
	}
</style>
