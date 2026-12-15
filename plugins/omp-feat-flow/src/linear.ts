import { hasDeliveryMarker } from "./delivery";

export interface LinearIssue { identifier: string; state: string; hasMarker: boolean }

export interface LinearTeamSummary {
	id: string;
	key: string;
	name: string;
	states: Array<{ id: string; name: string; type: string }>;
}

export interface LinearTeamMetadata {
	viewerId: string;
	viewerName: string;
	team: LinearTeamSummary;
	labels: Array<{ id: string; name: string }>;
	projects: Array<{ id: string; name: string; milestones: Array<{ id: string; name: string }> }>;
	activeCycle: { id: string; number: number; name: string | null } | null;
}

export interface LinearCreateIssueInput {
	teamId: string;
	title: string;
	description: string;
	assigneeId?: string | undefined;
	projectId?: string | undefined;
	projectMilestoneId?: string | undefined;
	labelIds?: string[] | undefined;
	priority?: number | undefined;
	cycleId?: string | undefined;
}

export interface LinearClient {
	getIssue(identifier: string, marker: string): Promise<LinearIssue | null>;
	describe(identifier: string): Promise<{ identifier: string; state: string; teamId: string; title?: string; description?: string; url?: string } | null>;
	updateIssue(identifier: string, change: { state?: string; marker: string; prUrl?: string; branch?: string; isFollowUp?: boolean; originalBranch?: string; originalPrUrl?: string }): Promise<void>;
	reconcileMetadata?(identifier: string, input: { prUrl?: string; branch?: string }): Promise<void>;
	fetchTeams?(): Promise<{ viewerId: string; teams: LinearTeamSummary[] }>;
	fetchTeamMetadata?(teamId: string): Promise<LinearTeamMetadata>;
	findByOriginMarker?(teamId: string, originMarker: string): Promise<Array<{ id: string; identifier: string; url: string }>>;
	createIssue?(input: LinearCreateIssueInput): Promise<{ id: string; identifier: string; url: string }>;
}

/** The key is read from the environment or the developer's keychain; it is never logged. */
export async function resolveLinearKey(): Promise<string | null> {
	if (process.env.LINEAR_API_KEY?.trim()) return process.env.LINEAR_API_KEY.trim();
	if (process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN === "1") return null;
	if (process.platform !== "darwin") return null;
	try {
		const child = Bun.spawn(["security", "find-generic-password", "-s", "omp-linear-api-key", "-w"], { stdout: "pipe", stderr: "pipe", env: { ...process.env } });
		const [stdout, , code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		return code === 0 && stdout.trim() ? stdout.trim() : null;
	} catch {
		return null;
	}
}

export function upsertBugControllerMetadata(
	existingDescription: string,
	input: {
		devBranch?: string | undefined;
		prUrl?: string | undefined;
		isFollowUp?: boolean | undefined;
		originalBranch?: string | undefined;
		originalPrUrl?: string | undefined;
	},
): string {
	const devBranch = (input.isFollowUp ? input.originalBranch : input.devBranch)?.trim() || "";
	const featureTargetUrl = (input.isFollowUp ? input.originalPrUrl : input.prUrl)?.trim() || "";
	const currentPrUrl = input.prUrl?.trim() || "";
	const eol = existingDescription.includes("\r\n") ? "\r\n" : "\n";
	const rawLines = existingDescription.split(/\r?\n/);
	while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();

	const hasDevBranch = rawLines.some(line => /^\s*Dev Branch:\s*\S+\s*$/i.test(line));
	let featurePrUrl: string | null = null;
	let firstIntegrationLineIdx = -1;
	const integrationUrls = new Set<string>();

	for (let i = 0; i < rawLines.length; i += 1) {
		const line = rawLines[i]!;
		if (!featurePrUrl && /^\s*(?:Feature|Requirement) PR\s*:/i.test(line)) {
			const m = /https:\/\/github\.com\/[^\s)>]+/i.exec(line);
			if (m) featurePrUrl = m[0];
		} else if (/^\s*Integration PRs?\s*:/i.test(line)) {
			if (firstIntegrationLineIdx === -1) firstIntegrationLineIdx = i;
			const matches = line.match(/https:\/\/github\.com\/[^\s)>]+/gi) ?? [];
			for (const u of matches) integrationUrls.add(u);
		}
	}

	const nextLines = [...rawLines];
	const appended: string[] = [];
	let lineEdited = false;

	if (devBranch && !hasDevBranch) {
		appended.push(`Dev Branch: ${devBranch}`);
	}

	const resolvedFeaturePrUrl = featurePrUrl ?? (featureTargetUrl || null);
	if (featureTargetUrl && !featurePrUrl) {
		appended.push(`Feature PR: ${featureTargetUrl}`);
	}

	if (currentPrUrl && currentPrUrl !== resolvedFeaturePrUrl && !integrationUrls.has(currentPrUrl)) {
		integrationUrls.add(currentPrUrl);
		if (firstIntegrationLineIdx >= 0) {
			const baseLine = nextLines[firstIntegrationLineIdx]!;
			nextLines[firstIntegrationLineIdx] = /\s$/.test(baseLine)
				? `${baseLine}${currentPrUrl}`
				: `${baseLine} ${currentPrUrl}`;
			lineEdited = true;
		} else {
			appended.push(`Integration PRs: ${currentPrUrl}`);
		}
	}

	if (!lineEdited && appended.length === 0) {
		return existingDescription;
	}
	if (appended.length > 0) {
		if (nextLines.length > 0 && nextLines[nextLines.length - 1] !== "") nextLines.push("");
		nextLines.push(...appended);
	}
	return `${nextLines.join(eol)}${eol}`;
}
export interface LinearClientOptions {
	routingMetadata?: boolean | undefined;
}

