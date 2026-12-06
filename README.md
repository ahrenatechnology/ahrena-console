# Ahrena Console

Console para ver e controlar as sessões e os agentes do Claude Code, de dentro do Claude Desktop.

**Versão 0.0.1, em construção.** O núcleo local e o painel da sessão já funcionam; o app de bandeja vem em seguida.

## Premissas

- **MCP first.** Tudo que o console sabe e faz passa por um servidor MCP. O Claude consulta e age por ele na conversa.
- **Dentro do Claude Desktop.** A interface principal abre no próprio app: artefato, painel ou UI inline. Nada de depender de terminal ou TUI.
- **Standalone é opcional.** Pode existir uma interface web separada, mas ela não é o centro.
- **Projeto novo.** Podium e Claude Code Agent Monitor são referências de ideias, não base de código.
- **Interface e marca.** Visual na linha do Claude Code Agent Monitor, com a marca da Ahrena (a mesma do The Forward Deployed Engineer). Detalhes em [docs/design.md](docs/design.md).

## Painel lateral

O painel da sessão (`/console`) está em [plugins/ahrena-console](plugins/ahrena-console/), sobre a API local do núcleo ([packages/nucleo](packages/nucleo/#api-local)).

### 1. Instalar o plugin

No Claude Code:

```
/plugin marketplace add ahrenatechnology/ahrena-console
```

```
/plugin install ahrena-console@ahrena-console
```

Depois, `/reload-plugins` e `/console` abre o painel.

### 2. Subir o núcleo

O painel lê a API local do núcleo em `127.0.0.1:4720`. Precisa do Node 24 ou mais novo e não tem dependências para instalar:

```bash
git clone https://github.com/ahrenatechnology/ahrena-console.git
```

```bash
cd ahrena-console/packages/nucleo && npm run api
```

Ele importa o histórico de `~/.claude/projects`, recebe os hooks do plugin e responde ao painel; o banco fica em `~/.ahrena-console/nucleo.sqlite`. Para ver o painel com dados de exemplo, sem tocar em nada real: `npm run api -- --demo --scenario p1`.

Outras opções (porta, sem GitHub, sem histórico) e o que cada tela mostra: [plugins/ahrena-console/README.md](plugins/ahrena-console/README.md).

## Em aberto

- Onde roda: só local, só nuvem, ou híbrido (agente local em cada máquina mais um hub para time e clientes).
- Escopo da 0.0.1: uso interno da Ahrena ou já com clientes.
- Se os agentes headless de produção entram na 0.0.1.

## Proposta

[docs/proposta-0.0.1.md](docs/proposta-0.0.1.md): arquitetura da 0.0.1 (local-first, núcleo único, superfícies no Claude Desktop) e o recorte de features.

## Backlog

[docs/backlog-0.0.1.md](docs/backlog-0.0.1.md): a 0.0.1 na linha do Claude Code Agent Monitor, local primeiro (M1) e AWS serverless em seguida (M2).

## Validações

[docs/validacoes-0.0.1.md](docs/validacoes-0.0.1.md): o que funcionou nos testes de painel, artefato, UI inline e ferramentas internas do Desktop. O código dos testes está em [spikes/](spikes/).

## Benchmark

O estudo das referências fica num repositório interno da Ahrena. Os documentos daqui o citam como "benchmark interno".

## Licença

[Apache-2.0](LICENSE). Copyright 2026 Ahrena.

### Hook persistence under contention (#743)

The receiver retries SQLite busy/locked operations with capped exponential jitter
(100 ms initial ceiling, 1 s cap), for 30 seconds after dequeue. A synchronous
SQLite call may exceed that budget by its `busy_timeout`. Persistence of complete
bodies is FIFO; retries do not replay already successful ingestion operations.
HTTP 202 means ingestion persisted successfully, not that callbacks completed.

Admission reserves at most 32 slots and 32 MiB of raw body capacity, including
incomplete readers (5 second read deadline) and callbacks still running. Each
callback is invoked once after an appended event, in append order. Callback
completion order is independent: a stalled callback occupies its slot but does
not block persistence in other slots. Exhausted admission returns 503 with
`Retry-After: 1`; callbacks are not abandoned by a timeout race.

These reservations are volatile. Process exit can lose pending unpersisted hooks;
there is no disk spool or durable acknowledgement before persistence. Terminal
failures after append may leave projections incomplete. External resend deduplication
requires a delivery ID, or the existing tool-use identity for tool events.
The synthetic lock regression establishes retry behavior, not the historical cause
of the reported lock; no real session database was inspected for #743.
