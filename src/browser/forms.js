import crypto from 'node:crypto';
import { lerDados, salvarDados } from '../storage/manifest.js';
import { tentarLLM } from '../llm/provider.js';

export const semAcento = (t) => String(t ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

/**
 * Lista os formulários visíveis. Cada campo e botão recebe um atributo data-rt-id,
 * então funciona mesmo em sites cujos inputs não têm name nem id.
 */
export async function lerFormularios(page) {
  return page.evaluate(() => {
    const visivel = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const limpar = (t) => (t ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
    const rotulo = (el) => {
      const porId = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).map((id) => id && document.getElementById(id)?.innerText);
      let texto = el.labels?.[0]?.innerText || el.getAttribute('aria-label') || porId.filter(Boolean).join(' ');
      if (!texto && el.previousElementSibling && !el.previousElementSibling.matches('input,select,textarea,button')) {
        texto = el.previousElementSibling.innerText;
      }
      if (!texto && el.parentElement?.querySelectorAll('input,select,textarea').length === 1) texto = el.parentElement.innerText;
      return limpar(texto);
    };

    let contador = 0;
    document.querySelectorAll('[data-rt-id]').forEach((el) => el.removeAttribute('data-rt-id'));
    const marcar = (el) => {
      el.setAttribute('data-rt-id', String(contador));
      return contador++;
    };

    const grupos = new Map();
    const grupo = (el) => {
      const dono = el.form ?? document.body;
      if (!grupos.has(dono)) grupos.set(dono, { campos: [], botoes: [] });
      return grupos.get(dono);
    };

    const ignorados = ['hidden', 'submit', 'button', 'image', 'reset', 'file', 'search'];
    for (const el of document.querySelectorAll('input, select, textarea')) {
      const marcavel = ['checkbox', 'radio'].includes(el.type);
      // Checkbox estilizado costuma esconder o input e mostrar só o rótulo.
      if (ignorados.includes(el.type) || el.disabled || !(visivel(el) || (marcavel && el.labels?.[0] && visivel(el.labels[0])))) continue;
      grupo(el).campos.push({
        i: marcar(el),
        tag: el.tagName.toLowerCase(),
        tipo: el.type,
        name: el.name || '',
        id: el.id || '',
        rotulo: rotulo(el),
        placeholder: limpar(el.placeholder),
        autocomplete: el.autocomplete || '',
        obrigatorio: el.required || el.getAttribute('aria-required') === 'true' || /\*\s*$/.test(rotulo(el) || el.placeholder || ''),
        opcoes: el.tagName === 'SELECT' ? [...el.options].slice(0, 60).map((o) => limpar(o.text)) : undefined,
      });
    }
    for (const el of document.querySelectorAll('button, input[type=submit], input[type=image], [role=button]')) {
      if (!visivel(el)) continue;
      grupo(el).botoes.push({ i: marcar(el), submit: el.type === 'submit' || el.type === 'image', texto: limpar(el.innerText || el.value) });
    }
    return [...grupos.values()].filter((g) => g.campos.length);
  });
}

const REGRAS = [
  ['cnpj', /\bcnpj\b/],
  ['cpf', /\bcpf\b/],
  ['creci', /creci/],
  ['email', /e ?mail/],
  ['telefone', /whats ?app|celular|telefone|\b(fone|tel|cel|phone|mobile)\b/],
  ['imobiliaria', /imobiliaria|razao social|empresa|company/],
  ['cep', /\bcep\b|postal/],
  ['endereco', /endereco|logradouro|\brua\b|address/],
  ['cidade', /cidade|municipio|\bcity\b/],
  ['uf', /\b(uf|estado)\b/],
  ['site', /\b(site|website)\b/],
  ['nome', /\b(nome|name|fullname)\b/],
];

/** Mapeamento por palavras-chave, sem LLM. Devolve { chave: i }. */
export function mapearPorHeuristica(campos, finalidade) {
  const mapa = {};
  const definir = (chave, i) => {
    mapa[chave] ??= i;
  };
  for (const c of campos) {
    const descricao = semAcento(`${c.rotulo} ${c.placeholder} ${c.name} ${c.id} ${c.autocomplete}`).replace(/[-_[\]().*:]+/g, ' ');
    if (c.tipo === 'password') {
      if (/confirm|repita|repetir|novamente/.test(descricao) || mapa.senha !== undefined) definir('confirmarSenha', c.i);
      else definir('senha', c.i);
    } else if (c.tipo === 'checkbox') {
      if (/termo|aceit|concord|politica|privacidade|lgpd|acceptance/.test(descricao)) definir('termos', c.i);
    } else if (c.tipo === 'radio') {
      continue;
    } else if (c.tag === 'select' && c.opcoes.some((o) => /corretor/.test(semAcento(o))) && c.opcoes.some((o) => /imobiliaria/.test(semAcento(o)))) {
      definir('tipo', c.i);
    } else if (finalidade === 'login') {
      if (['text', 'email', 'tel', 'number'].includes(c.tipo)) definir('usuario', c.i);
    } else {
      const regra = c.tipo === 'email' ? 'email' : REGRAS.find(([, padrao]) => padrao.test(descricao))?.[0];
      if (regra) definir(regra, c.i);
    }
  }
  return mapa;
}

/** Só permite combinações seguras: senha apenas em campo de senha, termos apenas em checkbox. */
function mapaSeguro(mapa, campos) {
  const porIndice = new Map(campos.map((c) => [c.i, c]));
  return Object.fromEntries(
    Object.entries(mapa).filter(([chave, i]) => {
      const tipo = porIndice.get(i)?.tipo;
      if (!tipo) return false;
      const campoSenha = tipo === 'password';
      return (chave === 'senha' || chave === 'confirmarSenha') === campoSenha && (chave === 'termos') === (tipo === 'checkbox');
    }),
  );
}

/**
 * Mapeia um formulário: heurística primeiro e LLM só para o que faltar.
 * O resultado da LLM fica salvo por "impressão digital" do formulário; quando o
 * layout muda, a impressão muda e o mapeamento é refeito.
 */
export async function mapearFormulario({ id, finalidade, campos, chaves, precisaLLM }) {
  const heuristico = mapaSeguro(mapearPorHeuristica(campos, finalidade), campos);
  if (!precisaLLM(heuristico)) return heuristico;

  const base = campos[0].i;
  const impressao = crypto
    .createHash('sha256')
    .update(JSON.stringify(campos.map(({ i, ...resto }) => resto)))
    .digest('hex')
    .slice(0, 16);
  const cache = lerDados('mapeamentos.json', {});
  const chaveCache = `${id}:${finalidade}`;

  let relativo = cache[chaveCache]?.impressao === impressao ? cache[chaveCache].mapa : null;
  if (!relativo) {
    const doLLM = await tentarLLM(`mapear formulário de ${finalidade}`, (llm) => llm.mapSelectors({ finalidade, campos, chaves }));
    if (!doLLM) return heuristico;
    relativo = Object.fromEntries(Object.entries(mapaSeguro(doLLM, campos)).map(([k, i]) => [k, i - base]));
    cache[chaveCache] = { impressao, mapa: relativo };
    salvarDados('mapeamentos.json', cache);
  }

  const combinado = { ...heuristico };
  const usados = new Set(Object.values(heuristico));
  for (const [chave, deslocamento] of Object.entries(relativo)) {
    const i = deslocamento + base;
    if (combinado[chave] === undefined && !usados.has(i)) {
      combinado[chave] = i;
      usados.add(i);
    }
  }
  return mapaSeguro(combinado, campos);
}

export const localizar = (page, i) => page.locator(`[data-rt-id="${i}"]`);

const MASCARADOS = new Set(['telefone', 'cpf', 'cnpj', 'cep']);

/** Preenche um campo de texto, select ou checkbox. Devolve false quando não há opção compatível. */
export async function preencherCampo(alvo, chave, valor) {
  const tag = await alvo.evaluate((el) => el.tagName);
  if (tag === 'SELECT') {
    const procurado = semAcento(valor);
    const opcoes = await alvo.locator('option').allTextContents();
    const indice = opcoes.findIndex((o) => semAcento(o).trim() === procurado);
    const escolhido = indice >= 0 ? indice : opcoes.findIndex((o) => semAcento(o).includes(procurado));
    if (escolhido < 0) return false;
    await alvo.selectOption({ index: escolhido });
    return true;
  }
  if (MASCARADOS.has(chave)) {
    await alvo.fill('');
    await alvo.pressSequentially(valor.replace(/\D/g, ''), { delay: 40 });
  } else {
    await alvo.fill(valor);
  }
  return true;
}

/** Clica no botão de envio do formulário ou, se não houver, tecla Enter. */
export async function enviarFormulario(page, formulario, padraoTexto, seletor, ultimoCampo) {
  if (seletor) {
    await page.locator(seletor).first().click();
    return;
  }
  const botao = formulario.botoes.find((b) => padraoTexto.test(semAcento(b.texto))) ?? formulario.botoes.find((b) => b.submit);
  if (botao) await localizar(page, botao.i).click();
  else await ultimoCampo.press('Enter');
}
