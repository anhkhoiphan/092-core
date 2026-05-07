import { registerAs } from '@nestjs/config';

export default registerAs('agent', () => ({
  apiUrl: process.env.AGENT_API_URL || '',
  apiKey: process.env.AGENT_API_KEY || '',
  botUserId: process.env.AGENT_BOT_USER_ID || '',
  botUsername: process.env.AGENT_BOT_USERNAME || 'studybot',
}));
