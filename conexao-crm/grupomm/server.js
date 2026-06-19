const express    = require('express');
const ExcelJS = require('exceljs');
const crypto     = require('crypto');
const http       = require('http');
const { Server } = require('socket.io');
const multer     = require('multer');
const XLSX       = require('xlsx');
const path       = require('path');
const fs         = require('fs');
const QRCode     = require('qrcode');
const pino       = require('pino');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  isLidUser,
} = require('@whiskeysockets/baileys');

// ─── Config ───────────────────────────────────────────────────────────────────
const PORT         = 2002;
const DATA_FILE    = path.join(__dirname, 'data', 'respostas.json');
const AUTH_DIR     = path.join(__dirname, 'data', 'auth_baileys');
const LID_MAP_FILE  = path.join(__dirname, 'data', 'lid_map.json');
const LOTES_FILE       = path.join(__dirname, 'data', 'lotes.json');
const AGENDAMENTO_FILE = path.join(__dirname, 'data', 'agendamento.json');
const UNIDADES_FILE = path.join(__dirname, 'data', 'unidades.json');

if (!fs.existsSync(path.join(__dirname, 'data'))) fs.mkdirSync(path.join(__dirname, 'data'));

// ─── Credenciais de acesso ────────────────────────────────────────────────────
const AUTH_USUARIO = 'orthopride';
const AUTH_SENHA   = 'ortho@2025';
const AUTH_ADMIN   = 'admin';
const AUTH_ADMIN_SENHA = 'conexao@admin2025';
const sessoes      = new Map(); // token → { usuario, role }

// ─── Unidades ─────────────────────────────────────────────────────────────────
function lerUnidades() {
  try { return JSON.parse(fs.readFileSync(UNIDADES_FILE, 'utf-8')); } catch { return []; }
}
function salvarUnidades(u) { fs.writeFileSync(UNIDADES_FILE, JSON.stringify(u, null, 2)); }
if (!fs.existsSync(DATA_FILE))    fs.writeFileSync(DATA_FILE,    '[]');
if (!fs.existsSync(LID_MAP_FILE)) fs.writeFileSync(LID_MAP_FILE, '{}');
if (!fs.existsSync(LOTES_FILE))       fs.writeFileSync(LOTES_FILE,       '[]');
if (!fs.existsSync(AGENDAMENTO_FILE)) fs.writeFileSync(AGENDAMENTO_FILE, 'null');
if (!fs.existsSync(UNIDADES_FILE)) fs.writeFileSync(UNIDADES_FILE, '[]');

// ─── Express + Socket.io ──────────────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);
const io     = new Server(server);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
const upload = multer({ dest: 'uploads/' });

// ─── Estado global ────────────────────────────────────────────────────────────
let sock           = null;
let authState      = null; // guardamos para consultar lid-mapping
let qrCodeData     = null;
let whatsappStatus = 'desconectado';
let disparoAtivo   = false;
let disparoState   = { ativo: false, enviados: 0, total: 0, inicio: null };
// Carrega agendamento salvo em disco (persiste entre reinicializações)
let agendamento = (() => {
  try {
    const salvo = JSON.parse(fs.readFileSync(AGENDAMENTO_FILE, 'utf-8'));
    if (salvo && salvo.dataHora) {
      // Verifica se ainda está no futuro
      const agora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
      const alvo  = new Date(salvo.dataHora);
      if (alvo > agora) { console.log(`📅 Agendamento restaurado: ${salvo.dataHora}`); return salvo; }
      else { console.log('📅 Agendamento expirado ignorado.'); return null; }
    }
  } catch {}
  return null;
})();

// ─── Dados ────────────────────────────────────────────────────────────────────
function lerRespostas() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8')); }
  catch { return []; }
}
function salvarRespostas(lista) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(lista, null, 2));
}
function lerLidMap() {
  try { return JSON.parse(fs.readFileSync(LID_MAP_FILE, 'utf-8')); }
  catch { return {}; }
}
function salvarLidMap(map) {
  fs.writeFileSync(LID_MAP_FILE, JSON.stringify(map, null, 2));
}
function registrarLid(lid, telefone) {
  if (!lid || !telefone) return;
  const map = lerLidMap();
  if (map[lid] !== telefone) {
    map[lid] = telefone;
    // Registra também o inverso: s.whatsapp.net → telefone
    const jidPadrao = '55' + telefone.replace(/^55/,'') + '@s.whatsapp.net';
    map[jidPadrao] = telefone;
    salvarLidMap(map);
    console.log(`🗺️  Mapeado: ${lid} → ${telefone}`);
    // Tenta resolver fila imediatamente após novo mapeamento
    setImmediate(tentarResolverFila);
  }
}

// ─── Histórico de lotes ──────────────────────────────────────────────────────
function lerLotes() {
  try { return JSON.parse(fs.readFileSync(LOTES_FILE, 'utf-8')); }
  catch { return []; }
}
function salvarLote(lote) {
  const lotes = lerLotes();
  // Usa == em vez de === para evitar bug de tipo (number vs string após JSON.parse)
  const idx   = lotes.findIndex(l => l.id == lote.id);
  if (idx !== -1) lotes[idx] = lote;
  else lotes.unshift(lote); // mais recente primeiro
  fs.writeFileSync(LOTES_FILE, JSON.stringify(lotes, null, 2));
}
function criarLote(pacientes, tipo) {
  const agora = new Date();
  return {
    id:        agora.getTime(),
    tipo:      tipo || 'disparo', // 'disparo' ou 'reenvio'
    data:      agora.toLocaleDateString('pt-BR'),
    hora:      agora.toLocaleTimeString('pt-BR', { hour:'2-digit', minute:'2-digit' }),
    criadoEm:  agora.toLocaleString('pt-BR'),
    total:     pacientes.length,
    enviados:  0,
    erros:     0,
    concluido: false,
    pacientes: pacientes.map(p => ({
      id:           p.id,
      nome:         p.nome,
      telefone:     p.telefone,
      data:         p.data,
      hora:         p.hora,
      doutor:       p.doutor       || '',
      procedimento: p.procedimento || '',
      status:       p.status,
      resposta:     p.resposta     || '',
      respondidoEm: p.respondidoEm || '',
    })),
  };
}

// Atualiza um lote específico com a resposta de um paciente
// Só atualiza se a resposta chegou DEPOIS da criação do lote
function atualizarPacienteNoLote(telefone, status, mensagem, respondidoEm) {
  const lotes = lerLotes();

  console.log(`\n🔍 [LOTE] atualizarPacienteNoLote iniciado`);
  console.log(`   📱 Telefone: ${telefone}`);
  console.log(`   📋 Status novo: ${status}`);
  console.log(`   📦 Total de lotes no arquivo: ${lotes.length}`);

  // Conta em quantos lotes esse telefone aparece
  const lotesComTelefone = lotes.filter(l => l.pacientes?.some(p => p.telefone === telefone));
  console.log(`   🔎 Lotes que contêm esse telefone: ${lotesComTelefone.length}`);
  lotesComTelefone.forEach((l, i) => {
    const pac = l.pacientes.find(p => p.telefone === telefone);
    console.log(`      [${i}] Lote ID:${l.id} | criado:${l.criadoEm} | status paciente:${pac.status}`);
  });

  let lotesPercorridos = 0;
  let encontrado = false;

  for (const lote of lotes) {
    lotesPercorridos++;
    if (!Array.isArray(lote.pacientes)) continue;
    const pi = lote.pacientes.findIndex(p => p.telefone === telefone);
    if (pi === -1) continue;

    const statusAntes = lote.pacientes[pi].status;
    console.log(`   ➡️  Lote percorrido #${lotesPercorridos}: ID:${lote.id} | status paciente ANTES: ${statusAntes}`);

    if (statusAntes !== 'aguardando') {
      console.log(`   ⏭️  Pulando — paciente não está aguardando neste lote`);
      continue;
    }

    // Atualiza
    lote.pacientes[pi].status       = status;
    lote.pacientes[pi].resposta     = mensagem || '';
    lote.pacientes[pi].respondidoEm = respondidoEm || '';
    encontrado = true;

    console.log(`   ✅ Atualizando lote ID:${lote.id} | ${lote.pacientes[pi].nome} | ${statusAntes} → ${status}`);

    const todosLotes = lerLotes();
    const idxLote    = todosLotes.findIndex(l => l.id == lote.id);
    console.log(`   💾 findIndex no arquivo: ${idxLote} (id buscado: ${lote.id} tipo:${typeof lote.id})`);

    if (idxLote !== -1) {
      todosLotes[idxLote] = lote;
      fs.writeFileSync(LOTES_FILE, JSON.stringify(todosLotes, null, 2));
      console.log(`   💾 Gravado com sucesso no disco`);
      io.emit('lote_atualizado', {
        id:            lote.id,
        confirmados:   lote.pacientes.filter(p => p.status === 'confirmado').length,
        remarcar:      lote.pacientes.filter(p => p.status === 'remarcar').length,
        aguardando:    lote.pacientes.filter(p => p.status === 'aguardando').length,
        respostaLivre: lote.pacientes.filter(p => p.status === 'resposta_livre').length,
        paciente:      lote.pacientes[pi],
      });
    } else {
      console.log(`   ❌ ERRO: lote ID:${lote.id} NÃO encontrado no arquivo para salvar!`);
    }
    break;
  }

  if (!encontrado) {
    console.log(`   ⚠️  Nenhum lote com esse telefone aguardando encontrado após ${lotesPercorridos} lotes percorridos`);
  }
  console.log(`   🔚 atualizarPacienteNoLote concluído\n`);
}

// Mantém para compatibilidade — não sincroniza globalmente mais
function sincronizarLotes() {}

function atualizarResposta(telefone, status, mensagem) {
  console.log(`\n📨 [RESPOSTA] atualizarResposta chamada`);
  console.log(`   📱 Telefone: ${telefone} | Status: ${status}`);
  const lista = lerRespostas();
  const idx   = lista.findIndex(r => r.telefone === telefone);
  console.log(`   🔎 findIndex no respostas.json: ${idx}`);
  if (idx !== -1) {
    console.log(`   👤 Paciente: ${lista[idx].nome} | Status antes: ${lista[idx].status}`);
    lista[idx].status       = status;
    lista[idx].resposta     = mensagem;
    lista[idx].respondidoEm = new Date().toLocaleString('pt-BR');
    salvarRespostas(lista);
    io.emit('resposta_atualizada', lista[idx]);
    console.log(`   💾 respostas.json atualizado: ${lista[idx].nome} → ${status}`);
    atualizarPacienteNoLote(telefone, status, mensagem, lista[idx].respondidoEm);
    return lista[idx];
  }
  console.log(`   ⚠️  Tel ${telefone} nao encontrado no respostas.json`);
  return null;
}

