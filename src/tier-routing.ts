import { detectDataFloor, higherTier, isBelowTier, isDataTier, tierModelRefusal } from "./data-tiers.js";
import { listFleets, resolveAgentProfile, resolveEffectiveFleet, type EffectiveFleetResolution } from "./fleets.js";
import type { DataTier } from "./types.js";

export interface TierRouting {
	effective: EffectiveFleetResolution;
	/** Tier the run executes under; undefined when no fleet declares one. */
	tier?: DataTier;
	/** Why the run needs that tier, and the move when idu-pi changed the fleet. */
	reason?: string;
}

/**
 * Picks the fleet for a delegation and enforces its data tier.
 *
 * Opt-in: with no tiered fleet on the machine this is `resolveEffectiveFleet`.
 * Otherwise a fleet the caller did not name is raised to the floor on its own,
 * and one the caller named below the floor is refused, never swapped silently.
 */
export function routeFleetByTier(request: {
	task: string;
	profileName: string;
	fleet?: string;
	workingDir?: string;
	contextFiles?: string[];
	sessionTier?: DataTier;
}): TierRouting {
	const effective = resolveEffectiveFleet({ fleet: request.fleet, workingDir: request.workingDir });
	const fleets = listFleets();
	const ownTier = effective.config.tier;
	const declared = [ownTier, ...fleets.map((f) => f.tier)].filter((tier) => tier !== undefined);
	if (declared.length === 0) return { effective };
	const invalid = declared.find((tier) => !isDataTier(tier));
	if (invalid !== undefined) {
		throw new Error(`Nivel de datos inválido "${invalid}" en una flota. Corrígelo con: idu-pi fleet tier <flota> <critico|normal|libre>`);
	}

	const floor = detectDataFloor(request);
	const slotRefusal = (resolution: EffectiveFleetResolution, tier: DataTier): string | null => {
		const slot = resolveAgentProfile(resolution.config.profiles, request.profileName);
		return slot ? tierModelRefusal(slot.profile, tier) : null;
	};
	const belowFloor = ownTier ? isBelowTier(ownTier, floor.tier) : slotRefusal(effective, floor.tier) !== null;

	if (!belowFloor) {
		const tier = higherTier(ownTier, floor.tier);
		const refusal = slotRefusal(effective, tier);
		if (refusal) throw refused(refusal, effective.fleetName, request.profileName);
		return { effective, tier, reason: floor.reason };
	}

	if (effective.source === "explicit") {
		if (ownTier === "libre") {
			throw new Error(
				`La flota "${effective.fleetName}" es de nivel "libre" y solo puede usarse dentro de un contenedor aislado, que idu-pi todavía no tiene. ` +
					`Esta tarea ${floor.reason}: necesita "${floor.tier}". Quita el parámetro fleet y idu-pi elige el nivel.`,
			);
		}
		throw new Error(
			`Esta tarea necesita el nivel "${floor.tier}" (${floor.reason}) y la flota "${effective.fleetName}" no lo cumple` +
				`${ownTier ? ` (nivel "${ownTier}")` : `: ${slotRefusal(effective, floor.tier)}`}. Quita el parámetro fleet y idu-pi elige el nivel.`,
		);
	}

	const candidates = fleets.filter((f) => f.tier && !isBelowTier(f.tier, floor.tier));
	const target =
		candidates.find((f) => f.name === floor.tier) ??
		candidates.find((f) => f.tier === floor.tier) ??
		candidates[0];
	if (!target) {
		throw new Error(
			`Esta tarea necesita el nivel "${floor.tier}" (${floor.reason}) y ninguna flota lo tiene. ` +
				`Créala con: idu-pi fleet create ${floor.tier} --tier ${floor.tier}`,
		);
	}
	const raised = resolveEffectiveFleet({ fleet: target.name });
	const tier = higherTier(target.tier, floor.tier);
	const refusal = slotRefusal(raised, tier);
	if (refusal) throw refused(refusal, raised.fleetName, request.profileName);
	return { effective: raised, tier, reason: `${floor.reason}; flota "${effective.fleetName}" → "${raised.fleetName}"` };
}

function refused(refusal: string, fleet: string, slot: string): Error {
	return new Error(`Delegación bloqueada: ${refusal} (flota "${fleet}", agente "${slot}"). Cámbialo con: idu-pi fleet set-agent ${slot} --fleet ${fleet} --model <modelo>`);
}
