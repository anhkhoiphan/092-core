-- Migration 013: Disable RLS for spaces and space_members
-- Created: 2026-05-05
-- Reason: RLS policies causing infinite recursion with service role key

-- Disable RLS for spaces (backend uses Service Role Key, auth handled at API layer)
ALTER TABLE spaces DISABLE ROW LEVEL SECURITY;

-- Disable RLS for space_members
ALTER TABLE space_members DISABLE ROW LEVEL SECURITY;

-- Optional: Also disable for other tables that backend manages directly
-- ALTER TABLE rooms DISABLE ROW LEVEL SECURITY;
-- ALTER TABLE room_members DISABLE ROW LEVEL SECURITY;
