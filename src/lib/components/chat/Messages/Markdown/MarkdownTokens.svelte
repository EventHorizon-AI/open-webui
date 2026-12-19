<script lang="ts">
	import { getAccessToken } from '$lib/stores/session';
	import { decode } from 'html-entities';
	import { onMount, getContext } from 'svelte';
	import type { Readable, Writable } from 'svelte/store';
	import type { Action } from 'svelte/action';
	import type { i18n as i18nType } from 'i18next';
	const i18n = getContext<Writable<i18nType>>('i18n');
	const exporting = getContext('exporting');
	const markdown = getContext<
		| {
				document?: boolean;
				taskEnabled?: Readable<boolean>;
				onTaskClick?: (event: {
					item: Tokens.ListItem;
					checked: boolean;
					input: HTMLInputElement;
				}) => void;
				lexer?: (source: string) => Token[];
				renderHtml?: Action<HTMLElement, { id: string; tokens: Token[]; top: boolean }>;
		  }
		| undefined
	>('markdown');

	const taskEnabled = markdown?.taskEnabled;

	import fileSaver from 'file-saver';
	const { saveAs } = fileSaver;

	import { type Token, type Tokens } from 'marked';
	import { v4 as uuidv4 } from 'uuid';
	import { copyToClipboard, unescapeHtml } from '$lib/utils';
	import { resolveChatMessageToolCall } from '$lib/apis/chats';

	import { WEBUI_BASE_URL } from '$lib/constants';
	import { settings } from '$lib/stores';
	import { toast } from 'svelte-sonner';

	import CodeBlock from '$lib/components/chat/Messages/CodeBlock.svelte';
	import MarkdownInlineTokens from '$lib/components/chat/Messages/Markdown/MarkdownInlineTokens.svelte';
	import KatexRenderer from './KatexRenderer.svelte';
	import AlertRenderer, { alertComponent } from './AlertRenderer.svelte';
	import Collapsible from '$lib/components/common/Collapsible.svelte';
	import ToolCallDisplay from '$lib/components/common/ToolCallDisplay.svelte';
	import ReasoningDisplay from '$lib/components/common/ReasoningDisplay.svelte';
	import Tooltip from '$lib/components/common/Tooltip.svelte';
	import Download from '$lib/components/icons/Download.svelte';
	import ConsecutiveDetailsGroup from './ConsecutiveDetailsGroup.svelte';

	import HtmlToken from './HTMLToken.svelte';
	import Clipboard from '$lib/components/icons/Clipboard.svelte';
	import ColonFenceBlock from './ColonFenceBlock.svelte';
	import { buildMarkdownDisplayTokens } from './markdownDisplayTokens';

	export let id: string;
	export let chatId = '';
	export let messageId = '';
	export let tokens: Token[];
	export let top = true;
	export let attributes = {};
	export let sourceIds = [];

	export let done = true;

	export let save = false;
	export let preview = false;
	export let compactPreview = false;

	export let paragraphTag = 'p';

	export let editCodeBlock = true;
	export let topPadding = false;
	export let allowEmbeds = false;

	export let onSave: Function = () => {};
	export let onUpdate: Function = () => {};
	export let onPreview: Function = () => {};

	export let onTaskClick: Function = () => {};
	export let onSourceClick: Function = () => {};
	export let onOpenPath: ((path: string) => void) | null = null;
	export let onToolCallResolved: Function = () => {};

	const taskId = `task-${uuidv4()}`;

	const headerComponent = (depth: number) => {
		return 'h' + depth;
	};

	const getDetailTextContent = (token) => {
		return decode(token?.text || '')
			.replace(/<summary>.*?<\/summary>/gi, '')
			.trim();
	};

	let resolvingCallId = '';

	const resolveToolCall = async (callId: string, approved: boolean) => {
		if (!chatId || !messageId || !callId || resolvingCallId) {
			return;
		}

		resolvingCallId = callId;
		try {
			const res = await resolveChatMessageToolCall(
				getAccessToken(),
				chatId,
				messageId,
				callId,
				approved ? 'approve' : 'reject'
			);
			onToolCallResolved(res);
		} catch (err) {
			toast.error(String(err));
		} finally {
			resolvingCallId = '';
		}
	};

	// "Show reasoning summary only" hides finished reasoning and previews
	// streaming reasoning; "show reasoning after completion" keeps it instead.
	$: reasoningPreviewOnly = $settings?.reasoningPreviewOnly ?? false;

	$: showAfterCompletion =
		reasoningPreviewOnly && ($settings?.keepReasoningAfterCompletion ?? false);

	$: detailButtonClassName = `py-0.5 ${
		compactPreview ? 'text-xs' : 'text-[0.90625rem]'
	} text-base-400 dark:text-base-500 hover:text-base-500 dark:hover:text-base-400 transition`;

	$: rawDisplayTokens = buildMarkdownDisplayTokens(tokens);

	// "Show reasoning summary only" keeps reasoning out of detail groups
	// entirely: no reasoning entry and no preview inside the group. A group left
	// with nothing renders empty and is skipped by the template; one left with a
	// single entry is flattened. With "show reasoning after completion" the
	// finished reasoning is kept in the group (expandable), so nothing is
	// filtered at all.
	const withoutReasoningTokens = (displayToken: any): any => {
		if (displayToken?.type === 'detail_group') {
			const items = (displayToken.items ?? []).filter(
				(detailToken: any) => detailToken?.attributes?.type !== 'reasoning'
			);
			// A group reduced to a single detail (e.g. one tool call made between
			// two reasoning blocks) renders flat, the way a lone detail would,
			// instead of wrapping one entry in a group.
			return items.length === 1 ? items[0] : { ...displayToken, items };
		}

		return displayToken;
	};

	$: displayTokens =
		reasoningPreviewOnly && !showAfterCompletion
			? rawDisplayTokens.map(withoutReasoningTokens)
			: rawDisplayTokens;

	// The live preview of the newest reasoning block a detail group holds,
	// rendered as a plain text line right below the group. The filtered token
	// dropped its reasoning entries, so this reads the raw token at the same
	// index (`displayTokens` maps `rawDisplayTokens` one-to-one). The preview
	// falls back to "Thinking..." while the block is still streaming.
	const getGroupReasoningPreview = (rawToken: any): string => {
		if (rawToken?.type !== 'detail_group') {
			return '';
		}
		const items = rawToken.items ?? [];
		for (let i = items.length - 1; i >= 0; i--) {
			const item = items[i];
			if (item?.attributes?.type === 'reasoning' && item?.attributes?.done !== 'true') {
				return item.summary || $i18n.t('Thinking...');
			}
		}
		return '';
	};

	$: singlePlainBlock =
		displayTokens.length === 1 &&
		(displayTokens[0]?.type === 'paragraph' || displayTokens[0]?.type === 'text');

	// A single very long paragraph is one block-level layout context, so any change to it
	// forces Chromium to lay out the whole paragraph again (O(content)) every frame,
	// which is what makes scrolling stutter. When its inline token list is large, split
	// it into several block-level chunks so only the growing chunk has to be laid out.
	// Measured in bench/svelte-forced-layout: ~4-9x less per-frame layout, at the cost of
	// a forced line break per boundary (~0.6-2% taller rendering at this chunk size).
	const INLINE_CHUNK_SIZE = 500;

	const getInlineChunks = (inlineTokens: Token[] | undefined) => {
		if (!inlineTokens || inlineTokens.length <= INLINE_CHUNK_SIZE) return null;

		const chunks: Token[][] = [];
		for (let i = 0; i < inlineTokens.length; i += INLINE_CHUNK_SIZE) {
			chunks.push(inlineTokens.slice(i, i + INLINE_CHUNK_SIZE));
		}
		return chunks;
	};

	const exportTableToCSVHandler = (token, tokenIdx = 0) => {
		// Decode HTML entities outside code spans, escape double quotes, wrap in double quotes.
		const csvCell = (cell) =>
			`"${cell.tokens
				.map((token) => (token.type === 'codespan' ? token.text : decode(token.text)))
				.join('')
				.replace(/"/g, '""')}"`;

		const header = token.header.map(csvCell);
		const rows = token.rows.map((row) => row.map(csvCell));

		// Combine header and rows
		const csvData = [header, ...rows];

		// Join the rows using commas (,) as the separator and rows using newline (\n).
		const csvContent = csvData.map((row) => row.join(',')).join('\n');

		// To handle Unicode characters, you need to prefix the data with a BOM:
		const bom = '\uFEFF'; // BOM for UTF-8

		// Create a new Blob prefixed with the BOM to ensure proper Unicode encoding.
		const blob = new Blob([bom + csvContent], { type: 'text/csv;charset=UTF-8' });

		// Use FileSaver.js's saveAs function to save the generated CSV file.
		saveAs(blob, `table-${id}-${tokenIdx}.csv`);
	};
