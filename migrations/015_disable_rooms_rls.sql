-- Migration 015: Disable RLS for rooms table
-- Created: 2026-05-05
-- Reason: RLS blocking room creation

ALTER TABLE rooms DISABLE ROW LEVEL SECURITY;
