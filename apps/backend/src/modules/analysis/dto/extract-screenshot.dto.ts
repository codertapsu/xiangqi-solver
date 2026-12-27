import { IsEnum, IsOptional } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { AiProviderEnum, LanguageEnum, SideToMoveEnum } from './analyze-board.dto';

/**
 * Multipart form fields for POST /api/analysis/extract (vision-only). No engine
 * options: extraction returns the board, not a move. The language is the one an
 * error message is shown in.
 */
export class ExtractScreenshotDto {
  @ApiProperty({ required: false, enum: AiProviderEnum })
  @IsOptional()
  @IsEnum(AiProviderEnum)
  provider?: AiProviderEnum;

  @ApiProperty({ required: false, enum: SideToMoveEnum })
  @IsOptional()
  @IsEnum(SideToMoveEnum)
  sideToMove?: SideToMoveEnum;

  @ApiProperty({ required: false, enum: LanguageEnum, description: 'Language of messages.' })
  @IsOptional()
  @IsEnum(LanguageEnum)
  language?: LanguageEnum;
}
