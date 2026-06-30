require("dotenv").config();
const express = require("express");
const bodyParser = require("body-parser");
const TelegramBot = require("node-telegram-bot-api");
const cors = require("cors");
const fs = require("fs");
const path = require("path");

// ==========================================================
// 🔧 Basic Config
// ==========================================================
const PORT = process.env.PORT || 5000;
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const API_KEY = process.env.API_KEY || "dev-secret-key";
const SUPER_ADMIN_ID = process.env.SUPER_ADMIN_ID;

if (!BOT_TOKEN) {
  console.error("❌ Missing TELEGRAM_BOT_TOKEN in .env");
  process.exit(1);
}

const DB_FILE = path.join(__dirname, "chats.json");
const PENDING_FILE = path.join(__dirname, "pending.json");
const ADMINS_FILE = path.join(__dirname, "groupAdmins.json");

let chats = {};
let pendingApprovals = {};
let groupAdmins = {};

// ==========================================================
// 🧩 Helpers
// ==========================================================
function loadFile(file, fallback = {}) {
  if (fs.existsSync(file)) {
    try {
      return JSON.parse(fs.readFileSync(file));
    } catch {
      return fallback;
    }
  }
  return fallback;
}
function saveFile(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

chats = loadFile(DB_FILE, {});
pendingApprovals = loadFile(PENDING_FILE, {});
groupAdmins = loadFile(ADMINS_FILE, {});

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

function makePendingId(chatId, messageId) {
  return `${chatId}-${messageId}-${Date.now()}`;
}

// ==========================================================
// 📌 Register group when bot is added to it
// ==========================================================
bot.on("my_chat_member", (msg) => {
  const chat = msg.chat;
  if (chat.type === "group" || chat.type === "supergroup") {
    const id = String(chat.id);
    const title = chat.title || `Chat ${id}`;
    if (!chats[id]) {
      chats[id] = { id, title, type: chat.type, lastSeen: new Date().toISOString() };
      saveFile(DB_FILE, chats);
      console.log(`📌 Bot added to group: ${title} (${id})`);
    }
  }
});

// ==========================================================
// 🔐 /setadmin (requires Super Admin approval)
// ==========================================================
bot.onText(/\/setadmin/, async (msg) => {
  const chat = msg.chat;
  const user = msg.from;
  const chatId = String(chat.id);
  const userId = String(user.id);

  if (chat.type !== "group" && chat.type !== "supergroup") {
    return bot.sendMessage(
      chatId,
      "⚠️ Please use /setadmin inside a group, not in private chat."
    );
  }

  if (!SUPER_ADMIN_ID) {
    return bot.sendMessage(
      chatId,
      "⚠️ Bot is missing SUPER_ADMIN_ID configuration in .env."
    );
  }

  const requestText = `🆕 <b>New Admin Request</b>\n\n<b>Group:</b> ${chat.title}\n<b>From:</b> ${user.first_name} (@${user.username || "no username"})\n<b>User ID:</b> ${userId}\n<b>Group ID:</b> ${chatId}`;

  const inlineKeyboard = {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "✅ Approve", callback_data: `approveAdmin|${chatId}|${userId}` },
          { text: "❌ Reject", callback_data: `rejectAdmin|${chatId}|${userId}` },
        ],
      ],
    },
    parse_mode: "HTML",
  };

  try {
    await bot.sendMessage(SUPER_ADMIN_ID, requestText, inlineKeyboard);
    await bot.sendMessage(
      chatId,
      `⏳ ${user.first_name}, your admin request has been sent for approval.`
    );
    console.log(`🔔 Sent admin approval request for ${user.first_name} in ${chat.title}`);
  } catch (err) {
    console.error("❌ Failed to send admin approval:", err.message);
  }
});

