/**
 * Telegram-бот Luxe Canvas
 * — одно живое сообщение на экран/заказ (edit; при провале — delete + send)
 * — сообщения пользователя всегда удаляются
 * — владелец: карточка заказа с треком / статусом / «На сайт» (авто-админ)
 * — покупатель: карточка заказа (edit), пуш только «Доставлен»
 */
const fs = require('fs');
const path = require('path');
const { resolvePublicUrl, isValidPublicHttps } = require('./public-url');
  const { claimOwner, getOwnerChatId, getOwnerChatIds, isOwnerChat, addOwner } = require('./tg-owner');
const { tryLink, relinkUser, findChatForOrder } = require('./tg-users');
const { DATA_DIR } = require('./db');

const TOKEN = () => String(
  process.env.TELEGRAM_BOT_TOKEN ||
  process.env.BOT_TOKEN ||
  process.env.API_TOKEN ||
  ''
).trim();

const SHOP_URL = () => resolvePublicUrl(process.env.PORT || 3000);
const MSGS_FILE = path.join(DATA_DIR, 'tg-shop-msgs.json');
const ORDER_MSGS_FILE = path.join(DATA_DIR, 'tg-order-msgs.json');
const OWNER_ORDER_MSGS_FILE = path.join(DATA_DIR, 'tg-owner-order-msgs.json');
const DELIVERED_FILE = path.join(DATA_DIR, 'tg-delivered.json');
const OWNER_NOTIFIED_FILE = path.join(DATA_DIR, 'tg-owner-notified.json');
const AWAIT_FILE = path.join(DATA_DIR, 'tg-await.json');
const SUPPORT_FILE = path.join(DATA_DIR, 'tg-support.json');

/** Кому слать запросы оператора (только этот чат). */
const SUPPORT_OPERATOR_CHAT = () =>
  String(process.env.TELEGRAM_SUPPORT_CHAT_ID || '8133757512').trim();

const WEBHOOK_SECRET = () =>
  String(process.env.TELEGRAM_WEBHOOK_SECRET || process.env.JWT_SECRET || 'luxe-canvas-tg').slice(0, 64);

const STATUS_CODE = {
  p: 'Ожидает оплаты',
  w: 'В обработке',
  e: 'Едет',
  d: 'Доставлен',
  c: 'Отменён',
  r: 'Возврат'
};

let BOT_USERNAME = '';

function api(method, body) {
  const token = TOKEN();
  if (!token) return Promise.reject(new Error('TELEGRAM_BOT_TOKEN missing'));
  return fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  }).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!data.ok) {
      throw Object.assign(new Error(data.description || `Telegram ${method} failed`), { tg: data });
    }
    return data.result;
  });
}

function shopHttps() {
  const shop = SHOP_URL();
  if (!isValidPublicHttps(shop)) return '';
  return shop.replace(/\/$/, '');
}

function money(n) {
  return `${Math.round(+n || 0).toLocaleString('ru-RU')} ₽`;
}

function escHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function urlBtn(text, url, style) {
  const btn = { text, url };
  /* зелёная кнопка; если клиент Telegram ругнётся — withStyleFallback снимет style */
  if (style) btn.style = style;
  return btn;
}

function cbBtn(text, data, style) {
  const btn = { text, callback_data: String(data).slice(0, 64) };
  if (style) btn.style = style;
  return btn;
}

function withStyleFallback(markup) {
  return async (fn) => {
    try {
      return await fn(markup);
    } catch (e) {
      if (!markup || !markup.inline_keyboard) throw e;
      const stripped = JSON.parse(JSON.stringify(markup));
      for (const row of stripped.inline_keyboard || []) {
        for (const b of row) delete b.style;
      }
      return await fn(stripped);
    }
  };
}

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || fallback; } catch (_) { return fallback; }
}
function saveJson(file, data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function getMainMsgId(chatId) {
  const m = loadJson(MSGS_FILE, {});
  const v = m[String(chatId)];
  if (v == null) return null;
  if (typeof v === 'number') return v;
  return v.messageId || null;
}
function setMainMsgId(chatId, messageId) {
  const m = loadJson(MSGS_FILE, {});
  m[String(chatId)] = { messageId };
  saveJson(MSGS_FILE, m);
}
function clearMainMsgId(chatId) {
  const m = loadJson(MSGS_FILE, {});
  delete m[String(chatId)];
  saveJson(MSGS_FILE, m);
}

function getOrderMsgId(chatId, orderNum) {
  const m = loadJson(ORDER_MSGS_FILE, {});
  return (m[String(chatId)] || {})[String(orderNum)] || null;
}
function setOrderMsgId(chatId, orderNum, messageId) {
  const m = loadJson(ORDER_MSGS_FILE, {});
  const key = String(chatId);
  if (!m[key]) m[key] = {};
  m[key][String(orderNum)] = messageId;
  saveJson(ORDER_MSGS_FILE, m);
}

function getOwnerOrderMsgId(chatId, orderNum) {
  const m = loadJson(OWNER_ORDER_MSGS_FILE, {});
  const byChat = m[String(chatId)];
  if (byChat && typeof byChat === 'object') return byChat[String(orderNum)] || null;
  /* старый формат: { orderNum: messageId } */
  if (m[String(orderNum)] && typeof m[String(orderNum)] !== 'object') {
    return m[String(orderNum)] || null;
  }
  return null;
}
function setOwnerOrderMsgId(chatId, orderNum, messageId) {
  const m = loadJson(OWNER_ORDER_MSGS_FILE, {});
  const key = String(chatId);
  if (!m[key] || typeof m[key] !== 'object') m[key] = {};
  m[key][String(orderNum)] = messageId;
  saveJson(OWNER_ORDER_MSGS_FILE, m);
}

function wasDeliveredPushed(orderNum) {
  return !!loadJson(DELIVERED_FILE, {})[String(orderNum)];
}
function markDeliveredPushed(orderNum) {
  const m = loadJson(DELIVERED_FILE, {});
  m[String(orderNum)] = new Date().toISOString();
  saveJson(DELIVERED_FILE, m);
}

function wasOwnerNotified(orderNum) {
  return !!loadJson(OWNER_NOTIFIED_FILE, {})[String(orderNum)];
}
function markOwnerNotified(orderNum) {
  const m = loadJson(OWNER_NOTIFIED_FILE, {});
  m[String(orderNum)] = new Date().toISOString();
  saveJson(OWNER_NOTIFIED_FILE, m);
}

function getAwait(chatId) {
  return loadJson(AWAIT_FILE, {})[String(chatId)] || null;
}
function setAwait(chatId, data) {
  const m = loadJson(AWAIT_FILE, {});
  if (data) m[String(chatId)] = data;
  else delete m[String(chatId)];
  saveJson(AWAIT_FILE, m);
}

/* ===================== ПОДДЕРЖКА (оператор) ===================== */

function loadSupportMap() {
  return loadJson(SUPPORT_FILE, {});
}
function saveSupportMap(m) {
  saveJson(SUPPORT_FILE, m);
}
function getSupport(userChatId) {
  return loadSupportMap()[String(userChatId)] || null;
}
function setSupport(userChatId, data) {
  const m = loadSupportMap();
  if (data) m[String(userChatId)] = data;
  else delete m[String(userChatId)];
  saveSupportMap(m);
}
function findActiveSupportForOperator(opChatId) {
  const m = loadSupportMap();
  const id = String(opChatId);
  for (const s of Object.values(m)) {
    if (s && s.status === 'active' && String(s.operatorChatId) === id) return s;
  }
  return null;
}
function trackSupportMsg(session, side, messageId) {
  if (!session || !messageId) return;
  const key = side === 'op' ? 'opMsgs' : 'userMsgs';
  if (!Array.isArray(session[key])) session[key] = [];
  session[key].push(Number(messageId));
}

async function wipeSupportMessages(session) {
  if (!session) return;
  const userId = session.userChatId;
  const opId = session.operatorChatId;
  for (const mid of session.userMsgs || []) {
    await safeDelete(userId, mid);
  }
  if (opId) {
    for (const mid of session.opMsgs || []) {
      await safeDelete(opId, mid);
    }
  }
  for (const [cid, mid] of Object.entries(session.notifyMsgIds || {})) {
    await safeDelete(cid, mid);
  }
}

async function startSupportRequest(chatId, from = {}) {
  if (isOwnerChat(chatId) || String(chatId) === SUPPORT_OPERATOR_CHAT()) {
    await sendWithMarkupFallback(chatId, {
      text: 'Это чат админа. Запросы оператора приходят сюда автоматически.'
    });
    return;
  }

  const existing = getSupport(chatId);
  if (existing && (existing.status === 'waiting' || existing.status === 'active')) {
    const again = await sendWithMarkupFallback(chatId, {
      text: existing.status === 'active'
        ? 'Диалог уже открыт — напишите ваш вопрос.'
        : 'Запрос уже отправлен. Оператор скоро ответит — напишите вопрос.',
      reply_markup: existing.status === 'waiting'
        ? { inline_keyboard: [[cbBtn('Отменить', 'sup:cancel')]] }
        : undefined
    });
    if (again && again.message_id) {
      trackSupportMsg(existing, 'user', again.message_id);
      setSupport(chatId, existing);
    }
    return;
  }

  const who = [from.first_name, from.last_name].filter(Boolean).join(' ').trim() || 'Покупатель';
  const uname = from.username ? '@' + from.username : '';

  const waitMsg = await sendWithMarkupFallback(chatId, {
    text: [
      '<b>Нужен оператор</b>',
      '',
      'В скором времени вам ответит оператор.',
      'Напишите ваш вопрос.'
    ].join('\n'),
    reply_markup: {
      inline_keyboard: [[cbBtn('Отменить', 'sup:cancel')]]
    }
  });

  const session = {
    status: 'waiting',
    userChatId: String(chatId),
    fromName: who,
    fromUsername: from.username || '',
    operatorChatId: null,
    userMsgs: waitMsg && waitMsg.message_id ? [waitMsg.message_id] : [],
    opMsgs: [],
    pendingTexts: [],
    notifyMsgIds: {},
    panelMsgId: null,
    createdAt: Date.now()
  };
  setSupport(chatId, session);

  const opId = SUPPORT_OPERATOR_CHAT();
  try {
    const n = await sendWithMarkupFallback(opId, {
      text: [
        '<b>Запрос оператора</b>',
        '',
        escHtml(who) + (uname ? ` · ${escHtml(uname)}` : ''),
        `Чат: <code>${chatId}</code>`,
        '',
        'Нажмите «Открыть», чтобы начать диалог.'
      ].join('\n'),
      reply_markup: {
        inline_keyboard: [[cbBtn('Открыть', `sup:open:${chatId}`, 'success')]]
      }
    });
    if (n && n.message_id) {
      session.notifyMsgIds[String(opId)] = n.message_id;
      session.opMsgs.push(n.message_id);
      setSupport(chatId, session);
    }
  } catch (e) {
    console.error('TG support notify:', e.message);
    try {
      await sendWithMarkupFallback(chatId, {
        text: 'Не удалось связаться с оператором. Попробуйте позже.'
      });
    } catch (_) {}
  }
}

async function cancelSupportRequest(userChatId) {
  const session = getSupport(userChatId);
  if (!session) return false;
  if (session.status === 'active') return false;

  for (const [cid, mid] of Object.entries(session.notifyMsgIds || {})) {
    await safeDelete(cid, mid);
  }
  await wipeSupportMessages(session);
  setSupport(userChatId, null);

  try {
    await sendWithMarkupFallback(userChatId, {
      text: 'Запрос оператора отменён.'
    });
  } catch (_) {}
  return true;
}

async function openSupportDialog(opChatId, userChatId, notifyMsgId) {
  const session = getSupport(userChatId);
  if (!session || session.status !== 'waiting') {
    return { ok: false, error: 'Запрос уже закрыт или принят' };
  }

  for (const [cid, mid] of Object.entries(session.notifyMsgIds || {})) {
    await safeDelete(cid, mid);
  }
  if (notifyMsgId) await safeDelete(opChatId, notifyMsgId);
  session.notifyMsgIds = {};
  session.opMsgs = (session.opMsgs || []).filter((id) => id !== notifyMsgId);

  session.status = 'active';
  session.operatorChatId = String(opChatId);

  /* убрать кнопку «Отменить» у клиента */
  if (session.userMsgs && session.userMsgs[0]) {
    try {
      await api('editMessageReplyMarkup', {
        chat_id: userChatId,
        message_id: session.userMsgs[0],
        reply_markup: { inline_keyboard: [] }
      });
    } catch (_) {}
  }

  const hello = await sendWithMarkupFallback(userChatId, {
    text: '<b>Оператор:</b>\nЗдравствуйте!'
  });
  trackSupportMsg(session, 'user', hello && hello.message_id);

  for (const t of session.pendingTexts || []) {
    const m = await sendWithMarkupFallback(opChatId, {
      text: `<b>Клиент:</b>\n${escHtml(t)}`
    });
    trackSupportMsg(session, 'op', m && m.message_id);
  }
  session.pendingTexts = [];

  const panel = await sendWithMarkupFallback(opChatId, {
    text: [
      '<b>Диалог открыт</b>',
      escHtml(session.fromName) + (session.fromUsername ? ` · @${escHtml(session.fromUsername)}` : ''),
      '',
      'Пишите сюда — сообщения уйдут клиенту.'
    ].join('\n'),
    reply_markup: {
      inline_keyboard: [[cbBtn('Закрыть диалог', `sup:close:${userChatId}`, 'danger')]]
    }
  });
  session.panelMsgId = panel && panel.message_id;
  trackSupportMsg(session, 'op', session.panelMsgId);
  setSupport(userChatId, session);
  return { ok: true };
}

async function closeSupportDialog(userChatId) {
  const session = getSupport(userChatId);
  if (!session) return false;

  session.status = 'closing';
  setSupport(userChatId, session);

  let closeMsgId = null;
  try {
    const note = await sendWithMarkupFallback(userChatId, {
      text: 'Оператор закрыл диалог.'
    });
    closeMsgId = note && note.message_id;
  } catch (_) {}

  const snapshot = { ...session, userMsgs: [...(session.userMsgs || [])], opMsgs: [...(session.opMsgs || [])] };
  if (closeMsgId) snapshot.userMsgs.push(closeMsgId);

  setTimeout(() => {
    wipeSupportMessages(snapshot).then(() => {
      setSupport(userChatId, null);
    }).catch(() => {
      setSupport(userChatId, null);
    });
  }, 5000);

  return true;
}

/** Сообщения клиента в режиме поддержки. */
async function handleSupportUserMessage(msg) {
  const chatId = msg.chat.id;
  const session = getSupport(chatId);
  if (!session || (session.status !== 'waiting' && session.status !== 'active')) return false;

  const text = String(msg.text || msg.caption || '').trim();
  if (!text || /^\/start\b/i.test(text)) return false;

  trackSupportMsg(session, 'user', msg.message_id);

  if (session.status === 'waiting') {
    session.pendingTexts = session.pendingTexts || [];
    session.pendingTexts.push(text.slice(0, 3500));
    setSupport(chatId, session);
    /* обновим карточку у оператора, если есть */
    const opId = SUPPORT_OPERATOR_CHAT();
    const notifyId = session.notifyMsgIds && session.notifyMsgIds[String(opId)];
    if (notifyId) {
      try {
        await api('editMessageText', {
          chat_id: opId,
          message_id: notifyId,
          text: [
            '<b>Запрос оператора</b>',
            '',
            escHtml(session.fromName) + (session.fromUsername ? ` · @${escHtml(session.fromUsername)}` : ''),
            `Чат: <code>${chatId}</code>`,
            '',
            `<b>Вопрос:</b> ${escHtml(text.slice(0, 500))}`,
            '',
            'Нажмите «Открыть», чтобы начать диалог.'
          ].join('\n'),
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [[{ text: 'Открыть', callback_data: `sup:open:${chatId}` }]]
          }
        });
      } catch (_) {}
    }
    return true;
  }

  /* active — пересылаем оператору */
  const opId = session.operatorChatId;
  if (!opId) return true;
  try {
    const m = await sendWithMarkupFallback(opId, {
      text: `<b>Клиент:</b>\n${escHtml(text)}`
    });
    trackSupportMsg(session, 'op', m && m.message_id);
    setSupport(chatId, session);
  } catch (e) {
    console.error('TG support relay→op:', e.message);
  }
  return true;
}

