# idupi-delivery-676 — deliver finished artifacts to IDUPI Entregas (#676)

Objective: an opt-in `idupi` delivery destination that sends gated artifacts to the owner's phone, plus a manual `idu-pi deliver`.
Branch: `feat/idupi-delivery-676`. Delivery: single PR closing #676. Test runner: `node scripts/run-tests-isolated.mjs`.

## Specs

- S1: "Agregar un destino de entrega `idupi`, opt-in por proyecto o por fleet, que llame a `POST /api/v1/deliveries` con la ruta absoluta del artefacto final y un nombre legible."
- S2: "Leer la configuración desde la config de idu-pi: URL base, ruta del archivo de token y si está activo. Nunca escribir el token en logs ni en artefactos."
- S3: "Disparar la entrega solo cuando el artefacto pasa sus gates (por ejemplo `delivered`, `deliveryCompliant === true`, auditoría aprobada). No entregar borradores."
- S4: "Si IDUPI no responde, dejar la entrega como pendiente con un aviso claro, sin bloquear el resultado del flujo."
- S5: "Agregar un comando manual, por ejemplo `idu-pi deliver <ruta> --to idupi`, para reenviar un artefacto."
- S6: "Documentar el flujo en los skills que producen artefactos (video-production, web-craft, remotion-engine, conversational-explainer) como paso final opcional."
- AC: "Tests de la llamada HTTP con un servidor falso: éxito, 401, servidor caído y archivo inexistente." "Los logs no incluyen el token ni rutas privadas, solo resultado e id de entrega."

Assumptions: config in `~/.idu/config.json` under `delivery.idupi` `{enabled, baseUrl, tokenFile}`; project override `<project>/.idu/delivery.json` `{ "idupi": { "enabled": bool } }` (opt-in per project). Token: `IDUPI_TOKEN` env, else `tokenFile` (idupi-push uses `<IDUPI>/.idupi-token`). Port: `IDUPI_PORT`, else 8788. Auto-delivery wired into `idu-pi video render` after a full render whose style, audit, audio and motion gates all ran and passed; web has no packaged-artifact step, so it delivers manually.

## Tasks

| ID | Specs | Route | Status | Evidence |
| --- | --- | --- | --- | --- |
| T1 | S1, S2, S4, AC | inline | done | src/delivery.ts; fake HTTP server tests (success, 401, down + retry, missing file, opt-in) |
| T2 | S3, S5 | inline | done | isDeliverableRender + render wiring; idu-pi deliver, --pending, --retry; CLI test |
| T3 | S6 | inline | done | 4 skills + README |

## Log

- L1 (2026-12-08): issue #676 body (GitHub) is the verbatim request.
- L2 (2026-12-08, user): "si vamos y cerramos cada pr" / "si" to labeling and merging each PR.
- L3: suite 553 pass / 0 fail; gates pass. No real POST to the owner's phone was made (would publish to their device).
- L4: independent audit (audit-5) verdict FAIL: server replies (400 body, 201 name/id/kind) could reflect the token or private dir; queue write and odd bodies could throw; 30s wait; duplicate queue entries and double POSTs; corrupt lines dropped; null line crash; 401 dropped the entry. All fixed with regression tests (10/10); timeout 10s.
