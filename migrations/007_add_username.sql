-- ============================================
-- Migration: Add username field to profiles
-- Date: 2026-04-23
-- ============================================

-- 1. Thêm cột username (nullable trước)
ALTER TABLE profiles ADD COLUMN username VARCHAR(30) UNIQUE;

-- 2. Tạo index cho tìm kiếm
CREATE INDEX idx_profiles_username ON profiles(username);
CREATE INDEX idx_profiles_username_trgm ON profiles USING gin (username gin_trgm_ops);

-- 3. Backfill: tạo username từ email cho user hiện tại
-- Lấy phần trước @ của email, lowercase, thay ký tự đặc biệt bằng _
UPDATE profiles
SET username = LEFT(
  LOWER(REGEXP_REPLACE(SPLIT_PART(email, '@', 1), '[^a-zA-Z0-9]', '_', 'g')),
  30
)
WHERE username IS NULL;

-- 4. Xử lý trùng username (thêm số vào sau)
-- Tạo temporary table để đánh số cho duplicate
WITH ranked AS (
  SELECT
    id,
    username,
    ROW_NUMBER() OVER (PARTITION BY username ORDER BY created_at) as rn
  FROM profiles
  WHERE username IN (
    SELECT username FROM profiles GROUP BY username HAVING COUNT(*) > 1
  )
)
UPDATE profiles
SET username = ranked.username || '_' || (ranked.rn - 1)
FROM ranked
WHERE profiles.id = ranked.id AND ranked.rn > 1;

-- 5. Sau backfill, đặt NOT NULL
ALTER TABLE profiles ALTER COLUMN username SET NOT NULL;
