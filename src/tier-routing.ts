import { dirname, resolve } from "node:path";
import { detectDataFloor, higherTier, isBelowTier, isDataTier, tierModelRefusal } from "./data-tiers.js";
import { listDeclaredTiers, projectFleet, readDeclaredTier, resolveDelegationSlot, resolveEffectiveFleet, type EffectiveFleetResolution } from "./fleets.js";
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
export function routeFleetByTier(request: RoutingRequest): TierRouting {
	const routing = chooseFleet(request);
	// The slots of a damaged file are the default ones, which the user never chose.
	if (routing.effective.config.damaged) throw new Error(routing.effective.config.damaged);
	return routing;
}

interface RoutingRequest {
	task: string;
	profileName: string;
	fleet?: string;
	workingDir?: string;
	contextFiles?: string[];
	/** Tier of the session being resumed, forked or extended; only read when some fleet is tiered. */
	sessionTier?: () => DataTier | undefined;
	/** The run lives in the isolated lab and sees only a public repo, or a copy of the user's project. */
	isolated?: "public" | "project";
}

function chooseFleet(request: RoutingRequest): TierRouting {
	const effective = resolveEffectiveFleet({ fleet: request.fleet, workingDir: request.workingDir });
	const fleets = listDeclaredTiers();
	const declared = [{ path: effective.filePath, ...readDeclaredTier(effective.filePath) }, ...fleets];
	const damaged = declared.find((f) => f.damaged);
	if (damaged) {
		throw new Error(`El archivo de flota ${damaged.path} está dañado y declara un nivel de datos. Repáralo o restaura su copia .bak antes de delegar.`);
	}
	const tiered = declared.filter((f) => f.tier !== undefined);
	if (tiered.length === 0 && !request.isolated) return { effective };
	const invalid = tiered.find((f) => !isDataTier(f.tier));
	if (invalid) {
		throw new Error(`Nivel de datos inválido "${invalid.tier}" en ${invalid.path}. Corrígelo con: idu-pi fleet tier <flota> <critico|normal|libre>`);
	}
	if (request.isolated) {
		const ownProject = request.isolated === "project";
		const critical = !ownProject ? undefined : declared[0].tier === "critico" ? effective.fleetName : criticalPin(request.workingDir || process.cwd());
		if (critical) {
			throw new Error(`La flota "${critical}" es de nivel "critico" y lo que protege no entra al laboratorio: el atacante no puede ver este proyecto.`);
		}
		const libre = effective.source === "explicit" ? undefined : fleets.find((f) => f.tier === "libre");
		return {
			effective: libre ? resolveEffectiveFleet({ fleet: libre.name }) : effective,
			tier: ownProject ? "normal" : "libre",
			reason: ownProject
				? "ataca una copia de tu proyecto en contenedores aislados"
				: "solo ve un repositorio público, en contenedores aislados",
		};
	}
	const ownTier = declared[0].tier as DataTier | undefined;

	const floor = detectDataFloor({ ...request, sessionTier: request.sessionTier?.() });
	const slotRefusal = (resolution: EffectiveFleetResolution, tier: DataTier): string | null => {
		const slot = resolveDelegationSlot(resolution.config.profiles, request.profileName);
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
				`La flota "${effective.fleetName}" es de nivel "libre" y solo puede usarse en el laboratorio de contenedores aislados, con un repositorio público (repo). ` +
					`Esta tarea ${floor.reason}: necesita "${floor.tier}". Quita el parámetro fleet y idu-pi elige el nivel.`,
			);
		}
		throw new Error(
			`Esta tarea necesita el nivel "${floor.tier}" (${floor.reason}) y la flota "${effective.fleetName}" no lo cumple` +
				`${ownTier ? ` (nivel "${ownTier}")` : `: ${slotRefusal(effective, floor.tier)}`}. Quita el parámetro fleet y idu-pi elige el nivel.`,
		);
	}

	const candidates = fleets.flatMap((f) => (isDataTier(f.tier) && !isBelowTier(f.tier, floor.tier) ? [{ name: f.name, tier: f.tier }] : []));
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

/** The `critico` fleet this folder or any folder above it is pinned to. */
function criticalPin(workingDir: string): string | undefined {
	for (let dir = resolve(workingDir); ; dir = dirname(dir)) {
		const pinned = projectFleet(dir);
		if (pinned) {
			const { tier, damaged } = readDeclaredTier(pinned.filePath);
			if (tier === "critico" || damaged) return pinned.fleetName;
		}
		if (dirname(dir) === dir) return undefined;
	}
}

function refused(refusal: string, fleet: string, slot: string): Error {
	return new Error(`Delegación bloqueada: ${refusal} (flota "${fleet}", agente "${slot}"). Cámbialo con: idu-pi fleet set-agent ${slot} --fleet ${fleet} --model <modelo>`);
}
