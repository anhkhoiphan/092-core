export interface AgentChatPayload {
  agentId: string;
  userId: string;
  message: string;
  roomId?: string;
  spaceId?: string;
}

export interface AgentChatResponse {
  content: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  toolCalls?: Array<{
    tool: string;
    input: any;
    output: any;
  }>;
  processingTime: number;
}
