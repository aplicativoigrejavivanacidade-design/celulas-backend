const express = require("express");
const cors = require("cors");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 10000;

app.use(cors());
app.use(express.json({limit:"1mb"}));
// Arquivos estáticos públicos devem ser servidos pelo frontend, não pelo backend.
// app.use(express.static(__dirname));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

/* ================================
   NORMALIZAÇÃO
================================ */
function normalizarTexto(valor) {
  return String(valor || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ç/gi, "c")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function normalizarNomeCelula(valor) {
  const texto = normalizarTexto(valor);
  if (!texto) return "";
  return texto.replace(/^CELULA\s*/i, "").trim();
}

function montarNomeCelulaExibicao(valor) {
  const base = normalizarNomeCelula(valor);
  return base ? `CÉLULA ${base}` : "";
}

function somenteDigitos(valor) {
  return String(valor || "").replace(/\D/g, "");
}

function normalizarTelefoneBR(valor) {
  let digitos = somenteDigitos(valor);
  if (digitos.startsWith("55") && digitos.length > 11) digitos = digitos.slice(2);
  if (![10, 11].includes(digitos.length)) return "";
  const ddd = digitos.slice(0, 2);
  const numero = digitos.slice(2);
  return numero.length === 9
    ? `(${ddd}) ${numero.slice(0, 5)}-${numero.slice(5)}`
    : `(${ddd}) ${numero.slice(0, 4)}-${numero.slice(4)}`;
}

function hojeISO() {
  const agora = new Date();
  return `${agora.getFullYear()}-${String(agora.getMonth()+1).padStart(2,"0")}-${String(agora.getDate()).padStart(2,"0")}`;
}

function diasDesde(dataIso) {
  const a = new Date(`${dataIso}T12:00:00`);
  const b = new Date(`${hojeISO()}T12:00:00`);
  return Math.floor((b - a) / 86400000);
}
function normalizarListaIds(valor) {
  if (Array.isArray(valor)) {
    return valor
      .map((item) => String(item || "").trim())
      .filter(Boolean);
  }

  if (typeof valor === "string" && valor.trim()) {
    try {
      const parsed = JSON.parse(valor);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item || "").trim()).filter(Boolean);
      }
    } catch (_) {
      return valor.split(",").map((item) => String(item || "").trim()).filter(Boolean);
    }
  }

  return [];
}

function serializarListaIds(valor) {
  return JSON.stringify(normalizarListaIds(valor));
}


function obterCelulaUsuarioPayload(body = {}) {
  return (
    body.celula ??
    body.celulaUsuario ??
    body.celulaVinculada ??
    body.celula_usuario ??
    ""
  );
}

function normalizarNivelUsuario(valor) {
  const nivel = normalizarTexto(valor || "lider");
  if (nivel === "ADMIN") return "admin";
  if (nivel === "SUPERVISOR") return "supervisor";
  return "lider";
}

