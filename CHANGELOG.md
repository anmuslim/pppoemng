# Changelog

## Belum dirilis — Terminal Telnet OLT

### Fitur baru
- **Tab "Terminal Telnet"** di menu Aktivasi OLT: terminal CLI interaktif penuh, input langsung dari keyboard seperti telnet/PuTTY (Enter, Tab, panah, Ctrl+C/Ctrl+Z, tempel). Negosiasi Telnet lengkap (remote echo, SGA, ukuran jendela NAWS, TTYPE), ukuran terminal mengikuti layar; SSH juga tersedia.
- **Log sesi Terminal Telnet** (tab Terminal Telnet → *Log Sesi*): setiap koneksi ke OLT tercatat (pengguna, IP, OLT, protokol/port, mulai, selesai, durasi, alasan selesai, berhasil/gagal) beserta **seluruh isi layar terminal** selama sesi. Klik baris untuk memutar ulang isi layar (warna tetap), salin, atau unduh `.txt`; sesi yang masih berjalan bisa dilihat langsung. Superadmin & pengguna *Pengaturan OLT* melihat semua sesi, pengguna lain hanya sesinya sendiri. Tabel baru `olt_terminal_sessions` & `olt_terminal_chunks` (dibuat otomatis). Pengaturan: `OLT_TERMINAL_LOG_DAYS` (bawaan 90 hari), `OLT_TERMINAL_LOG_MAX_KB` (bawaan 5120 KB per sesi). Ketikan password tidak terekam (OLT tidak menampilkannya), dan kredensial dari tombol *Login OLT* tidak pernah direkam.
- **Live Terminal di Generator ikut direkam** ke Log Sesi yang sama (kolom *Sumber*: Terminal Telnet / Generator, bisa difilter), termasuk baris `>> perintah` dari Kirim Script & shortcut. Bilah terminal Generator menampilkan tanda **● Direkam**. Kolom baru `olt_terminal_sessions.source` ditambahkan otomatis pada tabel lama.
- Membuka tab ini **wajib memasukkan ulang login aplikasi** (akun yang sedang login). Server memberi tiket (`POST /api/olt/terminal/unlock`) yang diwajibkan WebSocket mode `interactive`; salah password ikut dibatasi seperti login.

### Perubahan
- **Halaman Aktivasi OLT tidak direset** saat pengguna pindah menu lalu kembali: input form generator, tab aktif, isi layar terminal, dan sesi Telnet/SSH yang aktif tetap utuh (juga saat pindah sub-tab OLT).
- **Sesi terminal OLT diputus otomatis setelah 3 menit tanpa aksi pengguna** (sebelumnya 5 menit di browser / 15 menit di server). Keluaran OLT tidak dihitung sebagai aktivitas. Tab Terminal Telnet sekaligus terkunci kembali dan menampilkan hitung mundur idle.

## 1.3.0 — Hanya MySQL

### Perubahan
- **Penyimpanan hanya MySQL/MariaDB.** Mode file JSON (`DB_TYPE=json`, `DB_FALLBACK_JSON`, `DATA_DIR`) dihapus; server tidak lagi diam-diam memakai `data/db.json` / `data/olt.json`. DB_HOST/DB_USER/DB_NAME wajib diisi.
- Data Aktivasi OLT dibaca ulang dari tabel `olt_data` setiap kali menu dibuka / terminal tersambung: perubahan lewat phpMyAdmin langsung tampil tanpa restart. Password OLT teks asli dienkripsi otomatis; isi tabel yang rusak ditampilkan sebagai pesan jelas dan bisa diperbaiki dengan menyimpan dari aplikasi.
- Tabel `olt_data` ikut dibuat oleh `npm run db:init`.
- Dukungan MySQL 8 `caching_sha2_password` tanpa TLS: `DB_ALLOW_PUBLIC_KEY_RETRIEVAL` (otomatis aktif untuk DB_HOST localhost/127.0.0.1) dan `DB_SSL=true` untuk koneksi TLS.

