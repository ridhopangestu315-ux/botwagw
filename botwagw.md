# Dokumentasi Proyek Botwagw

## Ringkasan

Botwagw adalah bot WhatsApp berbasis Node.js. Bot terhubung ke WhatsApp melalui Baileys dan memakai Groq untuk menjawab perintah `.ai`. Bot juga menyediakan perintah `.reset` untuk menghapus konteks percakapan yang tersimpan sementara.

## Teknologi dan berkas utama

- `index.js`: koneksi WhatsApp, penerimaan pesan, pemrosesan perintah, panggilan Groq, dan penanganan reconnect.
- `package.json`: konfigurasi proyek dan dependensi.
- `.env`: konfigurasi rahasia dan model; berkas ini tidak masuk ke Git.
- `.env.example`: contoh nama variabel konfigurasi.
- `session/`: kredensial dan kunci Signal WhatsApp yang dibuat Baileys.
- `start.bat`: menjalankan bot menggunakan `node index.js`.

Dependensi utama adalah `@whiskeysockets/baileys` untuk WhatsApp, `axios` untuk API Groq, `dotenv` untuk membaca `.env`, `pino` untuk logger Baileys, `qrcode-terminal` untuk QR login, dan `@cacheable/node-cache` untuk cache pesan serta retry.

## Konfigurasi

Buat atau lengkapi `.env` di direktori proyek:

```env
GROQ_API_KEY=isi_api_key_groq
GROQ_MODEL=openai/gpt-oss-120b
```

`dotenv/config` dimuat di awal `index.js`. Saat mulai, bot mencetak `[ENV CHECK]` yang menunjukkan apakah API key tersedia dan model yang dipakai. Nilai API key tidak dicetak.

Jika `GROQ_MODEL` tidak diisi, bot memakai `openai/gpt-oss-120b`. Tanpa `GROQ_API_KEY`, koneksi WhatsApp tetap dapat berjalan, tetapi perintah AI akan gagal dan bot mencoba mengirim pesan kesalahan yang ramah.

## Alur kerja

### 1. Menyalakan bot dan menghubungkan WhatsApp

Saat `index.js` dijalankan, fungsi `startBot()` membaca sesi melalui `useMultiFileAuthState()` dari folder `session/`, mengambil versi WhatsApp Web terbaru dengan `fetchLatestBaileysVersion()`, lalu membuat socket Baileys.

Kunci Signal dibungkus dengan `makeCacheableSignalKeyStore()`. Bot mendaftarkan `creds.update` untuk menyimpan perubahan kredensial. Jika akun belum ditautkan, QR ditampilkan di terminal.

Hanya ada satu proses inisialisasi socket pada satu waktu melalui `startPromise`. Saat koneksi putus sementara, bot menjadwalkan satu reconnect dengan exponential backoff. Untuk status logout (`401`), koneksi digantikan (`440`), atau sesi tidak valid, reconnect otomatis dihentikan agar sesi bisa diperiksa atau ditautkan ulang.

Pengaturan koneksi mencakup keep-alive, timeout koneksi, dan `syncFullHistory: false`. Pesan status WhatsApp diabaikan melalui `shouldIgnoreJid`.

### 2. Menerima dan membaca pesan

Listener `messages.upsert` dipasang pada setiap socket baru. Listener menerima tipe `notify` dan `append`, lalu memproses setiap elemen di array `messages`.

Bot mengabaikan pesan tanpa isi, pesan dari `status@broadcast`, dan pesan dengan ID yang diketahui sebagai pesan keluaran bot. Tidak ada filter umum berdasarkan `fromMe`, sehingga perintah dapat dikirim dari HP pemilik maupun kontak, di chat pribadi atau grup.

Sebelum membaca teks, helper `extractText()` membuka pembungkus pesan Baileys secara berulang:

- `ephemeralMessage`
- `viewOnceMessage`
- `viewOnceMessageV2`
- `deviceSentMessage`
- `documentWithCaptionMessage`

Setelah itu, teks diambil dari `conversation`, `extendedTextMessage.text`, `imageMessage.caption`, atau `videoMessage.caption`.

### 3. Menjalankan perintah

Perintah dikenali setelah teks di-trim dan tanpa membedakan huruf besar/kecil.

| Perintah | Perilaku |
| --- | --- |
| `.ai <pertanyaan>` | Mengirim pertanyaan ke Groq dan membalas di chat yang sama. |
| `.ai` | Mengirim petunjuk format penggunaan. |
| `.reset` | Menghapus konteks sementara untuk chat tersebut dan mengirim konfirmasi. |

Pesan biasa tidak dikirim ke Groq dan tidak ditambahkan ke konteks AI. Pemrosesan AI berjalan secara asinkron agar handler pesan dapat segera menerima pesan berikutnya.

### 4. Meminta balasan dari Groq

`handleAiPrompt()` mengambil konteks sementara chat, menambahkan pertanyaan baru, lalu memanggil `tanyaGroq()`. Fungsi tersebut mengirim POST ke endpoint chat completions Groq menggunakan model yang dikonfigurasi dan timeout 20 detik.

Jika Groq memberikan balasan, konteks disimpan dan balasan dikirim sebagai kutipan pesan pemicu. Jika API gagal atau tidak memberikan teks, detail error dicatat dengan label `[GROQ ERROR]` dan bot mencoba mengirim pesan kegagalan singkat.

Konteks disimpan di memori proses, maksimal delapan entri pesan terakhir per chat, dengan masa berlaku 15 menit. Konteks ini tidak ditulis ke disk dan hilang saat proses bot berhenti.

### 5. Cache pesan dan retry Baileys

Pesan masuk dan pesan yang berhasil dikirim disimpan di `messageStore`, cache `NodeCache` dengan TTL 20 menit. `getMessage(key)` mengembalikan isi pesan berdasarkan `key.id` ketika Baileys meminta pesan untuk retry atau dekripsi.

`msgRetryCounterCache` menyimpan counter retry dengan TTL satu jam. ID pesan keluaran juga dicatat pada `sentMessageIds` (maksimal 500 ID) untuk mencegah bot memproses ulang pesan balasannya sendiri.

### 6. Shutdown

Saat menerima `SIGINT` atau `SIGTERM`, bot membatalkan timer reconnect, melepas listener milik socket aktif, menyimpan kredensial terbaru, lalu menutup socket.

## Log terminal

- `[ENV CHECK]`: status ketersediaan API key dan nama model.
- `[AI TRIGGER]`: perintah `.ai` dikenali.
- `[AI REPLY SENT]`: balasan AI berhasil dikirim.
- `[GROQ ERROR]`: Groq gagal atau tidak mengembalikan balasan.
- `[RESET TRIGGER]` dan `[RESET REPLY SENT]`: perintah reset diterima dan konfirmasinya terkirim.
- `[HANDLER ERROR]`: kesalahan saat memproses event atau mengirim respons.
- `[WHATSAPP]`: status koneksi, reconnect, atau shutdown.

## Menjalankan proyek

Pastikan Node.js dan dependensi sudah tersedia, lalu jalankan salah satu cara berikut dari direktori proyek:

```bash
npm start
```

Di Windows, `start.bat` juga dapat dijalankan. Saat pertama kali, pindai QR WhatsApp yang tampil di terminal untuk menautkan perangkat.
