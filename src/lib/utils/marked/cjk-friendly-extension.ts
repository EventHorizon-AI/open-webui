/* eslint-disable no-misleading-character-class, @typescript-eslint/no-explicit-any */
// CJK-friendly emphasis for the marked version bundled with this project.
//
// CommonMark only classifies Unicode punctuation/whitespace when deciding
// whether an emphasis delimiter (`*` / `_`) can open or close a run. CJK
// characters are letters, so an emphasis run that starts or ends next to a CJK
// character or a full-width punctuation mark is often not recognized:
//
//   **中文：**测试        -> literal `**中文：**测试`
//   中文**（重点）**      -> literal `中文**（重点）**`
//
// This tokenizer override ports the fix from the `markdown-cjk-friendly`
// project (https://github.com/tats-u/markdown-cjk-friendly) onto marked's
// `emStrong` tokenizer (`rules.inline.emStrongLDelim` / `emStrongRDelimAst` /
// `emStrongRDelimUnd`). CJK characters are treated as punctuation for flanking
// purposes only; the behaviour for every other language is untouched.

// CJK code point ranges (Han, Hiragana, Katakana, Hangul, CJK punctuation and
// related radicals/symbols). Mirrors the Unicode ranges used by
// markdown-cjk-friendly. Exported so the rich text composer's emphasis input
// rules can classify CJK exactly like this tokenizer does.
export const CJK =
	'\\u1100-\\u11ff\\u20a9\\u2329-\\u232a\\u2630-\\u2637\\u268a-\\u268f\\u2e80-\\u2e99\\u2e9b-\\u2ef3\\u2f00-\\u2fd5\\u2ff0-\\u303e\\u3041-\\u3096\\u3099-\\u30ff\\u3105-\\u312f\\u3131-\\u318e\\u3190-\\u31e5\\u31ef-\\u321e\\u3220-\\u3247\\u3250-\\ua48c\\ua490-\\ua4c6\\ua960-\\ua97c\\uac00-\\ud7a3\\ud7b0-\\ud7c6\\ud7cb-\\ud7fb\\uf900-\\ufaff\\ufe10-\\ufe19\\ufe30-\\ufe52\\ufe54-\\ufe66\\ufe68-\\ufe6b\\uff01-\\uffbe\\uffc2-\\uffc7\\uffca-\\uffcf\\uffd2-\\uffd7\\uffda-\\uffdc\\uffe0-\\uffe6\\uffe8-\\uffee\\u{16fe0}-\\u{16fe4}\\u{16ff0}-\\u{16ff6}\\u{17000}-\\u{18cda}\\u{18cff}-\\u{18d20}\\u{18d80}-\\u{18df2}\\u{18e00}-\\u{19191}\\u{191a0}-\\u{191d2}\\u{1aff0}-\\u{1aff3}\\u{1aff5}-\\u{1affb}\\u{1affd}-\\u{1affe}\\u{1b000}-\\u{1b128}\\u{1b132}\\u{1b150}-\\u{1b152}\\u{1b155}\\u{1b164}-\\u{1b168}\\u{1b170}-\\u{1b2fb}\\u{1d300}-\\u{1d356}\\u{1d360}-\\u{1d376}\\u{1f1ae}\\u{1f200}\\u{1f202}\\u{1f210}-\\u{1f219}\\u{1f21b}-\\u{1f22e}\\u{1f230}-\\u{1f231}\\u{1f237}\\u{1f23b}\\u{1f240}-\\u{1f248}\\u{1f260}-\\u{1f265}\\u{1f7da}\\u{20000}-\\u{3fffd}';

const cjkTest = new RegExp(`[${CJK}]`, 'u');

const cjkPunct = `[\\p{P}\\p{S}${CJK}]`;
const cjkPunctSpace = `[\\s\\p{P}\\p{S}${CJK}]`;
const cjkNotPunctSpace = `[^\\s\\p{P}\\p{S}${CJK}]`;

// Drop-in replacements for marked's `rules.inline.emStrongRDelimAst` /
// `emStrongRDelimUnd` that treat CJK characters as punctuation. The capture
// groups keep the exact layout marked expects: 1-2 close, 3-4 open, 5-6 may do
// both.
function buildRDelimAst() {
	return new RegExp(
		`^[^_*]*?__[^_*]*?\\*[^_*]*?(?=__)|[^*]+(?=[^*])|(?!\\*)${cjkPunct}(\\*+)(?=[\\s]|$)|${cjkNotPunctSpace}(\\*+)(?!\\*)(?=${cjkPunctSpace}|$)|(?!\\*)${cjkPunctSpace}(\\*+)(?=${cjkNotPunctSpace})|[\\s](\\*+)(?!\\*)(?=${cjkPunct})|(?!\\*)${cjkPunct}(\\*+)(?!\\*)(?=${cjkPunct})|${cjkNotPunctSpace}(\\*+)(?=${cjkNotPunctSpace})`,
		'gu'
	);
}

function buildRDelimUnd() {
	return new RegExp(
		`^[^_*]*?\\*\\*[^_*]*?_[^_*]*?(?=\\*\\*)|[^_]+(?=[^_])|(?!_)${cjkPunct}(_+)(?=[\\s]|$)|${cjkNotPunctSpace}(_+)(?!_)(?=${cjkPunctSpace}|$)|(?!_)${cjkPunctSpace}(_+)(?=${cjkNotPunctSpace})|[\\s](_+)(?!_)(?=${cjkPunct})|(?!_)${cjkPunct}(_+)(?!_)(?=${cjkPunct})`,
		'gu'
	);
}

