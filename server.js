
require("dotenv").config();
const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const { Server } = require("socket.io");

const app = express();
app.set("trust proxy", 1);

const server = http.createServer(app);
const io = new Server(server);
const port = process.env.PORT || 3000;

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
  throw new Error("SESSION_SECRET must be at least 32 characters");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

const sessionMiddleware = session({
  store: new PgSession({
    pool,
    tableName: "user_sessions",
    createTableIfMissing: true
  }),
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 1000 * 60 * 60 * 24 * 14
  }
});

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false }));
app.use(sessionMiddleware);
app.use(express.static(path.join(__dirname, "public")));

io.engine.use(sessionMiddleware);

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      username VARCHAR(24) NOT NULL UNIQUE,
      email VARCHAR(254) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      avatar TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS rooms (
      id BIGSERIAL PRIMARY KEY,
      code VARCHAR(12) NOT NULL UNIQUE,
      title VARCHAR(80) NOT NULL DEFAULT 'Наша комната ❤️',
      owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      current_url TEXT DEFAULT '',
      current_title TEXT DEFAULT '',
      is_playing BOOLEAN NOT NULL DEFAULT FALSE,
      playback_position_seconds DOUBLE PRECISION NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS room_members (
      room_id BIGINT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(room_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id BIGSERIAL PRIMARY KEY,
      room_id BIGINT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS watchlist (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title VARCHAR(180) NOT NULL,
      url TEXT NOT NULL,
      note TEXT DEFAULT '',
      watched BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS couple_notes (
      id BIGSERIAL PRIMARY KEY,
      room_id BIGINT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS messages_room_id_id_idx
      ON messages(room_id, id);

    CREATE INDEX IF NOT EXISTS watchlist_user_id_idx
      ON watchlist(user_id, id DESC);
  `);
}

function cleanText(value, max = 500) {
  return String(value || "").trim().slice(0, max);
}

function makeCode() {
  return crypto.randomBytes(5).toString("hex").toUpperCase();
}

function requireAuth(req, res, next) {
  if (!req.session.userId) {
    return res.status(401).json({ error: "Сначала войдите в аккаунт" });
  }
  next();
}

async function roomForUser(roomId, userId) {
  const { rows } = await pool.query(
    `SELECT r.*
     FROM rooms r
     JOIN room_members m ON m.room_id = r.id
     WHERE r.id = $1 AND m.user_id = $2`,
    [roomId, userId]
  );
  return rows[0];
}

function publicUser(row) {
  return {
    id: row.id,
    username: row.username,
    avatar: row.avatar || ""
  };
}

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/me", async (req, res) => {
  try {
    if (!req.session.userId) return res.json({ user: null });

    const { rows } = await pool.query(
      "SELECT id, username, email, avatar FROM users WHERE id = $1",
      [req.session.userId]
    );

    res.json({ user: rows[0] ? publicUser(rows[0]) : null });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Ошибка получения профиля" });
  }
});

app.post("/api/register", async (req, res) => {
  const username = cleanText(req.body.username, 24);
  const email = cleanText(req.body.email, 254).toLowerCase();
  const password = String(req.body.password || "");

  if (!/^[\p{L}\p{N}_-]{3,24}$/u.test(username)) {
    return res.status(400).json({
      error: "Ник: 3–24 символа, буквы, цифры, _ или -"
    });
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "Проверьте email" });
  }

  if (password.length < 8 || password.length > 100) {
    return res.status(400).json({
      error: "Пароль должен быть от 8 до 100 символов"
    });
  }

  try {
    const hash = await bcrypt.hash(password, 12);

    const { rows } = await pool.query(
      `INSERT INTO users(username, email, password_hash)
       VALUES($1, $2, $3)
       RETURNING id, username, email, avatar`,
      [username, email, hash]
    );

    req.session.userId = rows[0].id;

    req.session.save(err => {
      if (err) {
        console.error(err);
        return res.status(500).json({ error: "Ошибка сохранения сессии" });
      }
      res.json({ user: publicUser(rows[0]) });
    });
  } catch (e) {
    if (e.code === "23505") {
      return res.status(409).json({
        error: "Такой ник или email уже занят"
      });
    }
    console.error(e);
    res.status(500).json({ error: "Не удалось создать аккаунт" });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const login = cleanText(req.body.login, 254);
    const password = String(req.body.password || "");

    const { rows } = await pool.query(
      `SELECT * FROM users
       WHERE lower(email) = lower($1)
       OR lower(username) = lower($1)`,
      [login]
    );

    if (!rows[0] || !(await bcrypt.compare(password, rows[0].password_hash))) {
      return res.status(401).json({
        error: "Неверный логин или пароль"
      });
    }

    req.session.regenerate(err => {
      if (err) {
        return res.status(500).json({ error: "Ошибка сессии" });
      }

      req.session.userId = rows[0].id;

      req.session.save(saveErr => {
        if (saveErr) {
          return res.status(500).json({ error: "Ошибка сохранения сессии" });
        }
        res.json({ user: publicUser(rows[0]) });
      });
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Ошибка входа" });
  }
});

app.post("/api/logout", (req, res) => {
  req.session.destroy(err => {
    if (err) {
      return res.status(500).json({ error: "Не удалось выйти" });
    }
    res.clearCookie("connect.sid");
    res.json({ ok: true });
  });
});

app.get("/api/rooms", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT r.id, r.code, r.title, r.owner_id, r.updated_at,
        (SELECT COUNT(*) FROM room_members m WHERE m.room_id = r.id) AS member_count
       FROM rooms r
       JOIN room_members m ON m.room_id = r.id
       WHERE m.user_id = $1
       ORDER BY r.updated_at DESC`,
      [req.session.userId]
    );

    res.json({ rooms: rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось загрузить комнаты" });
  }
});

app.post("/api/rooms", requireAuth, async (req, res) => {
  const title = cleanText(req.body.title, 80) || "Наша комната ❤️";
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    let code;
    let exists;

    do {
      code = makeCode();
      exists = await client.query(
        "SELECT 1 FROM rooms WHERE code = $1",
        [code]
      );
    } while (exists.rowCount);

    const { rows } = await client.query(
      `INSERT INTO rooms(code, title, owner_id)
       VALUES($1, $2, $3)
       RETURNING *`,
      [code, title, req.session.userId]
    );

    await client.query(
      "INSERT INTO room_members(room_id, user_id) VALUES($1, $2)",
      [rows[0].id, req.session.userId]
    );

    await client.query("COMMIT");
    res.json({ room: rows[0] });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    res.status(500).json({ error: "Не удалось создать комнату" });
  } finally {
    client.release();
  }
});

app.post("/api/rooms/join", requireAuth, async (req, res) => {
  const code = cleanText(req.body.code, 12).toUpperCase();
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      "SELECT * FROM rooms WHERE code = $1 FOR UPDATE",
      [code]
    );

    if (!rows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: "Комната с таким кодом не найдена"
      });
    }

    const already = await client.query(
      "SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2",
      [rows[0].id, req.session.userId]
    );

    if (!already.rowCount) {
      const count = await client.query(
        "SELECT COUNT(*)::int AS n FROM room_members WHERE room_id = $1",
        [rows[0].id]
      );

      if (count.rows[0].n >= 2) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "В этой комнате уже два участника"
        });
      }

      await client.query(
        "INSERT INTO room_members(room_id, user_id) VALUES($1, $2)",
        [rows[0].id, req.session.userId]
      );
    }

    await client.query("COMMIT");
    res.json({ room: rows[0] });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    res.status(500).json({ error: "Не удалось войти в комнату" });
  } finally {
    client.release();
  }
});

