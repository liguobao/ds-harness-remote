<p align="center">
  <img src="images/hero-en.png" alt="DeepSeek Harness Remote — Conecte uma vez. Pronto em qualquer lugar." width="100%">
</p>

<p align="center">
  <a href="../README.md">English</a>
  &nbsp;·&nbsp;
  <a href="README.zh.md">中文</a>
  &nbsp;·&nbsp;
  <a href="README.ja.md">日本語</a>
  &nbsp;·&nbsp;
  <strong>Português</strong>
</p>

<p align="center">
  <a href="README.md"><img src="https://img.shields.io/badge/Documenta%C3%A7%C3%A3o-blue?logo=googledocs&amp;logoColor=white" alt="Documentação"></a>
  <a href="https://dsh.r2049.cn/app"><img src="https://img.shields.io/badge/Web-4D6BFE?logo=googlechrome&amp;logoColor=white" alt="Web"></a>
  <a href="https://github.com/liguobao/ds-harness-remote/releases/latest"><img src="https://img.shields.io/badge/Android-3DDC84?logo=android&amp;logoColor=white" alt="Android"></a>
  <a href="https://github.com/liguobao/ds-harness-remote/issues/20"><img src="https://img.shields.io/badge/iOS-000000?logo=apple&amp;logoColor=white" alt="iOS"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/ds-harness-remote"><img src="https://img.shields.io/npm/v/ds-harness-remote?color=CB3837&amp;logo=npm" alt="npm"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue" alt="License: MIT"></a>
  <a href="../apps/server/README.md"><img src="https://img.shields.io/badge/Auto--hospedagem-Docker-2496ED?logo=docker&amp;logoColor=white" alt="Auto-hospedagem"></a>
  <a href="https://dshfind.com/en/plugins/liguobao/ds-harness-remote?ref=badge"><img src="https://dshfind.com/api/badge/liguobao/ds-harness-remote?metric=downloads&amp;lang=en" alt="Downloads no dshfind"></a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/177732" target="_blank"><img src="https://trendshift.io/api/badge/repositories/177732" alt="liguobao%2Fds-harness-remote | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

## Conecte uma vez. Pronto quando você estiver.

Continue usando sua instância do DeepSeek Harness pelo celular, pelo computador ou pelo navegador. Volte para a mesma sessão do Harness em qualquer aparelho que estiver com você.

O Harness continua rodando no seu computador de trabalho, com os mesmos workspaces, ferramentas e configurações de projeto. O DS Harness Remote é só mais uma janela para esse ambiente.

Funciona com a versão desktop do DeepSeek Harness. Instale a versão mais recente:

`ds-harness-remote`

## Recursos

- Acesse sua instância local do Harness pela web, por um PC ou pelo celular. O foco é o DSH, mas Codex, Cursor e Antigravity também são suportados.
- O DeepSeek Harness Desktop fica pronto para uso logo depois da instalação, com a interface nativa e sem uma tela de conversa separada.
- Crie workspaces, configure modelos e troque o modelo da conversa do mesmo jeito que faria localmente.
- **[Compartilhamento de modelos entre dispositivos](model-sharing.md)**: use modelos compartilhados por um host remoto por uma conexão com criptografia de ponta a ponta. Seu Agent roda localmente e a conversa fica no seu dispositivo. Compartilhe uma vez e use em qualquer lugar.
- O Host do Harness não precisa de porta pública aberta nem de IP público. Conecte-se de qualquer lugar com internet por um canal bidirecional com criptografia de ponta a ponta.
- Dá preferência a conexões P2P, usa nós de relay TURN espalhados pelo mundo e, quando necessário, recorre a vários Server Relays.
- Acesse arquivos do workspace, pré-visualizações somente leitura, terminais remotos e prévias autorizadas de serviços de desenvolvimento locais pela barra lateral nativa do Harness.
- O Harness carrega as [Remote Tools](remote-tools.md) sob demanda. Seu Agent pode encontrar hosts e workspaces, criar e gerenciar sessões do Harness, ler o histórico, aguardar tarefas, pedir interrupções e transferir arquivos autorizados.
- Abra workspaces nativos do Codex via App Server, e do Cursor, Google Antigravity, Pi, OpenCode, Claude Code, Harness Agent e outras ferramentas via ACP. Navegue pelos arquivos e use terminais remotamente.
- Há clientes para Android, iOS, Web e DSH nativo.
- Vários clientes podem se conectar ao mesmo Host do Harness ao mesmo tempo, com chamadas RPC e streams isolados por conexão.