/** Сообщения оператора в активном диалоге. */
async function handleSupportOperatorMessage(msg) {
  const chatId = msg.chat.id;
  if (String(chatId) !== SUPPORT_OPERATOR_CHAT()) return false;

  const session = findActiveSupportForOperator(chatId);
  if (!session) return false;

  const text = String(msg.text || msg.caption || '').trim();
  if (!text || /^\/start\b/i.test(text)) return false;

  trackSupportMsg(session, 'op', msg.message_id);

  try {
    const m = await sendWithMarkupFallback(session.userChatId, {
      text: `<b>Оператор:</b>\n${escHtml(text)}`
    });
    trackSupportMsg(session, 'user', m && m.message_id);
    setSupport(session.userChatId, session);
  } catch (e) {
    console.error('TG support relay→user:', e.message);
  }
  return true;
}

async function safeDelete(chatId, messageId) {
  if (!messageId) return;
  try {
    await api('deleteMessage', { chat_id: chatId, message_id: messageId });
  } catch (_) {}
}

/** /start нельзя тереть сразу — на телефоне Telegram «закрывает» чат с ботом. */
const START_DELETE_MS = Math.max(5000, +(process.env.TG_START_DELETE_MS || 15000));

function scheduleDelete(chatId, messageId, delayMs) {
  if (!messageId) return;
  const wait = Math.max(0, +(delayMs || 0));
  const t = setTimeout(() => {
    safeDelete(chatId, messageId).catch(() => {});
  }, wait);
  if (typeof t.unref === 'function') t.unref();
}

/** Удалить сообщение пользователя /start позже (после ответа бота). */
function scheduleDeleteStart(chatId, messageId) {
  scheduleDelete(chatId, messageId, START_DELETE_MS);
}

/** URL сайта: для владельца — авто-вход админа (короткий код). */
function siteUrl(chatId, opts = {}) {
  const shop = shopHttps();
  if (!shop) {
    console.warn('TG siteUrl: нет валидного HTTPS PUBLIC_URL');
    return '';
  }
  const q = new URLSearchParams();
  const wantAdmin = isOwnerChat(chatId) && (opts.go === 'admin' || opts.admin);
  if (wantAdmin) {
    try {
      const { issueTgAdminToken } = require('./auth');
      const full = issueTgAdminToken(chatId);
      const code = require('crypto').randomBytes(16).toString('hex');
      const { DATA_DIR } = require('./db');
      const fs = require('fs');
      const path = require('path');
      const file = path.join(DATA_DIR, 'tg-admin-codes.json');
      let map = {};
      try { map = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) {}
      /* чистим просроченные */
      const now = Date.now();
      for (const [k, v] of Object.entries(map)) {
        if (!v || now > (v.exp || 0)) delete map[k];
      }
      map[code] = { token: full, at: now, exp: now + 30 * 60 * 1000 };
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(map), 'utf8');
      q.set('tg_admin', code);
    } catch (e) {
      console.error('TG siteUrl admin token:', e.message);
      q.set('from', 'tg');
    }
  } else {
    q.set('from', 'tg');
  }

  let hash = '';
  if (wantAdmin) hash = '#admin';
  else if (opts.hash) hash = opts.hash.startsWith('#') ? opts.hash : '#' + opts.hash;

  const qs = q.toString();
  return qs ? `${shop}/?${qs}${hash}` : `${shop}/${hash || ''}`;
}

function countOrdersForChat(chatId) {
  try {
    const { getLink } = require('./tg-users');
    const { findById } = require('./auth');
    const { listOrdersForUser } = require('./orders');
    const link = getLink(chatId);
    if (!link || !link.userId) return 0;
    const user = findById(link.userId);
    if (!user) return 0;
    return (listOrdersForUser(user) || []).length;
  } catch (_) {
    return 0;
  }
}

function chatHasLinkedAccount(chatId) {
  try {
    const { getLink } = require('./tg-users');
    const link = getLink(chatId);
    return !!(link && link.userId);
  } catch (_) {
    return false;
  }
}

function etaText() {
  try {
    const { getCms } = require('./orders');
    return String((getCms().shipping && getCms().shipping.pickupDays) || '2–5 дней');
  } catch (_) {
    return '2–5 дней';
  }
}

function welcomeText() {
  const shop = shopHttps();
  return [
    '👋 <b>Добро пожаловать в Luxe Canvas</b>',
    '',
    'Премиальная одежда для тех, кто ценит качество, стиль и уверенность в каждой детали.',
    '',
    '✨ Только оригинальные материалы',
    '🖤 Современный дизайн',
    '🚀 Быстрая доставка по всей России',
    '💎 Гарантия качества и возврата',
    '',
    shop
      ? 'Откройте сайт, чтобы увидеть каталог и сделать заказ.'
      : 'Ссылка на сайт появится после настройки PUBLIC_URL (HTTPS).'
  ].join('\n');
}

