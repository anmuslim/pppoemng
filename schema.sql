-- ========================================================
-- GAMAN NOC Database Schema for MySQL 8.x / MariaDB 10.x
-- Karakter Enkoding: UTF-8 Unicode (utf8mb4)
-- ========================================================

CREATE DATABASE IF NOT EXISTS `pppoe_manager` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE `pppoe_manager`;

-- 1. Tabel Router MikroTik
CREATE TABLE IF NOT EXISTS `routers` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `name` VARCHAR(128) NOT NULL UNIQUE,
  `host` VARCHAR(128) NOT NULL,
  `port` INT NOT NULL DEFAULT 8728,
  `username` VARCHAR(128) NOT NULL,
  `encryptedPassword` TEXT NULL,
  `mode` VARCHAR(32) NOT NULL DEFAULT 'API',
  `notes` TEXT NULL,
  `isDemo` TINYINT(1) NOT NULL DEFAULT 0,
  `status` VARCHAR(32) NOT NULL DEFAULT 'online',
  `lastSeen` VARCHAR(64) NULL,
  `lastError` TEXT NULL,
  `identity` VARCHAR(128) NULL,
  `version` VARCHAR(128) NULL,
  `uptime` VARCHAR(128) NULL,
  `cpuLoad` INT NOT NULL DEFAULT 0,
  `freeMemory` INT NOT NULL DEFAULT 0,
  `totalMemory` INT NOT NULL DEFAULT 0,
  `boardName` VARCHAR(128) NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Tabel Pengguna Sistem (Admin, Operator, Teknisi)
CREATE TABLE IF NOT EXISTS `users` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `username` VARCHAR(64) NOT NULL UNIQUE,
  `name` VARCHAR(128) NOT NULL,
  `role` VARCHAR(32) NOT NULL DEFAULT 'operator',
  `passwordHash` VARCHAR(128) NOT NULL,
  `allowedMenus` TEXT NOT NULL,
  `status` VARCHAR(32) NOT NULL DEFAULT 'active',
  `createdAt` VARCHAR(64) NOT NULL,
  `lastLogin` VARCHAR(64) NULL,
  `oltAccess` TEXT NULL,
  `ssoId` VARCHAR(64) NULL UNIQUE,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Tabel Catatan Audit (Audit Trail Log)
