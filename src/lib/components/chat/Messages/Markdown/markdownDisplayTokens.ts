export const GROUPABLE_DETAIL_TYPES = new Set(['tool_calls', 'reasoning', 'code_interpreter']);

export type MarkdownDisplayToken = {
	type: string;
	id?: string;
	items?: any[];
	[key: string]: any;
};

const isGroupableDetailToken = (token: any): boolean =>
	token?.type === 'details' && GROUPABLE_DETAIL_TYPES.has(token?.attributes?.type ?? '');

const NON_WHITESPACE_RE = /\S/;

/**
 * Compiles a flat list of marked block tokens into the tokens the markdown
 * renderer actually draws, mirroring `buildOutputDisplayItems` in
 * structuredOutput.ts: consecutive groupable `<details>` blocks become one
 * `detail_group` token. Hidden tool calls and empty finished reasoning are
 * dropped entirely.
 */
export function buildMarkdownDisplayTokens(
	tokenList: any[] = [],
	messageDone = false
): MarkdownDisplayToken[] {
	return buildMarkdownDisplayTokensStable(tokenList, messageDone);
}

// The wrapper objects below are rebuilt only when their source
// token or group composition actually changes, so Svelte's keyed each blocks
// see identical references for the stable prefix of a streaming reply and skip
// re-rendering it every frame. Output values are the same as the uncached
// path; only object identity differs.
// ---------------------------------------------------------------------------

const plainWrapperCache = new WeakMap<object, { index: number; wrapper: MarkdownDisplayToken }>();
const loneDetailCache = new WeakMap<object, { index: number; wrapper: MarkdownDisplayToken }>();
const detailGroupCache = new WeakMap<object, { count: number; group: MarkdownDisplayToken }>();

function buildMarkdownDisplayTokensStable(
	tokenList: any[] = [],
	messageDone = false
): MarkdownDisplayToken[] {
	const displayTokens: MarkdownDisplayToken[] = [];
	let detailGroup: any[] = [];
	let detailGroupStartIndex = 0;

	const flushDetailGroup = () => {
		if (detailGroup.length > 1) {
			const first = detailGroup[0];
			const cached = detailGroupCache.get(first);
			if (cached && cached.count === detailGroup.length) {
				displayTokens.push(cached.group);
			} else {
				const groupToken: MarkdownDisplayToken = {
					type: 'detail_group',
					id: `detail-group-${detailGroupStartIndex}`,
					items: [...detailGroup]
				};
				detailGroupCache.set(first, { count: detailGroup.length, group: groupToken });
				displayTokens.push(groupToken);
			}
		} else if (detailGroup.length === 1) {
			// A lone groupable detail keeps its own top-level rendering.
			const token = detailGroup[0];
			const cached = loneDetailCache.get(token);
			if (cached && cached.index === detailGroupStartIndex) {
				displayTokens.push(cached.wrapper);
			} else {
				const wrapper = { ...token, id: `detail-${detailGroupStartIndex}` };
				loneDetailCache.set(token, { index: detailGroupStartIndex, wrapper });
				displayTokens.push(wrapper);
			}
		}

		detailGroup = [];
	};

	tokenList.forEach((token, index) => {
		// List items render their own task checkbox.
		if (token?.type === 'checkbox') return;
		if (
			token?.type === 'details' &&
			token?.attributes?.type === 'tool_calls' &&
			token?.attributes?.hidden === 'true' &&
			!['pending', 'queued', 'requires_approval'].includes(token?.attributes?.status ?? '')
		) {
			return;
		}
		if (
			token?.type === 'details' &&
			token?.attributes?.type === 'reasoning' &&
			(messageDone || token?.attributes?.done === 'true') &&
			!NON_WHITESPACE_RE.test(token?.text ?? '')
		) {
			return;
		}
		if (isGroupableDetailToken(token)) {
			if (detailGroup.length === 0) {
				detailGroupStartIndex = index;
			}
			detailGroup.push(token);
			return;
		}

		flushDetailGroup();
		const cached = plainWrapperCache.get(token);
		if (cached && cached.index === index) {
			displayTokens.push(cached.wrapper);
		} else {
			const wrapper = { ...token, id: `md-${index}` };
			plainWrapperCache.set(token, { index, wrapper });
			displayTokens.push(wrapper);
		}
	});

	flushDetailGroup();

	return displayTokens;
}