function welcomeMarkup(chatId) {
  const rows = [];
  const linked = chatHasLinkedAccount(chatId);
  rows.push([cbBtn(
    linked ? '🔑 Войти на другом устройстве' : '🔑 Вход по коду',
    'login_code',
    'primary'
  )]);

  /* «Мои заказы» — только если аккаунт привязан и есть хотя бы 1 заказ */
  if (linked && countOrdersForChat(chatId) > 0) {
    rows.push([cbBtn('📦 Мои заказы', 'my_orders')]);
  }

  rows.push([cbBtn('💬 Поддержка', 'support')]);

  const admin = isOwnerChat(chatId);

  /* Админка — callback со свежей ссылкой (не протухший код из старого сообщения) */
  if (admin) {
    rows.push([cbBtn('🛡 Открыть админку', 'go_admin', 'primary')]);
    rows.push([cbBtn('➕ Добавить админа', 'add_admin')]);
  }

  const url = siteUrl(chatId, {});
  if (url) {
    rows.push([urlBtn('🌐 Сайт Luxe Canvas', url, 'success')]);
  } else if (admin) {
    rows.push([cbBtn('⚠ Нет HTTPS PUBLIC_URL', 'public_url_hint')]);
  }
  return { inline_keyboard: rows };
}

/** /support, поддержка, помощь — открыть диалог с оператором */
function isSupportCommand(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/^\/(?:support|help|operator)(?:@\w+)?$/i.test(t)) return true;
  if (/^\/?поддержка(?:@\w+)?$/i.test(t)) return true;
  if (/^\/?помощь(?:@\w+)?$/i.test(t)) return true;
  if (/^\/?оператор(?:@\w+)?$/i.test(t)) return true;
  return false;
}

function displayPhone(phone) {
  try {
    const { formatPhoneDisplay, normalizePhone } = require('./sms');
    const n = normalizePhone(phone);
    if (n) return formatPhoneDisplay(n);
  } catch (_) {}
  return String(phone || '').trim() || '—';
}

/** Экран ожидания кода: только «Повторить» + «Назад» (без лишней кнопки). */
function waitingSiteCodeMarkup() {
  return {
    inline_keyboard: [
      [cbBtn('🔄 Повторить', 'login_code_retry')],
      [cbBtn('⬅️ Назад', 'login_code_back')]
    ]
  };
}

function waitingSiteCodeText(phone) {
  const show = phone
    ? `📞 <b>Ваш номер:</b> <code>${escHtml(displayPhone(phone))}</code>\n\n`
    : '';
  return [
    '🔑 <b>Запрос доступа к сайту</b>',
    '',
    'Чтобы войти с другого устройства — запросите код на сайте.',
    '',
    show + 'ℹ️ <b>Как это работает:</b>',
    '1) На сайте откройте «Вход по коду через Telegram»',
    '2) Введите этот номер',
    '3) Нажмите «Запросить код»',
    '4) Код появится в этом чате',
    '',
    '🔒 Код одноразовый и действует несколько минут.'
  ].join('\n');
}

function deviceCodeText(code, ttlLeft, opts = {}) {
  const sec = Math.max(0, +(ttlLeft || 0));
  const mm = Math.floor(sec / 60);
  const ss = String(sec % 60).padStart(2, '0');
  const title = opts.isNew ? '🆕 Новый код' : '🔑 Вход по коду';
  return [
    `<b>${title}</b>`,
    '',
    `Ваш код: <code>${escHtml(code)}</code>`,
    '',
    'Введите эти 4 цифры на сайте — «Вход по коду через Telegram».',
    '',
    '<i>Ваши данные хранятся на аккаунте, с которого вы запросили вход.</i>',
    '',
    `⏱ Действует ${mm}:${ss}. Никому не сообщайте код.`
  ].join('\n');
}

function deviceCodeExpiredText() {
  return [
    '⌛ <b>Код истёк</b>',
    '',
    'Прошло 2 минуты — предыдущий код больше не действует.',
    'Нажмите «🔄 Повторить», чтобы получить свежий — после запроса на сайте.'
  ].join('\n');
}

function deviceCodeMarkup() {
  return {
    inline_keyboard: [
      [cbBtn('🔄 Повторить', 'login_code_retry', 'primary')],
      [cbBtn('⬅️ Назад', 'login_code_back')]
    ]
  };
}

const expireTimers = new Map();
const waitSiteTimers = new Map();

function clearExpireTimer(chatId) {
  const t = expireTimers.get(String(chatId));
  if (t) clearTimeout(t);
  expireTimers.delete(String(chatId));
}

function clearWaitSiteTimer(chatId) {
  const t = waitSiteTimers.get(String(chatId));
  if (t) clearInterval(t);
  waitSiteTimers.delete(String(chatId));
}

function scheduleCodeExpireEdit(chatId, phone, delayMs) {
  const id = String(chatId);
  clearExpireTimer(id);
  const wait = Math.max(1000, delayMs || DEVICE_TTL_FALLBACK());
  const timer = setTimeout(() => {
    expireTimers.delete(id);
    showDeviceCodeExpired(chatId, phone).catch((e) =>
      console.warn('TG code expire edit:', e.message)
    );
  }, wait);
  if (typeof timer.unref === 'function') timer.unref();
  expireTimers.set(id, timer);
}

function DEVICE_TTL_FALLBACK() {
  try {
    return require('./otp').DEVICE_TTL_MS || 120000;
  } catch (_) {
    return 120000;
  }
}

async function showDeviceCodeExpired(chatId, phone) {
  const text = deviceCodeExpiredText();
  const markup = deviceCodeMarkup();
  const id = await editOrReplace(chatId, getMainMsgId(chatId), { text, reply_markup: markup });
  if (id) setMainMsgId(chatId, id);
  if (phone) {
    try {
      const { setDeviceLoginMsgIds, getDevicePending } = require('./otp');
      const pending = getDevicePending(phone);
      if (pending) setDeviceLoginMsgIds(phone, { codeMsgId: id });
    } catch (_) {}
  }
  return id;
}

async function upsertDeviceCodeMessage(chatId, code, ttlLeft, prevMsgId, opts = {}) {
  clearWaitSiteTimer(chatId);
  try {
    const st = getAwait(chatId);
    if (st && (st.type === 'wait_site_code' || st.type === 'login_code_phone')) {
      setAwait(chatId, null);
    }
  } catch (_) {}
  const left = Math.max(0, +(ttlLeft || 0));
  const isNew = !!opts.isNew;
  const text = left > 0 ? deviceCodeText(code, left, { isNew }) : deviceCodeExpiredText();
  const markup = deviceCodeMarkup();

  /* новый код — всегда новое сообщение, старое удаляем */
  if (isNew || opts.forceNew) {
    const oldIds = [...new Set(
      [prevMsgId, getMainMsgId(chatId), opts.prevMsgId]
        .filter(Boolean)
        .map((x) => Number(x))
    )];
    let id = null;
    try {
      const sent = await sendWithMarkupFallback(chatId, { text, reply_markup: markup });
      id = sent && sent.message_id;
    } catch (e) {
      console.error('TG new code send:', e.message);
    }
    if (id) {
      setMainMsgId(chatId, id);
      for (const oid of oldIds) {
        if (+oid !== +id) await safeDelete(chatId, oid);
      }
    } else {
      id = await editOrReplace(chatId, prevMsgId || getMainMsgId(chatId), { text, reply_markup: markup });
      if (id) setMainMsgId(chatId, id);
    }
    if (opts.scheduleExpire !== false && left > 0) {
      scheduleCodeExpireEdit(chatId, opts.phone || '', left * 1000);
    }
    return id;
  }

  const id = await editOrReplace(chatId, prevMsgId || getMainMsgId(chatId), { text, reply_markup: markup });
  if (id) setMainMsgId(chatId, id);
  if (opts.scheduleExpire !== false && left > 0) {
    scheduleCodeExpireEdit(chatId, opts.phone || '', left * 1000);
  }
  return id;
}

async function showWaitingForSiteCode(chatId, phone) {
  const p = String(phone || '').trim();
  setAwait(chatId, { type: 'wait_site_code', phone: p, since: Date.now() });
  const id = await editOrReplace(chatId, getMainMsgId(chatId), {
    text: waitingSiteCodeText(p),
    reply_markup: waitingSiteCodeMarkup()
  });
  if (id) setMainMsgId(chatId, id);
  startWaitSiteCodePoll(chatId, p);
  return id;
}

function startWaitSiteCodePoll(chatId, phone) {
  clearWaitSiteTimer(chatId);
  const id = String(chatId);
  let ticks = 0;
  const timer = setInterval(async () => {
    ticks += 1;
    if (ticks > 90) { /* ~3 мин */
      clearWaitSiteTimer(chatId);
      return;
    }
    const awaitState = getAwait(chatId);
    if (!awaitState || awaitState.type !== 'wait_site_code') {
      clearWaitSiteTimer(chatId);
      return;
    }
    try {
      const { getDevicePending, deliverDeviceLoginCode, setDeviceLoginMsgIds } = require('./otp');
      const { getLink } = require('./tg-users');
      const { findById } = require('./auth');
      const pending = getDevicePending(phone || awaitState.phone);
      if (!pending || !pending.code || pending.status === 'expired') return;
      if (Date.now() > (pending.expiresAt || 0)) return;

      clearWaitSiteTimer(chatId);
      const link = getLink(chatId);
      let userId = link && link.userId;
      if (!userId && phone) {
        try {
          const { findByPhone } = require('./auth');
          const u = findByPhone(phone);
          if (u) userId = u.id;
        } catch (_) {}
      }
      const issued = deliverDeviceLoginCode({
        chatId,
        userId,
        phone: phone || awaitState.phone
      });
      setAwait(chatId, null);
      const codeMsgId = await upsertDeviceCodeMessage(
        chatId,
        issued.code,
        issued.ttlLeft,
        getMainMsgId(chatId),
        { phone: issued.phone, scheduleExpire: true }
      );
      setDeviceLoginMsgIds(issued.phone, { codeMsgId });
    } catch (e) {
      if (e.needSiteRequest || e.status === 404) return;
      console.warn('TG wait site code:', e.message);
    }
  }, 2000);
  if (typeof timer.unref === 'function') timer.unref();
  waitSiteTimers.set(id, timer);
}

async function notifyDeviceLoginSuccess(chatId, meta = {}) {
  if (!chatId) return;
  clearExpireTimer(chatId);
  try {
    if (meta.gotPhoneMsgId) await safeDelete(chatId, meta.gotPhoneMsgId);
  } catch (_) {}

  const shop = shopHttps();
  const url = shop ? `${shop}/?from=tg` : '';
  const text = [
    '<b>Вход успешен</b>',
    '',
    'Вы вошли в аккаунт на сайте.'
  ].join('\n');
  const markup = url
    ? { inline_keyboard: [[urlBtn('Открыть сайт', url, 'success')]] }
    : welcomeMarkup(chatId);

  const editId = meta.codeMsgId || getMainMsgId(chatId);
  try {
    const id = await editOrReplace(chatId, editId, { text, reply_markup: markup });
    if (id) setMainMsgId(chatId, id);
  } catch (e) {
    console.error('TG login success edit:', e.message);
  }
}