// ─── Telefone ─────────────────────────────────────────────────────────────────
function jidParaTelefone(jid) {
  let num = jid.replace(/\D/g, '');
  if (num.startsWith('55') && (num.length === 12 || num.length === 13)) num = num.substring(2);
  return num;
}
function telefoneParaJid(tel) {
  let num = String(tel).replace(/\D/g, '');
  if (num.startsWith('0')) num = num.substring(1);
  if (num.length === 10 || num.length === 11) num = '55' + num;
  return num + '@s.whatsapp.net';
}

// Resolve LID → telefone por múltiplos métodos
async function resolverLid(lid) {
  // 1. Mapa local salvo em disco
  const map = lerLidMap();
  if (map[lid]) return map[lid];

  // 2. signalRepository.lidMapping — API nativa do Baileys v7 (método principal)
  // Funciona porque ao enviar mensagem o Baileys já registra o mapeamento internamente
  if (sock?.signalRepository?.lidMapping) {
    try {
      const result = await sock.signalRepository.lidMapping.getPNForLID(lid);
      if (result?.pn) {
        const tel = jidParaTelefone(result.pn);
        if (tel) {
          registrarLid(lid, tel);
          console.log(`🔑 LID resolvido via signalRepository: ${lid} → ${tel}`);
          return tel;
        }
      }
    } catch (e) {
      console.log(`⚠️  signalRepository erro: ${e.message}`);
    }
  }

  // 3. auth.keys lid-mapping (fallback)
  if (authState) {
    try {
      const lidUser = lid.replace('@lid', '');
      const result  = await authState.keys.get('lid-mapping', [`${lidUser}_reverse`, lidUser]);
      const pnUser  = result?.[`${lidUser}_reverse`] || result?.[lidUser];
      if (pnUser) {
        const tel = jidParaTelefone(pnUser + '@s.whatsapp.net');
        if (tel) {
          registrarLid(lid, tel);
          console.log(`🔑 LID resolvido via lid-mapping: ${lid} → ${tel}`);
          return tel;
        }
      }
    } catch (e) {}
  }

  // 4. contacts store (fallback)
  if (sock?.store?.contacts) {
    try {
      const lidUser = lid.replace('@lid', '');
      const contacts = sock.store.contacts || {};
      for (const [jid, contact] of Object.entries(contacts)) {
        if (contact?.lid === lidUser || contact?.lid === lid) {
          const tel = jidParaTelefone(jid);
          if (tel) {
            registrarLid(lid, tel);
            console.log(`🔑 LID resolvido via contacts store: ${lid} → ${tel}`);
            return tel;
          }
        }
      }
    } catch (e) {}
  }

  console.log(`⚠️  LID ${lid} nao resolvido — aguardando mapeamento via fila`);
  return null;
}

// ─── Parser da planilha ───────────────────────────────────────────────────────
function parsearPlanilha(rows) {
  const lista = lerRespostas();
  const novos = [], ignorados = [];

  // Agrupa linhas pelo telefone — combina procedimentos do mesmo paciente
  const grupos = {};
  rows.forEach((row, i) => {
    const telefone = String(row['Contato'] || '').replace(/\D/g, '');
    if (!telefone || telefone.length < 10) {
      ignorados.push({ linha: i+2, motivo:'Telefone ausente' });
      return;
    }
    if (!grupos[telefone]) {
      grupos[telefone] = { row, procedimentos: [], linhas: [] };
    }
    const proc = String(row['Procedimento'] || '').trim();
    if (proc && !grupos[telefone].procedimentos.includes(proc)) {
      grupos[telefone].procedimentos.push(proc);
    }
    grupos[telefone].linhas.push(i+2);
  });

  // Cria um registro por telefone com procedimentos combinados
  Object.entries(grupos).forEach(([telefone, grupo], i) => {
    const row  = grupo.row;
    const nome = String(row['Paciente'] || '').replace(/^\d+\s*-\s*/, '').trim() || `Paciente ${i+1}`;
    const horaRaw = String(row['Agendamento'] || '').trim();
    const hora    = horaRaw.length >= 5 ? horaRaw.substring(0, 5) : horaRaw;

    let data = '';
    const dataRaw = row['Data'];
    if (typeof dataRaw === 'number') {
      const p = XLSX.SSF.parse_date_code(dataRaw);
      data = `${String(p.d).padStart(2,'0')}/${String(p.m).padStart(2,'0')}/${p.y}`;
    } else {
      data = String(dataRaw || '').trim();
    }

    // Combina procedimentos: "PROFILAXIA e RASPAGEM"
    const procedimento = grupo.procedimentos.join(' e ');

    const reg = {
      id: Date.now() + i, nome, telefone, data,
      diaSemana:    String(row['Dia Semana']      || '').trim(),
      hora,
      doutor:       String(row['Agenda Doutor']   || '').trim(),
      procedimento,
      matricula:    String(row['Matricula'] || row['Matrícula'] || '').trim(),
      statusOrig:   String(row['Status_1']        || '').trim(),
      statusCobr:   String(row['Status Cobrança'] || '').trim(),
      status: 'aguardando', resposta: '',
      importadoEm: new Date().toLocaleString('pt-BR'),
      respondidoEm: '', disparado: false, disparadoEm: '',
    };
    lista.push(reg);
    novos.push(reg);

    if (grupo.procedimentos.length > 1) {
      ignorados.push({ linha: grupo.linhas.join('+'), motivo: `Agrupado (${grupo.procedimentos.length} procedimentos)` });
    }
  });

  salvarRespostas(lista);
  return { novos, ignorados, total: lista.length };
}

// ─── Fila de respostas pendentes (LID não resolvido) ─────────────────────────
const filaPendentes = []; // { lid, texto, campos, ts }

function tentarResolverFila() {
  if (!filaPendentes.length) return;
  const map = lerLidMap();
  const resolvidos = [];
  filaPendentes.forEach((item, i) => {
    const telefone = map[item.lid];
    if (telefone) {
      console.log(`🔄 [FILA] Resolvendo pendente: ${item.lid} → ${telefone} | "${item.texto}"`);
      const lista   = lerRespostas();
      const cliente = lista.find(r => r.telefone === telefone || r.telefone === telefone.replace(/^55/,''));
      if (cliente) {
        atualizarResposta(telefone, classificarResposta(item.texto), item.texto);
      }
      resolvidos.push(i);
    }
  });
  // Remove resolvidos de trás para frente
  resolvidos.reverse().forEach(i => filaPendentes.splice(i, 1));
}

function classificarResposta(texto) {
  if (!texto) return 'resposta_livre';
  const t = texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim();
  const confirmacoes = [
    '1','um','ok','okay','okk','okkk','okei','okey',
    'sim','siim','simm','confirmo','confirmado','confirmada','confirmar','confirmei','confirmando',
    'certo','correto','certeza','com certeza','certissimo',
    'claro','claro que sim','e claro',
    'perfeito','ta perfeito','esta perfeito','otimo','otima','ta otimo','esta otimo',
    'ta bom','esta bom','tudo bem','tudo certo',
    'pode ser','pode ser sim',
    'estarei','estarei la','estarei ai','estarei presente',
    'vou estar','vou estar la','vou estar ai',
    'ja confirmei','ja confirmado','ok estarei','vai estar',
    'ta combinado','ta marcado','ta fechado','ta garantido',
    'pode contar comigo','pode contar','nao vou faltar','nao falto',
    'blz','tmj','fechou','beleza','tranquilo','pode deixar','pode crer','confia',
    'top','show','legal','bacana','massa','sensacional',
    'maravilha','maravilhoso','maravilhosa','fantastico','fantastica',
    'incrivel','excelente','demais','yes','yep','yeah'
  ];
  const remarcacoes = [
    '2','dois','remarcar','remarco','remarcando','remarcou',
    'reagendar','reagendo','reagendei','reagendando',
    'nao posso','nao consigo','nao vou','nao vou poder',
    'nao vou conseguir','nao consigo ir','nao vou ir',
    'nao vou comparecer','nao tenho como','nao da','nao vai dar','impossivel',
    'cancelar','cancelamento','cancelei','cancelando','cancelada','cancelado',
    'outra data','outro dia','outro horario','outra hora','outro momento',
    'nao posso nesse dia','nao posso nesse horario','nao posso agora',
    'nao estou disponivel','nao estou livre','estou ocupado','estou ocupada',
    'tenho compromisso','tenho outro compromisso','tenho reuniao',
    'tenho trabalho','tenho aula','tenho viagem','vou viajar',
    'estou de ferias','estou fora','nao estarei',
    'pode remarcar','pode reagendar','me remarque','me reagende',
    'vamos remarcar','vamos reagendar','preciso remarcar','preciso reagendar',
    'gostaria de remarcar','gostaria de reagendar',
    'pode ser outro dia','pode ser outra hora',
    'marca outro dia','remarca para','reagenda para',
    'infelizmente nao','infelizmente nao consigo','infelizmente nao posso',
    'sinto muito','lamento nao poder','lamento nao conseguir',
    'nao rola','nao vai rolar','ta complicado','ta dificil','ta apertado',
    'de jeito nenhum','de forma nenhuma',
    'realmente nao posso','realmente nao consigo',
    'de verdade nao consigo','de verdade nao posso'
  ];
  if (confirmacoes.some(p => t === p || t.startsWith(p+' ') || t.includes(p))) return 'confirmado';
  if (remarcacoes.some(p => t === p || t.startsWith(p+' ') || t.includes(p))) return 'remarcar';
  return 'resposta_livre';
}

// Tenta resolver fila a cada 30 segundos
setInterval(tentarResolverFila, 30000);

// ─── Interceptor de logs para admin ─────────────────────────────────────────
const logBuffer = []; // guarda últimos 200 logs para enviar ao admin ao conectar
function emitLog(msg, erro) {
  const entry = { ts: new Date().toLocaleTimeString('pt-BR', { timeZone:'America/Sao_Paulo' }), msg, erro: !!erro };
  logBuffer.push(entry);
  if (logBuffer.length > 200) logBuffer.shift();
  if (io) io.emit('server_log', entry);
}
const _log = console.log.bind(console);
console.log = (...args) => {
  _log(...args);
  emitLog(args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' '), false);
};
const _err = console.error.bind(console);
console.error = (...args) => {
  _err(...args);
  emitLog(args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' '), true);
};

