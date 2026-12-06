# 0028 · Registros versionados de credenciais GitHub no cofre do sistema

- **Status:** aceita; adaptadores inativos, sem migração ou renovação automática
- **Data:** 2026-12-05
- **Aprovação:** 2026-12-06, pelo dono do produto
- **Issue:** [#780](https://github.com/ahrenatechnology/ahrena-console/issues/780), parte de [#778](https://github.com/ahrenatechnology/ahrena-console/issues/778)
- **Complementa:** [0011](0011-github-device-flow-keychain.md), armazenamento exclusivo no cofre do sistema

## Contexto

A resposta OAuth pode incluir um par de acesso/renovação e suas expirações. O cofre existente guarda somente um token por login; trocar esse valor por JSON faria versões antigas enviarem o documento como bearer. App, checkout e extensão podem compartilhar a mesma credencial, apesar de seus locks de instalação serem distintos.

## Decisão

Decisão aprovada, implementada apenas como adaptadores inativos; a ativação depende do gate abaixo.

Um namespace separado, `dev.ahrena.console.github.credentials.v1`, guarda um registro por identidade canônica composta por endpoints HTTPS da API e OAuth, client id e login validado. A chave é SHA-256 dessa tupla sem tokens. O documento repete a identidade e toda leitura confere a vinculação. A validação exige campos conhecidos, limites e timestamps UTC; não deduz renovação pelo prefixo do token.

O registro contém versão, revisão, instante de atualização, origem device-flow, escopos, token de acesso e, opcionalmente, o trio completo de token de renovação e expirações. O codec usa JSON de campos permitidos e base64url com prefixo `v1.`, limitado a 16 KiB. Isso é codificação, não criptografia: a proteção continua sendo do cofre do sistema. O alfabeto restrito impede sintaxe adicional no stdin de `security -i`; o validador antigo de token permanece inalterado.

macOS e Linux substituem o par como um único valor e verificam leitura exata antes de informar sucesso. Segredos entram somente por stdin, nunca argv. Erros contêm somente códigos fixos. Read-back não é compare-and-swap e não é transação com GitHub. O adaptador de memória é apenas para fixtures. Não há tabela SQLite, histórico de tokens ou fallback em arquivo.

Nenhum adaptador novo é instanciado por `chooseVault` ou pela conexão nesta camada. O cofre antigo continua legível e não é reescrito. Não existe adoção automática de um token legado sem informações de host/client id.

## Gate para ativação em #781

Antes de ligar o caminho novo, todos os escritores participantes precisam de coordenação por usuário do SO e identidade, inclusive disconnect, autorização, migração e renovação. O leitor deve reler depois de adquirir exclusão, conferir geração antes de persistir e impedir restauração por respostas atrasadas. Single-flight em memória não basta.

A proposta de coordenação considera uma transação SQLite dedicada, sem credenciais nem tabelas de aplicação, mantida durante o await; ela ainda requer decisão e testes em processos reais macOS/Linux. Um processo vivo não pode perder exclusão por timeout de lease. O arquivo de coordenação não pode ser removido/recriado enquanto outro processo o utiliza.

Antes do POST de renovação, o cofre precisa registrar intenção durável. Resultado remoto incerto, queda de processo ou falha de persistência não autorizam replay do token potencialmente consumido. O esquema de lifecycle/intent será uma extensão validada em #781; este esquema inativo não pretende implementar esse protocolo.

Migração futura: ler v1 primeiro, nunca cair para legado quando v1 é inválido; validar a origem/conta do legado antes de vinculá-lo; escrever e verificar sucessor antes de retirar legado sob o mesmo lock. Falha deixa estado explícito, sem alegar atomicidade entre namespaces. Rollback não restaura tokens já consumidos; pode exigir nova autorização.

## Consequências

Fixtures usam somente tokens sintéticos e executores falsos. Cobrem identidade errada, payload inválido ou excessivo, alfabeto seguro, erros do executor, substituição e verificação nos dois protocolos. Não comprovam durabilidade real do Keychain/Secret Service, prompts ou locks entre processos. Nenhuma conta real foi acessada. Nenhuma promessa de conexão ininterrupta cobre revogação, política SSO ou falha entre rotação remota e persistência local.