async function askShareContact(chatId, { title, hint } = {}) {
  const text = [
    title || '<b>Нужен номер Telegram</b>',
    '',
    hint || 'Нажмите кнопку ниже и поделитесь контактом.',
    '',
    '👇'
  ].join('\n');
  try {
    const sent = await api('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      reply_markup: {
        keyboard: [[{ text: 'Поделиться контактом', request_contact: true }]],
        resize_keyboard: true,
        one_time_keyboard: true
      }
    });
    return (sent && sent.message_id) || null;
  } catch (e) {
    console.error('TG ask contact:', e.message);
    return null;
  }
}

async function clearShareContactUi(chatId, contactAskMsgId) {
  if (contactAskMsgId) {
    try { await safeDelete(chatId, contactAskMsgId); } catch (_) {}
  }
  try {
    const rm = await api('sendMessage', {
      chat_id: chatId,
      text: '\u200B',
      reply_markup: { remove_keyboard: true }
    });
    if (rm && rm.message_id) scheduleDelete(chatId, rm.message_id, 800);
  } catch (_) {}
}

async function issueLoginCodeForChat(chatId, from = {}) {
  const { getLink } = require('./tg-users');
  const { findById } = require('./auth');
  const { deliverDeviceLoginCode, setDeviceLoginMsgIds, getDevicePending } = require('./otp');

  const link = getLink(chatId);
  let user = null;
  if (link && link.userId) user = findById(link.userId);

  if (!user || !user.phone) {
    const askId = await editOrReplace(chatId, getMainMsgId(chatId), {
      text: [
        '🔑 <b>Вход по коду</b>',
        '',
        'Поделитесь контактом — номер должен совпасть с тем, что указали на сайте.',
        '',
        '<i>Ваши данные хранятся на аккаунте, с которого вы запросили вход.</i>'
      ].join('\n'),
      reply_markup: {
        inline_keyboard: [[cbBtn('⬅️ Назад', 'login_code_back')]]
      }
    });
    if (askId) setMainMsgId(chatId, askId);

    const contactAskMsgId = await askShareContact(chatId, {
      title: '📞 <b>Поделиться номером</b>',
      hint: 'Нажмите «Поделиться контактом» — так бот узнает ваш Telegram-номер.'
    });
    setAwait(chatId, {
      type: 'login_code_phone',
      contactAskMsgId: contactAskMsgId || null
    });
    return { needContact: true };
  }

  /* уже есть pending с сайта — сразу выдать */
  try {
    const pending = getDevicePending(user.phone);
    if (pending && pending.code && pending.status !== 'expired' && Date.now() <= (pending.expiresAt || 0)) {
      const issued = deliverDeviceLoginCode({
        chatId,
        userId: user.id,
        phone: user.phone
      });
      const codeMsgId = await upsertDeviceCodeMessage(
        chatId,
        issued.code,
        issued.ttlLeft,
        issued.codeMsgId || getMainMsgId(chatId),
        { phone: user.phone, scheduleExpire: true }
      );
      setDeviceLoginMsgIds(user.phone, { codeMsgId });
      return { ok: true, code: issued.code };
    }
  } catch (_) {}

  try {
    const issued = deliverDeviceLoginCode({
      chatId,
      userId: user.id,
      phone: user.phone
    });
    const codeMsgId = await upsertDeviceCodeMessage(
      chatId,
      issued.code,
      issued.ttlLeft,
      issued.codeMsgId || getMainMsgId(chatId),
      { phone: user.phone, scheduleExpire: true }
    );
    setDeviceLoginMsgIds(user.phone, { codeMsgId });
    return { ok: true, code: issued.code };
  } catch (e) {
    const expired = !!(e.expired || /истёк/i.test(String(e.message || '')));
    if (expired) {
      await showDeviceCodeExpired(chatId, user.phone);
      return { ok: false, expired: true };
    }
    if (e.needSiteRequest || e.status === 404) {
      await showWaitingForSiteCode(chatId, user.phone);
      return { ok: false, waiting: true };
    }
    const text = `<b>Не удалось выдать код</b>\n\n${escHtml(e.message || 'Ошибка')}`;
    const id = await editOrReplace(chatId, getMainMsgId(chatId), {
      text,
      reply_markup: waitingSiteCodeMarkup()
    });
    if (id) setMainMsgId(chatId, id);
    return { ok: false, error: e.message };
  }
}

async function resendLoginCodeForChat(chatId, from = {}) {
  const { getLink } = require('./tg-users');
  const { findById } = require('./auth');
  const {
    renewDeviceLoginFromChat,
    getDevicePending,
    setDeviceLoginMsgIds
  } = require('./otp');

  const link = getLink(chatId);
  const user = link && link.userId ? findById(link.userId) : null;
  let phone = (user && user.phone) || '';
  if (!phone) {
    const st = getAwait(chatId);
    phone = (st && st.phone) || '';
  }
  if (!phone) {
    return issueLoginCodeForChat(chatId, from);
  }

  try {
    const prev = getDevicePending(phone);
    const prevMsgId = (prev && prev.codeMsgId) || getMainMsgId(chatId);
    const out = await renewDeviceLoginFromChat({
      chatId,
      userId: user && user.id,
      phone
    });
    const pending = getDevicePending(phone);
    /* если авто-отправка не сработала — шлём «Новый код» сами */
    if (pending && pending.code && !out.autoSent) {
      const ttlLeft = Math.max(
        1,
        Math.ceil(((pending.expiresAt || Date.now()) - Date.now()) / 1000)
      );
      const codeMsgId = await upsertDeviceCodeMessage(
        chatId,
        pending.code,
        ttlLeft,
        prevMsgId,
        { phone, scheduleExpire: true, isNew: true }
      );
      setDeviceLoginMsgIds(phone, { codeMsgId });
    }
    return { ok: true, renewed: true };
  } catch (e) {
    if (e.needSiteRequest || e.status === 404) {
      await showWaitingForSiteCode(chatId, phone);
      return { ok: false, waiting: true };
    }
    const text = `<b>Не удалось выдать новый код</b>\n\n${escHtml(e.message || 'Ошибка')}`;
    const id = await editOrReplace(chatId, getMainMsgId(chatId), {
      text,
      reply_markup: waitingSiteCodeMarkup()
    });
    if (id) setMainMsgId(chatId, id);
    return { ok: false, error: e.message };
  }
}

function shortOrderStatusText(order) {
  if (!order) return 'Заказов пока нет';
  const track = String(order.tracking || '').trim();
  const status = order.status || '—';
  const lines = [`№${order.num}: ${status}`];
  if (track) lines.push(`Трек: ${track}`);
  else if (/едет/i.test(status)) lines.push('Трек появится здесь, когда отправим');
  return lines.join('\n');
}

async function quickOrderStatusForChat(chatId) {
  const { getLink } = require('./tg-users');
  const { findById } = require('./auth');
  const { listOrdersForUser, listAllOrders } = require('./orders');
  const link = getLink(chatId);
  let orders = [];
  if (link && link.userId) {
    const user = findById(link.userId);
    if (user) orders = listOrdersForUser(user) || [];
  }
  if (!orders.length && link && link.email) {
    orders = (listAllOrders() || []).filter((o) =>
      String(o.email || '').toLowerCase() === String(link.email).toLowerCase()
    );
  }
  const active = orders.find((o) => !/доставлен|отмен|возврат/i.test(String(o.status || '')));
  const order = active || orders[0] || null;
  return shortOrderStatusText(order);
}

function connectMarkup(chatId, extraRow) {
  const rows = [];
  if (extraRow) {
    if (Array.isArray(extraRow[0])) rows.push(...extraRow);
    else rows.push(extraRow);
  }
  if (chatHasLinkedAccount(chatId) && countOrdersForChat(chatId) > 0) {
    rows.push([cbBtn('Мои заказы', 'my_orders')]);
  }
  const url = siteUrl(chatId, {});
  if (url) rows.push([urlBtn('На сайт', url, 'success')]);
  if (isOwnerChat(chatId)) rows.push([cbBtn('🛡 Открыть админку', 'go_admin', 'primary')]);
  return rows.length ? { inline_keyboard: rows } : undefined;
}

function alreadyLinkedText() {
  return [
    '<b>Уведомления уже подключены</b>',
    '',
    'Заказы и финальный пуш «Доставлен» приходят сюда.'
  ].join('\n');
}

function chatTakenText() {
  return [
    '<b>Этот Telegram уже привязан к другому аккаунту на сайте.</b>',
    '',
    'Выйдите из того аккаунта или напишите в поддержку.'
  ].join('\n');
}

function userTakenText() {
  return [
    '<b>Уведомления уже подключены к другому Telegram.</b>',
    '',
    'Если это вы — нажмите «Перепривязать к этому чату».'
  ].join('\n');
}

function connectedText() {
  return [
    '<b>Уведомления успешно подключены</b>',
    '',
    'После заказа здесь появится карточка со статусом.',
    'Отдельный пуш — только когда заказ доставлен.'
  ].join('\n');
}

function formatCustomerOrder(order) {
  const items = (order.items || []).map((i) =>
    `· <b>${escHtml(i.name || 'Товар')}</b>${i.size ? ' · ' + escHtml(i.size) : ''} × ${i.qty || 1}`
  );
  const track = String(order.tracking || '').trim();
  return [
    '<b>Ваш заказ</b>',
    '',
    items.length ? items.join('\n') : '· Заказ',
    '',
    `Сумма: <b>${money(order.price)}</b>`,
    `Срок: ${escHtml(etaText())}`,
    `№${escHtml(order.num)}`,
    track ? `\nТрек: <code>${escHtml(track)}</code>` : ''
  ].filter((x) => x !== '').join('\n');
}

function customerOrderMarkup(order, chatId) {
  const rows = [];
  const url = siteUrl(chatId, { hash: 'orders' });
  if (url) rows.push([urlBtn('Открыть на сайте', url, 'success')]);
  return { inline_keyboard: rows };
}

function statusAccent(status) {
  const s = String(status || '');
  if (/возврат/i.test(s)) return '🟠';
  if (/обработк|ожида/i.test(s)) return '🔵';
  if (/едет|отправл|в пути/i.test(s)) return '🟣';
  if (/доставлен/i.test(s)) return '🟢';
  if (/отмен/i.test(s)) return '⚫️';
  return '⚙️';
}

function ownerOrderTitle(order) {
  const status = String(order.status || '');
  if (/доставлен/i.test(status)) return '✅ <b>ЗАКАЗ ДОСТАВЛЕН</b>';
  if (/возврат/i.test(status)) return '↩️ <b>ВОЗВРАТ</b>';
  if (/отмен/i.test(status)) return '✖️ <b>ЗАКАЗ ОТМЕНЁН</b>';
  if (wasOwnerNotified(order.num)) return '📦 <b>ЗАКАЗ</b>';
  return '🔥 <b>НОВЫЙ ЗАКАЗ</b>';
}

