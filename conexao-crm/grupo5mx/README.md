# 📱 Disparador WhatsApp – Conexão Suporte

Sistema para envio automático de confirmações de agendamento via WhatsApp,
com painel web local para acompanhar as respostas dos clientes em tempo real.

---

## ⚙️ Requisitos

- **Windows 10** (já instalado)
- **Node.js LTS** → https://nodejs.org (baixe e instale antes de tudo)
- Conta WhatsApp ativa no celular

---

## 🚀 Como usar

### 1. Instalar o Node.js
Acesse https://nodejs.org, baixe a versão **LTS** e instale normalmente.

### 2. Iniciar o sistema
Dê **duplo clique** no arquivo `INICIAR.bat`.

- Na primeira vez, as dependências serão instaladas automaticamente (≈ 2 minutos).
- O navegador abrirá automaticamente em `http://localhost:2001`.

### 3. Conectar o WhatsApp
1. No painel, aguarde o QR Code aparecer.
2. No celular: **WhatsApp → Menu (3 pontos) → Dispositivos conectados → Conectar dispositivo**.
3. Aponte a câmera para o QR Code na tela.
4. O painel mostrará "✅ WhatsApp Conectado!".

> **Nota:** A sessão fica salva na pasta `data/auth_baileys/`.  
> Na próxima vez que abrir, **não precisará escanear o QR Code novamente**.

### 4. Importar a planilha
- Arraste o arquivo `.xls` ou `.xlsx` para a área de importação, ou clique para selecionar.
- O sistema reconhece automaticamente as colunas abaixo (busca pelo nome da coluna, sem diferenciar maiúsculas):

| Dado       | Nomes de coluna aceitos                                      |
|------------|--------------------------------------------------------------|
| Nome       | `nome`, `cliente`, `name`                                    |
| Telefone   | `telefone`, `fone`, `celular`, `whatsapp`, `phone`, `tel`    |
| Data       | `data`, `date`, `agendamento`, `visita`                      |
| Hora       | `hora`, `horario`, `time`, `horas`                           |
| Endereço   | `endereço`, `endereco`, `local`, `address`                   |

> Telefones podem estar no formato `(11) 98765-4321`, `11987654321` ou `+5511987654321`.  
> O sistema limpa e formata automaticamente.

### 5. Disparar as mensagens
- Clique em **🚀 Disparar Mensagens**.
- O sistema envia para todos os contatos **ainda não disparados** com status "Aguardando".
- Um delay de 3 a 6 segundos é aplicado entre cada envio para evitar bloqueio pelo WhatsApp.

### 6. Acompanhar respostas
O painel atualiza **em tempo real** quando os clientes respondem:

| Resposta do cliente | Status no painel | Retorno automático enviado |
|---------------------|------------------|---------------------------|
| `1`                 | ✅ Confirmado    | Mensagem de confirmação   |
| `2`                 | 🔄 Remarcar      | Mensagem de remarcação    |
| Outro texto         | 💬 Resposta livre | (sem resposta automática) |

---

## 📊 Formato da mensagem enviada

```
Olá, *[Nome]* 👋

A *Conexão Suporte* confirma sua visita técnica:
📅 *Data:* 15/06/2026
🕐 *Hora:* 09:00
📍 *Local:* Rua das Flores, 123 - Santo Amaro

Por favor, responda:
*1* ✅ – Confirmar a visita
*2* 🔄 – Solicitar remarcação
```

---

## 📁 Estrutura de arquivos

```
whatsapp-agendamento/
├── INICIAR.bat            ← Execute este arquivo para iniciar
├── server.js              ← Servidor principal (Node.js)
├── package.json           ← Dependências do projeto
├── gerar_exemplo.js       ← Gera uma planilha de exemplo
├── public/
│   └── index.html         ← Painel web
└── data/
    ├── respostas.json     ← Banco de dados local (criado automaticamente)
    └── auth_baileys/      ← Sessão do WhatsApp (criada automaticamente)
```

---

## ❓ Problemas comuns

**QR Code não aparece:**
- Aguarde 10–20 segundos após iniciar. O Baileys precisa inicializar.
- Feche o `.bat` e abra novamente.

**"Número inválido" ao disparar:**
- Verifique se o telefone na planilha tem DDD + número (10 ou 11 dígitos).

**WhatsApp bloqueou o número:**
- Use delays maiores entre mensagens.
- Não dispare mais de 50–100 mensagens por hora.
- Use um número que já tenha histórico de uso (não número novo).

**Perdi a sessão / QR Code pedido novamente:**
- Delete a pasta `data/auth_baileys/` e escaneie o QR Code novamente.

---

## 🔄 Gerar planilha de exemplo

Execute no terminal dentro da pasta do projeto:
```
node gerar_exemplo.js
```
Isso criará o arquivo `EXEMPLO_planilha.xlsx` com 5 contatos fictícios para teste.

---

*Conexão Suporte – Assessoria e Suporte em Redes*
