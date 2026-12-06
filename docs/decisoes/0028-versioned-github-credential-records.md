# 0028 · Registros versionados de credenciais GitHub no cofre do sistema

- **Status:** aceita; armazenamento aprovado em #780, ativação e coordenação implementadas em #781
- **Data:** 2026-12-05
- **Aprovação:** 2026-12-06, pelo dono do produto
- **Issue:** [#780](https://github.com/ahrenatechnology/ahrena-console/issues/780), parte de [#778](https://github.com/ahrenatechnology/ahrena-console/issues/778)
- **Complementa:** [0011](0011-github-device-flow-keychain.md), armazenamento exclusivo no cofre do sistema

## Contexto

A resposta OAuth pode incluir um par de acesso/renovação e suas expirações. O cofre existente guarda somente um token por login; trocar esse valor por JSON faria versões antigas enviarem o documento como bearer. App, checkout e extensão podem compartilhar a mesma credencial, apesar de seus locks de instalação serem distintos.

## Decisão

A aprovação original de #780 cobre o armazenamento. A implementação de #781 aplica os gates de coordenação descritos abaixo, dentro do escopo solicitado pelo dono do produto.

Um namespace separado, `dev.ahrena.console.github.credentials.v1`, guarda um registro por identidade canônica composta por endpoints HTTPS da API e OAuth, client id e login validado. A chave é SHA-256 dessa tupla sem tokens. O documento repete a identidade e toda leitura confere a vinculação. A validação exige campos conhecidos, limites e timestamps UTC; não deduz renovação pelo prefixo do token.

O registro contém versão, revisão, instante de atualização, origem device-flow, escopos, token de acesso e, opcionalmente, o trio completo de token de renovação e expirações. O codec usa JSON de campos permitidos e base64url com prefixo `v1.`, limitado a 16 KiB. Isso é codificação, não criptografia: a proteção continua sendo do cofre do sistema. O alfabeto restrito impede sintaxe adicional no stdin de `security -i`; o validador antigo de token permanece inalterado.

macOS e Linux substituem o par como um único valor e verificam leitura exata antes de informar sucesso. Segredos entram somente por stdin, nunca argv. Erros contêm somente códigos fixos. Read-back não é compare-and-swap e não é transação com GitHub. O adaptador de memória é apenas para fixtures. Não há tabela SQLite, histórico de tokens ou fallback em arquivo.

Em #780 os adaptadores permaneceram inativos. Em #781, GithubConnection compõe o armazenamento versionado para os cofres do sistema; o modo memory continua voltado a simuladores e testes. O cofre antigo é migrado somente após validar a conta no provider e client id padrão conhecidos; overrides mantêm compatibilidade sem receber capacidade de renovação por inferência.

## Gate para ativação em #781

Antes de ligar o caminho novo, todos os escritores participantes precisam de coordenação por usuário do SO e identidade, inclusive disconnect, autorização, migração e renovação. O leitor deve reler depois de adquirir exclusão, conferir geração antes de persistir e impedir restauração por respostas atrasadas. Single-flight em memória não basta.

A proposta de coordenação considera uma transação SQLite dedicada, sem credenciais nem tabelas de aplicação, mantida durante o await; ela ainda requer decisão e testes em processos reais macOS/Linux. Um processo vivo não pode perder exclusão por timeout de lease. O arquivo de coordenação não pode ser removido/recriado enquanto outro processo o utiliza.

Antes do POST de renovação, o cofre precisa registrar intenção durável. Resultado remoto incerto, queda de processo ou falha de persistência não autorizam replay do token potencialmente consumido. O esquema de lifecycle/intent será uma extensão validada em #781; este esquema inativo não pretende implementar esse protocolo.

Migração futura: ler v1 primeiro, nunca cair para legado quando v1 é inválido; validar a origem/conta do legado antes de vinculá-lo; escrever e verificar sucessor antes de retirar legado sob o mesmo lock. Falha deixa estado explícito, sem alegar atomicidade entre namespaces. Rollback não restaura tokens já consumidos; pode exigir nova autorização.

## Consequências

Fixtures usam somente tokens sintéticos e executores falsos. Cobrem identidade errada, payload inválido ou excessivo, alfabeto seguro, erros do executor, substituição e verificação nos dois protocolos. Não comprovam durabilidade real do Keychain/Secret Service, prompts ou locks entre processos. Nenhuma conta real foi acessada. Nenhuma promessa de conexão ininterrupta cobre revogação, política SSO ou falha entre rotação remota e persistência local.

## Activation protocol implemented in #781

Participating cores use one `SharedCredentialCoordinator` per OS-user/provider/client/account identity. Its persistent SQLite file lives below the OS account home (not HOME, data-dir or app installation overrides). `BEGIN IMMEDIATE` stays open across the awaited operation; zero SQLite busy timeout plus bounded asynchronous retry keeps the event loop responsive. A waiting caller may time out; a live owner is never evicted and its inode is never replaced. Process death releases the OS lock. No application table, credential, token hash, or rotation intent enters this database.

The path checks reject symlinks, unsafe permissions and ownership, and verify a supported local filesystem: APFS on macOS; ext, XFS, Btrfs or tmpfs on Linux. Unknown/network filesystems fail closed. Same-user malicious replacement is outside the claimed boundary. The fixture root injection is not a production environment override.

Each lock acquisition rereads the OS vault. The record adds `rotation-pending` (operation ID and source revision), `reauthorization-required` (fixed reason), and `lastRotationId`. Missing lifecycle means ready, preserving #780 records. A pending marker is written and exactly read back **before** the OAuth POST. An uncertain response or process death leaves that marker inaccessible and never replays the potentially consumed refresh token. A completed, verified successor can be adopted after restart. Old 401 responses do not invalidate a successor; 403 permission and SAML failures do not trigger renewal or replay a write.

Legacy migration validates `/user`, writes and verifies v1, then deletes only the unchanged legacy item. `legacyCleanup` makes a partial migration explicit and blocks renewal until retirement succeeds. Its bounded prior-token selector exists only inside the OS-vault envelope while cleanup is pending, so a newly authorized token can recover a failed legacy deletion after restart without deleting a legacy item changed by another writer. Successful cleanup removes that selector. Custom provider/client contexts never mutate the unbound legacy namespace. Account-switch retirement returns a fixed failure outcome and reports it without deleting a peer successor. Invalid/pending v1 never falls back. Enumeration projects only validated identities and first boot adopts exactly one eligible identity. Explicit disconnect retains the existing installation null marker and serializes shared deletion. Generation checks prevent late publication after disconnect or source changes.

Managed device authorization requests optional `offline_access`; it is not a required resource scope and is never added to refresh grants. Providers may omit refresh capability, including Enterprise variants; such credentials remain non-refreshable. The external `gh` source is never migrated or renewed. Existing tokens do not gain refresh capability by enabling this runtime. See [GitHub OAuth authorization](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps).

Synthetic acceptance composes GithubConnection, the real OAuth parser, OS-vault adapters with a synthetic executor, and actual SQLite coordination. It covers 20 readers, two independent processes, restart after forced process death at intent/POST/successor checkpoints, exact readback, migration, disconnect, old 401 and secret sentinels. These fixtures do not establish real Keychain/Secret Service durability or prompt behavior. No real login, credential access, updater, installation or deployment is part of #781. The app CI attaches a debug artifact for the reviewed head; installation remains a separate, pending action.

## HTTP diagnostic boundaries in #781

REST response diagnostics distinguish primary throttling (`x-ratelimit-remaining: 0` with 403/429), the documented secondary-limit message, generic throttling (429 or a numeric Retry-After), SSO `required`, and SSO `partial-results`. An otherwise unexplained 403 remains `forbidden`; it does not establish missing permissions or revoked credentials. Message inspection uses a clone, an 8 KiB cap and a 100 ms deadline; malformed, oversized or stalled bodies fall back to header/status evidence. Only fixed diagnostic codes leave this boundary, never the message, SSO URL or organization IDs. A partial-results header is not an instruction to renew. No 403/429 changes the credential or replays a resource request, including writes.

These REST diagnostics do not interpret the OAuth token endpoint. A plain OAuth 403 is an uncertain outcome, not proof of revocation, SAML or a safely reusable refresh token. A 429, server failure or lost response likewise leaves the previously verified rotation intent pending. The manager does not retry that single-use token after the failure or after restart. A new authorization can be required to recover, without claiming that the provider explicitly revoked the credential.

Evidence sources: [REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api), [REST authentication and SAML](https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api), and [OAuth authorization and refresh](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps). The authentication documentation separately notes that app-generated access tokens are automatically SSO-authorized; a header diagnosis must not infer a token's origin.
