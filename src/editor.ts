import type { AutocompleteProviderFactory } from "@oh-my-pi/pi-coding-agent";
import type { FffRuntime } from "./fff.ts";

export type AutocompleteProvider = Parameters<AutocompleteProviderFactory>[0];
export type AutocompleteSuggestions = NonNullable<Awaited<ReturnType<AutocompleteProvider["getSuggestions"]>>>;
export type AutocompleteItem = AutocompleteSuggestions["items"][number];

const PATH_DELIMITERS = new Set([" ", "\t", '"', "'", "="]);
const MAX_RESULTS = 20;

function findLastDelimiter(text: string): number {
	for (let i = text.length - 1; i >= 0; i -= 1) {
		if (PATH_DELIMITERS.has(text[i] ?? "")) return i;
	}
	return -1;
}

function isTokenStart(text: string, index: number): boolean {
	return index === 0 || PATH_DELIMITERS.has(text[index - 1] ?? "");
}

function findUnclosedQuoteStart(text: string): number | null {
	let inQuotes = false;
	let quoteStart = -1;
	for (let i = 0; i < text.length; i += 1) {
		if (text[i] === '"') {
			inQuotes = !inQuotes;
			if (inQuotes) quoteStart = i;
		}
	}
	return inQuotes ? quoteStart : null;
}

function extractAtPrefix(text: string): string | null {
	const quoteStart = findUnclosedQuoteStart(text);
	if (quoteStart !== null && quoteStart > 0 && text[quoteStart - 1] === "@" && isTokenStart(text, quoteStart - 1)) {
		return text.slice(quoteStart - 1);
	}

	const lastDelimiterIndex = findLastDelimiter(text);
	const tokenStart = lastDelimiterIndex === -1 ? 0 : lastDelimiterIndex + 1;
	if (text[tokenStart] === "@") return text.slice(tokenStart);
	return null;
}

function parseAtPrefix(prefix: string): { rawQuery: string; isQuotedPrefix: boolean } {
	if (prefix.startsWith('@"')) return { rawQuery: prefix.slice(2), isQuotedPrefix: true };
	return { rawQuery: prefix.slice(1), isQuotedPrefix: false };
}

function normalizeInsertedPath(value: string): string {
	let normalized = value.trim();
	if (normalized.startsWith("@")) normalized = normalized.slice(1);
	if (normalized.startsWith('"') && normalized.endsWith('"') && normalized.length >= 2) {
		normalized = normalized.slice(1, -1);
	}
	return normalized;
}

function toSuggestion(relativePath: string, label: string, description: string, isQuotedPrefix: boolean): AutocompleteItem {
	const path = relativePath.replace(/\\/g, "/");
	const needsQuotes = isQuotedPrefix || path.includes(" ");
	return {
		value: needsQuotes ? `@"${path}"` : `@${path}`,
		label,
		description,
	};
}

export class FffAtAutocompleteProvider implements AutocompleteProvider {
	readonly #baseProvider: AutocompleteProvider;
	readonly #runtime: FffRuntime;

	constructor(baseProvider: AutocompleteProvider, runtime: FffRuntime) {
		this.#baseProvider = baseProvider;
		this.#runtime = runtime;
	}

	async getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		signal?: AbortSignal,
		onPartial?: (suggestions: AutocompleteSuggestions) => void,
	): Promise<AutocompleteSuggestions | null> {
		const forward = () => this.#baseProvider.getSuggestions(lines, cursorLine, cursorCol, signal, onPartial);
		const currentLine = lines[cursorLine] ?? "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);
		const atPrefix = extractAtPrefix(textBeforeCursor);
		if (!atPrefix) return forward();
		if (signal?.aborted) return null;

		const { rawQuery, isQuotedPrefix } = parseAtPrefix(atPrefix);
		const candidatesResult = await this.#runtime.searchFileCandidates(rawQuery, MAX_RESULTS);
		if (signal?.aborted || candidatesResult.isErr() || candidatesResult.value.length === 0) {
			return forward();
		}

		return {
			prefix: atPrefix,
			items: candidatesResult.value.map((candidate) => {
				const matchType = candidate.score?.matchType ? ` · ${candidate.score.matchType}` : "";
				return toSuggestion(
					candidate.item.relativePath,
					candidate.item.fileName || candidate.item.relativePath,
					`${candidate.item.relativePath}${matchType}`,
					isQuotedPrefix,
				);
			}),
		};
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): ReturnType<AutocompleteProvider["applyCompletion"]> {
		void this.#runtime.trackQuery(prefix, normalizeInsertedPath(item.value));
		return this.#baseProvider.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
	}
}

/**
 * Stack fff's `@` completion on the host's provider: the two methods fff owns
 * come from {@link FffAtAutocompleteProvider}, every other member is forwarded
 * to the wrapped provider so host features (inline hints, sync slash and
 * model-mention completion) keep working.
 */
export function withFffAutocomplete(base: AutocompleteProvider, runtime: FffRuntime): AutocompleteProvider {
	const provider = new FffAtAutocompleteProvider(base, runtime);
	return new Proxy(base, {
		get(target, property) {
			if (property === "getSuggestions") return provider.getSuggestions.bind(provider);
			if (property === "applyCompletion") return provider.applyCompletion.bind(provider);
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