app.get("/api/rooms/:id", requireAuth, async (req, res) => {
  try {
    const room = await roomForUser(req.params.id, req.session.userId);

    if (!room) {
      return res.status(404).json({
        error: "Комната не найдена или у вас нет доступа"
      });
    }

    const [members, messages, notes] = await Promise.all([
      pool.query(
        `SELECT u.id, u.username, u.avatar
         FROM room_members m
         JOIN users u ON u.id = m.user_id
         WHERE m.room_id = $1
         ORDER BY m.joined_at`,
        [room.id]
      ),
      pool.query(
        `SELECT x.id, x.body, x.created_at, u.username, u.avatar,
                u.id AS user_id
         FROM (
           SELECT * FROM messages
           WHERE room_id = $1
           ORDER BY id DESC LIMIT 60
         ) x
         JOIN users u ON u.id = x.user_id
         ORDER BY x.id`,
        [room.id]
      ),
      pool.query(
        `SELECT n.id, n.body, n.created_at, u.username
         FROM couple_notes n
         JOIN users u ON u.id = n.user_id
         WHERE n.room_id = $1
         ORDER BY n.id DESC LIMIT 30`,
        [room.id]
      )
    ]);

    res.json({
      room,
      members: members.rows,
      messages: messages.rows,
      notes: notes.rows
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось загрузить комнату" });
  }
});

app.post("/api/rooms/:id/media", requireAuth, async (req, res) => {
  try {
    const room = await roomForUser(req.params.id, req.session.userId);

    if (!room) {
      return res.status(404).json({ error: "Нет доступа к комнате" });
    }

    const url = cleanText(req.body.url, 1500);
    const title = cleanText(req.body.title, 180) || "Совместный просмотр";

    try {
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol)) throw new Error();
    } catch {
      return res.status(400).json({ error: "Введите корректную ссылку" });
    }

    await pool.query(
      `UPDATE rooms
       SET current_url = $1,
           current_title = $2,
           is_playing = false,
           playback_position_seconds = 0,
           updated_at = NOW()
       WHERE id = $3`,
      [url, title, room.id]
    );

    io.to(`room:${room.id}`).emit("media:set", {
      url,
      title,
      isPlaying: false,
      currentTime: 0,
      by: req.session.userId
    });

    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось установить видео" });
  }
});

