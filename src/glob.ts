/**
 * Matches a path against a glob: `*` and `?` stay inside a folder, `**` crosses
 * folders, and a leading or middle `**` + `/` may also match nothing.
 *
 * The pattern can come from a project, so it walks the path once and keeps the
 * set of places it may be in. A regular expression would try every combination.
 */
export function matchGlob(path: string, glob: string): boolean {
	type Step = "any" | "star" | "globstar" | "folders" | "inFolders" | { char: string };
	const steps: Step[] = [];
	for (let i = 0; i < glob.length; i++) {
		if (glob[i] === "?") steps.push("any");
		else if (glob[i] !== "*") steps.push({ char: glob[i] });
		else if (glob[i + 1] !== "*") steps.push("star");
		else if (glob[i + 2] === "/") {
			steps.push("folders", "inFolders");
			i += 2;
		} else {
			steps.push("globstar");
			i += 1;
		}
	}
	let places = new Set<number>();
	const enter = (at: number, into: Set<number>): void => {
		while (!into.has(at)) {
			into.add(at);
			const step = steps[at];
			if (step === "folders") into.add(at + 1);
			if (step === "star" || step === "globstar") at += 1;
			else if (step === "folders") at += 2;
			else return;
		}
	};
	enter(0, places);
	for (let i = 0; i < path.length && places.size > 0; i++) {
		const char = path[i];
		const next = new Set<number>();
		for (const at of places) {
			const step = steps[at];
			if (step === undefined || step === "folders") continue;
			if (step === "any") {
				if (char !== "/") enter(at + 1, next);
			} else if (step === "star") {
				if (char !== "/") enter(at, next);
			} else if (step === "globstar") enter(at, next);
			else if (step === "inFolders") {
				next.add(at);
				if (char === "/") enter(at + 1, next);
			} else if (step.char === char) enter(at + 1, next);
		}
		places = next;
	}
	return places.has(steps.length);
}
