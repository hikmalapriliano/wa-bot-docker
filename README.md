# WA Bot API (Docker) - Baileys

Bot WhatsApp + REST API sederhana, dilengkapi:
- Kirim pesan via API
- Buat sticker dari foto/gif/video (≤10 detik)
- Download video dari link (YouTube/TikTok/Instagram*) via `/dl`

> *Catatan penting:* fitur download sebaiknya dipakai hanya untuk konten yang kamu punya izin untuk mengunduh.  
> Instagram sering butuh cookies (lihat bagian **Instagram & cookies**).

## Jalankan
```bash
docker compose up -d --build
docker logs -f wa-bot-api
```

Scan QR yang muncul di log dengan WhatsApp (Linked devices).

## Test API
Health:
```bash
curl http://<IP_SERVER>:3005/health
```

Kirim pesan:
```bash
curl -X POST http://<IP_SERVER>:3005/send \
  -H "Content-Type: application/json" \
  -d '{"number":"6281234567890","message":"Halo dari Docker 🚀"}'
```

## Perintah di WhatsApp
- `/info` → info bot
- `/sticker` → reply foto/video/gif pendek (≤10 detik) lalu ketik `/sticker`
- `/dl <link>` → download video dari link (YouTube/TikTok/IG*)

Contoh:
```
/dl https://youtu.be/xxxx
```

## Instagram & cookies (opsional, tapi sering diperlukan)
Jika `/dl` untuk Instagram sering gagal (private/limit/challenge), kamu bisa pakai cookies:

1. Export cookies dari browser (Chrome/Firefox) ke file `cookies.txt`
2. Letakkan `cookies.txt` di folder project (selevel dengan `docker-compose.yml`)
3. Jalankan ulang container:
```bash
docker compose up -d --build
```

Bot akan otomatis memakai `cookies.txt` jika link berasal dari `instagram.com`.

## Catatan
- Folder `auth_info/` akan disimpan di host (volume) supaya login tidak hilang saat container restart.
- Jika kamu logout / auth rusak, stop container dan hapus folder `auth_info/`, lalu jalankan lagi dan scan ulang.


Hikmal Apriliano