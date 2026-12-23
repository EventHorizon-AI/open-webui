import { encode } from 'html-entities';
import { isMachine } from '$lib/utils/machines';
import { getDispatchedVisualizationPreviews } from '$lib/utils/visualizations/dispatch';
import { agentView, terminalView, type AgentView } from './agentViews';

export type OutputContentPart = {
	type?: string;
	text?: unknown;
	[key: string]: unknown;
};

export type OutputItem = {
	type?: string;
	id?: string;
	call_id?: string;
	name?: string;
	display_label?: string;
	display_labels?: { running?: string; completed?: string };
	status?: string;
	hidden?: boolean;
	tool_id?: string;
	tool_type?: string;
	tool_targets?: Record<string, { tool_id: string; tool_type: string }>;
	arguments?: unknown;
	content?: OutputContentPart[];
	summary?: OutputContentPart[] | string;
	output?: OutputContentPart[];
	files?: unknown;
	embeds?: unknown;
	code?: string;
	lang?: string;
	duration?: number | string | null;
	action?: Record<string, unknown>;
	actions?: Array<Record<string, unknown>>;
	queries?: unknown[];
	[key: string]: unknown;
};

export type OutputDetailToken = {
	summary: string;
	text: string;
	view?: AgentView | null;
	isError?: boolean;
	attributes: {
		type: string;
		id?: string;
		name?: string;
		tool_id?: string;
		method?: string;
		display_label?: string;
		running_label?: string;
		done?: string;
		duration?: string;
		arguments?: string;
		files?: string;
		embeds?: string;
		output?: string;
		status?: string;
	};
};

export type OutputDisplayItem =
	| { type: 'visualization'; id: string; call: OutputItem; result?: OutputItem }
	| {
			type: 'message';
			id: string;
			text: string;
	  }
	| {
			type: 'image';
			id: string;
			src: string;
	  }
	| {
			type: 'detail_single';
			id: string;
			token: OutputDetailToken;
	  }
	| {
			type: 'detail_group';
			id: string;
			tokens: OutputDetailToken[];
	  }
	| {
			type: 'file';
			id: string;
			item: Record<string, unknown>;
	  }
	| {
			type: 'resource';
			id: string;
			item: { type: string; id: string; name: string };
	  }
	| {
			type: 'context_compaction';
			id: string;
			summary: string;
			status?: 'in_progress' | 'failed';
	  }
	| {
			type: 'steps';
			id: string;
			items: OutputDisplayItem[];
	  };

type ResponseStreamEvent = {
	type?: string;
	item_id?: string;
	output_index?: number;
	content_index?: number;
	summary_index?: number;
	item?: OutputItem;
	part?: OutputContentPart;
	delta?: unknown;
	text?: unknown;
	arguments?: unknown;
	response?: {
		output?: OutputItem[];
		[key: string]: unknown;
	};
	[key: string]: unknown;
};

const GROUPABLE_OUTPUT_TYPES = new Set([
	'reasoning',
	'function_call',
	'open_webui:code_interpreter',
	'web_search_call',
	'file_search_call',
	'computer_call'
]);

const OPENAI_TOOL_NAMES: Record<string, string> = {
	web_search_call: 'Web Search',
	file_search_call: 'File Search',
	computer_call: 'Computer Use'
};

function getTextFromParts(parts: OutputContentPart[] = []): string {
	return parts
		.map((part) => {
			if (part?.text === undefined || part?.text === null) {
				return '';
			}
			return typeof part.text === 'string' ? part.text : String(part.text);
		})
		.join('');
}

