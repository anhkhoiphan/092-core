-- Migration: Create bot user for agent/AI assistant
-- This creates a system bot user that will send replies when mentioned (@studybot)

-- Insert bot user into auth.users (using a fixed UUID for consistency)
-- Note: In production, you may want to use Supabase Auth API to create this user properly
-- This SQL is for development/testing purposes

-- First, check if the bot user already exists
DO $$
DECLARE
  bot_uuid UUID := '00000000-0000-0000-0000-000000000001';
  bot_email TEXT := 'studybot@system.local';
  bot_username TEXT := 'studybot';
  bot_display_name TEXT := 'StudyBot';
BEGIN
  -- Check if bot user exists in auth.users
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = bot_uuid) THEN
    -- Insert into auth.users (minimal required fields)
    INSERT INTO auth.users (
      id,
      email,
      encrypted_password,
      email_confirmed_at,
      created_at,
      updated_at,
      raw_app_meta_data,
      raw_user_meta_data
    ) VALUES (
      bot_uuid,
      bot_email,
      crypt('bot-password-change-me', gen_salt('bf')), -- Change this password!
      NOW(),
      NOW(),
      NOW(),
      '{"provider":"email","providers":["email"]}',
      '{"username":"studybot","display_name":"StudyBot"}'
    );
  END IF;

  -- Check if bot profile exists
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = bot_uuid) THEN
    -- Check if profiles table has username column
    IF EXISTS (SELECT 1 FROM information_schema.columns 
               WHERE table_name = 'profiles' AND column_name = 'username') THEN
      INSERT INTO profiles (
        id,
        email,
        username,
        display_name,
        avatar_url,
        bio,
        color,
        status,
        created_at,
        updated_at
      ) VALUES (
        bot_uuid,
        bot_email,
        bot_username,
        bot_display_name,
        'https://api.dicebear.com/7.x/bottts/svg?seed=studybot',
        'AI assistant ready to help! Mention me with @studybot',
        '#6366f1',
        'online',
        NOW(),
        NOW()
      );
    ELSE
      INSERT INTO profiles (
        id,
        email,
        display_name,
        avatar_url,
        bio,
        color,
        status,
        created_at,
        updated_at
      ) VALUES (
        bot_uuid,
        bot_email,
        bot_display_name,
        'https://api.dicebear.com/7.x/bottts/svg?seed=studybot',
        'AI assistant ready to help! Mention me with @studybot',
        '#6366f1',
        'online',
        NOW(),
        NOW()
      );
    END IF;
  END IF;

  -- Update username if column exists and is null/empty
  BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns 
               WHERE table_name = 'profiles' AND column_name = 'username') THEN
      UPDATE profiles 
      SET username = bot_username 
      WHERE id = bot_uuid AND (username IS NULL OR username = '');
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'Username update failed, skipping';
  END;

END $$;

-- Output the bot user ID for reference
SELECT 
  'Bot user created/updated with ID: ' || id as message,
  id as bot_user_id,
  email,
  display_name
FROM profiles 
WHERE id = '00000000-0000-0000-0000-000000000001';