function formatOwnerGoods(order) {
  const items = order.items || [];
  if (!items.length) return '—';
  const lines = items.slice(0, 12).map((i) => {
    const name = escHtml(i.name || 'Товар');
    const size = i.size ? ` · ${escHtml(i.size)}` : '';
    return `${name}${size} × ${i.qty || 1}`;
  });
  if (items.length > 12) lines.push(`…ещё ${items.length - 12}`);
  return lines.join('\n');
}

function formatOwnerComment(order) {
  const note = String(order.note || '').trim();
  const pvz = order.pvz || order.addr || '';
  const pvzStr = !pvz ? ''
    : (typeof pvz === 'string' ? pvz
      : [pvz.city, pvz.addr].filter(Boolean).join(', ') || pvz.addr || '');
  const parts = [];
  if (pvzStr) parts.push(`ПВЗ СДЭК: ${pvzStr}`);
  if (note) parts.push(note);
  return parts.length ? parts.join('\n') : '—';
}

function formatOwnerOrder(order) {
  const guest = order.guest || {};
  const who = order.customerName || guest.name || '—';
  const phone = order.phone || guest.phone || '—';
  const email = order.email || guest.email || '—';
  const track = String(order.tracking || '').trim();
  const status = order.status || '—';
  const accent = statusAccent(status);
  const goods = formatOwnerGoods(order);
  const commentRaw = formatOwnerComment(order);
  const commentHtml = commentRaw === '—' ? '—' : escHtml(commentRaw);
  const goodsHtml = goods === '—' ? '—' : goods;
  const commentLine = commentHtml.includes('\n')
    ? `📝 <b>Комментарий:</b>\n${commentHtml}`
    : `📝 <b>Комментарий:</b> ${commentHtml}`;
  const goodsLine = goodsHtml.includes('\n')
    ? `🛍 <b>Товар:</b>\n${goodsHtml}`
    : `🛍 <b>Товар:</b> ${goodsHtml}`;

  return [
    `${ownerOrderTitle(order)}  <code>№${escHtml(order.num)}</code>`,
    '',
    `💰 <b>Сумма:</b> ${money(order.price)}`,
    `👤 <b>Клиент:</b> ${escHtml(who)}`,
    `📞 <b>Телефон:</b> ${escHtml(phone)}`,
    `✉️ <b>Email:</b> ${escHtml(email)}`,
    '',
    goodsLine,
    commentLine,
    `${accent} <b>Статус:</b> ${escHtml(status)}`,
    `🚚 <b>Трек:</b> ${track ? `<code>${escHtml(track)}</code>` : '—'}`
  ].join('\n');
}

function ownerOrderMarkup(order, chatId) {
  const num = order.num;
  const status = order.status || '';
  const delivered = /доставлен/i.test(status);
  const rows = [];

  if (delivered) {
    rows.push([cbBtn('↩️ Возврат', `oset:${num}:r`, 'danger')]);
    rows.push([cbBtn('📍 Изменить трек', `otrk:${num}`)]);
  } else {
    rows.push([
      cbBtn('📍 Добавить трек', `otrk:${num}`),
      cbBtn('📝 Изменить статус', `osts:${num}`)
    ]);
  }

  const url = siteUrl(chatId, {});
  if (url) rows.push([urlBtn('🌐 Перейти на сайт', url, 'primary')]);
  rows.push([cbBtn('🛡 Открыть админку', 'go_admin', 'success')]);
  return { inline_keyboard: rows };
}

function ownerStatusPickMarkup(order) {
  const num = order.num;
  const delivered = /доставлен/i.test(String(order.status || ''));
  const rows = [];
  if (delivered) {
    rows.push([cbBtn('↩️ Возврат', `oset:${num}:r`, 'danger')]);
  } else {
    const opts = [
      ['🔵 В обработке', 'w'],
      ['🟣 Едет', 'e'],
      ['🟢 Доставлен', 'd'],
      ['⚫️ Отменён', 'c'],
      ['🟠 Возврат', 'r']
    ];
    for (const [label, code] of opts) {
      rows.push([cbBtn(label, `oset:${num}:${code}`)]);
    }
  }
  rows.push([cbBtn('« Назад', `oback:${num}`)]);
  return { inline_keyboard: rows };
}

function formatDeliveredPush(order) {
  const items = (order.items || []).slice(0, 6).map((i) =>
    `· ${escHtml(i.name || 'Товар')}${i.size ? ' · ' + escHtml(i.size) : ''}`
  );
  return [
    '<b>Заказ доставлен</b> ✨',
    `№${escHtml(order.num)} · ${money(order.price)}`,
    items.length ? '' : null,
    items.join('\n'),
    '',
    'Спасибо, что выбрали Luxe Canvas.'
  ].filter((x) => x != null && x !== undefined).join('\n');
}

/* ---- edit helpers: сначала новое/edit, старое удаляем только после успеха ---- */
async function sendWithMarkupFallback(chatId, { text, reply_markup, silent }) {
  const run = withStyleFallback(reply_markup);
  try {
    return await run((markup) => api('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      disable_notification: !!silent,
      reply_markup: markup
    }));
  } catch (e1) {
    /* URL-кнопка / style сломали отправку — шлём без клавиатуры */
    console.error('TG send markup fail:', e1.message);
    try {
      return await api('sendMessage', {
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        disable_notification: !!silent
      });
    } catch (e2) {
      console.error('TG send plain fail:', e2.message);
      throw e2;
    }
  }
}

async function editOrReplace(chatId, messageId, { text, reply_markup, silent }) {
  const run = withStyleFallback(reply_markup);

  if (messageId) {
    try {
      await run((markup) => api('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: markup
      }));
      return messageId;
    } catch (e) {
      if (/not modified/i.test(String(e.message || ''))) return messageId;
      /* edit не вышел — НЕ удаляем сразу: сначала отправим новое */
    }
  }

  try {
    const sent = await sendWithMarkupFallback(chatId, { text, reply_markup, silent });
    const id = sent && sent.message_id;
    /* старое убираем только когда новое уже в чате */
    if (id && messageId && +id !== +messageId) {
      await safeDelete(chatId, messageId);
    }
    return id;
  } catch (e) {
    console.error('TG editOrReplace:', e.message);
    return messageId || null;
  }
}

async function upsertMain(chatId, { text, reply_markup }) {
  const id = await editOrReplace(chatId, getMainMsgId(chatId), { text, reply_markup });
  if (id) setMainMsgId(chatId, id);
  return id;
}

async function showWelcome(chatId, from = {}) {
  claimOwner(chatId, from);
  /* если уже админ бота и TG привязан к аккаунту — сразу роль admin на сайте */
  if (isOwnerChat(chatId)) {
    try { await promoteChatToSiteAdmin(chatId); } catch (_) {}
  }
  clearWaitSiteTimer(chatId);
  clearExpireTimer(chatId);
  const prevAwait = getAwait(chatId);
  if (prevAwait && prevAwait.contactAskMsgId) {
    await clearShareContactUi(chatId, prevAwait.contactAskMsgId);
  } else {
    setAwait(chatId, null);
    try {
      const rm = await api('sendMessage', {
        chat_id: chatId,
        text: '\u200B',
        reply_markup: { remove_keyboard: true }
      });
      if (rm && rm.message_id) await safeDelete(chatId, rm.message_id);
    } catch (_) {}
  }
  setAwait(chatId, null);
  return upsertMain(chatId, {
    text: welcomeText(),
    reply_markup: welcomeMarkup(chatId)
  });
}

async function refreshCustomerMainMenu(chatId) {
  if (!chatId || isOwnerChat(chatId)) return;
  const mainId = getMainMsgId(chatId);
  if (!mainId) return;
  try {
    await editOrReplace(chatId, mainId, {
      text: welcomeText(),
      reply_markup: welcomeMarkup(chatId)
    });
  } catch (_) {}
}

async function showConnectResult(chatId, kind, userId) {
  if (isOwnerChat(chatId) && (kind === 'ok' || kind === 'already_same' || !kind)) {
    try { await promoteChatToSiteAdmin(chatId); } catch (_) {}
  }
  if (kind === 'already_same') {
    return upsertMain(chatId, {
      text: alreadyLinkedText(),
      reply_markup: connectMarkup(chatId)
    });
  }
  if (kind === 'chat_taken') {
    return upsertMain(chatId, {
      text: chatTakenText(),
      reply_markup: connectMarkup(chatId)
    });
  }
  if (kind === 'user_taken') {
    return upsertMain(chatId, {
      text: userTakenText(),
      reply_markup: connectMarkup(chatId, [
        cbBtn('Перепривязать к этому чату', `relink:${userId}`, 'danger')
      ])
    });
  }
  return upsertMain(chatId, {
    text: connectedText(),
    reply_markup: connectMarkup(chatId)
  });
}

/** Карточка покупателя — строго edit одного message_id на заказ. */
async function upsertCustomerOrderCard(order) {
  if (!order || !TOKEN()) return;
  const chatId = findChatForOrder(order);
  if (!chatId) return;
  /* тот же чат = владелец → только админ-карточка, без дубля */
  if (isOwnerChat(chatId)) return;

  const text = formatCustomerOrder(order);
  const markup = customerOrderMarkup(order, chatId);
  const prev = getOrderMsgId(chatId, order.num);
  const id = await editOrReplace(chatId, prev, { text, reply_markup: markup, silent: !!prev });
  if (id) {
    setOrderMsgId(chatId, order.num, id);
    /* если прислали новое — убедимся, что старый id стёрт */
    if (prev && +prev !== +id) {
      try { await safeDelete(chatId, prev); } catch (_) {}
    }
  }
  return id;
}

/** Карточка владельца с кнопками управления (один чат). */
async function upsertOwnerOrderCardForChat(chatId, order, { replaceMain = false } = {}) {
  if (!order || !TOKEN() || !chatId) return;

  const text = formatOwnerOrder(order);
  const markup = ownerOrderMarkup(order, chatId);
  const prev = getOwnerOrderMsgId(chatId, order.num);
  const id = await editOrReplace(chatId, prev, {
    text,
    reply_markup: markup,
    silent: !!prev
  });
  if (id) setOwnerOrderMsgId(chatId, order.num, id);

  /* welcome/connect убираем только после успешной карточки заказа */
  if (replaceMain && id) {
    const mainId = getMainMsgId(chatId);
    if (mainId && +mainId !== +id) {
      await safeDelete(chatId, mainId);
      clearMainMsgId(chatId);
    }
  }
  return id;
}

/** Обновить карточки у всех Telegram-админов. */
async function upsertOwnerOrderCard(order, { replaceMain = false, chatId = null } = {}) {
  if (!order || !TOKEN()) return;
  if (chatId) {
    return upsertOwnerOrderCardForChat(chatId, order, { replaceMain });
  }
  const ids = getOwnerChatIds();
  for (const id of ids) {
    try {
      await upsertOwnerOrderCardForChat(id, order, { replaceMain });
    } catch (e) {
      console.error('TG owner card', id, e.message);
    }
  }
}

