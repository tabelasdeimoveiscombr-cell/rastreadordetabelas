import { credenciais, env } from '../config/env.js';
import { capturarTela, criarLogger, notificar } from '../utils/logger.js';
import { lerStatus, salvarStatus } from '../storage/manifest.js';
import {
  IntervencaoNecessaria,
  abrirContexto,
  assentar,
  exigirDestinoSeguro,
  exigirSemDesafio,
  mensagensDaPagina,
  navegar,
  salvarSessao,
} from '../browser/sessionManager.js';
import { enviarFormulario, lerFormularios, localizar, mapearFormulario, preencherCampo, semAcento } from '../browser/forms.js';

const CHAVES = ['nome', 'email', 'telefone', 'creci', 'cpf', 'cnpj', 'imobiliaria', 'tipo', 'cidade', 'uf', 'cep', 'endereco', 'site', 'senha', 'confirmarSenha', 'termos'];
const VARIAVEL = (chave) => `PERFIL_${chave.toUpperCase()}`;

/** O formulário de cadastro é o que tem mais campos reconhecíveis, e não uma busca ou newsletter. */
function escolherFormulario(formularios) {
  const pontos = (f) => {
    const t = semAcento(f.campos.map((c) => `${c.rotulo} ${c.placeholder} ${c.name}`).join(' '));
    return f.campos.length + (/creci/.test(t) ? 10 : 0) + (/mail/.test(t) ? 3 : 0);
  };
  return formularios.toSorted((a, b) => pontos(b) - pontos(a))[0];
}

async function cadastrar(page, construtora, { simular }) {
  const log = criarLogger(construtora.id);
  const { senha, prefixo } = credenciais(construtora.id);
  await navegar(page, construtora.urlCadastro);
  exigirDestinoSeguro(page, construtora.urlCadastro);

  const formulario = escolherFormulario(await lerFormularios(page));
  if (!formulario || formulario.campos.length < 2) {
    await exigirSemDesafio(page);
    throw new Error('Formulário de cadastro não encontrado em urlCadastro');
  }

  const custom = construtora.seletoresCustomizados.cadastro ?? {};
  const mapa = await mapearFormulario({
    id: construtora.id,
    finalidade: 'cadastro',
    campos: formulario.campos,
    chaves: CHAVES,
    precisaLLM: (m) => {
      const usados = new Set(Object.values(m));
      return formulario.campos.some((c) => c.obrigatorio && c.tipo !== 'radio' && !usados.has(c.i));
    },
  });

  const valores = { ...env.perfil, senha, confirmarSenha: senha };
  const faltando = [];
  const preenchidos = [];
  let ultimo;
  for (const chave of CHAVES.filter((c) => c !== 'termos')) {
    if (mapa[chave] === undefined && !custom[chave]) continue;
    const campo = formulario.campos.find((c) => c.i === mapa[chave]);
    if (!valores[chave]) {
      if (campo?.obrigatorio || custom[chave] || chave === 'senha') faltando.push(chave.toLowerCase().includes('senha') ? `${prefixo}_SENHA` : VARIAVEL(chave));
      continue;
    }
    const alvo = custom[chave] ? page.locator(custom[chave]).first() : localizar(page, mapa[chave]);
    if (await preencherCampo(alvo, chave, valores[chave])) {
      preenchidos.push(chave);
      ultimo = alvo;
    } else if (campo?.obrigatorio) {
      faltando.push(`${VARIAVEL(chave)} (nenhuma opção da lista corresponde)`);
    }
  }
  const radio = formulario.campos.find((c) => c.tipo === 'radio' && semAcento(c.rotulo).includes(env.perfil.tipo));
  if (radio) await localizar(page, radio.i).check({ force: true });

  const conhecidos = new Set(Object.values(mapa));
  const desconhecidos = formulario.campos.filter((c) => c.obrigatorio && !['radio'].includes(c.tipo) && !conhecidos.has(c.i));
  if (faltando.length) throw new Error(`Dados obrigatórios ausentes no .env: ${[...new Set(faltando)].join(', ')}`);
  if (!ultimo) throw new Error('Nenhum campo do cadastro foi reconhecido');
  if (desconhecidos.length) {
    throw new IntervencaoNecessaria(`campos obrigatórios não reconhecidos: ${desconhecidos.map((c) => c.rotulo || c.placeholder || c.name || 'sem nome').join(', ')}`);
  }
  log.info(`Campos preenchidos: ${preenchidos.join(', ')}`);

  const termos = custom.termos ? page.locator(custom.termos).first() : mapa.termos === undefined ? null : localizar(page, mapa.termos);
  if (termos && env.aceitarTermos) await termos.check({ force: true });

  if (simular) {
    log.info(`Simulação: formulário preenchido e NÃO enviado. Tela: ${await capturarTela(page, `${construtora.id}-simulacao`)}`);
    return null;
  }
  if (termos && !env.aceitarTermos) {
    throw new IntervencaoNecessaria('há termos a aceitar. Leia no site e defina ONBOARDING_ACEITAR_TERMOS=true para autorizar');
  }
  await exigirSemDesafio(page);

  const antes = page.url();
  await enviarFormulario(page, formulario, /cadastr|enviar|criar|registr|solicitar|submit/, custom.enviar, ultimo);
  await page.waitForTimeout(2500);
  await assentar(page);
  await exigirSemDesafio(page);

  const avisos = await mensagensDaPagina(page);
  const texto = semAcento(`${avisos} ${await page.evaluate(() => document.body.innerText)}`);
  const formularioAberto = await localizar(page, formulario.campos[0].i).isVisible().catch(() => false);
  const detalhe = avisos || 'sem mensagem do portal';

  if (/ja (esta |foi |possui )?cadastrad|ja existe|already (registered|exists)/.test(semAcento(avisos))) {
    throw new Error(`O portal informa que já existe cadastro: ${detalhe}`);
  }
  // O texto fixo da página ("sujeito à aprovação") não conta como sucesso enquanto o formulário continuar aberto.
  const sucesso = /sucesso|obrigad[oa]|recebemos|em analise|cadastro (enviado|realizado|recebido)/.test(formularioAberto ? semAcento(avisos) : texto);
  if (!sucesso && formularioAberto && page.url() === antes) throw new Error(`Cadastro não confirmado pelo portal: ${detalhe}`);

  if (construtora.requerAprovacao) return { status: 'pendente_aprovacao', motivo: sucesso ? detalhe : 'enviado, sem confirmação explícita do portal' };
  return { status: 'ativo', motivo: detalhe };
}