CREATE TABLE IF NOT EXISTS `audit_logs` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `timestamp` VARCHAR(64) NOT NULL,
  `username` VARCHAR(64) NOT NULL,
  `routerId` VARCHAR(64) NOT NULL,
  `routerName` VARCHAR(128) NOT NULL,
  `action` VARCHAR(32) NOT NULL,
  `targetType` VARCHAR(32) NOT NULL,
  `targetName` VARCHAR(128) NOT NULL,
  `details` TEXT NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_audit_timestamp` (`timestamp`),
  INDEX `idx_audit_routerId` (`routerId`),
  INDEX `idx_audit_username` (`username`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Tabel Aktivitas Sesi PPPoE (Connect / Disconnect)
CREATE TABLE IF NOT EXISTS `recent_events` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `timestamp` VARCHAR(64) NOT NULL,
  `type` VARCHAR(32) NOT NULL,
  `username` VARCHAR(64) NOT NULL,
  `routerName` VARCHAR(128) NOT NULL,
  `ipAddress` VARCHAR(64) NOT NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_events_timestamp` (`timestamp`),
  INDEX `idx_events_username` (`username`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Tabel Data Demo (Opsional untuk Simulator Mode Demo)
CREATE TABLE IF NOT EXISTS `demo_data` (
  `routerId` VARCHAR(64) NOT NULL PRIMARY KEY,
  `dataJson` LONGTEXT NOT NULL,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- CATATAN KEAMANAN:
-- Tidak ada lagi akun admin bawaan di skema ini. Saat aplikasi pertama kali dijalankan
-- dan tabel `users` masih kosong, akun superadmin dibuat otomatis:
--   * password dari ADMIN_PASSWORD di .env, atau
--   * password acak yang dicetak SEKALI di log (pm2 logs pppoe-manager).

-- Modul Aktivasi OLT: 4 baris (oltConfigs, templates, terminalShortcuts, speedProfiles), isi v berupa JSON.
-- Password OLT di dalam oltConfigs terenkripsi (awalan v2:). Bila diisi teks asli lewat phpMyAdmin,
-- aplikasi mengenkripsinya otomatis saat data dibaca.
CREATE TABLE IF NOT EXISTS `olt_data` (
  `k` VARCHAR(64) NOT NULL PRIMARY KEY,
  `v` LONGTEXT NOT NULL,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Log sesi Terminal Telnet OLT (menu Aktivasi OLT > Terminal Telnet): siapa login ke OLT mana, kapan,
-- dan seluruh isi layar terminal selama sesi (disimpan per potongan di olt_terminal_chunks, urut seq).
CREATE TABLE IF NOT EXISTS `olt_terminal_sessions` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `user_id` VARCHAR(64) NOT NULL,
  `username` VARCHAR(64) NOT NULL,
  `olt_id` VARCHAR(128) NOT NULL,
  `olt_host` VARCHAR(128) NOT NULL,
  `port` INT NOT NULL,
  `protocol` VARCHAR(16) NOT NULL,
  `source` VARCHAR(16) NOT NULL DEFAULT 'terminal', -- 'terminal' (tab Terminal Telnet) / 'generator' (Live Terminal)
  `client_ip` VARCHAR(64) NULL,
  `started_at` VARCHAR(64) NOT NULL,
  `connected` TINYINT(1) NOT NULL DEFAULT 0,
  `ended_at` VARCHAR(64) NULL,
  `end_reason` VARCHAR(255) NULL,
  `bytes` INT NOT NULL DEFAULT 0,
  `truncated` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_oltterm_started` (`started_at`),
  INDEX `idx_oltterm_user` (`user_id`),
  INDEX `idx_oltterm_olt` (`olt_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `olt_terminal_chunks` (
  `session_id` VARCHAR(64) NOT NULL,
  `seq` INT NOT NULL,
  `data` MEDIUMTEXT NOT NULL,
  PRIMARY KEY (`session_id`, `seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Monitoring OLT (SNMP): perangkat OLT ZTE / C-Data / VSOL yang dipantau lewat SNMP.
-- vendor: 'zte' (C3xx) | 'zte6' (C6xx) | 'cdata' | 'vsol'. community terenkripsi (awalan v2:); teks asli lewat phpMyAdmin tetap diterima.
CREATE TABLE IF NOT EXISTS `olt_monitor_devices` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `name` VARCHAR(128) NOT NULL,
  `vendor` VARCHAR(16) NOT NULL,
  `host` VARCHAR(255) NOT NULL,
  `snmp_port` INT NOT NULL DEFAULT 161,
  `snmp_version` VARCHAR(8) NOT NULL DEFAULT '2c',
  `community` TEXT NOT NULL,
  `write_community` TEXT NULL,
  `notes` VARCHAR(255) NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Monitoring OLT: status terakhir per ONU (ONU baru / hilang, terakhir online).
CREATE TABLE IF NOT EXISTS `olt_onu_state` (
  `device_id` VARCHAR(64) NOT NULL,
  `onu_key` VARCHAR(96) NOT NULL,
  `pon` VARCHAR(48) NOT NULL DEFAULT '',
  `onu_id` INT NOT NULL DEFAULT 0,
  `name` VARCHAR(128) NOT NULL DEFAULT '',
  `serial` VARCHAR(64) NOT NULL DEFAULT '',
  `status` VARCHAR(16) NOT NULL DEFAULT 'unknown',
  `rx` DECIMAL(6,2) NULL,
  `first_seen` DATETIME NOT NULL,
  `last_seen` DATETIME NOT NULL,
  `last_online` DATETIME NULL,
  `last_offline` DATETIME NULL,
  -- awal sesi online (uptime ONU); NULL = online sejak sebelum dipantau / sedang offline
  `online_since` DATETIME NULL,
  PRIMARY KEY (`device_id`, `onu_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Monitoring OLT: riwayat redaman format ringkas (nilai dBm×100; disimpan hanya bila berubah,
-- tiap heartbeat, atau saat ONU offline = baris dengan semua nilai NULL).
CREATE TABLE IF NOT EXISTS `olt_onu_rx_ref` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `device_id` VARCHAR(64) NOT NULL,
  `onu_key` VARCHAR(96) NOT NULL,
  UNIQUE KEY `uq_onu` (`device_id`, `onu_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `olt_onu_rx_samples` (
  `ref` INT UNSIGNED NOT NULL,
  `ts` DATETIME NOT NULL,
  `rx` SMALLINT NULL,
  `tx` SMALLINT NULL,
  `olt_rx` SMALLINT NULL,
  PRIMARY KEY (`ref`, `ts`),
  KEY `idx_ts` (`ts`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Monitoring OLT: hasil polling terakhir per OLT (JSON).
CREATE TABLE IF NOT EXISTS `olt_monitor_snapshots` (
  `device_id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `sig` VARCHAR(64) NOT NULL,
  `polled_at` DATETIME NOT NULL,
  `data` MEDIUMTEXT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Monitoring OLT: riwayat perubahan status ONU.
CREATE TABLE IF NOT EXISTS `olt_onu_events` (
  `id` BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `device_id` VARCHAR(64) NOT NULL,
  `onu_key` VARCHAR(96) NOT NULL,
  `ts` DATETIME NOT NULL,
  `from_status` VARCHAR(16) NOT NULL,
  `to_status` VARCHAR(16) NOT NULL,
  `detail` VARCHAR(255) NULL,
  KEY `idx_onu_ts` (`device_id`, `onu_key`, `ts`),
  KEY `idx_dev_ts` (`device_id`, `ts`),
  KEY `idx_ts` (`ts`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Sesi Whusnet yang sudah logout: token SSO-nya ditolak walau belum kedaluwarsa (expiresAt = epoch ms)
CREATE TABLE IF NOT EXISTS `sso_revoked_sessions` (
  `sid` VARCHAR(64) NOT NULL PRIMARY KEY,
  `expiresAt` BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
