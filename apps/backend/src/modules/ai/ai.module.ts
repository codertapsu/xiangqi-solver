import { Module } from '@nestjs/common';
import { BoardModule } from '../board/board.module';
import { UsageModule } from '../usage/usage.module';
import { AiService } from './ai.service';
import { ImagePreprocessService } from './image-preprocess.service';
import { MockVisionProvider } from './providers/mock-vision.provider';
import { GeminiVisionProvider } from './providers/gemini.provider';
import { OpenAiVisionProvider } from './providers/openai.provider';
import { ApikeyFunVisionProvider } from './providers/apikeyfun.provider';
import { LocalCodexVisionProvider } from './providers/local-codex.provider';
import { LocalClaudeVisionProvider } from './providers/local-claude.provider';
import { LocalClaudeGroupingCheck } from './providers/local-claude-grouping.check';
import { LocalCodexVisionAllowlist } from './local-codex-vision.allowlist';
import { LocalVisionGate } from './local-vision.gate';

/**
 * AI module: exposes the AiService facade and all vision provider
 * implementations, including the device-gated local bridge backends. Both
 * Local Codex and Local Claude are registered, but AI_LOCAL_VISION_PROVIDER
 * selects at most one of them at runtime — they never both run. The facade
 * selects per request and normalizes (downscale/recompress) uploads before any
 * provider sees them. LocalVisionGate is a singleton on purpose: the pause
 * after a bridge failure and the cap on reads in flight hold across requests.
 */
@Module({
  imports: [BoardModule, UsageModule],
  providers: [
    AiService,
    ImagePreprocessService,
    MockVisionProvider,
    GeminiVisionProvider,
    OpenAiVisionProvider,
    ApikeyFunVisionProvider,
    LocalCodexVisionProvider,
    LocalClaudeVisionProvider,
    LocalClaudeGroupingCheck,
    LocalCodexVisionAllowlist,
    LocalVisionGate,
  ],
  exports: [AiService],
})
export class AiModule {}
