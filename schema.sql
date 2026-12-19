-- ========================================================
-- PPPoE Manager Database Schema for MySQL 8.x / MariaDB 10.x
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
