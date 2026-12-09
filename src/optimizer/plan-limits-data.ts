/**
 * Dated per-model monthly dollar limits for subscription plans.
 *
 * This file is the seed: users can override or extend it with
 * `<IDU_HOME>/plan-limits.json` (same shape, see loadPlanLimits in
 * plan-economics.ts). Keeping the seed here, next to its date, makes it
 * obvious when the numbers need refreshing.
 */

export interface PlanLimit {
	/** Where the limit numbers come from (informational, shown to the user). */
	source: string;
	/** What the plan costs per month, for context in reports. */
	monthlyFeeUsd: number;
	/** Model id (without the provider prefix) -> monthly dollar allowance. */
	limitsUsd: Record<string, number>;
}

export interface PlanLimits {
	/** Date the seed limits were last verified, ISO `YYYY-MM-DD`. */
	asOf: string;
	plans: Record<string, PlanLimit>;
}

/**
 * Seed values from https://opencode.ai/console/go, verified 2026-12-09.
 * The OpenCode Go plan bills a dollar allowance at list price with these
 * per-model monthly caps.
 */
export const DEFAULT_PLAN_LIMITS: PlanLimits = {
	asOf: "2026-12-09",
	plans: {
		"opencode-go": {
			source: "https://opencode.ai/console/go",
			monthlyFeeUsd: 10,
			limitsUsd: {
				"deepseek-v4.1-flash": 100,
				"mimo-v2.6-flash": 60,
				"glm-5.3-flash": 60,
				"qwen3.8-flash": 30,
				"minimax-m3.1-flash": 20,
				"mimo-v2.6-pro": 15,
				"kimi-k3.1-pro": 60,
			},
		},
	},
};
