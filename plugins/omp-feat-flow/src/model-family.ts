export interface ModelIdLike {
	provider: string;
	id: string;
}

export function inferModelFamily(model: ModelIdLike): string {
	const id = model.id.trim().toLowerCase().split(/[:@]/, 1)[0] ?? "";
	const name = id.slice(id.lastIndexOf("/") + 1);
	if (/^(?:gpt-|codex|o[134](?:-|$))/.test(name)) return "openai";
	if (/^claude/.test(name)) return "anthropic";
	if (/^gemini/.test(name)) return "google";
	if (/^glm/.test(name)) return "glm";
	if (/^kimi/.test(name)) return "kimi";
	if (/^deepseek/.test(name)) return "deepseek";
	if (/^qwen/.test(name)) return "qwen";
	if (/^minimax/.test(name)) return "minimax";
	if (/^(?:mistral|codestral)/.test(name)) return "mistral";
	if (/^llama/.test(name)) return "meta";
	if (/^grok/.test(name)) return "xai";
	const provider = model.provider.trim().toLowerCase();
	if (provider === "openai-codex") return "openai";
	return provider || name.split("-", 1)[0] || "unknown";
}

export function isSameModelFamily(a: ModelIdLike, b: ModelIdLike): boolean {
	return inferModelFamily(a) === inferModelFamily(b);
}

export interface CrossFamilySelectionInput<T extends ModelIdLike> {
	role: string;
	author: ModelIdLike | undefined;
	preferred: T | undefined;
	candidates?: readonly T[];
}

export function ensureCrossFamilyModel<T extends ModelIdLike>(input: CrossFamilySelectionInput<T>): {
	model: T | undefined;
	crossFamily: boolean;
	switchedFrom?: string;
} {
	const { author, preferred } = input;
	if (!author) {
		throw new Error(
			`Independent ${input.role} review requires a known author model to enforce cross-family isolation. Configure an active session model and an independent review model with /feat-flow-start config user.`,
		);
	}
	if (preferred && !isSameModelFamily(preferred, author)) {
		return { model: preferred, crossFamily: true };
	}
	const alternative = input.candidates?.find(candidate => !isSameModelFamily(candidate, author));
	if (alternative) {
		const previous = preferred ?? author;
		return { model: alternative, crossFamily: true, switchedFrom: `${previous.provider}/${previous.id}` };
	}
	throw new Error(
		`Independent ${input.role} review requires a cross-family model distinct from author ${author.provider}/${author.id} (family ${inferModelFamily(author)}). Configure an independent review model with /feat-flow-start config user.`,
	);
}