function stringifyAttribute(value: unknown): string {
	if (value === undefined || value === null) {
		return '';
	}
	if (typeof value === 'string') {
		return value;
	}
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

function isDoneStatus(status?: string): boolean {
	return status === 'completed' || status === 'failed' || status === 'incomplete';
}

/**
 * A view copy of a streamed message that shares every leaf value instead of
 * serializing them the way `structuredClone` does.
 *
 * Stream events arrive one per token and each one replaces the message's
 * `output`, so the message view is rebuilt per event. `structuredClone` copies
 * the whole accumulated text every time — a long reasoning body grows into
 * hundreds of KB — which shows up as lag that worsens the longer the reply
 * streams. Strings and numbers are immutable, so sharing them is safe (the
 * rendering components never mutate `message`; only the stream handlers in
 * Chat.svelte write to their own copies). Every container is still copied, so
 * the view cannot reach the store's arrays, and change detection keeps
 * working: grown text is a new string instance, so reference inequality holds.
 */
export function cloneMessageForView<T>(message: T): T {
	if (!message || typeof message !== 'object') {
		return message;
	}
	if (Array.isArray(message)) {
		return message.map((item) => cloneMessageForView(item)) as unknown as T;
	}
	const source = message as Record<string, unknown>;
	const clone: Record<string, unknown> = {};
	for (const key of Object.keys(source)) {
		clone[key] = cloneMessageForView(source[key]);
	}
	return clone as unknown as T;
}

/**
 * Per-key incremental variant of `cloneMessageForView`.
 *
 * During streaming the stream handlers replace the message object every frame,
 * and only a couple of keys (content / output / status fields) actually differ
 * from the previous frame. Keys whose value is reference-identical to the
 * previous frame's source reuse the previous view's subtree instead of walking
 * it again, so the per-frame clone cost scales with what changed rather than
 * with the whole message. The produced values are the same as a full clone;
 * this relies on the same invariant `cloneMessageForView` documents: rendering
 * components never mutate `message`, only the stream handlers in Chat.svelte
 * write to their own copies.
 *
 * Because reuse is decided by reference identity, callers must only pass a
 * source whose object was replaced, never one mutated in place - a mutated
 * source shares its (new) references with `lastSource`, which would reuse the
 * stale view. ResponseMessage.svelte detects that case (`source ===
 * messageSource` plus a diff) and falls back to `cloneMessageForView`.
 */
export function cloneMessageForViewIncremental<T>(message: T, lastSource: any, lastView: any): T {
	if (!message || typeof message !== 'object') {
		return message;
	}
	if (Array.isArray(message)) {
		if (lastSource === message && Array.isArray(lastView)) {
			return lastView as unknown as T;
		}
		const lastItems = Array.isArray(lastView) ? lastView : null;
		return message.map((item, index) =>
			cloneMessageForViewIncremental(item, lastSource?.[index], lastItems?.[index])
		) as unknown as T;
	}
	if (lastSource === message && lastView && typeof lastView === 'object') {
		return lastView;
	}
	const source = message as Record<string, unknown>;
	const clone: Record<string, unknown> = {};
	for (const key of Object.keys(source)) {
		const value = source[key];
		if (lastView && lastSource?.[key] === value) {
			clone[key] = lastView[key];
			continue;
		}
		clone[key] = cloneMessageForViewIncremental(value, lastSource?.[key], lastView?.[key]);
	}
	return clone as unknown as T;
}

function getMessageText(item: OutputItem): string {
	return getTextFromParts(item.content ?? []);
}

const NON_WHITESPACE_RE = /\S/;

/** Whether a reasoning item has no text (summary over content, like `getReasoningText`). */
export function isEmptyReasoningItem(item: OutputItem): boolean {
	const parts =
		(Array.isArray(item.summary) && item.summary.length ? item.summary : item.content) ?? [];
	for (const part of parts) {
		const text = part?.text;
		if (text === undefined || text === null) {
			continue;
		}
		if (NON_WHITESPACE_RE.test(typeof text === 'string' ? text : String(text))) {
			return false;
		}
	}
	return true;
}

function getReasoningText(item: OutputItem): string {
	// Summary parts are standalone blocks (like native reasoning summaries):
	// joining them inserts the part-boundary blank line the renderer expects.
	const summaryParts = Array.isArray(item.summary) && item.summary.length ? item.summary : null;
	if (summaryParts) {
		return summaryParts
			.filter((part) => typeof part?.text === 'string' && part.text.trim())
			.map((part) => part.text!)
			.join('\n\n');
	}
	// Content is the raw streamed chain of thought: one continuous text.
	return getTextFromParts(item.content ?? []);
}

export function getToolResultText(item?: OutputItem): string {
	return (item?.output ?? [])
		.filter((part) => part?.type !== 'input_image')
		.map((part) => {
			if (part?.text === undefined || part?.text === null) {
				return '';
			}
			return typeof part.text === 'string' ? part.text : String(part.text);
		})
		.join('');
}

function parseJSONStringValue(value: unknown): unknown {
	if (typeof value !== 'string') {
		return value;
	}

	let parsed: unknown = value.trim();
	while (typeof parsed === 'string') {
		try {
			parsed = JSON.parse(parsed);
		} catch {
			break;
		}
	}
	return parsed;
}

export function isToolResultError(value: unknown): boolean {
	if (typeof value === 'string') {
		const text = value.trim().toLowerCase();
		if (
			text.startsWith('error:') ||
			text.startsWith('exception:') ||
			text.startsWith('traceback') ||
			text.startsWith('http error!')
		) {
			return true;
		}
	}

	const parsed = parseJSONStringValue(value);
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;

	const result = parsed as Record<string, unknown>;
	const error = result.error;
	if (
		(typeof error === 'string' && error.trim().length > 0) ||
		(typeof error === 'object' && error !== null)
	) {
		return true;
	}

	const status = typeof result.status === 'string' ? result.status.trim().toLowerCase() : '';
	if (status === 'error' || status === 'failed') return true;

	const message = result.message;
	return (
		(result.success === false || result.ok === false) &&
		((typeof message === 'string' && message.trim().length > 0) ||
			(typeof message === 'object' && message !== null))
	);
}

function getInlineFileFromToolOutput(callItem?: OutputItem, resultItem?: OutputItem) {
	if (!callItem || !resultItem || callItem.name !== 'display_file') {
		return null;
	}

	const args = parseJSONStringValue(callItem.arguments) as Record<string, unknown>;
	if (!args || typeof args !== 'object') {
		return null;
	}

	const result = parseJSONStringValue(getToolResultText(resultItem)) as Record<string, unknown>;
	if (result && result.machine_selector === undefined && result.terminal_selector !== undefined) {
		result.machine_selector = result.terminal_selector; // saved before the rename
	}
	const isMachineFile = result?.source === 'open_terminal' && !!result.machine_selector;
	const isOpenWebUIFile = result?.source === 'open_webui';
	if (
		!result ||
		typeof result !== 'object' ||
		result.type !== 'file' ||
		!result.path ||
		result.exists === false ||
		!(isMachineFile || isOpenWebUIFile)
	) {
		return null;
	}

	return result.page === undefined && args.page !== undefined
		? { ...result, page: args.page }
		: result;
}

const RESOURCE_TOOLS: Record<string, string> = {
	manage_note: 'note',
	manage_canvas: 'canvas',
	manage_artifact: 'artifact'
};

/** The note, canvas or artifact a tool call created, changed or deleted. */
function getResourceFromToolOutput(callItem?: OutputItem, resultItem?: OutputItem) {
	const type = RESOURCE_TOOLS[callItem?.name ?? ''];
	if (!type) return null;

	const args = parseJSONStringValue(callItem?.arguments) as Record<string, unknown> | null;
	const result = parseJSONStringValue(getToolResultText(resultItem)) as Record<
		string,
		unknown
	> | null;
	const method = String(args?.method ?? '');
	if (
		!['create', 'update', 'delete'].includes(method) ||
		result?.status !== 'success' ||
		!result.id
	) {
		return null;
	}
	return {
		deleted: method === 'delete',
		item: { type, id: String(result.id), name: String(result.title ?? '') }
	};
}

/** The method a manage_ tool was called with. */
function getToolMethod(item: OutputItem): string | undefined {
	if (!item.name?.startsWith('manage_')) return undefined;
	const args = parseJSONStringValue(item.arguments);
	// Arguments still streaming in are not valid JSON yet, but the method comes first.
	const method =
		typeof args === 'string'
			? /^\{\s*"method"\s*:\s*"(\w+)"/.exec(args)?.[1]
			: (args as Record<string, unknown> | null | undefined)?.method;
	return typeof method === 'string' ? method : undefined;
}

const completedToolCallTokens = new WeakMap<
	OutputItem,
	{ resultItem: OutputItem | undefined; token: OutputDetailToken }
>();

export function buildToolCallToken(
	item: OutputItem,
	toolOutputByCallId: Record<string, OutputItem>
): OutputDetailToken {
	const callId = item.call_id ?? item.id ?? '';
	const resultItem = toolOutputByCallId[callId];
	const status = String(item.status ?? '');
	const isPending = status === 'pending';
	const isDone = !!resultItem || status === 'failed' || status === 'incomplete';
	if (isDone) {
		const cached = completedToolCallTokens.get(item);
		if (cached && cached.resultItem === resultItem) {
			return cached.token;
		}
	}
	const isExecuting = !isDone && status === 'completed';
	let name = item.name ?? '';
	if (name === 'delegate_task') {
		try {
			const args =
				typeof item.arguments === 'string'
					? JSON.parse(item.arguments || '{}')
					: (item.arguments ?? {});
			name = String(args.title || args.task || 'Subagent').slice(0, 60);
		} catch {
			name = 'Subagent';
		}
	}

	const text = getToolResultText(resultItem);
	const token: OutputDetailToken = {
		summary: isPending
			? 'Tool Approval Needed'
			: isDone
				? 'Tool Executed'
				: isExecuting
					? 'Executing...'
					: 'Preparing...',
		text,
		view: agentView(item, text) ?? terminalView(item, text),
		isError: status === 'failed' || (isDone && isToolResultError(text)),
		attributes: {
			type: 'tool_calls',
			id: callId,
			name,
			// Only server-set builtin and machine ids get fixed labels; a user tool may share a name.
			tool_id: item.tool_type === 'builtin' || isMachine(item.tool_type) ? item.tool_id : undefined,
			method: getToolMethod(item),
			running_label:
				typeof item.display_labels?.running === 'string' ? item.display_labels.running : '',
			display_label:
				typeof item.display_labels?.completed === 'string'
					? item.display_labels.completed
					: typeof item.display_label === 'string'
						? item.display_label
						: '',
			done: isDone ? 'true' : 'false',
			status,
			// ToolCallDisplay HTML-decodes these, like legacy <details> attributes.
			arguments: encode(stringifyAttribute(item.arguments ?? '')),
			files: encode(stringifyAttribute(resultItem?.files)),
			embeds: encode(stringifyAttribute(resultItem?.embeds))
		}
	};
	if (isDone) {
		completedToolCallTokens.set(item, { resultItem, token });
	}
	return token;
}

// Body is the summary parts (or raw text) joined as-is; `summary` is the
// newest part's title, used as the live preview. The token is memoized on the
// part array, so it keeps its identity across raw content deltas and the
// renderer is not re-rendered per token.
const reasoningTokenCache = new WeakMap<
	object,
	{ isDone: boolean; token: ReturnType<typeof buildReasoningTokenObject> }
>();

const EMPTY_OUTPUT_PARTS: OutputContentPart[] = [];

/** Preview line of a summary part: its `**{title}**` lead, else the first line. */
function summaryPreviewLine(text: string): string {
	const firstLine = text.split('\n', 1)[0] ?? '';
	const title = /^\s*\*\*(.+?)\*\*\s*$/.exec(firstLine);
	return (title ? title[1] : firstLine).trim().replace(/\\([*_`~\\])/g, '$1');
}

function buildReasoningTokenObject(item: OutputItem, isDone: boolean) {
	const duration = item.duration ?? '';
	const reasoningText = getReasoningText(item);

	const summaryParts = Array.isArray(item.summary) ? item.summary : [];
	let preview = '';
	if (!isDone) {
		for (let i = summaryParts.length - 1; i >= 0; i--) {
			const text = summaryParts[i]?.text;
			if (typeof text === 'string' && text.trim()) {
				preview = summaryPreviewLine(text);
				break;
			}
		}
	}

	return {
		summary: preview,
		text: reasoningText,
		attributes: {
			type: 'reasoning',
			// The stable item id, so consumers that derive the streaming preview
			// from `attributes.id` share this block's incremental scan state
			// instead of re-deriving it from the whole (hidden) reasoning text
			// on every streaming render.
			id: item.id ?? item.call_id ?? '',
			done: isDone ? 'true' : 'false',
			duration: String(duration)
		}
	};
}

function buildReasoningToken(item: OutputItem, isLastItem: boolean) {
	const isDone = isDoneStatus(item.status) || item.duration !== undefined || !isLastItem;
	// Same field preference `getReasoningText` uses, so the cache key covers
	// everything the token renders.
	const parts =
		(Array.isArray(item.summary) && item.summary.length ? item.summary : item.content) ??
		EMPTY_OUTPUT_PARTS;

	// No parts means nothing has streamed into this item yet - several empty
	// items would share the empty key, so they build their token per call
	// (which is also what the pre-memo behaviour did) instead of reusing
	// another item's timing attributes.
	if (!parts.length) {
		return buildReasoningTokenObject(item, isDone);
	}

	const cached = reasoningTokenCache.get(parts);
	if (cached && cached.isDone === isDone) {
		return cached.token;
	}

	const token = buildReasoningTokenObject(item, isDone);
	reasoningTokenCache.set(parts, { isDone, token });
	return token;
}

function buildCodeInterpreterToken(item: OutputItem, isLastItem: boolean) {
	const duration = item.duration ?? '';
	const isDone = isDoneStatus(item.status) || item.duration !== undefined || !isLastItem;
	const code = item.code ?? '';
	const lang = item.lang ?? 'python';

	return {
		summary: isDone ? 'Analyzed' : 'Analyzing...',
		text: code ? `\`\`\`${lang}\n${code}\n\`\`\`` : '',
		attributes: {
			type: 'code_interpreter',
			done: isDone ? 'true' : 'false',
			duration: String(duration),
			output: stringifyAttribute(item.output)
		}
	};
}

function getOpenAIToolSummary(item: OutputItem): string {
	if (item.type === 'web_search_call') {
		const action = item.action ?? {};
		const actionType = action.type;
		if (actionType === 'search') {
			const queries = Array.isArray(action.queries) ? action.queries : [];
			const query = typeof action.query === 'string' ? action.query : '';
			return queries.length ? `Search: ${queries.join(', ')}` : query ? `Search: ${query}` : '';
		}
		if (actionType === 'open_page' && typeof action.url === 'string') {
			return `Open page: ${action.url}`;
		}
		if (actionType === 'find_in_page' && typeof action.pattern === 'string') {
			return `Find in page: ${action.pattern}`;
		}
	}

	if (item.type === 'file_search_call') {
		const queries = item.queries ?? [];
		return queries.length ? `Queries: ${queries.join(', ')}` : '';
	}

	if (item.type === 'computer_call') {
		if (item.action?.type) {
			return `Action: ${item.action.type}`;
		}
		if (Array.isArray(item.actions) && item.actions.length) {
			return `Actions: ${item.actions.map((action) => action.type ?? '?').join(', ')}`;
		}
	}

	return '';
}

function buildOpenAIToolToken(item: OutputItem, isLastItem: boolean) {
	const isDone = isDoneStatus(item.status) || !isLastItem;
	return {
		summary: isDone ? 'Tool Executed' : 'Executing...',
		text: getOpenAIToolSummary(item),
		attributes: {
			type: 'tool_calls',
			id: item.id ?? '',
			name: OPENAI_TOOL_NAMES[item.type ?? ''] ?? item.type ?? '',
			done: isDone ? 'true' : 'false',
			arguments: ''
		}
	};
}

function buildDetailToken(
	item: OutputItem,
	isLastItem: boolean,
	toolOutputByCallId: Record<string, OutputItem>
): OutputDetailToken | null {
	if (item.type === 'function_call') {
		return buildToolCallToken(item, toolOutputByCallId);
	}
	if (item.type === 'reasoning') {
		return buildReasoningToken(item, isLastItem);
	}
	if (item.type === 'open_webui:code_interpreter') {
		return buildCodeInterpreterToken(item, isLastItem);
	}
	if (item.type && OPENAI_TOOL_NAMES[item.type]) {
		return buildOpenAIToolToken(item, isLastItem);
	}
	return null;
}

export function isHiddenToolCall(item: OutputItem): boolean {
	return (
		item.type === 'function_call' &&
		item.hidden === true &&
		!['pending', 'queued', 'requires_approval'].includes(item.status ?? '')
	);
}

/**
 * Mid-turn compaction appends its output marker at the moment the summary is
 * ready, but the marker chains to the oldest tool call that survived the cut
 * (`call_id`). Relocate the marker right above that call so the dashed line
 * marks the actual context boundary instead of trailing the rounds that were
 * emitted after the compaction ran. Markers without an anchor in this output
 * keep their original position.
 */
function anchorCompactionMarkers(output: OutputItem[]): OutputItem[] {
	const markerCount = output.filter(
		(item) => item?.type === 'open_webui:context_compaction' && item.call_id
	).length;
	if (!markerCount) {
		return output;
	}

	const anchored = [...output];
	for (const marker of output.filter(
		(item) => item?.type === 'open_webui:context_compaction' && item.call_id
	)) {
		const markerIndex = anchored.indexOf(marker);
		const anchorIndex = anchored.findIndex(
			(item) =>
				item?.type === 'function_call' &&
				(item.call_id === marker.call_id || item.id === marker.call_id)
		);
		// Only an earlier anchor is meaningful: the append position otherwise
		// already sits above the retained call.
		if (markerIndex >= 0 && anchorIndex >= 0 && anchorIndex < markerIndex) {
			anchored.splice(markerIndex, 1);
			anchored.splice(anchorIndex, 0, marker);
		}
	}
	return anchored;
}

export function buildOutputDisplayItems(
	output: OutputItem[] = [],
	forceInlineFiles = false,
	messageDone = false
): OutputDisplayItem[] {
	output = anchorCompactionMarkers(output);

	const displayItems: OutputDisplayItem[] = [];
	const currentDetailTokens: OutputDetailToken[] = [];
	const toolOutputByCallId: Record<string, OutputItem> = {};
	const toolCallByCallId: Record<string, OutputItem> = {};
	let idCounter = 0;
	const nextId = (prefix: string) => `${prefix}-${idCounter++}`;
	// Shown after the group of calls that made them, and once per reply: where each was last changed.
	const currentResources: OutputDisplayItem[] = [];
	const latestResources = new Map<string, OutputDisplayItem>();

	for (const item of output) {
		if (item?.type === 'function_call_output' && item.call_id) {
			toolOutputByCallId[item.call_id] = item;
		} else if (item?.type === 'function_call' && (item.call_id || item.id)) {
			toolCallByCallId[item.call_id ?? item.id ?? ''] = item;
		}
	}

	const flushDetails = () => {
		if (currentDetailTokens.length > 1) {
			displayItems.push({
				type: 'detail_group',
				id: nextId('detail-group'),
				tokens: [...currentDetailTokens]
			});
		} else if (currentDetailTokens.length === 1) {
			displayItems.push({
				type: 'detail_single',
				id: nextId('detail'),
				token: currentDetailTokens[0]
			});
		}
		currentDetailTokens.length = 0;
		displayItems.push(...currentResources.splice(0));
	};

	output.forEach((item, index) => {
		if (!item) {
			return;
		}

		for (const call of getDispatchedVisualizationPreviews(item)) {
			flushDetails();
			displayItems.push({ type: 'visualization', id: `visualization:${call.call_id}`, call });
		}

		if (isHiddenToolCall(item)) {
			return;
		}

		if (item.type === 'function_call_output') {
			const call = toolCallByCallId[item.call_id ?? ''];
			if (call && isHiddenToolCall(call)) return;

			const inlineFile = getInlineFileFromToolOutput(call, item);
			if (inlineFile && (inlineFile.displayed === true || forceInlineFiles)) {
				flushDetails();
				displayItems.push({
					type: 'file',
					id: item.id ?? nextId('file'),
					item: inlineFile
				});
			}
			const resource = getResourceFromToolOutput(call, item);
			if (resource) {
				const key = `${resource.item.type}:${resource.item.id}`;
				if (resource.deleted) {
					latestResources.delete(key);
				} else {
					const displayItem: OutputDisplayItem = {
						type: 'resource',
						id: `resource:${item.call_id}`,
						item: resource.item
					};
					currentResources.push(displayItem);
					latestResources.set(key, displayItem);
				}
			}
			return;
		}

		if (
			item.type === 'function_call' &&
			item.name === 'ask_user' &&
			(item.status === 'pending' || item.status === 'in_progress')
		) {
			return;
		}

		if (
			item.type === 'function_call' &&
			item.tool_type === 'builtin' &&
			item.tool_id === 'builtin:render_visualization' &&
			(item.call_id || item.id)
		) {
			flushDetails();
			const callId = item.call_id ?? item.id!;
			displayItems.push({
				type: 'visualization',
				id: `visualization:${callId}`,
				call: item,
				result: toolOutputByCallId[callId]
			});
			return;
		}

		if (item.type && GROUPABLE_OUTPUT_TYPES.has(item.type)) {
			const isLastItem = index === output.length - 1;
			// Skip empty finished reasoning at build time; keep a streaming one for its preview.
			if (
				item.type === 'reasoning' &&
				(messageDone || isDoneStatus(item.status) || item.duration !== undefined || !isLastItem) &&
				isEmptyReasoningItem(item)
			) {
				return;
			}
			const token = buildDetailToken(item, isLastItem, toolOutputByCallId);
			if (token) {
				currentDetailTokens.push(token);
			}
			return;
		}

		if (item.type === 'open_webui:context_compaction') {
			flushDetails();
			displayItems.push({
				type: 'context_compaction',
				id: item.id ?? nextId('context-compaction'),
				summary: typeof item.summary === 'string' ? item.summary : '',
				status: item.status === 'in_progress' || item.status === 'failed' ? item.status : undefined
			});
			return;
		}

		if (item.type === 'message') {
			const text = getMessageText(item);
			if (text.trim()) {
				flushDetails();
				displayItems.push({ type: 'message', id: item.id ?? nextId('message'), text });
			}
			return;
		}

		if (item.type === 'image_generation_call') {
			if (typeof item.result === 'string' && item.result) {
				flushDetails();
				displayItems.push({
					type: 'image',
					id: item.id ?? `image-${index}`,
					src: item.result.startsWith('data:')
						? item.result
						: `data:image/${item.output_format || 'png'};base64,${item.result}`
				});
			}
			return;
		}

		const fallbackText = getMessageText(item);
		if (fallbackText.trim()) {
			flushDetails();
			displayItems.push({ type: 'message', id: item.id ?? nextId('output'), text: fallbackText });
		}
	});

	flushDetails();

	const resources = new Set(latestResources.values());
	const shownItems = displayItems.filter((item) => item.type !== 'resource' || resources.has(item));

	// Providers can reuse item ids across tool-call rounds.
	const seenIds = new Set<string>();
	shownItems.forEach((displayItem, index) => {
		if (seenIds.has(displayItem.id)) {
			displayItem.id = `${displayItem.id}-${index}`;
		}
		seenIds.add(displayItem.id);
	});

	return shownItems;
}

// Folds a reply's work into one row so only the text after its last tool call stays open,
// while streaming and after. Anything the user must still see or act on keeps the reply unfolded.
export function foldOutputSteps(displayItems: OutputDisplayItem[]): OutputDisplayItem[] {
	let answerStart = displayItems.length;
	while (answerStart > 0 && displayItems[answerStart - 1].type === 'message') {
		answerStart--;
	}

	// What the reply made stays in view below the folded work.
	const work = displayItems.slice(0, answerStart);
	const resources = work.filter((item) => item.type === 'resource');
	const steps = work.filter((item) => item.type !== 'resource');
	const tokens = steps.flatMap((item) =>
		item.type === 'detail_group' ? item.tokens : item.type === 'detail_single' ? [item.token] : []
	);
	if (
		!steps.every((item) =>
			['message', 'detail_single', 'detail_group', 'context_compaction'].includes(item.type)
		) ||
		!tokens.some((token) => token.attributes.type === 'tool_calls') ||
		tokens.some((token) =>
			['pending', 'queued', 'requires_approval'].includes(token.attributes.status ?? '')
		)
	) {
		return displayItems;
	}

	return [
		{ type: 'steps', id: 'steps', items: steps },
		...resources,
		...displayItems.slice(answerStart)
	];
}

export function getOutputText(output?: OutputItem[] | null): string {
	return (output ?? [])
		.filter((item) => item?.type === 'message')
		.map(getMessageText)
		.filter((text) => text.trim())
		.join('\n');
}

function appendDelta(current: unknown, delta: unknown): unknown {
	if (typeof current === 'string' || typeof delta === 'string') {
		return `${current ?? ''}${delta ?? ''}`;
	}
	if (
		current &&
		delta &&
		typeof current === 'object' &&
		typeof delta === 'object' &&
		!Array.isArray(current) &&
		!Array.isArray(delta)
	) {
		return { ...(current as Record<string, unknown>), ...(delta as Record<string, unknown>) };
	}
	return delta ?? current ?? '';
}

function ensureOutputItem(
	output: OutputItem[],
	outputIndex: number,
	fallback?: OutputItem
): OutputItem {
	while (output.length <= outputIndex) {
		// Only the addressed slot gets the event's item; filler slots must not reuse its id.
		const item =
			output.length === outputIndex && fallback
				? { ...fallback }
				: { type: 'message', status: 'in_progress', role: 'assistant', content: [] };
		output.push(item);
	}
	output[outputIndex] = { ...output[outputIndex] };
	return output[outputIndex];
}

function ensurePart(parts: OutputContentPart[], index: number, fallback?: OutputContentPart) {
	while (parts.length <= index) {
		parts.push(fallback ?? { type: 'output_text', text: '' });
	}
	parts[index] = { ...parts[index] };
	return parts[index];
}

function setPart(
	parts: OutputContentPart[],
	index: number,
	part: OutputContentPart,
	fallback?: OutputContentPart
): void {
	// Assigning past the end leaves a hole that later spreads turn into undefined parts.
	ensurePart(parts, index, fallback);
	parts[index] = part;
}

function findOutputItemIndex(output: OutputItem[], item: OutputItem): number {
	return output.findIndex(
		(existing) =>
			(!!item.id && existing?.id === item.id) ||
			(!!item.call_id && existing?.type === item.type && existing?.call_id === item.call_id)
	);
}

function responseEventUpdatesOutputItem(eventType: string): boolean {
	return (
		eventType === 'response.content_part.added' ||
		eventType === 'response.reasoning_summary_part.added' ||
		eventType.endsWith('.delta') ||
		eventType.endsWith('.done')
	);
}

export function applyResponseStreamEvent(
	output: OutputItem[] = [],
	event: ResponseStreamEvent
): OutputItem[] {
	const eventType = event?.type ?? '';
	if (!eventType.startsWith('response.')) {
		return output;
	}

	if (eventType === 'response.completed') {
		if (!event.response?.output?.length) return output;

		// Completion covers one provider response, not the earlier tool-call rounds.
		const nextOutput = [...output];
		for (const item of event.response.output) {
			const index = findOutputItemIndex(nextOutput, item);
			if (index >= 0) {
				nextOutput[index] = item;
			} else {
				nextOutput.push(item);
			}
		}
		return nextOutput;
	}

	const nextOutput = [...output];
	const eventItemIndex = event.item_id
		? nextOutput.findIndex((item) => item?.id === event.item_id || item?.call_id === event.item_id)
		: -1;
	const outputIndex =
		eventItemIndex >= 0 ? eventItemIndex : (event.output_index ?? Math.max(output.length - 1, 0));

	if (eventType === 'response.output_item.added') {
		if (!event.item) {
			return output;
		}
		const item = { ...event.item };
		const existingIndex = findOutputItemIndex(nextOutput, item);
		if (existingIndex >= 0) {
			nextOutput[existingIndex] = item;
		} else if (outputIndex < nextOutput.length) {
			nextOutput.splice(outputIndex, 0, item);
		} else {
			nextOutput.push(item);
		}
		return nextOutput;
	}

	if (eventType === 'response.output_item.done') {
		if (!event.item) {
			return output;
		}
		const item = { ...event.item };
		const existingIndex = findOutputItemIndex(nextOutput, item);
		if (existingIndex >= 0) {
			nextOutput[existingIndex] = item;
		} else if (outputIndex < nextOutput.length) {
			nextOutput[outputIndex] = item;
		} else {
			nextOutput.push(item);
		}
		return nextOutput;
	}

	if (!responseEventUpdatesOutputItem(eventType)) {
		return output;
	}

	const item = ensureOutputItem(nextOutput, outputIndex, {
		id: event.item_id,
		type: eventType.includes('reasoning')
			? 'reasoning'
			: eventType.includes('function_call')
				? 'function_call'
				: 'message',
		status: 'in_progress',
		role: 'assistant',
		content: []
	});

	// When a reasoning event targets an existing empty message placeholder
	// (e.g. the trailing in_progress message appended before a tool call was
	// resumed), convert it into a reasoning item so the reasoning text is not
	// leaked as ordinary message output.
	const wantsReasoning =
		eventType.includes('reasoning') &&
		(eventType.endsWith('.delta') ||
			eventType.endsWith('.done') ||
			eventType.includes('reasoning_summary'));
	if (wantsReasoning && item.type !== 'reasoning') {
		const emptyMessage =
			item.type === 'message' &&
			(item.status === 'in_progress' || item.status === undefined) &&
			!(item.content ?? []).some((part) => typeof part?.text === 'string' && part.text.trim());
		if (emptyMessage) {
			item.type = 'reasoning';
			item.id = item.id ?? event.item_id;
			item.content = [];
			delete item.summary;
			item.status = 'in_progress';
			item.attributes = { type: 'reasoning_content' };
		}
	}

	if (eventType === 'response.content_part.added') {
		if (item.type === 'reasoning' || !event.part) {
			return nextOutput;
		}
		item.content = [...(item.content ?? [])];
		setPart(item.content, event.content_index ?? item.content.length, { ...event.part });
		return nextOutput;
	}

	if (eventType === 'response.reasoning_summary_part.added') {
		if (!event.part) {
			return nextOutput;
		}
		item.summary = Array.isArray(item.summary) ? [...item.summary] : [];
		const summaryIndex = event.summary_index ?? item.summary.length;
		setPart(item.summary, summaryIndex, { ...event.part }, { type: 'summary_text', text: '' });
		return nextOutput;
	}

	if (eventType.endsWith('.delta')) {
		const deltaType = eventType.split('.')[1];
		if (deltaType === 'function_call_arguments') {
			item.arguments = appendDelta(item.arguments ?? '', event.delta);
			return nextOutput;
		}

		if (deltaType === 'reasoning_summary_text') {
			const summaryIndex = event.summary_index ?? 0;
			item.summary = Array.isArray(item.summary) ? [...item.summary] : [];
			const part = ensurePart(item.summary, summaryIndex, { type: 'summary_text', text: '' });
			part.text = appendDelta(part.text ?? '', event.delta);
			return nextOutput;
		}

		if (item.type === 'open_webui:code_interpreter') {
			item.code = `${item.code ?? ''}${event.delta ?? ''}`;
			return nextOutput;
		}

		const key = deltaType === 'output_text' || deltaType === 'reasoning_text' ? 'text' : deltaType;
		item.content = [...(item.content ?? [])];
		const part = ensurePart(item.content, event.content_index ?? 0);
		part[key] = appendDelta(part[key], event.delta);
		return nextOutput;
	}

	if (eventType.endsWith('.done')) {
		const typeName = eventType.split('.')[1];
		if (typeName === 'content_part' && event.part) {
			item.content = [...(item.content ?? [])];
			const contentIndex = event.content_index ?? Math.max(item.content.length - 1, 0);
			setPart(item.content, contentIndex, { ...event.part });
		} else if (typeName === 'function_call_arguments' && event.arguments !== undefined) {
			item.arguments = event.arguments;
		} else if (
			(typeName === 'output_text' || typeName === 'text' || typeName === 'reasoning_text') &&
			event.text !== undefined
		) {
			item.content = [...(item.content ?? [])];
			const part = ensurePart(item.content, event.content_index ?? 0);
			part.text = event.text;
		}
	}

	return nextOutput;
}

export function replaceOutputMessageText(
	output: OutputItem[] = [],
	oldContent: string,
	newContent: string
): OutputItem[] {
	if (!oldContent) {
		return output;
	}

	let replaced = false;
	const nextOutput = output.map((item) => {
		if (replaced || item?.type !== 'message' || !Array.isArray(item.content)) {
			return item;
		}

		const partIndex = item.content.findIndex(
			(part) => typeof part?.text === 'string' && part.text.includes(oldContent)
		);
		if (partIndex === -1) {
			return item;
		}

		replaced = true;
		const nextContent = [...item.content];
		const part = nextContent[partIndex];
		nextContent[partIndex] = {
			...part,
			text: (part.text as string).replace(oldContent, () => newContent)
		};

		return {
			...item,
			content: nextContent
		};
	});

	return replaced ? nextOutput : output;
}

export function setOutputText(output: OutputItem[], text: string): OutputItem[] {
	if (text === getOutputText(output)) {
		return output;
	}

	const lastMessage = output.filter((item) => item?.type === 'message').at(-1);
	if (!lastMessage) {
		return [
			...output,
			{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }
		];
	}

	return output.map((item) =>
		item?.type === 'message'
			? { ...item, content: item === lastMessage ? [{ type: 'output_text', text }] : [] }
			: item
	);
}

function parseToolArguments(args: unknown): Record<string, unknown> {
	if (!args) {
		return {};
	}
	let value = args;
	while (typeof value === 'string') {
		try {
			value = JSON.parse(value);
		} catch {
			break;
		}
	}
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

export function getPendingAskUserFromMessage<T extends { role?: string; output?: unknown }>(
	message: T
) {
	if (message?.role !== 'assistant' || !Array.isArray(message.output)) {
		return null;
	}

	const call = message.output.find(
		(item: OutputItem) =>
			item?.type === 'function_call' &&
			item?.name === 'ask_user' &&
			item?.status === 'pending' &&
			(item?.call_id || item?.id)
	);

	if (call) {
		return { message, call, args: parseToolArguments(call.arguments) };
	}

	return null;
}