</script>

<!-- {JSON.stringify(tokens)} -->
{#snippet groupReasoningPreviewLine(rawToken: any)}
	<!-- Live reasoning preview below a detail group: the filtered token dropped
	     its reasoning entries, so the raw token at the same index is read here.
	     Empty once the newest block is done, so the line disappears with it. -->
	{@const preview = getGroupReasoningPreview(rawToken)}
	{#if preview}
		<div
			class="w-full select-none py-0.5 text-start {compactPreview
				? 'text-xs'
				: 'text-[0.9375rem]'} text-base-500"
		>
			<span class="block w-fit max-w-full truncate shimmer">{preview}</span>
		</div>
	{/if}
{/snippet}
{#snippet tokenRenderer(token: any, tokenIdx: number, rendererId: string)}
	{#if token.type === 'hr'}
		<hr class="border-base-100/30 dark:border-base-850/30" />
	{:else if token.type === 'heading'}
		<svelte:element this={headerComponent(token.depth)} dir="auto">
			<MarkdownInlineTokens
				id={`${rendererId}-${tokenIdx}-h`}
				tokens={token.tokens}
				{done}
				{sourceIds}
				{onSourceClick}
				{onOpenPath}
			/>
		</svelte:element>
	{:else if token.type === 'code'}
		{#if markdown?.document || token.codeBlockStyle !== 'indented'}
			<CodeBlock
				id={`${id}-${tokenIdx}`}
				className={markdown?.document ? 'document-code-block' : ''}
				collapsed={markdown?.document || exporting
					? false
					: ($settings?.collapseCodeBlocks ?? false)}
				{token}
				lang={token?.lang ?? ''}
				code={token?.text ?? ''}
				{attributes}
				save={save && !markdown?.document}
				preview={preview && !markdown?.document}
				run={!markdown?.document}
				edit={editCodeBlock && !markdown?.document}
				stickyButtonsClassName={topPadding ? 'top-10' : 'top-0'}
				onSave={(value) => {
					onSave({
						raw: token.raw,
						oldContent: token.text,
						newContent: value
					});
				}}
				{onUpdate}
				{onPreview}
			/>
		{:else}
			{token.text}
		{/if}
	{:else if token.type === 'table'}
		<div class="relative w-full group mb-2">
			<div class="scrollbar-hidden relative overflow-x-auto max-w-full">
				<table
					class=" w-full text-sm text-start text-base-500 dark:text-base-400 max-w-full rounded-xl"
					dir="auto"
				>
					<thead class="text-xs text-base-700 uppercase dark:text-base-400 border-none">
						<tr class="">
							{#each token.header as header, headerIdx}
								<th
									scope="col"
									class="px-2.5! py-2! cursor-pointer border-b border-base-100! dark:border-base-800!"
									style={token.align[headerIdx] ? `text-align: ${token.align[headerIdx]}` : ''}
								>
									<div class="gap-1.5 text-start">
										<div class="shrink-0 break-normal">
											<MarkdownInlineTokens
												id={`${rendererId}-${tokenIdx}-header-${headerIdx}`}
												tokens={header.tokens}
												{done}
												{sourceIds}
												{onSourceClick}
												{onOpenPath}
											/>
										</div>
									</div>
								</th>
							{/each}
						</tr>
					</thead>
					<tbody>
						{#each token.rows as row, rowIdx}
							<tr class="text-xs">
								{#each row ?? [] as cell, cellIdx}
									<td
										class="px-3! py-2! text-base-900 dark:text-base-0 w-max {token.rows.length -
											1 ===
										rowIdx
											? ''
											: 'border-b border-base-50! dark:border-base-850!'}"
										style={token.align[cellIdx] ? `text-align: ${token.align[cellIdx]}` : ''}
									>
										<div class="break-normal">
											<MarkdownInlineTokens
												id={`${rendererId}-${tokenIdx}-row-${rowIdx}-${cellIdx}`}
												tokens={cell.tokens}
												{done}
												{sourceIds}
												{onSourceClick}
												{onOpenPath}
											/>
										</div>
									</td>
								{/each}
							</tr>
						{/each}
					</tbody>
				</table>
			</div>

			<div class=" absolute top-1 end-1.5 z-20 hover-reveal flex gap-0.5">
				<Tooltip content={$i18n.t('Copy')}>
					<button
						aria-label={$i18n.t('Copy')}
						class="p-1 rounded-lg bg-transparent transition"
						on:click={(e) => {
							e.stopPropagation();
							copyToClipboard(token.raw.trim(), null, $settings?.copyFormatted ?? false);
						}}
					>
						<Clipboard className=" size-3.5" strokeWidth="1.5" />
					</button>
				</Tooltip>

				<Tooltip content={$i18n.t('Export to CSV')}>
					<button
						aria-label={$i18n.t('Export to CSV')}
						class="p-1 rounded-lg bg-transparent transition"
						on:click={(e) => {
							e.stopPropagation();
							exportTableToCSVHandler(token, tokenIdx);
						}}
					>
						<Download className=" size-3.5" strokeWidth="1.5" />
					</button>
				</Tooltip>
			</div>
		</div>
	{:else if token.type === 'blockquote'}
		{@const alert = alertComponent(token, markdown?.lexer)}
		{#if alert}
			<AlertRenderer {token} {alert} {allowEmbeds} />
		{:else}
			<blockquote dir="auto">
				<svelte:self
					id={`${rendererId}-${tokenIdx}`}
					{chatId}
					{messageId}
					tokens={token.tokens}
					{done}
					{allowEmbeds}
					{save}
					{preview}
					{onPreview}
					{compactPreview}
					{editCodeBlock}
					{onTaskClick}
					{sourceIds}
					{onSourceClick}
					{onOpenPath}
					{onToolCallResolved}
				/>
			</blockquote>
		{/if}
	{:else if token.type === 'list'}
		<!-- Avoids redundant dir updates while streaming. -->
		{#if token.ordered}
			{@const start = token.start || 1}
			<ol {start} dir="auto">
				{#each token.items as item, itemIdx}
					{@const isTask = !!item?.task}
					<li
						dir="auto"
						class="text-start"
						id={isTask ? `${taskId}-${tokenIdx}-${itemIdx}` : undefined}
					>
						{#if item?.task}
							<input
								class="task-checkbox translate-y-[1px] -translate-x-1 [&:dir(rtl)]:translate-x-1 flex-shrink-0"
								type="checkbox"
								disabled={markdown?.document && !$taskEnabled}
								checked={item.checked}
								aria-labelledby={`${taskId}-${tokenIdx}-${itemIdx}`}
								on:change={(e) => {
									(markdown?.onTaskClick ?? onTaskClick)({
										id: id,
										token: token,
										tokenIdx: tokenIdx,
										item: item,
										itemIdx: itemIdx,
										input: e.currentTarget,
										checked: e.currentTarget.checked
									});
								}}
							/>
						{/if}

						<svelte:self
							id={`${rendererId}-${tokenIdx}-${itemIdx}`}
							{chatId}
							{messageId}
							tokens={item.tokens}
							top={item.task || token.loose}
							{done}
							{allowEmbeds}
							{save}
							{preview}
							{onPreview}
							{compactPreview}
							{editCodeBlock}
							{onTaskClick}
							{sourceIds}
							{onSourceClick}
							{onOpenPath}
						/>
					</li>
				{/each}
			</ol>
		{:else}
			<ul dir="auto" class="">
				{#each token.items as item, itemIdx}
					{@const isTask = !!item?.task}
					<li
						dir="auto"
						class="text-start {isTask ? 'relative list-none' : ''}"
						id={isTask ? `${taskId}-${tokenIdx}-${itemIdx}` : undefined}
					>
						{#if item?.task}
							<input
								class="task-checkbox"
								type="checkbox"
								disabled={markdown?.document && !$taskEnabled}
								checked={item.checked}
								aria-labelledby={`${taskId}-${tokenIdx}-${itemIdx}`}
								on:change={(e) => {
									(markdown?.onTaskClick ?? onTaskClick)({
										id: id,
										token: token,
										tokenIdx: tokenIdx,
										item: item,
										itemIdx: itemIdx,
										input: e.currentTarget,
										checked: e.currentTarget.checked
									});
								}}
							/>

							<div class="task-content">
								<svelte:self
									id={`${rendererId}-${tokenIdx}-${itemIdx}`}
									{chatId}
									{messageId}
									tokens={item.tokens}
									top={item.task || token.loose}
									{done}
									{allowEmbeds}
									{save}
									{preview}
									{onPreview}
									{compactPreview}
									{editCodeBlock}
									{onTaskClick}
									{sourceIds}
									{onSourceClick}
									{onOpenPath}
								/>
							</div>
						{:else}
							<svelte:self
								id={`${rendererId}-${tokenIdx}-${itemIdx}`}
								{chatId}
								{messageId}
								tokens={item.tokens}
								top={item.task || token.loose}
								{done}
								{allowEmbeds}
								{save}
								{preview}
								{onPreview}
								{compactPreview}
								{editCodeBlock}
								{onTaskClick}
								{sourceIds}
								{onSourceClick}
								{onOpenPath}
							/>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	{:else if token.type === 'detail_group' && token.items.length > 0}
		<ConsecutiveDetailsGroup
			id={`${rendererId}-${tokenIdx}-detail-group`}
			tokens={token.items}
			messageDone={done}
			{compactPreview}
			{allowEmbeds}
			resolvable={!!chatId && !!messageId && save}
			{resolvingCallId}
			onResolve={resolveToolCall}
		>
			<div slot="content">
				{#each token.items as detailToken, detailIdx}
					{@const textContent = getDetailTextContent(detailToken)}

					{#if detailToken?.attributes?.type === 'tool_calls'}
						<ToolCallDisplay
							id={`${rendererId}-${tokenIdx}-${detailIdx}-tc`}
							attributes={detailToken.attributes}
							resultContent={getDetailTextContent(detailToken)}
							grouped={true}
							resolvable={!!chatId && !!messageId && save}
							resolving={resolvingCallId === detailToken.attributes?.id}
							onResolve={(approved) => resolveToolCall(detailToken.attributes?.id ?? '', approved)}
							open={$settings?.expandDetails ?? false}
							className="w-full"
							buttonClassName={detailButtonClassName}
						/>
					{:else if detailToken?.attributes?.type === 'reasoning'}
						{#if !done && detailToken?.attributes?.done !== 'true' && (reasoningPreviewOnly || !(detailToken.text ?? '').trim())}
							<!-- Streaming with no body, or previewed by "summary only":
							     a non-interactive status line, not a collapsible. -->
							<div class="w-full {detailButtonClassName} block select-none text-start">
								<span class="block w-fit max-w-full truncate shimmer"
									>{detailToken.summary || $i18n.t('Thinking...')}</span
								>
							</div>
						{:else if reasoningPreviewOnly && !showAfterCompletion}
							<!-- Finished reasoning is hidden by "summary only". -->
						{:else}
							<ReasoningDisplay
								id={`${rendererId}-${tokenIdx}-${detailIdx}-d`}
								title={detailToken.summary}
								attributes={detailToken?.attributes}
								content={decode(detailToken.text)}
								{chatId}
								{messageId}
								messageDone={done}
								{done}
								{save}
								{preview}
								{compactPreview}
								{editCodeBlock}
								{onTaskClick}
								{sourceIds}
								{onSourceClick}
								className="w-full"
								buttonClassName={detailButtonClassName}
							/>
						{/if}
					{:else if textContent.length > 0}
						<Collapsible
							title={detailToken.summary}
							open={$settings?.expandDetails ?? false}
							attributes={detailToken?.attributes}
							messageDone={done}
							className="w-full"
							buttonClassName={detailButtonClassName}
							dir="auto"
						>
							<div class="mb-1.5" slot="content">
								<svelte:self
									id={`${rendererId}-${tokenIdx}-${detailIdx}-d`}
									{chatId}
									{messageId}
									tokens={detailToken.tokens ?? []}
									attributes={detailToken?.attributes}
									done={done || detailToken?.attributes?.done === 'true'}
									{allowEmbeds}
									{save}
									{preview}
									{onPreview}
									{compactPreview}
									{editCodeBlock}
									{onTaskClick}
									{sourceIds}
									{onSourceClick}
									{onOpenPath}
								/>
							</div>
						</Collapsible>
					{:else}
						<Collapsible
							title={detailToken.summary}
							open={false}
							disabled={true}
							attributes={detailToken?.attributes}
							messageDone={done}
							className="w-full"
							buttonClassName={detailButtonClassName}
							dir="auto"
						/>
					{/if}
				{/each}
			</div>
		</ConsecutiveDetailsGroup>
		{@render groupReasoningPreviewLine(rawDisplayTokens[tokenIdx])}
	{:else if token.type === 'details'}
		{@const textContent = getDetailTextContent(token)}

		{#if token?.attributes?.type === 'tool_calls'}
			<!-- Tool calls have dedicated handling with ToolCallDisplay component -->
			<ToolCallDisplay
				id={`${rendererId}-${tokenIdx}-tc`}
				attributes={token.attributes}
				resultContent={getDetailTextContent(token)}
				{allowEmbeds}
				resolvable={!!chatId && !!messageId && save}
				resolving={resolvingCallId === token.attributes?.id}
				onResolve={(approved) => resolveToolCall(token.attributes?.id ?? '', approved)}
				open={$settings?.expandDetails ?? false}
				className="w-full"
				buttonClassName={detailButtonClassName}
			/>
		{:else if token?.attributes?.type === 'reasoning'}
			{#if !done && token?.attributes?.done !== 'true' && (reasoningPreviewOnly || !(token.text ?? '').trim())}
				<!-- Streaming with no body, or previewed by "summary only":
				     a non-interactive status line, not a collapsible. -->
				<div class="w-full {detailButtonClassName} block select-none text-start">
					<span class="block w-fit max-w-full truncate shimmer"
						>{token.summary || $i18n.t('Thinking...')}</span
					>
				</div>
			{:else if reasoningPreviewOnly && !showAfterCompletion}
				<!-- Finished reasoning is hidden by "summary only". -->
			{:else}
				<ReasoningDisplay
					id={`${rendererId}-${tokenIdx}-d`}
					title={token.summary}
					attributes={token?.attributes}
					content={decode(token.text)}
					{chatId}
					{messageId}
					messageDone={done}
					{done}
					{save}
					{preview}
					{compactPreview}
					{editCodeBlock}
					{onTaskClick}
					{sourceIds}
					{onSourceClick}
					className="w-full"
					buttonClassName={detailButtonClassName}
				/>
			{/if}
		{:else if textContent.length > 0}
			<Collapsible
				title={token.summary}
				open={$settings?.expandDetails ?? false}
				attributes={token?.attributes}
				messageDone={done}
				className="w-full"
				buttonClassName={detailButtonClassName}
				dir="auto"
			>
				<div class="mt-2 mb-1.5" slot="content">
					<svelte:self
						id={`${rendererId}-${tokenIdx}-d`}
						{chatId}
						{messageId}
						tokens={token.tokens ?? []}
						attributes={token?.attributes}
						done={done || token?.attributes?.done === 'true'}
						{allowEmbeds}
						{save}
						{preview}
						{onPreview}
						{compactPreview}
						{editCodeBlock}
						{onTaskClick}
						{sourceIds}
						{onSourceClick}
						{onOpenPath}
					/>
				</div>
			</Collapsible>
		{:else}
			<Collapsible
				title={token.summary}
				open={false}
				disabled={true}
				attributes={token?.attributes}
				messageDone={done}
				className="w-full space-y-2"
				buttonClassName={detailButtonClassName}
				dir="auto"
			/>
		{/if}
		<!-- A detail group that "summary only" reduced to a single detail renders
		     through this branch; its live reasoning preview still follows below. -->
		{@render groupReasoningPreviewLine(rawDisplayTokens[tokenIdx])}
	{:else if token.type === 'detail_group'}
		<!-- The group held nothing but reasoning, which "summary only" hides once the
		     message is done (unless "show reasoning after completion" keeps it), so
		     there is nothing left to render. -->
		{@render groupReasoningPreviewLine(rawDisplayTokens[tokenIdx])}
	{:else if token.type === 'html'}
		<HtmlToken {id} {token} {onSourceClick} />
	{:else if token.type === 'iframe'}
		<iframe
			src="{WEBUI_BASE_URL}/api/v1/files/{token.fileId}/content"
			title={token.fileId}
			width="100%"
			frameborder="0"
			on:load={(e) => {
				try {
					e.currentTarget.style.height =
						e.currentTarget.contentWindow.document.body.scrollHeight + 20 + 'px';
				} catch {}
			}}
		></iframe>
	{:else if token.type === 'paragraph'}
		{@const paragraphChunks = paragraphTag == 'span' ? null : getInlineChunks(token.tokens)}
		{#if paragraphTag == 'span'}
			<span dir="auto">
				<MarkdownInlineTokens
					id={`${rendererId}-${tokenIdx}-p`}
					tokens={token.tokens ?? []}
					{done}
					{sourceIds}
					{onSourceClick}
					{onOpenPath}
				/>
			</span>
		{:else if paragraphChunks}
			<div dir="auto" class="md-block-chunks {singlePlainBlock ? '!my-0' : 'mb-2'}">
				{#each paragraphChunks as chunk, chunkIdx (chunkIdx)}
					<div class="md-block">
						<MarkdownInlineTokens
							id={`${rendererId}-${tokenIdx}-p-${chunkIdx}`}
							tokens={chunk}
							{done}
							{sourceIds}
							{onSourceClick}
						/>
					</div>
				{/each}
			</div>
		{:else}
			<p dir="auto" class={singlePlainBlock ? '!my-0' : ''}>
				<MarkdownInlineTokens
					id={`${rendererId}-${tokenIdx}-p`}
					tokens={token.tokens ?? []}
					{done}
					{sourceIds}
					{onSourceClick}
					{onOpenPath}
				/>
			</p>
		{/if}
	{:else if token.type === 'text'}
		{@const textChunks = top && token.tokens ? getInlineChunks(token.tokens) : null}
		{#if top}
			{#if textChunks}
				<div class="md-block-chunks {singlePlainBlock ? '!my-0' : 'mb-2'}">
					{#each textChunks as chunk, chunkIdx (chunkIdx)}
						<div class="md-block">
							<MarkdownInlineTokens
								id={`${rendererId}-${tokenIdx}-t-${chunkIdx}`}
								tokens={chunk}
								{done}
								{sourceIds}
								{onSourceClick}
								{onOpenPath}
							/>
						</div>
					{/each}
				</div>
			{:else}
				<p class={singlePlainBlock ? '!my-0' : ''}>
					{#if token.tokens}
						<MarkdownInlineTokens
							id={`${rendererId}-${tokenIdx}-t`}
							tokens={token.tokens}
							{done}
							{sourceIds}
							{onSourceClick}
							{onOpenPath}
						/>
					{:else}
						{unescapeHtml(token.text)}
					{/if}
				</p>
			{/if}
		{:else if token.tokens}
			<MarkdownInlineTokens
				id={`${rendererId}-${tokenIdx}-p`}
				tokens={token.tokens ?? []}
				{done}
				{sourceIds}
				{onSourceClick}
				{onOpenPath}
			/>
		{:else}
			{unescapeHtml(token.text)}
		{/if}
	{:else if token.type === 'inlineKatex'}
		{#if token.text}
			<KatexRenderer content={token.text} displayMode={token?.displayMode ?? false} />
		{/if}
	{:else if token.type === 'blockKatex'}
		{#if token.text}
			<KatexRenderer content={token.text} displayMode={token?.displayMode ?? false} />
		{/if}
	{:else if token.type === 'colonFence'}
		<ColonFenceBlock
			id={`${rendererId}-${tokenIdx}`}
			{token}
			{tokenIdx}
			{done}
			{allowEmbeds}
			{editCodeBlock}
			{sourceIds}
			{onTaskClick}
			{onSourceClick}
		/>
	{:else if token.type === 'space'}
		<!-- skip -->
	{:else}
		{console.log('Unknown token', token)}
	{/if}
{/snippet}

{#each displayTokens as token, tokenIdx (token.id ?? tokenIdx)}
	{@render tokenRenderer(token, tokenIdx, id)}
{/each}

<style>
	/* Reserve marker space on each item's start side, independently of the list's direction. */
	ul,
	ol {
		padding-inline: 0;
	}

	li {
		margin-inline-start: 1.5em;
	}

	ul > li > input.task-checkbox {
		position: absolute;
		inset-inline-start: -1.5em;
		top: calc((1lh - 0.875rem) / 2);
		margin: 0;
	}

	input.task-checkbox::after {
		inset: 0;
		width: auto;
		height: auto;
		background-size: 100% 100%;
	}

	input.task-checkbox:checked ~ :global(p),
	input.task-checkbox:checked ~ .task-content > :global(p) {
		opacity: 0.55;
		text-decoration-line: line-through;
	}
	:global(:where(html.high-contrast)) input.task-checkbox:checked ~ :global(p),
	:global(:where(html.high-contrast)) input.task-checkbox:checked ~ .task-content > :global(p) {
		opacity: 1;
	}

	.task-content > :global(p:first-child) {
		margin-top: 0;
	}
</style>
