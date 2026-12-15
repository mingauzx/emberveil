import { resultAnnouncements } from './result-announcements.js';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { discordLogin } from './login.js';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dashboard } from './dashboard.js';
import { staffAction, getStaff, canSendTo, memberChoice } from './staff.js';
import { lineupMessage } from './embed.js';
import { premierSync } from './premier.js';
import { embedDrafts } from './drafts.js';

const env = process.env;
const directory = env.DATA_DIR || './data';
mkdirSync(directory, { recursive: true });
const db = new DatabaseSync(join(directory, 'ember.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS training (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, date INTEGER NOT NULL, message TEXT
  );
  CREATE TABLE IF NOT EXISTS attendance (
    training TEXT REFERENCES training(id) ON DELETE CASCADE, player TEXT,
    name TEXT NOT NULL, answer TEXT NOT NULL, PRIMARY KEY (training, player)
  );
  CREATE TABLE IF NOT EXISTS roster (
    player TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, slot TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS scores (
    id TEXT PRIMARY KEY, opponent TEXT NOT NULL, map TEXT NOT NULL,
    ours INTEGER NOT NULL, theirs INTEGER NOT NULL, date INTEGER NOT NULL
  );
`);
// Remove the explicitly identified test result from the original dashboard.
const testScore = db.prepare(`SELECT id FROM scores
  WHERE opponent = 'a' AND map = 'a' AND ours = 2 AND theirs = 1
    AND date >= ? AND date < ?`).all(
  Date.parse('2026-11-26T03:12:00Z'), Date.parse('2026-11-26T03:13:00Z')
);
if (testScore.length === 1) {
  const queued = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'result_announcements'").get();
  if (!queued || !db.prepare('SELECT 1 FROM result_announcements WHERE score_id = ?').get(testScore[0].id)) {
    db.prepare('DELETE FROM scores WHERE id = ?').run(testScore[0].id);
  }
}
const roster = db.prepare('SELECT * FROM roster ORDER BY slot DESC, name');
const trainings = db.prepare('SELECT * FROM training WHERE message IS NOT NULL AND date > ? ORDER BY date LIMIT 20');
const attendance = db.prepare('SELECT name, answer FROM attendance WHERE training = ? ORDER BY name');
const scores = db.prepare('SELECT * FROM scores ORDER BY date DESC LIMIT 30');

const premier = premierSync(db, env);
const drafts = embedDrafts(db);
const login = discordLogin(env);
const lineupBanner = readFileSync(new URL('./assets/lineup-banner.png', import.meta.url));
const bannerPath = '/assets/lineup-banner.png';
const resultsBannerPath = '/assets/results-banner.png';
const resultsBanner = readFileSync(new URL('./assets/results-banner.png', import.meta.url));
const bannerUrl = env.PUBLIC_URL && new URL(bannerPath, env.PUBLIC_URL).href;
let discordStaff;
createServer(async (request, response) => {
  const banner = request.url === bannerPath ? lineupBanner : request.url === resultsBannerPath ? resultsBanner : null;
  if (banner && ['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': banner.length,
      'Cache-Control': 'public, max-age=86400'
    });
    response.end(request.method === 'HEAD' ? undefined : banner);
    return;
  }
  response.setHeader('Cache-Control', 'no-store');
  try {
    const userId = await login(request, response);
    if (!userId) return;
    if (request.method === 'POST') {
      await staffAction(request, response, discordStaff, userId);
      return;
    }
    const signedIn = userId !== 'public';
    const staff = signedIn ? await getStaff(discordStaff, userId).catch(() => null) : null;
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/staff/members' && request.method === 'GET') {
      if (!staff) return response.writeHead(403).end();
      const query = url.searchParams.get('q')?.trim() || '';
      const members = query && query.length <= 32
        ? await staff.guild.members.search({ query, limit: 15, cache: false })
        : [];
      return response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify([...members.values()].map(memberChoice)));
    }
    const noticeCode = url.searchParams.get('status');
    const draftState = staff ? { entries: drafts.list(), selected: drafts.read(url.searchParams.get('draft')) } : null;
    let choices = null;
    if (staff) {
      const draft = draftState.selected?.data || {};
      const mentionIds = new Set(Object.values(draft).flatMap(value =>
        [...value.matchAll(/<@!?(\d{17,20})>/g)].map(match => match[1])));
      const [channels, members] = await Promise.all([
        staff.guild.channels.fetch().catch(() => staff.guild.channels.cache),
        Promise.all([...mentionIds].slice(0, 20).map(id => staff.guild.members.fetch(id).catch(() => null)))
      ]);
      choices = {
        channels: [...channels.values()].filter(channel => canSendTo(channel, staff, discordStaff))
          .map(channel => ({ id: channel.id, name: channel.name, category: channel.parent?.name || '',
            classic: canSendTo(channel, staff, discordStaff, true) }))
          .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name)),
        roles: [...staff.guild.roles.cache.values()].filter(role => role.id !== staff.guild.id)
          .sort((a, b) => b.position - a.position),
        emojis: [...staff.guild.emojis.cache.values()].filter(emoji => emoji.available !== false)
          .sort((a, b) => a.name.localeCompare(b.name)),
        members: members.filter(Boolean).map(memberChoice)
      };
    }
    const upcoming = trainings.all(Date.now()).map(row => ({ ...row, people: attendance.all(row.id) }));
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(dashboard(upcoming, roster.all(), scores.all(), staff ? discordStaff.commands : [], noticeCode, choices, signedIn, staff ? { state: premier.state(), pending: premier.pending() } : null, draftState));
  } catch {
    response.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Falha na conexão com o Discord. Tente novamente.');
  }
}).listen(Number(env.PORT || 3000), env.HOST || '127.0.0.1', () => console.log('Dashboard iniciado.'));

if (env.DISCORD_TOKEN && !env.DISCORD_GUILD_ID) {
  throw new Error('Configure DISCORD_TOKEN e DISCORD_GUILD_ID juntos.');
}

if (env.DISCORD_TOKEN) {
  const { Client, Events, GatewayIntentBits, PermissionFlagsBits, MessageFlags, Routes } = await import('discord.js');
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const string = (name, description, max_length = 80) => ({ type: 3, name, description, required: true, max_length });
  const user = { type: 6, name: 'jogador', description: 'Membro do time', required: true };
  const score = (name, description) => ({ type: 4, name, description, required: true, min_value: 0, max_value: 999 });
  const hereChannel = '1555308399409889411';
  const live = twitchAlerts(db, client, env.DISCORD_GUILD_ID, hereChannel);
  const commands = [
    { name: 'live-ativar', description: 'Receber os avisos da Twitch do mingauvlr neste canal', default_member_permissions: '32' },
    { name: 'live-pausar', description: 'Pausar os avisos da Twitch do mingauvlr', default_member_permissions: '32' },
    { name: 'treino', description: 'Agenda do time', options: [
      { type: 1, name: 'marcar', description: 'Publicar um treino ou scrim', options: [
        string('titulo', 'Título ou adversário'), string('data', 'Data com fuso, ex. 2027-01-10T20:00-04:00', 30)
      ] }
    ] },
    { name: 'elenco', description: 'Gerenciar jogadores', options: [
      { type: 1, name: 'definir', description: 'Adicionar ou atualizar jogador', options: [
        user, { ...string('funcao', 'Função no time'), choices: ['Duelista', 'Iniciador', 'Controlador', 'Sentinela', 'Flex'].map(name => ({ name, value: name })) },
        { ...string('vaga', 'Vaga no time'), choices: ['Titular', 'Reserva'].map(name => ({ name, value: name })) }
      ] },
      { type: 1, name: 'remover', description: 'Retirar jogador do elenco', options: [user] }
    ] },
    { name: 'lineup', description: 'Ver a escalação do time' },
    { name: 'resultado', description: 'Registrar o placar de uma partida', options: [
      string('adversario', 'Nome do outro time'), string('mapa', 'Mapa jogado'), score('ember', 'Rounds da Ember Veil'), score('rival', 'Rounds do adversário')
    ] },
    { name: 'gg', description: 'Cumprimentar o adversário' }
  ];

  const reply = (i, content, privateReply = true, status = 'ok') => {
    i.setOutcome?.(status);
    return i.reply({
      content, allowedMentions: { parse: [] }, ...(privateReply ? { flags: MessageFlags.Ephemeral } : {})
    });
  };

  const announceResults = resultAnnouncements(db, client, Routes.channelMessages,
    env.DISCORD_GUILD_ID, env.RESULTS_CHANNEL_ID || '1575361261993201757', env.PUBLIC_URL && new URL(resultsBannerPath, env.PUBLIC_URL).href);
  client.once(Events.ClientReady, async ready => {
    const target = live.target();
    if (target) {
      void ready.guilds.cache.get(env.DISCORD_GUILD_ID)?.channels.fetch(target).then(channel => {
        const permissions = channel.permissionsFor(ready.user);
        const required = ['ViewChannel', 'SendMessages', 'EmbedLinks'];
        if (target === hereChannel) required.push('MentionEveryone');
        const missing = required.filter(key => !permissions?.has(PermissionFlagsBits[key]));
        console.log('[Twitch] Canal', target, 'tipo', channel.type, 'permissões faltantes:', missing.join(', ') || 'nenhuma');
      }).catch(error => console.warn('[Twitch] Canal indisponível:', error.message));
    }
    void live.poll();
    setInterval(live.poll, 30000).unref();
    void announceResults();
    try {
      const guild = await ready.guilds.fetch(env.DISCORD_GUILD_ID);
      await guild.commands.set(commands);
      console.log('Comandos da Ember Veil registrados.');
    } catch (error) {
      console.error('Falha ao registrar comandos no servidor:', error.message);
    }
  });

  async function handle(i) {
    if (i.guildId !== env.DISCORD_GUILD_ID) return;
    if (i.isButton() && i.customId.startsWith('attendance:')) {
      const [, id, answer] = i.customId.split(':');
      const event = db.prepare('SELECT * FROM training WHERE id = ?').get(id);
      if (!event || (event.message && event.message !== i.message.id) || event.date <= Date.now()) {
        return reply(i, 'As confirmações deste treino já foram encerradas.');
      }
      if (!['Confirmado', 'Talvez', 'Ausente'].includes(answer)) return;
      db.prepare(`INSERT INTO attendance VALUES (?, ?, ?, ?) ON CONFLICT(training, player)
        DO UPDATE SET name = excluded.name, answer = excluded.answer`)
        .run(id, i.user.id, i.member?.displayName || i.user.displayName, answer);
      return reply(i, 'Presença atualizada: ' + answer + '.');
    }

    if (!i.isChatInputCommand()) return;
    if (i.commandName === 'gg') {
      return reply(i, 'Prezada equipe adversária, agradecemos pela partida. Desejamos boa sorte nos próximos jogos. GG!', false);
    }
    if (i.commandName === 'lineup') {
      return i.reply(lineupMessage(roster.all().slice(0, 20), bannerUrl));
    }

    const roles = i.member?.roles;
    const captain = env.STAFF_ROLE_ID && (Array.isArray(roles) ? roles.includes(env.STAFF_ROLE_ID) : roles?.cache.has(env.STAFF_ROLE_ID));
    if (!captain && !i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return reply(i, 'Este comando é reservado à staff do time.');
    }

    if (i.commandName === 'live-pausar') {
      live.set(null);
      return reply(i, 'Avisos do mingauvlr pausados.');
    }
    if (i.commandName === 'live-ativar') {
      const channel = i.channel;
      const perms = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];
      if (!channel || ![0, 5].includes(channel.type) || !channel.permissionsFor(client.user)?.has(perms)
          || !i.memberPermissions?.has(PermissionFlagsBits.SendMessages)) {
        return reply(i, 'Escolha um canal de texto em que o bot possa enviar mensagens e incorporar links.');
      }
      live.set(channel.id);
      return reply(i, 'Avisos do mingauvlr ativados em <#' + channel.id + (channel.id === hereChannel ? '>, com @here.' : '>, sem menções.'));
    }
    const option = name => i.options.getString(name, true).trim();
    if (i.commandName === 'treino') {
      const title = option('titulo');
      const dateText = option('data');
      const date = Date.parse(dateText);
      if (!title || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(dateText) ||
          !Number.isFinite(date) || date <= Date.now()) {
        return reply(i, 'Informe um título e uma data futura com fuso. Exemplo: 2027-01-10T20:00-04:00.', true, 'invalid');
      }

      const id = randomUUID();
      db.prepare('INSERT INTO training (id, title, date) VALUES (?, ?, ?)').run(id, title, date);
      let result;
      try {
        result = await i.reply({
          embeds: [{ title, description: `<t:${Math.floor(date / 1000)}:F>\nConfirme sua presença abaixo.`, color: 0xf45c40 }],
          components: [{ type: 1, components: [
            ['Confirmo', 'Confirmado', 3], ['Talvez', 'Talvez', 2], ['Não vou', 'Ausente', 4]
          ].map(([label, answer, style]) => ({ type: 2, label, style, custom_id: `attendance:${id}:${answer}` })) }],
          allowedMentions: { parse: [] },
          withResponse: true
        });
      } catch (error) {
        db.prepare('DELETE FROM training WHERE id = ?').run(id);
        throw error;
      }
      const message = result.resource?.message || await i.fetchReply();
      db.prepare('UPDATE training SET message = ? WHERE id = ?').run(message.id, id);
      return;
    }

    if (i.commandName === 'elenco') {
      const player = i.options.getUser('jogador', true);
      if (player.bot) return reply(i, 'Escolha um jogador do servidor.', true, 'invalid');
      if (i.options.getSubcommand() === 'remover') {
        const change = db.prepare('DELETE FROM roster WHERE player = ?').run(player.id);
        return reply(i, change.changes ? 'Jogador removido.' : 'Esse jogador já está fora do elenco.');
      }

      const slot = option('vaga');
      const count = db.prepare('SELECT count(*) AS total FROM roster WHERE slot = ? AND player != ?').get(slot, player.id).total;
      if (slot === 'Titular' && count >= 5) return reply(i, 'As cinco vagas de titular estão preenchidas.', true, 'full');
      db.prepare(`INSERT INTO roster VALUES (?, ?, ?, ?) ON CONFLICT(player)
        DO UPDATE SET name = excluded.name, role = excluded.role, slot = excluded.slot`)
        .run(player.id, player.displayName, option('funcao'), slot);
      return reply(i, 'Escalação atualizada.');
    }

    if (i.commandName === 'resultado') {
      const opponent = option('adversario');
      const map = option('mapa');
      if (!opponent || !map) return reply(i, 'Preencha o adversário e o mapa.');
      const ours = i.options.getInteger('ember', true);
      const theirs = i.options.getInteger('rival', true);
      db.prepare('INSERT OR IGNORE INTO scores VALUES (?, ?, ?, ?, ?, ?)')
        .run(i.id, opponent, map, ours, theirs, Date.now());
      void announceResults();
      return reply(i, 'Resultado registrado.');
    }
  }

  discordStaff = {
    client, guildId: env.DISCORD_GUILD_ID, roleId: env.STAFF_ROLE_ID,
    manageGuild: PermissionFlagsBits.ManageGuild,
    viewChannel: PermissionFlagsBits.ViewChannel,
    sendMessages: PermissionFlagsBits.SendMessages,
    embedLinks: PermissionFlagsBits.EmbedLinks,
    mentionEveryone: PermissionFlagsBits.MentionEveryone,
    sendMessage: (channel, message) => {
      if (message.flags !== MessageFlags.IsComponentsV2) return channel.send(message);
      const { allowedMentions, ...payload } = message;
      return client.rest.post(Routes.channelMessages(channel.id), {
        body: { ...payload, allowed_mentions: allowedMentions }
      });
    },
    premier, drafts, commands, handle, announceResults
  };
  client.on(Events.InteractionCreate, async interaction => {
    try {
      await handle(interaction);
    } catch (error) {
      console.error('Falha ao processar interação:', error.message);
      if (!interaction.replied && !interaction.deferred) {
        await reply(interaction, 'Falha ao processar a ação. Tente novamente.').catch(() => {});
      }
    }
  });
  client.on(Events.Error, error => console.error('Erro no Discord:', error.message));
  await client.login(env.DISCORD_TOKEN);
}

function twitchAlerts(db, client, guildId, initialChannel) {
  db.exec('CREATE TABLE IF NOT EXISTS twitch_alert (login TEXT PRIMARY KEY, channel TEXT, started INTEGER, misses INTEGER DEFAULT 0)');
  const login = 'mingauvlr';
  db.prepare('INSERT OR IGNORE INTO twitch_alert(login, channel) VALUES (?, ?)').run(login, initialChannel || null);
  // Apply the requested destination once, preserving later pauses and channel changes.
  if (!db.prepare('PRAGMA table_info(twitch_alert)').all().some(c => c.name === 'destination_initialized')) {
    db.exec('ALTER TABLE twitch_alert ADD COLUMN destination_initialized INTEGER DEFAULT 0');
  }
  db.prepare('UPDATE twitch_alert SET channel=?, destination_initialized=1 WHERE login=? AND destination_initialized=0').run(initialChannel, login);
  const state = () => db.prepare('SELECT * FROM twitch_alert WHERE login=?').get(login);
  db.exec(`CREATE TABLE IF NOT EXISTS twitch_post (
    login TEXT PRIMARY KEY, channel TEXT, message TEXT, title TEXT, game TEXT, ended INTEGER
  )`);
  const post = () => db.prepare('SELECT * FROM twitch_post WHERE login=?').get(login);
  const save = db.prepare('INSERT OR REPLACE INTO twitch_post(login,channel,message,title,game) VALUES (?,?,?,?,?)');
  const url = 'https://www.twitch.tv/' + login;
  const quiet = { allowedMentions: { parse: [] } };
  const channelFor = id => client.guilds.cache.get(guildId).channels.fetch(id);
  async function info(key) {
    try {
      const result = await fetch('https://decapi.me/twitch/' + key + '/' + login, { signal: AbortSignal.timeout(4500) });
      if (!result.ok) return '';
      const value = (await result.text()).trim();
      if (/^(?:error|unknown|<|rate limit|unable|failed|internal server|no game|not found|please |too many|this channel)/i.test(value)) return '';
      return value.replace(/[\r\n]+/g, ' ').slice(0, 200);
    } catch { return ''; }
  }
  const details = () => Promise.all([info('title'), info('game')]);
  function duration(start, end) {
    const minutes = Math.max(1, Math.round((end - start)/60));
    return (minutes >= 60 ? Math.floor(minutes/60) + 'h ' : '') + minutes%60 + 'min';
  }
  function card(start, data, end) {
    const link = end ? url + '/videos' : url;
    const field = (name, value) => ({ name, value, inline: true });
    const fields = [field('Início', '<t:' + start + ':t>')];
    if (end) fields.push(field('Fim', '<t:' + end + ':t>'), field('Duração aproximada', duration(start, end)));
    else fields.push(field('Categoria', data.game || 'Twitch'), field('Canal', '[mingauvlr](' + url + ')'));
    return {
      ...quiet,
      embeds: [{
        color: end ? 0x586574 : 0x9146ff,
        author: { name: 'EMBER VEIL   /   ' + (end ? 'LIVE ENCERRADA' : '🔴 AO VIVO NA TWITCH') },
        title: data.title || (end ? 'Mingau encerrou a live' : 'Mingau tá ao vivo!'), url: link,
        description: end ? 'Valeu pela companhia, chat! 💜 Até a próxima.' : '**Mingau** tá ao vivo! Cola no chat e manda um salve 💜',
        fields,
        ...(!end && { image: { url: 'https://static-cdn.jtvnw.net/previews-ttv/live_user_mingauvlr-1280x720.jpg?v=' + start } }),
        footer: { text: end ? 'mingauvlr  •  ' + (data.game || 'Twitch') : 'Ember Veil  •  mingauvlr' },
        timestamp: new Date((end || start)*1000).toISOString()
      }],
      components: [{ type: 1, components: [{ type: 2, style: 5, label: end ? 'Ver vídeos do canal' : 'Assistir ao vivo', url: link }] }]
    };
  }
  async function recover(row) {
    const channel = await channelFor(row.channel);
    const recent = await channel.messages.fetch({ limit: 100 });
    const msg = recent.find(m => m.author.id === client.user.id && m.embeds[0]?.url === url &&
      m.embeds[0]?.description?.includes('<t:' + row.started + ':R>'));
    if (!msg) return;
    const [title, game] = await details();
    save.run(login, row.channel, msg.id, title, game);
    await msg.edit({ ...card(row.started, { title, game }), content: null });
    console.log('[Twitch] Aviso anterior atualizado.');
  }
  async function finish(row, now) {
    const data = post();
    if (data && row.channel === data.channel) {
      const channel = await channelFor(data.channel);
      const end = data.ended || now;
      try {
        await channel.messages.edit(data.message, { ...card(row.started, data, end), content: null });
      } catch (error) {
        if (error.code !== 10008) throw error;
      }
      if (state().channel === data.channel) {
        await channel.send({ ...quiet, nonce: 'ev-end-' + row.started, enforceNonce: true,
          content: '🟣 **Mingau encerrou a live** depois de aproximadamente **' + duration(row.started, end) + '**. Valeu a todo mundo que colou! 💜' });
        console.log('[Twitch] Encerramento publicado.');
      }
    }
    db.prepare('INSERT OR REPLACE INTO twitch_closed VALUES (?,?)').run(login, row.started);
    db.prepare('DELETE FROM twitch_post WHERE login=?').run(login);
    db.prepare('UPDATE twitch_alert SET started=NULL, misses=0 WHERE login=?').run(login);
  }
  db.exec('CREATE TABLE IF NOT EXISTS twitch_closed(login TEXT PRIMARY KEY, started INTEGER)');
  async function decapi() {
      const response = await fetch('https://decapi.me/twitch/uptime/' + login, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw Error('HTTP ' + response.status);
      const uptime = (await response.text()).trim();

      const offline = /^(?:mingauvlr (?:is (?:currently )?)?)?offline[.!]?$/i.test(uptime);
      if (!offline && !/^\d+ (?:days?|hours?|minutes?|seconds?)(?:,? (?:and )?\d+ (?:days?|hours?|minutes?|seconds?))*$/i.test(uptime)) {
        throw Error('Resposta inesperada: ' + uptime.slice(0, 85));
      }
      if (offline) return null;
      let seconds = 0;
      for (const [, count, unit] of uptime.toLowerCase().matchAll(/(\d+) (day|hour|minute|second)/g)) {
        seconds += Number(count) * ({day:86400,hour:3600,minute:60,second:1})[unit];
      }
      return { start: Math.round(Date.now()/1000) - seconds };
  }
  async function ivr() {
    const res = await fetch('https://api.ivr.fi/v2/twitch/user?login=' + login, { signal: AbortSignal.timeout(5500) });
    if (!res.ok) throw Error('HTTP ' + res.status);
    const user = (await res.json()).find(u => u.login?.toLowerCase() === login);
    if (!user || user.stream === undefined) throw Error('Perfil indisponível');
    if (user.stream === null) return null;
    const stream = user.stream;
    const start = Math.round(Date.parse(stream.createdAt || stream.startedAt)/1000);
    if (!Number.isFinite(start) || start > Date.now()/1000 + 30 || start < Date.now()/1000 - 604800) {
      throw Error('Horário inválido: ' + Object.keys(stream).join(','));
    }
    return { start, title: stream.title, game: stream.game?.displayName || stream.game?.name };
  }
  let busy = false, previous, attempted, lastSources;
  async function poll() {
    if (busy) return;
    busy = true;
    try {
      const results = await Promise.allSettled([ivr(), decapi()]);
      const row = state();
      const closed = db.prepare('SELECT started FROM twitch_closed WHERE login=?').get(login)?.started || 0;
      const sources = results.map(r => r.status === 'rejected' ? r.reason.message : r.value ? 'online' : 'offline');
      const sourceLog = 'IVR=' + sources[0] + ' DecAPI=' + sources[1];
      if (sourceLog !== lastSources) console.log('[Twitch] ' + sourceLog);
      lastSources = sourceLog;
      const current = results.map(r => r.value).filter(v => v && v.start > closed + 5)
        .sort((a,b) => b.start - a.start)[0];
      if (!current && results.every(r => r.status === 'rejected')) return;
      const offline = !current;
      const status = (offline ? 'offline' : 'online') + (row.channel ? ' / canal ' + row.channel : ' / aguardando canal');
      if (status !== previous) console.log('[Twitch] ' + status);
      previous = status;
      const now = Math.round(Date.now()/1000);
      if (row.started && row.channel && !post() && attempted !== row.started) {
        attempted = row.started;
        try { await recover(row); }
        catch (error) { console.warn('[Twitch] Recuperação:', error.message); }
      }
      if (offline) {
        if (!row.started) return;
        if (row.misses) {
          if (now - (post()?.ended ?? 0) >= 55) await finish(row, now);
          return;
        }
        db.prepare('UPDATE twitch_post SET ended=? WHERE login=?').run(now, login);
        db.prepare('UPDATE twitch_alert SET misses=1 WHERE login=?').run(login);
        return;
      }
      if (row.misses) {
        db.prepare('UPDATE twitch_alert SET misses=0 WHERE login=?').run(login);
        db.prepare('UPDATE twitch_post SET ended=NULL WHERE login=?').run(login);
      }
      if (!row.channel) return;
      const start = current.start;
      if (row.started && start <= row.started + 180) return;
      if (row.started) await finish(row, start);
      const channel = await channelFor(row.channel);
      if (!channel || ![0,5].includes(channel.type)) throw Error('Canal de texto indisponível');
      const [title, game] = current.title && current.game ? [String(current.title).slice(0, 200), String(current.game).slice(0, 100)] : await details();
      if (state().channel !== row.channel) return;
      const sent = await channel.send({
        ...card(start, { title, game }),
        ...(row.channel === initialChannel && { content: '@here', allowedMentions: { parse: ['everyone'] } }),
        nonce: 'ev-live-' + Math.round(start/60), enforceNonce: true
      });
      save.run(login, channel.id, sent.id, title, game);
      db.prepare('UPDATE twitch_alert SET started=?, misses=0 WHERE login=?').run(start, login);
      console.log('[Twitch] Aviso publicado.', sent.id);
    } catch (error) {
      if (previous !== error.message) console.warn('[Twitch]', error.message);
      previous = error.message;
    } finally { busy = false; }
  }
  return {
    poll,
    target: () => state().channel,
    set(channel) {
      db.prepare('UPDATE twitch_alert SET channel=? WHERE login=?').run(channel, login);
      if (channel) void poll();
    }
  };
}