// ─── WhatsApp ─────────────────────────────────────────────────────────────────
async function conectarWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  authState = state; // salva para uso no resolverLid

  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth:                state,
    logger:              pino({ level: 'silent' }),
    printQRInTerminal:   false,
    browser:             Browsers.macOS('Desktop'),
    syncFullHistory:     false,
    markOnlineOnConnect: false,
  });

  whatsappStatus = 'aguardando_qr';
  io.emit('whatsapp_status', { status: whatsappStatus });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      qrCodeData = await QRCode.toDataURL(qr);
      whatsappStatus = 'aguardando_qr';
      io.emit('qr_code', { qr: qrCodeData });
      io.emit('whatsapp_status', { status: whatsappStatus });
    }
    if (connection === 'open') {
      whatsappStatus = 'conectado';
      qrCodeData     = null;
      io.emit('whatsapp_status', { status: whatsappStatus });
      console.log('✅ WhatsApp conectado!');
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      whatsappStatus = 'desconectado';
      io.emit('whatsapp_status', { status: whatsappStatus });
      if (code !== DisconnectReason.loggedOut) {
        console.log('🔄 Reconectando...');
        setTimeout(conectarWhatsApp, 3000);
      }
    }
  });

  sock.ev.on('creds.update', saveCreds);

  // Escuta atualizações de contatos — quando Baileys resolve nome/LID de um contato
  sock.ev.on('contacts.update', (updates) => {
    const lista = lerRespostas();
    for (const contact of updates) {
      try {
        const jidContato = contact.id || '';
        const nome = contact.notify || contact.name || '';
        if (!nome || !jidContato) continue;

        // Se é um LID, tenta mapear para um paciente
        if (jidContato.endsWith('@lid')) {
          const nomeLower = nome.toLowerCase();
          const match = lista.find(r =>
            r.nome.toLowerCase().includes(nomeLower.split(' ')[0]) ||
            nomeLower.includes(r.nome.toLowerCase().split(' ')[0])
          );
          if (match) {
            registrarLid(jidContato, match.telefone);
            console.log(`🔑 LID resolvido via contacts.update "${nome}": ${jidContato} → ${match.telefone}`);
          }
        }
      } catch {}
    }
  });

  // ── Receber respostas ────────────────────────────────────────────────────────
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;

      const jid = msg.key.remoteJid || '';

      // Ignora grupos e broadcasts
      if (jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) continue;

      // Só processa pessoais (@s.whatsapp.net) e @lid
      const isPessoal = jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid');
      if (!isPessoal) continue;

      // Extrai texto de todos os formatos possíveis
      const texto = (
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        msg.message?.imageMessage?.caption ||
        msg.message?.videoMessage?.caption ||
        msg.message?.buttonsResponseMessage?.selectedDisplayText ||
        msg.message?.listResponseMessage?.singleSelectReply?.selectedRowId ||
        msg.message?.templateButtonReplyMessage?.selectedDisplayText ||
        ''
      ).trim();

      console.log(`📩 JID:${jid} | texto:"${texto}" | campos:${Object.keys(msg.message||{}).join(',')}`);

      if (!texto) continue;

      // Resolve telefone
      let telefone = null;
      if (jid.endsWith('@s.whatsapp.net')) {
        telefone = jidParaTelefone(jid);
      } else if (jid.endsWith('@lid')) {
        // Tenta extrair número real dos metadados da própria mensagem
        try {
          // messageContextInfo pode ter o número real em peerJid ou outros campos
          const ctx = msg.message?.messageContextInfo;
          const deviceJid = ctx?.deviceListMetadata?.senderKeyHash
            ? null
            : ctx?.deviceJid || msg.message?.extendedTextMessage?.contextInfo?.participant;
          if (deviceJid && deviceJid.includes('@s.whatsapp.net')) {
            const telCtx = jidParaTelefone(deviceJid);
            if (telCtx) { registrarLid(jid, telCtx); }
          }
          // Tenta também via verifiedBizName ou pushName mapeando contra lista
          const pushName = msg.pushName || '';
          if (pushName) {
            const lista2 = lerRespostas();
            const match = lista2.find(r =>
              r.nome.toLowerCase().includes(pushName.toLowerCase()) ||
              pushName.toLowerCase().includes(r.nome.toLowerCase().split(' ')[0].toLowerCase())
            );
            if (match) {
              registrarLid(jid, match.telefone);
              console.log(`🔑 LID resolvido via pushName "${pushName}": ${jid} → ${match.telefone}`);
            }
          }
        } catch {}
        telefone = await resolverLid(jid);
        console.log(`🔑 LID ${jid} → ${telefone || 'NAO RESOLVIDO'}`);
      }

      // Busca cliente
      const lista   = lerRespostas();
      const cliente = telefone ? lista.find(r => r.telefone === telefone) : null;
      console.log(`👤 Cliente: ${cliente ? cliente.nome : `NAO ENCONTRADO (tel:${telefone})`}`);

      // Se LID não resolvido, tenta uma última vez via onWhatsApp
      if (!telefone && jid.endsWith('@lid') && texto) {
        try {
          // Baileys v7 — tenta resolver o LID consultando o servidor WA
          const lidNum = jid.replace('@lid', '');
          if (sock?.onWhatsApp) {
            const [result] = await sock.onWhatsApp(lidNum + '@lid').catch(() => [null]);
            if (result?.jid) {
              const tel = jidParaTelefone(result.jid);
              if (tel) {
                registrarLid(jid, tel);
                telefone = tel;
                console.log(`🔑 LID resolvido via onWhatsApp: ${jid} → ${tel}`);
              }
            }
          }
        } catch {}
      }

      // Se ainda não resolvido, guarda na fila para tentar depois
      if (!telefone && jid.endsWith('@lid') && texto) {
        const jaFila = filaPendentes.find(p => p.lid === jid && p.texto === texto);
        if (!jaFila) {
          filaPendentes.push({ lid: jid, texto, ts: Date.now() });
          console.log(`⏳ [FILA] Guardado para resolver depois: ${jid} | "${texto}"`);
        }
        // Limpa itens com mais de 2 horas
        const agora = Date.now();
        filaPendentes.splice(0, filaPendentes.length,
          ...filaPendentes.filter(p => agora - p.ts < 2*60*60*1000));
      }

      // Responde automaticamente pelo JID original (funciona com @lid também)
      const msgConfirmado = gerarMsgConfirmado();
      const msgRemarcar   = gerarMsgRemarcar();

      // Palavras que indicam confirmação automática
      const textoBruto = texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
      const confirmacaoAuto = [
        '1', 'um',
        'ok', 'okay', 'okk', 'okkk', 'okei', 'okey',
        'sim', 'siim', 'simm',
        'confirmo', 'confirmado', 'confirmada', 'confirmar', 'confirmei', 'confirmando',
        'certo', 'correto', 'certeza', 'com certeza', 'certissimo',
        'claro', 'claro que sim', 'e claro',
        'perfeito', 'perfeito demais', 'ta perfeito', 'esta perfeito',
        'otimo', 'otima', 'ta otimo', 'esta otimo',
        'ta bom', 'esta bom', 'tudo bem', 'tudo certo',
        'pode ser', 'pode ser sim', 'pode ser com certeza',
        'estarei', 'estarei la', 'estarei ai', 'estarei presente',
        'vou estar', 'vou estar la', 'vou estar ai',
        'ja confirmei', 'ja confirmado', 'ok estarei',
        'vai estar', 'vai estar la', 'vai estar ai',
        'ta combinado', 'ta marcado', 'ta fechado', 'ta garantido',
        'pode contar comigo', 'pode contar',
        'nao vou faltar', 'nao falto',
        'blz', 'tmj', 'fechou', 'beleza', 'tranquilo',
        'pode deixar', 'pode crer', 'confia',
        'top', 'show', 'legal', 'bacana', 'massa', 'sensacional',
        'maravilha', 'maravilhoso', 'maravilhosa', 'fantastico', 'fantastica',
        'incrivel', 'excelente', 'demais',
        'yes', 'yep', 'yeah'
      ].some(p => textoBruto === p || textoBruto.startsWith(p + ' ') || textoBruto.includes(p));

      const remarcarAuto = [
        '2', 'dois',
        'remarcar', 'remarco', 'remarcando', 'remarcou',
        'reagendar', 'reagendo', 'reagendei', 'reagendando',
        'nao posso', 'nao consigo', 'nao vou', 'nao vou poder',
        'nao vou conseguir', 'nao consigo ir', 'nao vou ir',
        'nao vou comparecer', 'nao tenho como', 'nao da', 'nao vai dar',
        'impossivel',
        'cancelar', 'cancelamento', 'cancelei', 'cancelando', 'cancelada', 'cancelado',
        'outra data', 'outro dia', 'outro horario', 'outra hora', 'outro momento',
        'nao posso nesse dia', 'nao posso nesse horario', 'nao posso agora',
        'nao estou disponivel', 'nao estou livre',
        'estou ocupado', 'estou ocupada',
        'tenho compromisso', 'tenho outro compromisso',
        'tenho reuniao', 'tenho trabalho', 'tenho aula', 'tenho viagem',
        'vou viajar', 'estou de ferias', 'estou fora',
        'nao estarei', 'nao estarei la', 'nao estarei ai',
        'pode remarcar', 'pode reagendar',
        'me remarque', 'me reagende',
        'vamos remarcar', 'vamos reagendar',
        'preciso remarcar', 'preciso reagendar',
        'gostaria de remarcar', 'gostaria de reagendar',
        'pode ser outro dia', 'pode ser outra hora',
        'marca outro dia', 'marca outra hora',
        'remarca para', 'reagenda para',
        'infelizmente nao', 'infelizmente nao consigo', 'infelizmente nao posso',
        'sinto muito', 'lamento nao poder', 'lamento nao conseguir',
        'nao rola', 'nao vai rolar',
        'ta complicado', 'ta dificil', 'ta apertado',
        'nao rola mesmo', 'de jeito nenhum', 'de forma nenhuma',
        'realmente nao posso', 'realmente nao consigo',
        'de verdade nao consigo', 'de verdade nao posso'
      ].some(p => textoBruto === p || textoBruto.startsWith(p + ' ') || textoBruto.includes(p));

      if (texto === '1' || (cliente && cliente.status === 'aguardando' && confirmacaoAuto && !remarcarAuto)) {
        if (cliente) atualizarResposta(telefone, 'confirmado', texto);
        try {
          await sock.sendMessage(jid, { text: msgConfirmado });
          console.log(`✅ Resposta automática enviada para ${jid}`);
        } catch (e) { console.error(`Erro resposta auto: ${e.message}`); }

      } else if (texto === '2' || (cliente && cliente.status === 'aguardando' && remarcarAuto)) {
        if (cliente) atualizarResposta(telefone, 'remarcar', texto);
        try {
          await sock.sendMessage(jid, { text: msgRemarcar });
          console.log(`🔄 Resposta automática enviada para ${jid}`);
        } catch (e) { console.error(`Erro resposta auto: ${e.message}`); }

      } else if (cliente && cliente.status === 'aguardando') {
        atualizarResposta(telefone, 'resposta_livre', texto);
      }
    }
  });
}

