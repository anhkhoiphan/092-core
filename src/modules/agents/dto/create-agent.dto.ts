import {
  IsString,
  IsOptional,
  IsObject,
  MaxLength,
  Matches,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateAgentDto {
  @ApiProperty({ description: 'Agent display name', example: 'Trợ lý Toán học' })
  @IsString()
  @MaxLength(100)
  name: string;

  @ApiProperty({
    description: 'Unique slug for the agent (URL-friendly)',
    example: 'math-tutor',
  })
  @IsString()
  @MaxLength(50)
  @Matches(/^[a-z0-9-]+$/, {
    message: 'Slug must contain only lowercase letters, numbers, and hyphens',
  })
  slug: string;

  @ApiPropertyOptional({
    description: 'System prompt defining agent personality',
    example: 'Bạn là một gia sư toán học...',
  })
  @IsOptional()
  @IsString()
  @MaxLength(10000)
  systemPrompt?: string;

  @ApiPropertyOptional({
    description: 'AI model to use',
    example: 'gemini-2.0-flash',
    default: 'gemini-2.0-flash',
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiPropertyOptional({
    description: 'Agent description',
    example: 'Giúp giải thích các bài toán từ cơ bản đến nâng cao',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiPropertyOptional({
    description: 'Agent configuration (temperature, maxTokens, etc.)',
    example: { temperature: 0.7, maxTokens: 2048, language: 'vi' },
  })
  @IsOptional()
  @IsObject()
  config?: Record<string, any>;
}
