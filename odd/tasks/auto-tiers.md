# Automatic data tiers (critico / normal / libre)

Objective: the orchestrator picks a fleet tier by itself, per task; code sets the floor and refuses models that may not see the data. Stage 1 of 3 (2: containers, 3: red-team agent).
Branch: `feat/auto-tiers`. Delivery: ask-on-risk. Tests: `node scripts/run-tests-isolated.mjs` after `npx tsc -p tsconfig.json`.

## Specs

- S1 Three tiers: `critico` ("Solo de pago"), `normal` ("de pago, más gratis que no entrenan con tus datos"), `libre` ("Cualquier gratis, aunque capture datos"). A fleet declares its tier.
- S2 Automatic, no questions: "la idea es que sea automatico es como cuando una ia tiene el auto esfuerzo por que si no me llenara de burocracia puede subir o bajar sola". Without an explicit fleet, idu-pi moves the run to the tier the task needs and reports which one and why.
- S3 Floor: a task about keys, login, payments, customer data or security is `critico`; the user's project or PC is `normal`; `libre` only for a public repo inside a container ("es obvio que no puede llegar a libre si ya es un proyecto o compromete los datos del usuario"). Containers are stage 2, so until then `libre` is always refused at dispatch.
- S4 Block in code: `critico` refuses a free model "aunque alguien lo configure ahí por error", when the slot is saved and when it is dispatched. An explicit fleet below the floor is refused.
- S5 A resumed or forked session never drops below the tier it already had.
- S6 Opt-in (assumption): with no tiered fleet configured, delegation behaves exactly as before.
- S7 The protocol skill, README and help tell the orchestrator when to use each tier.
- S8 No time or memory limits: "límites de memoria y tiempo. puede ser contraproducente un modelo puede parar 60 minutos en una tarea". Applies to stage 2; stage 1 adds none.

## Tasks

- T1 S1,S3,S4 `src/data-tiers.ts`: model data policy, floor detection, fleet selection, with tests. Route: inline. Status: done, commits a2ac51f + 88073b2 + 7e352e7.
- T2 S2,S4,S5,S6 `delegate()` gate, run/session record, set-agent guard, with tests. Route: inline. Status: done, commits a2ac51f + 88073b2 + 7e352e7.
- T3 S1,S7 `fleet tier` command, `fleet create --tier`, help, README, protocol skill. Route: inline. Status: done, commits a2ac51f + 88073b2 + 7e352e7.
- T4 Independent verification (Risk: item 2, guard deciding which model sees user data; item 3, shared delegate). Route: idu_delegate, non-Claude slot. Status: done. Second run found two blockers, fixed in 7e352e7; recheck: all fixed.
- T5 Create the user's real `critico` and `libre` fleets and mark `default` as `normal`. Status: done.

## Log

- L1 (2026-12-10) User: "ahi dentra algo que me falta poder trabajar con perfiles ejemplo tener distintos perfiles de trabajo y segun el tipo de trabajo la ia puede ir modulando cual usar, segun si hara un trabajo critico, no critico , uno que da lo mismo si son free y capturan datos por que ejemplo lo usara para escanear el computador, si de seguridad o critico usara el perfil 100% pago algo asi o eso e smuy complicado"
- L2 (2026-12-10) User: "me gusta el diseño, pero la idea es que sea automatico [...] pero es obvio que no puede llegar a libre si ya es un proyecto o compromete los datos del usuario. pero ejemplo dice descargare x proyecto, toma a un modelo del perfil libre lo abre en un contenedor de doquer con el git descargado lo hace correr y espera el resultado. [...] tengamos un hacker de agente que lo envie a romper el proyecto pero eso no sera un libre. [...] luego el orquetador deja limpio doker"
- L3 (2026-12-10) User: "lo que no comparto es límites de memoria y tiempo. [...] Lo delicado es que el modelo necesita una credencial para funcionar, y un repo malicioso podría robarla si está en el mismo contenedor. Por eso el agente y el código descargado van separados. Eso lo probaría primero en chico. perfecto comienza con la 1 todo aprobado y revisa mis notas"
- L4 Scanning the PC stays in `normal`, not `libre`: file names, paths and programs are user data. Told to the user before approval.
- L5 (2026-12-10) First verifier run (audit-5) failed while copying the repo and ran no probe, so S1-S8 stayed unverified. It left six suspicions; the parent reproduced them. Real: a model with no known price counted as paid outside four gateways; a damaged file holding the only declared tier switched the gate off; common Spanish phrases missed; `optimize --apply` skipped the save-time check. Also fixed: one refused task in a parallel batch hid the run ids already launched. RED 5 of 17, then GREEN; full suite 678 pass, 0 fail, 1 skipped (88073b2).
- L6 Decision: no known price means `unverified`, whatever the gateway. This also refuses local models in `normal` and `critico` until one is needed and reviewed.
- L7 (2026-12-10) Second verifier run (audit-5): S1, S2, S3, S6, S8 met; S4, S5, S7 not met. Blockers: an active critical parent lost its tier on fork and child, because the session tree only learns of a run when it ends; `profiles-init --merge` added slots the tier forbids. Root fixes: the session tier now comes from every tree entry and run record of that session (also another folder, a crashed run, or the native id); `profiles-init` skips forbidden slots and `--force` keeps the tier; `fleet --help` says when each tier applies. The tests run the CLI with an empty PATH, because a RED run had reached a real free model with a bare "sigue" in an empty temp folder.
- L8 (2026-12-10) User: "sí, abre el PR y mergea cuando termine el auditor y esto este ok, repecto al deseñador con modelos gratis aprovado". `design-3` created on opencode/hy4-flash-free.
- L9 (2026-12-10) Recheck limited to the blockers (audit-5): session tier, profiles-init and help text FIXED, no tier hole left open.
- L10 (2026-12-10) PR #766 merged. Creating the real `critico` fleet showed paid models (kimi-k3.1-pro, glm-5.4) as `unverified`: the models.dev cache had passed its 24 h and the lookup fell back to OpenCode's September copy. The tier check now accepts an old catalog, since age changes the amount, not whether a model is paid.
