# Changelog

## Belum dirilis — Terminal Telnet OLT

### Fitur baru
- **Nama aplikasi menjadi GAMAN NOC** (sebelumnya PPPoE Manager): judul tab browser, header, halaman login, layar memuat, terminal OLT, log server, dan `/api/health` (`app`). Nama proses PM2 `pppoe-manager`, folder instalasi, nama paket, nama database, dan kunci penyimpanan browser tidak berubah, jadi deploy yang sudah berjalan cukup `git pull && npm run build && pm2 restart pppoe-manager`.
- **Refresh yang tampil** (Monitoring OLT → ONU): tombol baru di toolbar tabel ONU yang membaca ulang dari OLT *hanya* ONU yang sedang tampil — sesuai pencarian, filter status/PON, urutan, dan halaman aktif (maks. 100 per halaman) — tanpa polling seluruh OLT. Status, Rx/Tx, suhu, jarak, nama & SN dibaca ulang; baris yang diperbarui disorot sebentar dan hasilnya langsung dipakai auto-refresh berikutnya. Diuji langsung: 10 ONU di ZTE C300 (1649 ONU) 0,3 detik vs polling penuh ±25 detik; 9 ONU di VSOL V1600G/V1600GT ±4 detik. Di server: endpoint `POST /api/olt-monitor/devices/:id/refresh-onus` (hak lihat; maks. 200 ONU; satu refresh per OLT sekaligus) memakai poller vendor yang sama dengan mode *scoped* `SnmpClient` (GET per index ONU, GETBULK 1 langkah untuk tabel ber-sub-index), jadi hasilnya identik dengan polling penuh untuk semua vendor.
- **Kolom tabel ONU bisa dipindah** (Monitoring OLT → ONU): seret judul kolom ke kiri/kanan (garis biru menandai posisi tujuan), atau Alt+←/→ saat judul kolom terfokus. Urutan diingat per browser; tombol *Urutan kolom bawaan* mengembalikannya. Urutan bawaan baru: **Posisi | Nama | Redaman | Status | Serial | Terakhir online | Tipe** (*Rx di OLT* untuk ZTE C6xx/C-Data tepat setelah Redaman; *Aksi* tetap di ujung kanan). Klik judul tetap mengurutkan, tarik tepi kanan judul tetap mengubah lebar. Fitur ada di komponen `DataTable` (`useColumnOrder`) sehingga bisa dipakai tabel lain.
- **Tampilan ringkas HP** (Monitoring OLT → ONU, layar < 640 px): bawaannya hanya **bar ringkas yang menempel di atas** saat daftar digulir — pilihan OLT, pencarian, dropdown PON, tombol *Refresh yang tampil* (ikon + jumlah) — dan daftar ONU. Info & fungsi lain (judul halaman, info OLT/sysName/uptime, Sinkron, Auto refresh, menu OLT, status ZTE, chip status & jumlah, pilihan urutan, peringatan) disembunyikan dan dimunculkan lewat tombol **Detail** (titik kuning bila ada peringatan/galat). Filter status yang aktif tetap terlihat di bar dan bisa dihapus.
- **Daftar ONU ramah HP** (Monitoring OLT → ONU, layar < 640 px): tabel diganti daftar ringkas satu ONU per baris — nama (hingga 2 baris) di kiri, **redaman** berwarna sesuai ambang di kanan (huruf kecil agar muat banyak baris; Rx di OLT tidak ditampilkan, ada di detail ONU), di bawah nama: posisi, status, lencana *baru*, serial. Ketuk baris = detail ONU, ⋯ = menu aksi. Urutan dipilih lewat dropdown + tombol Naik/Turun (sama dengan urutan tabel). Pencarian, filter, halaman, dan *Refresh yang tampil* tetap berlaku. `DataTable`: hook `useIsMobile`, `useSortedRows(...).set`.
- **Lebar kolom tabel ONU mengikuti isi** (Monitoring OLT → ONU dan chip *Hilang*): lebar bawaan tiap kolom dihitung dari teks terpanjang di data OLT (nama/deskripsi, posisi, SN, status + lencana *baru*, dll.; diukur dengan font yang sama dengan tabel), jadi nama ONU tidak terpotong. Nama dibatasi 720 px (sisanya tetap bisa dilihat lewat tooltip). Lebar dihitung dari semua ONU, bukan hanya yang tersaring, agar tidak melompat saat mencari atau berganti halaman. Lebar yang diubah manual tetap diingat; klik ganda tepi judul kolom kembali ke lebar otomatis. `DataTable`: properti `Col.fit` / `Col.maxWidth` dan `fitRows`.
- **Tombol tutup modal tidak lagi tergeser** di layar HP: judul modal yang panjang (mis. nama ONU tanpa spasi) kini dipatah ke baris berikutnya, tombol ✕ tetap di kanan atas dengan area sentuh lebih besar. Berlaku untuk semua modal.
- **Riwayat redaman jauh lebih hemat penyimpanan** (Monitoring OLT): format lama `olt_onu_rx_history` tumbuh ±65 MB/hari untuk ±7.800 ONU (±220 byte per baris, 42 baris per ONU per hari; 90 hari ≈ 6 GB). Sekarang:
  - **Tabel ringkas**: `olt_onu_rx_ref` (nomor kecil per ONU) + `olt_onu_rx_samples` (`ref`, `ts`, Rx/Tx/Rx-OLT sebagai SMALLINT dBm×100, kunci utama `(ref, ts)`) — tanpa UUID OLT & kunci ONU berulang di tiap baris.
  - **Hanya disimpan bila berubah**: sampel baru dicatat bila Rx, Tx atau Rx di OLT berubah ≥ 0,5 dB (`OLT_MONITOR_RX_DELTA_DB`), ONU online lagi, atau sudah 6 jam (`OLT_MONITOR_RX_HEARTBEAT_MIN`). Nilai siklus sebelumnya ikut disimpan saat berubah agar penurunan redaman tampak tajam di grafik, dan ONU offline diberi penanda jeda (grafik terputus, tabel menampilkan *offline / tidak terbaca*). Ujung grafik selalu memakai nilai terbaca terakhir. Siklus tetap tiap `OLT_MONITOR_RX_SAMPLE_MIN` (30 menit).
  - Diuji pada data asli 24 Des (317.905 baris, 7.772 ONU): menjadi 53.196 baris (6×), ditambah baris ±4× lebih kecil → perkiraan ±3 MB/hari.
  - **Migrasi otomatis**: ±10 detik setelah server jalan, isi tabel lama dipadatkan dengan aturan yang sama, dipindah per OLT, lalu tabel lama dihapus (riwayat OLT yang sudah tidak terdaftar ikut dibuang). Aman bila terputus — diulang saat server dijalankan ulang.