/* ================================
   GARANTIR TABELAS
================================ */
// Usuários v1.1: não executar migrações gerais no banco compartilhado.
// A estrutura deve ser preparada por migração revisada, em etapa separada.
async function garantirTabelas() {
  const requisitos = {
    usuarios: ["id", "nome", "usuario", "senha", "nivel", "celula", "ativo"],
    sessoes_usuarios: ["token_hash", "usuario_id", "ultimo_acesso"],
    celulas: ["id", "nome"]
  };
  for (const [tabela, colunas] of Object.entries(requisitos)) {
    const resultado = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1
    `, [tabela]);
    const presentes = new Set(resultado.rows.map(r => r.column_name));
    const ausentes = colunas.filter(c => !presentes.has(c));
    if (ausentes.length) throw new Error(`Banco não preparado: ${tabela} (${ausentes.join(", ")}). Não foi feita nenhuma alteração automática.`);
  }
}

/* ================================
   ADMIN
================================ */
async function criarAdmin() {
  // Nunca modificar um administrador existente automaticamente.
  const result = await pool.query("SELECT id FROM usuarios WHERE usuario = $1", ["admin"]);
  if (result.rows.length) return;
  const senha = process.env.ADMIN_INITIAL_PASSWORD || "";
  if (senha.length < 16) throw new Error("ADMIN_INITIAL_PASSWORD deve ter pelo menos 16 caracteres.");
  const hash = gerarHashSenha(senha);
  await pool.query(
    "INSERT INTO usuarios (nome, usuario, senha, nivel, celula, ativo) VALUES ($1,$2,$3,$4,$5,TRUE)",
    ["Administrador", "admin", hash, "admin", ""]
  );
  console.log("Administrador inicial criado com senha protegida.");
}

/* ================================
   APOIOS DE VALIDAÇÃO
================================ */
async function obterCelulaPorId(id) {
  const result = await pool.query("SELECT * FROM celulas WHERE id = $1", [id]);
  return result.rows[0] || null;
}

async function obterMembroPorId(id) {
  const result = await pool.query("SELECT * FROM membros WHERE id = $1", [id]);
  return result.rows[0] || null;
}

async function validarExclusaoMembro(membroId) {
  const membro = await obterMembroPorId(membroId);

  if (!membro) {
    return { ok: false, status: 404, erro: "Membro não encontrado." };
  }

  if (String(membro.celula || "").trim()) {
    return {
      ok: false,
      status: 400,
      erro: `Este membro está vinculado à ${membro.celula}. Remova o vínculo na tela de Células antes de excluir.`
    };
  }

  const lider = await pool.query(
    "SELECT nome FROM celulas WHERE lider_celula = $1 LIMIT 1",
    [String(membroId)]
  );

  if (lider.rows.length > 0) {
    return {
      ok: false,
      status: 400,
      erro: `Este membro está vinculado como líder da ${lider.rows[0].nome}. Remova o vínculo antes de excluir.`
    };
  }

  const anfitriao = await pool.query(
    "SELECT nome FROM celulas WHERE anfitriao = $1 LIMIT 1",
    [String(membroId)]
  );

  if (anfitriao.rows.length > 0) {
    return {
      ok: false,
      status: 400,
      erro: `Este membro está vinculado como anfitrião da ${anfitriao.rows[0].nome}. Remova o vínculo antes de excluir.`
    };
  }

  const presencas = await pool.query(
    "SELECT COUNT(*)::int AS total FROM presencas WHERE membro_id = $1",
    [membroId]
  );

  if ((presencas.rows[0]?.total || 0) > 0) {
    return {
      ok: false,
      status: 400,
      erro: "Este membro possui registros de presença. Remova primeiro os vínculos de presença antes de excluir."
    };
  }

  return { ok: true, membro };
}

async function validarExclusaoCelula(celulaId) {
  const celula = await obterCelulaPorId(celulaId);

  if (!celula) {
    return { ok: false, status: 404, erro: "Célula não encontrada." };
  }

  const membrosVinculados = await pool.query(
    "SELECT COUNT(*)::int AS total FROM membros WHERE celula = $1",
    [celula.nome]
  );

  if ((membrosVinculados.rows[0]?.total || 0) > 0) {
    return {
      ok: false,
      status: 400,
      erro: `A ${celula.nome} possui membros vinculados. Remova os vínculos na tela de Células antes de excluir.`
    };
  }

  const presencasComCelula = await pool.query(
    `
    SELECT COUNT(*)::int AS total
    FROM presencas p
    INNER JOIN membros m ON m.id = p.membro_id
    WHERE m.celula = $1
    `,
    [celula.nome]
  );

  if ((presencasComCelula.rows[0]?.total || 0) > 0) {
    return {
      ok: false,
      status: 400,
      erro: `A ${celula.nome} possui histórico de presenças/relatórios. Não é possível excluir. Use a opção de inativar célula.`
    };
  }

  return { ok: true, celula };
}

/* ================================
   ROTAS BÁSICAS
================================ */
app.get("/", (req, res) => {
  res.json({ sistema: "+Células API", status: "ONLINE" });
});

app.get("/status", (req, res) => {
  res.json({
    ok: true,
    sistema: "+Células Backend V36 | Organizações v0.5 | Unidades v0.5 TESTE",
    status: "ONLINE"
  });
});

/* ================================
   LOGIN
================================ */
// Hash de senha scrypt com salt aleatório; senhas legadas são atualizadas no login.
function gerarHashSenha(senha) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(senha, salt, 64).toString("hex");
  return `scrypt:${salt}:${hash}`;
}
function verificarSenha(senha, armazenada) {
  const texto = String(armazenada || "");
  if (!texto.startsWith("scrypt:")) {
    const a = Buffer.from(String(senha)); const b = Buffer.from(texto);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  const partes = texto.split(":");
  if (partes.length !== 3 || !/^[a-f0-9]{32}$/.test(partes[1]) || !/^[a-f0-9]{128}$/.test(partes[2])) return false;
  const esperado = Buffer.from(partes[2], "hex");
  const obtido = crypto.scryptSync(senha, partes[1], 64);
  return crypto.timingSafeEqual(esperado, obtido);
}
/* Usuários v1.1 — sessões por inatividade, sem limite absoluto. */
const SESSION_IDLE_MINUTES = 15;
const SESSION_IDLE_MS = SESSION_IDLE_MINUTES * 60 * 1000;
function hashToken(token) { return crypto.createHash("sha256").update(token).digest("hex"); }
async function exigirSessao(req, res, next) {
  try {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!/^[a-f0-9]{64}$/.test(token)) return res.status(401).json({ erro: "Sessão inválida. Entre novamente." });
    const hash = hashToken(token);
    const r = await pool.query(`
      SELECT s.usuario_id, u.nivel, u.ativo,
             EXTRACT(EPOCH FROM (NOW() - s.ultimo_acesso)) * 1000 AS inativo_ms
      FROM sessoes_usuarios s JOIN usuarios u ON u.id=s.usuario_id
      WHERE s.token_hash=$1`, [hash]);
    const u = r.rows[0];
    if (!u || u.ativo !== true || Number(u.inativo_ms) >= SESSION_IDLE_MS) {
      await pool.query("DELETE FROM sessoes_usuarios WHERE token_hash=$1", [hash]);
      return res.status(401).json({ erro: "Sessão encerrada por inatividade ou revogação." });
    }
    await pool.query("UPDATE sessoes_usuarios SET ultimo_acesso=NOW() WHERE token_hash=$1", [hash]);
    req.usuarioAutenticado = { id: u.usuario_id, nivel: u.nivel };
    next();
  } catch (erro) { console.error("Autorização:", erro.message); res.status(500).json({ erro: "Erro ao verificar sessão." }); }
}
function exigirAdminOuSupervisor(req, res, next) {
  if (!["admin", "supervisor"].includes(req.usuarioAutenticado?.nivel)) return res.status(403).json({erro:"Acesso não autorizado."});
  next();
}
function exigirAdmin(req, res, next) {
  if (req.usuarioAutenticado?.nivel !== "admin") return res.status(403).json({ erro: "Acesso exclusivo de administrador." });
  req.adminId = req.usuarioAutenticado.id;
  next();
}
app.post("/login", async (req, res) => {
  try {
    const { usuario, senha } = req.body;

    const result = await pool.query(
      `
      SELECT
        id,
        nome,
        usuario,
        senha,
        nivel,
        COALESCE(celula, '') AS celula, ativo
      FROM usuarios
      WHERE usuario = $1 AND ativo = TRUE
      `,
      [String(usuario || "").trim().toLowerCase()]
    );

    if (result.rows.length === 0 || !verificarSenha(String(senha || "").trim(), result.rows[0].senha)) {
      return res.status(401).json({
        sucesso: false,
        erro: "Usuário ou senha inválidos."
      });
    }

    if (!String(result.rows[0].senha || "").startsWith("scrypt:")) {
      await pool.query("UPDATE usuarios SET senha=$1 WHERE id=$2 AND senha=$3", [gerarHashSenha(String(senha || "").trim()), result.rows[0].id, result.rows[0].senha]);
    }
    const { senha: _senha, ...usuarioSeguro } = result.rows[0];
    const token = crypto.randomBytes(32).toString("hex");
    await pool.query("INSERT INTO sessoes_usuarios(token_hash,usuario_id) VALUES($1,$2)", [hashToken(token), usuarioSeguro.id]);
    return res.json({ sucesso: true, usuario: usuarioSeguro, token });
  } catch (erro) {
    console.error("Erro no login:", erro.message);
    return res.status(500).json({
      sucesso: false,
      erro: "Erro no login."
    });
  }
});

/* ================================
   GEOCODIFICAÇÃO
================================ */
// Protege todas as rotas declaradas abaixo, exceto o login e o status públicos.
// Integração financeira: desativada por padrão, somente ambiente autorizado.
app.use('/financeiro', (req,res,next) => {
  if (process.env.FINANCEIRO_ATIVO !== 'true') return res.status(404).json({erro:'Financeiro não ativado.'});
  next();
});
app.use(exigirSessao);
if (process.env.FINANCEIRO_ATIVO === 'true') {
  app.use('/financeiro', require('./financeiro/router').criarFinanceiro(pool).router);
}
// Renovação autenticada, sujeita à mesma verificação de inatividade de 15 minutos.
// Não cria sessão nova nem aceita token expirado.
app.post("/sessao/continuar", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ sucesso: true, inatividade_minutos: SESSION_IDLE_MINUTES });
});

app.post("/logout", async (req,res) => {
  const token=String(req.headers.authorization||"").replace(/^Bearer\s+/i, "");
  await pool.query("DELETE FROM sessoes_usuarios WHERE token_hash=$1", [hashToken(token)]);
  res.json({ok:true});
});

app.post("/geolocalizacao", async (req, res) => {
  try {
    const {
      cep,
      rua,
      numero,
      bairro,
      cidade,
      estado
    } = req.body || {};

    const cepLimpo = String(cep || "").replace(/\D/g, "").trim();

    const tentativas = [];

    const principal = [
      String(numero || "").trim(),
      String(rua || "").trim(),
      String(bairro || "").trim(),
      String(cidade || "").trim(),
      String(estado || "").trim(),
      cepLimpo
    ].filter(Boolean).join(", ");

    if (principal) tentativas.push(principal);

    const semNumero = [
      String(rua || "").trim(),
      String(bairro || "").trim(),
      String(cidade || "").trim(),
      String(estado || "").trim(),
      cepLimpo
    ].filter(Boolean).join(", ");

    if (semNumero && semNumero !== principal) tentativas.push(semNumero);

    const soCepCidade = [
      cepLimpo,
      String(cidade || "").trim(),
      String(estado || "").trim(),
      "Brasil"
    ].filter(Boolean).join(", ");

    if (soCepCidade) tentativas.push(soCepCidade);

    for (const tentativa of tentativas) {
      const url = new URL("https://nominatim.openstreetmap.org/search");
      url.searchParams.set("format", "json");
      url.searchParams.set("limit", "1");
      url.searchParams.set("countrycodes", "br");
      url.searchParams.set("q", tentativa);

      const resposta = await fetch(url.toString(), {
        headers: {
          "User-Agent": "mais-celulas/1.0",
          "Accept-Language": "pt-BR"
        }
      });

      const dados = await resposta.json();

      if (Array.isArray(dados) && dados.length > 0) {
        const lat = Number(dados[0].lat).toFixed(6);
        const lon = Number(dados[0].lon).toFixed(6);

        return res.json({
          ok: true,
          geolocalizacao: `${lat}, ${lon}`
        });
      }
    }

    return res.status(404).json({
      ok: false,
      erro: "Não foi possível gerar a geolocalização."
    });
  } catch (erro) {
    console.error("Erro ao gerar geolocalização:", erro.message);
    return res.status(500).json({
      ok: false,
      erro: "Erro ao gerar geolocalização."
    });
  }
});

/* ================================
   DEBUG USUÁRIOS
================================ */

/* ================================
   USUÁRIOS v1.1 — consultas sob demanda
================================ */
app.get("/usuarios", exigirAdmin, async (req,res) => {
  try {
    const nome = String(req.query.nome || "").trim();
    const nivel = String(req.query.nivel || "").trim().toLowerCase();
    const status = String(req.query.status || "todos").toLowerCase();
    const params = []; const cond = [];
    if (nome) { params.push(`%${nome}%`); cond.push(`(nome ILIKE $${params.length} OR usuario ILIKE $${params.length})`); }
    if (nivel) { params.push(nivel); cond.push(`nivel = $${params.length}`); }
    if (status === "ativos") cond.push("ativo = TRUE");
    if (status === "inativos") cond.push("ativo = FALSE");
    const sql = `SELECT id,nome,usuario,nivel,COALESCE(celula,'') AS celula,ativo FROM usuarios ${cond.length ? 'WHERE '+cond.join(' AND ') : ''} ORDER BY nome ASC,id DESC`;
    res.json((await pool.query(sql,params)).rows);
  } catch(e) { console.error("Consultar usuários:",e.message);res.status(500).json({erro:"Erro ao consultar usuários."}); }
});
app.get("/usuarios/:id", exigirAdmin, async (req,res) => {
  try { const r=await pool.query("SELECT id,nome,usuario,nivel,COALESCE(celula,'') AS celula,ativo FROM usuarios WHERE id=$1",[req.params.id]);
    if(!r.rowCount)return res.status(404).json({erro:"Usuário não encontrado."});res.json(r.rows[0]);
  } catch(e){res.status(500).json({erro:"Erro ao consultar usuário."});}
});
app.post("/usuarios", exigirAdmin, async(req,res)=>{
  try {
    const nome=normalizarTexto(req.body.nome),usuario=String(req.body.usuario||"").trim().toLowerCase(),senha=String(req.body.senha||"").trim();
    const nivel=normalizarNivelUsuario(req.body.nivel),celula=montarNomeCelulaExibicao(obterCelulaUsuarioPayload(req.body));
    if(!nome||!usuario||!senha)return res.status(400).json({erro:"Preencha nome, usuário e senha."});
    if(nivel==="lider"&&!celula)return res.status(400).json({erro:"Selecione a célula do líder."});
    const r=await pool.query("INSERT INTO usuarios(nome,usuario,senha,nivel,celula,ativo) VALUES($1,$2,$3,$4,$5,TRUE) RETURNING id,nome,usuario,nivel,celula,ativo",[nome,usuario,gerarHashSenha(senha),nivel,nivel==="lider"?celula:""]);
    res.json({ok:true,usuario:r.rows[0]});
  }catch(e){res.status(e.code==="23505"?409:500).json({erro:e.code==="23505"?"Este login já existe.":"Erro ao cadastrar usuário."});}
});
app.put("/usuarios/:id", exigirAdmin, async(req,res)=>{
  try {
    const id=Number(req.params.id),nome=normalizarTexto(req.body.nome),usuario=String(req.body.usuario||"").trim().toLowerCase();
    const senha=String(req.body.senha||"").trim(),nivel=normalizarNivelUsuario(req.body.nivel),celula=montarNomeCelulaExibicao(obterCelulaUsuarioPayload(req.body));
    if(!nome||!usuario)return res.status(400).json({erro:"Preencha nome e usuário."});
    if(nivel==="lider"&&!celula)return res.status(400).json({erro:"Selecione a célula do líder."});
    const atual=(await pool.query("SELECT * FROM usuarios WHERE id=$1",[id])).rows[0];
    if(!atual)return res.status(404).json({erro:"Usuário não encontrado."});
    if(atual.usuario==="admin"&&(usuario!=="admin"||nivel!=="admin"))return res.status(400).json({erro:"Não altere o login ou nível do administrador principal."});
    if(atual.nivel==="admin"&&nivel!=="admin") {
      const r=await pool.query("SELECT COUNT(*)::int AS total FROM usuarios WHERE nivel='admin' AND ativo=TRUE AND id<>$1",[id]);
      if(!r.rows[0].total)return res.status(400).json({erro:"Não é permitido remover o último administrador ativo."});
      if(id===req.adminId)return res.status(400).json({erro:"Não altere seu próprio nível de administrador."});
    }
    const r=await pool.query("UPDATE usuarios SET nome=$1,usuario=$2,senha=CASE WHEN $3='' THEN senha ELSE $3 END,nivel=$4,celula=$5 WHERE id=$6 RETURNING id,nome,usuario,nivel,celula,ativo",[nome,usuario,senha ? gerarHashSenha(senha) : "",nivel,nivel==="lider"?celula:"",id]);
    await pool.query("DELETE FROM sessoes_usuarios WHERE usuario_id=$1", [id]);
    res.json({ok:true,usuario:r.rows[0]});
  }catch(e){res.status(e.code==="23505"?409:500).json({erro:e.code==="23505"?"Este login já existe.":"Erro ao atualizar usuário."});}
});
app.post("/usuarios/:id/situacao", exigirAdmin, async(req,res)=>{
  try {
    const id=Number(req.params.id),ativo=req.body.ativo;
    if(typeof ativo!=="boolean")return res.status(400).json({erro:"Situação inválida."});
    if(id===req.adminId&&!ativo)return res.status(400).json({erro:"Não é possível inativar seu próprio acesso."});
    const u=(await pool.query("SELECT id,usuario,nivel,ativo FROM usuarios WHERE id=$1",[id])).rows[0];
    if(!u)return res.status(404).json({erro:"Usuário não encontrado."});
    if(u.usuario==="admin"&&!ativo)return res.status(400).json({erro:"Administrador principal não pode ser inativado."});
    if(u.nivel==="admin"&&!ativo){const c=await pool.query("SELECT COUNT(*)::int AS total FROM usuarios WHERE nivel='admin' AND ativo=TRUE AND id<>$1",[id]);if(!c.rows[0].total)return res.status(400).json({erro:"Último administrador ativo não pode ser inativado."});}
    await pool.query("UPDATE usuarios SET ativo=$1 WHERE id=$2",[ativo,id]);
    if (!ativo) await pool.query("DELETE FROM sessoes_usuarios WHERE usuario_id=$1",[id]);
    res.json({ok:true,mensagem:ativo?"Usuário ativado.":"Usuário inativado."});
  }catch(e){res.status(500).json({erro:"Erro ao alterar situação."});}
});
app.delete("/usuarios/:id", exigirAdmin, async(req,res)=>{
  try {
    const id=Number(req.params.id);if(id===req.adminId)return res.status(400).json({erro:"Não é possível excluir seu próprio acesso."});
    const u=(await pool.query("SELECT * FROM usuarios WHERE id=$1",[id])).rows[0];
    if(!u)return res.status(404).json({erro:"Usuário não encontrado."});
    if(u.usuario==="admin")return res.status(400).json({erro:"Administrador principal não pode ser excluído."});
    // Sem tabela de auditoria de autoria de registros, não é possível provar ausência de histórico.
    return res.status(409).json({erro:"Exclusão bloqueada por segurança: ainda não existe rastreabilidade suficiente para comprovar ausência de registros vinculados. Utilize Inativar."});
  }catch(e){res.status(500).json({erro:"Erro ao verificar exclusão."});}
});

/* ================================
   MEMBROS
================================ */
app.get("/membros", async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM membros ORDER BY nome ASC, id DESC");
    res.json(result.rows);
  } catch (erro) {
    console.error("Erro ao buscar membros:", erro.message);
    res.status(500).json({ erro: "Erro ao buscar membros" });
  }
});

app.get("/membros/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query("SELECT * FROM membros WHERE id = $1", [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ erro: "Membro não encontrado" });
    }

    res.json(result.rows[0]);
  } catch (erro) {
    console.error("Erro ao buscar membro:", erro.message);
    res.status(500).json({ erro: "Erro ao buscar membro" });
  }
});



app.post("/membros/visitante/:id/arquivar", exigirAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const dataArquivamento = String(req.body?.dataArquivamento || hojeISO()).slice(0, 10);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(dataArquivamento)) {
      return res.status(400).json({ erro: "Data de arquivamento inválida." });
    }

    const membroResult = await pool.query("SELECT * FROM membros WHERE id = $1", [id]);
    if (membroResult.rows.length === 0) return res.status(404).json({ erro: "Visitante não encontrado." });

    const membro = membroResult.rows[0];
    const origem = normalizarTexto(membro.origem_cadastro || "");
    const status = normalizarTexto(membro.status || "");
    if (origem !== "PRESENCA_VISITANTE" && status !== "VISITANTE" && status !== "VISITANTE ARQUIVADO") {
      return res.status(400).json({ erro: "Apenas visitantes podem ser arquivados por esta função." });
    }

    const dataCadastro = String(membro.data_cadastro || membro.created_at || "").slice(0, 10);
    if (dataCadastro && dataArquivamento < dataCadastro) {
      return res.status(400).json({ erro: "O arquivamento não pode ser anterior ao primeiro cadastro do visitante." });
    }

    await pool.query(`
      UPDATE membros
      SET status = 'VISITANTE ARQUIVADO', data_arquivamento = $2, cadastro_completo = false
      WHERE id = $1
    `, [id, dataArquivamento]);

    res.json({ ok: true, dataArquivamento, mensagem: `Visitante arquivado a partir de ${dataArquivamento.split("-").reverse().join("/")}. O histórico anterior permanece disponível.` });
  } catch (erro) {
    console.error("Erro ao arquivar visitante:", erro.message);
    res.status(500).json({ erro: erro.message || "Erro ao arquivar visitante." });
  }
});


app.post("/membros/visitante", exigirAdmin, async (req, res) => {
  try {
    const { nome, telefone, celula, dataCadastro, observacoes } = req.body;
    const nomeTratado = normalizarTexto(nome);
    const telefoneTratado = normalizarTelefoneBR(telefone);
    const celulaTratada = montarNomeCelulaExibicao(celula || "");
    const dataCadastroTratada = String(dataCadastro || hojeISO()).slice(0, 10);

    if (!nomeTratado || !telefoneTratado || !celulaTratada) {
      return res.status(400).json({ erro: "Informe nome, telefone válido com DDD e célula para cadastrar o visitante." });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dataCadastroTratada) || dataCadastroTratada > hojeISO()) {
      return res.status(400).json({ erro: "A data de cadastro do visitante é inválida ou futura." });
    }

    const digitos = somenteDigitos(telefoneTratado);
    const duplicado = await pool.query(
      `SELECT id, nome FROM membros WHERE regexp_replace(COALESCE(telefone,''), '[^0-9]', '', 'g') = $1 LIMIT 1`,
      [digitos]
    );
    if (duplicado.rows.length) {
      return res.status(409).json({ erro: `Este telefone já está cadastrado para ${duplicado.rows[0].nome || "outra pessoa"}.` });
    }

    await pool.query(`
      INSERT INTO membros (
        nome, telefone, email, documento, celula, nascimento, status,
        cep, rua, numero, complemento, bairro, cidade, estado, observacoes,
        data_cadastro, origem_cadastro, cadastro_completo, data_arquivamento
      ) VALUES (
        $1,$2,'','',$3,'','VISITANTE',
        '','','','','','','',$4,
        $5,'PRESENCA_VISITANTE',false,NULL
      )
    `, [nomeTratado, telefoneTratado, celulaTratada, normalizarTexto(observacoes || `VISITANTE CADASTRADO PELA PRESENÇA EM ${dataCadastroTratada}`), dataCadastroTratada]);

    res.json({ ok: true, mensagem: "Visitante cadastrado com sucesso." });
  } catch (erro) {
    console.error("Erro ao cadastrar visitante:", erro.message);
    res.status(500).json({ erro: erro.message || "Erro ao cadastrar visitante." });
  }
});


app.post("/membros", exigirAdmin, async (req, res) => {
  try {
    const {
      nome, telefone, email, documento, nascimento, status, celula,
      cep, rua, numero, complemento, bairro,
      cidade, estado, observacoes, origemCadastro,
      dataCadastro, cadastroCompleto
    } = req.body;

    const nomeTratado = normalizarTexto(nome);
    const telefoneTratado = String(telefone || "").trim();
    const emailTratado = String(email || "").trim().toLowerCase();
    const documentoTratado = String(documento || "").replace(/\D/g, "");
    const celulaTratada = montarNomeCelulaExibicao(celula || "");
    const origemTratada = normalizarTexto(origemCadastro || "CADASTRO");
    const visitanteIncompleto = origemTratada === "PRESENCA_VISITANTE" || cadastroCompleto === false;
    const dataCadastroTratada = String(dataCadastro || new Date().toISOString().slice(0, 10)).slice(0, 10);

    if (!visitanteIncompleto && (!nomeTratado || !telefoneTratado || !emailTratado || !documentoTratado || !String(nascimento || "").trim() ||
        !normalizarTexto(status) || !String(cep || "").trim() || !normalizarTexto(rua) ||
        !normalizarTexto(numero) || !normalizarTexto(bairro) || !normalizarTexto(cidade) || !normalizarTexto(estado))) {
      return res.status(400).json({
        erro: "Preencha todos os campos obrigatórios. Apenas complemento e observações são opcionais."
      });
    }

    if (visitanteIncompleto && (!nomeTratado || !telefoneTratado || !celulaTratada)) {
      return res.status(400).json({
        erro: "Informe nome, telefone e célula para cadastrar o visitante."
      });
    }

    if (!visitanteIncompleto) {
      const duplicado = await pool.query(
        `
        SELECT id, nome FROM membros
        WHERE
          REGEXP_REPLACE(COALESCE(documento,''), '\\D', '', 'g') = $1
          OR LOWER(COALESCE(email,'')) = $2
        LIMIT 1
        `,
        [documentoTratado, emailTratado]
      );

      if (duplicado.rows.length > 0) {
        return res.status(400).json({
          erro: `Já existe um membro cadastrado com este documento ou e-mail: ${duplicado.rows[0].nome}`
        });
      }
    }

    await pool.query(`
      INSERT INTO membros (
        nome, telefone, email, documento, celula, nascimento, status,
        cep, rua, numero, complemento, bairro,
        cidade, estado, observacoes,
        data_cadastro, origem_cadastro, cadastro_completo
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18
      )
    `, [
      nomeTratado,
      telefoneTratado,
      emailTratado,
      documentoTratado,
      celulaTratada,
      String(nascimento || "").trim(),
      normalizarTexto(status || "ATIVO"),
      String(cep || "").trim(),
      normalizarTexto(rua),
      normalizarTexto(numero),
      normalizarTexto(complemento),
      normalizarTexto(bairro),
      normalizarTexto(cidade),
      normalizarTexto(estado),
      normalizarTexto(observacoes),
      dataCadastroTratada,
      origemTratada,
      visitanteIncompleto ? false : true
    ]);

    res.json({ ok: true });
  } catch (erro) {
    console.error("Erro ao salvar membro:", erro.message);
    res.status(500).json({ erro: erro.message || "Erro ao salvar membro" });
  }
});

app.put("/membros/:id", exigirAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      nome, telefone, email, documento, nascimento, status,
      cep, rua, numero, complemento, bairro,
      cidade, estado, observacoes
    } = req.body;

    const nomeTratado = normalizarTexto(nome);
    const telefoneTratado = String(telefone || "").trim();
    const emailTratado = String(email || "").trim().toLowerCase();
    const documentoTratado = String(documento || "").replace(/\D/g, "");

    if (!nomeTratado || !telefoneTratado || !emailTratado || !documentoTratado || !String(nascimento || "").trim() ||
        !normalizarTexto(status) || !String(cep || "").trim() || !normalizarTexto(rua) ||
        !normalizarTexto(numero) || !normalizarTexto(bairro) || !normalizarTexto(cidade) || !normalizarTexto(estado)) {
      return res.status(400).json({
        erro: "Preencha todos os campos obrigatórios. Apenas complemento e observações são opcionais."
      });
    }

    const atual = await pool.query("SELECT * FROM membros WHERE id = $1", [id]);

    if (atual.rows.length === 0) {
      return res.status(404).json({ erro: "Membro não encontrado" });
    }

    const duplicado = await pool.query(
      `
      SELECT id, nome FROM membros
      WHERE id <> $1
        AND (
          REGEXP_REPLACE(COALESCE(documento,''), '\\D', '', 'g') = $2
          OR LOWER(COALESCE(email,'')) = $3
        )
      LIMIT 1
      `,
      [id, documentoTratado, emailTratado]
    );

    if (duplicado.rows.length > 0) {
      return res.status(400).json({
        erro: `Já existe outro membro cadastrado com este documento ou e-mail: ${duplicado.rows[0].nome}`
      });
    }

    const celulaAtual = atual.rows[0].celula || "";

    await pool.query(`
      UPDATE membros SET
        nome = $1,
        telefone = $2,
        email = $3,
        documento = $4,
        celula = $5,
        nascimento = $6,
        status = $7,
        cep = $8,
        rua = $9,
        numero = $10,
        complemento = $11,
        bairro = $12,
        cidade = $13,
        estado = $14,
        observacoes = $15
      WHERE id = $16
    `, [
      nomeTratado,
      telefoneTratado,
      emailTratado,
      documentoTratado,
      celulaAtual,
      String(nascimento || "").trim(),
      normalizarTexto(status),
      String(cep || "").trim(),
      normalizarTexto(rua),
      normalizarTexto(numero),
      normalizarTexto(complemento),
      normalizarTexto(bairro),
      normalizarTexto(cidade),
      normalizarTexto(estado),
      normalizarTexto(observacoes),
      id
    ]);

    res.json({ ok: true });
  } catch (erro) {
    console.error("Erro ao atualizar membro:", erro.message);
    res.status(500).json({ erro: erro.message || "Erro ao atualizar membro" });
  }
});

app.delete("/membros/:id", exigirAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    const validacao = await validarExclusaoMembro(id);

    if (!validacao.ok) {
      return res.status(validacao.status).json({ erro: validacao.erro });
    }

    await pool.query("DELETE FROM membros WHERE id = $1", [id]);

    res.json({ ok: true });
  } catch (erro) {
    console.error("Erro ao excluir membro:", erro.message);
    res.status(500).json({ erro: "Erro ao excluir membro" });
  }
});

/* ================================
   CÉLULAS
================================ */
app.get("/celulas", async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM celulas ORDER BY nome ASC, id DESC");
    res.json(result.rows);
  } catch (erro) {
    console.error("Erro ao buscar células:", erro.message);
    res.status(500).json({ erro: "Erro ao buscar células" });
  }
});

app.get("/celulas/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query("SELECT * FROM celulas WHERE id = $1", [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ erro: "Célula não encontrada" });
    }

    res.json(result.rows[0]);
  } catch (erro) {
    console.error("Erro ao buscar célula:", erro.message);
    res.status(500).json({ erro: "Erro ao buscar célula" });
  }
});

app.post("/celulas", exigirAdmin, async (req, res) => {
  try {
    const {
      nomeCelula,
      diaSemana,
      horaReuniao,
      anfitriao,
      liderCelula,
      lideresTreinamento,
      cep,
      rua,
      numero,
      complemento,
      bairro,
      cidade,
      estado,
      geolocalizacao,
      membrosSelecionados,
      membrosRemovidos
    } = req.body;

    const nomeExibicao = montarNomeCelulaExibicao(nomeCelula);
    const nomeNormalizado = normalizarTexto(nomeExibicao);

    const existe = await pool.query(
      "SELECT * FROM celulas WHERE nome_normalizado = $1",
      [nomeNormalizado]
    );

    if (existe.rows.length > 0) {
      return res.status(400).json({ erro: "Célula já existe" });
    }

    const result = await pool.query(`
      INSERT INTO celulas (
        nome, nome_normalizado, dia_semana, hora, anfitriao, lider_celula, lideres_treinamento,
        cep, rua, numero, complemento, bairro, cidade, estado, geolocalizacao, ativo
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      RETURNING id
    `, [
      nomeExibicao,
      nomeNormalizado,
      normalizarTexto(diaSemana),
      String(horaReuniao || "").trim(),
      String(anfitriao || "").trim(),
      String(liderCelula || "").trim(),
      serializarListaIds(lideresTreinamento),
      String(cep || "").trim(),
      normalizarTexto(rua),
      normalizarTexto(numero),
      normalizarTexto(complemento),
      normalizarTexto(bairro),
      normalizarTexto(cidade),
      normalizarTexto(estado),
      String(geolocalizacao || "").trim(),
      true
    ]);

    if (Array.isArray(membrosSelecionados) && membrosSelecionados.length > 0) {
      for (const membroId of membrosSelecionados) {
        await pool.query(
          `
          UPDATE membros
          SET celula = $1
          WHERE id = $2
            AND (celula IS NULL OR celula = '' OR celula = $1)
          `,
          [nomeExibicao, membroId]
        );
      }
    }

    res.json({ ok: true, celulaId: result.rows[0].id });
  } catch (erro) {
    console.error("Erro ao salvar célula:", erro.message);
    res.status(500).json({ erro: "Erro ao salvar célula" });
  }
});

app.put("/celulas/:id", exigirAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      nomeCelula,
      diaSemana,
      horaReuniao,
      anfitriao,
      liderCelula,
      lideresTreinamento,
      cep,
      rua,
      numero,
      complemento,
      bairro,
      cidade,
      estado,
      geolocalizacao,
      membrosSelecionados,
      membrosRemovidos
    } = req.body;

    const atual = await pool.query("SELECT * FROM celulas WHERE id = $1", [id]);

    if (atual.rows.length === 0) {
      return res.status(404).json({ erro: "Célula não encontrada" });
    }

    const nomeAntigo = atual.rows[0].nome;
    const nomeExibicao = montarNomeCelulaExibicao(nomeCelula);
    const nomeNormalizado = normalizarTexto(nomeExibicao);

    const duplicada = await pool.query(
      "SELECT * FROM celulas WHERE nome_normalizado = $1 AND id <> $2",
      [nomeNormalizado, id]
    );

    if (duplicada.rows.length > 0) {
      return res.status(400).json({ erro: "Já existe outra célula com esse nome" });
    }

    await pool.query(`
      UPDATE celulas SET
        nome = $1,
        nome_normalizado = $2,
        dia_semana = $3,
        hora = $4,
        anfitriao = $5,
        lider_celula = $6,
        lideres_treinamento = $7,
        cep = $8,
        rua = $9,
        numero = $10,
        complemento = $11,
        bairro = $12,
        cidade = $13,
        estado = $14,
        geolocalizacao = $15
      WHERE id = $16
    `, [
      nomeExibicao,
      nomeNormalizado,
      normalizarTexto(diaSemana),
      String(horaReuniao || "").trim(),
      String(anfitriao || "").trim(),
      String(liderCelula || "").trim(),
      serializarListaIds(lideresTreinamento),
      String(cep || "").trim(),
      normalizarTexto(rua),
      normalizarTexto(numero),
      normalizarTexto(complemento),
      normalizarTexto(bairro),
      normalizarTexto(cidade),
      normalizarTexto(estado),
      String(geolocalizacao || "").trim(),
      id
    ]);

    await pool.query(
      "UPDATE membros SET celula = $1 WHERE celula = $2",
      [nomeExibicao, nomeAntigo]
    );

    if (Array.isArray(membrosSelecionados) && membrosSelecionados.length > 0) {
      for (const membroId of membrosSelecionados) {
        await pool.query(
          `
          UPDATE membros
          SET celula = $1
          WHERE id = $2
            AND (celula IS NULL OR celula = '' OR celula = $1)
          `,
          [nomeExibicao, membroId]
        );
      }
    }
    const membrosRemovidosTratados = Array.isArray(membrosRemovidos)
      ? membrosRemovidos.map(Number).filter(Boolean)
      : [];

    if (membrosRemovidosTratados.length > 0) {
      await pool.query(
        "UPDATE membros SET celula = '' WHERE id = ANY($1::int[])",
        [membrosRemovidosTratados]
      );
      console.log("Membros removidos da célula:", membrosRemovidosTratados);
    }


    res.json({ ok: true, celulaId: id });
  } catch (erro) {
    console.error("Erro ao atualizar célula:", erro.message);
    res.status(500).json({ erro: "Erro ao atualizar célula" });
  }
});

app.post("/celulas/:id/inativar", exigirAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    const celula = await obterCelulaPorId(id);
    if (!celula) {
      return res.status(404).json({ erro: "Célula não encontrada" });
    }

    await pool.query("UPDATE celulas SET ativo = FALSE WHERE id = $1", [id]);

    return res.json({
      ok: true,
      mensagem: `${celula.nome} foi inativada com sucesso.`
    });
  } catch (erro) {
    console.error("Erro ao inativar célula:", erro.message);
    return res.status(500).json({ erro: "Erro ao inativar célula" });
  }
});

app.post("/celulas/:id/ativar", exigirAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    const celula = await obterCelulaPorId(id);
    if (!celula) {
      return res.status(404).json({ erro: "Célula não encontrada" });
    }

    await pool.query("UPDATE celulas SET ativo = TRUE WHERE id = $1", [id]);

    return res.json({
      ok: true,
      mensagem: `${celula.nome} foi ativada com sucesso.`
    });
  } catch (erro) {
    console.error("Erro ao ativar célula:", erro.message);
    return res.status(500).json({ erro: "Erro ao ativar célula" });
  }
});



app.post("/celulas/:id/remover-membros", exigirAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { membrosRemovidos } = req.body;

    const celulaResult = await pool.query("SELECT * FROM celulas WHERE id = $1", [id]);
    if (celulaResult.rows.length === 0) {
      return res.status(404).json({ erro: "Célula não encontrada." });
    }

    const celula = celulaResult.rows[0];
    const removidos = Array.isArray(membrosRemovidos) ? membrosRemovidos.map(Number).filter(Boolean) : [];

    if (removidos.length === 0) {
      return res.json({ ok: true, mensagem: "Nenhum membro selecionado para remoção." });
    }

    const liderAtual = Number(celula.lider_celula || 0);
    const anfitriaoAtual = Number(celula.anfitriao || 0);

    if (removidos.includes(liderAtual)) {
      return res.status(400).json({ erro: "Não é possível remover o líder da célula sem definir outro líder antes." });
    }

    if (removidos.includes(anfitriaoAtual)) {
      return res.status(400).json({ erro: "Não é possível remover o anfitrião da célula sem definir outro anfitrião antes." });
    }

    await pool.query("UPDATE membros SET celula = '' WHERE id = ANY($1::int[])", [removidos]);

    res.json({ ok: true, mensagem: "Membro(s) removido(s) da célula com sucesso." });
  } catch (erro) {
    console.error("Erro ao remover membros da célula:", erro.message);
    res.status(500).json({ erro: erro.message || "Erro ao remover membros da célula." });
  }
});

app.post("/celulas/:id/multiplicar", exigirAdmin, async (req, res) => {
  const client = await pool.connect();

  try {
    const { id } = req.params;
    const {
      nomeCelula,
      diaSemana,
      horaReuniao,
      anfitriao,
      liderCelula,
      lideresTreinamento,
      cep,
      rua,
      numero,
      complemento,
      bairro,
      cidade,
      estado,
      geolocalizacao,
      membrosSelecionados,
      membrosRemovidos
    } = req.body;

    const nomeTratado = montarNomeCelulaExibicao(nomeCelula);

    if (!nomeTratado) {
      return res.status(400).json({ erro: "Informe o nome da nova célula." });
    }

    const origem = await pool.query("SELECT * FROM celulas WHERE id = $1", [id]);

    if (origem.rows.length === 0) {
      return res.status(404).json({ erro: "Célula original não encontrada." });
    }

    const membrosParaMover = Array.isArray(membrosSelecionados)
      ? membrosSelecionados.map(Number).filter(Boolean)
      : [];

    if (membrosParaMover.length === 0) {
      return res.status(400).json({ erro: "Selecione ao menos um membro para multiplicar a célula." });
    }

    const existe = await pool.query(
      "SELECT * FROM celulas WHERE UPPER(nome) = UPPER($1)",
      [nomeTratado]
    );

    if (existe.rows.length > 0) {
      return res.status(400).json({ erro: "Já existe uma célula com esse nome." });
    }

    await client.query("BEGIN");

    const novaCelula = await client.query(
      `
      INSERT INTO celulas (
        nome,
        dia_semana,
        hora,
        anfitriao,
        lider_celula,
        lideres_treinamento,
        cep,
        rua,
        numero,
        complemento,
        bairro,
        cidade,
        estado,
        geolocalizacao,
        ativo
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,TRUE)
      RETURNING *
      `,
      [
        nomeTratado,
        diaSemana || "",
        horaReuniao || "",
        anfitriao || "",
        liderCelula || "",
        JSON.stringify(Array.isArray(lideresTreinamento) ? lideresTreinamento : []),
        cep || "",
        rua || "",
        numero || "",
        complemento || "",
        bairro || "",
        cidade || "",
        estado || "",
        geolocalizacao || ""
      ]
    );

    await client.query(
      "UPDATE membros SET celula = $1 WHERE id = ANY($2::int[])",
      [nomeTratado, membrosParaMover]
    );

    await client.query("COMMIT");

    res.json({
      ok: true,
      mensagem: "Célula multiplicada com sucesso.",
      celulaId: novaCelula.rows[0].id,
      celula: novaCelula.rows[0]
    });
  } catch (erro) {
    await client.query("ROLLBACK");
    console.error("Erro ao multiplicar célula:", erro.message);
    res.status(500).json({ erro: erro.message || "Erro ao multiplicar célula." });
  } finally {
    client.release();
  }
});

app.delete("/celulas/:id", exigirAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    const validacao = await validarExclusaoCelula(id);

    if (!validacao.ok) {
      return res.status(validacao.status).json({ erro: validacao.erro });
    }

    await pool.query("DELETE FROM celulas WHERE id = $1", [id]);

    res.json({ ok: true });
  } catch (erro) {
    console.error("Erro ao excluir célula:", erro.message);
    res.status(500).json({ erro: "Erro ao excluir célula" });
  }
});

/* ================================
   PRESENÇAS
================================ */

app.post("/visitantes", exigirAdminOuSupervisor, async (req, res) => {
  try {
    const { nome, telefone, celula, dataCadastro } = req.body;

    const nomeTratado = normalizarTexto(nome);
    const telefoneTratado = String(telefone || "").trim();
    const celulaTratada = montarNomeCelulaExibicao(celula || "");
    const dataTratada = String(dataCadastro || "").slice(0, 10) || new Date().toISOString().slice(0, 10);

    if (!nomeTratado || !telefoneTratado || !celulaTratada) {
      return res.status(400).json({ erro: "Informe nome, telefone e célula do visitante." });
    }

    const documentoVisitante = `VISITANTE-${Date.now()}`;

    const resultado = await pool.query(`
      INSERT INTO membros (
        nome, telefone, email, documento, celula, nascimento, status,
        cep, rua, numero, complemento, bairro, cidade, estado, observacoes, created_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16
      )
      RETURNING *
    `, [
      nomeTratado,
      telefoneTratado,
      "",
      documentoVisitante,
      celulaTratada,
      "",
      "VISITANTE",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "CADASTRADO PELA TELA DE PRESENÇA",
      dataTratada
    ]);

    res.json({ ok: true, membro: resultado.rows[0] });
  } catch (erro) {
    console.error("Erro ao cadastrar visitante:", erro.message);
    res.status(500).json({ erro: erro.message || "Erro ao cadastrar visitante." });
  }
});

app.get("/presencas", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM presencas ORDER BY data DESC, id DESC"
    );
    res.json(result.rows);
  } catch (erro) {
    console.error("Erro ao buscar presenças:", erro.message);
    res.status(500).json({ erro: "Erro ao buscar presenças" });
  }
});


// v1.14 — consulta histórica otimizada: um único pedido para todo o período.
// Esta rota deve permanecer antes de /presencas/:data.
app.get("/presencas/periodo/consulta", async (req, res) => {
  try {
    const inicio = String(req.query?.inicio || "").slice(0, 10);
    const fim = String(req.query?.fim || "").slice(0, 10);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(inicio) || !/^\d{4}-\d{2}-\d{2}$/.test(fim)) {
      return res.status(400).json({ erro: "Informe data inicial e final válidas." });
    }
    if (inicio > fim) {
      return res.status(400).json({ erro: "A data inicial não pode ser maior que a data final." });
    }

    const result = await pool.query(
      `
      SELECT
        p.data,
        p.membro_id AS "membroId",
        p.status,
        COALESCE(p.celula, '') AS "celulaPresenca",
        m.nome,
        m.telefone,
        m.status AS "statusMembro",
        m.origem_cadastro AS "origemCadastro",
        m.cadastro_completo AS "cadastroCompleto",
        m.data_cadastro AS "dataCadastro",
        m.data_arquivamento AS "dataArquivamento"
      FROM presencas p
      LEFT JOIN membros m ON m.id = p.membro_id
      WHERE p.data BETWEEN $1 AND $2
      ORDER BY p.data ASC, p.id ASC
      `,
      [inicio, fim]
    );

    res.json(result.rows);
  } catch (erro) {
    console.error("Erro ao buscar presenças por período:", erro.message);
    res.status(500).json({ erro: "Erro ao buscar presenças por período" });
  }
});


app.delete("/presencas/reuniao/segura", async (req, res) => {
  try {
    const data = String(req.body?.data || "").slice(0, 10);
    const nivel = normalizarNivelUsuario(req.usuarioAutenticado?.nivel || "lider");
    const celula = montarNomeCelulaExibicao(req.body?.celula || "");

    if (nivel !== "admin") return res.status(403).json({ erro: "Somente administrador pode excluir presença." });
    if (!data) return res.status(400).json({ erro: "Data da presença não informada." });
    if (data > hojeISO()) return res.status(400).json({ erro: "Não é permitido excluir presença em data futura." });
    if (!celula) return res.status(400).json({ erro: "Célula da reunião não informada. A exclusão foi cancelada por segurança." });

    // v1.14: nunca excluir somente pela data. A reunião é identificada
    // obrigatoriamente por data + célula; registros de outras células ficam preservados.
    const result = await pool.query(
      `DELETE FROM presencas
       WHERE data = $1
         AND UPPER(BTRIM(COALESCE(celula, ''))) = UPPER(BTRIM($2))
       RETURNING id`,
      [data, celula]
    );

    if (!result.rowCount) return res.status(404).json({ erro: "Nenhum registro foi excluído. A reunião informada não corresponde exatamente à data e célula selecionadas." });

    res.json({
      ok: true,
      excluidos: result.rowCount,
      mensagem: "Presença excluída com sucesso. Relatórios e painel serão atualizados com a alteração histórica."
    });
  } catch (erro) {
    console.error("Erro ao excluir presença:", erro.message);
    res.status(500).json({ erro: erro.message || "Erro ao excluir presença." });
  }
});


app.get("/presencas/:data", async (req, res) => {
  try {
    const { data } = req.params;

    const result = await pool.query(
      `
      SELECT
        p.membro_id AS "membroId",
        p.status,
        COALESCE(p.celula, '') AS "celulaPresenca",
        m.nome,
        m.telefone,
        m.status AS "statusMembro",
        m.origem_cadastro AS "origemCadastro",
        m.cadastro_completo AS "cadastroCompleto",
        m.data_cadastro AS "dataCadastro",
        m.data_arquivamento AS "dataArquivamento"
      FROM presencas p
      LEFT JOIN membros m ON m.id = p.membro_id
      WHERE p.data = $1
      ORDER BY p.id ASC
      `,
      [data]
    );

    res.json(result.rows);
  } catch (erro) {
    console.error("Erro ao buscar presenças por data:", erro.message);
    res.status(500).json({ erro: "Erro ao buscar presenças" });
  }
});


app.post("/presencas/remover-data-membros", exigirAdmin, async (req, res) => {
  try {
    const { data, membroIds } = req.body;
    const ids = Array.isArray(membroIds) ? membroIds.map(Number).filter(Boolean) : [];

    if (!data || ids.length === 0) {
      return res.status(400).json({ erro: "Informe a data e os membros para remover a presença antiga." });
    }

    await pool.query(
      "DELETE FROM presencas WHERE data = $1 AND membro_id = ANY($2::int[])",
      [data, ids]
    );

    res.json({ ok: true });
  } catch (erro) {
    console.error("Erro ao remover presença antiga:", erro.message);
    res.status(500).json({ erro: erro.message || "Erro ao remover presença antiga." });
  }
});

app.post("/presencas", async (req, res) => {
  try {
    const { data, registros, nivelUsuario, celula } = req.body;
    const nivel = normalizarNivelUsuario(req.usuarioAutenticado?.nivel || "lider");
    if (!data || !/^\d{4}-\d{2}-\d{2}$/.test(data)) return res.status(400).json({ erro: "Data da reunião inválida." });
    if (data > hojeISO()) return res.status(400).json({ erro: "Não é permitido lançar ou editar presença em data futura." });
    if (nivel !== "admin" && diasDesde(data) > 20) {
      return res.status(403).json({ erro: "O prazo de 20 dias para inclusão ou edição desta reunião foi encerrado. Solicite a correção a um administrador." });
    }

    const celulaTratada = montarNomeCelulaExibicao(celula || "");
    if (!celulaTratada) return res.status(400).json({ erro: "Célula da reunião não informada." });
    if (nivel === "lider") {
      const vinculo = await pool.query("SELECT celula FROM usuarios WHERE id=$1", [req.usuarioAutenticado.id]);
      if (montarNomeCelulaExibicao(vinculo.rows[0]?.celula || "") !== celulaTratada)
        return res.status(403).json({ erro: "Você só pode registrar presença da sua célula." });
    }
    if (nivel === "supervisor") return res.status(403).json({ erro: "Permissão de registro do supervisor ainda não homologada." });

    for (const item of registros || []) {
      const { membroId, status } = item;
      const existe = await pool.query("SELECT * FROM presencas WHERE membro_id = $1 AND data = $2", [membroId, data]);
      if (existe.rows.length > 0) {
        await pool.query(
          "UPDATE presencas SET status = $1, celula = $2 WHERE membro_id = $3 AND data = $4",
          [status, celulaTratada, membroId, data]
        );
      } else {
        await pool.query(
          "INSERT INTO presencas (membro_id, data, status, celula) VALUES ($1,$2,$3,$4)",
          [membroId, data, status, celulaTratada]
        );
      }
    }
    res.json({ ok: true });
  } catch (erro) {
    console.error("Erro ao salvar presenças:", erro.message);
    res.status(500).json({ erro: erro.message || "Erro ao salvar presenças" });
  }
});


/* ================================
   BACKUP
================================ */
app.get("/backup", exigirAdmin, async (req, res) => {
  try {
    const membros = await pool.query("SELECT * FROM membros ORDER BY nome ASC, id DESC");
    const usuarios = await pool.query("SELECT id,nome,usuario,nivel,celula,ativo FROM usuarios ORDER BY nome ASC, id DESC");
    const celulas = await pool.query("SELECT * FROM celulas ORDER BY nome ASC, id DESC");
    const presencas = await pool.query("SELECT * FROM presencas ORDER BY data DESC, id DESC");

    res.setHeader("Content-Disposition", "attachment; filename=backup-celulas.json");
    res.setHeader("Content-Type", "application/json");

    res.send(JSON.stringify({
      exportadoEm: new Date().toISOString(),
      membros: membros.rows,
      usuarios: usuarios.rows,
      celulas: celulas.rows,
      presencas: presencas.rows
    }, null, 2));
  } catch (erro) {
    console.error("Erro ao gerar backup:", erro.message);
    res.status(500).json({ erro: "Erro ao gerar backup" });
  }
});

/* ================================
   ORGANIZAÇÕES v0.1 — ambiente de testes
   A sessão já é exigida globalmente acima.
================================ */
function logoValido(v){return typeof v==='string' && v.length<=350000 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v);}
function cnpjValido(v){if(!v)return true;const n=v.replace(/\D/g,'');if(n.length!==14||/^(\d)\1+$/.test(n))return false;for(const k of [12,13]){let soma=0;for(let i=0;i<k;i++)soma+=Number(n[i])*(2+(k-1-i)%8);if(Number(n[k])!==(soma%11<2?0:11-soma%11))return false;}return true;}
async function gravarInstitucional(req,res,tabela,campos,o,org,id){
 const c=await pool.connect();try{await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(830031)");
 if(o.cnpj && !/^[\d.\/-]+$/.test(o.cnpj))throw Error('CNPJ inválido.');if(!cnpjValido(o.cnpj))throw Error('CNPJ inválido.');if(o.cnpj){o.cnpj=o.cnpj.replace(/\D/g,'');for(const t of ['organizacoes','unidades']){const r=await c.query(`SELECT id FROM public.${t} WHERE regexp_replace(coalesce(cnpj,''),'[^0-9]','','g')=$1 AND ($2::integer IS NULL OR id<>$2)`,[o.cnpj,t===tabela?id:null]);if(r.rowCount)throw Error('CNPJ já cadastrado. Para unidade vinculada, deixe o CNPJ vazio.');}}
 const cols=tabela==='unidades'?['organizacao_id',...campos]:campos;const vals=tabela==='unidades'?[org,...campos.map(k=>o[k])]:campos.map(k=>o[k]);let r;
 if(id){r=await c.query(`UPDATE public.${tabela} SET ${campos.map((k,i)=>k+'=$'+(i+1)).join(',')} WHERE id=$${campos.length+1}`+(tabela==='unidades'?` AND organizacao_id=$${campos.length+2}`:'')+' RETURNING *',[...campos.map(k=>o[k]),id,...(tabela==='unidades'?[org]:[])]);}else{r=await c.query(`INSERT INTO public.${tabela} (${cols.join(',')}) VALUES (${cols.map((_,i)=>'$'+(i+1)).join(',')}) RETURNING *`,vals);}
 if(!r.rowCount)throw Error('Registro não encontrado.');const row=r.rows[0];const oid=tabela==='organizacoes'?row.id:org,uid=tabela==='unidades'?row.id:null;const funcao=uid?'PASTOR DE GOVERNO':'PASTOR PRESIDENTE';
 if(Object.prototype.hasOwnProperty.call(req.body,'responsavel_id')){const mid=idPositivo(req.body.responsavel_id);if(mid){const m=await c.query('SELECT id FROM public.membros WHERE id=$1 AND organizacao_id=$2',[mid,oid]);if(!m.rowCount)throw Error('Membro não vinculado à organização.');}const a=await c.query('SELECT id,membro_id FROM public.responsaveis_institucionais WHERE organizacao_id=$1 AND unidade_id IS NOT DISTINCT FROM $2::integer AND funcao=$3 AND ativo',[oid,uid,funcao]);if(a.rows.length!==1||a.rows[0].membro_id!==mid){await c.query('UPDATE public.responsaveis_institucionais SET ativo=false,fim_em=CURRENT_DATE WHERE organizacao_id=$1 AND unidade_id IS NOT DISTINCT FROM $2::integer AND funcao=$3 AND ativo',[oid,uid,funcao]);if(mid)await c.query('INSERT INTO public.responsaveis_institucionais(organizacao_id,unidade_id,membro_id,funcao) VALUES($1,$2,$3,$4)',[oid,uid,mid,funcao]);}}
 await c.query('COMMIT');res.status(id?200:201).json({registro:row});}catch(e){await c.query('ROLLBACK');console.error(e.message);const erros={'23505':'Já existe um registro com a mesma identificação. Consulte o cadastro ou contate o administrador.','23503':'O cadastro possui um vínculo inválido. Confira os registros relacionados.','23502':'Um campo obrigatório não foi informado. Confira o cadastro.','23514':'Um valor informado não atende às regras do cadastro.','22P02':'Um campo contém um valor em formato inválido.','40001':'O cadastro foi alterado simultaneamente. Tente novamente.','40P01':'Operação concorrente. Tente novamente.','08006':'Conexão com o banco interrompida. Tente novamente.'};res.status(e.code?(e.code==='23505'?409:500):400).json({erro:e.code?(erros[e.code]||'Falha interna ao gravar. Contate o administrador.'):e.message});}finally{c.release();}}
app.get('/admin/institucional/:org/responsaveis',exigirAdmin,async(req,res)=>{try{const org=idPositivo(req.params.org),uid=idPositivo(req.query.unidade);if(!org)return res.status(400).json({erro:'Organização inválida.'});const m=await pool.query('SELECT id,nome FROM public.membros WHERE organizacao_id=$1 ORDER BY nome',[org]);const h=await pool.query('SELECT r.*,m.nome FROM public.responsaveis_institucionais r JOIN public.membros m ON m.id=r.membro_id WHERE r.organizacao_id=$1 AND r.unidade_id IS NOT DISTINCT FROM $2::integer ORDER BY r.id DESC',[org,uid]);res.json({membros:m.rows,historico:h.rows});}catch(e){res.status(500).json({erro:'Falha ao consultar responsáveis.'});}});

const ORG_CAMPOS = [
  'ativo','nome','denominacao_unidade','razao_social','nome_fantasia','cnpj','telefone',
  'whatsapp','email','cep','rua','numero','complemento','bairro','cidade','estado',
  'geolocalizacao','latitude','longitude','logotipo_url','site_url',
  'instagram_url','facebook_url','youtube_url','tiktok_url','whatsapp_link','links_adicionais'
];
function telefoneInstitucionalValido(v){
  const texto=String(v??'').trim();
  if(!/^[\d() .-]+$/.test(texto))return false;
  const n=texto.replace(/\D/g,'');
  return /^[1-9][1-9](?:[2-5]\d{7}|9\d{8})$/.test(n);
}
function emailInstitucionalValido(v){return /^[^\s@<>]+@[^\s@<>.]+(?:\.[^\s@<>.]+)+$/.test(String(v??'').trim());}
function formatarTelefoneInstitucional(v){const n=String(v).replace(/\D/g,'');return n.replace(/^(\d{2})(\d)/,'($1) $2').replace(/(\d)(\d{4})$/,'$1-$2');}

function prepararOrganizacao(body) {
  const o = {};
  for (const campo of ORG_CAMPOS) {
    if (campo === 'ativo') { o[campo]=body[campo] !== false && body[campo] !== 'false'; } else if (campo === 'links_adicionais') {
      const links = body[campo] ?? [];
      if (!Array.isArray(links) || links.length > 20 || links.some(x => typeof x !== 'string' || x.length > 500))
        throw new Error('Links adicionais inválidos.');
      o[campo] = JSON.stringify(links);
    } else if (campo === 'latitude' || campo === 'longitude') {
      const valor = body[campo];
      o[campo] = valor === '' || valor == null ? null : Number(valor);
      if (o[campo] !== null && (!Number.isFinite(o[campo]) || Math.abs(o[campo]) > (campo === 'latitude' ? 90 : 180)))
        throw new Error('Coordenadas geográficas inválidas.');
    } else {
      const texto = String(body[campo] ?? '').trim();
      if (texto.length > (campo==='logotipo_url'?350000:500)) throw new Error(`Campo ${campo} excede 500 caracteres.`);
      o[campo] = texto || null;
    }
  }
  o.nome = normalizarTexto(o.nome);
  for(const campo of ['razao_social','nome_fantasia','rua','numero','complemento','bairro','cidade','estado']) if(o[campo]!=null) o[campo]=String(o[campo]).toUpperCase();
  o.denominacao_unidade = normalizarTexto(o.denominacao_unidade || 'CÂMPUS');
  if (!o.nome) throw new Error('Informe o nome da organização.');
  if (!telefoneInstitucionalValido(o.telefone)) throw new Error('Telefone inválido. Informe DDD e número fixo ou celular válido.');
  if (o.whatsapp && !telefoneInstitucionalValido(o.whatsapp)) throw new Error('WhatsApp inválido. Confira o DDD e o número.');
  if (!o.email) throw new Error('O campo E-mail é obrigatório.');
  if (!emailInstitucionalValido(o.email)) throw new Error('E-mail inválido. Confira o endereço informado.');
  o.telefone=formatarTelefoneInstitucional(o.telefone);
  if(o.whatsapp)o.whatsapp=formatarTelefoneInstitucional(o.whatsapp);
  if (o.cnpj && !/^\d{14}$/.test(o.cnpj.replace(/\D/g, ''))) throw new Error('CNPJ deve ter 14 dígitos.');
  if (o.cep && !/^\d{8}$/.test(o.cep.replace(/\D/g, ''))) throw new Error('CEP deve ter 8 dígitos.');
  if (o.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.email)) throw new Error('E-mail inválido.');
  for (const campo of ['site_url','instagram_url','facebook_url','youtube_url','tiktok_url','whatsapp_link','logotipo_url']) {
    if (campo==='logotipo_url' && logoValido(o[campo])) continue;
    if (o[campo]) { try { const url = new URL(o[campo]); if (!['https:', 'http:'].includes(url.protocol)) throw Error(); }
      catch { throw new Error(`Endereço de ${campo} inválido. Use https://`); } }
  }
  return o;
}
app.get('/admin/organizacoes', exigirAdmin, async (req,res) => {
  try {
    const termo = String(req.query.nome || '').trim();
    const r = await pool.query('SELECT * FROM public.organizacoes WHERE ($1::text = \'\' OR nome ILIKE \'%\' || $1 || \'%\') ORDER BY id DESC LIMIT 100', [termo]);
    res.json({registros:r.rows, total:r.rowCount});
  } catch(e) { console.error('Consulta organizações:',e.message); res.status(500).json({erro:'Não foi possível consultar organizações.'}); }
});
app.post('/admin/organizacoes',exigirAdmin,async(req,res)=>{try{const org=null,id=null;if(false&&!org||false&&!id)return res.status(400).json({erro:'Identificação inválida.'});const o=prepararOrganizacao(req.body||{});await gravarInstitucional(req,res,'organizacoes',ORG_CAMPOS,o,org,id);}catch(e){res.status(400).json({erro:e.message});}
});
app.put('/admin/organizacoes/:id',exigirAdmin,async(req,res)=>{try{const org=null,id=idPositivo(req.params.id);if(false&&!org||true&&!id)return res.status(400).json({erro:'Identificação inválida.'});const o=prepararOrganizacao(req.body||{});await gravarInstitucional(req,res,'organizacoes',ORG_CAMPOS,o,org,id);}catch(e){res.status(400).json({erro:e.message});}
});

/* ================================
   UNIDADES v0.1 | somente ambiente de testes
   Sem alterações automáticas de esquema ou dados legados.
================================ */
const UNIDADE_CAMPOS = [
  'ativo','nome','cnpj','telefone','whatsapp','email','cep','rua','numero','complemento',
  'bairro','cidade','estado','geolocalizacao','latitude','longitude','logotipo_url',
  'site_url','instagram_url','facebook_url','youtube_url','tiktok_url',
  'whatsapp_link','links_adicionais'
];
function idPositivo(valor) {
  const n=Number(valor);
  return Number.isSafeInteger(n)&&n>0?n:null;
}
function prepararUnidade(body={}) {
  const o={};
  for(const campo of UNIDADE_CAMPOS) {
    if(campo==='ativo'){o[campo]=body[campo] !== false && body[campo] !== 'false';} else if(campo==='links_adicionais') {
      const v=body[campo]??[];
      if(!Array.isArray(v)||v.length>20||v.some(x=>typeof x!=='string'||x.length>500)) throw Error('Links adicionais inválidos.');
      o[campo]=JSON.stringify(v);
    } else if(campo==='latitude'||campo==='longitude') {
      const v=body[campo]; o[campo]=v==null||v===''?null:Number(v);
      if(o[campo]!==null&&(!Number.isFinite(o[campo])||Math.abs(o[campo])>(campo==='latitude'?90:180))) throw Error('Coordenadas inválidas.');
    } else {
      const v=String(body[campo]??'').trim();
      if(v.length>(campo==='logotipo_url'?350000:500))throw Error(`Campo ${campo} excede 500 caracteres.`);
      o[campo]=v||null;
    }
  }
  o.nome=normalizarTexto(o.nome);
  for(const campo of ['razao_social','nome_fantasia','rua','numero','complemento','bairro','cidade','estado']) if(o[campo]!=null) o[campo]=String(o[campo]).toUpperCase();
  if(!o.nome)throw Error('Informe o nome da unidade.');
  if(!telefoneInstitucionalValido(o.telefone))throw Error('Telefone inválido. Informe DDD e número fixo ou celular válido.');
  if(o.whatsapp&&!telefoneInstitucionalValido(o.whatsapp))throw Error('WhatsApp inválido. Confira o DDD e o número.');
  if(!emailInstitucionalValido(o.email))throw Error('Informe um E-mail válido.');
  for(const [campo,rotulo] of [['cep','CEP'],['rua','Rua'],['numero','Número'],['bairro','Bairro'],['cidade','Cidade'],['estado','Estado'],['geolocalizacao','Geolocalização']])if(!o[campo])throw Error('O campo '+rotulo+' é obrigatório.');
  o.telefone=formatarTelefoneInstitucional(o.telefone);
  if(o.whatsapp)o.whatsapp=formatarTelefoneInstitucional(o.whatsapp);

  if(o.cnpj&&!/^\d{14}$/.test(o.cnpj.replace(/\D/g,'')))throw Error('CNPJ deve ter 14 dígitos.');
  if(o.cep&&!/^\d{8}$/.test(o.cep.replace(/\D/g,'')))throw Error('CEP deve ter 8 dígitos.');
  if(o.email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.email))throw Error('E-mail inválido.');
  for(const c of ['site_url','instagram_url','facebook_url','youtube_url','tiktok_url','whatsapp_link','logotipo_url']) {
    if(c==='logotipo_url' && logoValido(o[c])) continue;
    if(o[c]){try{const u=new URL(o[c]);if(!['http:','https:'].includes(u.protocol))throw Error();}catch{throw Error(`Endereço de ${c} inválido. Use https://`);}}
  }
  return o;
}
app.get('/admin/organizacoes/:organizacaoId/unidades',exigirAdmin,async(req,res)=>{
  const org=idPositivo(req.params.organizacaoId);
  if(!org)return res.status(400).json({erro:'Organização inválida.'});
  try {
    const existe=await pool.query('SELECT id FROM public.organizacoes WHERE id=$1',[org]);
    if(!existe.rowCount)return res.status(404).json({erro:'Organização não encontrada.'});
    const r=await pool.query('SELECT * FROM public.unidades WHERE organizacao_id=$1 ORDER BY id DESC LIMIT 100',[org]);
    res.json({registros:r.rows,total:r.rowCount});
  }catch(e){console.error('Consulta unidades:',e.message);res.status(500).json({erro:'Não foi possível consultar unidades.'});}
});
app.post('/admin/organizacoes/:organizacaoId/unidades',exigirAdmin,async(req,res)=>{try{const org=idPositivo(req.params.organizacaoId),id=null;if(true&&!org||false&&!id)return res.status(400).json({erro:'Identificação inválida.'});const o=prepararUnidade(req.body||{});await gravarInstitucional(req,res,'unidades',UNIDADE_CAMPOS,o,org,id);}catch(e){res.status(400).json({erro:e.message});}
});
app.put('/admin/organizacoes/:organizacaoId/unidades/:id',exigirAdmin,async(req,res)=>{try{const org=idPositivo(req.params.organizacaoId),id=idPositivo(req.params.id);if(true&&!org||true&&!id)return res.status(400).json({erro:'Identificação inválida.'});const o=prepararUnidade(req.body||{});await gravarInstitucional(req,res,'unidades',UNIDADE_CAMPOS,o,org,id);}catch(e){res.status(400).json({erro:e.message});}
});

/* ================================
   START
================================ */
async function iniciarServidor() {
  try {
    await garantirTabelas();
    await criarAdmin();

    app.listen(PORT, () => {
      console.log(`+Células Backend V36 | Organizações v0.5 | Unidades v0.5 TESTE rodando na porta ${PORT}`);
    });
  } catch (erro) {
    console.error("Erro ao iniciar servidor:", erro.message);
  }
}

iniciarServidor();
