import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadContentFromMessage
} from "@whiskeysockets/baileys"

import express from "express"
import qrcode from "qrcode-terminal"
import fs from "fs"
import path from "path"
import os from "os"
import { execFile } from "child_process"

const app = express()
app.use(express.json())

const PORT = Number(process.env.PORT || 3015)
let sock = null
let isConnecting = false

// For ping
const BOT_START_TIME = Date.now()

// Optional: media untuk command "info"
const INFO_IMG_PATH = "./assets/info.jpg"
const INFO_GIF_PATH = "./assets/info.mp4"

// ==================
// API
// ==================
app.get("/health", (req, res) => res.json({ ok: true }))

app.post("/send", async (req, res) => {
  try {
    const { number, message } = req.body || {}
    if (!number || !message) {
      return res.status(400).json({ status: false, msg: "number & message required" })
    }
    if (!sock) {
      return res.status(503).json({ status: false, msg: "WA not connected yet" })
    }

    const jid = String(number).replace(/\D/g, "") + "@s.whatsapp.net"
    await sock.sendMessage(jid, { text: String(message) })
    return res.json({ status: true, msg: "sent" })
  } catch (e) {
    return res.status(500).json({ status: false, msg: "send failed", err: String(e?.message || e) })
  }
})

app.listen(PORT, () => {
  console.log(`🚀 API running on port ${PORT}`)
  console.log(`➡️  POST http://<IP>:${PORT}/send`)
})

// ==================
// Helpers
// ==================
function unwrapMessage(m) {
  const msg = m?.message
  if (!msg) return null

  if (msg.ephemeralMessage?.message) return msg.ephemeralMessage.message
  if (msg.viewOnceMessage?.message) return msg.viewOnceMessage.message
  if (msg.viewOnceMessageV2?.message) return msg.viewOnceMessageV2.message
  return msg
}

function getTextFromMessage(msg) {
  return (
    msg?.conversation ||
    msg?.extendedTextMessage?.text ||
    msg?.imageMessage?.caption ||
    msg?.videoMessage?.caption ||
    ""
  ).trim()
}

function getQuotedMessageContainer(msg) {
  const q = msg?.extendedTextMessage?.contextInfo?.quotedMessage
  if (!q) return null

  if (q.ephemeralMessage?.message) return q.ephemeralMessage.message
  if (q.viewOnceMessage?.message) return q.viewOnceMessage.message
  if (q.viewOnceMessageV2?.message) return q.viewOnceMessageV2.message
  return q
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
}

function safeUnlink(p) {
  try { fs.unlinkSync(p) } catch {}
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile("ffmpeg", args, (err) => (err ? reject(err) : resolve()))
  })
}

// ===== plain commands (NO SLASH) =====
function normalizeText(s) {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, " ")
}

function parsePlainCommand(text) {
  const t = normalizeText(text)
  if (!t) return null
  const parts = t.split(" ")
  const cmd = parts[0] || ""
  const args = parts.slice(1)
  return { cmd, args, raw: t }
}

function isCmd(text, name) {
  const p = parsePlainCommand(text)
  return !!p && p.cmd === name
}

function cmdArg(text, idx = 0) {
  const p = parsePlainCommand(text)
  return p?.args?.[idx] || ""
}

// ===== ping helpers =====
function formatUptime(ms) {
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return `${h}h ${m}m ${sec}s`
}

function formatBytes(bytes) {
  return (bytes / 1024 / 1024).toFixed(1) + " MB"
}

// ===== Sticker helpers =====
async function downloadMediaToFile(msgContainer, outPath) {
  const isImage = !!msgContainer.imageMessage
  const isVideo = !!msgContainer.videoMessage
  const type = isImage ? "image" : "video"
  const msg = msgContainer.imageMessage || msgContainer.videoMessage

  const stream = await downloadContentFromMessage(msg, type)
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  fs.writeFileSync(outPath, Buffer.concat(chunks))

  return { isVideo }
}