async function notifyCustomerOrder(order) {
  if (!order) return;
  await upsertCustomerOrderCard(order);
  await upsertOwnerOrderCard(order);

  const delivered = /доставлен/i.test(String(order.status || ''));
  if (!delivered || wasDeliveredPushed(order.num)) return;

  const chatId = findChatForOrder(order);
  if (!chatId || !TOKEN() || isOwnerChat(chatId)) {
    markDeliveredPushed(order.num);
    return;
  }

  const url = siteUrl(chatId, { hash: 'orders' });
  const markup = url
    ? { inline_keyboard: [[urlBtn('На сайт', url, 'success')]] }
    : undefined;
  try {
    await withStyleFallback(markup)((m) => api('sendMessage', {
      chat_id: chatId,
      text: formatDeliveredPush(order),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: m
    }));
    markDeliveredPushed(order.num);
  } catch (e) {
    console.error('TG delivered push:', e.message);
  }
}

async function notifyCustomerNewOrder(order) {
  if (!order) return;
  const chatId = findChatForOrder(order);
  if (chatId && !isOwnerChat(chatId)) {
    /* обновить главное меню: появится «Мои заказы» */
    await refreshCustomerMainMenu(chatId);
  }
  return upsertCustomerOrderCard(order);
}

async function notifyOwnerNewOrder(order) {
  if (!order || !TOKEN()) return;
  const chats = getOwnerChatIds();
  if (!chats.length) return;
  const firstTime = !wasOwnerNotified(order.num);
  for (const chat of chats) {
    try {
      await upsertOwnerOrderCardForChat(chat, order, { replaceMain: firstTime });
    } catch (e) {
      console.error('TG owner notify', chat, e.message);
    }
  }
  if (firstTime) markOwnerNotified(order.num);
}

function parseStartPayload(text) {
  const m = /^\/start(?:@\w+)?(?:\s+(.+))?$/i.exec(String(text || '').trim());
  if (!m) return null;
  const raw = String(m[1] || '').trim();
  if (!raw) return { kind: 'start' };
  const uid = /^u(\d+)$/i.exec(raw);
  if (uid) return { kind: 'link', userId: +uid[1] };
  if (/^reg$/i.test(raw)) return { kind: 'reg' };
  if (/^log(?:in)?$/i.test(raw)) return { kind: 'login' };
  if (/^(support|op|help|operator)$/i.test(raw)) return { kind: 'support' };
  const otp = /^c([a-f0-9]{6,16})$/i.exec(raw);
  if (otp) return { kind: 'otp', session: otp[1] };
  return { kind: 'start', payload: raw };
}

async function showRegAskPhone(chatId, from = {}, mode = 'reg') {
  claimOwner(chatId, from);
  const isLogin = mode === 'log';
  const contactAskMsgId = await askShareContact(chatId, {
    title: isLogin ? '<b>Вход в Luxe Canvas</b>' : '<b>Регистрация в Luxe Canvas</b>',
    hint: 'Нажмите кнопку ниже и поделитесь номером — этого достаточно.'
  });
  setAwait(chatId, {
    type: 'reg_phone',
    mode: isLogin ? 'log' : 'reg',
    contactAskMsgId: contactAskMsgId || null
  });
}

async function handleContactReg(msg) {
  const chatId = msg.chat.id;
  const from = msg.from || {};
  const c = msg.contact;
  if (!c || !c.phone_number) return false;

  /* только свой контакт */
  if (c.user_id && from.id && +c.user_id !== +from.id) {
    await sendWithMarkupFallback(chatId, {
      text: 'Нужен ваш собственный номер — нажмите «Поделиться контактом» ещё раз.'
    });
    return true;
  }

  try {
    const { upsertUserByPhone, issueTgPhoneToken, findByPhone } = require('./auth');
    const { normalizePhone } = require('./sms');
    const { tryLink } = require('./tg-users');
    const awaitState = getAwait(chatId);
    const wantLoginCode = !!(awaitState && awaitState.type === 'login_code_phone');
    const contactAskMsgId = awaitState && awaitState.contactAskMsgId;

    const phoneNorm = normalizePhone(c.phone_number);
    const existed = !!(phoneNorm && findByPhone(phoneNorm));
    const user = upsertUserByPhone({
      phone: c.phone_number,
      name: '',
      last: '',
      via: 'telegram'
    });
    try {
      const link = tryLink(chatId, from, user.id);
      if (link && (link.status === 'chat_taken' || link.status === 'user_taken')) {
        console.warn('TG contact link skipped:', link.status);
      }
    } catch (e) {
      console.warn('TG contact link:', e.message);
    }

    setAwait(chatId, null);
    await clearShareContactUi(chatId, contactAskMsgId);

    /* вход с другого устройства — выдать код или ждать запрос с сайта */
    if (wantLoginCode) {
      try {
        const { deliverDeviceLoginCode, setDeviceLoginMsgIds, getDevicePending } = require('./otp');
        const pending = getDevicePending(c.phone_number);
        if (!pending || !pending.code || pending.status === 'expired') {
          await showWaitingForSiteCode(chatId, c.phone_number);
          return true;
        }
        const issued = deliverDeviceLoginCode({
          chatId,
          userId: user.id,
          phone: c.phone_number
        });
        const codeMsgId = await upsertDeviceCodeMessage(
          chatId,
          issued.code,
          issued.ttlLeft,
          getMainMsgId(chatId),
          { phone: c.phone_number, scheduleExpire: true }
        );
        setDeviceLoginMsgIds(c.phone_number, { codeMsgId });
      } catch (e) {
        console.error('TG device code after contact:', e.message);
        if (e.needSiteRequest || e.status === 404 || e.expired) {
          await showWaitingForSiteCode(chatId, c.phone_number);
        } else {
          const id = await editOrReplace(chatId, getMainMsgId(chatId), {
            text: 'Не удалось выдать код: ' + (e.message || 'ошибка'),
            reply_markup: waitingSiteCodeMarkup()
          });
          if (id) setMainMsgId(chatId, id);
        }
      }
      return true;
    }

    const code = issueTgPhoneToken(c.phone_number, chatId);
    const shop = shopHttps();
    const url = shop ? `${shop}/?tg_phone=${encodeURIComponent(code)}` : '';

    if (!url) {
      const { authLog } = require('./auth-log');
      authLog('public_url_error', { where: 'tg_phone_reg', chatId: String(chatId) });
      console.error('TG phone reg: нет PUBLIC_URL/HTTPS — кнопка входа не создана');
      const id = await editOrReplace(chatId, getMainMsgId(chatId), {
        text: [
          existed ? '<b>С возвращением</b>' : '<b>Вы зарегистрированы</b>',
          '',
          'Аккаунт создан, но ссылка на сайт ещё не настроена (нужен HTTPS PUBLIC_URL).',
          'Откройте сайт магазина вручную и войдите через Telegram снова.'
        ].join('\n')
      });
      if (id) setMainMsgId(chatId, id);
      return true;
    }

    const text = [
      existed ? '<b>С возвращением</b>' : '<b>Вы зарегистрированы</b>',
      '',
      existed
        ? 'Вход выполнен по номеру Telegram.'
        : 'Аккаунт в Luxe Canvas создан.',
      '',
      'Чтобы войти с другого устройства:',
      '1) На том устройстве откройте сайт → <b>Вход по коду через Telegram</b>',
      '2) Введите этот номер и нажмите «Запросить код»',
      '3) Здесь нажмите кнопку ниже — придёт код'
    ].join('\n');

    const rows = [];
    if (url) rows.push([urlBtn(existed ? 'Вернуться на сайт' : 'Перейти на сайт', url, 'success')]);
    rows.push([cbBtn('Войти на другом устройстве по коду', 'login_code', 'primary')]);
    const markup = { inline_keyboard: rows };

    let sentId = null;
    try {
      sentId = await editOrReplace(chatId, getMainMsgId(chatId), { text, reply_markup: markup });
    } catch (e) {
      console.error('TG phone button fail:', e.message);
    }
    if (!sentId) {
      try {
        const sent = await sendWithMarkupFallback(chatId, { text, reply_markup: markup });
        sentId = sent && sent.message_id;
      } catch (_) {}
    }
    if (sentId) setMainMsgId(chatId, sentId);

    try {
      require('./auth-log').authLog('login_ok', {
        phone: phoneNorm,
        chatId: String(chatId),
        via: existed ? 'tg_contact_login' : 'tg_contact_reg'
      });
    } catch (_) {}
  } catch (e) {
    console.error('TG contact reg:', e.message);
    try {
      await editOrReplace(chatId, getMainMsgId(chatId), {
        text: 'Не удалось войти: ' + (e.message || 'ошибка')
      });
    } catch (_) {}
  }
  return true;
}

async function handleTrackInput(chatId, text) {
  const awaitState = getAwait(chatId);
  if (!awaitState || awaitState.type !== 'track' || !awaitState.orderNum) return false;
  if (!isOwnerChat(chatId)) {
    setAwait(chatId, null);
    return false;
  }
  setAwait(chatId, null);
  const track = String(text || '').trim().slice(0, 200);
  try {
    const { updateOrderAdmin, getOrderByNum } = require('./orders');
    const updated = updateOrderAdmin(awaitState.orderNum, { tracking: track });
    const o = updated || getOrderByNum(awaitState.orderNum);
    if (o) await upsertOwnerOrderCard(o);
  } catch (e) {
    console.error('TG track set:', e.message);
  }
  return true;
}

async function promoteChatToSiteAdmin(targetChatId) {
  const { getLink } = require('./tg-users');
  const { promoteUserToAdmin, findById, publicUser } = require('./auth');
  const link = getLink(targetChatId);
  if (!link || !link.userId) {
    return { promoted: false, reason: 'no_link' };
  }
  const before = findById(link.userId);
  if (!before) return { promoted: false, reason: 'no_user' };
  const wasAdmin = before.role === 'admin';
  const user = promoteUserToAdmin(link.userId);
  if (!user) return { promoted: false, reason: 'no_user' };
  return { promoted: true, user: publicUser(user), already: wasAdmin };
}

async function notifyNewBotAdmin(targetChatId, byChatId) {
  const url = siteUrl(targetChatId, { go: 'admin' });
  const text = [
    '🛡 <b>Вам выдали доступ администратора</b>',
    '',
    'В боте появилась кнопка «Открыть админку».',
    'Если вы уже вошли на сайте как покупатель — обновите страницу или откройте профиль: пункт «Админ-панель» появится сразу.',
    '',
    'Либо войдите свежей ссылкой ниже.'
  ].join('\n');
  const rows = [];
  if (url) rows.push([urlBtn('🚀 Войти в админ-панель', url, 'success')]);
  rows.push([cbBtn('🏠 Меню', 'go_admin_menu')]);
  try {
    await sendWithMarkupFallback(targetChatId, {
      text,
      reply_markup: rows.length ? { inline_keyboard: rows } : undefined
    });
  } catch (e) {
    console.warn('TG notify new admin:', targetChatId, e.message);
    return false;
  }
  return true;
}