## Clientes suportados

| Cliente | Formato | Status | Observações |
| --- | --- | --- | --- |
| Plugin do DSH | Barra lateral Remote | Suportado | Controle outros dispositivos ou funcione como Host, você escolhe! |
| Web | Página no navegador | Suportado | Abra [https://dsh.r2049.cn](https://dsh.r2049.cn); usa a interface nativa do Harness |
| Android | App nativo | Suportado | Baixe o APK em [Releases](https://github.com/liguobao/ds-harness-remote/releases/latest); veja o [guia do Android](../apps/android/README.md) |
| HarmonyOS | App nativo | Suportado | Baixe em [Releases](https://github.com/liguobao/ds-harness-remote/releases/latest) |
| DSH Go | Um app excelente feito por ccch1mneyyy | Suportado | Veja [ccch1mneyyy/dsh-go: rode o DSH direto no celular ou controle remotamente o DSH do seu computador.](https://github.com/ccch1mneyyy/dsh-go) |
| iOS | Beta no TestFlight | Beta | Ainda não foi lançado publicamente; veja a [issue #20](https://github.com/liguobao/ds-harness-remote/issues/20) |
| dsh-TUI | Pacote de Host independente + CLI | Verificações principais aprovadas | Instale a versão correspondente do `ds-harness-remote-tui`; veja as [versões testadas e limitações](compatibility.md). O instalador não cria um serviço Web para ele |
| Linux | Servidor na nuvem | Suportado | Entre no [site oficial](https://dsh.r2049.cn/) para instalar com um único comando. |

Vários clientes podem se conectar ao mesmo Host ao mesmo tempo; as chamadas RPC e os streams ficam isolados por conexão.

## Instalação

### Suporte ao DeepSeek Harness Desktop

Abra **Extensions / Plugin management** no DeepSeek Harness Desktop, escolha instalar pelo npm
e informe este pacote:

`ds-harness-remote`

Depois, reinicie o Desktop. O launcher oficial `dsh` também instala o pacote
com `dsh plugin --profile desktop add -w ds-harness-remote`.

No DSH 0.2.2+, as instalações via npm permitem verificar e aplicar atualizações em Plugin management e, se a atualização a quente falhar, tentam restaurar a versão anterior. Instalações pelo GitHub ou por link local precisam migrar para o npm antes; veja [atualizações online](installation.md#online-updates-in-dsh-plugin-management).

### Instalação no Linux com um comando

Acesse [https://dsh.r2049.cn](https://dsh.r2049.cn/), faça login e pegue um código de autorização de instalação para instalar com um único comando.

### Cliente nativo para Android

Baixe o APK mais recente em [GitHub Releases](https://github.com/liguobao/ds-harness-remote/releases/latest) e entre com a mesma conta para ver seus Hosts.

Mantenha conversas conectadas em vários workspaces ao mesmo tempo e use o **Bot mode**, baseado no [Fei2411/DS-Bot](https://github.com/Fei2411/DS-Bot).

## DSH Go: o DeepSeek Harness no bolso, para rodar no celular ou controlar seu computador à distância

O [ccch1mneyyy/dsh-go](https://github.com/ccch1mneyyy/dsh-go) já vem com suporte ao protocolo do ds-harness-remote. Você pode rodar o DeepSeek Harness localmente no celular ou se conectar ao seu computador remotamente.

Depois de instalar o plugin ds-harness-remote no DSH Go do celular, você também pode acessar o DSH do celular pelo computador ou pela web e usar o Mobile Use sem complicação.

### Cliente para iOS

- [Participe do beta](https://github.com/liguobao/ds-harness-remote/issues/20)

## Primeiros passos

1. Abra **Remote** na barra lateral do DeepSeek Harness.
2. Escolha uma forma de login, como Zhihu, GitHub, Google ou QQ.
3. Em outro dispositivo, instale o mesmo plugin no DeepSeek Harness e faça login como nos passos 1 e 2. Se preferir, use direto o Remote Web, o iOS, o Android ou o DSH Go, sem instalar plugin nenhum.
4. Selecione um Host online e escolha um workspace existente, ou navegue pelos diretórios remotos para abrir um.

Por padrão, o Remote usa o Server hospedado por este projeto em [https://dsh.r2049.cn](https://dsh.r2049.cn).

Se quiser hospedar por conta própria, use o [Server mínimo](../apps/server/README.md) do repositório. A versão atual inclui coordenação WebRTC LAN/P2P/TURN (o TURN exige que você suba seu próprio coturn) e um Relay Server criptografado, mas não oferece a experiência completa do Remote Web hospedado.

## Capturas de tela

### Desktop

Em outro computador, selecione um Host online e abra um workspace do Harness ou ACP. As sessões rodam direto na interface nativa do Harness, com o status do host em tempo real e o diagnóstico da rota P2P criptografada de ponta a ponta no cabeçalho.

<p align="center">
  <img src="images/desktop-showcase-en.png" alt="Sessão remota no DSH Desktop com diagnóstico de rota P2P Noise IK e Workspace Hub com vários agentes" width="100%">
</p>

Para impedir que este computador controle outros Hosts, abra a lista de Hosts em [https://dsh.r2049.cn/](https://dsh.r2049.cn/) e ative **Controlled only**. Este dispositivo deixa de ver os outros dispositivos da sua conta, mas a Web e os outros clientes continuam conseguindo se conectar a ele.

### Android

Alterne entre Hosts online, backends ACP e salas do DS-Bot em uma única gaveta. Envie prompts com texto ou imagem, veja prévias dos arquivos recebidos, confira diffs do Git em visualização nativa e abra terminais remotos no modo claro ou escuro.

<p align="center">
  <img src="images/mobile-showcase-en.png" alt="Cliente Android mostrando a gaveta ACP com vários hosts, chat nativo com entrega de arquivos e revisão nativa de diffs do Git" width="100%">
</p>

As configurações do app têm uma opção global **Compact conversations**, desligada por padrão, que passa a valer na próxima vez que você abrir uma conversa.

Quando ambos os lados oferecem suporte ao filtro, o Host omite do histórico as chamadas rotineiras de ferramentas que tiveram sucesso. Mensagens, erros, arquivos entregues e atualizações ao vivo são mantidos. Hosts com o modo compacto anterior apenas resumem os detalhes. Para carregar o histórico completo, desligue a opção e abra a conversa de novo.

## Como funciona

```text
DSH Desktop / Remote Web / Android
  ↔ canal autenticado com criptografia de ponta a ponta
Plugin Remote no Host
  ↔ Harness compatível ou suporte opcional a workspaces do Codex
Sessões/workspaces do Harness ou projetos do Codex
```

O Host do Harness não precisa de porta pública aberta. Conecte-se de qualquer lugar com internet pelo canal bidirecional com criptografia de ponta a ponta do ds-harness-remote.

O cliente passa a usar a API nativa do Harness do Host selecionado, então os workspaces, as ferramentas e os fluxos de permissão continuam naquele computador.

Você também pode editar as configurações do Harness e dos plugins no host remoto. As opções disponíveis dependem do que o Harness e cada plugin expõem pela API oficial de configurações.

## Workspaces ACP experimentais

O Host executa localmente Agents compatíveis com ACP e encaminha prompts, respostas em streaming e aprovações pelo ds-harness-remote. Cada Agent mantém seus próprios workspaces e sessões; o Remote só traduz as sessões para o DSH, sem gravar nada no armazenamento do Harness.

Todos os backends de Agent começam desativados. Ative cada backend nas configurações do Remote no Host antes de usar.

Backends suportados:

- **Codex**: conecta pelo App Server, usando a entrada de workspace compartilhada.
- **Cursor**: conecta pela interface ACP da CLI.
- **Antigravity (AGY)**: conecta por um adaptador para a CLI stream-json dele.
- **Pi Agent (experimental)**: detecta o Pi e o `pi-acp` depois que você o ativa nas configurações. As ferramentas rodam com as permissões do usuário do Host e, por padrão, sem pedir confirmação a cada uso.
- **OpenCode**: conecta via `opencode acp`, com workspaces e histórico. Arquivar sessões exige uma build com a API autenticada; desarquivar ainda não está disponível.
- **Claude**: conecta por um `claude-agent-acp` autorizado localmente; ative nas configurações. Suporta texto e aprovações; imagens ainda não são suportadas.
- **Hermes**: conecta via `hermes acp`; ative nas configurações. Suporta texto, imagens, saída em streaming, aprovações e escolha de modelo.
- **Kimi**: conecta via `kimi acp`; ative nas configurações. Suporta texto, imagens, saída em streaming, aprovações e escolha de modelo, thinking e modo.
- **Copilot**: conecta via `copilot --acp`; ative nas configurações. Suporta texto, saída em streaming, aprovação por ação e escolha de modelo, esforço de raciocínio e modo (sem Autopilot).

Claude, Hermes, Kimi e Copilot também permitem acesso direto a arquivos e ao terminal, respeitando os limites de workspace e as configurações de terminal do Host.

Configuração e desenvolvimento de adaptadores: [guia de integração de workspaces de Agents](acp-remote.md).

No Desktop e no Android, a escolha de modelo para Cursor, Claude, Hermes, Kimi, Copilot, Pi, OpenCode e AGY usa o catálogo real de modelos do Host, conforme informado pela interface ACP do Agent.

As opções de esforço de raciocínio dependem do que cada backend oferece. O Cursor usa um processo separado para cada sessão, então trocar de modelo não afeta as outras conversas.

## Criptografia de ponta a ponta

O tráfego do Harness é criptografado no Client e só é descriptografado pelo Host selecionado, usando a suíte fixa `Noise_IK_25519_ChaChaPoly_SHA256`.

Toda conexão precisa passar por duas verificações: o dispositivo tem que pertencer à mesma conta e a chave de identidade dele tem que bater com a que foi fixada localmente.

O serviço consegue coordenar as conexões e ver os metadados de rede necessários, mas não consegue ler mensagens das sessões, prompts, saídas de ferramentas, caminhos de workspace nem o conteúdo de arquivos remotos.

Veja [Criptografia de ponta a ponta](end-to-end-encryption.md) para detalhes sobre o handshake, o ciclo de vida das chaves, os metadados visíveis, a proteção contra replay e os limites de segurança.

## Rede e transporte

O Host faz conexões de saída para o Server. Uploads na LAN e o acesso local ao DSH Web podem abrir listeners temporários em endereços locais elegíveis. Não é preciso configurar redirecionamento de portas no roteador.

O Remote negocia os caminhos na ordem `LAN -> P2P -> TURN -> Relay`.

Quando o WebRTC não está disponível ou não consegue conectar, ele recorre ao Relay WebSocket criptografado.

Todos os caminhos transportam o mesmo texto cifrado Noise e mantêm a mesma separação de identidade entre Host e Client.

Veja [Rede e transporte](network.md) para a topologia, os planos de controle e de dados, o comportamento com NAT, o fallback, a lógica de reconexão e o status atual de validação.

## Segurança

- Nos caminhos LAN e P2P, os dados não passam pelo Server, a não ser para coordenar a conexão. O TURN usa o servidor open source coturn; no modo Relay, o tráfego é encaminhado por WebSocket.
- O tráfego das sessões tem criptografia de ponta a ponta. O serviço repassa o texto cifrado sem guardar o conteúdo das sessões em texto puro nem as chaves privadas dos dispositivos.
- Dispositivos da mesma conta se conectam sem confirmação extra; veja [confiança e permissões de dispositivos](end-to-end-encryption.md#2-设备身份与信任).
- [Injeção de Remote Tools](remote-tools.md): ferramentas de sessão `remote_*` opcionais, ativadas por padrão e configuráveis nas configurações detalhadas do Remote.
- Os terminais interativos obedecem à chave local `terminal.enabled` do Host (ligada por padrão). Eles rodam como o usuário do Host, independentemente das aprovações do Agent.
- RPC genérico de ferramentas e área de trabalho remota não são expostos.
- O seletor de workspace lista apenas pastas e retorna metadados de diretório limitados e somente leitura.
- A pré-visualização remota de arquivos não pode gravar, apagar, enviar, executar nem abrir um caminho em um aplicativo externo.
- Imagens em Markdown citadas nas mensagens do chat seguem as mesmas regras de contenção no workspace da sessão e as mesmas restrições de symlink que `workspaceFiles/*`. Imagens guardadas fora do workspace da sessão (ou acessadas por symlinks) não podem ser pré-visualizadas remotamente; salve gráficos ou imagens gerados dentro do workspace da sessão ou veja-os localmente no Host.
- O Codex Remote / Agent ACP é opcional, pode ser desativado e segue a mesma fronteira de permissões criptografada do Host que o restante do Remote.
- Remover um dispositivo revoga as credenciais, o vínculo com a conta e as conexões ativas do Remote dele.

## Perguntas frequentes

**Preciso de IP público ou redirecionamento de portas?**

Não. O Host se conecta ao Server sem precisar de uma porta pública aberta.

**O serviço consegue ler minhas conversas?**

Não. O serviço só repassa texto cifrado. Roteamento, autorização, presença e limite de requisições dependem de metadados de controle, como a conta e o dono de cada dispositivo, status online, horários de conexão e `connectionId`. Prompts, conteúdo das conversas, entradas e saídas de ferramentas, caminhos de workspace e o conteúdo das prévias de arquivos continuam ilegíveis.

**Que máquina pode funcionar como Host?**

Qualquer instância do Harness com login feito e o plugin Remote instalado pode ser Host, seja no Windows, no macOS, no Linux ou até no DSH Go.

**Vários dispositivos podem se conectar a um Host ao mesmo tempo?**

No momento não há limite de conexões simultâneas de clientes, e as chamadas RPC e os streams ficam isolados por conexão.

**Quais versões do Harness são suportadas?**

A base atual é `dsh-v0.2.3-alpha.4`; `dsh-v0.2.1-rc.5` e `0.2.0` rc.2 / rc.1 continuam compatíveis no mesmo carrier oficial. Veja o [guia de compatibilidade](compatibility.md).

O suporte ao ApiProxy do Harness `0.1.1-rc.2` foi removido do plugin do Host, do cliente Remote que vem junto com ele e do Android. Use um Host com o carrier oficial Typert Remote; Hosts que só oferecem ApiProxy ou que não têm descoberta de capacidades são rejeitados, sem fallback.

CodeX/ACP mantêm planos de dados independentes, e as projeções no Desktop usam o Typert em memória.

**Por que o instalador do Linux exige root?**

Ele configura um serviço de sistema do systemd, então o Host, as ferramentas do Agent e os terminais remotos rodam com privilégios de root. Só libere o acesso para contas de confiança.

**Posso instalar o app de iOS diretamente?**

Por enquanto ele está em beta no TestFlight e ainda não foi lançado publicamente; veja a [issue #20](https://github.com/liguobao/ds-harness-remote/issues/20).

**Por que os plugins da barra lateral são diferentes no modo remoto?**

A interface do Harness e seus plugins de barra lateral são carregados no dispositivo onde você abriu o Harness. Ao alternar para um Host remoto, as chamadas padrão de workspace, sessão e gerenciamento de plugins do Harness são redirecionadas para esse Host, mas os frontends de plugins do Host não são carregados. Endpoints Typert/HTTP extras registrados por plugins locais só chegam ao Host remoto após autorização do Host e falham sem voltar para a rota local; rotas HTTP não registradas, `dynamicCordisRunner` e ações de desktop permanecem locais. Para usar um plugin de barra lateral como atividades recentes durante uma conexão remota, ative-o também neste dispositivo. Entradas somente locais continuam visíveis porque ainda atuam neste dispositivo.

**Qual a diferença em relação ao frp, a um túnel ou a uma área de trabalho remota?**

O redirecionamento de portas TCP tradicional, baseado em servidor, faz todo o tráfego passar por um Server, e a banda dele pode virar gargalo.

Este projeto testa quatro modos de conexão em sequência para conseguir conexões P2P mesmo em redes complicadas.

A área de trabalho remota captura a tela inteira do computador e a reproduz no cliente, o que exige bastante banda de upload e download e também desempenho do computador.

Este projeto criptografa e transmite só as mensagens de que a interface de conversa nativa do Harness precisa. RPC genérico de ferramentas e controle da área de trabalho não são expostos, e as permissões e aprovações continuam no Host.

Tailscale, CF Turn e UU Remote também são ótimas opções; escolha a que fizer mais sentido para você.

## Plugins recomendados

### Intelligent UI

O [Intelligent UI](https://github.com/dreamfarer-space/deepseek-harness-intelligent-ui) permite que os modelos respondam com cards, tabelas, gráficos e formulários. O cliente Android renderiza tudo isso de forma nativa e lista o plugin em **Plugins → Remote ready**, onde você pode ativá-lo, desativá-lo e editar as configurações em tempo real.

### [Fei2411/DS-Bot](https://github.com/Fei2411/DS-Bot)

O DS Bot é um plugin para o DeepSeek Harness (dsh) que transforma o dsh em um bot. Você pode conversar e trabalhar com os bots que criar.

## Documentação

A maior parte da documentação técnica está em inglês ou chinês.

- [Guia do plugin](../packages/plugin/README.md)
- [Guia de instalação](installation.md)
- [Notas técnicas do Codex Remote](codex-remote.md)
- [Notas sobre ACP Remote / adaptadores de Agent](acp-remote.md)
- [Índice da documentação](README.md)
- [Guia de contribuição](../.github/CONTRIBUTING.md) ([简体中文](CONTRIBUTING.zh.md))
- [Criptografia de ponta a ponta](end-to-end-encryption.md)
- [Rede e transporte](network.md)
- [Remote Protocol](protocol.md)
- [Status de desenvolvimento e roadmap](TODO.md)
- [Changelog](CHANGELOG.md)
- [Política de privacidade](PRIVACY.md)
- [Guia do Android](../apps/android/README.md)
- A base de desenvolvimento atual é `dsh-v0.2.3-alpha.4`; o escopo da validação está no [guia de compatibilidade](compatibility.md).

## Links

- Link parceiro: [DSH Go](https://github.com/ccch1mneyyy/dsh-go): o DeepSeek Harness no bolso, para rodar localmente no celular ou controlar seu computador à distância. Tem integração com o Remote.
- Link parceiro: [dsh-TUI](https://github.com/ccch1mneyyy/dsh-TUI): cliente do Harness pensado para o terminal; a integração como Host do Remote usa o pacote independente `ds-harness-remote-tui`.
- Link parceiro: [akazwz/hostc](https://github.com/akazwz/hostc): expõe um servidor de desenvolvimento local em uma URL HTTPS pública com um único comando. Suporta WebSockets e hot reload. É gratuito no Cloudflare Workers e não precisa de conta.
- Link parceiro: [LINUX DO](https://linux.do/)
- Link parceiro: [Cyber Liu Kanshan](https://kanshan.r2049.cn/)

## Star History

<a href="https://www.star-history.com/?repos=liguobao%2Fds-harness-remote&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=liguobao/ds-harness-remote&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=liguobao/ds-harness-remote&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=liguobao/ds-harness-remote&type=date&legend=top-left" />
 </picture>
</a>

## Contribuidores

O `ds-harness-remote` é um projeto feito pela comunidade, e temos orgulho disso. Acreditamos que boas ferramentas open source não são feitas só de código, mas de todo mundo que usa, testa casos extremos, melhora as explicações ou compartilha uma ideia.

Seja qual for a sua experiência, sua participação é muito bem-vinda:

- **Abrir issues**: relate bugs, proponha recursos ou conte como foi sua experiência de uso.
- **Docs e tradução**: melhore os guias, deixe as explicações mais claras ou ajude a manter a documentação sincronizada entre os idiomas.
- **Testes em várias plataformas**: rode o projeto nos seus dispositivos (Desktop / Web / Android) e conte como ele se comporta no uso real.
- **Código e revisão**: pegue tarefas em aberto, corrija bugs, implemente recursos ou ajude a revisar Pull Requests da comunidade.

Quer começar? Leia o [Guia de contribuição](../.github/CONTRIBUTING.md) ([简体中文](CONTRIBUTING.zh.md)) para preparar o ambiente e ver os comandos de verificação e as orientações para PRs.

<p align="center">
  <a href="https://github.com/liguobao/ds-harness-remote/graphs/contributors">
    <img src="https://contrib.rocks/image?repo=liguobao/ds-harness-remote&max=100" alt="Contribuidores" />
  </a>
</p>

<p align="center">
  <em>Obrigado a todos os contribuidores que tornam este projeto possível!</em>
</p>

## Diagnóstico de conexão

No Android, reproduza o problema, abra **Settings → Diagnostics → Export connection log** e escolha uma pasta para salvar o arquivo `.txt`. Ele traz até 500 eventos de diagnóstico recentes do processo atual do app; reiniciar o app limpa esse buffer. Credenciais e conteúdo das conversas ficam de fora.

No Host, ative **Debug logging** em **Plugins → Remote settings**. A configuração é salva e vale na hora; desative depois de resolver o problema (o nível volta para `info`). Procure por `[ds-harness-remote]` no log do Host, ou no `desktop.log` no Desktop. Na configuração manual, também dá para usar `logLevel: debug`.

## Status do projeto e marcas registradas

Este é um projeto independente da comunidade e não é um produto oficial da DeepSeek.
DeepSeek e os nomes e marcas relacionados pertencem aos seus respectivos donos.

## Licença

[MIT](../packages/plugin/LICENSE)