async function toWebpSticker(inputPath, outputPath, isVideo) {
  const vf = isVideo
    ? "scale=512:512:force_original_aspect_ratio=decrease,fps=12,pad=512:512:-1:-1:color=0x00000000"
    : "scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:-1:-1:color=0x00000000"

  const args = [
    "-y",
    "-i", inputPath,
    "-vf", vf,
    "-vcodec", "libwebp",
    "-lossless", "1",
    "-preset", "default",
    "-an",
    "-vsync", "0"
  ]

  if (isVideo) args.push("-t", "10")

  args.push(outputPath)
  await runFfmpeg(args)
}

// ==================
// Downloader (yt-dlp) - YouTube ONLY
// ==================
function runYtDlp(url, outTemplate) {
  return new Promise((resolve, reject) => {
    const args = [
      url,
      "-o", outTemplate,
      "--no-playlist",
      "--restrict-filenames",
      // max 720p biar aman untuk WA
      "-f", "bv*[height<=720]+ba/best[height<=720]/best",
      "--merge-output-format", "mp4",
      "--no-warnings"
    ]

    execFile("yt-dlp", args, { maxBuffer: 1024 * 1024 * 40 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr?.toString() || err.message))
      resolve()
    })
  })
}

function runYtDlpMp3(url, outTemplate) {
  return new Promise((resolve, reject) => {
    const args = [
      url,
      "-o", outTemplate,
      "--no-playlist",
      "--restrict-filenames",
      "-x",
      "--audio-format", "mp3",
      "--audio-quality", "0",
      "--no-warnings"
    ]

    execFile("yt-dlp", args, { maxBuffer: 1024 * 1024 * 40 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr?.toString() || err.message))
      resolve()
    })
  })
}

function pickDownloadedFile(tmpDir, baseName) {
  const files = fs.readdirSync(tmpDir)
  const candidates = files
    .filter(f => f.startsWith(baseName))
    .map(f => path.join(tmpDir, f))

  if (!candidates.length) return null
  candidates.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)
  return candidates[0]
}

function pickMp3File(tmpDir, baseName) {
  const files = fs.readdirSync(tmpDir)
  const hit = files.find(f => f.startsWith(baseName) && f.endsWith(".mp3"))
  return hit ? path.join(tmpDir, hit) : null
}

async function ensureMp4(inputPath) {
  if (inputPath.toLowerCase().endsWith(".mp4")) return inputPath
  const outPath = inputPath.replace(/\.[^/.]+$/, "") + ".mp4"
  await runFfmpeg(["-y", "-i", inputPath, "-c:v", "libx264", "-c:a", "aac", outPath])
  return outPath
}

// YouTube ONLY host check
function isAllowedHost(urlStr) {
  try {
    const host = new URL(urlStr).hostname.toLowerCase()
    return host === "youtube.com" || host === "www.youtube.com" || host === "youtu.be"
  } catch {
    return false
  }
}

// ==================
// Quotes
// ==================
const QUOTES = [
  "Jangan menunggu waktu yang tepat, buatlah waktu itu tepat.",
  "Sedikit progres setiap hari lebih baik daripada rencana besar tanpa aksi.",
  "Kalau capek, istirahat. Jangan menyerah.",
  "Disiplin mengalahkan motivasi.",
  "Mulai dulu, sempurnakan sambil jalan.",
  "Kesalahan itu guru, asal kamu belajar.",
  "Yang cepat belum tentu sampai, yang konsisten biasanya menang.",
  "Fokus pada proses, hasil mengikuti.",
  "Hari ini berat, besok lebih kuat.",
  "Bukan siapa yang paling pintar, tapi siapa yang paling tahan banting."
]

function randomQuote() {
  return QUOTES[Math.floor(Math.random() * QUOTES.length)]
}