async function handleAddAdminInput(chatId, text) {
  const awaitState = getAwait(chatId);
  if (!awaitState || awaitState.type !== 'add_admin') return false;
  if (!isOwnerChat(chatId)) {
    setAwait(chatId, null);
    return false;
  }

  const raw = String(text || '').trim();
  if (/^(отмена|cancel|нет)$/i.test(raw)) {
    setAwait(chatId, null);
    await showWelcome(chatId, {});
    return true;
  }

  const m = raw.match(/-?\d{5,15}/);
  const targetId = m ? m[0] : '';
  if (!targetId) {
    await upsertMain(chatId, {
      text: [
        '➕ <b>Добавить админа</b>',
        '',
        'Не похоже на ID. Пришлите только цифры, например: <code>5815094886</code>',
        '',
        'Узнать свой ID: @userinfobot'
      ].join('\n'),
      reply_markup: {
        inline_keyboard: [[cbBtn('« Отмена', 'add_admin_cancel')]]
      }
    });
    return true;
  }

  if (String(targetId) === String(chatId)) {
    await upsertMain(chatId, {
      text: 'Это ваш собственный ID — вы уже админ.',
      reply_markup: welcomeMarkup(chatId)
    });
    setAwait(chatId, null);
    return true;
  }

  const added = addOwner(targetId);
  if (!added.ok) {
    await upsertMain(chatId, {
      text: `Не удалось: ${escHtml(added.error || 'ошибка')}`,
      reply_markup: welcomeMarkup(chatId)
    });
    setAwait(chatId, null);
    return true;
  }

  const site = await promoteChatToSiteAdmin(targetId);
  const notified = await notifyNewBotAdmin(targetId, chatId);
  setAwait(chatId, null);

  const lines = [
    added.already
      ? `✅ <code>${escHtml(targetId)}</code> уже был в списке админов бота.`
      : `✅ Добавлен админ бота: <code>${escHtml(targetId)}</code>`,
    ''
  ];
  if (site.promoted) {
    lines.push('На сайте аккаунт повышен до <b>admin</b> — «Админ-панель» доступна сразу после обновления страницы.');
  } else if (site.reason === 'no_link') {
    lines.push('На сайте аккаунт ещё не привязан к этому Telegram. Как только человек зайдёт через бота / привяжет TG — выдайте админку ещё раз или пусть откроет «Открыть админку».');
  } else {
    lines.push('Права в боте выданы. На сайте — через кнопку «Открыть админку».');
  }
  if (!notified) {
    lines.push('', '⚠ Не удалось написать человеку в личку (он ещё не писал боту). Пусть нажмёт /start.');
  }
  lines.push('', `Всего админов: <b>${(added.chatIds || getOwnerChatIds()).length}</b>`);

  await upsertMain(chatId, {
    text: lines.join('\n'),
    reply_markup: welcomeMarkup(chatId)
  });
  return true;
}

async function handleMessage(msg) {
  if (!msg || !msg.chat) return;
  const chatId = msg.chat.id;
  const from = msg.from || {};
  const text = String(msg.text || msg.caption || '').trim();
  const start = parseStartPayload(text);
  const isStart = !!(start || /^\/start\b/i.test(text));

  try {
    if (msg.contact) {
      await handleContactReg(msg);
      await safeDelete(chatId, msg.message_id);
      return;
    }

    /* поддержка: оператор ↔ клиент (не удаляем сообщения — сотрём при закрытии) */
    if (text && !isStart && (await handleSupportOperatorMessage(msg))) {
      return;
    }
    if (text && !isStart && (await handleSupportUserMessage(msg))) {
      return;
    }

    /* /start НЕ удаляем сразу — иначе Telegram на телефоне «закрывает» бота. */
    if (text && !isStart && (await handleTrackInput(chatId, text))) {
      await safeDelete(chatId, msg.message_id);
      return;
    }

    if (text && !isStart && (await handleAddAdminInput(chatId, text))) {
      await safeDelete(chatId, msg.message_id);
      return;
    }

    if (!text) {
      await showWelcome(chatId, from);
      await safeDelete(chatId, msg.message_id);
      return;
    }

    if (start && start.kind === 'support') {
      await startSupportRequest(chatId, from);
      scheduleDeleteStart(chatId, msg.message_id);
      return;
    }

    if (text && !isStart && isSupportCommand(text)) {
      await startSupportRequest(chatId, from);
      await safeDelete(chatId, msg.message_id);
      return;
    }

    if (start && start.kind === 'otp' && start.session) {
      claimOwner(chatId, from);
      try {
        const { linkOtpSession } = require('./otp');
        const r = await linkOtpSession(start.session, chatId);
        if (!r.ok) {
          await upsertMain(chatId, {
            text: `<b>${escHtml(r.error || 'Сессия не найдена')}</b>\n\nВернитесь на сайт, укажите номер и откройте бота снова.`,
            reply_markup: welcomeMarkup(chatId)
          });
        } else {
          await upsertMain(chatId, {
            text: [
              '<b>Бот подключён</b> ✅',
              '',
              'Вернитесь на сайт Luxe Canvas и нажмите «Отправить код».',
              'Код придёт сюда сообщением.'
            ].join('\n'),
            reply_markup: connectMarkup(chatId)
          });
        }
      } catch (e) {
        console.error('TG otp start:', e.message);
      }
      scheduleDeleteStart(chatId, msg.message_id);
      return;
    }

    if (start && start.kind === 'reg') {
      claimOwner(chatId, from);
      await showRegAskPhone(chatId, from, 'reg');
      scheduleDeleteStart(chatId, msg.message_id);
      return;
    }

    if (start && start.kind === 'login') {
      claimOwner(chatId, from);
      await showRegAskPhone(chatId, from, 'log');
      scheduleDeleteStart(chatId, msg.message_id);
      return;
    }

    if (start && start.kind === 'link' && start.userId) {
      claimOwner(chatId, from);
      const result = tryLink(chatId, from, start.userId);
      console.log('TG link', start.userId, '→', chatId, result.status);
      await showConnectResult(chatId, result.status, start.userId);
      scheduleDeleteStart(chatId, msg.message_id);
      return;
    }

    /* обычный /start — сначала ответ бота, /start стираем позже */
    if (isStart) {
      await showWelcome(chatId, from);
      scheduleDeleteStart(chatId, msg.message_id);
      return;
    }

    await showWelcome(chatId, from);
    await safeDelete(chatId, msg.message_id);
  } catch (e) {
    console.error('TG handleMessage:', e.message);
    try {
      await showWelcome(chatId, from);
    } catch (e2) {
      console.error('TG recovery welcome:', e2.message);
    }
  }
}