const emStrongRDelimAstCjk = buildRDelimAst();
const emStrongRDelimUndCjk = buildRDelimUnd();

/**
 * Whether a matched right delimiter sits directly next to CJK text. Marked
 * classifies such a match as left-only when the preceding character is
 * punctuation; next to CJK it must be allowed to close as well.
 */
function isCjkAdjacentToDelimiter(rightMatch: RegExpExecArray, clippedMaskedSrc: string): boolean {
	if (!(rightMatch[1] || rightMatch[2] || rightMatch[3] || rightMatch[4])) return false;
	const charBefore = String.fromCodePoint(rightMatch[0].codePointAt(0) as number);
	const afterPos = rightMatch.index + rightMatch[0].length;
	const charAfter =
		afterPos < clippedMaskedSrc.length
			? String.fromCodePoint(clippedMaskedSrc.codePointAt(afterPos) as number)
			: '';
	return cjkTest.test(charBefore) || cjkTest.test(charAfter);
}

export default function cjkFriendlyExtension() {
	return {
		tokenizer: {
			// Ported from marked's `Tokenizer.emStrong`, with CJK counting as
			// punctuation wherever flanking is decided.
			emStrong(this: any, src: string, maskedSrc: string): any {
				const { rules } = this;

				let match = rules.inline.emStrongLDelim.exec(src);
				if (!match) return;
				if (!match[1] && !match[2] && !match[3] && !match[4]) return;

				const delimChar = match[0][0];
				const srcStart = maskedSrc.length - src.length;
				let runStart = srcStart;
				while (!this.options.pedantic && runStart > 0 && maskedSrc[runStart - 1] === delimChar) {
					runStart--;
				}
				// A mid-run opener only pairs with a closer-only delimiter
				// (`**a*b*c` must be `**a<em>b</em>c`).
				const midRun = runStart < srcStart;
				// From the masked source: the `prevChar` argument clips astral
				// code points. CJK counts as punctuation here.
				const runPrevChar = [...maskedSrc.slice(Math.max(0, runStart - 2), runStart)].at(-1) ?? '';
				const runPrevPunct =
					runPrevChar === '*' ||
					runPrevChar === '_' ||
					cjkTest.test(runPrevChar) ||
					!!rules.inline.punctuation.exec(runPrevChar);

				// _ can't be between two alphanumerics.
				if (match[4] && runPrevChar.match(rules.other.unicodeAlphaNumeric)) return;

				const nextChar = match[1] || match[3] || '';

				if (!nextChar || !runPrevChar || runPrevPunct) {
					const lLength = [...match[0]].length - 1;
					let rDelim,
						rLength,
						delimTotal = lLength,
						midDelimTotal = 0;

					// Rules 9-10 count the whole run.
					const runLength = srcStart - runStart + lLength;
					const openerCanClose =
						!this.options.pedantic &&
						!!runPrevChar.trim() &&
						(!!nextChar || (delimChar === '*' && !runPrevPunct));
					if (delimChar !== '*' && delimChar !== '_') return;
					const endReg = delimChar === '*' ? emStrongRDelimAstCjk : emStrongRDelimUndCjk;
					endReg.lastIndex = 0;
					// Clip maskedSrc to same section of string as src.
					maskedSrc = maskedSrc.slice(-1 * src.length + lLength);

					while ((match = endReg.exec(maskedSrc)) !== null) {
						rDelim = match[1] || match[2] || match[3] || match[4] || match[5] || match[6];

						if (!rDelim) continue; // skip a single * in __abc*abc__

						rLength = [...rDelim].length;
						const closesRun = rLength > delimTotal - lLength;
						// Next to CJK an opener-shaped run may close.
						const cjkAdjacent = isCjkAdjacentToDelimiter(match, maskedSrc);

						if ((match[3] || match[4]) && !cjkAdjacent) {
							// found another left delimiter
							delimTotal += rLength;
							continue;
						}
						if (
							(match[5] || match[6] || cjkAdjacent || (openerCanClose && closesRun)) &&
							runLength % 3 &&
							!((runLength + rLength) % 3)
						) {
							// CommonMark emphasis rules 9-10.
							if (midRun && (match[5] || match[6])) break; // `**a*a*`
							midDelimTotal += rLength;
							continue;
						}

						delimTotal -= rLength;

						if (delimTotal > 0) continue; // not enough closing delimiters yet

						// Remove extra characters. *a*** -> *a*
						rLength = Math.min(rLength, rLength + delimTotal + midDelimTotal);
						const lastCharLength = [...match[0]][0].length;
						const raw = src.slice(0, lLength + match.index + lastCharLength + rLength);

						if (Math.min(lLength, rLength) % 2) {
							const text = raw.slice(1, -1);
							return {
								type: 'em',
								raw,
								text,
								tokens: this.lexer.inlineTokens(text)
							};
						}
						const text = raw.slice(2, -2);
						return {
							type: 'strong',
							raw,
							text,
							tokens: this.lexer.inlineTokens(text)
						};
					}
				}
			}
		}
	};
}