// ==================
// Form Peminjaman (Prompt Mode)
// ==================
const LOAN_FORMS = new Map() // key: chatId, value: { step, data, startedAt }

const LOAN_STEPS = [
  { key: "nama", label: "Nama peminjam" },
  { key: "unit", label: "Unit/Bagian/Kelas" },
  { key: "barang", label: "Barang yang dipinjam" },
  { key: "jumlah", label: "Jumlah" },
  { key: "tgl_pinjam", label: "Tanggal pinjam (contoh: 2026-02-03)" },
  { key: "tgl_kembali", label: "Tanggal kembali (contoh: 2026-02-10)" },
  { key: "keperluan", label: "Keperluan" },
  { key: "kontak", label: "No HP/WA (opsional)" }
]

function startLoanForm(chatId) {
  LOAN_FORMS.set(chatId, { step: 0, data: {}, startedAt: Date.now() })
}

function cancelLoanForm(chatId) {
  LOAN_FORMS.delete(chatId)
}

function isLoanFormActive(chatId) {
  return LOAN_FORMS.has(chatId)
}

function getCurrentLoanStep(chatId) {
  const st = LOAN_FORMS.get(chatId)
  if (!st) return null
  return LOAN_STEPS[st.step] || null
}

function formatLoanSummary(data) {
  return (
`📄 *Form Peminjaman Barang*

👤 Nama: ${data.nama || "-"}
🏢 Unit: ${data.unit || "-"}
📦 Barang: ${data.barang || "-"}
🔢 Jumlah: ${data.jumlah || "-"}
📅 Tgl Pinjam: ${data.tgl_pinjam || "-"}
📅 Tgl Kembali: ${data.tgl_kembali || "-"}
📝 Keperluan: ${data.keperluan || "-"}
📞 Kontak: ${data.kontak || "-"}

Ketik *pinjam confirm* untuk simpan / kirim.
Ketik *pinjam cancel* untuk batal.`
  )
}

// Simpan ke file JSONL (1 baris = 1 pengajuan)
function saveLoanToFile(data) {
  const line = JSON.stringify({ ...data, created_at: new Date().toISOString() })
  fs.appendFileSync("./loan_requests.jsonl", line + "\n")
}