// ─── Rotas ────────────────────────────────────────────────────────────────────
// ─── Middleware de autenticação ──────────────────────────────────────────────
function autenticado(req, res, next) {
  const token = req.cookies?.token;
  if (token && sessoes.has(token)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ erro: 'Não autenticado.' });
  res.redirect('/login.html');
}
function somenteAdmin(req, res, next) {
  const token = req.cookies?.token;
  const sess  = sessoes.get(token);
  if (sess && sess.role === 'admin') return next();
  return res.status(403).json({ erro: 'Acesso restrito ao administrador.' });
}

// Parser de cookies simples (sem dependência extra)
app.use((req, res, next) => {
  req.cookies = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach(p => {
    const [k, ...v] = p.trim().split('=');
    if (k) req.cookies[k.trim()] = decodeURIComponent(v.join('='));
  });
  next();
});

// Rota de login
app.post('/api/login', (req, res) => {
  const { usuario, senha } = req.body;
  let role = null;
  if (usuario === AUTH_ADMIN   && senha === AUTH_ADMIN_SENHA) role = 'admin';
  else if (usuario === AUTH_USUARIO && senha === AUTH_SENHA)  role = 'cliente';
  if (role) {
    const token = crypto.randomBytes(32).toString('hex');
    sessoes.set(token, { usuario, role });
    res.setHeader('Set-Cookie', `token=${token}; Path=/; HttpOnly; Max-Age=43200; SameSite=None; Secure`);
    return res.json({ ok: true, role });
  }
  res.json({ ok: false });
});

// Rota para desconectar WhatsApp e gerar novo QR sem precisar apagar pasta na mão
app.post('/api/desconectar', (req, res) => {
  // Responde imediatamente — não aguarda logout (pode travar)
  res.json({ ok: true });
  
  // Executa desconexão em background
  (async () => {
    try {
      // Tenta encerrar graciosamente mas não bloqueia
      if (sock) {
        const s = sock;
        sock = null;
        setTimeout(() => { try { s.end(); } catch(e) {} }, 100);
      }
    } catch(e) {}
    
    // Apaga pasta de autenticação
    try {
      if (fs.existsSync(AUTH_DIR)) {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      }
    } catch(e) { console.error('Erro ao apagar auth:', e.message); }
    
    whatsappStatus = 'desconectado';
    qrCodeData     = null;
    io.emit('whatsapp_status', { status: whatsappStatus });
    console.log('🔄 Reconectando após desconexão manual...');
    
    // Aguarda 1.5s e gera novo QR
    setTimeout(conectarWhatsApp, 1500);
  })();
});

// Rota de logout
app.post('/api/logout', (req, res) => {
  const token = req.cookies?.token;
  if (token) sessoes.delete(token);
  res.setHeader('Set-Cookie', 'token=; Path=/; Max-Age=0; SameSite=None; Secure');
  res.json({ ok: true });
});

// Retorna role do usuário logado
app.get('/api/me', (req, res) => {
  const token = req.cookies?.token;
  const sess  = sessoes.get(token);
  res.json({ role: sess?.role || 'cliente', usuario: sess?.usuario || '' });
});

// Retorna role — antes do middleware de auth
app.get('/api/role', (req, res) => {
  const token = req.cookies?.token;
  const sess  = sessoes.get(token);
  console.log(`🔑 /api/role token=${token ? token.substring(0,8)+'...' : 'NENHUM'} role=${sess?.role || 'nenhum'}`);
  res.json({ role: sess?.role || 'cliente', usuario: sess?.usuario || '' });
});