export function linearClient(key: string, options?: LinearClientOptions): LinearClient {
	const authKey = key.trim();
	const writeRoutingMetadata = options?.routingMetadata ?? true;
	const call = async (query: string, variables: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
		const response = await fetch("https://api.linear.app/graphql", {
			method: "POST",
			headers: { Authorization: authKey, "Content-Type": "application/json" },
			body: JSON.stringify({ query, variables }),
			signal: AbortSignal.timeout(15_000),
		});
		const text = await response.text();
		let payload: { data?: Record<string, unknown>; errors?: unknown } | null = null;
		try {
			payload = JSON.parse(text) as { data?: Record<string, unknown>; errors?: unknown };
		} catch {
			throw new Error(`linear ${response.status}: non-JSON response: ${text.slice(0, 300)}`);
		}
		if (!response.ok || payload.errors) throw new Error(`linear ${response.status}: ${JSON.stringify(payload.errors ?? payload).slice(0, 400)}`);
		return payload.data ?? {};
	};
	const read = async (identifier: string): Promise<{
		id: string; identifier: string; state: string; description: string; comments: string[]; teamStates: Array<{ id: string; name: string }>;
	} | null> => {
		const data = await call(
			`query($id: String!) { issue(id: $id) { id identifier state { name } description team { states(first: 100) { nodes { id name } } } comments(last: 100) { nodes { body } pageInfo { hasPreviousPage startCursor } } } }`,
			{ id: identifier },
		) as {
			issue?: {
				id: string;
				identifier: string;
				state: { name: string };
				description?: string;
				team?: { states?: { nodes?: Array<{ id: string; name: string }> } };
				comments?: { nodes?: Array<{ body?: string }>; pageInfo?: { hasPreviousPage?: boolean; startCursor?: string | null } };
			} | null;
		};
		if (!data.issue) return null;
		const comments = (data.issue.comments?.nodes ?? []).map(c => String(c.body ?? ""));
		let hasPrev = Boolean(data.issue.comments?.pageInfo?.hasPreviousPage);
		let beforeCursor = data.issue.comments?.pageInfo?.startCursor ?? null;
		for (let page = 0; page < 4 && hasPrev && beforeCursor; page += 1) {
			const older = await call(
				`query($id: String!, $before: String!) { issue(id: $id) { comments(last: 100, before: $before) { nodes { body } pageInfo { hasPreviousPage startCursor } } } }`,
				{ id: identifier, before: beforeCursor },
			) as {
				issue?: { comments?: { nodes?: Array<{ body?: string }>; pageInfo?: { hasPreviousPage?: boolean; startCursor?: string | null } } } | null;
			};
			const olderNodes = (older.issue?.comments?.nodes ?? []).map(c => String(c.body ?? ""));
			comments.unshift(...olderNodes);
			hasPrev = Boolean(older.issue?.comments?.pageInfo?.hasPreviousPage);
			beforeCursor = older.issue?.comments?.pageInfo?.startCursor ?? null;
		}
		return {
			id: data.issue.id,
			identifier: data.issue.identifier,
			state: data.issue.state.name,
			description: String(data.issue.description ?? ""),
			comments,
			teamStates: data.issue.team?.states?.nodes ?? [],
		};
	};
	return {
		async describe(identifier) {
			const data = await call(`query($id: String!) { issue(id: $id) { identifier title description url state { name } team { id } } }`, { id: identifier }) as {
				issue?: { identifier: string; title?: string; description?: string; url?: string; state: { name: string }; team: { id: string } } | null;
			};
			if (!data.issue) return null;
			return {
				identifier: data.issue.identifier,
				state: data.issue.state.name,
				teamId: data.issue.team.id,
				...(data.issue.title ? { title: data.issue.title } : {}),
				...(data.issue.description ? { description: data.issue.description } : {}),
				...(data.issue.url ? { url: data.issue.url } : {}),
			};
		},
		async getIssue(identifier, marker) {
			const issue = await read(identifier);
			if (!issue) return null;
			const hasMarker = hasDeliveryMarker(issue.description, marker)
				|| issue.comments.some(body => hasDeliveryMarker(body, marker));
			return { identifier: issue.identifier, state: issue.state, hasMarker };
		},
		async updateIssue(identifier, change) {
			const issue = await read(identifier);
			if (!issue) throw new Error(`${identifier} is not readable`);
			const alreadyMarked = hasDeliveryMarker(issue.description, change.marker)
				|| issue.comments.some(body => hasDeliveryMarker(body, change.marker));
			const requestedState = change.state?.trim() || undefined;
			const stateId = requestedState !== undefined
				? issue.teamStates.find(state => state.name === requestedState)?.id
				: undefined;
			if (requestedState !== undefined && !stateId) throw new Error(`the issue team has no state named ${requestedState}`);
			const nextDescription = writeRoutingMetadata
				? upsertBugControllerMetadata(issue.description, {
					devBranch: change.branch,
					prUrl: change.prUrl,
					isFollowUp: change.isFollowUp,
					originalBranch: change.originalBranch,
					originalPrUrl: change.originalPrUrl,
				})
				: issue.description;
			const needsState = Boolean(stateId && !alreadyMarked && issue.state !== requestedState);
			const needsDescription = nextDescription !== issue.description;
			if (needsState || needsDescription) {
				const updateInput: Record<string, unknown> = {
					...(needsState ? { stateId } : {}),
					...(needsDescription ? { description: nextDescription } : {}),
				};
				const updated = await call(
					`mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`,
					{ id: issue.id, input: updateInput },
				) as { issueUpdate?: { success?: boolean } };
				if (!updated.issueUpdate?.success) throw new Error(`Linear issueUpdate did not succeed for ${identifier}`);
			}
			// Append delivery marker as an idempotent comment while keeping human description intact above metadata lines.
			const alreadyCommented = issue.comments.some(body => hasDeliveryMarker(body, change.marker));
			if (!alreadyCommented) {
				const prSuffix = change.prUrl ? ` · PR: ${change.prUrl}` : "";
				const commentReason = requestedState && !alreadyMarked
					? `moved to **${requestedState}**`
					: change.isFollowUp
						? "follow-up PR recorded"
						: "delivery recorded; state unchanged";
				const commentRes = await call(
					`mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`,
					{ input: { issueId: issue.id, body: `Delivered via \`${change.marker}\` (${commentReason}${prSuffix}).` } },
				) as { commentCreate?: { success?: boolean } };
				if (!commentRes.commentCreate?.success) throw new Error(`Linear commentCreate did not succeed for ${identifier}`);
			}
		},
		async reconcileMetadata(identifier, input) {
			if (!writeRoutingMetadata) return;
			const issue = await read(identifier);
			if (!issue) throw new Error(`${identifier} is not readable`);
			const nextDescription = upsertBugControllerMetadata(issue.description, {
				devBranch: input.branch,
				prUrl: input.prUrl,
			});
			if (nextDescription !== issue.description) {
				const updated = await call(
					`mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`,
					{ id: issue.id, input: { description: nextDescription } },
				) as { issueUpdate?: { success?: boolean } };
				if (!updated.issueUpdate?.success) throw new Error(`Linear issueUpdate did not succeed for ${identifier}`);
			}
		},
		async fetchTeams() {
			const [firstTeams, firstStates] = await Promise.all([
				call(`query { viewer { id } teams(first: 100) { nodes { id key name } pageInfo { hasNextPage endCursor } } }`) as Promise<{
					viewer?: { id?: string };
					teams?: { nodes?: Array<{ id: string; key: string; name: string }>; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } };
				}>,
				call(`query { workflowStates(first: 250) { nodes { id name type team { id } } pageInfo { hasNextPage endCursor } } }`) as Promise<{
					workflowStates?: {
						nodes?: Array<{ id: string; name: string; type: string; team?: { id?: string } | null }>;
						pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
					};
				}>,
			]);
			const allTeams = [...(firstTeams.teams?.nodes ?? [])];
			let teamsHasNext = Boolean(firstTeams.teams?.pageInfo?.hasNextPage);
			let teamsCursor = firstTeams.teams?.pageInfo?.endCursor ?? null;
			for (let page = 0; page < 15 && teamsHasNext && teamsCursor; page += 1) {
				const nextTeams = await call(
					`query($after: String!) { teams(first: 100, after: $after) { nodes { id key name } pageInfo { hasNextPage endCursor } } }`,
					{ after: teamsCursor },
				) as {
					teams?: { nodes?: Array<{ id: string; key: string; name: string }>; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } };
				};
				allTeams.push(...(nextTeams.teams?.nodes ?? []));
				teamsHasNext = Boolean(nextTeams.teams?.pageInfo?.hasNextPage);
				teamsCursor = nextTeams.teams?.pageInfo?.endCursor ?? null;
			}
			if (teamsHasNext) throw new Error("Linear workspace exceeded 1600 teams pagination cap.");

			const allStates = [...(firstStates.workflowStates?.nodes ?? [])];
			let hasNext = Boolean(firstStates.workflowStates?.pageInfo?.hasNextPage);
			let cursor = firstStates.workflowStates?.pageInfo?.endCursor ?? null;
			for (let page = 0; page < 20 && hasNext && cursor; page += 1) {
				const nextPage = await call(
					`query($after: String!) { workflowStates(first: 250, after: $after) { nodes { id name type team { id } } pageInfo { hasNextPage endCursor } } }`,
					{ after: cursor },
				) as {
					workflowStates?: {
						nodes?: Array<{ id: string; name: string; type: string; team?: { id?: string } | null }>;
						pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
					};
				};
				allStates.push(...(nextPage.workflowStates?.nodes ?? []));
				hasNext = Boolean(nextPage.workflowStates?.pageInfo?.hasNextPage);
				cursor = nextPage.workflowStates?.pageInfo?.endCursor ?? null;
			}
			if (hasNext) throw new Error("Linear workspace exceeded 5250 workflowStates pagination cap.");
			const statesByTeam = new Map<string, Array<{ id: string; name: string; type: string }>>();
			for (const s of allStates) {
				const teamId = s.team?.id;
				if (!teamId) continue;
				const list = statesByTeam.get(teamId) ?? [];
				list.push({ id: String(s.id), name: String(s.name), type: String(s.type) });
				statesByTeam.set(teamId, list);
			}
			return {
				viewerId: String(firstTeams.viewer?.id ?? ""),
				teams: allTeams.map(t => ({
					id: String(t.id),
					key: String(t.key),
					name: String(t.name),
					states: statesByTeam.get(String(t.id)) ?? [],
				})),
			};
		},
		async fetchTeamMetadata(teamId) {
			const data = await call(
				`query($id: String!) {
					viewer { id name }
					team(id: $id) {
						id key name
						states(first: 50) { nodes { id name type } pageInfo { hasNextPage endCursor } }
						labels(first: 100) { nodes { id name } pageInfo { hasNextPage endCursor } }
						projects(first: 50, filter: { state: { nin: ["completed", "canceled"] } }) {
							nodes { id name projectMilestones(first: 20) { nodes { id name } } }
							pageInfo { hasNextPage endCursor }
						}
						activeCycle { id number name }
					}
				}`,
				{ id: teamId },
			);
			const typed = data as {
				viewer?: { id?: string; name?: string };
				team?: {
					id: string; key: string; name: string;
					states?: { nodes?: Array<{ id: string; name: string; type: string }>; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } };
					labels?: { nodes?: Array<{ id: string; name: string }>; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } };
					projects?: {
						nodes?: Array<{ id: string; name: string; projectMilestones?: { nodes?: Array<{ id: string; name: string }> } }>;
						pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
					};
					activeCycle?: { id: string; number: number; name?: string | null } | null;
				} | null;
			};
			const t = typed.team;
			if (!t) throw new Error(`Linear team ${teamId} not found.`);

			const labels = [...(t.labels?.nodes ?? [])];
			let labelsNext = Boolean(t.labels?.pageInfo?.hasNextPage);
			let labelsCursor = t.labels?.pageInfo?.endCursor ?? null;
			for (let p = 0; p < 5 && labelsNext && labelsCursor; p += 1) {
				const res = await call(
					`query($id: String!, $after: String!) { team(id: $id) { labels(first: 100, after: $after) { nodes { id name } pageInfo { hasNextPage endCursor } } } }`,
					{ id: teamId, after: labelsCursor },
				) as { team?: { labels?: { nodes?: Array<{ id: string; name: string }>; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } } } | null };
				labels.push(...(res.team?.labels?.nodes ?? []));
				labelsNext = Boolean(res.team?.labels?.pageInfo?.hasNextPage);
				labelsCursor = res.team?.labels?.pageInfo?.endCursor ?? null;
			}

			const projects = [...(t.projects?.nodes ?? [])];
			let projNext = Boolean(t.projects?.pageInfo?.hasNextPage);
			let projCursor = t.projects?.pageInfo?.endCursor ?? null;
			for (let p = 0; p < 5 && projNext && projCursor; p += 1) {
				const res = await call(
					`query($id: String!, $after: String!) { team(id: $id) { projects(first: 50, after: $after, filter: { state: { nin: ["completed", "canceled"] } }) { nodes { id name projectMilestones(first: 20) { nodes { id name } } } pageInfo { hasNextPage endCursor } } } }`,
					{ id: teamId, after: projCursor },
				) as {
					team?: {
						projects?: {
							nodes?: Array<{ id: string; name: string; projectMilestones?: { nodes?: Array<{ id: string; name: string }> } }>;
							pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
						};
					} | null;
				};
				projects.push(...(res.team?.projects?.nodes ?? []));
				projNext = Boolean(res.team?.projects?.pageInfo?.hasNextPage);
				projCursor = res.team?.projects?.pageInfo?.endCursor ?? null;
			}

			return {
				viewerId: String(typed.viewer?.id ?? ""),
				viewerName: String(typed.viewer?.name ?? ""),
				team: {
					id: String(t.id),
					key: String(t.key),
					name: String(t.name),
					states: (t.states?.nodes ?? []).map(s => ({ id: String(s.id), name: String(s.name), type: String(s.type) })),
				},
				labels: labels.map(l => ({ id: String(l.id), name: String(l.name) })),
				projects: projects.map(p => ({
					id: String(p.id),
					name: String(p.name),
					milestones: (p.projectMilestones?.nodes ?? []).map(m => ({ id: String(m.id), name: String(m.name) })),
				})),
				activeCycle: t.activeCycle ? { id: String(t.activeCycle.id), number: Number(t.activeCycle.number), name: t.activeCycle.name ?? null } : null,
			};
		},
		async findByOriginMarker(teamId, originMarker) {
			const data = await call(
				`query($teamId: ID!, $marker: String!) {
					issues(includeArchived: true, filter: { team: { id: { eq: $teamId } }, description: { contains: $marker } }, first: 5) {
						nodes { id identifier url }
					}
				}`,
				{ teamId, marker: originMarker },
			);
			const typed = data as { issues?: { nodes?: Array<{ id: string; identifier: string; url: string }> } };
			return (typed.issues?.nodes ?? []).map(n => ({
				id: String(n.id),
				identifier: String(n.identifier),
				url: String(n.url),
			}));
		},
		async createIssue(input) {
			const data = await call(
				`mutation($input: IssueCreateInput!) {
					issueCreate(input: $input) { success issue { id identifier url } }
				}`,
				{ input },
			);
			const typed = data as { issueCreate?: { success?: boolean; issue?: { id: string; identifier: string; url: string } | null } };
			if (!typed.issueCreate?.success || !typed.issueCreate.issue) {
				throw new Error("Linear issueCreate failed.");
			}
			return {
				id: String(typed.issueCreate.issue.id),
				identifier: String(typed.issueCreate.issue.identifier),
				url: String(typed.issueCreate.issue.url),
			};
		},
	};
}