/** Executa o cadastro assistido em todas as construtoras indicadas, uma falha não afeta as demais. */
export async function executarOnboarding(browser, construtoras, { simular = false, forcar = false, aguardar = async () => {} } = {}) {
  const resultados = [];
  let primeira = true;
  for (const construtora of construtoras) {
    const log = criarLogger(construtora.id);
    if (!construtora.urlCadastro) {
      log.info('Sem urlCadastro: nada a fazer');
      continue;
    }
    const atual = lerStatus(construtora.id);
    if (!forcar && ['ativo', 'pendente_aprovacao'].includes(atual?.status)) {
      log.info(`Já está "${atual.status}": pulando (use --forcar para reenviar)`);
      continue;
    }
    if (!primeira) await aguardar();
    primeira = false;

    let contexto;
    let page;
    try {
      contexto = await abrirContexto(browser, construtora);
      page = await contexto.newPage();
      const resultado = await cadastrar(page, construtora, { simular });
      if (!resultado) {
        resultados.push({ id: construtora.id, status: 'simulado' });
        continue;
      }
      if (resultado.status === 'ativo') await salvarSessao(contexto, construtora.id);
      salvarStatus(construtora.id, resultado.status, resultado.motivo);
      const tela = await capturarTela(page, `${construtora.id}-cadastro`);
      log.info(`Cadastro: ${resultado.status} (${resultado.motivo}). Tela: ${tela}`);
      resultados.push({ id: construtora.id, ...resultado });
    } catch (erro) {
      const status = erro instanceof IntervencaoNecessaria ? 'aguardando_captcha' : 'erro';
      const motivo = erro.message.split('\n')[0];
      const tela = page ? await capturarTela(page, `${construtora.id}-cadastro`) : null;
      if (!simular) salvarStatus(construtora.id, status, motivo);
      log.aviso(`Cadastro ${status}: ${motivo}${tela ? `. Tela: ${tela}` : ''}`);
      resultados.push({ id: construtora.id, status, motivo });
    } finally {
      await contexto?.close().catch(() => {});
    }
  }
  const pendencias = resultados.filter((r) => ['aguardando_captcha', 'erro'].includes(r.status));
  if (pendencias.length) await notificar(`Cadastros que precisam de você:\n${pendencias.map((r) => `- ${r.id}: ${r.motivo}`).join('\n')}`);
  return resultados;
}