// Página de login — pública
app.get('/login.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

// Rota raiz — redireciona para login se não autenticado
app.get('/', (req, res, next) => {
  const token = req.cookies?.token;
  if (token && sessoes.has(token)) {
    return res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
  res.redirect('/login.html');
});

// Todas as outras rotas exigem autenticação
app.use(autenticado);

app.get('/api/status', (req, res) => res.json({ status: whatsappStatus, qr: qrCodeData }));

app.post('/api/importar', upload.single('planilha'), (req, res) => {
  if (!req.file) return res.status(400).json({ erro: 'Nenhum arquivo enviado.' });
  try {
    const wb   = XLSX.readFile(req.file.path);
    const ws   = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
    fs.unlinkSync(req.file.path);
    if (!rows.length) return res.status(400).json({ erro: 'Planilha vazia.' });
    const cols = Object.keys(rows[0]);
    if (!cols.includes('Paciente') || !cols.includes('Contato'))
      return res.status(400).json({ erro: 'Formato incorreto.', colunas: cols });
    const r = parsearPlanilha(rows);
    io.emit('lista_atualizada', lerRespostas());
    res.json({ importados: r.novos.length, ignorados: r.ignorados.length, total: r.total });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

app.get('/api/agendamentos', (req, res) => res.json(lerRespostas()));

app.get('/api/exportar', async (req, res) => {
  if (disparoAtivo) return res.status(423).json({ erro: 'Disparo em andamento. Aguarde o fim do envio para exportar.' });
  const lista  = lerRespostas();
  const label  = { confirmado:'Confirmado', remarcar:'Remarcar', aguardando:'Sem resposta', resposta_livre:'Resposta livre' };
  const dataHoje = new Date().toLocaleDateString('pt-BR').replace(/\//g,'-');

  const CORES = {
    'Confirmado':     { bg:'D4F5E6', txt:'1a7a4a' },
    'Remarcar':       { bg:'FEEBD8', txt:'E07020' },
    'Sem resposta':   { bg:'FFF3DC', txt:'E8A020' },
    'Resposta livre': { bg:'EDE9FE', txt:'7C3AED' },
  };

  try {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Respostas');

    // Larguras
    ws.columns = [
      { key:'nome',         width:32 },
      { key:'telefone',     width:15 },
      { key:'data',         width:13 },
      { key:'dia',          width:14 },
      { key:'hora',         width:7  },
      { key:'profissional', width:28 },
      { key:'procedimento', width:28 },
      { key:'status',       width:16 },
      { key:'resposta',     width:35 },
      { key:'respondidoEm', width:20 },
      { key:'disparado',    width:10 },
    ];

    // Cabeçalho
    const cabRow = ws.addRow(['Nome','Telefone','Data','Dia','Hora','Profissional','Procedimento','Status','Resposta','Respondido em','Disparado']);
    cabRow.height = 30;
    cabRow.eachCell(cell => {
      cell.fill      = { type:'pattern', pattern:'solid', fgColor:{ argb:'FF2E7D9B' } };
      cell.font      = { bold:true, color:{ argb:'FFFFFFFF' }, name:'Arial', size:10 };
      cell.alignment = { horizontal:'center', vertical:'middle', wrapText:true };
      cell.border    = { top:{style:'thin',color:{argb:'FFDDE3EA'}}, bottom:{style:'thin',color:{argb:'FFDDE3EA'}}, left:{style:'thin',color:{argb:'FFDDE3EA'}}, right:{style:'thin',color:{argb:'FFDDE3EA'}} };
    });

    // Dados
    lista.forEach(r => {
      const statusLabel = label[r.status] || r.status;
      const cor = CORES[statusLabel] || { bg:'FFFFFF', txt:'1A2E3B' };
      const row = ws.addRow({
        nome: r.nome||'', telefone: r.telefone||'', data: r.data||'',
        dia: r.diaSemana||'', hora: r.hora||'', profissional: r.doutor||'',
        procedimento: r.procedimento||'', status: statusLabel,
        resposta: r.resposta||'', respondidoEm: r.respondidoEm||'',
        disparado: r.disparado?'Sim':'Não',
      });
      row.height = 18;
      row.eachCell((cell, colNum) => {
        cell.fill   = { type:'pattern', pattern:'solid', fgColor:{ argb:'FF'+cor.bg } };
        cell.font   = { name:'Arial', size:10, color:{ argb:'FF'+cor.txt }, bold: colNum===8 };
        cell.alignment = { vertical:'middle', horizontal: colNum===8?'center':'left' };
        cell.border = { top:{style:'thin',color:{argb:'FFDDE3EA'}}, bottom:{style:'thin',color:{argb:'FFDDE3EA'}}, left:{style:'thin',color:{argb:'FFDDE3EA'}}, right:{style:'thin',color:{argb:'FFDDE3EA'}} };
      });
    });

    // Cabeçalho fixo e filtro
    ws.views = [{ state:'frozen', ySplit:1 }];
    ws.autoFilter = { from:'A1', to: `K${lista.length+1}` };

    // Aba resumo
    const ws2 = wb.addWorksheet('Resumo');
    ws2.columns = [{ width:22 },{ width:16 }];
    const confirm  = lista.filter(r=>r.status==='confirmado').length;
    const remarcar = lista.filter(r=>r.status==='remarcar').length;
    const semResp  = lista.filter(r=>r.status==='aguardando').length;
    const livre    = lista.filter(r=>r.status==='resposta_livre').length;
    [
      ['Indicador','Quantidade','2E7D9B',true],
      ['Total disparado', lista.length,'2E7D9B',false],
      ['Confirmados',     confirm,     '1a7a4a',false],
      ['Remarcar',        remarcar,    'E07020',false],
      ['Sem resposta',    semResp,     'E8A020',false],
      ['Resposta livre',  livre,       '7C3AED',false],
    ].forEach(([ind,val,cor,hdr]) => {
      const bg = hdr ? '2E7D9B' : (CORES[ind]?.bg || 'F8FAFC');
      const r2 = ws2.addRow([ind, val]);
      r2.height = 24;
      r2.eachCell((cell,ci) => {
        cell.fill      = { type:'pattern', pattern:'solid', fgColor:{ argb:'FF'+bg } };
        cell.font      = { bold:true, name:'Arial', size:11, color:{ argb: hdr?'FFFFFFFF':'FF'+cor } };
        cell.alignment = { horizontal: ci===2?'center':'left', vertical:'middle' };
        cell.border    = { top:{style:'thin',color:{argb:'FFDDE3EA'}}, bottom:{style:'thin',color:{argb:'FFDDE3EA'}}, left:{style:'thin',color:{argb:'FFDDE3EA'}}, right:{style:'thin',color:{argb:'FFDDE3EA'}} };
      });
    });

    res.setHeader('Content-Disposition', `attachment; filename="Respostas_${dataHoje}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    await wb.xlsx.write(res);
    res.end();
  } catch(e) {
    console.error('Erro exportar:', e.message);
    res.status(500).json({ erro: 'Erro ao gerar planilha.' });
  }
});

// Função central de disparo — usada pela rota e pelo agendamento
async function executarDisparo(ids) {
  if (whatsappStatus !== 'conectado') { console.error('📅 Disparo agendado abortado: WhatsApp não conectado.'); return; }
  if (disparoAtivo) { console.error('📅 Disparo agendado abortado: já há disparo em andamento.'); return; }

  const lista = lerRespostas();
  const alvo  = ids
    ? lista.filter(r => ids.includes(r.id) && r.status === 'aguardando')
    : lista.filter(r => !r.disparado && r.status === 'aguardando');
  if (!alvo.length) { console.log('📅 Nenhum paciente aguardando.'); return; }

  console.log(`🚀 Iniciando disparo para ${alvo.length} pacientes...`);
  disparoAtivo = true;
  disparoState = { ativo: true, enviados: 0, total: alvo.length, inicio: Date.now() };
  io.emit('disparo_iniciado', { total: alvo.length });

  const lote = criarLote(alvo, 'disparo');
  salvarLote(lote);
  io.emit('lote_criado', { id: lote.id, data: lote.data, hora: lote.hora, total: lote.total });

  for (const cliente of alvo) {
    try {
      if (whatsappStatus !== 'conectado') {
        console.log('⏳ WhatsApp desconectado. Aguardando reconexão (30s)...');
        await new Promise(r => setTimeout(r, 30000));
        if (whatsappStatus !== 'conectado') {
          console.log('❌ Não reconectou. Abortando.');
          break;
        }
      }

      const tel55 = '55' + cliente.telefone;
      const jid   = tel55 + '@s.whatsapp.net';

      const msgTexto = gerarMsgDisparo(cliente);

      const resultado = await sock.sendMessage(jid, { text: msgTexto });

      console.log(`📬 Resultado envio:`, JSON.stringify({
        status: resultado?.status, id: resultado?.key?.id,
        remoteJid: resultado?.key?.remoteJid, fromMe: resultado?.key?.fromMe,
      }));

      const jidRetornado = resultado?.key?.remoteJid;
      // Registra o JID enviado (@s.whatsapp.net → telefone)
      registrarLid(jid, cliente.telefone);
      // Registra o JID retornado se diferente (pode ser @lid)
      if (jidRetornado && jidRetornado !== jid) {
        registrarLid(jidRetornado, cliente.telefone);
      }
      // Tenta buscar o LID via contatos do Baileys (participante ou lid interno)
      try {
        const participant = resultado?.key?.participant;
        if (participant && participant !== jid && participant !== jidRetornado) {
          registrarLid(participant, cliente.telefone);
        }
        // Baileys v7 — busca LID nos contatos em cache
        if (sock?.store?.contacts) {
          const contato = sock.store.contacts[jid] || sock.store.contacts[jidRetornado];
          if (contato?.lid) registrarLid(contato.lid + '@lid', cliente.telefone);
        }
        // Último recurso: consulta WA para obter o LID
        if (sock?.onWhatsApp) {
          const numTel = '55' + cliente.telefone.replace(/^55/,'');
          const [info] = await sock.onWhatsApp(numTel).catch(()=>[null]);
          if (info?.lid) {
            const lidCompleto = info.lid.includes('@') ? info.lid : info.lid + '@lid';
            registrarLid(lidCompleto, cliente.telefone);
            console.log(`🔗 LID obtido via onWhatsApp: ${lidCompleto} → ${cliente.telefone}`);
          }
        }
      } catch {}

      console.log(`📤 Enviado para ${cliente.nome} (${cliente.telefone})`);

      const listaAtual = lerRespostas();
      const idx = listaAtual.findIndex(r => r.id === cliente.id);
      if (idx !== -1) {
        listaAtual[idx].disparado   = true;
        listaAtual[idx].disparadoEm = new Date().toLocaleString('pt-BR');
        salvarRespostas(listaAtual);
      }
      lote.enviados++;
      disparoState.enviados++;
      salvarLote(lote);
      io.emit('disparo_progresso', { id: cliente.id, nome: cliente.nome, enviados: disparoState.enviados, total: disparoState.total, inicio: disparoState.inicio });

      const delay = 22000 + Math.floor(Math.random() * 16000);
      console.log(`⏳ Aguardando ${Math.round(delay/1000)} segundos...`);
      await new Promise(r => setTimeout(r, delay));

      const enviados = alvo.indexOf(cliente) + 1;
      if (enviados % 15 === 0 && enviados < alvo.length) {
        const pausaMin = 4;
        console.log(`\n⏸️  Lote ${enviados/50} concluído (${enviados}/${alvo.length}). Pausando ${pausaMin} minutos...`);
        io.emit('disparo_pausa', { mensagem: `Pausa de ${pausaMin} min entre lotes`, enviados, total: alvo.length });
        await new Promise(r => setTimeout(r, pausaMin * 60 * 1000));
        console.log('▶️  Retomando...\n');
      }

    } catch (e) {
      const erroMsg = e.message || String(e);
      console.error(`❌ Erro ${cliente.nome}: ${erroMsg}`);
      io.emit('disparo_erro', { id: cliente.id, nome: cliente.nome, erro: erroMsg });

      if (erroMsg.includes('Connection Closed') || erroMsg.includes('Connection Terminated') || erroMsg.includes('undefined')) {
        console.log('🔄 Conexão perdida. Aguardando reconexão (30s)...');
        io.emit('disparo_pausa', { mensagem: 'Conexão perdida — aguardando reconexão...', enviados: lote.enviados, total: alvo.length });
        await new Promise(r => setTimeout(r, 30000));
        if (whatsappStatus !== 'conectado') {
          console.log('⏳ Ainda desconectado. Aguardando mais 30s...');
          await new Promise(r => setTimeout(r, 30000));
        }
        if (whatsappStatus !== 'conectado') {
          console.log('❌ WhatsApp não reconectou. Abortando disparo.');
          break;
        }
        console.log('✅ Reconectado! Retentando: ' + cliente.nome);
        try {
          const tel55r = '55' + cliente.telefone;
          const jidr   = tel55r + '@s.whatsapp.net';
          const msgR   = gerarMsgDisparo(cliente);
          const res2   = await sock.sendMessage(jidr, { text: msgR });
          const jidR2  = res2?.key?.remoteJid;
          if (jidR2 && jidR2 !== jidr) registrarLid(jidR2, cliente.telefone);
          console.log(`📤 Reenviado após reconexão: ${cliente.nome}`);
          const la2 = lerRespostas();
          const i2  = la2.findIndex(r => r.id === cliente.id);
          if (i2 !== -1) { la2[i2].disparado = true; la2[i2].disparadoEm = new Date().toLocaleString('pt-BR'); salvarRespostas(la2); }
          lote.enviados++; disparoState.enviados++;
          salvarLote(lote);
          io.emit('disparo_progresso', { id: cliente.id, nome: cliente.nome, enviados: disparoState.enviados, total: disparoState.total, inicio: disparoState.inicio });
          await new Promise(r => setTimeout(r, 22000 + Math.floor(Math.random() * 16000)));
        } catch(e2) { console.error(`❌ Falhou novamente ${cliente.nome}: ${e2.message}`); }
      }
    }
  }

  disparoAtivo = false;
  disparoState = { ativo: false, enviados: 0, total: 0, inicio: null };
  lote.concluido   = true;
  lote.concluidoEm = new Date().toLocaleString('pt-BR');
  salvarLote(lote);
  io.emit('disparo_concluido', { total: alvo.length });
  io.emit('lote_atualizado', lote);
  console.log('✅ Disparo concluido!');

  // Após disparo: tenta resolver fila usando contatos em cache do Baileys
  (async () => {
    if (!filaPendentes.length) return;
    console.log(`🔍 Resolvendo ${filaPendentes.length} LIDs pendentes via cache de contatos...`);

    // Monta mapa de nome parcial → telefone dos pacientes enviados
    const nomeParaTel = {};
    alvo.forEach(p => {
      const nomes = p.nome.toLowerCase().split(' ');
      nomes.forEach(n => { if (n.length > 2) nomeParaTel[n] = p.telefone; });
    });

    // Percorre os LIDs pendentes e tenta resolver via pushName em cache
    const lidMapAtual = lerLidMap();
    for (const item of filaPendentes) {
      if (lidMapAtual[item.lid]) continue; // já resolvido

      // Tenta via contatos do Baileys store
      try {
        if (sock?.store?.contacts) {
          const contato = sock.store.contacts[item.lid];
          if (contato?.notify || contato?.name) {
            const nome = (contato.notify || contato.name || '').toLowerCase();
            // Tenta match com pacientes enviados
            for (const [palavra, tel] of Object.entries(nomeParaTel)) {
              if (nome.includes(palavra) || palavra.includes(nome.split(' ')[0])) {
                registrarLid(item.lid, tel);
                console.log(`🔑 LID resolvido via store.contacts: ${item.lid} → ${tel}`);
                break;
              }
            }
          }
        }
      } catch {}

      await new Promise(r => setTimeout(r, 100));
    }

    tentarResolverFila();
    console.log(`✅ Resolução pós-disparo concluída. Fila restante: ${filaPendentes.length}`);
  })();
}

// Rota para listar LIDs pendentes (admin)
app.get('/api/pendentes', autenticado, (req, res) => {
  res.json(filaPendentes.map(p => ({
    lid: p.lid, texto: p.texto, ts: p.ts
  })));
});

// Rota para vincular LID manualmente a um paciente
app.post('/api/pendentes/vincular', autenticado, async (req, res) => {
  const { lid, telefone } = req.body;
  if (!lid || !telefone) return res.status(400).json({ erro: 'lid e telefone obrigatórios' });

  registrarLid(lid, telefone);

  // Processa todos os pendentes desse LID
  const itens = filaPendentes.filter(p => p.lid === lid);
  if (itens.length) {
    const lista = lerRespostas();
    const cliente = lista.find(r => r.telefone === telefone);
    if (cliente) {
      // Usa o primeiro texto relevante (descarta protocolMessages vazios)
      const item = itens.find(i => i.texto) || itens[0];
      atualizarResposta(telefone, classificarResposta(item.texto), item.texto);
    }
    // Remove da fila
    filaPendentes.splice(0, filaPendentes.length, ...filaPendentes.filter(p => p.lid !== lid));
  }

  res.json({ ok: true, processados: itens.length });
});

// Continuar disparo — envia apenas para quem ainda não recebeu (disparado=false)
app.post('/api/disparar/continuar', autenticado, async (req, res) => {
  if (whatsappStatus !== 'conectado') return res.status(400).json({ erro: 'WhatsApp não conectado.' });
  if (disparoAtivo)                   return res.status(400).json({ erro: 'Disparo em andamento.' });

  const lista = lerRespostas();
  const alvo  = lista.filter(r => !r.disparado && r.status === 'aguardando');
  if (!alvo.length) return res.json({ enviados: 0, mensagem: 'Nenhum paciente pendente.' });

  res.json({ enviados: alvo.length, mensagem: `Continuando para ${alvo.length} pacientes...` });
  executarDisparo(null); // null = todos não disparados
});

// ─── Unidade da sessão ───────────────────────────────────────────────────────
let unidadeSessao = null;
function nomeUnidade() { return unidadeSessao?.nome || null; }

// ─── Templates de mensagem (variação aleatória anti-spam) ────────────────────
// Controle de último template usado por categoria — evita repetição consecutiva
const ultimoTemplate = { disparo: -1, confirmado: -1, remarcar: -1, reenvio: -1 };

function sortearSemRepetir(categoria, total) {
  if (total <= 1) return 0;
  let idx;
  do {
    idx = Math.floor(Math.random() * total);
  } while (idx === ultimoTemplate[categoria]);
  ultimoTemplate[categoria] = idx;
  console.log(`🎲 [TEMPLATE-DEBUG] categoria="${categoria}" sorteado=${idx} total=${total}`);
  return idx;
}

function gerarMsgDisparo(cliente) {
  console.log(`🎲 [TEMPLATE-DEBUG] gerarMsgDisparo chamado para: ${cliente.nome} (${cliente.telefone})`);
  const unidade = nomeUnidade() || "Orthopride Guarulhos";
  const hora  = cliente.hora  ? `⏰ *Horário:* ${cliente.hora}\n`     : '';
  const dr    = cliente.doutor && cliente.doutor.trim() ? `👨‍⚕️ *Profissional:* ${cliente.doutor}\n` : '';
  const proc  = cliente.procedimento ? `🦷 *Procedimento:* ${cliente.procedimento}\n` : '';
  const dataLinha = `📅 *Data:* ${cliente.data} (${cliente.diaSemana || ''})\n`;

  const templates = [
    // Variação 1 — formal (original)
    `Olá, *${cliente.nome}*! 👋\n\n` +
    `A *${unidade}* quer lembrá-lo(a) da sua consulta agendada:\n\n` +
    dataLinha + hora + dr + proc +
    `\nPor favor, confirme sua presença respondendo:\n` +
    `*1* – Confirmar a consulta\n` +
    `*2* – Solicitar remarcação`,

    // Variação 2 — direta, mais curta
    `Oi, *${cliente.nome}*!\n\n` +
    `Passando para confirmar seu atendimento na *${unidade}*:\n\n` +
    `📅 ${cliente.data} (${cliente.diaSemana || ''}) às ` + (cliente.hora ? `🕐 *${cliente.hora}*\n` : '\n') +
    dr + proc +
    `\nResponda *1* para confirmar ou *2* se precisar remarcar. 😊`,

    // Variação 3 — acolhedora
    `Olá, *${cliente.nome}*! Tudo bem?\n\n` +
    `Aqui é da *${unidade}* — é hora de lembrar você do seu agendamento:\n\n` +
    `🗓️ ${cliente.data}, ${cliente.diaSemana || ''}\n` +
    (cliente.hora ? `⏰ ${cliente.hora}\n` : '') +
    (cliente.doutor && cliente.doutor.trim() ? `👨‍⚕️ ${cliente.doutor}\n` : '') +
    (cliente.procedimento ? `🦷 ${cliente.procedimento}\n` : '') +
    `\nPara confirmar, responda *1*.\n` +
    `Se precisar mudar a data, responda *2*.\n\n` +
    `Te esperamos! 🙂`,
  ];

  return templates[sortearSemRepetir('disparo', templates.length)];
}

function gerarMsgConfirmado() {
  const templates = [
    `Presença *confirmada*! Obrigado. 😊\n\n` +
    `Te esperamos no horário agendado.\n\n` +
    `Em caso de cancelamento, entre em contato com antecedência. 🙏`,

    `Prontinho, *confirmado*! ✅\n\n` +
    `Te esperamos no horário agendado.\n\n` +
    `Precisa cancelar? Avise com antecedência. 😊`,

    `Que ótimo! Sua presença está *confirmada*. 🙌\n\n` +
    `Estaremos te esperando no horário marcado.\n\n` +
    `Qualquer imprevisto, nos avise com antecedência. 🙏`,
  ];
  return templates[sortearSemRepetir('confirmado', templates.length)];
}

function gerarMsgReenvio(cliente) {
  const hora = cliente.hora         ? `🕐 *Hora:* ${cliente.hora}\n`                 : '';
  const proc = cliente.procedimento ? `🦷 *Procedimento:* ${cliente.procedimento}\n` : '';
  const dr   = cliente.doutor       ? `👨‍⚕️ *Profissional:* ${cliente.doutor}\n`      : '';
  const dataLinha = `📅 *Data:* ${cliente.data} (${cliente.diaSemana || ''})\n`;

  const templates = [
    `⚠️ *Lembrete importante!*\n\n` +
    `Olá, *${cliente.nome}*! Ainda não recebemos sua confirmação para a consulta:\n\n` +
    dataLinha + hora + dr + proc +
    `\nPor favor, confirme respondendo:\n` +
    `*1* – Confirmar\n` +
    `*2* – Solicitar remarcação`,

    `Oi, *${cliente.nome}*! 👋\n\n` +
    `Notamos que você ainda não respondeu sobre sua consulta:\n\n` +
    dataLinha + hora + dr + proc +
    `\nPode confirmar pra gente? Responda *1* para confirmar ou *2* para remarcar. 😊`,

    `Olá, *${cliente.nome}*!\n\n` +
    `Passando novamente para saber sobre sua consulta:\n\n` +
    dataLinha + hora + dr + proc +
    `\nResponda *1* se vai poder vir, ou *2* se precisar de outra data. 🙂`,
  ];

  return templates[sortearSemRepetir('reenvio', templates.length)];
}

function gerarMsgRemarcar() {
  const templates = [
    `Solicitação de remarcação recebida!\n\n` +
    `Em breve nossa equipe entrará em contato. 😊\n\n` +
    `Caso precise falar antes, é só chamar aqui. 📲`,

    `Entendido! Recebemos seu pedido de remarcação. 🔄\n\n` +
    `Nossa equipe vai te chamar em breve para reagendar.\n\n` +
    `Precisa falar agora? É só responder aqui. 📲`,

    `Sem problemas! Anotamos seu pedido de remarcação. 😊\n\n` +
    `Nossa equipe vai entrar em contato em breve para encontrar um novo horário.\n\n` +
    `Se quiser adiantar algo, pode falar aqui mesmo. 📲`,
  ];
  return templates[sortearSemRepetir('remarcar', templates.length)];
}
app.get('/api/unidades/sessao', autenticado, (req, res) => res.json(unidadeSessao || null));
app.post('/api/unidades/sessao', autenticado, (req, res) => {
  const { id } = req.body;
  const lista = lerUnidades();
  const u = lista.find(u => u.id === parseInt(id));
  if (!u) return res.status(404).json({ erro: 'Unidade não encontrada.' });
  unidadeSessao = u;
  res.json({ ok: true, unidade: u });
});

app.post('/api/disparar', async (req, res) => {
  if (whatsappStatus !== 'conectado') return res.status(400).json({ erro: 'WhatsApp nao conectado.' });
  if (disparoAtivo)                   return res.status(400).json({ erro: 'Disparo em andamento.' });

  const lista = lerRespostas();
  const alvo  = lista.filter(r => !r.disparado && r.status === 'aguardando');
  if (!alvo.length) return res.json({ enviados: 0, mensagem: 'Nenhuma mensagem pendente.' });

  res.json({ enviados: alvo.length, mensagem: `Iniciando para ${alvo.length} pacientes...` });
  executarDisparo(null); // null = pega todos aguardando
});

// Reenviar para quem foi disparado mas não respondeu
app.post('/api/reenviar', async (req, res) => {
  if (whatsappStatus !== 'conectado') return res.status(400).json({ erro: 'WhatsApp nao conectado.' });
  if (disparoAtivo)                   return res.status(400).json({ erro: 'Disparo em andamento.' });

  const lista = lerRespostas();
  // Quem foi disparado E ainda está aguardando
  const alvo  = lista.filter(r => r.disparado && r.status === 'aguardando');
  if (!alvo.length) return res.json({ enviados: 0, mensagem: 'Nenhum paciente sem resposta.' });

  res.json({ enviados: alvo.length, mensagem: `Reenviando para ${alvo.length} pacientes sem resposta...` });

  disparoAtivo = true;
  (async () => {
    // Cria lote para o reenvio
    const loteReenvio = criarLote(alvo, 'reenvio');
    io.emit('lote_criado', { id: loteReenvio.id, data: loteReenvio.data, hora: loteReenvio.hora, total: loteReenvio.total });

    for (const cliente of alvo) {
      try {
        const jid = telefoneParaJid(cliente.telefone);
        registrarLid(jid, cliente.telefone);

        const msgTexto = gerarMsgReenvio(cliente);

        const resultado = await sock.sendMessage(jid, { text: msgTexto });
        const jidRetornado = resultado?.key?.remoteJid;
        if (jidRetornado && jidRetornado !== jid) registrarLid(jidRetornado, cliente.telefone);

        // Atualiza disparadoEm no respostas.json
        const listaAtual = lerRespostas();
        const idxAtual   = listaAtual.findIndex(r => r.id === cliente.id);
        if (idxAtual !== -1) {
          listaAtual[idxAtual].disparado   = true;
          listaAtual[idxAtual].disparadoEm = new Date().toLocaleString('pt-BR');
          salvarRespostas(listaAtual);
          io.emit('resposta_atualizada', listaAtual[idxAtual]);
        }

        // Incrementa enviados no lote de reenvio
        loteReenvio.enviados++;
        salvarLote(loteReenvio);

        disparoState.enviados++;
        console.log(`🔁 Reenviado para ${cliente.nome} (${cliente.telefone})`);
        io.emit('disparo_progresso', { id: cliente.id, nome: cliente.nome, enviados: disparoState.enviados, total: disparoState.total, inicio: disparoState.inicio });

        const delay = 22000 + Math.floor(Math.random() * 16000);
        console.log(`⏳ Aguardando ${Math.round(delay/1000)} segundos...`);
        await new Promise(r => setTimeout(r, delay));

        const enviados = alvo.indexOf(cliente) + 1;
        if (enviados % 50 === 0 && enviados < alvo.length) {
          const pausaMin = 5;
          console.log(`\n⏸️  Pausa de ${pausaMin} minutos...`);
          io.emit('disparo_pausa', { mensagem: `Pausa de ${pausaMin} min entre lotes`, enviados, total: alvo.length });
          await new Promise(r => setTimeout(r, pausaMin * 60 * 1000));
          console.log('▶️  Retomando...\n');
        }
      } catch (e) {
        console.error(`❌ Erro reenvio ${cliente.nome}: ${e.message}`);
        io.emit('disparo_erro', { id: cliente.id, nome: cliente.nome, erro: e.message });
      }
    }
    disparoAtivo = false;
    disparoState = { ativo: false, enviados: 0, total: 0, inicio: null };
    // Marca lote de reenvio como concluído
    loteReenvio.concluido   = true;
    loteReenvio.concluidoEm = new Date().toLocaleString('pt-BR');
    salvarLote(loteReenvio);
    io.emit('disparo_concluido', { total: alvo.length });
    console.log('✅ Reenvio concluido!');
  })();
});

// ─── Rotas de lotes ───────────────────────────────────────────────────────────
app.get('/api/lotes', (req, res) => {
  // Sincroniza com respostas.json antes de retornar
  sincronizarLotes();
  const lotes = lerLotes().map(l => ({
    id: l.id, tipo: l.tipo, data: l.data, hora: l.hora,
    criadoEm: l.criadoEm, total: l.total, enviados: l.enviados,
    concluido: l.concluido, concluidoEm: l.concluidoEm || '',
    confirmados:    l.pacientes?.filter(p => p.status === 'confirmado').length    || 0,
    remarcar:       l.pacientes?.filter(p => p.status === 'remarcar').length       || 0,
    aguardando:     l.pacientes?.filter(p => p.status === 'aguardando').length     || 0,
    livre:          l.pacientes?.filter(p => p.status === 'resposta_livre').length || 0,
  }));
  res.json(lotes);
});

app.get('/api/lotes/:id', (req, res) => {
  const lote = lerLotes().find(l => l.id === parseInt(req.params.id));
  if (!lote) return res.status(404).json({ erro: 'Lote não encontrado.' });
  res.json(lote);
});

app.get('/api/lotes/:id/exportar', async (req, res) => {
  const lote = lerLotes().find(l => l.id === parseInt(req.params.id));
  if (!lote) return res.status(404).json({ erro: 'Lote não encontrado.' });

  const label = { confirmado:'Confirmado', remarcar:'Remarcar', aguardando:'Sem resposta', resposta_livre:'Resposta livre' };
  const CORES = {
    'Confirmado':     { bg:'D4F5E6', txt:'1a7a4a' },
    'Remarcar':       { bg:'FEEBD8', txt:'E07020' },
    'Sem resposta':   { bg:'FFF3DC', txt:'E8A020' },
    'Resposta livre': { bg:'EDE9FE', txt:'7C3AED' },
  };

  try {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Pacientes');

    ws.columns = [
      { key:'nome',         width:30 },
      { key:'telefone',     width:15 },
      { key:'data',         width:13 },
      { key:'hora',         width:7  },
      { key:'profissional', width:28 },
      { key:'procedimento', width:28 },
      { key:'status',       width:16 },
      { key:'resposta',     width:35 },
      { key:'respondidoEm', width:20 },
    ];

    const cabRow = ws.addRow(['Nome','Telefone','Data Consulta','Hora','Profissional','Procedimento','Status','Resposta','Respondido em']);
    cabRow.height = 30;
    cabRow.eachCell(cell => {
      cell.fill      = { type:'pattern', pattern:'solid', fgColor:{ argb:'FF2E7D9B' } };
      cell.font      = { bold:true, color:{ argb:'FFFFFFFF' }, name:'Arial', size:10 };
      cell.alignment = { horizontal:'center', vertical:'middle', wrapText:true };
      cell.border    = { top:{style:'thin',color:{argb:'FFDDE3EA'}}, bottom:{style:'thin',color:{argb:'FFDDE3EA'}}, left:{style:'thin',color:{argb:'FFDDE3EA'}}, right:{style:'thin',color:{argb:'FFDDE3EA'}} };
    });

    lote.pacientes.forEach(p => {
      const statusLabel = label[p.status] || p.status;
      const cor = CORES[statusLabel] || { bg:'FFFFFF', txt:'1A2E3B' };
      const row = ws.addRow({
        nome: p.nome||'', telefone: p.telefone||'', data: p.data||'',
        hora: p.hora||'', profissional: p.doutor||'', procedimento: p.procedimento||'',
        status: statusLabel, resposta: p.resposta||'', respondidoEm: p.respondidoEm||'',
      });
      row.height = 18;
      row.eachCell((cell, colNum) => {
        cell.fill      = { type:'pattern', pattern:'solid', fgColor:{ argb:'FF'+cor.bg } };
        cell.font      = { name:'Arial', size:10, color:{ argb:'FF'+cor.txt }, bold: colNum===7 };
        cell.alignment = { vertical:'middle', horizontal: colNum===7?'center':'left' };
        cell.border    = { top:{style:'thin',color:{argb:'FFDDE3EA'}}, bottom:{style:'thin',color:{argb:'FFDDE3EA'}}, left:{style:'thin',color:{argb:'FFDDE3EA'}}, right:{style:'thin',color:{argb:'FFDDE3EA'}} };
      });
    });

    ws.views = [{ state:'frozen', ySplit:1 }];
    ws.autoFilter = { from:'A1', to:`I${lote.pacientes.length+1}` };

    const ws2 = wb.addWorksheet('Resumo');
    ws2.columns = [{ width:22 },{ width:20 }];
    const confirm  = lote.pacientes.filter(p=>p.status==='confirmado').length;
    const remarcar = lote.pacientes.filter(p=>p.status==='remarcar').length;
    const semResp  = lote.pacientes.filter(p=>p.status==='aguardando').length;
    const livre    = lote.pacientes.filter(p=>p.status==='resposta_livre').length;
    [
      ['Lote',           `${lote.data} às ${lote.hora}`, '2E7D9B', true],
      ['Tipo',           lote.tipo==='reenvio'?'Reenvio':'Disparo', '2E7D9B', true],
      ['Total enviado',  lote.enviados||lote.pacientes.length, '2E7D9B', false],
      ['Confirmados',    confirm,  '1a7a4a', false],
      ['Remarcar',       remarcar, 'E07020', false],
      ['Sem resposta',   semResp,  'E8A020', false],
      ['Resposta livre', livre,    '7C3AED', false],
      ['Exportado em',   new Date().toLocaleString('pt-BR'), '2E7D9B', true],
    ].forEach(([ind, val, cor, hdr]) => {
      const bg = hdr ? '2E7D9B' : ({'Confirmados':'D4F5E6','Remarcar':'FEEBD8','Sem resposta':'FFF3DC','Resposta livre':'EDE9FE'}[ind]||'F8FAFC');
      const r2 = ws2.addRow([ind, val]);
      r2.height = 24;
      r2.eachCell((cell, ci) => {
        cell.fill      = { type:'pattern', pattern:'solid', fgColor:{ argb:'FF'+bg } };
        cell.font      = { bold:true, name:'Arial', size:11, color:{ argb: hdr?'FFFFFFFF':'FF'+cor } };
        cell.alignment = { horizontal: ci===2?'center':'left', vertical:'middle' };
        cell.border    = { top:{style:'thin',color:{argb:'FFDDE3EA'}}, bottom:{style:'thin',color:{argb:'FFDDE3EA'}}, left:{style:'thin',color:{argb:'FFDDE3EA'}}, right:{style:'thin',color:{argb:'FFDDE3EA'}} };
      });
    });

    const nome = `Lote_${lote.data.replace(/\//g,'-')}_${lote.hora.replace(':','h')}.xlsx`;
    res.setHeader('Content-Disposition', `attachment; filename="${nome}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    await wb.xlsx.write(res);
    res.end();
  } catch(e) {
    console.error('Erro exportar lote:', e.message);
    res.status(500).json({ erro: 'Erro ao gerar planilha.' });
  }
});

// ─── Rotas de unidades (só admin) ────────────────────────────────────────────
app.get('/api/unidades', somenteAdmin, (req, res) => res.json(lerUnidades()));

app.post('/api/unidades', somenteAdmin, (req, res) => {
  const { nome, cep, endereco, lat, lng } = req.body;
  if (!nome || !lat || !lng) return res.status(400).json({ erro: 'Nome e coordenadas obrigatórios.' });
  const unidades = lerUnidades();
  const nova = { id: Date.now(), nome, cep: cep||'', endereco: endereco||'', lat: parseFloat(lat), lng: parseFloat(lng), ativa: true, criadaEm: new Date().toLocaleString('pt-BR') };
  unidades.push(nova);
  salvarUnidades(unidades);
  res.json(nova);
});

app.put('/api/unidades/:id', somenteAdmin, (req, res) => {
  const { nome, cep, endereco, lat, lng } = req.body;
  if (!nome || !lat || !lng) return res.status(400).json({ erro: 'Nome e coordenadas obrigatórios.' });
  const lista = lerUnidades();
  const idx = lista.findIndex(u => u.id === parseInt(req.params.id));
  if (idx === -1) return res.status(404).json({ erro: 'Unidade não encontrada.' });
  lista[idx] = { ...lista[idx], nome, cep: cep||'', endereco: endereco||'', lat: parseFloat(lat), lng: parseFloat(lng) };
  salvarUnidades(lista);
  res.json(lista[idx]);
});

app.delete('/api/unidades/:id', somenteAdmin, (req, res) => {
  const lista = lerUnidades().filter(u => u.id !== parseInt(req.params.id));
  salvarUnidades(lista);
  res.json({ ok: true });
});

// Retorna unidades ativas para verificação de geolocalização (autenticado)
app.get('/api/unidades/ativas', autenticado, (req, res) => res.json(lerUnidades().filter(u => u.ativa !== false)));

// ─── Excluir lote ─────────────────────────────────────────────────────────────
app.delete('/api/lotes/:id', (req, res) => {
  const lotes = lerLotes().filter(l => l.id !== parseInt(req.params.id));
  fs.writeFileSync(LOTES_FILE, JSON.stringify(lotes, null, 2));
  res.json({ ok: true });
});

// ─── Rotas Dashboard & Insights ──────────────────────────────────────────────
app.get('/api/dashboard', (req, res) => {
  const { periodo, de, ate } = req.query;
  const lotes  = lerLotes();
  const agora  = new Date();
  let dataInicio, dataFim = new Date(agora.getTime() + 24*60*60*1000);

  if (periodo === 'tudo') {
    dataInicio = new Date(0); // epoch — pega tudo
  } else if (periodo === 'hoje') {
    dataInicio = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate());
  } else if (periodo === '7d') {
    dataInicio = new Date(agora.getTime() - 7*24*60*60*1000);
  } else if (periodo === '30d') {
    dataInicio = new Date(agora.getTime() - 30*24*60*60*1000);
  } else if (periodo === 'mes') {
    dataInicio = new Date(agora.getFullYear(), agora.getMonth(), 1);
  } else if (periodo === 'mes_ant') {
    dataInicio = new Date(agora.getFullYear(), agora.getMonth()-1, 1);
    dataFim    = new Date(agora.getFullYear(), agora.getMonth(), 1);
  } else if (periodo === 'custom' && de && ate) {
    dataInicio = new Date(de);
    dataFim    = new Date(new Date(ate).getTime() + 24*60*60*1000);
  } else {
    dataInicio = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate());
  }

  // Fonte: lotes.json — histórico permanente
  const pacientes = [];
  const lotesInfo = [];

  lotes.forEach(lote => {
    const dtLote = new Date(lote.id);
    if (dtLote < dataInicio || dtLote >= dataFim) return;

    // Deduplica por telefone — mantém o status mais recente
    lote.pacientes.forEach(p => {
      const idx = pacientes.findIndex(x => x.telefone === p.telefone);
      if (idx === -1) {
        pacientes.push({ ...p, loteData: lote.data, loteHora: lote.hora });
      } else {
        // Atualiza se o status mudou de aguardando para outro
        if (pacientes[idx].status === 'aguardando' && p.status !== 'aguardando') {
          pacientes[idx] = { ...p, loteData: lote.data, loteHora: lote.hora };
        }
      }
    });

    lotesInfo.push({
      id: lote.id, data: lote.data, hora: lote.hora,
      total:       lote.pacientes.length,
      confirmados: lote.pacientes.filter(p=>p.status==='confirmado').length,
      remarcar:    lote.pacientes.filter(p=>p.status==='remarcar').length,
      aguardando:  lote.pacientes.filter(p=>p.status==='aguardando').length,
      livre:       lote.pacientes.filter(p=>p.status==='resposta_livre').length,
    });
  });

  const total       = pacientes.length;
  const confirmados = pacientes.filter(p=>p.status==='confirmado').length;
  const remarcar    = pacientes.filter(p=>p.status==='remarcar').length;
  const semResp     = pacientes.filter(p=>p.status==='aguardando').length;
  const livre       = pacientes.filter(p=>p.status==='resposta_livre').length;
  const responderam = confirmados + remarcar + livre;

  // Tempo médio de resposta
  let tempoMedioGeral = 0, tempoMedioConf = 0, tempoMedioReag = 0;
  const calcMin = (p) => {
    try {
      const [d, h] = p.respondidoEm.split(', ');
      const [dia, mes, ano] = d.split('/');
      const resp = new Date(`${ano}-${mes}-${dia}T${h}`);
      const [dl, hl] = (p.loteData + ', ' + p.loteHora + ':00').split(', ');
      const [dial, mesl, anol] = dl.split('/');
      const loteTs = new Date(`${anol}-${mesl}-${dial}T${hl}`);
      const diff = (resp - loteTs) / 60000;
      return diff > 0 && diff < 1440 ? diff : null;
    } catch { return null; }
  };
  const comTempo = pacientes.filter(p => p.respondidoEm && p.status !== 'aguardando');
  const tempos   = comTempo.map(calcMin).filter(t => t !== null);
  if (tempos.length) tempoMedioGeral = Math.round(tempos.reduce((a,b)=>a+b,0)/tempos.length);
  const confT = pacientes.filter(p=>p.status==='confirmado'&&p.respondidoEm).map(calcMin).filter(t=>t!==null);
  if (confT.length) tempoMedioConf = Math.round(confT.reduce((a,b)=>a+b,0)/confT.length);
  const reagT = pacientes.filter(p=>p.status==='remarcar'&&p.respondidoEm).map(calcMin).filter(t=>t!==null);
  if (reagT.length) tempoMedioReag = Math.round(reagT.reduce((a,b)=>a+b,0)/reagT.length);

  res.json({
    total, confirmados, remarcar, semResp, livre, responderam,
    txConfirmacao:   total ? Math.round(confirmados/total*100) : 0,
    txResposta:      total ? Math.round(responderam/total*100) : 0,
    txReagendamento: total ? Math.round(remarcar/total*100)    : 0,
    tempoMedioGeral, tempoMedioConf, tempoMedioReag,
    lotes: lotesInfo,
  });
});

app.get('/api/insights', (req, res) => {
  // Fonte: lotes.json — histórico permanente, deduplica por telefone
  const lotes = lerLotes();
  const vistos = new Set();
  const pacientes = [];
  [...lotes].reverse().forEach(lote => {
    lote.pacientes.forEach(p => {
      if (!vistos.has(p.telefone)) {
        vistos.add(p.telefone);
        pacientes.push(p);
      }
    });
  });

  // Ranking por profissional
  const medicos = {};
  pacientes.forEach(p => {
    const d = (p.doutor || 'Sem profissional').trim();
    if (!medicos[d]) medicos[d] = { total:0, confirmados:0, remarcar:0, semResp:0 };
    medicos[d].total++;
    if (p.status==='confirmado')      medicos[d].confirmados++;
    else if (p.status==='remarcar')   medicos[d].remarcar++;
    else if (p.status==='aguardando') medicos[d].semResp++;
  });
  const rankingMedicos = Object.entries(medicos)
    .map(([nome, d]) => ({ nome, ...d, txConfirm: d.total ? Math.round(d.confirmados/d.total*100) : 0, txSemResp: d.total ? Math.round(d.semResp/d.total*100) : 0 }))
    .sort((a,b) => b.txConfirm - a.txConfirm);

  // Ranking por procedimento
  const procs = {};
  pacientes.forEach(p => {
    (p.procedimento || 'Sem procedimento').split(' e ').forEach(proc => {
      const pr = proc.trim();
      if (!pr) return;
      if (!procs[pr]) procs[pr] = { total:0, confirmados:0, remarcar:0, semResp:0 };
      procs[pr].total++;
      if (p.status==='confirmado')      procs[pr].confirmados++;
      else if (p.status==='remarcar')   procs[pr].remarcar++;
      else if (p.status==='aguardando') procs[pr].semResp++;
    });
  });
  const rankingProcs = Object.entries(procs)
    .map(([nome, d]) => ({ nome, ...d, txConfirm: d.total ? Math.round(d.confirmados/d.total*100) : 0, txSemResp: d.total ? Math.round(d.semResp/d.total*100) : 0 }))
    .sort((a,b) => b.txConfirm - a.txConfirm);

  // Dias da semana
  const dias = {};
  const diasTotal = {};
  pacientes.forEach(p => {
    if (!p.data) return;
    try {
      const [d,m,y] = p.data.split('/');
      const dt = new Date(`${y}-${m}-${d}`);
      const nomeDia = dt.toLocaleDateString('pt-BR', { weekday:'long' });
      const diaKey = nomeDia.charAt(0).toUpperCase() + nomeDia.slice(1);
      diasTotal[diaKey] = (diasTotal[diaKey]||0) + 1;
      if (p.status==='remarcar' || p.status==='aguardando') dias[diaKey] = (dias[diaKey]||0) + 1;
    } catch {}
  });
  const rankingDias = Object.entries(diasTotal)
    .map(([nome, total]) => ({ nome, total, semRespOuReagendar: dias[nome]||0, pct: total ? Math.round((dias[nome]||0)/total*100) : 0 }))
    .sort((a,b) => b.pct - a.pct);

  // Horários
  const horarios = {};
  pacientes.forEach(p => {
    if (!p.hora) return;
    const h = parseInt(p.hora.split(':')[0]);
    const faixa = `${String(h).padStart(2,'0')}h-${String(h+1).padStart(2,'0')}h`;
    if (!horarios[faixa]) horarios[faixa] = { total:0, semRespOuReagendar:0 };
    horarios[faixa].total++;
    if (p.status==='remarcar' || p.status==='aguardando') horarios[faixa].semRespOuReagendar++;
  });
  const rankingHorarios = Object.entries(horarios)
    .map(([faixa, d]) => ({ faixa, ...d, pct: d.total ? Math.round(d.semRespOuReagendar/d.total*100) : 0 }))
    .sort((a,b) => b.pct - a.pct)
    .slice(0, 8);

  res.json({ rankingMedicos, rankingProcs, rankingDias, rankingHorarios });
});

app.delete('/api/agendamentos', (req, res) => {
  salvarRespostas([]); io.emit('lista_atualizada', []); res.json({ ok: true });
});
app.delete('/api/agendamentos/:id', (req, res) => {
  const lista = lerRespostas().filter(r => r.id !== parseInt(req.params.id));
  salvarRespostas(lista); io.emit('lista_atualizada', lista); res.json({ ok: true });
});

io.on('connection', (socket) => {
  socket.emit('whatsapp_status', { status: whatsappStatus });
  if (qrCodeData) socket.emit('qr_code', { qr: qrCodeData });
  socket.emit('lista_atualizada', lerRespostas());
  if (disparoState.ativo) socket.emit('disparo_sync', disparoState);
  // Envia histórico de logs ao admin ao conectar
  socket.emit('server_log_history', logBuffer);
});

// ─── Agendamento ──────────────────────────────────────────────────────────────
app.get('/api/agendamento', autenticado, (req, res) => {
  res.json({ agendamento });
});

app.post('/api/agendamento', autenticado, (req, res) => {
  const { dataHora } = req.body; // formato: "2026-06-13T09:00"
  if (!dataHora) return res.status(400).json({ erro: 'dataHora obrigatório.' });
  // Valida que é futuro (horário SP = UTC-3)
  const agora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  const alvo  = new Date(dataHora);
  if (alvo <= agora) return res.status(400).json({ erro: 'O horário deve ser no futuro.' });
  agendamento = { dataHora, criadoEm: new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) };
  fs.writeFileSync(AGENDAMENTO_FILE, JSON.stringify(agendamento, null, 2));
  io.emit('agendamento_atualizado', agendamento);
  console.log(`📅 Disparo agendado para ${dataHora} (horário de SP)`);
  res.json({ ok: true, agendamento });
});

app.delete('/api/agendamento', autenticado, (req, res) => {
  agendamento = null;
  fs.writeFileSync(AGENDAMENTO_FILE, 'null');
  io.emit('agendamento_atualizado', null);
  console.log('🗑️  Agendamento cancelado.');
  res.json({ ok: true });
});

// Verificador de agendamento — roda a cada minuto
setInterval(async () => {
  if (!agendamento || disparoAtivo) return;
  const agora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  const alvo  = new Date(agendamento.dataHora);
  // Dispara quando o relógio SP atingir o horário agendado
  if (agora >= alvo) {
    const lista = lerRespostas().filter(r => r.status === 'aguardando');
    if (!lista.length) {
      console.log('📅 Agendamento atingido mas não há pacientes aguardando.');
      agendamento = null;
      io.emit('agendamento_atualizado', null);
      return;
    }
    console.log(`📅 Agendamento atingido! Disparando para ${lista.length} pacientes...`);
    agendamento = null;
    fs.writeFileSync(AGENDAMENTO_FILE, 'null');
    io.emit('agendamento_atualizado', null);
    io.emit('disparo_iniciado_auto', { total: lista.length, hora: agora.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo' }) });
    // Chama a função de disparo diretamente (sem requisição HTTP)
    executarDisparo(lista.map(r => r.id));
  }
}, 60000);

server.listen(PORT, () => {
  console.log(`\n🚀 Servidor: http://localhost:${PORT}`);
  console.log('📱 Aguardando conexao WhatsApp...\n');
  conectarWhatsApp();
});