- **Menu "Monitoring OLT"** (SNMP v1/v2c, hanya baca) untuk **ZTE C3xx (GPON)**, **ZTE C6xx (C600/C610/C620/C650, GPON — termasuk Rx di sisi OLT, jarak serat, waktu & alasan offline)**, **C-Data (GPON/EPON — CDATA-GPON-MIB 34592, serta NSCRTV GPON/EPON 17409 untuk seri FD; profil dipilih otomatis; format index ONU firmware FD16xx V3 `0x48xxxx` dikenali, plus waktu/alasan offline terakhir dan Rx di sisi OLT)**, dan **VSOL** (V1600G GPON — pohon `37950.1.1.6.1.1` dipetakan dari OLT V1600G0B; V1600D EPON; dideteksi otomatis), memakai OID dari MIB di folder `MIB/`. Menampilkan info sistem (sysName, uptime), ringkasan ONU (total, online, tidak online, LOS, Dying Gasp, Rx lemah < -27 dBm), ringkasan per port PON (rata-rata Rx), dan daftar ONU (nama/deskripsi, SN/MAC, tipe, status, Rx/Tx dBm, jarak, suhu) dengan pencarian, filter, urutan Rx, dan ekspor CSV. Refresh otomatis tiap 60 detik; hasil polling di-cache 20 detik di server. Hak akses baru `olt_monitor` (lihat); tambah/ubah/hapus OLT butuh *Pengaturan OLT*. Community SNMP disimpan terenkripsi dan tidak dikirim ke browser. Tabel baru `olt_monitor_devices` (dibuat otomatis). Tombol **Diagnosa SNMP** menampilkan sysObjectID, tabel ONU mana yang dijawab OLT, dan isi awal pohon MIB tiap vendor (bisa disalin). VSOL: cadangan `onuListTable` + `onuRecievePowerTable` bila `onuAuthInfoTable` kosong. Dependensi baru: `net-snmp`.
- **Monitoring OLT bergaya ZetSet** (tema aplikasi tetap; menu Aktivasi OLT tidak berubah):
  - **Dashboard kartu OLT**: titik status, model, jumlah ONU / offline / LOS / Dying Gasp, waktu sinkron & uptime, tombol **Buka**, **Port**, **Sync**, dan menu ⋮ (Informasi OLT, Kejadian, Diagnosa SNMP, Edit, Hapus). Ringkasan total semua OLT di atas.
  - **Halaman OLT** dengan tab **ONU · Port · Info OLT · Kejadian**. Daftar ONU: chip status (Semua, Online, Offline, LOS, Dying Gasp, Rx lemah, **Baru**, **Hilang**), kolom Posisi, Redaman, Rx di OLT, **Terakhir online**, tombol detail 👁 dan menu ⋯ per ONU.
  - **Detail ONU**: Sinyal optik (Rx/Tx/Rx di OLT/suhu), Koneksi (terakhir online/offline, sebab down, pertama terlihat), Perangkat, **grafik Riwayat redaman** (24 jam/7/30/90 hari, crosshair + tabel) dan **Riwayat status**.
  - **Aksi ONU via SNMP SET**: Reboot, Ubah nama, Nonaktifkan/Aktifkan, Hapus ONU — ZTE C3xx & C6xx, C-Data GPON (NSCRTV; EPON tanpa hapus), VSOL EPON (reboot). Butuh *Community SNMP tulis (read-write)* baru di form OLT (terenkripsi) dan hak *Pengaturan OLT*; setiap aksi dikonfirmasi dan dicatat di Audit Log. VSOL GPON & C-Data profil 34592 belum punya MIB tulis (hanya monitoring).
  - **Port Manager**: port PON (status, ONU online/total, LOS, Dying Gasp, rata-rata Rx — menu ⋮ → *Lihat ONU* untuk memfilter ONU) dan uplink (status, kecepatan), **traffic masuk/keluar** dari counter IF-MIB 64-bit. **Info OLT**: uptime, CPU & memori (HOST-RESOURCES-MIB bila didukung), sysDescr/lokasi/kontak/sysObjectID.
  - **Sub-menu di sidebar**: Monitoring OLT kini punya sub-menu *Daftar OLT · ONU · ONU Belum Teregister · Port · VLAN · Info OLT · Kejadian* (pada sidebar yang diperkecil, arahkan kursor ke ikon menu untuk memunculkan sub-menu melayang; menu lain menampilkan nama & keterangannya). OLT dipilih lewat dropdown di kepala halaman; pilihan & sub-menu terakhir diingat.
  - **ONU Belum Teregister** (autofind / unconfigured): port PON, SN/MAC, tipe, LOID, versi, waktu terdeteksi, tombol salin SN dan pintasan ke *Aktivasi OLT*. Sumber: ZTE C3xx `zxGponUnCfgSnOntInfoTable`, ZTE C6xx `zxAnGponSrvUnConfOnuTable`, C-Data NSCRTV GPON/EPON `onuAutoFindTable` & `gponOnuAutofindInfoTable`, VSOL EPON `onuAutoFindTable`. VSOL GPON (V1600G) belum didukung (tidak ada di MIB). SN yang ternyata sudah terdaftar ditandai *sudah terdaftar*.
  - **Pembacaan SNMP jauh lebih cepat**:
    - Halaman langsung menampilkan data terakhir, lalu server membaca ulang OLT di latar (indikator *memperbarui di latar…*).
    - Data terakhir juga disimpan di tabel baru `olt_monitor_snapshots`, sehingga tetap tampil seketika setelah server restart.
    - Semua kolom tabel ONU dibaca paralel. Sebelumnya ZTE C3xx/C6xx, C-Data 34592 dan VSOL EPON membacanya satu per satu.
    - **Polling ringan**: kolom redaman (paling berat) dibaca ulang paling cepat tiap 5 menit (`OLT_MONITOR_OPTICAL_MIN`); di antaranya hanya status yang dibaca. Tombol *Sinkron* selalu membaca semua.
    - **Perbaikan VSOL**: agen SNMP VSOL V1600G timeout bila beberapa kolom dibaca bersamaan (gejala: semua kolom "SNMP timeout" padahal Diagnosa SNMP terbaca). VSOL kini dibaca berurutan (`OLT_MONITOR_VSOL_PARALLEL`, bawaan 1). Untuk semua vendor: kolom yang timeout saat dibaca paralel langsung diulang berurutan dengan paket kecil, dan OLT tersebut diingat 6 jam agar polling berikutnya langsung berurutan; OLT yang benar-benar tidak menjawab tidak lagi ditunggu timeout per kolom.
    - **Perbaikan Rx ZTE C300 (V2.1)**: ada ONU (status online) yang membuat agen SNMP menjawab *GeneralError* setelah ±12 detik setiap kali baris Rx-nya dibaca, sehingga walk kolom Rx berhenti total dan Rx semua ONU kosong (di Diagnosa tampil sebagai "SNMP timeout"). Rx ZTE C3xx kini dibaca dengan walk yang mencari baris penyebab, melewatinya, lalu melanjutkan; ONU tersebut diingat 30 menit dan disebut di peringatan polling (mis. `gpon-olt_1/2/4:77`). Diuji langsung pada C300 dengan 1649 ONU / 32 PON: Rx terbaca untuk 1533 dari 1536 ONU online, polling redaman ±82 detik di latar (polling ringan ±4 detik). ONU baru dilewati bila OLT menjawab GeneralError atau timeout 2x berturut-turut (timeout diingat 5 menit, GeneralError 30 menit). Bila pembacaan optik sebelumnya tidak menghasilkan Rx sama sekali (mis. snapshot dari versi lama), redaman dicoba lagi setelah 1 menit, tidak menunggu 5 menit. Walk Rx berhenti sebelum batas polling 150 detik sehingga Rx yang sudah terbaca tetap tampil, tidak seluruh polling gagal.
    - **Dukungan VSOL V1600GT**: index ONU di firmware ini `slot.pon.onu` (mis. `0.1.3`), bukan `pon.onu` seperti V1600G — sebelumnya semua baris terbuang sehingga muncul "semua tabel kosong". Agen V1600GT juga menghentikan walk di akhir PON pertama, jadi PON berikutnya kini dibaca per PON (daftar PON dari `ponPortTable`). Diuji langsung: 135 ONU di 2 PON, Rx/Tx/suhu terbaca untuk semua ONU online.
    - **Perbaikan Rx VSOL GPON (V1600G)**: diukur langsung di OLT dengan 310 ONU. Agen membaca kolom optik dari ONU satu per satu (±160 ms/ONU/kolom), sehingga walk Rx/Tx/suhu butuh ±50 detik per kolom dan paket GETBULK melewati batas timeout SNMP — Rx tidak pernah terisi. Sekarang Rx+Tx+suhu dibaca per ONU dalam satu paket GET (4 ONU per paket, hanya ONU online), sekitar 2x lebih cepat dari walk dan tanpa timeout. Paket yang terlalu lama dipecah dan diulang sekali.
    - **Polling pertama lebih cepat**: polling pertama (belum ada data/snapshot) hanya membaca status, SN dan nama, jadi daftar ONU tampil dalam ±25 detik (VSOL 310 ONU). Redaman langsung dibaca di latar dan halaman memperbaruinya otomatis; label *redaman (Rx/Tx) sedang dibaca...* tampil selama proses. Nama ONU VSOL GPON dibaca ulang tiap 30 menit (`OLT_MONITOR_NAMES_MIN`) atau saat *Sinkron*, karena kolom ini lambat (±19 detik); polling ringan VSOL kini ±7–11 detik.
    - Profil MIB C-Data/VSOL yang cocok dan kebutuhan paket SNMP kecil (VSOL) diingat per OLT, jadi tidak ada lagi tebak ulang atau menunggu timeout di setiap polling.
  - **Tabel bisa diurutkan & diubah lebarnya**: klik judul kolom untuk mengurutkan (naik → turun → urutan awal); tarik tepi kanan judul untuk mengubah lebar, klik ganda untuk lebar bawaan. Berlaku di tabel ONU, ONU hilang, ONU belum teregister, Kejadian, port PON dan uplink. Urutan dan lebar kolom diingat per tabel.
  - **Detail & kendali port**: klik baris port (atau menu ⋮) untuk membuka **Detail port**: status admin/operasional, tipe, kecepatan, duplex, MTU, MAC, kapan status terakhir berubah, traffic saat ini (refresh 10 detik), total byte & paket unicast/multicast/broadcast, error/discard/FCS, **modul optik SFP** (daya Tx/Rx, suhu, tegangan, bias, panjang gelombang, vendor & SN — ZTE `ZTE-AN-OPTICAL-MODULE-MIB`), ringkasan ONU (PON), dan VLAN di port tersebut. Port PON bisa **diaktifkan / dinonaktifkan** (VSOL `ponPortAdminStatus`, selain itu IF-MIB `ifAdminStatus`) dengan konfirmasi; butuh *Community SNMP tulis* dan hak *Pengaturan OLT*, tercatat di Audit Log. Port uplink sengaja hanya bisa dilihat, tidak bisa dimatikan, agar akses manajemen OLT tidak terputus.
  - **Sub-menu VLAN** (database VLAN): daftar VLAN (ID, nama, deskripsi) beserta port **tagged** dan **untagged** tempat VLAN itu diteruskan, plus tampilan **per port** (mode, PVID, daftar VLAN tagged/untagged). Ada pencarian, klik port untuk memfilter, dan ekspor CSV. Sumber: ZTE `ZTE-AN-VLAN-MIB` (3902.1082 lalu 3902.1015), VSOL `vlanTable`/`vlanPortModeTable`, C-Data EPON `oltVlanConfigTable` (NSCRTV) & FD `qVlanTable`, cadangan Q-BRIDGE-MIB standar. Hasil di-cache 2 menit.
  - **Hak akses Monitoring OLT per OLT** (Manajemen User → Edit Pengguna → *Akses Monitoring OLT*, muncul bila menu Monitoring OLT dicentang): pilih **Semua OLT** (termasuk yang ditambahkan nanti) atau **OLT tertentu**, masing-masing dengan hak **Lihat** atau **Lihat & aksi**. *Lihat & aksi* = aksi ONU (reboot, ubah nama, nonaktif/aktif, hapus), aktif/nonaktif port PON, dan menghapus catatan ONU hilang; sebelumnya aksi ini hanya untuk pemegang *Pengaturan OLT*. OLT di luar hak pengguna tidak tampil dan API-nya menjawab "tidak ditemukan"; halaman OLT menampilkan label *Hanya lihat*. Superadmin dan pemegang *Pengaturan OLT* tetap punya akses penuh ke semua OLT. User lama tidak berubah (semua OLT, hanya lihat). Kolom baru `users.oltAccess` (dimigrasi otomatis); perubahan hak tercatat di Audit Log.
  - **Polling latar belakang** tiap 5 menit (`OLT_MONITOR_POLL_MIN`) agar riwayat tetap tercatat; sampel redaman tiap 30 menit (`OLT_MONITOR_RX_SAMPLE_MIN`), disimpan 90 hari (`OLT_MONITOR_HISTORY_DAYS`). Tabel baru `olt_onu_state`, `olt_onu_rx_history`, `olt_onu_events` dan kolom `olt_monitor_devices.write_community` (dibuat/dimigrasi otomatis).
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
