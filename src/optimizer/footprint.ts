/**
 * Empirical per-profile memory signal for `idu-pi optimize`.
 *
 * Reads the rolling RSS averages the runner records in
 * `<iduHome>/ecosystem/profile-footprints.json` and attaches them to the
 * proposal's current profiles. Missing or partial data degrades to `null`
 * and never blocks optimization.
 */

import {
	loadProfileFootprints,
	type ProfileFootprintEntry,
} from "../ecosystem/admission.js";
import type { OptimizeProposal } from "./types.js";

export interface ProfileFootprintSignal {
	avgRssMb: number | null;
	peakRssMb: number | null;
	samples: number;
}

export type ProfileFootprintSignalMap = Record<string, ProfileFootprintSignal>;

const BYTES_PER_MIB = 1024 ** 2;

function toMb(bytes: number | null | undefined): number | null {
	if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return null;
	return Math.round((bytes / BYTES_PER_MIB) * 10) / 10;
}

function signalFromEntry(entry: ProfileFootprintEntry | undefined): ProfileFootprintSignal {
	return {
		avgRssMb: toMb(entry?.avgRssBytes),
		peakRssMb: toMb(entry?.peakRssBytes),
		samples: typeof entry?.samples === "number" && entry.samples > 0 ? entry.samples : 0,
	};
}

/** Loads the measured memory signal keyed by profile name. Never throws. */
export function loadOptimizerFootprintSignal(options: { iduHome?: string } = {}): ProfileFootprintSignalMap {
	try {
		const footprints = loadProfileFootprints({ iduHome: options.iduHome });
		const signal: ProfileFootprintSignalMap = {};
		for (const [profile, entry] of Object.entries(footprints)) {
			signal[profile] = signalFromEntry(entry);
		}
		return signal;
	} catch {
		return {};
	}
}

/**
 * Attaches the measured `avgRssMb` / `peakRssMb` to each current profile in the
 * proposal. Profiles with no measurement stay `null`.
 */
export function attachFootprintsToProposal(
	proposal: OptimizeProposal,
	signal: ProfileFootprintSignalMap,
): OptimizeProposal {
	for (const role of proposal.roles) {
		for (const current of role.currentProfiles) {
			const measured = signal[current.profileName] ?? {
				avgRssMb: null,
				peakRssMb: null,
				samples: 0,
			};
			current.avgRssMb = measured.avgRssMb;
			current.peakRssMb = measured.peakRssMb;
		}
	}
	return proposal;
}