// ==========================================================
// 🤖 Handle All Messages (with approval flow)
// ==========================================================
bot.on("message", async (msg) => {
  const chat = msg.chat;
  const id = String(chat.id);
  const title =
    chat.title ||
    `${chat.first_name || ""} ${chat.last_name || ""}`.trim() ||
    chat.username ||
    `Chat ${id}`;

  // Save chat info
  chats[id] = { id, title, type: chat.type, lastSeen: new Date().toISOString() };
  saveFile(DB_FILE, chats);

  // Handle group/supergroup messages only
  if (
    (chat.type === "group" || chat.type === "supergroup") &&
    msg.from &&
    !msg.from.is_bot
  ) {
    const groupId = String(chat.id);
    const senderId = String(msg.from.id);

    // 🔎 Check if sender is real Telegram admin
    let isRealAdmin = false;
    try {
      const actualAdmins = await bot.getChatAdministrators(groupId);
      const adminIds = actualAdmins.map((a) => String(a.user.id));
      isRealAdmin = adminIds.includes(senderId);
    } catch (err) {
      console.warn(`⚠️ Could not fetch Telegram admin list:`, err.message);
    }

    // 🔐 Local admins (approved via /setadmin)
    const localAdmins = (groupAdmins[groupId] || []).map(String);

    // ✅ Skip approval for real or approved admins
    if (isRealAdmin || localAdmins.includes(senderId)) {
      console.log(
        `✅ Message from admin ${msg.from.first_name} in group ${title} — bypassing approval.`
      );
      return;
    }

    // 🗑️ Delete non-admin messages (if allowed)
    try {
      await bot.deleteMessage(groupId, msg.message_id);
      console.log(`🗑️ Deleted message in ${title} from ${msg.from.first_name}`);
    } catch (err) {
      console.warn("⚠️ Could not delete message:", err.message);
    }

    // Create pending approval record
    const pendingId = makePendingId(groupId, msg.message_id);
    const pending = {
      pendingId,
      chatId: groupId,
      chatTitle: title,
      from: {
        id: msg.from.id,
        username: msg.from.username || "",
        name: `${msg.from.first_name || ""} ${msg.from.last_name || ""}`.trim(),
      },
      text: msg.text || msg.caption || "",
      date: new Date(msg.date * 1000).toISOString(),
      hasMedia:
        !!msg.photo || !!msg.video || !!msg.document || !!msg.audio || false,
      status: "pending",
    };
    pendingApprovals[pendingId] = pending;
    saveFile(PENDING_FILE, pendingApprovals);

    // Notify sender
    try {
      await bot.sendMessage(
        msg.from.id,
        `⏳ Your message in <b>${title}</b> has been sent for admin approval.`,
        { parse_mode: "HTML" }
      );
    } catch (e) {
      console.warn("⚠️ Could not DM user:", e.message);
    }

    // Notify all group admins
    const admins = groupAdmins[groupId];
    if (!admins || admins.length === 0) {
      console.warn(
        `⚠️ No admins configured for group ${title} (${groupId}). Use /setadmin inside group.`
      );
      return;
    }

    for (const adminId of admins) {
      const approvalText = `🔔 <b>Approval Request</b>\n<b>Group:</b> ${pending.chatTitle}\n<b>From:</b> ${
        pending.from.name || pending.from.username
      }\n<b>Message:</b> ${
        pending.text || (pending.hasMedia ? "<media message>" : "<empty>")
      }\n\n(pendingId: ${pendingId})`;

      const inlineKeyboard = {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Approve", callback_data: `approve|${pendingId}` },
              { text: "❌ Reject", callback_data: `reject|${pendingId}` },
            ],
          ],
        },
        parse_mode: "HTML",
      };

      try {
        await bot.sendMessage(adminId, approvalText, inlineKeyboard);
        console.log(`🔔 Sent approval request to admin ${adminId} for ${pendingId}`);
      } catch (err) {
        console.error(`❌ Failed to message admin ${adminId}:`, err.message);
      }
    }
  }
});