app.post("/api/rooms/:id/messages", requireAuth, async (req, res) => {
  try {
    const room = await roomForUser(req.params.id, req.session.userId);

    if (!room) {
      return res.status(404).json({ error: "Нет доступа к комнате" });
    }

    const body = cleanText(req.body.body, 1000);

    if (!body) {
      return res.status(400).json({ error: "Сообщение пустое" });
    }

    const { rows } = await pool.query(
      `INSERT INTO messages(room_id, user_id, body)
       VALUES($1, $2, $3)
       RETURNING id, body, created_at`,
      [room.id, req.session.userId, body]
    );

    const { rows: users } = await pool.query(
      "SELECT username, avatar FROM users WHERE id = $1",
      [req.session.userId]
    );

    const message = {
      ...rows[0],
      ...users[0],
      user_id: req.session.userId
    };

    io.to(`room:${room.id}`).emit("chat:message", message);
    res.json({ message });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось отправить сообщение" });
  }
});

app.post("/api/rooms/:id/notes", requireAuth, async (req, res) => {
  try {
    const room = await roomForUser(req.params.id, req.session.userId);

    if (!room) {
      return res.status(404).json({ error: "Нет доступа к комнате" });
    }

    const body = cleanText(req.body.body, 1000);

    if (!body) {
      return res.status(400).json({ error: "Заметка пустая" });
    }

    const { rows } = await pool.query(
      `INSERT INTO couple_notes(room_id, user_id, body)
       VALUES($1, $2, $3)
       RETURNING id, body, created_at`,
      [room.id, req.session.userId, body]
    );

    io.to(`room:${room.id}`).emit("note:new", rows[0]);
    res.json({ note: rows[0] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось сохранить заметку" });
  }
});

app.get("/api/watchlist", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT * FROM watchlist WHERE user_id = $1 ORDER BY id DESC",
      [req.session.userId]
    );

    res.json({ items: rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось загрузить список" });
  }
});

app.post("/api/watchlist", requireAuth, async (req, res) => {
  try {
    const title = cleanText(req.body.title, 180);
    const url = cleanText(req.body.url, 1500);
    const note = cleanText(req.body.note, 500);

    try {
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol)) throw new Error();
    } catch {
      return res.status(400).json({ error: "Введите корректную ссылку" });
    }

    if (!title) {
      return res.status(400).json({ error: "Укажите название" });
    }

    const { rows } = await pool.query(
      `INSERT INTO watchlist(user_id, title, url, note)
       VALUES($1, $2, $3, $4)
       RETURNING *`,
      [req.session.userId, title, url, note]
    );

    res.json({ item: rows[0] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось добавить в список" });
  }
});

app.patch("/api/watchlist/:id", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE watchlist
       SET watched = NOT watched
       WHERE id = $1 AND user_id = $2
       RETURNING *`,
      [req.params.id, req.session.userId]
    );

    if (!rows[0]) {
      return res.status(404).json({ error: "Запись не найдена" });
    }

    res.json({ item: rows[0] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось обновить запись" });
  }
});

app.delete("/api/watchlist/:id", requireAuth, async (req, res) => {
  try {
    await pool.query(
      "DELETE FROM watchlist WHERE id = $1 AND user_id = $2",
      [req.params.id, req.session.userId]
    );

    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось удалить запись" });
  }
});

io.on("connection", socket => {
  const userId = socket.request.session.userId;

  if (!userId) return socket.disconnect(true);

  socket.on("room:join", async roomId => {
    try {
      const room = await roomForUser(roomId, userId);

      if (!room) {
        return socket.emit("room:error", "Нет доступа к комнате");
      }

      socket.join(`room:${room.id}`);

      socket.emit("playback:state", {
        url: room.current_url,
        title: room.current_title,
        isPlaying: room.is_playing,
        currentTime: room.playback_position_seconds
      });

      const { rows } = await pool.query(
        "SELECT id, username FROM users WHERE id = $1",
        [userId]
      );

      io.to(`room:${room.id}`).emit("presence:update", {
        userId,
        username: rows[0]?.username,
        online: true
      });
    } catch (e) {
      console.error("Socket room:join error:", e);
      socket.emit("room:error", "Не удалось подключиться к комнате");
    }
  });

  socket.on("playback:update", async data => {
    try {
      const room = await roomForUser(data?.roomId, userId);
      if (!room) return;

      const currentTime = Math.max(
        0,
        Math.min(Number(data.currentTime) || 0, 86400)
      );

      const isPlaying = Boolean(data.isPlaying);

      await pool.query(
        `UPDATE rooms
         SET is_playing = $1,
             playback_position_seconds = $2,
             updated_at = NOW()
         WHERE id = $3`,
        [isPlaying, currentTime, room.id]
      );

      socket.to(`room:${room.id}`).emit("playback:sync", {
        isPlaying,
        currentTime,
        action: data.action || "state",
        by: userId
      });
    } catch (e) {
      console.error("Socket playback:update error:", e);
    }
  });

  socket.on("chat:typing", async data => {
    try {
      const room = await roomForUser(data?.roomId, userId);

      if (room) {
        const { rows } = await pool.query(
          "SELECT username FROM users WHERE id = $1",
          [userId]
        );

        socket.to(`room:${room.id}`).emit("chat:typing", {
          userId,
          username: rows[0]?.username || "",
          typing: Boolean(data.typing)
        });
      }
    } catch (e) {
      console.error("Socket chat:typing error:", e);
    }
  });

  socket.on("room:heart", async data => {
    try {
      const room = await roomForUser(data?.roomId, userId);
      if (!room) return;

      const allowed = ["❤️", "😘", "✨"];
      const emoji = allowed.includes(data.emoji) ? data.emoji : "❤️";

      const { rows } = await pool.query(
        "SELECT username FROM users WHERE id = $1",
        [userId]
      );

      socket.to(`room:${room.id}`).emit("room:heart", {
        username: rows[0]?.username || "",
        emoji
      });
    } catch (e) {
      console.error("Socket room:heart error:", e);
    }
  });
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

initDb()
  .then(() => {
    server.listen(port, () => {
      console.log(`WATCH TOGETHER listening on ${port}`);
    });
  })
  .catch(err => {
    console.error("Database initialization failed:", err);
    process.exit(1);
  });
