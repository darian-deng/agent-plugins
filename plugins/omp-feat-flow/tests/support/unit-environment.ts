// Local tests must opt into host identities explicitly and use injected runners.
// Never let a developer's live Orca/cmux session become a fixture's owner.
for (const key of Object.keys(process.env)) {
	if (key.startsWith("ORCA_") || key.startsWith("CMUX_")) delete process.env[key];
}
delete process.env.OMP_FEAT_FLOW_WORKSPACE_HOST;
delete process.env.OMP_FEAT_FLOW_CMUX;
export {};
