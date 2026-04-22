import { Test, TestingModule } from '@nestjs/testing';
import { AgentsService } from './agents.service';
import { AgentFastApiService } from './agent-fastapi.service';
import { SupabaseService } from '../../database/supabase.service';

const mockSupabaseService = {
  from: jest.fn().mockReturnThis(),
  select: jest.fn().mockReturnThis(),
  insert: jest.fn().mockReturnThis(),
  update: jest.fn().mockReturnThis(),
  delete: jest.fn().mockReturnThis(),
  eq: jest.fn().mockReturnThis(),
  single: jest.fn(),
  or: jest.fn().mockReturnThis(),
  order: jest.fn().mockReturnThis(),
  range: jest.fn().mockReturnThis(),
};

const mockFastApiService = {
  chat: jest.fn(),
  healthCheck: jest.fn(),
};

describe('AgentsService', () => {
  let service: AgentsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AgentsService,
        { provide: SupabaseService, useValue: mockSupabaseService },
        { provide: AgentFastApiService, useValue: mockFastApiService },
      ],
    }).compile();

    service = module.get<AgentsService>(AgentsService);
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('createAgent', () => {
    it('should create an agent successfully', async () => {
      const mockAgent = {
        id: 'agent-1',
        owner_id: 'user-1',
        name: 'Math Tutor',
        slug: 'math-tutor',
        system_prompt: 'You are a math tutor',
        model: 'gemini-2.0-flash',
        description: null,
        is_public: true,
        status: 'active',
        config: {},
        created_at: '2026-04-22T00:00:00Z',
        updated_at: '2026-04-22T00:00:00Z',
      };

      mockSupabaseService.single
        .mockResolvedValueOnce({ data: null, error: null }) // Check existing
        .mockResolvedValueOnce({ data: mockAgent, error: null }); // Insert

      const result = await service.createAgent('user-1', {
        name: 'Math Tutor',
        slug: 'math-tutor',
        systemPrompt: 'You are a math tutor',
      });

      expect(result).toBeDefined();
      expect(result.name).toBe('Math Tutor');
      expect(result.slug).toBe('math-tutor');
    });
  });

  describe('isAgentOwner', () => {
    it('should return true for owner', async () => {
      mockSupabaseService.single.mockResolvedValueOnce({
        data: { id: 'agent-1' },
        error: null,
      });

      const result = await service.isAgentOwner('agent-1', 'user-1');
      expect(result).toBe(true);
    });

    it('should return false for non-owner', async () => {
      mockSupabaseService.single.mockResolvedValueOnce({
        data: null,
        error: { message: 'Not found' },
      });

      const result = await service.isAgentOwner('agent-1', 'user-2');
      expect(result).toBe(false);
    });
  });

  describe('chatWithAgent', () => {
    it('should return chat response', async () => {
      const mockAgent = {
        id: 'agent-1',
        owner_id: 'user-1',
        name: 'Math Tutor',
        slug: 'math-tutor',
        system_prompt: 'You are a math tutor',
        model: 'gemini-2.0-flash',
        description: null,
        is_public: true,
        status: 'active',
        config: {},
        created_at: '2026-04-22T00:00:00Z',
        updated_at: '2026-04-22T00:00:00Z',
      };

      mockSupabaseService.single.mockResolvedValueOnce({
        data: mockAgent,
        error: null,
      });

      mockFastApiService.chat.mockResolvedValueOnce({
        content: 'Đạo hàm là...',
        usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
        processingTime: 1.5,
      });

      const result = await service.chatWithAgent(
        'agent-1',
        'user-1',
        'Giải thích đạo hàm',
      );

      expect(result.agentMessage.content).toBe('Đạo hàm là...');
      expect(result.agentMessage.metadata.tokens).toBe(30);
    });
  });
});
