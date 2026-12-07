# Accepted context receipt — issue 737

Seguim approved the problem/solution diagrams and textual wireframe with “Ok, pode seguir”, as relayed in the issue session's implementation brief. This records that approval; it does not introduce approval for installing or activating a runtime.

## Session detail

Place the accepted-context panel below the session header, above its tabs. It presents only metadata from a supported AI Memory receipt source:

```text
Contexto aceito

Origem A → Handoff H → Sessão destino B
Contexto aceito · Continuação em nova sessão · [horário]
Evidência: AI Memory

O recibo confirma o aceite do contexto; não comprova a conclusão
 do trabalho nem a migração de uma conversa nativa.
```

The new-session label requires a recorded source session different from the destination. An absent source is shown as “Sem sessão de origem registrada”; a same-session receipt carries no new-session label. Session identifiers are text, not links to inferred native conversations. No handoff body, prompts or transcript appears.

## Reading states

- Loading: “Consultando os recibos de contexto…” in a status region.
- Unsupported source: omit the panel, preserving the existing session screen.
- Failed read: “Não foi possível consultar os recibos de contexto.” Never display upstream error text or a retained receipt as a fresh result.
- Complete empty history: “Nenhum recibo de aceite registrado para esta sessão.”
- Partial history: “Histórico parcial. Pode haver outros contextos aceitos nesta sessão.” Do not describe an empty partial page as no acceptance.
- Available receipts: the metadata rows above, with exact recorded timestamps and wrapping identifiers.

The adapter must provide a verified scope; the UI does not derive one from a directory basename. Remote-session views do not query local memory under the same identifier.

Receipt reads run on initial load, explicit refresh, or a core restart; ordinary session activity does not poll the ledger. Concurrent refreshes share the in-flight read. Disposal prevents a late response from changing the detached screen. The available history does not reconstruct legacy accepts.

## Verification

`packages/nucleo/test/api/ui-session-memory.test.ts` uses the repository's minimal DOM and synthetic metadata only. Its renderer checks cover populated, empty, partial, unsupported, failed and loading states, text-only rendering, and the distinction between context acceptance and work completion. This test is not visual browser QA or evidence of a real acceptance.