// ==================
// BOT
// ==================
async function startBot() {
  if (isConnecting) return
  isConnecting = true

  const { state, saveCreds } = await useMultiFileAuthState("auth_info")

  let version = [2, 3000, 1023223821]
  try {
    const latest = await fetchLatestBaileysVersion()
    version = latest.version
    console.log("✅ Using WA Web version:", version.join("."))
  } catch {
    version = [2, 3000, 1027934701]
    console.log("⚠️ fetchLatestBaileysVersion failed. Fallback version:", version.join("."))
  }

  sock = makeWASocket({ auth: state, version })
  sock.ev.on("creds.update", saveCreds)

  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log("📲 Scan QR WhatsApp (Linked devices)")
      qrcode.generate(qr, { small: true })
    }

    if (connection === "open") {
      console.log("✅ WhatsApp Connected")
      isConnecting = false
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode
      console.log("⚠️ WA disconnected:", code)

      sock = null
      isConnecting = false

      await new Promise((r) => setTimeout(r, 1500))

      if (code !== DisconnectReason.loggedOut) startBot()
      else console.log("🛑 Logged out. Hapus folder auth_info lalu scan ulang.")
    }
  })

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return
    const m = messages?.[0]
    if (!m?.message) return
    if (m.key?.fromMe) return

    const chatId = m.key.remoteJid
    const msg = unwrapMessage(m)
    if (!msg) return

    const text = getTextFromMessage(msg)
    const lower = normalizeText(text)

    // =========================
    // Form Peminjaman (Prompt)
    // =========================
    if (isCmd(text, "pinjam")) {
      const arg = cmdArg(text, 0)

      if (arg === "cancel") {
        if (isLoanFormActive(chatId)) cancelLoanForm(chatId)
        await sock.sendMessage(chatId, { text: "✅ Form peminjaman dibatalkan." })
        return
      }

      if (arg === "confirm") {
        const st = LOAN_FORMS.get(chatId)
        if (!st) {
          await sock.sendMessage(chatId, { text: "Tidak ada form aktif. Ketik *pinjam* untuk mulai." })
          return
        }

        const requiredKeys = ["nama", "unit", "barang", "jumlah", "tgl_pinjam", "tgl_kembali", "keperluan"]
        const missing = requiredKeys.filter(k => !st.data[k])
        if (missing.length) {
          await sock.sendMessage(chatId, { text: "⚠️ Form belum lengkap. Ketik *pinjam* untuk lanjut isi ya." })
          return
        }

        try { saveLoanToFile(st.data) } catch {}
        cancelLoanForm(chatId)

        await sock.sendMessage(chatId, { text: "✅ Form tersimpan. Terima kasih!\n\n" + formatLoanSummary(st.data) })
        return
      }

      if (!isLoanFormActive(chatId)) startLoanForm(chatId)

      const step = getCurrentLoanStep(chatId)
      if (!step) {
        const st = LOAN_FORMS.get(chatId)
        await sock.sendMessage(chatId, { text: formatLoanSummary(st?.data || {}) })
        return
      }

      await sock.sendMessage(chatId, {
        text:
`📝 *Form Peminjaman* (${LOAN_FORMS.get(chatId).step + 1}/${LOAN_STEPS.length})
Silakan isi: *${step.label}*

Ketik *pinjam cancel* untuk batal.`
      })
      return
    }

    // Kalau form peminjaman aktif, pesan user dianggap jawaban step
    if (isLoanFormActive(chatId)) {
      const st = LOAN_FORMS.get(chatId)
      const step = LOAN_STEPS[st.step]

      const p = parsePlainCommand(text)
      const maybeCmd = p?.cmd || ""
      const knownCommands = new Set(["info", "menu", "help", "ping", "quote", "sticker", "dl", "mp3", "pinjam"])
      if (knownCommands.has(maybeCmd) && maybeCmd !== "pinjam") {
        await sock.sendMessage(chatId, { text: "⚠️ Kamu sedang mengisi form. Ketik jawabannya dulu, atau *pinjam cancel*." })
        return
      }

      const answer = text.trim()
      if (!answer) {
        await sock.sendMessage(chatId, { text: "⚠️ Jawaban kosong. Coba isi lagi ya." })
        return
      }

      st.data[step.key] = answer
      st.step += 1
      LOAN_FORMS.set(chatId, st)

      const next = LOAN_STEPS[st.step]
      if (next) {
        await sock.sendMessage(chatId, {
          text:
`✅ Tersimpan: *${step.label}* = ${answer}

Selanjutnya isi: *${next.label}*`
        })
      } else {
        await sock.sendMessage(chatId, { text: formatLoanSummary(st.data) })
      }
      return
    }

    // ===== menu/help =====
    if (isCmd(text, "menu") || isCmd(text, "help")) {
      await sock.sendMessage(chatId, {
        text:
`📌 *Menu Bot*

• info  – info bot
• menu  – daftar perintah
• ping  – cek status bot
• quote – quote random
• sticker – reply foto/gif/video (≤10 detik) atau caption "sticker"
• dl <link>  – download video YouTube
• mp3 <link> – download MP3 dari YouTube
• pinjam – form peminjaman
• pinjam cancel – batal
• pinjam confirm – simpan`
      })
      return
    }

    // ===== info =====
    if (isCmd(text, "info")) {
      const caption =
`🤖 *WA Utility Bot*

✨ *Fitur*
• Kirim pesan via API
• Sticker dari foto / gif / video
• Download video YouTube
• Download MP3 dari YouTube
• Quote & Ping
• Form peminjaman (prompt)

📌 *Perintah*
• info – info bot
• menu – daftar perintah
• ping – cek status bot
• quote – quote random
• sticker – reply foto/gif/video (≤10 detik)
• dl <link> – download video YouTube
• mp3 <link> – download MP3 dari YouTube
• pinjam – isi form peminjaman (prompt)
• pinjam cancel – batal
• pinjam confirm – simpan

🚀 *Status*
• Bot: Online
• API Port: ${PORT}`

      try {
        if (fs.existsSync(INFO_GIF_PATH)) {
          const vid = fs.readFileSync(INFO_GIF_PATH)
          await sock.sendMessage(chatId, { video: vid, gifPlayback: true, caption })
        } else if (fs.existsSync(INFO_IMG_PATH)) {
          const img = fs.readFileSync(INFO_IMG_PATH)
          await sock.sendMessage(chatId, { image: img, caption })
        } else {
          await sock.sendMessage(chatId, { text: caption })
        }
      } catch {
        await sock.sendMessage(chatId, { text: caption })
      }
      return
    }

    // ===== ping =====
    if (isCmd(text, "ping")) {
      const uptime = formatUptime(Date.now() - BOT_START_TIME)
      const usedMem = process.memoryUsage().rss
      const totalMem = os.totalmem()
      const freeMem = os.freemem()

      await sock.sendMessage(chatId, {
        text:
`🏓 *PONG*

⏱️ Uptime: ${uptime}
🧠 RAM Bot: ${formatBytes(usedMem)}
💾 RAM Server: ${formatBytes(totalMem - freeMem)} / ${formatBytes(totalMem)}
🖥️ CPU: ${os.cpus().length} core(s)
🚀 Status: Online`
      })
      return
    }

    // ===== quote =====
    if (isCmd(text, "quote")) {
      await sock.sendMessage(chatId, { text: `💬 ${randomQuote()}` })
      return
    }

    // ===== sticker =====
    if (isCmd(text, "sticker")) {
      try {
        const quoted = getQuotedMessageContainer(msg)

        const mediaContainer =
          (msg.imageMessage || msg.videoMessage) ? msg :
          (quoted?.imageMessage || quoted?.videoMessage) ? quoted :
          null

        if (!mediaContainer) {
          await sock.sendMessage(chatId, {
            text: "Reply *foto/video/gif pendek* lalu ketik *sticker*, atau kirim media dengan caption *sticker*."
          })
          return
        }

        const tmpDir = "./tmp"
        ensureDir(tmpDir)

        const baseName = `st_${Date.now()}`
        const inputPath = path.join(tmpDir, baseName + (mediaContainer.videoMessage ? ".mp4" : ".jpg"))
        const outputPath = path.join(tmpDir, baseName + ".webp")

        const { isVideo } = await downloadMediaToFile(mediaContainer, inputPath)
        await toWebpSticker(inputPath, outputPath, isVideo)

        const stickerBuffer = fs.readFileSync(outputPath)
        await sock.sendMessage(chatId, { sticker: stickerBuffer })

        safeUnlink(inputPath)
        safeUnlink(outputPath)
      } catch (e) {
        console.error("Sticker error:", e)
        await sock.sendMessage(chatId, { text: "❌ Gagal bikin sticker. Coba pakai foto / video pendek (≤10 detik)." })
      }
      return
    }

    // ===== dl <url> (YouTube ONLY) =====
    if (isCmd(text, "dl")) {
      const url = cmdArg(text, 0)

      if (!url || !/^https?:\/\//i.test(url)) {
        await sock.sendMessage(chatId, {
          text:
`Format: *dl <link youtube>*
Contoh:
• dl https://youtu.be/xxxx
• dl https://www.youtube.com/watch?v=xxxx`
        })
        return
      }

      if (!isAllowedHost(url)) {
        await sock.sendMessage(chatId, { text: "❌ Link tidak didukung. Gunakan *YouTube saja*." })
        return
      }

      await handleDownloadVideo(chatId, url)
      return
    }

    // ===== mp3 <url> (YouTube ONLY) =====
    if (isCmd(text, "mp3")) {
      const url = cmdArg(text, 0)

      if (!url || !/^https?:\/\//i.test(url)) {
        await sock.sendMessage(chatId, {
          text:
`Format: *mp3 <link youtube>*
Contoh:
• mp3 https://youtu.be/xxxx`
        })
        return
      }

      if (!isAllowedHost(url)) {
        await sock.sendMessage(chatId, { text: "❌ MP3 hanya tersedia untuk *YouTube*." })
        return
      }

      await handleDownloadMp3(chatId, url)
      return
    }
  })

  // ===== handlers =====
  async function handleDownloadVideo(chatId, url) {
    const tmpDir = "./tmp"
    ensureDir(tmpDir)

    try {
      await sock.sendMessage(chatId, { text: "⏳ Downloading YouTube video..." })

      const baseName = `dl_${Date.now()}`
      const outTemplate = path.join(tmpDir, baseName + ".%(ext)s")

      await runYtDlp(url, outTemplate)

      const downloaded = pickDownloadedFile(tmpDir, baseName)
      if (!downloaded) {
        await sock.sendMessage(chatId, { text: "❌ Gagal: file tidak ditemukan setelah download." })
        return
      }

      const mp4Path = await ensureMp4(downloaded)

      const sizeMB = fs.statSync(mp4Path).size / (1024 * 1024)
      if (sizeMB > 90) {
        await sock.sendMessage(chatId, {
          text: `⚠️ File terlalu besar (${sizeMB.toFixed(1)} MB).\nTips: pilih video yang lebih pendek.`
        })
        safeUnlink(downloaded)
        if (mp4Path !== downloaded) safeUnlink(mp4Path)
        return
      }

      const buffer = fs.readFileSync(mp4Path)
      await sock.sendMessage(chatId, {
        video: buffer,
        caption: `✅ Done (${sizeMB.toFixed(1)} MB)`
      })

      safeUnlink(downloaded)
      if (mp4Path !== downloaded) safeUnlink(mp4Path)
    } catch (e) {
      console.error("DL video error:", e)
      await sock.sendMessage(chatId, {
        text: "❌ Gagal download YouTube video.\nKemungkinan: yt-dlp error atau video dibatasi."
      })
    }
  }

  async function handleDownloadMp3(chatId, url) {
    const tmpDir = "./tmp"
    ensureDir(tmpDir)

    try {
      await sock.sendMessage(chatId, { text: "⏳ Downloading YouTube MP3..." })

      const baseName = `mp3_${Date.now()}`
      const outTemplate = path.join(tmpDir, baseName + ".%(ext)s")

      await runYtDlpMp3(url, outTemplate)

      const mp3Path = pickMp3File(tmpDir, baseName)
      if (!mp3Path) {
        await sock.sendMessage(chatId, { text: "❌ Gagal: file MP3 tidak ditemukan setelah proses." })
        return
      }

      const sizeMB = fs.statSync(mp3Path).size / (1024 * 1024)
      if (sizeMB > 90) {
        await sock.sendMessage(chatId, { text: `⚠️ MP3 terlalu besar (${sizeMB.toFixed(1)} MB).` })
        safeUnlink(mp3Path)
        return
      }

      const buffer = fs.readFileSync(mp3Path)

      await sock.sendMessage(chatId, {
        document: buffer,
        mimetype: "audio/mpeg",
        fileName: `${baseName}.mp3`,
        caption: `✅ MP3 ready (${sizeMB.toFixed(1)} MB)`
      })

      safeUnlink(mp3Path)
    } catch (e) {
      console.error("MP3 error:", e)
      await sock.sendMessage(chatId, {
        text: "❌ Gagal download MP3 YouTube.\nKemungkinan: yt-dlp error atau video dibatasi."
      })
    }
  }
}

startBot()