async function handleCallback(cq) {
  if (!cq || !cq.message || !cq.message.chat) return;
  const chatId = cq.message.chat.id;
  const from = cq.from || {};
  const data = String(cq.data || '');
  const msgId = cq.message.message_id;

  const answer = async (text, alert) => {
    try {
      await api('answerCallbackQuery', {
        callback_query_id: cq.id,
        text,
        show_alert: !!alert
      });
    } catch (_) {}
  };

  if (/^relink:(\d+)$/.test(data)) {
    await answer();
    const userId = +data.split(':')[1];
    const result = relinkUser(chatId, from, userId);
    await showConnectResult(
      chatId,
      result.status === 'ok' ? 'ok' : result.status === 'chat_taken' ? 'chat_taken' : 'user_taken',
      userId
    );
    return;
  }

  if (data === 'go_admin') {
    if (!isOwnerChat(chatId)) {
      await answer('Нет доступа', true);
      return;
    }
    const url = siteUrl(chatId, { go: 'admin' });
    if (!url) {
      await answer('Нужен HTTPS PUBLIC_URL', true);
      return;
    }
    await answer();
    try {
      await sendWithMarkupFallback(chatId, {
        text: [
          '🛡 <b>Вход в админку</b>',
          '',
          'Ссылка действует 30 минут. Откройте её — вход в админку переключится сам, даже если до этого был аккаунт покупателя.'
        ].join('\n'),
        reply_markup: {
          inline_keyboard: [[urlBtn('🚀 Войти в админ-панель', url, 'success')]]
        }
      });
    } catch (e) {
      console.error('TG go_admin:', e.message);
    }
    return;
  }

  if (data === 'go_admin_menu') {
    await answer();
    setAwait(chatId, null);
    await showWelcome(chatId, from);
    return;
  }

  if (data === 'add_admin' || data === 'add_admin_cancel') {
    if (!isOwnerChat(chatId)) {
      await answer('Нет доступа', true);
      return;
    }
    await answer();
    if (data === 'add_admin_cancel') {
      setAwait(chatId, null);
      await showWelcome(chatId, from);
      return;
    }
    const ids = getOwnerChatIds();
    setAwait(chatId, { type: 'add_admin', at: Date.now() });
    await upsertMain(chatId, {
      text: [
        '➕ <b>Добавить админа</b>',
        '',
        'Пришлите Telegram ID человека одним сообщением.',
        'Пример: <code>5815094886</code>',
        '',
        'Узнать ID: напишите боту @userinfobot',
        '',
        ids.length
          ? `Сейчас админы: ${ids.map((x) => `<code>${escHtml(x)}</code>`).join(', ')}`
          : 'Список админов пока пуст.'
      ].join('\n'),
      reply_markup: {
        inline_keyboard: [[cbBtn('« Отмена', 'add_admin_cancel')]]
      }
    });
    return;
  }

  if (data === 'login_code') {
    await answer();
    try {
      await issueLoginCodeForChat(chatId, from);
    } catch (e) {
      console.error('TG login_code:', e.message);
    }
    return;
  }

  if (data === 'login_code_resend' || data === 'login_code_retry') {
    await answer('Повторяю…');
    try {
      await resendLoginCodeForChat(chatId, from);
    } catch (e) {
      console.error('TG login_code_retry:', e.message);
    }
    return;
  }

  if (data === 'login_code_back') {
    await answer();
    clearWaitSiteTimer(chatId);
    clearExpireTimer(chatId);
    try {
      const st = getAwait(chatId);
      if (st && st.contactAskMsgId) await clearShareContactUi(chatId, st.contactAskMsgId);
    } catch (_) {}
    setAwait(chatId, null);
    try {
      await showWelcome(chatId, from);
    } catch (e) {
      console.error('TG login_code_back:', e.message);
    }
    return;
  }

  if (data === 'my_orders') {
    try {
      const text = await quickOrderStatusForChat(chatId);
      await answer(text, true);
      const { getLink } = require('./tg-users');
      const { findById } = require('./auth');
      const { listOrdersForUser } = require('./orders');
      const link = getLink(chatId);
      if (link && link.userId) {
        const user = findById(link.userId);
        const orders = user ? (listOrdersForUser(user) || []) : [];
        const active = orders.find((o) => !/доставлен|отмен|возврат/i.test(String(o.status || '')));
        const o = active || orders[0];
        if (o) await upsertCustomerOrderCard(o);
      }
    } catch (e) {
      await answer('Не удалось получить заказы', true);
    }
    return;
  }

  if (data === 'public_url_hint') {
    await answer(
      'Задайте PUBLIC_URL=https://ваш-домен в панели хостинга и Redeploy',
      true
    );
    return;
  }

  if (data === 'ost_quick') {
    if (!chatHasLinkedAccount(chatId) || countOrdersForChat(chatId) < 1) {
      await answer('Сначала войдите и оформите заказ', true);
      return;
    }
    try {
      const text = await quickOrderStatusForChat(chatId);
      await answer(text, true);
    } catch (e) {
      await answer('Не удалось получить статус', true);
    }
    return;
  }

  if (data === 'support') {
    await answer();
    await startSupportRequest(chatId, from);
    return;
  }

  if (data === 'sup:cancel') {
    await answer();
    await cancelSupportRequest(chatId);
    return;
  }

  if (/^sup:open:(-?\d+)$/.test(data)) {
    const userChatId = data.split(':')[2];
    if (String(chatId) !== SUPPORT_OPERATOR_CHAT()) {
      await answer('Нет доступа', true);
      return;
    }
    const r = await openSupportDialog(chatId, userChatId, msgId);
    await answer(r.ok ? 'Диалог открыт' : (r.error || 'Не удалось'), !r.ok);
    return;
  }

  if (/^sup:close:(-?\d+)$/.test(data)) {
    const userChatId = data.split(':')[2];
    if (String(chatId) !== SUPPORT_OPERATOR_CHAT()) {
      await answer('Нет доступа', true);
      return;
    }
    const session = getSupport(userChatId);
    if (!session || String(session.operatorChatId) !== String(chatId)) {
      await answer('Диалог не найден', true);
      return;
    }
    await answer('Диалог закрыт');
    await closeSupportDialog(userChatId);
    return;
  }

  if (/^ost:/.test(data)) {
    const num = data.slice(4);
    try {
      const { getOrderByNum } = require('./orders');
      const o = getOrderByNum(num);
      await answer(shortOrderStatusText(o), true);
      if (o) await upsertCustomerOrderCard(o);
    } catch (_) {
      await answer('Заказ не найден', true);
    }
    return;
  }

  /* --- владелец --- */
  if (!isOwnerChat(chatId)) {
    await answer('Нет доступа', true);
    return;
  }

  if (/^otrk:/.test(data)) {
    const num = data.slice(5);
    setAwait(chatId, { type: 'track', orderNum: num });
    await answer('Пришлите трек или ссылку следующим сообщением');
    try {
      const { getOrderByNum } = require('./orders');
      const o = getOrderByNum(num);
      if (o) {
        await editOrReplace(chatId, msgId, {
          text: formatOwnerOrder(o) + '\n\n<i>Пришлите трек-номер или ссылку одним сообщением.</i>',
          reply_markup: {
            inline_keyboard: [[cbBtn('Отмена', `oback:${num}`)]]
          }
        });
        setOwnerOrderMsgId(chatId, num, msgId);
      }
    } catch (_) {}
    return;
  }

  if (/^osts:/.test(data)) {
    await answer();
    const num = data.slice(5);
    try {
      const { getOrderByNum } = require('./orders');
      const o = getOrderByNum(num);
      if (!o) return;
      await editOrReplace(chatId, msgId, {
        text: formatOwnerOrder(o) + '\n\n<b>Выберите статус:</b>',
        reply_markup: ownerStatusPickMarkup(o)
      });
      setOwnerOrderMsgId(chatId, num, msgId);
    } catch (_) {}
    return;
  }

  if (/^oback:/.test(data)) {
    await answer();
    setAwait(chatId, null);
    const num = data.slice(6);
    try {
      const { getOrderByNum } = require('./orders');
      const o = getOrderByNum(num);
      if (o) await upsertOwnerOrderCardForChat(chatId, o);
    } catch (_) {}
    return;
  }

  if (/^oset:/.test(data)) {
    const parts = data.split(':');
    const num = parts[1];
    const code = parts[2];
    const status = STATUS_CODE[code];
    if (!status) {
      await answer('Неизвестный статус', true);
      return;
    }
    try {
      const { updateOrderAdmin } = require('./orders');
      const updated = updateOrderAdmin(num, { status });
      await answer(status === 'Доставлен' ? 'Доставлен' : `Статус: ${status}`);
      if (updated) await upsertOwnerOrderCard(updated);
    } catch (e) {
      await answer(e.message || 'Ошибка', true);
    }
  }
}

async function handleUpdate(update) {
  if (update.callback_query) {
    await handleCallback(update.callback_query);
    return;
  }
  const msg = update.message || update.edited_message;
  if (!msg || !msg.chat) return;
  if (msg.from && msg.from.is_bot) return;
  console.log('TG update:', msg.chat.id, msg.text || msg.caption || '(media)');
  await handleMessage(msg);
}

async function setupWebhook(publicUrl) {
  const base = String(publicUrl || '').replace(/\/$/, '');
  if (!base || /localhost|127\.0\.0\.1/i.test(base)) {
    return { mode: 'skip', reason: 'local PUBLIC_URL' };
  }
  const url = String(process.env.WEBHOOK_URL || `${base}/webhook`).replace(/\/$/, '');
  await api('setWebhook', {
    url,
    secret_token: WEBHOOK_SECRET(),
    drop_pending_updates: false,
    allowed_updates: ['message', 'callback_query']
  });
  return { mode: 'webhook', url };
}

let polling = false;
async function startPolling() {
  if (polling) return { mode: 'polling' };
  polling = true;
  try { await api('deleteWebhook', { drop_pending_updates: false }); } catch (_) {}
  let offset = 0;
  const tick = async () => {
    if (!polling || !TOKEN()) return;
    try {
      const updates = await api('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query']
      });
      for (const u of updates || []) {
        offset = u.update_id + 1;
        try { await handleUpdate(u); } catch (e) { console.error('TG handle:', e.message); }
      }
    } catch (e) {
      console.error('TG poll:', e.message);
      await new Promise((r) => setTimeout(r, 2500));
    }
    if (polling) setImmediate(tick);
  };
  tick();
  return { mode: 'polling' };
}

function stopPolling() { polling = false; }

function verifyWebhookSecret(req) {
  const expected = WEBHOOK_SECRET();
  const got = req.get('X-Telegram-Bot-Api-Secret-Token') || '';
  if (!got) return true;
  return got === expected;
}

async function warnAdminsPublicUrl() {
  const { isValidPublicHttps } = require('./public-url');
  const shop = shopHttps() || SHOP_URL();
  if (isValidPublicHttps(shop)) return;
  const { authLog } = require('./auth-log');
  authLog('public_url_error', { where: 'boot', shop: shop || null });
  const owners = getOwnerChatIds();
  if (!owners.length) return;
  const text = [
    '<b>⚠ Нет HTTPS PUBLIC_URL</b>',
    '',
    'Кнопки «на сайт» и вход по ссылке из бота не работают.',
    'В панели хостинга укажите, например:',
    '<code>PUBLIC_URL=https://ваш-домен.bothost.tech</code>',
    'и сделайте Redeploy.'
  ].join('\n');
  for (const chatId of owners) {
    try {
      await editOrReplace(chatId, getMainMsgId(chatId), {
        text,
        reply_markup: welcomeMarkup(chatId)
      });
    } catch (e) {
      console.warn('TG PUBLIC_URL warn:', e.message);
    }
  }
}

async function boot(publicUrl) {
  if (!TOKEN()) {
    console.log('Telegram bot: OFF (нет TELEGRAM_BOT_TOKEN)');
    return { mode: 'off' };
  }
  try {
    const me = await api('getMe');
    BOT_USERNAME = me.username || '';
    if (BOT_USERNAME) process.env.TELEGRAM_BOT_USERNAME = BOT_USERNAME;
    const shop = shopHttps() || SHOP_URL();
    const owners = getOwnerChatIds();
    console.log(`Telegram bot: @${BOT_USERNAME} · shop → ${shop || '(нет валидного HTTPS)'} · admins → ${owners.join(', ') || '(первый /start)'}`);

    try {
      await api('setMyCommands', {
        commands: [
          { command: 'start', description: 'Меню бота' },
          { command: 'support', description: 'Поддержка' }
        ]
      });
    } catch (e) {
      console.warn('TG setMyCommands:', e.message);
    }

    const forcePoll =
      process.env.TELEGRAM_POLLING === '1' ||
      process.env.TELEGRAM_POLLING === 'true' ||
      !!process.env.BOT_ID ||
      !!process.env.DOMAIN ||
      /bothost\.(tech|ru)/i.test(shop);

    let mode;
    if (forcePoll || process.env.TELEGRAM_WEBHOOK !== '1') {
      await startPolling();
      console.log('Telegram bot: polling ON');
      mode = { mode: 'polling', username: BOT_USERNAME, shop };
    } else {
      const wh = await setupWebhook(publicUrl);
      if (wh.mode === 'webhook') {
        console.log(`Telegram webhook: ${wh.url}`);
        mode = { mode: 'webhook', username: BOT_USERNAME, url: wh.url, shop };
      } else {
        await startPolling();
        console.log('Telegram bot: polling ON');
        mode = { mode: 'polling', username: BOT_USERNAME, shop };
      }
    }

    setTimeout(() => {
      warnAdminsPublicUrl().catch((e) => console.warn(e.message));
    }, 2500);

    return mode;
  } catch (e) {
    console.error('Telegram bot start failed:', e.message);
    return { mode: 'error', error: e.message };
  }
}

function configured() {
  return !!TOKEN();
}

function botUsername() {
  return BOT_USERNAME;
}

/** Простое HTML-сообщение (сброс пароля и т.п.). */
async function sendText(chatId, text, reply_markup) {
  if (!TOKEN() || !chatId) throw new Error('no bot');
  return sendWithMarkupFallback(chatId, { text, reply_markup });
}

module.exports = {
  boot,
  handleUpdate,
  verifyWebhookSecret,
  configured,
  stopPolling,
  notifyCustomerOrder,
  notifyCustomerNewOrder,
  notifyOwnerNewOrder,
  upsertCustomerOrderCard,
  upsertOwnerOrderCard,
  notifyDeviceLoginSuccess,
  upsertDeviceCodeMessage,
  botUsername,
  shopHttps,
  sendText
};