### Fitur baru
- **Aplikasi tetap jalan walau database putus.** Server selalu membuka port web; MySQL disambungkan di latar belakang dengan percobaan ulang terus-menerus (jeda naik s/d 60 dtk). Selama belum tersambung, API menjawab 503 `DB_UNAVAILABLE` dan halaman menampilkan banner beserta penyebabnya. Bila putus di tengah jalan, data terakhir tetap tampil, perubahan ditolak dengan pesan jelas (503), dan banner hilang sendiri saat koneksi pulih. `/api/health` kini selalu 200 dengan status `ok` / `degraded` / `waiting_database`.
- Menu **Status Database** (superadmin): koneksi, waktu respons, versi & uptime server, pool koneksi, jumlah baris & ukuran tiap tabel, penulisan gagal. Endpoint `GET /api/system/database`.
- `npm run db:migrate-json` memindahkan data lama dari `data/db.json` & `data/olt.json` ke MySQL (aman dijalankan ulang).

### Tes
- Tes integrasi kini memakai database MySQL uji (`TEST_MYSQL=1`, `TEST_DB_*`).

## 1.2.0 — Modul Aktivasi OLT (gabungan aplikasi web-app-aktivasi)

### Fitur baru
- Menu **Aktivasi OLT**: generator script GPON (slot/port/ONU/SN/ODP/PPPoE/profile/lock eth), terminal **Telnet/SSH** langsung ke OLT (xterm), shortcut perintah CLI per kategori, auto-login, ping/cek port OLT.
- Sub-menu pengaturan: **Node OLT, Area & VLAN, Template Script, Shortcut Terminal, Profile/Speed**.
- Hak akses baru di Manajemen User: `olt` (Aktivasi OLT: generator & terminal) dan `olt_settings` (Pengaturan OLT).
- Data OLT ikut mode penyimpanan utama: tabel MySQL `olt_data` atau file `data/olt.json`.
- `npm run olt:import -- /path/database.json` untuk memindahkan data dari aplikasi aktivasi lama.

### Perbedaan dibanding aplikasi aktivasi lama
- Login, user & role aplikasi lama **tidak dipakai lagi**: memakai login & hak akses PPPoE Manager (diperiksa di server).
- Terminal WebSocket (`/ws/olt-terminal`) **wajib token login** dan hanya bisa membuka koneksi ke OLT yang terdaftar (sebelumnya siapa pun bisa memakai server sebagai proxy Telnet/SSH ke IP mana pun, tanpa login).
- Password CLI OLT disimpan **terenkripsi** (AES-256-GCM, `ENCRYPTION_KEY`) dan hanya dikirim ke browser pengguna yang punya akses Pengaturan OLT; auto-login diisi oleh server.
- Data bawaan di source code tidak lagi berisi password OLT.
- xterm.js dibundel dari npm (tidak bergantung CDN).
- Perubahan pengaturan OLT dan pembukaan terminal tercatat di Riwayat Aktivitas (audit log).

## 1.1.0 — Perbaikan stabilitas, keamanan, dan responsivitas

