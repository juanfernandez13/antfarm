# Antfarm

> **Trabalho em andamento. Ainda não está pronto para uso.**
> Nada aqui foi lançado. A estrutura de arquivos, a API e o próprio nome vão mudar, e partes descritas abaixo
> ainda não foram construídas. Veja [Estado](#estado) para saber o que funciona hoje.

*Read in [English](README.md).*

O Antfarm é um complemento para o [Claude Code](https://code.claude.com): um time pequeno de subagents e um
painel web local onde você vê o time trabalhar e interfere enquanto ele trabalha.

Pelo painel, a ideia é você conseguir:

- ver qual agente está trabalhando, qual ferramenta ele usa e quem chamou quem;
- mandar mensagem para um agente no meio do trabalho, pausar e retomar;
- desligar um agente, trocar o modelo dele, ensinar uma skill;
- escolher o modo: **idealização** (descobrir o que realmente precisa existir) ou **construção** (contrato,
  testes, código, revisão);
- abrir o que os agentes produziram (specs, decisões, diagramas, diffs, prévias em HTML) e chamar um agente
  em cima daquilo;
- decidir quem pode chamar quem, ligando um agente ao outro.

Os agentes propõem; mudanças no time, nas skills e no fluxo passam por você.

## Como funciona

O Claude Code dispara um hook a cada ferramenta usada, na sessão principal e dentro de cada subagent. O hook
do Antfarm repassa o evento para um servidor na sua máquina, que registra e pode responder: negar a chamada,
acrescentar uma mensagem sua, segurar até você retomar, não parar ainda. Com o servidor desligado o hook não
faz nada, então sessões normais seguem intactas.

Node 18 ou mais novo. Sem dependências de runtime.

## Estado

| Parte | Situação |
|---|---|
| Hook, servidor, CLI | Construídos. Mais de 200 testes automatizados, incluindo payloads gravados em sessões reais. |
| Mecanismos numa sessão real do Claude Code | Medidos no Windows com o Claude Code 2.1.283: hooks como instalados, agente chamando agente, ligações, mensagem no meio do trabalho, pausa e negações funcionam. Veja [`docs/m1-findings.md`](docs/m1-findings.md) (em inglês). |
| Um `/antfarm build` completo, de ponta a ponta | **Ainda não testado.** |
| Instalador (`init`) | Construído e testado em projetos temporários. Ainda não usado pelo comando do plugin. |
| Os oito agentes e os dois prompts de modo | Escritos. Ainda não avaliados em tarefas reais. |
| Painel | **Desatualizado.** O servidor entrega um desenho antigo. O desenho atual existe só como protótipo estático em [`prototypes/tela.html`](prototypes/tela.html), com dados simulados. |
| Pensamento dos agentes | Indisponível: o Claude Code não guarda o texto do pensamento dos subagents. O painel pode mostrar ferramentas, saídas e tokens, não pensamentos. |
| Linux e macOS | Cobertos só pelos testes automatizados no CI. |
| Se um time de agentes ganha de um agente só | Não se sabe. Não foi medido. |

## Experimentar (por sua conta e risco)

Ver o servidor e o painel antigo reagindo a eventos simulados, sem gastar tokens:

```sh
node src/server/main.mjs --project /caminho/de/uma/pasta/vazia
node scripts/simulate.mjs --project /caminho/de/uma/pasta/vazia --speed 1
```

Instalar num projeto (ele lista o que grava, e `--uninstall` remove exatamente aquilo):

```sh
node src/init.mjs --project /caminho/do/seu/projeto --dry-run
```

Rodar os testes:

```sh
npm test
```

## Documentos de projeto

Estão em inglês: [`docs/spec.md`](docs/spec.md), [`docs/adr/`](docs/adr), [`GLOSSARY.md`](GLOSSARY.md) e
[`SECURITY.md`](SECURITY.md).

## Créditos

O Antfarm referencia estas skills e nunca as copia para este repositório. Cada uma é instalada pelo próprio
instalador, só depois do seu sim:

- [mattpocock/skills](https://github.com/mattpocock/skills) (MIT), cuja forma de trabalhar com agentes de
  código é a base deste projeto.
- [pbakaus/impeccable](https://github.com/pbakaus/impeccable) (Apache-2.0)
- [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) (MIT)
- [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) (MIT)

O nome é provisório. Este projeto não tem relação com outros projetos chamados Antfarm.

## Licença

[MIT](LICENSE)