// ==========================================================
// ⚖️ Handle Approvals (messages + /setadmin)
// ==========================================================
bot.on("callback_query", async (callbackQuery) => {
  const data = callbackQuery.data || "";
  const fromId = String(callbackQuery.from.id);

  // --- Super Admin approval for /setadmin ---
  if (data.startsWith("approveAdmin") || data.startsWith("rejectAdmin")) {
    const [action, chatId, userId] = data.split("|");

    if (fromId !== SUPER_ADMIN_ID) {
      await bot.answerCallbackQuery(callbackQuery.id, {
        text: "🚫 Not authorized.",
        show_alert: true,
      });
      return;
    }

    try {
      if (action === "approveAdmin") {
        if (!groupAdmins[chatId]) groupAdmins[chatId] = [];
        if (!groupAdmins[chatId].includes(userId))
          groupAdmins[chatId].push(userId);
        saveFile(ADMINS_FILE, groupAdmins);

        await bot.sendMessage(
          chatId,
          `✅ <b>New Admin Added:</b> <a href="tg://user?id=${userId}">User</a> is now an admin.`,
          { parse_mode: "HTML" }
        );

        await bot.editMessageText(
          `✅ Approved admin request for user ${userId} (Group: ${chatId})`,
          {
            chat_id: callbackQuery.message.chat.id,
            message_id: callbackQuery.message.message_id,
          }
        );
        console.log(`🆕 Approved admin ${userId} for group ${chatId}`);
      } else {
        await bot.editMessageText(
          `❌ Rejected admin request for user ${userId} (Group: ${chatId})`,
          {
            chat_id: callbackQuery.message.chat.id,
            message_id: callbackQuery.message.message_id,
          }
        );

        await bot.sendMessage(
          chatId,
          `❌ Your request to become an admin has been rejected.`
        );
        console.log(`🚫 Rejected admin request from ${userId} in group ${chatId}`);
      }

      await bot.answerCallbackQuery(callbackQuery.id, { text: "Done ✅" });
    } catch (err) {
      console.error("Admin approval handling error:", err.message);
    }
    return;
  }

  // --- Regular message approval/rejection ---
  const [action, pendingId] = data.split("|");
  const pending = pendingApprovals[pendingId];
  if (!pending) return;

  const allowedAdmins = (groupAdmins[pending.chatId] || []).map(String);
  if (!allowedAdmins.includes(fromId)) {
    await bot.answerCallbackQuery(callbackQuery.id, {
      text: "🚫 You are not authorized for this group.",
      show_alert: true,
    });
    return;
  }

  if (action === "approve") {
    try {
      await bot.sendMessage(pending.chatId, pending.text || "<no text>");
      delete pendingApprovals[pendingId];
      saveFile(PENDING_FILE, pendingApprovals);
      await bot.editMessageText(
        `✅ Approved message from ${pending.from.name}`,
        {
          chat_id: callbackQuery.message.chat.id,
          message_id: callbackQuery.message.message_id,
        }
      );
      await bot.answerCallbackQuery(callbackQuery.id, {
        text: "✅ Approved & posted.",
      });
    } catch (err) {
      console.error("Approval error:", err.message);
    }
  }

  if (action === "reject") {
    try {
      await bot.sendMessage(
        pending.chatId,
        `🔴 Message from ${pending.from.name} was rejected by admin.`
      );
      delete pendingApprovals[pendingId];
      saveFile(PENDING_FILE, pendingApprovals);
      await bot.editMessageText(`❌ Rejected message from ${pending.from.name}`, {
        chat_id: callbackQuery.message.chat.id,
        message_id: callbackQuery.message.message_id,
      });
      await bot.answerCallbackQuery(callbackQuery.id, {
        text: "❌ Message rejected.",
      });
    } catch (err) {
      console.error("Reject error:", err.message);
    }
  }
});

// ==========================================================
// 🌐 Express API (optional)
// ==========================================================
const app = express();
app.use(cors({
  origin: [
    'http://localhost:3000',
    'https://telebot-client-158u.vercel.app'
  ],
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-api-key']
}));
app.use(bodyParser.json());

function requireApiKey(req, res, next) {
  const key = req.headers["x-api-key"] || req.query.api_key;
  if (key !== API_KEY) return res.status(401).json({ error: "Unauthorized" });
  next();
}

app.get("/api/group-admins", requireApiKey, (req, res) => {
  res.json({ groupAdmins });
});

// Public endpoint used by client dev server
app.get("/api/chats", (req, res) => {
  // Return an array of chat objects so the client can iterate with .forEach
  return res.json({ chats: Object.values(chats || {}) });
});
// (optional) expose pending approvals
app.get("/api/pending", (req, res) => {
  return res.json({ pendingApprovals: Object.values(pendingApprovals || {}) });
});

// --- DELETE chat endpoint used by client ---
app.delete("/api/chats/:id", requireApiKey, (req, res) => {
  const id = String(req.params.id);
  if (!chats[id]) {
    return res.status(404).json({ ok: false, error: "chat not found" });
  }
  delete chats[id];
  saveFile(DB_FILE, chats);
  return res.json({ ok: true });
});

// --- Send message to multiple chats from web UI ---
app.post("/api/send", requireApiKey, async (req, res) => {
  const { chatIds, message, parseMode, disablePreview } = req.body || {};
  if (!Array.isArray(chatIds) || !message) {
    return res.status(400).json({ ok: false, error: "invalid payload" });
  }

  const results = [];
  for (const cid of chatIds) {
    try {
      // bot.sendMessage accepts numeric or string chat id; ensure number when possible
      const target = isNaN(Number(cid)) ? cid : Number(cid);
      const sent = await bot.sendMessage(target, message, {
        parse_mode: parseMode || "HTML",
        disable_web_page_preview: !!disablePreview,
      });
      results.push({ chatId: String(cid), ok: true, messageId: sent.message_id });
    } catch (err) {
      // Prefer Telegram API message if available
      const errMsg = err?.response?.body?.description || err.message || "unknown error";
      results.push({ chatId: String(cid), ok: false, error: errMsg });
    }
  }

  return res.json({ ok: true, results });
});

app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
console.log("🤖 Telegram bot with secure /setadmin + message approval started!");