### Bug kritis yang diperbaiki
- **Sesi tidak bertahan saat halaman dimuat ulang**: `/api/auth/me` dan `/api/auth/change-password` tidak pernah menjalankan autentikasi (selalu 401) sehingga setiap refresh mengeluarkan pengguna dan ganti password tidak mungkin dilakukan.
- **Reset demo menghapus router produksi**: `POST /api/demo/reset-demo` (dan `/api/audit-logs/reset-demo`) dapat dipanggil user mana pun dan menimpa seluruh daftar router. Kini hanya Superadmin dan hanya menyentuh router bertanda demo.
- **Aksi pada router yang salah**: pada mode "Semua Router", mengubah/menghapus item yang tak ditemukan jatuh ke router *pertama*. Kini 404 (tidak ada) atau 409 (nama ada di beberapa router; wajib pilih router).
- **Balasan `!empty` RouterOS v7.18+** menyebabkan error/hang pada hasil kosong. Klien RouterOS API ditulis ulang (pustaka `node-routeros` sudah discontinued).
- **REST over HTTPS gagal** pada sertifikat self-signed bawaan RouterOS (kini memakai `node:https` dengan opsi verifikasi).
- **Kegagalan `/ppp/active` tampil sebagai "0 user online"** (error ditelan). Kini error diteruskan.
- **Deadlock/ketidakkonsistenan penyimpanan**: tulis MySQL "tembak-lupakan" tanpa urutan; kegagalan tidak terlihat. Kini antrean berurutan, retry, dan mutasi penting menunggu hasil.
- Server `listen` sebelum data selesai dimuat; MySQL gagal → **diam-diam pindah ke JSON** sehingga data bercabang. Kini storage siap dulu; MySQL mati → retry lalu berhenti jelas.
- `connectTimeout` MySQL 800 ms (terlalu pendek) → 10 dtk.
- Grafik dashboard memakai **riwayat sintetis** (`sin()`); kini hanya data nyata.
- `schema.sql` menanam admin `admin123`; halaman login menampilkan & mengisi otomatis kredensial itu. Dihapus.

### Keamanan
- Hak akses ditegakkan **di server** (sebelumnya hanya menyembunyikan menu). Peran/status dibaca ulang tiap request; suspend/hapus user langsung berlaku.
- Kelola router & user: khusus Superadmin. Tidak bisa menghapus/menurunkan superadmin aktif terakhir.
- `JWT_SECRET`/`ENCRYPTION_KEY` wajib di production (kunci bawaan publik ditolak).
- Password: scrypt + salt (hash SHA-256 lama di-upgrade otomatis saat login). Enkripsi router: AES-256-GCM (data CBC lama dimigrasi otomatis).
- Pembatas login (per IP & per user), header keamanan, validasi input (tipe, panjang, port, mode, host), whitelist kolom SQL, token dicabut saat password berubah, tanpa bocor stack trace.
- Bootstrap admin: `ADMIN_PASSWORD` atau password acak satu kali di log; tidak ada akun bawaan.

### Stabilitas & performa
- Pool koneksi router yang dipakai ulang (sebelumnya 1 koneksi baru per perintah), cache hasil baca + penggabungan request identik, *circuit breaker*, batas paralelisme, timeout yang dibersihkan.
- Dashboard memakai `count`/`proplist` ringan, bukan mengunduh seluruh secret berkali-kali.
- Penyimpanan JSON atomik + cadangan otomatis + pemulihan dari file rusak; tulis di-debounce (sebelumnya menulis ulang seluruh file di setiap polling).
- Retensi audit log otomatis; cache terbatas; tracker trafik dibatasi (sebelumnya Map tumbuh tanpa batas).
- Graceful shutdown (SIGTERM/SIGINT menyimpan data), health check `/api/health`, logger terstruktur, konfigurasi PM2 (batas memori, backoff, kill_timeout).
- Frontend: polling berhenti saat tab tersembunyi, tanpa tumpang tindih & tanpa spinner tiap siklus, respons usang dibuang, timeout & dedupe request, error boundary, code-splitting (bundel utama 516 → 287 kB), font non-blocking, tinggi layar `dvh` untuk HP.
- UI baru: Ganti Password, banner peringatan password bawaan.

### Dependensi
- Dihapus: `node-routeros` (discontinued), `@google/genai`, `motion` (tidak dipakai). Ditambah: `compression`.

### Pengujian
- 42 tes otomatis (`npm test`): protokol RouterOS (termasuk `!empty`, login lama, timeout, koneksi basi), REST, kripto, upgrade dari `db.json` lama, API end-to-end + RBAC, dan jalur MySQL (`npm run test:mysql`).

### Perubahan perilaku (perlu diketahui)
- Pengguna login ulang sekali setelah upgrade. Password minimal 8 karakter (sebelumnya 6).
- Mode demo tidak aktif otomatis (`ENABLE_DEMO=true`).
- `data/` kini di `.gitignore`. Lihat README → "Upgrade dari Versi Lama".
