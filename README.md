# Rastreador de Tabelas

Coleta uma vez por dia tabelas de preços, plantas, fotos, vídeos e dados comerciais dos portais de construtoras de Praia Grande/SP. Node.js + Playwright, com IA opcional via OpenRouter.

> **Deixe este repositório privado** (Settings > General > Danger Zone > Change visibility).
> Em repositório público, o workflow roda, mas não publica arquivos, logs nem manifesto, para não expor tabelas e dados de parceiros.

## Painel

<https://rastreador-tabelas.tabelasdeimoveis-com-br.workers.dev> (Cloudflare Workers + KV, plano gratuito). Tabelas e PDFs ficam guardados no painel; fotos são exibidas a partir do site da construtora. O GitHub Actions envia os dados ao final de cada coleta, usando o token temporário do próprio GitHub.

Para usar sem terminal, vá em **Actions > Coleta diária > Run workflow** e escolha a ação: coletar, simular cadastro, enviar cadastro ou testar sessões.

## 1. Rodar no Codespaces ou no computador (opcional)

1. **Code > Codespaces > Create codespace on main**. As dependências e o Chromium são instalados sozinhos. Se precisar repetir:

   ```bash
   npm ci
   npm run install:browsers
   ```

2. Crie e preencha o `.env`:

   ```bash
   cp .env.example .env
   ```

   - `OPENROUTER_API_KEY`: chave de <https://openrouter.ai/keys>. Sem ela, o sistema roda só com regras fixas.
   - `PERFIL_*`: dados usados nos cadastros.
   - `<ID>_USUARIO` e `<ID>_SENHA`: acesso de cada portal, por exemplo `CREDLAR_SENHA`.

3. Faça a primeira execução:

   ```bash
   npm run check
   npm run scrape -- --id martino
   npm run scrape
   ```

## 2. Comandos

| Comando | O que faz |
| --- | --- |
| `npm run scrape` | Coleta todas as construtoras com `status: "ativo"` |
| `npm run scrape -- --id credlar` | Coleta só uma |
| `npm run onboard -- --id credlar --simular` | Preenche o cadastro, tira screenshot e **não envia** |
| `npm run onboard -- --id credlar` | Preenche e envia o cadastro |
| `npm run onboard -- --todas` | Cadastra em todas que têm `urlCadastro` |
| `npm run check-sessions` | Testa as sessões e refaz o login se expiraram |
| `npm run check-sessions -- --manual --id X` | Abre uma janela para você resolver CAPTCHA/2FA e salva a sessão |

O modo `--manual` precisa de tela: rode no seu computador, e não no Codespaces.

### Cadastro em novos portais

Comece sempre com `--simular` e confira o screenshot em `logs/screenshots/`. Se o formulário tiver aceite de termos, o envio pausa até você ler os termos no site e definir `ONBOARDING_ACEITAR_TERMOS=true`.

O resultado fica em `data/status.json`:

| Status | Significado |
| --- | --- |
| `pendente_aprovacao` | Enviado, aguardando a construtora liberar |
| `aguardando_captcha` | Precisa de você: CAPTCHA, 2FA, aceite de termos ou campo desconhecido |
| `ativo` | Acesso funcionando |
| `erro` | Falhou; o motivo está no próprio arquivo |

O sistema nunca tenta resolver CAPTCHA. Ele registra, tira screenshot e segue para a próxima construtora.

## 3. Execução diária no GitHub Actions

O workflow roda às 08h (Brasília) e também em **Actions > Coleta diária > Run workflow**. Em **Settings > Secrets and variables > Actions**, crie:

| Secret | Conteúdo |
| --- | --- |
| `DOTENV` | O texto inteiro do seu `.env` |
| `SESSIONS_KEY` | Uma senha longa e aleatória, que criptografa as sessões entre uma rodada e outra |

Cada rodada publica em **Artifacts** apenas os arquivos novos ou alterados, guardados por 90 dias. Baixe o que quiser manter. Para receber tudo de novo, marque **rebaixar** ao disparar manualmente. O histórico fica em `data/manifest.json`, com commit automático (para desligar, crie a variável `COMMIT_MANIFESTO` com valor `false`).

## 4. Adicionar uma construtora

Inclua um item em `config/construtoras.json`:

```json
{
  "id": "nome-curto",
  "nome": "Nome da Construtora",
  "urlBase": "https://www.site.com.br/",
  "urlLogin": "https://www.site.com.br/corretor/login",
  "urlCadastro": "https://www.site.com.br/corretor/cadastro",
  "urlTabelas": "https://www.site.com.br/corretor/tabelas",
  "urlsPublicas": ["https://www.site.com.br/empreendimentos"],
  "status": "ativo",
  "tipoAcesso": "login",
  "requerAprovacao": true,
  "seletoresCustomizados": {},
  "camposExtras": ["bairro", "dormitorios"]
}
```

- `tipoAcesso`: `publico`, `login` (usuário e senha) ou `senha` (só senha).
- `urlTabelas`: página que só abre com login. Aceita uma lista.
- `urlsPublicas`: páginas coletadas sempre, mesmo sem acesso.
- `camposExtras`: informações a mais para extrair de cada empreendimento.
- `seletoresCustomizados`: opcional, para quando a detecção automática não bastar:

  ```json
  {
    "padraoEmpreendimento": "/imoveis/[^/]+$",
    "login": { "usuario": "#email", "senha": "#senha", "enviar": "button[type=submit]" },
    "cadastro": { "nome": "#nome", "creci": "#creci", "termos": "#aceite", "enviar": "#enviar" }
  }
  ```

  `padraoEmpreendimento` é uma expressão regular que identifica a página de um empreendimento pelo caminho da URL.

Depois adicione as credenciais no `.env` **e** no secret `DOTENV`.

### Construtoras já configuradas

| Construtora | Acesso |
| --- | --- |
| Credlar | Login e cadastro, sujeito à aprovação deles |
| Construmoura | Só senha de parceiro, fornecida após o cadastro |
| Martino | Só páginas públicas. A área do corretor deles usa HTTP sem criptografia, então o sistema não envia senha para lá |

## 5. Onde ficam os arquivos

```
downloads/<construtora>/<empreendimento>/   PDFs, planilhas, plantas e fotos
data/manifest.json                          hash SHA-256, versões, vídeos e informações
data/status.json                            situação do acesso em cada portal
data/ultima-rodada.json                     relatório da última execução
sessions/                                   cookies (nunca vão para o Git)
logs/                                       run-AAAA-MM-DD.log e screenshots
```

Um arquivo só é salvo quando o conteúdo muda. O nome leva o início do hash, então a versão anterior da tabela é preservada. Vídeos ficam registrados como link no manifesto.

## 6. Trocar o provedor de IA

`LLM_PROVIDER` aceita `openrouter`, `anthropic` e `gemini`. Os dois últimos são stubs: implemente o método `chat()` da classe correspondente em `src/llm/provider.js`. O restante do sistema não muda.

O texto das páginas visitadas é enviado ao provedor de IA. Senhas e dados do seu perfil, não.
