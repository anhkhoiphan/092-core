import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import { AgentChatPayload, AgentChatResponse } from './interfaces';

@Injectable()
export class AgentFastApiService {
  private readonly http: AxiosInstance;
  private readonly logger = new Logger(AgentFastApiService.name);
  private readonly baseUrl: string;

  constructor(private configService: ConfigService) {
    this.baseUrl =
      this.configService.get<string>('AGENT_FASTAPI_URL') ||
      'http://localhost:8000';
    this.http = axios.create({
      baseURL: this.baseUrl,
      timeout: 60000, // 60s for AI response
      headers: { 'Content-Type': 'application/json' },
    });
  }

  async chat(payload: AgentChatPayload): Promise<AgentChatResponse> {
    try {
      const response = await this.http.post('/agent/chat', payload);
      return response.data;
    } catch (error: any) {
      this.logger.error(
        `FastAPI chat error: ${error.message}`,
        error.response?.data,
      );
      throw error;
    }
  }

  async healthCheck(): Promise<{ status: string }> {
    try {
      const response = await this.http.get('/health');
      return response.data;
    } catch (error: any) {
      this.logger.error(`FastAPI health check error: ${error.message}`);
      return { status: 'unavailable' };
    }
  }
}
